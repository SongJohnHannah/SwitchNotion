import { runProjectTests } from '../scripts/client-tests.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { selectEdit, repairUpdate, testGroups } from '../scripts/update-repair.mjs';
import { updateMeter } from '../scripts/update-cost.mjs';
import { repairScope } from '../scripts/repair-scope.mjs';
import { candidates, replacement, decodeEdits, prepareEdits, repairChoices } from '../scripts/repair-candidates.mjs';
import { applyClientUpdate } from '../scripts/client-update-helper.mjs';
import { measureSpeed, finalizeStartup } from '../scripts/update-validation.mjs';
import checklist from '../src/update-checklist.cjs';
import clients from '../src/client-update.cjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-mend-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'state'), project = path.join(dir, 'repo');
  fs.mkdirSync(root); fs.mkdirSync(project);
  fs.writeFileSync(path.join(root, 'provider.local.json'), JSON.stringify({ mode: 'deepseek', model: 'deepseek-v4-pro',
    thinking: 'disabled', reasoningEffort: 'max', keySource: 'local', apiKeyFile: 'deepseek-api-key.txt' }));
  fs.writeFileSync(path.join(root, 'deepseek-api-key.txt'), 'fixture-only-key');
  const plan = { before: 'a'.repeat(40), after: 'a'.repeat(40) };
  return { root, project, plan, report: checklist.beginChecklist(root, plan), meter: updateMeter() };
}

test('repair uses the configuration center only and fixes Flash standard thinking regardless of chat settings', async t => {
  const f = fixture(t), choices = candidates('src/widget.cjs', 'const label = item.title;');
  const options = { ...f, choices, groups: ['editor'], fetchImpl: async (url, request) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(request.redirect, 'error');
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'deepseek-flash');
    assert.equal(body.thinking.type, 'enabled');
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(request.headers.authorization, 'Bearer fixture-only-key');
    assert.ok(!request.body.includes('fixture-only-key'));
    return { ok: true, json: async () => ({ usage: { prompt_tokens: 200, completion_tokens: 12, prompt_cache_hit_tokens: 100 },
      choices: [{ message: { content: JSON.stringify({ id: 0, value: '?.' }) } }] }) };
  } };
  assert.equal((await selectEdit(options)).plans[0][0].text, '?.');
  assert.match(f.meter.summary(), /212 tokens.*0\.000150/);
  fs.unlinkSync(path.join(f.root, 'deepseek-api-key.txt'));
  assert.match((await selectEdit({ ...options, fetchImpl: assert.fail })).message, /配置中心/);
  assert.equal(candidates('src/login.cjs', 'return x.title;').length, 0);
  assert.equal(candidates('src/widget.cjs', 'const x = y.title; // Authorization').length, 0);
  assert.throws(() => replacement(choices[0], 'evil()'));
  assert.throws(() => replacement(candidates('src/widget.cjs', 'el.closest(".row");')[0], '.row, *'));
});

test('repair uses a detached tree and pushes only the verified forward fix, keeping the new feature', async t => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: f.project, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('remote', 'add', 'origin', 'https://github.com/SongJohnHannah/SwitchNotion.git');
  for (const dir of ['src', 'scripts', 'tests']) fs.mkdirSync(path.join(f.project, dir));
  fs.writeFileSync(path.join(f.project, '.gitignore'), '.notion-switch/\n');
  fs.writeFileSync(path.join(f.project, 'src/widget.cjs'), 'exports.newFeature = item => { return item.title; };\n');
  fs.writeFileSync(path.join(f.project, 'scripts/labels.mjs'), 'export const label = value => value.trim();\n');
  fs.writeFileSync(path.join(f.project, 'src/bridge.mjs'), "export { label } from '../scripts/labels.mjs';\n");
  fs.writeFileSync(path.join(f.project, 'tests/widget.test.mjs'), "import test from 'node:test'; import widget from '../src/widget.cjs'; import { label } from '../src/bridge.mjs'; test('title', () => widget.newFeature(null)); test('text', () => label(null));\n");
  fs.writeFileSync(path.join(f.project, 'tests/provider-view.test.mjs'), "import test from 'node:test'; import { label } from '../src/bridge.mjs'; test('ordinary', () => label('kept'));\n");
  git('add', '.'); git('commit', '-qm', 'new feature');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', head);
  f.plan.after = head;
  const client = new clients.ClientUpdate({ root: f.root, projectDirectory: f.project });
  const run = client.run;
  let push;
  client.run = async args => {
    if (args[0] === 'ls-remote') return head + '\trefs/heads/main';
    if (args[0] === 'push') { push = args; return ''; }
    assert.ok(!args.includes('fetch'));
    return run(args);
  };
  const row = f.report.rows.find(item => item.id === 'other');
  row.auto = 'failed';
  let calls = 0;
  const select = async ({ choices, reasons }) => {
    assert.ok(reasons.includes('TypeError'));
    calls++;
    const edits = choices.map((choice, id) => ({ id, value: choice.values[0] }));
    assert.equal(edits.length, 2);
    return { plans: [decodeEdits(edits[0], choices), decodeEdits({ edits }, choices)] };
  };
  // No usable answer: the next click reuses a digest without paying again.
  await repairUpdate({ ...f, client, select: async () => ({ plans: [] }) });
  const retried = checklist.beginChecklist(f.root, f.plan);
  retried.rows.find(item => item.id === 'other').auto = 'failed';
  const cached = await repairUpdate({ ...f, client, report: retried, select: assert.fail });
  assert.match(cached.message, /未重复调用/);
  // Fresh analysis session: locally test two alternatives from a single call.
  f.report.repairHistory = [];
  const result = await repairUpdate({ ...f, client, select });
  assert.equal(calls, 1);
  assert.equal(result.sha?.length, 40, result.message);
  assert.deepEqual(push, ['push', 'https://github.com/SongJohnHannah/SwitchNotion.git', result.sha + ':refs/heads/main']);
  assert.equal(git('rev-parse', 'HEAD'), result.sha);
  assert.equal(git('diff', '--name-only', head, result.sha), 'scripts/labels.mjs\nsrc/widget.cjs');
  assert.equal(f.report.rows.find(item => item.id === 'chat').auto, 'passed');
  assert.match(git('show', 'HEAD:src/widget.cjs'), /newFeature.*item\?\.title/);
  assert.equal(row.auto, 'passed');
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
});

