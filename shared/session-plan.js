"use strict";

(function (root) {
  function createSessionPlanner(DEFAULT_STORE) {
    function isContainerStore(id) {
      return typeof id === "string" && id !== "" && id !== DEFAULT_STORE && id !== "firefox-private";
    }

    function looksLikeFreshUrl(url) {
      return url === "about:newtab" || url === "about:blank" || url === "about:home";
    }

    // about:blank со статусом "loading" — переходное состояние вкладки за миг до
    // настоящей навигации (например window.open() или редирект). Если снимок
    // попадёт ровно в этот момент, вкладка "потеряет" реальный адрес и после
    // восстановления останется пустой. Уже загруженный (status: "complete")
    // about:blank — это осознанно пустая вкладка пользователя, её сохраняем как есть.
    function isTransientTab(tab) {
      return tab.url === "about:blank" && tab.status === "loading";
    }

    function isPlaceholderTab(tab) {
      return !tab.pinned && looksLikeFreshUrl(tab.url) && !isTransientTab(tab);
    }

    function sessionTabKey(tab) {
      return (tab.pinned ? "p" : "t") + (isContainerStore(tab.cookieStoreId) ? tab.cookieStoreId : "") + "\n" + tab.url;
    }

    // Что из снимка уже открыто. Снимок и окна сравниваются как мультимножества:
    // две одинаковые вкладки в снимке требуют двух открытых. Заглушки не считаются.
    //
    // Только при автозапуске: закреплённые Firefox возвращает сам, и их адрес в этот момент может
    // ещё не совпасть со снимком (страница не загрузилась, сайт сделал редирект).
    // Поэтому оставшиеся без пары закреплённые снимка засчитываются за оставшиеся
    // закреплённые окна — иначе каждый запуск плодил бы их копии.
    function planRestore(session, openWindows, placeholderWindow, { allowUnmatchedPinned = false } = {}) {
      const open = new Map();
      let spareOpenPinned = 0;
      for (const win of openWindows) {
        for (const tab of win.tabs || []) {
          if (win === placeholderWindow && isPlaceholderTab(tab)) continue;
          const key = sessionTabKey(tab);
          if (!open.has(key)) open.set(key, []);
          open.get(key).push(tab);
          if (allowUnmatchedPinned && tab.pinned) spareOpenPinned++;
        }
      }

      const plans = session.windows.map(() => ({ skip: new Set(), existing: [], activateId: undefined }));
      const unmatchedPinned = [];
      session.windows.forEach((win, w) => {
        win.tabs.forEach((data, i) => {
          const same = open.get(sessionTabKey(data));
          if (same && same.length) {
            const tab = same.shift();
            plans[w].skip.add(i);
            plans[w].existing.push([i, tab.id]);
            if (data.active) plans[w].activateId = tab.id;
            if (allowUnmatchedPinned && data.pinned) spareOpenPinned--;
          } else if (allowUnmatchedPinned && data.pinned) {
            unmatchedPinned.push([w, i]);
          }
        });
      });
      for (const [w, i] of unmatchedPinned) {
        if (spareOpenPinned <= 0) break;
        plans[w].skip.add(i);
        spareOpenPinned--;
      }
      return plans;
    }

    function isGroupedTab(tab) {
      return tab.groupId !== undefined && tab.groupId !== -1;
    }

    // Браузер не перезапускался, а перезапустился только фон расширения (обновление,
    // выключение и включение). id вкладки живёт один запуск, поэтому в этом случае
    // большинство обычных вкладок снимка всё ещё открыто под теми же id. Закреплённые
    // не считаются: Firefox возвращает их первыми, и их id совпадают и после перезапуска.
    function isSameBrowserRun(session, windows) {
      const open = new Map(windows.flatMap((w) => w.tabs || []).map((t) => [t.id, t.url]));
      const entries = session.windows.flatMap((w) => w.tabs).filter((t) => !t.pinned && t.tabId !== undefined);
      if (entries.length === 0) return false;
      return entries.filter((t) => open.get(t.tabId) === t.url).length * 2 > entries.length;
    }

    function matchGroups(window, matches, openTabsById) {
      const groups = new Map();
      for (const [index, tabId] of matches) {
        const key = window.tabs[index].groupKey;
        const tab = openTabsById.get(tabId);
        if (key !== undefined && tab && isGroupedTab(tab) && !groups.has(key)) {
          groups.set(key, { id: tab.groupId, windowId: tab.windowId });
        }
      }
      return groups;
    }

    return { isContainerStore, looksLikeFreshUrl, isTransientTab, isPlaceholderTab, isGroupedTab, isSameBrowserRun, sessionTabKey, planRestore, matchGroups };
  }

  if (typeof module !== "undefined" && module.exports) module.exports = createSessionPlanner;
  else root.createSessionPlanner = createSessionPlanner;
})(globalThis);
