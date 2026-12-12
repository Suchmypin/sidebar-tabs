"use strict";

// Сохранение и восстановление при неудобных условиях: закреплённые вкладки,
// запуск ссылкой, отказы Firefox, зависания, повреждённые данные.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMockBrowser, loadBackground } = require("./mock-browser.js");

let current = null;
test.afterEach(() => {
  if (current) current._resetState();
  current = null;
});

function load(browser) {
  current = loadBackground(browser);
  return current;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const openTab = (id, url, extra = {}) => ({ id, url, title: "", pinned: false, active: false, status: "complete", ...extra });
const openWin = (tabs, id = 1) => ({ id, type: "normal", incognito: false, tabs });
const saved = (url, extra = {}) => ({ url, title: url, pinned: false, active: false, ...extra });
const session = (...tabs) => ({ windows: [{ tabs, groups: [] }], savedAt: 1 });

// То, что случилось на самом деле: Firefox вернул две закреплённые и новую вкладку.
function pinnedStart() {
  return openWin([
    openTab(1, "https://mail.com/", { pinned: true }),
    openTab(2, "https://cal.com/", { pinned: true }),
    openTab(3, "about:newtab", { active: true }),
  ]);
}

function pinnedSession() {
  return session(
    saved("https://mail.com/", { pinned: true }),
    saved("https://cal.com/", { pinned: true }),
    saved("https://a.com/"),
    saved("https://b.com/", { active: true }),
    saved("https://c.com/")
  );
}

test("старт с закреплёнными: остальные вкладки возвращаются, закреплённые не удваиваются", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: pinnedSession() } });
  browser.__windowsGetAllImpl = async () => [pinnedStart()];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  const created = browser.__calls.tabsCreate.map((c) => c.url).sort();
  assert.deepEqual(created, ["https://a.com/", "https://b.com/", "https://c.com/"]);
  assert.ok(browser.__calls.tabsCreate.every((c) => c.discarded), "при запуске ничего не грузится");
  assert.deepEqual(browser.__calls.tabsUpdate, [[3, { active: true }]], "на виду пустая вкладка");
  assert.deepEqual(browser.__calls.tabsRemove, [], "закреплённые не закрываются");
});

test("старт: закреплённая вкладка ещё не загрузилась и её адрес другой — копия не создаётся", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: session(saved("https://mail.com/", { pinned: true }), saved("https://a.com/", { active: true })) } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "about:blank", { pinned: true, status: "loading" }), openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.deepEqual(browser.__calls.tabsCreate.map((c) => c.url), ["https://a.com/"]);
});

test("старт: закреплённых в окне меньше, чем в снимке, — недостающая возвращается закреплённой", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: session(saved("https://mail.com/", { pinned: true }), saved("https://cal.com/", { pinned: true }), saved("https://a.com/", { active: true })) } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://mail.com/", { pinned: true }), openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.deepEqual(browser.__calls.tabsCreate.map((c) => c.url), ["https://cal.com/", "https://a.com/"]);
  assert.ok(browser.__calls.tabsUpdate.some(([, p]) => p.pinned === true), "закрепляется следующим шагом");
});

test("восстановление: закреплённая вкладка создаётся отложенной и затем закрепляется", async () => {
  const browser = createMockBrowser();
  const bg = load(browser);

  const created = await bg.restoreIntoWindow(1, [saved("https://mail.com/", { pinned: true })], []);

  assert.equal(created.length, 1);
  assert.equal(browser.__calls.tabsCreate[0].discarded, true);
  assert.equal(browser.__calls.tabsCreate[0].pinned, undefined);
  assert.deepEqual(browser.__calls.tabsUpdate[0], [created[0].id, { pinned: true }]);
});

test("восстановление: сбой закрепления не теряет вкладку", async () => {
  const browser = createMockBrowser();
  browser.__tabsUpdateImpl = async () => {
    throw new Error("нельзя");
  };
  const bg = load(browser);

  const created = await bg.restoreIntoWindow(1, [saved("https://mail.com/", { pinned: true })], []);

  assert.equal(created.length, 1);
  assert.deepEqual(created.failed, []);
});

