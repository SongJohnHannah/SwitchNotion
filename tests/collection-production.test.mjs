import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { CollectionExtraction } = require('../src/collection/extraction.cjs');
const { extractionBlocks } = require('../src/collection/notion.cjs');

const lesson = [
  '## 创作思路',
  'V1-1 先让第一次用软件的人看见空白轨道，再让波形填满轨道，观众能把一次点击和结果联系起来。若先报参数，观众还不知道参数控制什么。',
  '## 原片效果怎么做',
  '先录下空轨道与波形两种状态，再把强调层放在操作点上方。',
  '## 展开细节',
  '### 详情｜逐镜复刻规格',
  '- **V1-1** 空轨道左上有录音键｜先给观众一个视线落点｜剪映里将高亮圆环放到按钮上方，透明度从零试到八成｜关掉旁白后能指认录音键',
  '- **V1-2** 最后出现产品标志｜让观众记住工具名｜将透明标志放在波形上方，居中对齐，试留一秒｜暂停结尾能读完标志',
  '### 详情｜制作步骤',
  '- **准备素材** 录屏保存空轨道与录完的界面，导入剪映。｜两段画幅一致，若错位先裁齐。',
  '- **合成图层** 以录音键中心为锚点叠圆环，新增透明度关键帧。｜按钮仍可读，遮挡时降低填充。',
  '- **交付预览** 按原画幅导出 MP4 再回放。｜片尾读不完就延长标志停留。',
  '### 详情｜关键效果跟做',
  '- **V1-1 画圆环** 在按钮上画一个无填充的圆形。｜检查文字无遮挡。',
  '- **V1-1 设置描边** 把圆形描边调到三个像素。｜小屏看不清就加粗。',
  '- **V1-1 设置关键帧** 用半秒把透明度从零提高到八成。｜变化太慢就缩短到四分之一秒。',
  '### 详情｜不足与改进',
  '- **V1-2** 标志与波形亮度相近｜小屏可能认不清品牌｜只把波形压暗一档｜对比两版首次看清标志所需时间'
].join('\n');

function fixture(generate, mode = 'style') {
  const calls = [];
  const engine = new CollectionExtraction({ provider: {
    config: () => ({ mode: 'deepseek' }), key: () => true,
    async *generate({ messages }) { calls.push(messages); yield generate(messages, calls.length); }
  } });
  const nodes = [{ kind: 'video', id: 'v' }];
  const job = { options: { extraction: { mode } }, resources: { v: { asset: { path: '/video.mp4', duration: 5, audio: false } } },
    analyses: { v: { vision: { text: '开头空轨道左上有录音键，最后出现产品标志。', frameTimes: Array.from({ length: 10 }, (_, i) => i / 2) } } } };
  return { job, calls, run: () => engine.run(job, nodes) };
}

test('a generic production draft is repaired against the actual opening and closing samples', async () => {
  const f = fixture((messages, n) => n === 1 ? '## 原片效果怎么做\n建议用 AE 做动画。' : lesson);
  const report = await f.run();
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].at(-1).content, /创作思路[\s\S]*V1-2[\s\S]*不足与改进/);
  assert.match(report.text, /^## 创作思路[\s\S]*推断[\s\S]*空白轨道/);
  assert.match(report.text, /素材 1[^。\n]*4\.500 秒/);
  assert.match(report.text, /试做[\s\S]*居中对齐[\s\S]*验收/);
  assert.doesNotMatch(report.text, /糖溶得更快|WebGLRenderer/);
  const details = extractionBlocks(report).filter(b => b.toggle).map(b => b.toggle.rich_text[0].text.content);
  assert.ok(['逐镜复刻规格','制作步骤','关键效果跟做','不足与改进'].every(h => details.includes(h)));
  assert.match(report.text, /第一步 · 画圆环（V1-1）\*\*\n试做：在按钮上/);
  for (const title of ['制作步骤', '给 AI 的制作指令']) {
    const section = extractionBlocks(report).find(b => b.toggle?.rich_text[0].text.content === title);
    const labels = section.toggle.children.filter(b => b.bulleted_list_item).map(b => b.bulleted_list_item.rich_text[0])
      .filter(span => span.text.content.startsWith('第'));
    assert.deepEqual(labels.map(s => s.text.content), ['第一步 · 准备素材', '第二步 · 合成图层', '第三步 · 交付预览']);
    assert.ok(labels.every(s => s.annotations.bold));
  }
  f.job.extraction = report;
  await f.run(); assert.equal(f.calls.length, 2);
});

