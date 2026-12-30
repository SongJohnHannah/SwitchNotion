import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { compact, recoverCheckpoint, reconcileCheckpoint, reconcileCheckpointAsync, reconcileCheckpoints, receipt } = require('../src/agent-context.cjs');
const { canonical } = require('../src/notion-mutations.cjs');
const { AgentMock } = require('../src/agent-mock.cjs');
const { NativeMock } = require('../src/native-mock.cjs');
const { runAgent } = require('../src/agent-runtime.cjs');
const WORKSPACE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOURCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAGE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const checkpoint = task => ({ version: 1, task, operationScope: 'fixture-thread:fixture-turn', receipts: [], pending: [], compactions: 0 });
const toolExchange = (name, result, id = 'read-fixture') => [
  { role: 'assistant', content: '', reasoning_content: 'complete synthetic reasoning', tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] },
  { role: 'tool', tool_call_id: id, content: JSON.stringify(result) }
];
function fixture(t) {
  const parent = path.resolve(import.meta.dirname, '../.notion-switch');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'test-context-edges-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'write-journal'));
  return root;
}
function writeJournal(root, operationScope, index, { status = 'verified', noResult = false } = {}) {
  const id = `dddddddd-dddd-4ddd-8ddd-${String(index + 1).padStart(12, '0')}`;
  const args = { data_source_id: SOURCE, properties: { 词汇: '合成术语-' + index, 释义: '合成释义' } };
  const request = { method: 'POST', endpoint: 'pages', body: { parent: { type: 'data_source_id', data_source_id: SOURCE }, properties: args.properties } };
  const record = { status, workspace_id: WORKSPACE, operation_scope: operationScope + ':' + WORKSPACE, name: 'create_database_entry', target: SOURCE, intended: args, request, response: { object: 'page', id }, ...(!noResult ? { result: { verified: true, page_id: id, url: `https://www.notion.so/${id.replaceAll('-', '')}` } } : {}) };
  const hash = createHash('sha256').update(JSON.stringify(canonical({ workspaceId: WORKSPACE, operationScope: record.operation_scope, name: record.name, target: record.target, args, ...request }))).digest('hex');
  record.operation_id = hash;
  if (record.result) record.result.operation_id = hash;
  fs.writeFileSync(path.join(root, 'write-journal', 'content-' + hash + '.json'), JSON.stringify(record));
  return { record, id };
}

test('multiple compactions retain earlier read references, pagination state and prior assistant context', () => {
  const task = '将来源页面的词汇导入刚才找到的目标数据库，只继续剩余内容。';
  const state = checkpoint(task);
  const messages = [{ role: 'system', content: 'synthetic system' }, { role: 'user', content: task },
    { role: 'assistant', content: '已按你的要求选定目标数据库，需保留此前的字段映射。' },
    ...toolExchange('search_databases', { database_id: SOURCE, workspace_id: WORKSPACE, next_cursor: 'initial-search-cursor', has_more: true, markdown: 'synthetic body '.repeat(15000) })];
  compact(messages, state, { force: true });
  assert.ok(Array.isArray(state.readEvidence) && state.readEvidence.length);
  assert.ok(Array.isArray(state.priorAnswers) && state.priorAnswers.length);
  messages.push(...toolExchange('read_page', { page_id: PAGE, markdown: 'new synthetic body '.repeat(15000) }, 'second-read'));
  compact(messages, state, { force: true });
  const payload = JSON.stringify(messages);
  assert.equal(payload.includes(SOURCE), true);
  assert.equal(payload.includes('initial-search-cursor'), true);
  assert.equal(payload.includes('此前的字段映射'), true);
  assert.equal(state.compactions, 2);
});

test('compaction preserves machine cursors exactly rather than replacing them with a truncated pseudo-cursor', () => {
  const task = '跨工作区继续搜索全部已授权页面。', state = checkpoint(task);
  const cursor = 'nsw1:' + 'synthetic-valid-cursor-data-'.repeat(50);
  const messages = [{ role: 'system', content: '' }, { role: 'user', content: task },
    ...toolExchange('search_pages', { workspace_id: WORKSPACE, next_cursor: cursor, has_more: true, markdown: 'large '.repeat(40000) })];
  compact(messages, state, { force: true });
  assert.equal(JSON.stringify(messages).includes(cursor), true);
});

