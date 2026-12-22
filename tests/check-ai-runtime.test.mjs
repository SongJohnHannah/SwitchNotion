import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import platformModule from '../src/platform/index.cjs';
import macAdapter from '../src/macos-adapter-loader.cjs';
import { checkAiRuntime } from '../scripts/check-ai-runtime.mjs';
const sourceFiles = ['desktop-hook.cjs', 'client-compat.cjs', 'native-inline.cjs', 'native-mock.cjs', 'compat/inline-documents.cjs'];
function fixture(t, id = 'darwin', explicit = true) {
  const parent = path.resolve('.notion-switch'), base = fs.mkdtempSync(path.join(parent, 'test-ai-runtime-'));
  t.after(() => { assert.equal(path.dirname(base), parent); fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });
  const projectDirectory = path.join(base, '项目 空格'), root = explicit ? path.join(base, '用户 甲', 'Library', 'Application Support', 'Switch Notion') : path.join(projectDirectory, '.notion-switch', ...(id === 'darwin' ? ['mac-arm64'] : []));
  const platform = platformModule.createDesktopPlatform({ id, arch: id === 'darwin' ? 'arm64' : 'x64', env: {}, home: base, execFileSync: () => assert.fail('No system commands') });
  const target = path.join(platform.runtimeLayout(path.join(root, 'runtime')).resources, 'notion-switch');
  const write = (base, name, data) => { const file = path.join(base, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
  const source = path.join(projectDirectory, 'src');
  for (const name of sourceFiles) for (const folder of [source, target]) write(folder, name, 'synthetic source ' + name);
  for (const folder of [source, target]) {
    write(folder, 'vendor/document-parser.manifest.json', JSON.stringify([{ name: 'unpdf', files: [{ file: 'dist/pdfjs.mjs' }] }]));
    write(folder, 'vendor/web-parser.manifest.json', JSON.stringify([{ name: 'entities', files: [{ file: 'lib/index.js' }] }]));
    write(folder, 'vendor/unpdf/dist/pdfjs.mjs', 'synthetic PDF resource'); write(folder, 'vendor/entities/lib/index.js', 'synthetic HTML resource');
  }
  write(root, 'prepared.json', JSON.stringify({ platform: id }));
  return { projectDirectory, root, platform, env: {}, source, target, write };
}

for (const id of ['darwin', 'win32']) test(`read-only AI disk comparison uses ${id} runtime layout and explicit Unicode profile`, async t => {
  const f = fixture(t, id), readOnly = { ...fs, writeFileSync: () => assert.fail('Read-only audit cannot write'), mkdirSync: () => assert.fail('Read-only audit cannot prepare a runtime') };
  const report = await checkAiRuntime({ ...f, fsImpl: readOnly, fetchImpl: () => assert.fail('No control record, no network') });
  assert.equal(report.ok, true); assert.equal(report.filesCompared, sourceFiles.length + 4); assert.equal(report.identical, report.filesCompared); assert.equal(report.control.reachable, false);
});

test('Mac source mode defaults to its own mac-arm64 state instead of the Windows project profile', async t => {
  const f = fixture(t, 'darwin', false), { root, ...args } = f;
  assert.equal((await checkAiRuntime(args)).ok, true);
  assert.equal((await checkAiRuntime({ ...args, env: { NOTION_SWITCH_ROOT: root } })).ok, true);
});

async function macSnapshot(t) {
  const f = fixture(t), loader = 'macos-adapter-loader.cjs';
  const staging = path.join(f.root, 'staging');
  f.write(f.source, loader, 'signed loader');
  f.write(f.projectDirectory, 'scripts/desktop-compat.mjs', 'compatibility');
  // Node 22.22.3 on Windows can crash in cpSync on these Unicode paths.
  await fs.promises.cp(f.source, path.join(staging, 'src'), { recursive: true });
  f.write(staging, 'desktop-compat.mjs', 'compatibility');
  const adapterHash = macAdapter.adapterDigest(staging);
  const snapshot = path.join(f.root, 'adapters', adapterHash);
  // Windows may temporarily deny renaming a newly populated directory.
  await fs.promises.cp(staging, snapshot, { recursive: true });
  fs.rmSync(f.target, { recursive: true, maxRetries: 5 });
  f.write(f.target, loader, 'signed loader');
  const prepared = { platform: 'darwin', runtime: path.join(f.root, 'runtime'), adapterHash,
    macBootstrapHash: createHash('sha256').update('signed loader').digest('hex') };
  f.write(f.root, 'prepared.json', JSON.stringify(prepared));
  return { ...f, snapshot, prepared, loader };
}

test('Mac checks the selected snapshot, its compatibility script and the separately bundled loader', async t => {
  const f = await macSnapshot(t);
  const report = await checkAiRuntime(f);
  assert.equal(report.ok, true);
  assert.equal(report.identical, sourceFiles.length + 7);
  f.write(f.source, 'desktop-hook.cjs', 'new hook');
  f.write(f.projectDirectory, 'scripts/desktop-compat.mjs', 'new compatibility');
  f.write(f.target, f.loader, 'modified loader');
  const stale = await checkAiRuntime(f);
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.changed, ['desktop-hook.cjs', 'bundle/' + f.loader, 'scripts/desktop-compat.mjs']);
});

test('Mac never falls back to bundled files for an invalid snapshot or version pointer', async t => {
  const f = await macSnapshot(t);
  await fs.promises.cp(f.source, f.target, { recursive: true });
  // The bundled copy must be a viable fallback for this test to catch accidental use.
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'desktop-hook.cjs')), fs.readFileSync(path.join(f.source, 'desktop-hook.cjs')));
  f.write(f.snapshot, 'src/desktop-hook.cjs', 'tampered hook');
  const damaged = await checkAiRuntime(f);
  assert.equal(damaged.ok, false);
  assert.match(damaged.action, /快照/);
  f.write(f.root, 'prepared.json', JSON.stringify({ ...f.prepared, adapterHash: '../outside' }));
  assert.equal((await checkAiRuntime(f)).ok, false);
});

