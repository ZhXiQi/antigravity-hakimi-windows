'use strict';

// Keep editing on the native user-action path. In particular, do not grant
// clipboard-read to SSH pages and do not add a renderer clipboard API.
const EDIT_ITEMS = [
  ['cut', 'Cut', 'canCut'],
  ['copy', 'Copy', 'canCopy'],
  ['paste', 'Paste', 'canPaste'],
  ['selectAll', 'Select All', 'canSelectAll'],
];

function isHubDocument(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function installHubNativeEdit(win, contents, { Menu, platform = process.platform, isRemoteWindow } = {}) {
  if (platform !== 'darwin' || !contents || !Menu?.buildFromTemplate) return;
  const checkRemote = () => (typeof isRemoteWindow === 'function' ? Boolean(isRemoteWindow()) : true);
  const focusedOwner = () => !win.isDestroyed?.() && !contents.isDestroyed?.() && win.isFocused?.();
  const isFocusedHubDocument = () => focusedOwner() && !contents.isDestroyed?.() &&
    isHubDocument(contents.getURL()) && contents.mainFrame &&
    (!contents.focusedFrame || contents.focusedFrame === contents.mainFrame);

  let menuSequence = 0;
  const onContextMenu = (event, params) => {
    if (!checkRemote() || !focusedOwner() || !params?.isEditable || params.frame !== contents.mainFrame ||
        !isHubDocument(contents.getURL())) return;
    const sourceFrame = params.frame;
    const sourceUrl = contents.getURL();
    const sequence = ++menuSequence;
    let picked = false;
    const menu = Menu.buildFromTemplate(EDIT_ITEMS.map(([command, label, flag]) => ({
      label,
      enabled: params.editFlags?.[flag] !== false,
      click: () => {
        if (picked) return;
        picked = true;
        setImmediate(() => {
          // Revalidate after the native menu closes. Never edit a different
          // window, a new document or an unrelated focused frame.
          if (sequence !== menuSequence || !checkRemote() || !isFocusedHubDocument() ||
              contents.mainFrame !== sourceFrame || contents.getURL() !== sourceUrl) return;
          contents[command]?.();
        });
      },
    })));
    event.preventDefault?.();
    menu.popup({ window: win, x: params.x, y: params.y });
  };

  contents.on('context-menu', onContextMenu);
  win.once('closed', () => {
    menuSequence += 1;
    contents.off?.('context-menu', onContextMenu);
  });
}

module.exports = { installHubNativeEdit, isHubDocument };
