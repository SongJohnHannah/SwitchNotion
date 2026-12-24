import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), { CollectionBinaries, resolveBinary, assets } = require('../src/collection/binaries.cjs');
const current = assets['win32-x64']['yt-dlp'][1];
const next = '2099.02.01';
const candidate = Buffer.from('new-downloader-fixture');
function release(version, filename = 'yt-dlp.exe') {
  return { draft: false, prerelease: false, immutable: true, tag_name: version, assets: [{
    state: 'uploaded', name: filename, digest: 'sha256:' + createHash('sha256').update(candidate).digest('hex'),
    browser_download_url: 'https://github.com/yt-dlp/yt-dlp/releases/download/' + version + '/' + filename
  }] };
}
function fixture(t, { installed = '2026.07.04', corrupt = false } = {}) {
  const parent = path.resolve(import.meta.dirname, '../.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'test-downloader-version-'));
  t.after(() => { assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(parent)); fs.rmSync(root, { recursive: true }); });
  const original = assets['win32-x64']['yt-dlp'], bytes = Buffer.from('verified-downloader-fixture');
  assets['win32-x64']['yt-dlp'] = [...original.slice(0, 3), createHash('sha256').update(bytes).digest('hex')];
  t.after(() => { assets['win32-x64']['yt-dlp'] = original; });
  const external = path.join(root, 'external-yt-dlp.exe'); fs.writeFileSync(external, 'existing-system-downloader');
  const downloads = [], checks = [], config = { release: release(current) };
  const binaries = new CollectionBinaries({ root, platform: 'win32', arch: 'x64', downloadImpl: async (url, file, options) => {
    if (url === 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest') {
      checks.push(options);
      if (config.offline) throw Error('offline');
      fs.writeFileSync(file, JSON.stringify(config.release));
      return;
    }
    downloads.push({ url, file });
    fs.writeFileSync(file, corrupt ? 'unverified' : url.includes('/' + next + '/') ? candidate : bytes);
    config.afterDownload?.();
  } });
  const local = path.join(binaries.directory, 'yt-dlp.exe');
  binaries.find = name => name === 'yt-dlp' ? (fs.existsSync(local) ? local : external) : path.join(root, 'external-ffmpeg.exe');
  binaries.version = async file => file === external ? installed : fs.readFileSync(file).equals(candidate) ? next : original[1];
  return { binaries, downloads, external, local, bytes, checks, config };
}
test('normal downloads never query releases, each failure can check and a manual refresh never downgrades', async t => {
  const f = fixture(t);
  f.config.release = release(next);
  f.binaries.getProxy = () => 'http://127.0.0.1:1234';
  fs.mkdirSync(f.binaries.directory, { recursive: true });
  fs.writeFileSync(f.local, f.bytes);
  fs.writeFileSync(path.join(f.binaries.directory, 'yt-dlp-update.json'), JSON.stringify({ version: current, nextCheck: Date.now() + 60000 }));
  await Promise.all([f.binaries.ensureDownloader(), f.binaries.ensureDownloader()]);
  assert.equal(f.checks.length, 0);
  assert.equal(f.downloads.length, 0);
  assert.equal(await f.binaries.updateAfterFailure(), true);
  assert.equal(f.checks.length, 1);
  assert.equal(f.checks[0].proxy, 'http://127.0.0.1:1234');
  assert.equal(f.downloads.length, 1);
  assert.equal(f.downloads[0].url, f.config.release.assets[0].browser_download_url);
  assert.deepEqual(fs.readFileSync(f.local), candidate);
  await f.binaries.ensureDownloader();
  assert.equal(f.checks.length, 1);
  assert.equal(await f.binaries.updateAfterFailure(), false);
  assert.equal(f.checks.length, 2);
  f.config.release = release(current);
  await f.binaries.prepare({ checkUpdates: 'manual' });
  assert.equal(f.checks.length, 3);
  assert.equal(f.downloads.length, 1, 'never downgrade a newer installation');
  assert.deepEqual(fs.readFileSync(f.local), candidate);
});
test('Mac selects the standalone macOS asset from the same stable release', async t => {
  const f = fixture(t);
  f.binaries.platform = 'darwin';
  f.binaries.arch = 'arm64';
  f.config.release = release(next, 'yt-dlp_macos');
  f.config.release.assets.unshift(release(next).assets[0]);
  assert.equal(await f.binaries.updateAfterFailure(), true);
  assert.equal(f.downloads[0].url, f.config.release.assets[1].browser_download_url);
  assert.deepEqual(fs.readFileSync(path.join(f.binaries.directory, 'yt-dlp')), candidate);
});
test('failed checks, invalid releases and unusable executables leave the working copy intact', async t => {
  for (const reason of ['offline', 'draft', 'prerelease', 'mutable', 'url', 'digest', 'corrupt', 'version']) {
    const f = fixture(t, { corrupt: reason === 'corrupt' });
    const metadata = f.config.release = release(next);
    if (reason === 'offline') f.config.offline = true;
    if (reason === 'draft' || reason === 'prerelease') metadata[reason] = true;
    if (reason === 'mutable') metadata.immutable = false;
    if (reason === 'url') metadata.assets[0].browser_download_url = 'https://example.org/yt-dlp.exe';
    if (reason === 'digest') delete metadata.assets[0].digest;
    if (reason === 'version') f.binaries.version = async () => current;
    fs.mkdirSync(f.binaries.directory, { recursive: true });
    fs.writeFileSync(f.local, f.bytes);
    assert.equal(await f.binaries.updateAfterFailure(), false, reason);
    assert.deepEqual(fs.readFileSync(f.local), f.bytes, reason);
    assert.equal(f.downloads.length, ['corrupt', 'version'].includes(reason) ? 1 : 0, reason);
    assert.deepEqual(fs.readdirSync(f.binaries.directory), ['yt-dlp.exe']);
    await f.binaries.ensureDownloader();
    assert.equal(f.checks.length, 1);
  }
});
test('first use installs the pinned standalone build without querying the release API', async t => {
  const f = fixture(t);
  f.config.offline = true;
  await f.binaries.ensureDownloader();
  assert.equal(f.checks.length, 0);
  assert.deepEqual(fs.readFileSync(f.local), f.bytes);
  assert.ok(f.downloads[0].url.includes('/' + current + '/'));
});
test('cancelling an upgrade never installs the candidate or caches a failed check', async t => {
  const f = fixture(t), controller = new AbortController();
  f.config.release = release(next);
  f.config.afterDownload = () => controller.abort(Error('cancelled'));
  fs.mkdirSync(f.binaries.directory, { recursive: true });
  fs.writeFileSync(f.local, f.bytes);
  await assert.rejects(f.binaries.updateAfterFailure({ signal: controller.signal }), /cancelled/);
  assert.deepEqual(fs.readdirSync(f.binaries.directory), ['yt-dlp.exe']);
  assert.deepEqual(fs.readFileSync(f.local), f.bytes);
});
test('preparing upgrades an older external yt-dlp into the private bin without changing the external installation', async t => {
  const f = fixture(t); await f.binaries.prepare();
  assert.equal(f.downloads.length, 1, 'existence alone must not mark an outdated YouTube downloader ready');
  assert.deepEqual(fs.readFileSync(f.local), f.bytes); assert.equal(fs.readFileSync(f.external, 'utf8'), 'existing-system-downloader');
  assert.equal(path.dirname(f.downloads[0].file), f.binaries.directory);
});
test('an older private build runs without a version probe and upgrades only after failure', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.binaries.directory, { recursive: true });
  fs.writeFileSync(f.local, 'old');
  const version = f.binaries.version;
  f.binaries.version = async () => assert.fail('no version probe before download');
  await f.binaries.ensureDownloader();
  assert.equal(f.downloads.length, 0);
  assert.equal(f.checks.length, 0);
  f.binaries.version = async file => file === f.local ? '2026.10.26' : version(file);
  assert.equal(await f.binaries.updateAfterFailure(), true);
  assert.equal(f.downloads.length, 1);
  assert.deepEqual(fs.readFileSync(f.local), f.bytes);
  assert.equal(assets['darwin-arm64']['yt-dlp'][1], assets['win32-x64']['yt-dlp'][1]);
});
test('a current external downloader is reused without a network download', async t => {
  const f = fixture(t, { installed: assets['win32-x64']['yt-dlp'][1] }); await f.binaries.prepare(); assert.equal(f.downloads.length, 0); assert.equal(fs.existsSync(f.local), false);
});
test('media downloads use the verified standalone distribution even when an external pip executable is current', async t => {
  const f = fixture(t, { installed: assets['win32-x64']['yt-dlp'][1] }); await f.binaries.ensureDownloader();
  assert.equal(f.downloads.length, 1); assert.deepEqual(fs.readFileSync(f.local), f.bytes);
  await f.binaries.ensureDownloader(); assert.equal(f.downloads.length, 1);
});
test('an unverified downloader update is rejected and the existing installation remains intact', async t => {
  const f = fixture(t, { corrupt: true }); await assert.rejects(f.binaries.prepare(), /校验失败/);
  assert.equal(fs.readFileSync(f.external, 'utf8'), 'existing-system-downloader'); assert.equal(fs.existsSync(f.local), false);
});

test('Mac skips non-executable media tools while Windows keeps its executable-extension rules', { skip: process.platform === 'win32' && 'platform:darwin' }, t => {
  const parent = path.resolve('.notion-switch'), root = fs.mkdtempSync(path.join(parent, 'test-media-mode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = 'notion-fixture-media-tool', file = path.join(root, name);
  fs.writeFileSync(file, 'fixture', { mode: 0o600 });
  assert.equal(resolveBinary(name, root, { platform: 'darwin', env: { PATH: '' } }), null);
  fs.chmodSync(file, 0o700);
  assert.equal(resolveBinary(name, root, { platform: 'darwin', env: { PATH: '' } }), file);
  fs.writeFileSync(file + '.exe', 'fixture', { mode: 0o600 });
  assert.equal(resolveBinary(name, root, { platform: 'win32', env: { PATH: '' } }), file + '.exe');
});
