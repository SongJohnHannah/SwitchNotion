import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
const require = createRequire(import.meta.url);
const { CollectionService } = require('../src/collection/service.cjs');
const { CollectionMedia } = require('../src/collection/media.cjs');
const { normalizeDocument, preferences } = require('../src/collection/model.cjs');
const { CollectionNotion, renderDocument } = require('../src/collection/notion.cjs');
const { MacCollectionNotion } = require('../src/compat/macos-collection-notion.cjs');
const { ProviderRouter } = require('../src/provider.cjs');
const { transcribeGpuFile } = require('../src/speech/windows-operator/module/src/speech/gpu-file.cjs');
// Many durable journal writes. Keep disposable test data off the live project volume.
const parent = fs.realpathSync(require('node:os').tmpdir());
function fixture(t, extra = {}) {
  fs.mkdirSync(parent, { recursive: true }); const root = fs.mkdtempSync(path.join(parent, 'test-collection-'));
  t.after(async () => { await service.close(); assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(parent)); fs.rmSync(root, { recursive: true, force: true }); });
  const calls = [], saved = [];
  const document = normalizeDocument({ title: '一篇混合内容', url: 'https://example.com/article', nodes: [
    { kind: 'heading', text: '原文标题', level: 1 }, { kind: 'paragraph', text: '第一段' }, { kind: 'image', url: 'https://example.com/original.png' },
    { kind: 'paragraph', text: '中间的原文' }, { kind: 'video', url: 'https://example.com/video.mp4' }, { kind: 'audio', url: 'https://example.com/audio.mp3' }] });
  const notion = { verifyTarget: async () => ({ limit: 5 * 1024 ** 2 }),
    upload: async (_file, _job, state, save) => { calls.push('upload'); Object.assign(state, { id: randomUUID(), uploaded: true }); save(); },
    write: async (job, nodes, save) => { calls.push('write'); job.page ||= { id: randomUUID(), url: 'https://www.notion.so/test' }; saved.push(renderDocument(job.document, nodes, job.resources, job.analyses, job.warnings, job.extraction)); save(); return job.page; } };
  const media = { acquire: async (node, directory) => { calls.push('download:' + node.kind); fs.mkdirSync(directory, { recursive: true }); const file = path.join(directory, 'original.bin'); fs.writeFileSync(file, 'fixture'); return { path: file, kind: node.kind, duration: 1, audio: true }; },
    prepareUpload: async asset => [{ path: asset.path, kind: asset.kind }], transcript: async () => { calls.push('transcript'); return { text: '原始语音逐字稿' }; },
    vision: async () => { calls.push('vision'); return { text: '画面识别结果' }; }, ...extra.media };
  const service = new CollectionService({ root, downloadsDirectory: path.join(root, 'Downloads'), binaries: { directory: root, status: () => ({}) }, browser: { inspect: async () => extra.document || document }, notion, media, provider: extra.provider, extraction: extra.extraction });
  const destination = { workspaceId: randomUUID(), id: randomUUID(), kind: 'page', label: '资料收集', workspaceName: '独立工作区' };
  service.settings = preferences({ destination, keepLocal: false, keepHistory: true, extraction: { mode: 'off' } }); t.after(() => service.close());
  return { root, service, calls, saved, document, destination };
}
async function idle(service) { for (let n = 0; n < 400; n++) { if (!service.active) return; await sleep(5); } throw Error('collection test did not settle'); }
async function until(check) { for (let n = 0; n < 600; n++) { if (check()) return; await sleep(5); } throw Error('collection stage did not start'); }
function gate() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
const sourceDocument = url => normalizeDocument({ title: '队列样片', url, nodes: [{ kind: 'video', url: url + '/video.mp4' }] });

test('collection snapshots the speech engine, reuses cloud transcripts on retry and distinguishes local duplicates', async t => {
  const engines = [], input = 'https://example.com/speech', document = sourceDocument(input);
  let fail = true;
  const { service, saved } = fixture(t, { document, media: {
    operator: {},
    transcript: async (_asset, { engine }) => {
      engines.push(engine);
      return { text: '逐字稿 ' + engine, engine, ...(engine === 'local' ? { operator: { complete: true } } : {}) };
    },
    prepareUpload: async asset => {
      if (fail) throw Error('上传失败');
      return [{ path: asset.path, kind: asset.kind }];
    }
  } });
  await service.configure({ transcriptionEngine: 'deepseek' });
  const { jobs: [first] } = await service.create({ input });
  await service.configure({ transcriptionEngine: 'local' });
  await idle(service);
  assert.equal(service.jobs.get(first.id).status, 'partial');
  assert.deepEqual(engines, ['deepseek']);
  fail = false;
  service.retry(first.id);
  await idle(service);
  assert.equal(service.jobs.get(first.id).status, 'completed');
  assert.deepEqual(engines, ['deepseek']);
  assert.match(JSON.stringify(saved.at(-1)), /逐字稿 deepseek/);
  const { jobs: [second] } = await service.create({ input });
  await idle(service);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(engines, ['deepseek', 'local']);
  await service.configure({ transcriptionEngine: 'deepseek' });
  assert.equal((await service.create({ input })).jobs[0].id, first.id);
  await service.create({ input, options: { transcribe: false } });
  await idle(service);
  assert.deepEqual(engines, ['deepseek', 'local']);
});

test('a restored collection parent reuses its existing library and inserts a database row', async t => {
  const document = normalizeDocument({ url: 'https://example.com/restored-collection-parent', nodes: [{ kind: 'paragraph', text: '原文' }] });
  const f = fixture(t, { document }), parent = { ...f.destination, label: '收集资料' };
  f.service.settings = preferences({ ...f.service.settings, destination: parent, favorites: [parent] });
  const database = randomUUID(), dataSource = randomUUID(), mutations = [];
  const client = { open: () => ({ execute: async (name, args) => {
    if (name === 'read_page_info') return { title: parent.label };
    if (name === 'read_block_children') {
      assert.equal(args.block_id, parent.id);
      return args.start_cursor ? { results: [{ id: database, type: 'child_database', child_database: { title: '资料收集' } }] } : { results: [], next_cursor: 'more' };
    }
    if (name === 'read_database') {
      const schema = { data_source_id: dataSource, title: '资料收集', properties: { 标题: { type: 'title' } } };
      return args.database_id ? { title: '资料收集', data_sources: [schema], data_source_ids: [dataSource] } : schema;
    }
    mutations.push([name, args]); return { verified: true, page_id: randomUUID(), url: 'https://www.notion.so/test' };
  } }), request: async () => ({ bot: {} }) };
  const notion = f.service.notion = new CollectionNotion({ root: f.root, router: { prepare: async () => ({
    workspaces: [{ id: parent.workspaceId, name: parent.workspaceName, cfg: { readOnly: false }, client }]
  }) } });
  notion.write = (job, _nodes, save, signal) => notion.createPage(job, save, signal);
  const submitted = await f.service.request('create', { input: document.url });
  assert.equal(submitted.ok, true, submitted.error);
  await idle(f.service);
  assert.deepEqual(mutations, [['create_database_entry', { data_source_id: dataSource, properties: { 标题: document.title } }]]);
  assert.deepEqual(f.service.settings.destination, { ...parent, kind: 'database', label: '资料收集', id: database, dataSourceId: dataSource });
  assert.deepEqual(f.service.settings.favorites, [f.service.settings.destination]);
  assert.equal(submitted.result.destination.dataSourceId, dataSource);
});

test('a failed page lookup clears its hold without committing an older overlapping selection', async t => {
  const f = fixture(t), first = gate();
  const oldSelection = { ...f.destination, id: randomUUID() }, newSelection = { ...f.destination, id: randomUUID() };
  f.service.notion.verifyTarget = async target => {
    if (target.id === oldSelection.id) return first.promise;
    if (target.id === newSelection.id) throw Error('无法读取页面。');
    return { limit: 100 };
  };
  const older = f.service.request('change-destination', { target: oldSelection });
  const newer = await f.service.request('change-destination', { target: newSelection });
  first.resolve();
  assert.equal(newer.ok, false);
  assert.equal((await older).ok, false);
  assert.equal(f.service.destinationChangePending, false);
  assert.equal((await f.service.request('create', { input: 'https://example.com/after-selection' })).ok, true);
  await idle(f.service);
});

test('switching workspace during media preparation uses the new workspace limit and locks the target at upload', async t => {
  const f = fixture(t), preparing = gate(), uploading = gate(), limits = [], writes = [];
  const next = { ...f.destination, workspaceId: randomUUID(), id: randomUUID(), dataSourceId: randomUUID(), kind: 'database' };
  const third = { ...next, workspaceId: randomUUID(), id: randomUUID(), dataSourceId: randomUUID() };
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.notion.verifyTarget = async target => ({ limit: target.workspaceId === f.destination.workspaceId ? 500 : 100 });
  f.service.media.prepareUpload = async (asset, _options, limit) => {
    limits.push(limit);
    if (limit === 500) await preparing.promise;
    return [{ path: asset.path }];
  };
  const upload = f.service.notion.upload, write = f.service.notion.write;
  f.service.notion.upload = async (...args) => { writes.push(args[1].options.destination); await uploading.promise; return upload(...args); };
  f.service.notion.write = async (...args) => { writes.push(args[0].options.destination); return write(...args); };
  try {
    const { jobs: [{ id }] } = await f.service.create({ input: 'https://example.com/change-destination' });
    await until(() => limits.length > 0);
    const changed = await f.service.request('change-destination', { target: next });
    assert.equal(changed.result?.updated, 1, changed.error);
    const saved = JSON.parse(fs.readFileSync(path.join(f.service.location(f.service.jobs.get(id)), 'job.json'), 'utf8'));
    assert.deepEqual(saved.options.destination, next);
    preparing.resolve();
    await until(() => writes.length > 0);
    assert.deepEqual(limits, [500, 100]);
    const late = await f.service.request('change-destination', { target: third });
    assert.equal(late.result?.locked, 1, late.error);
    uploading.resolve(); await idle(f.service);
    assert.deepEqual(writes, [next, next]);
    assert.equal(f.service.jobs.get(id).status, 'completed');
  } finally { preparing.resolve(); uploading.resolve(); await idle(f.service); }
});

