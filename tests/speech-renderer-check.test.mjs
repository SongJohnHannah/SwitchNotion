import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { adaptResponse } from '../src/compat/response.cjs';
import speechHashes from '../src/compat/macos-speech-reviewed.json' with { type: 'json' };

const client = { inputMode: 'meeting', audio: speechHashes.modules['328616'].hash,
  recording: speechHashes.modules['837559'].hash, connection: speechHashes.modules['697264'].hash };

for (const asset of ['UISpacePermissionGroupToken-501cb114ed9ac1df.js', 'UISpacePermissionGroupToken-e778c6a10e4cd947.js',
  'UISpacePermissionGroupToken-a583ec672e316ad9.js', 'UISpacePermissionGroupToken-5b6fa8ed61cd20f3.js'])
test(asset + ' registers a lazy renderer check only for enabled speech', { skip: !fs.existsSync('research/.public-assets/' + asset) }, async () => {
  const file = new URL('../research/.public-assets/' + asset, import.meta.url);
  const source = fs.readFileSync(file, 'utf8');
  const adapted = async (text, enabled) => {
    const result = await adaptResponse(new Response(text), asset, { localSpeechEnabled: enabled });
    return result?.response.text() ?? text;
  };
  const output = await adapted(source, true);
  assert.ok(output.includes('__notionSwitchVerifySpeech'));
  new vm.Script(output);
  assert.ok(!(await adapted(source, false)).includes('__notionSwitchVerifySpeech'));
  assert.ok(!(await adapted(source.replace('dictationActions', 'otherActions'), true)).includes('__notionSwitchVerifySpeech'));
});

test('renderer probe loads actions once without recording or issuing a token and checks stop, encoder and transport', async () => {
  const { installSpeechCheck } = await import('../src/compat/speech-check.cjs');
  const context = { __notionSwitchSpeechClient: { ...client } };
  const install = vm.runInNewContext('(' + installSpeechCheck.toString() + ')', context);
  const never = () => assert.fail('no capture, playback, upload or token request');
  const actions = { resetAudioBuffers: never, audioEncoderQueue: { afterFlush: never, enqueue: never },
    sessionOwnership: { getCurrentGeneration: never, isCurrentGeneration: never }, startDictation: never, stopDictation: never, stopDictationAfterLocalFlush: never };
  let loads = 0;
  const modules = {
    10386: { i: { async load() { loads++; return { DictationManager: actions }; } } },
    328616: { createClient: never }, 697264: { H1: never, Tg: never },
    392719: { Rk: never, c9: never }, 216735: { $g: never }
  };
  install(id => modules[id]);
  assert.equal(loads, 0);
  const check = context.__notionSwitchVerifySpeech;
  const [a, b] = await Promise.all([check(), check()]);
  assert.equal(loads, 1);
  assert.deepEqual(JSON.parse(a), { version: 1, ...client });
  assert.equal(a, b);
  modules[10386].i.load = async () => { throw Error('chunk not ready'); };
  assert.equal(await check(), null);
  modules[10386].i.load = async () => ({ DictationManager: actions });
  assert.equal(await check(), a);
  delete modules[392719].Rk;
  assert.equal(await check(), null);
  context.__notionSwitchSpeechClient.recording = speechHashes.modules['757417'].hash;
  actions.localAudioEncoder = never;
  assert.equal(JSON.parse(await check()).recording, speechHashes.modules['757417'].hash);
  delete modules[392719].c9;
  assert.equal(await check(), null);
  modules[392719].c9 = never;
  delete actions.audioEncoderQueue.afterFlush;
  assert.equal(await check(), null);
  actions.audioEncoderQueue.afterFlush = never;
  delete actions.stopDictationAfterLocalFlush;
  assert.equal(await check(), null);
});

test('renderer validation rejects mismatched modes, non-workspace origins and missing role hashes', async () => {
  const { checkRenderer } = await import('../src/compat/speech-check.cjs');
  const page = { getURL: () => 'https://app.notion.com/a', isDestroyed: () => false,
    executeJavaScript: async () => JSON.stringify({ version: 1, ...client }) };
  assert.equal(await checkRenderer(page, 'meeting'), true);
  assert.equal(await checkRenderer(page, 'microphone'), false);
  let current = 'https://app.notion.com/a';
  assert.equal(await checkRenderer({ ...page, getURL: () => current, executeJavaScript: () => {
    current = 'https://app.notion.com/b';
    return page.executeJavaScript();
  } }, 'meeting'), false);
  assert.equal(await checkRenderer({ ...page, executeJavaScript: async () => '{}' }, 'meeting'), false);
  for (const url of ['https://app.notion.com/quick-search', 'https://app.notion.com.other.example/a']) {
    let called = false;
    assert.equal(await checkRenderer({ ...page, getURL: () => url, executeJavaScript: async () => { called = true; } }, 'meeting'), false);
    assert.equal(called, false);
  }
});
