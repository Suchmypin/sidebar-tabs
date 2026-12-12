#!/usr/bin/env node
"use strict";

/*
 * Сквозные тесты плеера в настоящем Firefox (без зависимостей).
 *
 *   npm run e2e                       — все сценарии
 *   npm run e2e -- next pause         — только сценарии, в названии которых есть эти слова
 *   FIREFOX=/путь/к/firefox npm run e2e
 *
 * Что делает: копирует расширение во временную папку, дописывает в фон
 * e2e/hook.js, ставит копию во временный профиль (без подписи — нужен
 * Firefox Developer Edition / Nightly), запускает Firefox без окна,
 * поднимает HTTP-сервер с e2e/pages и прогоняет сценарии: открывает
 * страницы, жмёт кнопки плеера, проверяет, что фон показывает правду.
 *
 * Звук. Признак «вкладка звучит» (tab.audible) Firefox ставит, только когда
 * звук реально уходит в аудиосистему. Поэтому, если есть pactl
 * (PulseAudio/PipeWire), на время тестов создаётся пустой выход
 * (module-null-sink), и тестовый Firefox играет в него — динамики и
 * наушники молчат, системный выход по умолчанию не меняется. Без pactl
 * звук глушится внутри Firefox, а сценарии про tab.audible пропускаются.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const PAGES = path.join(__dirname, "pages");
const FIREFOX = process.env.FIREFOX || "firefox-developer-edition";
const EXT_ID = "minimal-tab-bar@local.ext";
const SHIP = ["manifest.json", "background.js", "shared", "content", "sidebar", "options", "icons", "plugins"];
const STEP_TIMEOUT_MS = 6000;

// ---------------------------------------------------------------- сервер

let latest = null;
const commands = [];
const results = new Map();
const pageLog = [];
let nextCmdId = 1;

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8" };

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/hook/state") {
    latest = JSON.parse(await readBody(req));
    return res.end("ok");
  }
  if (url.pathname === "/hook/cmd") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify(commands.shift() || {}));
  }
  if (url.pathname === "/hook/result") {
    const r = JSON.parse(await readBody(req));
    results.set(r.id, r);
    return res.end("ok");
  }
  if (url.pathname === "/hook/error") {
    console.error("  [hook]", await readBody(req));
    return res.end("ok");
  }
  if (url.pathname === "/page-log") {
    pageLog.push(decodeURIComponent(url.search.slice(1)));
    return res.end("ok");
  }
  const file = path.join(PAGES, path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(PAGES) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.statusCode = 404;
    return res.end("not found");
  }
  res.setHeader("content-type", TYPES[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
});

// ---------------------------------------------------------------- управление

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cmd(op, args = {}) {
  const id = nextCmdId++;
  commands.push({ id, op, ...args });
  const start = Date.now();
  while (!results.has(id)) {
    if (Date.now() - start > STEP_TIMEOUT_MS) throw new Error(`команда ${op} не выполнена за ${STEP_TIMEOUT_MS} мс`);
    await sleep(20);
  }
  const r = results.get(id);
  results.delete(id);
  if (!r.ok) throw new Error(`${op}: ${r.error}`);
  return r.value;
}

// Ждёт, пока predicate(состояние) не вернёт истину; describe — что ждём (для ошибки).
async function waitFor(describe, predicate, timeout = STEP_TIMEOUT_MS) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    if (latest) {
      last = latest;
      const value = predicate(latest);
      if (value) return value;
    }
    await sleep(50);
  }
  const audible = last ? last.tabs.filter((t) => t.audible).map((t) => t.id) : [];
  throw new Error(`не дождались: ${describe}\n    последние строки плеера: ${JSON.stringify(summary(last))}\n    звучащие вкладки: ${JSON.stringify(audible)}`);
}

// Утверждение, которое должно держаться всё время в течение ms (против мигания).
async function holds(describe, predicate, ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (latest && !predicate(latest)) {
      throw new Error(`нарушено: ${describe}\n    строки плеера: ${JSON.stringify(summary(latest))}`);
    }
    await sleep(40);
  }
}

function summary(state) {
  return state ? state.sessions.map((s) => ({ tab: s.tabId, frame: s.frameId, title: s.title, playing: s.playing, basic: !!s.basic, late: !!s.late, actions: s.actions, plugins: s.plugins })) : null;
}

const rowsOf = (state, tabId) => state.sessions.filter((s) => s.tabId === tabId);
const rowOf = (state, tabId) => rowsOf(state, tabId)[0];

let origin;
const page = (name, query = "") => `${origin}/${name}.html${query ? "?" + query : ""}`;

async function openPage(name, query) {
  return cmd("open", { url: page(name, query) });
}

// ---------------------------------------------------------------- сценарии

const scenarios = [];
// needsAudible — сценарий опирается на tab.audible (нужен пустой аудиовыход).
const scenario = (name, fn, opts = {}) => scenarios.push({ name, fn, ...opts });

scenario("плеер вне документа с треком и кнопками сайта: строка с названием, играет, есть «следующий»", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  const row = await waitFor("строка играющего трека", (s) => {
    const r = rowOf(s, tab);
    return r && r.playing && r.title === "Трек 1" && r;
  });
  if (!row.actions.includes("nexttrack")) throw new Error("нет кнопки «следующий»: " + row.actions);
  await cmd("close", { tabId: tab });
});

scenario("пауза и воспроизведение кнопкой: состояние из ответа страницы", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  const row = await waitFor("играет", (s) => rowOf(s, tab)?.playing && rowOf(s, tab));
  const ok = await cmd("control", { tabId: tab, frameId: row.frameId, action: "toggle" });
  if (!ok) throw new Error("команда не дошла до страницы");
  await waitFor("на паузе", (s) => rowOf(s, tab)?.playing === false);
  await holds("остаётся на паузе", (s) => rowOf(s, tab)?.playing === false, 1200);
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "toggle" });
  await waitFor("снова играет", (s) => rowOf(s, tab)?.playing === true);
  await cmd("close", { tabId: tab });
});

scenario("следующий трек новым плеером: название меняется, плеер не «встаёт на паузу»", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1&newPerTrack=1");
  const row = await waitFor("играет", (s) => rowOf(s, tab)?.playing && rowOf(s, tab));
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "nexttrack" });
  await waitFor("трек 2", (s) => rowOf(s, tab)?.title === "Трек 2");
  await holds("трек 2 играет без мигания паузы", (s) => rowOf(s, tab)?.playing === true, 1500);
  await cmd("close", { tabId: tab });
});

scenario("следующий трек в том же плеере (смена src)", async () => {
  const tab = await openPage("player", "mode=dom&meta=1&handlers=1");
  const row = await waitFor("играет", (s) => rowOf(s, tab)?.playing && rowOf(s, tab));
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "nexttrack" });
  await waitFor("трек 2", (s) => rowOf(s, tab)?.title === "Трек 2");
  await holds("трек 2 играет", (s) => rowOf(s, tab)?.playing === true, 1500);
  await cmd("close", { tabId: tab });
});

scenario("страница сама ставит на паузу — панель это видит", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitFor("играет", (s) => rowOf(s, tab)?.playing);
  await cmd("page", { tabId: tab, fn: "pause" });
  await waitFor("на паузе", (s) => rowOf(s, tab)?.playing === false);
  await cmd("close", { tabId: tab });
});

scenario("выключение звука кнопкой сайта: строка остаётся", async () => {
  const tab = await openPage("player", "mode=dom&meta=1&handlers=1");
  await waitFor("играет", (s) => rowOf(s, tab)?.playing);
  await cmd("page", { tabId: tab, fn: "mute" });
  await sleep(800);
  await holds("строка на месте и играет", (s) => rowOf(s, tab)?.playing === true, 1000);
  await cmd("close", { tabId: tab });
});

scenario("сайт игнорирует команду: панель показывает правду (играет), а не ожидание", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1&ignore=1");
  const row = await waitFor("играет", (s) => rowOf(s, tab)?.playing && rowOf(s, tab));
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "toggle" });
  await holds("всё ещё играет", (s) => rowOf(s, tab)?.playing === true, 1500);
  await cmd("close", { tabId: tab });
});

scenario("плеер в документе без Media Session: строка, пауза работает напрямую", async () => {
  const tab = await openPage("player", "mode=dom");
  const row = await waitFor("играет", (s) => rowOf(s, tab)?.playing && !rowOf(s, tab).basic && rowOf(s, tab));
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "toggle" });
  await waitFor("на паузе", (s) => rowOf(s, tab)?.playing === false);
  await cmd("close", { tabId: tab });
});

scenario("уход со страницы: строка исчезает", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitFor("играет", (s) => rowOf(s, tab)?.playing);
  await cmd("navigate", { tabId: tab, url: page("blank") });
  await waitFor("строки нет", (s) => rowsOf(s, tab).length === 0);
  await holds("и не появляется", (s) => rowsOf(s, tab).length === 0, 1500);
  await cmd("close", { tabId: tab });
});

scenario("закрытие вкладки: строка исчезает", async () => {
  const tab = await openPage("player", "mode=dom&meta=1");
  await waitFor("играет", (s) => rowOf(s, tab)?.playing);
  await cmd("close", { tabId: tab });
  await waitFor("строки нет", (s) => rowsOf(s, tab).length === 0);
});

scenario("выгрузка вкладки: строка исчезает", async () => {
  const tab = await openPage("player", "mode=dom&meta=1");
  await waitFor("играет", (s) => rowOf(s, tab)?.playing);
  await cmd("discard", { tabId: tab });
  await waitFor("строки нет", (s) => rowsOf(s, tab).length === 0);
  await cmd("close", { tabId: tab });
});

scenario("автовыгрузка: не трогает вкладки, где играет звук или видео, вкладки плеера на паузе и без звука", async () => {
  const playing = await openPage("player", "mode=dom&meta=1&ad=1");
  await waitFor("первая играет", (s) => rowOf(s, playing)?.playing);
  const muted = await openPage("player", "mode=dom&meta=1&ad=2");
  await waitFor("вторая играет", (s) => rowOf(s, muted)?.playing);
  await cmd("mute", { tabId: muted, muted: true });
  const paused = await openPage("player", "mode=dom&meta=1&ad=3");
  await waitFor("третья играет", (s) => rowOf(s, paused)?.playing);
  await cmd("page", { tabId: paused, fn: "pause" });
  await waitFor("третья на паузе", (s) => rowOf(s, paused) && !rowOf(s, paused).playing);
  const plain = await openPage("blank", "ad=4");
  const last = await cmd("open", { url: page("blank", "ad=5") });
  await sleep(500);
  const ids = await cmd("autoDiscardPreview", {});
  check(ids.includes(plain), "обычную давнюю вкладку не выгрузили бы", ids);
  for (const [name, id] of [["играющая", playing], ["без звука", muted], ["на паузе", paused]]) check(!ids.includes(id), `выгрузили бы ${name}`, ids);
  for (const tabId of [playing, muted, paused, plain, last]) await cmd("close", { tabId });
});

scenario("служебный: Firefox видит звук вкладки (tab.audible)", async () => {
  const tab = await openPage("player", "mode=dom&meta=1");
  await waitFor("вкладка звучит", (s) => s.tabs.find((t) => t.id === tab)?.audible);
  await cmd("close", { tabId: tab });
}, { needsAudible: true });

scenario("короткие звуки интерфейса не показываются", async () => {
  const tab = await openPage("sfx");
  await sleep(2500);
  await holds("нет настоящей строки", (s) => !rowsOf(s, tab).some((r) => !r.basic), 1000);
  await cmd("close", { tabId: tab });
});

scenario("беззвучное автовоспроизведение (превью) не показывается", async () => {
  const tab = await openPage("player", "mode=video&muted=1&loop=1");
  await sleep(2000);
  await holds("строки нет", (s) => rowsOf(s, tab).length === 0, 1000);
  await cmd("close", { tabId: tab });
});

scenario("Web Audio без плеера: простая строка, пока вкладка звучит; стихла — уходит", async () => {
  const tab = await openPage("webaudio");
  await waitFor("простая строка", (s) => rowOf(s, tab)?.basic && rowOf(s, tab).playing);
  await cmd("page", { tabId: tab, fn: "stop" });
  await waitFor("строка ушла", (s) => rowsOf(s, tab).length === 0, 8000);
  await cmd("close", { tabId: tab });
}, { needsAudible: true });

scenario("плеер внутри пустого (about:blank) фрейма", async () => {
  const tab = await openPage("iframe");
  await waitFor("строка фрейма", (s) => rowsOf(s, tab).some((r) => !r.basic && r.frameId !== 0 && r.playing));
  await cmd("close", { tabId: tab });
});

scenario("открытие панели (getMedia) не показывает «призраков» и сохраняет живые строки", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitFor("играет", (s) => rowOf(s, tab)?.playing);
  const list = await cmd("getMedia");
  if (!list.some((r) => r.tabId === tab && r.playing)) throw new Error("живая строка пропала: " + JSON.stringify(list));
  await cmd("close", { tabId: tab });
});

scenario("занятая страница (поток подолгу занят): строка не пропадает при сверке", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1&busy=1500");
  await waitFor("играет", (s) => rowOf(s, tab)?.playing);
  for (let i = 0; i < 4; i++) {
    const list = await cmd("getMedia");
    if (!list.some((r) => r.tabId === tab && !r.basic)) throw new Error(`сверка №${i + 1} выбросила живую строку: ` + JSON.stringify(summary({ sessions: list })));
    await sleep(500);
  }
  await cmd("close", { tabId: tab });
});

scenario("медленный сайт: команда ждёт реакции, ответ — уже новое состояние", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1&slow=900");
  const row = await waitFor("играет", (s) => rowOf(s, tab)?.playing && rowOf(s, tab));
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "toggle" });
  // Ответ на команду — уже после реакции сайта: сразу «на паузе».
  const now = rowOf(latest, tab);
  await waitFor("на паузе", (s) => rowOf(s, tab)?.playing === false, 600);
  if (now && now.playing) {
    await holds("на паузе без отката", (s) => rowOf(s, tab)?.playing === false, 1000);
  }
  await cmd("close", { tabId: tab });
});

scenario("обновление расширения при играющей музыке: строка возвращается, кнопки сайта честно помечены", async () => {
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitFor("играет с «следующим»", (s) => rowOf(s, tab)?.playing && rowOf(s, tab).actions.includes("nexttrack"));
  const before = latest.at;
  await cmd("reloadExt");
  await waitFor("фон перезапустился", (s) => s.at > before + 500, 15000);
  const row = await waitFor("строка с треком вернулась", (s) => rowOf(s, tab) && !rowOf(s, tab).basic && rowOf(s, tab), 8000);
  if (!row.actions.includes("nexttrack")) {
    throw new Error("кнопки сайта пропали после обновления: " + JSON.stringify(summary({ sessions: [row] })));
  }
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "nexttrack" });
  await waitFor("«следующий» после обновления работает", (s) => rowOf(s, tab)?.title === "Трек 2");
  await cmd("close", { tabId: tab });
});

scenario("обновление расширения: плагин подключается к уже открытой странице сайта", async () => {
  const LIKE = "e2e-like/like";
  const tab = await openPage("player", "mode=dom&meta=1&handlers=1&like=1");
  await waitFor("кнопка плагина", (s) => rowOf(s, tab)?.plugins?.[LIKE] === false);
  const before = latest.at;
  await cmd("reloadExt");
  await waitFor("фон перезапустился", (s) => s.at > before + 500, 15000);
  const row = await waitFor("кнопка плагина вернулась", (s) => rowOf(s, tab)?.plugins?.[LIKE] === false && rowOf(s, tab), 8000).catch((e) => { throw new Error(e.message + "\nDBG " + JSON.stringify(latest.dbg)); });
  await cmd("control", { tabId: tab, frameId: row.frameId, action: "plugin:" + LIKE });
  await waitPage("нажатие дошло до сайта", tab, (st) => st.liked);
  await cmd("close", { tabId: tab });
});

// ---------------------------------------------------------------- сценарии панели
//
// Настоящая панель (sidebar.html) в отдельном окне: проверяем то, что видит
// и нажимает пользователь, а не только состояние фона.

let panelOpened = false;
async function ensurePanel() {
  if (!panelOpened) {
    await cmd("uiOpen");
    panelOpened = true;
  }
}

async function waitUi(describe, predicate, timeout = STEP_TIMEOUT_MS) {
  const start = Date.now();
  let rows;
  while (Date.now() - start < timeout) {
    rows = await cmd("uiPlayer");
    const value = predicate(rows);
    if (value) return value;
    await sleep(80);
  }
  throw new Error(`панель: не дождались: ${describe}\n    строки панели: ${JSON.stringify(rows)}`);
}

async function waitPage(describe, tabId, predicate, timeout = STEP_TIMEOUT_MS) {
  const start = Date.now();
  let st;
  while (Date.now() - start < timeout) {
    st = await cmd("pageState", { tabId });
    if (predicate(st)) return st;
    await sleep(80);
  }
  throw new Error(`страница: не дождались: ${describe}\n    состояние: ${JSON.stringify(st)}`);
}

scenario("панель: кнопка паузы в строке реально ставит страницу на паузу, значок меняется", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitUi("строка с паузой", (rows) => rows.find((r) => r.tab === tab && r.playIcon === "pause" && r.title === "Трек 1"));
  await cmd("uiClick", { selector: `.pr[data-tab="${tab}"] .pl-play` });
  await waitPage("пауза на странице", tab, (st) => st.paused);
  await waitUi("значок «играть»", (rows) => rows.find((r) => r.tab === tab && r.playIcon === "play"));
  await cmd("uiClick", { selector: `.pr[data-tab="${tab}"] .pl-play` });
  await waitPage("снова играет", tab, (st) => !st.paused);
  await waitUi("значок «пауза»", (rows) => rows.find((r) => r.tab === tab && r.playIcon === "pause"));
  await cmd("close", { tabId: tab });
});

scenario("панель: эквалайзер следует за слышимым звуком, паузой и отключением звука", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitFor("вкладка звучит", (state) => rowOf(state, tab)?.audible);
  await cmd("uiActivate");
  const visible = (rows) => rows.find((row) => row.tab === tab)?.equalizer === true;
  const hidden = (rows) => rows.find((row) => row.tab === tab)?.equalizer === false;
  await waitUi("звук слышен", visible);
  await cmd("page", { tabId: tab, fn: "mute" });
  await waitUi("строка играет без звука", (rows) => hidden(rows) && rows.find((row) => row.tab === tab).playIcon === "pause");
  await cmd("page", { tabId: tab, fn: "unmute" });
  await waitUi("звук вернулся", visible);
  await cmd("mute", { tabId: tab, muted: true });
  await waitUi("вкладка заглушена в Firefox", hidden);
  await cmd("mute", { tabId: tab, muted: false });
  await waitUi("звук вкладки вернулся", visible);
  await cmd("page", { tabId: tab, fn: "pause" });
  await waitPage("страница на паузе", tab, (state) => state.paused);
  await waitUi("индикатор остановился на паузе", hidden);
  await cmd("close", { tabId: tab });
}, { needsAudible: true });

scenario("панель: прокрутка плеера плавно смешивает обложки и показывает последнюю выбранную", async () => {
  await ensurePanel();
  const openCover = (art) => openPage("demo", new URLSearchParams({ title: "Трек", play: "1", art }).toString());
  const first = await openCover("#f43f5e,#fb7185");
  await waitFor("первая обложка получена", (state) => rowOf(state, first)?.artwork);
  await cmd("uiActivate");
  await waitUi("первая строка", (rows) => rows.some((row) => row.tab === first));
  const stable = (layers) => layers.find((layer) => layer.opacity === 1 && layer.image !== "none");
  const initial = stable(await waitCmd("первая обложка видна", "uiPlayerCovers", {}, stable));
  const second = await openCover("#3b82f6,#60a5fa");
  await waitFor("вторая обложка получена", (state) => rowOf(state, second)?.artwork);
  const third = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitFor("третий трек играет", (state) => rowOf(state, third)?.playing);
  await cmd("uiActivate");
  const rows = await waitUi("три строки", (current) => current.filter((row) => [first, second, third].includes(row.tab)).length === 3 && current);
  const scroll = (deltaY) => cmd("uiWheel", { selector: "#player-list", deltaY });
  const direction = Math.sign(rows.findIndex((r) => r.tab === second) - rows.findIndex((r) => r.tab === first));
  await scroll(direction * 60);
  await waitCmd("старая обложка остаётся, новая появляется плавно", "uiPlayerCovers", {}, (layers) =>
    layers.some((layer) => layer.image === initial.image && layer.opacity === 1) &&
    layers.some((layer) => layer.image !== initial.image && layer.image !== "none" && layer.opacity > 0 && layer.opacity < 1));
  await scroll(direction * 60);
  await waitCmd("у трека без обложки видна стандартная подложка", "uiPlayerCovers", {}, (layers) =>
    layers.every((layer) => layer.opacity === 0 && layer.image === "none"));
  for (const tab of [first, second, third]) await cmd("close", { tabId: tab });
}, { needsAudible: true });

scenario("панель: барабан переключается с оставшегося на паузе трека на новый плеер", async () => {
  await ensurePanel();
  const old = await openPage("player", "mode=detached&meta=1&handlers=1");
  const row = await waitFor("старый трек играет", (state) => rowOf(state, old)?.playing && rowOf(state, old));
  await cmd("control", { tabId: old, frameId: row.frameId, action: "toggle" });
  await waitFor("старый трек остался на паузе", (state) => rowOf(state, old)?.playing === false);
  await cmd("uiActivate");
  await waitUi("старый трек в центре", (rows) => rows.some((r) => r.tab === old && r.center && r.playIcon === "play"));

  const fresh = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitFor("новый трек играет", (state) => rowOf(state, fresh)?.playing);
  await cmd("uiActivate");
  const centered = (rows, tab) => rows.filter((r) => r.center).length === 1 && rows.some((r) => r.center && r.tab === tab);
  await waitUi("новый трек занял центр", (rows) => rows.length === 2 && centered(rows, fresh));
  await waitCmd("барабан закончил поворот", "uiQuery", { selector: "#player" }, ([player]) =>
    player.cls.includes("wheel") && !player.cls.includes("spinning"));

  await cmd("uiWheel", { selector: "#player-list", deltaY: 60 });
  await waitUi("колесо вернуло старый трек в центр", (rows) => centered(rows, old));
  await cmd("uiWheel", { selector: "#player-list", deltaY: -60 });
  await waitUi("колесо снова выбрало новый трек", (rows) => centered(rows, fresh));
  await cmd("close", { tabId: fresh });
  await cmd("close", { tabId: old });
});

scenario("панель: сайт проигнорировал паузу — значок возвращается к правде", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1&ignore=1");
  await waitUi("строка с паузой", (rows) => rows.find((r) => r.tab === tab && r.playIcon === "pause"));
  await cmd("uiClick", { selector: `.pr[data-tab="${tab}"] .pl-play` });
  // Пульт ждёт реакции сайта до 1,5 с, потом показывает правду и говорит, что сайт не отреагировал.
  await waitUi("значок снова «пауза» (играет) и подсказка", (rows) => rows.find((r) => r.tab === tab && r.playIcon === "pause" && !r.pending && /не отреагировал/.test(r.note)), 4000);
  await cmd("close", { tabId: tab });
});

scenario("панель: колесо на себя (вниз) над громкостью — громче, от себя (вверх) — тише", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1");
  await waitUi("строка", (rows) => rows.find((r) => r.tab === tab));
  const sel = `.pr[data-tab="${tab}"] .vexp`;
  await cmd("uiWheel", { selector: sel, deltaY: -100 });
  await sleep(300);
  const quieter = await cmd("tabVolume", { tabId: tab });
  if (Math.abs(quieter - 0.95) > 1e-9) throw new Error("колесо вверх: ожидалось 0.95, стало " + quieter);
  await cmd("uiWheel", { selector: sel, deltaY: 100 });
  await sleep(300);
  const louder = await cmd("tabVolume", { tabId: tab });
  if (louder !== 1) throw new Error("колесо вниз: ожидалось 1, стало " + louder);
  await cmd("close", { tabId: tab });
});

scenario("панель: медленный сайт — значок паузы не откатывается, пока сайт думает", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1&slow=900");
  await waitUi("играет", (rows) => rows.find((r) => r.tab === tab && r.playIcon === "pause"));
  await cmd("uiClick", { selector: `.pr[data-tab="${tab}"] .pl-play` });
  const seen = [];
  const start = Date.now();
  while (Date.now() - start < 2200) {
    const r = (await cmd("uiPlayer")).find((x) => x.tab === tab);
    seen.push(r ? r.playIcon + (r.pending ? "*" : "") : "-");
    await sleep(60);
  }
  const icons = seen.map((x) => x.replace("*", ""));
  const first = icons.indexOf("play");
  if (first === -1 || icons.slice(first).includes("pause")) throw new Error("значок прыгал: " + seen.join(" "));
  if (!seen.some((x) => x.endsWith("*"))) throw new Error("не было видно, что команда выполняется: " + seen.join(" "));
  await waitPage("страница на паузе", tab, (st) => st.paused);
  await cmd("close", { tabId: tab });
});

scenario("панель: недоступная кнопка объясняет, почему", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=dom&meta=1");
  await waitUi("строка без «следующего»", (rows) => rows.find((r) => r.tab === tab && r.center && r.nextHidden));
  await cmd("uiClick", { selector: '#deck [data-act="nexttrack"]' });
  await waitUi("подсказка", (rows) => rows.find((r) => r.tab === tab && /не даёт переключать/.test(r.note)));
  await cmd("close", { tabId: tab });
});

scenario("панель: Web Audio — простая строка без кнопок сайта", async () => {
  await ensurePanel();
  const tab = await openPage("webaudio");
  await waitUi("простая строка", (rows) => rows.find((r) => r.tab === tab && r.playHidden && r.prevHidden && r.nextHidden));
  await cmd("close", { tabId: tab });
}, { needsAudible: true });

scenario("панель: закрыли вкладку — строки нет", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=dom&meta=1");
  await waitUi("строка", (rows) => rows.find((r) => r.tab === tab));
  await cmd("close", { tabId: tab });
  await waitUi("строки нет", (rows) => !rows.some((r) => r.tab === tab));
});

// ---------------------------------------------------------------- микрофон
//
// Поддельный микрофон Firefox даёт ровный тон, страница mic.html меряет
// громкость того, что получила. Громкость сравниваем с исходной по отношению.

const micOn = (s, tab) => s.tabs.find((t) => t.id === tab)?.mic;

async function openCall(query) {
  const tab = await openPage("mic", query);
  const st = await waitPage("сайт слышит микрофон", tab, (x) => x.rms > 0.01);
  await waitFor("Firefox видит микрофон вкладки", (s) => micOn(s, tab)).catch((e) => {
    throw new Error(e.message + "\n    sharing: " + JSON.stringify(latest.tabs.find((t) => t.id === tab)) + " page: " + JSON.stringify(st));
  });
  return { tab, base: st.rms };
}

scenario("микрофон: тише, выключить, включить — доходит до сайта", async () => {
  const { tab, base } = await openCall();
  if (!(await cmd("setMic", { tabId: tab, volume: 0.3 }))) throw new Error("настройка не применилась");
  await waitPage("в ~0.3 раза тише", tab, (x) => Math.abs(x.rms / base - 0.3) < 0.06);
  await cmd("setMic", { tabId: tab, muted: true });
  await waitPage("тишина", tab, (x) => x.rms < 0.001);
  await cmd("setMic", { tabId: tab, muted: false, volume: 1 });
  await waitPage("снова как было", tab, (x) => Math.abs(x.rms / base - 1) < 0.1);
  await cmd("close", { tabId: tab });
});

scenario("микрофон: для сайта дорожка выглядит настоящей, камера проходит как есть", async () => {
  const { tab } = await openCall("video=1");
  const st = await cmd("pageState", { tabId: tab });
  if (!st.label || !st.deviceId) throw new Error("нет label/deviceId: " + JSON.stringify(st));
  if (st.kinds.join() !== "audio,video") throw new Error("дорожки: " + st.kinds);
  await cmd("close", { tabId: tab });
});

scenario("микрофон: сайт остановил дорожку — микрофон освобождён", async () => {
  const { tab } = await openCall();
  await cmd("page", { tabId: tab, fn: "stop" });
  await waitFor("Firefox больше не видит микрофон", (s) => !micOn(s, tab));
  if (await cmd("setMic", { tabId: tab, volume: 0.5 })) throw new Error("настройка «применилась» к остановленному микрофону");
  await cmd("setMic", { tabId: tab, volume: 1 });
  await cmd("close", { tabId: tab });
});

scenario("микрофон: клон живёт после остановки оригинала, его остановка освобождает микрофон", async () => {
  const { tab, base } = await openCall();
  await cmd("setMic", { tabId: tab, volume: 0.5 });
  await cmd("page", { tabId: tab, fn: "cloneAndStop" });
  await sleep(300);
  await waitPage("клон звучит и слушается громкости", tab, (x) => Math.abs(x.rms / base - 0.5) < 0.08);
  if (!micOn(latest, tab)) throw new Error("микрофон освобождён раньше времени");
  await cmd("page", { tabId: tab, fn: "stop" });
  await waitFor("микрофон освобождён", (s) => !micOn(s, tab));
  await cmd("close", { tabId: tab });
});

scenario("микрофон: настройка вкладки переживает перезагрузку страницы", async () => {
  const { tab, base } = await openCall();
  await cmd("setMic", { tabId: tab, volume: 0.25 });
  await cmd("navigate", { tabId: tab, url: page("mic") + "?again=1" });
  await waitPage("новый захват сразу тише", tab, (x) => x.rms > 0 && Math.abs(x.rms / base - 0.25) < 0.06);
  await cmd("close", { tabId: tab });
});

async function waitControl(describe, selector, predicate) {
  const start = Date.now();
  let c;
  while (Date.now() - start < STEP_TIMEOUT_MS) {
    c = await cmd("uiControl", { selector });
    if (c && predicate(c)) return c;
    await sleep(80);
  }
  throw new Error(`панель: не дождались: ${describe}\n    регулятор: ${JSON.stringify(c)}`);
}

scenario("панель: значок микрофона — клик выключает, колесо меняет громкость, конец звонка прячет", async () => {
  await ensurePanel();
  const { tab, base } = await openCall();
  const sel = `[data-key="t${tab}"] .mic`;
  await waitControl("значок микрофона виден", sel, (c) => c.shown && c.icon === "mic" && !c.muted);
  await cmd("uiClick", { selector: sel + " .vicon" });
  await waitControl("значок «выключен»", sel, (c) => c.icon === "mic-off" && c.muted);
  await waitPage("сайт слышит тишину", tab, (x) => x.rms < 0.001);
  // Колесо от себя у выключенного — остаётся выключенным; на себя — включает на 5%.
  await cmd("uiWheel", { selector: sel + " .vicon", deltaY: 100 });
  await waitControl("включён на 5%", sel, (c) => c.icon === "mic" && c.pct === "5%");
  await waitPage("сайт слышит ~5%", tab, (x) => Math.abs(x.rms / base - 0.05) < 0.03);
  await cmd("page", { tabId: tab, fn: "stop" });
  await waitControl("значок спрятан", sel, (c) => !c.shown);
  await cmd("close", { tabId: tab });
});

scenario("панель: у вкладки со звонком видны и микрофон, и звук", async () => {
  await ensurePanel();
  for (const query of ["play=1", ""]) {
    const { tab } = await openCall(query);
    const row = `[data-key="t${tab}"]`;
    await waitControl("значок микрофона", row + " .mic", (c) => c.shown);
    await waitControl("значок звука (" + (query || "тихий звонок") + ")", row + " .audio", (c) => c.shown);
    await cmd("close", { tabId: tab });
  }
}, { needsAudible: true });

// ---------------------------------------------------------------- плагины

const LIKE = "e2e-like/like";

scenario("плагин: кнопка сайта в строке плеера, нажатие доходит до сайта и возвращает новое состояние", async () => {
  const tab = await openPage("player", "mode=dom&meta=1&handlers=1&like=1");
  const row = await waitFor("строка с кнопкой плагина", (s) => rowOf(s, tab)?.plugins?.[LIKE] === false && rowOf(s, tab));
  if ((await cmd("control", { tabId: tab, frameId: row.frameId, action: "plugin:" + LIKE })) !== true) {
    throw new Error("команда плагина не подтвердилась");
  }
  if (rowOf(latest, tab)?.plugins?.[LIKE] !== true) await waitFor("кнопка активна", (s) => rowOf(s, tab)?.plugins?.[LIKE] === true);
  await waitPage("сайт отметил «нравится»", tab, (st) => st.liked);
  await cmd("close", { tabId: tab });
});

scenario("плагин: выключили — кнопки нет; включили — появляется без перезагрузки страницы", async () => {
  const tab = await openPage("player", "mode=dom&meta=1&handlers=1&like=1");
  await waitFor("кнопка есть", (s) => rowOf(s, tab)?.plugins?.[LIKE] === false);
  await cmd("setPlugin", { plugin: "e2e-like", enabled: false });
  try {
    await waitFor("кнопки нет", (s) => rowOf(s, tab) && !(LIKE in rowOf(s, tab).plugins));
    const other = await openPage("player", "mode=dom&meta=1&handlers=1&like=1");
    await waitFor("строка новой вкладки", (s) => rowOf(s, other)?.playing);
    await holds("в новой вкладке плагин не подключён", (s) => !(LIKE in (rowOf(s, other)?.plugins || {})), 1000);
    await cmd("close", { tabId: other });
  } finally {
    await cmd("setPlugin", { plugin: "e2e-like", enabled: true });
  }
  await waitFor("кнопка вернулась", (s) => rowOf(s, tab)?.plugins?.[LIKE] === false);
  await cmd("close", { tabId: tab });
});

scenario("панель: кнопка плагина в строке плеера — значок плагина, нажатие меняет его", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=dom&meta=1&handlers=1&like=1");
  await waitUi("строка в центре", (rows) => rows.find((r) => r.tab === tab && r.center));
  const sel = `.pr[data-tab="${tab}"] [data-key="${LIKE}"]`;
  await waitControlPlain("кнопка в пульте", sel, (b) => b && !b.on && /like\.svg/.test(b.icon) && b.title === "Нравится");
  await cmd("uiClick", { selector: sel });
  await waitControlPlain("кнопка активна", sel, (b) => b && b.on && /liked\.svg/.test(b.icon) && b.title === "Уже нравится");
  await waitPage("сайт отметил", tab, (st) => st.liked);
  await cmd("close", { tabId: tab });
});

const VK = "vk-favorite/add";

for (const [name, query] of [["блок плеера", ""], ["только список треков", "noplayer=1"]]) {
  scenario(`плагин ВК (${name}): кнопка про играющий трек, а не про первую строку`, async () => {
    const tab = await openPage("vk", query);
    const row = await waitFor("кнопка «в мою музыку» не нажата", (s) => rowOf(s, tab)?.plugins?.[VK] === false && rowOf(s, tab));
    await cmd("control", { tabId: tab, frameId: row.frameId, action: "plugin:" + VK });
    const st = await waitPage("Seabird добавлен", tab, (x) => x.Seabird === true);
    if (st["Другой трек"] !== true || st["Ещё один"] !== false) throw new Error("задеты чужие треки: " + JSON.stringify(st));
    await waitFor("кнопка нажата", (s) => rowOf(s, tab)?.plugins?.[VK] === true);
    await cmd("close", { tabId: tab });
  });
}

async function waitControlPlain(describe, selector, predicate) {
  const start = Date.now();
  let b;
  while (Date.now() - start < STEP_TIMEOUT_MS) {
    b = await cmd("uiButton", { selector });
    if (predicate(b)) return b;
    await sleep(80);
  }
  throw new Error(`панель: не дождались: ${describe}\n    кнопка: ${JSON.stringify(b)}`);
}

// ---------------------------------------------------------------- запуск

// ---------------------------------------------------------------- 5.14: недавно закрытые, дубликаты, контейнеры, правила, скорость, клавиши

// Повторяет команду, пока predicate(ответ) не вернёт истину.
async function waitCmd(describe, op, args, predicate, timeout = STEP_TIMEOUT_MS) {
  const start = Date.now();
  let value;
  while (Date.now() - start < timeout) {
    value = await cmd(op, args);
    if (predicate(value)) return value;
    await sleep(80);
  }
  throw new Error(`не дождались: ${describe}\n    получено: ${JSON.stringify(value)}`);
}

function check(ok, what, value) {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(value)}`);
}

scenario("панель: группа рисуется строкой с папкой, вкладки группы видны, сворачивание закрывает папку", async () => {
  await ensurePanel();
  // Панель в e2e — вкладка в том же окне: новые вкладки открываем в фоне, иначе
  // она уйдёт на задний план и перестанет рисоваться.
  const a = await cmd("open", { url: page("blank", "folder=a"), active: false });
  const b = await cmd("open", { url: page("blank", "folder=b"), active: false });
  const gid = await cmd("groupTabs", { tabIds: [a, b], title: "папка" });
  const open = await waitCmd("строка группы с папкой", "uiQuery", { selector: `[data-key="g${gid}"]` }, (r) => r.length === 1);
  check(!open[0].cls.includes("collapsed"), "группа развёрнута", open);
  await waitCmd("в строке есть папка", "uiQuery", { selector: `[data-key="g${gid}"] .folder .f-front` }, (r) => r.length === 1);
  await waitCmd("вкладки группы видны", "uiQuery", { selector: `[data-key="t${a}"], [data-key="t${b}"]` }, (r) => r.length === 2);
  // Состояние переключается ровно один раз: двойное переключение видно как рывок.
  for (const expected of ["group collapsed", "group"]) {
    const trace = await cmd("uiFolderTrace", { gid });
    if (process.env.FOLDER_TRACE) console.log(JSON.stringify(trace));
    check(trace.classes.join() === expected, "папка переключилась один раз", trace.classes);
  }
  await cmd("close", { tabId: a });
  await cmd("close", { tabId: b });
});

scenario("дубликаты: значок у копий, кнопка сверху закрывает лишние, активная копия остаётся", async () => {
  await ensurePanel();
  const url = page("blank", "dup=" + Date.now());
  const a = await cmd("open", { url });
  const b = await cmd("open", { url: url + "#copy" });
  await waitCmd("кнопка дубликатов со счётчиком 1", "uiQuery", { selector: "#tb-dups" }, (r) => r[0] && r[0].shown && r[0].text === "1");
  await waitCmd("значок у обеих копий", "uiQuery", { selector: ".tab.has-dup" }, (r) => r.length === 2);
  await cmd("uiClick", { selector: "#tb-dups" });
  await waitFor("закрыта неактивная копия", (s) => !s.tabs.some((t) => t.id === a) && s.tabs.some((t) => t.id === b));
  await waitCmd("кнопка спряталась", "uiQuery", { selector: "#tb-dups" }, (r) => r[0] && !r[0].shown);
  await cmd("close", { tabId: b });
});

scenario("недавно закрытые: закрытая вкладка видна в блоке, клик возвращает её", async () => {
  await ensurePanel();
  await cmd("setSettings", { settings: { closedOpen: true } });
  const url = page("blank", "closed=" + Date.now());
  const tab = await cmd("open", { url });
  await waitFor("страница загрузилась", (s) => s.tabs.some((t) => t.id === tab && t.status === "complete"));
  await cmd("close", { tabId: tab });
  await waitCmd("строка сверху блока", "uiQuery", { selector: "#closed .ctab" }, (r) => r[0] && r[0].title.includes(url) && r[0].text.includes("Пустая страница"));
  await cmd("uiClick", { selector: "#closed .ctab" });
  const back = await waitFor("вкладка вернулась", (s) => s.tabs.find((t) => t.url === url));
  await waitCmd("и ушла из блока", "uiQuery", { selector: "#closed .ctab" }, (r) => !r.some((x) => x.title.includes(url)));
  await cmd("close", { tabId: back.id });
  await cmd("setSettings", { settings: {} });
});

scenario("автогруппировка: новые вкладки подходящего адреса попадают в одну группу правила, остальные — нет", async () => {
  await cmd("setSettings", { settings: { groupRules: [{ pattern: "127.0.0.1/blank.html", group: "E2E правило", color: "purple" }] } });
  const a = await cmd("open", { url: page("blank", "rule=1") });
  const info = await waitCmd("вкладка в группе правила", "tabInfo", { tabId: a }, (t) => t && t.group && t.group.title === "E2E правило" && t.group.color === "purple");
  const b = await cmd("open", { url: page("blank", "rule=2") });
  await waitCmd("вторая — в ту же группу", "tabInfo", { tabId: b }, (t) => t && t.groupId === info.groupId);
  const c = await cmd("open", { url: page("nope") });
  await sleep(600);
  const other = await cmd("tabInfo", { tabId: c });
  check(other.groupId === -1, "чужой адрес попал в группу", other);
  for (const tabId of [a, b, c]) await cmd("close", { tabId });
  await cmd("setSettings", { settings: {} });
});

scenario("закрыли активную вкладку в группе: переход на пустую вкладку вне групп, а не на соседку из группы", async () => {
  await cmd("setSettings", { settings: { groupRules: [{ pattern: "127.0.0.1/blank.html", group: "E2E выход", color: "blue" }] } });
  // Панель в e2e — вкладка в том же окне: в конце возвращаем её на передний
  // план, иначе фоновая вкладка не рисуется и следующие сценарии её не видят.
  const before = await cmd("activeTab", {});
  const a = await cmd("open", { url: page("blank", "leave=1") });
  const info = await waitCmd("первая в группе", "tabInfo", { tabId: a }, (t) => t && t.group && t.group.title === "E2E выход");
  const b = await cmd("open", { url: page("blank", "leave=2") });
  await waitCmd("вторая в той же группе и активна", "tabInfo", { tabId: b }, (t) => t && t.groupId === info.groupId && t.active);
  await cmd("close", { tabId: b });
  const now = await waitCmd(
    "активна пустая вкладка вне групп",
    "activeTab",
    {},
    (t) => t && t.id !== a && t.groupId === -1 && /^about:(newtab|blank|home)$/.test(t.url)
  );
  await sleep(400);
  const still = await cmd("activeTab", {});
  check(still && still.id === now.id, "активная вкладка сменилась обратно", still);
  if (before) await cmd("activate", { tabId: before.id });
  await cmd("close", { tabId: a });
  if (!before || now.id !== before.id) await cmd("close", { tabId: now.id });
  await cmd("setSettings", { settings: {} });
});

scenario("скорость: значок в пульте, колесо и меню меняют скорость страницы, следующий трек её сохраняет", async () => {
  await ensurePanel();
  const tab = await openPage("player", "mode=detached&meta=1&handlers=1&newPerTrack=1");
  await waitFor("играет, скорость можно менять", (s) => rowOf(s, tab)?.playing && rowOf(s, tab).canRate);
  await waitCmd("значок 1×", "uiQuery", { selector: "#deck-rate" }, (r) => r[0] && r[0].shown && r[0].text === "1×");
  await cmd("uiWheel", { selector: "#deck-rate", deltaY: 100 });
  await waitPage("страница играет на 1,25×", tab, (x) => x.rate === 1.25);
  await waitCmd("значок 1,25×", "uiQuery", { selector: "#deck-rate" }, (r) => r[0].text === "1,25×" && r[0].cls.includes("changed"));
  await cmd("uiClick", { selector: "#deck-rate" });
  await cmd("uiMenuClick", { label: "2×" });
  await waitPage("2× из меню", tab, (x) => x.rate === 2);
  await cmd("page", { tabId: tab, fn: "next" });
  await waitPage("новый плеер следующего трека — тоже 2×", tab, (x) => x.track === 2 && x.rate === 2 && !x.paused);
  await cmd("command", { name: "speed-reset" });
  await waitPage("команда «обычная скорость»", tab, (x) => x.rate === 1);
  await cmd("close", { tabId: tab });
});

// Сайт с одним плеером на все треки: новый src (и load()) сбрасывает скорость
// к defaultPlaybackRate — это не выбор сайта, выбранная в панели должна остаться.
for (const [how, params] of [["новый src", ""], ["новый src и load()", "&load=1"]]) {
  scenario(`скорость: один плеер на все треки (${how}) — следующий трек играет с выбранной скоростью`, async () => {
    await ensurePanel();
    const tab = await openPage("player", "mode=dom&meta=1&handlers=1" + params);
    await waitFor("играет, скорость можно менять", (s) => rowOf(s, tab)?.playing && rowOf(s, tab).canRate);
    await waitCmd("значок 1×", "uiQuery", { selector: "#deck-rate" }, (r) => r[0] && r[0].shown && r[0].text === "1×");
    await cmd("uiClick", { selector: "#deck-rate" });
    await cmd("uiMenuClick", { label: "1,5×" });
    await waitPage("1,5× из меню", tab, (x) => x.rate === 1.5);
    await cmd("page", { tabId: tab, fn: "next" });
    await waitPage("тот же плеер на следующем треке — тоже 1,5×", tab, (x) => x.track === 2 && x.rate === 1.5 && !x.paused && x.t > 0.3);
    // Скорость не откатывается позже (поздний ratechange сброса).
    for (const until = Date.now() + 600; Date.now() < until; await sleep(80)) {
      const x = await cmd("pageState", { tabId: tab });
      check(x.rate === 1.5, "скорость откатилась", x);
    }
    await waitCmd("значок 1,5×", "uiQuery", { selector: "#deck-rate" }, (r) => r[0].text === "1,5×");
    await cmd("command", { name: "speed-reset" });
    await waitPage("команда «обычная скорость»", tab, (x) => x.rate === 1);
    await cmd("close", { tabId: tab });
  });
}

scenario("контейнеры: полоска у вкладки, автосохранение помнит контейнер, «Открыть в контейнере» переоткрывает", async () => {
  await ensurePanel();
  const store = await cmd("createContainer", { name: "E2E", color: "orange" });
  try {
    const url = page("blank", "ctx=" + Date.now());
    const tab = await cmd("openIn", { url, cookieStoreId: store });
    await waitCmd("полоска и подсказка контейнера", "uiQuery", { selector: `[data-key="t${tab}"]` }, (r) => r[0] && r[0].cls.includes("ctx") && r[0].title.includes("Контейнер «E2E»"));
    await waitCmd("контейнер в снимке сессии", "storage", { key: "lastSession" }, (s) => s && s.windows.some((w) => w.tabs.some((t) => t.url === url && t.cookieStoreId === store)));
    await cmd("uiCall", { fn: "reopenInContainer", args: [[tab], "firefox-default"] });
    const again = await waitFor("старая закрыта, страница открыта заново", (s) => !s.tabs.some((t) => t.id === tab) && s.tabs.find((t) => t.url === url));
    const info = await cmd("tabInfo", { tabId: again.id });
    check(info.cookieStoreId === "firefox-default", "переоткрыта не без контейнера", info);
    await cmd("close", { tabId: again.id });
  } finally {
    await cmd("removeContainer", { cookieStoreId: store }).catch(() => {});
  }
});

scenario("горячие клавиши: свои команды с сочетаниями, стандартные клавиши Firefox — в меню панели", async () => {
  await ensurePanel();
  const list = await cmd("commands");
  const mic = list.find((c) => c.name === "toggle-mic");
  check(mic && mic.shortcut === "Ctrl+Alt+M", "toggle-mic", mic);
  const items = await cmd("uiCall", { fn: "newTabMenu" });
  check(items[0].shortcut === "Ctrl+T", "«Новая вкладка» в меню", items[0]);
  check((await cmd("uiCall", { fn: "keyHint", args: ["speed-up"] })) === "Ctrl+Alt+.", "подсказка speed-up", null);
});

// Последним: страница настроек открывается вкладкой и забирает фокус окна.
scenario("настройки: правило сохраняется, сочетание назначается с клавиатуры и сразу видно в панели", async () => {
  await ensurePanel();
  await cmd("optionsOpen");
  await cmd("optionsAddRule", { pattern: "example.org", group: "Пример" });
  await waitCmd("правило в storage", "storage", { key: "settings" }, (s) => s && (s.groupRules || []).some((r) => r.pattern === "example.org" && r.group === "Пример"));
  await cmd("optionsRecord", { name: "media-next", code: "KeyN", key: "т", ctrl: true, alt: true });
  await waitCmd("Firefox принял сочетание", "commands", {}, (l) => l.find((c) => c.name === "media-next").shortcut === "Ctrl+Alt+N");
  await waitCmd("кнопка показывает новое сочетание", "optionsQuery", { selector: '.shortcut[data-name="media-next"] .kbd' }, (r) => r[0] && r[0].text === "Ctrl+Alt+N");
  await waitCmd("панель знает новое сочетание", "uiCall", { fn: "keyHint", args: ["media-next"] }, (h) => h === "Ctrl+Alt+N");
  await cmd("optionsRecord", { name: "media-prev", code: "KeyN", key: "т", ctrl: true, alt: true });
  await waitCmd("занятое сочетание — ошибка, а не замена", "optionsQuery", { selector: '.shortcut[data-name="media-prev"] .shortcut-error' }, (r) => r[0] && !r[0].hidden && r[0].text.includes("Уже назначено"));
  await cmd("setSettings", { settings: {} });
});

scenario("настройки: каждый переключатель и список сохраняются и переживают перезагрузку страницы", async () => {
  await cmd("setSettings", { settings: {} });
  await cmd("optionsOpen");
  const start = await cmd("optionsValues");
  const want = {};
  for (const [key, value] of Object.entries(start)) {
    if (typeof value === "boolean") {
      await cmd("optionsSet", { key });
      want[key] = !value;
    } else {
      const next = key === "closedCount" ? "25" : key === "autoDiscardMinutes" ? "60" : value;
      await cmd("optionsSet", { key, value: next });
      want[key] = next;
    }
    await sleep(150);
  }
  const stored = await waitCmd("всё в storage", "storage", { key: "settings" }, (s) =>
    s && Object.entries(want).every(([k, v]) => String(s[k]) === String(v))
  ).catch(async (e) => { throw new Error(e.message + "\nхотели " + JSON.stringify(want) + "\nв storage " + JSON.stringify(await cmd("storage", { key: "settings" }))); });
  await cmd("optionsReload");
  const after = await cmd("optionsValues");
  check(Object.entries(want).every(([k, v]) => String(after[k]) === String(v)), "после перезагрузки страница показывает другое", { want, after, stored });
  await cmd("setSettings", { settings: {} });
});

scenario("оформление: готовая тема из настроек сразу перекрашивает панель, «Как в Firefox» возвращает цвета темы", async () => {
  await ensurePanel();
  await cmd("setSettings", { settings: {} });
  await cmd("optionsOpen");
  // С правилом автогруппировки на странице (у его кружков тоже есть цвета).
  await cmd("optionsAddRule", { pattern: "example.net", group: "Тема" });
  await cmd("optionsPreset", { preset: "midnight" });
  await waitCmd("в storage цвета «Полночи»", "storage", { key: "settings" }, (s) => s && s.colors && s.colors.bg === "#13141f" && s.colors.accent === "#b48cff");
  await waitCmd("панель с фоном «Полночи»", "uiVar", { name: "--bg" }, (v) => v === "#13141f");
  await waitCmd("и акцентом", "uiVar", { name: "--accent" }, (v) => v === "#b48cff");
  await cmd("optionsPreset", { preset: "firefox" });
  await waitCmd("свой фон снят", "uiVar", { name: "--bg" }, (v) => v !== "#13141f");
  await cmd("setSettings", { settings: {} });
});

scenario("настройки: плагин выключается и снова включается переключателем в блоке «Плагины»", async () => {
  await cmd("optionsOpen");
  await waitCmd("плагин в списке", "optionsQuery", { selector: `[data-plugin="e2e-like"]` }, (r) => r.length === 1);
  await cmd("optionsPlugin", { plugin: "e2e-like" });
  await waitCmd("выключен", "storage", { key: "pluginsEnabled" }, (s) => s && s["e2e-like"] === false);
  await waitCmd("переключатель обновился", "optionsQuery", { selector: `[data-plugin="e2e-like"]` }, (r) => r.length === 1);
  await cmd("optionsPlugin", { plugin: "e2e-like" });
  await waitCmd("снова включён", "storage", { key: "pluginsEnabled" }, (s) => s && s["e2e-like"] === true);
});

// Пустой аудиовыход на время тестов. Возвращает функцию удаления или null.
function createNullSink() {
  const { spawnSync } = require("node:child_process");
  const r = spawnSync("pactl", ["load-module", "module-null-sink", "sink_name=tabbar_e2e", "sink_properties=device.description=tab-bar-e2e"], {
    encoding: "utf8",
  });
  if (r.status !== 0) return null;
  const id = r.stdout.trim();
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    spawnSync("pactl", ["unload-module", id]);
  };
}

scenario("фон панели: большая картинка уменьшается, настройки сразу видны в панели, «Убрать» убирает", async () => {
  await ensurePanel();
  await cmd("setSettings", { settings: {} });
  await cmd("optionsOpen");
  const file = await cmd("optionsBackgroundFile");
  check(file.prefix === "data:image/webp" && file.width === 1600 && file.height === 500, "картинка уменьшена", file);
  await waitCmd("картинка в панели", "uiBackground", {}, (b) => !b.hidden && b.image.startsWith('url("data:image/webp') && b.z === "-1");
  await cmd("setSettings", { settings: { background: { opacity: 60, blur: 4, brightness: 80 } } });
  await waitCmd("настройки применились", "uiBackground", {}, (b) => b.opacity === "0.6" && b.filter.includes("blur(4px)") && b.filter.includes("brightness(0.8)"));
  await cmd("optionsBackgroundRemove");
  await waitCmd("картинка убрана", "uiBackground", {}, (b) => b.hidden);
  await cmd("setSettings", { settings: {} });
});

scenario("настройки: кнопки-значки — только Lucide, без символов вместо значков", async () => {
  await cmd("optionsOpen");
  const icons = await cmd("optionsIcons");
  check(icons.count >= 3, "кнопки найдены", icons);
  check(icons.broken.length === 0, "все кнопки со значком", icons.broken);
});

// ---------------------------------------------------------------- перезапуски
//
// Самые последние: браузер перезапускается на том же профиле. Моки здесь не
// помогут: потери сессии случались именно на стыке с настоящим Firefox.

const sessionUrl = (name) => page("blank", "session=" + name);

async function sessionTabs() {
  return (await cmd("tabsAll")).filter((t) => t.url.includes("session="));
}

async function openSession(prefix) {
  const urls = ["pin1", "pin2", "a", "b", "c", "d"].map((n) => sessionUrl(prefix + n));
  const ids = [];
  for (const url of urls) ids.push(await cmd("open", { url }));
  await cmd("pin", { tabId: ids[0] });
  await cmd("pin", { tabId: ids[1] });
  await cmd("groupTabs", { tabIds: [ids[3], ids[4]], title: prefix + "группа" });
  await waitCmd("снимок записан", "storage", { key: "lastSession" }, (s) => {
    const all = s ? s.windows.flatMap((w) => w.tabs) : [];
    return urls.every((u) => all.some((t) => t.url === u)) && all.filter((t) => t.pinned && t.url.includes(prefix + "pin")).length === 2 && all.filter((t) => t.groupKey !== undefined && t.url.includes(prefix)).length === 2;
  }, 20000);
  return urls;
}

// Вся сессия на месте, без копий; порядок — при штатном закрытии. После аварии
// Firefox сам возвращает устаревший снимок, и его вкладки остаются на своих местах.
async function checkSession(prefix, urls, strictOrder = true) {
  const tabs = await waitCmd("вкладки вернулись", "tabsAll", {}, (all) => urls.every((u) => all.some((t) => t.url === u)) && all, 25000);
  const mine = tabs.filter((t) => t.url.includes("session=" + prefix)).sort((a, b) => a.index - b.index);
  check(mine.length === urls.length, "нет копий и потерь", mine.map((t) => t.url));
  if (strictOrder) check(mine.map((t) => t.url).join() === urls.join(), "порядок как был", mine.map((t) => t.url));
  const pinned = mine.filter((t) => t.pinned).map((t) => t.url).sort();
  check(pinned.join() === urls.filter((u) => u.includes("pin")).sort().join(), "закреплённые закреплены", mine);
  const grouped = mine.filter((t) => t.group === prefix + "группа").map((t) => t.url).sort();
  check(grouped.join() === [sessionUrl(prefix + "b"), sessionUrl(prefix + "c")].sort().join(), "группа цела", mine);
  return mine;
}

async function currentUrls() {
  return (await sessionTabs()).filter((t) => t.url.includes("session=x")).sort((a, b) => a.index - b.index).map((t) => t.url);
}

async function waitSaved(urls) {
  await waitCmd("сессия записана", "storage", { key: "lastSession" }, (s) => s && urls.every((u) => s.windows.some((w) => w.tabs.some((t) => t.url === u))), 25000);
}

scenario("перезапуск: браузер закрыт как обычно — закреплённые, группа и обычные вкладки возвращаются, дважды подряд, без копий", async () => {
  await cmd("soloWindow");
  panelOpened = false;
  const urls = await openSession("x");
  await restartFirefox("close");
  const first = await checkSession("x", urls);
  check(first.every((t) => !t.active), "ни одна вкладка сессии не открыта", first);
  check(first.filter((t) => !t.pinned).every((t) => t.discarded), "вкладки сессии не загружаются", first);
  const start = async () => {
    const all = await waitCmd("есть активная вкладка", "tabsAll", {}, (l) => l.some((t) => t.active));
    const active = all.find((t) => t.active);
    check(/^about:(newtab|home|blank)$/.test(active.url), "на виду пустая вкладка", active);
    const blanks = all.filter((t) => /^about:(newtab|home|blank)$/.test(t.url));
    check(blanks.length === 1, "пустая вкладка одна", blanks);
    check(active.index === Math.max(...all.map((t) => t.index)), "пустая вкладка в конце", all);
    check(!active.group, "пустая вкладка вне групп", active);
  };
  await start();
  await waitSaved(urls);
  await restartFirefox("close");
  await checkSession("x", urls);
  await start();
  await waitSaved(urls);
  const { backups } = await cmd("listBackups");
  check(backups.some((b) => b.reason === "startup" && b.tabs >= urls.length), "копия запуска есть", backups);
});

scenario("перезапуск: файл расширения заменили при закрытом браузере (onStartup не приходит) — сессия возвращается", async () => {
  const urls = await currentUrls();
  check(urls.length === 6, "сессия предыдущего сценария на месте", urls);
  await restartFirefox("close", [], bumpExtensionVersion);
  await checkSession("x", urls);
  await waitSaved(urls);
});

scenario("перезапуск: браузер запущен ссылкой — ссылка на виду, сессия рядом", async () => {
  const urls = await currentUrls();
  const link = sessionUrl("link");
  await restartFirefox("close", [link]);
  await checkSession("x", urls);
  const tabs = await cmd("tabsAll");
  const opened = tabs.filter((t) => t.url === link);
  check(opened.length === 1 && opened[0].active, "вкладка со ссылкой активна", tabs);
  await waitSaved(urls);
});

scenario("перезапуск: аварийное завершение — сессия цела, вкладки не удваиваются", async () => {
  const urls = await currentUrls();
  await restartFirefox("SIGKILL");
  await checkSession("x", urls, false);
  await waitSaved(urls);
});

scenario("перезапуск: завершение по сигналу — сессия цела, вкладки не удваиваются", async () => {
  const urls = await currentUrls();
  await restartFirefox("SIGTERM");
  await checkSession("x", urls, false);
  await waitSaved(urls);
});

scenario("обновление расширения на ходу: браузер не перезапускался — закрытые вкладки не воскресают, сохранение не ждёт", async () => {
  const closing = await cmd("open", { url: sessionUrl("closing") });
  await waitSaved([sessionUrl("closing")]);
  await cmd("reloadExt");
  await sleep(1500);
  latest = null;
  await waitFor("фон перезапустился", () => true, 15000);
  await cmd("close", { tabId: closing });
  await waitCmd("снимок обновился быстрее срока ожидания старта", "storage", { key: "lastSession" }, (s) => s && !s.windows.some((w) => w.tabs.some((t) => t.url === sessionUrl("closing"))), 5000);
  await sleep(10000);
  const tabs = await cmd("tabsAll");
  check(!tabs.some((t) => t.url === sessionUrl("closing")), "закрытая вкладка не вернулась", tabs);
});

scenario("перезапуск: два окна возвращаются двумя окнами", async () => {
  const second = sessionUrl("window2");
  await cmd("openWindow", { url: second });
  await waitSaved([second]);
  await restartFirefox("close");
  const tabs = await waitCmd("второе окно вернулось", "tabsAll", {}, (all) => all.some((t) => t.url === second) && all, 25000);
  const other = tabs.find((t) => t.url.endsWith("xa"));
  const back = tabs.find((t) => t.url === second);
  check(other && back.windowId !== other.windowId, "вкладки в разных окнах", tabs);
  check(tabs.filter((t) => t.url === second).length === 1, "без копий", tabs);
  await waitSaved([second]);
});

// PNG из шума: не сжимается, поэтому data:-адрес заведомо больше предела кэша.
function noisyPng(size) {
  const zlib = require("zlib");
  const chunk = (type, data) => {
    const head = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(head));
    return Buffer.concat([len, head, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let i = 0; i < raw.length; i++) if (i % (size * 3 + 1)) raw[i] = Math.random() * 256;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

scenario("перезапуск: сайт недоступен — закреплённая вкладка со значком сайта, а не ошибки", async () => {
  const icon = "data:image/png;base64," + noisyPng(128).toString("base64");
  const site = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Сайт</title><link rel="icon" href="${icon}">`);
  });
  // Свой адрес: у сервера тестов другой hostname и своя запись в кэше значков.
  await new Promise((r) => site.listen(0, "127.0.0.2", r));
  site.unref();
  const url = `http://127.0.0.2:${site.address().port}/`;
  const id = await cmd("open", { url });
  await cmd("pin", { tabId: id });
  const cached = (await waitCmd("большой значок в кэше", "storage", { key: "favicons" }, (f) => f && f["127.0.0.2"]))["127.0.0.2"];
  check(cached.length < icon.length && cached.length <= 16 * 1024, "значок уменьшен", cached.length);
  await waitSaved([url]);

  site.closeAllConnections();
  await new Promise((r) => site.close(r));
  await restartFirefox("close");
  panelOpened = false;

  const restored = await waitCmd("вкладка вернулась", "tabsAll", {}, (l) => l.some((t) => t.url === url), 25000);
  // Панель e2e показывает своё окно: недоступный сайт закрепляем там же.
  const panelWindow = await cmd("uiOpen");
  panelOpened = true;
  const id2 = await cmd("open", { windowId: panelWindow, url, active: false });
  await cmd("pin", { tabId: id2 });
  await waitCmd("вкладка на странице ошибки", "tabsAll", {}, (l) => l.some((t) => t.id === id2 && /^chrome:.*info\.svg$/.test(t.favIconUrl || "")), 25000);
  await waitCmd("в панели значок сайта", "uiQuery", { selector: `[data-key="p${id2}"] .fav` }, (r) => r.length === 1 && r[0].data.src === cached);
  await cmd("close", { tabId: id2 });
  await cmd("close", { tabId: restored.find((t) => t.url === url).id });
});

scenario("перезапуск: параллельный ручной возврат копии открывает только недостающие вкладки", async () => {
  const before = await sessionTabs();
  const gone = before.find((t) => t.url.endsWith("xd"));
  const missingPin = before.find((t) => t.url.endsWith("xpin1"));
  const urls = before.filter((t) => t.url.includes("session=x")).map((t) => t.url);
  const { backups } = await cmd("listBackups");
  const backup = backups.find((b) => b.reason === "startup" && b.tabs >= urls.length);
  const otherPin = await cmd("open", { url: page("blank", "otherPin=1") });
  await cmd("pin", { tabId: otherPin });
  await cmd("close", { tabId: gone.id });
  await cmd("close", { tabId: missingPin.id });
  await waitCmd("вкладки закрыты", "tabsAll", {}, (all) => !all.some((t) => t.id === gone.id || t.id === missingPin.id));
  await cmd("optionsOpen");
  await waitCmd("копии видны в настройках", "optionsQuery", { selector: `.backup[data-key="${backup.key}"] button` }, (r) => r.length === 1);
  const reports = await cmd("restoreBackupTwice", { key: backup.key });
  check(reports.every((report) => !report.error && report.failed.length === 0), "отказов нет", reports);
  const after = await cmd("tabsAll");
  check(after.some((t) => t.url === missingPin.url && t.pinned), "закреплённая вкладка вернулась", after);
  check(after.some((t) => t.id === otherPin && t.pinned), "другая закреплённая осталась на месте", after);
  for (const url of urls) check(after.filter((t) => t.url === url).length === 1, "копий нет: " + url, after);
  await cmd("close", { tabId: otherPin });
});

scenario("перезапуск: подгруппы создаются через меню и возвращаются из копии", async () => {
  await cmd("soloWindow");
  panelOpened = false;
  const panelWindow = await cmd("uiOpen");
  panelOpened = true;
  const titles = ["Проект", "Раздел", "Задача"];
  const urls = titles.map((_, i) => page("blank", "nested=" + i));
  const rootTab = await cmd("open", { url: urls[0], windowId: panelWindow, active: false });
  const root = await cmd("groupTabs", { tabIds: [rootTab], title: titles[0] });
  const header = (gid) => `[data-gid="${gid}"]`;
  const create = async (parent, depth) => {
    await cmd("uiActivate");
    await waitCmd("родитель в панели", "uiQuery", { selector: header(parent) }, (rows) => rows.length === 1);
    await cmd("uiContext", { selector: header(parent) });
    await cmd("uiMenuClick", { label: "Создать подгруппу" });
    await cmd("uiActivate");
    const matches = await waitCmd("новая подгруппа доступна для переименования", "uiQuery",
      { selector: `.group[data-depth="${depth}"]:has(.rename)` }, (rows) => rows.length === 1);
    const gid = Number(matches[0].data.gid);
    await waitCmd("новая подгруппа из меню отображается как «Без названия»", "uiQuery",
      { selector: `${header(gid)} .gtitle:empty`, before: true },
      (rows) => rows[0]?.before === JSON.stringify("Без названия"));
    await cmd("uiRenameGroup", { groupId: gid, title: titles[depth] });
    const tabs = await cmd("tabsAll");
    const created = tabs.find((tab) => tab.groupId === gid);
    await cmd("navigate", { tabId: created.id, url: urls[depth] });
    return gid;
  };
  const child = await create(root, 1);
  const leaf = await create(child, 2);
  const childTab = (await cmd("tabsAll")).find((tab) => tab.groupId === child);
  check((await cmd("uiDrag", { from: header(leaf), to: `[data-key="t${childTab.id}"]`, position: 0.1 })).includes("drop-before"),
    "показано место подгруппы перед вкладкой", null);
  const railSelector = `${header(leaf)} .group-rail`;
  await waitCmd("у заголовка третьего уровня видны обе родительские линии", "uiQuery",
    { selector: railSelector, geometry: true }, (rows) => rows.length === 2 && rows[0].rect.right < rows[1].rect.left);
  await cmd("activate", { tabId: rootTab });
  await cmd("uiActivate");
  await cmd("uiClick", { selector: header(root), detail: 1 });
  await waitCmd("сворачивание прячет подгруппы", "uiQuery", { selector: header(leaf) }, (rows) => !rows.length);
  await waitCmd("линии свёрнутой ветки исчезли", "uiQuery", { selector: "#rows .group-rail" }, (rows) =>
    rows.length === 0 || (rows.length === 1 && rows[0].cls.includes("start end")));
  await cmd("uiClick", { selector: header(root), detail: 1 });
  await waitCmd("разворачивание возвращает подгруппы", "uiQuery", { selector: header(leaf) }, (rows) => rows.length === 1);

  const savedTree = (session) => session?.windows.some((win) => titles.every((title, depth) => {
    const group = win.groups.find((entry) => entry.title === title);
    return group && (depth !== 2 || Math.floor(group.parentPosition) === 0) &&
      (depth === 0 ? group.parentKey === undefined : win.groups[group.parentKey]?.title === titles[depth - 1]);
  }));
  await waitCmd("дерево записано в снимок", "storage", { key: "lastSession" }, (session) =>
    savedTree(session) && session.windows.some((win) => win.groups.some((group) => group.title === titles[0] && !group.collapsed)));
  await restartFirefox("close");
  const treeTabs = async () => {
    const tabs = await waitCmd("все вкладки дерева открыты", "tabsAll", {}, (all) =>
      urls.every((url) => all.some((tab) => tab.url === url && tab.groupId > -1)), 25000);
    return urls.map((url) => tabs.find((tab) => tab.url === url));
  };
  const checkLinks = (tabs) => waitCmd("связи привязаны к текущим группам", "groupLinks", {}, (links) =>
    tabs.slice(1).every((tab, i) => links.some(([id, parent]) => id === tab.groupId && parent === tabs[i].groupId)));
  const restored = await treeTabs();
  await checkLinks(restored);

  const { backups } = await cmd("listBackups");
  let backupKey;
  for (const backup of backups.filter((entry) => entry.reason === "startup")) {
    if (savedTree(await cmd("storage", { key: backup.key }))) {
      backupKey = backup.key;
      break;
    }
  }
  check(backupKey, "найдена резервная копия дерева", backups);
  for (const tab of restored) await cmd("close", { tabId: tab.id });
  await cmd("restoreBackupTwice", { key: backupKey });
  const returned = await treeTabs();
  await checkLinks(returned);
  await waitCmd("ручной возврат сохранил дерево", "storage", { key: "lastSession" }, savedTree);

  const returnedLeaf = returned[2].groupId;
  await cmd("uiOpen", { windowId: returned[2].windowId });
  panelOpened = true;
  await waitCmd("восстановленная подгруппа видна на втором уровне", "uiQuery",
    { selector: `${header(returnedLeaf)}[data-depth="2"]` }, (rows) => rows.length === 1).catch(async (err) => {
    throw new Error(err.message + "\n    видимые группы: " + JSON.stringify(await cmd("uiQuery", { selector: ".group" })));
  });
  await waitCmd("подгруппа восстановлена перед вкладкой родителя", "uiQuery",
    { selector: `${header(returnedLeaf)} + [data-key="t${returned[2].id}"] + [data-key="t${returned[1].id}"]` },
    (rows) => rows.length === 1);
  await cmd("uiContext", { selector: header(returnedLeaf) });
  await cmd("uiMenuClick", { label: "Переместить на уровень выше" });
  await waitCmd("подгруппа поднялась на один уровень", "uiQuery",
    { selector: `${header(returnedLeaf)}[data-depth="1"]` }, (rows) => rows.length === 1);
});

scenario("перезапуск: родитель с подгруппой сохраняется без пустой вкладки", async () => {
  await cmd("soloWindow");
  const windowId = await cmd("uiOpen");
  panelOpened = true;
  const urls = ["a", "b"].map((id) => page("blank", "folderOnly=" + id));
  const a = await cmd("open", { url: urls[0], windowId, active: false });
  const b = await cmd("open", { url: urls[1], windowId, active: false });
  const root = await cmd("groupTabs", { tabIds: [a, b], title: "Только подгруппы", color: "red" });
  const inWindow = async () => (await cmd("tabsAll")).filter((tab) => tab.windowId === windowId).map((tab) => tab.id).sort();
  const before = await inWindow();
  await waitCmd("обе вкладки видны", "uiQuery",
    { selector: `[data-key="t${a}"], [data-key="t${b}"]` }, (rows) => rows.length === 2);
  await cmd("uiDrag", { from: `[data-key="t${b}"]`, to: `[data-key="t${a}"]`, position: 0.5 });
  const child = await waitCmd("подгруппа создана без собственных вкладок у родителя", "uiQuery",
    { selector: `[data-gid="${root}"] + .group[data-depth="1"]` }, (rows) => rows.length === 1);
  await cmd("uiRenameGroup", { groupId: Number(child[0].data.gid), title: "Вложенные вкладки" });
  check((await inWindow()).join() === before.join(), "в Firefox не добавилась лишняя вкладка", await inWindow());
  const rootSelector = `[data-gid="${root}"]`;
  await cmd("uiClick", { selector: rootSelector, detail: 1 });
  await waitCmd("родитель без вкладок сворачивается", "uiQuery",
    { selector: rootSelector + ".collapsed" }, (rows) => rows.length === 1);
  await cmd("uiClick", { selector: rootSelector, detail: 1 });
  await waitCmd("снимок сохраняет папку и обе вкладки в подгруппе", "storage", { key: "lastSession" }, (session) =>
    session?.windows.some((win) => {
      const parent = win.groups.findIndex((group) => group.title === "Только подгруппы" && group.folder && !group.collapsed);
      return parent >= 0 && win.tabs.filter((tab) => urls.includes(tab.url)).length === 2 &&
        !win.tabs.some((tab) => tab.groupKey === parent) &&
        win.groups.some((group) => group.title === "Вложенные вкладки" && group.parentKey === parent);
    }));

  await restartFirefox("close");
  const tabs = await waitCmd("вкладки подгруппы восстановились", "tabsAll", {}, (rows) =>
    rows.filter((tab) => urls.includes(tab.url) && tab.groupId > -1).length === 2, 25000);
  const nested = tabs.find((tab) => urls.includes(tab.url));
  await cmd("uiOpen", { windowId: nested.windowId });
  panelOpened = true;
  const link = await waitCmd("родитель восстановлен над подгруппой", "uiQuery",
    { selector: `.group[data-depth="0"]:has(+ [data-gid="${nested.groupId}"][data-depth="1"])` },
    (rows) => rows.length === 1 && rows[0].text.includes("Только подгруппы"));
  const folderId = link[0].data.gid;
  await cmd("uiContext", { selector: `[data-gid="${folderId}"]` });
  await cmd("uiMenuClick", { label: "Новая вкладка в группе" });
  await cmd("uiActivate");
  const materialized = await waitCmd("папка снова стала группой с вкладкой", "uiQuery",
    { selector: `.group[data-depth="0"]:has(+ [data-gid="${nested.groupId}"], + .tab + [data-gid="${nested.groupId}"])` },
    (rows) => rows.length === 1 && rows[0].data.gid !== folderId && rows[0].text.includes("Только подгруппы"));
  const nativeParentId = Number(materialized[0].data.gid);
  await waitCmd("подгруппа осталась в родителе после добавления вкладки", "groupLinks", {}, (links) =>
    links.some(([id, parent]) => id === nested.groupId && parent === nativeParentId));
  const direct = (await cmd("tabsAll")).find((tab) => tab.groupId === nativeParentId);
  check(direct, "новая вкладка создана в родителе", direct);
  await cmd("close", { tabId: direct.id });
  await waitCmd("родитель снова хранится как папка без вкладок", "storage", { key: "lastSession" }, (session) =>
    session?.windows.some((win) => win.groups.some((group) => group.title === "Только подгруппы" && group.folder)));
  await waitCmd("закрытие последней собственной вкладки сохраняет родителя", "uiQuery",
    { selector: `[data-gid="${nativeParentId}"] + [data-gid="${nested.groupId}"][data-depth="1"]` },
    (rows) => rows.length === 1);
});

scenario("перетаскивание: вкладки создают подгруппу, группа переносится вместе с потомками", async () => {
  await cmd("soloWindow");
  const windowId = await cmd("uiOpen");
  panelOpened = true;
  const [first, second, outside, left, right] = await Promise.all(["a", "b", "c", "d", "e"].map((id) =>
    cmd("open", { url: page("blank", "dragTree=" + id), windowId, active: false })));
  const parent = await cmd("groupTabs", { tabIds: [first, second, left, right], title: "Родитель" });
  const target = await cmd("groupTabs", { tabIds: [outside], title: "Цель" });
  const peerTab = await cmd("open", { url: page("blank", "dragTree=f"), windowId, active: false });
  const peer = await cmd("groupTabs", { tabIds: [peerTab], title: "Соседняя подгруппа" });
  const tab = (id) => `[data-key="t${id}"]`;
  const group = (id) => `[data-gid="${id}"]`;
  const visible = (selector) => waitCmd("строка отрисована", "uiQuery", { selector }, (rows) => rows.length === 1);
  const drag = (from, to, position = 0.5) => cmd("uiDrag", { from, to, position });
  await visible(tab(first));
  await visible(tab(second));
  check((await drag(tab(second), tab(first))).includes("drop-nest"), "показано создание подгруппы", null);
  const childRows = await visible(".group[data-depth='1']");
  const child = Number(childRows[0].data.gid);
  await waitCmd("подгруппа из перетаскивания тоже отображается как «Без названия»", "uiQuery",
    { selector: `${group(child)} .gtitle:empty`, before: true },
    (rows) => rows[0]?.before === JSON.stringify("Без названия"));
  await waitCmd("обе вкладки в подгруппе, родитель сохранился", "tabsAll", {}, (tabs) =>
    [first, second].every((id) => tabs.some((entry) => entry.id === id && entry.groupId === child)) &&
    tabs.some((entry) => entry.groupId === parent));
  await cmd("uiRenameGroup", { groupId: child, title: "Подгруппа" });
  const [before, after] = (await cmd("tabsAll")).filter((entry) => entry.groupId === parent).sort((a, b) => a.index - b.index);
  const hover = await cmd("uiDrag", { from: group(child), to: tab(after.id), hover: [
    { position: 0.29 }, { position: 0.37 }, { position: 0.49 }, { position: 0.30 },
    { position: 0.23, gutter: true }, { position: 0.37, gutter: true },
  ] });
  check(hover.map((cls) => cls.match(/drop-\w+/)?.[0]).join() ===
    ["drop-before", "drop-before", "drop-onto", "drop-onto", "drop-before", "drop-before"].join(),
  "линия держится у границы, в отступе и при броске", hover);
  await visible(`${tab(before.id)} + ${group(child)} + ${tab(first)} + ${tab(second)} + ${tab(after.id)}, ${tab(before.id)} + ${group(child)} + ${tab(second)} + ${tab(first)} + ${tab(after.id)}`);
  const branch = [tab(before.id), group(child), tab(first), tab(second), tab(after.id)];
  const continuous = (rows) => rows.every(({ rect }, index) => {
    const previous = rows[index - 1]?.rect;
    return rect.width > 0 && rect.height > 0 &&
      (!previous || (Math.abs(rect.left - previous.left) < 0.1 && Math.abs(rect.top - previous.bottom) < 0.1));
  });
  const rootRails = await waitCmd("линия родителя непрерывна до вкладки после подгруппы", "uiQuery",
    { selector: branch.map((selector) => selector + " .group-rail.root").join(", "), geometry: true },
    (rows) => rows.length === 5 && continuous(rows) && rows[4].cls.includes("end"));
  await waitCmd("линия подгруппы тоньше, правее и заканчивается на её вкладках", "uiQuery",
    { selector: branch.map((selector) => selector + " .group-rail:not(.root)").join(", "), geometry: true },
    (rows) => rows.length === 2 && continuous(rows) && rows[0].rect.width < rootRails[0].rect.width &&
      rows[0].rect.left > rootRails[0].rect.right && rows[1].cls.includes("end"));
  const treeOrder = (keys) => waitCmd("вкладки и подгруппа заняли нужный порядок", "uiQuery",
    { selector: `${tab(before.id)}, ${tab(after.id)}, ${group(child)}` },
    (rows) => rows.map((row) => row.data.key).join() === keys.join());
  const gap = await cmd("uiDrag", { from: tab(after.id), to: group(child), hover: [
    { position: 0.28 }, { position: -0.07, gutter: true, leave: true },
  ] });
  check(gap.every((cls) => cls.includes("drop-before")), "линия сохраняется в зазоре после ложного ухода", gap);
  await treeOrder([`t${before.id}`, `t${after.id}`, `g${child}`]);
  await drag(tab(before.id), group(child), 0.9);
  await treeOrder([`t${after.id}`, `g${child}`, `t${before.id}`]);
  await visible(group(peer));
  await drag(group(peer), group(child), 0.1);
  const siblings = (firstGroup, secondGroup) => waitCmd("соседние подгруппы поменялись местами внутри промежутка", "uiQuery",
    { selector: `${tab(after.id)}, ${group(child)}, ${group(peer)}, ${tab(before.id)}` },
    (rows) => rows.map((row) => row.data.key).join() === [`t${after.id}`, `g${firstGroup}`, `g${secondGroup}`, `t${before.id}`].join());
  await siblings(peer, child);
  await drag(group(peer), group(child), 0.9);
  await siblings(child, peer);

  await visible(group(target));
  check((await drag(group(parent), group(target))).includes("drop-onto"), "показано вложение группы", null);
  await visible(`${group(parent)}[data-depth="1"]`);
  await visible(`${group(child)}[data-depth="2"]`);
  check(await drag(group(target), group(child)) === "", "цикл отклонён до броска", null);
  await visible(`${group(target)}[data-depth="0"]`);
  check((await drag(group(parent), group(target), 0.1)).includes("drop-before"), "край показывает вставку рядом", null);
  await visible(`${group(parent)}[data-depth="0"]`);
  await visible(`${group(child)}[data-depth="1"]`);
  await cmd("closeWindow", { windowId });
  panelOpened = false;
});

// После перезапусков: сценарий открывает своё окно, панель здесь уже не нужна.
scenario("закрыли все обычные вкладки: остаётся не закреплённая, а новая пустая вкладка", async () => {
  const windowId = await cmd("openWindow", { url: page("blank", "only=pin") });
  const inWindow = async () => (await cmd("tabsAll")).filter((t) => t.windowId === windowId);
  const [pinned] = await waitCmd("вкладка окна", "tabsAll", {}, (all) => all.some((t) => t.windowId === windowId)).then((all) => all.filter((t) => t.windowId === windowId));
  await cmd("pin", { tabId: pinned.id });
  const last = await cmd("open", { url: page("blank", "only=last"), windowId });
  await cmd("close", { tabId: last });
  const now = await waitCmd("появилась новая вкладка", "tabsAll", {}, (all) => all.some((t) => t.windowId === windowId && !t.pinned && t.id !== last)).then((all) => all.filter((t) => t.windowId === windowId));
  await sleep(500);
  const tabs = await inWindow();
  check(tabs.length === 2, "ровно одна новая вкладка", tabs);
  const fresh = tabs.find((t) => !t.pinned);
  check(fresh.active && /^about:(newtab|home|blank)$/.test(fresh.url), "новая пустая вкладка на виду", now);
  await cmd("closeWindow", { windowId });
});

function prepare(nullSink) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tab-bar-e2e-"));
  const ext = path.join(tmp, "ext");
  const profile = path.join(tmp, "profile");
  fs.mkdirSync(ext);
  fs.mkdirSync(path.join(profile, "extensions"), { recursive: true });
  for (const item of SHIP) fs.cpSync(path.join(ROOT, item), path.join(ext, item), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "hook.js"), path.join(ext, "e2e-hook.js"));
  fs.writeFileSync(path.join(ext, "e2e-config.js"), `const E2E_ORIGIN = ${JSON.stringify(origin)};\n`);
  // Тестовый плагин — как настоящий, в папке plugins/ копии расширения.
  fs.cpSync(path.join(__dirname, "plugin"), path.join(ext, "plugins", "e2e-like"), { recursive: true });
  const index = JSON.parse(fs.readFileSync(path.join(ext, "plugins", "index.json"), "utf8"));
  fs.writeFileSync(path.join(ext, "plugins", "index.json"), JSON.stringify([...index, "e2e-like"]));
  // Плагин ВК — ещё и на тестовом сервере (страница vk.html повторяет разметку ВК).
  const vkJson = path.join(ext, "plugins", "vk-favorite", "plugin.json");
  const vk = JSON.parse(fs.readFileSync(vkJson, "utf8"));
  vk.matches.push("http://127.0.0.1/*");
  fs.writeFileSync(vkJson, JSON.stringify(vk));
  const manifest = JSON.parse(fs.readFileSync(path.join(ext, "manifest.json"), "utf8"));
  manifest.background.scripts.push("e2e-config.js", "e2e-hook.js");
  fs.writeFileSync(path.join(ext, "manifest.json"), JSON.stringify(manifest, null, 2));
  // Распакованное расширение: файл-указатель с путём к папке.
  fs.writeFileSync(path.join(profile, "extensions", EXT_ID), ext + "\n");
  fs.writeFileSync(
    path.join(profile, "user.js"),
    [
      ["xpinstall.signatures.required", false],
      ["extensions.autoDisableScopes", 0],
      ["extensions.enabledScopes", 15],
      ["media.autoplay.default", 0],
      ["media.autoplay.blocking_policy", 0],
      ["media.autoplay.block-webaudio", false],
      ["media.cubeb.force_null_context", !nullSink],
      // Микрофон и камера — поддельные (тон и картинка), без запроса разрешения.
      ["media.navigator.streams.fake", true],
      ["media.navigator.permission.fake", true],
      ["permissions.default.microphone", 1],
      ["permissions.default.camera", 1],
      // Контейнеры (для сценариев 5.14).
      ["privacy.userContext.enabled", true],
      ["browser.shell.checkDefaultBrowser", false],
      ["browser.startup.homepage_override.mstone", "ignore"],
      ["datareporting.policy.dataSubmissionEnabled", false],
      ["toolkit.telemetry.reportingpolicy.firstRun", false],
      ["browser.aboutwelcome.enabled", false],
    ]
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
      .join("\n")
  );
  return { tmp, profile };
}

let ff = null;
let restartFirefox = null;
let bumpExtensionVersion = null;

async function main() {
  const filters = process.argv.slice(2).map((f) => f.toLowerCase());
  const selected = scenarios.filter((s) => !filters.length || filters.some((f) => s.name.toLowerCase().includes(f)));

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  const removeSink = createNullSink();
  if (!removeSink && process.env.E2E_REQUIRE_AUDIO === "1") {
    server.close();
    throw new Error("Не удалось создать бесшумный аудиовыход для тестов Firefox");
  }
  const cleanupSink = () => removeSink && removeSink();
  process.on("SIGINT", () => {
    cleanupSink();
    process.exit(130);
  });
  const { tmp, profile } = prepare(!!removeSink);

  const env = removeSink ? { ...process.env, PULSE_SINK: "tabbar_e2e" } : process.env;
  const launch = (args) => spawn(FIREFOX, ["--headless", "--no-remote", "--profile", profile, ...args], { stdio: "ignore", env });
  ff = launch(["about:blank"]);
  bumpExtensionVersion = () => {
    const file = path.join(tmp, "ext", "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.version = manifest.version.replace(/\d+$/, (n) => Number(n) + 1);
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  };
  restartFirefox = async (signal, args = [], whileClosed = null) => {
    const exited = new Promise((r) => ff.once("exit", r));
    if (signal === "close") commands.push({ id: nextCmdId++, op: "quitBrowser" });
    else ff.kill(signal);
    await exited;
    if (whileClosed) whileClosed();
    latest = null;
    commands.length = 0;
    ff = launch(args);
    await waitFor("фон расширения отозвался после перезапуска", () => true, 30000);
  };
  let failed = 0;
  let skipped = 0;
  try {
    await waitFor("фон расширения отозвался", () => true, 30000);
    for (const s of selected) {
      if (s.needsAudible && !removeSink) {
        skipped++;
        console.log(`  – ${s.name} (пропущен: нет pactl для пустого аудиовыхода)`);
        continue;
      }
      const start = Date.now();
      pageLog.length = 0;
      try {
        await s.fn();
        console.log(`  ✔ ${s.name} (${Date.now() - start} мс)`);
      } catch (err) {
        failed++;
        console.log(`  ✖ ${s.name}\n    ${err.message}`);
        if (pageLog.length) console.log("    журнал страницы:\n      " + pageLog.join("\n      "));
        await cmd("cleanup").catch(() => {});
      }
    }
  } finally {
    ff.kill();
    server.close();
    await sleep(500);
    cleanupSink();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const ran = selected.length - skipped;
  console.log(`\n${ran - failed} из ${ran} сценариев прошли` + (skipped ? `, ${skipped} пропущено` : ""));
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