test('a text-only task waits for a destination while a workspace change is in progress', async t => {
  const analysis = gate(), writes = [];
  let analysing = false;
  const url = 'https://example.com/await-destination';
  const document = normalizeDocument({ url, nodes: [{ kind: 'paragraph', text: '内容' }] });
  const f = fixture(t, { document, extraction: { run: async () => { analysing = true; return analysis.promise; } } });
  const next = { ...f.destination, workspaceId: randomUUID(), id: randomUUID() };
  f.service.notion.write = async job => { writes.push(job.options.destination); };
  try {
    await f.service.create({ input: url, options: { extraction: { mode: 'auto' } } });
    await until(() => analysing);
    const begun = await f.service.request('change-destination', { pending: true });
    assert.equal(begun.ok, true, begun.error);
    analysis.resolve({ text: '已识别' });
    await until(() => f.service.status().jobs.some(job => job.message === '等待选择新的 Notion 保存位置…'));
    assert.deepEqual(writes, []);
    const selected = await f.service.request('change-destination', { target: next });
    assert.equal(selected.result?.updated, 1, selected.error);
    await idle(f.service);
    assert.deepEqual(writes, [next]);
  } finally { analysis.resolve({}); await f.service.request('change-destination', { target: null }); await idle(f.service); }
});

test('unfinished legacy jobs can change workspace unless their Notion journal already records an attempted write', async t => {
  const f = fixture(t);
  f.service.notion.verifyTarget = async () => { throw Error('Notion 暂时离线'); };
  const { jobs } = await f.service.create({ input: 'https://example.com/legacy-ready\nhttps://example.com/legacy-write' });
  await idle(f.service);
  for (const { id } of jobs) {
    const job = f.service.jobs.get(id);
    assert.equal(job.status, 'failed');
    delete job.notionWriteStarted; f.service.save(job);
  }
  await f.service.close();
  const journal = path.join(f.root, 'write-journal'); fs.mkdirSync(journal);
  fs.writeFileSync(path.join(journal, 'content-' + 'a'.repeat(64) + '.json'), JSON.stringify({
    operation_scope: 'collection:' + jobs[1].id, name: 'create_database_entry', status: 'uncertain'
  }));
  const restored = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, browser: {}, media: {}, notion: { verifyTarget: async () => {} } });
  t.after(() => restored.close());
  const next = { ...f.destination, workspaceId: randomUUID(), id: randomUUID() };
  assert.deepEqual(await restored.request('change-destination', { target: next }), { ok: true, result: { updated: 1, locked: 1, duplicates: 0 } });
  assert.deepEqual(restored.jobs.get(jobs[0].id).options.destination, next);
  assert.deepEqual(restored.jobs.get(jobs[1].id).options.destination, f.destination);
});

test('direct collection checks the saved target after restart on Windows and Mac', async t => {
  for (const [platform, Notion] of [['Windows', CollectionNotion], ['Mac', MacCollectionNotion]]) await t.test(platform, async t => {
    const f = fixture(t), target = f.destination;
    await f.service.configure({ destination: target, favorites: [target] });
    await f.service.close();
    const reads = [];
    let outcome = 404;
    const router = { prepare: async (_signal, workspaceId) => {
      assert.equal(workspaceId, target.workspaceId);
      if (outcome === 'missing') return { workspaces: [], unavailable: [] };
      return { workspaces: [{ id: workspaceId, cfg: { readOnly: false }, client: {
        open: () => ({ execute: async (name, args) => {
          reads.push([name, args.page_id]);
          if (outcome) throw Object.assign(Error('Notion API 返回 HTTP ' + outcome + '。'), { status: outcome });
          if (name === 'read_block_children') return { results: [] };
          return { title: '资料收集' };
        } }), request: async () => ({ bot: {} })
      } }], unavailable: [] };
    } };
    let inspections = 0;
    const reopened = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, media: {},
      notion: new Notion({ root: f.root, router }), browser: { inspect: async () => { inspections++; throw Error('合成测试不读取原网页'); } } });
    try {
      assert.equal(reopened.status().settings.destination.id, target.id);
      const submit = () => reopened.request('create', { input: 'https://example.com/retained-input' });
      const inaccessible = await submit();
      assert.equal(inaccessible.ok, false, 'do not accept collection to an inaccessible saved target');
      assert.equal(inaccessible.code, 'COLLECTION_DESTINATION');
      assert.match(inaccessible.error, /HTTP 404/);
      assert.deepEqual(reads, [['read_page_info', target.id]]);
      assert.equal(reopened.jobs.size, 0);
      assert.equal(inspections, 0);
      assert.deepEqual(reopened.status().settings.favorites.map(item => item.id), [target.id]);

      outcome = 'missing';
      const disconnected = await submit();
      assert.equal(disconnected.code, 'COLLECTION_DESTINATION');
      assert.match(disconnected.error, /目标工作区未连接/);
      assert.equal(reopened.jobs.size, 0);

      outcome = undefined;
      assert.equal((await submit()).ok, true, 'the same verified destination can be used after access is restored');
      await idle(reopened);
    } finally { await reopened.close(); }
  });
});

test('a single existing favorite is restored and remembered for both update and rollback builds', async t => {
  const f = fixture(t);
  await f.service.configure({ destination: null, favorites: [f.destination] });
  await f.service.close();
  let checks = 0;
  const reopened = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, media: {},
    browser: { inspect: async () => { throw Error('合成测试不读取原网页'); } }, notion: { verifyTarget: async target => {
      assert.deepEqual(target, f.destination);
      if (++checks === 1) throw Error('Notion API 连接失败；请检查网络后重试。');
    } } });
  try {
    assert.deepEqual((await reopened.request('state')).result.defaultDestination, f.destination);
    const result = await reopened.request('create', { input: 'https://example.com/restored-favorite' });
    assert.equal(result.ok, true);
    assert.equal(checks, 2, 'retry a transient Notion read once');
    assert.deepEqual(JSON.parse(fs.readFileSync(reopened.settingsFile, 'utf8')).settings.destination, f.destination);
    await idle(reopened);
  } finally { await reopened.close(); }
});

test('retry refreshes legacy Douyin notes and reuses matching image assets while retaining a source-repair checkpoint', async t => {
  const url = 'https://www.douyin.com/note/1234567890123456789';
  const old = normalizeDocument({ sourceRevision: 'douyin-note-v1', url, nodes: [{ kind: 'paragraph', text: '推荐界面文字' }, { kind: 'image', url: 'https://example.com/one.jpg?old=1' }, { kind: 'video', url, platform: 'douyin' }] });
  const corrected = normalizeDocument({ sourceRevision: 'douyin-note-v1', url, nodes: [{ kind: 'paragraph', text: '真实图文正文' }, { kind: 'image', url: 'https://example.com/one.jpg?new=1' }] });
  const f = fixture(t, { document: old });
  await f.service.create({ input: url }); await idle(f.service);
  const job = [...f.service.jobs.values()][0], image = old.nodes[1], asset = job.resources[image.id].asset;
  fs.mkdirSync(path.dirname(asset.path), { recursive: true }); fs.writeFileSync(asset.path, 'fixture');
  job.status = 'partial'; job.document.sourceRevision = undefined;
  f.service.browser.inspect = async () => corrected;
  const downloads = f.calls.filter(call => call.startsWith('download:')).length;
  f.service.retry(job.id); await idle(f.service);
  assert.equal(job.document.sourceRevision, 'douyin-note-v1'); assert.equal(job.document.nodes.filter(node => node.kind === 'video').length, 0);
  assert.equal(job.document.nodes.find(node => node.kind === 'image').id, image.id);
  assert.equal(job.resources[image.id].asset.path, asset.path); assert.equal(f.calls.filter(call => call.startsWith('download:')).length, downloads);
  assert.equal(job.sourceRefresh.pending, true); assert.ok(fs.existsSync(path.join(f.service.location(job), 'source-before-douyin-note-v1.local.json')));
});

test('media process failures retain a useful sanitized cause instead of an unrelated network-and-components message', async t => {
  const f = fixture(t, { document: sourceDocument('https://example.com/broken-media'), media: {
    prepareUpload: async () => { throw Error('ffmpeg exited with code 1: Invalid data found when processing input'); }
  } });
  const { jobs } = await f.service.create({ input: 'https://example.com/broken-media' }); await idle(f.service);
  const job = f.service.jobs.get(jobs[0].id);
  assert.equal(job.status, 'partial');
  assert.match(Object.values(job.resources)[0].error, /媒体处理失败.*ffmpeg.*Invalid data/);
  assert.doesNotMatch(job.warnings.join('\n'), /操作未完成，请检查网络与组件状态/);
});

test('bulk pause stops both queues and bulk resume reuses completed downloads and transcription in source order', async t => {
  const f = fixture(t), acquire = f.service.media.acquire, vision = f.service.media.vision;
  const downloads = [], transcripts = [], writes = []; let blocked = true;
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.media.acquire = async (node, directory, options) => {
    const label = new URL(node.sourceUrl).pathname.slice(1); downloads.push(label);
    if (blocked && label === 'three') await sleep(30000, null, { signal: options.signal });
    return { ...await acquire(node, directory, options), label };
  };
  f.service.media.transcript = async asset => { transcripts.push(asset.label); return { text: '已完成的逐字稿' }; };
  f.service.media.vision = async (asset, options) => {
    if (blocked && asset.label === 'one') await sleep(30000, null, { signal: options.signal });
    return vision(asset, options);
  };
  const write = f.service.notion.write;
  f.service.notion.write = async (job, ...args) => { writes.push(new URL(job.url).pathname.slice(1)); return write(job, ...args); };
  const result = await f.service.create({ input: ['one', 'two', 'three', 'four'].map(name => 'https://example.com/' + name).join('\n') });
  const ids = result.jobs.map(job => job.id);
  await until(() => f.service.jobs.get(ids[1]).status === 'waiting_processing' && f.service.downloading?.id === ids[2] && transcripts.includes('one'));
  const paused = await f.service.request('pause-all');
  assert.equal(paused.ok, true); assert.equal(paused.result.paused, 4); assert.equal(f.service.active, 0);
  assert.ok(ids.every(id => f.service.jobs.get(id).status === 'paused'));
  assert.deepEqual(f.service.queue, []); assert.deepEqual(f.service.processingQueue, []); assert.deepEqual(writes, []);
  for (const id of ids.slice(0, 2)) {
    const job = f.service.jobs.get(id), saved = JSON.parse(fs.readFileSync(path.join(f.service.location(job), 'job.json')));
    assert.equal(saved.status, 'paused'); assert.ok(Object.values(saved.resources).every(resource => fs.existsSync(resource.asset.path)));
  }
  blocked = false;
  const resumed = await f.service.request('resume-all'); assert.equal(resumed.ok, true); assert.equal(resumed.result.resumed, 4);
  await idle(f.service);
  assert.deepEqual(writes, ['one', 'two', 'three', 'four']);
  assert.deepEqual(downloads, ['one', 'two', 'three', 'three', 'four']);
  assert.deepEqual(transcripts, ['one', 'two', 'three', 'four']);
  assert.ok(ids.every(id => f.service.jobs.get(id).status === 'completed'));
});

