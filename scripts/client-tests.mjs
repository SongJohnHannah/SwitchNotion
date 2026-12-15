import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import checklist from '../src/update-checklist.cjs';

export function testFiles(project) {
  const directory = path.join(project, 'tests');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith('.test.mjs')).sort().map(name => path.join('tests', name));
}

export async function runProjectTests({ project, root, timeoutMs = 720000, perTestMs = 120000, spawnImpl = spawn, onGroup } = {}) {
  const files = testFiles(project);
  if (!files.length) return { ok: false, missing: true };
  fs.mkdirSync(root, { recursive: true });
  const log = path.join(root, 'client-update-tests.log');
  const descriptor = fs.openSync(log, 'w', 0o600);
  const env = { ...process.env };
  // The updater worker carries launch flags that must not steer the test run.
  for (const key of Object.keys(env)) if (key.startsWith('NOTION_SWITCH_')) delete env[key];
  // Nested test runs inherit the parent runner's child context and would exit early.
  delete env.NODE_TEST_CONTEXT;
  env.NODE_NO_WARNINGS = '1';
  const deadline = Date.now() + timeoutMs;
  const groups = onGroup ? checklist.testGroups(files) : [{ id: 'all', name: 'All tests', files }];
  let ok = true, lastCode = 0;
  try {
    for (const group of groups) {
      if (!group.files.length) { onGroup?.(group.id, { auto: 'skipped' }); continue; }
      if (Date.now() >= deadline) return { ok: false, timedOut: true, log };
      fs.writeSync(descriptor, `\n--- ${group.name} ---\n`);
      onGroup?.(group.id, { auto: 'running' });
      const outcome = await runGroup(group.files, { project, env, descriptor, perTestMs, deadline, spawnImpl });
      const { passed, failed, skipped } = outcome.counts;
      const auto = outcome.ok ? passed ? skipped ? 'partial' : 'passed' : 'skipped' : 'failed';
      onGroup?.(group.id, { auto, passed, failed, skipped, timedOut: !!outcome.timedOut });
      if (outcome.timedOut) return { ok: false, timedOut: true, log };
      if (!outcome.ok) { ok = false; lastCode = outcome.code; }
    }
    return { ok, code: lastCode, log };
  } finally { fs.closeSync(descriptor); }
}

async function runGroup(files, { project, env, descriptor, perTestMs, deadline, spawnImpl }) {
  // Bound concurrent fixture I/O within each group as in npm test.
  const child = spawnImpl(process.execPath, ['--test', '--test-concurrency=2', '--test-reporter=tap', '--test-timeout=' + perTestMs, ...files], {
    cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', descriptor]
  });
  let tail = '';
  const capture = chunk => { fs.writeSync(descriptor, chunk); tail = (tail + chunk).slice(-32768); };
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
  for (const match of tail.matchAll(/^# (pass|fail|skipped) (\d+)\s*$/gm)) counts[{ pass: 'passed', fail: 'failed', skipped: 'skipped' }[match[1]]] = Number(match[2]);
  return { ...outcome, counts };
}
