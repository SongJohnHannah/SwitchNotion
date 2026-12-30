const fs = require('node:fs');
const path = require('node:path');
const { atomicJson, layoutNodes, selectedNodes, recognitionResult, reportDetail } = require('./model.cjs');
const { verificationTitle } = require('./report-markdown.cjs');
const { recognitionForReading } = require('./ocr-text.cjs');
const { ownedExport } = require('./history.cjs');
function prepareLocalOutput(job, downloadsDirectory) {
  if (job.exportOwned && job.exportDirectory) {
    const existing = ownedExport(job); if (existing) return existing;
  }
  const base = path.resolve(job.options.outputDirectory || path.join(downloadsDirectory, 'NotionSwitch'));
  let title = String(job.document.title || '未命名资料').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 80) || '未命名资料';
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(title)) title = '_' + title;
  fs.mkdirSync(base, { recursive: true });
  for (let index = 1; index <= 1000; index++) {
    const directory = path.join(base, title + (index === 1 ? '' : ' (' + index + ')'));
    try { fs.mkdirSync(directory); } catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    atomicJson(path.join(directory, '.switch-notion-task.json'), { version: 1, taskId: job.id });
    job.exportDirectory = directory; job.exportBaseDirectory = base; job.exportOwned = true; return directory;
  }
  throw Error('同名资料文件夹过多，请选择其他下载目录。');
}
function foldDetails(markdown, citations) {
  const lines = [];
  let detail = false, code = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (!code && /^#{1,3}[ \t]/.test(line)) {
      if (detail) { lines.push('', '</details>', ''); detail = false; }
      const title = line.trimEnd().match(reportDetail)?.[1];
      if (title) {
        lines.push('<details>', '<summary>' + title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</summary>', '');
        detail = title; continue;
      }
    }
    if (/^\s*```/.test(line)) code = !code;
    lines.push(citations && detail === verificationTitle ? line.replace(/\[(S\d+)\]/g, (tag, id) => citations.has(id) ? `[${id}](<${citations.get(id)}>)` : tag) : line);
  }
  if (detail) lines.push('', '</details>');
  return lines.join('\n');
}
function sourceSpan(span) {
  const marker = (span.bold ? '**' : '') + (span.italic ? '*' : '');
  const content = marker ? span.text.replace(/^(\s*)([\s\S]*?\S)(\s*)$/, (_match, before, text, after) => before + marker + text + marker + after) : span.text;
  return span.href ? '[' + content.replaceAll(']', '\\]') + '](<' + span.href + '>)' : content;
}
function writeLocalOutput(job) {
  if (!job.exportOwned || !job.exportDirectory || !fs.existsSync(job.exportDirectory)) return;
  const directory = ownedExport(job); if (!directory) return;
  const nodes = layoutNodes(selectedNodes(job.document, job.options, job.selectedIds), job.layout), files = {}, assets = {};
  for (const node of nodes) {
    const file = job.resources[node.id]?.asset?.path;
    if (!file || !fs.existsSync(file)) continue;
    const relative = path.relative(directory, file);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      files[node.id] = relative.replaceAll('\\', '/');
      const asset = job.resources[node.id].asset, stat = fs.statSync(file);
      assets[node.id] = { ...Object.fromEntries(['duration', 'audio', 'video', 'width', 'height'].filter(key => Object.hasOwn(asset, key)).map(key => [key, asset[key]])), bytes: stat.size, modified: stat.mtimeMs };
    }
  }
  atomicJson(path.join(directory, 'content.json'), { version: 1, title: job.document.title, source: job.document, status: job.status,
    selectedIds: nodes.map(n => n.id), files, assets, destination: job.options.destination, analyses: job.analyses, extraction: job.extraction, notion: job.page, notionPages: job.pages });
  const text = ['# ' + job.document.title, '', '来源：' + job.document.url, '']; let mediaHeading = false;
  for (const node of nodes) {
    if (['video', 'audio'].includes(node.kind) && !mediaHeading) { text.push('## 原始音视频', ''); mediaHeading = true; }
    if (node.text) {
      const content = node.spans?.length ? node.spans.map(sourceSpan).join('') : node.text;
      if (node.kind === 'heading') text.push('#'.repeat((node.level || 1) + 1) + ' ' + content, '');
      else if (node.kind === 'quote') text.push(content.split('\n').map(line => '> ' + line).join('\n'), '');
      else if (node.kind === 'list') text.push((node.ordered ? '1. ' : '- ') + content, '');
      else text.push(content, '');
    }
    if (['image', 'video', 'audio'].includes(node.kind)) {
      const name = node.caption || ({ image: '图片', video: '视频', audio: '音频' }[node.kind]);
      text.push(files[node.id] ? (node.kind === 'image' ? '!' : '') + '[' + name.replaceAll(']', '\\]') + '](' + encodeURI(files[node.id]) + ')' : '【' + name + '待下载】', '');
    }
  }
  fs.writeFileSync(path.join(directory, '原文.md'), text.join('\n'), { mode: 0o600 });
  const analysisText = key => nodes.flatMap((node, index) => {
    const evidence = recognitionForReading(recognitionResult(job.analyses[node.id], key), key);
    if (!evidence) return [];
    const body = key === 'ocr' ? [evidence.note, evidence.text?.replaceAll('\n', '  \n')].filter(Boolean).join('\n\n') : evidence.text || evidence.note || '';
    return [`## 素材 ${index + 1}\n\n${body}`];
  }).join('\n\n');
  for (const [key, name] of [['transcript', '逐字稿.md'], ['vision', '图片与画面识别.md'], ['ocr', '关键帧文字.md']]) {
    const value = analysisText(key); if (value) fs.writeFileSync(path.join(directory, name), value, { mode: 0o600 });
  }
  const rawOcr = nodes.flatMap((node, index) => {
    const raw = job.analyses[node.id]?.ocr?.rawText;
    return raw ? [`## 素材 ${index + 1}\n\n${raw}`] : [];
  }).join('\n\n');
  if (rawOcr) fs.writeFileSync(path.join(directory, '关键帧文字原始记录.md'), rawOcr, { mode: 0o600 });
  const reports = job.extraction?.reports?.length ? job.extraction.reports : job.extraction?.text ? [job.extraction] : [];
  for (const report of reports) {
    const { text: summary, note, sources = [] } = report;
    const citations = report.referencesInDetails ? new Map(sources.map(({ id, url }) => [id, url])) : null;
    const links = citations ? [] : sources.map(({ id, title, url }) => `- [${id} ${title.replace(/[\[\]\r\n]/g, ' ')}](<${url}>)`);
    const header = `# ${job.document.title} · ${report.name}\n\n[原文和音视频](原文.md)`;
    const markdown = [header, note, foldDetails(summary, citations), links.length ? ['## 制作参考', ...links].join('\n') : ''].filter(Boolean).join('\n\n');
    const file = report.key === 'style' ? '画面与视频制作拆解.md' : report.key === 'content' ? '内容理解.md' : 'AI提取结果.md';
    fs.writeFileSync(path.join(directory, file), markdown, { mode: 0o600 });
  }
}
module.exports = { prepareLocalOutput, writeLocalOutput };
