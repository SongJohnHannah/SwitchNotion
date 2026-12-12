// These are groups of sampled states, never inferred shot boundaries.
function productionWindows(videos) {
  const windows = new Map();
  for (const { index, times } of videos) {
    for (let i = 0; i < times.length; i += 8) {
      const samples = times.slice(i, i + 8);
      if (samples.some(t => !Number.isFinite(t) || t < 0)) continue;
      const id = 'V' + index + '-' + (1 + i / 8);
      const span = samples.length === 1 ? samples[0].toFixed(3) : samples[0].toFixed(3) + '–' + samples.at(-1).toFixed(3);
      windows.set(id, '素材 ' + index + ' · 帧 ' + (i + 1) + '–' + (i + samples.length) + ' · ' + span + ' 秒');
    }
  }
  return windows;
}

const order = ['逐镜复刻规格', '制作步骤', '关键效果跟做', '不足与改进'];
const isStep = name => name === '制作步骤' || name === '关键效果跟做';
const observationGap = /缺证据|待核实|未能确认|无法.{0,7}(?:确认|判断|确定|推断)|只有采样|不确定|不能判断|没有连续|帧间未知|中间(?:过程|形态)(?:不明|缺失)|只有.{0,8}帧采样|采样.{0,6}(?:不可见|看不到|未覆盖)/u;

