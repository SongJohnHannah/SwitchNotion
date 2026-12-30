import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import clientModule from '../src/client-update.cjs';
import { SpeechSettings } from '../src/speech/settings.cjs';
import { applyClientUpdate } from '../scripts/client-update-helper.mjs';
const { ClientUpdate, approvedRemote } = clientModule;
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-client-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seed = path.join(dir, 'seed'), remote = path.join(dir, 'remote.git'), project = path.join(dir, 'project'), root = path.join(dir, 'state');
  fs.mkdirSync(seed); fs.mkdirSync(root);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  // These repositories model HTTPS and SSH explicitly. A user's insteadOf
  // rules must not rewrite the fixture remote and bypass the fallback case.
  const emptyConfig = path.join(dir, 'gitconfig');
  fs.writeFileSync(emptyConfig, '');
  Object.assign(env, { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' });
  const git = (cwd, args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(seed, ['init', '--initial-branch=main']);
  const identity = cwd => { git(cwd, ['config', 'user.name', 'Fixture']); git(cwd, ['config', 'user.email', 'fixture@example.invalid']); };
  identity(seed);
  for (const file of ['package.json', 'src/desktop-hook.cjs', 'src/update-service.cjs', 'scripts/start-desktop.mjs', 'scripts/runtime-update.mjs']) {
    fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true }); fs.writeFileSync(path.join(seed, file), '// fixture');
  }
  fs.writeFileSync(path.join(seed, 'feature.txt'), 'old code'); git(seed, ['add', '.']); git(seed, ['commit', '-m', 'initial']);
  git(dir, ['clone', '--bare', seed, remote]); git(dir, ['clone', remote, project]); identity(project);
  git(project, ['remote', 'set-url', 'origin', 'https://github.com/SongJohnHannah/SwitchNotion.git']);
  const before = git(project, ['rev-parse', 'HEAD']), calls = [];
  const run = async args => { calls.push(args); return git(project, args[0] === 'fetch' ? ['fetch', '--no-tags', remote, 'main:refs/remotes/origin/main'] : args); };
  const client = new ClientUpdate({ root, projectDirectory: project, run });
  function publish({ missing } = {}) {
    fs.writeFileSync(path.join(seed, 'feature.txt'), 'new code'); if (missing) fs.unlinkSync(path.join(seed, missing));
    git(seed, ['add', '.']); git(seed, ['commit', '-m', 'update']); git(seed, ['push', remote, 'main']); return git(seed, ['rev-parse', 'HEAD']);
  }
  return { root, project, seed, remote, before, calls, client, git, run, publish };
}
test('client update downloads the pinned repository then fast-forwards clean code without touching private state', async t => {
  const f = fixture(t), after = f.publish(); fs.writeFileSync(path.join(f.root, 'private.local.json'), 'keep local state');
  const speech = () => new SpeechSettings({ root: f.root, provider: { status: () => ({}) } });
  assert.equal((await speech().request('speech.transcriber.select', { transcriber: 'deepseek' })).ok, true);
  assert.equal((await f.client.status()).revision, f.before.slice(0, 7));
  const plan = await f.client.prepare(); assert.deepEqual(plan, { before: f.before, after, available: true });
  assert.equal(fs.readFileSync(path.join(f.project, 'feature.txt'), 'utf8'), 'old code', 'Downloading cannot modify a running application');
  await f.client.apply(plan); assert.equal(f.git(f.project, ['rev-parse', 'HEAD']), after);
  assert.equal(fs.readFileSync(path.join(f.project, 'feature.txt'), 'utf8'), 'new code');
  assert.equal(fs.readFileSync(path.join(f.root, 'private.local.json'), 'utf8'), 'keep local state');
  assert.equal(speech().status().meetingTranscriber, 'deepseek');
  assert.equal((await f.client.prepare()).available, false);
});
test('uncommitted files and unapproved repositories block code updates before any download', async t => {
  const f = fixture(t); f.publish(); fs.writeFileSync(path.join(f.project, 'feature.txt'), 'unsaved changes');
  await assert.rejects(f.client.prepare(), /未提交/); assert.equal(f.calls.some(args => args[0] === 'fetch'), false);
  f.git(f.project, ['checkout', '--', 'feature.txt']); f.git(f.project, ['remote', 'set-url', 'origin', 'https://github.com/other/repository.git']);
  await assert.rejects(f.client.prepare(), /更新来源/);
  for (const url of ['https://github.com/SongJohnHannah/SwitchNotion.git', 'git@github.com:SongJohnHannah/SwitchNotion.git']) assert.equal(approvedRemote(url), true);
  for (const url of ['https://example.invalid/SongJohnHannah/SwitchNotion.git', 'https://github.com/SongJohnHannah/SwitchNotion.git/extra', 'https://secret@github.com/SongJohnHannah/SwitchNotion.git']) assert.equal(approvedRemote(url), false);
});
test('existing SSH authentication is tried after a failed HTTPS fetch without changing Git configuration', async t => {
  const f = fixture(t); const after = f.publish(), transports = [];
  const client = new ClientUpdate({ root: f.root, projectDirectory: f.project, run: async args => {
    if (args[0] === 'fetch') { transports.push(args[2]); if (args[2].startsWith('https:')) throw Error('authentication unavailable'); }
    return f.run(args);
  } });
  assert.equal((await client.prepare()).after, after); assert.equal(transports.length, 2); assert.match(transports[1], /^git@github.com:/);
  assert.equal(f.git(f.project, ['remote', 'get-url', 'origin']), 'https://github.com/SongJohnHannah/SwitchNotion.git');
});
test('divergent local commits and incomplete remote builds are retained rather than overwritten', async t => {
  const f = fixture(t); f.publish(); fs.writeFileSync(path.join(f.project, 'local.txt'), 'local commit'); f.git(f.project, ['add', '.']); f.git(f.project, ['commit', '-m', 'local work']);
  const ownHead = f.git(f.project, ['rev-parse', 'HEAD']); await assert.rejects(f.client.prepare(), /分歧/); assert.equal(f.git(f.project, ['rev-parse', 'HEAD']), ownHead);
  const g = fixture(t); g.publish({ missing: 'scripts/start-desktop.mjs' }); await assert.rejects(g.client.prepare(), /必要启动文件/);
  assert.equal(g.git(g.project, ['rev-parse', 'HEAD']), g.before);
});
test('a local commit on top of the current remote can be used without a code download', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.project, 'feature.txt'), 'local fix');
  f.git(f.project, ['commit', '-am', 'local fix']);
  const head = f.git(f.project, ['rev-parse', 'HEAD']);

  assert.deepEqual(await f.client.prepare(), { before: head, after: head, available: false });
  assert.equal(f.client.last().status, 'current');
  assert.equal(f.git(f.project, ['rev-parse', 'HEAD']), head);
});
test('changes made after downloading prevent apply and changes made after applying prevent automatic restore', async t => {
  const f = fixture(t); f.publish(); const plan = await f.client.prepare();
  fs.writeFileSync(path.join(f.project, 'feature.txt'), 'editing during download'); await assert.rejects(f.client.apply(plan), /未提交/);
  f.git(f.project, ['checkout', '--', 'feature.txt']); await f.client.apply(plan);
  fs.writeFileSync(path.join(f.project, 'feature.txt'), 'editing after update'); await assert.rejects(f.client.restore(plan), /未提交/);
  assert.equal(fs.readFileSync(path.join(f.project, 'feature.txt'), 'utf8'), 'editing after update');
});
test('failed startup restores the previous code and restarts it; success records that new code was actually loaded', async t => {
  const f = fixture(t); f.publish(); const plan = await f.client.prepare(), attempts = [];
  const collectionDirectory = path.join(f.root, 'collection'); fs.mkdirSync(collectionDirectory);
  const collectionSettings = path.join(collectionDirectory, 'settings.local.json');
  const target = { workspaceId: '11111111-1111-4111-8111-111111111111', id: '22222222-2222-4222-8222-222222222222', kind: 'page' };
  const saved = JSON.stringify({ version: 2, settings: { destination: target, favorites: [target] } });
  fs.writeFileSync(collectionSettings, saved);
  const checkCollection = () => assert.equal(fs.readFileSync(collectionSettings, 'utf8'), saved);
  assert.equal(await applyClientUpdate({ project: f.project, root: f.root, plan, client: f.client, runTests: async () => ({ ok: true }), start: async checking => {
    attempts.push(checking); checkCollection(); if (checking) throw Error('fixture startup failure');
  } }), false);
  assert.deepEqual(attempts, [true, false]); assert.equal(f.git(f.project, ['rev-parse', 'HEAD']), f.before); assert.equal(f.client.last().status, 'restored');
  assert.equal(await applyClientUpdate({ project: f.project, root: f.root, plan, client: f.client, runTests: async () => ({ ok: true }), start: async checking => {
    assert.equal(checking, true); assert.equal(f.git(f.project, ['rev-parse', 'HEAD']), plan.after); checkCollection();
  } }), true);
  assert.equal(f.client.last().status, 'applied');
});
test('updates run the project test suite after merging and report progress', async t => {
  const f = fixture(t); f.publish(); const plan = await f.client.prepare(), events = [];
  assert.equal(f.client.last().status, 'downloaded'); assert.equal(f.client.last().progress, 30);
  const ok = await applyClientUpdate({ project: f.project, root: f.root, plan, client: f.client,
    runTests: async ({ project, onGroup }) => {
      events.push(['tests', f.git(project, ['rev-parse', 'HEAD'])]);
      onGroup('meeting', { auto: 'running' });
      const report = JSON.parse(fs.readFileSync(path.join(f.root, 'update-checklist.local.json'), 'utf8'));
      assert.equal(report.rows.find(row => row.id === 'meeting').auto, 'running');
      onGroup('meeting', { auto: 'passed', passed: 2 });
      return { ok: true };
    },
    beforeRestart: async () => { events.push(['ready']); },
    start: async checking => { events.push(['start', checking]); } });
  assert.equal(ok, true);
  assert.deepEqual(events, [['tests', plan.after], ['ready'], ['start', true]]);
  assert.equal(f.client.last().status, 'applied'); assert.equal(f.client.last().progress, 100);
});
test('a failing test suite restores the previous code and relaunches it', async t => {
  const f = fixture(t); f.publish(); const plan = await f.client.prepare(), attempts = [];
  const ok = await applyClientUpdate({ project: f.project, root: f.root, plan, client: f.client,
    runTests: async () => ({ ok: false }), start: async checking => { attempts.push(checking); } });
  assert.equal(ok, false);
  assert.deepEqual(attempts, [false], 'New code must never start when tests fail');
  assert.equal(f.git(f.project, ['rev-parse', 'HEAD']), f.before);
  assert.equal(f.client.last().status, 'restored');
  assert.match(f.client.last().message, /测试未通过/);
});
test('missing Git metadata gives an unavailable status without crashing other settings', async t => {
  const f = fixture(t), client = new ClientUpdate({ root: f.root, projectDirectory: f.root });
  const status = await client.status(); assert.equal(status.supported, false); assert.equal('revision' in status, false);
});

