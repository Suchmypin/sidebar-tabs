"use strict";

(() => {
  const GROUP_PARENTS_KEY = "tabGroupParents";

  function canSetParent(parents, child, parent) {
    for (let ancestor = parent; ancestor !== undefined; ancestor = parents.get(ancestor)) {
      if (ancestor === child) return false;
    }
    return true;
  }

  function groupParents(entries, valid) {
    const parents = new Map();
    for (const [child, parent] of entries) {
      if (!Number.isInteger(child) || child < 0 || !Number.isInteger(parent) || parent < 0) continue;
      if (valid && (!valid.has(child) || !valid.has(parent))) continue;
      if (canSetParent(parents, child, parent)) parents.set(child, parent);
    }
    return parents;
  }

  function readGroupParents(raw) {
    return groupParents(Array.isArray(raw) ? raw.filter((pair) => Array.isArray(pair)) : []);
  }

  function readGroupPositions(raw) {
    const positions = new Map();
    if (Array.isArray(raw)) {
      for (const pair of raw) {
        if (!Array.isArray(pair)) continue;
        const [child, , position] = pair;
        if (Number.isInteger(child) && validPosition(position)) positions.set(child, position);
      }
    }
    return positions;
  }

  function validPosition(position) {
    return Number.isFinite(position) && position >= 0;
  }

  function applyPositions(parents, positions, entries) {
    for (const [child, parent, position] of entries) {
      if (parents.get(child) === parent && validPosition(position)) positions.set(child, position);
    }
  }

  function savedGroupLinks(groups, matched) {
    const links = [];
    for (const [key, child] of matched) {
      const parent = matched.get(groups[key]?.parentKey);
      if (parent && child.windowId === parent.windowId) links.push([child.id, parent.id, groups[key].parentPosition]);
    }
    return links;
  }

  function createGroupHierarchy(storage, onChange) {
    let current = new Map();
    let positions = new Map();
    let hasState = false;
    let queue = storage ? storage.get(GROUP_PARENTS_KEY).then((data) => {
      current = readGroupParents(data[GROUP_PARENTS_KEY]);
      positions = readGroupPositions(data[GROUP_PARENTS_KEY]);
      hasState = Object.hasOwn(data, GROUP_PARENTS_KEY);
    }).catch((err) => console.error("[sidebar-tabs] failed to read group hierarchy", err)) : Promise.resolve();

    function update(edit) {
      const write = queue.then(async () => {
        const next = new Map(current);
        const nextPositions = new Map(positions);
        edit(next, nextPositions);
        if (next.size === current.size && [...next].every(([child, parent]) =>
          current.get(child) === parent && positions.get(child) === nextPositions.get(child))) return;
        if (storage) {
          const entries = [...next].map(([child, parent]) =>
            nextPositions.has(child) ? [child, parent, nextPositions.get(child)] : [child, parent]);
          await storage.set({ [GROUP_PARENTS_KEY]: entries });
        }
        current = next;
        positions = nextPositions;
        hasState = true;
        onChange();
      });
      queue = write.catch(() => {});
      return write;
    }

    return {
      get: () => queue.then(() => current),
      getLayout: () => queue.then(() => ({ parents: current, positions })),
      hasState: () => queue.then(() => hasState),
      set(child, parent, position, siblings = []) {
        return update((next, nextPositions) => {
          if (parent === undefined) next.delete(child);
          else if (canSetParent(next, child, parent)) next.set(child, parent);
          else throw new Error("Группа не может быть вложена в свою подгруппу");
          if (parent !== undefined && validPosition(position)) nextPositions.set(child, position);
          else nextPositions.delete(child);
          applyPositions(next, nextPositions, siblings);
        });
      },
      remove(groupId) {
        return update((next, nextPositions) => {
          const parent = next.get(groupId);
          next.delete(groupId);
          nextPositions.delete(groupId);
          for (const [child, value] of next) {
            if (value !== groupId) continue;
            if (parent === undefined) next.delete(child);
            else next.set(child, parent);
            nextPositions.delete(child);
          }
        });
      },
      restore(links) {
        return update((next, nextPositions) => {
          for (const [child, parent, position] of links) {
            if (!canSetParent(next, child, parent)) continue;
            next.set(child, parent);
            if (validPosition(position)) nextPositions.set(child, position);
            else nextPositions.delete(child);
          }
        });
      },
      setPositions(entries) {
        return update((next, nextPositions) => applyPositions(next, nextPositions, entries));
      },
    };
  }

  const api = { GROUP_PARENTS_KEY, canSetParent, groupParents, readGroupParents, readGroupPositions, savedGroupLinks, createGroupHierarchy };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else globalThis.SidebarGroupTree = api;
})();
