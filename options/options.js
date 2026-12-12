"use strict";

/*
 * Страница настроек. Всё сохраняется сразу (storage.local, ключ
 * SidebarSettings.SETTINGS_KEY); фон и открытые панели подхватывают
 * изменения сами через storage.onChanged.
 *
 * Горячие клавиши хранит не расширение, а Firefox: читаются через
 * commands.getAll(), меняются через commands.update/reset — те же самые,
 * что в about:addons → «Управление горячими клавишами дополнений».
 */

const S = SidebarSettings;
const GROUP_COLOR_NAMES = {
  grey: "серый",
  blue: "синий",
  purple: "фиолетовый",
  cyan: "голубой",
  green: "зелёный",
  yellow: "жёлтый",
  orange: "оранжевый",
  red: "красный",
  pink: "розовый",
};
const SAVE_DELAY_MS = 300;

let storedSettings = S.normalizeSettings(null);
let settings = storedSettings;
// Правила, как они в редакторе (в том числе недописанные — без названия).
let rules = [];
let saveTimer = 0;
let savedTimer = 0;
let os = "linux";

const $rules = document.getElementById("rules");
const $ruleTpl = document.getElementById("rule-tpl");
const $saved = document.getElementById("saved");
const $rulesStatus = document.getElementById("rules-status");

function report(err) {
  console.error("[sidebar-tabs] options", err);
}

// ---------------------------------------------------------------- сохранение

const $savedMessage = document.getElementById("saved-message");
const $retrySave = document.getElementById("retry-save");
let pendingPatch = {};
let activePatch = {};
let saving = null;

function addPatch(patch) {
  pendingPatch = S.mergeSettingsPatch(pendingPatch, patch);
}

function save(patch = {}) {
  addPatch(patch);
  clearTimeout(saveTimer);
  if (saving) return saving.then(() => save());
  if (!Object.keys(pendingPatch).length) return Promise.resolve();

  const sent = pendingPatch;
  activePatch = sent;
  pendingPatch = {};
  saving = browser.runtime.sendMessage({ type: "patchSettings", patch: sent }).then(() => {
    $savedMessage.textContent = "Сохранено";
    $retrySave.hidden = true;
    $saved.classList.add("show");
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => $saved.classList.remove("show"), 1400);
  }).catch((err) => {
    pendingPatch = S.mergeSettingsPatch(sent, pendingPatch);
    clearTimeout(savedTimer);
    $savedMessage.textContent = "Не удалось сохранить настройки";
    $retrySave.hidden = false;
    $saved.classList.add("show");
    throw err;
  }).finally(() => {
    activePatch = {};
    saving = null;
    syncControls();
  });
  return saving;
}

function saveSoon(patch) {
  addPatch(patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save().catch(report), SAVE_DELAY_MS);
}

function saveRules() {
  return save({ groupRules: rules.map((rule) => ({ ...rule })) });
}

$retrySave.addEventListener("click", () => save().catch(report));
window.addEventListener("pagehide", () => {
  if (Object.keys(pendingPatch).length) save().catch(report);
});

// ---------------------------------------------------------------- переключатели

function renderToggles() {
  for (const el of document.querySelectorAll("[data-setting]")) {
    const key = el.dataset.setting;
    if (el.type === "checkbox") el.checked = settings[key];
    else el.value = String(settings[key]);
  }
  for (const row of document.querySelectorAll("[data-depends]")) {
    row.classList.toggle("disabled", !settings[row.dataset.depends]);
  }
}

document.addEventListener("change", (e) => {
  const el = e.target.closest("[data-setting]");
  if (!el) return;
  const key = el.dataset.setting;
  settings[key] = el.type === "checkbox" ? el.checked : el.dataset.number !== undefined ? Number(el.value) : el.value;
  renderToggles();
  save({ [key]: settings[key] }).catch(report);
});

// ---------------------------------------------------------------- оформление
//
// Готовые темы и свои цвета (фон, текст, акцент). Пустой цвет — как в теме
// Firefox. Страница сразу перекрашивается сама — это и есть предпросмотр.