test('an original task that fits the context is not duplicated until compaction itself exceeds the limit', () => {
  const task = '必须保留的原始任务约束。'.repeat(10000), state = checkpoint(task);
  assert.ok(task.length < 160000);
  const messages = [{ role: 'system', content: '' }, { role: 'user', content: task },
    ...toolExchange('read_page', { page_id: PAGE, markdown: 'large synthetic result '.repeat(10000) })];
  assert.doesNotThrow(() => compact(messages, state, { force: true }));
  assert.ok(JSON.stringify(messages).length < 200000);
  assert.equal(messages.filter(m => m.role === 'user' && !m.notionSwitchMemory).some(m => m.content === task), true);
});

test('checkpoint recovery retrieves exactly the completed task receipts, excluding another turn', t => {
  const root = fixture(t), scope = 'fixture-thread:fixture-turn';
  for (let i = 0; i < 96; i++) writeJournal(root, scope, i);
  writeJournal(root, 'different-thread:different-turn', 100);
  const state = recoverCheckpoint(root, scope, '继续剩余合成任务');
  assert.equal(state.receipts.length, 96);
  assert.equal(state.receipts.every(r => r.verified), true);
  assert.equal(state.receipts.some(r => r.arguments.properties.词汇 === '合成术语-100'), false);
});

test('an uncertain submitted creation retains the server-assigned object ID for readback', t => {
  const root = fixture(t), scope = 'fixture-thread:fixture-turn';
  const { id } = writeJournal(root, scope, 0, { status: 'submitted', noResult: true });
  const state = recoverCheckpoint(root, scope, '继续剩余合成任务');
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].uncertain, true);
  assert.equal(JSON.stringify(state.receipts[0].result).includes(id), true);
});

test('desktop startup skips the journal and resume waits for fresh verified receipts before generation', async t => {
  const root = fixture(t), directory = path.join(root, 'write-journal'), stateFile = path.join(root, 'conversations.json');
  const saved = checkpoint('继续剩余合成任务');
  writeJournal(root, saved.operationScope, 0);
  fs.writeFileSync(stateFile, JSON.stringify({ threads: [{
    thread: { id: 'fixture-thread', space_id: WORKSPACE, version: 1, data: { agent_provider: {} } },
    sessionId: 'fixture-session', turns: [{ turnId: 'fixture-turn', status: 'stopped' }],
    sequence: 1, session: { status: 'idle' }, eventIds: [], entities: [], agentCheckpoint: saved
  }] }));
  const sync = fs.readFileSync, asyncRead = fs.promises.readFile;
  let reads = 0, asyncReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (path.dirname(file) === directory) reads++;
    return sync(file, ...args);
  });
  t.mock.method(fs.promises, 'readFile', (file, ...args) => {
    if (path.dirname(file) === directory) asyncReads++;
    return asyncRead(file, ...args);
  });
  const events = [], done = Promise.withResolvers();
  const mock = new NativeMock({ stateFile, log(event) {
    events.push(event);
    if (event.type === 'mock-turn-ended') done.resolve(event.status);
  }, provider: {
    config: () => ({ mode: 'deepseek', model: 'deepseek-flash' }),
    async *generate() { events.push({ type: 'model-called' }); yield '完成'; }
  } });
  assert.equal(reads, 0);
  assert.equal(asyncReads, 0);
  writeJournal(root, saved.operationScope, 1);
  const response = mock.agent.send({ threadId: 'fixture-thread', spaceId: WORKSPACE, event: { type: 'user.message', text: '继续' } });
  assert.equal(response.status, 200);
  assert.equal(await done.promise, 'completed');
  assert.equal(reads, 0);
  assert.equal(asyncReads, 2);
  const resumed = events.find(event => event.type === 'agent-task-resumed');
  assert.equal(resumed.verifiedWrites, 2);
  assert.ok(events.indexOf(resumed) < events.findIndex(event => event.type === 'model-called'));
});