test('step titles keep Chinese ordinals past ten without repeating a model-supplied step number', async () => {
  const extra = Array.from({ length: 9 }, (_, i) => '- **第' + (i + 4) + '步：核对片段** 回放并记录第' + i + '次调整后的画面。｜偏暗就提高亮度。');
  const report = await fixture(() => lesson.replace('### 详情｜关键效果跟做', [...extra, '### 详情｜关键效果跟做'].join('\n'))).run();
  assert.match(report.text, /第十步 · 核对片段[\s\S]*第十一步 · 核对片段[\s\S]*第十二步 · 核对片段/);
  assert.doesNotMatch(report.text, /步 · 第\d+步/);
});

test('missing closing coverage, invented anchors and vague criticism never pass as production teaching', async () => {
  for (const bad of [
    lesson.replace(/^- \*\*V1-2\*\* 最后.*$/m, ''),
    lesson.replace('V1-2** 标志', 'V1-9** 标志'),
    lesson.replace(/标志与波形亮度相近.*/, '优化节奏'),
    lesson.replace('标志与波形亮度相近', '两张采样之间的过程无法确认'),
    lesson.replace('V1-1 设置描边', '设置描边'),
    lesson.replace('先让第一次', '片长 29 秒，先让第一次'),
    lesson.replace(/^- \*\*合成图层.*$/m, '')
  ]) {
    const f = fixture(() => bad);
    await assert.rejects(f.run(), /制作教学/);
    assert.equal(f.calls.length, 3);
  }
});

test('a sampling gap is removed from the critique while retaining visible issues', async () => {
  const f = fixture(() => lesson + '\n- **V1-1** 动作在采样中不可见｜难以判断具体时间｜让作者多录制几次｜重新抽帧并确认');
  const result = await f.run();
  assert.doesNotMatch(result.text, /动作在采样中不可见/);
  assert.match(result.text, /标志与波形亮度相近/);
  assert.equal(f.calls.length, 1);
});

test('Notion keeps all four fields of a shot together across the 79-child limit', () => {
  const rows = Array.from({ length: 96 }, (_, i) =>
    '- **V1-' + (i + 1) + ' · 素材 1**\n画面：卡片\n用意推断：演示\n试做：改变角度\n验收：检查 ' + i);
  for (const count of [16, 96]) {
    const blocks = extractionBlocks({ text: '### 详情｜逐镜复刻规格\n' + rows.slice(0, count).join('\n') });
    const toggles = blocks.filter(b => b.toggle);
    assert.equal(toggles.length, 1);
    const items = toggles.flatMap(b => b.toggle.children);
    assert.equal(items.length, count);
    items.forEach((item, index) => {
      const spans = item.bulleted_list_item.rich_text;
      assert.equal(spans[0].annotations.bold, true);
      assert.equal(spans.map(s => s.text.content).join(''), rows[index].replace('- **', '').replace('**', ''));
    });
  }
});