const $presets = document.getElementById("presets");
const OWN_VARS = { bg: "--bg", fg: "--fg", accent: "--accent" };
let colorProbe = null;

// Любой CSS-цвет (в том числе системный) → "#rrggbb".
function toHex(color) {
  colorProbe ??= document.createElement("canvas").getContext("2d");
  colorProbe.fillStyle = "#000";
  colorProbe.fillStyle = color;
  return colorProbe.fillStyle.startsWith("#") ? colorProbe.fillStyle : "#000000";
}

function isDarkHex(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

// Цвет, который сейчас на экране для переменной: свой или из системы.
function shownColor(prop) {
  const probe = document.createElement("span");
  probe.style.color = `var(${prop})`;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return toHex(value);
}

function lumHex(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function applyPageColors() {
  const root = document.documentElement;
  const style = root.style;
  root.classList.add("theme-switching");
  for (const [key, prop] of Object.entries(OWN_VARS)) {
    if (settings.colors[key]) style.setProperty(prop, settings.colors[key]);
    else style.removeProperty(prop);
  }
  // Системные цвета зависят от схемы: прежняя (от светлой темы) иначе
  // осталась бы, и «Как в Firefox» показал бы светлые цвета в тёмной системе.
  style.removeProperty("color-scheme");
  if (settings.colors.bg) style.setProperty("color-scheme", isDarkHex(settings.colors.bg) ? "dark" : "light");
  style.setProperty("--on-accent", lumHex(shownColor("--accent")) > 200 ? "#111" : "#fff");
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("theme-switching")));
}

function renderPresets() {
  const current = S.presetOf(settings.colors);
  if (!$presets.children.length) {
    for (const p of S.COLOR_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset";
      btn.setAttribute("role", "radio");
      btn.dataset.preset = p.id;
      const view = document.createElement("span");
      view.className = "preset-view";
      for (let i = 0; i < 4; i++) view.append(document.createElement("i"));
      const name = document.createElement("span");
      name.className = "preset-name";
      name.textContent = p.name;
      btn.append(view, name);
      $presets.append(btn);
    }
  }
  for (const btn of $presets.children) {
    const p = S.COLOR_PRESETS.find((x) => x.id === btn.dataset.preset);
    const view = btn.firstChild;
    // «Как в Firefox» показывает системные цвета (без своих).
    const sys = (k) => p.colors[k] || systemColors[k];
    view.style.setProperty("--p-bg", sys("bg"));
    view.style.setProperty("--p-fg", sys("fg"));
    view.style.setProperty("--p-accent", sys("accent"));
    btn.setAttribute("aria-checked", String(p.id === current));
  }
}

function renderColors() {
  applyPageColors();
  for (const input of document.querySelectorAll("[data-own-color]")) {
    const key = input.dataset.ownColor;
    const own = settings.colors[key];
    input.value = own || shownColor(OWN_VARS[key]);
    const label = document.querySelector(`[data-value="${key}"]`);
    label.textContent = own || "как в теме";
    label.classList.toggle("theme", !own);
    document.querySelector(`[data-reset="${key}"]`).disabled = !own;
  }
  renderPresets();
}

// Системные цвета без своих — для миниатюры «Как в Firefox».
const systemColors = {};
function readSystemColors() {
  const style = document.documentElement.style;
  const saved = Object.values(OWN_VARS).map((prop) => [prop, style.getPropertyValue(prop)]);
  for (const [, prop] of saved) style.removeProperty(prop);
  for (const [key, prop] of Object.entries(OWN_VARS)) systemColors[key] = shownColor(prop);
  for (const [prop, value] of saved) if (value) style.setProperty(prop, value);
}

$presets.addEventListener("click", (e) => {
  const btn = e.target.closest(".preset");
  if (!btn) return;
  const p = S.COLOR_PRESETS.find((x) => x.id === btn.dataset.preset);
  settings.colors = { ...p.colors };
  renderColors();
  save({ colors: p.colors }).catch(report);
});

