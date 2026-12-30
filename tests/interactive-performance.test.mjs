import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { SettingsService } from '../src/settings-service.cjs';
import { AgentMock } from '../src/agent-mock.cjs';
import { setupSelectionChat } from '../src/selection-chat.cjs';
import { EventEmitter } from 'node:events';
import { adaptResponse } from '../src/compat/response.cjs';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import path from 'node:path';

test('the responsiveness monitor reports persistent stalls once and ignores sleep and short delays', () => {
  const { monitor } = createRequire(import.meta.url)('../src/responsiveness.cjs');
  const events = [], check = monitor(event => events.push(event));
  check(1, 0); check(1, 90000); check(2, 91000); check(2, 92000); check(2, 93000);
  assert.deepEqual(events, []);
  check(2, 94000); check(2, 95000); check(3, 96000); check(4, 97000);
  assert.deepEqual(events, [
    { type: 'main-thread-stalled', elapsedMs: 3000 },
    { type: 'main-thread-recovered', elapsedMs: 5000 }
  ]);
});

test('restoring threads shares model configuration only for the duration of the restore', t => {
  const parent = path.resolve('.notion-switch');
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, 'restore-model-'));
  const stateFile = path.join(dir, 'history.json');
  t.after(() => { fs.unlinkSync(stateFile); fs.rmdirSync(dir); });
  const threads = Array.from({ length: 40 }, () => ({
    thread: { id: randomUUID(), data: { agent_provider: {} } }, entities: [], turns: [], session: { status: 'idle' }
  }));
  fs.writeFileSync(stateFile, JSON.stringify({ threads }));
  let reads = 0;
  const agent = new AgentMock({ stateFile, provider: { config() { reads++; return { model: 'deepseek-flash' }; } } });
  assert.equal(reads, 1);
  agent.syncModel(agent.threads.values().next().value);
  assert.equal(reads, 2);
});

test('collection registers its shortcut without loading jobs, browser or OCR on ordinary launches', async () => {
  const url = new URL('../src/collection/window.cjs', import.meta.url);
  const require = createRequire(url), app = new EventEmitter(), module = {};
  let loads = 0, registered, closes = 0;
  app.whenReady = () => Promise.resolve();
  app.getPath = () => '.';
  const electron = { app, ipcMain: { handle() {} }, globalShortcut: {
    register(shortcut) { registered = shortcut; return true; }, isRegistered() { return true; }
  } };
  class CollectionService extends EventEmitter {
    settings = require('./model.cjs').preferences();
    active = 0;
    close() { closes++; }
  }
  vm.runInNewContext(fs.readFileSync(url, 'utf8'), {
    module, __dirname: import.meta.dirname, process, require(name) {
      if (name === 'electron') return electron;
      if (name === './service.cjs') { loads++; return { CollectionService }; }
      return require(name);
    }
  });
  const collection = module.exports.setupCollection({ root: import.meta.dirname });
  await tick();
  assert.equal(registered, require('./model.cjs').preferences().shortcut);
  assert.equal(collection.status().active, 0);
  assert.equal(loads, 0);
  assert.equal(collection.service, collection.service);
  assert.equal(loads, 1);
  app.emit('before-quit');
  assert.equal(closes, 1);
});

test('workspace script reuse is content-specific and does not reuse response headers', async () => {
  const asset = 'UISpacePermissionGroupToken-0123456789abcdef.js';
  const script = 'const m={304636(e,t,i){class o {} class r {} let a=new o;(0,i(202146).exposeDebugValue)("CompletionsStore",a),i.d(t,{K:()=>r},{default:a})}};';
  const load = async (body, tab) => adaptResponse(new Response(body, { headers: { 'x-tab': tab } }), asset);
  const first = await load(script, 'a'), second = await load(script, 'b');
  assert.ok(first.changed && second.changed);
  assert.equal(second.response.headers.get('x-tab'), 'b');
  assert.equal(await first.response.text(), await second.response.text());
  assert.equal(await load(script.replace('new o;', 'new o();'), 'c'), null);
});

