"use strict";

/*
 * Чистая логика боковой панели — без DOM и без browser.*, чтобы её можно было
 * покрыть юнит-тестами в node. sidebar.js только исполняет то, что решено здесь.
 *
 * Группа с вкладками нативная. Группа, содержащая только подгруппы,
 * существует в дереве боковой панели.
 */

const NO_GROUP = -1;

// Цвета групп — из shared/settings.js (подключается раньше этого файла).
const GROUP_COLORS = (typeof module !== "undefined" && module.exports ? require("../shared/settings.js") : SidebarSettings)
  .GROUP_COLORS;

function isGrouped(tab) {
  return tab.groupId !== undefined && tab.groupId !== NO_GROUP;
}

const LayoutGroupTree = typeof module !== "undefined" && module.exports ? require("../shared/group-tree.js") : SidebarGroupTree;

// Целая часть позиции — число вкладок перед подгруппой. Дробная
// задаёт порядок подгрупп, попавших в один промежуток.
function mixedGroupOrder(tabIds, groupIds, positions) {
  const children = groupIds.map((id) => {
    const position = positions.get(id) ?? tabIds.length;
    return { kind: "group", id, slot: Math.min(Math.floor(position), tabIds.length), fraction: position % 1 };
  }).sort((a, b) => a.slot - b.slot || a.fraction - b.fraction);
  const rows = [];
  let child = 0;
  for (let slot = 0; slot <= tabIds.length; slot++) {
    while (children[child]?.slot === slot) rows.push(children[child++]);
    if (slot < tabIds.length) rows.push({ kind: "tab", id: tabIds[slot] });
  }
  return rows;
}

function positionsForOrder(rows, parentId) {
  const positions = [];
  const denominator = rows.filter((row) => row.kind === "group").length + 1;
  let slot = 0;
  let rank = 0;
  for (const row of rows) {
    if (row.kind === "tab") {
      slot++;
      rank = 0;
    } else {
      positions.push([row.id, parentId, slot + ++rank / denominator]);
    }
  }
  return positions;
}

function directGroupOrder(parentId, tabsById, parents, positions) {
  const memberIds = [];
  const groupIds = new Set();
  for (const tab of [...tabsById.values()].sort((a, b) => a.index - b.index)) {
    if (tab.hidden) continue;
    if (tab.groupId === parentId) memberIds.push(tab.id);
    for (let child = tab.groupId; parents.has(child); child = parents.get(child)) {
      if (parents.get(child) === parentId) {
        groupIds.add(child);
        break;
      }
    }
  }
  return mixedGroupOrder(memberIds, [...groupIds], positions);
}

function insertAtDrop(rows, target, added) {
  if (target.zone === "onto") {
    rows.push(...added);
    return;
  }
  const id = target.kind === "group" ? target.groupId : target.tabId;
  const index = rows.findIndex((row) => row.kind === target.kind && row.id === id);
  if (index >= 0) rows.splice(index + Number(target.zone === "after"), 0, ...added);
  else rows.push(...added);
}