test('bulk resume waits for an in-flight bulk pause before starting another attempt', async t => {
  const f = fixture(t), draining = gate(), acquire = f.service.media.acquire, attempts = []; let first = true, stopped = false;
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.media.acquire = async (node, directory, options) => {
    attempts.push(node.sourceUrl);
    if (first) {
      first = false;
      await new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => {
        stopped = true; void draining.promise.then(() => reject(options.signal.reason));
      }, { once: true }));
    }
    return acquire(node, directory, options);
  };
  try {
    const created = await f.service.create({ input: 'https://example.com/one\nhttps://example.com/two' });
    await until(() => attempts.length === 1);
    const pausing = f.service.request('pause-all'); await until(() => stopped);
    let resumed = false; const continuing = f.service.request('resume-all').then(result => { resumed = true; return result; });
    await sleep(10); assert.equal(resumed, false); assert.equal(attempts.length, 1); assert.equal(f.service.status().pausing, true);
    draining.resolve();
    assert.equal((await pausing).result.paused, 2); assert.equal((await continuing).result.resumed, 2);
    await idle(f.service);
    assert.deepEqual(attempts, ['https://example.com/one', 'https://example.com/one', 'https://example.com/two']);
    assert.ok(created.jobs.every(({ id }) => f.service.jobs.get(id).status === 'completed'));
  } finally { draining.resolve(); }
});

test('bulk resume retries every resumable state once, skips completed and selection tasks, and keeps creation order', async t => {
  const f = fixture(t), current = gate(), reads = [], acquire = f.service.media.acquire;
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.media.acquire = async (node, ...args) => { reads.push(node.sourceUrl); return acquire(node, ...args); };
  f.service.media.vision = async () => { await current.promise; return { text: '画面证据' }; };
  const activeResult = await f.service.create({ input: 'https://example.com/active' });
  await until(() => f.service.running?.id === activeResult.jobs[0].id);
  const states = ['failed', 'partial', 'cancelled', 'interrupted', 'paused', 'needs_login', 'awaiting_selection', 'completed'];
  const seeded = states.map((status, index) => ({ version: 1, id: randomUUID(), url: 'https://example.com/' + status, status,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, states.length - index)).toISOString(), options: structuredClone(f.service.settings),
    document: sourceDocument('https://example.com/' + status), resources: {}, analyses: {}, warnings: [],
    ...(status === 'awaiting_selection' ? { previewOnly: true } : {}), ...(status === 'completed' ? { page: { id: randomUUID() } } : {}) }));
  for (const job of seeded) { f.service.jobs.set(job.id, job); f.service.save(job); }
  try {
    const resumed = await f.service.request('resume-all');
    assert.equal(resumed.ok, true); assert.equal(resumed.result.resumed, 6); assert.equal(resumed.result.awaitingSelection, 1);
    assert.equal((await f.service.request('resume-all')).result.resumed, 0);
    current.resolve(); await idle(f.service);
    assert.deepEqual(reads.slice(1), seeded.slice(0, 6).reverse().map(job => job.url));
    assert.ok(seeded.slice(0, 6).every(job => job.status === 'completed'));
    assert.equal(seeded[6].status, 'awaiting_selection'); assert.equal(seeded[7].status, 'completed');
    assert.equal(f.saved.length, 7);
    assert.equal((await f.service.request('pause-all', { id: seeded[0].id })).ok, false);
  } finally { current.resolve(); }
});

test('one task uses unchanged transcription and selected OCR count for recognition and verification', async t => {
  const seen = [], document = sourceDocument('https://example.com/parallel');
  const f = fixture(t, { document, media: {
    transcript: async (_asset, options) => { assert.equal(Object.hasOwn(options, 'instances'), false); seen.push(['transcript', 1]); return { text: '逐字稿' }; },
    ocr: async (_asset, options) => { seen.push(['ocr', options.workers]); return { text: '画面文字' }; },
    vision: async (_asset, options) => { seen.push(['vision', options.workers]); return { text: '画面理解' }; },
    verifyFrameEvidence: async (_asset, options) => { seen.push(['verification', options.workers]); return null; }
  }, extraction: { run: async () => ({ text: '报告' }) } });
  await f.service.create({ input: document.url, options: { ocrWorkers: 3, extraction: { mode: 'auto' } } }); await idle(f.service);
  assert.deepEqual(seen, [['transcript', 1], ['ocr', 3], ['vision', 3], ['verification', 3]]);
});

test('downloads continue in FIFO order while the first source is processed, and later sources wait their turn', async t => {
  const first = gate(), events = []; let downloading = 0, maxDownloads = 0, processing = 0, maxProcessing = 0;
  const f = fixture(t), acquire = f.service.media.acquire, write = f.service.notion.write;
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.media.acquire = async (node, directory, options) => {
    const label = new URL(node.sourceUrl).pathname.slice(1); events.push('download:start:' + label); downloading++; maxDownloads = Math.max(maxDownloads, downloading);
    const asset = await acquire(node, directory, options); downloading--; events.push('download:end:' + label); return { ...asset, label };
  };
  f.service.media.vision = async asset => {
    events.push('process:start:' + asset.label); processing++; maxProcessing = Math.max(maxProcessing, processing);
    if (asset.label === 'one') await first.promise;
    processing--; events.push('process:end:' + asset.label); return { text: '画面证据' };
  };
  f.service.notion.write = async (job, ...args) => { const result = await write(job, ...args); events.push('write:' + new URL(job.url).pathname.slice(1)); return result; };
  try {
    const result = await f.service.create({ input: ['one', 'two', 'three'].map(name => 'https://example.com/' + name).join('\n') });
    const ids = result.jobs.map(job => job.id);
    await until(() => events.includes('process:start:one') && f.service.jobs.get(ids[2]).status === 'waiting_processing');
    assert.deepEqual(events.filter(event => event.startsWith('download:end:')), ['download:end:one', 'download:end:two', 'download:end:three']);
    assert.deepEqual(events.filter(event => event.startsWith('process:start:')), ['process:start:one']);
    assert.deepEqual(f.service.processingQueue, ids.slice(1)); assert.equal(f.service.active, 3);
    assert.equal(f.service.status().jobs.find(job => job.id === ids[1]).message, '素材下载完成，等待按顺序整理…');
    const persisted = JSON.parse(fs.readFileSync(path.join(f.service.location(f.service.jobs.get(ids[1])), 'job.json'))); assert.equal(persisted.status, 'waiting_processing');
    first.resolve(); await idle(f.service);
    assert.equal(maxDownloads, 1); assert.equal(maxProcessing, 1);
    assert.deepEqual(events.filter(event => event.startsWith('write:')), ['write:one', 'write:two', 'write:three']);
    assert.ok(events.indexOf('download:end:three') < events.indexOf('process:end:one'));
    assert.ok(events.indexOf('write:one') < events.indexOf('process:start:two'));
    assert.ok(events.indexOf('write:two') < events.indexOf('process:start:three'));
    assert.ok(ids.every(id => f.service.jobs.get(id).status === 'completed'));
  } finally { first.resolve(); await idle(f.service); }
});

test('a blocked Notion check does not block downloads and retry reuses the downloaded video', async t => {
  const notion = gate(), f = fixture(t); let checks = 0;
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.notion.verifyTarget = async () => { if (++checks === 1) { await notion.promise; throw Error('Notion API 连接失败；请检查网络后重试。'); } return { limit: 1024 ** 2 }; };
  try {
    const result = await f.service.create({ input: 'https://example.com/one\nhttps://example.com/two' });
    const [one, two] = result.jobs.map(job => job.id);
    await until(() => f.service.jobs.get(two).status === 'waiting_processing');
    assert.equal(f.calls.filter(call => call === 'download:video').length, 2);
    notion.resolve(); await idle(f.service); assert.equal(f.service.jobs.get(one).status, 'failed'); assert.equal(f.service.jobs.get(two).status, 'completed');
    f.service.retry(one); assert.equal(f.service.jobs.get(one).message, '等待按顺序读取和下载…'); await idle(f.service); assert.equal(f.service.jobs.get(one).status, 'completed');
    assert.equal(f.calls.filter(call => call === 'download:video').length, 2);
  } finally { notion.resolve(); await idle(f.service); }
});

test('cancelling a download and a waiting report preserves the current processing task and advances the download queue', async t => {
  const first = gate(), f = fixture(t), acquire = f.service.media.acquire, vision = f.service.media.vision;
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.media.acquire = async (node, directory, options) => { if (node.sourceUrl.endsWith('/two')) await sleep(10000, null, { signal: options.signal }); return acquire(node, directory, options); };
  f.service.media.vision = async (asset, options) => { if (f.service.jobs.get(f.service.running.id).url.endsWith('/one')) await first.promise; return vision(asset, options); };
  try {
    const result = await f.service.create({ input: 'https://example.com/one\nhttps://example.com/two\nhttps://example.com/three' });
    const [one, two, three] = result.jobs.map(job => job.id);
    await until(() => f.service.running?.id === one && f.service.downloading?.id === two);
    assert.equal((await f.service.request('delete-task', { id: two })).ok, false);
    f.service.cancel(two); await until(() => f.service.jobs.get(three).status === 'waiting_processing');
    const third = f.service.jobs.get(three), files = Object.values(third.resources).map(resource => resource.asset.path);
    f.service.cancel(three); assert.equal(third.status, 'cancelled'); assert.equal(f.service.running.id, one); assert.equal(f.service.jobs.get(two).status, 'cancelled');
    assert.ok(files.every(file => fs.existsSync(file))); first.resolve(); await idle(f.service);
    assert.equal(f.service.jobs.get(one).status, 'completed'); assert.equal(f.calls.filter(call => call === 'write').length, 1);
    assert.equal(third.page, undefined); assert.ok(files.every(file => fs.existsSync(file)));
  } finally { first.resolve(); await idle(f.service); }
});

test('shutdown aborts both workers and restored waiting jobs retain downloaded media for retry', async t => {
  const first = gate(), f = fixture(t), acquire = f.service.media.acquire;
  f.service.browser.inspect = async url => sourceDocument(url);
  f.service.media.vision = async (_asset, { signal }) => { first.resolve(); await sleep(10000, null, { signal }); };
  f.service.media.acquire = async (node, directory, options) => { if (node.sourceUrl.endsWith('/three')) await sleep(10000, null, { signal: options.signal }); return acquire(node, directory, options); };
  const result = await f.service.create({ input: 'https://example.com/one\nhttps://example.com/two\nhttps://example.com/three' });
  const [one, two, three] = result.jobs.map(job => job.id);
  await first.promise; await until(() => f.service.downloading?.id === three && f.service.jobs.get(two).status === 'waiting_processing');
  const secondFile = Object.values(f.service.jobs.get(two).resources)[0].asset.path;
  await f.service.close(); assert.equal(f.service.running, null); assert.equal(f.service.downloading, null);
  assert.equal(f.service.jobs.get(one).status, 'cancelled'); assert.equal(f.service.jobs.get(three).status, 'cancelled'); assert.ok(fs.existsSync(secondFile));
  const restored = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, browser: {}, media: f.service.media, notion: f.service.notion }); t.after(() => restored.close());
  restored.settings = preferences({ keepHistory: true }, restored.settings);
  assert.equal(restored.jobs.get(two).status, 'interrupted'); f.calls.length = 0; restored.media.vision = async () => ({ text: '恢复后的画面' });
  restored.retry(two); await idle(restored); assert.equal(restored.jobs.get(two).status, 'completed'); assert.equal(f.calls.some(call => call.startsWith('download:')), false);
});

