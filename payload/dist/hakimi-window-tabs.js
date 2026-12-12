'use strict';

/**
 * Windows compatibility shim for macOS native NSWindow tabbing (`hakimi-window-tabs.js`).
 *
 * macOS native window tabbing (`tabbingIdentifier` / `addTabbedWindow`) is not supported
 * on Win32. This module preserves the full exported API surface so `dist/utils.js` and
 * `meter-main.js` work cleanly without runtime errors while reporting `supported: false`.
 */

const { loadModulesConfig } = require('./modules-config');

const WINDOW_TAB_MODES = ['off', 'ssh-only', 'all'];
const DEFAULT_WINDOW_TABS_MODE = 'off';
const DEFAULT_ALWAYS_SHOW_TAB_BAR = true;
const TAB_GROUP_SSH = 'hakimi-ssh-tabs';
const TAB_GROUP_ALL = 'hakimi-hub-tabs';
const TAB_BAR_CHROME_THRESHOLD_PX = 50;
const FULLSCREEN_SETTLE_DELAY_MS = 120;
const FULLSCREEN_TRANSITION_FALLBACK_MS = 2500;
const FULLSCREEN_MISMATCH_FALLBACK_MS = 1500;

function normalizeWindowTabsConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawMode = typeof src.mode === 'string' ? src.mode.trim().toLowerCase() : '';
  return {
    mode: WINDOW_TAB_MODES.includes(rawMode) ? rawMode : DEFAULT_WINDOW_TABS_MODE,
    alwaysShowTabBar: src.alwaysShowTabBar !== false,
  };
}

function resolveTabGroupId() {
  return null;
}

function isSshWindowOptions(options, windowOptions) {
  const optArgs = Array.isArray(options?.additionalArguments) ? options.additionalArguments : [];
  const winArgs = Array.isArray(windowOptions?.webPreferences?.additionalArguments)
    ? windowOptions.webPreferences.additionalArguments
    : [];
  if (optArgs.includes('--agy-backend=ssh') || winArgs.includes('--agy-backend=ssh')) return true;
  const partition = String(options?.partition || windowOptions?.webPreferences?.partition || '');
  return partition.startsWith('persist:ssh-');
}

function extractSshLabel() {
  return '';
}

function formatSshTabTitle(rawTitle) {
  return String(rawTitle || '');
}

function parseColorLuminance() {
  return null;
}

function resolveNativeThemeSource() {
  return 'system';
}

function syncNativeThemeFromHost() {
  return false;
}

function isWindowFullScreenTransitioning() {
  return false;
}

function isWindowInFullScreen(win) {
  return Boolean(win && typeof win.isFullScreen === 'function' && win.isFullScreen());
}

function isWindowInOrTransitioningFullScreen(win) {
  return isWindowInFullScreen(win);
}

function isNativeTabBarVisible() {
  return false;
}

function setSingleWindowTabBarVisible() {
  return false;
}

function syncSingleWindowTabBars() {
  return false;
}

function findTabGroupAnchor() {
  return null;
}

function applyWindowTabOptions(windowOptions) {
  return windowOptions;
}

function attachWindowToTabGroup() {
  return false;
}

function getWindowTabsSettings() {
  let stored = { mode: DEFAULT_WINDOW_TABS_MODE, alwaysShowTabBar: DEFAULT_ALWAYS_SHOW_TAB_BAR };
  try {
    stored = normalizeWindowTabsConfig(loadModulesConfig().windowTabs);
  } catch {}
  return {
    ...stored,
    supported: false,
    platform: process.platform,
    reason: '原生窗口标签页仅支持 macOS 系统',
  };
}

function saveWindowTabsSettings() {
  return {
    ok: false,
    supported: false,
    mode: DEFAULT_WINDOW_TABS_MODE,
    alwaysShowTabBar: DEFAULT_ALWAYS_SHOW_TAB_BAR,
    error: 'Windows 暂不支持 macOS 原生窗口标签页',
  };
}

function resetWindowTabsStateForTest() {}

module.exports = {
  WINDOW_TAB_MODES,
  DEFAULT_WINDOW_TABS_MODE,
  DEFAULT_ALWAYS_SHOW_TAB_BAR,
  TAB_GROUP_SSH,
  TAB_GROUP_ALL,
  TAB_BAR_CHROME_THRESHOLD_PX,
  FULLSCREEN_SETTLE_DELAY_MS,
  FULLSCREEN_TRANSITION_FALLBACK_MS,
  normalizeWindowTabsConfig,
  resolveTabGroupId,
  isSshWindowOptions,
  extractSshLabel,
  formatSshTabTitle,
  parseColorLuminance,
  resolveNativeThemeSource,
  syncNativeThemeFromHost,
  isWindowFullScreenTransitioning,
  isWindowInFullScreen,
  isWindowInOrTransitioningFullScreen,
  isNativeTabBarVisible,
  setSingleWindowTabBarVisible,
  syncSingleWindowTabBars,
  findTabGroupAnchor,
  applyWindowTabOptions,
  attachWindowToTabGroup,
  getWindowTabsSettings,
  saveWindowTabsSettings,
  resetWindowTabsStateForTest,
};