test("восстановление: все комбинации вкладок проходят правила Firefox", async () => {
  const browser = createMockBrowser();
  const bg = load(browser);
  const tabs = [
    saved("https://active-pinned.com/", { pinned: true, active: true }),
    saved("https://pinned.com/", { pinned: true }),
    saved("https://plain.com/"),
    saved("about:newtab"),
    saved("about:home"),
    saved("about:blank"),
    saved("https://ctx.com/", { cookieStoreId: "firefox-container-1" }),
  ];

  const created = await bg.restoreIntoWindow(1, tabs, []);

  assert.deepEqual(created.failed, []);
  assert.equal(created.length, tabs.length);
  // Ни одной попытки с отказом: иначе вкладки теряли бы отложенность или контейнер.
  assert.equal(browser.__calls.tabsCreate.length, tabs.length);
});

test("восстановление: отказ Firefox — страница всё равно открывается запасным способом", async () => {
  const browser = createMockBrowser();
  browser.__tabsCreateImpl = async (props) => {
    if (props.discarded) throw new Error("отказ");
    return { id: 7, ...props };
  };
  const bg = load(browser);

  const created = await bg.restoreIntoWindow(1, [saved("https://a.com/"), saved("https://b.com/", { active: true })], []);

  assert.equal(created.length, 2);
  assert.deepEqual(created.failed, []);
});

test("восстановление: вкладку открыть нельзя никак — она в отчёте, остальные на месте", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: session(saved("file:///x"), saved("https://a.com/", { active: true })) } });
  browser.__tabsCreateImpl = async (props) => {
    if (props.url && props.url.startsWith("file:")) throw new Error("Illegal URL");
    return { id: 7, ...props };
  };
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.ok(browser.__calls.tabsCreate.some((c) => c.url === "https://a.com/"));
  const report = browser.__storageData[bg.RESTORE_REPORT_KEY];
  assert.deepEqual(report.failed, ["file:///x"]);
});

test("восстановление: порядок вкладок как в снимке, даже если заглушка стоит впереди", async () => {
  const browser = createMockBrowser();
  const positions = new Map([[42, 0]]);
  let next = 1;
  browser.__tabsCreateImpl = async (props) => {
    const id = 1000 + next;
    positions.set(id, next++);
    return { id, ...props };
  };
  browser.__tabsQueryImpl = async () => [...positions].map(([id, index]) => ({ id, index }));
  const bg = load(browser);

  await bg.restoreIntoWindow(1, [saved("https://a.com/"), saved("https://b.com/", { active: true }), saved("https://c.com/")], [42]);

  assert.deepEqual(browser.__calls.tabsMove, [[[1001, 42, 1002], { index: 0 }]]);
});

test("восстановление: уже открытые вкладки встают в порядок снимка, закреплённые отдельно", async () => {
  const browser = createMockBrowser();
  browser.__tabsQueryImpl = async () => [
    { id: 1, index: 0, pinned: true, groupId: -1 },
    { id: 3, index: 1, groupId: -1 },
    { id: 1000, index: 2, groupId: -1 },
  ];
  const bg = load(browser);
  const tabs = [saved("https://p.com/", { pinned: true }), saved("https://new.com/"), saved("https://open.com/")];

  await bg.restoreIntoWindow(1, tabs, [], { skip: new Set([0, 2]), existing: [[0, 1], [2, 3]], baseIndex: 2 });

  assert.deepEqual(browser.__calls.tabsMove, [[[1000, 3], { index: 1 }]]);
});

test("восстановление: рядом с открытой группой вкладки не переставляются — иначе вступят в неё", async () => {
  const browser = createMockBrowser();
  browser.__tabsQueryImpl = async () => [
    { id: 4, index: 0, groupId: 9 },
    { id: 1000, index: 1, groupId: -1 },
  ];
  const bg = load(browser);

  await bg.restoreIntoWindow(1, [saved("https://new.com/"), saved("https://grouped.com/")], [], { skip: new Set([1]), existing: [[1, 4]], baseIndex: 1 });

  assert.deepEqual(browser.__calls.tabsMove, []);
});

test("восстановление: Firefox вернул часть группы — остальные вкладки идут в неё же", async () => {
  const browser = createMockBrowser({ withTabGroups: true });
  const bg = load(browser);
  const s = {
    windows: [{ tabs: [saved("https://in.com/", { groupKey: 0 }), saved("https://out.com/", { groupKey: 0, active: true })], groups: [{ title: "Г", color: "blue" }] }],
    savedAt: 1,
  };

  await bg.restoreSession(s, openWin([openTab(1, "https://in.com/", { groupId: 9, active: true })]));

  assert.deepEqual(browser.__calls.tabsGroup, [{ tabIds: [1000], groupId: 9 }]);
  assert.deepEqual(browser.__calls.tabGroupsUpdate, [], "у группы уже есть название и цвет");
});

