import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseInputs, describeLocal, checkLocal } = require('../src/collection/local-media.cjs');
const { preferences, normalizeDocument, layoutNodes } = require('../src/collection/model.cjs');
const { CollectionExtraction } = require('../src/collection/extraction.cjs');
const { ProviderRouter, MAX_OUTPUT_TOKENS } = require('../src/provider.cjs');
const { renderDocument } = require('../src/collection/notion.cjs');
const { prepareLocalOutput, writeLocalOutput } = require('../src/collection/local-output.cjs');

test('summaries put only grounded source excerpts in the final evidence toggle in Notion and local Markdown', async t => {
  // macOS exposes the temporary directory through /var, a symlink rejected by ownedExport.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'collection-summary-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const job = { id: 'test-report', document, options: preferences(), layout: 'result-first',
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } }, analyses: { [video.id]: {
      ocr: { text: '视频时间约 12.3 秒：请先核对字幕颜色。' }, transcript: { text: '字幕颜色能区分信息层级。' }
    } } };
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    assert.match(messages[1].content, /查看依据.*可逐字核对的原句/);
    yield [
      '## 专业结论', '- **[画面OCR]** 先核对字幕颜色。', '- 【口述】用颜色区别层级。',
      '- 色值 [OCR待核实：#A0F]。保留命令 `check[OCR]`。',
      '## 展开细节', '### 详情｜实操复刻步骤与避坑清单', '成品应能靠字幕颜色区分信息层级。', '- **检查颜色** 先核对字幕颜色。',
      '### 详情｜证据链与底层原理', '字幕颜色用于区分信息层级。', '- 先确认颜色在画面中的用法 [画面OCR]。',
      '### 详情｜去口水话精简稿', '颜色承担了区分字幕层级的作用。', '- **核对颜色** 先看原片怎样给字幕分色。', '### 详情｜查看依据',
      '- **核对颜色** 素材 1 · 关键帧文字 · 「请先核对字幕颜色。」',
      '- **区别层级** 素材 1 · 逐字稿 · 「字幕颜色能区分信息层级。」',
      '- **错误的来源** 素材 1 · 逐字稿 · 「请先核对字幕颜色。」',
      '- **没有出现的词** 素材 1 · 关键帧文字 · 「蓝色代表标题。」'
    ].join('\n');
  } };
  const report = await new CollectionExtraction({ provider }).run(job, document.nodes);
  const [body, basis] = report.text.split('### 详情｜查看依据\n');
  assert.doesNotMatch(body.replace('`check[OCR]`', ''), /\[画面OCR\]|【口述】|\[OCR/);
  assert.match(body, /^## 专业结论\n先核对字幕颜色。\n\n- 用颜色区别层级。/);
  assert.match(body, /色值（画面文字待核实：#A0F）。保留命令 `check\[OCR\]`。/);
  assert.match(basis, /素材 1 · 画面文字 · 视频时间约 12\.3 秒 · 「请先核对字幕颜色。」/);
  assert.match(basis, /素材 1 · 语音逐字稿 · 「字幕颜色能区分信息层级。」/);
  assert.doesNotMatch(basis, /错误的来源|没有出现的词|蓝色代表标题/);
  const blocks = renderDocument(document, document.nodes, {}, job.analyses, [], report, job.layout).blocks;
  const toggle = blocks.find(block => block.toggle?.rich_text[0].text.content === '查看依据').toggle;
  assert.equal(toggle.children[0].paragraph.rich_text[0].text.content, '字幕颜色用于区分信息层级。');
  assert.match(toggle.children[1].bulleted_list_item.rich_text.map(span => span.text.content).join(''), /核对颜色.*12\.3 秒/);
  const details = blocks.filter(block => block.toggle).map(block => block.toggle);
  assert.deepEqual(details.map(detail => detail.rich_text[0].text.content), ['实操复刻步骤与避坑清单', '去口水话精简稿', '查看依据', '识别附录', '语音逐字稿']);
  assert.ok(details.slice(0, 3).every(detail => detail.children[0].type === 'paragraph' && detail.children[1].type === 'bulleted_list_item'));

  job.extraction = report;
  const directory = prepareLocalOutput(job, root);
  writeLocalOutput(job);
  const exported = fs.readFileSync(path.join(directory, 'AI提取结果.md'), 'utf8');
  assert.ok(exported.startsWith('# ' + job.document.title + ' · ' + report.name + '\n'));
  assert.match(exported, /<summary>去口水话精简稿<\/summary>\n\n颜色承担了区分字幕层级的作用。\n\n- \*\*核对颜色\*\*/);
  assert.match(exported, /<details>\s*<summary>查看依据<\/summary>[\s\S]*12\.3 秒[\s\S]*<\/details>$/);
});

test('late dense OCR preserves an already published transcript report only when other inputs match', async () => {
  const { hash } = require('../src/collection/model.cjs');
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const id = document.nodes[0].id;
  const original = { errors: ['媒体处理超时，进度已保留。'], transcript: { text: '先准备字幕。' }, ocr: { text: '已有关键帧', note: '常规识别' } };
  const job = { document, options: preferences({ extraction: { mode: 'auto' } }), resources: { [id]: { asset: { path: '/video.mp4', audio: true } } },
    analyses: { [id]: structuredClone(original) } };
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate() {
    yield '## 专业结论\n先准备字幕。\n## 展开细节\n### 详情｜证据链与底层原理\n- 先准备字幕。';
  } };
  job.extraction = await new CollectionExtraction({ provider }).run(job, document.nodes);
  job.writeAnalyses = { [id]: original };
  job.writeExtraction = job.savedExtraction = hash(JSON.stringify(job.extraction));
  job.page = { id: 'page' };
  Object.assign(job.analyses[id], { errors: [], ocr: { dense: true, text: '完整字幕', note: '精扫' }, frameVerification: { text: '新核对' } });
  const offline = new CollectionExtraction({});
  assert.equal(await offline.run(job, document.nodes), job.extraction);
  for (const change of [copy => { delete copy.savedExtraction; }, copy => { copy.analyses[id].transcript.text = '新逐字稿'; },
    copy => { copy.options.extraction.preference = '不同侧重点'; }, copy => { copy.writeAnalyses[id].errors = ['转写失败']; }]) {
    const copy = structuredClone(job); change(copy);
    await assert.rejects(offline.run(copy, document.nodes), /配置 DeepSeek/);
  }
});

test('video understanding sends max reasoning even with only a transcript and global thinking off', async () => {
  const requests = [];
  const provider = new ProviderRouter({ root: '', fetchImpl: async (_url, options) => {
    const { thinking, reasoning_effort } = JSON.parse(options.body);
    requests.push([thinking.type, reasoning_effort]);
    const content = '## 专业结论\n先准备字幕。\n## 展开细节\n### 详情｜证据链与底层原理\n- 先准备字幕。';
    return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  } });
  const config = Object.freeze({ mode: 'deepseek', thinking: 'disabled', reasoningEffort: 'low' });
  provider.config = () => config;
  provider.key = () => 'fixture-key';
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const id = document.nodes[0].id;
  const job = { document, options: preferences(), resources: { [id]: { asset: { path: '/video.mp4', audio: true } } },
    analyses: { [id]: { transcript: { text: '先准备字幕。' } } } };
  await new CollectionExtraction({ provider }).run(job, document.nodes, { signal: new AbortController().signal });
  assert.deepEqual(requests, [['enabled', 'max']]);
});

