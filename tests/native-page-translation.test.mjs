import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chineseTarget, translatePage } = require('../src/native-page-translation.cjs');
const { MeetingNativeBridge } = require('../src/meeting-summary-native.cjs');
const { uuid } = require('../src/native-context.cjs');
const { json } = require('../src/native-mock.cjs');

function fixture() {
  const [spaceId, userId, page, text, nested, table, row, image, subpage, code, hidden] = Array.from({ length: 11 }, () => randomUUID());
  const blocks = new Map(), reads = [], calls = [];
  function add(id, type, parent, properties, content = []) {
    blocks.set(id, { role: 'reader', value: { id, type, space_id: spaceId, parent_id: parent, parent_table: 'block', properties, content } });
  }
  add(page, 'page', randomUUID(), { title: [['Overview']], secret: [['Database property']] }, [text, image, table, subpage, code]);
  add(text, 'toggle', page, { title: [[' See ', [['b']]], ['details', [['a', 'https://private.invalid/']]],
    ['‣', [['u', userId]]], ['x', [['e', 'a=b']]], ['inlineCode', [['c']]]] }, [nested]);
  add(nested, 'bulleted_list', text, { title: [['Friday']] });
  add(image, 'image', page, { title: [['secret.png']], caption: [['Photo']], source: [['private-url']] });
  add(table, 'table', page, {}, [row]);
  add(row, 'table_row', table, { a: [['Name']], b: [['927']], c: [['Date']] });
  add(subpage, 'page', page, { title: [['Other page']] }, [hidden]);
  add(code, 'code', page, { title: [['privateCode()']] });
  const store = { spaceId, userId, async records(ids) {
    reads.push(...ids);
    return new Map(ids.map(id => [id, blocks.get(id)]));
  } };
  const provider = {
    status: () => ({ mode: 'deepseek' }), config: () => ({ mode: 'deepseek', thinking: 'enabled', reasoningEffort: 'low' }),
    async *generate(args) {
      calls.push(args);
      const items = JSON.parse(args.messages.at(-1).content);
      const result = Object.fromEntries(Object.entries(items).reverse().map(([k, v]) => [k, '译' + v]));
      const output = JSON.stringify(result);
      yield output.slice(0, 9); yield output.slice(9);
    }
  };
  const pointer = { table: 'block', id: page, spaceId };
  return { pointer, store, provider, target: chineseTarget('zh-CN'), blocks, reads, calls,
    spaceId, userId, page, text, nested, row, image, subpage, code, hidden };
}

test('Chinese page preview preserves rich text and only sends translatable content to DeepSeek', async () => {
  const f = fixture(), before = structuredClone(f.blocks);
  const { translatedBlockMap: map } = await translatePage(f);
  assert.deepEqual(map[f.page], { mapping: 'title', value: [['译Overview']] });
  assert.deepEqual(map[f.text], { mapping: 'title', value: [[' 译See ', [['b']]], ['译details', [['a', 'https://private.invalid/']]],
    ...before.get(f.text).value.properties.title.slice(2)] });
  assert.deepEqual(map[f.nested].value, [['译Friday']]);
  assert.deepEqual(map[f.image], { mapping: 'caption', value: [['译Photo']] });
  assert.deepEqual(map[f.row], { mapping: 'properties', properties: { a: { value: [['译Name']] }, c: { value: [['译Date']] } } });
  assert.equal(map[f.subpage], undefined);
  assert.equal(map[f.code], undefined);
  assert.ok(!f.reads.includes(f.hidden));
  assert.deepEqual(f.blocks, before);
  assert.equal(f.calls.length, 1);
  const [request] = f.calls;
  assert.equal(request.config.thinking, 'enabled');
  assert.equal(request.config.reasoningEffort, 'low');
  assert.equal(request.tools, undefined);
  assert.match(request.messages[0].content, /简体中文/);
  assert.deepEqual(Object.values(JSON.parse(request.messages[1].content)).sort(), ['Date', 'Friday', 'Name', 'Overview', 'Photo', 'See', 'details']);
});