test("старт: Firefox сам вернул старый снимок — недостающее возвращается, на виду новая пустая вкладка", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: session(saved("https://old.com/"), saved("https://new.com/", { active: true })) } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://old.com/", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate[0].url, "https://new.com/");
  assert.deepEqual(browser.__calls.tabsCreate[1], { windowId: 1, active: true });
});

test("старт: пустые вкладки вне групп не копятся, пустая вкладка в группе остаётся", async () => {
  const s = { windows: [{ tabs: [saved("about:newtab"), saved("about:blank"), saved("about:newtab", { groupKey: 0 }), saved("https://a.com/")], groups: [{ title: "Г" }] }], savedAt: 1 };
  const browser = createMockBrowser({ initialStorage: { lastSession: s } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.deepEqual(browser.__calls.tabsCreate.map((c) => c.url), [undefined, "https://a.com/"]);
  assert.equal(browser.__calls.tabsCreate[0].index, 1);
});

test("старт: пустая вкладка прилипла к последней группе — выходит из неё", async () => {
  const browser = createMockBrowser({ withTabGroups: true, initialStorage: { lastSession: session(saved("https://a.com/")) } });
  browser.__tabsUpdateImpl = async (id, props) => ({ id, ...props, groupId: 7 });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.deepEqual(browser.__calls.tabsUngroup, [[3]]);
});

test("старт ссылкой: пустая вкладка не нужна и закрывается, ссылка на виду", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: session(saved("https://a.com/", { active: true })) } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://link.com/", { active: true }), openTab(2, "about:newtab")])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.deepEqual(browser.__calls.tabsRemove, [[2]]);
  assert.deepEqual(browser.__calls.tabsUpdate, []);
});

test("ручной возврат копии: активная вкладка копии открывается как раньше, стартовая вкладка не нужна", async () => {
  const browser = createMockBrowser({
    initialStorage: { "sessionBackup:event:0": { ...session(saved("https://gone.com/", { active: true })), backedUpAt: 5, reason: "startup" } },
  });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://open.com/", { active: true })])];
  const bg = load(browser);

  await bg.restoreBackup("sessionBackup:event:0");

  assert.equal(browser.__calls.tabsUpdate[0][1].url, "https://gone.com/");
  assert.equal(browser.__calls.tabsMove.length, 0);
});

test("старт: сессия, с которой запустился браузер, копируется раньше любого решения", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: pinnedSession() } });
  let backedUpBeforeRestore = false;
  browser.__tabsCreateImpl = async (props) => {
    backedUpBeforeRestore = Object.keys(browser.__storageData).some((k) => k.startsWith("sessionBackup:event:"));
    return { id: 7, ...props };
  };
  browser.__windowsGetAllImpl = async () => [pinnedStart()];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.equal(backedUpBeforeRestore, true);
  const { backups } = await bg.listBackups();
  assert.ok(backups.some((b) => b.reason === "startup" && b.tabs === 5));
});

test("старт: пока решение не принято, ничего не записывается, потом сохранение идёт само", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: pinnedSession() } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);
  bg._setStartupPending(true);

  await bg.runSave();
  assert.equal(browser.__storageData.lastSession.windows[0].tabs.length, 5, "снимок не тронут");
  assert.equal(browser.__calls.storageSet.length, 0);

  await bg.checkAndRestoreOnStartup();
  await flush();
  assert.ok(browser.__calls.storageSet.some((o) => o.lastSession), "после решения запись разрешена");
});

