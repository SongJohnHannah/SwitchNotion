import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { prepareRuntime, prepareRuntimeForLaunch, adapterHash, launchAdapterHash, acceptRuntime, rollbackRuntime, updateStatus, DesktopSourceError } from '../scripts/runtime-update.mjs';
import { inspectDesktop } from '../scripts/desktop-compat.mjs';
import { sha256, readArchive } from '../scripts/asar.mjs';
import { launchLock } from '../scripts/launch-lock.mjs';
import { waitForRuntime } from '../scripts/runtime-health.mjs';
import platformModule from '../src/platform/index.cjs';
import { SpeechSettings } from '../src/speech/settings.cjs';

// Synthetic ASARs exercise the real archive parser and staging/swap behavior.
// No Electron or Notion process is started by these tests.
function asar(files) {
  const header = { files: {} }; let offset = 0; const content = [];
  for (const [name, text] of Object.entries(files)) {
    const bytes = Buffer.from(text), parts = name.split('/'); let node = header;
    for (const dir of parts.slice(0, -1)) node = (node.files[dir] ||= { files: {} });
    node.files[parts.at(-1)] = { offset: String(offset), size: bytes.length }; offset += bytes.length; content.push(bytes);
  }
  const json = Buffer.from(JSON.stringify(header)), length = Math.ceil((json.length + 4) / 4) * 4, pickle = Buffer.alloc(length + 4), size = Buffer.alloc(8);
  pickle.writeUInt32LE(length); pickle.writeUInt32LE(json.length, 4); json.copy(pickle, 8); size.writeUInt32LE(4); size.writeUInt32LE(pickle.length, 4);
  return Buffer.concat([size, pickle, ...content]);
}
const main = 'const e=require("electron"); const contracts=["session-created","web-contents-created","protocol.handle","session.fromPartition","whenReady","notion.com"];';
function build(source, version, code = main, metadata = {}) {
  const bytes = asar({ 'package.json': JSON.stringify({ name: 'Notion', productName: 'Notion', version, main: './.webpack/main', devDependencies: { electron: '44.9.1' }, ...metadata }), '.webpack/main/index.js': code });
  fs.mkdirSync(path.join(source, 'resources'), { recursive: true }); fs.writeFileSync(path.join(source, 'resources/app.asar'), bytes); fs.writeFileSync(path.join(source, 'Notion.exe'), 'synthetic executable'); return bytes;
}
function fixture(t) {
  const parent = path.resolve('.notion-switch'), dir = fs.mkdtempSync(path.join(parent, 'test-update-')), root = path.join(dir, 'state'), source = path.join(dir, 'installed'), sourceProject = path.join(dir, 'project');
  t.after(() => { assert.equal(path.dirname(dir), parent); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(root); fs.mkdirSync(path.join(sourceProject, 'src'), { recursive: true }); fs.writeFileSync(path.join(sourceProject, 'src/desktop-hook.cjs'), '// fixture hook');
  return { root, source, sourceProject, platform: platformModule.createDesktopPlatform({ id: 'win32', arch: 'x64' }) };
}
test('Windows builds a compressed main-process pack from the staged adapter and refreshes it after edits', async t => {
  const { mount } = await import('../src/startup-pack.cjs').then(m => m.default);
  const { createRequire } = await import('node:module');
  const f = fixture(t), src = path.join(f.sourceProject, 'src');
  build(f.source, '7.40.20');
  fs.copyFileSync('src/startup-pack.cjs', path.join(src, 'startup-pack.cjs'));
  const body = version => 'module.exports = [' + version + ', __dirname, require("./nested.cjs")];\n//' + 'fixture'.repeat(500);
  fs.writeFileSync(path.join(src, 'main.cjs'), body(1));
  fs.writeFileSync(path.join(src, 'nested.cjs'), 'module.exports = "模块"');
  fs.writeFileSync(path.join(src, 'test-preload.cjs'), 'module.exports = false');
  const dir = path.join(f.root, 'runtime/resources/notion-switch'), file = path.join(dir, 'startup.cjs.gz');
  const load = createRequire(path.join(dir, 'desktop-hook.cjs'));
  const first = await prepareRuntimeForLaunch(f);
  assert.ok(first.startupPackHash);
  acceptRuntime({ root: f.root });
  const unchanged = await prepareRuntimeForLaunch(f);
  assert.equal(unchanged.updateStatus, 'current');
  assert.equal(unchanged.startupPackHash, first.startupPackHash);
  assert.ok(fs.statSync(file).size < body(1).length);
  const pack = mount(f.root, dir);
  try {
    assert.deepEqual(load('./main.cjs'), [1, dir, '模块']);
    assert.equal(load('./test-preload.cjs'), false);
    assert.equal(pack.hits, 2);
  } finally { pack.close(); }
  fs.writeFileSync(path.join(src, 'main.cjs'), body(2));
  const next = await prepareRuntimeForLaunch(f);
  assert.notEqual(next.startupPackHash, first.startupPackHash);
  fs.writeFileSync(file, 'broken cache');
  assert.equal(mount(f.root, dir), null);
  delete load.cache[load.resolve('./main.cjs')];
  assert.deepEqual(load('./main.cjs'), [2, dir, '模块']);
});
test('compatible future patch versions stage automatically, preserve user data, validate and support rollback without an update loop', async t => {
  const f = fixture(t), original = build(f.source, '7.40.20');
  const speech = () => new SpeechSettings({ root: f.root, provider: { status: () => ({}) } });
  assert.equal((await speech().request('speech.transcriber.select', { transcriber: 'deepseek' })).ok, true);
  for (const file of ['profile/Local State', 'deepseek-api-key.txt', 'conversations.local.json']) { fs.mkdirSync(path.dirname(path.join(f.root, file)), { recursive: true }); fs.writeFileSync(path.join(f.root, file), 'untouched fixture data'); }
  const first = prepareRuntime(f); assert.equal(first.compatibility, 'structural'); assert.equal(first.pendingValidation, true);
  assert.ok(readArchive(fs.readFileSync(path.join(f.root, 'runtime/resources/app.asar'))).read('.webpack/main/index.js').toString().startsWith('require(require('));
  assert.equal(sha256(fs.readFileSync(path.join(f.source, 'resources/app.asar'))), sha256(original));
  acceptRuntime(f); assert.equal(prepareRuntime(f).updateStatus, 'current');
  build(f.source, '7.40.21', main + '\n// unrelated Notion update');
  assert.equal(updateStatus(f).available, true); assert.equal(prepareRuntime(f).version, '7.40.21'); acceptRuntime(f);
  assert.equal(speech().status().meetingTranscriber, 'deepseek');
  assert.equal(updateStatus(f).previousVersion, '7.40.20');
  rollbackRuntime(f); assert.equal(prepareRuntime(f).updateStatus, 'held');
  assert.equal(speech().status().meetingTranscriber, 'deepseek');
  assert.equal(updateStatus(f).prototypeVersion, '7.40.20'); assert.equal(prepareRuntime({ ...f, syncOriginal: true }).version, '7.40.21');
  for (const file of ['profile/Local State', 'deepseek-api-key.txt', 'conversations.local.json']) assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), 'untouched fixture data');
});
test('failed staging and incompatible releases keep the current runtime and original installation intact', t => {
  const f = fixture(t); build(f.source, '7.40.20'); prepareRuntime(f); acceptRuntime(f);
  const before = fs.readFileSync(path.join(f.root, 'runtime/resources/app.asar'));
  const newer = build(f.source, '7.40.21');
  const failed = prepareRuntime({ ...f, copy: () => { throw Error('synthetic copy failure'); } });
  assert.equal(failed.updateStatus, 'blocked'); assert.deepEqual(fs.readFileSync(path.join(f.root, 'runtime/resources/app.asar')), before);
  assert.equal(sha256(fs.readFileSync(path.join(f.source, 'resources/app.asar'))), sha256(newer));
  build(f.source, '8.0.0'); assert.equal(prepareRuntime(f).updateStatus, 'blocked'); assert.equal(updateStatus(f).compatible, false);
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'runtime/resources/app.asar')), before);
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('runtime-staging-')), false);
});

