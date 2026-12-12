#!/usr/bin/env node
"use strict";

/*
 * Скриншоты панели для README: npm run screenshots → docs/*.png
 * (панель в светлой и тёмной теме).
 *
 * Фон копии расширения готовит демонстрационные вкладки в отдельном
 * профиле. Marionette открывает нативную панель и снимает окно Firefox.
 * Профиль оформляет тот же userchrome/install.sh, который указан в README.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const PAGES = path.join(__dirname, "pages");
const OUT = path.join(ROOT, "docs");
const FIREFOX = process.env.FIREFOX || "firefox-developer-edition";
const EXT_ID = "minimal-tab-bar@local.ext";
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")).version;
const SHIP = ["manifest.json", "background.js", "shared", "content", "sidebar", "options", "icons", "plugins"];

const WINDOW = { width: 1120, height: 720 };

// ---------------------------------------------------------------- сцена

const demo = (o) => "/demo.html?" + new URLSearchParams(o);

const SCENE = {
  tabs: [
    { key: "mail", pinned: true, url: demo({ title: "Почта — Входящие (3)", icon: "#e5484d", letter: "@" }) },
    { key: "cal", pinned: true, url: demo({ title: "Календарь — октябрь", icon: "#3e63dd", letter: "2" }) },
    { key: "notes", pinned: true, url: demo({ title: "Заметки", icon: "#f5a524", letter: "N" }) },

    { key: "w1", group: "work", url: demo({ title: "Задачи спринта", icon: "#5b5bd6", letter: "T" }) },
    { key: "w2", group: "design", url: demo({ title: "Компоненты панели", icon: "#0d74ce", letter: "К" }) },
    { key: "w3", group: "draft", url: demo({ title: "Наброски интерфейса", icon: "#e56f16", letter: "Н" }) },
    { key: "w4", group: "work", active: true, url: "/showcase.html" },

    {
      key: "m1", group: "music",
      url: demo({ title: "Midnight Drive — Neon Avenue", icon: "#8e4ec6", letter: "♪", play: 1, track: "Midnight Drive", artist: "Neon Avenue", art: "#6d5dfc,#ff5fa2", glyph: "♫", dur: 222, pos: 81 }),
    },
    {
      key: "m2", group: "music", volume: 0.45,
      url: demo({ title: "Как рисуется веб-страница", icon: "#12a594", letter: "Р" }),
    },
    { key: "t1", group: "trip", url: demo({ title: "Билеты Москва — Казань", icon: "#30a46c", letter: "✈" }) },
    { key: "t2", group: "trip", url: demo({ title: "Отели в Казани", icon: "#30a46c", letter: "H" }) },
  ],
  groups: {
    work: { title: "Проект", color: "blue" },
    design: { title: "Дизайн", color: "cyan", parent: "work", position: 1 },
    draft: { title: "", color: "orange", parent: "design", position: 1 },
    music: { title: "Музыка", color: "purple" },
    trip: { title: "Отпуск", color: "green", collapsed: true },
  },
};

// ---------------------------------------------------------------- фон копии

// Выполняется в фоне расширения (дописывается в manifest копии).
const HOOK = `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const post = (p, body) => fetch(SHOOT_ORIGIN + p, { method: "POST", body });
  try {
    const scene = await (await fetch(SHOOT_ORIGIN + "/scene")).json();
    const [main] = await browser.windows.getAll({ windowTypes: ["normal"] });
    const blank = await browser.tabs.query({ windowId: main.id });
    const ids = {};
    for (const t of scene.tabs) {
      const tab = await browser.tabs.create({ windowId: main.id, url: SHOOT_ORIGIN + t.url, pinned: !!t.pinned, active: false });
      ids[t.key] = tab.id;
    }
    await browser.tabs.remove(blank.map((t) => t.id));
    await sleep(2500);
    const groups = {};
    for (const [g, props] of Object.entries(scene.groups)) {
      const tabIds = scene.tabs.filter((t) => t.group === g).map((t) => ids[t.key]);
      const gid = await browser.tabs.group({ tabIds, createProperties: { windowId: main.id } });
      groups[g] = gid;
      await browser.tabGroups.update(gid, { title: props.title, color: props.color });
      if (props.collapsed) await browser.tabGroups.update(gid, { collapsed: true });
    }
    for (const [g, props] of Object.entries(scene.groups)) {
      if (props.parent) await groupHierarchy.set(groups[g], groups[props.parent], props.position);
    }
    const active = scene.tabs.find((t) => t.active);
    await browser.tabs.update(ids[active.key], { active: true });
    for (const t of scene.tabs) {
      if (t.volume) await setTabVolume(ids[t.key], t.volume);
    }
    await post("/ready", "");
  } catch (err) {
    await post("/error", String(err && err.stack || err));
  }
})();
`;

// ---------------------------------------------------------------- запуск

function prepare(origin, dark, port) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sidebar-tabs-shot-"));
  const ext = path.join(tmp, "ext");
  const profile = path.join(tmp, "profile");
  fs.mkdirSync(ext);
  fs.mkdirSync(path.join(profile, "extensions"), { recursive: true });
  for (const item of SHIP) fs.cpSync(path.join(ROOT, item), path.join(ext, item), { recursive: true });
  fs.writeFileSync(path.join(ext, "shoot-hook.js"), `const SHOOT_ORIGIN = ${JSON.stringify(origin)};\n${HOOK}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(ext, "manifest.json"), "utf8"));
  manifest.background.scripts.push("shoot-hook.js");
  delete manifest.sidebar_action.open_at_install;
  fs.writeFileSync(path.join(ext, "manifest.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(profile, "extensions", EXT_ID), ext + "\n");
  fs.writeFileSync(
    path.join(profile, "user.js"),
    [
      ["xpinstall.signatures.required", false],
      ["extensions.autoDisableScopes", 0],
      ["extensions.enabledScopes", 15],
      ["media.autoplay.default", 0],
      ["media.autoplay.blocking_policy", 0],
      ["media.block-autoplay-until-in-foreground", false],
      ["browser.shell.checkDefaultBrowser", false],
      ["browser.startup.homepage_override.mstone", "ignore"],
      ["datareporting.policy.dataSubmissionEnabled", false],
      ["toolkit.telemetry.reportingpolicy.firstRun", false],
      ["browser.aboutwelcome.enabled", false],
      ["marionette.port", port],
      ["browser.tabs.inTitlebar", 0],
      ["sidebar.visibility", "always-show"],
      ["ui.systemUsesDarkTheme", dark ? 1 : 0],
      ["layout.css.prefers-color-scheme.content-override", dark ? 0 : 1],
    ]
      .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
      .join("\n")
  );
  const chrome = spawnSync(path.join(ROOT, "userchrome", "install.sh"), ["--profile", profile], { encoding: "utf8" });
  if (chrome.status !== 0) throw new Error(chrome.stderr || "Не удалось оформить профиль Firefox");
  return { tmp, profile };
}

async function chromeScreenshot(port, dark) {
  const socket = net.createConnection({ port, host: "127.0.0.1" });
  socket.setTimeout(15000, () => socket.destroy(new Error("Firefox не отвечает на команды съёмки")));
  async function* packets() {
    let buffer = Buffer.alloc(0);
    for await (const chunk of socket) {
      buffer = Buffer.concat([buffer, chunk]);
      let end = buffer.indexOf(":");
      while (end !== -1) {
        const size = Number(buffer.subarray(0, end).toString());
        if (buffer.length < end + 1 + size) break;
        yield JSON.parse(buffer.subarray(end + 1, end + 1 + size).toString());
        buffer = buffer.subarray(end + 1 + size);
        end = buffer.indexOf(":");
      }
    }
  }
  const responses = packets();
  let id = 0;
  async function send(method, params = {}) {
    const request = JSON.stringify([0, ++id, method, params]);
    socket.write(`${Buffer.byteLength(request)}:${request}`);
    const { value: response } = await responses.next();
    if (!response || response[1] !== id) throw new Error(`Нет ответа на ${method}`);
    if (response[2]) throw new Error(response[2].message);
    return response[3];
  }
  try {
    await responses.next();
    await send("WebDriver:NewSession", { capabilities: { alwaysMatch: {} } });
    await send("WebDriver:SetWindowRect", { ...WINDOW, x: 0, y: 0 });
    await send("Marionette:SetContext", { value: "chrome" });
    const opened = await send("WebDriver:ExecuteAsyncScript", { args: [EXT_ID, dark], script: `
      const [extensionId, dark, done] = arguments;
      (async () => {
        const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        const theme = await AddonManager.getAddonByID(dark ? "firefox-compact-dark@mozilla.org" : "firefox-compact-light@mozilla.org");
        await theme.enable();
        const entry = [...SidebarController.sidebars].find(([, sidebar]) => sidebar.extensionId === extensionId);
        if (!entry) throw new Error("Панель расширения не зарегистрирована");
        await SidebarController.show(entry[0]);
        document.getElementById("sidebar-box").style.width = "330px";
        const strip = document.getElementById("TabsToolbar-customization-target");
        if (getComputedStyle(strip).visibility !== "collapse") throw new Error("Не применены стили userChrome");
        setTimeout(() => {
          // Цветная рамка Marionette относится к тестовому сеансу.
          document.documentElement.removeAttribute("remotecontrol");
          done(null);
        }, 3000);
      })().catch((err) => done(String(err)));
    ` });
    if (opened.value) throw new Error(opened.value);
    const screenshot = await send("WebDriver:TakeScreenshot", { full: false });
    return Buffer.from(screenshot.value, "base64");
  } finally {
    socket.destroy();
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

async function shoot(suffix, dark) {
  let done;
  const result = new Promise((resolve, reject) => (done = { resolve, reject }));
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/scene") return res.end(JSON.stringify(SCENE));
    if (url.pathname === "/ready") {
      res.end("ok");
      return done.resolve();
    }
    if (url.pathname === "/error") {
      const msg = await readBody(req);
      res.end("ok");
      return done.reject(new Error(msg));
    }
    if (url.pathname === "/page-log") return res.end("ok");
    const file = path.join(PAGES, path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(PAGES) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.statusCode = 404;
      return res.end("not found");
    }
    res.setHeader("content-type", file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const reserve = net.createServer();
  await new Promise((resolve) => reserve.listen(0, "127.0.0.1", resolve));
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  // Пустой аудиовыход: вкладки «звучат» (значок динамика), а в колонках тихо.
  const sink = spawnSync("pactl", ["load-module", "module-null-sink", "sink_name=sidebar_tabs_shot"], { encoding: "utf8" });
  const sinkId = sink.status === 0 ? sink.stdout.trim() : null;
  const env = { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" };
  if (sinkId) env.PULSE_SINK = "sidebar_tabs_shot";

  const { tmp, profile } = prepare(origin, dark, port);
  const ff = spawn(FIREFOX, ["--headless", "--no-remote", "--marionette", "--profile", profile, "about:blank"], { stdio: "ignore", env });
  const timer = setTimeout(() => done.reject(new Error("нет снимка за 60 с")), 60000);
  try {
    await result;
    const png = await chromeScreenshot(port, dark);
    fs.mkdirSync(OUT, { recursive: true });
    const name = `firefox-sidebar-${VERSION}-${suffix}.png`;
    fs.writeFileSync(path.join(OUT, name), png);
    console.log("  ✔ docs/" + name);
  } finally {
    clearTimeout(timer);
    ff.kill();
    server.close();
    await new Promise((r) => setTimeout(r, 500));
    if (sinkId) spawnSync("pactl", ["unload-module", sinkId]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(async () => {
  await shoot("light", false);
  await shoot("dark", true);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
