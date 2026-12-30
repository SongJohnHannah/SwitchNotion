import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import checklist from '../src/update-checklist.cjs';
import { UpdateService } from '../src/update-service.cjs';
import { applyClientUpdate } from '../scripts/client-update-helper.mjs';
import { waitForRuntime } from '../scripts/runtime-health.mjs';
import { waitForRenderer, probeRenderer, probeSelection, recordingResult, validateRendererChecks, validateUpdate } from '../scripts/update-validation.mjs';

test('recording requires positive proof from the same running process even with all three assets', async () => {
  const state = { pid: 123, compatibility: { unsupportedAssets: [] },
    speech: { native: { enabled: true, transportReady: true, lifecycleReady: true, drainTransportReady: true } } };
  let calls = 0;
  const live = await waitForRenderer(() => probeRenderer(async probe => probe ?
    { pid: ++calls === 1 ? 999 : 123, ready: true } : state), async () => {});
  assert.equal(calls, 2);
  assert.equal(live.rendererVerified, true);
  assert.match(recordingResult(live), /未采集音频/);
  const rejected = await probeRenderer(async probe => { if (probe) throw Error('unavailable'); return state; });
  assert.equal(rejected.rendererVerified, false);
  assert.equal(recordingResult(rejected).auto, 'failed');
  const blocked = await probeRenderer(async () => ({ ...state, compatibility: { unsupportedAssets: ['bad.js'] } }));
  assert.equal(blocked.rendererVerified, false);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'update-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const head = 'a'.repeat(40);
  return { root, plan: { before: head, after: head } };
}

test('retry scope keeps unconfirmed failures but ignores skips, pending rows and old external permissions', t => {
  const { root, plan } = fixture(t);
  const report = checklist.beginChecklist(root, plan);
  const row = id => report.rows.find(item => item.id === id);
  row('chat').auto = 'partial';
  row('meeting').auto = 'skipped';
  row('python').auto = 'waiting';
  row('recording').auto = 'failed';
  checklist.recordResult(row('recording'), { auto: 'running' });
  checklist.recordResult(row('recording'), { auto: 'skipped' });
  row('ai').auto = 'failed';
  row('page').manual = 'failed';
  row('files').auto = 'failed';
  const retry = checklist.retryPlan(report, 'page');
  assert.deepEqual(retry.groups, new Set(['files']));
  assert.deepEqual(retry.checks, new Set(['page', 'recording']));
  assert.equal(retry.count, 3);
  assert.equal(checklist.retryPlan(null).count, 0);
  assert.deepEqual(checklist.retryPlan(null, 'both').checks, new Set(['ai', 'page']));
});

test('current version runs only the failed test group and preserves other results and the previous log', async t => {
  const { root, plan } = fixture(t);
  const report = checklist.beginChecklist(root, plan);
  const chat = report.rows.find(row => row.id === 'chat');
  checklist.recordResult(chat, { auto: 'failed', failed: 1 });
  Object.assign(report.rows[0], { auto: 'passed', manual: 'passed', passed: 42 });
  checklist.saveChecklist(root, report);
  const log = path.join(root, 'client-update-tests.log');
  fs.writeFileSync(log, 'previous log\n');
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'tests/provider.test.mjs'), "import test from 'node:test'; test('retry chat', () => {});");
  fs.writeFileSync(path.join(root, 'tests/meeting-summary.test.mjs'), "throw Error('wrong group')");
  const client = { inspect: async () => ({ head: plan.after }), save() {} };
  const run = () => applyClientUpdate({ project: root, root, plan, client, checkOnly: true,
    validate: () => assert.fail('No device checks requested') });
  assert.equal(await run(), true);
  const saved = checklist.readChecklist(root);
  assert.deepEqual(saved.rows.filter(row => row.id !== 'chat'), report.rows.filter(row => row.id !== 'chat'));
  assert.equal(saved.rows.find(row => row.id === 'chat').auto, 'passed');
  const output = fs.readFileSync(log, 'utf8');
  assert.match(output, /previous log[\s\S]+retry chat/);
  assert.doesNotMatch(output, /wrong group/);
  assert.equal(await run(), true);
  assert.equal(fs.readFileSync(log, 'utf8'), output);
});