test('only unavailable or incompatible installations require the first-launch picker', t => {
  const f = fixture(t);
  const platform = { ...f.platform, discoverInstallation: () => null };
  assert.throws(() => prepareRuntime({ ...f, source: undefined, platform }), DesktopSourceError);
  build(f.source, '8.0.0');
  assert.throws(() => prepareRuntime(f), DesktopSourceError);
  build(f.source, '7.40.20');
  assert.throws(() => prepareRuntime({ ...f, copy: () => { throw Error('copy failure'); } }), error =>
    !(error instanceof DesktopSourceError) && /copy failure/.test(error.message));
});

test('the last synchronization result reports its own status independently of current compatibility', t => {
  const f = fixture(t); build(f.source, '7.40.20'); prepareRuntime(f); acceptRuntime(f);
  const success = updateStatus(f);
  assert.equal(success.lastStatus, 'applied'); assert.equal(success.lastResult, '原型已同步，启动检查通过。');
  build(f.source, '8.0.0');
  const incompatible = updateStatus(f);
  assert.equal(incompatible.compatible, false); assert.equal(incompatible.lastStatus, 'applied');
  fs.writeFileSync(path.join(f.root, 'update-status.json'), JSON.stringify({ status: 'blocked', message: '更新未完成。' }));
  build(f.source, '7.40.20');
  assert.equal(updateStatus(f).compatible, true); assert.equal(updateStatus(f).lastStatus, 'blocked');
});