test('extraction uses the supported output budget instead of truncating reports at 8192 tokens', async () => {
  const budgets = [];
  const provider = new ProviderRouter({ root: '', fetchImpl: async (_url, options) => {
    const request = JSON.parse(options.body); budgets.push(request.max_tokens);
    assert.equal(request.thinking.type, 'enabled');
    assert.equal(request.reasoning_effort, 'max');
    const complete = request.max_tokens === MAX_OUTPUT_TOKENS;
    const content = complete ? '## 专业结论\n- 完整观点。\n\n## 展开细节\n### 详情｜证据链与底层原理\n- 完整保留最后一步。' : '## 专业结论\n- 未完成';
    return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: complete ? 'stop' : 'length' }] }) + '\n\ndata: [DONE]\n\n');
  } });
  provider.config = () => ({ mode: 'deepseek', maxTokens: 1024 }); provider.key = () => 'fixture-key';
  const document = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '完整文章的原文证据。' }] });
  const job = { document, options: preferences(), resources: {}, analyses: {} };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes, { signal: new AbortController().signal });
  assert.match(result.text, /完整保留最后一步/);
  assert.deepEqual(budgets, [MAX_OUTPUT_TOKENS]);
});

test('complete extraction reports over 100,000 characters are retained without an extra local output ceiling', async () => {
  const detail = '原文证据。'.repeat(21000) + '结尾证据已保留。';
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture-key', async *generate() {
    yield '## 专业结论\n- 完整观点。\n\n## 展开细节\n### 详情｜证据链与底层原理\n' + detail;
  } };
  const document = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '完整文章的原文证据。' }] });
  const result = await new CollectionExtraction({ provider }).run({ document, options: preferences(), resources: {}, analyses: {} }, document.nodes);
  assert.ok(result.text.length > 100000); assert.ok(result.text.endsWith('结尾证据已保留。'));
});

test('video metadata and expand controls cannot reach classification or summary before media evidence exists', async () => {
  const engine = new CollectionExtraction({ provider: { config: () => assert.fail('incomplete sources must not reach the provider') } });
  const doc = normalizeDocument({ url: 'https://www.youtube.com/watch?v=fixture', nodes: [
    { kind: 'paragraph', text: '…更多' }, { kind: 'video', url: 'https://www.youtube.com/watch?v=fixture' }] });
  const node = doc.nodes[1], job = { options: preferences(), document: doc, resources: {}, analyses: {} };
  assert.equal((await engine.run(job, doc.nodes)).stage, 'download');
  job.resources[node.id] = { asset: { path: '/video.mp4', audio: true } };
  job.analyses[node.id] = { vision: { text: '只有采样画面' } };
  assert.equal((await engine.run(job, doc.nodes)).stage, 'transcript');
  job.analyses[node.id] = { transcript: { text: '', note: '未识别到清晰语音。' } };
  assert.equal((await engine.run(job, doc.nodes)).stage, 'evidence');
});

test('a stored transcript with a valid prefix and degenerate punctuation cannot be summarized', async () => {
  const engine = new CollectionExtraction({ provider: { config: () => assert.fail('corrupt transcripts must not reach summary') } });
  const doc = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video' }] });
  const id = doc.nodes[0].id;
  const job = { options: preferences(), document: doc, resources: { [id]: { asset: { path: '/video.mp4', audio: true } } },
    analyses: { [id]: { transcript: { text: 'First part was recognizable.\n' + '!'.repeat(224) } } } };
  const result = await engine.run(job, doc.nodes);
  assert.equal(result.deferred, true); assert.equal(result.stage, 'transcript-quality');
});
test('one input accepts Windows, Mac and file URLs with spaces, alongside web links', () => {
  assert.deepEqual(parseInputs('"D:\\媒体 资料\\片段.mp4"\nhttps://example.com/article\nfile:///C:/Users/me/My%20Audio.m4a', { platform: 'win32', home: 'C:\\Users\\me' }), [
    { kind: 'local', path: 'D:\\媒体 资料\\片段.mp4' }, { kind: 'web', url: 'https://example.com/article' }, { kind: 'local', path: 'C:\\Users\\me\\My Audio.m4a' }]);
  assert.deepEqual(parseInputs('/Users/me/电影 片段.mov\n~/Downloads/声音.wav\nfile:///Users/me/Audio%20Test.mp3', { platform: 'darwin', home: '/Users/me' }), [
    { kind: 'local', path: '/Users/me/电影 片段.mov' }, { kind: 'local', path: '/Users/me/Downloads/声音.wav' }, { kind: 'local', path: '/Users/me/Audio Test.mp3' }]);
  for (const input of ['file://server/share/audio.mp3', '\\\\server\\share\\audio.mp3', './relative.mp4', '/Users/me/secrets.txt']) assert.throws(() => parseInputs(input, { platform: 'darwin' }));
});
test('local retries reject a replaced source instead of silently processing different media', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-local-')); t.after(() => fs.rmSync(root, { recursive: true }));
  const file = path.join(root, '音频.mp3'); fs.writeFileSync(file, 'original'); const source = describeLocal(file);
  assert.equal(checkLocal(source).kind, 'audio'); fs.writeFileSync(file, 'changed content'); assert.throws(() => checkLocal(source), /改变/);
});
test('extraction settings accept legacy templates, keep one preference and bound input', () => {
  const defaults = preferences();
  assert.deepEqual(defaults.extraction, { mode: 'auto', preference: '' });
  const migrated = preferences({ extraction: { mode: 'video', article: '旧模板', video: '旧模板' } });
  assert.deepEqual(migrated.extraction, { mode: 'auto', preference: '' });
  const edited = preferences({ extraction: { mode: 'off', preference: '重点总结口播风格' } });
  assert.deepEqual(edited.extraction, { mode: 'off', preference: '重点总结口播风格' });
  assert.throws(() => preferences({ extraction: { preference: 'x'.repeat(4001) } }));
  assert.throws(() => preferences({ extraction: { apiKey: 'forbidden' } }));
});
test('article text and images keep their order, original audio/video precedes the separate AI section', () => {
  const doc = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '第一段' }, { kind: 'video', url: 'https://example.com/a.mp4' }, { kind: 'image', url: 'https://example.com/a.jpg' }, { kind: 'paragraph', text: '末段' }, { kind: 'audio', url: 'https://example.com/a.mp3' }] });
  const ordered = layoutNodes(doc.nodes, 'media-at-end'); assert.deepEqual(ordered.map(node => node.kind), ['paragraph', 'image', 'paragraph', 'video', 'audio']);
  const resources = Object.fromEntries(ordered.filter(node => ['video', 'audio', 'image'].includes(node.kind)).map(node => [node.id, { uploads: [{ id: 'fixture', uploaded: true }] }]));
  const plan = renderDocument(doc, ordered, resources, {}, [], { name: '文章精读', text: '## 核心结论\n独立输出' });
  const ai = plan.blocks.findIndex(block => block.heading_1?.rich_text[0]?.text.content.startsWith('AI 提取结果'));
  assert.ok(plan.slots[doc.nodes[3].id].start < plan.slots[doc.nodes[1].id].start); assert.ok(plan.slots[doc.nodes[4].id].start < ai);
});
test('pure articles use the same writing template and checkpoint every selected chunk', async () => {
  const calls = [], provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate(input) {
    calls.push(input);
    yield input.messages[0].content.includes('只输出证据笔记') ? '- [正文] 有证据的论点' : '## 专业结论\n- 有证据的结论';
  } };
  const doc = normalizeDocument({ title: '原文', url: 'https://example.com/a', nodes: [
    { kind: 'paragraph', text: '完整原文'.repeat(9000) }, { kind: 'paragraph', text: '未选择的私人段落' }, { kind: 'image', url: 'https://example.com/illustration.jpg' }
  ] });
  const options = preferences({ extraction: { mode: 'auto', preference: '保留数字和步骤' } });
  const job = { options, document: doc, analyses: {} };
  const engine = new CollectionExtraction({ provider });
  const result = await engine.run(job, [doc.nodes[0], doc.nodes[2]], { signal: new AbortController().signal });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.messages[1].content.includes('保留数字和步骤') && call.messages[1].content.includes('记忆点')));
  assert.ok(calls.every(call => !JSON.stringify(call.messages).includes('未选择的私人段落')));
  assert.ok(calls.slice(0, 2).every(call => call.messages[1].content.includes('只输出当前范围的紧凑证据笔记') && !call.messages[1].content.includes('## 费曼解释')));
  assert.match(calls[2].messages[1].content, /本次正文只覆盖节选/);
  assert.doesNotMatch(calls[2].messages[1].content, /只输出当前范围的紧凑证据笔记/);
  assert.match(calls[2].messages[1].content, /这是最终汇总[\s\S]*按原顺序给精简稿/);
  assert.equal(result.type, '文章精读');
  const plan = renderDocument(doc, [doc.nodes[0]], {}, {}, [], result, 'result-first');
  assert.ok(plan.blocks.findIndex(block => block.heading_1?.rich_text[0].text.content.includes('文章精读')) < plan.slots[doc.nodes[0].id].start);
  job.extraction = result;
  await engine.run(job, [doc.nodes[0], doc.nodes[2]], { signal: new AbortController().signal });
  assert.equal(calls.length, 3);
});