test('a repeated full update skips verified groups, retries failures and finishes with acceleration', async t => {
  const { project, root, plan, report } = fixture(t);
  for (const row of report.rows) row.auto = 'passed';
  report.fullRun = true;
  report.rows.find(row => row.id === 'editor').auto = 'failed';
  report.rows.find(row => row.id === 'chat').auto = 'running';
  checklist.saveChecklist(root, report);
  const events = [], client = { inspect: async () => ({ head: plan.after }), apply: async () => {},
    save(state, text) { if (state !== 'applied') assert.doesNotMatch(text, /¥/); else assert.match(text, /¥/); } };
  assert.equal(await applyClientUpdate({ project, root, client, plan, runTests: async ({ groupIds, onGroup }) => {
    assert.deepEqual([...groupIds].sort(), ['chat', 'editor']);
    for (const id of groupIds) onGroup(id, { auto: 'passed' });
    return { ok: true };
  }, start: async () => events.push('start'), validate: async () => events.push('validate'),
  finalize: async () => events.push('speed') }), true);
  assert.deepEqual(events, ['start', 'validate', 'speed']);
});

test('pack prewarm follows popup checks on Windows and Mac, slow launches require two distinct samples', async t => {
  for (const platform of ['win32', 'darwin']) {
    const { root, report } = fixture(t);
    const adapterHash = 'd'.repeat(64), packed = Buffer.from('pack');
    const dir = platform === 'darwin' ? path.join(root, 'adapters', adapterHash) : path.join(root, 'runtime/resources/notion-switch');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'startup.cjs.gz'), packed);
    fs.writeFileSync(path.join(root, 'prepared.json'), JSON.stringify({ platform, adapterHash,
      startupPackHash: createHash('sha256').update(packed).digest('hex') }));
    checklist.saveChecklist(root, report);
    const live = { pid: 1, compatibility: { unsupportedAssets: [] }, launchTiming: { fromLauncher: true, windowMs: 1800, pageMs: 9000, contentMs: 10100 } };
    await finalizeStartup({ root, report }, async flag => flag ? { pid: 1, state: 'ready' } : live);
    assert.equal(report.rows.at(-1).id, 'speed');
    assert.match(report.rows.at(-1).detail, /压缩包已校验/);
    assert.equal(measureSpeed(report, live).auto, 'partial');
    assert.equal(measureSpeed(report, { ...live, pid: 2 }).auto, 'failed');
    assert.equal(report.rows.find(row => row.id === 'selection-popup').auto, 'passed');
  }
});

test('a second run skips the passing file in the same group and resets the retry list', async t => {
  const { project, root } = fixture(t);
  const tests = path.join(project, 'tests');
  fs.mkdirSync(tests);
  const bad = path.join(tests, 'widget-broken.test.mjs');
  fs.writeFileSync(bad, "import test from 'node:test'; test('failure', () => { throw Error('sample'); });");
  fs.writeFileSync(path.join(tests, 'widget-ok.test.mjs'), "import test from 'node:test'; test('passing', () => {});");
  let state;
  const options = { project, root, groupIds: new Set(['other']), onGroup: (_, result) => { state = result; } };
  assert.equal((await runProjectTests(options)).ok, false);
  assert.deepEqual(state.failedFiles, ['widget-broken.test.mjs']);
  fs.writeFileSync(bad, "import test from 'node:test'; test('fixed', () => {});");
  assert.equal((await runProjectTests({ ...options, retryFiles: new Map([['other', state.failedFiles]]) })).ok, true);
  assert.equal(state.passed, 1);
  assert.deepEqual(state.failedFiles, []);
});