test('a completed video is redistilled from its archive without downloading, transcribing, OCRing, or uploading again', async t => {
  const document = normalizeDocument({ title: '制作样片', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4', caption: '字幕动画' }] });
  const stages = []; let visionVersion = 0;
  const f = fixture(t, { document, media: {
    ocr: async () => { stages.push('ocr'); return { text: '原有画面文字', dense: true }; },
    vision: async (_asset, options) => { stages.push('vision'); if (++visionVersion > 1) { assert.equal(options.style, true); assert.equal(options.engine, 'local'); } return { text: '画面版本 ' + visionVersion }; }
  }, extraction: { run: async (job, nodes) => {
    stages.push('distil'); assert.equal(job.options.extraction.mode, 'style'); assert.equal(job.options.extraction.preference, '重点讲字幕动画');
    const analysis = job.analyses[nodes[0].id]; assert.equal(analysis.transcript.text, '原始语音逐字稿'); assert.equal(analysis.ocr.text, '原有画面文字'); assert.equal(analysis.vision.text, '画面版本 2');
    return { text: '## 蒸馏到我的视频\n复现字幕动画', name: '画面与视频制作拆解', key: 'style' };
  } } });
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { keepLocal: true } }); await idle(f.service);
  const original = f.service.jobs.get(id), indexFile = path.join(original.exportDirectory, 'content.json');
  const before = fs.readFileSync(indexFile, 'utf8'), originalPage = original.page.id;
  assert.equal(original.status, 'completed'); f.calls.length = 0; stages.length = 0;
  f.service.settings = preferences({ types: ['text'] }, f.service.settings);
  const response = await f.service.request('redistill', { id, preference: '重点讲字幕动画', visionEngine: 'local' }); assert.equal(response.ok, true); await idle(f.service);
  const result = f.service.jobs.get(response.result.id), video = result.resources[document.nodes[0].id].asset;
  assert.equal(result.status, 'completed'); assert.notEqual(result.page.id, originalPage); assert.notEqual(result.exportDirectory, original.exportDirectory);
  assert.deepEqual(f.calls, ['write']); assert.deepEqual(stages, ['vision', 'distil']);
  assert.equal(fs.readFileSync(indexFile, 'utf8'), before); assert.equal(original.analyses[document.nodes[0].id].vision.text, '画面版本 1');
  assert.ok(video.path.startsWith(result.exportDirectory + path.sep)); assert.equal(fs.readFileSync(video.path, 'utf8'), 'fixture');
  const plan = f.saved.at(-1), linked = plan.blocks.find(block => block.paragraph?.rich_text.some(span => span.text.link?.url.endsWith(originalPage.replaceAll('-', ''))));
  assert.ok(linked); assert.equal(plan.blocks.some(block => block.type === 'video'), false); assert.equal(plan.blocks.some(block => block.paragraph?.rich_text.some(span => /处理未完成/.test(span.text.content))), false);
  assert.match(fs.readFileSync(path.join(result.exportDirectory, '画面与视频制作拆解.md'), 'utf8'), /复现字幕动画/);
  const duplicate = f.service.redistill({ id, preference: '重点讲字幕动画', visionEngine: 'local' }); assert.equal(duplicate.existing, true); assert.equal(duplicate.id, result.id);
});

test('retained local materials can be redistilled after completed history is cleared and after restarting', async t => {
  const document = normalizeDocument({ title: '保留的视频', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const f = fixture(t, { document, extraction: { run: async () => ({ name: '画面与视频制作拆解', key: 'style', text: '本地视频制作拆解' }) } });
  f.service.settings = preferences({ keepHistory: false }, f.service.settings);
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { keepLocal: true } }); await idle(f.service);
  const original = f.service.jobs.get(id), directory = original.exportDirectory;
  assert.equal(original.historyCleared, true); assert.equal(f.service.status().jobs.length, 0); assert.equal(f.service.status().latestCompletion.canRedistill, true);
  const fromReceipt = f.service.redistill({ id }); await idle(f.service); assert.equal(f.service.jobs.get(fromReceipt.id).status, 'completed');
  await f.service.close();
  const restarted = new CollectionService({ root: f.root, downloadsDirectory: path.join(f.root, 'Downloads'), binaries: { status: () => ({}) },
    browser: { inspect: async () => { throw Error('must not fetch source'); } }, notion: f.service.notion, media: f.service.media, extraction: f.service.extractor }); t.after(() => restarted.close());
  assert.equal(restarted.jobs.size, 0); f.calls.length = 0;
  const response = await restarted.request('redistill', { directory }); assert.equal(response.ok, true); await idle(restarted);
  const report = restarted.jobs.get(response.result.id); assert.equal(report.status, 'completed'); assert.deepEqual(f.calls, ['vision', 'write']);
  assert.equal(fs.existsSync(path.join(directory, 'content.json')), true);
});

test('older archives recover media metadata locally and reuse text when their old frame paths no longer exist', async t => {
  const document = normalizeDocument({ title: '旧版资料', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const f = fixture(t, { document, extraction: { run: async (job, nodes) => {
    assert.equal(job.analyses[nodes[0].id].ocr.text, '保留的OCR文字'); return { text: '旧资料的新制作拆解', name: '画面与视频制作拆解' };
  } } });
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { keepLocal: true } }); await idle(f.service);
  const job = f.service.jobs.get(id), file = path.join(job.exportDirectory, 'content.json'), archive = JSON.parse(fs.readFileSync(file));
  delete archive.assets; delete archive.destination;
  archive.analyses[document.nodes[0].id].ocr = { text: '保留的OCR文字', frames: [{ frame: 'Z:\\missing\\frame.jpg', time: 0 }], recognizedFramePaths: ['Z:\\missing\\frame.jpg'] };
  fs.writeFileSync(file, JSON.stringify(archive)); let probes = 0;
  f.service.media.probe = async () => { probes++; return { duration: 10, video: true, audio: true }; };
  f.calls.length = 0;
  const created = f.service.redistill({ directory: job.exportDirectory, destination: f.destination }); await idle(f.service);
  const result = f.service.jobs.get(created.id); assert.equal(result.status, 'completed'); assert.equal(probes, 1); assert.deepEqual(f.calls, ['vision', 'write']);
  assert.equal(result.analyses[document.nodes[0].id].ocr.frames, undefined);
});

test('a failed new visual pass blocks distillation, and retries reuse each completed stage and the source archive', async t => {
  const document = normalizeDocument({ title: '重试样片', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  let redistilling = false, visualAttempts = 0, distilAttempts = 0;
  const f = fixture(t, { document, media: { vision: async () => {
    if (redistilling && ++visualAttempts === 1) throw Error('画面识别暂时失败'); return { text: '新画面证据' };
  } }, extraction: { run: async () => { if (++distilAttempts === 1) throw Error('蒸馏暂时失败'); return { text: '制作拆解成功', name: '画面与视频制作拆解' }; } } });
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { keepLocal: true } }); await idle(f.service);
  const source = f.service.jobs.get(id), before = fs.readFileSync(path.join(source.exportDirectory, 'content.json'), 'utf8');
  redistilling = true; f.calls.length = 0;
  const created = f.service.redistill({ id }); await idle(f.service); const result = f.service.jobs.get(created.id);
  assert.equal(result.status, 'partial'); assert.equal(result.extraction.stage, 'vision'); assert.equal(distilAttempts, 0); assert.equal(result.page, undefined);
  f.service.retry(result.id); await idle(f.service); assert.equal(result.status, 'partial'); assert.equal(distilAttempts, 1); assert.equal(result.page, undefined);
  f.service.retry(result.id); await idle(f.service); assert.equal(result.status, 'completed'); assert.equal(visualAttempts, 2); assert.equal(distilAttempts, 2); assert.deepEqual(f.calls, ['write']);
  assert.equal(fs.readFileSync(path.join(source.exportDirectory, 'content.json'), 'utf8'), before);
});

test('redistillation rejects missing, changed, and escaped media paths without downloading or creating a report', async t => {
  const document = normalizeDocument({ title: '完整性核对', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const f = fixture(t, { document });
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { keepLocal: true } }); await idle(f.service);
  const original = f.service.jobs.get(id), index = path.join(original.exportDirectory, 'content.json'), saved = JSON.parse(fs.readFileSync(index)), video = original.resources[document.nodes[0].id].asset.path;
  f.calls.length = 0;
  for (const invalid of ['../outside.mp4', video, '素材/missing.mp4']) {
    const archive = structuredClone(saved); archive.files[document.nodes[0].id] = invalid; fs.writeFileSync(index, JSON.stringify(archive));
    assert.equal((await f.service.request('redistill', { directory: original.exportDirectory })).ok, false);
  }
  fs.writeFileSync(index, JSON.stringify(saved)); fs.appendFileSync(video, 'changed');
  const changed = await f.service.request('redistill', { id }); assert.equal(changed.ok, false); assert.match(changed.error, /本地视频已改变/);
  assert.deepEqual(f.calls, []); assert.equal(f.service.jobs.size, 1);
});

test('redistillation requires preserved local materials and never treats a cleared cache as a new download request', async t => {
  const document = normalizeDocument({ title: '已清理', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const f = fixture(t, { document });
  const { jobs: [{ id }] } = await f.service.create({ input: document.url }); await idle(f.service); f.calls.length = 0;
  const result = await f.service.request('redistill', { id }); assert.equal(result.ok, false); assert.match(result.error, /取消勾选「不保留本地资料」/); assert.deepEqual(f.calls, []);
});

test('the actual style extractor and a restarted write retry reuse completed evidence and keep the local style report', async t => {
  const document = normalizeDocument({ title: '本地重蒸馏', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const prompts = [], provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    prompts.push(messages); yield '## 原片效果怎么做\n基于采样画面拆解字幕布局。\n## 展开细节\n### 详情｜技术实现\n按证据制作小样。';
  } };
  const f = fixture(t, { document, provider });
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { keepLocal: true } }); await idle(f.service);
  const write = f.service.notion.write;
  f.service.notion.write = async () => { throw Error('Notion 写入暂时失败'); };
  const created = f.service.redistill({ id, preference: '把字幕布局迁移到我的视频' }); await idle(f.service);
  const result = f.service.jobs.get(created.id); assert.equal(result.status, 'failed'); assert.equal(result.extraction.key, 'style');
  assert.ok(prompts.some(messages => messages.some(message => message.content?.includes('## 用我的内容做新视频'))));
  const generated = prompts.length; assert.ok(generated > 0); await f.service.close();
  const restarted = new CollectionService({ root: f.root, downloadsDirectory: path.join(f.root, 'Downloads'), provider,
    binaries: { status: () => ({}) }, browser: {}, media: f.service.media, notion: { ...f.service.notion, write } }); t.after(() => restarted.close());
  f.calls.length = 0; restarted.retry(created.id); await idle(restarted);
  const completed = restarted.jobs.get(created.id); assert.equal(completed.status, 'completed'); assert.equal(prompts.length, generated); assert.deepEqual(f.calls, ['write']);
  assert.match(fs.readFileSync(path.join(completed.exportDirectory, '画面与视频制作拆解.md'), 'utf8'), /按证据制作小样/);
});

