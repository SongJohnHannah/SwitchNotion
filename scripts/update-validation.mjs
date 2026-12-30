import startupPack from '../src/startup-pack.cjs';
import fs from 'node:fs';
import { updatePlatform, speechPaths, transcriberPython, browserPaths, gpuTests, runChecks } from './update-platform.mjs';
import desktop from '../src/platform/index.cjs';
import { inspectInstallation } from './desktop-compat.mjs';
import path from 'node:path';
import { Script } from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import checklist from '../src/update-checklist.cjs';
import capacity from '../src/speech/gpu-capacity.cjs';
import speechInstaller from '../src/speech/install.cjs';
import compatibility from '../src/compat/response.cjs';
import { popupAsset, loaderAsset } from '../src/compat/selection-chat.cjs';
import ocr from '../src/native-ocr.cjs';
import { checkAiRuntime } from './check-ai-runtime.mjs';
import { checkModels, checkTestPage } from './update-live.mjs';

const skip = detail => ({ auto: 'skipped', detail });
const fail = detail => ({ auto: 'failed', detail });
const waiting = detail => ({ auto: 'waiting', detail: detail + '，空闲后自动重试' });
const run = promisify(execFile);
const localEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith('NOTION_SWITCH_') && !['NODE_TEST_CONTEXT', 'ELECTRON_RUN_AS_NODE'].includes(key)));

async function command(cwd, executable, args, env = localEnv()) {
  return run(executable, args, { cwd, env, windowsHide: true, timeout: 600000, maxBuffer: 4194304 });
}