test('long article batches produce intermediate notes before the single final rewrite', async () => {
  const phases = [], provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    const prompt = messages[1].content;
    if (prompt.includes('个素材片段。')) {
      assert.match(messages[0].content, /只输出证据笔记/);
      assert.doesNotMatch(messages[0].content, /从二级标题开始/);
      phases.push('fragment'); yield '- ' + '证据'.repeat(20000);
    } else if (prompt.includes('这是中间合并')) {
      assert.match(messages[0].content, /只输出证据笔记/);
      phases.push('intermediate'); yield '- 待汇总的证据';
    } else {
      assert.match(messages[0].content, /当前阶段为最终成稿/);
      assert.match(prompt, /这是最终汇总，本轮根据各片段的证据笔记整理[\s\S]*按原顺序给精简稿/);
      assert.match(messages.at(-1).content, /待汇总的证据/);
      assert.ok(messages.at(-1).content.includes('完整原文'.repeat(52500)));
      phases.push('final'); yield '## 专业结论\n核心结论\n## 展开细节\n### 详情｜去口水话精简稿\n- 按原顺序的精简稿';
    }
  } };
  const document = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '完整原文'.repeat(52500) }] });
  const job = { options: preferences(), document, analyses: {} };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.deepEqual(phases, [...Array(10).fill('fragment'), 'intermediate', 'intermediate', 'final']);
  assert.match(result.text, /按原顺序的精简稿/);
});

test('long evidence notes still merge to a complete report when every note exceeds the old merge threshold', async () => {
  const phases = [], provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    if (messages[1].content.includes('个素材片段。')) { phases.push('fragment'); yield '- ' + '证据'.repeat(30000); }
    else if (messages[0].content.includes('当前阶段为最终成稿')) { phases.push('final'); yield '## 专业结论\n完整结果\n## 展开细节\n### 详情｜去口水话精简稿\n- 原文末尾证据已保留'; }
    else { phases.push('intermediate'); yield '- 合并后的原文证据'; }
  } };
  const document = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '原文'.repeat(15000) }] });
  const job = { options: preferences(), document, analyses: {} };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.match(result.text, /原文末尾证据已保留/); assert.equal(phases.at(-1), 'final');
  assert.equal(job.extractionWork.parts.length, 2);
});

test('evidence ledgers accept literal source brackets and omitted optional fields without weakening quote grounding', async () => {
  const { reviewContentEvidence } = require('../src/collection/evidence-review.cjs');
  const { prepareReport } = require('../src/collection/report-markdown.cjs');
  const source = '关键帧文字：\n第一，点击 [合成] 菜单。\n第二，无法辨认。';
  const draft = '## 专业结论\n按两步完成设置。\n## 展开细节\n### 详情｜实操复刻步骤与避坑清单\n- 第一步，点击 [合成] 菜单。';
  let calls = 0;
  const result = await reviewContentEvidence({ source, draft, prepare: text => prepareReport(text, { visual: false, hasReadableText: true, sourceIds: new Set() }),
    validSources: () => true, generate: async messages => {
      calls++;
      return messages[0].content.includes('从原始素材提取证据清单') ? JSON.stringify({ declaredSteps: 2, steps: [{ number: 1, quote: '点击 [合成] 菜单。' }] }) : JSON.stringify({ markdown: draft, practice: '' });
    } });
  assert.match(result.text, /点击 \[合成\] 菜单/); assert.match(result.text, /第 2 步的具体动作 \[待核实\]/); assert.equal(calls, 2);
});

test('evidence review checks original material separately from condensed notes and treats unmatched items as gaps', async () => {
  const { reviewContentEvidence } = require('../src/collection/evidence-review.cjs');
  const { prepareReport } = require('../src/collection/report-markdown.cjs');
  const source = '关键帧文字：\n- 摘要提到两步设置，具体按钮文字被压缩。';
  const groundingSource = '关键帧文字：\n第一，点击 [合成] 菜单。\n第二，无法辨认。';
  const draft = '## 专业结论\n两步设置。\n## 展开细节\n### 详情｜实操复刻步骤与避坑清单\n- 先设置界面。';
  const result = await reviewContentEvidence({ source, groundingSource, draft,
    prepare: text => prepareReport(text, { visual: false, hasReadableText: true, sourceIds: new Set() }), validSources: () => true,
    generate: async messages => {
      if (messages[0].content.includes('从原始素材提取证据清单')) return JSON.stringify({ declaredSteps: 2,
        steps: [{ number: 1, quote: '点击 [合成] 菜单。' }, { number: 2, quote: '删除所有项目' }], groupProof: ['不存在的分组结论'], completeGroupProof: '不存在的分组结论' });
      assert.doesNotMatch(messages[2].content, /删除所有项目|不存在的分组结论/);
      return JSON.stringify({ markdown: draft });
    } });
  assert.match(result.text, /原片第 1 步.*点击 \[合成\] 菜单/);
  assert.match(result.text, /原片第 2 步的具体动作 \[待核实\]/); assert.doesNotMatch(result.text, /删除所有项目/);
});

test('evidence review accepts an idiomatic first step while rejecting an unproved numbered source claim', async () => {
  const { reviewContentEvidence } = require('../src/collection/evidence-review.cjs');
  const { prepareReport } = require('../src/collection/report-markdown.cjs');
  const draft = '## 专业结论\n建好工程后还需记录需求。\n## 展开细节\n### 详情｜实操复刻步骤与避坑清单\n- 文件夹建好只是第一步，还要建需求文件。';
  let activeDraft = draft;
  const args = { source: '正文：\n建立文件夹，需求写入文档。', draft,
    prepare: text => prepareReport(text, { visual: false, hasReadableText: true, sourceIds: new Set() }), validSources: () => true,
    generate: async messages => messages[0].content.includes('从原始素材提取证据清单') ? JSON.stringify({ declaredSteps: 0, steps: [], stepGap: '没有原片编号步骤证据' }) : JSON.stringify({ practice: '', markdown: activeDraft }) };
  assert.match((await reviewContentEvidence(args)).text, /文件夹建好只是第一步/);
  activeDraft = draft.replace('文件夹建好只是第一步', '原片第一步是删除项目');
  await assert.rejects(reviewContentEvidence({ ...args, draft: activeDraft }), /终稿证据核对/);
});

test('media continuations carry the original asset and field when their source markers are in an earlier chunk', async () => {
  const calls = [], provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls.push(messages);
    yield messages[1].content.includes('个素材片段。') ? '- 证据笔记' : '## 专业结论\n内容总结';
  } };
  const document = normalizeDocument({ url: 'https://example.com/lesson', nodes: [
    { kind: 'audio', url: 'https://example.com/intro.mp3' }, { kind: 'video', url: 'https://example.com/lesson.mp4' }
  ] });
  const [intro, video] = document.nodes;
  const job = { options: preferences(), document,
    resources: { [intro.id]: { asset: { path: '/intro.mp3', audio: true } }, [video.id]: { asset: { path: '/lesson.mp4', audio: true } } },
    analyses: { [intro.id]: { transcript: { text: '课程导语' } }, [video.id]: {
      transcript: { text: '第二段内容'.repeat(4800) }, ocr: { text: '确认画面文字'.repeat(4000) }
    } }
  };
  await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.equal(calls.length, 4);
  assert.match(calls[1][1].content, /片段开头来源为「素材 2 · 逐字稿」/);
  assert.match(calls[2][1].content, /片段开头来源为「素材 2 · 关键帧文字」/);
  assert.doesNotMatch(calls[3][1].content, /片段开头来源为/);
});