test('selecting both creates two documents, shares media, and recovers the second page after interruption', async t => {
  const document = normalizeDocument({ title: '双向样片', url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  let contentCalls = 0, styleCalls = 0;
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    if (messages[1].content.includes('## 用我的内容做新视频')) {
      if (++styleCalls === 1) throw Error('画面提取暂时失败');
      yield '## 原片效果怎么做\n画面独立结果\n## 展开细节\n### 详情｜技术实现\nWebGL 参考复现';
    } else { contentCalls++; yield '## 专业结论\n内容独立结果\n## 展开细节\n### 详情｜证据链与底层原理\n- 可核对内容'; }
  } };
  let neighborChecks = 0;
  const f = fixture(t, { document, provider, media: { verifyFrameEvidence: async (asset, { vision }) => {
    neighborChecks++;
    assert.equal(asset.kind, 'video');
    assert.equal(vision, '画面识别结果');
    return { text: '邻帧文字确认', resolvedLines: 1 };
  } } });
  const created = new Map(), plans = new Map(); let interrupted = false;
  f.service.notion.write = async (job, nodes, save) => {
    const existing = created.get(job.id);
    if (existing) assert.equal(job.page.id, existing);
    else {
      job.page = { id: randomUUID(), url: 'https://www.notion.so/test' };
      created.set(job.id, job.page.id);
    }
    save();
    if (job.id.endsWith(':style') && !interrupted) { interrupted = true; throw Error('Notion 第二份正文写入中断'); }
    plans.set(job.id, { title: job.document.title, blocks: renderDocument(job.document, nodes, job.resources, job.analyses, job.warnings, job.extraction, job.layout).blocks });
    return job.page;
  };
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { extraction: { mode: 'both' }, denseOcr: false, keepLocal: true } });
  await idle(f.service);
  const job = f.service.jobs.get(id);
  assert.equal(job.status, 'partial');
  assert.equal(created.size, 0);

  f.service.retry(id); await idle(f.service);
  assert.equal(job.status, 'failed');
  const persisted = JSON.parse(fs.readFileSync(path.join(f.root, 'collection/jobs', id, 'job.json'), 'utf8'));
  assert.equal(persisted.reportWrites.content.page.id, created.get(id + ':content'));
  assert.equal(persisted.reportWrites.style.page.id, created.get(id + ':style'));
  assert.equal(persisted.reportWrites.style.resources, undefined);
  f.service.jobs.set(id, persisted);
  f.service.retry(id); await idle(f.service);
  const finished = f.service.jobs.get(id);
  assert.equal(finished.status, 'completed');
  assert.equal(created.size, 2);
  assert.equal(contentCalls, 2); assert.equal(styleCalls, 2);
  assert.equal(neighborChecks, 1);
  assert.match(fs.readFileSync(path.join(finished.exportDirectory, '关键帧文字.md'), 'utf8'), /邻帧文字确认/);
  assert.deepEqual(f.calls.filter(call => ['download:video', 'transcript', 'vision', 'upload'].includes(call)).sort(), ['download:video', 'transcript', 'upload', 'vision']);
  assert.deepEqual(finished.pages.map(page => page.key), ['content', 'style']);
  assert.deepEqual(f.service.status().latestCompletion.pages, finished.pages);
  assert.deepEqual([...plans.values()].map(plan => plan.title), ['双向样片 · 内容理解', '双向样片 · 画面与视频制作拆解']);
  assert.equal(new Set([...plans.values()].map(plan => plan.blocks[0].video.file_upload.id)).size, 1);
  const content = fs.readFileSync(path.join(finished.exportDirectory, '内容理解.md'), 'utf8');
  const style = fs.readFileSync(path.join(finished.exportDirectory, '画面与视频制作拆解.md'), 'utf8');
  assert.match(content, /内容独立结果[\s\S]+<summary>查看依据<\/summary>/);
  assert.doesNotMatch(content, /画面独立结果/);
  assert.match(style, /画面独立结果[\s\S]+<summary>技术实现<\/summary>/);
  assert.doesNotMatch(style, /内容独立结果/);
  assert.equal(fs.existsSync(path.join(finished.exportDirectory, 'AI提取结果.md')), false);
});

test('DeepSeek HTTP 500 preserves the collection and a retry finishes the summary on the same page', async t => {
  const document = normalizeDocument({ title: '抖音视频', url: 'https://v.douyin.com/fixture/', nodes: [
    { kind: 'video', url: 'https://example.com/video.mp4' }
  ] });
  const summary = '## 专业结论\n根据逐字稿生成的总结\n\n## 展开细节\n### 详情｜课程与案例\n- 核对逐字稿。';
  const summaryFailures = [500, 500, 503];
  const provider = new ProviderRouter({ fetchImpl: async () => {
    if (summaryFailures.length) return new Response(null, { status: summaryFailures.shift() });
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: summary }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  } });
  provider.config = () => ({ mode: 'deepseek' });
  provider.key = () => 'fixture';
  const { service, calls } = fixture(t, { document, provider });
  const { jobs: [{ id }] } = await service.create({ input: document.url, options: { vision: false, extraction: { mode: 'auto' } } });
  await idle(service);
  const job = service.jobs.get(id);
  assert.equal(job.status, 'partial');
  assert.equal(job.classification.type, '内容理解');
  assert.equal(job.message, '已保存已获取的内容；AI 总结未完成，请查看具体原因后重试。');
  assert.match(job.warnings.join('\n'), /内容提取待完成：DeepSeek API 返回 HTTP 500.*服务端.*稍后重试/);
  assert.equal(provider.requests, 2);
  const pageId = job.page.id;

  service.retry(id);
  await idle(service);
  assert.equal(job.status, 'completed');
  assert.equal(job.extraction.text, summary);
  assert.equal(job.page.id, pageId);
  assert.equal(provider.requests, 5);
  assert.equal(calls.filter(call => call === 'download:video').length, 1);
  assert.equal(calls.filter(call => call === 'transcript').length, 1);
});

test('failed video download defers summary despite a page title and recovers on the same page', async t => {
  let fail = true, summaries = 0;
  const document = normalizeDocument({ title: 'Jensen Huang interview', url: 'https://www.youtube.com/watch?v=fixture', nodes: [
    { kind: 'heading', text: 'Jensen Huang interview', level: 1 }, { kind: 'video', url: 'https://www.youtube.com/watch?v=fixture' }] });
  const f = fixture(t, { document, media: { acquire: async (node, directory) => {
    if (fail) throw Error('下载失败：HTTP 502');
    fs.mkdirSync(directory, { recursive: true }); const file = path.join(directory, 'original.mp4'); fs.writeFileSync(file, 'video'); return { path: file, kind: node.kind, audio: true, duration: 1 };
  } }, extraction: { run: async job => { summaries++; assert.equal(job.analyses[document.nodes[1].id].transcript.text, '原始语音逐字稿'); return { name: '访谈', text: '有逐字稿依据的总结' }; } } });
  f.service.settings = preferences({ extraction: { mode: 'auto' }, vision: false }, f.service.settings);
  await f.service.create({ input: document.url }); await idle(f.service);
  const job = [...f.service.jobs.values()][0];
  assert.equal(summaries, 0, 'a failed download must not call the summarizer with just the title');
  assert.equal(job.status, 'partial'); assert.equal(job.extraction.deferred, true);
  assert.doesNotMatch(job.message, /登录/); assert.match(job.message, /下载/);
  const page = job.page.id; fail = false; f.service.retry(job.id); await idle(f.service);
  assert.equal(job.status, 'completed'); assert.equal(summaries, 1); assert.equal(job.page.id, page);
});

test('failed transcription defers summary even if video frames and webpage text are available', async t => {
  let fail = true, summaries = 0;
  const f = fixture(t, { media: { transcript: async () => { if (fail) throw Error('本地转写进程中断'); return { text: '完整逐字稿' }; } },
    extraction: { run: async () => { summaries++; return { text: '完整总结', name: '访谈' }; } } });
  f.service.settings = preferences({ extraction: { mode: 'auto' } }, f.service.settings);
  await f.service.create({ input: 'https://example.com/article' }); await idle(f.service);
  const job = [...f.service.jobs.values()][0]; assert.equal(summaries, 0); assert.equal(job.extraction.stage, 'transcript');
  const downloads = f.calls.filter(call => call.startsWith('download:')).length;
  fail = false; f.service.retry(job.id); await idle(f.service);
  assert.equal(job.status, 'completed'); assert.equal(summaries, 1);
  assert.equal(f.calls.filter(call => call.startsWith('download:')).length, downloads);
});

