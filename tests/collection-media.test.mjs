import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url), {CollectionMedia} = require('../src/collection/media.cjs'), {createSpeechPlatform} = require('../src/speech/platform.cjs');
test('video production samples the opening every half second and still covers the remainder', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-opening-frames-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const seeks = [];
  const media = new CollectionMedia({ binaries: { find: () => 'ffmpeg' }, runImpl: async (_exe, args) => { seeks.push(Number(args[args.indexOf('-ss') + 1])); } });
  const asset = { kind: 'video', path: path.join(directory, 'video.mp4'), duration: 164 };
  const frames = await media.extractFrames(asset, { style: true });
  assert.deepEqual(frames.slice(0, 40).map(frame => frame.time), Array.from({ length: 40 }, (_, index) => index / 2));
  assert.deepEqual(seeks, frames.map(frame => frame.time));
  assert.ok(frames.at(-1).time >= 160 && frames.at(-1).time < asset.duration);
  assert.ok(frames.length <= 100);
  assert.ok(frames.at(-1).time > 163.5, 'sample the closing state as well as the opening');
  const short = await media.extractFrames({ ...asset, duration: 33.07 }, { style: true });
  assert.ok(short.filter(frame => frame.time >= 20).length >= 26);
  assert.ok(short.at(-1).time > 32.7);
  const long = await media.extractFrames({ ...asset, duration: 2400 }, { style: true });
  assert.ok(long.length <= 100 && long.at(-1).time > 2399.5);
  assert.ok(long.every(({ time }, i) => !i || time > long[i-1].time && time - long[i-1].time < 60));
  assert.deepEqual((await media.extractFrames({ ...asset, duration: .53 }, { style: true })).map(frame => frame.time), [0]);
  assert.deepEqual((await media.extractFrames(asset)).map(frame => frame.time), Array.from({ length: 6 }, (_, index) => index * 164 / 6));
});
test('a local reference image is copied without audio or video probing', async t => {
  const { describeLocal } = require('../src/collection/local-media.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-image-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, '参考图.png');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHioAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(file, bytes);
  const media = new CollectionMedia({ root: directory });
  media.probe = () => assert.fail('images have no audio or video stream to probe');
  const imported = await media.importLocal(describeLocal(file), path.join(directory, 'working'));
  assert.equal(imported.kind, 'image'); assert.deepEqual(fs.readFileSync(imported.path), bytes);
});
test('local Qwen vision sends ordered frames to Ollama and starts the service when it is down', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'notion-switch-vision-')); const first = path.join(directory, '0.jpg'), second = path.join(directory, '1.jpg');
  fs.writeFileSync(first, 'first-frame'); fs.writeFileSync(second, 'second-frame');
  const requests = [], calls = [], progress = [];
  const ollama = { available: async () => false, ensure: async () => { calls.push('ensure'); return 'http://127.0.0.1:21434'; } };
  const media = new CollectionMedia({ ollama, fetchImpl: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return { ok: true, json: async () => ({ message: { content: '第一张和第二张的画面分析' } }) }; } });
  try {
    assert.equal(await media.localVision([{ frame: first, time: 0 }, { frame: second, time: 30 }], undefined, value => progress.push(value), { ocrPaths: new Set([first]) }), '第一张和第二张的画面分析');
    assert.deepEqual(calls, ['ensure']); assert.match(progress.join(' '), /正在启动本机 Ollama/);
    const body = requests[0].body, content = body.messages[0].content;
    assert.equal(requests[0].url, 'http://127.0.0.1:21434/api/chat'); assert.equal(body.model, 'qwen3.8-27b-vl:latest'); assert.equal(body.stream, false);
    assert.deepEqual(body.messages[0].images, [first, second].map(frame => Buffer.from(frame === first ? 'first-frame' : 'second-frame').toString('base64')));
    assert.match(content, /关键帧 1 · 视频时间 0\.0 秒 · 已有本机 OCR 文字/);
    assert.match(content, /关键帧 2 · 视频时间 30\.0 秒 · 无本机 OCR 文字/);
    assert.match(content, /遮罩或叠加的视觉线索/);
    const thinking = new CollectionMedia({ fetchImpl: async () => ({ ok: true, json: async () => ({ message: { content: '', thinking: '思考后的画面描述' } }) }) });
    assert.equal(await thinking.localVision([{ frame: first, time: 0 }]), '思考后的画面描述');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
test('vision only suppresses text transcription for the exact frames covered by OCR', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-frame-coverage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const frames = [1, 2].map(time => ({ time, frame: path.join(directory, time + '.jpg') }));
  for (const item of frames) fs.writeFileSync(item.frame, `frame-${item.time}`);
  const messages = [];
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate(input) { messages.push(input.messages); yield '可见画面'; } };
  const media = new CollectionMedia({ provider });
  media.extractFrames = async () => frames;
  await media.runVision({ kind: 'video' }, { style: true, ocrText: '旧批次已识别文字', recognizedFramePaths: [frames[0].frame, '/old-frame.jpg'] });
  const content = messages[0][1].content;
  assert.match(content[0].text, /每张图都可描述字幕排版/);
  assert.match(content[1].text, /关键帧 1 · 视频时间 1\.0 秒 · 已有本机 OCR 文字/);
  assert.match(content[3].text, /关键帧 2 · 视频时间 2\.0 秒 · 无本机 OCR 文字/);
  assert.equal(content[2].type, 'image_url');
  assert.equal(content[4].type, 'image_url');
  media.ocrEngine = {};
  media.ocrFrames = async () => { throw Error('fixture OCR unavailable'); };
  assert.equal((await media.runVision({ kind: 'video' })).text, '可见画面');
  assert.match(messages[1][1].content[1].text, /无本机 OCR 文字/);
  media.ocrFrames = async () => ({ text: '第二帧字幕', note: '基于两张采样帧。', frames, recognizedFramePaths: [frames[1].frame] });
  await media.runVision({ kind: 'video' }, { onOcr(result) {
    assert.equal(result.text, '第二帧字幕');
    assert.match(result.note, /由画面识别阶段补做/);
    assert.equal(messages.length, 2, 'OCR is persisted before the visual request');
  } });
  assert.match(messages[2][1].content[3].text, /已有本机 OCR 文字/);
});
test('mediaocr extracts frame text while the local model only describes the picture', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'notion-switch-ocr-')); const frame = path.join(directory, '0.jpg');
  fs.writeFileSync(frame, 'frame-bytes');
  const calls = [];
  const media = new CollectionMedia({ ocr: { recognize: async (file, options) => { calls.push({ file, signal: !!options.signal }); return { pages: [{ text: '第一行\n第二行' }] }; } } });
  try {
    assert.equal(media.localOcr, true);
    assert.equal(await media.frameText(frame), '第一行\n第二行');
    assert.equal(await media.frameText(frame, undefined, { recognize: async () => ({ pages: [{ text: '会话文字' }] }) }), '会话文字');
    assert.deepEqual(calls, [{ file: frame, signal: false }]);
    const unavailable = new CollectionMedia({ ocr: { recognize: async () => null } });
    await assert.rejects(unavailable.frameText(frame), /尚未准备/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
test('dense OCR samples short text and keeps the separate times of repeated lines', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-dense-ocr-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const media = new CollectionMedia({ binaries: { find: () => 'ffmpeg' }, ocr: {}, runImpl: async (_exe, args) => {
    assert.match(args[args.indexOf('-vf') + 1], /fps=2:/);
    assert.equal(args[args.indexOf('-frames:v') + 1], '5');
    for (let i = 0; i < 5; i++) fs.writeFileSync(args.at(-1).replace('%05d', String(i).padStart(5, '0')), 'frame');
  } });
  media.recognizeFrameTexts = async () => ['相同', '相同', '短字卡 1280', '', '相同'];
  // The audio stream extends 20 ms beyond the final video frame.
  const result = await media.ocr({ kind: 'video', path: path.join(directory, 'demo.mp4'), duration: 2.52 }, { dense: true });
  assert.equal(result.dense, true);
  assert.match(result.text, /约 0\.0–0\.5、2\.0 秒：相同/);
  assert.match(result.text, /约 1\.0 秒：短字卡 1280/);
  assert.match(result.rawText, /约 2\.0 秒：相同/);
  assert.deepEqual(fs.readdirSync(directory), []);
});
test('sparse long videos seek to the original sampling grid and keep cleanup and abort semantics', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-sparse-ocr-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const asset = { kind: 'video', path: path.join(directory, 'long.mkv'), duration: 16232.5 };
  const seeks = [], batches = [], media = new CollectionMedia({ ocr: {}, binaries: { find: () => 'ffmpeg' },
    runImpl: async (_exe, args) => {
      assert.equal(args[args.indexOf('-frames:v') + 1], '1');
      assert.ok(args.indexOf('-ss') < args.indexOf('-i'));
      seeks.push(Number(args[args.indexOf('-ss') + 1]));
      fs.writeFileSync(args.at(-1), 'frame');
    } });
  media.recognizeFrameTexts = async frames => {
    batches.push(frames.length);
    return frames.map(({ time }) => time > 16200 ? '片尾' : '');
  };
  const result = await media.ocr(asset, { dense: true });
  assert.equal(batches.reduce((a, b) => a + b), 1200);
  assert.ok(batches.every(n => n <= 40));
  assert.deepEqual(seeks, Array.from({ length: 1200 }, (_, i) => i * (asset.duration / 1200)));
  assert.match(result.text, /16205\.4–16219\.0 秒：片尾/);
  const controller = new AbortController(), reason = Error('暂停任务');
  media.runMedia = async () => { controller.abort(reason); throw Error('媒体处理超时'); };
  await assert.rejects(media.ocr(asset, { dense: true, signal: controller.signal }), error => error === reason);
  assert.deepEqual(fs.readdirSync(directory), []);
});
test('dense OCR overlaps one decode with recognition and cleans pending images on failure', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-ocr-pipeline-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const asset = { kind: 'video', path: path.join(directory, 'demo.mp4'), duration: 50 };
  const starts = [], media = new CollectionMedia({ ocr: {}, binaries: { find: () => 'ffmpeg' },
    runImpl: async (_exe, args, { signal }) => {
      starts.push(Number(args[args.indexOf('-ss') + 1]));
      for (let i = 0; i < 40; i++) fs.writeFileSync(args.at(-1).replace('%05d', String(i).padStart(5, '0')), 'frame');
      if (starts.length === 2) await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } });
  media.recognizeFrameTexts = async frames => {
    assert.deepEqual(starts, [0, 20]);
    assert.equal(fs.readdirSync(directory).length, 2);
    assert.ok(frames.every(({ frame }) => fs.existsSync(frame)));
    throw Error('识别失败');
  };
  await assert.rejects(media.ocr(asset, { dense: true }), /0\.0 秒起.*识别失败/);
  assert.deepEqual(fs.readdirSync(directory), []);
});
test('dense OCR rejects partial image batches and invalidates stale text when the source changes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-ocr-change-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const asset = { kind: 'video', path: path.join(directory, 'demo.mp4'), duration: 21 };
  const checkpoint = path.join(directory, 'checkpoint.json'), starts = [];
  fs.writeFileSync(asset.path, 'initial');
  let incomplete = true;
  const media = new CollectionMedia({ ocr: {}, binaries: { find: () => 'ffmpeg' }, runImpl: async (_exe, args) => {
    const start = Number(args[args.indexOf('-ss') + 1]);
    starts.push(start);
    const count = Number(args[args.indexOf('-frames:v') + 1]);
    for (let i = 0; i < count - Number(incomplete && start > 0); i++) {
      fs.writeFileSync(args.at(-1).replace('%05d', String(i).padStart(5, '0')), 'frame');
    }
  } });
  media.recognizeFrameTexts = async frames => frames.map(() => incomplete ? '旧字幕' : '新字幕');
  await assert.rejects(media.ocr(asset, { dense: true, checkpoint }), /20\.0 秒起.*抽帧数量不足/);
  assert.equal(JSON.parse(fs.readFileSync(checkpoint)).texts.length, 40);
  incomplete = false;
  fs.writeFileSync(asset.path, 'replacement');
  const result = await media.ocr(asset, { dense: true, checkpoint });
  assert.deepEqual(starts, [0, 20, 0, 20]);
  assert.match(result.text, /0\.0–20\.5 秒：新字幕/);
  assert.doesNotMatch(result.text, /旧字幕/);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['checkpoint.json', 'demo.mp4']);
});
test('OCR line cleanup joins supported English fragments and preserves conflicting numbers with their times', () => {
  const { organizeOcr } = require('../src/collection/ocr-text.cjs');
  const texts = [
    '直到一切突然改变。\nUNTIL EVERYTHING CHANGES AT\nONCE\n正确率 61%',
    '直到一切突然改变\nUNTIL EVERYTHING CHANGES AT ONCE\n正确率 63%',
    '直到一切突然改变。\nDAY 3O',
    '另一句。',
    '直到一切突然改变。'
  ];
  const result = organizeOcr(texts.map((_, index) => ({ time: index / 2 })), texts, .5);
  assert.match(result.cleaned, /0\.0–1\.0、2\.0 秒：直到一切突然改变。/);
  assert.match(result.cleaned, /0\.0–0\.5 秒：UNTIL EVERYTHING CHANGES AT ONCE/);
  assert.match(result.raw, /CHANGES AT\nONCE/);
  assert.match(result.cleaned, /0\.0 秒：正确率 61% \[待核实\]/);
  assert.match(result.cleaned, /0\.5 秒：正确率 63% \[待核实\]/);
  assert.match(result.cleaned, /1\.0 秒：DAY 3O \[待核实\]/);
  const split = organizeOcr([{ time: 4.5 }, { time: 5 }], [
    'UNTIL EVERYTHING CHANGES AT\nONCE', 'UNTIL EVERY\nTHING CHANGES AT\nONCE'
  ], .5);
  assert.equal(split.cleaned, '视频时间约 4.5–5.0 秒：UNTIL EVERYTHING CHANGES AT ONCE');
});
test('one OCR session is shared across vision runs until it is closed', async () => {
  let opens = 0, closes = 0;
  const session = { recognize: async () => ({ pages: [{ text: '文字' }] }), close: async () => { closes++; } };
  const media = new CollectionMedia({ ocr: { openSession: async () => { opens++; return session; }, recognize: async () => ({ pages: [{ text: '文字' }] }) } });
  const [first, second] = await Promise.all([media.ensureOcrSession(), media.ensureOcrSession()]);
  assert.equal(first, session); assert.equal(second, session); assert.equal(opens, 1);
  assert.equal(await media.ensureOcrSession(), session); assert.equal(opens, 1);
  await media.closeOcrSession(); assert.equal(closes, 1);
  await media.closeOcrSession(); assert.equal(closes, 1);
  assert.equal(await media.ensureOcrSession(), session); assert.equal(opens, 2);
  await media.closeOcrSession();
});