test("старт: ошибка чтения сохраняет исходный снимок до успешной повторной проверки", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = pinnedSession();
  const browser = createMockBrowser({ initialStorage: { lastSession: original } });
  const read = browser.storage.local.get;
  let unavailable = true;
  browser.storage.local.get = async (keys) => {
    if (keys === "lastSession" && unavailable) throw new Error("временная ошибка чтения");
    return read(keys);
  };
  browser.__windowsGetAllImpl = async () => [pinnedStart()];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();
  await bg.runSave();
  assert.deepEqual(browser.__storageData.lastSession, original);
  assert.equal(browser.__calls.tabsCreate.length, 0);

  unavailable = false;
  t.mock.timers.tick(bg.SAVE_RETRY_MS);
  await flush();
  assert.deepEqual(browser.__calls.tabsCreate.map((call) => call.url), [
    "https://a.com/",
    "https://b.com/",
    "https://c.com/",
  ]);
});

test("старт: проверка выполняется один раз, опоздавший onStartup её не повторяет", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: session(saved("https://a.com/", { active: true })) } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();
  await bg.checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsUpdate.length, 1);
});

test("фон перезапустился без перезапуска браузера — снимок не восстанавливается, закрытое не воскресает", async () => {
  const s = session(
    saved("https://a.com/", { tabId: 1 }),
    saved("https://b.com/", { tabId: 2 }),
    saved("https://closed.com/", { tabId: 3, active: true })
  );
  const browser = createMockBrowser({ initialStorage: { lastSession: s } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://a.com/", { active: true }), openTab(2, "https://b.com/")])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate.length, 0);
  assert.equal(browser.__calls.tabsUpdate.length, 0);
});

test("isSameBrowserRun: совпавшие id закреплённых и одной вкладки из двух — это новый запуск", () => {
  const browser = createMockBrowser();
  const bg = load(browser);
  const s = session(
    saved("https://p.com/", { pinned: true, tabId: 1 }),
    saved("https://a.com/", { tabId: 2 }),
    saved("https://b.com/", { tabId: 3 })
  );

  const pinnedOnly = openWin([openTab(1, "https://p.com/", { pinned: true }), openTab(2, "about:newtab")]);
  assert.equal(bg.isSameBrowserRun(s, [pinnedOnly]), false);
  const oneOfTwo = openWin([openTab(2, "https://a.com/")]);
  assert.equal(bg.isSameBrowserRun(s, [oneOfTwo]), false);
  const both = openWin([openTab(2, "https://a.com/"), openTab(3, "https://b.com/")]);
  assert.equal(bg.isSameBrowserRun(s, [both]), true);
  assert.equal(bg.isSameBrowserRun(session(saved("https://a.com/")), [both]), false, "снимок без id — как новый запуск");
});

test("старт: Firefox спрашивает о своей сессии — окно не трогаем, но копию делаем", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: pinnedSession() } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:sessionrestore", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate.length, 0);
  assert.equal(browser.__calls.tabsUpdate.length, 0);
  const { backups } = await bg.listBackups();
  assert.ok(backups.some((b) => b.reason === "startup"));
});

test("старт: только приватное окно — обычные вкладки в него не попадают", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: pinnedSession() } });
  browser.__windowsGetAllImpl = async () => [{ ...openWin([openTab(3, "about:privatebrowsing", { active: true })]), incognito: true }];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate.length, 0);
  assert.equal(browser.__storageData.lastSession.windows[0].tabs.length, 5);
});

test("старт: основной снимок повреждён — берётся самая свежая копия", async () => {
  const browser = createMockBrowser({
    initialStorage: {
      lastSession: { windows: "мусор" },
      "sessionBackup:timed:0": { ...session(saved("https://old.com/", { active: true })), backedUpAt: 1, reason: "timed" },
      "sessionBackup:event:0": { ...session(saved("https://new.com/", { active: true })), backedUpAt: 2, reason: "startup" },
    },
  });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate[0].url, "https://new.com/");
});

test("старт: восстанавливает вложенность у групп, которые Firefox уже открыл", async () => {
  const original = {
    windows: [{
      tabs: [saved("https://a.com/", { groupKey: 0 }), saved("https://b.com/", { groupKey: 1 })],
      groups: [{ title: "Родитель" }, { title: "Потомок", parentKey: 0 }],
    }],
  };
  const browser = createMockBrowser({ initialStorage: { lastSession: original }, withTabGroups: true });
  const stored = {};
  browser.storage.session = { get: async () => stored, set: async (data) => Object.assign(stored, data) };
  browser.__windowsGetAllImpl = async () => [openWin([
    openTab(10, "https://a.com/", { groupId: 100 }),
    openTab(20, "https://b.com/", { groupId: 200 }),
  ])];
  browser.__tabGroupsQueryImpl = async () => [{ id: 100, title: "Родитель" }, { id: 200, title: "Потомок" }];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();
  await flush();
  assert.deepEqual(stored.tabGroupParents, [[200, 100]]);
  assert.equal(browser.__calls.tabsGroup.length, 0);
  assert.equal(browser.__storageData.lastSession.windows[0].groups[1].parentKey, 0);
});

