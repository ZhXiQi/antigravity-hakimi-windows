'use strict';

const fs = require('fs');
const path = require('path');

const LOCAL_WINDOWS_FILE = 'hakimi_local_windows.json';
const FILE_VERSION = 1;
const MAX_RESTORED_WINDOWS = 12;
const SAVE_DELAY_MS = 250;
const UPDATE_QUIT_GRACE_MS = 60 * 1000;
const RESTORE_STEP_DELAY_MS = 120;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const CONVERSATION_PATH_RE = /^\/c\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/?$/i;
const SIDE_QUESTION_TAB_RE = /^side_question__([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
const SAFE_PROJECT_RE = /^[A-Za-z0-9._:@/-]{1,256}$/;
const SAFE_WORKSPACE_URI_RE = /^[A-Za-z0-9._:@/%-]{1,512}$/;

function sanitizeLocalRoute(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  let parsed;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    try {
      parsed = new URL(trimmed, 'http://127.0.0.1');
    } catch {
      return null;
    }
  } else {
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  }

  let cleanPath = null;
  if (parsed.pathname === '/' || parsed.pathname === '') {
    cleanPath = '/';
  } else {
    const convMatch = CONVERSATION_PATH_RE.exec(parsed.pathname);
    if (convMatch) {
      cleanPath = `/c/${convMatch[1].toLowerCase()}`;
    }
  }
  if (!cleanPath) return null;

  const cleanParams = new URLSearchParams();
  const rawTab = parsed.searchParams.get('tab');
  if (rawTab) {
    const sqMatch = SIDE_QUESTION_TAB_RE.exec(rawTab.trim());
    if (sqMatch) cleanParams.set('tab', `side_question__${sqMatch[1].toLowerCase()}`);
  }
  const rawProject = parsed.searchParams.get('project');
  if (rawProject && SAFE_PROJECT_RE.test(rawProject) && !rawProject.includes('..')) {
    cleanParams.set('project', rawProject);
  }
  const rawWs = parsed.searchParams.get('workspaceUri');
  if (rawWs && SAFE_WORKSPACE_URI_RE.test(rawWs) && !rawWs.includes('..')) {
    cleanParams.set('workspaceUri', rawWs);
  }

  const qs = cleanParams.toString();
  return qs ? `${cleanPath}?${qs}` : cleanPath;
}

function rebaseRouteOntoBaseUrl(baseUrl, route) {
  const safeRoute = sanitizeLocalRoute(route) || '/';
  try {
    return new URL(safeRoute, baseUrl).toString();
  } catch {
    return baseUrl;
  }
}

function readSavedLocalWindows(filePath) {
  if (!filePath) return { windows: [], activeId: null };
  try {
    if (!fs.existsSync(filePath)) return { windows: [], activeId: null };
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || raw.version !== FILE_VERSION || !Array.isArray(raw.windows)) {
      return { windows: [], activeId: null };
    }
    const windows = [];
    const usedIds = new Set();
    for (let i = 0; i < raw.windows.length && windows.length < MAX_RESTORED_WINDOWS; i++) {
      const item = raw.windows[i];
      if (!item || typeof item !== 'object') continue;
      const route = sanitizeLocalRoute(item.route);
      if (!route) continue;
      let id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item.id) ? item.id : `restored-${i + 1}`;
      while (usedIds.has(id)) id = `${id}-${windows.length + 1}`;
      usedIds.add(id);
      windows.push({ id, route });
    }
    const activeId = typeof raw.activeId === 'string' && usedIds.has(raw.activeId) ? raw.activeId : null;
    return { windows, activeId };
  } catch {
    return { windows: [], activeId: null };
  }
}

function writeSavedLocalWindows(filePath, snapshot) {
  if (!filePath) return false;
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
    return false;
  }
}

function resolveDefaultFilePath(deps = {}) {
  if (typeof deps.filePath === 'string' && deps.filePath) return deps.filePath;
  try {
    const electronMod = deps.electron !== undefined ? deps.electron : require('electron');
    const userData = electronMod?.app?.getPath?.('userData');
    if (userData) return path.join(userData, LOCAL_WINDOWS_FILE);
  } catch {}
  try {
    const { getDefaultUserDataDir } = require('./modules-config');
    return path.join(getDefaultUserDataDir(), LOCAL_WINDOWS_FILE);
  } catch {
    return null;
  }
}

function isLocalRestoreEnabled(deps = {}) {
  const platform = deps.platform !== undefined ? deps.platform : process.platform;
  if (platform !== 'darwin') return false;
  try {
    const loadCfg = typeof deps.loadModulesConfig === 'function'
      ? deps.loadModulesConfig
      : require('./modules-config').loadModulesConfig;
    const wt = loadCfg()?.windowTabs;
    return Boolean(wt && wt.mode === 'all' && wt.restoreLocalTabs !== false);
  } catch {
    return false;
  }
}

