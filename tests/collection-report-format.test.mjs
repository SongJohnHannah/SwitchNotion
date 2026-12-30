import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { prepareReport } = require('../src/collection/report-markdown.cjs');
const { CollectionExtraction } = require('../src/collection/extraction.cjs');
const { normalizeDocument, preferences } = require('../src/collection/model.cjs');
const { extractionBlocks } = require('../src/collection/notion.cjs');
const opening = '## 专业结论\n- 原文介绍软件操作。\n## 展开细节\n### 详情｜证据链与底层原理\n- 软件入口待核实。';
const invalid = opening + '\n### 详情｜补充核验\n- 文档确认了遮罩路径。 [S1]\n- 工具安装方式没有已读正文支持，仍待核实。';

test('an X article uses its own heading, deep content understanding and ordered topic toggles', async () => {
  const document = normalizeDocument({ url: 'https://x.com/example/status/123', title: 'X 帖子 · @example · 123',
    nodes: [{ kind: 'paragraph', text: '作者' }, { kind: 'image', url: 'https://example.com/cover.jpg' },
      { kind: 'heading', level: 1, text: 'AI 10X acceleration in 2027' }, { kind: 'paragraph', text: '先核对时间基准。' }] });
  assert.equal(document.title, 'AI 10X acceleration in 2027');
  let calls = 0;
  const provider = { config: () => ({ mode: 'deepseek', thinking: 'disabled' }), key: () => 'fixture', async *generate({ config }) {
    calls++;
    assert.deepEqual([config.thinking, config.reasoningEffort], ['enabled', 'max']);
    yield '## 专业结论\n变化迅速。\n## 费曼解释\n比较时先选起点。\n## 展开细节\n先看两个主题。\n### 主题一：加速感与时间基准\n先核对时间基准。\n### 详情｜主题二：速度\n再看变化。';
  } };
  const report = await new CollectionExtraction({ provider }).run({ document, analyses: {}, options: preferences() }, document.nodes);
  assert.equal(calls, 2);
  assert.match(report.name, /内容理解/);
  assert.match(report.text, /先看两个主题。/);
  const toggles = extractionBlocks(report).filter(b => b.toggle).map(b => b.toggle);
  assert.deepEqual(toggles.slice(0, 2).map(t => t.rich_text[0].text.content), ['主题一：加速感与时间基准', '主题二：速度']);
  assert.match(JSON.stringify(toggles[0].children), /先核对时间基准/);
  assert.match(JSON.stringify(toggles[1].children), /再看变化/);
});

test('topic recovery rejects invented citations and unrelated template sections', () => {
  const options = { visual: false, hasReadableText: true, sourceIds: new Set() };
  for (const detail of ['导语 [S8]\n### 主题一：时间\n说明', '### 详情｜主题一：时间\n说明 [S8]', '### 主题一：时间 [S8]\n说明', '### 详情｜随便一个栏目\n内容']) {
    assert.equal(prepareReport('## 专业结论\n结论\n## 展开细节\n' + detail, options).valid, false);
  }
});

test('report validation identifies uncited verification items while retaining citation safeguards', () => {
  const options = { visual: false, hasReadableText: true, sourceIds: new Set(['[S1]']) };
  const result = prepareReport(invalid, options);
  assert.equal(result.valid, false);
  assert.ok(result.problems?.some(problem => /补充核验/.test(problem) && /工具安装方式/.test(problem)), 'identify the item that needs repair');
  assert.equal(prepareReport(opening + ' [S1]', options).valid, false, 'external citations still cannot enter original evidence');
  assert.equal(prepareReport(opening + '\n### 详情｜补充核验\n- 文档确认了遮罩路径。 [S9]', options).valid, false, 'invented references remain invalid');
});

test('format retry locates an unverified item and keeps it with original evidence instead of inventing a citation', async () => {
  let finalCalls = 0;
  const document = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '文章介绍软件操作，但没有给出遮罩路径。'.repeat(2500) }] });
  const webSources = { openCollection: () => ({ signal: new AbortController().signal, close() {}, async execute(name) {
    if (name === 'search_web') return { results: [{ url: 'https://example.com/manual', title: '遮罩路径' }] };
    return { url: 'https://example.com/manual', title: '遮罩路径', text: '官方文档说明遮罩路径入口。'.repeat(25) };
  } }) };
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    if (messages[0].content.includes('只输出证据笔记')) { yield '- [正文] 软件操作。 [实操缺口待核实：遮罩路径]'; return; }
    if (messages[0].content.includes('公开搜索词')) { yield '[{"feature":"遮罩路径","query":"遮罩路径 官方文档","must_have_terms":["遮罩路径"]}]'; return; }
    if (messages[0].content.includes('生成首屏')) {
      assert.doesNotMatch(messages[2].content, /文档确认了遮罩路径/);
      yield '## 专业结论\n原文介绍软件操作。'; return;
    }
    finalCalls++;
    if (finalCalls === 1) { yield invalid; return; }
    assert.match(messages.at(-1).content, /工具安装方式/);
    assert.match(messages.at(-1).content, /不要补造引用/);
    yield opening + '\n- 工具安装方式仍待核实。\n### 详情｜补充核验\n- 文档确认了遮罩路径。 [S1]';
  } };
  const report = await new CollectionExtraction({ provider, webSources }).run({ document, options: preferences(), analyses: {} }, document.nodes);
  assert.equal(finalCalls, 2);
  assert.match(report.text, /查看依据[\s\S]*工具安装方式仍待核实/);
  const verification = report.text.split('### 详情｜补充核验')[1].split('### 详情｜查看依据')[0];
  assert.doesNotMatch(verification, /工具安装方式/);
});

