import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { prepareTestAssets, runProjectTests, testFiles } from '../scripts/client-tests.mjs';

function removeWithRetry(directory) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try { fs.rmSync(directory, { recursive: true, force: true }); return; }
    catch (error) { if (attempt === 19) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
  }
}

function project(t, body) {
  const parent = path.resolve(import.meta.dirname, '../.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'test-client-tests-'));
  t.after(() => removeWithRetry(directory));
  fs.mkdirSync(path.join(directory, 'tests'));
  fs.writeFileSync(path.join(directory, 'tests', 'sample.test.mjs'), body);
  const root = path.join(directory, 'state'); fs.mkdirSync(root);
  return { directory, root };
}

test('update test runs enumerate project tests and keep their output in a local log', async t => {
  const f = project(t, "import test from 'node:test'; test('ok', () => {});\n");
  assert.deepEqual(testFiles(f.directory), [path.join('tests', 'sample.test.mjs')]);
  let actualArguments;
  const result = await runProjectTests({ project: f.directory, root: f.root, timeoutMs: 30000,
    spawnImpl: (file, args, options) => { actualArguments = args; return spawn(file, args, options); } });
  assert.equal(result.ok, true);
  assert.ok(fs.statSync(result.log).size > 0);
  assert.ok(actualArguments.includes('--test-concurrency=2'));
  const configured = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(configured.scripts.test.includes('--test-concurrency=2'));
});

test('failing update tests report failure without leaking into the caller, and timeouts stop the runner', async t => {
  const failing = project(t, "import test from 'node:test'; test('bad', () => { throw Error('boom'); });\n");
  assert.equal((await runProjectTests({ project: failing.directory, root: failing.root, timeoutMs: 30000 })).ok, false);
  const slow = project(t, "import test from 'node:test'; test('slow', async () => { await new Promise(resolve => setTimeout(resolve, 60000)); });\n");
  const result = await runProjectTests({ project: slow.directory, root: slow.root, timeoutMs: 1500, perTestMs: 60000 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
});

test('a project without tests is reported instead of silently passing an update', async t => {
  const parent = path.resolve(import.meta.dirname, '../.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'test-client-tests-'));
  t.after(() => removeWithRetry(directory));
  const result = await runProjectTests({ project: directory, root: path.join(directory, 'state') });
  assert.equal(result.missing, true);
  assert.equal(result.ok, false);
});

test('the live checklist runs bounded parallel groups, isolates logs and keeps running after a failure', async t => {
  const f = project(t, "import test from 'node:test'; test('fallback', () => {});\n");
  fs.writeFileSync(path.join(f.directory, 'tests', 'provider.test.mjs'), "import test from 'node:test'; test('bad', () => { throw Error('fixture failure'); });\n");
  fs.writeFileSync(path.join(f.directory, 'tests', 'meeting-summary.test.mjs'), "import test from 'node:test'; test('ok', () => {}); test.skip('physical microphone', () => {});\n");
  const events = [];
  const result = await runProjectTests({ project: f.directory, root: f.root, concurrency: 2, onGroup: (id, state) => events.push([id, state]) });
  assert.equal(result.ok, false);
  let active = 0, peak = 0;
  for (const [, state] of events) {
    if (state.auto === 'skipped') continue;
    active += state.auto === 'running' ? 1 : -1;
    peak = Math.max(peak, active);
  }
  assert.equal(peak, 2);
  assert.equal(active, 0);
  for (const [id, end] of [['chat', 'failed'], ['meeting', 'partial'], ['other', 'passed']])
    assert.deepEqual(events.filter(([key]) => key === id).map(([, state]) => state.auto), ['running', end]);
  const sections = fs.readFileSync(result.log, 'utf8').split(/^--- /m).slice(1);
  assert.equal(sections.length, 3);
  for (const [group, marker] of [['AI 对话', 'fixture failure'], ['会议录音', 'physical microphone'], ['其他自动回归', 'fallback']]) {
    const section = sections.find(value => value.startsWith(group));
    assert.ok(section.includes(marker));
    assert.equal(section.match(/TAP version/g).length, 1);
  }
  assert.equal(events.find(([id, state]) => id === 'meeting' && state.auto === 'partial')[1].skipped, 1);
});

test('parallel timeout waits for every active group and does not start queued tests', async t => {
  const slow = "import test from 'node:test'; test('slow', () => new Promise(r => setTimeout(r, 60000)))";
  const { directory, root } = project(t, slow);
  for (const name of ['provider', 'meeting-summary']) fs.writeFileSync(path.join(directory, 'tests', name + '.test.mjs'), slow);
  const events = [];
  const result = await runProjectTests({ project: directory, root, concurrency: 2, timeoutMs: 1400,
    onGroup: (id, state) => { if (state.auto !== 'skipped') events.push([id, state]); } });
  assert.equal(result.timedOut, true);
  const started = events.filter(([, state]) => state.auto === 'running').map(([id]) => id);
  assert.equal(started.length, 2);
  assert.deepEqual(events.filter(([, state]) => state.timedOut).map(([id]) => id).sort(), started.sort());
});

test('update fetches missing fixtures before discovery and never caches a changed or unavailable script', async t => {
  const { directory } = project(t, '');
  const fixture = path.join(directory, 'tests/fixtures');
  fs.mkdirSync(fixture);
  const names = ['valid', 'changed', 'offline'].map(name => name + '-0123456789abcdef.js');
  const digest = createHash('sha256').update('reviewed').digest('hex');
  fs.writeFileSync(path.join(fixture, 'update-assets.json'), JSON.stringify(Object.fromEntries(names.map(name => [name, digest]))));
  const requested = [];
  const download = async (url, options) => {
    requested.push(url);
    if (url.includes('offline')) throw Error('offline');
    return new Response(url.includes('changed') ? 'changed' : 'reviewed', { headers: { 'content-type': 'application/javascript' } });
  };
  assert.deepEqual((await prepareTestAssets(directory, download)).sort(), names.slice(1));
  assert.deepEqual(fs.readdirSync(path.join(directory, 'research/.public-assets')), [names[0]]);
  await prepareTestAssets(directory, download);
  assert.equal(requested.filter(url => url === 'https://app.notion.com/_assets/' + names[0]).length, 1);
});

test('update separates tests exclusive to the other OS from missing local samples', async t => {
  const other = process.platform === 'darwin' ? 'win32' : 'darwin';
  const { directory, root } = project(t, "import test from 'node:test'; test('current', () => {}); test('foreign', {skip:'platform:" + other + "'}, () => {})");
  const events = [];
  await runProjectTests({ project: directory, root, onGroup: (id, state) => events.push(state) });
  const result = events.find(state => state.passed);
  assert.equal(result.auto, 'passed');
  assert.equal(result.skipped, 0);
  assert.equal(result.notApplicable, 1);
});