test('OCR sessions pass the worker count and replace a session when the count changes', async () => {
  const opened = [], closed = [];
  const media = new CollectionMedia({ ocr: { openSession: async ({ workers }) => {
    opened.push(workers); return { close: async () => closed.push(workers) };
  } } });
  const [first, second] = await Promise.all([media.ensureOcrSession(undefined, 2), media.ensureOcrSession(undefined, 2)]);
  assert.equal(first, second); assert.deepEqual(opened, [2]);
  await media.ensureOcrSession(undefined, 1); assert.deepEqual(opened, [2, 1]); assert.deepEqual(closed, [2]);
  await media.closeOcrSession(); assert.deepEqual(closed, [2, 1]);
});

test('mediaocr keeps two independent engines for one ordered image batch and closes both once', async () => {
  const { MediaOcr } = require('../src/mediaocr.cjs'); const configs = []; let closes = 0, active = 0, maximum = 0, release;
  const first = new Promise(resolve => { release = resolve; });
  const ocr = new MediaOcr({ root: path.resolve('fixture'), clientFactory: value => {
    const worker = configs.length; configs.push(value);
    return { start: async () => {}, tools: async () => [{ name: 'ocr_image', inputSchema: { properties: { image_paths: {} } } }],
      request: async (_method, { arguments: args }) => {
        active++; maximum = Math.max(maximum, active);
        if (worker === 0) await first; else release();
        active--; return { structuredContent: { errcode: 0, results: args.image_paths.map(file => ({ errcode: 0, text: file })) } };
      }, close: () => { closes++; } };
  } }); ocr.available = () => true;
  const session = await ocr.openSession({ workers: 2 });
  assert.equal(configs.length, 2); assert.ok(configs.every(config => config.args.at(-1) === '1'));
  assert.deepEqual(await session.recognizeMany(['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg']), ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg']);
  assert.equal(maximum, 2); await session.close(); await session.close(); assert.equal(closes, 2);
  await assert.rejects(ocr.openSession({ workers: 5 }), /worker/);
});

for (const workers of [3, 4]) test(workers + ' OCR engines divide the same image batch concurrently and preserve all input positions', async () => {
  const { MediaOcr } = require('../src/mediaocr.cjs'); let started = 0, closed = 0, active = 0, maximum = 0, release;
  const ready = new Promise(resolve => { release = resolve; });
  const ocr = new MediaOcr({ root: path.resolve('fixture'), clientFactory: config => {
    assert.equal(config.args.at(-1), '1'); started++;
    return { start: async () => {}, tools: async () => [{ name: 'ocr_image', inputSchema: { properties: { image_paths: {} } } }],
      request: async (_method, { arguments: args }) => {
        active++; maximum = Math.max(maximum, active); if (active === workers) release(); await ready; active--;
        return { structuredContent: { errcode: 0, results: args.image_paths.map(file => ({ errcode: 0, text: file })) } };
      }, close: () => { closed++; } };
  } }); ocr.available = () => true;
  const session = await ocr.openSession({ workers }), files = Array.from({ length: workers * 2 }, (_, index) => '/' + index + '.jpg');
  assert.deepEqual(await session.recognizeMany(files), files); assert.equal(maximum, workers); assert.equal(started, workers);
  await session.close(); assert.equal(closed, workers);
});

test('a failed OCR instance cancels its peer and closes both engines before reporting failure', async () => {
  const { MediaOcr } = require('../src/mediaocr.cjs'); let created = 0, closed = 0, peerStarted;
  const ready = new Promise(resolve => { peerStarted = resolve; });
  const ocr = new MediaOcr({ root: path.resolve('fixture'), clientFactory: (_config, options) => {
    const worker = created++;
    return { start: async () => {}, tools: async () => [{ name: 'ocr_image', inputSchema: { properties: { image_paths: {} } } }],
      request: async () => {
        if (worker === 0) { await ready; throw Error('native fixture failure'); }
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }); peerStarted();
        });
      }, close: () => { closed++; } };
  } }); ocr.available = () => true;
  const session = await ocr.openSession({ workers: 2 });
  await assert.rejects(session.recognizeMany(['/a.jpg', '/b.jpg']), /MCP 通道/);
  assert.equal(session.closed, true); assert.equal(closed, 2);
  await session.close(); assert.equal(closed, 2);
});

