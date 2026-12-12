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

  function savedGroupLinks(groups, matched) {
    const links = [];
    for (const [key, child] of matched) {
      const parent = matched.get(groups[key]?.parentKey);
      if (parent && child.windowId === parent.windowId) links.push([child.id, parent.id]);
    }
    return links;
  }

  function createGroupHierarchy(storage, onChange) {
    let current = new Map();
    let hasState = false;
    let queue = storage ? storage.get(GROUP_PARENTS_KEY).then((data) => {
      current = readGroupParents(data[GROUP_PARENTS_KEY]);
      hasState = Object.hasOwn(data, GROUP_PARENTS_KEY);
    }).catch((err) => console.error("[sidebar-tabs] failed to read group hierarchy", err)) : Promise.resolve();

    function update(edit) {
      const write = queue.then(async () => {
        const next = new Map(current);
        edit(next);
        if (next.size === current.size && [...next].every(([child, parent]) => current.get(child) === parent)) return;
        if (storage) await storage.set({ [GROUP_PARENTS_KEY]: [...next] });
        current = next;
        hasState = true;
        onChange();
      });
      queue = write.catch(() => {});
      return write;
    }

    return {
      get: () => queue.then(() => current),
      hasState: () => queue.then(() => hasState),
      set(child, parent) {
        return update((next) => {
          if (parent === undefined) next.delete(child);
          else if (canSetParent(next, child, parent)) next.set(child, parent);
          else throw new Error("Группа не может быть вложена в свою подгруппу");
        });
      },
      remove(groupId) {
        return update((next) => {
          const parent = next.get(groupId);
          next.delete(groupId);
          for (const [child, value] of next) {
            if (value !== groupId) continue;
            if (parent === undefined) next.delete(child);
            else next.set(child, parent);
          }
        });
      },
      restore(links) {
        return update((next) => {
          for (const [child, parent] of links) {
            if (canSetParent(next, child, parent)) next.set(child, parent);
          }
        });
      },
    };
  }

  const api = { GROUP_PARENTS_KEY, canSetParent, groupParents, readGroupParents, savedGroupLinks, createGroupHierarchy };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else globalThis.SidebarGroupTree = api;
})();
