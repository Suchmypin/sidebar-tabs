"use strict";

(function (root) {
  function createRestoreCoordinator(timeout, onLateCompletion) {
    let queue = Promise.resolve();
    let active = null;

    function enqueue(task) {
      const queued = queue.then(() => {
        if (active) throw new Error("Firefox ещё завершает предыдущую попытку восстановления");
        return task();
      });
      queue = queued.catch(() => {});
      return queued;
    }

    async function execute(restore) {
      const controller = new AbortController();
      const { signal } = controller;
      // После таймаута Firefox ещё может выполнить уже отправленную команду.
      // Пока она не вернулась, снимок и следующий запуск остаются защищены.
      const operation = Promise.resolve().then(() => restore(signal)).finally(() => {
        active = null;
        if (signal.aborted) onLateCompletion();
      });
      active = signal;
      let timer;
      try {
        return await Promise.race([
          operation,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error("restore timed out");
              controller.abort(error);
              reject(error);
            }, timeout);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    return { enqueue, execute, isBusy: () => active !== null, isDraining: () => active?.aborted === true };
  }

  async function restoreStep(signal, action) {
    signal?.throwIfAborted();
    const result = await action();
    signal?.throwIfAborted();
    return result;
  }

  function createSessionExecutor(browser, planner, restoreGroupParents = () => {}) {
    const { isContainerStore, looksLikeFreshUrl, isPlaceholderTab, isTransientTab, isGroupedTab, sessionTabKey, planRestore, matchGroups } = planner;

    // Свойства tabs.create по правилам Firefox (parent/ext-tabs.js). Он отклоняет:
    //   discarded вместе с active, с pinned, с about:-адресом;
    //   title без discarded;
    //   about:newtab и about:home как url (без url откроется новая вкладка).
    // Закреплённая вкладка создаётся отложенной и закрепляется следующим шагом:
    // так она не грузится при запуске, а сбой закрепления её не теряет.
    function restoredTabProps(windowId, data, index) {
      const fresh = looksLikeFreshUrl(data.url);
      const discarded = !data.active && !fresh;
      const props = { windowId, active: false, discarded, index };
      if (!fresh) props.url = data.url;
      if (discarded) props.title = data.title || data.url;
      else props.pinned = !!data.pinned;
      if (isContainerStore(data.cookieStoreId)) props.cookieStoreId = data.cookieStoreId;
      return props;
    }

    // Страница важнее всего остального: при отказе пробуем без контейнера (его могли
    // удалить), затем без отложенной загрузки и без позиции.
    async function createRestoredTab(props, data, signal) {
      const { cookieStoreId, ...noContainer } = props;
      const plain = { windowId: props.windowId, active: false };
      if (props.url) plain.url = props.url;
      const attempts = cookieStoreId ? [props, noContainer, plain] : [props, plain];
      let tab = null;
      let error = null;
      for (const attempt of attempts) {
        try {
          tab = await restoreStep(signal, () => browser.tabs.create(attempt));
          break;
        } catch (err) {
          signal?.throwIfAborted();
          error = err;
          console.error("[sidebar-tabs] restore attempt failed", attempt.url, err);
        }
      }
      if (!tab) throw error;
      if (data.pinned && !tab.pinned) {
        try {
          await restoreStep(signal, () => browser.tabs.update(tab.id, { pinned: true }));
        } catch (err) {
          signal?.throwIfAborted();
          console.error("[sidebar-tabs] failed to pin restored tab", data.url, err);
        }
      }
      return tab;
    }

    // Вкладки создаются параллельно, заглушка стоит впереди, а уже открытые могут
    // быть где угодно, поэтому порядок приводится к снимку. Закреплённые и обычные
    // живут в разных зонах и правятся отдельно. Если среди открытых уже есть группа,
    // зону не трогаем: вкладка, поставленная рядом с группой, вступает в неё, а
    // правильная группа дороже правильного порядка.
    async function restoreTabOrder(windowId, tabsData, createdTabs, existing, signal) {
      try {
        const current = await restoreStep(signal, () => browser.tabs.query({ windowId }));
        const byId = new Map(current.map((t) => [t.id, t]));
        const placed = [...createdTabs.map((t) => [t.originalIndex, t.id]), ...(existing || [])]
          .filter(([, id]) => byId.has(id))
          .sort((a, b) => a[0] - b[0]);
        for (const pinned of [true, false]) {
          const zone = placed.filter(([i]) => !!tabsData[i].pinned === pinned).map(([, id]) => id);
          if (zone.length < 2 || zone.some((id) => byId.get(id).groupId > -1)) continue;
          const first = Math.min(...zone.map((id) => byId.get(id).index));
          if (zone.every((id, i) => byId.get(id).index === first + i)) continue;
          await restoreStep(signal, () => browser.tabs.move(zone, { index: first }));
        }
      } catch (err) {
        signal?.throwIfAborted();
        // Все вкладки на месте, пострадал только порядок.
        console.error("[sidebar-tabs] failed to restore tab order", err);
      }
    }

    // Восстанавливает вкладки в окне. Реальные страницы создаются отложенными: они
    // сразу в списке, но не грузятся, пока на них не переключатся. Единственная
    // заглушка (вкладка, уже открытая на старте) переиспользуется: так быстрее и без
    // мигания лишней вкладкой.
    //
    // options.skip — индексы вкладок, которые уже открыты; existing — пары [индекс, id]
    // этих вкладок; baseIndex — куда ставить новые; keepFocus — не забирать фокус
    // (пользователь открыл ссылку); activateId — активная вкладка снимка уже открыта,
    // переключиться на неё.
    async function restoreIntoWindow(windowId, tabsData, placeholderIds, options = {}) {
      const { signal } = options;
      // originalIndex — позиция в исходном tabsData: единственный надёжный ключ,
      // чтобы сопоставить созданную вкладку с её группой и местом.
      let remaining = tabsData
        .map((data, originalIndex) => ({ data, originalIndex }))
        .filter((entry) => !(options.skip && options.skip.has(entry.originalIndex)));
      let baseIndex = options.baseIndex !== undefined ? options.baseIndex : placeholderIds.length;
      const createdTabs = [];
      const failed = [];
      const focusOnSnapshot = !options.keepFocus && options.activateId === undefined;

      // Под заглушку — активная вкладка снимка, иначе фокус окажется не там. Вкладку
      // контейнера нельзя: контейнер у открытой вкладки не сменить.
      const reuse = remaining.find((entry) => entry.data.active) || remaining[0];
      if (placeholderIds.length === 1 && reuse && !isContainerStore(reuse.data.cookieStoreId)) {
        try {
          const props = { pinned: !!reuse.data.pinned, active: focusOnSnapshot };
          if (!looksLikeFreshUrl(reuse.data.url)) props.url = reuse.data.url;
          await restoreStep(signal, () => browser.tabs.update(placeholderIds[0], props));
          createdTabs.push({ id: placeholderIds[0], active: true, reused: true, originalIndex: reuse.originalIndex });
          remaining = remaining.filter((entry) => entry !== reuse);
          if (options.baseIndex === undefined) baseIndex = 1;
        } catch (err) {
          signal?.throwIfAborted();
          console.error("[sidebar-tabs] failed to reuse placeholder tab", err);
        }
      }

      const results = await Promise.allSettled(
        remaining.map((entry, j) => createRestoredTab(restoredTabProps(windowId, entry.data, baseIndex + j), entry.data, signal))
      );

      signal?.throwIfAborted();
      results.forEach((result, j) => {
        if (result.status === "fulfilled") {
          createdTabs.push({ id: result.value.id, active: remaining[j].data.active, originalIndex: remaining[j].originalIndex });
        } else {
          failed.push(remaining[j].data.url);
          console.error("[sidebar-tabs] failed to restore tab", remaining[j].data.url, result.reason);
        }
      });

      if (createdTabs.length + (options.existing ? options.existing.length : 0) > 1) {
        await restoreTabOrder(windowId, tabsData, createdTabs, options.existing, signal);
      }

      const toActivate =
        options.activateId !== undefined
          ? { id: options.activateId }
          : focusOnSnapshot
            ? createdTabs.find((t) => t.active) || createdTabs[0]
            : null;
      if (toActivate && !toActivate.reused) {
        try {
          await restoreStep(signal, () => browser.tabs.update(toActivate.id, { active: true }));
        } catch (err) {
          signal?.throwIfAborted();
          // Все вкладки уже созданы: страдает только фокус.
          console.error("[sidebar-tabs] failed to activate restored tab", err);
        }
      }

      createdTabs.failed = failed;
      return createdTabs;
    }

    // Воссоздаёт группы вкладок в уже восстановленном окне. groupKey, сохранённый
    // в снимке, привязан не к реальному Firefox groupId (тот одноразовый и после
    // перезапуска не значит ничего), а к позиции в winData.groups — здесь он
    // переводится обратно в id только что созданных вкладок.
    async function restoreGroupsInWindow(winData, createdTabs, windowId, existingGroups = new Map(), signal) {
      const groups = new Map(existingGroups);
      if (!winData.groups || winData.groups.length === 0) return groups;
      if (typeof browser.tabs.group !== "function") return groups; // старый Firefox без API групп

      const tabIdsByGroupKey = new Map();
      for (const t of createdTabs) {
        const originalTab = winData.tabs[t.originalIndex];
        if (!originalTab || originalTab.groupKey === undefined) continue;
        if (!tabIdsByGroupKey.has(originalTab.groupKey)) tabIdsByGroupKey.set(originalTab.groupKey, []);
        tabIdsByGroupKey.get(originalTab.groupKey).push(t.id);
      }

      for (const [groupKey, tabIds] of tabIdsByGroupKey) {
        const meta = winData.groups[groupKey];
        if (!meta || tabIds.length === 0) continue;
        try {
          // Firefox вернул часть группы сам: остальные вкладки идут в неё же, иначе
          // получились бы две группы с одним названием.
          if (existingGroups.has(groupKey)) {
            await restoreStep(signal, () => browser.tabs.group({ tabIds, groupId: existingGroups.get(groupKey) }));
            continue;
          }
          // В createProperties Firefox принимает только windowId — любое другое
          // поле (title, color) отклоняет весь вызов, и группа не создаётся.
          // Именно так группы и терялись после перезапуска: название и цвет
          // ставятся отдельным tabGroups.update уже созданной группе.
          const groupOptions = windowId === undefined ? { tabIds } : { tabIds, createProperties: { windowId } };
          const groupId = await restoreStep(signal, () => browser.tabs.group(groupOptions));
          groups.set(groupKey, groupId);
          const props = {};
          if (typeof meta.title === "string") props.title = meta.title;
          if (typeof meta.color === "string") props.color = meta.color;
          if (meta.collapsed) props.collapsed = true;
          if (Object.keys(props).length && browser.tabGroups && typeof browser.tabGroups.update === "function") {
            try {
              await restoreStep(signal, () => browser.tabGroups.update(groupId, props));
            } catch (err) {
              signal?.throwIfAborted();
              // Группа уже есть — без названия/цвета лучше, чем без группы.
              console.error("[sidebar-tabs] failed to set tab group properties", groupKey, err);
            }
          }
        } catch (err) {
          signal?.throwIfAborted();
          // Вкладки уже восстановлены и видны пользователю — потерять группировку
          // для них хуже, чем не полностью, но не потерять само окно из-за этого.
          console.error("[sidebar-tabs] failed to restore tab group", groupKey, err);
        }
      }
      return groups;
    }

    // Браузер открывается на пустой вкладке, а не на одной из сессии: ничего не
    // грузится при запуске, вкладки ждут клика. Заглушка окна становится этой пустой
    // вкладкой в конце окна, а если её нет, создаётся новая.
    async function finishOnBlankTab(windowId, placeholders, signal) {
      const [blank, ...extra] = placeholders;
      if (extra.length) await restoreStep(signal, () => browser.tabs.remove(extra.map((t) => t.id)));
      let tab;
      if (blank) {
        await restoreStep(signal, () => browser.tabs.move(blank.id, { index: -1 }));
        tab = await restoreStep(signal, () => browser.tabs.update(blank.id, { active: true }));
      } else {
        tab = await restoreStep(signal, () => browser.tabs.create({ windowId, active: true }));
      }
      // Вкладка в конце окна могла прилипнуть к последней группе.
      if (tab && isGroupedTab(tab) && typeof browser.tabs.ungroup === "function") await restoreStep(signal, () => browser.tabs.ungroup([tab.id]));
    }

    async function restoreWindows(savedSession, initialWindow, otherWindows, report, startOnBlank, signal) {
      // Активная вкладка снимка при старте не важна: откроется пустая.
      const session = startOnBlank
        ? { ...savedSession, windows: savedSession.windows.map((w, i) => (i === 0 ? { ...w, tabs: w.tabs.map((t) => ({ ...t, active: false })) } : w)) }
        : savedSession;
      const openWindows = initialWindow ? [initialWindow, ...otherWindows] : otherWindows;
      const plans = planRestore(session, openWindows, initialWindow, { allowUnmatchedPinned: startOnBlank });
      const needsExistingLinks = startOnBlank && session.windows.some((win) => win.groups?.some((group) => group?.parentKey !== undefined));
      const openTabsById = needsExistingLinks
        ? new Map(openWindows.flatMap((win) => (win.tabs || []).map((tab) => [tab.id, { ...tab, windowId: win.id }])))
        : new Map();
      const sessionKeys = new Set(session.windows.flatMap((w) => w.tabs.map(sessionTabKey)));
      const startPlaceholders = startOnBlank ? (initialWindow.tabs || []).filter(isPlaceholderTab) : [];
      // Активная вкладка, которой нет в снимке, — это ссылка, с которой запустили
      // браузер. Её и оставляем на виду, пустая вкладка тогда не нужна.
      const startedWithLink =
        !!initialWindow &&
        (initialWindow.tabs || []).some(
          (t) => t.active && !t.pinned && !isPlaceholderTab(t) && (isTransientTab(t) || !sessionKeys.has(sessionTabKey(t)))
        );
      if (startOnBlank) {
        // Пустые вкладки вне групп незачем возвращать: их заменяет одна стартовая.
        session.windows[0].tabs.forEach((t, j) => {
          if (!t.pinned && t.groupKey === undefined && looksLikeFreshUrl(t.url)) plans[0].skip.add(j);
        });
      }

      for (let i = 0; i < session.windows.length; i++) {
        const winData = session.windows[i];
        const plan = plans[i];
        const missing = winData.tabs.filter((_, j) => !plan.skip.has(j));
        const matched = needsExistingLinks ? matchGroups(winData, plan.existing, openTabsById) : new Map();
        report.restored += plan.skip.size;
        if (missing.length === 0) {
          if (matched.size) await restoreStep(signal, () => restoreGroupParents(winData.groups, matched));
          continue;
        }

        const target = i === 0 && initialWindow;
        // При старте заглушки не занимаем: одна станет стартовой вкладкой.
        const placeholders = target && !startOnBlank ? (target.tabs || []).filter(isPlaceholderTab) : [];
        // В окне и так пустая вкладка, а снимок не содержит ничего, кроме пустых.
        if (target && placeholders.length && missing.every((t) => looksLikeFreshUrl(t.url))) {
          report.restored += missing.length;
          continue;
        }

        // Каждое окно независимо: сбой в одном не обрывает остальные.
        try {
          const targetWindow = target || (await restoreStep(signal, () => browser.windows.create({})));
          const placeholderIds = target ? placeholders.map((t) => t.id) : (targetWindow.tabs || []).map((t) => t.id);
          const kept = (targetWindow.tabs || []).filter((t) => !placeholderIds.includes(t.id));
          const options = {
            signal,
            skip: plan.skip,
            existing: target ? plan.existing : [],
            baseIndex: (targetWindow.tabs || []).length,
          };
          if (target && (startOnBlank || startedWithLink)) options.keepFocus = true;
          else if (plan.activateId !== undefined) options.activateId = plan.activateId;

          const createdTabs = await restoreIntoWindow(targetWindow.id, winData.tabs, placeholderIds, options);
          report.restored += createdTabs.length;
          report.failed.push(...createdTabs.failed);

          // Заглушки закрываются, только когда есть что оставить в окне.
          const idsToClose = placeholderIds.filter((id) => !createdTabs.some((t) => t.reused && t.id === id));
          if (idsToClose.length > 0 && (createdTabs.length > 0 || kept.length > 0)) {
            await restoreStep(signal, () => browser.tabs.remove(idsToClose));
          }

          const existingGroups = new Map();
          for (const [index, id] of options.existing) {
            const groupKey = winData.tabs[index].groupKey;
            const tab = (targetWindow.tabs || []).find((t) => t.id === id);
            if (groupKey !== undefined && tab && tab.groupId > -1) existingGroups.set(groupKey, tab.groupId);
          }
          const restored = await restoreGroupsInWindow(winData, createdTabs, targetWindow.id, existingGroups, signal);
          for (const [key, id] of restored) matched.set(key, { id, windowId: targetWindow.id });
          if (matched.size) await restoreStep(signal, () => restoreGroupParents(winData.groups, matched));
        } catch (err) {
          signal?.throwIfAborted();
          console.error("[sidebar-tabs] failed to restore window", i, err);
          report.failed.push(...missing.map((t) => t.url));
        }
      }

      if (startOnBlank) {
        try {
          if (!startedWithLink) await finishOnBlankTab(initialWindow.id, startPlaceholders, signal);
          else if (startPlaceholders.length) await restoreStep(signal, () => browser.tabs.remove(startPlaceholders.map((t) => t.id)));
        } catch (err) {
          signal?.throwIfAborted();
          console.error("[sidebar-tabs] failed to open start tab", err);
        }
      }
    }

    return { restoreWindows, restoreIntoWindow, restoreGroupsInWindow };
  }

  const api = { createRestoreCoordinator, createSessionExecutor, restoreStep };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SidebarSessionRestore = api;
})(globalThis);
