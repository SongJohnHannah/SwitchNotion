import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setupSelectionChat } from '../src/selection-chat.cjs';
import { UpdateService } from '../src/update-service.cjs';
import { repairQuota } from '../scripts/update-repair.mjs';

const asset = '34706-0123456789abcdef.js';
const source = fs.readFileSync(new URL('../src/quota-chat-preload.cjs', import.meta.url), 'utf8');
const warning = '你已达到免费 AI 回复的上限。升级 Notion AI。';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function render(textContent, excluded = false) {
  const events = {}, calls = [], nodes = [];
  let tick, watching = false;
  const alert = { nodeType: 1, isConnected: true, textContent, childElementCount: 2,
    closest: selector => selector.includes('role="alert"') || excluded, matches: () => true,
    querySelector: () => null, getClientRects: () => [{}] };
  const body = { nodeType: 1, childElementCount: 1, closest: () => null, matches: () => false,
    querySelectorAll: () => [alert], appendChild() {} };
  const ipcRenderer = {
    on(name, fn) { events[name] = fn; },
    async invoke(channel, ...args) { calls.push(args); return { ok: true, maxQuestion: 12000 }; }
  };
  vm.runInNewContext(source, {
    require: () => ({ ipcRenderer }), process: { isMainFrame: true, contextIsolated: true },
    location: { origin: 'https://app.notion.com' }, crypto: { randomUUID },
    document: { body, createElement(tag) {
      const node = { tag, style: {}, appendChild() {}, focus() {}, remove() {}, attachShadow() { return this; } };
      nodes.push(node);
      return node;
    }, createTreeWalker: () => ({ nextNode: () => null }) },
    MutationObserver: class { observe() { watching = true; } disconnect() { watching = false; } },
    NodeFilter: { SHOW_TEXT: 4 }, setTimeout(fn) { tick = fn; return 1; }, clearTimeout() {}
  });
  assert.equal(watching, false);
  assert.deepEqual(calls, []);
  for (let i = 0; i < 2; i++) {
    events['notion-switch:quota-check']({}, true);
    tick?.();
    await new Promise(setImmediate);
  }
  return { calls, nodes, watching };
}

test('only a rejected chat asset plus a native quota notice arms the independent chat once', async () => {
  for (const text of [warning, '你已达到免费AI回复的上限。升级NotionAIl。', "You've run out of free AI responses. Upgrade Notion AI."]) {
    const view = await render(text);
    assert.deepEqual(view.calls, [['quota-notice']]);
    assert.equal(view.watching, false);
    const open = view.nodes.find(node => node.textContent === '使用 DeepSeek 独立对话');
    await open.onclick({ isTrusted: false });
    assert.equal(view.calls.length, 1);
    await open.onclick({ isTrusted: true });
    assert.equal(view.calls[1][0], 'quota-open');
    assert.equal(view.calls.length, 2);
    const input = view.nodes.find(node => node.tag === 'textarea');
    input.value = 'new question';
    await view.nodes.find(node => node.textContent === '发送').onclick({ isTrusted: true });
    assert.deepEqual(view.calls[2], ['send', view.calls[1][1], 'new question']);
  }
  assert.deepEqual((await render(warning, true)).calls, []);
  assert.deepEqual((await render('引用 ' + warning)).calls, []);
  assert.deepEqual((await render('升级 Notion AI')).calls, []);
});

test('quota IPC is session and main-frame scoped and never resends a selection or page', async () => {
  const sender = new EventEmitter(), session = {}, token = randomUUID(), notices = [], sent = [];
  sender.mainFrame = { url: 'https://app.notion.com/test', send() {} };
  sender.getLastWebPreferences = () => ({ contextIsolation: true });
  let invoke, configured = false;
  setupSelectionChat({ ipcMain: { handle(_, handler) { invoke = handler; } },
    isWorkspaceContents: () => true, quotaAsset: ses => ses === session && asset,
    onQuota: name => notices.push(name), provider: {
      status: () => ({ mode: 'deepseek', keyConfigured: configured }), config: () => ({ mode: 'deepseek' }),
      async *generate(input) { sent.push(input); yield 'text'; }
    } });
  const event = { sender, senderFrame: sender.mainFrame };
  assert.equal((await invoke(event, 'quota-notice')).ok, false);
  sender.session = session;
  assert.equal((await invoke(event, 'quota-notice')).ok, false);
  configured = true;
  assert.equal((await invoke({ sender, senderFrame: {} }, 'quota-notice')).ok, false);
  assert.equal((await invoke(event, 'quota-open', token, 'ignored quote')).ok, false);
  assert.equal((await invoke(event, 'quota-notice')).ok, true);
  assert.deepEqual(notices, [asset]);
  assert.equal((await invoke(event, 'quota-open', token)).ok, true);
  assert.equal((await invoke(event, 'quota-open', randomUUID())).ok, false);
  assert.deepEqual(sent, []);
  assert.equal((await invoke(event, 'send', token, 'hello')).ok, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].messages[1].content), { quoted_text: '', question: 'hello' });
  assert.equal((await invoke(event, 'close', token)).ok, true);
});

test('quota helper only starts when idle for an unsupported script, without restart', async t => {
  let busy = true;
  const runs = [];
  const service = new UpdateService({ root: fixture(t), isBusy: () => busy,
    getCompatibility: () => ({ unsupportedAssets: [asset] }), onRestart: () => assert.fail() });
  service.startWorker = async (...args) => { runs.push(args); };
  await service.repairQuota(asset);
  busy = false;
  await service.repairQuota('00000-0123456789abcdef.js');
  assert.deepEqual(runs, []);
  await service.repairQuota(asset);
  service.updating = false;
  await service.repairQuota(asset);
  assert.deepEqual(runs, [['client-quota', [asset]]]);
});

test('background check requires configured local key, deduplicates and isolates update history', async t => {
  const root = fixture(t), calls = [];
  const options = { root, asset, project: process.cwd(), Client: class {
    async inspect({ clean }) { assert.equal(clean, true); return { head: 'a'.repeat(40) }; }
    save() {}
  }, repair: async params => { calls.push(params); return {}; } };
  await repairQuota(options);
  assert.equal(calls.length, 0);
  const apiKeyFile = 'deepseek-api-key.txt';
  fs.writeFileSync(path.join(root, apiKeyFile), randomUUID());
  fs.writeFileSync(path.join(root, 'provider.local.json'), JSON.stringify({ mode: 'deepseek', keySource: 'local', apiKeyFile }));
  await repairQuota(options);
  await repairQuota(options);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phase, 'quota');
  assert.equal(calls[0].reportRoot, path.join(root, 'quota-recovery'));
  assert.equal(fs.readdirSync(root).length, 3);
});
