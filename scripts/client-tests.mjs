import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { restoreTest } from './restore-repair.mjs';
import checklist from '../src/update-checklist.cjs';
import { gpuTests, runChecks, updateConcurrency } from './update-platform.mjs';

export function testFiles(project) {
  const directory = path.join(project, 'tests');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.test.mjs')).sort().map(name => path.join('tests', name));
}

// Some tests execute public frontend fragments. Cache only the exact reviewed
// bytes, before Node discovers the tests and decides which cases to skip.
export async function prepareTestAssets(project, fetchImpl = fetch, timeout = 20000) {
  const manifest = path.join(project, 'tests/fixtures/update-assets.json');
  if (!fs.existsSync(manifest)) return [];
  const directory = path.join(project, 'research/.public-assets');
  const pending = Object.entries(JSON.parse(fs.readFileSync(manifest, 'utf8')))
    .filter(([name]) => /^[\w-]+-[a-f0-9]{16}\.js$/.test(name) && !fs.existsSync(path.join(directory, name)));
  const signal = AbortSignal.timeout(timeout), missing = [];
  async function worker() {
    while (pending.length && !signal.aborted) {
      const [name, digest] = pending.shift();
      try {
        const response = await fetchImpl('https://app.notion.com/_assets/' + name, { signal, redirect: 'error', credentials: 'omit' });
        if (!response.ok || !response.headers.get('content-type')?.includes('javascript')) throw Error();
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          if ((size += chunk.length) > 6 * 1024 * 1024) throw Error();
          chunks.push(chunk);
        }
        const data = Buffer.concat(chunks);
        if (createHash('sha256').update(data).digest('hex') !== digest) throw Error();
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, name), data, { flag: 'wx' });
      } catch { missing.push(name); }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return missing.concat(pending.map(([name]) => name));
}

export async function runProjectTests({ project, root, timeoutMs = 3600000, perTestMs = 900000, spawnImpl = spawn, onGroup,
  concurrency = updateConcurrency(), groupIds, retryFiles, quotaOnly = false, restoreOnly = false } = {}) {
  const files = testFiles(project).filter(name => quotaOnly ? path.basename(name) === 'quota-recovery.test.mjs' : !restoreOnly || restoreTest(path.basename(name)));
  if (!files.length) return { ok: false, missing: true };
  fs.mkdirSync(root, { recursive: true });
  const log = path.join(root, 'client-update-tests.log');
  const descriptor = fs.openSync(log, groupIds ? 'a' : 'w', 0o600);
  const env = { ...process.env };
  // The updater worker carries launch flags that must not steer the test run.
  for (const key of Object.keys(env)) if (key.startsWith('NOTION_SWITCH_')) delete env[key];
  // Nested test runs inherit the parent runner's child context and would exit early.
  delete env.NODE_TEST_CONTEXT;
  env.NODE_NO_WARNINGS = '1';
  if (onGroup) env.NOTION_SWITCH_TEST_ROOT = root;
  const deadline = Date.now() + timeoutMs;
  const groups = onGroup || groupIds ? checklist.testGroups(files.filter(file => !gpuTests.includes(path.basename(file))))
    .filter(group => !groupIds || groupIds.has(group.id)) :
    [{ id: 'all', name: 'All tests', files }];
  let ok = true, lastCode = 0, timedOut = false;
  try {
    if (groupIds) fs.writeSync(descriptor, '\n复测 · ' + new Date().toISOString() + '\n');
    if (onGroup && !quotaOnly && !restoreOnly) {
      const missing = await prepareTestAssets(project, fetch, Math.max(1, Math.min(20000, deadline - Date.now())));
      if (missing.length) fs.writeSync(descriptor, '未取得已核对的公开脚本样本 · ' + missing.join('、') + '\n');
    }
    // Start packaging and launcher checks early so they overlap shorter groups.
    const priority = { updates: 3, desktop: 2, meeting: 1 };
    groups.sort((a, b) => (priority[b.id] || 0) - (priority[a.id] || 0));
    await runChecks(groups.map(group => async () => {
      if (!group.files.length) { onGroup?.(group.id, { auto: 'skipped' }); return; }
      if (timedOut || Date.now() >= deadline) { timedOut = true; return; }
      const selected = retryFiles?.get(group.id);
      if (Array.isArray(selected) && selected.length) {
        const subset = group.files.filter(file => selected.includes(path.basename(file)));
        if (subset.length === selected.length) group.files = subset;
      }
      onGroup?.(group.id, { auto: 'running' });
      const options = { project, env, descriptor, perTestMs, deadline, spawnImpl };
      const outcome = await loggedGroup(group, options, root, concurrency > 1 && groups.length > 1);
      const { passed, failed } = outcome.counts;
      const skipped = Math.max(0, outcome.counts.skipped - outcome.notApplicable);
      const otherPlatform = process.platform === 'win32' ? 'Mac' : 'Windows';
      const detail = [outcome.notApplicable ? outcome.notApplicable + ' 项仅适用于 ' + otherPlatform : '',
        skipped ? '有未执行的测试，详见 client-update-tests.log' : ''].filter(Boolean).join(' · ');
      const auto = outcome.ok ? passed ? skipped ? 'partial' : 'passed' : 'skipped' : 'failed';
      onGroup?.(group.id, { auto, passed, failed, skipped, failedFiles: outcome.failedFiles, notApplicable: outcome.notApplicable, timedOut: !!outcome.timedOut,
        detail: outcome.timedOut ? '测试超时' : outcome.ok ? detail :
          (outcome.failures.join('、') || group.name) + ' · 见 client-update-tests.log' });
      if (outcome.timedOut) timedOut = true;
      if (!outcome.ok) { ok = false; lastCode = outcome.code; }
    }), concurrency);
    if (timedOut) return { ok: false, timedOut: true, log };
    return { ok, code: lastCode, log };
  } finally { fs.closeSync(descriptor); }
}

