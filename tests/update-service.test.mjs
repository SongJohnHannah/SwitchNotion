import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import platformModule from '../src/platform/index.cjs';
const { UpdateService } = createRequire(import.meta.url)('../src/update-service.cjs');
const { beginChecklist, saveChecklist } = createRequire(import.meta.url)('../src/update-checklist.cjs');
function fixture(t, extra = {}) {
  const parent = path.resolve('.notion-switch'), root = fs.mkdtempSync(path.join(parent, 'test-update-service-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'launcher.local.json'), JSON.stringify({ nodeExecutable: process.execPath }));
  let restarted = false; const calls = [], workers = [];
  const service = new UpdateService({ root, load: async () => ({ updateStatus: () => ({ compatible: true, available: true, previousVersion: '7.40.0', message: 'fixture' }) }), onRestart: () => { restarted = true; }, spawnImpl: (exe, args, options) => {
    calls.push({ exe, args, options });
    const child = new EventEmitter(); child.connected = true;
    child.disconnect = () => {}; child.unref = () => {};
    child.send = (value, done) => { child.response = value; done(); };
    workers.push(child);
    queueMicrotask(() => child.emit('message', { ready: true })); return child;
  }, ...extra });
  return { service, calls, workers, restarted: () => restarted };
}
test('the configuration update action launches a fixed local helper and restarts only after its ready acknowledgement', async t => {
  const f = fixture(t); const result = await f.service.request('update.apply'); assert.equal(result.ok, true);
  assert.equal(f.restarted(), true); assert.equal(f.calls[0].args[1], 'update'); assert.equal(f.calls[0].options.windowsHide, true);
  assert.equal(f.calls[0].options.cwd, f.service.projectDirectory);
  assert.equal((await f.service.request('update.apply')).ok, false);
});
test('updates reject arbitrary arguments and never restart during active AI work', async t => {
  const f = fixture(t, { isBusy: () => true });
  assert.equal((await f.service.request('update.apply')).ok, false);
  assert.equal((await f.service.request('update.rollback', { source: 'arbitrary' })).ok, false);
  assert.equal(f.calls.length, 0); assert.equal(f.restarted(), false);
});
test('web compatibility failures are visible in version status without exposing private state', async t => {
  const f = fixture(t, { getCompatibility: () => ({ unsupportedAssets: ['fixture'] }) });
  const result = await f.service.request('update.status'); assert.equal(result.ok, true);
  assert.equal(result.result.clientCompatible, false); assert.ok(result.result.message.includes('网页'));
});

test('configuration reports automatic webpage compatibility separately from desktop updates', async t => {
  const f = fixture(t, { getCompatibility: () => ({ adaptedAssets: ['a', 'b'], automaticAssets: ['b'], unsupportedAssets: [] }) });
  const result = await f.service.request('update.status');
  assert.equal(result.result.clientCompatible, true);
  assert.deepEqual(result.result.automaticCompatibility, { enabled: true, checked: 2, passed: 2, adapted: 1, blocked: 0 });
  assert.equal(f.restarted(), false, 'Checking automatic compatibility cannot restart an active app');
});
test('web script totals include failed scripts and expose the passed subset', async t => {
  const f = fixture(t, { getCompatibility: () => ({ adaptedAssets: ['a', 'b', 'c', 'd'], automaticAssets: ['d'], unsupportedAssets: ['x', 'y', 'z'] }) });
  const result = await f.service.request('update.status');
  assert.deepEqual(result.result.automaticCompatibility, { enabled: true, checked: 7, passed: 4, adapted: 1, blocked: 3 });
});

test('a relocated Mac app keeps update helpers in its payload while state lives under Application Support', async t => {
  const payload = path.resolve('.notion-switch', 'fixture-app', 'Contents', 'Resources', 'project');
  const platform = platformModule.createDesktopPlatform({ id: 'darwin', arch: 'arm64' });
  const f = fixture(t, { projectDirectory: payload, platform });
  const node = path.join(f.service.root, 'node'); fs.writeFileSync(node, 'fixture ARM64 Node');
  fs.writeFileSync(path.join(f.service.root, 'launcher.local.json'), JSON.stringify({ nodeExecutable: node }));
  assert.equal((await f.service.request('update.apply')).ok, true);
  assert.equal(f.calls[0].args[0], path.join(payload, 'scripts', 'update-helper.mjs'));
  assert.equal(f.calls[0].options.cwd, payload);
  assert.equal(f.calls[0].exe, node);
});
test('Switch Notion code updates use their own action and fixed revisions without requiring an official Notion update', async t => {
  const before = 'a'.repeat(40), after = 'b'.repeat(40);
  const f = fixture(t, { load: async () => { throw Error('official Notion update must not be required'); }, clientUpdates: {
    prepare: async () => ({ before, after, available: true }), save() {}
  } });
  assert.equal((await f.service.request('update.client')).ok, true); assert.equal(f.restarted(), false);
  assert.deepEqual(f.calls[0].args.slice(1), ['client-live', String(process.pid), before, after]);
  assert.equal(f.calls[0].options.env.NOTION_SWITCH_ROOT, f.service.root);
  f.workers[0].emit('message', { restart: true });
  assert.deepEqual(f.workers[0].response, { restart: true });
  assert.equal(f.restarted(), true);
});
test('current code, download failures, active recordings and tasks started during downloading never restart the app', async t => {
  const current = fixture(t, { clientUpdates: { prepare: async () => ({ available: false, before: 'a'.repeat(40), after: 'a'.repeat(40) }), save() {} } });
  assert.equal((await current.service.request('update.client')).ok, true); assert.equal(current.restarted(), false);
  assert.equal(current.calls[0].args[1], 'client-check');
  current.workers[0].emit('exit', 0);
  assert.equal(current.service.updating, false);
  const failed = fixture(t, { clientUpdates: { prepare: async () => { throw Error('网络未连接'); }, save() {} } });
  assert.equal((await failed.service.request('update.client')).ok, false); assert.equal(failed.restarted(), false); assert.equal(failed.service.updating, false);
  let busy = true;
  const recording = fixture(t, { isBusy: () => busy, clientUpdates: { prepare: async () => { busy = true; return { available: true }; }, save() {} } });
  assert.equal((await recording.service.request('update.client')).ok, false);
  busy = false; assert.equal((await recording.service.request('update.client')).ok, false); assert.equal(recording.calls.length, 0);
  assert.equal((await recording.service.request('update.client', { repository: 'arbitrary' })).ok, false);
});
test('current code skips successful checks and never repeats paid calls or writes without a fresh opt-in', async t => {
  const head = 'a'.repeat(40), plan = { before: head, after: head, available: false };
  const f = fixture(t, { clientUpdates: { prepare: async () => plan, save() {} } });
  const report = beginChecklist(f.service.root, plan);
  for (const row of report.rows) row.auto = ['ai', 'page'].includes(row.id) ? 'failed' : 'passed';
  report.rows[0].manual = 'failed';
  saveChecklist(f.service.root, report);
  const result = await f.service.request('update.client');
  assert.match(result.result.message, /勾选/);
  assert.match(result.result.message, /手动/);
  assert.equal(f.calls[0].args[1], 'client-check');
  f.workers[0].emit('exit', 0);
  await f.service.request('update.client', { ai: true });
  assert.deepEqual(f.calls[1].args.slice(1), ['client-check', String(process.pid), head, head, 'ai']);
});

test('current code always runs final acceleration even without outstanding failures', async t => {
  const head = 'a'.repeat(40), plan = { before: head, after: head, available: false };
  const f = fixture(t, { clientUpdates: { prepare: async () => plan, save() {} } });
  const report = beginChecklist(f.service.root, plan);
  for (const row of report.rows) row.auto = 'passed';
  saveChecklist(f.service.root, report);
  assert.match((await f.service.request('update.client')).result.message, /无需复测/);
  assert.equal(f.calls[0].args[1], 'client-check');
  f.workers[0].emit('exit', 0);
  Object.assign(report.rows[0], { auto: 'partial', unresolved: 'old failure' });
  saveChecklist(f.service.root, report);
  assert.match((await f.service.request('update.client')).result.message, /复测/);
  assert.equal(f.calls[1].args[1], 'client-check');
  assert.equal(f.restarted(), false);
});
test('already downloaded code is still connected and restarted when the running adapter is older', async t => {
  const head = 'a'.repeat(40);
  const f = fixture(t, { clientUpdates: { prepare: async () => ({ before: head, after: head, available: false }), save() {} } });
  f.service.needsClientRestart = async () => true;
  const result = await f.service.request('update.client'); assert.equal(result.ok, true);
  assert.equal(f.restarted(), false); assert.equal(f.calls[0].args[1], 'client-live');
  f.workers[0].emit('message', { restart: true });
  assert.equal(f.restarted(), true);
});

test('an active task blocks the restart after checks, and the manual checklist keeps its own result', async t => {
  const before = 'a'.repeat(40), after = 'b'.repeat(40);
  let busy = false, last = { status: 'testing', after };
  const f = fixture(t, { isBusy: () => busy, clientUpdates: {
    prepare: async () => ({ before, after, available: true }), last: () => last, save() {}
  } });
  const report = beginChecklist(f.service.root, { before, after });
  assert.equal((await f.service.request('update.client')).ok, true);
  const mark = { reportId: report.id, featureId: 'meeting', status: 'failed' };
  assert.equal((await f.service.request('update.checklist.mark', mark)).ok, false);
  busy = true;
  f.workers[0].emit('message', { restart: true });
  assert.deepEqual(f.workers[0].response, { restart: false });
  assert.equal(f.restarted(), false);
  last = { status: 'restored', after };
  f.workers[0].emit('exit', 1);
  assert.equal(f.service.updating, false);
  assert.equal((await f.service.request('update.checklist.mark', mark)).ok, false);
  last = { status: 'applied', after };
  assert.equal((await f.service.request('update.checklist.mark', mark)).ok, true);
  const saved = (await f.service.request('update.checklist')).result.report;
  assert.equal(saved.rows.find(row => row.id === 'meeting').manual, 'failed');
  assert.equal(saved.rows.find(row => row.id === 'meeting').auto, 'pending');
  assert.equal((await f.service.request('update.checklist.mark', { ...mark, reportId: 'old' })).ok, false);
});

test('an update helper started from the runtime releases that directory for the Windows swap', { skip: process.platform !== 'win32' && 'platform:win32' }, async t => {
  let worker;
  const f = fixture(t, { spawnImpl(exe, args, options) {
    // Keep the worker alive after the ready handshake, as update-helper does
    // while waiting for the desktop process to exit. Only replace its payload.
    worker = spawn(exe, ['-e', 'setInterval(() => {}, 1000); process.send({ ready: true });'], options);
    return worker;
  } });
  const runtime = path.join(f.service.root, 'runtime'), previous = path.join(f.service.root, 'runtime-previous');
  fs.mkdirSync(path.join(runtime, 'resources'), { recursive: true });
  const cwd = process.cwd(); let ready;
  try { process.chdir(path.join(runtime, 'resources')); ready = f.service.startWorker('update'); }
  finally { process.chdir(cwd); }
  try {
    await ready;
    assert.doesNotThrow(() => fs.renameSync(runtime, previous), 'the helper must not keep the runtime busy during its own update');
  } finally {
    if (worker && worker.exitCode === null) { worker.ref(); const exited = once(worker, 'exit'); worker.kill(); await exited; }
  }
});

test('one update click schedules the newer compatible local Notion even without new Git commits', async t => {
  const before = 'a'.repeat(40);
  for (const kind of ['current', 'new', 'LOCAL_CHANGES', 'FETCH_FAILED']) {
    const after = kind === 'new' ? 'b'.repeat(40) : before;
    const f = fixture(t, {
      load: async () => ({ updateStatus: () => ({ originalVersion: '7.48.10', prototypeVersion: '7.48.9', compatible: true, available: true }) }),
      clientUpdates: { async prepare() {
        if (['LOCAL_CHANGES', 'FETCH_FAILED'].includes(kind)) throw Object.assign(Error(kind), { code: kind, head: before });
        return { before, after, available: before !== after };
      }, save() {} }
    });
    const response = await f.service.request('update.client', { page: true });
    assert.equal(response.ok, true);
    assert.match(response.result.message, /7\.48\.10/);
    assert.deepEqual(f.calls[0].args.slice(1), [kind === 'new' ? 'client-live' : kind === 'current' ? 'client-check' : 'client-local',
      String(process.pid), before, after, 'page', '7.48.10']);
    assert.equal(f.restarted(), false);
    f.workers[0].emit('message', { restart: true });
    assert.equal(f.restarted(), true);
  }
});

test('same version, downgrade, held and incompatible builds do not trigger an automatic sync', async t => {
  const head = 'a'.repeat(40);
  for (const overrides of [{ originalVersion: '7.48.10' }, { originalVersion: '7.48.9' }, { held: true }, { compatible: false }]) {
    const f = fixture(t, {
      load: async () => ({ updateStatus: () => ({ originalVersion: '7.49.0', prototypeVersion: '7.48.10', compatible: true, available: true, ...overrides }) }),
      clientUpdates: { prepare: async () => ({ before: head, after: head, available: false }), save() {} }
    });
    assert.equal((await f.service.request('update.client')).ok, true);
    assert.equal(f.calls[0].args[1], 'client-check');
    assert.equal(f.restarted(), false);
  }
});

test('standalone installations can upgrade the local Notion without a Git checkout', async t => {
  const f = fixture(t, {
    load: async () => ({ updateStatus: () => ({ originalVersion: '7.48.0', prototypeVersion: '7.47.0', compatible: true, available: true }) }),
    clientUpdates: { status: async () => ({ supported: false }), prepare: async () => { throw Error('no git'); }, save() {} }
  });
  assert.equal((await f.service.request('update.status')).result.client.upgradeVersion, '7.48.0');
  assert.equal((await f.service.request('update.client')).ok, true);
  assert.equal(f.calls[0].args[1], 'update');
  assert.equal(f.restarted(), true);
});
