"use strict";

(function (root) {
  const STORAGE_KEY = "lastSession";
  const INTERRUPTED_SESSION_KEY = "sessionDuringRestore";
  const BACKUP_PREFIX = "sessionBackup:";
  const BACKUP_RINGS = { event: 8, timed: 6 };
  const RESTORE_REPORT_KEY = "lastRestoreReport";
  const SNAPSHOT_VERSION = 1;

  // Старые снимки не имели поля version. Данные более новой версии
  // нельзя использовать и затем перезаписывать при откате расширения.
  function supportsSnapshot(raw) {
    return raw == null || raw.version === undefined || raw.version === SNAPSHOT_VERSION;
  }

  function cleanSession(raw) {
    if (!raw || !supportsSnapshot(raw) || !Array.isArray(raw.windows)) return null;
    const windows = [];
    for (const win of raw.windows) {
      if (!win || !Array.isArray(win.tabs)) continue;
      const tabs = win.tabs.filter((t) => t && typeof t.url === "string" && t.url);
      if (tabs.length) windows.push({ tabs, groups: Array.isArray(win.groups) ? win.groups : [] });
    }
    return windows.length ? { windows, savedAt: raw.savedAt } : null;
  }

  function countTabs(windows) {
    return windows.reduce((sum, win) => sum + win.tabs.length, 0);
  }

  function backupKeys(ring) {
    return Array.from({ length: BACKUP_RINGS[ring] }, (_, i) => `${BACKUP_PREFIX}${ring}:${i}`);
  }

  const allBackupKeys = Object.keys(BACKUP_RINGS).flatMap(backupKeys);

  function pickBackupSlot(keys, copies) {
    const empty = keys.find((key) => !copies.get(key));
    if (empty) return empty;
    if (keys.length < 2) throw new Error("Нет свободной ячейки для резервной копии");
    // Сохраняем самую большую копию и вытесняем старейшую из остальных.
    const biggest = keys.reduce((a, b) => copies.get(b).tabs > copies.get(a).tabs ? b : a);
    return keys.filter((key) => key !== biggest)
      .reduce((a, b) => copies.get(b).backedUpAt < copies.get(a).backedUpAt ? b : a);
  }

  function createSessionStore(storage) {
    let backupQueue = Promise.resolve();

    async function readCurrent() {
      const raw = (await storage.get(STORAGE_KEY))[STORAGE_KEY];
      if (!supportsSnapshot(raw)) throw new Error("Снимок создан более новой версией расширения");
      return cleanSession(raw);
    }

    function writeCurrent(windows, savedAt) {
      return storage.set({ [STORAGE_KEY]: { version: SNAPSHOT_VERSION, windows, savedAt } });
    }

    function writeDuringRestore(windows, savedAt) {
      return storage.set({
        [INTERRUPTED_SESSION_KEY]: { version: SNAPSHOT_VERSION, windows, savedAt, reason: "interrupted" },
      });
    }

    async function writeBackup(session, reason) {
      const keys = backupKeys(reason === "timed" ? "timed" : "event");
      const stored = await storage.get(keys);
      const writable = keys.filter((key) => supportsSnapshot(stored[key]));
      const copies = new Map();
      const serialized = JSON.stringify(session.windows);
      for (const key of writable) {
        const copy = cleanSession(stored[key]);
        if (!copy) continue;
        if (JSON.stringify(copy.windows) === serialized) return false;
        copies.set(key, { tabs: countTabs(copy.windows), backedUpAt: stored[key].backedUpAt || 0 });
      }
      const slot = pickBackupSlot(writable, copies);
      await storage.set({
        [slot]: { version: SNAPSHOT_VERSION, ...session, backedUpAt: Date.now(), reason },
      });
      return true;
    }

    function backup(session, reason) {
      // Чтение кольца и запись выбранной ячейки идут последовательно.
      const write = backupQueue.then(() => writeBackup(session, reason));
      backupQueue = write.catch(() => {});
      return write;
    }

    async function newestBackup() {
      const stored = await storage.get(allBackupKeys);
      let best = null;
      for (const key of allBackupKeys) {
        const session = cleanSession(stored[key]);
        if (session && (!best || (stored[key].backedUpAt || 0) > best.at)) {
          best = { at: stored[key].backedUpAt || 0, session };
        }
      }
      return best && best.session;
    }

    async function readBackup(key) {
      if (key === STORAGE_KEY) return readCurrent();
      if (key !== INTERRUPTED_SESSION_KEY && !allBackupKeys.includes(key)) throw new Error("Нет такой копии");
      return cleanSession((await storage.get(key))[key]);
    }

    async function listBackups() {
      const keys = [STORAGE_KEY, INTERRUPTED_SESSION_KEY, ...allBackupKeys];
      const stored = await storage.get([...keys, RESTORE_REPORT_KEY]);
      const backups = [];
      for (const key of keys) {
        const raw = stored[key];
        const session = cleanSession(raw);
        if (!session) continue;
        backups.push({
          key,
          reason: raw.reason || "current",
          savedAt: session.savedAt || raw.backedUpAt || 0,
          windows: session.windows.length,
          tabs: countTabs(session.windows),
          groups: session.windows.reduce((sum, win) => sum + win.groups.length, 0),
        });
      }
      backups.sort((a, b) => (a.key === STORAGE_KEY ? -1 : b.key === STORAGE_KEY ? 1 : b.savedAt - a.savedAt));
      return { backups, report: stored[RESTORE_REPORT_KEY] || null };
    }

    function writeRestoreReport(report) {
      return storage.set({ [RESTORE_REPORT_KEY]: { ...report, at: Date.now() } });
    }

    return { readCurrent, writeCurrent, writeDuringRestore, backup, newestBackup, readBackup, listBackups, writeRestoreReport };
  }

  const api = { STORAGE_KEY, BACKUP_PREFIX, BACKUP_RINGS, RESTORE_REPORT_KEY, createSessionStore, cleanSession, countTabs };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SidebarSessionStore = api;
})(globalThis);