test('hundreds of short legacy production prompt lines remain in one copyable Notion toggle', () => {
  const lines = Array.from({ length: 640 }, (_, i) => '采样帧 ' + i + ' 有白色字卡。');
  const text = '### 详情｜蒸馏原视频\n- ' + lines.join('\n- ') + '\n### 详情｜手把手教学\n- **核对** 对比原片。';
  const toggles = extractionBlocks({ text }).filter(b => b.toggle);
  assert.deepEqual(toggles.map(b => b.toggle.rich_text[0].text.content), ['蒸馏原视频', '手把手教学']);
  const content = toggles[0].toggle.children.map(b => b[b.type].rich_text.map(s => s.text.content).join('')).join('\n');
  assert.equal(content, lines.join('\n'));
});

test('a long lecture displays corrected explanations while locating them with the literal transcript', async () => {
  const f = fixture(messages => {
    if (messages[0].content.includes('只输出证据笔记')) {
      assert.match(messages[1].content, /要点供人阅读.*同音字.*引文只用于定位/);
      return messages.at(-1).content.includes('猎王记') ? [
        '- [口述] [要点] 讲者对照《列王纪》和《历代志》，解释两种叙述为什么选取不同的事件。 [回看]「《猎王记》与《历代志》」',
        '- [口述] [要点] 讲者从先知的角度解释亡国的原因。[听写待核实：猎王记] [回看]「猎王记从先知的角度出发出发」',
        '- [口述] [要点] 无来源的改写。 [回看]「原文未提到的内容」'
      ].join('\n') : '- [画面OCR] [要点] 课件对照两卷书的叙述视角。 [回看]「《列王纪》与《历代志》」';
    }
    if (messages[0].content.includes('生成首屏')) {
      assert.match(messages[2].content, /分段要点[\s\S]*《列王纪》/);
      assert.doesNotMatch(messages[2].content, /猎王记|出发出发/);
      return '## 专业结论\n本课对照两卷书。';
    }
    assert.match(messages[1].content, /只写「展开细节」[\s\S]*把推理讲完[\s\S]*课堂问答/);
    assert.match(messages[1].content, /同音错字[\s\S]*引文必须逐字相符/);
    return '## 专业结论\n本课对照两卷书。\n## 展开细节\n### 详情｜课程与案例\n- **两个角度** 讲者解释了为何选取不同事件。';
  }, 'auto');
  const text = '第一课：《猎王记》与《历代志》\n猎王记从先知的角度出发出发\n' + '等下一张幻灯片。\n'.repeat(2600);
  f.job.analyses.v = { transcript: { text }, ocr: { text: '视频时间约 6584.7 秒：《列王纪》与《历代志》' } };
  const report = await f.run();
  assert.match(report.text, /分段要点[\s\S]*逐字稿 · 第 1 行\*\* 讲者对照《列王纪》[\s\S]*第 2 行\*\* 讲者从先知的角度/);
  assert.match(report.text, /关键帧文字 · 约 01:49:44\.7\*\* 课件对照/);
  assert.doesNotMatch(report.text, /猎王记|出发出发|无来源的改写|\[回看\]|\[要点\]/);
  assert.equal(f.job.analyses.v.transcript.text, text);
});

test('long materials keep source headings, corrected decisions and unique verified notes across chunks', async () => {
  const f = fixture(messages => messages[0].content.includes('只输出证据笔记')
    ? '- [回看]「请等待切换到下一个画面。」\n- [回看]「限额为 20 份。」[实操缺口待核实：界面]\n- [回看]「没有这句话。」'
    : messages[0].content.includes('生成首屏') ? '## 专业结论\n需要测试。' : '## 展开细节\n### 详情｜课程与案例\n- 如何测试。', 'auto');
  f.job.analyses.v = { transcript: { text: '[00:02:00] 第一课：如何测试。\n' + '请等待切换到下一个画面。\n'.repeat(1900) +
    '限额为 20 份。\n[00:43:00] 更正：限额提升到 30 份。' } };
  const result = await f.run();
  assert.match(result.text, /00:02:00\*\* 「第一课[\s\S]*00:02:00\*\* 「限额为 20 份。[\s\S]*00:43:00\*\* 「更正：限额提升到 30 份。/);
  assert.doesNotMatch(result.text, /请等待切换|没有这句话/);
});

