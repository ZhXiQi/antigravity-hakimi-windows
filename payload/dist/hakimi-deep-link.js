'use strict';

const SUPPORTED_PROTOCOL_RE = /^antigravity(?:-[a-z0-9]+)*:$/i;
const CONVERSATION_HOSTS = new Set(['c', 'conversation', 'conversations']);
const CONVERSATION_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HUB_CONVERSATION_PATH_RE = /^\/c\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/?$/i;
const SIDE_QUESTION_TAB_PREFIX = 'side_question__';
const LOCAL_HUB_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\//i;
const PENDING_DEEP_LINK_TTL_MS = 60 * 1000;
const MAX_DEEP_LINK_URL_LENGTH = 2048;

let initialized = false;
let nextSeq = 0;
let pendingTarget = null;

function parseConversationDeepLink(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_URL_LENGTH) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!SUPPORTED_PROTOCOL_RE.test(parsed.protocol)) return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  const host = String(parsed.hostname || '').toLowerCase();
  if (!CONVERSATION_HOSTS.has(host)) return null;

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length !== 1) return null;
  let candidate = segments[0];
  try {
    candidate = decodeURIComponent(candidate);
  } catch {}
  if (!CONVERSATION_UUID_RE.test(candidate)) return null;
  const cascadeId = candidate.toLowerCase();

  let rawSq = null;
  if (parsed.searchParams.has('sideQuestion')) {
    rawSq = parsed.searchParams.get('sideQuestion');
  } else if (parsed.searchParams.has('side_question')) {
    rawSq = parsed.searchParams.get('side_question');
  } else if (parsed.searchParams.has('tab')) {
    const rawTab = String(parsed.searchParams.get('tab') || '').trim();
    if (rawTab.startsWith(SIDE_QUESTION_TAB_PREFIX)) {
      rawSq = rawTab.slice(SIDE_QUESTION_TAB_PREFIX.length);
    }
  }
  let sideQuestionId = null;
  if (rawSq !== null) {
    const trimmedSq = String(rawSq).trim();
    if (!CONVERSATION_UUID_RE.test(trimmedSq)) return null;
    const normalizedSq = trimmedSq.toLowerCase();
    if (normalizedSq !== cascadeId) sideQuestionId = normalizedSq;
  }

  return sideQuestionId
    ? { cascadeId, sideQuestionId, rawUrl: trimmed }
    : { cascadeId, rawUrl: trimmed };
}

function findConversationDeepLinkInArgs(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    const parsed = parseConversationDeepLink(arg);
    if (parsed) return parsed;
  }
  return null;
}

function extractCascadeIdFromHubUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !LOCAL_HUB_ORIGIN_RE.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    const m = HUB_CONVERSATION_PATH_RE.exec(parsed.pathname);
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

function extractSideQuestionIdFromHubUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !LOCAL_HUB_ORIGIN_RE.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    const tab = parsed.searchParams.get('tab');
    if (!tab || !tab.startsWith(SIDE_QUESTION_TAB_PREFIX)) return null;
    const candidate = tab.slice(SIDE_QUESTION_TAB_PREFIX.length);
    return CONVERSATION_UUID_RE.test(candidate) ? candidate.toLowerCase() : null;
  } catch {
    return null;
  }
}

function serializePendingTarget(target) {
  return target.sideQuestionId
    ? {
      cascadeId: target.cascadeId,
      sideQuestionId: target.sideQuestionId,
      seq: target.seq,
    }
    : {
      cascadeId: target.cascadeId,
      seq: target.seq,
    };
}

function getPendingConversationDeepLink(now = Date.now()) {
  if (!pendingTarget) return null;
  if (now - pendingTarget.receivedAt > PENDING_DEEP_LINK_TTL_MS) {
    pendingTarget = null;
    return null;
  }
  return serializePendingTarget(pendingTarget);
}

function ackConversationDeepLink(seq) {
  const num = Number(seq);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (!pendingTarget || pendingTarget.seq !== num) return false;
  pendingTarget = null;
  return true;
}

function resolveModule(deps, key, modPath) {
  if (deps && deps[key] !== undefined) return deps[key];
  try {
    return require(modPath);
  } catch {
    return null;
  }
}

function resolveGetRemoteBackend(deps) {
  if (deps && typeof deps.getRemoteBackendForWindow === 'function') {
    return deps.getRemoteBackendForWindow;
  }
  return resolveModule(deps, 'meterSsh', './meter-ssh')?.getRemoteBackendForWindow || (() => null);
}

function getWebContentsForWindow(win, meterMain, utils) {
  if (meterMain && typeof meterMain.getWindowWebContents === 'function') {
    const wc = meterMain.getWindowWebContents(win);
    if (wc) return wc;
  }
  if (utils && typeof utils.getHubWebContents === 'function') {
    const wc = utils.getHubWebContents(win);
    if (wc) return wc;
  }
  return win && win.webContents && !win.webContents.isDestroyed?.() ? win.webContents : null;
}