document.addEventListener("input", (e) => {
  const input = e.target.closest("[data-own-color]");
  if (!input) return;
  settings.colors = { ...settings.colors, [input.dataset.ownColor]: input.value };
  renderColors();
  saveSoon({ colors: { [input.dataset.ownColor]: input.value } });
});

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-reset]");
  if (!btn) return;
  settings.colors = { ...settings.colors, [btn.dataset.reset]: "" };
  renderColors();
  save({ colors: { [btn.dataset.reset]: "" } }).catch(report);
});

// ---------------------------------------------------------------- плагины
//
// Список и включение — у фона (getPlugins / setPlugin); он же хранит,
// какие включены (storage, ключ PLUGINS_KEY), и сам подключает плагин к
// открытым вкладкам.

const PLUGINS_KEY = "pluginsEnabled";
const $plugins = document.getElementById("plugins");

async function renderPlugins() {
  const list = await browser.runtime.sendMessage({ type: "getPlugins" });
  $plugins.textContent = "";
  if (!Array.isArray(list) || list.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Плагинов нет.";
    $plugins.append(empty);
    return;
  }
  for (const p of list) {
    const row = document.createElement("label");
    row.className = "row";
    const text = document.createElement("span");
    text.className = "row-text";
    const name = document.createElement("b");
    name.textContent = p.name;
    text.append(name);
    if (p.description) {
      const desc = document.createElement("small");
      desc.textContent = p.description;
      text.append(desc);
    }
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "switch";
    input.dataset.plugin = p.id;
    input.checked = !!p.enabled;
    row.append(text, input);
    $plugins.append(row);
  }
}

$plugins.addEventListener("change", async (e) => {
  const input = e.target.closest("[data-plugin]");
  if (!input) return;
  try {
    const ok = await browser.runtime.sendMessage({ type: "setPlugin", id: input.dataset.plugin, enabled: input.checked });
    if (!ok) throw new Error("плагин не найден");
    $saved.classList.add("show");
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => $saved.classList.remove("show"), 1400);
  } catch (err) {
    report(err);
  }
  await renderPlugins();
});

// ---------------------------------------------------------------- правила

function renderRules() {
  $rules.textContent = "";
  if (rules.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Правил пока нет.";
    $rules.append(empty);
  }
  rules.forEach((rule, i) => $rules.append(makeRule(rule, i)));
  updateProbe();
}

function makeRule(rule, index) {
  const el = $ruleTpl.content.firstElementChild.cloneNode(true);
  el.dataset.index = index;
  const pattern = el.querySelector(".rule-pattern");
  const group = el.querySelector(".rule-group");
  pattern.value = rule.pattern;
  group.value = rule.group;

  const swatches = el.querySelector(".swatches");
  for (const color of S.GROUP_COLORS) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "swatch";
    sw.dataset.color = color;
    sw.title = GROUP_COLOR_NAMES[color];
    sw.setAttribute("role", "radio");
    sw.setAttribute("aria-checked", String(rule.color === color));
    sw.style.setProperty("--gc", `var(--c-${color})`);
    swatches.append(sw);
  }

  el.querySelector('[data-act="up"]').disabled = index === 0;
  el.querySelector('[data-act="down"]').disabled = index === rules.length - 1;
  validateRule(el, rule);
  return el;
}

function validateRule(el, rule) {
  const bad = rule.pattern.trim() !== "" && !S.isValidPattern(rule.pattern);
  el.querySelector(".rule-pattern").classList.toggle("invalid", bad);
  el.querySelector(".rule-error").hidden = !bad;
}

function ruleIndexOf(node) {
  const el = node.closest(".rule");
  return el ? Number(el.dataset.index) : -1;
}