test("старт: мусорные вкладки в снимке пропускаются, хорошие возвращаются", async () => {
  const browser = createMockBrowser({
    initialStorage: { lastSession: { windows: [null, { tabs: "нет" }, { tabs: [null, { title: "без адреса" }, saved("https://a.com/", { active: true })] }] } },
  });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate[0].url, "https://a.com/");
});

test("старт: хранилище недоступно для копий — восстановление всё равно идёт", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: session(saved("https://a.com/", { active: true })) } });
  browser.__storageSetImpl = async () => {
    throw new Error("диск");
  };
  browser.__windowsGetAllImpl = async () => [openWin([openTab(3, "about:newtab", { active: true })])];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();
  await flush();

  assert.equal(browser.__calls.tabsCreate[0].url, "https://a.com/");
});

test("старт: при сбое резервирования исходный снимок остаётся до успешной записи копии", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = pinnedSession();
  const browser = createMockBrowser({ initialStorage: { lastSession: original } });
  browser.__windowsGetAllImpl = async () => [pinnedStart()];
  let backupUnavailable = true;
  browser.__storageSetImpl = async (data) => {
    if (backupUnavailable && Object.keys(data).some((key) => key.startsWith("sessionBackup:event:"))) {
      throw new Error("временная ошибка резервирования");
    }
  };
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();
  await flush();
  assert.deepEqual(browser.__storageData.lastSession, original);

  backupUnavailable = false;
  t.mock.timers.tick(bg.SAVE_RETRY_MS);
  await flush();
  const backup = browser.__storageData["sessionBackup:event:0"];
  assert.deepEqual(backup.windows, original.windows);
  assert.equal(backup.version, 1);
  assert.equal(browser.__storageData.lastSession.version, 1);
});

test("старт: снимок более новой версии нельзя перезаписать", async () => {
  const original = { ...pinnedSession(), version: 2 };
  const browser = createMockBrowser({ initialStorage: { lastSession: original } });
  browser.__windowsGetAllImpl = async () => [pinnedStart()];
  const bg = load(browser);

  await bg.checkAndRestoreOnStartup();
  await bg.runSave();

  assert.deepEqual(browser.__storageData.lastSession, original);
  assert.equal(browser.__calls.tabsCreate.length, 0);
});

test("повторное восстановление ничего не удваивает", async () => {
  const browser = createMockBrowser();
  const bg = load(browser);
  const s = session(saved("https://a.com/"), saved("https://a.com/"), saved("https://b.com/", { active: true }));
  const win = openWin([openTab(1, "https://a.com/"), openTab(2, "https://a.com/"), openTab(3, "https://b.com/", { active: true })]);

  const report = await bg.restoreSession(s, win);

  assert.equal(browser.__calls.tabsCreate.length, 0);
  assert.equal(report.restored, 3);
});

test("planRestore: одинаковые вкладки считаются поштучно, контейнер — часть адреса", () => {
  const browser = createMockBrowser();
  const bg = load(browser);
  const s = session(saved("https://a.com/"), saved("https://a.com/"), saved("https://b.com/", { cookieStoreId: "firefox-container-1" }));
  const win = openWin([openTab(1, "https://a.com/"), openTab(2, "https://b.com/")]);

  const [plan] = bg.planRestore(s, [win], win);

  assert.deepEqual([...plan.skip], [0], "вторая копия a.com и b.com из контейнера не открыты");
});