function getWebContentsSafe(win, deps = {}) {
  if (!win || win.isDestroyed?.()) return null;
  if (typeof deps.getHubWebContents === 'function') {
    const wc = deps.getHubWebContents(win);
    if (wc && !wc.isDestroyed?.()) return wc;
  }
  try {
    const meterMain = require('./meter-main');
    if (typeof meterMain.getWindowWebContents === 'function') {
      const wc = meterMain.getWindowWebContents(win);
      if (wc && !wc.isDestroyed?.()) return wc;
    }
  } catch {}
  try {
    const utils = require('./utils');
    if (typeof utils.getHubWebContents === 'function') {
      const wc = utils.getHubWebContents(win);
      if (wc && !wc.isDestroyed?.()) return wc;
    }
  } catch {}
  return win.webContents && !win.webContents.isDestroyed?.() ? win.webContents : null;
}

class LocalWindowRestore {
  constructor(filePath, deps = {}) {
    this.filePath = filePath;
    this.deps = deps;
    this.tracked = [];
    this.trackedByWin = new WeakMap();
    this.frozen = false;
    this.saveTimer = null;
    this.unfreezeTimer = null;
    this.restoreTimers = new Set();
    this.nextSeq = 1;
    this._nextClaim = null;

    const loaded = readSavedLocalWindows(filePath);
    this.pending = loaded.windows;
    this.activeId = loaded.activeId;
  }

  _allocateId() {
    const used = new Set([
      ...this.tracked.map((e) => e.id),
      ...this.pending.map((e) => e.id),
    ]);
    let candidate = `local-${this.nextSeq++}`;
    while (used.has(candidate)) {
      candidate = `local-${this.nextSeq++}`;
    }
    return candidate;
  }

  _bindWebContents(entry) {
    if (!entry || entry.boundWc || !entry.win || entry.win.isDestroyed?.()) return;
    const wc = getWebContentsSafe(entry.win, this.deps);
    if (!wc || wc.isDestroyed?.()) return;
    entry.boundWc = wc;

    const onUrlUpdate = (maybeUrl) => {
      if (this.frozen === 'quit') return;
      const rawUrl = typeof maybeUrl === 'string' && maybeUrl ? maybeUrl : (wc.getURL?.() || '');
      const nextRoute = sanitizeLocalRoute(rawUrl);
      if (!nextRoute || nextRoute === entry.route) return;
      entry.route = nextRoute;
      this.scheduleSave();
    };

    const initialFromWc = sanitizeLocalRoute(wc.getURL?.() || '');
    if (initialFromWc && initialFromWc !== entry.route) {
      entry.route = initialFromWc;
    }

    if (typeof wc.on === 'function') {
      wc.on('did-navigate', (_ev, navUrl) => onUrlUpdate(navUrl));
      wc.on('did-navigate-in-page', (_ev, navUrl) => onUrlUpdate(navUrl));
    }
  }

  track(win, opts = {}) {
    if (!win || typeof win !== 'object' || win.isDestroyed?.()) return null;
    const existing = this.trackedByWin.get(win);
    if (existing) {
      this._bindWebContents(existing);
      return existing;
    }

    const claimed = opts.restoreId
      ? this._consumePending(opts.restoreId)
      : (this._nextClaim ? this._consumeClaim() : null);

    const id = claimed?.id || opts.restoreId || this._allocateId();
    const initialRoute =
      sanitizeLocalRoute(opts.initialRoute) ||
      sanitizeLocalRoute(claimed?.route) ||
      sanitizeLocalRoute(getWebContentsSafe(win, this.deps)?.getURL?.() || '') ||
      '/';

    const entry = { id, win, route: initialRoute, boundWc: null };
    this.tracked.push(entry);
    this.trackedByWin.set(win, entry);
    if (!this.activeId || win.isFocused?.()) {
      this.activeId = entry.id;
    }

    this._bindWebContents(entry);

    if (typeof win.on === 'function') {
      win.on('show', () => this._bindWebContents(entry));
      win.on('focus', () => {
        this._bindWebContents(entry);
        if (this.frozen) return;
        this.activeId = entry.id;
        this.scheduleSave();
      });
    }
    if (typeof win.once === 'function') {
      win.once('closed', () => {
        if (this.frozen) return;
        this.tracked = this.tracked.filter((e) => e !== entry);
        this.trackedByWin.delete(win);
        if (this.activeId === entry.id) {
          const fallback = this.tracked[this.tracked.length - 1];
          this.activeId = fallback ? fallback.id : null;
        }
        this.scheduleSave();
      });
    }

    if (!this.frozen) {
      this.scheduleSave();
    }
    return entry;
  }