test('startup failure retries a verified repair while preserving new code and never exposing costs during failure', async t => {
  const { project, root, plan } = fixture(t);
  let head = plan.after, starts = 0;
  const client = { inspect: async () => ({ head }), apply: async () => {}, restore: assert.fail,
    save(status, message) { if (status !== 'applied') assert.doesNotMatch(message, /¥/); } };
  const ok = await applyClientUpdate({ project, root, plan, client, runTests: async () => ({ ok: true }),
    start: async () => { if (!starts++) throw Error('startup'); },
    repair: async ({ phase }) => { assert.equal(phase, 'startup'); head = 'b'.repeat(40); return { sha: head }; } });
  assert.equal(ok, true);
  assert.equal(starts, 2);
});

test('only bounded operations on business logic may be combined, with no omitted tests or privileged scripts', t => {
  const { project } = fixture(t);
  const files = {
    'scripts/format.mjs': 'export const rows = items => items.map(x => x);',
    'src/list.js': 'const size = count || 3;',
    'integrations/view.cjs': 'const text = label.trim();',
    'ui.js': 'const title = item.title;',
    'src/login.cjs': 'const name = user.name;',
    'scripts/update-helper.mjs': 'const name = user.name;',
    'tests/example.test.mjs': "import '../scripts/format.mjs';",
    'tests/helper.js': 'const name = user.name;'
  };
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), source);
  }
  const scope = repairScope(project, Object.keys(files));
  const choices = repairChoices(scope.inputs, new Map(Object.keys(files).map(file => [file, []])));
  assert.equal(choices.length, 4);
  const edits = choices.map(({ values }, id) => ({ id, value: values[0] }));
  const prepared = prepareEdits(project, decodeEdits({ edits: edits.slice(0, 3) }, choices));
  assert.equal(prepared.size, 3);
  assert.ok(prepared.get('src/list.js').patched.includes('count ?? 3'));
  assert.ok(prepared.get('scripts/format.mjs').patched.includes('items ?? []'));
  assert.throws(() => decodeEdits({ edits }, choices), /Too many files/);
  assert.throws(() => decodeEdits({ edits: [edits[0], edits[0]] }, choices), /Overlapping/);
  assert.throws(() => decodeEdits({ edits: Array(7).fill(edits[0]) }, choices), /count/);
  assert.throws(() => decodeEdits({ edits: [{ id: 0, value: 'eval()' }] }, choices), /Invalid/);
});

test('all three update failure phases select related checks without promoting manual or partial results', t => {
  const { report, project } = fixture(t);
  fs.mkdirSync(path.join(project, 'tests'));
  const fail = id => { report.rows.find(row => row.id === id).auto = 'failed'; };
  fail('chat');
  assert.deepEqual([...testGroups(project, report, 'tests')], ['chat']);
  assert.deepEqual([...testGroups(project, report, 'startup')], ['desktop', 'updates']);
  report.rows.find(row => row.id === 'chat').auto = 'passed';
  report.rows.find(row => row.id === 'speed').auto = 'partial';
  report.rows.find(row => row.id === 'meeting').manual = 'failed';
  assert.equal(testGroups(project, report, 'diagnostics').size, 0);
  for (const id of ['selection-popup', 'web', 'recording', 'speed']) fail(id);
  assert.deepEqual(testGroups(project, report, 'diagnostics'), new Set(['network', 'editor', 'other', 'meeting', 'desktop', 'updates']));
});

test('same-version button merges failed reruns and automatic checks into one repair request', async t => {
  const { project, root, plan, report } = fixture(t);
  for (const row of report.rows) row.auto = ['web', 'chat'].includes(row.id) ? 'failed' : 'passed';
  checklist.saveChecklist(root, report);
  const calls = [];
  const ok = await applyClientUpdate({ project, root, plan, checkOnly: true, client: {
    inspect: async () => ({ head: plan.after }), save(status, message) { assert.doesNotMatch(message, /¥/); }
  }, runTests: async ({ onGroup }) => { onGroup('chat', { auto: 'failed' }); return { ok: false }; },
  validate: async () => calls.push('web'), finalize: async () => calls.push('speed'),
  repair: async ({ report, phase }) => {
    assert.deepEqual(testGroups(project, report, phase), new Set(['chat', 'network']));
    calls.push('repair');
    return { message: 'no change' };
  } });
  assert.ok(ok);
  assert.deepEqual(calls, ['web', 'speed', 'repair']);
});

test('a single click only sends a shared snippet once and rejects duplicate plans', async t => {
  const f = fixture(t), choices = candidates('src/list.cjs', 'const a = first.title, b = second.title;');
  const result = await selectEdit({ ...f, choices, groups: ['chat'], fetchImpl: async (_, req) => {
    const data = JSON.parse(JSON.parse(req.body).messages[1].content);
    assert.equal(data.snippets.length, 1);
    assert.equal(data.choices.length, 2);
    const plan = { edits: [{ id: 0, value: '?.' }, { id: 1, value: '?.' }] };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ plans: [plan, plan] }) } }] }) };
  } });
  assert.equal(result.plans.length, 1);
  assert.equal(result.plans[0].length, 2);
});
