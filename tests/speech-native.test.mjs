import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import native from '../src/speech/native.cjs';
import compatibility from '../src/client-compat.cjs';
import sessions from '../src/meeting-audio.cjs';
import { DeepSeekAsr } from '../src/speech/deepseek-asr.cjs';
import { SpeechSettings } from '../src/speech/settings.cjs';
const W = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
function fixture(t) {
  const calls = []; let leases = 0;
  const provider = { runtime: {}, probe: async () => {}, retain: () => leases++, release: () => leases--,
    transcribe: async ({ pcm }) => { calls.push(pcm); return '离线中英文转写'; } };
  const speech = { enabled: true, provider };
  const service = new native.NativeSpeech({ speech, originAllowed: origin => origin === undefined }); service.transportReady = true;
  service.lifecycleReady = true; service.drainTransportReady = true;
  t.after(() => service.close()); return { service, calls, leases: () => leases };
}
async function client(service) {
  const token = await service.token();
  const ws = new WebSocket(service.endpoint.replace('http:', 'ws:') + '/primus-v8/?EIO=4&transport=websocket&token=' + token.accessToken);
  const messages = [], pending = [];
  ws.addEventListener('message', event => { messages.push(event.data); for (const wake of pending.splice(0)) wake(); });
  await once(ws, 'open');
  const wait = async predicate => {
    const timer = setTimeout(() => { for (const wake of pending.splice(0)) wake(); }, 2000);
    try { for (let tries = 0; tries < 30; tries++) { const found = messages.find(predicate); if (found) return found; await new Promise(resolve => { pending.push(resolve); setTimeout(resolve, 100); }); } throw Error('Missing native audio response'); }
    finally { clearTimeout(timer); }
  };
  const send = (method, id, input = {}) => ws.send('4' + JSON.stringify({ type: '/api/v1/' + method, requestId: id, ...input }));
  return { ws, messages, wait, send };
}
const event = value => { try { return value.startsWith('4') ? JSON.parse(value.slice(1)) : null; } catch { return null; } };
function deepseekFixture(t, fetchImpl) {
  const parent = fs.realpathSync(os.tmpdir()), root = fs.mkdtempSync(path.join(parent, 'meeting-asr-'));
  t.after(() => { assert.equal(path.dirname(fs.realpathSync(root)), parent); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'provider.local.json'), JSON.stringify({ mode: 'mock', keySource: 'local' }));
  fs.writeFileSync(path.join(root, 'deepseek-api-key.txt'), 'fixture-only');
  return { root, deepseekAsr: new DeepSeekAsr({ root, fetchImpl }) };
}
function audioFrame(seconds, level) {
  const pcm = Buffer.alloc(16000 * seconds * 4);
  for (let i = 0; i < pcm.length; i += 4) pcm.writeFloatLE(level, i);
  return pcm;
}

test('DeepSeek handles a full one-hour meeting with ordered segments, silent system audio and a final drain, using only fake HTTP', async t => {
  let uploadedSeconds = 0, requests = 0, largest = 0;
  const { deepseekAsr } = deepseekFixture(t, async (url, request) => {
    assert.equal(url, 'https://api.deepseek.com/v1/tools/asr');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, 'Bearer fixture-only');
    assert.deepEqual([...request.body.keys()], ['file']);
    const file = request.body.get('file'), wav = Buffer.from(await file.arrayBuffer());
    assert.equal(file.type, 'audio/wav'); assert.ok(wav.length <= 8 * 1024 * 1024);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.readUInt16LE(20), 1); assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt32LE(24), 16000); assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    const seconds = (wav.length - 44) / 32000;
    largest = Math.max(largest, seconds); uploadedSeconds += seconds; requests++;
    return Response.json({ text: '模拟会议文字', duration_ms: seconds * 1000 });
  });
  const completed = [], ignored = [];
  const session = new sessions.MeetingAudioSession({ transcriber: 'deepseek', provider: deepseekAsr, emit: event => {
    if (event.transcription?.status === 'complete') completed.push(event);
    if (event.transcription?.status === 'ignore') ignored.push(event);
  } });
  t.after(() => session.close());
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'meeting', rootBlockId: B, spaceId: W });
  const voice = audioFrame(2, .15).toString('base64'), silence = audioFrame(2, 0).toString('base64');
  for (let frame = 0; frame < 1800; frame++) {
    for (const [source, base64Audio] of [['microphone', frame === 2 ? silence : voice], ['system_audio', silence]]) {
      await session.handle({ type: '/api/v1/audioData', requestId: `${source}-${frame}`, blockId: B, spaceId: W, audioSource: source, base64Audio });
    }
  }
  assert.ok(session.sources.get('microphone').segmenter.bytes > 0);
  await session.handle({ type: '/api/v1/drainTranscription', requestId: 'stop' });
  assert.equal(session.failure, null); assert.equal(session.queuedBytes, 0);
  assert.ok(Math.abs(uploadedSeconds - 3600) < 1e-6);
  assert.equal(largest, 20); assert.equal(requests, completed.length);
  assert.ok(completed.every(event => event.audioSource === 'microphone' && event.hasUnreliableTranscriptTiming));
  assert.ok(ignored.every(event => event.audioSource === 'system_audio'));
  assert.ok(completed.slice(1).every((event, index) => event.segmentSortkey > completed[index].segmentSortkey));
  assert.ok(Math.abs(completed.at(-1).transcription.audioEndMs - 3600000) < 1e-5);
  assert.equal(ignored.reduce((sum, event) => sum + event.transcription.audioDuration, 0), 3600);
});