function buildLayout(tabs, groupsById, parents = new Map(), positions = new Map()) {
  parents = LayoutGroupTree.groupParents(parents);
  const sorted = tabs.filter((tab) => !tab.hidden).sort((a, b) => a.index - b.index);
  const pinned = [];
  const roots = [];
  const nodes = new Map();

  for (const tab of sorted) {
    if (tab.pinned) {
      pinned.push(tab);
    } else if (!isGrouped(tab)) {
      roots.push({ kind: "tab", tab, groupId: NO_GROUP });
    } else {
      let node = nodes.get(tab.groupId);
      if (!node) {
        for (let id = parents.get(tab.groupId); id !== undefined; id = parents.get(id)) {
          const folder = groupsById.get(id);
          if (!folder?.folder || nodes.has(id)) continue;
          const ancestor = { kind: "group", group: folder, tabs: [], children: [], active: false };
          nodes.set(id, ancestor);
          roots.push(ancestor);
        }
        const group = groupsById.get(tab.groupId) || { id: tab.groupId, title: "", color: "grey", collapsed: false };
        node = { kind: "group", group, tabs: [], children: [], active: false };
        nodes.set(group.id, node);
        roots.push(node);
      }
      node.tabs.push(tab);
    }
  }

  const links = LayoutGroupTree.groupParents(parents, nodes);
  for (const node of nodes.values()) {
    const parent = links.get(node.group.id);
    if (parent !== undefined) nodes.get(parent).children.push(node);
    if (node.tabs.some((tab) => tab.active)) {
      for (let active = node; active && !active.active; active = nodes.get(links.get(active.group.id))) {
        active.active = true;
      }
    }
  }

  const rows = [];
  const stack = roots.filter((node) => node.kind === "tab" || !links.has(node.group.id))
    .reverse().map((node) => ({ node, depth: 0, hidden: false }));
  while (stack.length) {
    const { node, depth, hidden } = stack.pop();
    if (node.kind === "tab") {
      rows.push(node);
      continue;
    }
    if (hidden && !node.active) continue;
    const { group, tabs: members, children } = node;
    rows.push({ kind: "group", group, count: members.length, depth });
    // В свёрнутом дереве оставляем видимой цепочку активной вкладки.
    const hideChildren = hidden || group.collapsed;
    const order = mixedGroupOrder(members.map((tab) => tab.id), children.map((child) => child.group.id), positions);
    const memberById = new Map(members.map((tab) => [tab.id, tab]));
    for (const row of order.reverse()) {
      if (row.kind === "group") {
        stack.push({ node: nodes.get(row.id), depth: depth + 1, hidden: hideChildren });
      } else {
        const tab = memberById.get(row.id);
        if (!hideChildren || tab.active) stack.push({ node: { kind: "tab", tab, groupId: group.id, depth } });
      }
    }
  }

  return { pinned, rows };
}

// Иконка для строки: своя, если вкладка её знает, иначе — запомненная
// иконка сайта (кэш ведёт background.js). Так незагруженные (discarded)
// вкладки показывают иконку, не загружаясь.
// Разбор адреса — с запоминанием: адрес вкладки меняется редко, а
// значок и дубликаты спрашивают его на каждой перерисовке.
// { protocol, hostname, noHash } или null, если адрес не разобрать.
const parsedUrls = new Map();
const PARSED_URLS_MAX = 2000;

function parseUrl(url) {
  let p = parsedUrls.get(url);
  if (p !== undefined) return p;
  try {
    const u = new URL(url);
    const protocol = u.protocol;
    const hostname = u.hostname;
    u.hash = "";
    p = { protocol, hostname, noHash: u.href };
  } catch (e) {
    p = null;
  }
  if (parsedUrls.size >= PARSED_URLS_MAX) parsedUrls.clear();
  parsedUrls.set(url, p);
  return p;
}

function iconFor(tab, cache) {
  const own = tab.favIconUrl || "";
  if (own && !own.startsWith("chrome:")) return own;
  const u = tab.url ? parseUrl(tab.url) : null;
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) return own;
  // chrome:-значок у сайта — это значок страницы ошибки Firefox (ⓘ или ⚠):
  // страница не загрузилась, например сеть ещё не поднялась при запуске.
  // Вкладку всё равно узнаём по значку сайта.
  return (cache && cache.get(u.hostname)) || "";
}