test("после таймаута не меняется отчёт и не выполняются новые команды Firefox", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = session(
    saved("https://a.com/", { pinned: true, cookieStoreId: "firefox-container-1" }),
    saved("https://b.com/")
  );
  const browser = createMockBrowser({ initialStorage: { lastSession: original } });
  let finishCreate;
  browser.__tabsCreateImpl = ({ url, ...props }) => url === "https://a.com/"
    ? new Promise((resolve) => { finishCreate = () => resolve({ id: 8, url, ...props }); })
    : Promise.resolve({ id: 9, url, ...props });
  const win = openWin([openTab(3, "https://other.com/", { active: true })]);
  browser.__windowsGetAllImpl = async () => [win];
  const bg = load(browser);

  const pending = bg.restoreBackup("lastSession");
  await flush();
  assert.equal(bg._getIsRestoring(), true);

  t.mock.timers.tick(bg.RESTORE_TIMEOUT_MS);
  const report = await pending;
  const returned = structuredClone(report);
  assert.match(report.error, /timed out/);
  await bg.runSave();
  assert.deepEqual(browser.__storageData.lastSession, original);
  const { backups } = await bg.listBackups();
  const temporary = backups.find((copy) => copy.reason === "interrupted");
  assert.equal(temporary.tabs, 1);
  await assert.rejects(() => bg.restoreBackup(temporary.key), /предыдущую попытку/);

  finishCreate();
  await flush();
  assert.deepEqual(report, returned);
  assert.equal(browser.__calls.tabsUpdate.length, 0);
  assert.equal(browser.__calls.tabsMove.length, 0);
  assert.equal(bg._getIsRestoring(), false);
  assert.equal(browser.__storageData.lastSession.windows[0].tabs[0].url, "https://other.com/");
  assert.deepEqual(browser.__storageData["sessionBackup:event:0"].windows, original.windows);
});

test("сохранение: резко меньше вкладок — прошлый снимок уходит в копии до замены", async () => {
  const browser = createMockBrowser();
  let tabs = [1, 2, 3, 4, 5].map((n) => openTab(n, `https://t${n}.com/`));
  browser.__windowsGetAllImpl = async () => [openWin(tabs)];
  const bg = load(browser);

  await bg.captureSession();
  tabs = tabs.slice(0, 2);
  await bg.captureSession();

  assert.equal(browser.__storageData.lastSession.windows[0].tabs.length, 2);
  const { backups } = await bg.listBackups();
  const backup = backups.find((b) => b.reason === "shrink");
  assert.equal(backup.tabs, 5);
});

test("сохранение: закрыли одну-две вкладки — лишней копии нет", async () => {
  const browser = createMockBrowser();
  let tabs = [1, 2, 3, 4, 5].map((n) => openTab(n, `https://t${n}.com/`));
  browser.__windowsGetAllImpl = async () => [openWin(tabs)];
  const bg = load(browser);

  await bg.captureSession();
  tabs = tabs.slice(0, 3);
  await bg.captureSession();

  const { backups } = await bg.listBackups();
  assert.equal(backups.filter((b) => b.reason === "shrink").length, 0);
});

test("сохранение: сбой копии не мешает записи снимка", async () => {
  const browser = createMockBrowser();
  let tabs = [1, 2, 3, 4, 5].map((n) => openTab(n, `https://t${n}.com/`));
  browser.__windowsGetAllImpl = async () => [openWin(tabs)];
  browser.__storageSetImpl = async (obj) => {
    if (Object.keys(obj).some((k) => k.startsWith("sessionBackup:"))) throw new Error("диск");
  };
  const bg = load(browser);

  await bg.captureSession();
  tabs = tabs.slice(0, 1);
  await bg.captureSession();

  assert.equal(browser.__storageData.lastSession.windows[0].tabs.length, 1);
});

test("копии: кольцо не растёт, старые вытесняются, самая большая остаётся", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const browser = createMockBrowser();
  const bg = load(browser);

  t.mock.timers.setTime(1000);
  await bg.backupSession(session(...[1, 2, 3, 4, 5, 6, 7].map((n) => saved(`https://big${n}.com/`))), "startup");
  for (let i = 0; i < bg.BACKUP_RINGS.event + 5; i++) {
    t.mock.timers.setTime(2000 + i);
    await bg.backupSession(session(saved(`https://small${i}.com/`)), "startup");
  }

  const { backups } = await bg.listBackups();
  assert.equal(backups.length, bg.BACKUP_RINGS.event);
  assert.ok(backups.some((b) => b.tabs === 7), "самая большая копия цела");
  assert.ok(!backups.some((b) => b.savedAt === 2000), "самая старая из маленьких вытеснена");
});