test('missing modules and resource-only changes are reported without overwriting the current runtime', async t => {
  const f = fixture(t); fs.unlinkSync(path.join(f.target, 'native-inline.cjs')); f.write(f.target, 'vendor/unpdf/dist/pdfjs.mjs', 'older PDF resource');
  const report = await checkAiRuntime(f); assert.equal(report.ok, false);
  assert.deepEqual(report.missing, ['native-inline.cjs']); assert.deepEqual(report.changed, ['vendor/unpdf/dist/pdfjs.mjs']);
  assert.equal(fs.readFileSync(path.join(f.target, 'vendor/unpdf/dist/pdfjs.mjs'), 'utf8'), 'older PDF resource');
});

test('new source helpers outside the original entry list are included before synchronization can pass', async t => {
  const f = fixture(t); f.write(f.source, 'future/new-reference-helper.cjs', 'synthetic future source');
  const report = await checkAiRuntime(f); assert.equal(report.ok, false); assert.deepEqual(report.missing, ['future/new-reference-helper.cjs']);
});

test('matching files without a valid runtime marker cannot claim that the isolated program is ready', async t => {
  const f = fixture(t); fs.unlinkSync(path.join(f.root, 'prepared.json'));
  const report = await checkAiRuntime({ ...f, fetchImpl: () => assert.fail('No valid runtime marker, no control query') });
  assert.equal(report.identical, report.filesCompared); assert.equal(report.ok, false); assert.equal(report.runtimeRecordValid, false);
});

test('a copied Windows profile on Mac cannot connect to its old control record or claim a matching runtime', async t => {
  const f = fixture(t); f.write(f.root, 'prepared.json', JSON.stringify({ platform: 'win32' }));
  f.write(f.root, 'control.json', JSON.stringify({ port: 12345, token: 'a'.repeat(64) }));
  const report = await checkAiRuntime({ ...f, fetchImpl: () => assert.fail('Wrong-platform state must not connect') });
  assert.equal(report.ok, false); assert.equal(report.runtimePlatformMatches, false);
});

test('live status is a fixed authenticated GET, reports only safe fields and never requests quit or restart', async t => {
  const f = fixture(t), token = 'b'.repeat(64); f.write(f.root, 'control.json', JSON.stringify({ port: 12345, token }));
  const report = await checkAiRuntime({ ...f, fetchImpl: async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:12345/status'); assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error'); assert.equal(options.headers.authorization, 'Bearer ' + token);
    return new Response(JSON.stringify({ appReady: true, activeTurns: 2, compatibility: { unsupportedAssets: ['example'] }, token, privateText: 'must-not-print' }));
  } });
  assert.equal(report.control.activeTurns, 2); assert.equal(report.control.unsupportedFrontendAssets, 1); assert.ok(!JSON.stringify(report).includes(token)); assert.ok(!JSON.stringify(report).includes('must-not-print'));
});

test('invalid manifests and relative profile arguments fail without reading outside declared source directories', async t => {
  const f = fixture(t); f.write(f.source, 'vendor/document-parser.manifest.json', JSON.stringify([{ name: 'unpdf', files: [{ file: '../../private.txt' }] }]));
  const report = await checkAiRuntime(f); assert.equal(report.ok, false); assert.deepEqual(report.invalidSource, ['vendor/document-parser.manifest.json']);
  assert.ok(!JSON.stringify(report).includes('private.txt')); await assert.rejects(checkAiRuntime({ ...f, root: 'relative-state' }), /绝对路径/);
});
