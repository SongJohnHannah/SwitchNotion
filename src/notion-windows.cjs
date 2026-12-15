// Notion preloads Quick Search with its own visibility state. Calling show()
// directly leaves that state hidden, so the native Esc and blur handlers do nothing.
function isQuickSearch(win) {
  const contents = win.webContents;
  const path = URL.parse(contents.getURL())?.pathname;
  if (path === '/quick-search' || path === '/quick-search/') return true;
  // Before navigation the URL is empty and Windows can report the hidden
  // panel as non-topmost. Notion also keeps this non-maximizable panel active.
  return !win.isMaximizable() && (win.isAlwaysOnTop() || contents.backgroundThrottling === false);
}

function setupNotionWindows({ app, BrowserWindow, platform, isSettings }) {
  const isMain = win => !win.isDestroyed() && !isSettings(win.webContents) && !isQuickSearch(win);
  app.on('browser-window-created', (_event, win) => {
    if (isSettings(win.webContents)) return;
    win.once('ready-to-show', () => { if (isMain(win)) win.show(); });
    win.webContents.on('page-title-updated', (event, title) => { event.preventDefault(); win.setTitle(`NotionSwitch Prototype — ${title}`); });
  });

  const findMain = () => BrowserWindow.getAllWindows().find(isMain);
  async function openNotion() {
    await app.whenReady();
    let main = findMain();
    if (!main) {
      // On Mac, emitting the JS event alone does not make a background app
      // active. Focus the native application before asking it for a window.
      if (platform.id === 'darwin') app.focus({ steal: true });
      app.emit('activate', {}, false);
      await new Promise(resolve => setTimeout(resolve, 300));
      main = findMain();
    }
    if (!main) return false;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    return true;
  }
  app.on('notion-switch:open-main', () => void openNotion());
  return { openNotion, findMain };
}

module.exports = { setupNotionWindows, isQuickSearch };