test('stopping journal recovery never commits a partial set of receipts', async t => {
  const root = fixture(t), state = checkpoint('resume'), controller = new AbortController();
  for (let i = 0; i < 17; i++) writeJournal(root, state.operationScope, i);
  const read = fs.promises.readFile;
  let reads = 0;
  t.mock.method(fs.promises, 'readFile', async (file, options) => {
    const data = await read(file, options);
    if (++reads === 9) controller.abort();
    return data;
  });
  await assert.rejects(reconcileCheckpointAsync(root, state, controller.signal), { name: 'AbortError' });
  assert.deepEqual(state.receipts, []);
  assert.ok(reads < 17);
});

test('restoring an existing checkpoint reconciles a verified journal write completed just before interruption', t => {
  const root = fixture(t), scope = 'fixture-thread:fixture-turn';
  const { record } = writeJournal(root, scope, 0);
  const stateFile = path.join(root, 'conversations.json');
  const savedCheckpoint = checkpoint('继续剩余合成任务');
  savedCheckpoint.pending = [{ id: 'pending-at-stop', type: 'function', function: { name: record.name, arguments: JSON.stringify(record.intended) } }];
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, threads: [{
    thread: { id: 'fixture-thread', space_id: WORKSPACE, data: { agent_provider: {} } },
    sessionId: 'fixture-session', turns: [{ turnId: 'fixture-turn', status: 'stopped', verifiedWrites: 0 }],
    sequence: 1, session: { status: 'idle' }, eventIds: [], entities: [{ id: 'user-fixture', kind: 'user_message', sequence: 1, text: [['继续剩余合成任务']] }], agentCheckpoint: savedCheckpoint
  }] }));
  const agent = new AgentMock({ stateFile });
  const restored = agent.threads.get('fixture-thread').agentCheckpoint;
  assert.equal(restored.receipts.filter(r => r.verified).length, 1);
});

test('startup reads each journal file once across interrupted turns and later reconciliation sees new writes', t => {
  const root = fixture(t), directory = path.join(root, 'write-journal'), stateFile = path.join(root, 'conversations.json');
  const first = checkpoint('first'), secondScope = 'other-thread:other-turn';
  const { id } = writeJournal(root, first.operationScope, 0);
  writeJournal(root, secondScope, 1, { status: 'submitted', noResult: true });
  writeJournal(root, 'unrelated:turn', 2);
  fs.writeFileSync(path.join(directory, 'partial.json'), '{');
  fs.writeFileSync(stateFile, JSON.stringify({ threads: [
    { thread: { id: 'fixture-thread', data: { agent_provider: {} } }, session: { status: 'idle' }, turns: [], entities: [], agentCheckpoint: first },
    { thread: { id: 'other-thread', data: { agent_provider: {} } }, session: { status: 'idle' }, turns: [{ turnId: 'other-turn', status: 'stopped' }], entities: [] }
  ] }));
  const read = fs.readFileSync, list = fs.readdirSync;
  let reads = 0, scans = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (path.dirname(file) === directory) reads++;
    return read(file, ...args);
  });
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === directory) scans++;
    return list(dir, ...args);
  });
  const agent = new AgentMock({ stateFile });
  const restored = agent.threads.get('fixture-thread').agentCheckpoint;
  const other = agent.threads.get('other-thread').agentCheckpoint;
  assert.deepEqual(restored.receipts.map(r => r.result.page_id), [id]);
  assert.equal(other.receipts.length, 1);
  assert.equal(other.uncertainWrite, true);
  assert.deepEqual({ scans, reads }, { scans: 1, reads: 4 });
  writeJournal(root, first.operationScope, 3);
  reconcileCheckpoint(root, restored);
  assert.equal(restored.receipts.length, 2);
  assert.equal(new AgentMock({ stateFile }).threads.get('fixture-thread').agentCheckpoint.receipts.length, 2);
});

test('journal reconciliation counts one operation once when routing stripped the workspace argument', t => {
  const root = fixture(t), scope = 'fixture-thread:fixture-turn';
  const { record } = writeJournal(root, scope, 0);
  const state = checkpoint('继续剩余合成任务');
  state.receipts.push(receipt(record.name, { ...record.intended, workspace_id: WORKSPACE }, { ...record.result, workspace_id: WORKSPACE }));
  reconcileCheckpoint(root, state);
  assert.equal(state.receipts.filter(r => r.verified).length, 1);
});