test('a long meeting retains the last decision and source location even if the overview drops it', async () => {
  const f = fixture((messages, n) => {
    if (messages[0].content.includes('只输出证据笔记')) return n === 1 ? '- 先确认范围。' : '- 最终决定暂停迁移，保留旧入口。';
    if (!messages[0].content.includes('生成首屏')) return '## 展开细节\n### 详情｜会议决定与待办\n- 先确认范围。';
    assert.match(messages[2].content, /最终决定暂停迁移/);
    return '## 专业结论\n先确认范围。\n## 费曼解释\n从现有入口开始。';
  }, 'auto');
  f.job.analyses.v = { transcript: { text: '先确认范围。'.repeat(3800) + '\n[00:41:20 → 00:42:00] 最终决定暂停迁移，保留旧入口。' } };
  const r = await f.run();
  assert.match(r.text, /^## 专业结论\n先确认范围。\n## 费曼解释\n从现有入口开始。/);
  assert.match(r.text, /### 详情｜分段要点[\s\S]*素材 1 · 逐字稿[\s\S]*00:41:20[\s\S]*最终决定暂停迁移/);
  assert.equal(f.calls.length, 4);
});

test('optional learning details are foldable and retain citation checks', async () => {
  const f = fixture(() => '## 专业结论\n检查资料。\n## 展开细节\n### 详情｜资源清单\n- **示例站** 用于参考。\n### 详情｜会议决定与待办\n- 提案仍待决定。', 'auto');
  const result = await f.run();
  assert.match(result.text, /资源清单[\s\S]*会议决定与待办/);
  assert.equal(f.calls.length, 2);
});

test('explicitly numbered lessons trigger a targeted repair if one lesson was omitted', async () => {
  const f = fixture((_, n) => '## 专业结论\n先检查格式，再上传。\n## 展开细节\n### 详情｜课程与案例\n- **第一课** 先检查格式。\n- **检查原因** 格式不对会导致上传失败。' +
    (n > 1 ? '\n- 第二课 再上传。' : ''), 'auto');
  f.job.analyses.v = { transcript: { text: '[00:00:00] 第一课：先检查格式。\n[00:04:05] 第二课：再上传。' } };
  const result = await f.run();
  assert.equal(f.calls.length, 3);
  assert.match(f.calls[1].at(-1).content, /课程与案例.*2 个不同编号/);
  assert.match(result.text, /第二课 再上传/);
});

test('a failed visual pass preserves the transcript without inventing a production lesson', async () => {
  const f = fixture(() => assert.fail('must wait for frames'));
  f.job.options.vision = true;
  f.job.analyses.v = { errors: ['vision failed'], transcript: { text: '一段演讲' } };
  const result = await f.run();
  assert.equal(result.stage, 'vision');
  assert.equal(result.deferred, true);
});

test('the two report modes share evidence but keep teaching criteria and their own retry state separate', async () => {
  const f = fixture((_, n) => n === 1 ? '## 展开细节\n### 详情｜课程与案例\n- 使用录音轨道。' :
    n === 2 ? '## 专业结论\n使用录音轨道。' : lesson, 'both');
  const report = await f.run();
  assert.deepEqual(report.reports.map(r => r.key), ['content', 'style']);
  assert.doesNotMatch(report.reports[0].text, /关键效果跟做/);
  assert.match(report.reports[1].text, /关键效果跟做/);
  f.job.extraction = report;
  await f.run();
  assert.equal(f.calls.length, 3);
  f.job.notionWriteStarted = true;
  f.job.reportWrites = { style: { writeFingerprint: 'old' } };
  f.job.analyses.v.vision.text += ' 结尾标志很亮。';
  f.job.options.extraction.mode = 'style';
  await f.run();
  assert.equal(f.calls.length, 4);
});