  _consumePending(id) {
    const idx = this.pending.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    const [item] = this.pending.splice(idx, 1);
    return item;
  }

  _consumeClaim() {
    const claim = this._nextClaim;
    this._nextClaim = null;
    if (!claim) return null;
    this._consumePending(claim.id);
    return claim;
  }

  _refreshTrackedRoutes() {
    const live = [];
    for (const entry of this.tracked) {
      if (!entry.win || entry.win.isDestroyed?.()) continue;
      this._bindWebContents(entry);
      const wc = entry.boundWc || getWebContentsSafe(entry.win, this.deps);
      const liveRoute = wc && !wc.isDestroyed?.() ? sanitizeLocalRoute(wc.getURL?.() || '') : null;
      if (liveRoute) entry.route = liveRoute;
      live.push(entry);
    }
    if (!this.frozen) {
      this.tracked = live;
    }
    return live;
  }

  buildSnapshot() {
    const live = this._refreshTrackedRoutes();
    const combined = [
      ...live.map((e) => ({ id: e.id, route: e.route })),
      ...this.pending.map((e) => ({ id: e.id, route: e.route })),
    ].slice(0, MAX_RESTORED_WINDOWS);
    const ids = new Set(combined.map((e) => e.id));
    const activeId = this.activeId && ids.has(this.activeId)
      ? this.activeId
      : (combined[combined.length - 1]?.id || null);
    return {
      version: FILE_VERSION,
      activeId,
      windows: combined,
    };
  }

  saveNow() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!isLocalRestoreEnabled(this.deps)) return false;
    return writeSavedLocalWindows(this.filePath, this.buildSnapshot());
  }

  scheduleSave() {
    if (this.frozen || !isLocalRestoreEnabled(this.deps)) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    const delayMs = Number.isFinite(this.deps.saveDelayMs) ? this.deps.saveDelayMs : SAVE_DELAY_MS;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.frozen) this.saveNow();
    }, delayMs);
    if (typeof this.saveTimer.unref === 'function') this.saveTimer.unref();
  }

  clearRestoreTimers() {
    for (const t of this.restoreTimers) clearTimeout(t);
    this.restoreTimers.clear();
  }

  freeze() {
    this.clearRestoreTimers();
    if (this.unfreezeTimer) {
      clearTimeout(this.unfreezeTimer);
      this.unfreezeTimer = null;
    }
    this.frozen = 'quit';
    return this.saveNow();
  }

  freezeForUpdate() {
    if (this.frozen === 'quit') return false;
    this.clearRestoreTimers();
    this.frozen = 'update';
    const saved = this.saveNow();
    if (this.unfreezeTimer) clearTimeout(this.unfreezeTimer);
    const graceMs = Number.isFinite(this.deps.updateQuitGraceMs) ? this.deps.updateQuitGraceMs : UPDATE_QUIT_GRACE_MS;
    this.unfreezeTimer = setTimeout(() => {
      this.unfreezeTimer = null;
      this.unfreeze();
    }, graceMs);
    if (typeof this.unfreezeTimer.unref === 'function') this.unfreezeTimer.unref();
    return saved;
  }

  unfreeze() {
    if (this.unfreezeTimer) {
      clearTimeout(this.unfreezeTimer);
      this.unfreezeTimer = null;
    }
    if (this.frozen !== 'update') return false;
    this.frozen = false;
    this.tracked = this.tracked.filter((e) => e.win && !e.win.isDestroyed?.());
    this.scheduleSave();
    return true;
  }

  openStartupWindows(baseUrl, storageManager, createWindowFn, opts = {}) {
    if (typeof createWindowFn !== 'function') return { restored: false, windows: [] };
    if (!isLocalRestoreEnabled(this.deps) || this.pending.length === 0) {
      const win = createWindowFn(baseUrl, storageManager);
      return { restored: false, windows: win ? [win] : [] };
    }

    const toRestore = this.pending.slice(0, MAX_RESTORED_WINDOWS);
    const savedActiveId = this.activeId;
    const hasPendingDeepLink = Boolean(opts.hasPendingDeepLink);
    const stepDelayMs = Number.isFinite(opts.restoreStepDelayMs)
      ? opts.restoreStepDelayMs
      : (Number.isFinite(this.deps.restoreStepDelayMs) ? this.deps.restoreStepDelayMs : RESTORE_STEP_DELAY_MS);

    const opened = [];
    const first = toRestore[0];
    this._nextClaim = first;
    let firstWin = null;
    try {
      firstWin = createWindowFn(rebaseRouteOntoBaseUrl(baseUrl, first.route), storageManager);
    } finally {
      this._nextClaim = null;
      this._consumePending(first.id);
    }
    if (firstWin) {
      this.track(firstWin, { restoreId: first.id, initialRoute: first.route });
      opened.push(firstWin);
    }

    const rest = toRestore.slice(1);
    if (rest.length === 0) {
      this.pending = [];
      this.saveNow();
      return { restored: true, windows: opened };
    }

    const finalizeFocus = () => {
      this.pending = [];
      if (!this.frozen && !hasPendingDeepLink && savedActiveId) {
        const target = this.tracked.find((e) => e.id === savedActiveId && e.win && !e.win.isDestroyed?.());
        if (target) {
          this.activeId = target.id;
          try {
            if (!target.win.isFocused?.()) {
              target.win.show?.();
              target.win.focus?.();
            }
          } catch {}
        }
      }
      if (!this.frozen) this.saveNow();
    };

    const openNext = (index) => {
      if (this.frozen) return;
      if (index >= rest.length) {
        finalizeFocus();
        return;
      }
      const item = rest[index];
      this._nextClaim = item;
      let win = null;
      try {
        const isActiveTarget = !hasPendingDeepLink && item.id === savedActiveId;
        win = createWindowFn(rebaseRouteOntoBaseUrl(baseUrl, item.route), storageManager, {
          cascade: true,
          inactive: !isActiveTarget,
        });
      } finally {
        this._nextClaim = null;
        this._consumePending(item.id);
      }
      if (win) {
        this.track(win, { restoreId: item.id, initialRoute: item.route });
        opened.push(win);
      }
      if (index + 1 >= rest.length) {
        finalizeFocus();
        return;
      }
      if (stepDelayMs <= 0) {
        openNext(index + 1);
      } else {
        const timer = setTimeout(() => {
          this.restoreTimers.delete(timer);
          openNext(index + 1);
        }, stepDelayMs);
        if (typeof timer.unref === 'function') timer.unref();
        this.restoreTimers.add(timer);
      }
    };

    if (stepDelayMs <= 0) {
      openNext(0);
    } else {
      const timer = setTimeout(() => {
        this.restoreTimers.delete(timer);
        openNext(0);
      }, stepDelayMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.restoreTimers.add(timer);
    }

    return { restored: true, windows: opened };
  }
}