$rules.addEventListener("input", (e) => {
  const i = ruleIndexOf(e.target);
  if (i < 0) return;
  if (e.target.classList.contains("rule-pattern")) rules[i].pattern = e.target.value;
  else if (e.target.classList.contains("rule-group")) rules[i].group = e.target.value;
  validateRule(e.target.closest(".rule"), rules[i]);
  updateProbe();
  saveSoon({ groupRules: rules.map((rule) => ({ ...rule })) });
});

$rules.addEventListener("click", (e) => {
  const i = ruleIndexOf(e.target);
  if (i < 0) return;
  const sw = e.target.closest(".swatch");
  if (sw) {
    rules[i].color = sw.dataset.color;
    for (const b of sw.parentElement.children) b.setAttribute("aria-checked", String(b === sw));
    saveRules().catch(report);
    return;
  }
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "remove") rules.splice(i, 1);
  else if (act === "up" && i > 0) [rules[i - 1], rules[i]] = [rules[i], rules[i - 1]];
  else if (act === "down" && i < rules.length - 1) [rules[i + 1], rules[i]] = [rules[i], rules[i + 1]];
  else return;
  renderRules();
  saveRules().catch(report);
});

document.getElementById("rule-add").addEventListener("click", () => {
  rules.push({ pattern: "", group: "", color: S.GROUP_COLORS[(rules.length + 1) % S.GROUP_COLORS.length] });
  renderRules();
  $rules.querySelector(".rule:last-child .rule-pattern").focus();
});

document.getElementById("rules-apply").addEventListener("click", async () => {
  clearTimeout(saveTimer);
  $rulesStatus.textContent = "…";
  try {
    // Фон перечитывает настройки из storage — ждём, пока запись дойдёт.
    await saveRules();
    const n = await browser.runtime.sendMessage({ type: "applyGroupRules" });
    $rulesStatus.textContent = n ? `Разложено по группам: ${n}` : "Подходящих вкладок вне групп нет";
  } catch (err) {
    report(err);
    $rulesStatus.textContent = "Не получилось — подробности в консоли";
  }
});

// Проверка адреса: какое правило сработает.
const $probe = document.getElementById("probe-url");
const $probeResult = document.getElementById("probe-result");

function updateProbe() {
  const url = $probe.value.trim();
  if (!url) {
    $probeResult.textContent = "";
    return;
  }
  const full = /^[a-z]+:\/\//i.test(url) ? url : "https://" + url;
  const rule = S.matchGroupRule(S.normalizeSettings({ groupRules: rules }).groupRules, full);
  $probeResult.className = "probe-result" + (rule ? " hit" : "");
  $probeResult.textContent = rule ? `→ группа «${rule.group}»` : "→ ни одно правило не подходит";
}

$probe.addEventListener("input", updateProbe);

// ---------------------------------------------------------------- горячие клавиши

const $shortcuts = document.getElementById("shortcuts");
let recording = null;

async function renderShortcuts() {
  if (!browser.commands) return;
  const list = await browser.commands.getAll();
  $shortcuts.textContent = "";
  for (const c of list) {
    const row = document.createElement("div");
    row.className = "shortcut";
    row.dataset.name = c.name;

    const label = document.createElement("span");
    label.className = "shortcut-label";
    label.textContent = c.description || c.name;

    const key = document.createElement("button");
    key.type = "button";
    key.className = "kbd" + (c.shortcut ? "" : " none");
    key.dataset.act = "record";
    key.textContent = c.shortcut ? S.formatShortcut(c.shortcut, os) : "не назначено";
    key.title = "Нажмите, чтобы назначить другое сочетание";

    const tools = document.createElement("span");
    tools.className = "shortcut-tools";
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "icon-btn";
    clear.dataset.act = "clear";
    clear.dataset.icon = "x";
    clear.title = "Убрать сочетание";
    clear.disabled = !c.shortcut;
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "icon-btn";
    reset.dataset.act = "reset";
    reset.dataset.icon = "rotate-ccw";
    reset.title = "Вернуть сочетание по умолчанию";
    tools.append(clear, reset);

    const error = document.createElement("span");
    error.className = "shortcut-error";
    error.hidden = true;

    row.append(label, key, tools, error);
    $shortcuts.append(row);
  }
}