test('a batch validates legacy page writes by scoped filename and rejects a mismatched content filename', t => {
  const root = fixture(t), directory = path.join(root, 'write-journal');
  const first = checkpoint('first'), second = { ...checkpoint('second'), operationScope: 'other-thread:other-turn' };
  const name = 'append_page', args = { page_id: PAGE, text: 'synthetic' };
  const operation = createHash('sha256').update(second.operationScope + ':' + WORKSPACE + '\n' + JSON.stringify({ name, id: PAGE, args })).digest('hex');
  fs.writeFileSync(path.join(directory, operation + '.json'), JSON.stringify({
    status: 'verified', name, workspace_id: WORKSPACE, page_id: PAGE, intended: args
  }));
  const { record } = writeJournal(root, first.operationScope, 1);
  fs.renameSync(path.join(directory, 'content-' + record.operation_id + '.json'), path.join(directory, 'content-invalid.json'));
  reconcileCheckpoints(root, [first, second]);
  assert.deepEqual(first.receipts, []);
  assert.deepEqual(second.receipts.map(r => r.result.operation_id), [operation]);
});

test('resuming after a native page change stops before opening a workspace or calling the model', async () => {
  let opened = false, generated = false;
  const state = checkpoint('在原页面下完成剩余导入');
  state.originContext = { workspace_id: WORKSPACE, page_id: PAGE };
  await assert.rejects(runAgent({ provider: { async* generate() { generated = true; } }, config: {}, checkpoint: state,
    messages: [{ role: 'system', content: '' }, { role: 'user', content: '继续' }],
    workspace: { open: () => { opened = true; return {}; } }, nativeContext: { workspace_id: WORKSPACE, page_id: SOURCE },
    operationScope: state.operationScope, signal: new AbortController().signal, onText: () => {}
  }), /当前页面或工作区已改变/);
  assert.equal(opened, false); assert.equal(generated, false);
});

test('a verified write returned during stop is checkpointed before cancellation exits the tool loop', async () => {
  const stop = new AbortController();
  let saved, writes = 0;
  const call = { id: 'stop-window-call', type: 'function', function: { name: 'create_database_entry', arguments: JSON.stringify({ data_source_id: SOURCE, properties: { 词汇: '只写一次' } }) } };
  const provider = { async* generate({ onToolCalls }) { onToolCalls([call]); } };
  const workspace = { open: () => ({ definitions: [{ type: 'function', function: { name: 'create_database_entry' } }], execute: async () => {
    writes++; stop.abort();
    return { verified: true, operation_id: 'synthetic-verified-operation', page_id: PAGE, data_source_id: SOURCE };
  } }) };
  await assert.rejects(runAgent({ provider, config: { multiAgent: false }, messages: [{ role: 'system', content: '' }, { role: 'user', content: '完成合成导入' }], workspace,
    operationScope: 'stop-window', signal: stop.signal, onText: () => {}, onCheckpoint: value => { saved = value; }
  }), { name: 'AbortError' });
  assert.equal(writes, 1);
  assert.equal(saved.receipts.filter(r => r.verified).length, 1);
  assert.equal(saved.pending.length, 0);
  assert.equal(saved.uncertainWrite, false);
});

test('uncertain recovery exposes only read tools and rejects an unsolicited write before dispatch', async () => {
  let writes = 0;
  const state = checkpoint('继续剩余合成导入');
  state.receipts.push(receipt('create_database_entry', { data_source_id: SOURCE }, { error: '此前结果未确定' }));
  state.uncertainWrite = true;
  const workspace = { open: () => ({ definitions: [{ type: 'function', function: { name: 'read_page' } }, { type: 'function', function: { name: 'create_database_entry' } }], execute: async () => { writes++; return { verified: true }; } }) };
  const provider = { async* generate({ tools, onToolCalls }) {
    assert.equal(tools.some(t => t.function.name === 'create_database_entry'), false);
    onToolCalls([{ id: 'must-not-write', type: 'function', function: { name: 'create_database_entry', arguments: '{}' } }]);
  } };
  await assert.rejects(runAgent({ provider, config: { multiAgent: false }, checkpoint: state, messages: [{ role: 'system', content: '' }, { role: 'user', content: '继续' }], workspace,
    operationScope: state.operationScope, signal: new AbortController().signal, onText: () => {}
  }), /未启用的工具/);
  assert.equal(writes, 0); assert.notEqual(state.completed, true);
});
