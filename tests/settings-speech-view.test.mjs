import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('choosing the meeting transcriber saves it immediately and swaps the configuration panels', async () => {
  const source = fs.readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8');
  const presentation = fs.readFileSync(new URL('../src/settings/speech-presentation.js', import.meta.url), 'utf8');
  const first = source.indexOf('async function checkSpeech() {');
  const last = source.indexOf("$('prepare-speech').addEventListener", first);
  assert.ok(first >= 0 && last > first);
  const nodes = new Map(), saved = [];
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, hidden: false, addEventListener(type, handler) { this[type] = handler; }, replaceChildren() {} });
    return nodes.get(id);
  };
  const state = { enabled: true, supported: true, nativeMeetingAdapter: true, meetingTranscriber: 'local', deepseekAsrKeyConfigured: true };
  const api = {
    speechStatus: async () => ({ ok: true, result: state }),
    selectMeetingTranscriber: async value => {
      saved.push(value); state.meetingTranscriber = value;
      return { ok: true, result: { ...state, message: '已保存会议转写方式。' } };
    }
  };
  const notices = [];
  const context = vm.createContext({ api, $: element, window: {}, document: { createElement: () => ({}) }, result() {}, toast: (...args) => notices.push(args),
    preferenceSaves: new Map(), speechState: null, ocrPending: false, transcriptPending: false });
  vm.runInContext(presentation, context);
  vm.runInContext(source.slice(source.indexOf('function savePreference('), source.indexOf('async function flushPreferences(')), context);
  vm.runInContext(source.slice(first, last), context);
  await context.checkSpeech();
  assert.equal(element('speech-local-panel').hidden, false);
  assert.equal(element('speech-deepseek-panel').hidden, true);
  const select = element('meeting-transcriber');
  select.value = 'deepseek'; await select.change({ currentTarget: select });
  assert.equal(element('speech-local-panel').hidden, true);
  assert.equal(element('speech-deepseek-panel').hidden, false);
  assert.equal(element('test-speech').hidden, true);
  assert.equal(element('speech-status').textContent, '已配置 API Key');
  select.value = 'local'; await select.change({ currentTarget: select });
  assert.equal(element('speech-local-panel').hidden, false);
  assert.equal(element('speech-deepseek-panel').hidden, true);
  assert.deepEqual(saved, ['deepseek', 'local']);
  assert.deepEqual(notices, [['已保存会议转写方式。', 'success'], ['已保存会议转写方式。', 'success']]);
});

test('rapid preference changes persist in order and the latest successful toast expires in two seconds', async () => {
  const source = fs.readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8');
  const node = { hidden: true, dataset: {} }, timers = [], calls = [];
  const sandbox = vm.createContext({ $: () => node, toastTimer: null, preferenceSaves: new Map(), result() {}, clearTimeout() {},
    setTimeout(callback, delay) { timers.push({ callback, delay }); return timers.length; } });
  const body = source.slice(source.indexOf('function toast('), source.indexOf('async function flushPreferences('));
  vm.runInContext(body, sandbox);
  let finishFirst, releaseFirst;
  const started = new Promise(resolve => { releaseFirst = resolve; });
  const first = sandbox.savePreference('speech', () => new Promise(resolve => { calls.push('system'); finishFirst = resolve; releaseFirst(); }));
  const second = sandbox.savePreference('speech', () => { calls.push('microphone'); return { ok: true, result: { message: '录音来源已保存' } }; });
  await started;
  assert.deepEqual(calls, ['system']); assert.equal(node.hidden, true);
  finishFirst({ ok: true, result: { message: '旧选择已保存' } });
  await Promise.all([first, second]);
  assert.deepEqual(calls, ['system', 'microphone']);
  assert.equal(node.textContent, '录音来源已保存'); assert.equal(node.dataset.kind, 'success');
  assert.equal(timers.length, 1); assert.equal(timers[0].delay, 2000); assert.equal(node.hidden, false);
  timers[0].callback(); assert.equal(node.hidden, true);
  let restored = false;
  await sandbox.savePreference('speech', () => ({ ok: false, error: '写入失败' }), { restore() { restored = true; } });
  assert.equal(restored, true); assert.equal(node.dataset.kind, 'error');
});
