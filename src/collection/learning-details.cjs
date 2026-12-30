const { formatVideoTimes, videoTimePrefix } = require('./ocr-text.cjs');
// Keep a verifiable index across summary rewrites. Resolve each quotation
// within its own chunk and source field, never from a different speaker/file.
const noteGuide = [
  '先读完本段，再按材料顺序回答。讲课时保留问题、依据、推理、对照对象、课堂追问和应用。实操时逐轮记录目标、输入或参数、操作、实际现象、判断原因、改法、复测和未解决项。只写有材料支持的环节，区分提议、已执行、已验证和已放弃。',
  '口述、课件、时间轴、测试日志要分别取证。对图上独有的知识点，保留图例、坐标、单位和读法。遇到同一对象的不同统计口径，分别记数值、出处和原有解释，不能按出现次数挑一个。后段明确修订才替换早先说法。',
  '按原顺序记录每个有新增信息的问题、理由、例证、比较、决定、例外、问答和末尾修订。一个主题可以有多条。保留从前提到结论的中间解释，写清谁提出什么、为什么、后来怎样。保留关键数字、单位和否定词。转述画面仍属口述。',
  '每条笔记在来源标记后按此格式写：[要点] 用完整句讲清这一段的内容和理由。 [回看]「原文中连续的一小句」。要点供人阅读，修正上下文、清晰标题或其他帧能确认的同音字、形近字、断词和口吃。专名不能确定时用已知身份或含义转述，必要时标待核实。引文只用于定位，必须逐字摘录，不改写或拼接。',
  '把听写、OCR 和实操缺口等内部标记放在 [要点] 之前。每个要点选一条本段内能独立定位的原句，优先选择清晰无误、连续出现在同一行的文字。不要以小标题代替内容。',
  '不要提取报幕、等待、重复演示、播放器控件、无关聊天、文件名或识别状态。只有序号不同的演示合并成一条，新增条件和不同案例仍要保留。'
].join('\n');
const segmentReview = '只核对当前片段。逐项对照原文和初稿，补全遗漏的知识点、例子、中间推理、失败尝试、纠正、适用条件和例外。检查专名、数字与否定词，删去无依据的推断。每个新增点都在 [要点] 中写成能独立读懂的完整句，保留对应的逐字 [回看]。跨段没说完的内容标 [分片截断]，不猜结局。按相同格式返回本段全部校订笔记。';
const timePattern = /^\s*(?:\[?(\d{1,3}:\d\d(?::\d\d)?(?:\.\d+)?)(?:[^\]\n]*\])?|视频时间(?:约)?\s*(\d+(?:\.\d+)?\s*秒))/u;
const outline = /^(?:(?:会议|课程)?第[一二三四五六七八九十百零〇两\d]+(?:个议题|章|课|节|讲|部分)|(?:议题|章节|课时)\s*\d+|(?:会后补充|最终决定|更正|修订)[：:])/u;

// Only enforce a section when a single source explicitly enumerates it.
// Subtitle line counts and a speaker's claims about totals are not outlines.
function learningRequirements(sources) {
  const required = new Map();
  for (const [label, source] of sources) {
    if (!/ · (正文|逐字稿)$/.test(label)) continue;
    const groups = new Map();
    for (const line of source.split('\n')) {
      const heading = line.replace(timePattern, '').trim().match(/^(?:会议|课程)?第([一二三四五六七八九十百零〇两\d]+)(个议题|课|讲)[：:]/u);
      if (!heading) continue;
      const title = heading[2] === '个议题' ? '会议决定与待办' : '课程与案例';
      if (!groups.has(title)) groups.set(title, new Set());
      groups.get(title).add(heading[1]);
    }
    for (const [title, numbers] of groups) {
      if (numbers.size >= 2 && numbers.size <= 40)
        required.set(title, Math.max(numbers.size, required.get(title) || 0));
    }
  }
  return required;
}

