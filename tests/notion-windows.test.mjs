import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setupNotionWindows } from '../src/notion-windows.cjs';

function desktop() {
  const app = new EventEmitter(), windows = [];
  app.whenReady = async () => {};
  const controls = setupNotionWindows({ app, BrowserWindow: { getAllWindows: () => windows },
    platform: { id: 'win32' }, isSettings: contents => contents.settings });
  function create({ url = '', panel = false, top = panel, settings = false, minimized = false } = {}) {
    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { settings, getURL: () => win.url, backgroundThrottling: !panel }),
      url, calls: [], isAlwaysOnTop: () => top, isMaximizable: () => !panel,
      isDestroyed: () => false, isMinimized: () => minimized,
      restore() { this.calls.push('restore'); }, show() { this.calls.push('show'); }, focus() { this.calls.push('focus'); }
    });
    windows.unshift(win);
    app.emit('browser-window-created', {}, win);
    return win;
  }
  return { ...controls, app, create };
}

test('startup shows the workspace and leaves preloaded Quick Search under native visibility control', () => {
  const { create } = desktop();
  const workspace = create(), search = create({ panel: true }), settings = create({ settings: true });
  for (const win of [search, settings, workspace]) win.emit('ready-to-show');
  assert.deepEqual(workspace.calls, ['show']);
  assert.deepEqual(search.calls, []);
  assert.deepEqual(settings.calls, []);
});

test('the search route is recognized even when navigation starts after window creation', async () => {
  const { create, openNotion } = desktop();
  const workspace = create({ url: 'https://app.notion.com/page?next=/quick-search' }), search = create();
  search.url = 'https://app.notion.com/quick-search/?theme=light#query';
  search.emit('ready-to-show');
  assert.equal(await openNotion(), true);
  assert.deepEqual(search.calls, []);
  assert.deepEqual(workspace.calls, ['show', 'focus']);
});

test('tray restore skips a pending search panel before its URL is available', async () => {
  const { app, create } = desktop();
  const workspace = create({ minimized: true }), search = create({ panel: true });
  create({ settings: true });
  app.emit('notion-switch:open-main');
  await new Promise(setImmediate);
  assert.deepEqual(search.calls, []);
  assert.deepEqual(workspace.calls, ['restore', 'show', 'focus']);
});

test('Windows can report a hidden Quick Search panel as non-topmost during cold startup', async () => {
  const { create, openNotion } = desktop();
  const workspace = create(), search = create({ panel: true, top: false });
  assert.equal(await openNotion(), true);
  search.url = 'about:blank';
  search.emit('ready-to-show');
  assert.deepEqual(search.calls, []);
  assert.deepEqual(workspace.calls, ['show', 'focus']);
});

test('reopening with only Quick Search asks Notion to create a workspace', async () => {
  const { app, create, openNotion } = desktop();
  const search = create({ panel: true });
  let workspace;
  app.once('activate', () => { workspace = create(); create({ panel: true }); });
  assert.equal(await openNotion(), true);
  assert.deepEqual(search.calls, []);
  assert.deepEqual(workspace.calls, ['show', 'focus']);
});
