// Only called for the explicit, single-run settings checkboxes. Never send
// workspace data to a model or write into an arbitrary first search result.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import provider from '../src/provider.cjs';
import catalog from '../src/native-models.cjs';
import summary from '../src/meeting-summary-instructions.cjs';
import notion from '../src/notion-routing.cjs';

export async function checkModels(root, meter) {
  const router = new provider.ProviderRouter({ root });
  const stream = async (model, messages, options = {}) => {
    const config = { ...router.config({ type: 'explicit', model: model.nativeId }), maxTokens: 280,
      thinking: 'disabled', allowOutputExpansion: false };
    assert.ok(config.mode === 'deepseek' && config.model === model.apiId);
    let output = '';
    const onBilling = meter?.begin(config.model);
    for await (const part of router.generate({ messages, config, onBilling, signal: AbortSignal.timeout(90000), ...options })) output += part;
    return output.trim();
  };
  const [flash] = catalog.models;
  for (const model of catalog.models) {
    assert.equal(await stream(model, [{ role: 'user', content: '只输出 NS748- 后面紧跟 19 加 23 的十进制结果，不加空格、解释或标点。' }]), 'NS748-42');
  }
  const messages = [{ role: 'user', content: '请调用 read_fixture 查询样本 748 的校验码，拿到结果后只输出原始校验码。' }];
  let calls;
  await stream(flash, messages, {
    tools: [{ type: 'function', function: { name: 'read_fixture', description: '读取样本的校验码',
      parameters: { type: 'object', properties: { sample: { type: 'integer' } }, required: ['sample'] } } }],
    onToolCalls: value => { calls = value; }
  });
  assert.equal(calls?.length, 1);
  assert.equal(calls[0].function.name, 'read_fixture');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { sample: 748 });
  const answer = await stream(flash, [...messages, { role: 'assistant', content: null, tool_calls: calls },
    { role: 'tool', tool_call_id: calls[0].id, content: '{"code":"NS748-42"}' }]);
  assert.equal(answer, 'NS748-42');
  const text = await stream(flash, summary.summaryMessages('根据资料生成中文会议摘要。', { language: 'zh' },
    { notes: '合成样例', transcript: '本周开发已经完成。小林下周二复核测试结果。没有其他任务。' },
    { text: '分两行分别呈现进度和待办，保留明确的负责人、时间和任务。' }));
  assert.ok(text.split('\n').some(line => line.includes('开发') && line.includes('完成') && !line.includes('小林')));
  assert.ok(text.split('\n').some(line => ['小林', '下周二', '测试'].every(word => line.includes(word)) && !line.includes('开发')));
  assert.equal(text.split('小林').length, 2);
  return 'Flash、Pro、工具续答、摘要事实核对';
}

export async function checkTestPage(root) {
  const router = new notion.NotionRouter({ root });
  const signal = AbortSignal.timeout(180000), operationScope = randomUUID();
  const targets = [], title = 'NotionSwitch 测试';
  for (const profile of router.profiles()) {
    const client = router.client(profile), config = client.config();
    await router.identify(client, config, signal);
    if (config.readOnly) continue;
    const { execute } = client.open({ signal, operationScope });
    const { results } = await execute('search_pages', { query: title, scope: 'title' });
    for (const page of results) if (page.title === title) targets.push({ execute, parent_page_id: page.page_id });
  }
  assert.equal(targets.length, 1);
  const { execute, parent_page_id } = targets[0];
  const parent = await execute('read_page_info', { page_id: parent_page_id });
  assert.ok(parent.title === title && !parent.in_trash && !parent.is_locked);
  const write = async (tool, input) => {
    const result = await execute(tool, input);
    assert.equal(result.verified, true);
    return result;
  };
  const name = 'Switch Notion 自动检查 ' + operationScope.slice(0, 8);
  const { page_id } = await write('create_page', { parent_page_id, title: name, content: '合成样例待核对' });
  const info = await execute('read_page_info', { page_id });
  assert.ok(info.parent.page_id === parent_page_id && info.title === name);
  const read = () => execute('read_page', { page_id });
  await write('append_page', { page_id, revision: (await read()).revision, content: '校验码 NS748-42' });
  await write('replace_page_text', { page_id, revision: (await read()).revision, old_text: '待核对', new_text: '已核对' });
  const page = await read();
  assert.ok(!page.incomplete && page.markdown.includes('合成样例已核对') && page.markdown.split('NS748-42').length === 2);
  assert.ok(JSON.stringify(await execute('read_block_children', { block_id: page_id })).includes('NS748-42'));
  const { data_source_id, database_id } = await write('create_database', { parent_page_id: page_id, title: '合成数据',
    columns: [{ name: '样本', type: 'title' }, { name: '序号', type: 'number' }, { name: '完成', type: 'checkbox' }] });
  const ids = [];
  for (const n of [1, 2]) ids.push((await write('create_database_entry', {
    data_source_id, properties: { 样本: '样本' + n, 序号: n, 完成: false }
  })).page_id);
  const { property_revision } = await execute('read_database_entry', { page_id: ids[1] });
  await write('update_database_entry', { page_id: ids[1], property_revision, properties: { 完成: true } });
  const query = async options => JSON.stringify(await execute('query_database', { data_source_id, ...options }));
  const sorted = await query({ sorts: [{ property: '序号', direction: 'descending' }] });
  assert.ok(sorted.includes(ids[1]) && sorted.indexOf(ids[1]) < sorted.indexOf(ids[0]));
  const filtered = await query({ filter: { property: '完成', checkbox: { equals: true } } });
  assert.ok(filtered.includes(ids[1]) && !filtered.includes(ids[0]));
  await write('create_database_view', { database_id, data_source_id, name: '验证清单', type: 'list' });
  const { results } = await execute('list_database_views', { database_id });
  const views = await Promise.all(results.map(({ view_id }) => execute('read_database_view', { database_id, view_id })));
  assert.ok(views.some(view => view.type === 'table') && views.some(view => view.type === 'list' && view.name === '验证清单'));
  return name + ' · 页面读写、数据库筛选和视图';
}