function showShortcutError(row, text) {
  const el = row.querySelector(".shortcut-error");
  el.textContent = text;
  el.hidden = !text;
}

function stopRecording() {
  if (!recording) return;
  recording.classList.remove("recording");
  recording = null;
}

$shortcuts.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-act]");
  const row = e.target.closest(".shortcut");
  if (!btn || !row) return;
  const name = row.dataset.name;
  showShortcutError(row, "");
  try {
    if (btn.dataset.act === "record") {
      stopRecording();
      recording = btn;
      btn.classList.add("recording");
      btn.textContent = "Нажмите сочетание… (Esc — отмена)";
      btn.focus();
      return;
    }
    if (btn.dataset.act === "clear") await browser.commands.update({ name, shortcut: "" });
    else if (btn.dataset.act === "reset") await browser.commands.reset(name);
    await renderShortcuts();
  } catch (err) {
    report(err);
    showShortcutError(row, "Firefox не принял: " + (err && err.message ? err.message : err));
  }
});

document.addEventListener(
  "keydown",
  async (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    const row = recording.closest(".shortcut");
    if (e.key === "Escape") {
      stopRecording();
      await renderShortcuts();
      return;
    }
    const result = S.shortcutFromEvent(e, os);
    if (!result) return;
    if (result.error) {
      showShortcutError(row, result.error);
      return;
    }
    // Своё же сочетание у другой команды — Firefox бы молча принял, а
    // сработала бы только одна.
    const list = await browser.commands.getAll();
    const clash = list.find((c) => c.name !== row.dataset.name && c.shortcut === result.shortcut);
    if (clash) {
      showShortcutError(row, `Уже назначено: «${clash.description || clash.name}»`);
      return;
    }
    stopRecording();
    try {
      await browser.commands.update({ name: row.dataset.name, shortcut: result.shortcut });
      await renderShortcuts();
    } catch (err) {
      report(err);
      await renderShortcuts();
      const fresh = $shortcuts.querySelector(`[data-name="${CSS.escape(row.dataset.name)}"]`);
      if (fresh) showShortcutError(fresh, "Firefox не принял это сочетание");
    }
  },
  true
);

document.addEventListener("mousedown", (e) => {
  if (recording && !recording.contains(e.target)) {
    stopRecording();
    renderShortcuts().catch(report);
  }
});

const $openShortcuts = document.getElementById("open-shortcuts");
if (browser.commands && typeof browser.commands.openShortcutSettings === "function") {
  document.getElementById("shortcuts-more").hidden = false;
  $openShortcuts.addEventListener("click", () => browser.commands.openShortcutSettings().catch(report));
}

// ---------------------------------------------------------------- фон панели
//
// Настройки вида лежат в settings.background, картинка — отдельным ключом:
// ползунки пишутся часто и не должны каждый раз перезаписывать её.

const BG_SLIDERS = [
  ["opacity", "Непрозрачность", "%"],
  ["blur", "Размытие", " px"],
  ["brightness", "Яркость", "%"],
  ["saturate", "Насыщенность", "%"],
  ["zoom", "Масштаб", "%"],
  ["x", "По горизонтали", "%"],
  ["y", "По вертикали", "%"],
];
const BG_MAX_SIDE = 1600;
const BG_QUALITY = 0.85;
const $bgPreview = document.getElementById("bg-preview-image");
const $bgStatus = document.getElementById("bg-status");

function applyBackgroundPreview() {
  Object.assign($bgPreview.style, S.backgroundStyle(settings.background));
}