// Keep each group's stdout and stderr together without buffering an entire test
// run in memory. Append complete TAP sections in completion order.
async function loggedGroup(group, options, root, parallel) {
  const header = `\n--- ${group.name} ---\n`;
  if (!parallel) {
    fs.writeSync(options.descriptor, header);
    return runGroup(group.files, options);
  }
  const file = path.join(root, 'client-tests-' + randomUUID() + '.log');
  const descriptor = fs.openSync(file, 'wx+', 0o600);
  try {
    return await runGroup(group.files, { ...options, descriptor });
  } finally {
    try {
      fs.writeSync(options.descriptor, header);
      const buffer = Buffer.allocUnsafe(65536);
      let offset = 0, size;
      while ((size = fs.readSync(descriptor, buffer, 0, buffer.length, offset))) {
        fs.writeSync(options.descriptor, buffer, 0, size);
        offset += size;
      }
    } finally {
      fs.closeSync(descriptor);
      fs.rmSync(file, { force: true, maxRetries: 3 });
    }
  }
}

async function runGroup(files, { project, env, descriptor, perTestMs, deadline, spawnImpl }) {
  // Bound concurrent fixture I/O within each group as in npm test.
  const child = spawnImpl(process.execPath, ['--test', '--test-concurrency=2', '--test-reporter=tap', '--test-timeout=' + perTestMs, ...files], {
    cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', descriptor]
  });
  let tail = '', partial = '', notApplicable = 0;
  const failures = [], locations = [];
  let needsLocation = false;
  child.stdout.setEncoding('utf8');
  const capture = chunk => {
    fs.writeSync(descriptor, chunk);
    tail = (tail + chunk).slice(-32768);
    const lines = (partial + chunk).split(/\r?\n/);
    partial = lines.pop().slice(-512);
    for (const line of lines) {
      if (process.platform === 'win32' && line.endsWith(' # SKIP platform:darwin') ||
          process.platform === 'darwin' && line.endsWith(' # SKIP platform:win32')) notApplicable++;
      const failed = /^not ok \d+ - (.+)/.exec(line);
      if (failed) needsLocation = true;
      if (needsLocation) {
        const location = /^\s+location: .*[/\\]+tests[/\\]+([\w-]+\.test\.mjs):\d+:\d+/.exec(line);
        if (location) { locations.push(location[1]); needsLocation = false; }
      }
      if (failed && failures.length < 3) failures.push(failed[1].slice(0, 120));
    }
  };
  child.stdout.on('data', capture);
  const outcome = await new Promise(resolve => {
    let settled = false, timedOut = false, grace;
    const finish = value => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(grace); resolve(value); };
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (process.platform === 'win32') spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else child.kill('SIGKILL'); } catch {}
      grace = setTimeout(() => finish({ ok: false, timedOut: true }), 5000);
    }, Math.max(1, deadline - Date.now()));
    child.once('error', () => finish({ ok: false }));
    child.once('close', code => finish({ ok: !timedOut && code === 0, code, ...(timedOut ? { timedOut: true } : {}) }));
  });
  child.stdout.off('data', capture);
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const match of tail.matchAll(/^# (pass|fail|skipped|cancelled) (\d+)\s*$/gm)) counts[{ pass: 'passed', fail: 'failed', cancelled: 'failed', skipped: 'skipped' }[match[1]]] += Number(match[2]);
  if (!outcome.ok && !counts.failed) counts.failed = 1;
  // Incomplete TAP or a crashed worker requires a whole-group retry.
  const failedFiles = !outcome.timedOut && counts.failed && locations.length === counts.failed &&
    locations.every(name => files.some(file => path.basename(file) === name)) ? [...new Set(locations)] : [];
  return { ...outcome, counts, failures, failedFiles, notApplicable };
}