function parseRow(line) {
  const match = line.trim().replace(/^[-*+]\s+/, '').match(/^(?:\*\*([^*\n]+)\*\*|([^\s｜|：:]+))[ \t｜|：:]+(.+)$/);
  if (!match) return { label: '', cells: [] };
  const label = (match[1] || match[2]).trim();
  const cells = match[3].split(/[｜|]/).map(cell => cell.trim());
  return { label, cells };
}
function reviewProduction(report, windows, videos) {
  const problems = report.problems;
  const idea = report.front.match(/^## 创作思路\n([\s\S]*?)(?=\n## |$)/u)?.[1] || '';
  if (idea.length < 30 || !idea.match(/V\d+-\d+/g)?.some(key => windows.has(key)))
    problems.push('补写「## 创作思路」，引用具体段号，解释观众、目标、为什么这样编排、替代做法的得失。');
  if (videos.length === 1 && videos[0].duration > 0) {
    const duration = videos[0].duration;
    const times = report.text.matchAll(/(?:全片(?:时长)?|片长|成片时长|工程时长|视频时长)[约为是共：: ]*(\d+(?:\.\d+)?)\s*秒|(\d+(?:\.\d+)?)\s*秒(?:钟)?的(?:片子|视频|短片|成片|宣传片)/gu);
    for (const match of times) {
      if (Math.abs(Number(match[1] || match[2]) - duration) > 1) {
        problems.push('「' + match[0] + '」与视频文件时长 ' + duration + ' 秒矛盾。首屏不写总时长；不得引用片内时间码设置工程。');
        break;
      }
    }
  }
  const unknown = [...new Set(report.text.match(/\bV\d+-\d+\b/g))].filter(id => !windows.has(id));
  if (unknown.length) problems.push('删除索引外的段号 ' + unknown.join('、'));
  const details = report.detailText.split(/^### 详情｜(.+)$/gm);
  const rows = new Map(order.map(title => [title, []]));
  for (let i = 1; i < details.length; i += 2) {
    const section = rows.get(details[i]);
    if (!section) continue;
    for (const line of details[i + 1].trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      section.push(parseRow(line));
    }
  }
  const keys = [...windows.keys()];
  for (const [name, entries] of rows) {
    const step = isStep(name);
    const valid = entries.filter(({ label, cells }) => (step ? label : windows.has(label)) &&
      cells.length === (step ? 2 : 4) && cells.every(cell => cell.length >= 4) &&
      (step ? cells[0].length >= 10 : cells[2].length >= 8));
    if (name === '逐镜复刻规格') {
      const missing = keys.filter(key => !valid.some(item => item.label === key));
      if (missing.length) problems.push('「逐镜复刻规格」缺段或字段不全：' + missing.join('、') + '。每段一行：- **段号** 观察｜用意｜具体试做动作｜验收。');
      if (valid.some((item, i) => i && keys.indexOf(item.label) < keys.indexOf(valid[i - 1].label)))
        problems.push('逐镜复刻规格按给定段号的时间顺序排列。');
      if (valid.length > 1 && new Set(valid.map(item => item.cells[2])).size === 1)
        problems.push('逐镜试做不能全片照抄同一动作。请根据各段画面分别写。');
    }
    if (step && new Set(valid.map(item => item.cells[0])).size < 3)
      problems.push('「' + name + '」至少三个不同动作，严格按 - **动作短标题** 工具与具体操作｜验收与纠偏。' +
        (name === '关键效果跟做' ? '只拆一个最难的效果，含参数或计算过程。' : '覆盖准备、组装和交付。'));
    if (name === '关键效果跟做' && valid.length) {
      const anchors = valid.map(entry => entry.label.match(/^(V\d+-\d+)\s+\S/u)?.[1]);
      const distinct = [...new Set(anchors)];
      const adjacent = distinct.length === 2 && distinct[0]?.split('-')[0] === distinct[1]?.split('-')[0] &&
        Math.abs(keys.indexOf(distinct[0]) - keys.indexOf(distinct[1])) === 1;
      if (distinct.some(id => !windows.has(id)) || (distinct.length > 1 && !adjacent))
        problems.push('关键效果跟做必须集中在同一个效果，最多跨相邻两段。每步标题以段号开头，例如 - **' + keys[0] + ' 准备图层** 具体操作｜验收与纠偏。');
    }
    if (name === '不足与改进' && !valid.length) problems.push('「不足与改进」需要具体原片段号：- **段号** 不足或可丰富处｜对观众的影响｜具体改法｜对照验证。');
    if (name === '不足与改进' && valid.length && valid.every(item => observationGap.test(item.cells[0]))) {
      const { label, cells } = valid[0];
      problems.push(label + ' 的「' + cells[0].slice(0, 40) + '」是取证限制。改评可见的设计，例如文字对比、信息主次或视觉遮挡。');
    }
    if (valid.length !== entries.length) problems.push('「' + name + '」请检查每一行的分隔符、段号和具体内容，不加总述或空栏。');
  }
  report.valid = !problems.length;
  return report;
}

function stepCaption(number, label) {
  const digits = '零一二三四五六七八九';
  const tens = Math.floor(number / 10), ones = number % 10;
  const ordinal = number >= 100 ? String(number) :
    (tens ? (tens > 1 ? digits[tens] : '') + '十' : '') + (ones ? digits[ones] : '');
  const anchor = label.match(/^(V\d+-\d+)\s+/u);
  const action = label.slice(anchor?.[0].length || 0).replace(/^(?:第\s*[一二三四五六七八九十百\d]+\s*步|步骤\s*[一二三四五六七八九十百\d]+|\d+[.、])[\s·：:、.-]*/u, '');
  return '第' + ordinal + '步' + (action ? ' · ' + action : '') + (anchor ? '（' + anchor[1] + '）' : '');
}

function renderProduction(markdown, windows, reference, specs, evidence) {
  const actions = [];
  const text = markdown.split(/(?=^### 详情｜)/m).map(section => {
    const [heading, ...lines] = section.split('\n');
    const title = heading.replace(/^### 详情｜/, '');
    if (!order.includes(title)) return section;
    const step = isStep(title);
    const captions = step ? ['试做', '检查与纠偏'] : title === '不足与改进'
      ? ['观察或机会', '可能影响', '改法', '对照验证'] : ['画面', '用意推断', '试做', '验收'];
    const body = lines.filter(line => line.trim()).map((line, i) => {
      const { label, cells } = parseRow(line);
      if (title === '不足与改进' && observationGap.test(cells[0])) return '';
      const caption = step ? stepCaption(i + 1, label) : label + ' · ' + windows.get(label);
      if (title === '制作步骤') actions.push('- **' + caption + '** ' + cells[0]);
      return '- **' + caption + '**\n' + cells.map((cell, j) =>
        captions[j] + '：' + cell.replace(/^(?:试做|验收|检查与纠偏|画面|用意推断|对照验证)[：:]\s*/, '')).join('\n');
    });
    return [heading, ...body.filter(Boolean)].join('\n') + '\n';
  }).join('').trim();
  return text.replace(/^## 创作思路\n/, '## 创作思路\n除作者自述外，创作意图均为推断。时间标记对应采样画面，不代表实际切点。工具和参数供试做。\n') +
    '\n\n### 详情｜给 AI 的制作指令\n请根据' + reference + '和随附的逐镜规格，按段号做可编辑的练习版。' + (specs.join('。') || '先从源文件读取视频规格') +
    '。请先列出缺少的素材，用我提供的内容制作第一段，按相同时间点对照构图、主次和可读性。首镜验收未通过时，停止扩展，指出差异和下一步修改。通过后按顺序完成其余片段和片尾，把改进方案做成独立对照版。无法实拍、渲染或听音时说明限制，不得声称已验证。\n' +
    actions.join('\n') + '\n' + (evidence.length <= 3000 ? evidence : '请按逐镜规格的采样位置回看原片，核实画面、动作和文字。');
}

module.exports = { productionWindows, reviewProduction, renderProduction };
