import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../src/collection/media.cjs', import.meta.url));
const { downloadError } = require('./download-error.cjs');

test('downloader errors distinguish network, verification and access restrictions without inventing missing logins', () => {
  for (const detail of ['HTTP Error 502: Bad Gateway', 'HTTP Error 403: Forbidden', 'Requested format is not available', 'yt-dlp not found']) {
    const error = downloadError({ error: detail }); assert.match(error.message, /媒体下载失败/); assert.ok(error.message.includes(detail)); assert.doesNotMatch(error.message, /登录/);
  }
  assert.match(downloadError({ error: "Sign in to confirm you're not a bot" }).message, /完成原站验证/);
  assert.match(downloadError({ error: 'This is a private video. Sign in to view' }).message, /账号是否有权限/);
  const text = downloadError({ error: 'HTTP 403 https://example.com/video?token=private\nCookie: session=private\nAuthorization: Bearer private' }).message;
  assert.doesNotMatch(text, /token=private|session=private|Bearer private/);
});

function acquisition(t, result) {
  const parent = path.resolve(import.meta.dirname, '../.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'test-download-error-'));
  t.after(() => { assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(parent)); fs.rmSync(directory, { recursive: true }); });
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(new URL('../src/collection/media.cjs', import.meta.url), 'utf8'), {
    module, __dirname: path.resolve(import.meta.dirname, '../src/collection'), URL, fetch: () => {}, process: { platform: 'win32' },
    require: name => name === './process.cjs' ? { nodeExecutable: () => '/node', workerEnvironment: () => ({}),
      run: async () => ({ stdout: JSON.stringify(result) }) } : require(name)
  });
  const media = new module.exports.CollectionMedia({ root: parent, binaries: { directory: parent }, browser: { downloadConfig: async () => ({}) } });
  return { media, directory };
}
test('media acquisition preserves the worker failure instead of replacing it with a login prompt', async t => {
  const { media, directory } = acquisition(t, { ok: false, files: [], error: 'HTTP Error 502: Bad Gateway' });
  await assert.rejects(media.acquire({ kind: 'video', url: 'https://www.youtube.com/watch?v=fixture' }, directory), error => /HTTP Error 502/.test(error.message) && !/登录/.test(error.message));
});

test('YouTube retries check measured length against matching source metadata and still reject truncated files', async t => {
  const file = { type: 'video', sourceDuration: 112 };
  const { media, directory } = acquisition(t, { ok: true, files: [file] });
  file.path = path.join(directory, 'media.mp4');
  fs.writeFileSync(file.path, 'fixture');
  const node = { kind: 'video', platform: 'youtube', url: 'https://www.youtube.com/watch?v=sample01234', duration: 192.041, expectedAudio: true };
  media.probe = async () => ({ video: true, audio: true, duration: 111.9 });
  assert.equal((await media.acquire(node, directory)).duration, 111.9);
  await assert.rejects(media.acquire({ ...node, platform: 'other' }, directory), /短于原始媒体/);
  delete file.sourceDuration;
  await assert.rejects(media.acquire(node, directory), /短于原始媒体/);
  file.sourceDuration = 112;
  media.probe = async () => ({ video: true, audio: true, duration: 65 });
  await assert.rejects(media.acquire({ ...node, duration: 30 }, directory), /短于原始媒体/);
  media.probe = async () => ({ video: true, audio: false, duration: 112 });
  await assert.rejects(media.acquire(node, directory), /缺少音轨/);
});