test('current version retries only the failed live diagnostic without Node tests or unrelated probes', async t => {
  const { root, plan } = fixture(t);
  const report = checklist.beginChecklist(root, plan);
  const row = report.rows.find(row => row.id === 'selection-popup');
  checklist.recordResult(row, { auto: 'failed' });
  row.manual = 'failed';
  checklist.saveChecklist(root, report);
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ pid: 123, token: 'a'.repeat(64), port: 3210 }));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(new URL(url).pathname);
    return Response.json({ pid: 123, appReady: true, state: 'ready', compatibility: { unsupportedAssets: [] } });
  });
  const client = { inspect: async () => ({ head: plan.after }), save() {} };
  assert.ok(await applyClientUpdate({ project: root, root, plan, client, checkOnly: true,
    runTests: () => assert.fail('no full run'), validate: validateUpdate }));
  assert.deepEqual(calls, ['/status', '/selection/check', '/status']);
  const saved = checklist.readChecklist(root);
  assert.deepEqual(saved.rows.filter(r => r.id !== row.id), report.rows.filter(r => r.id !== row.id));
  const retry = saved.rows.find(r => r.id === row.id);
  assert.equal(retry.auto, 'passed');
  assert.equal(retry.manual, 'failed');
  assert.equal(retry.unresolved, undefined);
});

test('failed auto and manual checks survive retries, skips, partial results and version changes independently', t => {
  const { root, plan } = fixture(t);
  const first = checklist.beginChecklist(root, plan);
  const row = first.rows.find(item => item.id === 'meeting');
  checklist.recordResult(row, { auto: 'failed', detail: 'stop' });
  checklist.saveChecklist(root, first);
  const mark = { reportId: first.id, featureId: row.id, status: 'failed' };
  const last = { status: 'checked', after: plan.after };
  checklist.markChecklist(root, mark, last);
  assert.throws(() => checklist.markChecklist(root, { ...mark, status: 'pending' }, last));
  const next = checklist.beginChecklist(root, { after: 'b'.repeat(40) });
  const retry = next.rows.find(item => item.id === row.id);
  for (const auto of ['running', 'waiting', 'skipped', 'partial']) {
    checklist.recordResult(retry, { auto });
    assert.equal(retry.unresolved, 'stop');
  }
  checklist.recordResult(retry, { auto: 'passed' });
  assert.equal(retry.unresolved, undefined);
  assert.equal(retry.manual, 'failed');
  checklist.saveChecklist(root, next);
  const result = checklist.markChecklist(root, { ...mark, reportId: next.id, status: 'passed' }, { ...last, after: next.target });
  assert.equal(result.rows.find(item => item.id === row.id).manual, 'passed');
});

test('dirty code only starts checks and forwards explicitly chosen live probes', async t => {
  const { root, plan } = fixture(t);
  const calls = [];
  const service = new UpdateService({ root, clientUpdates: {
    async prepare() { throw Object.assign(Error('dirty'), { code: 'LOCAL_CHANGES', head: plan.after }); }, save() {}
  }, onRestart: () => assert.fail('no restart') });
  service.startWorker = async (...args) => calls.push(args);
  assert.equal((await service.request('update.client', { page: 'yes' })).ok, false);
  assert.equal((await service.request('update.client', { page: true, ai: false })).ok, true);
  assert.deepEqual(calls, [['client-local', [plan.before, plan.after, 'page']]]);
});

test('local verification runs diagnostics even after failed tests and never applies or restores code', async t => {
  const { root, plan } = fixture(t);
  const client = { inspect: async () => ({ head: plan.after }), save(state) { this.state = state; } };
  const ok = await applyClientUpdate({ project: root, root, plan, client, checkOnly: true, local: true,
    start: () => assert.fail('no restart'),
    runTests: async ({ onGroup }) => { onGroup('chat', { auto: 'failed' }); return { ok: false }; },
    validate: async ({ report, external }) => {
      assert.equal(external, undefined);
      assert.ok(report.rows.find(row => row.id === 'chat').unresolved);
      assert.equal(client.state, 'testing');
    }
  });
  assert.ok(ok);
  assert.equal(client.state, 'checked');
  const report = checklist.readChecklist(root);
  report.rows.push({ id: 'gpu', auto: 'waiting' });
  assert.ok(checklist.retryPlan(report).checks.has('gpu'));
  report.rows.pop();
  assert.deepEqual(checklist.readChecklist(root), report);
});

