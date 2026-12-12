"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMockBrowser, loadBackground } = require("./mock-browser.js");

function freshTab(id = 1) {
  return { id, url: "about:newtab", title: "", pinned: false, active: true, status: "complete" };
}

function backupSession() {
  return {
    windows: [{ tabs: [{ url: "https://a.com", title: "A", pinned: false, active: true }] }],
    savedAt: Date.now(),
  };
}

test("checkAndRestoreOnStartup: восстанавливает, когда окно 'свежее' и есть резервная копия", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: backupSession() } });
  browser.__windowsGetAllImpl = async () => [{ id: 1, type: "normal", incognito: false, tabs: [freshTab(10)] }];
  const { checkAndRestoreOnStartup } = loadBackground(browser);

  await checkAndRestoreOnStartup();

  // Вкладка снимка возвращается отложенной, заглушка остаётся пустой вкладкой на виду.
  assert.equal(browser.__calls.tabsCreate[0].url, "https://a.com");
  assert.equal(browser.__calls.tabsCreate[0].discarded, true);
  assert.deepEqual(browser.__calls.tabsMove, [[10, { index: -1 }]]);
  assert.deepEqual(browser.__calls.tabsUpdate, [[10, { active: true }]]);
});

test("checkAndRestoreOnStartup: ничего не восстанавливает без резервной копии", async () => {
  const browser = createMockBrowser();
  browser.__windowsGetAllImpl = async () => [{ id: 1, type: "normal", incognito: false, tabs: [freshTab(10)] }];
  const { checkAndRestoreOnStartup } = loadBackground(browser);

  await checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsUpdate.length, 0);
  assert.equal(browser.__calls.tabsCreate.length, 0);
});

test("checkAndRestoreOnStartup: браузер запущен ссылкой — вкладка со ссылкой остаётся и на виду, сессия возвращается", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: backupSession() } });
  browser.__windowsGetAllImpl = async () => [
    { id: 1, type: "normal", incognito: false, tabs: [{ id: 10, url: "https://link.com", title: "", pinned: false, active: true, status: "complete" }] },
  ];
  const { checkAndRestoreOnStartup } = loadBackground(browser);

  await checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate.length, 1);
  assert.equal(browser.__calls.tabsCreate[0].url, "https://a.com");
  assert.deepEqual(browser.__calls.tabsRemove, [], "вкладку со ссылкой закрывать нельзя");
  assert.equal(browser.__calls.tabsUpdate.length, 0, "фокус остаётся на ссылке");
});

test("checkAndRestoreOnStartup: несколько пустых вкладок заменяются сессией", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: backupSession() } });
  browser.__windowsGetAllImpl = async () => [{ id: 1, type: "normal", incognito: false, tabs: [freshTab(10), freshTab(11)] }];
  const { checkAndRestoreOnStartup } = loadBackground(browser);

  await checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsCreate[0].url, "https://a.com");
  assert.deepEqual(browser.__calls.tabsRemove, [[11]], "одна пустая остаётся стартовой");
});

test("checkAndRestoreOnStartup: не-обычные окна (devtools/popup) не мешают распознать состояние как 'свежее'", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: backupSession() } });
  browser.__windowsGetAllImpl = async () => [
    { id: 1, type: "normal", incognito: false, tabs: [freshTab(10)] },
    { id: 2, type: "devtools", incognito: false, tabs: [{ id: 20, url: "about:devtools-toolbox", title: "", pinned: false, active: true, status: "complete" }] },
  ];
  const { checkAndRestoreOnStartup } = loadBackground(browser);

  await checkAndRestoreOnStartup();

  assert.equal(browser.__calls.tabsUpdate.length, 1, "восстановление должно сработать, несмотря на постороннее devtools-окно");
});

test("checkAndRestoreOnStartup: все окна уже восстановил сам Firefox — только новая пустая вкладка", async () => {
  const session = {
    windows: [
      { tabs: [{ url: "https://a.com", title: "A", pinned: false, active: true }] },
      { tabs: [{ url: "https://b.com", title: "B", pinned: false, active: true }] },
    ],
    savedAt: 1,
  };
  const browser = createMockBrowser({ initialStorage: { lastSession: session } });
  const open = (id, url) => ({ id, type: "normal", incognito: false, tabs: [{ id: id * 10, url, title: "", pinned: false, active: true, status: "complete" }] });
  browser.__windowsGetAllImpl = async () => [open(2, "https://b.com"), open(1, "https://a.com")];
  const { checkAndRestoreOnStartup } = loadBackground(browser);

  await checkAndRestoreOnStartup();

  assert.deepEqual(browser.__calls.tabsCreate, [{ windowId: 2, active: true }]);
  assert.equal(browser.__calls.windowsCreate.length, 0);
  assert.deepEqual(browser.__calls.tabsRemove, []);
});

test("checkAndRestoreOnStartup: в конце всегда пытается сохранить текущее состояние (runSave), без лишних повторных опросов", async () => {
  const browser = createMockBrowser({ initialStorage: { lastSession: backupSession() } });
  let getAllCalls = 0;
  browser.__windowsGetAllImpl = async () => {
    getAllCalls++;
    return [{ id: 1, type: "normal", incognito: false, tabs: [freshTab(10)] }];
  };
  const { checkAndRestoreOnStartup } = loadBackground(browser);

  await checkAndRestoreOnStartup();

  // Один вызов — сама проверка "свежести" окна; второй — финальный runSave().
  // Во время restoreSession повторного windows.getAll быть не должно: окна и
  // так уже переданы параметрами, а не переопрашиваются заново.
  assert.equal(getAllCalls, 2);
});

test("checkAndRestoreOnStartup: не падает и не логирует восстановление, если проверка бросает ошибку", async () => {
  const browser = createMockBrowser();
  browser.__windowsGetAllImpl = async () => {
    throw new Error("недоступно");
  };
  const bg = loadBackground(browser);

  await assert.doesNotReject(() => bg.checkAndRestoreOnStartup());
  bg._resetState(); // снять таймер повтора сохранения
});