test('Windows adapter-only updates reuse the validated executable and keep rollback independent', t => {
  const f = fixture(t), src = path.join(f.sourceProject, 'src');
  fs.mkdirSync(path.join(src, 'platform'));
  fs.writeFileSync(path.join(src, 'app-icon.ico'), 'fixture icon');
  fs.writeFileSync(path.join(src, 'platform/windows.cjs'), 'fixture Windows adapter');
  fs.writeFileSync(path.join(src, 'platform/windows-icon.ps1'), 'fixture icon writer');
  let finalizations = 0;
  const platform = { ...f.platform, finalizeRuntime(layout) {
    fs.appendFileSync(layout.executable, ' branded ' + (++finalizations));
  } };
  build(f.source, '7.40.20');
  prepareRuntime({ ...f, platform }); acceptRuntime({ ...f, platform });
  const executable = path.join(f.root, 'runtime/Notion.exe');
  const binary = fs.readFileSync(executable);

  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// updated adapter');
  const updated = prepareRuntime({ ...f, platform });
  assert.equal(updated.executableReused, true);
  assert.equal(finalizations, 1);
  assert.deepEqual(fs.readFileSync(executable), binary);
  assert.match(fs.readFileSync(path.join(f.root, 'runtime/resources/notion-switch/desktop-hook.cjs'), 'utf8'), /updated adapter/);
  fs.appendFileSync(executable, ' fixture change');
  rollbackRuntime({ ...f, platform });
  assert.deepEqual(fs.readFileSync(executable), binary);

  fs.writeFileSync(path.join(src, 'app-icon.ico'), 'new icon');
  assert.equal(prepareRuntime({ ...f, platform }).executableReused, undefined);
  assert.equal(finalizations, 2);
  acceptRuntime({ ...f, platform });
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// later adapter');
  assert.equal(prepareRuntime({ ...f, platform, force: true }).executableReused, undefined);
  assert.equal(finalizations, 3);
  acceptRuntime({ ...f, platform });
  const sourceExe = path.join(f.source, 'Notion.exe');
  fs.writeFileSync(sourceExe, 'changed executable');
  const newer = new Date(Date.now() + 1000);
  fs.utimesSync(sourceExe, newer, newer);
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// another adapter');
  assert.equal(prepareRuntime({ ...f, platform }).executableReused, undefined);
  assert.equal(finalizations, 4);
  assert.equal(fs.readFileSync(executable, 'utf8'), 'changed executable branded 4');
});

function windowsPair(t) {
  const f = fixture(t), src = path.join(f.sourceProject, 'src');
  fs.mkdirSync(path.join(src, 'platform'));
  for (const name of ['app-icon.ico', 'platform/windows.cjs', 'platform/windows-icon.ps1', 'obsolete.cjs']) {
    fs.writeFileSync(path.join(src, name), name);
  }
  f.platform = { ...f.platform, finalizeRuntime() {} };
  build(f.source, '7.46.1');
  prepareRuntime(f); acceptRuntime(f);
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// second');
  const second = prepareRuntime(f); acceptRuntime(f);
  const active = path.join(f.root, 'runtime'), backup = path.join(f.root, 'runtime-previous');
  const adapter = path.join('resources', 'notion-switch');
  // Windows CopyFile preserves mtime. Reproduce that on other test hosts.
  if (process.platform !== 'win32') {
    for (const name of ['runtime', 'runtime-previous']) {
      const exe = path.join(f.root, name, 'Notion.exe'), stamp = new Date('2026-01-01T00:00:00Z');
      fs.utimesSync(exe, stamp, stamp);
      const marker = path.join(f.root, name === 'runtime' ? 'prepared.json' : 'runtime-previous.json');
      fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker)), runtimeExecutableFingerprint: fs.statSync(exe).size + ':' + stamp.getTime() }));
    }
  }
  return { f, src, active, backup, adapter, second };
}

test('Windows edits reuse two validated desktops and update only changed adapter files, including deletions', t => {
  const { f, src, active, backup, adapter, second } = windowsPair(t);
  const id = file => fs.statSync(file, { bigint: true }).ino;
  const unchanged = id(path.join(backup, adapter, 'app-icon.ico'));
  const desktop = () => ['Notion.exe', 'resources/app.asar'].map(file => id(path.join(active, file)));
  const before = desktop();
  fs.unlinkSync(path.join(src, 'obsolete.cjs'));
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// third');
  fs.mkdirSync(path.join(src, 'new'));
  fs.writeFileSync(path.join(src, 'new/module.cjs'), 'added');
  const options = { ...f, platform: { ...f.platform, stageInstallation() { throw Error('desktop restaged'); } } };
  const third = prepareRuntime(options);
  assert.equal(third.updateStatus, 'prepared', third.message);
  assert.equal(third.pendingValidation, true);
  assert.deepEqual(desktop(), before);
  assert.equal(id(path.join(active, adapter, 'app-icon.ico')), unchanged);
  assert.equal(fs.existsSync(path.join(active, adapter, 'obsolete.cjs')), false);
  assert.equal(fs.readFileSync(path.join(active, adapter, 'new/module.cjs'), 'utf8'), 'added');
  assert.equal(fs.readFileSync(path.join(active, adapter, 'desktop-hook.cjs'), 'utf8'), '// third');
  assert.equal(fs.readFileSync(path.join(backup, adapter, 'desktop-hook.cjs'), 'utf8'), '// second');
  acceptRuntime(f);
  assert.equal(prepareRuntime(options).updateStatus, 'current');
  rollbackRuntime(f);
  assert.equal(fs.readFileSync(path.join(active, adapter, 'desktop-hook.cjs'), 'utf8'), '// second');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'prepared.json'))).adapterHash, second.adapterHash);
  assert.equal(fs.existsSync(path.join(active, adapter, 'obsolete.cjs')), true);
  assert.equal(prepareRuntime(f).updateStatus, 'held');
  assert.equal(prepareRuntime({ ...f, syncOriginal: true }).updateStatus, 'prepared');
});