test('renderer checks wait for the real recorder, reject blocked assets immediately and stop waiting on a missing role', async () => {
  let attempts = 0;
  const state = { compatibility: { unsupportedAssets: [] }, speech: { native: {
    enabled: true, transportReady: true, lifecycleReady: false, drainTransportReady: true
  } } };
  const live = await waitForRenderer(() => state, () => { state.speech.native.lifecycleReady = ++attempts === 3; });
  assert.equal(attempts, 3);
  assert.ok(live.speech.native.lifecycleReady);
  state.speech.native.lifecycleReady = false;
  state.compatibility.unsupportedAssets.push('new.js');
  await waitForRenderer(() => state, () => assert.fail('blocked asset must be reported'));
  state.compatibility.unsupportedAssets = [];
  const incomplete = await waitForRenderer(() => state, () => attempts++);
  assert.equal(incomplete.speech.native.lifecycleReady, false);
  assert.equal(recordingResult({ ...incomplete, rendererVerified: true }).auto, 'failed');
  assert.equal(attempts, 21);
});

test('late Windows workspace creation retries after the early windowless period', async t => {
  const { root } = fixture(t);
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ pid: 456, port: 12345, token: 'fixture' }));
  let elapsed = 0, attempts = 0;
  t.mock.method(Date, 'now', () => elapsed);
  const ready = await waitForRuntime({ root, pid: 456, timeoutMs: 60000, requireVisibleWindow: true,
    alive: () => true, delay: async ms => { elapsed += ms; },
    fetchImpl: async (_url, init) => {
      if (init.method === 'POST') { attempts++; return Response.json({ opened: attempts > 3 }); }
      return Response.json({ pid: 456, appReady: true, windows: attempts > 3 ? [{ visible: true }] : [] });
    } });
  assert.equal(ready, true);
  assert.equal(attempts, 4);
});

test('runtime diagnostics after a successful update do not cause a Git rollback', async t => {
  const { root, plan } = fixture(t);
  const events = [];
  const client = { apply: async () => events.push('applied'), inspect: async () => ({ head: plan.after }),
    restore: async () => events.push('restore'), save() {} };
  await applyClientUpdate({ project: root, root, plan, client, start: async () => events.push('start'),
    runTests: async () => ({ ok: true }), validate: async () => { events.push('verify'); throw Error('offline'); } });
  assert.deepEqual(events, ['applied', 'start', 'verify']);
});

test('targeted renderer checks update only selection and recording and retain manual failures', async t => {
  const { root, plan } = fixture(t);
  const report = checklist.beginChecklist(root, plan);
  const selection = report.rows.find(row => row.id === 'selection-popup');
  const recording = report.rows.find(row => row.id === 'recording');
  const other = report.rows.filter(row => row !== selection && row !== recording);
  const original = structuredClone(other);
  for (const row of [selection, recording]) checklist.recordResult(row, { auto: 'failed' });
  selection.manual = 'failed';
  const live = { pid: 123, compatibility: { unsupportedAssets: [] }, speech: { native: {
    enabled: true, transportReady: true, lifecycleReady: true, drainTransportReady: true
  } } };
  const overlap = [];
  await validateRendererChecks({ root, report }, async flag => {
    if (!flag) return live;
    overlap.push(selection.auto === 'running' && recording.auto === 'running');
    return { pid: live.pid, ...(flag === 'selection' ? { state: 'ready' } : { ready: true }) };
  });
  assert.ok(overlap.some(Boolean));
  assert.equal(selection.manual, 'failed');
  for (const row of [selection, recording]) {
    assert.equal(row.auto, 'passed');
    assert.equal(row.unresolved, undefined);
  }
  assert.deepEqual(checklist.readChecklist(root).rows.filter(row => ![selection.id, recording.id].includes(row.id)), original);
});

test('selection waits for a cold workspace and still requires the popup to become ready', async () => {
  const state = { pid: 123, compatibility: { unsupportedAssets: [] } };
  let elapsed = 0;
  const result = await probeSelection(async flag => flag === 'selection'
    ? { pid: state.pid, state: elapsed < 34000 ? 'unavailable' : 'ready' } : state,
    async ms => { elapsed += ms; });
  assert.match(result, /输入框/);
  assert.ok(elapsed >= 34000 && elapsed <= 90000);
});

