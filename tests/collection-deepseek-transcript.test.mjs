import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { CollectionMedia } = require('../src/collection/media.cjs');
const { CollectionService } = require('../src/collection/service.cjs');
const { preferences } = require('../src/collection/model.cjs');

function fixture(t, respond = number => Response.json({ text: '第' + number + '段' })) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-asr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'provider.local.json'), JSON.stringify({ mode: 'mock', keySource: 'local' }));
  const key = path.join(root, 'deepseek-api-key.txt');
  fs.writeFileSync(key, 'fixture-only');
  const commands = [], requests = [], local = [];
  const asset = { kind: 'video', audio: true, path: path.join(root, 'source.mp4'), duration: 121.5 };
  const media = new CollectionMedia({ root, platform: 'win32', binaries: { find: () => 'ffmpeg' },
    operator: { async transcribeFile({ source }) {
      local.push(source);
      return { complete: true, device: 'cuda', text: '本地完整稿' };
    } },
    runImpl: async (_file, args, options) => {
      commands.push({ args, options });
      const pcm = Buffer.alloc(3200);
      pcm.writeFloatLE(.4);
      return { stdout: pcm };
    },
    fetchImpl: async (url, request) => {
      requests.push({ url, request });
      return respond(requests.length, request);
    }
  });
  return { root, key, media, asset, commands, requests, local };
}

test('collection persists only the chosen engine across restarts and rejects unknown engines', async t => {
  const { root, media } = fixture(t);
  const start = () => new CollectionService({ root, media, browser: {}, notion: {} });
  const first = start();
  assert.equal(first.settings.transcriptionEngine, 'local');
  await assert.rejects(first.configure({ transcriptionEngine: 'other' }), /语音识别/);
  await first.configure({ transcriptionEngine: 'deepseek' });
  await first.close();
  const second = start();
  assert.deepEqual(second.settings, preferences({ transcriptionEngine: 'deepseek' }));
  assert.doesNotMatch(fs.readFileSync(second.settingsFile, 'utf8'), /fixture-only/);
  await second.configure({ transcriptionEngine: 'local' });
  await second.close();
  const third = start();
  assert.equal(third.settings.transcriptionEngine, 'local');
  await third.close();
});

test('cloud sends ordered voice-only WAV segments using the existing key and includes the final fraction', async t => {
  const { asset, media, commands, requests, local } = fixture(t);
  const result = await media.transcript(asset, { engine: 'deepseek' });
  assert.equal(result.engine, 'deepseek');
  assert.equal(result.text, '第1段\n\n第2段\n\n第3段');
  assert.deepEqual(local, []);
  assert.deepEqual(commands.map(({ args }) => [args[args.indexOf('-ss') + 1], args[args.indexOf('-t') + 1]]),
    [['0', '60'], ['60', '60'], ['120', '1.5']]);
  for (const { args, options } of commands) {
    assert.equal(args[args.indexOf('-map') + 1], '0:a:0');
    assert.equal(args.at(-1), 'pipe:1');
    assert.equal(options.binaryOutput, true);
  }
  assert.equal(requests.length, 3);
  for (const { url, request } of requests) {
    assert.equal(url, 'https://api.deepseek.com/v1/tools/asr');
    assert.equal(request.headers.Authorization, 'Bearer fixture-only');
    assert.deepEqual([...request.body.keys()], ['file']);
    const file = request.body.get('file');
    assert.equal(file.type, 'audio/wav');
    const bytes = Buffer.from(await file.arrayBuffer());
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(24), 16000);
  }
});

test('encoder padding after a full minute does not trigger a local retranscription', async t => {
  const f = fixture(t);
  const run = f.media.runMedia;
  f.media.runMedia = async (...args) => f.commands.length ? { stdout: Buffer.alloc(0) } : run(...args);
  const result = await f.media.transcript({ ...f.asset, kind: 'audio', duration: 60.03 }, { engine: 'deepseek' });
  assert.equal(result.text, '第1段');
  assert.equal(f.requests.length, 1);
  assert.equal(f.local.length, 0);
});

test('failure midway through audio replaces all partial text locally without changing the next request', async t => {
  const f = fixture(t, n => {
    if (n === 2) throw Error('disconnected');
    return Response.json({ text: '线上稿' });
  });
  const progress = [], options = { engine: 'deepseek', progress: msg => progress.push(msg) };
  const audio = { ...f.asset, kind: 'audio', path: path.join(f.root, 'source.mp3') };
  const result = await f.media.transcript(audio, options);
  assert.equal(result.text, '本地完整稿');
  assert.equal(result.operator.complete, true);
  assert.deepEqual(f.local, [audio.path]);
  assert.equal(f.requests.length, 2);
  assert.ok(progress.some(line => line.includes('已切换到本地')));
  assert.equal((await f.media.transcript({ ...audio, duration: 2 }, options)).text, '线上稿');
  assert.equal(f.local.length, 1);
});

test('local default, missing key, no audio stream and silence do not send audio', async t => {
  const f = fixture(t);
  assert.equal((await f.media.transcript(f.asset)).device, 'cuda');
  assert.equal((await f.media.transcript({ ...f.asset, audio: false }, { engine: 'deepseek' })).text, '');
  f.media.runMedia = async () => ({ stdout: Buffer.alloc(3200) });
  assert.equal((await f.media.transcript(f.asset, { engine: 'deepseek' })).engine, 'deepseek');
  fs.unlinkSync(f.key);
  assert.equal((await f.media.transcript(f.asset, { engine: 'deepseek' })).device, 'cuda');
  assert.equal(f.requests.length, 0);
  assert.equal(f.local.length, 2);
});

test('cancelling cloud transcription never starts the local model', async t => {
  const controller = new AbortController();
  const f = fixture(t, () => { controller.abort(); throw controller.signal.reason; });
  await assert.rejects(f.media.transcript(f.asset, { engine: 'deepseek', signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.requests.length, 1);
  assert.equal(f.local.length, 0);
});