test('Windows launch reads source files concurrently and preserves hashes, edits and rollback', async t => {
  const { f, src, active, backup, adapter, second } = windowsPair(t);
  const collection = path.join(src, 'collection');
  fs.mkdirSync(collection);
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(collection, i + '.cjs'), String(i));
  const expected = adapterHash(f.sourceProject);
  const read = fs.promises.readFile;
  let pending = 0, peak = 0, backupReads = 0;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file.startsWith(backup + path.sep)) backupReads++;
    peak = Math.max(peak, ++pending);
    try { return await read(file, ...args); } finally { pending--; }
  });
  const result = await prepareRuntimeForLaunch(f);
  assert.ok(peak > 1 && peak <= 16);
  assert.ok(backupReads > 0);
  assert.equal(result.adapterOnly, true);
  assert.equal(result.adapterHash, expected);
  assert.equal(result.assetHash, second.assetHash);
  assert.equal(fs.readFileSync(path.join(active, adapter, 'collection/1.cjs'), 'utf8'), '1');
  assert.equal(fs.existsSync(path.join(backup, adapter, 'collection')), false);
  acceptRuntime(f);
  backupReads = 0;
  assert.equal((await prepareRuntimeForLaunch(f)).updateStatus, 'current');
  assert.equal(backupReads, 0);
  fs.writeFileSync(path.join(collection, '1.cjs'), '2');
  assert.equal((await prepareRuntimeForLaunch(f)).updateStatus, 'prepared');
  rollbackRuntime(f);
  assert.equal(fs.readFileSync(path.join(active, adapter, 'collection/1.cjs'), 'utf8'), '1');
});

test('Windows reuses unchanged source and offline bytes across edits and recovers a damaged cache', async t => {
  const { f, src, active, backup, adapter } = windowsPair(t);
  const edit = path.join(src, 'desktop-hook.cjs'), stable = path.join(src, 'stable.cjs');
  fs.writeFileSync(stable, 'unchanged');
  const reads = [], read = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => { reads.push(file); return read(file, ...args); });
  const update = async value => {
    fs.writeFileSync(edit, value);
    reads.length = 0;
    const result = await prepareRuntimeForLaunch(f);
    assert.equal(result.adapterOnly, true, result.message);
    assert.equal(result.adapterHash, adapterHash(f.sourceProject));
    assert.equal(fs.readFileSync(path.join(active, adapter, 'desktop-hook.cjs'), 'utf8'), value);
    acceptRuntime(f);
  };
  await update('version 1');
  reads.length = 0;
  assert.equal((await prepareRuntimeForLaunch(f)).updateStatus, 'current');
  assert.deepEqual(reads, []);
  const before = await launchAdapterHash(f.sourceProject, f.root);
  const date = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(edit, date, date);
  await prepareRuntimeForLaunch(f);
  fs.writeFileSync(edit, 'version 2');
  fs.utimesSync(edit, date, date);
  assert.notEqual(await launchAdapterHash(f.sourceProject, f.root), before);
  await update('version 2');
  assert.deepEqual(reads.filter(name => name.startsWith(src + path.sep)), [edit]);
  await update('version 3');
  assert.ok(!reads.includes(path.join(backup, adapter, 'app-icon.ico')));
  const offline = path.join(backup, adapter, 'app-icon.ico');
  fs.writeFileSync(offline, 'wrong bytes!');
  await update('version 4');
  assert.ok(reads.includes(offline));
  assert.equal(fs.readFileSync(path.join(active, adapter, 'app-icon.ico'), 'utf8'), 'app-icon.ico');
  fs.writeFileSync(path.join(f.root, 'windows-adapter.cache'), 'corrupt');
  await update('version 5');
  assert.ok(reads.includes(stable));
  assert.ok(reads.includes(offline));
  rollbackRuntime(f);
  assert.equal(fs.readFileSync(path.join(active, adapter, 'desktop-hook.cjs'), 'utf8'), 'version 4');
  assert.equal((await prepareRuntimeForLaunch(f)).updateStatus, 'held');
});

test('an interrupted Windows adapter update rolls back once and accepts a corrected edit', t => {
  const { f, src, second } = windowsPair(t);
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// rejected');
  assert.equal(prepareRuntime(f).adapterOnly, true);
  const resumed = prepareRuntime(f);
  assert.equal(resumed.updateStatus, 'held');
  assert.equal(resumed.adapterHash, second.adapterHash);
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// fixed');
  assert.equal(prepareRuntime(f).updateStatus, 'prepared');
});