let singleton = null;

function getLocalWindowRestore(deps = {}) {
  if (!singleton || deps.forceNew) {
    const filePath = resolveDefaultFilePath(deps);
    singleton = new LocalWindowRestore(filePath, deps);
  }
  return singleton;
}

function trackLocalWindow(win, opts = {}) {
  try {
    if (!isLocalRestoreEnabled(opts)) return null;
    return getLocalWindowRestore(opts).track(win, opts);
  } catch {
    return null;
  }
}

function openStartupLocalWindows(baseUrl, storageManager, createWindowFn, opts = {}) {
  try {
    return getLocalWindowRestore(opts).openStartupWindows(baseUrl, storageManager, createWindowFn, opts);
  } catch {
    const win = typeof createWindowFn === 'function' ? createWindowFn(baseUrl, storageManager) : null;
    return { restored: false, windows: win ? [win] : [] };
  }
}

function freeze() {
  try {
    return singleton ? singleton.freeze() : false;
  } catch {
    return false;
  }
}

function freezeForUpdate() {
  try {
    return singleton ? singleton.freezeForUpdate() : false;
  } catch {
    return false;
  }
}

function unfreeze() {
  try {
    return singleton ? singleton.unfreeze() : false;
  } catch {
    return false;
  }
}

function resetLocalWindowRestoreStateForTest() {
  if (singleton) {
    if (singleton.saveTimer) clearTimeout(singleton.saveTimer);
    if (singleton.unfreezeTimer) clearTimeout(singleton.unfreezeTimer);
    singleton.clearRestoreTimers();
  }
  singleton = null;
}

module.exports = {
  LOCAL_WINDOWS_FILE,
  MAX_RESTORED_WINDOWS,
  sanitizeLocalRoute,
  rebaseRouteOntoBaseUrl,
  readSavedLocalWindows,
  writeSavedLocalWindows,
  isLocalRestoreEnabled,
  LocalWindowRestore,
  getLocalWindowRestore,
  trackLocalWindow,
  openStartupLocalWindows,
  freeze,
  freezeForUpdate,
  unfreeze,
  resetLocalWindowRestoreStateForTest,
};