test('both video directions extract the script, and only the visual route searches and links read sources', async () => {
  const calls = [], searches = [], reads = [], thinking = [];
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate(input) {
    calls.push(input.messages);
    if (!input.messages[0].content.includes('公开搜索词')) thinking.push([input.config.thinking, input.config.reasoningEffort]);
    if (input.messages[0].content.includes('公开搜索词')) yield JSON.stringify(['https://should-not-search.example', '/local/path', '字幕遮罩 A / B 16:9 教程'].map(query => ({ feature: '字幕遮罩', query, must_have_terms: ['遮罩'] })));
    else if (input.messages[1].content.includes('## 用我的内容做新视频')) yield '## 原片效果怎么做\n字幕遮罩\n## 展开细节\n### 详情｜技术实现与查证\n参考 [S1] [S2] [S9]';
    else yield '## 专业结论\n跟着做字幕\n## 展开细节\n### 详情｜证据链与底层原理\n- 原始逐字稿';
  } };
  const url = 'https://example.com/guide', unavailable = 'https://example.com/unavailable';
  let closed = 0;
  const webSources = { openCollection(signal) { return { signal, close() { closed++; }, async execute(name, args) {
    if (name === 'search_web') { searches.push(args.query); return { results: [{ url }, { url: unavailable, snippet: '未读摘要' }] }; }
    reads.push(args.url);
    if (args.url === unavailable) return { url: unavailable, title: '', text: '加载中' };
    return { url: args.url, title: '官方操作文档', text: '使用遮罩裁切字幕。'.repeat(30), fetched_at: '2026-11-07T00:00:00Z' };
  } }; } };
  const doc = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = doc.nodes;
  const engine = new CollectionExtraction({ provider, webSources });
  const run = mode => engine.run({ options: preferences({ extraction: { mode } }), document: doc,
    analyses: { [video.id]: { transcript: { text: '跟我做：先准备字幕。' }, vision: { text: '字幕从画面下方出现' } } },
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } }
  }, doc.nodes, { signal: new AbortController().signal });

  assert.equal((await run('auto')).type, '内容理解');
  assert.deepEqual(searches, []);
  assert.match(calls[0][1].content, /## 专业结论.*## 费曼解释/s);
  const style = await run('style');
  assert.equal(style.type, '画面与视频制作拆解');
  assert.deepEqual(searches, ['字幕遮罩 A/B 16:9 教程']);
  assert.deepEqual(reads, [url]);
  assert.equal(closed, 1);
  assert.match(calls[1][0].content, /怎样用代码实现/);
  assert.match(calls[1][1].content, /字幕从画面下方出现/);
  const [visuals, otherEvidence] = calls[1][1].content.split('其他素材证据节选');
  assert.match(visuals, /素材 1 · 画面识别\n字幕从画面下方出现/);
  assert.match(otherEvidence, /素材 1 · 逐字稿/);
  assert.doesNotMatch(otherEvidence, /字幕从画面下方出现/);
  assert.match(calls[2][1].content, /## 用我的内容做新视频.*## 展开细节/s);
  assert.match(calls[2][1].content, /AI 参考复现路线.*技术实现与查证/s);
  assert.match(calls[2][2].content, /使用遮罩裁切字幕/);
  assert.doesNotMatch(calls[2][2].content, /加载中/);
  assert.doesNotMatch(JSON.stringify(calls[2]), /未读摘要/);
  const remake = style.text.split('### 详情｜蒸馏原视频')[1].split('### 详情｜手把手教学')[0];
  assert.ok(remake.includes(url));
  assert.doesNotMatch(remake, /\[S\d+\]/);
  assert.match(style.text, /\[S1\]/);
  assert.doesNotMatch(style.text, /\[S9\]/);
  const notion = renderDocument(doc, doc.nodes, {}, {}, [], style, 'result-first');
  assert.ok(notion.blocks.some(block => block.bulleted_list_item?.rich_text[0].text.link?.url === url));

  const combined = await run('both');
  assert.deepEqual(thinking, Array(4).fill(['enabled', 'max']));
  assert.deepEqual(searches, ['字幕遮罩 A/B 16:9 教程', '字幕遮罩 A/B 16:9 教程']);
  assert.match(calls[3][1].content, /费曼解释/);
  assert.equal(calls[3].length, 3);
  assert.doesNotMatch(calls[3][2].content, /使用遮罩裁切字幕/);
  assert.match(calls[5][2].content, /使用遮罩裁切字幕/);
  assert.match(combined.text, /^# 内容理解\n[\s\S]+\n# 画面与视频制作拆解\n/);
  assert.deepEqual(combined.sources.map(source => source.url), [url]);
  assert.deepEqual(combined.reports.map(report => report.key), ['content', 'style']);
  assert.equal(combined.reports[0].sources, undefined);
  assert.deepEqual(combined.reports[1].sources.map(source => source.url), [url]);
  const pages = combined.reports.map(report => renderDocument(doc, doc.nodes, { [video.id]: { uploads: [{ id: 'fixture', uploaded: true }] } },
    { [video.id]: { transcript: { text: '原始逐字稿' } } }, [], report, 'result-first').blocks);
  assert.ok(pages.every(blocks => blocks[0].type === 'video' && blocks.at(-1).toggle.children.at(-1).paragraph.rich_text[0].text.content === '原始逐字稿'));
  assert.deepEqual(pages.map(blocks => blocks.find(block => block.toggle).toggle.rich_text[0].text.content), ['查看依据', '技术实现与查证']);
});

test('OCR-only fallback is supplied as text evidence and an empty search plan makes no public query', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const ocrText = '视频时间 4.0 秒：随片字幕';
  const job = { options: preferences({ extraction: { mode: 'style' } }), document,
    analyses: { [video.id]: { vision: { text: ocrText, ocrText } } }, resources: { [video.id]: { asset: { path: '/video.mp4', audio: false } } } };
  const calls = [], provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls.push(messages);
    yield messages[0].content.includes('公开搜索词') ? '[]' : '## 原片效果怎么做\n可核对画面文字';
  } };
  const webSources = { openCollection(signal) { return { signal, close() {}, execute() { assert.fail('an empty plan cannot search'); } }; } };
  const extraction = await new CollectionExtraction({ provider, webSources }).run(job, document.nodes);
  assert.match(calls[0][1].content, /画面观察节选\n（未提供）/);
  assert.match(calls[0][1].content, /素材 1 · 关键帧文字\n视频时间 4\.0 秒：随片字幕/);
  assert.equal(calls[1].length, 3);
  assert.equal(extraction.note, undefined);
  assert.match(calls[1].at(-1).content, /关键帧文字：\n视频时间 4\.0 秒：随片字幕/);
  assert.doesNotMatch(calls[1].at(-1).content, /画面识别：/);
});

test('the visual route accepts frames without OCR or speech and omits an unsupported script analysis', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const job = { options: preferences({ extraction: { mode: 'style' } }), document,
    analyses: { [video.id]: { vision: { text: '两张采样帧可见暗底与曲线。' } } },
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } } };
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    assert.match(messages[0].content, /进入纯视觉分支/);
    yield '## 原片效果怎么做\n暗底与发光曲线。\n## 展开细节\n### 详情｜画面证据与适用范围\n画面有发光曲线。\n### 表达手法\n这里不应出现。\n### AI 参考复现路线\n按参考帧绘制曲线。';
  } };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.doesNotMatch(result.text, /表达手法|不应出现/);
  assert.match(result.text, /详情｜AI 参考复现路线\n按参考帧绘制曲线/);
});

