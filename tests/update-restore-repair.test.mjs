import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { restoreChoices, restoreContext } from '../scripts/restore-repair.mjs';
import { repairUpdate, selectEdit } from '../scripts/update-repair.mjs';
import { measureSpeed } from '../scripts/update-validation.mjs';
import { updateMeter } from '../scripts/update-cost.mjs';
import checklist from '../src/update-checklist.cjs';
import { ClientUpdate } from '../src/client-update.cjs';

test('restore experience is scoped to failed restore checks and independent slow launches', () => {
  const report = { rows: [{ id: 'speed', auto: 'failed' }] };
  const sample = { pid: 10, launchTiming: { fromLauncher: true, windowMs: 3982, pageMs: 56369, contentMs: 57000 } };
  const baseline = { failures: ['other'], states: new Map([['other', { failedFiles: ['unrelated.test.mjs'] }]]) };
  measureSpeed(report, sample);
  measureSpeed(report, sample);
  assert.equal(restoreContext(report, baseline, 'diagnostics'), undefined);
  measureSpeed(report, { ...sample, pid: 11 });
  report.speedSample.private = 'private workspace';
  const context = restoreContext(report, baseline, 'diagnostics');
  assert.deepEqual(context.symptoms, ['page']);
  assert.equal(context.repeatedSlow, true);
  assert.doesNotMatch(JSON.stringify(context), /private workspace|pid/);
  assert.equal(restoreContext(report, baseline, 'quota'), undefined);
  assert.equal(restoreContext(report, baseline, 'tests'), undefined);
  baseline.states.get('other').failedFiles = ['restore-budget.test.mjs'];
  assert.equal(restoreContext(report, baseline, 'tests').revision, '9004217');
  const site = 'const remaining = 0 - (now() - initial);';
  const choices = (source, log) => restoreChoices(new Map([['src/launch-timing.cjs', source]]), log);
  const failure = 'not ok 1 - restore budget - hidden search';
  assert.equal(choices(site, failure).length, 1);
  assert.deepEqual(choices(site, 'ok 1 - restore budget - hidden search'), []);
  assert.deepEqual(choices(site + site, failure), []);
  assert.deepEqual(choices(site, 'not ok 1 - restore budget - cache wait'), []);
});

test('restore repair accepts another spelling of the same Windows root but rejects a nested project', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-RootCase-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = fs.realpathSync.native(dir), child = path.join(root, 'child');
  fs.mkdirSync(child);
  const alternate = process.platform === 'win32' && fs.existsSync(root.toUpperCase()) ? root.toUpperCase() : dir;
  const run = async args => ({
    'rev-parse --show-toplevel': root,
    'remote get-url origin': 'https://github.com/SongJohnHannah/SwitchNotion.git',
    'symbolic-ref --quiet --short HEAD': 'main',
    'rev-parse --verify HEAD': 'a'.repeat(40)
  })[args.join(' ')];
  assert.equal((await new ClientUpdate({ root, projectDirectory: alternate, run }).inspect()).head, 'a'.repeat(40));
  await assert.rejects(new ClientUpdate({ root, projectDirectory: child, run }).inspect(), /独立/);
});

test('restore experience fixes five regressions in one simulated Flash request and verifies before publishing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'repo'), root = path.join(dir, 'state');
  for (const sub of ['src/compat', 'tests']) fs.mkdirSync(path.join(project, sub), { recursive: true });
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('remote', 'add', 'origin', 'https://github.com/SongJohnHannah/SwitchNotion.git');
  const write = (file, source) => fs.writeFileSync(path.join(project, file), source);
  write('.gitignore', '.notion-switch/\n');
  write('src/compat/speech-check.cjs', 'module.exports = {};');
  const reference = new Map();
  for (const file of ['src/desktop-hook.cjs', 'src/launch-timing.cjs', 'src/asset-cache.cjs']) {
    const expected = fs.readFileSync(file, 'utf8') + '\n// retained new feature\n';
    reference.set(file, expected);
    write(file, expected.replace('remaining = 4500', 'remaining = 0')
      .replace('waitMs = 750', 'waitMs = 20000').replace('Math.min(waitMs, 50)', 'Math.min(waitMs, 9000)')
      .replace('preserveHttpOnAdapterChange: true', 'preserveHttpOnAdapterChange: false')
      .replace('normal(upstreamAssetRequest(req))', 'normal(req)'));
  }
  fs.copyFileSync('tests/restore-budget.test.mjs', path.join(project, 'tests/restore-budget.test.mjs'));
  for (const name of ['asset-cache', 'windows-launcher-speed', 'runtime-update']) {
    write('tests/' + name + '.test.mjs', "import test from 'node:test'; test('related check', () => {});\n");
  }
  git('add', '.'); git('commit', '-qm', 'regressed restore');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', head);
  const plan = { before: head, after: head }, report = checklist.beginChecklist(root, plan);
  const speed = report.rows.find(row => row.id === 'speed');
  for (const pid of [100, 101]) {
    checklist.recordResult(speed, measureSpeed(report, { pid, launchTiming: {
      fromLauncher: true, windowMs: 4100, pageMs: 19000, contentMs: 22000
    } }));
  }
  const apiKeyFile = 'deepseek-api-key.txt';
  fs.writeFileSync(path.join(root, 'provider.local.json'), JSON.stringify({ mode: 'deepseek', keySource: 'local', apiKeyFile }));
  fs.writeFileSync(path.join(root, apiKeyFile), 'fixture-only-key');
  const client = new ClientUpdate({ root, projectDirectory: project });
  const pushes = [], requests = [];
  client.publishRepair = async (_remote, base, sha) => pushes.push([base, sha]);
  const select = args => selectEdit({ ...args, fetchImpl: async (_, request) => {
    const input = JSON.parse(JSON.parse(request.body).messages[1].content);
    requests.push(input);
    const edits = input.choices.map(({ id, values }) => ({ id, value: values[0] }));
    return { ok: true, json: async () => ({ usage: { prompt_tokens: 1, completion_tokens: 1 },
      choices: [{ message: { content: JSON.stringify({ plans: [{ edits: edits.slice(0, 1) }, { edits }] }) } }] }) };
  } });
  const result = await repairUpdate({ root, project, plan, report, client, select, meter: updateMeter(), phase: 'diagnostics' });
  assert.equal(requests.length, 1, result.message);
  assert.deepEqual(requests[0].restore.afterPageMs, [5224, 6962]);
  assert.equal(requests[0].restore.firstVisibleMs, 8494);
  assert.equal(requests[0].choices.length, 5);
  assert.equal(result.sha?.length, 40, result.message);
  assert.deepEqual(pushes, [[head, result.sha]]);
  assert.equal(git('rev-parse', 'HEAD'), result.sha);
  for (const [file, expected] of reference) {
    assert.ok(fs.readFileSync(path.join(project, file), 'utf8').replaceAll('\r\n', '\n') === expected.replaceAll('\r\n', '\n'), file);
  }
  assert.equal(speed.auto, 'partial');
  assert.match(speed.detail, /下次启动/);
  assert.equal(report.speedSample.slow, 0);
});