// Решает, что означает бросок перетаскиваемых вкладок. Порядок в панели и
// принадлежность группе задаются одним жестом:
//   before/after вкладки  — встать рядом и принять её группу (или выйти из группы);
//   onto вкладки          — создать группу или подгруппу с этой вкладкой;
//   onto заголовка группы — вступить в эту группу;
//   end (пустое место)    — выйти из групп и уйти в конец окна.
// Возвращает намерение { group, anchor } или null, если бросок бессмысленный.
// Индекс для tabs.move здесь не считается: групповые операции сами двигают
// вкладки, поэтому индекс вычисляется уже после них по свежему состоянию
// (см. computeMoveIndex).
function planDrop(draggedIds, target, tabsById, parents = new Map(), createSubgroups = true) {
  const dragged = draggedIds.filter((id) => !(target.tabId !== undefined && id === target.tabId && target.zone === "onto"));
  if (dragged.length === 0) return null;

  const draggedTabs = dragged.map((id) => tabsById.get(id)).filter(Boolean);
  const anyPinned = draggedTabs.some((t) => t.pinned);
  const allPinned = draggedTabs.length > 0 && draggedTabs.every((t) => t.pinned);

  if (target.kind === "end") {
    if (anyPinned) return null;
    return { ids: dragged, group: { type: "ungroup" }, anchor: { end: true } };
  }

  if (target.kind === "group") {
    if (anyPinned) return null;
    if (target.zone === "before" || target.zone === "after") {
      const members = groupMembers(tabsById, target.groupId);
      if (!members.length) members.push(...groupBranchMembers(tabsById, target.groupId, parents));
      const edge = target.zone === "before" ? members[0] : members.at(-1);
      if (!edge || dragged.includes(edge.id)) return null;
      const parentId = parents.get(target.groupId);
      // Firefox держит вкладки родителя подряд. Панель показывает их перед
      // заголовками его подгрупп.
      if (parentId !== undefined) return { ids: dragged, group: { type: "join", groupId: parentId }, anchor: null };
      return { ids: dragged, group: { type: "ungroup" }, anchor: { tabId: edge.id, side: target.zone } };
    }
    return { ids: dragged, group: { type: "join", groupId: target.groupId }, anchor: null };
  }

  const targetTab = tabsById.get(target.tabId);
  if (!targetTab) return null;

  // Закреплённые и обычные вкладки живут в разных зонах: Firefox не даёт
  // перемешать их через tabs.move, поэтому такие броски просто игнорируются.
  if (targetTab.pinned) {
    if (!allPinned || target.zone === "onto") return null;
    if (dragged.includes(targetTab.id)) return null;
    return { ids: dragged, group: null, anchor: { tabId: targetTab.id, side: target.zone } };
  }
  if (anyPinned) return null;

  if (target.zone === "onto") {
    if (isGrouped(targetTab) && createSubgroups) {
      return { ids: dragged, group: { type: "subgroup", withTabId: targetTab.id }, anchor: null };
    }
    const group = isGrouped(targetTab) ? { type: "join", groupId: targetTab.groupId } : { type: "new", withTabId: targetTab.id };
    return { ids: dragged, group, anchor: { tabId: targetTab.id, side: "after" } };
  }

  if (dragged.includes(targetTab.id)) return null;

  const group = isGrouped(targetTab) ? { type: "join", groupId: targetTab.groupId } : { type: "ungroup" };
  return { ids: dragged, group, anchor: { tabId: targetTab.id, side: target.zone } };
}

function groupMembers(tabsById, groupId) {
  const members = [];
  for (const t of tabsById.values()) if (t.groupId === groupId) members.push(t);
  return members.sort((a, b) => a.index - b.index);
}

function groupBranchMembers(tabsById, groupId, parents) {
  const members = [];
  for (const tab of tabsById.values()) {
    for (let id = tab.groupId; id !== undefined; id = parents.get(id)) {
      if (id !== groupId) continue;
      members.push(tab);
      break;
    }
  }
  return members.sort((a, b) => a.index - b.index);
}

// Середина цели вкладывает дерево, край меняет порядок среди соседей.
function planGroupDrop(groupId, target, tabsById, parents = new Map(), positions = new Map()) {
  const own = groupMembers(tabsById, groupId);
  const members = own.length ? own : groupBranchMembers(tabsById, groupId, parents);
  const memberIds = members.map((t) => t.id);

  if (target.kind === "end") return { groupId, memberIds, anchor: { end: true } };

  let otherGroupId;
  const side = target.zone === "after" ? "after" : "before";

  if (target.kind === "group") {
    otherGroupId = target.groupId;
  } else {
    const t = tabsById.get(target.tabId);
    if (!t || t.pinned) return null;
    if (!isGrouped(t)) {
      if (t.groupId === groupId) return null;
      return { groupId, memberIds, anchor: { tabId: t.id, side } };
    }
    otherGroupId = t.groupId;
  }

  if (!LayoutGroupTree.canSetParent(parents, groupId, otherGroupId)) return null;
  if (target.zone === "onto") {
    return { groupId, memberIds, parentId: otherGroupId, anchor: null };
  }
  if (target.kind === "tab") {
    const members = groupMembers(tabsById, otherGroupId).filter((tab) => !tab.hidden);
    const index = members.findIndex((tab) => tab.id === target.tabId);
    if (index < 0) return null;
    return { groupId, memberIds, parentId: otherGroupId, position: index + (side === "after" ? 1 : 0), anchor: null };
  }
  const other = groupMembers(tabsById, otherGroupId);
  if (!other.length) other.push(...groupBranchMembers(tabsById, otherGroupId, parents));
  if (other.length === 0) return null;
  const edge = side === "before" ? other[0] : other[other.length - 1];
  const parentId = parents.get(otherGroupId);
  const plan = { groupId, memberIds, anchor: { tabId: edge.id, side } };
  if (parentId !== undefined) {
    plan.parentId = parentId;
    plan.position = positions.get(otherGroupId);
  }
  return plan;
}