test('the native meeting switches providers only between recordings and the saved choice survives reopening', async t => {
  const calls = [];
  const options = deepseekFixture(t, async (_url, { body }) => {
    calls.push(body.get('file').size);
    return Response.json({ text: 'DeepSeek 模拟转写' });
  });
  options.provider = { status: () => ({ model: 'medium' }), probe: () => assert.fail('Cloud recording must not warm Whisper') };
  const speech = new SpeechSettings(options);
  assert.equal(speech.status().meetingTranscriber, 'local');
  const service = new native.NativeSpeech({ speech, originAllowed: origin => origin === undefined });
  speech.native = service; service.transportReady = service.lifecycleReady = service.drainTransportReady = true;
  t.after(() => service.close());
  assert.equal((await speech.request('speech.transcriber.select', { transcriber: 'deepseek' })).ok, true);
  assert.equal((await speech.request('speech.save', { enabled: true })).ok, true);
  assert.equal(new SpeechSettings(options).status().meetingTranscriber, 'deepseek');
  const c = await client(service); t.after(() => c.ws.close());
  c.send('transcriptionInfo', 'cloud-meeting', { rootBlockId: B, spaceId: W });
  await c.wait(m => event(m)?.requestId === 'cloud-meeting');
  assert.match(event(await c.wait(m => event(m)?.settings))?.settings.transcription_model_detail, /DeepSeek/);
  const blocked = await speech.request('speech.transcriber.select', { transcriber: 'local' });
  assert.equal(blocked.ok, false);
  const base64Audio = audioFrame(1, .15).toString('base64');
  c.send('audioData', 'cloud-mic', { blockId: B, spaceId: W, base64Audio });
  c.send('audioData', 'cloud-system', { blockId: B, spaceId: W, base64Audio, audioSource: 'system_audio' });
  c.send('drainTranscription', 'cloud-stop');
  for (const source of ['microphone', 'system_audio']) {
    const completed = event(await c.wait(m => event(m)?.transcription?.status === 'complete' && event(m)?.audioSource === source));
    assert.equal(completed.transcription.text, 'DeepSeek 模拟转写');
  }
  await c.wait(m => event(m)?.requestId === 'cloud-stop');
  assert.deepEqual(calls, [32044, 32044]);
  const pendingTicket = await service.token();
  assert.equal((await speech.request('speech.transcriber.select', { transcriber: 'local' })).ok, true);
  assert.equal(service.tickets.has(pendingTicket.accessToken), false);
  assert.equal(new SpeechSettings(options).status().meetingTranscriber, 'local');
});

test('DeepSeek API validation rejects missing keys before upload and marks only explicit transient HTTP errors for retry', async t => {
  let status = 401, calls = 0;
  const { root, deepseekAsr } = deepseekFixture(t, async () => { calls++; return new Response('', { status }); });
  const pcm = audioFrame(1, .2);
  await assert.rejects(deepseekAsr.transcribeDetailed({ pcm }), error => /API Key 无效/.test(error.message) && error.retryable === false);
  status = 429;
  await assert.rejects(deepseekAsr.transcribeDetailed({ pcm }), error => error.retryable === true);
  fs.unlinkSync(path.join(root, 'deepseek-api-key.txt'));
  await assert.rejects(deepseekAsr.transcribeDetailed({ pcm }), /请先在配置中心/);
  assert.equal(calls, 2);
});

