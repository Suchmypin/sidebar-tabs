"use strict";

/*
 * Только для e2e: подключается к фону тестовой копии расширения (run.js
 * дописывает его в manifest.json вместе с e2e-config.js, где E2E_ORIGIN).
 * Каждые REPORT_MS отправляет раннеру то, что сейчас показал бы плеер
 * (mediaList()) и вкладки; забирает у раннера команды и возвращает результат.
 * В собранное расширение не попадает.
 */

(() => {
  const REPORT_MS = 200;
  const POLL_MS = 100;

  const post = (path, body) =>
    fetch(E2E_ORIGIN + path, { method: "POST", body: JSON.stringify(body) }).catch(() => {});

  async function report() {
    try {
      const tabs = await browser.tabs.query({});
      await post("/hook/state", {
        at: Date.now(),
        sessions: mediaList(),
        tabs: tabs.map((t) => ({
          id: t.id,
          url: t.url,
          audible: !!t.audible,
          status: t.status,
          discarded: !!t.discarded,
          mic: !!(t.sharingState && t.sharingState.microphone),
        })),
      });
    } catch (err) {
      await post("/hook/error", { message: String(err) });
    }
    setTimeout(report, REPORT_MS);
  }

  function optionsView() {
    // Последняя: после перезагрузки страницы старое окно какое-то время ещё в списке.
    return browser.extension.getViews({ type: "tab" }).filter((v) => v.location.pathname.endsWith("/options/options.html")).pop();
  }

  function panel() {
    return browser.extension.getViews({ type: "tab" }).find((v) => v.location.pathname.endsWith("/sidebar/sidebar.html"));
  }

  async function execute(cmd) {
    switch (cmd.op) {
      case "open":
        return (await browser.tabs.create({ windowId: cmd.windowId, url: cmd.url, active: cmd.active !== false })).id;
      case "close":
        await browser.tabs.remove(cmd.tabId);
        return true;
      case "navigate":
        await browser.tabs.update(cmd.tabId, { url: cmd.url });
        return true;
      case "discard":
        await browser.tabs.update(cmd.tabId, { active: false }).catch(() => {});
        await browser.tabs.create({ url: "about:blank", active: true });
        await browser.tabs.discard(cmd.tabId);
        return true;
      case "control":
        return mediaControl({ tabId: cmd.tabId, frameId: cmd.frameId, action: cmd.action, seekTime: cmd.seekTime });
      case "cleanup": {
        // После упавшего сценария: закрыть его вкладки, чтобы не мешали следующим.
        const tabs = await browser.tabs.query({ url: E2E_ORIGIN + "/*" });
        await browser.tabs.remove(tabs.map((t) => t.id));
        return true;
      }
      case "reloadExt":
        // Как обновление расширения: старые копии скриптов в страницах умирают.
        setTimeout(() => browser.runtime.reload(), 100);
        return true;
      case "getMedia":
        await verifyMedia();
        return mediaList();
      case "page":
        // Вызов api страницы (window.api.<fn>()) — из песочницы content-скрипта.
        await browser.tabs.executeScript(cmd.tabId, { code: `window.wrappedJSObject.api.${cmd.fn}();` });
        return true;
      case "pageState": {
        const [json] = await browser.tabs.executeScript(cmd.tabId, { code: "JSON.stringify(window.wrappedJSObject.api.state())" });
        return JSON.parse(json);
      }
      // --- настоящая панель: открывается в отдельном окне (в фоновой
      // вкладке requestAnimationFrame не работает — панель бы не рисовалась).
      case "uiOpen": {
        const url = browser.runtime.getURL("sidebar/sidebar.html");
        let windowId = cmd.windowId;
        if (windowId === undefined) windowId = (await browser.windows.create({ url })).id;
        else {
          await browser.windows.update(windowId, { focused: true });
          await browser.tabs.create({ windowId, url, active: true });
        }
        for (let i = 0; i < 100 && !panel(); i++) await new Promise((r) => setTimeout(r, 50));
        if (!panel()) throw new Error("панель не открылась");
        return windowId;
      }
      case "uiPlayer":
        return [...panel().document.querySelectorAll("#player-list .pr")].map((el) => ({
          tab: Number(el.dataset.tab),
          title: el.querySelector(".pr-title").textContent,
          center: el.classList.contains("center"),
          playIcon: el.querySelector(".pl-play").dataset.icon,
          playHidden: el.querySelector(".pl-play").hidden,
          equalizer: panel().getComputedStyle(el.querySelector(".eq")).visibility === "visible",
          // Предыдущий/следующий — на пульте, он про строку в центре.
          prevHidden: !el.classList.contains("center") || panel().document.querySelector('#deck [data-act="previoustrack"]').classList.contains("off"),
          nextHidden: !el.classList.contains("center") || panel().document.querySelector('#deck [data-act="nexttrack"]').classList.contains("off"),
          note: panel().document.getElementById("deck-note").hidden ? "" : panel().document.getElementById("deck-note-text").textContent,
          pending: panel().document.getElementById("player").classList.contains("pending"),
        }));
      case "uiActivate": {
        const [tab] = await browser.tabs.query({ url: browser.runtime.getURL("sidebar/sidebar.html") });
        await browser.tabs.update(tab.id, { active: true });
        return true;
      }
      case "uiPlayerCovers": {
        const view = panel();
        return [...view.document.querySelectorAll(".player-cover")].map((el) => {
          const style = view.getComputedStyle(el);
          const image = style.backgroundImage;
          return { image: image === "none" ? image : `${image.length}:${image.slice(-48)}`, opacity: Number(style.opacity) };
        });
      }
      case "uiControl": {
        // Регулятор во строке вкладки: виден ли, значок, проценты.
        const el = panel().document.querySelector(cmd.selector);
        if (!el) return null;
        return {
          shown: panel().getComputedStyle(el).display !== "none",
          icon: el.querySelector(".vicon").dataset.icon,
          muted: el.classList.contains("muted"),
          blocked: el.classList.contains("blocked"),
          pct: el.querySelector(".vpct").textContent,
        };
      }
      case "uiClick": {
        const view = panel();
        const el = view.document.querySelector(cmd.selector);
        if (!el) throw new Error("нет элемента " + cmd.selector);
        if (cmd.detail) el.dispatchEvent(new view.MouseEvent("click", { bubbles: true, cancelable: true, detail: cmd.detail }));
        else el.click();
        return true;
      }
      case "uiWheel": {
        const view = panel();
        const el = view.document.querySelector(cmd.selector);
        if (!el) throw new Error("нет элемента " + cmd.selector);
        el.dispatchEvent(new view.WheelEvent("wheel", { deltaY: cmd.deltaY, deltaMode: 0, bubbles: true, cancelable: true }));
        return true;
      }
      case "setPlugin":
        return setPluginEnabled(cmd.plugin, cmd.enabled);
      case "uiButton": {
        const el = panel().document.querySelector(cmd.selector);
        if (!el) return null;
        return { on: el.classList.contains("on"), icon: el.style.getPropertyValue("--icon"), title: el.title };
      }
      case "setMic":
        return setTabMic(cmd.tabId, cmd);
      case "tabVolume":
        return tabVolumes.has(cmd.tabId) ? tabVolumes.get(cmd.tabId) : 1;
      // --- новые возможности 5.14: общие запросы к панели, фону и Firefox.
      case "uiQuery": {
        // Все элементы по селектору: видимость, классы, текст, подсказка.
        const view = panel();
        return [...view.document.querySelectorAll(cmd.selector)].map((el) => ({
          shown: !el.hidden && view.getComputedStyle(el).display !== "none",
          cls: el.className,
          text: el.textContent,
          title: el.title,
          data: { ...el.dataset },
          ...(cmd.geometry && { rect: el.getBoundingClientRect().toJSON() }),
          ...(cmd.before && { before: view.getComputedStyle(el, "::before").content }),
        }));
      }
      case "uiCall": {
        // Функция панели (верхнеуровневые function — свойства её window).
        const value = await panel()[cmd.fn](...(cmd.args || []));
        return value === undefined ? null : JSON.parse(JSON.stringify(value, (k, v) => (typeof v === "function" ? undefined : v)));
      }
      case "uiBackground": {
        const el = panel().document.getElementById("panel-bg");
        const style = panel().getComputedStyle(el);
        return { hidden: el.hidden, image: el.style.backgroundImage.slice(0, 22), opacity: style.opacity, filter: style.filter, z: style.zIndex };
      }
      case "optionsBackgroundFile": {
        // Как выбор большого файла: панель должна получить уменьшенную картинку.
        const canvas = document.createElement("canvas");
        canvas.width = 3200;
        canvas.height = 1000;
        canvas.getContext("2d").fillRect(0, 0, 3200, 1000);
        const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
        await optionsView().pickBackgroundFile(blob);
        const { panelBackgroundImage: url } = await browser.storage.local.get("panelBackgroundImage");
        const img = new Image();
        img.src = url;
        await img.decode();
        return { prefix: url.slice(0, 15), width: img.naturalWidth, height: img.naturalHeight };
      }
      case "optionsBackgroundRemove":
        await optionsView().removeBackground();
        return true;
      case "optionsIcons": {
        // Кнопки настроек без значка Lucide и с текстом вместо него.
        const buttons = [...optionsView().document.querySelectorAll(".icon-btn")];
        return { count: buttons.length, broken: buttons.filter((b) => !b.dataset.icon || b.textContent.trim()).map((b) => b.title) };
      }
      case "uiFolderTrace": {
        // Свернуть или развернуть группу и записать, что происходило в кадрах.
        const view = panel();
        const row = view.document.querySelector(`[data-key="g${cmd.gid}"]`);
        const front = row.querySelector(".f-front");
        const classes = [];
        const observer = new view.MutationObserver(() => classes.push(row.className));
        observer.observe(row, { attributes: true, attributeFilter: ["class"] });
        const start = view.performance.now();
        const frames = [];
        view.toggleCollapsed(cmd.gid);
        await new Promise((resolve) => {
          const tick = (now) => {
            frames.push({ t: Math.round(now - start), m: view.getComputedStyle(front).transform });
            if (now - start < 600) view.requestAnimationFrame(tick);
            else resolve();
          };
          view.requestAnimationFrame(tick);
        });
        observer.disconnect();
        return { classes, frames };
      }
      case "uiMenuClick": {
        // Пункт открытого меню по тексту.
        const item = [...panel().document.querySelectorAll("#menu .mi, #menu .chip")].find(
          (el) => (el.querySelector(".mi-label") || el).textContent === cmd.label
        );
        if (!item) throw new Error("нет пункта меню " + cmd.label);
        item.click();
        return true;
      }
      case "uiContext": {
        const view = panel();
        const el = view.document.querySelector(cmd.selector);
        const rect = el.getBoundingClientRect();
        el.dispatchEvent(new view.MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: rect.left + 12, clientY: rect.top + 10,
        }));
        return true;
      }
      case "uiDrag": {
        const view = panel();
        const from = view.document.querySelector(cmd.from);
        const to = view.document.querySelector(cmd.to);
        const dataTransfer = new view.DataTransfer();
        const dispatch = (type, { position, gutter }, recipient) => {
          const rect = to.getBoundingClientRect();
          const clientX = gutter ? view.document.getElementById("rows").getBoundingClientRect().left + 1 : rect.left + rect.width / 2;
          const clientY = rect.top + rect.height * position;
          const el = recipient || (gutter ? view.document.elementFromPoint(clientX, clientY) : to);
          el.dispatchEvent(new view.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX, clientY }));
        };
        const steps = cmd.hover || [{ position: cmd.position }];
        const end = steps.at(-1);
        const trace = [];
        dispatch("dragstart", steps[0], from);
        for (const step of steps) {
          dispatch("dragover", step);
          if (step.leave) {
            dispatch("dragleave", step, to);
            await new Promise((resolve) => view.setTimeout(resolve, 120));
          }
          const indicator = view.document.querySelector(".drop-onto, .drop-nest, .drop-before, .drop-after, .drop-end");
          trace.push(indicator?.className ?? "");
        }
        dispatch("drop", end);
        dispatch("dragend", end, from);
        return cmd.hover ? trace : trace[0];
      }
      case "uiRenameGroup": {
        const view = panel();
        const input = view.document.querySelector(`[data-gid="${cmd.groupId}"] .rename`);
        input.value = cmd.title;
        input.dispatchEvent(new view.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        return true;
      }
      case "setSettings":
        await browser.storage.local.set({ settings: cmd.settings });
        return true;
      case "quitBrowser": {
        // Как закрыть браузер кнопкой: последнее окно закрыто — Firefox завершается штатно.
        const windows = await browser.windows.getAll();
        await Promise.all(windows.map((w) => browser.windows.remove(w.id)));
        return true;
      }
      case "soloWindow": {
        // Новое окно уже имеет активную вкладку. Замена вкладок в первом
        // окне при запуске может оставить Firefox без выбранной вкладки.
        const windows = await browser.windows.getAll();
        await browser.windows.create({ url: "about:blank" });
        await Promise.all(windows.map((window) => browser.windows.remove(window.id)));
        return true;
      }
      case "openWindow":
        return (await browser.windows.create({ url: cmd.url })).id;
      case "closeWindow":
        await browser.windows.remove(cmd.windowId);
        return true;
      case "pin":
        await browser.tabs.update(cmd.tabId, { pinned: true });
        return true;
      case "groupTabs": {
        const groupId = await browser.tabs.group({ tabIds: cmd.tabIds });
        await browser.tabGroups.update(groupId, { title: cmd.title, color: "blue" });
        return groupId;
      }
      case "tabsAll": {
        const all = await browser.tabs.query({});
        const groups = await browser.tabGroups.query({});
        return all.map((t) => ({
          id: t.id,
          url: t.url,
          index: t.index,
          windowId: t.windowId,
          groupId: t.groupId,
          pinned: t.pinned,
          active: t.active,
          discarded: t.discarded,
          favIconUrl: t.favIconUrl,
          group: (groups.find((g) => g.id === t.groupId) || {}).title,
        }));
      }
      case "listBackups":
        return listBackups();
      case "groupLinks":
        return [...(await groupHierarchy.get())];
      case "restoreBackupTwice":
        return Promise.all([restoreBackup(cmd.key), restoreBackup(cmd.key)]);
      case "storage":
        return (await browser.storage.local.get(cmd.key))[cmd.key] || null;
      case "tabInfo": {
        const t = await browser.tabs.get(cmd.tabId).catch(() => null);
        if (!t) return null;
        const group = t.groupId !== undefined && t.groupId !== -1 ? await browser.tabGroups.get(t.groupId) : null;
        return { url: t.url, groupId: t.groupId, group: group && { title: group.title, color: group.color }, cookieStoreId: t.cookieStoreId, active: t.active };
      }
      case "activeTab": {
        const [t] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
        return t ? { id: t.id, url: t.url, groupId: t.groupId } : null;
      }
      case "activate":
        await browser.tabs.update(cmd.tabId, { active: true });
        return true;
      case "openIn":
        return (await browser.tabs.create({ url: cmd.url, cookieStoreId: cmd.cookieStoreId, active: true })).id;
      case "createContainer":
        return (await browser.contextualIdentities.create({ name: cmd.name, color: cmd.color || "orange", icon: "briefcase" })).cookieStoreId;
      case "removeContainer":
        await browser.contextualIdentities.remove(cmd.cookieStoreId);
        return true;
      case "commands":
        return browser.commands.getAll();
      case "command":
        return runCommand(cmd.name, cmd.tab);
      case "optionsOpen": {
        await browser.runtime.openOptionsPage();
        for (let i = 0; i < 100 && !(optionsView() && optionsView().document.querySelector(".shortcut")); i++) await new Promise((r) => setTimeout(r, 50));
        if (!optionsView()) throw new Error("настройки не открылись");
        return true;
      }
      case "optionsAddRule": {
        const view = optionsView();
        view.document.getElementById("rule-add").click();
        const rule = view.document.querySelector(".rule:last-child");
        for (const [sel, value] of [[".rule-pattern", cmd.pattern], [".rule-group", cmd.group]]) {
          const input = rule.querySelector(sel);
          input.value = value;
          input.dispatchEvent(new view.Event("input", { bubbles: true }));
        }
        return true;
      }
      case "optionsRecord": {
        // Назначить сочетание: клик по кнопке команды и нажатие клавиш.
        const view = optionsView();
        const row = view.document.querySelector(`.shortcut[data-name="${cmd.name}"]`);
        row.querySelector('[data-act="record"]').click();
        view.document.dispatchEvent(new view.KeyboardEvent("keydown", { code: cmd.code, key: cmd.key, ctrlKey: !!cmd.ctrl, altKey: !!cmd.alt, shiftKey: !!cmd.shift, bubbles: true, cancelable: true }));
        return true;
      }
      case "optionsSet": {
        // Переключатель или список настроек, как это делает человек.
        const view = optionsView();
        const el = view.document.querySelector(`[data-setting="${cmd.key}"]`);
        if (el.type === "checkbox") el.click();
        else {
          el.value = String(cmd.value);
          el.dispatchEvent(new view.Event("change", { bubbles: true }));
        }
        return true;
      }
      case "optionsValues": {
        const out = {};
        for (const el of optionsView().document.querySelectorAll("[data-setting]")) out[el.dataset.setting] = el.type === "checkbox" ? el.checked : el.value;
        return out;
      }
      case "optionsReload": {
        optionsView().location.reload();
        await new Promise((r) => setTimeout(r, 300));
        for (let i = 0; i < 100 && !(optionsView() && optionsView().document.querySelector(".shortcut")); i++) await new Promise((r) => setTimeout(r, 50));
        return true;
      }
      case "optionsPreset":
        // Не cmd.id — это номер самой команды.
        optionsView().document.querySelector(`[data-preset="${cmd.preset}"]`).click();
        return true;
      case "uiVar":
        return panel().document.documentElement.style.getPropertyValue(cmd.name).trim();
      case "optionsPlugin": {
        const input = optionsView().document.querySelector(`[data-plugin="${cmd.plugin}"]`);
        if (!input) throw new Error("нет плагина " + cmd.plugin);
        input.click();
        return input.checked;
      }
      case "mute":
        await browser.tabs.update(cmd.tabId, { muted: !!cmd.muted });
        return true;
      case "autoDiscardPreview": {
        // Что выгрузила бы автовыгрузка, если бы все вкладки не открывали 3 часа.
        const tabs = await browser.tabs.query({});
        return autoDiscardIds(tabs, Date.now() + 3 * 3600 * 1000, 30, playerTabIds());
      }
      case "optionsQuery":
        return [...optionsView().document.querySelectorAll(cmd.selector)].map((el) => ({ text: el.textContent, hidden: el.hidden, cls: el.className }));
      default:
        throw new Error("unknown op " + cmd.op);
    }
  }

  async function poll() {
    try {
      const cmd = await (await fetch(E2E_ORIGIN + "/hook/cmd")).json();
      if (cmd && cmd.op) {
        let result;
        try {
          result = { ok: true, value: await execute(cmd) };
        } catch (err) {
          result = { ok: false, error: String(err) };
        }
        await post("/hook/result", { id: cmd.id, ...result });
      }
    } catch (err) {
      // Раннер ещё не поднялся или уже ушёл.
    }
    setTimeout(poll, POLL_MS);
  }

  report();
  poll();
})();