test('final notes are rewritten as a report and an overlong opening is shortened without discarding folded evidence', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const job = { options: preferences({ extraction: { mode: 'style' } }), document,
    analyses: { [video.id]: { vision: { text: '单一版式的双栏字卡' } } },
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: false, duration: 26, width: 960, height: 540 } } } };
  const calls = [], compact = '## 原片效果怎么做\n左右字卡对称。\n## 给 AI 的指令\n用参考截图制作双栏字卡小样。';
  const details = '## 展开细节\n### 详情｜技术实现与查证\n保留可对照的字幕组件和完整的实现步骤。';
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls.push(messages);
    if (calls.length === 1) yield '- 尚未汇总的证据';
    else if (calls.length === 2) yield compact.replace('左右字卡对称。', '左右字卡对称。'.repeat(150)) + '\n\n' + details;
    else yield compact;
  } };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.match(calls[0].at(-1).content, /已读取的视频规格：\n26 秒，960 × 540 像素/);
  assert.match(calls[1].at(-1).content, /上一稿未按最终成稿格式输出/);
  assert.match(calls[2].at(-1).content, /只精简下列首屏/);
  assert.doesNotMatch(calls[2].at(-1).content, /完整的实现步骤/);
  assert.ok(result.text.startsWith(compact + '\n\n' + details));
  assert.match(result.text, /### 详情｜蒸馏原视频[\s\S]*左右字卡对称/);
});

test('a concept summary opens with one conclusion and supporting points, then a teacher-led explanation', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const job = { options: preferences(), document, analyses: { [video.id]: { transcript: { text: '只改一个变量。' } } },
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } } };
  const explanation = '控制变量，就是只改变想观察的那个条件，其余条件保持一致。两份水只差水温，糖溶解速度的差别就能帮助解释水温的作用。同时换糖或多搅几下，结果就会有好几个可能的原因。';
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    assert.match(messages[0].content, /先用普通段落写一句总判断，再列支撑它的并列理由/);
    assert.match(messages[0].content, /由老师直接用具体例子和白话讲清因果，不要求读者复述或自测/);
    assert.match(messages[0].content, /学术术语第一次出现时随句解释它的含义和在例子里的作用.*不另列术语表或加粗突出/);
    assert.match(messages[1].content, /按金字塔原理写/);
    yield `## 专业结论\n一次只改一个变量，结果才容易归因。\n**控制条件** 让其他条件保持一致。\n**比较结果** 将变化与本次调整对应。\n\n## 费曼解释\n${explanation}`;
  } };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.equal(result.text, `## 专业结论\n一次只改一个变量，结果才容易归因。\n\n- **控制条件** 让其他条件保持一致。\n- **比较结果** 将变化与本次调整对应。\n\n## 费曼解释\n${explanation}`);
  const blocks = renderDocument(document, document.nodes, {}, job.analyses, [], result, 'result-first').blocks;
  const opening = blocks.findIndex(block => block.heading_2?.rich_text[0].text.content === '专业结论');
  assert.deepEqual(blocks.slice(opening, opening + 6).map(block => block.type), ['heading_2', 'paragraph', 'bulleted_list_item', 'bulleted_list_item', 'heading_2', 'paragraph']);
});

test('detailed learning summaries retain their evidence, expression analysis and Feynman explanation', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const job = { options: preferences(), document, analyses: { [video.id]: { ocr: { text: '视频时间约 10 秒：每天只重复会的题。' } } },
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: false } } } };
  const report = '## 专业结论\n只做熟题容易停在原地。\n\n## 费曼解释\n像一直走熟路，你会走得更熟，学不到新的路线。' +
    '\n\n## 展开细节\n### 详情｜证据链与底层原理\n- ' + '视频时间约 10 秒，画面字幕提到每天只重复会的题。'.repeat(40) +
    '\n- **口播脚本与表达** 用重复出现的做题动作表现原地打转。';
  let calls = 0;
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls++;
    assert.match(messages[0].content, /专业结论 → 费曼解释/);
    assert.match(messages[1].content, /## 费曼解释/);
    assert.doesNotMatch(messages.map(({ content }) => content).join('\n'), /短版|350–650/);
    yield report;
  } };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.equal(calls, 1);
  assert.ok(report.length > 850);
  assert.equal(result.text, report.replace('证据链与底层原理', '查看依据'));
});

test('sampled frame changes cannot become hard-cut facts in either report', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const job = { options: preferences({ extraction: { mode: 'both' } }), document,
    analyses: { [video.id]: { vision: { text: '234.3 秒室内，242.2 秒室外' } } }, resources: { [video.id]: { asset: { path: '/video.mp4', audio: false } } } };
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    const title = messages[1].content.includes('## 用我的内容做新视频') ? '原片效果怎么做' : '专业结论';
    yield `## ${title}\n- 如 234.3→242.2→250.2 秒为硬切状态。\n- 仅依据字幕位置与关键帧硬切事实。\n- 片段间为硬切（关键帧 29→32 可对照）\`[素材可核对]\`。\n- 采样帧只见跳切换页，缓动待核实。\n- [补充建议] 复现时场景可直接硬切。`;
  } };
  const result = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.match(result.text, /234\.3→242\.2→250\.2 秒的采样画面不同/);
  assert.match(result.text, /关键帧之间的画面差异/);
  assert.doesNotMatch(result.text, /硬切(?:状态|事实)/);
  assert.doesNotMatch(result.text, /片段间为硬切/);
  assert.doesNotMatch(result.text, /跳切/);
  assert.ok(result.reports.every(report => report.text.split('### 详情｜蒸馏原视频')[0].includes('复现时场景可直接硬切')));
});

test('search planning retains late visual evidence and reports partial search failure', async () => {
  const { researchStyle } = require('../src/collection/style-research.cjs');
  const signal = new AbortController().signal;
  const webSources = { openCollection() { return { signal, close() {}, async execute(name, args) {
    assert.equal(name, 'search_web');
    if (args.query === '候选软件 遮罩 官方文档') throw Error('fixture search failure');
    return { results: [] };
  } }; } };
  const provider = { async *generate({ messages }) {
    assert.match(messages[1].content, /素材 1 · 画面识别/);
    assert.match(messages[1].content, /后段遮罩展开/);
    yield JSON.stringify(['遮罩展开 动效', '候选软件 遮罩 官方文档'].map(query => ({ feature: '遮罩展开', query, must_have_terms: ['遮罩'] })));
  } };
  const { visual: result } = await researchStyle({ webSources, provider, config: {}, signal, progress() {},
    visualEvidence: [{ label: '素材 1 · 画面识别', text: '前段画面'.repeat(3500) + '\n后段遮罩展开' }], referenceEvidence: [] });
  assert.deepEqual(result.sources, []);
  assert.match(result.note, /搜索已返回.*部分搜索请求未完成/);
});

test('pure text uses article analysis once, even when visual or both directions were selected', async () => {
  let calls = 0;
  const engine = new CollectionExtraction({ webSources: { openCollection: () => assert.fail('articles do not search') },
    provider: { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate() { calls++; yield '## 专业结论\n原文'; } } });
  const doc = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '原文' }] });
  for (const mode of ['style', 'both']) {
    const job = { options: preferences({ extraction: { mode } }), document: doc, analyses: {} };
    assert.equal((await engine.run(job, doc.nodes)).type, '文章精读');
  }
  assert.equal(calls, 2);
});

test('retrying both directions reuses the first finished result after the second fails', async () => {
  let contentCalls = 0, styleCalls = 0;
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    if (messages[1].content.includes('## 用我的内容做新视频')) {
      if (++styleCalls === 1) throw Error('画面提取暂时失败');
      yield '## 原片效果怎么做\n画面结果';
    } else { contentCalls++; yield '## 专业结论\n内容结果'; }
  } };
  const doc = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = doc.nodes;
  const job = { options: preferences({ extraction: { mode: 'both' } }), document: doc,
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } },
    analyses: { [video.id]: { transcript: { text: '教学示例' }, vision: { text: '画面示例' } } } };
  const engine = new CollectionExtraction({ provider });
  let persisted;
  await assert.rejects(engine.run(job, doc.nodes, { save: () => { persisted = JSON.parse(JSON.stringify(job)); } }), /画面提取暂时失败/);
  const combined = await engine.run(persisted, doc.nodes);
  assert.match(combined.text, /内容结果[\s\S]+画面结果/);
  assert.equal(contentCalls, 1); assert.equal(styleCalls, 2);
});