test('a music-only video completes collection and uses the frames for its summary', async t => {
  const document = normalizeDocument({ title: '纯音乐视频', url: 'https://example.com/music',
    nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const node = document.nodes[0];
  const f = fixture(t, { document, extraction: { run: async job => {
    const { transcript, vision } = job.analyses[node.id];
    assert.equal(transcript.text, '');
    assert.equal(transcript.note, '未识别到清晰语音。');
    assert.equal(transcript.operator.complete, true);
    assert.equal(vision.text, '画面识别结果');
    return { text: '基于画面的总结' };
  } } });
  const media = new CollectionMedia({ platform: 'win32', operator: { transcribeFile: ({ source, language, signal }) => transcribeGpuFile({
    source, language, signal, root: f.root, outputDirectory: path.join(f.root, 'transcription'),
    ffmpeg: process.execPath, runtime: { model: 'large-v3-turbo', pythonExecutable: process.execPath, modelDirectory: f.root },
    executeImpl: async (_file, args) => fs.writeFileSync(args.at(-1), Buffer.alloc(16000 * 2)),
    providerFactory: () => ({ status: () => ({ device: 'cuda' }), retain() {}, probe: async () => {}, close() {},
      request: async (_kind, _fields, _signal, record) => {
        const result = { text: '', segments: [] };
        record(result);
        return result;
      } })
  }) } });
  f.service.media.transcript = media.transcript.bind(media);
  await f.service.create({ input: document.url, options: { extraction: { mode: 'auto' } } });
  await idle(f.service);
  const job = [...f.service.jobs.values()][0];
  assert.equal(job.status, 'completed', job.warnings.join('\n'));
  assert.equal(job.extraction.text, '基于画面的总结');
});

test('upgrading a legacy successful transcript preserves its history but a new operator failure pauses summary', async t => {
  let summaries = 0;
  const document = normalizeDocument({ title: 'Legacy video', url: 'https://example.com/legacy-video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const f = fixture(t, { document, media: { vision: async () => { throw Error('画面未完成'); } }, extraction: { run: async () => { summaries++; return { text: 'summary', name: '访谈' }; } } });
  await f.service.create({ input: document.url }); await idle(f.service);
  const job = [...f.service.jobs.values()][0], analysis = job.analyses[document.nodes[0].id];
  assert.equal(analysis.transcript.text, '原始语音逐字稿'); assert.equal(job.status, 'partial');
  f.service.media.operator = {}; f.service.media.transcript = async () => { throw Error('独立 GPU 转写未完成'); };
  f.service.media.vision = async () => ({ text: 'frames' }); job.options.extraction.mode = 'auto';
  f.service.retry(job.id); await idle(f.service);
  assert.equal(summaries, 0); assert.equal(analysis.transcript, undefined);
  assert.equal(analysis.transcriptHistory[0].result.text, '原始语音逐字稿'); assert.equal(job.extraction.stage, 'transcript');
});

test('restoring an old failed video task suppresses its metadata-only summary classification', async t => {
  const f = fixture(t, { media: { acquire: async () => { throw Error('媒体下载未完成，请在收集浏览器中登录并确认原始内容可播放。'); } } });
  await f.service.create({ input: 'https://example.com/article' }); await idle(f.service);
  const job = [...f.service.jobs.values()][0]; job.options.extraction.mode = 'auto';
  job.extraction = { name: '通用总结', text: '没有实际内容的旧总结' }; job.classification = { type: '通用', title: '资料内容概览' }; f.service.save(job);
  const restored = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, browser: {}, media: {}, notion: {} }); t.after(() => restored.close());
  const recovered = restored.jobs.get(job.id); assert.equal(recovered.extraction.deferred, true); assert.equal(recovered.extraction.text, undefined);
  assert.equal(recovered.classification, undefined); assert.doesNotMatch(recovered.message, /登录/);
  assert.ok(recovered.warnings.every(warning => !warning.includes('登录')));
});

test('account checks are passive by default, require an explicit boolean for live verification, and leave the queue alone', async t => {
  const f = fixture(t), checks = [];
  f.service.browser.accounts = async (_signal, options) => { checks.push(options.verify); return [{ id: 'bilibili', state: options.verify ? 'valid' : 'deferred' }]; };
  assert.equal((await f.service.request('accounts')).result[0].state, 'deferred');
  assert.equal((await f.service.request('accounts', { verify: true })).result[0].state, 'valid');
  assert.equal((await f.service.request('accounts', { verify: 'true' })).ok, false);
  assert.deepEqual(checks, [false, true]); assert.equal(f.service.queue.length, 0);
});

test('deleting a failed task removes its files and journals, preserves other tasks and original sources, and survives restart', async t => {
  const f = fixture(t); f.service.notion.verifyTarget = async () => { throw Error('Notion 暂时离线'); };
  const source = path.join(f.root, '用户原始视频.mp4'); fs.writeFileSync(source, 'original');
  const result = await f.service.create({ input: source }); await idle(f.service); const id = result.jobs[0].id, job = f.service.jobs.get(id);
  assert.equal(job.status,'failed');
  const working = path.join(f.service.location(job),'working','media');fs.mkdirSync(working,{recursive:true});fs.writeFileSync(path.join(working,'partial.mp4.part'),'unfinished');fs.writeFileSync(path.join(working,'transcript.json'),'checkpoint');
  job.resources = { malicious: { asset: { path: source } } };f.service.save(job);
  const journal = path.join(f.root,'write-journal');fs.mkdirSync(journal);
  const own = path.join(journal,'content-'+ 'a'.repeat(64)+'.json'), other = path.join(journal,'content-'+ 'b'.repeat(64)+'.json');
  fs.writeFileSync(own,JSON.stringify({operation_scope:'collection:'+id+':batch:0'}));fs.writeFileSync(other,JSON.stringify({operation_scope:'another-feature'}));
  assert.equal(f.service.status().jobs.find(j=>j.id===id).canDelete,true);
  const deleted = await f.service.request('delete-task',{id});assert.equal(deleted.ok,true);
  assert.equal(f.service.jobs.has(id),false);assert.equal(fs.existsSync(f.service.location(job)),false);assert.equal(fs.existsSync(own),false);assert.equal(fs.existsSync(other),true);assert.equal(fs.readFileSync(source,'utf8'),'original');
  const restored = new CollectionService({root:f.root,binaries:{status:()=>({})},browser:{},media:{},notion:{}});t.after(()=>restored.close());assert.equal(restored.jobs.has(id),false);
});

test('an active task cannot be deleted, and deleting a partial archive preserves its Notion page', async t => {
  const f=fixture(t), result=await f.service.create({input:'https://example.com/article',preview:true});await idle(f.service);
  const id=result.jobs[0].id,job=f.service.jobs.get(id);job.status='downloading';f.service.save(job);
  assert.equal((await f.service.request('delete-task',{id})).ok,false);assert.equal(fs.existsSync(f.service.location(job)),true);
  job.status='partial';job.page={id:randomUUID(),url:'https://www.notion.so/saved'};f.service.save(job);
  const deleted=await f.service.request('delete-task',{id});assert.equal(deleted.ok,true);assert.equal(deleted.result.pageRetained,true);assert.equal(f.calls.includes('write'),false);
});

test('the default local copy uses the native Downloads directory independently of completed task history', async t => {
  const f=fixture(t);f.service.settings=preferences({keepLocal:true,keepHistory:false},f.service.settings);
  const result=await f.service.create({input:'https://example.com/article'});await idle(f.service);
  const job=f.service.jobs.get(result.jobs[0].id), base=path.join(f.root,'Downloads','NotionSwitch');
  assert.equal(f.service.status().defaultDownloadDirectory,base);assert.equal(job.status,'completed');
  const folders=fs.readdirSync(base);assert.equal(folders.length,1);assert.equal(fs.existsSync(path.join(base,folders[0],'content.json')),true);
  assert.equal(folders[0],'一篇混合内容');assert.equal(fs.existsSync(path.join(base,folders[0],'原文.md')),true);
  assert.equal(fs.existsSync(path.join(f.root,'collection/jobs',job.id)),false);assert.equal(preferences().keepLocal,false);
});

test('same-title downloads stay in separate visible folders and deleting a partial task removes only its own folder', async t => {
  const f=fixture(t,{media:{vision:async()=>{throw Error('图片识别暂时失败');}}});f.service.settings=preferences({keepLocal:true},f.service.settings);
  const result=await f.service.create({input:'https://example.com/one\nhttps://example.com/two'});await idle(f.service);
  const [a,b]=result.jobs.map(j=>f.service.jobs.get(j.id));assert.equal(a.status,'partial');assert.equal(b.status,'partial');
  assert.equal(path.basename(a.exportDirectory),'一篇混合内容');assert.equal(path.basename(b.exportDirectory),'一篇混合内容 (2)');
  assert.ok(Object.values(a.resources).every(r=>r.asset.path.startsWith(a.exportDirectory+path.sep)));
  assert.equal(fs.existsSync(path.join(a.exportDirectory,'逐字稿.md')),true);assert.equal(fs.existsSync(path.join(a.exportDirectory,'原文.md')),true);
  const deleted=await f.service.request('delete-task',{id:a.id});assert.equal(deleted.ok,true);assert.equal(deleted.result.pageRetained,true);
  assert.equal(fs.existsSync(a.exportDirectory),false);assert.equal(fs.existsSync(b.exportDirectory),true);assert.equal(f.service.jobs.has(b.id),true);
});

test('a changed download ownership marker prevents deleting user files or task recovery data', async t => {
  const f=fixture(t,{media:{vision:async()=>{throw Error('识别暂时失败');}}});f.service.settings=preferences({keepLocal:true},f.service.settings);
  const result=await f.service.create({input:'https://example.com/article'});await idle(f.service);const job=f.service.jobs.get(result.jobs[0].id);
  const marker=path.join(job.exportDirectory,'.switch-notion-task.json');fs.writeFileSync(marker,JSON.stringify({version:1,taskId:randomUUID()}));
  const deleted=await f.service.request('delete-task',{id:job.id});assert.equal(deleted.ok,false);assert.equal(fs.existsSync(job.exportDirectory),true);assert.equal(fs.existsSync(f.service.location(job)),true);
});

test('a busy download folder keeps the failed task and recovery journal available for another delete attempt', async t => {
  const f=fixture(t,{media:{vision:async()=>{throw Error('识别暂时失败');}}});f.service.settings=preferences({keepLocal:true},f.service.settings);
  const result=await f.service.create({input:'https://example.com/article'});await idle(f.service);const job=f.service.jobs.get(result.jobs[0].id);
  const journal=path.join(f.root,'write-journal');fs.mkdirSync(journal);const record=path.join(journal,'content-'+ 'c'.repeat(64)+'.json');fs.writeFileSync(record,JSON.stringify({operation_scope:'collection:'+job.id+':batch:0'}));
  const remove=fs.rmSync;
  try { fs.rmSync=(target,options)=>{if(target===job.exportDirectory)throw Error('下载目录正在使用，请稍后删除。');return remove(target,options);};assert.equal((await f.service.request('delete-task',{id:job.id})).ok,false); }
  finally { fs.rmSync=remove; }
  assert.equal(f.service.jobs.has(job.id),true);assert.equal(fs.existsSync(f.service.location(job)),true);assert.equal(fs.existsSync(record),true);
  assert.equal((await f.service.request('delete-task',{id:job.id})).ok,true);assert.equal(fs.existsSync(job.exportDirectory),false);
});
test('saved extraction preference persists offline and keeps the destination', async t => {
  const f = fixture(t); f.service.notion.verifyTarget = async () => { throw Error('Notion 离线'); };
  fs.mkdirSync(f.service.directory, { recursive: true });
  fs.writeFileSync(f.service.settingsFile, JSON.stringify({ version: 1, settings: { ...f.service.settings, denseOcr: false } }));
  const migrated = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, browser: {}, media: {}, notion: {} });
  assert.equal(migrated.settings.denseOcr, true); migrated.close();
  await f.service.configure({ denseOcr: false, extraction: { mode: 'auto', preference: '重点总结主播的口播风格' } });
  const restored = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, browser: {}, media: {}, notion: {} });
  assert.equal(restored.settings.extraction.preference, '重点总结主播的口播风格'); assert.equal(restored.settings.extraction.mode, 'auto');
  assert.equal(restored.settings.denseOcr, false);
  assert.deepEqual(restored.settings.destination, f.destination); restored.close();
});
test('successful no-history collection clears only its own records and keeps a session-only Notion receipt', async t => {
  const f = fixture(t); f.service.settings = preferences({ keepHistory: false }, f.service.settings);
  const result = await f.service.create({ input: 'https://example.com/article', preview: true }); await idle(f.service);
  const id = result.jobs[0].id, journal = path.join(f.root, 'write-journal'); fs.mkdirSync(journal);
  const own = path.join(journal, 'content-' + 'a'.repeat(64) + '.json'), other = path.join(journal, 'content-' + 'b'.repeat(64) + '.json');
  fs.writeFileSync(own, JSON.stringify({ operation_scope: 'collection:' + id + ':batch:0' })); fs.writeFileSync(other, JSON.stringify({ operation_scope: 'another-feature' }));
  assert.equal(fs.existsSync(path.join(f.root, 'collection/jobs', id, 'job.json')), true);
  f.service.select(id, { ids: [f.document.nodes[1].id] }); await idle(f.service);
  assert.equal(fs.existsSync(path.join(f.root, 'collection/jobs', id)), false); assert.equal(fs.existsSync(own), false); assert.equal(fs.existsSync(other), true);
  assert.equal(f.service.status().jobs.length, 0); assert.ok(f.service.status().latestCompletion.page.id);
  assert.equal(f.service.jobs.get(id).historyCleared, true);
  const duplicate = await f.service.create({ input: 'https://example.com/article' });
  assert.equal(duplicate.jobs[0].status, 'completed'); assert.equal(duplicate.jobs[0].page.id, f.service.status().latestCompletion.page.id);
  assert.equal(fs.existsSync(path.join(f.root, 'collection/jobs', id)), false);
  const restored = new CollectionService({ root: f.root, binaries: { status: () => ({}) }, browser: {}, media: {}, notion: {} });
  assert.equal(restored.jobs.size, 0); restored.close();
});
test('rereading local media before selection retains the local source and detects replacement', async t => {
  const f = fixture(t), file = path.join(f.root, '原始 视频.mp4'); fs.writeFileSync(file, 'user-owned video');
  const result = await f.service.create({ input: file, preview: true }); await idle(f.service); const id = result.jobs[0].id;
  assert.equal(f.service.jobs.get(id).status, 'awaiting_selection');
  f.service.browser.inspect = async () => { throw Error('local files must never use the browser'); };
  f.service.reread(id); await idle(f.service);
  const job = f.service.jobs.get(id); assert.equal(job.status, 'awaiting_selection'); assert.equal(job.document.sourceKind, 'local');
  fs.writeFileSync(file, 'replacement content'); assert.throws(() => f.service.reread(id), /改变/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement content');
});
test('local paths use the same input queue and extraction retries preserve the original upload', async t => {
  let fail = true, reads = 0;
  const f = fixture(t, { extraction: { run: async job => { if (fail) throw Error('DeepSeek 暂时失败。'); return { text: '## 操作步骤\n- 第一步', name: '音视频提取' }; } }, media: {
    importLocal: async (source, directory) => { reads++; fs.mkdirSync(directory, { recursive: true }); const file = path.join(directory, 'original.wav'); fs.copyFileSync(source.path, file); return { path: file, kind: source.kind, duration: 1, audio: true }; }
  } });
  f.service.settings = preferences({ keepHistory: false, extraction: { mode: 'auto' }, vision: false }, f.service.settings);
  const file = path.join(f.root, '原始 音频.wav'); fs.writeFileSync(file, 'user-owned media');
  const result = await f.service.create({ input: '"' + file + '"' }); await idle(f.service); const id = result.jobs[0].id;
  let job = f.service.jobs.get(id); assert.equal(job.status, 'partial'); assert.equal(fs.existsSync(path.join(f.root, 'collection/jobs', id, 'job.json')), true); const page = job.page.id;
  fail = false; f.service.retry(id); await idle(f.service); job = f.service.jobs.get(id);
  assert.equal(job.status, 'completed'); assert.equal(reads, 1); assert.equal(job.page.id, page);
  assert.equal(fs.readFileSync(file, 'utf8'), 'user-owned media'); assert.equal(fs.existsSync(path.join(f.root, 'collection/jobs', id)), false);
  const blocks = f.saved.at(-1).blocks; assert.ok(blocks.findIndex(b => b.type === 'audio') < blocks.findIndex(b => b.heading_1?.rich_text[0]?.text.content.startsWith('AI 提取结果')));
});
test('choosing a destination after preview updates duplicate detection for later submissions', async t => {
  const f = fixture(t), result = await f.service.create({ input: 'https://example.com/article', preview: true, options: { destination: null } }); await idle(f.service);
  f.service.select(result.jobs[0].id, { ids: [f.document.nodes[1].id], options: { destination: f.destination } }); await idle(f.service);
  const again = await f.service.create({ input: 'https://example.com/article' });
  assert.equal(again.jobs[0].id, result.jobs[0].id); assert.equal(again.jobs[0].existing, true); assert.equal(f.calls.filter(call => call === 'write').length, 1);
});
test('complete mixed collection preserves original order, stores transcripts separately and snapshots per-task choices', async t => {
  const f = fixture(t);
  const result = await f.service.create({ input: 'https://example.com/article', options: { vision: false } }); await idle(f.service);
  const job = f.service.jobs.get(result.jobs[0].id); assert.equal(job.status, 'completed'); assert.equal(f.service.settings.vision, true);
  assert.equal(f.calls.includes('vision'), false); assert.equal(f.calls.filter(x => x === 'transcript').length, 2);
  assert.deepEqual(f.document.nodes.map(node => f.saved[0].blocks[f.saved[0].slots[node.id].start].type), ['heading_1', 'paragraph', 'image', 'paragraph', 'video', 'audio']);
  assert.ok(f.saved[0].blocks.findIndex(b => b.type === 'heading_1' && b.heading_1.rich_text[0]?.text.content === '逐字稿与识别结果') > 6);
  const again = await f.service.create({ input: 'https://example.com/article', options: { vision: false } }); assert.equal(again.jobs[0].existing, true); assert.equal(f.calls.filter(c => c === 'write').length, 1);
});
test('preview pauses before downloads and individual selection saves only selected resources in source order', async t => {
  const f = fixture(t), result = await f.service.create({ input: 'https://example.com/article', preview: true }); await idle(f.service);
  const id = result.jobs[0].id; assert.equal(f.service.jobs.get(id).status, 'awaiting_selection'); assert.deepEqual(f.calls, []);
  f.service.select(id, { ids: [f.document.nodes[4].id, f.document.nodes[1].id], options: { vision: false } }); await idle(f.service);
  assert.deepEqual(f.calls.filter(c => c.startsWith('download:')), ['download:video']);
  assert.deepEqual([f.document.nodes[1], f.document.nodes[4]].map(node => f.saved[0].blocks[f.saved[0].slots[node.id].start].type), ['paragraph', 'video']);
});
test('incomplete authenticated content waits for login instead of claiming a completed archive', async t => {
  const document = normalizeDocument({ title: '受限内容', url: 'https://example.com/private', nodes: [{ kind: 'paragraph', text: '只显示开头' }], requiresLogin: true, incomplete: true });
  const f = fixture(t, { document }); await f.service.create({ input: document.url }); await idle(f.service);
  const job = [...f.service.jobs.values()][0]; assert.equal(job.status, 'needs_login'); assert.equal(f.calls.includes('write'), false);
  f.service.select(job.id, { ids: [document.nodes[0].id], allowPartial: true }); await idle(f.service);
  assert.equal(job.status, 'partial'); assert.equal(f.saved.length, 1);
});
test('vision failure retains originals and transcripts and can retry recognition without re-downloading', async t => {
  let fail = true;
  const f = fixture(t, { media: { vision: async () => { if (fail) throw Error('DeepSeek 余额不足。'); return { text: '已补全画面识别' }; } } });
  await f.service.create({ input: 'https://example.com/article' }); await idle(f.service);
  const job = [...f.service.jobs.values()][0], page = job.page.id; assert.equal(job.status, 'partial');
  const downloads = f.calls.filter(x => x.startsWith('download:')).length; fail = false; f.service.retry(job.id); await idle(f.service);
  assert.equal(job.status, 'completed'); assert.equal(job.page.id, page); assert.equal(f.calls.filter(x => x.startsWith('download:')).length, downloads);
});
test('the shared OCR session closes once the collection queue drains', async t => {
  let closed = 0, unloaded = 0;
  const f = fixture(t, { media: { closeOcrSession: async () => { closed++; }, unloadLocalModel: async () => { unloaded++; } } });
  await f.service.create({ input: 'https://example.com/article' }); await idle(f.service);
  assert.equal(closed, 1); assert.equal(unloaded, 1);
});
test('local Qwen engine only analyzes video keyframes and labels the appendix accordingly', async t => {
  const seen = [];
  const f = fixture(t, { media: { vision: async (asset, options) => { seen.push({ kind: asset.kind, engine: options.engine }); return { text: '本地识别', engine: 'local' }; } } });
  await f.service.create({ input: 'https://example.com/article', options: { visionEngine: 'local' } }); await idle(f.service);
  assert.deepEqual(seen, [{ kind: 'video', engine: 'local' }]);
  assert.match(JSON.stringify(f.saved[0]), /本地千问画面分析/);
});
test('one source downloads its resources in order before it enters the processing queue', async t => {
  const document = normalizeDocument({ title: '多视频', url: 'https://example.com/multi', nodes: [
    { kind: 'video', url: 'https://example.com/one.mp4' }, { kind: 'video', url: 'https://example.com/two.mp4' }] });
  const events = []; let activeDownloads = 0, maxDownloads = 0;
  const f = fixture(t, { document, media: {
    acquire: async (node, directory) => { activeDownloads++; maxDownloads = Math.max(maxDownloads, activeDownloads); events.push('download:start:' + node.url); fs.mkdirSync(directory, { recursive: true }); await sleep(40); const file = path.join(directory, 'asset.bin'); fs.writeFileSync(file, 'fixture'); activeDownloads--; events.push('download:end:' + node.url); return { path: file, kind: node.kind, duration: 1, audio: true, marker: node.url }; },
    transcript: async () => ({ text: '' }),
    vision: async (asset, options) => { events.push('vision:start:' + asset.marker); await sleep(80); events.push('vision:end:' + asset.marker); return { text: '本地画面', engine: options.engine }; },
    prepareUpload: async asset => [{ path: asset.path, kind: asset.kind }]
  } });
  await f.service.create({ input: 'https://example.com/multi', options: { transcribe: false, visionEngine: 'local' } }); await idle(f.service);
  assert.equal(maxDownloads, 1);
  assert.ok(events.indexOf('download:end:https://example.com/one.mp4') < events.indexOf('download:start:https://example.com/two.mp4'));
  assert.ok(events.indexOf('download:end:https://example.com/two.mp4') < events.indexOf('vision:start:https://example.com/one.mp4'));
  assert.equal(events.filter(event => event.startsWith('vision:end:')).length, 2);
});
test('cancel stops remaining stages, persisted interrupted work reloads and malformed requests expose no credentials', async t => {
  const f = fixture(t, { media: { acquire: async (_node, _directory, { signal }) => { await sleep(10000, null, { signal }); } } });
  const result = await f.service.create({ input: 'https://example.com/article' }); await sleep(30); f.service.cancel(result.jobs[0].id); await idle(f.service);
  assert.equal(f.service.jobs.get(result.jobs[0].id).status, 'cancelled'); assert.equal(f.calls.includes('write'), false);
  const response = await f.service.request('configure', { settings: { apiKey: 'secret_should_not_exist' } }); assert.equal(response.ok, false); assert.equal(JSON.stringify(response).includes('secret_should_not_exist'), false);
  const file = path.join(f.root, 'collection/jobs', result.jobs[0].id, 'job.json'), job = JSON.parse(fs.readFileSync(file)); job.status = 'uploading'; fs.writeFileSync(file, JSON.stringify(job));
  const restored = new CollectionService({ root: f.root, browser: {}, media: {}, notion: {}, binaries: { status: () => ({}) } });
  assert.equal(restored.jobs.get(job.id).status, 'interrupted'); restored.close();
});

test('OCR runs for videos even when visual description is disabled', async t => {
  const seen = [];
  const f = fixture(t, { media: {
    ocr: async () => { seen.push('ocr'); return { text: '【关键帧文字】\n视频时间 0.0 秒：屏幕字', note: '基于 1 张关键帧', engine: 'mediaocr', frames: [{ frame: path.join(t.name, 'frame.jpg'), time: 0 }] }; },
    vision: async () => { seen.push('vision'); return { text: '画面描述' }; } } });
  await f.service.create({ input: 'https://example.com/article', options: { vision: false, transcribe: false } }); await idle(f.service);
  const video = f.document.nodes.find(node => node.kind === 'video');
  const job = [...f.service.jobs.values()].find(item => item.status === 'completed');
  assert.deepEqual(seen, ['ocr']); assert.match(job.analyses[video.id].ocr.text, /屏幕字/);
  assert.equal(job.analyses[video.id].vision, undefined);
});
test('a dense OCR timeout resumes after restart without repeating the upload, transcript or vision', async t => {
  const document = sourceDocument('https://example.com/scan'), starts = [];
  const scanner = new CollectionMedia({ ocr: {}, binaries: { find: () => 'ffmpeg' }, runImpl: async (_exe, args) => {
    const start = Number(args[args.indexOf('-ss') + 1]);
    starts.push(start);
    if (starts.length === 2) throw Error('媒体处理超时，进度已保留。');
    for (let i = 0; i < Number(args[args.indexOf('-frames:v') + 1]); i++) {
      fs.writeFileSync(args.at(-1).replace('%05d', String(i).padStart(5, '0')), 'frame');
    }
  } });
  scanner.recognizeFrameTexts = async frames => frames.map(({ time }) => [19.5, 20].includes(time) ? '跨段字幕' : '');
  const f = fixture(t, { document, media: {
    ocr: (asset, options) => scanner.ocr({ ...asset, duration: 21 }, options),
    vision: async (_asset, { onOcr }) => { f.calls.push('vision'); onOcr({ text: '临时关键帧文字' }); return { text: '已有描述' }; }
  }, extraction: { run: async () => ({ text: '提取结果' }) } });
  const { jobs: [{ id }] } = await f.service.create({ input: document.url, options: { denseOcr: true, extraction: { mode: 'auto' } } });
  await idle(f.service);
  const job = f.service.jobs.get(id), page = job.page.id;
  assert.equal(job.status, 'partial');
  assert.match(job.warnings.join(' '), /画面文字精扫.*20\.0 秒起.*超时/);
  const checkpoints = () => fs.readdirSync(f.service.location(job)).filter(name => name.startsWith('ocr-'));
  assert.equal(checkpoints().length, 1);
  await f.service.close();
  const restored = new CollectionService({ root: f.root, media: f.service.media, notion: f.service.notion, extraction: f.service.extractor });
  t.after(() => restored.close());
  restored.settings = f.service.settings;
  restored.retry(id);
  await idle(restored);
  const resumed = restored.jobs.get(id);
  assert.equal(resumed.status, 'completed', resumed.message);
  assert.equal(resumed.page.id, page);
  assert.deepEqual(starts, [0, 20, 20]);
  assert.match(resumed.analyses[document.nodes[0].id].ocr.text, /19\.5–20\.0 秒：跨段字幕/);
  assert.deepEqual(f.calls, ['download:video', 'transcript', 'vision', 'upload', 'write', 'write']);
  assert.deepEqual(checkpoints(), []);
});
test('an OCR failure leaves the task partial with a visible reason', async t => {
  const f = fixture(t, { media: { ocr: async () => { throw Error('本地文字识别未完成：引擎未准备'); }, vision: async () => ({ text: '画面' }) } });
  await f.service.create({ input: 'https://example.com/article', options: { vision: false, transcribe: false } }); await idle(f.service);
  const job = [...f.service.jobs.values()].find(item => item.status === 'partial');
  assert.ok(job); assert.ok(job.warnings.some(warning => /本地文字识别未完成/.test(warning)));
});
test('an untitled video uses its embedded title or available transcript before writing', async t => {
  const url = 'https://x.com/example/status/123';
  for (const embedded of ['片中标题', '']) {
    const document = normalizeDocument({ url, title: 'X 帖子 · @example · 123', nodes: [{ kind: 'video', url }] });
    const f = fixture(t, { document, media: { transcript: async () => ({ text: '00:03 从图表读懂变化\n后面的内容' }) } });
    const acquire = f.service.media.acquire;
    f.service.media.acquire = async (...args) => ({ ...await acquire(...args), title: embedded });
    const { jobs: [{ id }] } = await f.service.create({ input: url, options: { transcribe: true, vision: false } });
    await idle(f.service);
    const job = f.service.jobs.get(id);
    assert.equal(job.status, 'completed', job.message);
    assert.equal(job.document.title, embedded || '从图表读懂变化');
  }
});

test('a Douyin work retains its share title when the source page exposes only its site name', async t => {
  const f = fixture(t, { document: normalizeDocument({ title: 'www.douyin.com', url: 'https://www.douyin.com/video/123456', nodes: [{ kind: 'video', url: 'https://www.douyin.com/video/123456' }] }) });
  const { jobs: [{ id }] } = await f.service.create({ input: '复制打开抖音，看看【某作者的作品】具体作品标题... [https://v.douyin.com/demo/](https://v.douyin.com/demo/)', preview: true });
  await idle(f.service);
  const job = f.service.jobs.get(id);
  assert.equal(job.document.title, '具体作品标题...');
  assert.equal(job.document.titleSource, 'share');
  assert.match(job.document.warnings.join(' '), /截断/);
  const original = normalizeDocument({ title: 'www.douyin.com', douyinTitles: ['抖音', '实际作品标题 - 抖音'], url: 'https://www.douyin.com/video/123456', nodes: [] });
  assert.equal(original.title, '实际作品标题');
  assert.equal(original.titleSource, 'platform');
});
test('vision-stage OCR recovers an initial OCR failure and is exported separately', async t => {
  const recovered = { text: '视频时间 3.3 秒：补做字幕', note: '由画面识别阶段补做。', engine: 'mediaocr' };
  const f = fixture(t, { media: {
    ocr: async () => { throw Error('本地文字识别未完成：引擎未准备'); },
    vision: async (_asset, options) => { if (options.onOcr && !options.ocrText) options.onOcr(recovered); return { text: '画面描述' }; }
  } });
  const { jobs: [{ id }] } = await f.service.create({ input: 'https://example.com/article', options: { vision: true, transcribe: false, keepLocal: true } });
  await idle(f.service);
  const job = f.service.jobs.get(id), video = f.document.nodes.find(node => node.kind === 'video');
  assert.equal(job.status, 'completed');
  assert.equal(f.service.localDirectory(id), job.exportDirectory);
  assert.deepEqual(job.analyses[video.id].ocr, recovered);
  assert.match(fs.readFileSync(path.join(job.exportDirectory, '关键帧文字.md'), 'utf8'), /补做字幕/);
});
test('a resumed task uses the currently configured vision engine', async t => {
  const engines = [];
  const f = fixture(t, { media: { vision: async (_asset, options) => { engines.push(options.engine); if (options.engine === 'local') throw Error('本地识别失败'); return { text: 'API 画面', engine: 'deepseek' }; } } });
  const result = await f.service.create({ input: 'https://example.com/article', options: { visionEngine: 'local', vision: true, transcribe: false } }); await idle(f.service);
  const id = result.jobs[0].id, job = f.service.jobs.get(id);
  assert.equal(job.status, 'partial'); assert.deepEqual(engines, ['local']);
  assert.equal(f.service.localDirectory(id), path.join(f.service.location(job), 'working'));
  f.service.settings = preferences({ visionEngine: 'deepseek' }, f.service.settings);
  f.service.retry(id); await idle(f.service);
  assert.ok(engines.includes('deepseek')); assert.equal(job.options.visionEngine, 'deepseek');
  const video = f.document.nodes.find(node => node.kind === 'video');
  assert.equal(job.analyses[video.id].vision.text, 'API 画面');
});
test('video-hint detects video input through the request allowlist', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.service.request('video-hint', { input: 'https://b23.tv/abc' }), { ok: true, result: true });
  assert.deepEqual(await f.service.request('video-hint', { input: 'https://example.com/article' }), { ok: true, result: false });
});
test('completed tasks delete working files when local copies are not kept', async t => {
  const f = fixture(t);
  const result = await f.service.create({ input: 'https://example.com/article', options: { keepLocal: false } }); await idle(f.service);
  const job = f.service.jobs.get(result.jobs[0].id);
  assert.equal(job.status, 'completed');
  assert.equal(fs.existsSync(path.join(f.service.location(job), 'working')), false);
  assert.equal(f.service.localDirectory(job.id), f.service.location(job));
  f.service.forgetCompleted(job);
  assert.equal(f.service.localDirectory(job.id), null);
  assert.equal(f.service.localDirectory(randomUUID()), null);
});
