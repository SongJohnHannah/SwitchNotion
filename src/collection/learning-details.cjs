// Keep a verifiable index across summary rewrites. Resolve each quotation
// within its own chunk and source field, never from a different speaker/file.
const noteGuide = '每个有实质新增信息的主题、案例、决定、未决事项、例外和会后修订各留一条能回看的笔记，顺序不变。在相应列表行末附 [回看]「原文中连续的一小句」，保留主语、动作、关键数字、单位和否定词。不要改写或拼接引文。只有序号不同的演示合并成一条，不摘录报幕、寒暄、等候、切换或重复转述。不能遗漏同一议题末尾的补充条件。转述画面仍属口述。';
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
    if (lines.length < count) report.problems.push('「' + title + '」缺少逐项记录。原文有 ' + count + ' 个不同编号，按原顺序一项一行，保留修订。');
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
      const time = line.match(timePattern);
      if (time) stamp = time[1] || time[2];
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
    const add = (source, pos, quote) => {
      if (quote.length < 3 || quote.length > 500 || /\[S\d+\]|\x60{3}/.test(quote)) return;
      const key = source.label + '\n' + quote;
      if (!seen.has(key)) hits.push({ pos, row: '- **' + source.label + ' · ' + source.where + '** 「' + quote + '」' });
      seen.add(key);
    };
    while (cursor < candidates.length && candidates[cursor].end <= offset) cursor++;
    const local = [];
    for (let j = cursor; j < candidates.length && candidates[j].start < end; j++) {
      const source = candidates[j];
      local.push(source);
      if (source.heading && source.start >= offset) add(source, source.start, source.heading);
    }
    for (const line of notes[i].split('\n')) {
      if (line.includes('[分片截断]')) continue;
      const quote = line.match(/\[回看\]\s*「(.+)」(?=\s*(?:\[|$))/u)?.[1] ?? line.replace(/^- /, '').trim();
      const pos = text.indexOf(quote);
      if (pos < 0) continue;
      const source = local.find(r => r.start <= pos + offset && r.end >= pos + offset + quote.length);
      if (source && !source.heading) add(source, pos + offset, quote);
    }
    rows.push('- **片段 ' + (i + 1) + '/' + chunks.length + '** ' + (hits.length ? '按原文顺序回看' : '无新增可逐字核对的摘录，请对照原始资料。'),
      ...hits.sort((a, b) => a.pos - b.pos).map(hit => hit.row));
  }
  if (!seen.size && !notes.some(note => note.includes('[回看]'))) return '';
  return '### 详情｜分段要点\n以下摘录可在原始资料中逐字找到。时间取自同一来源最近的前置标记，摘录不代表全文。\n' + rows.join('\n');
}

module.exports = { learningIndex, noteGuide, learningRequirements, reviewLearning };