function renderBackgroundSliders() {
  const box = document.getElementById("bg-sliders");
  box.replaceChildren(
    ...BG_SLIDERS.map(([key, label, unit]) => {
      const [min, max] = S.BACKGROUND_LIMITS[key];
      const row = document.createElement("label");
      row.className = "bg-slider";
      const name = document.createElement("span");
      name.textContent = label;
      const input = document.createElement("input");
      input.type = "range";
      input.min = min;
      input.max = max;
      input.value = settings.background[key];
      input.dataset.bg = key;
      const value = document.createElement("output");
      value.textContent = settings.background[key] + unit;
      input.addEventListener("input", () => {
        settings.background = { ...settings.background, [key]: Number(input.value) };
        value.textContent = input.value + unit;
        applyBackgroundPreview();
        saveSoon({ background: { [key]: Number(input.value) } });
      });
      row.append(name, input, value);
      return row;
    })
  );
  applyBackgroundPreview();
}

function showBackgroundImage(dataUrl) {
  const has = typeof dataUrl === "string" && dataUrl.startsWith("data:image/");
  $bgPreview.style.backgroundImage = has ? `url("${dataUrl}")` : "";
  document.getElementById("bg-preview-empty").hidden = has;
  document.getElementById("bg-remove").disabled = !has;
}