function dispatchPendingDeepLink(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const target = getPendingConversationDeepLink(now);
  if (!target) return { dispatched: false, reason: 'none' };

  const electronMod = resolveModule(deps, 'electron', 'electron');
  const app = electronMod && electronMod.app;
  if (app && typeof app.isReady === 'function' && !app.isReady()) {
    return { dispatched: false, reason: 'app_not_ready' };
  }

  const utils = resolveModule(deps, 'utils', './utils');
  if (!utils || typeof utils.getLocalHubWindows !== 'function') {
    return { dispatched: false, reason: 'utils_unavailable' };
  }

  const getRemoteForWindow = resolveGetRemoteBackend(deps);
  const localWins = (utils.getLocalHubWindows() || []).filter(
    (win) => win && !win.isDestroyed?.() && !getRemoteForWindow(win)
  );
  if (localWins.length === 0) {
    return { dispatched: false, reason: 'no_local_window' };
  }

  const meterMain = resolveModule(deps, 'meterMain', './meter-main');

  const targetSqId = target.sideQuestionId || target.cascadeId;
  let sqMatchWin = null;
  let convMatchWin = null;
  for (const win of localWins) {
    const wc = getWebContentsForWindow(win, meterMain, utils);
    const url = wc ? (wc.getURL?.() || '') : '';
    if (!sqMatchWin && extractSideQuestionIdFromHubUrl(url) === targetSqId) {
      sqMatchWin = win;
      break;
    }
    if (!convMatchWin && extractCascadeIdFromHubUrl(url) === target.cascadeId) {
      convMatchWin = win;
    }
  }
  let targetWin = sqMatchWin || convMatchWin;

  if (!targetWin && typeof utils.getLastFocusedLocalHubWindow === 'function') {
    const lastFocused = utils.getLastFocusedLocalHubWindow();
    if (lastFocused && localWins.includes(lastFocused)) {
      targetWin = lastFocused;
    }
  }
  if (!targetWin) {
    targetWin = localWins[0];
  }

  try {
    if (targetWin.isMinimized?.()) targetWin.restore?.();
    targetWin.show?.();
    targetWin.focus?.();
    if (app && typeof app.focus === 'function') {
      app.focus({ steal: true });
    }
  } catch {}

  const wc = getWebContentsForWindow(targetWin, meterMain, utils);
  if (!wc || wc.isDestroyed?.()) {
    return { dispatched: false, reason: 'no_webcontents' };
  }

  const wcUrl = wc.getURL?.() || '';
  if (!LOCAL_HUB_ORIGIN_RE.test(wcUrl) || wc.isLoadingMainFrame?.()) {
    return { dispatched: false, reason: 'loading' };
  }

  try {
    if (meterMain && typeof meterMain.ensureMeterInjected === 'function') {
      void Promise.resolve(meterMain.ensureMeterInjected(targetWin, { force: false })).catch(() => {});
    }
  } catch {}

  try {
    if (typeof wc.send === 'function') {
      wc.send('context-meter:open-conversation', target);
      return { dispatched: true, target, window: targetWin };
    }
  } catch {}

  return { dispatched: false, reason: 'send_failed' };
}

function enqueueConversationDeepLink(rawUrl, deps = {}) {
  const parsed = parseConversationDeepLink(rawUrl);
  if (!parsed) return null;

  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  pendingTarget = {
    cascadeId: parsed.cascadeId,
    ...(parsed.sideQuestionId ? { sideQuestionId: parsed.sideQuestionId } : {}),
    seq: ++nextSeq,
    receivedAt: now,
  };

  if (deps.deferDispatch !== true) {
    const electronMod = resolveModule(deps, 'electron', 'electron');
    const app = electronMod && electronMod.app;
    const isReady = !app || typeof app.isReady !== 'function' || app.isReady();
    if (isReady) {
      const schedule = typeof deps.schedule === 'function' ? deps.schedule : setImmediate;
      schedule(() => {
        try {
          dispatchPendingDeepLink(deps);
        } catch {}
      });
    }
  }

  return serializePendingTarget(pendingTarget);
}

function initializeDeepLink(deps = {}) {
  if (initialized && !deps.force) return true;
  try {
    const argv = Array.isArray(deps.argv) ? deps.argv : process.argv;
    const fromArgv = findConversationDeepLinkInArgs(argv);
    if (fromArgv) {
      enqueueConversationDeepLink(fromArgv.rawUrl, { ...deps, deferDispatch: true });
    }

    const electronMod = resolveModule(deps, 'electron', 'electron');
    const app = electronMod && electronMod.app;
    if (app && typeof app.on === 'function') {
      app.on('open-url', (event, url) => {
        const parsed = parseConversationDeepLink(url);
        if (!parsed) return;
        try {
          event?.preventDefault?.();
        } catch {}
        enqueueConversationDeepLink(parsed.rawUrl, deps);
      });

      app.on('second-instance', (_event, commandLine) => {
        const parsed = findConversationDeepLinkInArgs(commandLine);
        if (!parsed) return;
        enqueueConversationDeepLink(parsed.rawUrl, deps);
      });
    }

    initialized = true;
    return true;
  } catch (err) {
    try {
      console.warn('[HakimiDeepLink] Failed to initialize deep-link listener:', err?.message || err);
    } catch {}
    return false;
  }
}

function resetDeepLinkStateForTest() {
  initialized = false;
  nextSeq = 0;
  pendingTarget = null;
}

module.exports = {
  PENDING_DEEP_LINK_TTL_MS,
  parseConversationDeepLink,
  findConversationDeepLinkInArgs,
  extractCascadeIdFromHubUrl,
  extractSideQuestionIdFromHubUrl,
  getPendingConversationDeepLink,
  ackConversationDeepLink,
  dispatchPendingDeepLink,
  enqueueConversationDeepLink,
  initializeDeepLink,
  resetDeepLinkStateForTest,
};