test('a failed Windows adapter swap preserves both the running files and the rollback point', t => {
  const { f, src, active, backup, adapter } = windowsPair(t);
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// never installed');
  const rename = fs.renameSync;
  let failed = false, result;
  try {
    fs.renameSync = (from, to) => {
      if (!failed && to === path.join(backup, adapter)) {
        failed = true;
        throw Error('simulated exchange failure');
      }
      return rename(from, to);
    };
    result = prepareRuntime(f);
  } finally { fs.renameSync = rename; }
  assert.equal(failed, true);
  assert.equal(result.updateStatus, 'blocked');
  assert.equal(fs.readFileSync(path.join(active, adapter, 'desktop-hook.cjs'), 'utf8'), '// second');
  assert.equal(fs.readFileSync(path.join(backup, adapter, 'desktop-hook.cjs'), 'utf8'), '// fixture hook');
  rollbackRuntime(f);
  assert.equal(fs.readFileSync(path.join(active, adapter, 'desktop-hook.cjs'), 'utf8'), '// fixture hook');
});

test('a changed Windows backup executable forces an independent full stage', t => {
  const { f, src, backup } = windowsPair(t);
  fs.appendFileSync(path.join(backup, 'Notion.exe'), ' changed');
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// new');
  const result = prepareRuntime(f);
  assert.equal(result.updateStatus, 'prepared');
  assert.equal(result.adapterOnly, undefined);
  assert.equal(fs.readFileSync(path.join(backup, 'Notion.exe'), 'utf8'), 'synthetic executable');
});

test('the Windows adapter snapshot rejects a linked src root before reading or staging it', async t => {
  const f = fixture(t), src = path.join(f.sourceProject, 'src'), linked = path.join(f.sourceProject, 'linked');
  build(f.source, '7.46.1');
  fs.renameSync(src, linked);
  fs.symlinkSync(linked, src, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareRuntime(f), /链接/);
  await assert.rejects(prepareRuntimeForLaunch(f), /链接/);
  assert.equal(fs.existsSync(path.join(f.root, 'runtime')), false);
});

test('local collection and backend edits update the adapter without invalidating upstream web assets', t => {
  const f = fixture(t), src = path.join(f.sourceProject, 'src');
  build(f.source, '7.46.1');
  const first = prepareRuntime(f); acceptRuntime(f);
  assert.match(first.assetHash, /^[a-f0-9]{64}$/);
  fs.mkdirSync(path.join(src, 'collection'));
  fs.writeFileSync(path.join(src, 'collection/video.cjs'), '// local collection');
  for (const name of ['agent-runtime.cjs', 'provider.cjs', 'native-page-translation.cjs',
    'agent-mock.cjs', 'selection-chat-menu-preload.cjs', 'selection-chat.cjs', 'settings-service.cjs', 'document-content.cjs',
    'launch-timing.cjs', 'asset-cache.cjs', 'local-records.cjs', 'responsiveness.cjs', 'update-checklist.cjs', 'update-service.cjs']) {
    fs.writeFileSync(path.join(src, name), '// backend only');
  }
  const local = prepareRuntime(f); acceptRuntime(f);
  assert.notEqual(local.adapterHash, first.adapterHash);
  assert.equal(local.assetHash, first.assetHash);
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// changed web response');
  const changed = prepareRuntime(f);
  assert.notEqual(changed.assetHash, first.assetHash);
});

test('changing desktop window scheduling keeps the installed web cache, changing response code refreshes it', t => {
  const f = fixture(t), hook = path.join(f.sourceProject, 'src/desktop-hook.cjs');
  build(f.source, '7.46.1');
  const original = fs.readFileSync('src/desktop-hook.cjs', 'utf8');
  fs.writeFileSync(hook, original);
  const before = prepareRuntime(f); acceptRuntime(f);
  const marker = path.join(f.root, 'prepared.json');
  const old = JSON.parse(fs.readFileSync(marker));
  delete old.webHashVersion;
  old.webHash = old.assetHash = sha256(Buffer.concat([Buffer.from(path.join('src', 'desktop-hook.cjs') + original),
    fs.readFileSync('scripts/desktop-compat.mjs')]));
  fs.writeFileSync(marker, JSON.stringify(old));
  const changed = original.replace('install(contents.session);', 'install(contents.session); // scheduling');
  fs.writeFileSync(hook, changed);
  const next = prepareRuntime(f); acceptRuntime(f);
  assert.notEqual(next.adapterHash, before.adapterHash);
  assert.equal(next.assetHash, old.assetHash);
  fs.writeFileSync(hook, changed.replace('install(contents.session);', 'install(contents.session); // new timing'));
  assert.equal(prepareRuntime(f).assetHash, old.assetHash);
  acceptRuntime(f);
  fs.writeFileSync(hook, changed.replace('await adaptResponse(', 'await newResponse('));
  assert.notEqual(prepareRuntime(f).assetHash, old.assetHash);
});