test("копии: одинаковый снимок второй раз не копируется", async () => {
  const browser = createMockBrowser();
  const bg = load(browser);
  const s = session(saved("https://a.com/"));

  assert.equal(await bg.backupSession(s, "startup"), true);
  assert.equal(await bg.backupSession(s, "startup"), false);
});

test("копии: по таймеру только при изменениях, в своём кольце", async () => {
  const browser = createMockBrowser();
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://a.com/")])];
  const bg = load(browser);

  await bg.captureSession();
  assert.equal(await bg.backupTick(), true);
  await flush();
  assert.equal(await bg.backupTick(), false);

  const { backups } = await bg.listBackups();
  assert.equal(backups.filter((b) => b.reason === "timed").length, 1);
  assert.ok(Object.keys(browser.__storageData).some((k) => k.startsWith("sessionBackup:timed:")));
});

test("копии: следующий тик повторяет запись после временной ошибки", async () => {
  const browser = createMockBrowser();
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://a.com/")])];
  let attempts = 0;
  browser.__storageSetImpl = async (data) => {
    if (Object.keys(data).some((key) => key.startsWith("sessionBackup:timed:")) && ++attempts === 1) {
      throw new Error("временная ошибка записи");
    }
  };
  const bg = load(browser);
  await bg.captureSession();

  assert.equal(await bg.backupTick(), false);
  assert.equal(await bg.backupTick(), true);
  assert.equal(attempts, 2);
});

test("ручной возврат: только недостающее, в новом окне; открытые вкладки не трогаются", async () => {
  const browser = createMockBrowser({
    initialStorage: { "sessionBackup:event:0": { ...session(saved("https://open.com/"), saved("https://gone.com/", { active: true })), backedUpAt: 5, reason: "startup" } },
  });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://open.com/", { active: true })])];
  const bg = load(browser);

  const report = await bg.restoreBackup("sessionBackup:event:0");

  assert.equal(browser.__calls.windowsCreate.length, 1);
  assert.equal(browser.__calls.tabsUpdate[0][1].url, "https://gone.com/");
  assert.equal(report.total, 2);
  assert.equal(report.restored, 2);
  assert.deepEqual(browser.__calls.tabsRemove, []);
});

test("ручной возврат: чужой ключ хранилища не читается", async () => {
  const browser = createMockBrowser({ initialStorage: { favicons: { windows: [] } } });
  const bg = load(browser);

  await assert.rejects(() => bg.restoreBackup("favicons"), /Нет такой копии/);
});

test("ручной возврат: другая закреплённая вкладка не заменяет вкладку из копии", async () => {
  const original = session(saved("https://a.com/", { pinned: true }));
  const browser = createMockBrowser({ initialStorage: { "sessionBackup:event:0": original } });
  browser.__windowsGetAllImpl = async () => [openWin([openTab(1, "https://other.com/", { pinned: true })])];
  const bg = load(browser);

  const report = await bg.restoreBackup("sessionBackup:event:0");

  assert.equal(report.restored, 1);
  assert.equal(browser.__calls.windowsCreate.length, 1);
  assert.equal(browser.__calls.tabsUpdate[0][1].url, "https://a.com/");
});

test("ручной возврат: параллельный запрос сверяется с окнами после первого восстановления", async () => {
  const original = session(saved("https://a.com/"), saved("https://b.com/"));
  const browser = createMockBrowser({ initialStorage: { "sessionBackup:event:0": original } });
  const windows = [openWin([openTab(1, "https://other.com/")])];
  browser.__windowsGetAllImpl = async () => structuredClone(windows);
  browser.__windowsCreateImpl = async (_, win) => {
    windows.push(win);
    return structuredClone(win);
  };
  browser.__tabsUpdateImpl = async (id, props) => {
    const tab = windows.flatMap((win) => win.tabs).find((tab) => tab.id === id);
    return Object.assign(tab, props);
  };
  browser.__tabsCreateImpl = async (props) => {
    const tab = { id: 9999, ...props };
    windows.find((win) => win.id === props.windowId).tabs.push(tab);
    return tab;
  };
  const bg = load(browser);

  await Promise.all([bg.restoreBackup("sessionBackup:event:0"), bg.restoreBackup("sessionBackup:event:0")]);
  assert.equal(browser.__calls.windowsCreate.length, 1);
  assert.deepEqual(browser.__calls.tabsCreate.map((call) => call.url), ["https://b.com/"]);
});