test('translation rejects stale, foreign, unreadable or cyclic content before calling the provider', async () => {
  for (const change of [
    f => { f.pointer.table = 'collection'; },
    f => { f.pointer.spaceId = randomUUID(); },
    f => { f.blocks.get(f.text).role = 'none'; },
    f => { f.blocks.get(f.text).value.space_id = randomUUID(); },
    f => { f.blocks.get(f.text).value.parent_id = f.subpage; },
    f => { f.blocks.get(f.text).value.content.push(f.page); },
    f => f.blocks.delete(f.row)
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(translatePage(f), /整页翻译/);
    assert.equal(f.calls.length, 0);
  }
});

test('an incomplete, malformed or stale response cannot replace any part of the page', async () => {
  for (const output of ['{}', 'not json', '{"t0":"译文","t1":"额外"}', '{"wrong":"译文"}', '{"t0":""}', '{"t0":[["bad"]]}']) {
    const f = fixture(); f.blocks.get(f.page).value.content = [];
    f.provider.generate = async function* () { yield output; };
    await assert.rejects(translatePage(f), /译文/);
  }
  const f = fixture(), generate = f.provider.generate;
  f.provider.generate = async function* (args) {
    yield* generate(args);
    f.blocks.get(f.text).value.properties.title = [['Changed']];
  };
  await assert.rejects(translatePage(f), /已变化/);
});

test('long formatted paragraphs are split without breaking emoji and reassembled into one run', async () => {
  const f = fixture(), prefix = 'x'.repeat(5999), text = prefix + '🎉 Friday.\n';
  f.blocks.get(f.page).value = { ...f.blocks.get(f.page).value, properties: { title: [[text, [['i']]]] }, content: [] };
  const { translatedBlockMap } = await translatePage(f);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(translatedBlockMap[f.page].value, [['译' + prefix + '译🎉 Friday.\n', [['i']]]]);
});

test('long pages are batched and cancellation stops subsequent calls', async () => {
  const f = fixture(), controller = new AbortController();
  f.blocks.get(f.text).value.properties.title = Array.from({ length: 90 }, (_, i) => ['Item ' + i]);
  const { translatedBlockMap } = await translatePage(f);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(translatedBlockMap[f.text].value.at(-1), ['译Item 89']);
  f.calls.length = 0;
  const generate = f.provider.generate;
  f.provider.generate = async function* (args) {
    yield* generate(args);
    controller.abort();
  };
  await assert.rejects(translatePage({ ...f, signal: controller.signal }), /abort/i);
  assert.equal(f.calls.length, 1);
});

function desktop(f) {
  const source = fs.readFileSync(new URL('../src/desktop-hook.cjs', import.meta.url), 'utf8');
  const logs = [], forwarded = [];
  const route = vm.runInNewContext(source.slice(source.indexOf('async function route('), source.indexOf('\nfunction install(ses)')) + '\nroute', {
    URL, uuid, chineseTarget, translatePage, json, activePageTranslations: 0, provider: f.provider, meetingBridge: new MeetingNativeBridge(),
    settings: { speech: { enabled: false }, isLoginSyncing: () => false }, nativeSpeech: { enabled: false },
    recordings: { wake() {} }, log: entry => logs.push(entry), localUploadPrefix: '/notion-switch-local-upload/',
    isNotion: host => host === 'app.notion.com', endpoints: new Set()
  });
  const session = { async fetch(url, options) {
    assert.equal(url, 'https://app.notion.com/api/v3/getRecordValues');
    assert.equal(options.headers['x-notion-active-user-header'], f.userId);
    const { requests } = JSON.parse(options.body);
    return json({ results: await f.store.records(requests.map(item => item.id)).then(found => [...found.values()]) });
  } };
  const send = (targetLanguage, spaceId = f.spaceId) => route(new Request('https://app.notion.com/api/v3/translatePage', {
    method: 'POST', headers: { 'x-notion-active-user-header': f.userId, 'x-notion-space-id': spaceId },
    body: JSON.stringify({ pagePointer: f.pointer, sourceLanguage: 'en', targetLanguage })
  }), request => { forwarded.push(request); return new Response('native'); }, session);
  return { send, logs, forwarded };
}

test('desktop translatePage uses the signed-in read bridge for Chinese, preserves other native routes and never forwards failed local translation', async () => {
  const f = fixture(), { send, logs, forwarded } = desktop(f);
  for (const target of ['zh', 'zh-CN', 'zh_Hans', 'Chinese', 'Simplified_Chinese', 'zh-TW']) {
    const response = await send(target);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).translatedBlockMap[f.page].value, [['译Overview']]);
  }
  assert.match(f.calls.at(-1).messages[0].content, /繁體中文/);
  assert.equal((await send('zh-CN', randomUUID())).status, 400);
  f.provider.generate = async function* () { throw Error('Private provider detail'); };
  const failure = await send('zh-CN');
  assert.equal(failure.status, 400);
  assert.doesNotMatch(await failure.text() + JSON.stringify(logs), /Private provider detail|Overview/);
  assert.equal(forwarded.length, 0);
  assert.equal(await (await send('ja')).text(), 'native');
  f.provider.status = () => ({ mode: 'mock' });
  assert.equal(await (await send('zh-CN')).text(), 'native');
  assert.equal(forwarded.length, 2);
});