test('upgrading the cache key preserves a matching installed web adapter across local edits', t => {
  const f = fixture(t), src = path.join(f.sourceProject, 'src'), marker = path.join(f.root, 'prepared.json');
  build(f.source, '7.46.1');
  const service = path.join(src, 'update-service.cjs');
  fs.writeFileSync(service, '// old');
  prepareRuntime(f); acceptRuntime(f);
  const old = JSON.parse(fs.readFileSync(marker));
  delete old.webHash;
  old.assetHash = sha256(Buffer.concat([Buffer.from(path.join('src', 'desktop-hook.cjs') + '// fixture hook' +
    path.join('src', 'update-service.cjs') + '// old'), fs.readFileSync('scripts/desktop-compat.mjs')]));
  fs.writeFileSync(marker, JSON.stringify(old));
  for (const version of ['first', 'next']) {
    fs.writeFileSync(service, '// ' + version);
    assert.equal(prepareRuntime(f).assetHash, old.assetHash);
    acceptRuntime(f);
  }
  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// new renderer');
  assert.notEqual(prepareRuntime(f).assetHash, old.assetHash);
});

test('Windows manual sync skips unchanged builds and reuses the executable for adapter changes', t => {
  const f = fixture(t), src = path.join(f.sourceProject, 'src');
  fs.mkdirSync(path.join(src, 'platform'));
  fs.writeFileSync(path.join(src, 'app-icon.ico'), 'fixture icon');
  fs.writeFileSync(path.join(src, 'platform/windows.cjs'), 'fixture Windows adapter');
  fs.writeFileSync(path.join(src, 'platform/windows-icon.ps1'), 'fixture icon writer');
  let finalizations = 0;
  const platform = { ...f.platform, finalizeRuntime() { finalizations++; } };
  build(f.source, '7.40.20');
  prepareRuntime({ ...f, platform }); acceptRuntime({ ...f, platform });

  const options = { ...f, platform, syncOriginal: true };
  const marker = fs.readFileSync(path.join(f.root, 'prepared.json'));
  assert.equal(prepareRuntime({ ...options, copy: () => assert.fail('unchanged runtime was copied') }).updateStatus, 'current');
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'prepared.json')), marker);
  assert.equal(finalizations, 1);

  fs.writeFileSync(path.join(src, 'desktop-hook.cjs'), '// updated adapter');
  assert.equal(prepareRuntime(options).executableReused, true);
  assert.equal(finalizations, 1);
  acceptRuntime({ ...f, platform });

  const originalExecutable = path.join(f.source, 'Notion.exe');
  fs.writeFileSync(originalExecutable, 'changed executable');
  const newer = new Date(Date.now() + 1000);
  fs.utimesSync(originalExecutable, newer, newer);
  assert.equal(prepareRuntime(options).updateStatus, 'prepared');
  assert.equal(finalizations, 2);
  assert.equal(fs.readFileSync(path.join(f.root, 'runtime/Notion.exe'), 'utf8'), 'changed executable');
  acceptRuntime({ ...f, platform });
  assert.equal(prepareRuntime(options).updateStatus, 'current');
  assert.equal(finalizations, 2);
});

test('isolated runtimes omit the official installer feed so they cannot replace ordinary Notion shortcuts', t => {
  const f = fixture(t); build(f.source, '7.40.20');
  const feed = path.join(f.source, 'resources/app-update.yml');
  fs.writeFileSync(feed, 'provider: generic\nurl: https://fixture.invalid/official-installer');
  const before = fs.readFileSync(feed);
  prepareRuntime(f);
  assert.equal(fs.existsSync(path.join(f.root, 'runtime/resources/app-update.yml')), false);
  assert.deepEqual(fs.readFileSync(feed), before);
});
test('an interrupted validation rolls back once and prevents automatic reinstallation of the rejected build', t => {
  const f = fixture(t); build(f.source, '7.40.20'); prepareRuntime(f); acceptRuntime(f);
  build(f.source, '7.40.21'); prepareRuntime(f);
  const resumed = prepareRuntime(f); assert.equal(resumed.version, '7.40.20'); assert.equal(resumed.updateStatus, 'held');
});

test('Windows synchronizes Notion 7.46.1 without a session-created listener in its main bundle', t => {
  const f = fixture(t);
  build(f.source, '7.41.0');
  prepareRuntime(f);
  acceptRuntime(f);

  build(f.source, '7.46.1', main.replace('"session-created",', ''), { devDependencies: { electron: '45.3.1' } });
  const status = updateStatus(f);
  assert.equal(status.originalVersion, '7.46.1', status.message);
  assert.equal(status.prototypeVersion, '7.41.0');
  assert.equal(status.available, true);
  assert.equal(prepareRuntime({ ...f, syncOriginal: true }).version, '7.46.1');
  assert.equal(updateStatus(f).previousVersion, '7.41.0');
});

test('Windows detects and stages Notion 7.48.0 using the installed Electron version without devDependencies', t => {
  const f = fixture(t);
  build(f.source, '7.46.1', main, { devDependencies: { electron: '45.3.1' } });
  prepareRuntime(f); acceptRuntime(f);
  build(f.source, '7.48.0', main, { main: './.webpack/main/index.js', devDependencies: undefined });
  fs.writeFileSync(path.join(f.source, 'version'), '45.3.1\r\n');
  const status = updateStatus(f);
  assert.equal(status.originalVersion, '7.48.0', status.message);
  assert.equal(status.available, true);
  const prepared = prepareRuntime(f);
  assert.equal(prepared.version, '7.48.0', prepared.message);
  assert.equal(prepared.pendingValidation, true);
  assert.equal(updateStatus(f).previousVersion, '7.46.1');
  rollbackRuntime(f);
  assert.equal(updateStatus(f).prototypeVersion, '7.46.1');
});

