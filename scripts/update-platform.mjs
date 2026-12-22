import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Windows GPU diagnostic schedules these separately after checking VRAM.
export const gpuTests = ['speech-inference.test.mjs', 'speech-tail-inference.test.mjs', 'speech-bilingual-inference.test.mjs'];

// A Node group already runs two test files at once. Leave room for the desktop.
export function updateConcurrency(cpus = os.availableParallelism(), freeBytes = os.freemem()) {
  return Math.max(1, Math.min(4, Math.floor(cpus / 2), Math.floor(freeBytes / (2 * 1024 ** 3))));
}

// Wait for started work even if a callback throws. The caller may close the log
// or roll back the checkout as soon as this promise settles.
export async function runChecks(tasks, limit = updateConcurrency()) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 4) throw RangeError('Invalid update concurrency');
  const queue = tasks.values();
  let stopped = false;
  async function worker() {
    for (const task of queue) {
      if (stopped) return;
      try { await task(); }
      catch (error) { stopped = true; throw error; }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

// Pick the OS and architecture before inspecting any platform-specific files.
// Keep the launcher's isolated root, including installations with a custom root.
export function updatePlatform(id = process.platform, arch = process.arch) {
  if (id === 'darwin' && arch === 'arm64') return { id, arch, win: false, paths: path.posix, label: 'Mac' };
  if (id === 'win32' && arch === 'x64') return { id, arch, win: true, paths: path.win32, label: 'Windows' };
  throw Error('暂不支持此更新检查环境 ' + id + ' / ' + arch);
}

export function speechPaths(root, platform = updatePlatform(), io = fs) {
  const { win, paths } = platform;
  if (win) {
    const base = paths.join(root, 'windows-gpu-operator', 'resources', 'speech');
    const candidates = [paths.join(base, 'python', 'python.exe'), paths.join(root, 'speech/python/Scripts/python.exe')];
    return { python: candidates.find(file => io.existsSync(file)) || candidates[0], candidates, model: paths.join(base, 'model') };
  }
  const base = paths.join(root, 'speech');
  let model = 'medium';
  try {
    const config = JSON.parse(io.readFileSync(paths.join(root, 'speech.local.json'), 'utf8'));
    if (config.model === 'large-v3-turbo') model = config.model;
  } catch {}
  const candidates = ['python/bin/python3', 'venv/bin/python3'].map(name => paths.join(base, name));
  return { python: candidates.find(file => io.existsSync(file)) || candidates[0], candidates, model: paths.join(base, 'faster-whisper-' + model) };
}

export function transcriberPython(project, platform = updatePlatform(), env = process.env, io = fs) {
  if (env.TRANSCRIBER_PYTHON) return env.TRANSCRIBER_PYTHON;
  const { win, paths } = platform;
  const local = paths.join(project, '.notion-switch', 'transcriber-tests', win ? 'Scripts/python.exe' : 'bin/python3');
  return io.existsSync(local) ? local : win ? 'python.exe' : 'python3';
}

export function browserPaths(project, platform = updatePlatform(), env = process.env, io = fs, home = os.homedir()) {
  const { win, paths } = platform;
  const browsers = win ? [paths.join(env.ProgramFiles || 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
    paths.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    paths.join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft/Edge/Application/msedge.exe')] :
    ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
  const playwright = 'node_modules/playwright-core/index.mjs';
  // path.win32.isAbsolute also accepts "/Applications/..." as drive-relative.
  const first = files => files.find(file => file && paths.isAbsolute(file) &&
    (!win || /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(file)) && io.existsSync(file));
  return { executablePath: first([env.CHROME_PATH, ...browsers]),
    playwright: first([env.COLLECTION_PLAYWRIGHT_PATH, paths.join(project, playwright), paths.join(home, 'media-kit', playwright)]) };
}