function planNestedGroupOrder(groupId, parentId, target, tabsById, parents, positions) {
  const rows = directGroupOrder(parentId, tabsById, parents, positions)
    .filter((row) => row.kind !== "group" || row.id !== groupId);
  insertAtDrop(rows, target, [{ kind: "group", id: groupId }]);
  return positionsForOrder(rows, parentId);
}

function planMixedTabOrder(plan, target, tabsById, parents, positions) {
  const createsSubgroup = plan.group?.type === "subgroup";
  const moved = new Set(plan.ids);
  if (createsSubgroup) moved.add(target.tabId);
  const destination = createsSubgroup ? tabsById.get(target.tabId).groupId : plan.group?.groupId;
  const affected = new Set([...moved].map((id) => tabsById.get(id)?.groupId));
  affected.add(destination);
  affected.delete(undefined);
  affected.delete(NO_GROUP);

  const changes = [];
  let anchor = plan.anchor;
  for (const parentId of affected) {
    const rows = directGroupOrder(parentId, tabsById, parents, positions);
    if (!rows.some((row) => row.kind === "group") && !(createsSubgroup && parentId === destination)) continue;
    if (parentId === destination) {
      if (createsSubgroup) {
        insertAtDrop(rows, { ...target, zone: "before" }, [{ kind: "group", id: null }]);
      } else {
        const added = plan.ids.map((id) => ({ kind: "tab", id }));
        const keep = rows.filter((row) => row.kind === "group" || !moved.has(row.id));
        insertAtDrop(keep, target, added);
        const insertion = keep.indexOf(added[0]);
        const next = keep.slice(insertion + added.length).find((row) => row.kind === "tab");
        const previous = keep.slice(0, insertion).findLast((row) => row.kind === "tab");
        anchor = next ? { tabId: next.id, side: "before" } : previous ? { tabId: previous.id, side: "after" } : null;
        changes.push(...positionsForOrder(keep, parentId));
        continue;
      }
    }
    const keep = rows.filter((row) => row.kind === "group" || !moved.has(row.id));
    changes.push(...positionsForOrder(keep, parentId));
  }
  return { anchor, changes };
}

// Итоговый index для tabs.move(ids, {index}) по свежему списку вкладок окна.
// tabs.move трактует index как позицию ПОСЛЕ изъятия перемещаемых вкладок,
// поэтому из точки вставки вычитаются перемещаемые вкладки, стоящие перед ней.
// null — двигать не нужно (якоря нет или он сам среди перемещаемых).
function computeMoveIndex(tabs, ids, anchor) {
  if (!anchor) return null;
  if (anchor.end) return -1;

  const anchorTab = tabs.find((t) => t.id === anchor.tabId);
  if (!anchorTab || ids.includes(anchorTab.id)) return null;

  const insertAt = anchorTab.index + (anchor.side === "after" ? 1 : 0);
  const idSet = new Set(ids);
  const movedBefore = tabs.filter((t) => idSet.has(t.id) && t.index < insertAt).length;
  return insertAt - movedBefore;
}

// Диапазон для Shift+клика: все вкладки между двумя (включительно) в порядке
// отображения. Порядок строк берётся из уже построенного layout, чтобы
// вкладки свёрнутых групп в диапазон не попадали.
function rangeBetween(orderedIds, fromId, toId) {
  const a = orderedIds.indexOf(fromId);
  const b = orderedIds.indexOf(toId);
  if (a === -1 || b === -1) return b === -1 ? [] : [toId];
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  return orderedIds.slice(lo, hi + 1);
}