test('Windows keeps the validated runtime when Electron evidence is missing, malformed, unsupported or conflicting', t => {
  const f = fixture(t);
  build(f.source, '7.46.1'); prepareRuntime(f); acceptRuntime(f);
  const marker = path.join(f.root, 'prepared.json'), before = fs.readFileSync(marker);
  const version = path.join(f.source, 'version');
  build(f.source, '7.48.0', main, { devDependencies: undefined });
  for (const value of [undefined, '', '45.invalid', '45.3.1\n46.0.0', '46.0.0']) {
    if (value !== undefined) fs.writeFileSync(version, value);
    const status = updateStatus(f);
    assert.equal(status.compatible, false);
    assert.match(status.message, value === '46.0.0' ? /Electron 主版本/ : /无法确认.*Electron/);
    assert.equal(prepareRuntime(f).updateStatus, 'blocked');
  }
  fs.writeFileSync(version, '45.3.1');
  build(f.source, '7.48.0', main, { devDependencies: { electron: '46.0.0' } });
  assert.equal(prepareRuntime(f).updateStatus, 'blocked');
  build(f.source, '7.48.0', main, { devDependencies: { electron: '44.9.1' } });
  assert.match(updateStatus(f).message, /版本信息不一致/);
  assert.equal(prepareRuntime(f).updateStatus, 'blocked');
  assert.deepEqual(fs.readFileSync(marker), before);
});

test('Windows rejects a changed source or staged Electron version before swapping runtimes', t => {
  const f = fixture(t);
  build(f.source, '7.46.1'); prepareRuntime(f); acceptRuntime(f);
  build(f.source, '7.48.0', main, { devDependencies: undefined });
  for (const changeSource of [false, true]) {
    fs.writeFileSync(path.join(f.source, 'version'), '45.3.1');
    const result = prepareRuntime({ ...f, copy(from, to) {
      fs.cpSync(from, to, { recursive: true });
      if (from === f.source) fs.writeFileSync(path.join(changeSource ? from : to, 'version'), '46.0.0');
    } });
    assert.equal(result.updateStatus, 'blocked');
    assert.match(result.message, changeSource ? /准备期间发生变化/ : /暂存.*版本不一致/);
    assert.equal(result.version, '7.46.1');
    assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('runtime-staging-')), false);
  }
});

test('changed hook boundaries, Electron major versions and path traversal are rejected', () => {
  const make = (metadata, code = main) => asar({ 'package.json': JSON.stringify({ name: 'Notion', productName: 'Notion', version: '7.50.0', main: './.webpack/main', devDependencies: { electron: '44.9.1' }, ...metadata }), '.webpack/main/index.js': code });
  const windows = platformModule.createDesktopPlatform({ id: 'win32' }).compatibility;
  const mac = platformModule.createDesktopPlatform({ id: 'darwin', arch: 'arm64' }).compatibility;
  assert.throws(() => inspectDesktop(make({}, main.replace('protocol.handle', 'different API')), windows), /接入点/);
  assert.throws(() => inspectDesktop(make({ devDependencies: { electron: '46.0.0' } }), windows), /Electron/);
  assert.throws(() => inspectDesktop(make({ devDependencies: { electron: '46.0.0' } }), mac), /Electron/);
  assert.throws(() => inspectDesktop(make({ main: '../outside.js' }), windows), /启动入口/);
});
test('live prototypes and concurrent launchers are never overwritten', t => {
  const f = fixture(t), platform = f.platform;
  // This test runner stands in for the live runtime, so identify its actual
  // executable rather than treating any process with this PID as Notion.
  f.platform = { ...platform, runtimeLayout: root => ({ ...platform.runtimeLayout(root), executable: process.execPath }) };
  build(f.source, '7.40.20'); fs.writeFileSync(path.join(f.root, 'control.json'), JSON.stringify({ pid: process.pid }));
  assert.throws(() => prepareRuntime(f), /尚未退出/); assert.equal(fs.existsSync(path.join(f.root, 'runtime')), false);
  const release = launchLock(f.root); assert.throws(() => launchLock(f.root), /正在准备启动/); release(); launchLock(f.root)();
});

test('a stale control PID reused by an unrelated process does not prevent Windows startup', { skip: process.platform !== 'win32' && 'platform:win32' }, t => {
  const f = fixture(t); build(f.source, '7.40.20');
  // The Node test runner is alive, but is not this isolated Notion executable.
  fs.writeFileSync(path.join(f.root, 'control.json'), JSON.stringify({ pid: process.pid }));
  const prepared = prepareRuntime(f);
  assert.equal(prepared.updateStatus, 'prepared');
  assert.equal(fs.existsSync(path.join(f.root, 'runtime/Notion.exe')), true);
});