test('OCR-only reports repair unsupported speech labels and do not reuse an unsafe saved report', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes, calls = [];
  const job = { options: preferences({ extraction: { mode: 'both' } }), document,
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } },
    analyses: { [video.id]: { transcript: { text: ' ', note: '未识别到清晰语音' }, ocr: { text: '01:23 合上书' } } } };
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls.push(messages);
    const title = messages[1].content.includes('## 用我的内容做新视频') ? '原片效果怎么做' : '专业结论';
    assert.match(messages[0].content, /本轮证据没有可用语音转写/);
    const repair = messages.at(-1).content.includes('语音来源标注没有依据');
    if (repair) assert.match(messages.at(-1).content, /实际能从 OCR 核对时标 \[画面OCR\].+标 \[待核实\]/);
    yield `## ${title}\n` + (repair || calls.length > 4 ? '- [画面OCR] 01:23 合上书。\n- [待核实] 复习间隔。' : '- 【画面OCR＋口述】合上书，五天后复习。');
  } };
  const engine = new CollectionExtraction({ provider });
  const result = await engine.run(job, document.nodes);
  assert.equal(calls.length, 4);
  assert.ok(result.reports.every(report => report.text.includes('合上书。') && report.text.includes('- （待核实） 复习间隔。') && !/\[画面OCR\]|口述/.test(report.text)));
  job.extraction = { ...result, reports: [result.reports[0], { ...result.reports[1], text: '## 原片效果怎么做\n- [口述] 过期结果' }] };
  job.extractionWork.routes['画面与视频制作拆解'].extraction = job.extraction.reports[1];
  const regenerated = await engine.run(job, document.nodes);
  assert.equal(calls.length, 5);
  assert.doesNotMatch(regenerated.reports[1].text, /口述|过期结果/);
});

test('a transcript licenses speech labels only for the fragment that contains it, and only a valid report is returned', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes, calls = [];
  const job = { options: preferences(), document,
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } },
    analyses: { [video.id]: { transcript: { text: '真正转写的句子' }, ocr: { text: '合上书。'.repeat(6500) } } } };
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls.push(messages);
    if (calls.length === 1) {
      assert.doesNotMatch(messages[0].content, /本轮证据没有可用语音转写/);
      yield '- [口述] 真正转写的句子';
    } else if (calls.length <= 3) {
      assert.match(messages[0].content, /本轮证据没有可用语音转写/);
      if (calls.length === 2) yield '- ［口述］只在画面里的句子';
      else yield '- [画面OCR] 合上书。';
    } else yield '## 专业结论\n- [口述] 真正转写的句子\n- [画面OCR] 合上书。';
  } };
  const engine = new CollectionExtraction({ provider });
  const result = await engine.run(job, document.nodes);
  assert.match(result.text, /^## 专业结论\n真正转写的句子\n\n- 合上书。$/);
  assert.doesNotMatch(result.text, /\[口述\]|\[画面OCR\]/);
  assert.equal(calls.length, 4);

  job.analyses[video.id] = { transcript: { note: '无可用转写' }, ocr: { text: '合上书。' } };
  const stubborn = new CollectionExtraction({ provider: { ...provider, async *generate() { yield '## 专业结论\n- **口述**：没有证据。'; } } });
  await assert.rejects(stubborn.run(job, document.nodes), /仍含无转写依据的口述标注/);
});

test('a final evidence audit grounds numbered steps and chart groups across sections and labels added practice', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes, calls = [];
  const job = { options: preferences({ transcribe: false }), document,
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: false } } },
    analyses: { [video.id]: { ocr: { text: '00:04 三步：先检查数据。交错练习。\n第二，读清字段规则。' }, vision: { text: '三组柱状图，标签难辨。第三步卡片不可辨。' } } } };
  const draft = ['## 专业结论', '第三步是清理数据。', '## 费曼解释', '分组标签属于第一组。', '## 给 AI 的指令', '先做第一关，再做第三关。',
    '## 展开细节', '### 详情｜实操复刻步骤与避坑清单', '- 第三步清理数据。', '### 详情｜证据链与底层原理', '- 三组。',
    '### 详情｜去口水话精简稿', '- 先检查数据，再清理。'].join('\n');
  const revised = draft.replaceAll('第三步是清理数据。', '先检查数据。').replace('分组标签属于第一组。', '柱状图分三组。交错练习是高效用方法。')
    .replace('先做第一关，再做第三关。', '第一关，安排一周后的自测。').replace('- 第三步清理数据。', '- **动作三** 检查数据。').replace('先检查数据，再清理。', '先检查数据。');
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls.push(messages);
    if (calls.length === 1) { yield draft; return; }
    if (calls.length === 2) {
      assert.match(messages[0].content, /从原始素材提取证据清单/);
      assert.equal(messages.length, 2);
      assert.doesNotMatch(messages[1].content, /第三步是清理数据/);
      yield JSON.stringify({ declaredSteps: 3, steps: [{ number: 1, quote: '先检查数据' }], stepGap: '原片第三步动作', groupGap: '', groupProof: [], unresolvedItems: ['交错练习（标签重叠，待确认组别）'], completeGroupProof: '' });
      return;
    }
    assert.match(messages[0].content, /独立审校员/);
    assert.match(messages[1].content, /标签难辨。第三步卡片不可辨/);
    assert.match(messages[2].content, /具体方法与各分组的完整对应关系/);
    assert.match(messages[3].content, /第三步是清理数据/);
    yield JSON.stringify({ practice: '换一组示例数据，检查字段是否齐全。', markdown: revised });
  } };
  const report = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.equal(calls.length, 3);
  assert.doesNotMatch(report.text, /清理数据|第三关|动作三|交错练习是高效用方法|一周后的自测/);
  assert.match(report.text, /原片第 1 步\*\* 先检查数据/);
  assert.equal(report.text.match(/原片第 3 步的具体动作（待核实）/g).length, 6);
  assert.equal(report.text.match(/具体方法与各分组的完整对应关系（待核实）/g).length, 4);
  assert.match(report.text, /## 给 AI 的指令\n[^\n]+原片第 3 步的具体动作（待核实）[^\n]+（补充建议） 换一组示例数据/);
});

test('a later readable frame resolves an earlier unclear step and fixes the action numbering', async () => {
  const { reviewContentEvidence } = require('../src/collection/evidence-review.cjs');
  const { prepareReport } = require('../src/collection/report-markdown.cjs');
  const chartProof = '经邻帧位置核对的完整图表分组（4.0、5.0 秒）：高效用（2项）：练习测试、分散练习；中等效用（3项）：精细追问、自我解释、交错练习。';
  const source = '关键帧文字：\n视频时间 15 秒：第一，每段最多划一句。\n视频时间 139 秒：三步\n第二，合上书问为什么对。\n邻帧位置核对：\n视频时间约 142 秒（邻帧 OCR）：第三，想重读，隔几天再读。\n' + chartProof;
  const draft = '## 专业结论\n把划线和合书追问结合。分组归属待核实。\n## 展开细节\n### 详情｜实操复刻步骤与避坑清单\n读过材料后能解释重点。\n- **动作三** 合上书问为什么对。\n### 详情｜证据链与底层原理\n原片有分组图表。';
  const report = await reviewContentEvidence({ source, draft, chartProof, validSources: () => true,
    prepare: text => prepareReport(text, { visual: false, hasReadableText: true, sourceIds: new Set() }),
    generate: async messages => messages.length === 2 ? JSON.stringify({ declaredSteps: 3, stepGap: '139 秒第三张卡偏暗',
      steps: [{ number: 2, quote: '合上书问为什么对' }],
      groupProof: ['模型猜测'], unresolvedItems: [], groupGap: '图表分组归属', completeGroupProof: '' }) : JSON.stringify({ practice: '', markdown: draft }) });
  assert.match(report.text, /原片第 2 步\*\* 第二，合上书问为什么对。 \[画面OCR\]\n- \*\*原片第 3 步\*\* 第三，想重读，隔几天再读。 \[画面OCR\]/);
  assert.match(report.text, /实操复刻步骤与避坑清单\n读过材料后能解释重点。\n\n- \*\*原片第 1 步\*\*/);
  assert.match(report.text, /证据链与底层原理\n原片有分组图表。\n\n- \*\*邻帧分组\*\*/);
  assert.doesNotMatch(report.text, /待核实|动作三/);
  assert.ok(report.text.includes(chartProof + ' [画面OCR]'));
});