test('Windows and Mac suppress credential windows and retain strict SSH host checks for Switch only', () => {
  for (const platform of ['win32', 'darwin']) {
    const ambient = { GIT_ASKPASS: 'fake-helper', SSH_ASKPASS: 'fake-helper', GCM_INTERACTIVE: 'always', SSH_AUTH_SOCK: 'agent' };
    const { env, args } = clientModule.silentGitOptions(platform, ambient);
    assert.equal(env.GIT_ASKPASS, undefined);
    assert.equal(env.SSH_ASKPASS, undefined);
    assert.equal(env.SSH_AUTH_SOCK, 'agent');
    assert.equal(env.GCM_INTERACTIVE, 'never');
    assert.equal(env.SSH_ASKPASS_REQUIRE, 'never');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.ok(args.includes('credential.helper=') && args.includes('core.askPass='));
    assert.match(env.GIT_SSH_COMMAND, /BatchMode=yes.*StrictHostKeyChecking=yes/);
    if (platform === 'darwin') assert.match(env.GIT_SSH_COMMAND, /UseKeychain=no/);
    assert.equal(ambient.GIT_ASKPASS, 'fake-helper');
  }
  assert.equal(clientModule.repairRemote('https://github.com/SongJohnHannah/SwitchNotion.git'), 'git@github.com:SongJohnHannah/SwitchNotion.git');
  assert.throws(() => clientModule.repairRemote('https://other.example/elsewhere'));
});

test('an HTTP 401 fails silently without invoking the configured account chooser or password dialog', async t => {
  const f = fixture(t);
  const marker = path.join(f.project, 'dialog-started');
  f.git(f.project, ['config', 'credential.helper', '!echo called >dialog-started']);
  f.git(f.project, ['config', 'core.askPass', 'echo asked >dialog-started']);
  let challenged = false;
  const server = http.createServer((req, res) => {
    challenged = true;
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="mock"' }); res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new ClientUpdate({ root: f.root, projectDirectory: f.project });
  await assert.rejects(client.run(['-c', 'http.proxy=', 'ls-remote', 'http://127.0.0.1:' + server.address().port + '/example.git'], 5000));
  assert.equal(challenged, true);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(f.git(f.project, ['config', '--local', 'credential.helper']), '!echo called >dialog-started');
});