test('an untracked Windows runtime process blocks the swap with recovery guidance and updates resume after it exits', { skip: process.platform !== 'win32' && 'platform:win32' }, async t => {
  const f = fixture(t); build(f.source, '7.40.20'); prepareRuntime(f); acceptRuntime(f);
  const runtime = path.join(f.root, 'runtime');
  const archive = fs.readFileSync(path.join(runtime, 'resources/app.asar'));
  const prepared = fs.readFileSync(path.join(f.root, 'prepared.json'));
  // Desktop launches use the runtime as cwd. A surviving process keeps it
  // locked on Windows even when the old control.json process has exited.
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); process.send({ ready: true });'], { cwd: runtime, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    await once(worker, 'message');
    build(f.source, '7.40.21');
    const blocked = prepareRuntime(f);
    assert.equal(blocked.updateStatus, 'blocked');
    assert.match(blocked.message, /运行目录.*占用.*退出/s);
    assert.doesNotMatch(blocked.message, /EBUSY|EPERM|EACCES/);
    assert.deepEqual(fs.readFileSync(path.join(runtime, 'resources/app.asar')), archive);
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'prepared.json')), prepared);
    assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('runtime-staging-')), false);
  } finally {
    if (worker.exitCode === null) { const exited = once(worker, 'exit'); worker.kill(); await exited; }
  }
  assert.equal(prepareRuntime(f).updateStatus, 'prepared');
  acceptRuntime(f);
  assert.equal(updateStatus(f).prototypeVersion, '7.40.21');
});
test('startup validation requires the expected process and a ready isolated window', async t => {
  const f = fixture(t), pid = process.pid; fs.writeFileSync(path.join(f.root, 'control.json'), JSON.stringify({ pid, port: 12345, token: 'fixture-only' }));
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response(JSON.stringify({ pid, appReady: true, windows: [{}] })); };
  assert.equal(await waitForRuntime({ root: f.root, pid, fetchImpl }), true); assert.equal(calls, 1);
  assert.equal(await waitForRuntime({ root: f.root, pid, fetchImpl, alive: () => false }), false);
  assert.equal(await waitForRuntime({ root: f.root, pid: undefined, fetchImpl }), false);
});

test('shared updater stages a bundle layout and finalizes patched files before promotion; failed finalization preserves the working version', t => {
  const f = fixture(t), windows = platformModule.createDesktopPlatform({ id: 'win32' });
  // A synthetic enabled adapter exercises the common seam, not a claim that
  // actual macOS binaries, symlinks, Keychain or signing have been validated.
  const layout = appRoot => ({ appRoot, executable: path.join(appRoot, 'Contents/MacOS/Notion'), resources: path.join(appRoot, 'Contents/Resources'), archive: path.join(appRoot, 'Contents/Resources/app.asar') });
  const runtimeLayout = root => layout(path.join(root, 'Notion.app'));
  let finalized = 0, failSigning = false;
  const platform = { ...windows, id: 'fixture-bundle', installationLayout: layout, runtimeLayout,
    findInstallation: candidate => fs.existsSync(layout(candidate).archive) ? layout(candidate) : null,
    stageInstallation({ source, container, copy }) { const target = runtimeLayout(container); copy(source.appRoot, target.appRoot); return target; },
    finalizeRuntime(staged) {
      assert.ok(staged.appRoot.endsWith('Notion.app'));
      assert.ok(readArchive(fs.readFileSync(staged.archive)).read('.webpack/main/index.js').toString().startsWith('require(require('));
      assert.equal(fs.existsSync(path.join(staged.resources, 'notion-switch/desktop-hook.cjs')), true);
      finalized++; if (failSigning) throw Error('fixture signing failure');
    }
  };
  function bundleBuild(version) {
    const temp = path.join(f.sourceProject, 'build'); build(temp, version);
    fs.mkdirSync(layout(f.source).resources, { recursive: true }); fs.mkdirSync(path.dirname(layout(f.source).executable), { recursive: true });
    fs.copyFileSync(path.join(temp, 'resources/app.asar'), layout(f.source).archive);
    fs.copyFileSync(path.join(temp, 'Notion.exe'), layout(f.source).executable);
  }
  const options = { ...f, platform };
  bundleBuild('7.40.20'); assert.equal(prepareRuntime(options).platform, 'fixture-bundle'); acceptRuntime(options);
  const archive = runtimeLayout(path.join(f.root, 'runtime')).archive, original = fs.readFileSync(archive);
  assert.equal(prepareRuntime(options).updateStatus, 'current'); assert.equal(finalized, 1);
  bundleBuild('7.40.21'); failSigning = true;
  assert.equal(prepareRuntime(options).updateStatus, 'blocked'); assert.deepEqual(fs.readFileSync(archive), original);
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('runtime-staging-')), false);
  failSigning = false; prepareRuntime({ ...options, force: true }); acceptRuntime(options);
  assert.equal(updateStatus(options).prototypeVersion, '7.40.21'); rollbackRuntime(options);
  assert.deepEqual(fs.readFileSync(archive), original);
});