async function status(root, probe = false) {
  const { pid, token, port } = JSON.parse(fs.readFileSync(path.join(root, 'control.json'), 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && Number.isInteger(port) && port > 0 && port <= 65535 && /^[a-f\d]{64}$/.test(token));
  const route = probe === 'selection' ? '/selection/check' : probe ? '/speech/check' : '/status';
  const response = await fetch('http://127.0.0.1:' + port + route, {
    method: probe ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(probe ? 15000 : 10000), redirect: 'error'
  });
  assert.ok(response.ok);
  const value = await response.json();
  assert.ok(value.pid === pid && value.appReady);
  return value;
}

export async function checkGpu(project, root) {
  if (!updatePlatform().win) return skip('仅限 Windows 语音环境');
  if (!['en.wav', 'meeting-zh.wav', 'thanks.wav', 'browser-test.webm'].every(name =>
    fs.existsSync(path.join(project, 'research/speech-fixtures', name)))) return skip('缺少语音样本');
  if (!fs.existsSync(path.join(speechPaths(root).model, 'model.bin'))) return skip('未安装本地 CUDA 模型');
  const data = await capacity.gpuCapacity();
  if (!data) return skip('无法读取 NVIDIA 显存');
  const reason = capacity.gpuWaitReason(data);
  if (reason) return waiting(reason);
  const state = await status(root);
  if (state.activeTurns || state.speech?.busy || state.speech?.recording || state.speech?.native?.busy ||
      state.speech?.meetingRecording || state.speech?.loaded) return waiting('原型正在使用资源');
  const log = path.join(root, 'client-update-gpu.log');
  let stdout;
  try {
    ({ stdout } = await command(project, process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1',
      ...gpuTests.map(file => 'tests/' + file)], { ...localEnv(), NOTION_SWITCH_TEST_GPU: '1', NOTION_SWITCH_TEST_ROOT: root }));
  } catch (error) {
    fs.writeFileSync(log, error.stdout || 'GPU 检查无法启动', { mode: 0o600 });
    return fail('GPU 推理未通过，见 client-update-gpu.log');
  }
  fs.writeFileSync(log, stdout, { mode: 0o600 });
  assert.match(stdout, /^# skipped 0$/m);
  assert.ok(Number(stdout.match(/^# pass (\d+)/m)?.[1]) >= 3);
  return '真实 CUDA 推理、连续停止、双语切换通过';
}

function runner(root, report, only) {
  return async (id, check, error = '检查未通过，请核对本机环境后重试') => {
    if (only && !only.has(id)) return;
    const row = report.rows.find(item => item.id === id);
    const save = state => {
      if (checklist.readChecklist(root)?.id !== report.id) throw Error('检测已被替换');
      checklist.recordResult(row, state);
      checklist.saveChecklist(root, report);
    };
    save({ auto: 'running', detail: '' });
    let result;
    try { result = await check(detail => save({ auto: 'running', detail })); } catch { result = fail(error); }
    save(typeof result === 'string' ? { auto: 'passed', detail: result } : result);
  };
}

export async function retryGpu(project, root, id) {
  const report = checklist.readChecklist(root);
  if (report?.id !== id || !report.rows.some(row => row.id === 'gpu' && row.auto === 'waiting')) return;
  await runner(root, report)('gpu', () => checkGpu(project, root), 'GPU 推理复测失败，请检查驱动和语音模型');
}

async function replay(project, asset) {
  const file = path.join(project, 'research/.public-assets', asset);
  let response;
  if (fs.existsSync(file)) response = new Response(fs.readFileSync(file));
  else {
    try {
      response = await fetch('https://app.notion.com/_assets/' + asset, { redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (!response.ok || !response.headers.get('content-type')?.includes('javascript')) return skip(asset + ' 样本不可用');
    } catch { return skip(asset + ' 无法下载公开样本'); }
  }
  const result = await compatibility.adaptResponse(response, asset, {
    localSpeechEnabled: true, audioEndpoint: 'http://127.0.0.1:32123', inputMode: 'microphone'
  });
  assert.ok(result?.changed && result.kinds.length);
  const output = await result.response.text();
  new Script(output);
  if (popupAsset.test(asset)) assert.ok(result.kinds.includes('selection') && output.includes('data-notion-switch-selection-chat-host') && output.includes('__notionSwitchCheck'));
  if (loaderAsset.test(asset)) assert.ok(result.kinds.includes('selection') && output.includes('__notionSwitchWriter'));
  if (result.kinds.includes('recording')) assert.ok(output.includes('stopDictationAfterLocalFlush') && output.includes('audioEncoderQueue.afterFlush()'));
  return asset;
}

async function pythonSuite(cwd, python) {
  if (!fs.existsSync(path.join(cwd, 'tests'))) return skip('未安装测试目录');
  const { stderr } = await command(cwd, python, ['-B', '-X', 'utf8', '-m', 'unittest', 'discover', '-v', '-s', 'tests', '-p', '*test*.py']);
  const count = Number(stderr.match(/Ran (\d+) tests?/)?.[1]);
  assert.ok(count > 0 && /^OK/m.test(stderr));
  const skipped = Number(stderr.match(/skipped=(\d+)/)?.[1] || 0);
  const windowsOnly = process.platform === 'darwin' ? (stderr.match(/ \.\.\. skipped 'Real Windows interpreter regression'$/gm) || []).length : 0;
  const detail = [(count - skipped) + ' 项通过', windowsOnly && windowsOnly + ' 项仅适用于 Windows',
    skipped > windowsOnly && (skipped - windowsOnly) + ' 项跳过'].filter(Boolean).join(' · ');
  return { auto: count === skipped ? 'skipped' : skipped > windowsOnly ? 'partial' : 'passed', detail };
}

async function probeSpeechPython(project, python) {
  if (!fs.existsSync(python)) return false;
  try {
    await command(project, python, ['-I', '-B', '-c', 'import av, numpy, ctranslate2, faster_whisper'],
      { ...localEnv(), HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' });
    return true;
  } catch { return false; }
}

export async function checkSpeechPython(project, root, {
  progress = () => {}, install = speechInstaller.installPython, probe = probeSpeechPython, suite = pythonSuite,
  candidates = speechPaths(root).candidates
} = {}) {
  if (!fs.existsSync(path.join(project, 'tests'))) return skip('未安装测试目录');
  let python;
  for (const candidate of candidates) {
    if (await probe(project, candidate)) { python = candidate; break; }
  }
  if (!python) {
    let phase;
    try {
      python = await install({ root, signal: AbortSignal.timeout(600000), onProgress({ message }) {
        // Download callbacks can arrive for every chunk. Only persist phase changes.
        if (message && message !== phase) progress(phase = message);
      } });
    } catch {
      return fail('语音 Python 自动安装失败，请检查网络和可用磁盘空间后重新更新');
    }
    if (!await probe(project, python)) return fail('语音 Python 安装后仍无法加载依赖，请重新更新');
  }
  progress('正在运行语音 Python 测试…');
  try { return await suite(project, python); }
  catch (error) {
    const failures = [...(error.stderr || '').matchAll(/^(?:ERROR|FAIL): (\w+)/gm)].map(match => match[1]);
    return fail('语音 Python 测试未通过' + (failures.length ? ' · ' + failures.slice(0, 3).join('、') : '，请检查本机语音环境'));
  }
}

export async function checkTranscriber(project, python = transcriberPython(project)) {
  try {
    return await pythonSuite(path.join(project, 'integrations/transcriber'), python);
  } catch (error) {
    if (error.code === 'ENOENT') return fail('未找到转写服务 Python，请检查 TRANSCRIBER_PYTHON');
    const missing = error.stderr?.match(/ModuleNotFoundError: No module named '([\w.]+)'/)?.[1];
    if (missing) return fail('转写测试环境缺少 ' + missing + '，请检查 Python 环境和 Flask 依赖');
    const failures = [...(error.stderr || '').matchAll(/^(?:ERROR|FAIL): (\w+)/gm)].map(match => match[1]);
    return fail('转写服务测试未通过' + (failures.length ? ' · ' + failures.slice(0, 3).join('、') : '，请检查 Python 环境'));
  }
}

const cpuTest = `import sys
from faster_whisper import WhisperModel
model = WhisperModel(sys.argv[1], device="cpu", compute_type="int8", cpu_threads=3, num_workers=1, local_files_only=True)
for file, lang, keys in [('thanks.wav','en',['thanks for watching']), ('meeting-zh.wav','zh',['项目进度','下周的负责人']), ('browser-test.webm','en',['tribal chieftain','pieces of gold'])]:
    segments,_ = model.transcribe('research/speech-fixtures/' + file, language=lang, beam_size=1)
    text = ''.join(s.text for s in segments).lower()
    if not all(key in text for key in keys): raise ValueError(file)
`;

const recordingRoles = { transportReady: '音频传输', lifecycleReady: '录音生命周期', drainTransportReady: '停止排空' };
const missingRoles = speech => Object.keys(recordingRoles).filter(key => !speech?.[key]);
const selectionAsset = asset => popupAsset.test(asset) || loaderAsset.test(asset);
const speechBlocked = live => live.compatibility.unsupportedAssets.some(asset => !selectionAsset(asset));
// The window can be visible well before its lazy workspace modules are ready.
const rendererTimeout = 90000, retryInterval = 5000;

export async function probeSelection(read, delay = sleep) {
  const before = await read();
  const reasons = { menu: '选区菜单未接入', loader: '新版浮窗加载入口未接入', popup: '新版浮窗或输入框未接入' };
  const deadline = Date.now() + rendererTimeout;
  for (let attempt = 0; ; attempt++) {
    const probe = await read('selection').catch(() => null);
    const live = await read();
    if (before.pid !== live.pid || (probe && probe.pid !== live.pid)) return fail('检测期间客户端已重启，请复测');
    const unsupported = live.compatibility.unsupportedAssets.filter(selectionAsset);
    if (unsupported.length) return fail('浮窗脚本未适配 · ' + unsupported.join('、'));
    if (probe?.state === 'ready') return '已验证当前页面的选区菜单、新版浮窗组件和输入框，未发送内容';
    if (attempt >= rendererTimeout / retryInterval || Date.now() >= deadline) return fail(reasons[probe?.state] || '未能在工作区页面加载并验证新版浮窗');
    await delay(retryInterval);
  }
}

export async function probeRenderer(read) {
  const before = await read();
  if (!before.speech?.native?.enabled || speechBlocked(before))
    return { ...before, rendererVerified: false };
  const probe = await read(true).catch(() => null);
  const live = await read();
  return { ...live, rendererVerified: probe?.ready === true && before.pid === probe.pid && live.pid === probe.pid };
}

export async function waitForRenderer(read, delay = sleep) {
  const deadline = Date.now() + rendererTimeout;
  let live = await read();
  for (let attempt = 0; attempt < rendererTimeout / retryInterval; attempt++) {
    const speech = live.speech?.native;
    if (speechBlocked(live) || !speech?.enabled ||
        (!missingRoles(speech).length && live.rendererVerified !== false) || Date.now() >= deadline) break;
    await delay(retryInterval);
    live = await read();
  }
  return live;
}

export function recordingResult(live) {
  if (!live?.speech?.native) return fail('无法读取原型录音状态');
  const speech = live.speech.native;
  if (!speech.enabled) return skip('未开启原生语音');
  const missing = missingRoles(speech);
  if (missing.length) return fail('尚未就绪 · ' + missing.map(key => recordingRoles[key]).join('、'));
  if (!live.rendererVerified) return fail('未能在同一工作区页面验证录音组件和输入模式');
  return '已验证同一页面的录音、停止、尾音编码队列与排空接口，未采集音频';
}

// A targeted retry must leave the other checklist rows and manual results intact.
export async function validateRendererChecks({ root, report, only }, read = probe => status(root, probe)) {
  const check = runner(root, report, only);
  const [id, name, scenario] = checklist.selectionCheck;
  if ((!only || only.has(id)) && !report.rows.some(row => row.id === id)) report.rows.splice(report.rows.findIndex(row => row.id === 'recording'), 0,
    { id, name, scenario, auto: 'pending', manual: 'pending' });
  let live;
  await runChecks([
    () => check(id, () => probeSelection(read), '无法读取客户端的选区浮窗状态'),
    () => check('recording', async () => {
      live = await waitForRenderer(() => probeRenderer(read));
      return recordingResult(live);
    }, '无法读取原型录音状态')
  ], 2);
  return live;
}

export function speedResult(timing) {
  const ms = n => Number.isSafeInteger(n) && n >= 0;
  const seconds = n => (n / 1000).toFixed(2) + ' 秒';
  if (!timing || !ms(timing.windowMs)) return skip('未记录主窗口显示时间，请重启原型后复测');
  const detail = [timing.fromLauncher ? '从启动器计时' : '从原型进程计时', '主窗口 ' + seconds(timing.windowMs),
    ms(timing.pageMs) ? '页面加载 ' + seconds(timing.pageMs) : '无工作区加载记录',
    ms(timing.contentMs) ? '确认内容可见 ' + seconds(timing.contentMs) + '（含后台等待）' : '未观察到可见工作区内容',
    ms(timing.restoreMs) ? '最近快速唤起 ' + seconds(timing.restoreMs) : '本进程尚无快速唤起记录'].join(' · ');
  return ms(timing.contentMs) ? detail : { auto: 'partial', detail };
}

// Once startup is checked, poll the live workspace while independent checks run.
export async function validateDesktop({ project, root, report, only }, extraChecks = []) {
  const check = runner(root, report, only);
  const { win } = updatePlatform();
  await check('startup', async () => {
    const live = await status(root);
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'prepared.json')));
    assert.ok(!saved.pendingValidation && live.windows.some(w => !w.destroyed && !w.quickSearch));
    return saved.version + ' · 进程和工作区就绪';
  }, '进程、工作区窗口或启动确认未通过');
  const disk = () => check('disk', async () => {
    const result = await checkAiRuntime({ projectDirectory: project, root });
    return result.ok ? result.identical + ' 个文件一致' : fail('运行副本与源码不同，请重新启动');
  });
  const environment = () => check('environment', async () => {
    if (!win) {
      const platform = desktop.createDesktopPlatform();
      const installation = platform.discoverInstallation(root);
      if (!installation) return fail('未找到 Mac 版 Notion 安装');
      const { build } = inspectInstallation(platform, installation);
      return 'Mac arm64 · Notion ' + build.version + ' · Electron 与原生接口通过';
    }
    const { checkWindows } = await import('./check-windows.mjs');
    const result = checkWindows({ root });
    const issues = result.checks.filter(item => item.status !== 'pass');
    if (issues.length) return { auto: result.ok ? 'partial' : 'failed', detail: issues.map(item => item.id).join('、') };
    return result.checks.length + ' 项通过';
  });
  const replays = Object.entries(checklist.scripts).filter(([asset]) => !only || only.has(asset)).map(([asset, name]) => {
    if (!report.rows.some(row => row.id === asset)) report.rows.push({ id: asset, name: '脚本回放 · ' + name, auto: 'pending', manual: 'pending' });
    return () => check(asset, () => replay(project, asset), asset + ' 接入校验失败');
  });
  await runChecks([() => validateWorkspace(root, report, check, only), ...extraChecks, disk, environment, ...replays]);
}

async function validateWorkspace(root, report, check, only) {
  await validateRendererChecks({ root, report, only });
  let live;
  await check('web', async () => {
    // The popup may finish loading scripts after the speech probe returns.
    live = await status(root);
    const { unsupportedAssets, adaptedAssets } = live.compatibility;
    if (unsupportedAssets.length) return fail('未适配 · ' + unsupportedAssets.slice(0, 10).join('、'));
    return adaptedAssets.length ? '已接入 ' + adaptedAssets.length + ' 个已加载脚本' : skip('尚未加载工作区脚本');
  });
}

// Only independent launches count. A hidden workspace or a single cold
// network response must never be enough to trigger an automatic repair.
export function measureSpeed(report, sample) {
  const timing = sample?.launchTiming, detail = speedResult(timing);
  if (typeof detail !== 'string' || !timing.fromLauncher) return detail;
  const slow = timing.windowMs > 5000 || timing.pageMs > 8000 || timing.restoreMs > 1500;
  if (report.speedSample?.pid !== sample.pid) {
    report.speedSample = { pid: sample.pid, slow: slow ? (report.speedSample?.slow || 0) + 1 : 0 };
  }
  if (!slow) return detail;
  return report.speedSample.slow >= 2 ? fail(detail + ' · 连续两次启动偏慢') :
    { auto: 'partial', detail: detail + ' · 启动偏慢，下次启动后复测' };
}

export async function finalizeStartup({ root, report, probe = true }, read = flag => status(root, flag)) {
  if (probe) await validateRendererChecks({ root, report, only: new Set([checklist.selectionCheck[0]]) }, read);
  const index = report.rows.findIndex(row => row.id === 'speed');
  report.rows.push(index < 0 ? { id: 'speed', name: '启动与加载速度', manual: 'pending' } : report.rows.splice(index, 1)[0]);
  await runner(root, report)('speed', async () => {
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'prepared.json')));
    assert.ok(!saved.pendingValidation && /^[a-f0-9]{64}$/.test(saved.adapterHash));
    const dir = saved.platform === 'darwin' ? path.join(root, 'adapters', saved.adapterHash) : path.join(root, 'runtime/resources/notion-switch');
    if (!startupPack.readVerified(dir, saved.startupPackHash)) return fail('启动压缩包缺失或校验失败，请重新启动以重建');
    const live = await read();
    let sample = live;
    for (let n = 0; n < 20 && sample?.launchTiming && sample.launchTiming.contentMs == null; n++) {
      await sleep(1000);
      sample = await read();
      assert.equal(sample.pid, live.pid);
    }
    const result = measureSpeed(report, sample), prefix = '启动压缩包已校验并预热 · ';
    return typeof result === 'string' ? prefix + result : { ...result, detail: prefix + result.detail };
  });
}

// npm ci clears its target directory. Stage only the locked, dependency-free
// Playwright Core package, then publish it without touching other modules.
async function installPlaywright(project, platform, execute) {
  const read = file => JSON.parse(fs.readFileSync(path.join(project, file), 'utf8'));
  const version = read('package.json').devDependencies?.['playwright-core'];
  const entry = read('package-lock.json').packages?.['node_modules/playwright-core'];
  if (!/^\d+\.\d+\.\d+$/.test(version) || entry?.version !== version ||
      entry.resolved !== `https://registry.npmjs.org/playwright-core/-/playwright-core-${version}.tgz` ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) throw Error('Invalid Playwright Core lock');

  const modules = path.join(project, 'node_modules');
  fs.mkdirSync(modules, { recursive: true });
  const stage = fs.mkdtempSync(path.join(modules, '.playwright-install-'));
  try {
    const manifest = { private: true, devDependencies: { 'playwright-core': version } };
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(stage, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      '': manifest, 'node_modules/playwright-core': { version, resolved: entry.resolved, integrity: entry.integrity, dev: true }
    } }));
    const args = ['ci', '--include=dev', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--fetch-retries=1', '--fetch-timeout=20000'];
    const nodeDir = path.dirname(process.execPath), env = localEnv();
    if (platform.win) {
      // Use Node directly, since npm.cmd requires shell command parsing.
      const cli = [nodeDir, ...(env.PATH || env.Path || '').split(';')].filter(dir => path.isAbsolute(dir))
        .map(dir => path.join(dir, 'node_modules/npm/bin/npm-cli.js')).find(file => fs.existsSync(file));
      if (!cli) return fail('未找到 npm，请安装包含 npm 的 Node.js 后重试');
      await execute(stage, process.execPath, [cli, ...args], env);
    } else {
      // Apps launched from Finder may not inherit the terminal's PATH.
      env.PATH = [nodeDir, env.PATH].filter(Boolean).join(path.delimiter);
      await execute(stage, 'npm', args, env);
    }
    const installed = path.join(stage, 'node_modules/playwright-core');
    const pkg = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
    if (pkg.name !== 'playwright-core' || pkg.version !== version || !fs.statSync(path.join(installed, 'index.mjs')).isFile())
      throw Error('Incomplete Playwright Core installation');
    fs.renameSync(installed, path.join(modules, 'playwright-core'));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export async function checkCollectionBrowser(project, root, {
  progress = () => {}, execute = command, platform = updatePlatform(), browser = browserPaths(project, platform)
} = {}) {
  const file = path.join(project, 'scripts/check-collection-ui.mjs');
  if (!fs.existsSync(file)) return skip('当前安装无此测试环境');
  if (!browser.playwright) {
    progress('正在自动安装 Playwright Core…');
    try {
      const error = await installPlaywright(project, platform, execute);
      if (error) return error;
    } catch (error) {
      return fail(error.code === 'ENOENT' && error.syscall === 'spawn npm' ? '未找到 npm，请安装包含 npm 的 Node.js 后重试' :
        'Playwright Core 自动安装失败，请检查网络、项目权限和依赖锁文件后重新更新');
    }
    progress('Playwright Core 已安装，正在检查收集窗口…');
  }
  if (!browser.executablePath) return skip('未安装 Chrome 或 Edge');
  await execute(project, process.execPath, [file], { ...localEnv(), NOTION_SWITCH_TEST_ROOT: root });
  return '隔离窗口检查通过';
}

// GPU inference, interpreter setup and CPU inference share the speech environment.
async function validateSpeech(project, root, platform, check) {
  if (platform.win) await check('gpu', () => checkGpu(project, root), 'GPU 实测失败，请检查驱动、语音模型和显存');
  await check('python', progress => checkSpeechPython(project, root, { progress }));
  await check('cpu', async () => {
    const { python, model } = speechPaths(root, platform);
    if (!fs.existsSync(python)) return skip('未安装本机语音 Python');
    if (!fs.existsSync(path.join(model, 'model.bin'))) return skip('缺少本机 CPU 语音模型');
    const missing = ['thanks.wav', 'meeting-zh.wav', 'browser-test.webm'].filter(file => !fs.existsSync(path.join(project, 'research/speech-fixtures', file)));
    if (missing.length) return skip('缺少测试音频 ' + missing.join('、'));
    await command(project, python, ['-B', '-X', 'utf8', '-c', cpuTest, model], { ...localEnv(), HF_HUB_OFFLINE: '1' });
    return '三个样本首尾内容通过';
  });
}

export async function validateUpdate({ project, root, report, external, only, meter }) {
  const check = runner(root, report, only);
  const platform = updatePlatform();
  const electron = () => check('electron', async () => {
    const file = path.join(project, 'scripts/check-collection-electron.mjs');
    if (!fs.existsSync(file)) return skip('当前安装无此测试环境');
    await command(project, process.execPath, [file], { ...localEnv(), NOTION_SWITCH_TEST_ROOT: root });
    return '隔离窗口检查通过';
  });
  const image = () => check('ocr', async () => {
    const file = path.join(project, 'tests/fixtures/update-ocr.png');
    if (!fs.existsSync(file)) return skip('缺少 OCR 测试样本');
    const result = await new ocr.NativeOcr({ root }).parse(fs.readFileSync(file), 'fixture.png', 'image/png', { signal: AbortSignal.timeout(90000) });
    assert.match(result.pages[0].text.replace(/\s/g, ''), /NOTIONTEST748/i);
    return '图片文字核对通过';
  });
  await validateDesktop({ project, root, report, only }, [
    () => validateSpeech(project, root, platform, check),
    () => check('browser', progress => checkCollectionBrowser(project, root, { progress }), '浏览器收集窗口检查失败，请检查 Chrome 或 Edge 和 Playwright Core'),
    () => check('transcriber', () => checkTranscriber(project)),
    ...(platform.win ? [electron] : []),
    image,
    async () => {
      await check('ai', () => ['both', 'ai'].includes(external) ? checkModels(root, meter) : skip('本次未勾选'), '模型响应、工具续答或摘要事实核对未通过');
      await check('page', () => ['both', 'page'].includes(external) ? checkTestPage(root) : skip('本次未勾选'), '请检查连接、唯一测试父页及写入结果');
    }
  ]);
}