test('recognizable titles are reordered, folded and merged without rewriting their contents', async () => {
  let finalCalls = 0;
  const source = '先核对数据，再按顺序比较结果。';
  const document = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: source }] });
  const draft = [
    '## 费曼解释', '像先检查尺子刻度。', '',
    '## 1. **专业结论**', '先核对输入。',
    '## 费曼解释', '像先检查尺子刻度。',
    '## 去口水话精简稿', '核对之后比较结果。',
    '## 展开细节', '### 详情：证据链与底层原理', '- 核对输入后才比较。',
    '### 详情｜实操复刻步骤与避坑清单', '检查原表。',
    '### 详情｜证据链与底层原理', '- 顺序影响结果。',
    '### 详情｜证据链与底层原理', '- 核对输入后才比较。',
    '### 查看依据', `- **比较顺序** 素材 1 · 正文 · 「${source}」`,
  ].join('\n');
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate() { finalCalls++; yield draft; } };
  const report = await new CollectionExtraction({ provider }).run({ document, options: preferences(), analyses: {} }, document.nodes);
  assert.equal(finalCalls, 2);
  assert.deepEqual(report.text.match(/^#{2,3} .+$/gm), [
    '## 专业结论', '## 费曼解释', '## 展开细节', '### 详情｜实操复刻步骤与避坑清单', '### 详情｜去口水话精简稿', '### 详情｜查看依据',
  ]);
  assert.match(report.text, /查看依据[\s\S]*比较顺序[\s\S]*核对输入后才比较。[\s\S]*顺序影响结果。/);
  assert.equal(report.text.match(/核对输入后才比较。/g)?.length, 1);
  assert.equal(report.text.match(/像先检查尺子刻度。/g)?.length, 1);
});

test('a long video whose draft and repair both fail format validation finishes from its saved notes automatically', async () => {
  const document = normalizeDocument({ url: 'https://example.com/video', nodes: [{ kind: 'video', url: 'https://example.com/video.mp4' }] });
  const [video] = document.nodes;
  const job = { document, options: preferences(), analyses: { [video.id]: { transcript: { text: '视频逐字稿说明：先核对输入。'.repeat(2200) } } },
    resources: { [video.id]: { asset: { path: '/video.mp4', audio: true } } } };
  let noteCalls = 0, finalCalls = 0;
  const updates = [];
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate({ messages }) {
    if (messages[0].content.includes('只输出证据笔记')) { noteCalls++; yield `- 分片 ${noteCalls}：原文要求先核对输入。`; return; }
    if (messages[0].content.includes('生成首屏')) { yield '## 专业结论\n原文介绍软件操作。'; return; }
    finalCalls++;
    assert.match(messages.map(({ content }) => content).join('\n'), /分片 1：原文要求先核对输入。/);
    if (finalCalls === 1) { yield '## 不符合模板的首屏\n原文要求先核对输入。'; return; }
    if (finalCalls === 2) { yield '## 专业结论\n先核对输入。\n## 展开细节\n缺少折叠归属。'; return; }
    assert.equal(messages.some(({ role }) => role === 'assistant'), false);
    assert.match(messages.at(-1).content, /缺少「### 详情｜标题」归属/);
    yield opening;
  } };
  const report = await new CollectionExtraction({ provider }).run(job, document.nodes, { progress: update => updates.push(update) });
  assert.equal(noteCalls, 2);
  assert.equal(finalCalls, 3);
  assert.equal(job.extractionWork.parts.length, 2);
  assert.ok(updates.some(update => /正在.*格式/.test(update)));
  assert.match(report.text, /^## 专业结论\n/);
});

test('a short article accepts unambiguous formatted template headings without a paid retry', async () => {
  const document = normalizeDocument({ url: 'https://example.com/post', nodes: [{ kind: 'paragraph', text: '作者只发表了简短观点。' }] });
  let calls = 0;
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate() {
    calls++;
    yield '**专业结论：**\n作者只发表了简短观点。\n  ## 展开细节：\n## 详情 | 证据链与底层原理\n- **背景** 读者补充了背景。';
  } };
  const job = { document, options: preferences(), analyses: {} };
  const report = await new CollectionExtraction({ provider }).run(job, document.nodes);
  assert.equal(calls, 2);
  assert.match(report.text, /^## 专业结论\n作者只发表了简短观点。/);
  assert.match(report.text, /### 详情｜查看依据[\s\S]*读者补充了背景。/);
});

test('automatic recovery stops after two retries rather than accepting an invalid source citation', async () => {
  const document = normalizeDocument({ url: 'https://example.com/article', nodes: [{ kind: 'paragraph', text: '文章介绍软件操作。' }] });
  let calls = 0;
  const provider = { config: () => ({ mode: 'deepseek' }), key: () => 'fixture', async *generate() {
    calls++;
    yield '## 费曼解释\n像学会使用工具。\n## 专业结论\n原文介绍软件操作。[S9]';
  } };
  const job = { document, options: preferences(), analyses: {} };
  await assert.rejects(new CollectionExtraction({ provider }).run(job, document.nodes), /自动修正后仍未通过终稿标题与折叠校验.*首屏含外部来源编号/);
  assert.equal(calls, 3);
  assert.deepEqual(job.extractionWork.parts, []);
});