test('video distillation adds a copyable source-specific remake and a complete text-only tutorial', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes, calls = [];
  const job = { options: preferences({ extraction: { mode: 'style' } }), document,
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: false, duration: 160, width: 1920, height: 1080 } } },
    analyses: { [video.id]: { vision: { text: '发光图表曲线' }, frameVerification: {
      text: '视频时间约 142.0 秒（邻帧 OCR）：第三，隔几天再读', chartProof: '经邻帧位置核对的完整图表分组', resolvedLines: 1, confirmedTextWindows: [{ time: 139, right: true }]
    } } } };
  const draft = '## 原片效果怎么做\n用 SVG 滤镜实现曲线光晕。\n\n## 蒸馏到我的视频\n换成用户的新数据。\n\n## 给 AI 的指令\n用新数据渲染可编辑的曲线。';
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    calls.push(messages);
    const detail = '\n\n## 展开细节\n### 详情｜画面证据\n- 139 秒出现三张字卡；右卡较暗，文字 [待核实]。';
    if (calls.length === 1) {
      assert.doesNotMatch(messages[1].content, /蒸馏提示词教程/);
      yield draft + detail + '\n- `[待核实]` 缓动时长；最右端相邻柱色相与标签归属。';
      return;
    }
    if (calls.length === 2) {
      assert.match(messages.at(-1).content, /过时的待核实说法/);
      assert.match(messages.at(-1).content, /色相与标签归属/);
      yield draft + detail.replace('文字 [待核实]', '142 秒邻帧读到「隔几天再读」[画面OCR]') + '\n- 缓动时长 [待核实]。\n' +
        '### 详情｜逐镜复刻规格\n- **素材 1 · 139 秒** 三张字卡横排，右卡使用低亮度。\n' +
        '### 详情｜表达手法\n- 先给三项对照，再用右卡突出最低频动作。\n' +
        '### 详情｜技术实现与查证\n- 用 JavaScript 和 Canvas 2D 绘制字卡，字卡和字幕按独立图层输出。\n' +
        '### 详情｜小样与验收\n- 首帧并排核对右卡的位置。\n' +
        '### 详情｜查看依据\n- **核对发光曲线** 素材 1 · 画面识别 · 「发光图表曲线」\n- **缺证** 素材 1 · 画面识别 · 「从未出现的画面」';
      return;
    }
    assert.fail('the video guide reuses the finished report without a separate model request');
  } };
  const report = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.equal(calls.length, 2);
  assert.ok(report.text.startsWith(draft.replace('蒸馏到我的视频', '用我的内容做新视频') + '\n\n## 展开细节'));
  assert.match(report.text, /### 详情｜查看依据\n[\s\S]+142 秒邻帧读到「隔几天再读」（画面文字）[\s\S]+缓动时长（待核实）/);
  const blocks = renderDocument(document, document.nodes, {}, {}, [], report, 'result-first').blocks;
  const toggle = title => blocks.find(block => block.toggle?.rich_text[0].text.content === title).toggle.children;
  const productionPrompt = toggle('蒸馏原视频').map(block => block[block.type].rich_text.map(span => span.text.content).join('')).join('\n');
  assert.match(productionPrompt, /https:\/\/example\.com\/.*160 秒，1920 × 1080 像素/);
  assert.match(productionPrompt, /用 SVG 滤镜实现曲线光晕[\s\S]+139 秒.*三张字卡横排[\s\S]+先给三项对照[\s\S]+按独立图层输出[\s\S]+首帧并排核对右卡[\s\S]+「发光图表曲线」[\s\S]+预览 MP4/);
  assert.match(productionPrompt, /缓动时长（待核实）/);
  assert.match(productionPrompt, /JavaScript 和 Canvas 2D 绘制字卡/);
  assert.match(productionPrompt, /给每镜确定一种主实现[\s\S]+Three\.js[\s\S]+WebGLRenderer[\s\S]+先运行一镜[\s\S]+FFmpeg/);
  assert.doesNotMatch(productionPrompt, /从未出现的画面|\{\{/);
  assert.match(toggle('手把手教学')[1].bulleted_list_item.rich_text.map(span => span.text.content).join(''), /先要脚本和分镜.*它先出首帧草图/);
  assert.match(toggle('只用书摘做视频的示例')[1].paragraph.rich_text[0].text.content, /没有视频或首帧.*0–3 秒.*10–15 秒.*可修改源码或工程/);
});

test('the production prompt carries timed evidence even when report prose omits it', async () => {
  const document = normalizeDocument({ url: 'https://example.com/source', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const analyses = { [video.id]: {
    vision: { frameTimes: [0, .5, 1], text: '关键帧 2 · 0.5 秒：右脚刚离地，逆光贴住左肩。\n关键帧 3 · 1 秒：左腿伸直。' },
    ocr: { text: '视频时间约 0.5 秒：心率 189' },
    transcript: { text: '[00:00:00 → 00:00:01] 你已经拼尽全力了。' }
  } };
  const draft = [
    '## 创作思路', 'V1-1 让观众留意侧身跑者的动作，轮廓光将跑者从背景中分离，正面机位较难看清步幅。',
    '## 原片效果怎么做', '用红色轮廓光。',
    '## 展开细节', '### 详情｜逐镜复刻规格',
    '- **V1-1** 逆光勾勒人物｜突出运动姿态｜从人物后侧打红色轮廓光｜检查肩膀边线清楚',
    '### 详情｜制作步骤',
    '- **准备** 首镜用侧视跑者，制作需跑步动作素材。｜画面不裁脚，必要时后移机位。',
    '- **布光** 把红色灯具放在人物侧后方。｜轮廓清楚，过曝就调暗。',
    '- **输出** 按原始宽高导出运动片段。｜检查有无重影。',
    '### 详情｜关键效果跟做',
    '- **V1-1 站位** 人物距离背景墙两米试拍一条。｜观察投影是否干扰。',
    '- **V1-1 打光** 在侧后方四十五度补一盏灯。｜肩线看不清就调整角度。',
    '- **V1-1 控制反光** 用黑旗挡住直接进入镜头的光线。｜检查黑位是否泛灰。',
    '### 详情｜不足与改进',
    '- **V1-1** 可增强背景对比｜让步幅更清楚｜把背景换成较深的颜色｜比较两次试拍的边缘'
  ].join('\n');
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate() { yield draft; } };
  const resources = { [video.id]: { asset: { path: '/video.mp4', audio: true, duration: 2 } } };
  const result = await new CollectionExtraction({ provider }).run({ document, analyses, resources, options: preferences({ extraction: { mode: 'style' } }) }, document.nodes);
  const blocks = renderDocument(document, document.nodes, {}, {}, [], result, 'result-first').blocks;
  const prompt = blocks.find(block => block.toggle?.rich_text[0].text.content === '给 AI 的制作指令').toggle.children
    .map(block => block[block.type].rich_text.map(span => span.text.content).join('')).join('\n');
  assert.match(prompt, /素材 1[\s\S]*关键帧 1 @ 0\.000 秒[\s\S]*关键帧 2 @ 0\.500 秒[\s\S]*关键帧 3 @ 1\.000 秒/);
  assert.match(prompt, /右脚刚离地，逆光贴住左肩[\s\S]*左腿伸直/);
  assert.match(prompt, /0\.5 秒：心率 189/);
  assert.match(prompt, /你已经拼尽全力了/);
  assert.match(prompt, /跑步动作素材/);
  assert.match(prompt, /首镜验收未通过时，停止扩展/);
});

test('short articles keep the full 1A prompt in one Notion paragraph and repair simple folding locally', async () => {
  const doc = normalizeDocument({ url: 'https://example.com/tutorial', nodes: [{ kind: 'paragraph', text: '教学原文' }] });
  const instruction = '[补充建议] 你是我的陪练，先确认我手头的表格，再布置第一关。' + '每关只给一项练习，等待我提交结果。'.repeat(18);
  let calls = 0;
  const engine = new CollectionExtraction({ webSources: { openCollection: () => assert.fail('short material must not search') }, provider: {
    config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
      calls++;
      assert.match(messages[1].content, /由用户亲手学会.*每次只讲解和布置当前一关/s);
      yield ['```markdown', '## 专业结论', '先学会核对表格。'.repeat(21), '## 费曼解释', '就像先确认尺子刻度，再用它比较结果。',
        '## 给 AI 的指令', '```text', instruction, '第二关只在第一关通过后解锁。', '```', '## 展开细节',
        '### 证据链与底层原理', '#### 先检查输入', '- 原文要求核对输入。', '```'].join('\n');
    }
  } });
  const result = await engine.run({ options: preferences(), document: doc, analyses: {} }, doc.nodes);
  assert.equal(calls, 1);
  assert.doesNotMatch(result.text, /```|####/);
  assert.match(result.text, /### 详情｜查看依据\n- \*\*先检查输入\*\*/);
  const blocks = renderDocument(doc, doc.nodes, {}, {}, [], result, 'result-first').blocks;
  const agent = blocks.findIndex(block => block.heading_2?.rich_text[0]?.text.content === '给 AI 的指令');
  assert.equal(blocks[agent + 1].paragraph.rich_text[0].text.content, `${instruction.replace('[补充建议]', '（补充建议）')} 第二关只在第一关通过后解锁。`);
  assert.equal(blocks.find(block => block.toggle).toggle.children[0].bulleted_list_item.rich_text[0].annotations.bold, true);
});

test('only actionable long-content gaps search, and read sources are linked only in the verification toggle', async () => {
  const document = normalizeDocument({ url: 'https://example.com/tutorial', nodes: [{ kind: 'paragraph', text: '教程内容'.repeat(7500) }] });
  for (const actionable of [false, true]) {
    const phases = [], url = 'https://example.com/technical-docs';
    const webSources = { openCollection() { return { signal: new AbortController().signal, close() {}, async execute(name) {
      if (name === 'search_web') return { results: [{ url, title: '遮罩路径' }] };
      return { url, title: '遮罩路径', text: '独立资料写了遮罩路径。'.repeat(25) };
    } }; } };
    const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
      if (messages[0].content.includes('只输出证据笔记')) {
        phases.push('notes');
        assert.ok(messages.every(message => !message.content.includes('<search_results>')));
        yield `- [正文] [OCR待核实：不清晰的数字]${actionable ? ' [实操缺口待核实：剪辑软件的遮罩路径]' : ''}`;
      } else if (messages[0].content.includes('公开搜索词')) {
        phases.push('plan');
        assert.match(messages[1].content, /遮罩路径/);
        assert.doesNotMatch(messages[1].content, /不清晰的数字/);
        yield '[{"feature":"遮罩路径","query":"遮罩路径 官方文档","must_have_terms":["遮罩路径"]}]';
      } else {
        const repair = messages.at(-1).content.includes('上一稿未按最终成稿格式输出');
        phases.push(repair ? 'repair' : 'final');
        assert.equal(messages.some(message => /^<search_results>$/m.test(message.content)), actionable);
        yield '## 专业结论\n- 原文讲解遮罩。' + (actionable && !repair ? ' [S1]' : '') +
          '\n## 展开细节\n### 详情｜证据链与底层原理\n- 原文未给路径。\n### 详情｜补充核验\n- **入口** 独立资料核对了遮罩路径。 [S1]';
      }
    } };
    const engine = new CollectionExtraction({ provider, webSources });
    const report = await engine.run({ options: preferences(), document, analyses: {} }, document.nodes);
    assert.deepEqual(phases, actionable ? ['notes', 'notes', 'plan', 'final', 'repair'] : ['notes', 'notes', 'final']);
    if (!actionable) { assert.doesNotMatch(report.text, /补充核验|\[S1\]/); continue; }
    const blocks = renderDocument(document, document.nodes, {}, {}, [], report, 'result-first').blocks;
    assert.ok(blocks.every(block => block.heading_2?.rich_text[0]?.text.content !== '制作参考'));
    const verification = blocks.find(block => block.toggle?.rich_text[0].text.content === '补充核验');
    assert.equal(verification.toggle.children[0].bulleted_list_item.rich_text.at(-1).text.link.url, url);
    assert.doesNotMatch(report.text.split('## 展开细节')[0], /独立资料|\[S1\]/);
  }
});

test('visual research caps fallback reads and reuses a relevant later passage for a second mechanism', async () => {
  const { researchStyle } = require('../src/collection/style-research.cjs');
  const calls = [], queries = [], base = 'https://example.com/', longIntro = '背景说明。'.repeat(3200);
  const candidates = [
    { url: 'https://mirror.invalid/guide', title: 'transmission ior roughness' },
    { url: base + 'de-de/guide', title: 'transmission ior' }, { url: base + 'guide.pdf', title: 'transmission ior' },
    { url: base + 'failed', title: 'transmission ior' }, { url: base + 'irrelevant', title: 'transmission ior' },
    { url: base + 'first', title: 'transmission' }, { url: base + 'second', title: 'ior' }, { url: base + 'extra' }
  ];
  const webSources = { openCollection() { return { signal: new AbortController().signal, close() {}, async execute(name, args) {
    if (name === 'search_web') { queries.push(args.query); return { results: candidates }; }
    calls.push([args.url.slice(base.length), args.offset || 0]);
    if (args.url.endsWith('/failed')) throw Error('HTTP 403');
    if (args.url.endsWith('/irrelevant')) return { url: args.url, text: 'prior usage of roughness. '.repeat(30) };
    if (!args.offset) return { url: args.url, title: '技术指南', text: longIntro, next_offset: 16000 };
    return { text: '光照铺垫。'.repeat(100) + '关键操作：设置 transmission 和 ior 调整玻璃折射。' };
  } }; } };
  const provider = { async *generate() { yield JSON.stringify([
    { feature: '玻璃折射', query: 'Three.js transmission ' + '透射文档 '.repeat(20).trim(), must_have_terms: ['transmission', 'roughness'], official_site: 'example.com' },
    { feature: '折射率', query: 'Three.js ior', must_have_terms: ['ior'], official_site: 'example.com' },
    { feature: '额外光晕', query: 'SVG feGaussianBlur', must_have_terms: ['feGaussianBlur'] }
  ]); } };
  const { visual } = await researchStyle({ webSources, provider, config: {}, visualEvidence: [], referenceEvidence: [], progress() {} });
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^Three\.js transmission .* site:example\.com$/);
  assert.ok(queries[0].split(' site:')[0].length <= 100);
  assert.deepEqual(calls, [['failed', 0], ['irrelevant', 0], ['first', 0], ['first', 16000]]);
  assert.deepEqual(visual.sources.map(source => source.url), [base + 'first']);
  for (const { passages } of visual.sources) {
    assert.deepEqual(passages[0].features, ['玻璃折射', '折射率']);
    assert.ok(passages[0].text.length <= 4000);
    assert.match(passages[0].text, /^背景说明[\s\S]+关键操作：设置 transmission 和 ior/);
  }
});