test('restored tabs reuse identical adapted availability bytes and recheck edits and speech settings', async t => {
  const client = createRequire(import.meta.url)('../src/client-compat.cjs');
  const asset = '34706-0123456789abcdef.js';
  let calls = 0;
  t.mock.method(client, 'adaptClientAsync', async (source, _, options) => {
    calls++;
    if (source !== 'fixture') throw Error('changed script');
    return options.localSpeechEnabled ? 'speech' : 'ordinary';
  });
  const load = (source, tab, speech = false) => adaptResponse(new Response(source, {
    headers: { 'x-tab': tab, 'content-type': 'application/javascript' }
  }), asset, { localSpeechEnabled: speech });
  const first = await load('fixture', 'a'), second = await load('fixture', 'b');
  assert.equal(calls, 1);
  assert.equal(await first.response.text(), 'ordinary');
  assert.equal(await second.response.text(), 'ordinary');
  assert.equal(second.response.headers.get('x-tab'), 'b');
  assert.equal((await (await load('fixture', 'c', true)).response.text()), 'speech');
  await assert.rejects(load('changed', 'd', true), /changed script/);
  assert.equal(calls, 3);
});

test('thinking menu stays responsive during an unrelated settings probe and respects save order', async () => {
  const settings = new SettingsService({ root: '.' });
  const probe = Promise.withResolvers();
  settings.testWebSources = () => probe.promise;
  const pending = settings.request('web.test');
  let mode = 'none', selected;
  settings.saveThinking = async ({ effort }) => { await Promise.resolve(); mode = effort; };
  settings.thinkingState = () => mode;
  const save = settings.request('deepseek.thinking.save', { effort: 'low' });
  const read = settings.request('deepseek.thinking').then(value => { selected = value.result; });
  await tick();
  probe.resolve();
  assert.equal(selected, 'low');
  await Promise.all([pending, save, read]);
});

const provider = {
  config: () => ({ mode: 'deepseek', model: 'deepseek-flash', thinking: 'enabled', reasoningEffort: 'max' }),
  async *generate({ onReasoning }) {
    onReasoning('private-fixture');
    for (let i = 0; i < 2000; i++) yield '流式测试';
  }
};

test('the sidebar publishes the first delta and final answer without replaying thousands of full snapshots', async () => {
  const done = Promise.withResolvers();
  const agent = new AgentMock({ provider, log(event) {
    if (event.type === 'mock-turn-ended') done.resolve(event.status);
  } });
  const threadId = randomUUID();
  agent.create({ threadId, spaceId: randomUUID(), content: [{ type: 'text', text: '测试' }] }, { userId: randomUUID() });
  assert.equal(await done.promise, 'completed');
  const { frames } = agent.threads.get(threadId);
  assert.ok(frames.length < 100, `emitted ${frames.length} snapshots`);
  assert.equal(frames[1].patches[0].entity.content[0].text, '流式测试');
  assert.equal(frames.at(-1).patches[0].entity.content[0].text, '流式测试'.repeat(2000));
});

test('idle transcript readers wake on the next event without polling or waiting for a timer', async () => {
  const agent = new AgentMock({ delayMs: 10000 });
  const input = { threadId: randomUUID(), spaceId: randomUUID(), content: [{ type: 'text', text: '测试' }] };
  agent.create(input);
  const t = agent.find(input);
  const reader = agent.listen({ ...input, cursor: '1' }).body.getReader();
  try {
    let frame;
    const received = reader.read().then(result => { frame = JSON.parse(new TextDecoder().decode(result.value)); });
    agent.emit(t, [{ op: 'committed', sequence: 2 }]);
    await Promise.resolve();
    assert.equal(frame?.cursor, '2');
    await received;
  } finally {
    await reader.cancel();
    t.stop('test');
  }
});

test('popup sends the first delta immediately and flushes the last batch before completion', async () => {
  const sender = new EventEmitter(), deltas = [];
  const senderFrame = { url: 'https://app.notion.com/test', send: (_, token, delta) => deltas.push(delta) };
  sender.mainFrame = senderFrame;
  sender.getLastWebPreferences = () => ({ contextIsolation: true });
  let invoke;
  setupSelectionChat({ provider, ipcMain: { handle: (_, fn) => { invoke = fn; } }, isWorkspaceContents: () => true });
  const token = randomUUID();
  const call = (action, value) => invoke({ sender, senderFrame }, action, token, value);
  await call('open', '正文');
  assert.ok((await call('send', '问题')).ok);
  assert.ok(deltas.length < 100, `sent ${deltas.length} messages`);
  assert.deepEqual(deltas.slice(0, 2), [{ type: 'thinking' }, '流式测试']);
  assert.equal(deltas.slice(1).join(''), '流式测试'.repeat(2000));
  await call('close');
});
