"use strict";

(() => {
  const GROUP_PARENTS_KEY = "tabGroupParents";
  const GROUP_FOLDERS_KEY = "tabGroupFolders";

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
    let folders = new Map();
    let folderId = Number.MAX_SAFE_INTEGER;
    let hasState = false;
    let queue = storage ? storage.get([GROUP_PARENTS_KEY, GROUP_FOLDERS_KEY]).then((data) => {
      current = readGroupParents(data[GROUP_PARENTS_KEY]);
      positions = readGroupPositions(data[GROUP_PARENTS_KEY]);
      folders = new Map((data[GROUP_FOLDERS_KEY] || []).map((folder) => [folder.id, folder]));
      hasState = Object.hasOwn(data, GROUP_PARENTS_KEY);
    }).catch((err) => console.error("[sidebar-tabs] failed to read group hierarchy", err)) : Promise.resolve();

    function update(edit) {
      const write = queue.then(async () => {
        const next = new Map(current);
        const nextPositions = new Map(positions);
        const nextFolders = new Map(folders);
        const result = edit(next, nextPositions, nextFolders);
        // Папка существует, пока под ней есть хотя бы одна группа.
        const counts = new Map();
        for (const id of next.values()) counts.set(id, (counts.get(id) || 0) + 1);
        const empty = [...nextFolders.keys()].filter((id) => !counts.has(id));
        for (const id of empty) {
          const parent = next.get(id);
          next.delete(id);
          nextPositions.delete(id);
          nextFolders.delete(id);
          if (parent !== undefined) {
            if (counts.get(parent) === 1 && nextFolders.has(parent)) empty.push(parent);
            counts.set(parent, counts.get(parent) - 1);
          }
        }
        const sameLinks = next.size === current.size && [...next].every(([child, parent]) =>
          current.get(child) === parent && positions.get(child) === nextPositions.get(child));
        const sameFolders = nextFolders.size === folders.size && [...nextFolders].every(([id, folder]) => folders.get(id) === folder);
        if (sameLinks && sameFolders) return result;
        if (storage) {
          const entries = [...next].map(([child, parent]) =>
            nextPositions.has(child) ? [child, parent, nextPositions.get(child)] : [child, parent]);
          await storage.set({ [GROUP_PARENTS_KEY]: entries, [GROUP_FOLDERS_KEY]: [...nextFolders.values()] });
        }
        current = next;
        positions = nextPositions;
        folders = nextFolders;
        hasState = true;
        onChange();
        return result;
      });
      queue = write.catch(() => {});
      return write;
    }

    return {
      get: () => queue.then(() => current),
      getLayout: () => queue.then(() => ({ parents: current, positions, folders })),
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
      remove(groupId, fallback) {
        return update((next, nextPositions, nextFolders) => {
          if (fallback && [...next.values()].includes(groupId)) {
            if (!nextFolders.has(groupId)) nextFolders.set(groupId, fallback);
            return;
          }
          nextFolders.delete(groupId);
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
      restore(links, newFolders = []) {
        return update((next, nextPositions, nextFolders) => {
          const ids = new Map();
          for (const [key, data] of newFolders) {
            while (nextFolders.has(folderId)) folderId--;
            const id = folderId--;
            ids.set(key, id);
            nextFolders.set(id, { ...data, id, folder: true });
          }
          for (const [childKey, parentKey, position] of links) {
            const child = ids.get(childKey) ?? childKey;
            const parent = ids.get(parentKey) ?? parentKey;
            if (!canSetParent(next, child, parent)) continue;
            next.set(child, parent);
            if (validPosition(position)) nextPositions.set(child, position);
            else nextPositions.delete(child);
          }
        });
      },
      updateFolder(id, props) {
        return update((_, __, nextFolders) => {
          const folder = nextFolders.get(id);
          if (folder) nextFolders.set(id, { ...folder, ...props });
        });
      },
      materialize(id, nativeId) {
        return update((next, nextPositions, nextFolders) => {
          nextFolders.delete(id);
          if (next.has(id)) next.set(nativeId, next.get(id));
          if (nextPositions.has(id)) nextPositions.set(nativeId, nextPositions.get(id));
          next.delete(id);
          nextPositions.delete(id);
          for (const [child, parent] of next) if (parent === id) next.set(child, nativeId);
        });
      },
      createChild(child, parent, folder) {
        return update((next, _, nextFolders) => {
          next.set(child, parent);
          if (folder) nextFolders.set(parent, { ...folder, collapsed: false, folder: true });
        });
      },
      setPositions(entries) {
        return update((next, nextPositions) => applyPositions(next, nextPositions, entries));
      },
    };
  }

  const api = { GROUP_PARENTS_KEY, GROUP_FOLDERS_KEY, canSetParent, groupParents, readGroupParents, readGroupPositions, savedGroupLinks, createGroupHierarchy };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else globalThis.SidebarGroupTree = api;
})();
