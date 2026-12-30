const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { promptSettings } = require('./prompts.cjs');
const kinds = new Set(['paragraph', 'heading', 'quote', 'list', 'code', 'divider', 'image', 'video', 'audio', 'link']);
const mediaKinds = new Set(['image', 'video', 'audio']);
const reportDetail = /^###[ \t]+详情[ \t]*[｜|][ \t]*(\S.{0,150})$/u;
const defaults = Object.freeze({ shortcut: 'CommandOrControl+Shift+J', transcribe: true, transcriptionEngine: 'local', vision: true, visionEngine: 'deepseek', denseOcr: true,
  ocrWorkers: process.platform === 'win32' ? 4 : 1,
  compress: true, quality: '720p', keepLocal: false, keepHistory: false, extraction: Object.freeze(promptSettings()), types: ['text', 'image', 'video', 'audio'],
  browserPort: 19333, browserExecutable: '', browserProfile: '', proxy: '', outputDirectory: '', destination: null, favorites: [] });
const hash = value => createHash('sha256').update(String(value)).digest('hex');
function publicUrl(value) {
  let url; try { url = new URL(value); } catch { throw Error('请粘贴有效的网页或媒体链接。'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192) throw Error('请使用不含账号密码的 HTTP 或 HTTPS 链接。');
  url.hash = ''; return url.href;
}
function extractUrls(value) {
  if (typeof value !== 'string' || value.length > 65536) throw Error('链接内容过长。');
  const urls = value.match(/https?:\/\/[^\s<>"“”\[\]]+/g) || [];
  const trim = url => { url = url.replace(/[，。；、]+$/, ''); for (const [open, close] of [['(', ')'], ['（', '）']]) {
    while (url.endsWith(close) && url.split(close).length > url.split(open).length) url = url.slice(0, -1);
  } return url; };
  const result = [...new Set(urls.map(url => publicUrl(trim(url))))];
  if (!result.length || result.length > 100) throw Error('请粘贴 1 到 100 个链接，也可直接粘贴分享文案。');
  return result;
}
function destination(value) {
  if (value === null || value === undefined) return null;
  const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
  if (!value || !uuid.test(value.workspaceId) || !uuid.test(value.id) || !['page', 'database'].includes(value.kind) ||
    value.dataSourceId && !uuid.test(value.dataSourceId)) throw Error('请选择有效的 Notion 工作区、数据库或页面。');
  return { workspaceId: value.workspaceId, id: value.id, kind: value.kind, label: String(value.label || '未命名').slice(0, 200),
    workspaceName: String(value.workspaceName || '').slice(0, 80), ...(value.dataSourceId ? { dataSourceId: value.dataSourceId } : {}) };
}
function preferences(input = {}, base = defaults) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !Object.hasOwn(defaults, k))) throw Error('收集设置包含未知选项。');
  const result = { ...base, ...input };
  for (const key of ['transcribe', 'vision', 'denseOcr', 'compress', 'keepLocal', 'keepHistory']) if (typeof result[key] !== 'boolean') throw Error('收集开关无效。');
  if (!['local', 'deepseek'].includes(result.transcriptionEngine)) throw Error('请选择有效的语音识别方式。');
  if (!['deepseek', 'local'].includes(result.visionEngine)) throw Error('请选择有效的画面识别方式。');
  if (![1, 2, 3, 4].includes(result.ocrWorkers)) throw Error('OCR worker 数须为 1 到 4。');
  result.extraction = promptSettings(input.extraction, base.extraction || defaults.extraction);
  if (!['720p', '1080p', 'original'].includes(result.quality)) throw Error('请选择有效的画质。');
  if (!Array.isArray(result.types) || !result.types.length || result.types.some(t => !['text', 'image', 'video', 'audio'].includes(t))) throw Error('请至少选择一种内容类型。');
  if (typeof result.shortcut !== 'string' || result.shortcut.length > 80 || !/^(?:(?:CommandOrControl|Command|Control|Ctrl|Alt|Option|Shift|Super)\+)+(?:[A-Z0-9]|Space|F\d{1,2})$/i.test(result.shortcut)) throw Error('快捷键需包含修饰键，例如 CommandOrControl+Shift+J。');
  if (!Number.isInteger(result.browserPort) || result.browserPort < 1024 || result.browserPort > 65535) throw Error('浏览器端口必须在 1024 到 65535 之间。');
  for (const key of ['browserExecutable', 'browserProfile', 'outputDirectory']) if (typeof result[key] !== 'string' || result[key] && (!path.isAbsolute(result[key]) || result[key].includes('\0'))) throw Error('请选择本机的绝对路径。');
  if (typeof result.proxy !== 'string') throw Error('代理地址无效。');
  if (result.proxy) { const u = new URL(result.proxy); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw Error('代理只支持不含账号密码的 HTTP 或 HTTPS 地址。'); }
  result.destination = destination(result.destination);
  if (!Array.isArray(result.favorites) || result.favorites.length > 30) throw Error('收藏位置最多 30 个。');
  result.favorites = result.favorites.map(destination); result.types = [...new Set(result.types)]; return result;
}
// Used both during inspection and on retries of documents saved by earlier clients.
function recoverTitle(document, nodes = document.nodes, resources = {}, analyses = {}) {
  const current = (document.title || '').trim();
  let host = '';
  try { host = new URL(document.url).hostname; } catch {}
  const placeholder = text => !text || text === host || /^https?:\/\/|^(?:X 帖子(?: · .*)?|抖音作品 \d+|未命名(?:资料|视频|文章)?|无标题|视频详情|加载中|untitled|video|source|original|视频)(?:\.(?:mp4|mov|webm|mkv))?$/iu.test(text);
  if (!placeholder(current)) return;
  const video = nodes.find(n => n.kind === 'video');
  const h1 = nodes.find(n => n.kind === 'heading' && n.level === 1 && !placeholder(n.text?.trim()));
  if (h1) return { title: h1.text.trim().slice(0, 300), titleSource: 'heading' };
  const usable = text => {
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.replace(/(?:https?:\/\/|(?:t\.co|pic\.x\.com)\/)\S+/gi, '')
        .replace(/^(?:视频时间(?:约)?\s*[\d.、–—~-]+\s*秒|关键帧\s*\d+|\[?\d{1,3}:\d{2}(?::\d{2})?\]?)\s*[：:]?\s*/u, '')
        .trim().replace(/\s+/g, ' ');
      if (placeholder(line) || line === document.author || /^@|^\d+\s*分钟阅读$|^读者添加了|^发布你的回复|^查看引用|^…更多$/u.test(line)) continue;
      const chars = [...line];
      return chars.length <= 100 ? line : chars.slice(0, 99).join('').trimEnd() + '…';
    }
  };
  const asset = video && resources[video.id]?.asset, analysis = video && analyses[video.id];
  const metadata = usable(asset?.title);
  if (metadata) return { title: metadata, titleSource: 'metadata' };
  const caption = usable(video?.caption);
  if (caption) return { title: caption, titleSource: 'caption' };
  const handle = /(^|\.)(x|twitter)\.com$/i.test(host) ? nodes.findIndex(n => /^@\w+$/.test(n.text?.trim())) : -1;
  for (const node of nodes.slice(handle + 1)) {
    if (/^读者添加了|^发布你的回复/.test(node.text)) break;
    if (!['paragraph', 'quote'].includes(node.kind)) continue;
    const title = usable(node.text);
    if (title) return { title, titleSource: 'text' };
  }
  for (const titleSource of ['ocr', 'transcript', 'vision']) {
    const title = usable(analysis?.[titleSource]?.text);
    if (title) return { title, titleSource };
  }
}
function normalizeDocument(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.nodes)) throw Error('没有获取到可识别的正文。');
  const sourceUrl = publicUrl(value.url), source = new URL(sourceUrl);
  const douyinId = /(?:^|\.)(?:douyin\.com|iesdouyin\.com)$/i.test(source.hostname) && /^\/(?:share\/|m\/)?video\/(\d+)\/?$/.exec(source.pathname)?.[1];
  let title = String(value.title || source.hostname).slice(0, 300), titleSource;
  if (douyinId) {
    const candidates = Array.isArray(value.douyinTitles) ? value.douyinTitles : [value.title];
    const workTitle = candidates.filter(candidate => typeof candidate === 'string').map(candidate => candidate.trim().replace(/\s*[-–|｜_]\s*抖音(?:精选)?\s*$/u, '').trim())
      .find(candidate => candidate && !/^(?:(?:[\w-]+\.)*(?:douyin|iesdouyin)\.com|抖音(?:短视频|精选)?|(?:在抖音)?记录美好生活\d*|加载中|视频详情)$/iu.test(candidate));
    titleSource = workTitle ? 'platform' : 'unavailable';
    title = workTitle?.slice(0, 300) || `抖音作品 ${douyinId}`;
  }
  const nodes = value.nodes.slice(0, 5000).filter(n => kinds.has(n.kind)).map((n, i) => {
    const node = { id: 'item-' + i + '-' + hash([n.kind, n.url || n.text, i].join('|')).slice(0, 12), kind: n.kind,
      text: String(n.text || ''), caption: String(n.caption || '') };
    if (n.url) { try { node.url = publicUrl(new URL(n.url, sourceUrl).href); } catch {} }
    if (n.poster) { try { node.poster = publicUrl(new URL(n.poster, sourceUrl).href); } catch {} }
    if (n.level) node.level = Math.min(3, Math.max(1, Number(n.level) || 1));
    if (n.kind === 'list' && n.ordered === true) node.ordered = true;
    if (Array.isArray(n.spans)) node.spans = n.spans.filter(s => s && typeof s.text === 'string').map(s => ({
      text: s.text, ...(s.href && /^https?:\/\//.test(s.href) ? { href: s.href } : {}),
      ...(s.bold === true ? { bold: true } : {}), ...(s.italic === true ? { italic: true } : {})
    }));
    if (n.duration > 0) node.duration = Number(n.duration);
    if (n.platform) node.platform = String(n.platform).slice(0, 40);
    if (typeof n.contentId === 'string' && /^[a-f\d]{64}$/.test(n.contentId)) node.contentId = n.contentId;
    if (n.direct === true) node.direct = true;
    if (n.expectedAudio === true) node.expectedAudio = true;
    return node;
  });
  const document = { title, ...(titleSource ? { titleSource } : {}), ...(value.sourceRevision === 'douyin-note-v1' ? { sourceRevision: value.sourceRevision } : {}), url: sourceUrl, author: String(value.author || '').slice(0, 200), nodes,
    warnings: [...new Set([...(Array.isArray(value.warnings) ? value.warnings.map(String) : []), ...(value.nodes.length > 5000 ? ['正文超过 5000 项，尚未完整获取。'] : [])])],
    requiresLogin: value.requiresLogin === true, incomplete: value.incomplete === true || value.nodes.length > 5000 };
  // Defer text-derived titles until selection, so an unchecked paragraph
  // cannot be published as the page title.
  return Object.assign(document, recoverTitle(document, nodes.filter(node => node.kind === 'heading')));
}
function selectedNodes(document, options, selectedIds) {
  if (selectedIds !== undefined && (!Array.isArray(selectedIds) || selectedIds.some(id => !document.nodes.some(n => n.id === id)))) throw Error('所选内容已变化，请重新检查预览。');
  const selected = selectedIds && new Set(selectedIds);
  return document.nodes.filter(node => options.types.includes(mediaKinds.has(node.kind) ? node.kind : 'text') && (!selected || selected.has(node.id)));
}
function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
  const delays = [10, 25, 50, 100];
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(temp, file); return; }
    catch (error) {
      if (!['EPERM', 'EBUSY'].includes(error.code) || attempt >= delays.length) throw error;
      // Windows readers/scanners can briefly deny replacement. Keep the old
      // checkpoint and retry the same atomic rename, never delete the target.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
    }
  }
}
function layoutNodes(nodes, layout) {
  if (layout !== 'media-at-end') return nodes;
  return [...nodes.filter(node => !['audio', 'video'].includes(node.kind)), ...nodes.filter(node => ['audio', 'video'].includes(node.kind))];
}
function recognitionResult(item, key) {
  if (key === 'ocr' && item?.frameVerification?.text) {
    const ocr = item.ocr || {};
    return { ...ocr, text: [ocr.text || item.vision?.ocrText, '【邻帧位置核对】\n' + item.frameVerification.text].filter(Boolean).join('\n\n') };
  }
  if (key === 'ocr' && !item?.ocr?.text && item?.vision?.ocrText) return { text: item.vision.ocrText, note: '由画面识别阶段补做，仅覆盖相应采样帧。' };
  if (key === 'vision' && item?.vision?.ocrText && item.vision.text === item.vision.ocrText) return null;
  return item?.[key];
}
function readPreferences(file) {
  if (!fs.existsSync(file)) return preferences();
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')), value = saved.settings || saved;
  // The old processing options did not expose a persistent OCR off switch.
  if ((saved.version === undefined || saved.version === 1) && value.denseOcr === false) delete value.denseOcr;
  if (saved.platform && saved.platform !== process.platform) { value.browserExecutable = ''; value.browserProfile = ''; value.outputDirectory = ''; }
  return preferences(value);
}
module.exports = { defaults, kinds, mediaKinds, reportDetail, hash, publicUrl, extractUrls, destination, preferences, readPreferences, normalizeDocument, recoverTitle, selectedNodes, atomicJson, layoutNodes, recognitionResult };