// Файл → уменьшенная картинка в webp: панель открывается часто, а большой файл
// замедлил бы и её, и чтение хранилища.
async function fileToBackground(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    // У SVG без размеров ширина и высота могут быть нулевыми.
    const width = img.naturalWidth || BG_MAX_SIDE;
    const height = img.naturalHeight || BG_MAX_SIDE;
    const scale = Math.min(1, BG_MAX_SIDE / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/webp", BG_QUALITY);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function pickBackgroundFile(file) {
  $bgStatus.textContent = "…";
  try {
    const dataUrl = await fileToBackground(file);
    await browser.storage.local.set({ [S.BACKGROUND_IMAGE_KEY]: dataUrl });
    showBackgroundImage(dataUrl);
    $bgStatus.textContent = "";
  } catch (err) {
    report(err);
    $bgStatus.textContent = "Не удалось открыть этот файл как картинку.";
  }
}

async function removeBackground() {
  await browser.storage.local.remove(S.BACKGROUND_IMAGE_KEY);
  showBackgroundImage("");
}

document.getElementById("bg-file").addEventListener("change", (e) => {
  const [file] = e.target.files;
  e.target.value = "";
  if (file) pickBackgroundFile(file);
});
document.getElementById("bg-remove").addEventListener("click", () => removeBackground().catch(report));
document.getElementById("bg-reset").addEventListener("click", () => {
  settings.background = { ...S.normalizeSettings(null).background };
  renderBackgroundSliders();
  save({ background: settings.background }).catch(report);
});

async function renderBackground() {
  renderBackgroundSliders();
  showBackgroundImage((await browser.storage.local.get(S.BACKGROUND_IMAGE_KEY))[S.BACKGROUND_IMAGE_KEY]);
}

// ---------------------------------------------------------------- резервные копии

const BACKUP_REASONS = {
  current: "Текущая сессия",
  interrupted: "Снимок после задержки восстановления",
  startup: "При запуске браузера",
  manual: "Перед ручным восстановлением",
  shrink: "Вкладок стало намного меньше",
  timed: "По расписанию",
};

function formatBackupTime(ms) {
  return ms ? new Date(ms).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" }) : "неизвестно когда";
}

function plural(n, one, few, many) {
  const a = n % 100;
  const b = n % 10;
  if (a >= 11 && a <= 14) return many;
  return b === 1 ? one : b >= 2 && b <= 4 ? few : many;
}

function describeBackup(b) {
  let text = `${b.tabs} ${plural(b.tabs, "вкладка", "вкладки", "вкладок")}`;
  if (b.windows > 1) text += `, ${b.windows} ${plural(b.windows, "окно", "окна", "окон")}`;
  if (b.groups) text += `, ${b.groups} ${plural(b.groups, "группа", "группы", "групп")}`;
  return text;
}

function restoreSummary(r) {
  if (r.error) return "Восстановление прервано: часть вкладок могла не вернуться.";
  if (r.failed.length) return `Не удалось вернуть вкладок: ${r.failed.length} из ${r.total}. Firefox не разрешает расширениям открывать такие адреса.`;
  return "";
}

async function renderBackups() {
  const box = document.getElementById("backups");
  const { backups, report: last } = await browser.runtime.sendMessage({ type: "listBackups" });
  const note = document.getElementById("backups-report");
  note.textContent = last ? restoreSummary(last) : "";
  note.hidden = !note.textContent;
  box.replaceChildren(
    ...backups.map((b) => {
      const row = document.createElement("div");
      row.className = "backup";
      row.dataset.key = b.key;
      const info = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = describeBackup(b);
      const sub = document.createElement("small");
      sub.textContent = `${BACKUP_REASONS[b.reason] || b.reason} · ${formatBackupTime(b.savedAt)}`;
      info.append(title, sub);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn ghost";
      button.textContent = "Вернуть";
      button.addEventListener("click", () => restoreBackupClick(b.key, button));
      row.append(info, button);
      return row;
    })
  );
  if (!backups.length) box.textContent = "Копий пока нет.";
}

async function restoreBackupClick(key, button) {
  const status = document.getElementById("backups-status");
  button.disabled = true;
  try {
    const r = await browser.runtime.sendMessage({ type: "restoreBackup", key });
    const opened = r.restored;
    const summary = restoreSummary(r);
    status.textContent = summary || (r.total === 0 ? "Копия пуста." : `Готово: ${opened} из ${r.total} вкладок на месте.`);
    await renderBackups();
  } catch (err) {
    status.textContent = "Не получилось: " + err.message;
    report(err);
  } finally {
    button.disabled = false;
  }
}

// ---------------------------------------------------------------- старт

async function checkContainers() {
  const note = document.getElementById("containers-note");
  try {
    if (!browser.contextualIdentities) throw new Error("no api");
    const list = await browser.contextualIdentities.query({});
    if (list.length === 0) note.textContent += " Контейнеров пока нет — их создают в настройках Firefox.";
  } catch (err) {
    note.textContent += " Сейчас контейнеры выключены в Firefox (privacy.userContext.enabled).";
  }
}

(async () => {
  try {
    const [stored, info] = await Promise.all([
      browser.storage.local.get(S.SETTINGS_KEY),
      browser.runtime.getPlatformInfo().catch(() => ({ os: "linux" })),
    ]);
    os = info.os;
    storedSettings = S.normalizeSettings(stored[S.SETTINGS_KEY]);
    settings = storedSettings;
    rules = settings.groupRules.map((r) => ({ ...r }));
    readSystemColors();
    renderColors();
    renderToggles();
    renderRules();
    await Promise.all([renderShortcuts(), checkContainers(), renderPlugins(), renderBackups(), renderBackground()]);
  } catch (err) {
    report(err);
  }
})();

// При внешней записи сохраняем локальные изменения, ожидающие отправки.
function syncControls() {
  const draft = S.mergeSettingsPatch(activePatch, pendingPatch);
  settings = S.normalizeSettings(S.mergeSettingsPatch(storedSettings, draft));
  renderToggles();
  renderColors();
  for (const input of document.querySelectorAll("[data-bg]")) {
    input.value = settings.background[input.dataset.bg];
    input.nextElementSibling.textContent = input.value + (input.dataset.bg === "blur" ? " px" : "%");
  }
  applyBackgroundPreview();
}

browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[PLUGINS_KEY]) renderPlugins().catch(report);
  if (area !== "local" || !changes[S.SETTINGS_KEY]) return;
  const previous = storedSettings;
  storedSettings = S.normalizeSettings(changes[S.SETTINGS_KEY].newValue);
  syncControls();
  if (!Object.hasOwn(activePatch, "groupRules") && !Object.hasOwn(pendingPatch, "groupRules") &&
      JSON.stringify(previous.groupRules) !== JSON.stringify(storedSettings.groupRules)) {
    rules = storedSettings.groupRules.map((rule) => ({ ...rule }));
    renderRules();
  }
});
if (browser.commands && browser.commands.onChanged) browser.commands.onChanged.addListener(() => renderShortcuts().catch(report));
