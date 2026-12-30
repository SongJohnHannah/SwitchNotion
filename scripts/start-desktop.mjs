import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { prepareRuntimeForLaunch, runtime, stateRoot, acceptRuntime, rollbackRuntime, previousRuntime, launchAdapterHash, DesktopSourceError, project } from './runtime-update.mjs';
import { openRunningWindow, waitForRuntime } from './runtime-health.mjs';
import { launchLock } from './launch-lock.mjs';
import platformModule from '../src/platform/index.cjs';

const platform = platformModule.createDesktopPlatform();
const launchStatus = message => { if (process.env.NOTION_SWITCH_LAUNCHER_UI === '1') console.log('NOTION_SWITCH_STATUS:' + message); };
platform.requireCapability('launchRuntime');
// 代理只在需要时启动：按系统代理开关决定 Notion 走代理还是直连。
function systemProxyEnabled() {
  try {
    if (platform.id === 'win32') {
      const output = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      return /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(output);
    }
    if (platform.id === 'darwin') {
      const output = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 3000 });
      return /(?:HTTP|HTTPS|SOCKS)Enable\s*:\s*1/.test(output);
    }
  } catch {}
  return false;
}
const macRuntime = platform.id === 'darwin' ? createRequire(import.meta.url)('../src/platform/macos-runtime.cjs') : null;
const macRuntimeHealthFetch = macRuntime?.macRuntimeHealthFetch;
const control = path.join(stateRoot, 'control.json');
const entryScript = path.basename(process.argv[1] || '').toLowerCase();
const windowTarget = platform.id === 'win32' ? /^open-(notion|settings|collection)\.mjs$/.exec(entryScript)?.[1] : undefined;
const windowsBootstrap = platform.id === 'win32' && process.env.NOTION_SWITCH_WINDOWS_BOOTSTRAP === '1';
delete process.env.NOTION_SWITCH_WINDOWS_BOOTSTRAP;
fs.mkdirSync(stateRoot, { recursive: true });
let releaseLaunch;
const lockDeadline = Date.now() + 45000;
for (;;) {
  try { releaseLaunch = launchLock(stateRoot); break; }
  catch (error) {
    if (!windowTarget || error.code !== 'LAUNCH_IN_PROGRESS' || Date.now() >= lockDeadline) throw error;
    await sleep(200);
  }
}
process.once('exit', releaseLaunch);
// A different launcher may have finished starting the app while we waited.
if (windowTarget && await openRunningWindow({ root: stateRoot, target: windowTarget })) {
  console.log(JSON.stringify({ opened: true, reusedRunningPrototype: true }));
  process.exit(0);
}
fs.writeFileSync(path.join(stateRoot, 'launcher.local.json'), JSON.stringify({ nodeExecutable: fs.realpathSync(process.execPath), projectDirectory: path.resolve(import.meta.dirname, '..') }), { mode: 0o600 });
let anotherInstance = false;
if (!windowTarget && fs.existsSync(control)) {
  try {
    const info = JSON.parse(fs.readFileSync(control, 'utf8'));
    const r = await fetch(`http://127.0.0.1:${info.port}/status`, { headers: { authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(1000) });
    if (r.ok) {
      if (process.env.NOTION_SWITCH_CLIENT_UPDATE === '1') anotherInstance = true;
      else { console.log(JSON.stringify({ alreadyRunning: true, ...(await r.json()) }, null, 2)); process.exit(0); }
    }
  } catch {}
}
if (anotherInstance) throw Error('另一个实例已经启动，请退出后重新更新。');
// Only the standalone start command accepts an installation path. When this
// module is imported by a launcher, its arguments belong to that launcher.
const directStart = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
launchStatus('正在准备运行文件；首次启动或同步更新可能需要几分钟…');
const prepareStarted = performance.now();
let prepared;
try {
  prepared = await prepareRuntimeForLaunch({
    platform, source: directStart ? process.argv[2] : undefined,
    force: process.env.NOTION_SWITCH_FORCE_UPDATE === '1',
    syncOriginal: process.env.NOTION_SWITCH_SYNC_ORIGINAL === '1'
  });
} catch (error) {
  if (!(error instanceof DesktopSourceError) || !windowsBootstrap) throw error;
  // launch.ps1 opens the installation picker only when preparation confirms it is needed.
  console.error(error.message);
  process.exit(20);
}
const prepareEnded = performance.now();
console.log(JSON.stringify({ ...prepared, prepareMs: Math.round(prepareEnded - prepareStarted) }));
if (process.env.NOTION_SWITCH_CLIENT_UPDATE === '1' && prepared.adapterHash !== await launchAdapterHash(project)) throw Error('最新代码尚未接入，已保留此前运行版本。');
const accelerator = createRequire(import.meta.url)('../src/notion-accelerator.cjs');
const smartLaunch = createRequire(import.meta.url)('../src/notion-smart-launch.cjs');
const network = accelerator.read(stateRoot);
const mediaEnabled = smartLaunch.supported(platform.id) && network.smartDirect;
function launch() {
 launchStatus('正在打开 NotionSwitch 窗口…');
 let smartInstance;
 if (mediaEnabled) {
  try { smartInstance = smartLaunch.start({ root: stateRoot, project }); }
  catch (error) { console.log(JSON.stringify({ mediaDirectReady: false, message: String(error.message || '媒体直连加速启动失败').slice(0, 200) })); }
 }
 const env = { ...process.env, NOTION_SWITCH_PROJECT: project,
  ...(['blocked', 'held'].includes(prepared.updateStatus) ? { NOTION_SWITCH_OPEN_SETTINGS: '1', NOTION_SWITCH_UPDATE_VIEW: '1' } : {}) };
 const stopMedia = () => {
  if (smartInstance?.supervisorPid) try { smartLaunch.request(stateRoot, 'stop', smartInstance.runId); } catch {}
 };
 let stdout, stderr, child;
 try {
  if (macRuntime && process.env.NOTION_SWITCH_MAC_LAUNCHER) {
   child = macRuntime.launchMacApplication({
    helper: process.env.NOTION_SWITCH_MAC_LAUNCHER, appRoot: platform.runtimeLayout(runtime).appRoot, root: stateRoot,
    env: smartLaunch.launchEnvironment(env, mediaEnabled, smartInstance?.runId)
   });
  } else {
   stdout = fs.openSync(path.join(stateRoot, 'desktop-stdout.log'), 'a');
   stderr = fs.openSync(path.join(stateRoot, 'desktop-stderr.log'), 'a');
   child = platform.launchRuntime({ container: runtime, stateRoot, env, proxyEnabled: systemProxyEnabled(),
    smartDirect: mediaEnabled, smartRunId: smartInstance?.runId, stdio: ['ignore', stdout, stderr] });
   child.once('error', stopMedia);
   child.unref();
  }
 } catch (error) {
  stopMedia();
  throw error;
 } finally {
  if (stdout !== undefined) fs.closeSync(stdout);
  if (stderr !== undefined) fs.closeSync(stderr);
 }
 if (smartInstance?.supervisorPid) {
  try { smartLaunch.bind(stateRoot, smartInstance, child.pid); } catch { stopMedia(); }
 }
 return child;
}
if (!network.smartDirect && network.autoIp) {
  // 每次启动都重新测速，避免固定到已经失效的 IP。
  try { await createRequire(import.meta.url)('../src/notion-ip-probe.cjs').refresh(stateRoot); } catch {}
}
let child = launch(), runtimeRestored = false;
const spawned = performance.now();
const launcherUi = process.env.NOTION_SWITCH_LAUNCHER_UI === '1';
// Cold Windows swaps can spend minutes loading the signed executable on HDD.
const validationTimeout = platform.id === 'win32' && prepared.pendingValidation ? 480000 :
  platform.id === 'darwin' || launcherUi ? 45000 : undefined;
let lastStartupObservation;
const checkStartup = pid => waitForRuntime({ root: stateRoot, pid, timeoutMs: validationTimeout,
  requireVisibleWindow: launcherUi,
  onObservation: observation => {
    const value = JSON.stringify(observation);
    if (value === lastStartupObservation) return;
    lastStartupObservation = value;
    console.log(JSON.stringify({ startupCheck: observation, sinceSpawnMs: Math.round(performance.now() - spawned) }));
  },
  ...(macRuntimeHealthFetch ? { fetchImpl: macRuntimeHealthFetch({ pid }) } : {}) });
if (prepared.pendingValidation) {
  // macOS can take longer to restore tabs after a freshly signed bundle swap.
  if (await checkStartup(child.pid)) acceptRuntime();
  else {
    // Ask only this isolated process to quit. Never kill the original Notion,
    // or swap an executable directory while its process still owns files.
    try {
      const info = JSON.parse(fs.readFileSync(control, 'utf8'));
      if (info.pid === child.pid) await fetch(`http://127.0.0.1:${info.port}/quit`, { method: 'POST', headers: { authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(1000) });
    } catch {}
    for (let n = 0; n < 25; n++) { try { process.kill(child.pid, 0); await new Promise(r => setTimeout(r, 200)); } catch { break; } }
    let running = false; try { process.kill(child.pid, 0); running = true; } catch {}
    if (running) throw Error('新原型启动未通过检查且尚未退出，已保留备份；请退出原型后重新启动，将自动恢复。');
    const previous = previousRuntime();
    if (!previous || previous.pendingValidation) throw Error('启动未通过本机检查，尚无经过验证的旧版本。请查看 macOS 系统提示及启动日志。');
    rollbackRuntime({ holdHash: prepared.sourceHash, reason: '新版本未通过本机启动检查，已自动恢复上一个版本。' });
    runtimeRestored = true;
    child = launch();
    if (!await checkStartup(child.pid)) throw Error('上一个原型版本也未能启动，请打开配置或查看启动结果。');
  }
}
else if ((process.env.NOTION_SWITCH_CLIENT_UPDATE === '1' || launcherUi) && !await checkStartup(child.pid)) throw Error('应用尚未显示可用窗口，请查看启动日志后重试。');
const startupCheckMs = Math.round(performance.now() - spawned);
const { ProviderRouter } = createRequire(import.meta.url)('../src/provider.cjs');
console.log(JSON.stringify({ launched: true, pid: child.pid, mode: new ProviderRouter({ root: stateRoot }).status().mode,
  spawnMs: Math.round(spawned - prepareEnded), startupCheckMs,
  runtimeRestored, originalInstallationModified: false }));
if (runtimeRestored && process.env.NOTION_SWITCH_CLIENT_UPDATE === '1') process.exitCode = 1;
releaseLaunch();