test('a later task can cancel a reused four-engine OCR session and close all of its engines', async () => {
  const { MediaOcr } = require('../src/mediaocr.cjs'); let started = 0, closed = 0, release;
  const ready = new Promise(resolve => { release = resolve; });
  const ocr = new MediaOcr({ root: path.resolve('fixture'), clientFactory: (_config, options) => ({
    start: async () => {}, tools: async () => [{ name: 'ocr_image', inputSchema: { properties: { image_paths: {} } } }],
    request: async () => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      if (++started === 4) release();
    }), close: () => { closed++; }
  }) }); ocr.available = () => true;
  const session = await ocr.openSession({ workers: 4 }), laterTask = new AbortController();
  const pending = session.recognizeMany(Array.from({ length: 8 }, (_, index) => '/' + index + '.jpg'), { signal: laterTask.signal });
  const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  await ready; laterTask.abort(); await rejected;
  assert.equal(closed, 4); assert.equal(session.closed, true); await session.close(); assert.equal(closed, 4);
});

test('a partially initialized OCR pair closes the successful engine and a closed cache is recreated', async () => {
  const { MediaOcr } = require('../src/mediaocr.cjs'); let created = 0, closed = 0;
  const ocr = new MediaOcr({ root: path.resolve('fixture'), clientFactory: () => {
    const worker = created++;
    return { start: async () => { if (!worker) throw Error('start fixture failure'); },
      tools: async () => [{ name: 'ocr_image', inputSchema: { properties: { image_paths: {} } } }], close: () => { closed++; } };
  } }); ocr.available = () => true;
  await assert.rejects(ocr.openSession({ workers: 2 }), /MCP 通道/); assert.equal(closed, 2);
  let opens = 0;
  const media = new CollectionMedia({ ocr: { openSession: async () => { opens++; return { closed: false, close: async () => {} }; } } });
  const session = await media.ensureOcrSession(undefined, 2); session.closed = true;
  assert.notEqual(await media.ensureOcrSession(undefined, 2), session); assert.equal(opens, 2); await media.closeOcrSession();
});
test('mediaocr reuses one client session for every frame', async () => {
  const { MediaOcr } = require('../src/mediaocr.cjs');
  const events = [], requests = [];
  const client = { start: async () => events.push('start'), tools: async () => [{ name: 'ocr_image', inputSchema: { properties: { image_paths: {} } } }],
    request: async (_method, params) => {
      requests.push(params);
      const { image_paths: paths, compact } = params.arguments;
      if (!compact) return { structuredContent: { errcode: 0, text: '位置文字', width: 200, height: 100,
        lines: [{ text: '位置文字', confidence: .95, box: { left: 20, top: 20, right: 80, bottom: 40 } }, { text: '无效坐标', box: { left: 30, right: 10 } }] } };
      return paths.length > 1 ? { structuredContent: { errcode: 0, results: paths.map(() => ({ errcode: 0, text: '多图文字' })) } } : { structuredContent: { errcode: 0, text: '帧文字', confidence: .9 } };
    },
    child: null, close: () => events.push('close') };
  const ocr = new MediaOcr({ root: '/fixture', clientFactory: () => client });
  ocr.available = () => true;
  const session = await ocr.openSession();
  assert.equal((await session.recognize('/a.jpg')).pages[0].text, '帧文字');
  assert.deepEqual(await session.recognizeMany(['/a.jpg', '/b.jpg']), ['多图文字', '多图文字']);
  assert.deepEqual(await session.recognizeMany(['/a.jpg']), ['帧文字']);
  assert.deepEqual(await session.recognizeMany(['/a.jpg'], { positions: true }), [{ text: '位置文字',
    lines: [{ text: '位置文字', confidence: .95, left: .1, top: .2, right: .4, bottom: .4 }] }]);
  await session.close(); await session.close();
  assert.deepEqual(events, ['start', 'close']); assert.equal(requests.length, 4);
  assert.deepEqual(requests[0].arguments, { image_paths: ['/a.jpg'], compact: true });
  assert.deepEqual(requests[1].arguments, { image_paths: ['/a.jpg', '/b.jpg'], compact: true });
  assert.deepEqual(requests[3].arguments, { image_paths: ['/a.jpg'], compact: false });
});
test('nearby OCR confirms chart membership by position and leaves conflicting or unreadable regions unverified', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-neighbors-'));
  t.after(() => fs.rmdirSync(directory));
  const media = new CollectionMedia({ ocr: {} });
  const line = (text, x, y) => ({ text, confidence: .98, left: x - .02, right: x + .02, top: y - .01, bottom: y + .01 });
  const chart = [line('高效用', .16, .24), line('中等效用', .42, .37), line('低效用', .73, .45),
    line('练习测试', .12, .77), line('分散练习', .20, .77), line('精细追问', .34, .77), line('自我解释', .42, .77),
    line('交错练习', .50, .77), line('关键词', .65, .75), line('记忆法', .65, .79), line('反复读', .73, .77), line('总结摘要', .81, .77)];
  const swapped = chart.map(row => row.text === '分散练习' ? { ...row, text: '交错练习' } : row.text === '交错练习' ? { ...row, text: '分散练习' } : row);
  let scanDirectory, times, conflict = false;
  media.extractFrames = async (_asset, options) => {
    scanDirectory = options.directory;
    times = options.times;
    assert.equal(options.maxSide, 1920);
    return times.map((time, index) => {
      const frame = path.join(scanDirectory, `frame-${index}.jpg`);
      fs.writeFileSync(frame, '');
      return { time, frame };
    });
  };
  media.ensureOcrSession = async () => ({
    recognizeMany: async (files, { positions }) => {
      assert.ok(positions);
      return files.map((_, index) => {
        const time = times[index];
        if ([4, 5].includes(time)) return { lines: chart };
        if (conflict && [6, 9].includes(time)) return { lines: swapped };
        if ([142, 143].includes(time)) return { lines: [line('第三，想重读，隔几天再读', .48, .14),
          ...(!conflict ? [line('隔几天再读', .77, .54)] : [])] };
        if (time === 141) return { lines: [line('第三，未经重复的误识别', .77, .54)] };
        return { lines: [] };
      });
    }
  });
  const asset = { path: path.join(directory, 'source.mp4'), duration: 145, kind: 'video' };
  const vision = '**关键帧 1 · 2 秒**\n柱状图分组标签看不清。\n**关键帧 2（139 秒）**\n右卡较暗，内容不可辨。';
  const confirmed = await media.verifyFrameEvidence(asset, { vision });
  assert.equal(confirmed.frames, 13);
  assert.ok(times.every(time => time >= 0 && time < asset.duration));
  assert.match(confirmed.chartProof, /中等效用（3项）：精细追问、自我解释、交错练习；低效用（3项）：关键词记忆法/);
  assert.match(confirmed.text, /142.0 秒（邻帧 OCR）：第三，想重读，隔几天再读/);
  assert.doesNotMatch(confirmed.text, /误识别|待核实/);
  assert.ok(!fs.existsSync(scanDirectory));
  conflict = true;
  const uncertain = await media.verifyFrameEvidence(asset, { vision });
  assert.equal(uncertain.chartProof, '');
  assert.deepEqual(uncertain.unresolved, [{ time: 2, kind: 'chart' }, { time: 139, kind: 'text' }]);
  assert.doesNotMatch(uncertain.text, /误识别/);
  assert.ok(!fs.existsSync(scanDirectory));
  assert.equal((await media.verifyFrameEvidence(asset, { vision: '视频时间 3 秒：无法确认转场方式' })).frames, 0);
  assert.equal((await media.verifyFrameEvidence(asset, { vision: '视频时间 3 秒：字卡文字清楚可辨认' })).frames, 0);
});
test('Ollama unloads the local model when released', async () => {
  const { OllamaService } = require('../src/collection/ollama.cjs');
  const calls = [];
  const service = new OllamaService({ fetchImpl: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return { ok: true }; } });
  service.active = 'http://127.0.0.1:21434';
  await service.unload('qwen3.8-27b-vl:latest');
  assert.deepEqual(calls, [{ url: 'http://127.0.0.1:21434/api/generate', body: { model: 'qwen3.8-27b-vl:latest', keep_alive: 0 } }]);
  calls.length = 0; service.active = ''; await service.unload('qwen3.8-27b-vl:latest'); assert.equal(calls.length, 0);
});
test('Ollama starts on the fallback port when the default port is unavailable', async () => {
  const { OllamaService } = require('../src/collection/ollama.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'notion-switch-ollama-')), executable = path.join(directory, 'ollama.exe');
  fs.writeFileSync(executable, '');
  let fallbackUp = false; const spawned = [];
  const service = new OllamaService({ executable, fetchImpl: async url => ({ ok: url.startsWith('http://127.0.0.1:21434') ? fallbackUp : false }),
    spawnImpl: (file, args, options) => { spawned.push({ file, args, options }); fallbackUp = true; return { unref() {} }; } });
  try {
    assert.equal(await service.ensure(), 'http://127.0.0.1:21434');
    assert.equal(spawned.length, 1); assert.equal(spawned[0].file, executable);
    assert.deepEqual(spawned[0].args, ['serve']); assert.equal(spawned[0].options.detached, true);
    assert.equal(spawned[0].options.cwd, directory);
    assert.equal(spawned[0].options.env.OLLAMA_HOST, '127.0.0.1:21434');
    assert.equal(await service.ensure(), 'http://127.0.0.1:21434'); assert.equal(spawned.length, 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  assert.throws(() => new OllamaService({ executable: '', platform: 'win32', env: {} }).locate(), /未找到 Ollama/);
});
test('local Qwen vision is serialized while cloud vision stays concurrent', async () => {
  const media = new CollectionMedia({});
  let active = 0, max = 0;
  media.runVision = async () => { active++; max = Math.max(max, active); await new Promise(resolve => setTimeout(resolve, 30)); active--; return { text: 'ok' }; };
  await Promise.all([media.vision({ kind: 'video' }, { engine: 'local' }), media.vision({ kind: 'video' }, { engine: 'local' })]);
  assert.equal(max, 1);
  active = 0; max = 0;
  await Promise.all([media.vision({ kind: 'image' }, { engine: 'deepseek' }), media.vision({ kind: 'image' }, { engine: 'deepseek' })]);
  assert.equal(max, 2);
  let calls = 0;
  media.runVision = async () => { if (++calls === 1) throw Error('识别失败'); return { text: '恢复' }; };
  await assert.rejects(media.vision({ kind: 'video' }, { engine: 'local' }), /识别失败/);
  assert.deepEqual(await media.vision({ kind: 'video' }, { engine: 'local' }), { text: '恢复' });
});
test('an incomplete, CPU or degenerate operator result never becomes a collection transcript', async () => {
  for (const result of [{ text: 'partial', complete: false, device: 'cuda' }, { text: 'CPU result', complete: true, device: 'cpu' }, { text: '!'.repeat(224), complete: true, device: 'cuda' }]) {
    let calls = 0;
    const media = new CollectionMedia({ platform: 'win32', operator: { transcribeFile: async () => { calls++; return result; } } });
    await assert.rejects(media.transcript({ path: path.resolve('fixture.mp4'), audio: true }), /AI 总结已暂停/);
    assert.equal(calls, 1);
  }
});
test('explicit CPU profiles never inherit API credentials', () => {
  const platform = createSpeechPlatform({id:'win32',arch:'x64',device:'cpu',env:{DEEPSEEK_API_KEY:'private',NOTION_TOKEN:'private'}});
  assert.equal(platform.profile.device,'cpu');assert.equal(platform.profile.computeType,'int8');assert.equal(platform.withModel('large-v3-turbo').profile.device,'cpu');
  const env=platform.environment('C:\\state');assert.equal(env.NOTION_SWITCH_SPEECH_DEVICE,'cpu');assert.equal(env.DEEPSEEK_API_KEY,undefined);assert.equal(env.NOTION_TOKEN,undefined);
});

test('legacy minute checkpoints are preserved as history and ignored by whole-file operator transcription', async t => {
  const { hash } = require('../src/collection/model.cjs');
  const parent = path.resolve(import.meta.dirname, '../.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'test-gpu-resume-')); t.after(() => { assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(parent)); fs.rmSync(directory, { recursive: true }); });
  const file = path.join(directory, 'original.wav'); fs.writeFileSync(file, 'preserved-media'); const stat = fs.statSync(file), duration = 60;
  const identity = hash(JSON.stringify([stat.size, stat.mtimeMs, duration, 'fixture', 'minute-checkpoints-10s-inference']));
  fs.writeFileSync(path.join(directory, 'transcript-progress.json'), JSON.stringify({ identity, backend: 'cpu', chunks: { 0: '已保存的文字' } }));
  let calls = 0; const media = new CollectionMedia({ platform: 'win32', operator: { transcribeFile: async options => {
    calls++; assert.equal(options.source, file); return { text: '独立算子的完整逐字稿', device: 'cuda', complete: true };
  } }, speech: { probe: () => assert.fail('must not probe the old runtime') } });
  const result = await media.transcript({ path: file, kind: 'audio', bytes: stat.size, duration, audio: true });
  assert.equal(result.text, '独立算子的完整逐字稿'); assert.equal(result.device, 'cuda'); assert.equal(calls, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'transcript-progress.json'))).chunks[0], '已保存的文字');
});

test('expired Xiaohongshu video addresses are refreshed only for the same complete source', async () => {
  const contentId = 'a'.repeat(64), sourceUrl = 'https://www.xiaohongshu.com/explore/1234567890abcdef12345678?xsec_token=fixture';
  for (const document of [
    { incomplete: true, nodes: [{ kind: 'video', platform: 'xiaohongshu', direct: true, contentId }] },
    { incomplete: false, nodes: [{ kind: 'video', platform: 'xiaohongshu', direct: true, contentId: 'b'.repeat(64) }] },
    { incomplete: false, nodes: [{ kind: 'video', platform: 'xiaohongshu', contentId }] }
  ]) {
    let inspected = false;
    const media = new CollectionMedia({ browser: { inspect: async url => { assert.equal(url,sourceUrl); inspected=true; return document; } } });
    await assert.rejects(media.acquire({ kind: 'video', platform: 'xiaohongshu', direct: true, contentId, sourceUrl, url: 'https://sns-video-qc.xhscdn.com/expired.mp4' }, '/unused'), /小红书原视频/);
    assert.equal(inspected,true);
  }
});