test('native start returns its token and accepts a microphone connection while the model is still loading', async t => {
  const f = fixture(t); let finish;
  f.service.speech.provider.probe = () => new Promise(resolve => { finish = resolve; });
  const token = await Promise.race([f.service.token(), new Promise((_, reject) => setTimeout(() => reject(Error('Model load blocked recording start')), 500))]);
  assert.equal(typeof token.accessToken, 'string'); assert.equal(f.service.status().warming, true);
  const c = await client(f.service); t.after(() => c.ws.close());
  c.send('transcriptionInfo', 'fast-context', { rootBlockId: B, spaceId: W });
  await c.wait(m => event(m)?.requestId === 'fast-context'); assert.equal(f.leases(), 1); finish();
});

test('native recording cannot start when an unknown client has no verified stop-and-drain adaptation', async t => {
  const f = fixture(t); f.service.lifecycleReady = false;
  await assert.rejects(f.service.token(), /录音组件未就绪/);
  f.service.lifecycleReady = true; f.service.drainTransportReady = false;
  await assert.rejects(f.service.token(), /录音组件未就绪/);
});
test('a crashed transcriber is retried before the recording is marked failed', async () => {
  const events = [], logs = []; let calls = 0;
  const provider = { async transcribeDetailed() { calls++; if (calls === 1) throw Error('离线转写进程已退出。 CUDA error'); return { text: '恢复后的文字', context: '' }; } };
  const session = new sessions.MeetingAudioSession({ provider, emit: value => events.push(value), log: value => logs.push(value), retryDelayMs: 0, crashRetryDelayMs: 0 });
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'context', rootBlockId: B, spaceId: W });
  const pcm = Buffer.alloc(16000 * 4); for (let i = 0; i < pcm.length; i += 4) pcm.writeFloatLE(.1, i);
  await session.handle({ type: '/api/v1/audioData', requestId: 'audio', blockId: B, spaceId: W, base64Audio: pcm.toString('base64') });
  await session.handle({ type: '/api/v1/drainTranscription', requestId: 'drain' });
  const complete = events.find(value => value.transcription?.status === 'complete');
  assert.equal(complete?.transcription.text, '恢复后的文字'); assert.equal(calls, 2); assert.equal(session.failure, null);
  assert.ok(logs.some(value => value.type === 'offline-transcription-retry')); session.close();
});
test('meeting text fixes punctuation and contractions without altering mixed-language terms, numbers or track timing', async t => {
  const events = [];
  const provider = { transcribe: async () => '中文句子 ,  下一句. 他说： What \'s your name? 用 3.5 分钟讲 episodic memory。' };
  const session = new sessions.MeetingAudioSession({ provider, emit: event => events.push(event) });
  t.after(() => session.close());
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'context', rootBlockId: B, spaceId: W });
  await session.handle({ type: '/api/v1/audioData', requestId: 'audio', blockId: B, spaceId: W, audioSource: 'system_audio', base64Audio: audioFrame(1, .1).toString('base64') });
  await session.handle({ type: '/api/v1/drainTranscription', requestId: 'drain' });
  assert.equal(events.find(event => event.settings).settings.max_block_char_size, 320);
  const completed = events.find(event => event.transcription?.status === 'complete');
  assert.equal(completed.transcription.text, '中文句子，下一句。他说：What\'s your name? 用 3.5 分钟讲 episodic memory。');
  assert.equal(completed.audioSource, 'system_audio');
  assert.equal(completed.transcription.audioStartMs, 0);
  assert.equal(completed.transcription.audioEndMs, 1000);
});
test('a transcriber that keeps crashing ends the recording with one explicit error', async () => {
  const events = [], logs = []; let calls = 0;
  const provider = { async transcribeDetailed() { calls++; throw Error('离线转写进程已退出。'); } };
  const session = new sessions.MeetingAudioSession({ provider, emit: value => events.push(value), log: value => logs.push(value), retryDelayMs: 0, crashRetryDelayMs: 0 });
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'context', rootBlockId: B, spaceId: W });
  const pcm = Buffer.alloc(16000 * 4); for (let i = 0; i < pcm.length; i += 4) pcm.writeFloatLE(.1, i);
  await session.handle({ type: '/api/v1/audioData', requestId: 'audio', blockId: B, spaceId: W, base64Audio: pcm.toString('base64') });
  await assert.rejects(session.handle({ type: '/api/v1/drainTranscription', requestId: 'drain' }), /转写失败/);
  assert.equal(calls, 2);
  assert.equal(events.filter(value => value.type === 'openai_error').length, 1);
  assert.ok(logs.some(value => value.type === 'offline-transcription-failed')); session.close();
});
test('background model failure is explicit and releases the native recording rather than leaving a false running state', async t => {
  const f = fixture(t); let fail;
  f.service.speech.provider.probe = () => new Promise((_resolve, reject) => { fail = reject; });
  const c = await client(f.service); t.after(() => c.ws.close());
  c.send('transcriptionInfo', 'context', { rootBlockId: B, spaceId: W }); await c.wait(m => event(m)?.requestId === 'context');
  fail(Error('fixture unavailable model'));
  await c.wait(m => event(m)?.type === 'openai_error'); assert.equal(f.leases(), 0);
});
test('native Engine.IO/Primus transport returns real local transcript events and drains the final short segment once', async t => {
  const f = fixture(t), c = await client(f.service); t.after(() => c.ws.close());
  await c.wait(m => m.startsWith('0'));
  c.send('clientInfo', 'client'); c.send('transcriptionInfo', 'context', { rootBlockId: B, spaceId: W });
  await c.wait(m => event(m)?.requestId === 'context'); assert.equal(f.leases(), 1);
  const pcm = Buffer.alloc(16000 * 4 * 2); for (let i = 0; i < pcm.length; i += 4) pcm.writeFloatLE(.1, i);
  c.send('audioData', 'audio', { blockId: B, spaceId: W, base64Audio: pcm.toString('base64') });
  c.send('audioData', 'audio', { blockId: B, spaceId: W, base64Audio: pcm.toString('base64') });
  c.send('drainTranscription', 'drain');
  const completed = event(await c.wait(m => event(m)?.transcription?.status === 'complete'));
  await c.wait(m => event(m)?.requestId === 'drain');
  assert.equal(completed.transcription.text, '离线中英文转写'); assert.equal(completed.transcription.audioDuration, 2);
  assert.equal(completed.isSegmentComplete, true); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].length, pcm.length); assert.equal(f.leases(), 0);
  c.send('drainTranscription', 'drain'); await c.wait(m => event(m)?.requestId === 'drain'); assert.equal(f.calls.length, 1);
});
test('malformed audio is rejected before reaching the GPU worker', async t => {
  const f = fixture(t), c = await client(f.service); t.after(() => c.ws.close());
  c.send('transcriptionInfo', 'context', { rootBlockId: B, spaceId: W }); await c.wait(m => event(m)?.requestId === 'context');
  c.send('audioData', 'bad', { blockId: B, spaceId: W, base64Audio: 'invalid audio' });
  await c.wait(m => event(m)?.requestId === 'bad' && event(m)?.status === 'error'); assert.equal(f.calls.length, 0);
});
test('meeting capture clips Float32 peaks without losing the frame and still rejects non-finite samples', async t => {
  const saved = [], transcribed = [];
  const session = new sessions.MeetingAudioSession({
    provider: { transcribe: async ({ pcm }) => { transcribed.push(pcm); return '录音峰值测试'; } },
    emit() {},
    recordingFactory: () => ({ write: ({ pcm }) => saved.push(pcm), finish: async () => {}, abort() {} })
  });
  t.after(() => session.close());
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'context', rootBlockId: B, spaceId: W });
  const pcm = audioFrame(1, .25);
  pcm.writeFloatLE(1.2, 0);
  pcm.writeFloatLE(-1.5, 4);
  const packet = { type: '/api/v1/audioData', requestId: 'audio', blockId: B, spaceId: W };
  await session.handle({ ...packet, base64Audio: pcm.toString('base64') });
  for (const sample of [NaN, Infinity, -Infinity]) {
    pcm.writeFloatLE(sample, 0);
    await assert.rejects(session.handle({ ...packet, requestId: 'invalid', base64Audio: pcm.toString('base64') }), /音频采样格式无效/);
  }
  await session.handle({ type: '/api/v1/drainTranscription', requestId: 'drain' });
  assert.equal(saved.length, 1);
  assert.equal(transcribed.length, 1);
  for (const frame of [saved[0], transcribed[0]]) {
    assert.equal(frame.length, pcm.length);
    assert.deepEqual([frame.readFloatLE(0), frame.readFloatLE(4), frame.readFloatLE(8)], [1, -1, .25]);
  }
});
test('silence is finalized as ignore rather than an empty Notion paragraph', async () => {
  const events = []; let writes = 0;
  const session = new sessions.MeetingAudioSession({ provider: { transcribe: async () => '' }, emit: value => events.push(value), onTranscript: () => writes++ });
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'context', rootBlockId: B, spaceId: W });
  await session.handle({ type: '/api/v1/audioData', requestId: 'silence', blockId: B, spaceId: W, base64Audio: Buffer.alloc(16000 * 4).toString('base64') });
  await session.handle({ type: '/api/v1/drainTranscription', requestId: 'drain' });
  const result = events.find(e => e.transcription?.status === 'ignore');
  assert.ok(result); assert.equal(result.isSegmentComplete, true); assert.equal(writes, 0);
  assert.equal(events.some(e => e.transcription?.status === 'complete'), false); session.close();
});
test('a drained recording can start on another page while an active recording cannot switch targets', async () => {
  const events = [], other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const session = new sessions.MeetingAudioSession({ provider: { transcribe: async () => 'text' }, emit: e => events.push(e) });
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'first', rootBlockId: B, spaceId: W });
  await assert.rejects(session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'blocked', rootBlockId: other, spaceId: W }), /活动录音/);
  await session.handle({ type: '/api/v1/drainTranscription', requestId: 'drain' });
  await session.handle({ type: '/api/v1/transcriptionInfo', requestId: 'next', rootBlockId: other, spaceId: W });
  assert.equal(session.context.blockId, other); session.close();
});
test('production origins and loopback policy exclude unrelated sites and preserve other CSP restrictions', () => {
  assert.equal(native.allowedOrigin('https://app.notion.com'), true); assert.equal(native.allowedOrigin('https://www.notion.so'), true);
  for (const value of ['https://attacker.example', 'https://notion.com.attacker.example', 'http://app.notion.com', 'null', undefined]) assert.equal(native.allowedOrigin(value), false);
  const csp = native.loopbackCsp("default-src 'none'; connect-src https://app.notion.com; script-src 'self'", 'http://127.0.0.1:32123');
  assert.ok(csp.includes('ws://127.0.0.1:32123')); assert.ok(csp.includes("script-src 'self'")); assert.ok(!csp.includes('*'));
  assert.throws(() => native.loopbackCsp('default-src none', 'https://attacker.example'));
});
const source = name => { const file = path.resolve('research/.public-assets', name); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null; };
const audio = source('17521-084ec2bc2599898c.js'), availability = source('95271-adc4a76136e50ec0.js');
test('reviewed transport redirects to loopback only when enabled, and unknown module changes fail closed', audio ? {} : { skip: 'Private official asset cache unavailable' }, () => {
  assert.equal(compatibility.adaptClient(audio, '17521-084ec2bc2599898c.js'), audio);
  const options = { localSpeechEnabled: true, audioEndpoint: 'http://127.0.0.1:32123' };
  const adapted = compatibility.adaptClient(audio, '17521-084ec2bc2599898c.js', options);
  assert.ok(adapted.includes('let l="http://127.0.0.1:32123"+"?"+u.toString()'));
  assert.throws(() => compatibility.adaptClient(audio + 'changed', '17521-084ec2bc2599898c.js', options));
  assert.throws(() => compatibility.adaptClient(audio, '17521-084ec2bc2599898c.js', { ...options, audioEndpoint: 'https://attacker.example' }));
});
test('local recording availability keeps workspace transcription-disable checks', availability ? {} : { skip: 'Private official asset cache unavailable' }, () => {
  const adapted = compatibility.adaptClient(availability, '95271-adc4a76136e50ec0.js', { localSpeechEnabled: true });
  assert.ok(adapted.indexOf('if(u==="ai_meeting_notes"') > adapted.indexOf('workspaceRestriction:y'));
  assert.ok(adapted.includes('n.data.space?.isTranscriptionEnabled?.()!==false'));
});