// Зона броска по вертикальной позиции курсора внутри строки. Для вкладки:
// Верхняя и нижняя трети — вставка, средняя — группировка.
// Для закреплённых иконок зона определяется по горизонтали и "onto" не бывает.
function dropZone(offset, size, allowOnto, previous) {
  const slop = Math.min(2, size / 12);
  const before = size / (allowOnto ? 3 : 2);
  const after = size - before;
  if (previous === "before" && offset < before + slop) return "before";
  if (previous === "after" && offset >= after - slop) return "after";
  if (previous === "onto" && offset >= before - slop && offset < after + slop) return "onto";
  if (offset < before) return "before";
  if (allowOnto && offset < after) return "onto";
  return "after";
}

// ---------------------------------------------------------------- дубликаты

const DUP_SCHEMES = ["http:", "https:", "file:", "ftp:"];

// «Та же страница»: адрес без #якоря в том же контейнере (в разных
// контейнерах — разные куки, это разные страницы). Служебные страницы
// (новая вкладка, about:) дубликатами не считаются.
function dupKey(tab) {
  if (!tab || !tab.url) return null;
  const u = parseUrl(tab.url);
  if (!u || !DUP_SCHEMES.includes(u.protocol)) return null;
  return (tab.cookieStoreId || "") + " " + u.noHash;
}

// key → вкладки одной страницы (по порядку в окне), только где их больше одной.
function duplicateSets(tabs) {
  const byKey = new Map();
  for (const t of tabs) {
    if (t.hidden) continue;
    const key = dupKey(t);
    if (key === null) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(t);
  }
  for (const [key, list] of byKey) {
    if (list.length < 2) byKey.delete(key);
    else list.sort((a, b) => a.index - b.index);
  }
  return byKey;
}

// Какую из одинаковых вкладок оставить: закреплённую, затем активную,
// затем загруженную, затем первую по порядку.
function keeperOf(list) {
  const rank = (t) => (t.pinned ? 0 : t.active ? 1 : !t.discarded ? 2 : 3);
  return list.reduce((best, t) => (rank(t) < rank(best) || (rank(t) === rank(best) && t.index < best.index) ? t : best));
}

// Что закрыть, чтобы от каждой страницы осталась одна вкладка. Закреплённые
// не закрываются никогда, даже если их копий несколько. sets — уже
// посчитанный duplicateSets(tabs), чтобы панель не считала его дважды.
function duplicatesToClose(tabs, sets = duplicateSets(tabs)) {
  const ids = [];
  for (const list of sets.values()) {
    const keep = keeperOf(list);
    for (const t of list) if (t !== keep && !t.pinned) ids.push(t.id);
  }
  return ids;
}

// Остальные вкладки той же страницы, что и tab (её саму и закреплённые оставляем).
function duplicatesOf(tab, tabs) {
  const key = dupKey(tab);
  if (key === null) return [];
  return tabs.filter((t) => t.id !== tab.id && !t.hidden && !t.pinned && dupKey(t) === key).map((t) => t.id);
}

// ---------------------------------------------------------------- контейнеры

const DEFAULT_STORE = "firefox-default";

// Контейнер вкладки (из contextualIdentities) или null — обычная вкладка.
function containerOf(tab, containers) {
  const id = tab && tab.cookieStoreId;
  if (!id || id === DEFAULT_STORE || !containers) return null;
  return containers.get(id) || null;
}

// Сменить контейнер у открытой вкладки нельзя — её переоткрывают в нужном.
// Что передать в tabs.create: { url } для обычной страницы, {} для новой
// вкладки, null — так нельзя (about:, file:, страницы расширений
// tabs.create не открывает).
function reopenProps(tab) {
  const url = tab && tab.url;
  if (!url || url === "about:newtab" || url === "about:blank" || url === "about:home") return {};
  return /^(https?|ftp):/i.test(url) ? { url } : null;
}

// ---------------------------------------------------------------- недавно закрытые

