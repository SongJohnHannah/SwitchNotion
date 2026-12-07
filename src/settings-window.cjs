const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, Menu, MenuItem, Tray, shell, nativeImage, dialog } = require('electron');
const { SettingsService } = require('./settings-service.cjs');
const { icons, appImage } = require('./app-branding.cjs');
const { LoginService } = require('./login-state.cjs');
const { UpdateService } = require('./update-service.cjs');
const { createDesktopPlatform } = require('./platform/index.cjs');
const { SpeechSettings } = require('./speech/settings.cjs');
const { microphonePermission } = require('./speech/microphone-permission.cjs');
const { setupCollection } = require('./collection/window.cjs');
const { MediaTranscript } = require('./media-transcript.cjs');
const marker = '--notion-switch-settings';
const settingsContents = new WeakSet();
let constructingSettings = false;
function isSettings(contents) { return constructingSettings || settingsContents.has(contents); }
function createAuxiliaryWindow(options) {
  constructingSettings = true;
  try { const window = new BrowserWindow(options); settingsContents.add(window.webContents); return window; }
  finally { constructingSettings = false; }
}
function setupSettings({ root, platform = createDesktopPlatform(), isBusy = () => false, getCompatibility = () => ({}), speech, webSources, memory, extensions, backgroundAgents, transfer, mediaUpload, mediaFallback }) {
  const service = new SettingsService({ root, webSources, memory, extensions, backgroundAgents, transfer, mediaFallback });
  app.on('will-quit', () => service.webSources.close());
  speech ||= new SpeechSettings({ root, isBusy });
  const mediaTranscripts = new MediaTranscript({ root, speech: speech.provider, isBusy: () => speech.preparing,
    chooseOpen: async () => { const r = await dialog.showOpenDialog(window, { title: '选择音频或视频生成逐字稿', properties: ['openFile'], filters: [{ name: '音视频', extensions: ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'mp4', 'mov', 'mkv', 'webm'] }] }); return r.canceled ? null : r.filePaths[0]; },
    chooseSave: async defaultPath => { const r = await dialog.showSaveDialog(window, { title: '保存逐字稿', defaultPath, filters: [{ name: '逐字稿', extensions: ['txt'] }] }); return r.canceled ? null : r.filePath; }
  });
  service.mediaTranscripts = mediaTranscripts;
  app.on('will-quit', () => mediaTranscripts.job?.controller.abort());
  app.on('will-quit', () => mediaTranscripts.ocr.preparation?.controller.abort());
  const collection = setupCollection({ root, speech: speech.provider, webSources: service.webSources, platform, mediaUpload, openSettings: () => open(), createWindow: options => {
    constructingSettings = true;
    try { const auxiliary = new BrowserWindow(options); settingsContents.add(auxiliary.webContents); return auxiliary; }
    finally { constructingSettings = false; }
  } });
  const isTaskBusy = isBusy;
  isBusy = () => isTaskBusy() || collection.service.active > 0 || mediaTranscripts.pending > 0 || mediaTranscripts.ocr.pending > 0 || mediaTranscripts.ocr.preparing || speech.preparing || speech.provider.status().busy || speech.provider.leases > 0 || speech.native?.activeRecordings > 0;
  app.on('will-quit', () => speech.close());
  const login = new LoginService({ root, platform, isBusy, onRestart: () => setTimeout(() => app.quit(), 300), getTargetLoginStatus: async () => {
    await app.whenReady();
    const { session } = require('electron');
    const sessions = [session.defaultSession, session.fromPartition('persist:notion')];
    let hasLogin = false;
    for (const entry of sessions) {
      const cookies = await entry.cookies.get({ name: 'token_v2' });
      if (cookies.some(cookie => /(^|\.)notion\.(so|com)$/.test(cookie.domain) && !!cookie.value && (cookie.session || !cookie.expirationDate || cookie.expirationDate > Date.now() / 1000))) hasLogin = true;
    }
    return { hasLogin, targetLoginKnown: true };
  } });
  const updates = new UpdateService({ root, platform, getCompatibility, isBusy: () => isBusy() || login.syncing, onRestart: () => setTimeout(() => app.quit(), 300) });
  const file = path.join(__dirname, 'settings', 'index.html'), url = pathToFileURL(file).href;
  let window, tray;
  async function openNotion() {
    await app.whenReady();
    let main = BrowserWindow.getAllWindows().find(w => !isSettings(w.webContents));
    if (!main) {
      // On Mac, emitting the JS event alone does not make a background app
      // active. Focus the native application before asking it for a window.
      if (platform.id === 'darwin') app.focus({ steal: true });
      app.emit('activate', {}, false);
      await new Promise(resolve => setTimeout(resolve, 300));
      main = BrowserWindow.getAllWindows().find(w => !isSettings(w.webContents));
    }
    if (!main) return false;
    if (main.isMinimized()) main.restore(); main.show(); main.focus();
    return true;
  }
  app.on('notion-switch:open-main', () => void openNotion());
  async function open() {
    await app.whenReady();
    if (window && !window.isDestroyed()) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); return; }
    constructingSettings = true;
    try {
      window = new BrowserWindow({ width: 1080, height: 760, minWidth: 880, minHeight: 640, title: 'NotionSwitch 配置', icon: icons.settings, backgroundColor: '#f6f8fb', show: false, autoHideMenuBar: true,
        webPreferences: { preload: path.join(__dirname, 'settings-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'notion-switch-settings', additionalArguments: [marker], spellcheck: false } });
      settingsContents.add(window.webContents);
    } finally { constructingSettings = false; }
    window.removeMenu();
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    const permitted = (contents, permission, details) => microphonePermission({ contents, expected: window?.webContents, url, permission, details, active: speech.recording });
    window.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => callback(permitted(contents, permission, details)));
    window.webContents.session.setPermissionCheckHandler((contents, permission, _origin, details) => permitted(contents, permission, details));
    window.once('ready-to-show', () => { window.show(); window.focus(); });
    window.on('closed', () => { speech.capture?.cancel(); window = null; });
    await window.loadFile(file);
  }
  ipcMain.handle('notion-switch:settings', async (event, action, input = {}) => {
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== url) return { ok: false, error: '此操作只能从 NotionSwitch 配置窗口执行。' };
    if (typeof action === 'string' && action.startsWith('update.')) return updates.request(action, input);
    if (typeof action === 'string' && action.startsWith('speech.')) {
      const changesEngine = action === 'speech.save' && (input?.model !== undefined || input?.enabled === true);
      if (mediaTranscripts.pending && (changesEngine || ['speech.prepare', 'speech.probe', 'speech.release', 'speech.record.start'].includes(action))) return { ok: false, error: '文件逐字稿正在处理，请停止或完成后再调整、检测或测试语音。' };
      return speech.request(action, input);
    }
    if (typeof action === 'string' && action.startsWith('collection.')) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '收集操作参数无效。' };
      if (action === 'collection.open') { if (Object.keys(input).length) return { ok: false, error: '收集入口不接受额外参数。' }; await collection.open(true); return { ok: true, result: {} }; }
      return collection.service.request(action.slice('collection.'.length), input);
    }
    if (action === 'login.status' || action === 'login.sync') {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) return { ok: false, error: '无法识别这项操作。' };
      try { if (action === 'login.sync' && updates.updating) return { ok: false, error: '正在更新原型，请等待重启完成。' }; return { ok: true, result: await login[action === 'login.status' ? 'status' : 'sync']() }; }
      catch (error) { return { ok: false, error: error.loginCode && !/(?:sk-|ntn_|secret_)[a-zA-Z0-9_-]{8}/.test(error.message || '') ? error.message : '本机登录同步未完成，请先退出原版 Notion 后重试。' }; }
    }
    if (['notion.open', 'help.open'].includes(action)) {
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) return { ok: false, error: '无法识别这项操作。' };
      if (action === 'notion.open') {
        if (!await openNotion()) return { ok: false, error: 'Notion 正在准备窗口，请稍后再点“一键启动”。' };
      } else await shell.openExternal('https://www.notion.so/profile/integrations');
      return { ok: true, result: {} };
    }
    return service.request(action, input);
  });
  const originalSetMenu = Menu.setApplicationMenu.bind(Menu);
  Menu.setApplicationMenu = menu => {
    if (menu && !menu.getMenuItemById('notion-switch-config-menu')) menu.append(new MenuItem({ id: 'notion-switch-config-menu', label: 'NotionSwitch', submenu: [{ label: '快捷收集', click: () => void collection.open() }, { label: '打开配置窗口', click: () => void open() }] }));
    return originalSetMenu(menu);
  };
  app.whenReady().then(async () => {
    const menu = Menu.getApplicationMenu(); if (menu) Menu.setApplicationMenu(menu);
    if (platform.id === 'win32') try {
      const icon = appImage(nativeImage, 'settings', 32);
      tray = new Tray(icon);
      tray.setToolTip('Switch Notion · 快捷收集与配置');
      tray.setContextMenu(Menu.buildFromTemplate([{ label: '快捷收集', click: () => void collection.open() }, { label: '收集任务与选项', click: () => void collection.open(true) }, { label: '打开 NotionSwitch 配置', click: () => void open() }, { label: '一键启动 Notion', click: () => void openNotion() }, { type: 'separator' }, { label: '退出 NotionSwitch', click: () => app.quit() }]));
      tray.on('click', () => void collection.open());
      tray.on('double-click', () => void collection.open());
    } catch {}
    if (process.env.NOTION_SWITCH_OPEN_SETTINGS === '1') await open();
    if (process.env.NOTION_SWITCH_OPEN_COLLECTION === '1') await collection.open();
    const resumeCollection = process.env.NOTION_SWITCH_COLLECTION_RESUME;
    const resumeIds = typeof resumeCollection === 'string' ? resumeCollection.split(',') : [];
    if (resumeIds.length <= 100 && resumeIds.every(id => /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(id))) {
      for (const id of resumeIds) {
        const job = collection.service.jobs.get(id);
        if (job && ['interrupted', 'cancelled', 'failed', 'partial', 'paused', 'needs_login'].includes(job.status)) collection.service.retry(job.id);
        else if (job?.status === 'awaiting_selection' && !job.document.incomplete) collection.service.select(job.id, { ids: job.document.nodes.map(node => node.id) });
      }
    }
  }).catch(() => {});
  return { open, openNotion, speech, collection, mediaTranscripts, updateStatus: () => updates.request('update.status'), isLoginSyncing: () => login.syncing || updates.updating,
    deepseekThinking: input => service.request(Object.hasOwn(input, 'effort') ? 'deepseek.thinking.save' : 'deepseek.thinking', input), status: () => {
    const opened = !!window && !window.isDestroyed(), prefs = opened ? window.webContents.getLastWebPreferences() : null;
    return { available: true, open: opened, ...(prefs ? { contextIsolation: prefs.contextIsolation, sandbox: prefs.sandbox, nodeIntegration: prefs.nodeIntegration } : {}) };
  } };
}
module.exports = { setupSettings, isSettings, createAuxiliaryWindow };