function reviewLearning(report, requirements) {
  const sections = report.detailText.split(/^### 详情｜(.+)$/gm);
  for (const [title, count] of requirements) {
    const index = sections.indexOf(title);
    const lines = index < 0 ? [] : sections[index + 1].match(/^- .+/gm) || [];
    const numbers = new Set(lines.map(line => line.match(/^- (?:\*\*)?(?:会议|课程)?第([一二三四五六七八九十百零〇两\d]+)(?:个议题|课|讲)/u)?.[1]).filter(Boolean));
    if (lines.length < count || numbers.size && numbers.size < count) report.problems.push('「' + title + '」缺少逐项记录。原文有 ' + count + ' 个不同编号，按原顺序逐项展开并保留修订。同一编号的多个分点只算一项。');
  }
  if (requirements.has('课程与案例') && /更正.{0,100}(?:仅此一句|只来自|仅有口述|仅有一句|仅凭|来自更正).{0,20}待核实|更正.{0,80}待核实.{0,40}仅此一句/u.test(report.text))
    report.problems.push('讲者清楚地作出更正，一次明确口述足以证明讲者的说法。不能因更正只说了一次就标待核实。若仍有矛盾，只说哪两处具体事实冲突。');
  report.valid = !report.problems.length;
  return report;
}

function learningIndex(chunks, notes, ranges, material) {
  const rows = [], seen = new Set();
  // Preserve explicit topic lines and timestamps even across a chunk boundary.
  const candidates = [];
  for (const range of ranges) {
    if (!/ · (正文|逐字稿|关键帧文字|画面识别)$/.test(range.label)) continue;
    let offset = range.valueStart, stamp;
    const source = material.slice(offset, range.end);
    const lines = source.split('\n');
    const repeated = new Map();
    const signature = line => line.replace(/第\d+(?=个|次|组)/gu, '第#').trim();
    for (const line of lines) {
      const key = signature(line);
      repeated.set(key, (repeated.get(key) || 0) + 1);
    }
    for (const [i, line] of lines.entries()) {
      const time = line.match(videoTimePrefix) || line.match(timePattern);
      if (time) stamp = formatVideoTimes(time[1] || time[2]);
      const body = line.slice(time?.[0].length || 0).trim();
      const heading = outline.test(body) && body.length <= 500;
      if (heading || body && repeated.get(signature(line)) < 3)
        candidates.push({ start: offset, end: offset + line.length, label: range.label, where: stamp || '第 ' + (i + 1) + ' 行', heading: heading && body });
      offset += line.length + 1;
    }
  }
  let cursor = 0;
  for (const [i, { text, offset }] of chunks.entries()) {
    const hits = [], end = offset + text.length;
    const add = (source, pos, quote, summary) => {
      if (source.start === pos && source.label.endsWith(' · 关键帧文字')) quote = quote.replace(videoTimePrefix, '');
      if (quote.length < 3 || quote.length > 500 || /\[S\d+\]|\x60{3}/.test(quote)) return;
      // The same sentence can support separate conditions, steps or exceptions.
      const key = source.label + '\n' + quote + '\n' + (summary || '');
      if (!seen.has(key)) hits.push({ pos, row: '- **' + source.label + ' · ' + source.where + '** ' + (summary || '「' + quote + '」') });
      seen.add(key);
      if (summary) source.summarized = true;
    };
    while (cursor < candidates.length && candidates[cursor].end <= offset) cursor++;
    const local = [];
    for (let j = cursor; j < candidates.length && candidates[j].start < end; j++) local.push(candidates[j]);
    for (const line of notes[i].split('\n')) {
      if (line.includes('[分片截断]')) continue;
      const anchor = line.match(/\[回看\]\s*「(.+)」(?=\s*(?:\[|$))/u);
      const quote = anchor?.[1] ?? line.replace(/^- /, '').trim();
      const pos = text.indexOf(quote);
      if (pos < 0) continue;
      const source = local.find(r => r.start <= pos + offset && r.end >= pos + offset + quote.length);
      if (!source) continue;
      const summary = anchor && line.slice(0, anchor.index).match(/\[要点\]\s*(.+)$/u)?.[1]
        .replace(/\[(?:听写|OCR|实操缺口)待核实[：:][^\]]+\]/gu, '').trim();
      if (summary && !/\[S\d+\]|\x60{3}|\[回看\]/u.test(summary)) {
        add(source, pos + offset, quote, summary);
      } else if (!source.heading) add(source, pos + offset, quote);
    }
    for (const source of local) {
      if (source.heading && !source.summarized && source.start >= offset) add(source, source.start, source.heading);
    }
    rows.push('- **片段 ' + (i + 1) + '/' + chunks.length + '** ' + (hits.length ? '按原文顺序回看' : '无新增可逐字核对的摘录，请对照原始资料。'),
      ...hits.sort((a, b) => a.pos - b.pos).map(hit => hit.row));
  }
  if (!seen.size && !notes.some(note => note.includes('[回看]'))) return '';
  return '### 详情｜分段要点\n按原文顺序整理，位置由原句核对。时间取自同一来源最近的前置标记。「」内为原始摘录，可能含识别错误。\n' + rows.join('\n');
}

module.exports = { learningIndex, noteGuide, segmentReview, learningRequirements, reviewLearning };