// sessions.getRecentlyClosed() → строки блока: вкладки, закрытые в этом окне,
// и закрытые окна целиком — по времени закрытия, свежие сверху.
function closedRows(sessions, windowId, limit) {
  const rows = [];
  for (const s of sessions || []) {
    const at = closedAt(s.lastModified);
    if (s.tab && s.tab.sessionId) {
      if (s.tab.windowId !== undefined && s.tab.windowId !== windowId) continue;
      const t = s.tab;
      rows.push({ kind: "tab", sessionId: t.sessionId, title: t.title || t.url || "", url: t.url || "", favIconUrl: t.favIconUrl || "", closedAt: at });
    } else if (s.window && s.window.sessionId) {
      const tabs = s.window.tabs || [];
      const active = tabs.find((t) => t.active) || tabs[0];
      rows.push({
        kind: "window",
        sessionId: s.window.sessionId,
        title: active ? active.title || active.url || "" : "",
        count: tabs.length,
        favIconUrl: (active && active.favIconUrl) || "",
        url: (active && active.url) || "",
        closedAt: at,
      });
    }
  }
  rows.sort((a, b) => b.closedAt - a.closedAt);
  return rows.slice(0, limit);
}

// Firefox отдаёт миллисекунды, Chrome — секунды; на всякий случай понимаем оба.
function closedAt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

// «Сколько назад» коротко: «сейчас», «5 мин», «3 ч», «2 дн».
function timeAgo(at, now) {
  if (!at) return "";
  const min = Math.floor((now - at) / 60000);
  if (min < 1) return "сейчас";
  if (min < 60) return min + " мин";
  const h = Math.floor(min / 60);
  if (h < 24) return h + " ч";
  return Math.floor(h / 24) + " дн";
}

// ---------------------------------------------------------------- плеер

// Строки плеера: по одной на вкладку (из нескольких звучащих фреймов
// вкладки — играющий, иначе игравший последним). Порядок — как пришёл из
// фона: там он постоянный и меняется только перетаскиванием.
function mediaRows(sessions) {
  const byTab = new Map();
  for (const s of sessions || []) {
    const best = byTab.get(s.tabId);
    if (!best || better(s, best)) byTab.set(s.tabId, s);
  }
  return [...byTab.values()];
}

function better(a, b) {
  if (a.playing !== b.playing) return a.playing;
  return a.playedAt > b.playedAt;
}

// Позиция трека сейчас: страница присылает её не постоянно, а при событиях,
// между ними панель досчитывает сама по скорости воспроизведения.
function mediaPosition(position, playing, now) {
  if (!position || !(position.duration > 0)) return null;
  const elapsed = playing ? ((now - position.at) / 1000) * (position.rate || 1) : 0;
  return Math.min(position.duration, Math.max(0, position.position + elapsed));
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// Скорость воспроизведения: колесо и клавиши шагают по сетке RATE_STEP
// в пределах RATE_MIN…RATE_MAX; меню предлагает RATE_PRESETS.
const RATE_MIN = 0.25;
const RATE_MAX = 4;
const RATE_STEP = 0.25;
const RATE_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

// Следующая скорость в сторону dir (+1/-1). С «нестандартной» скорости
// (сайт поставил 1,1) первый шаг приводит на ближайшую точку сетки. Шаг
// зажат в RATE_MIN…RATE_MAX, но не идёт против dir: с 8× «быстрее» остаётся
// 8× (а не 4×), «медленнее» — сразу 4×.
function stepRate(rate, dir) {
  const r = Number.isFinite(rate) && rate > 0 ? rate : 1;
  const grid = r / RATE_STEP;
  const next = (dir > 0 ? Math.floor(grid + 1e-9) + 1 : Math.ceil(grid - 1e-9) - 1) * RATE_STEP;
  const clamped = Math.min(RATE_MAX, Math.max(RATE_MIN, next));
  return dir > 0 ? Math.max(r, clamped) : Math.min(r, clamped);
}

// 1 → «1×», 1.25 → «1,25×».
function formatRate(rate) {
  const r = Number.isFinite(rate) && rate > 0 ? rate : 1;
  return String(Math.round(r * 100) / 100).replace(".", ",") + "×";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    NO_GROUP,
    GROUP_COLORS,
    isGrouped,
    buildLayout,
    groupBranchMembers,
    iconFor,
    planDrop,
    planGroupDrop,
    groupMembers,
    computeMoveIndex,
    rangeBetween,
    dropZone,
    dupKey,
    duplicateSets,
    duplicatesToClose,
    duplicatesOf,
    DEFAULT_STORE,
    containerOf,
    reopenProps,
    closedRows,
    timeAgo,
    mediaRows,
    mediaPosition,
    formatTime,
    RATE_MIN,
    RATE_MAX,
    RATE_PRESETS,
    stepRate,
    formatRate,
  };
}