test('selection and speech require independent live proof, including when speech is off', async t => {
  const { root, plan } = fixture(t);
  const row = checklist.beginChecklist(root, plan).rows.find(item => item.id === 'selection-popup');
  assert.ok(row.scenario);
  const state = { pid: 123, compatibility: { unsupportedAssets: [], adaptedAssets: ['AgentServiceWriterPopup-aaf40fa86d206e3b.js'] },
    speech: { native: { enabled: false } } };
  const probe = (result, pid = 123) => probeSelection(async flag => flag === 'selection' ? { state: result, pid } : state, async () => {});
  for (const value of ['menu', 'loader', 'popup', 'unavailable', true]) assert.equal((await probe(value)).auto, 'failed');
  assert.equal((await probe('ready', 456)).auto, 'failed');
  assert.match(await probe('ready'), /输入框/);
  state.compatibility.unsupportedAssets.push('AgentServiceWriterPopup-0123456789abcdef.js');
  assert.equal((await probe('ready')).auto, 'failed');
  state.speech.native.enabled = true;
  assert.equal((await probeRenderer(async flag => flag ? { pid: 123, ready: true } : state)).rendererVerified, true);
});

test('update checklist only schedules device diagnostics supported by the running OS', t => {
  const { root, plan } = fixture(t);
  const { platform, rows } = checklist.beginChecklist(root, plan);
  assert.equal(platform, process.platform);
  for (const id of ['gpu', 'electron']) assert.equal(rows.some(row => row.id === id), platform === 'win32');
  for (const id of ['cpu', 'browser', 'python', 'selection-popup', 'recording']) assert.ok(rows.some(row => row.id === id));
  assert.equal(rows.find(row => row.id === 'environment').name, platform === 'win32' ? 'Windows 环境' : 'Mac 环境');
});

test('runtime upgrade with unchanged Git starts once, verifies the prepared version and retains the checklist', async t => {
  const { root, plan } = fixture(t);
  const events = [], target = '7.48.0';
  const client = { inspect: async () => ({ head: plan.after }), save(status, message) { Object.assign(this, { status, message }); } };
  const ok = await applyClientUpdate({ project: root, root, plan, client, target, checkOnly: true, local: true,
    runTests: async () => { events.push('tested'); return { ok: true }; },
    beforeRestart: async () => events.push('ready'),
    start: async (checking, version) => {
      events.push([checking, version]);
      fs.writeFileSync(path.join(root, 'prepared.json'), JSON.stringify({ version, pendingValidation: false }));
    },
    validate: async () => events.push('verified')
  });
  assert.ok(ok);
  assert.deepEqual(events, ['tested', 'ready', [true, target], 'verified']);
  assert.equal(client.status, 'applied');
  assert.match(client.message, /7\.48\.0/);
});

test('failed tests prevent a runtime sync and a failed launch never retries with the rejected version', async t => {
  const { root, plan } = fixture(t);
  const launches = [], client = { inspect: async () => ({ head: plan.after }), save(status) { this.status = status; } };
  for (const ok of [false, true]) {
    const result = await applyClientUpdate({ project: root, root, plan, client, target: '7.48.0', checkOnly: true,
      runTests: async () => ({ ok }), parentStillRunning: () => !ok,
      start: async (checking, version) => {
        launches.push([checking, version]);
        fs.writeFileSync(path.join(root, 'prepared.json'), JSON.stringify({ version: '7.47.0', pendingValidation: false }));
      }
    });
    assert.equal(result, false);
    assert.equal(client.status, 'blocked');
    assert.deepEqual(launches, ok ? [[true, '7.48.0'], [false, undefined]] : []);
  }
});

test('the actual launcher environment enables explicit Notion sync for local and combined updates only', async t => {
  for (const checkOnly of [true, false]) {
    const { root, plan } = fixture(t);
    if (!checkOnly) plan.after = 'b'.repeat(40);
    const client = { async apply() {}, async inspect() { return { head: plan.after }; }, save() {} };
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts/start-desktop.mjs'), `
      import fs from 'node:fs';
      import assert from 'node:assert/strict';
      assert.equal(process.env.NOTION_SWITCH_SYNC_ORIGINAL, '1');
      assert.equal(process.env.NOTION_SWITCH_FORCE_UPDATE, '0');
      assert.equal(process.env.NOTION_SWITCH_CLIENT_UPDATE, '1');
      fs.writeFileSync('prepared.json', JSON.stringify({ version: '7.48.0', pendingValidation: false }));
    `);
    assert.equal(await applyClientUpdate({ project: root, root, plan, client, checkOnly, target: '7.48.0',
      runTests: async () => ({ ok: true }) }), true);
  }
});
