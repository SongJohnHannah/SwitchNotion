const fs = require('node:fs');
const path = require('node:path');
const { NotionRouter } = require('../notion-routing.cjs');
const { uuid } = require('../native-context.cjs');
const { hash, destination, mediaKinds, recognitionResult, reportDetail, atomicJson } = require('./model.cjs');
const { verificationTitle } = require('./report-markdown.cjs');
const { recognitionForReading } = require('./ocr-text.cjs');
const { matchesBlockContent } = require('../notion-blocks.cjs');
const { canonical } = require('../notion-mutations.cjs');
const analysisKeys = ['transcript', 'ocr', 'vision'];
const sameAppend = (record, blocks, after) => (record.intended.after || undefined) === (after || undefined) &&
  JSON.stringify(canonical(record.request?.body?.children)) === JSON.stringify(canonical(blocks));
function analysisItemHashes(analyses) {
  return Object.fromEntries(Object.entries(analyses).flatMap(([id, item]) => analysisKeys.flatMap(key => {
    const result = recognitionResult(item, key);
    return result ? [[id + ':' + key, hash(JSON.stringify(result))]] : [];
  })));
}
const textSpans = (text, href, bold, italic) => {
  const result = []; const value = String(text || '');
  const annotations = bold || italic ? { ...(bold ? { bold: true } : {}), ...(italic ? { italic: true } : {}) } : null;
  for (let i = 0; i < value.length; i += 2000) result.push({ type: 'text', text: { content: value.slice(i, i + 2000), ...(href && href.length <= 2000 ? { link: { url: href } } : {}) }, ...(annotations ? { annotations } : {}) });
  return result;
};
// Native Notion normalizes these invisible word breaks in ordinary Chinese
// prose. Normalize before chunking, while leaving code and other Unicode intact.
const nativeParagraphText = value => String(value || '').replace(/([\u3400-\u9fff])\u200b+(?=[\u3400-\u9fff])/g, '$1');
const paragraph = text => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: textSpans(nativeParagraphText(text)) } });
function textBlocks(node) {
  if (node.kind === 'divider') return [{ object: 'block', type: 'divider', divider: {} }];
  const type = node.kind === 'heading' ? 'heading_' + (node.level || 2) : node.kind === 'quote' ? 'quote' :
    node.kind === 'list' ? (node.ordered ? 'numbered_list_item' : 'bulleted_list_item') : node.kind === 'code' ? 'code' : 'paragraph';
  const value = text => type === 'paragraph' ? nativeParagraphText(text) : text;
  const spans = node.spans?.length ? node.spans.flatMap(s => textSpans(value(s.text), s.href, s.bold, s.italic)) : textSpans(value(node.text));
  if (!spans.length) return [];
  const blocks = []; let group = [], bytes = 0;
  const flush = () => { if (group.length) blocks.push({ object: 'block', type, [type]: { rich_text: group, ...(type === 'code' ? { language: 'plain text' } : {}) } }); group = []; bytes = 0; };
  for (const span of spans) { const size = Buffer.byteLength(JSON.stringify(span)); if (group.length && (group.length >= 80 || bytes + size > 240000)) flush(); group.push(span); bytes += size; }
  flush();
  return blocks;
}
function reportListSpans(text, citations) {
  const prefix = text.match(/^\*\*([^*]+)\*\*/);
  const spans = prefix ? [{ text: prefix[1], bold: true }] : [];
  const body = prefix ? text.slice(prefix[0].length) : text;
  for (const part of citations ? body.split(/(\[S\d+\])/g) : [body]) {
    if (part) spans.push({ text: part, href: citations?.get(part) });
  }
  return spans;
}
const teachingSections = new Set(['逐镜复刻规格', '制作步骤', '关键效果跟做', '不足与改进']);
const videoGuides = new Set(['蒸馏原视频', '给 AI 的制作指令']);
const singleToggle = title => videoGuides.has(title) || teachingSections.has(title);

function productionChildren({ title, children }) {
  const guide = videoGuides.has(title);
  if (guide ? children.length <= 79 : !teachingSections.has(title)) return children;
  const result = [];
  let pending = [], size = 0;
  const flush = () => {
    if (pending.length) result.push(...textBlocks({ kind: guide ? 'paragraph' : 'list', spans: pending }));
    pending = []; size = 0;
  };
  const append = (value, bold) => {
    if (pending.length && pending.at(-1).bold === bold) pending.at(-1).text += value;
    else pending.push({ text: value, bold });
    size += value.length;
  };
  for (const child of children) {
    const list = child.type === 'bulleted_list_item';
    const spans = child[child.type].rich_text;
    const text = spans.map(span => span.text.content).join('');
    if (guide) {
      // Older guides put every OCR line and observation in its own bullet.
      // Preserve line breaks without turning each line into a Notion child.
      if (!list && child.type !== 'paragraph') { flush(); result.push(child); continue; }
      if (/^第[一二三四五六七八九十百\d]+步/u.test(text) || size + text.length > 1800 || pending.length + spans.length >= 79) flush();
    } else if (list && spans[0].annotations?.bold) {
      // A shot or step and its labelled fields belong to the same list item.
      flush();
    } else if (!pending.length || child.type !== 'paragraph' ||
      !/^(?:画面|用意推断|试做|验收|检查与纠偏|观察或机会|可能影响|改法|对照验证)：/u.test(text)) {
      flush(); result.push(child); continue;
    }
    if (pending.length) append('\n');
    for (const span of spans) append(span.text.content, span.annotations?.bold);
  }
  flush();
  return result;
}
function extractionBlocks(extraction) {
  if (!extraction?.text) return [];
  const blocks = textBlocks({ kind: 'heading', level: 1, text: 'AI 提取结果 · ' + extraction.name });
  if (extraction.note) blocks.push(paragraph(extraction.note));
  const citations = extraction.referencesInDetails ? new Map(extraction.sources?.map(({ id, url }) => [`[${id}]`, url])) : null;
  let code = false, detail;
  const flushDetail = () => {
    if (!detail) return;
    const content = productionChildren(detail);
    const groups = singleToggle(detail.title) ? [content] : batches(content, { maxBlocks: 79, maxBytes: 340000 });
    for (const [index, children] of (groups.length ? groups : [[]]).entries()) {
      const title = detail.title + (index ? `（续 ${index + 1}）` : '');
      blocks.push({ object: 'block', type: 'toggle', toggle: { rich_text: textSpans(title), ...(children.length ? { children } : {}) } });
    }
    detail = null;
  };
  for (const line of extraction.text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { code = !code; continue; }
    if (!line.trim()) continue;
    const heading = code ? null : line.match(/^(#{1,3})\s+(.+)/), bullet = code ? null : line.match(/^(?:[-*+] |\d+[.)] )(.+)/);
    if (heading) {
      flushDetail();
      const title = line.trimEnd().match(reportDetail)?.[1];
      if (title) { detail = { title, children: [] }; continue; }
      if (heading[1] === '###' && /^步骤\s*\d+\s*[｜|]\s*\S.{0,150}$/.test(heading[2].trim())) {
        detail = { title: heading[2].trim(), children: [] }; continue;
      }
    }
    const target = detail?.children || blocks;
    target.push(...textBlocks({ kind: code ? 'code' : heading ? 'heading' : bullet ? 'list' : line.startsWith('> ') ? 'quote' : 'paragraph', level: heading?.[1].length,
      text: heading?.[2] || bullet?.[1] || (!code && line.startsWith('> ') ? line.slice(2) : line),
      ...(bullet ? { spans: reportListSpans(bullet[1], detail?.title === verificationTitle ? citations : null) } : {}) }));
  }
  flushDetail();
  if (!extraction.referencesInDetails && extraction.sources?.length) {
    blocks.push(...textBlocks({ kind: 'heading', level: 2, text: '制作参考' }));
    for (const { id, title, url } of extraction.sources) blocks.push(...textBlocks({ kind: 'list', spans: [{ text: `[${id}] ${title}`, href: url }] }));
  }
  return blocks;
}
const isPlayable = node => node.kind === 'video' || node.kind === 'audio';
function collapsedBlocks(title, children) {
  const groups = batches(children, { maxBlocks: 79, maxBytes: 340000 });
  return (groups.length ? groups : [[]]).map((items, index) => ({ object: 'block', type: 'toggle', toggle: {
    rich_text: textSpans(title + (index ? `（续 ${index + 1}）` : '')), ...(items.length ? { children: items } : {})
  } }));
}
function renderDocument(document, nodes, resources, analyses = {}, warnings = [], extraction, layout) {
  const resultFirst = layout === 'result-first', result = [], anchors = {};
  const positions = {}, slots = {};
  const appendNode = (node, index) => {
    if (!resultFirst && isPlayable(node) && index > 0 && !nodes.slice(0, index).some(isPlayable)) result.push(...textBlocks({ kind: 'heading', level: 2, text: '原始音视频' }));
    positions[node.id] = result.length;
    if (!mediaKinds.has(node.kind)) { result.push(...textBlocks(node)); slots[node.id] = { start: positions[node.id], count: result.length - positions[node.id] }; return; }
    const resource = resources[node.id];
    if (resource?.referencePage) {
      result.push(...textBlocks({ kind: 'paragraph', spans: [{ text: '查看原收集页中的' + ({ image: '图片', video: '视频', audio: '音频' }[node.kind]) + (node.caption ? ' · ' + node.caption : ''), href: 'https://www.notion.so/' + resource.referencePage.id.replaceAll('-', '') }] }));
      slots[node.id] = { start: positions[node.id], count: result.length - positions[node.id], placeholder: false }; return;
    }
    if (resource?.error || !resource?.uploads?.length || resource.uploads.some(u => !u.uploaded)) {
      result.push(paragraph(`【${node.kind === 'image' ? '图片' : node.kind === 'video' ? '视频' : '音频'} ${index + 1} 处理未完成】${resource?.error || '尚未下载或上传'}${node.caption ? ' · ' + node.caption : ''}`)); slots[node.id] = { start: positions[node.id], count: 1, placeholder: true }; return;
    }
    for (const [part, upload] of resource.uploads.entries()) result.push({ object: 'block', type: node.kind,
      [node.kind]: { type: 'file_upload', file_upload: { id: upload.id }, caption: textSpans((node.caption || '') + (resource.uploads.length > 1 ? ` · ${part + 1}/${resource.uploads.length}` : '')) } });
    slots[node.id] = { start: positions[node.id], count: result.length - positions[node.id], placeholder: false };
  };
  if (resultFirst) nodes.forEach((node, index) => { if (isPlayable(node)) appendNode(node, index); });
  result.push(paragraph('来源：' + (document.sourceKind === 'local' ? '本地文件 · ' + document.sourceName : document.url)), ...(document.author ? [paragraph('作者：' + document.author)] : []));
  if (resultFirst) {
    anchors.extraction = result.length - 1;
    result.push(...extractionBlocks(extraction));
  }
  nodes.forEach((node, index) => { if (!resultFirst || !isPlayable(node)) appendNode(node, index); });
  if (warnings.length) result.push(...textBlocks({ kind: 'heading', text: '完整性说明', level: 2 }), ...warnings.flatMap(text => textBlocks({ kind: 'paragraph', text })));
  if (resultFirst) {
    if (nodes.some(node => mediaKinds.has(node.kind))) {
      anchors.analysis = result.length;
      const recognition = [], transcripts = [];
      for (const [key, title] of [['ocr', '关键帧文字'], ['vision', '画面识别'], ['transcript', '逐字稿']]) {
        const target = key === 'transcript' ? transcripts : recognition;
        const items = nodes.filter(node => recognitionResult(analyses[node.id], key));
        if (items.length && key !== 'transcript') target.push(...textBlocks({ kind: 'heading', text: title, level: 2 }));
        for (const node of items) {
          const { text, note } = recognitionForReading(recognitionResult(analyses[node.id], key), key);
          target.push(...textBlocks({ kind: 'heading', text: `素材 ${nodes.indexOf(node) + 1}${node.caption ? ' · ' + node.caption : ''}`, level: 3 }),
            ...textBlocks({ kind: 'paragraph', text: text || note || '没有识别结果。' }));
          if (text && note) target.push(paragraph(note));
        }
      }
      result.push(...collapsedBlocks('识别附录', recognition));
      if (transcripts.length) result.push(...collapsedBlocks('语音逐字稿', transcripts));
    }
    return { blocks: result, positions, slots, anchors };
  }
  const appendix = nodes.filter(node => analyses[node.id]?.transcript || analyses[node.id]?.ocr || analyses[node.id]?.vision || analyses[node.id]?.errors?.length);
  if (appendix.length) result.push({ object: 'block', type: 'divider', divider: {} }, ...textBlocks({ kind: 'heading', text: '逐字稿与识别结果', level: 1 }));
  for (const node of appendix) {
    const item = analyses[node.id]; result.push(...textBlocks({ kind: 'heading', text: `素材 ${nodes.indexOf(node) + 1}${node.caption ? ' · ' + node.caption : ''}`, level: 2 }));
    for (const [key, title] of [['transcript', '语音逐字稿'], ['ocr', '关键帧文字（mediaocr）'], ['vision', item.vision?.engine === 'local' ? '本地千问画面分析' : 'DeepSeek 画面分析']]) {
      const evidence = recognitionForReading(recognitionResult(item, key), key);
      if (!evidence) continue;
      const content = textBlocks({ kind: 'paragraph', text: evidence.text || evidence.note || '没有识别结果。' });
      if (evidence.text && evidence.note) content.push(paragraph(evidence.note));
      if (key === 'transcript') result.push(...collapsedBlocks(title, content));
      else result.push(...textBlocks({ kind: 'heading', text: title, level: 3 }), ...content);
    }
    for (const error of item.errors || []) result.push(paragraph('识别待完成：' + error));
  }
  if (extraction?.text) result.push({ object: 'block', type: 'divider', divider: {} }, ...extractionBlocks(extraction));
  return { blocks: result, positions, slots };
}
// Keep the complete logical block in the saved plan and its fingerprint. Only
// the transport payload omits large children, which are appended by parent ID.
function pageBlock(block) {
  if (!block.toggle?.children || !singleToggle(block.toggle.rich_text[0]?.text?.content)) return block;
  if (block.toggle.children.length <= 79 && Buffer.byteLength(JSON.stringify(block)) <= 340000) return block;
  const { children, ...toggle } = block.toggle;
  return { ...block, toggle };
}

async function readChildren(session, id) {
  const children = [];
  let cursor;
  do {
    const page = await session.execute('read_block_children', { block_id: id, ...(cursor ? { start_cursor: cursor } : {}) });
    children.push(...page.results);
    if (page.has_more && !page.next_cursor) throw Error('折叠内容读回不完整，未继续追加。');
    cursor = page.next_cursor;
  } while (cursor);
  return children;
}

function batches(blocks, { maxBlocks = 80, maxBytes = 350000 } = {}) {
  const result = []; let current = [], size = 0, count = 0;
  for (const block of blocks) { const bytes = Buffer.byteLength(JSON.stringify(block));
    const blockCount = 1 + (block[block.type]?.children?.length || 0);
    if (current.length && (count + blockCount > maxBlocks || size + bytes > maxBytes)) { result.push(current); current = []; size = 0; count = 0; }
    current.push(block); size += bytes; count += blockCount;
  }
  if (current.length) result.push(current); return result;
}
async function matchesWrittenBlock(session, current, expected, submitted) {
  const { children, ...content } = expected[expected.type];
  let same = matchesBlockContent(current, { ...expected, [expected.type]: content }, submitted);
  if (!same && expected.type === 'paragraph' && submitted?.type === 'paragraph') {
    const spans = content.rich_text || [], first = spans[0];
    const plain = first && spans.every(span => span.type === 'text' && span.text && !span.text.link && !span.annotations?.code && JSON.stringify(span.annotations || {}) === JSON.stringify(first.annotations || {}));
    if (plain) {
      const original = spans.map(span => span.text.content).join(''), normalized = nativeParagraphText(original);
      if (original !== normalized) {
        const candidate = { ...expected, paragraph: { ...content, rich_text: [{ ...first, text: { ...first.text, content: normalized } }] } };
        // Require both the initial server echo and the independent read to
        // agree. A later user edit cannot be mistaken for normalization.
        same = matchesBlockContent(submitted, candidate, submitted) && matchesBlockContent(current, candidate, submitted);
      }
    }
  }
  if (!same) return false;
  if (!children) return true;
  const actualChildren = await readChildren(session, current.id);
  return actualChildren.length === children.length && children.every((child, index) => {
    const actual = actualChildren[index];
    return actual.parent?.block_id === current.id && matchesBlockContent(actual, child);
  });
}
const mimeFor = file => ({ '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
  '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.aac': 'audio/aac', '.aif': 'audio/aiff', '.aiff': 'audio/aiff', '.flac': 'audio/flac' }[path.extname(file).toLowerCase()] || 'application/octet-stream');
class CollectionNotion {
  constructor({ root, router, fetchImpl = fetch, mediaUpload } = {}) { Object.assign(this, { root, router: router || new NotionRouter({ root, fetchImpl }), fetchImpl, mediaUpload }); }
  async workspaces(signal) { const { workspaces, unavailable } = await this.router.prepare(signal); return { workspaces: workspaces.map(w => ({ id: w.id, name: w.name, readOnly: w.cfg.readOnly })), unavailable }; }
  async workspace(workspaceId, signal) {
    const id = uuid(workspaceId);
    if (!id) throw Error('请选择有效的 Notion 工作区。');
    const { workspaces, unavailable = [] } = await this.router.prepare(signal, id);
    const workspace = workspaces.find(w => w.id === id);
    if (workspace) return workspace;
    const failure = unavailable.find(item => uuid(item.workspace_id) === id) || unavailable.find(item => !item.workspace_id);
    throw Error(failure?.error || '目标工作区未连接，请在 Switch Notion 配置中检查。');
  }
  async connect(target, signal, scope = 'collection-search') {
    const picked = destination(target);
    if (!picked) throw Error('请选择 Notion 保存位置。');
    const workspace = await this.workspace(picked.workspaceId, signal);
    if (workspace.cfg.readOnly) throw Error('目标工作区的连接已设为只读，请在 Switch Notion 配置中检查。');
    return { ...workspace, session: workspace.client.open({ operationScope: scope, signal, config: workspace.cfg }), target: picked, signal };
  }
  async search(workspaceId, query = '', cursors = {}, signal) {
    if (typeof query !== 'string' || query.length > 200) throw Error('搜索词过长。');
    const w = await this.workspace(workspaceId, signal);
    const session = w.client.open({ operationScope: 'collection-destination-search', signal, config: w.cfg });
    if (/^https?:\/\/(?:(?:www|app)\.)?notion\.(?:so|com|site)\//i.test(query) || /^[a-f\d-]{32,36}$/i.test(query)) {
      const { pageId } = require('../notion-tools.cjs'); const id = pageId(query);
      try { const page = await session.execute('read_page_info', { page_id: id });
        return { results: [{ workspaceId: w.id, workspaceName: w.name, kind: 'page', id, label: page.title || '未命名' }], cursors: {}, hasMore: false };
      } catch (error) { if (error.status !== 404 && error.status !== 400) throw error; }
      const db = await session.execute('read_database', { database_id: id });
      return { results: (db.data_sources || []).map(source => ({ workspaceId: w.id, workspaceName: w.name, kind: 'database', id,
        dataSourceId: source.data_source_id, label: source.title || db.title || '未命名' })), cursors: {}, hasMore: false };
    }
    const results = [], next = {};
    for (const kind of ['page', 'database']) {
      if (cursors[kind] === null) continue;
      const response = await session.execute(kind === 'page' ? 'search_pages' : 'search_databases', { query, ...(kind === 'page' ? { scope: 'title' } : {}), ...(cursors[kind] ? { start_cursor: cursors[kind] } : {}) });
      results.push(...response.results.map(item => ({ workspaceId: w.id, workspaceName: w.name, kind,
        id: kind === 'page' ? item.page_id : item.database_id || item.data_source_id, label: item.title || '未命名', ...(kind === 'database' ? { dataSourceId: item.data_source_id } : {}) })));
      next[kind] = response.has_more ? response.next_cursor : null;
    }
    return { results, cursors: next, hasMore: Object.values(next).some(Boolean) };
  }
  async findLibrary(c) {
    const ids = new Set();
    let cursor;
    do {
      const children = await c.session.execute('read_block_children', { block_id: c.target.id, ...(cursor ? { start_cursor: cursor } : {}) });
      for (const block of children.results) if (block.type === 'child_database' && block.child_database?.title === '资料收集') ids.add(block.id);
      if (ids.size > 1) throw Error('所选页面下有多个「资料收集」数据库，请直接选择要写入的数据库。');
      cursor = children.next_cursor;
    } while (cursor);
    const [id] = ids;
    if (!id) return null;
    const database = await c.session.execute('read_database', { database_id: id });
    if (database.data_source_ids?.length !== 1 || database.data_sources?.length !== 1) throw Error('「资料收集」的可用数据源不唯一，请直接选择要写入的数据源。');
    return { workspaceId: c.target.workspaceId, workspaceName: c.name, kind: 'database', id,
      dataSourceId: database.data_sources[0].data_source_id, label: database.title || '资料收集', url: database.url, existing: true };
  }
  async verifyTarget(target, signal, { checkUploadLimit = true, resolveLibrary = false } = {}) {
    const c = await this.connect(target, signal);
    if (target.kind === 'page') {
      await c.session.execute('read_page_info', { page_id: target.id });
      if (resolveLibrary) target = await this.findLibrary(c) || target;
    }
    else { const schema = await c.session.execute('read_database', target.dataSourceId ? { data_source_id: target.dataSourceId } : { database_id: target.id });
      if (!target.dataSourceId && schema.data_source_ids?.length !== 1) throw Error('此数据库包含多个数据源，请通过搜索结果选择具体的数据源。'); }
    const resolved = resolveLibrary ? { target: destination(target) } : undefined;
    if (!checkUploadLimit) return resolved;
    const me = await c.client.request(c.cfg, 'GET', 'users/me', null, signal);
    const limit = me.bot?.workspace_limits?.max_file_upload_size_in_bytes;
    return { ...resolved, limit: Number.isSafeInteger(limit) && limit > 0 ? limit : 5 * 1024 ** 2 };
  }
  async createLibrary(workspaceId, parentId, signal) {
    const c = await this.connect({ workspaceId, id: parentId, kind: 'page', label: '资料收集父页面' }, signal, 'collection-library:' + workspaceId + ':' + parentId);
    await c.session.execute('read_page_info', { page_id: parentId });
    const existing = await this.findLibrary(c);
    if (existing) return existing;
    const columns = [{ name: '标题', type: 'title' }, { name: '来源链接', type: 'url' },
      { name: '内容类型', type: 'multi_select', options: ['视频', '音频', '图片', '文章'] }, { name: '来源网站', type: 'rich_text' },
      { name: '收集时间', type: 'date' }, { name: '处理状态', type: 'select', options: ['已保存', '待补全'] }, { name: '标签', type: 'multi_select', options: [] }];
    const created = await c.session.execute('create_database', { parent_page_id: parentId, title: '资料收集', columns, is_inline: false });
    if (!created.verified || !created.data_source_id) throw Error('资料收集数据库创建结果尚未核验，请检查页面后继续。');
    return { workspaceId, workspaceName: c.name, kind: 'database', id: created.database_id, dataSourceId: created.data_source_id, label: '资料收集', url: created.url };
  }
  async createPage(job, save, signal) {
    const c = await this.connect(job.options.destination, signal, 'collection:' + job.id);
    if (job.page) {
      const info = await c.session.execute('read_page_info', { page_id: job.page.id });
      if (job.previousPlaceholderTitle) {
        if (info.title === job.previousPlaceholderTitle) {
          const result = await c.session.execute('update_page_info', { page_id: job.page.id, metadata_revision: info.metadata_revision, title: job.document.title });
          if (!result.verified) throw Error('原页面标题更新尚未核验，已保留任务进度。');
        }
        delete job.previousPlaceholderTitle;
        save();
      }
      return job.page;
    }
    const recovered = await this.recoverCreatedPage(c, job, save);
    if (recovered) return recovered;
    let result;
    if (c.target.kind === 'page') result = await c.session.execute('create_page', { parent_page_id: c.target.id, title: job.document.title });
    else {
      let schema = await c.session.execute('read_database', c.target.dataSourceId ? { data_source_id: c.target.dataSourceId } : { database_id: c.target.id });
      if (schema.data_sources) schema = schema.data_sources[0];
      const fields = schema.properties;
      const title = Array.isArray(fields) ? fields.find(p => p.type === 'title')?.name : Object.entries(fields || {}).find(([, p]) => p.type === 'title')?.[0];
      if (!title) throw Error('数据库未返回可写的标题字段。');
      const properties = { [title]: job.document.title };
      const set = (name, type, value) => { if (fields[name]?.type === type) properties[name] = value; };
      set('来源链接', 'url', job.document.url && job.document.url.length <= 2000 ? job.document.url : null);
      set('来源网站', 'rich_text', job.document.sourceKind === 'local' ? '本地文件' : new URL(job.document.url).hostname);
      set('收集时间', 'date', { start: new Date(Math.floor(Date.parse(job.createdAt || new Date().toISOString()) / 60000) * 60000).toISOString() });
      const types = [...new Set(nodesFor(job).map(node => ({ image: '图片', video: '视频', audio: '音频' }[node.kind] || '文章')))];
      if (fields['内容类型']?.type === 'multi_select' && types.every(t => fields['内容类型'].multi_select?.options?.some(o => o.name === t))) properties['内容类型'] = types;
      const state = job.document.incomplete || job.extraction?.error || Object.values(job.resources).some(r => r.error) || Object.values(job.analyses).some(a => a.errors?.length) ? '待补全' : '已保存';
      if (fields['处理状态']?.type === 'select' && fields['处理状态'].select?.options?.some(o => o.name === state)) { properties['处理状态'] = state; job.managedStatus = state; }
      result = await c.session.execute('create_database_entry', { data_source_id: schema.data_source_id || c.target.dataSourceId, properties });
    }
    if (!result.verified) throw Error('Notion 页面创建结果尚未核验，已停止后续写入。');
    job.page = { id: result.page_id, url: result.url }; save(); return job.page;
  }
  async recoverCreatedPage(c, job, save) {
    if (!this.root) return null;
    const directory = path.join(this.root, 'write-journal');
    if (!fs.existsSync(directory)) return null;
    const records = fs.readdirSync(directory).filter(name => /^content-[a-f\d]{64}\.json$/.test(name)).map(name => {
      try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); } catch { return null; }
    }).filter(record => record?.workspace_id === c.target.workspaceId && record.operation_scope === 'collection:' + job.id && ['create_page', 'create_database_entry'].includes(record.name));
    if (!records.length) return null;
    if (records.length !== 1) throw Error('此任务存在多个页面创建记录，需要先检查已有页面，未再次创建。');
    const record = records[0], id = record.response?.id || record.result?.page_id;
    if (!id) throw Error('此前页面创建结果未确定，未重复创建，请检查本地写入记录与目标数据库。');
    const page = await c.client.request(c.cfg, 'GET', 'pages/' + id, null, c.signal), expected = record.request?.body;
    const plain = spans => (spans || []).map(span => span.plain_text ?? span.text?.content ?? '').join('');
    const comparable = (property, name) => {
      const type = property.type || Object.keys(property).find(key => !['id', 'name'].includes(key)), value = property[type];
      if (['title', 'rich_text'].includes(type)) return plain(value);
      if (['select', 'status'].includes(type)) return value?.name ?? null;
      if (type === 'multi_select') return (value || []).map(option => option.name).sort();
      if (type === 'date' && value) {
        const instant = text => text && /(?:Z|[+-]\d{2}:\d{2})$/.test(text) && Number.isFinite(Date.parse(text)) ? (name === '收集时间' ? Math.floor(Date.parse(text) / 60000) : Date.parse(text)) : text;
        return { start: instant(value.start), end: instant(value.end) || null, time_zone: value.time_zone || null };
      }
      return value ?? null;
    };
    const parent = expected?.parent, parentId = parent?.page_id || parent?.data_source_id;
    const parentMatches = parentId && (page.parent?.page_id === parentId || page.parent?.data_source_id === parentId);
    const fieldsMatch = expected?.properties && Object.entries(expected.properties).every(([name, property]) => page.properties?.[name] && JSON.stringify(comparable(page.properties[name], name)) === JSON.stringify(comparable(property, name)));
    if (!parentMatches || !fieldsMatch || page.archived || page.in_trash) throw Error('已创建页面的读回内容与本次任务不一致，未重复创建或覆盖。');
    job.page = { id, url: page.url || 'https://www.notion.so/' + id.replaceAll('-', '') }; job.creationRecovered = true; save(); return job.page;
  }
  async upload(file, job, state, save, signal) {
    const c = await this.connect(job.options.destination, signal, 'collection:' + job.id);
    const mime = mimeFor(file.path);
    const request = async (method, endpoint, body) => {
      const form = body instanceof FormData;
      const send = form && this.mediaUpload && /^(?:image|video)\//.test(mime) ? this.mediaUpload : this.fetchImpl;
      const response = await send('https://api.notion.com/v1/' + endpoint, { method, signal, redirect: 'error',
        headers: { authorization: 'Bearer ' + c.cfg.key, 'Notion-Version': '2026-03-11', ...(!form && body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: form ? body : JSON.stringify(body) } : {}) }, this.fetchImpl);
      if (!response.ok) { await response.body?.cancel(); throw Error(`Notion 附件上传返回 HTTP ${response.status}，本地文件已保留。`); }
      return response.json();
    };
    if (state.id) {
      const current = await request('GET', 'file_uploads/' + state.id);
      if (current.status === 'uploaded') { state.uploaded = true; save(); return state; }
      if (current.status === 'expired' || current.status === 'failed') {
        state.replaces = [...new Set([...(state.replaces || []), state.id])];
        delete state.id; delete state.parts; state.uploaded = false; save();
      }
    }
    const bytes = fs.statSync(file.path).size, partSize = 10 * 1024 ** 2, multipart = bytes > 20 * 1024 ** 2;
    if (!state.id) {
      const created = await request('POST', 'file_uploads', { mode: multipart ? 'multi_part' : 'single_part', filename: path.basename(file.path), content_type: mime, ...(multipart ? { number_of_parts: Math.ceil(bytes / partSize) } : {}) });
      state.id = created.id; state.parts = []; state.uploaded = false; save();
    }
    const handle = fs.openSync(file.path, 'r');
    try {
      for (let offset = 0, part = 1; offset < bytes; offset += multipart ? partSize : bytes, part++) {
        if (state.parts?.includes(part)) continue;
        signal?.throwIfAborted(); const buffer = Buffer.alloc(Math.min(multipart ? partSize : bytes, bytes - offset)); fs.readSync(handle, buffer, 0, buffer.length, offset);
        const form = new FormData(); form.set('file', new Blob([buffer], { type: mime }), path.basename(file.path));
        if (multipart) form.set('part_number', String(part));
        await request('POST', 'file_uploads/' + state.id + '/send', form);
        state.parts ||= []; state.parts.push(part); save();
      }
      if (multipart) await request('POST', 'file_uploads/' + state.id + '/complete', {});
    } finally { fs.closeSync(handle); }
    const checked = await request('GET', 'file_uploads/' + state.id);
    if (checked.status !== 'uploaded') throw Error('Notion 附件尚未完成上传，请稍后重试。');
    state.uploaded = true; save(); return state;
  }
  async write(job, nodes, save, signal) {
    await this.createPage(job, save, signal);
    if (job.writeGroups) {
      if (job.writeFingerprint && hash(JSON.stringify(job.writeGroups.flat())) !== job.writeFingerprint) throw Error('本地写入计划与正文不一致，未继续追加。');
      // Resolve earlier submissions before renewing any upload IDs. An uncertain
      // append must never be replaced with a newly rendered body.
      for (let i = 0; i < job.writeGroups.length; i++) {
        if (job.written?.[i]) continue;
        const c = await this.connect(job.options.destination, signal, 'collection:' + job.id + ':batch:' + i);
        const recovered = await this.recoverBatch(c, job, i, job.writeGroups[i].map(pageBlock));
        if (recovered) { job.written ||= []; job.written[i] = recovered; save(); }
      }
    }
    const attached = new Set(job.writeGroups?.flatMap((group, i) => job.written?.[i] ? group.flatMap(block => block[block.type]?.file_upload?.id || []) : []) || []);
    const renewed = new Map();
    for (const node of nodes) {
      const resource = job.resources[node.id];
      if (resource?.error) continue;
      for (const [i, file] of (resource?.parts || []).entries()) {
        const state = resource.uploads?.[i];
        if (!state?.id || attached.has(state.id)) continue;
        const previous = state.id;
        // Extraction can take longer than an unattached Notion upload lives.
        await this.upload(file, job, state, save, signal);
        if (state.id !== previous) renewed.set(previous, state.id);
        for (const replaced of state.replaces || []) renewed.set(replaced, state.id);
      }
    }
    if (renewed.size && job.writeGroups) {
      job.writeGroups = job.writeGroups.map((group, i) => job.written?.[i] ? group : group.map(block => {
        const value = block[block.type], id = value?.type === 'file_upload' && renewed.get(value.file_upload?.id);
        return id ? { ...block, [block.type]: { ...value, file_upload: { id } } } : block;
      }));
      job.writeFingerprint = hash(JSON.stringify(job.writeGroups.flat())); save();
    }
    const plan = renderDocument(job.document, nodes, job.resources, job.analyses, job.warnings, job.extraction, job.layout);
    const fingerprint = hash(JSON.stringify(plan.blocks));
    if (job.sourceRefresh?.pending && job.sourceSlots) return this.replaceCorrectedSource(job, nodes, plan, save, signal);
    if (job.writeFingerprint && job.writeFingerprint !== fingerprint && job.sourceSlots) return this.repair(job, nodes, plan, save, signal);
    if (!job.writeGroups) {
      job.writeGroups = batches(plan.blocks); job.writeAnchors = plan.anchors;
      job.writeExtraction = job.extraction?.text ? hash(JSON.stringify(job.extraction)) : '';
    }
    const groups = job.writeGroups;
    job.writeFingerprint ||= fingerprint;
    if (hash(JSON.stringify(groups.flat())) !== job.writeFingerprint) throw Error('本地写入计划与正文不一致，未继续追加。');
    if (!job.writeSlots) {
      const sourceEnd = Math.max(0, ...Object.values(plan.slots).map(slot => slot.start + slot.count));
      if (job.writeFingerprint !== fingerprint && hash(JSON.stringify(groups.flat().slice(0, sourceEnd))) !== hash(JSON.stringify(plan.blocks.slice(0, sourceEnd)))) throw Error('上次正文尚未核验且素材发生变化，未自动重排。');
      job.writeSlots = structuredClone(plan.slots);
    }
    job.writeAnalyses ||= job.writeFingerprint === fingerprint ? structuredClone(job.analyses) : {}; job.written ||= []; save();
    for (let i = 0; i < groups.length; i++) {
      if (job.written[i]) continue;
      job.message = `正在保存并核验正文：第 ${i + 1} / ${groups.length} 批`; save();
      const c = await this.connect(job.options.destination, signal, 'collection:' + job.id + ':batch:' + i);
      const payload = groups[i].map(pageBlock);
      const recovered = await this.recoverBatch(c, job, i, payload);
      if (recovered) { job.written[i] = recovered; save(); continue; }
      const response = await c.session.execute('append_blocks', { block_id: job.page.id, blocks: payload });
      if (!response.verified) throw Error('Notion 内容写入尚未核验，已停止自动追加。');
      job.written[i] = response.created_block_ids; save();
    }
    await this.writeToggleChildren(job, groups, job.written, signal);
    // Verify the remote order, including every uploaded media block.
    const c = await this.connect(job.options.destination, signal, 'collection:' + job.id);
    const actual = []; let cursor;
    do { const response = await c.session.execute('read_block_children', { block_id: job.page.id, ...(cursor ? { start_cursor: cursor } : {}) }); actual.push(...response.results.map(b => b.id)); cursor = response.next_cursor; } while (cursor);
    const expected = job.written.flat();
    let last = -1; for (const id of expected) { const index = actual.indexOf(id); if (index <= last) throw Error('Notion 内容顺序核验失败，已保留页面供检查。'); last = index; }
    const original = groups.flat();
    job.sourceSlots ||= Object.fromEntries(Object.entries(job.writeSlots).map(([id, slot]) => [id, { ...slot, ids: expected.slice(slot.start, slot.start + slot.count), original: original.slice(slot.start, slot.start + slot.count) }]));
    job.savedAnalysis ||= hash(JSON.stringify(job.writeAnalyses));
    job.savedExtraction ??= job.writeExtraction ?? (job.extraction?.text ? hash(JSON.stringify(job.extraction)) : '');
    job.savedAnalysisItems ||= analysisItemHashes(job.writeAnalyses);
    save();
    if (job.writeFingerprint !== fingerprint) return this.repair(job, nodes, plan, save, signal);
    return job.page;
  }
  async writeToggleChildren(job, groups, written, signal) {
    for (const [i, group] of groups.entries()) for (const [j, block] of group.entries()) {
      const header = pageBlock(block);
      if (header === block) continue;
      const id = written[i]?.[j];
      if (!id) throw Error('缺少制作教学折叠项的回执，未继续追加。');
      const { session } = await this.connect(job.options.destination, signal, 'collection:' + job.id);
      const { block: current } = await session.execute('read_block', { block_id: id });
      if (![current.parent?.block_id, current.parent?.page_id].includes(job.page.id) || !matchesBlockContent(current, header))
        throw Error('制作教学折叠项已移动或修改，未继续追加。');
      const expected = block.toggle.children;
      const existing = await readChildren(session, id);
      if (existing.length > expected.length || existing.some((child, at) =>
        child.parent?.block_id !== id || !matchesBlockContent(child, expected[at])))
        throw Error('制作教学折叠项的内容或顺序已变化，未继续追加。');
      if (existing.length === expected.length) continue;
      let offset = 0;
      for (const part of batches(expected)) {
        const start = offset;
        offset += part.length;
        if (offset <= existing.length) continue;
        if (start < existing.length) throw Error('上次折叠内容未整批核验，未继续追加。');
        // Separate scopes disambiguate identical adjacent batches after a retry.
        const nested = { id: job.id + ':toggle:' + id + ':' + start, page: { id }, options: job.options };
        const connection = await this.connect(job.options.destination, signal, 'collection:' + nested.id);
        const result = await this.appendRecoverably(connection, nested, part);
        if (!result.verified) throw Error('制作教学折叠内容尚未核验，未继续追加。');
      }
      if (!await matchesWrittenBlock(session, current, block))
        throw Error('制作教学折叠内容读回核验失败，未继续追加。');
    }
  }
  appendRecords(job) {
    const directory = this.root && path.join(this.root, 'write-journal');
    return directory && fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => /^content-[a-f\d]{64}\.json$/.test(name)).flatMap(name => {
      try {
        const file = path.join(directory, name), record = JSON.parse(fs.readFileSync(file, 'utf8'));
        return record.workspace_id === job.options.destination.workspaceId && record.operation_scope === 'collection:' + job.id && record.name === 'append_blocks' && record.intended?.block_id === job.page.id &&
          !(record.status === 'rejected' && ['rejected', 'not_submitted'].includes(record.error?.write_outcome)) ? [{ file, record }] : [];
      } catch { return []; }
    }) : [];
  }
  async appendRecoverably(c, job, blocks, after) {
    const records = this.appendRecords(job);
    const matching = records.filter(({ record }) => sameAppend(record, blocks, after));
    if (!matching.length) {
      if (records.some(({ record }) => record.status !== 'verified')) throw Error('此前补全写入结果尚不确定，未追加不同版本。');
      return c.session.execute('append_blocks', { block_id: job.page.id, blocks, ...(after ? { after } : {}) });
    }
    if (matching.length !== 1) throw Error('补全写入回执存在歧义，未重复追加。');
    const { file, record } = matching[0], echoed = record.response?.results;
    const ids = record.result?.created_block_ids || (!after && echoed?.length === blocks.length ? echoed.map(block => block.id) : null);
    if (!Array.isArray(echoed) || !Array.isArray(ids) || ids.length !== blocks.length || new Set(ids).size !== blocks.length || ids.some(id => echoed.filter(block => block.id === id).length !== 1)) throw Error('补全写入回执不完整，未重复追加。');
    const actual = []; let cursor;
    do { const result = await c.session.execute('read_block_children', { block_id: job.page.id, ...(cursor ? { start_cursor: cursor } : {}) }); actual.push(...result.results); cursor = result.next_cursor; } while (cursor);
    let previous = after ? actual.findIndex(block => block.id === after) : actual.findIndex(block => block.id === ids[0]) - 1;
    if (after && previous < 0) throw Error('补全写入的位置已变化，未重复追加。');
    for (let i = 0; i < ids.length; i++) {
      const at = actual.findIndex(block => block.id === ids[i]), current = actual[at], submitted = echoed.find(block => block.id === ids[i]);
      if (at < 0 || at !== previous + 1 || ![current.parent?.block_id, current.parent?.page_id].includes(job.page.id) || !await matchesWrittenBlock(c.session, current, blocks[i], submitted)) throw Error('补全写入的正文、引用或顺序核验不一致，未重复追加。');
      previous = at;
    }
    const result = { ...record.result, verified: true, created_block_ids: ids, results: ids.map(id => actual.find(block => block.id === id)), recovered: true, note: '此前新增块已按原始回执独立读回核验，已复用原写入。' };
    record.status = 'verified'; record.result = result; record.recoveredAt = new Date().toISOString(); atomicJson(file, record);
    return result;
  }
  async recoverBatch(c, job, index, blocks) {
    if (!this.root) return null;
    const directory = path.join(this.root, 'write-journal'); if (!fs.existsSync(directory)) return null;
    const records = fs.readdirSync(directory).filter(name => /^content-[a-f\d]{64}\.json$/.test(name)).map(name => { try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); } catch { return null; } })
      .filter(record => record?.workspace_id === job.options.destination.workspaceId && record.operation_scope === 'collection:' + job.id + ':batch:' + index && record.name === 'append_blocks')
      .filter(record => !(record.status === 'rejected' && ['rejected', 'not_submitted'].includes(record.error?.write_outcome)));
    if (!records.length) return null;
    if (records.length !== 1 || JSON.stringify(canonical(records[0].request?.body?.children)) !== JSON.stringify(canonical(blocks))) throw Error('此前正文写入计划存在差异，未重复追加。');
    const submitted = records[0].response?.results;
    if (!Array.isArray(submitted) || submitted.length !== blocks.length || new Set(submitted.map(block => block.id)).size !== blocks.length) throw Error('此前正文写入结果不确定，未重复追加，请检查已有页面。');
    const actual = []; let cursor;
    do { const response = await c.session.execute('read_block_children', { block_id: job.page.id, ...(cursor ? { start_cursor: cursor } : {}) }); actual.push(...response.results); cursor = response.next_cursor; } while (cursor);
    let position = -1;
    for (let i = 0; i < submitted.length; i++) {
      const at = actual.findIndex(block => block.id === submitted[i].id), current = actual[at];
      if (at <= position || ![current?.parent?.block_id, current?.parent?.page_id].includes(job.page.id) || !await matchesWrittenBlock(c.session, current, blocks[i], submitted[i])) throw Error('此前已写正文与读回内容或顺序不一致，未重复追加。');
      position = at;
    }
    job.recoveredBatches ||= []; if (!job.recoveredBatches.includes(index)) job.recoveredBatches.push(index);
    return submitted.map(block => block.id);
  }
  async replaceCorrectedSource(job, nodes, plan, save, signal) {
    const state = job.sourceRefresh, fingerprint = hash(JSON.stringify(plan.blocks));
    if (!state.fingerprint) {
      state.fingerprint = fingerprint; state.groups = batches(plan.blocks); state.written = [];
      state.previousGroups = structuredClone(job.writeGroups); state.previousWritten = structuredClone(job.written); save();
    }
    if (state.fingerprint !== fingerprint) throw Error('更正后的正文在写入期间发生变化，已保留进度，未重复写入。');
    const previous = state.previousGroups.flat(), ids = state.previousWritten.flat();
    if (previous.length !== ids.length || new Set(ids).size !== ids.length) throw Error('旧来源的写入回执不完整，已保留页面，未自动替换。');
    const echo = new Map(), directory = this.root && path.join(this.root, 'write-journal');
    if (directory && fs.existsSync(directory)) for (const name of fs.readdirSync(directory).filter(name => /^content-[a-f\d]{64}\.json$/.test(name))) {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
        if (record.workspace_id === job.options.destination?.workspaceId && record.operation_scope?.startsWith('collection:' + job.id))
          for (const block of record.response?.results || []) if (ids.includes(block.id)) echo.set(block.id, block);
      } catch {}
    }
    const c = await this.connect(job.options.destination, signal, 'collection:' + job.id + ':source-check');
    const check = async index => {
      signal?.throwIfAborted();
      const current = await c.session.execute('read_block', { block_id: ids[index] });
      if (!current.block.in_trash && !current.block.archived &&
          (![current.block.parent?.block_id, current.block.parent?.page_id].includes(job.page.id) || !await matchesWrittenBlock(c.session, current.block, previous[index], echo.get(ids[index]))))
        throw Error('旧来源内容已被手动修改或移动，已保留修改，未自动替换。');
      return current;
    };
    // Establish ownership before appending anything. Read again immediately
    // before each revision-checked trash operation to protect concurrent edits.
    const checked = [];
    for (let i = 0; i < ids.length; i++) checked.push(await check(i));
    const existing = []; let existingCursor;
    do { const response = await c.session.execute('read_block_children', { block_id: job.page.id, ...(existingCursor ? { start_cursor: existingCursor } : {}) }); existing.push(...response.results.map(block => block.id)); existingCursor = response.next_cursor; } while (existingCursor);
    let previousPosition = -1;
    for (let i = 0; i < ids.length; i++) {
      if (checked[i].block.in_trash || checked[i].block.archived) continue;
      const at = existing.indexOf(ids[i]);
      if (at <= previousPosition) throw Error('旧来源顺序已被手动调整，已保留修改，未自动替换。');
      previousPosition = at;
    }
    const replay = { ...job, id: job.id + ':source-refresh:' + state.version, recoveredBatches: state.recoveredBatches || [] };
    for (let i = 0; i < state.groups.length; i++) {
      if (state.written[i]) continue;
      job.message = `正在更正原页面的图文资料：第 ${i + 1}/${state.groups.length} 批`; save();
      const connection = await this.connect(job.options.destination, signal, 'collection:' + replay.id + ':batch:' + i);
      const payload = state.groups[i].map(pageBlock);
      const recovered = await this.recoverBatch(connection, replay, i, payload);
      if (recovered) state.written[i] = recovered;
      else {
        const after = i ? state.written[i - 1].at(-1) : ids.filter((_id, at) => !checked[at].block.in_trash && !checked[at].block.archived).at(-1);
        const response = await connection.session.execute('append_blocks', { block_id: job.page.id, blocks: payload, ...(after ? { after } : {}) });
        if (!response.verified) throw Error('更正后的图文写入尚未核验，已保留回执，未重复追加。');
        state.written[i] = response.created_block_ids;
      }
      state.recoveredBatches = replay.recoveredBatches; save();
    }
    await this.writeToggleChildren(replay, state.groups, state.written, signal);
    for (let i = 0; i < ids.length; i++) {
      const current = await check(i);
      if (current.block.in_trash || current.block.archived) continue;
      const response = await c.session.execute('trash_block', { block_id: ids[i], block_revision: current.block_revision });
      if (!response.verified) throw Error('旧来源内容的替换尚未核验，已保留更正进度。');
    }
    const actual = []; let cursor;
    do { const response = await c.session.execute('read_block_children', { block_id: job.page.id, ...(cursor ? { start_cursor: cursor } : {}) }); actual.push(...response.results.map(block => block.id)); cursor = response.next_cursor; } while (cursor);
    const written = state.written.flat(); let position = -1;
    for (const id of written) { const at = actual.indexOf(id); if (at <= position) throw Error('更正后的图文顺序尚未核验，已保留页面与进度。'); position = at; }
    job.writeGroups = state.groups; job.written = state.written; job.writeFingerprint = fingerprint;
    job.writeSlots = structuredClone(plan.slots); job.writeAnchors = plan.anchors;
    job.sourceSlots = Object.fromEntries(Object.entries(plan.slots).map(([id, slot]) => [id, { ...slot, ids: written.slice(slot.start, slot.start + slot.count), original: plan.blocks.slice(slot.start, slot.start + slot.count) }]));
    job.writeAnalyses = structuredClone(job.analyses); job.savedAnalysis = hash(JSON.stringify(job.analyses)); job.savedAnalysisItems = analysisItemHashes(job.analyses);
    job.writeExtraction = job.savedExtraction = job.extraction?.text ? hash(JSON.stringify(job.extraction)) : '';
    delete job.analysisBatches; delete job.analysisFormats; delete job.extractionBatches;
    state.pending = false; state.completedAt = new Date().toISOString(); save();
    return this.repair(job, nodes, plan, save, signal);
  }
  async repair(job, nodes, plan, save, signal) {
    if (!job.sourceSlots) throw Error('上次写入尚未完成核验，不能自动重排内容，请检查已有页面。');
    const c = await this.connect(job.options.destination, signal, 'collection:' + job.id);
    const originalIds = job.written?.flat() || [];
    const analysisAnchor = originalIds[job.writeAnchors?.analysis], extractionAnchor = originalIds[job.writeAnchors?.extraction];
    const plain = block => (block?.[block.type]?.rich_text || []).map(t => t.plain_text ?? t.text?.content ?? '').join('');
    for (const node of nodes) {
      const old = job.sourceSlots[node.id], next = plan.slots[node.id];
      const changedMedia = old && !old.placeholder && mediaKinds.has(node.kind) && next && !next.placeholder && hash(JSON.stringify(old.original)) !== hash(JSON.stringify(plan.blocks.slice(next.start, next.start + next.count)));
      if ((!old?.placeholder && !changedMedia) || !next || next.placeholder) continue;
      if (changedMedia && old.ids.length !== 1) throw Error('已有分段媒体需要人工确认后替换，未覆盖原内容。');
      const originalId = old.ids[0], current = await c.session.execute('read_block', { block_id: originalId });
      const alreadyRemoved = current.block.in_trash || current.block.archived;
      let echo = old.echo;
      if (changedMedia && !echo && this.root) {
        const directory = path.join(this.root, 'write-journal');
        if (fs.existsSync(directory)) for (const name of fs.readdirSync(directory).filter(name => /^content-[a-f\d]{64}\.json$/.test(name))) {
          try { const record = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); if (record.workspace_id === job.options.destination.workspaceId && record.operation_scope?.startsWith('collection:' + job.id)) { echo = record.response?.results?.find(block => block.id === originalId); if (echo) break; } } catch {}
        }
      }
      const unchanged = block => changedMedia ? matchesBlockContent(block, old.original[0], echo) : plain(block) === plain(old.original[0]);
      if (!alreadyRemoved && !unchanged(current.block)) throw Error('待补全位置已被手动修改，已保留修改，未自动替换。');
      if (changedMedia && old.replacement?.ids && old.ids[0] === old.replacement.ids[0]) delete old.replacement;
      old.replacement ||= {};
      if (!old.replacement.ids) {
        if (alreadyRemoved) throw Error('待补全位置已移除，未在其他位置重复插入。');
        const blocks = plan.blocks.slice(next.start, next.start + next.count);
        const response = await this.appendRecoverably(c, job, blocks, originalId);
        if (!response.verified) throw Error('补全素材的插入结果尚未核验。');
        old.replacement.ids = response.created_block_ids; old.replacement.echo = response.results?.[0]; save();
      }
      if (!alreadyRemoved) {
        const latest = await c.session.execute('read_block', { block_id: originalId });
        if (!unchanged(latest.block)) throw Error('待补全占位内容发生变化，请检查后继续。');
        const response = await c.session.execute('trash_block', { block_id: originalId, block_revision: latest.block_revision });
        if (!response.verified) throw Error('补全素材已插入，占位内容移除尚未核验。');
      }
      old.ids = old.replacement.ids; old.echo = old.replacement.echo; old.placeholder = false; old.original = plan.blocks.slice(next.start, next.start + next.count); save();
    }
    const analysisFingerprint = hash(JSON.stringify(job.analyses));
    if (job.savedAnalysis !== analysisFingerprint) {
      const audioNodes = nodes.filter(node => ['video', 'audio'].includes(node.kind));
      if (!job.correctedAudioNote && audioNodes.length === 1 && job.writeAnalyses?.[audioNodes[0].id]?.transcript?.note === '此媒体没有音轨。' && job.analyses[audioNodes[0].id]?.transcript?.text) {
        const index = job.writeGroups?.flat().findIndex(block => plain(block) === '此媒体没有音轨。');
        const id = index >= 0 ? job.written?.flat()[index] : null;
        if (id) {
          const current = await c.session.execute('read_block', { block_id: id });
          if (plain(current.block) === '此媒体没有音轨。') {
            const response = await c.session.execute('update_block', { block_id: id, block_revision: current.block_revision, block: paragraph('音轨已补齐，完整逐字稿见下方补全结果。') });
            if (!response.verified) throw Error('音轨说明更新尚未核验。');
          }
        }
        job.correctedAudioNote = true; save();
      }
      const supplementary = [], transcripts = [];
      for (const node of nodes) { const item = job.analyses[node.id]; if (!item) continue;
        for (const [key, title] of [['transcript', '逐字稿'], ['ocr', '关键帧文字'], ['vision', item.vision?.engine === 'local' ? '本地千问识别' : 'DeepSeek 识别']]) {
          const evidence = recognitionResult(item, key);
          if (!(evidence?.text || evidence?.note) || job.savedAnalysisItems?.[node.id + ':' + key] === hash(JSON.stringify(evidence))) continue;
          const target = analysisAnchor && key === 'transcript' ? transcripts : supplementary;
          target.push({ key, title, evidence, number: nodes.indexOf(node) + 1 });
        }
      }
      job.analysisBatches ||= {};
      job.analysisFormats ||= {};
      for (const [key, items, anchor] of [[analysisFingerprint, supplementary, analysisAnchor], [analysisFingerprint + ':transcript', transcripts]]) {
        if (!items.length) continue;
        const title = analysisAnchor ? '补全的识别结果（此前未完成项以本次记录为准）' : '补全的逐字稿与识别结果（此前未完成项以本次记录为准）';
        const done = job.analysisBatches[key] ||= [];
        const makeGroups = saved => {
          const format = saved.layout ?? saved;
          const foldTranscript = format === 'transcript-toggle' || format === 'inline-transcripts';
          const content = [paragraph(title), ...items.flatMap(({ key, title, evidence, number }) => {
            if (saved.compactOcr) evidence = recognitionForReading(evidence, key);
            const body = textBlocks({ kind: 'paragraph', text: evidence.text || evidence.note });
            if ((key === 'ocr' || foldTranscript && key === 'transcript') && evidence.text && evidence.note) body.push(paragraph(evidence.note));
            if (format === 'inline-transcripts' && key === 'transcript') return collapsedBlocks(`语音逐字稿 · 素材 ${number}`, body);
            return [...textBlocks({ kind: 'heading', level: 3, text: `素材 ${number} · ${title}` }), ...body];
          })];
          if (format === 'transcript-toggle') return batches(collapsedBlocks('语音逐字稿（补全）', content));
          return batches(format === true ? collapsedBlocks('识别附录（补全）', content) : content);
        };
        if (job.analysisFormats[key] == null) {
          const legacy = !!anchor && !done.some(Boolean);
          let format = legacy;
          const transcript = !anchor && items.some(item => item.key === 'transcript');
          const compactOcr = items.some(item => item.key === 'ocr');
          // Resume a prior append with its original bytes, including the old OCR labels.
          if (!done.some(Boolean) && (transcript || compactOcr)) {
            const [previous] = makeGroups(legacy);
            if (!this.appendRecords(job).some(({ record }) => sameAppend(record, previous, anchor))) {
              if (transcript) format = items === transcripts ? 'transcript-toggle' : 'inline-transcripts';
              if (compactOcr) format = { layout: format, compactOcr };
            }
          }
          job.analysisFormats[key] = format;
          save();
        }
        const groups = makeGroups(job.analysisFormats[key]);
        for (let i = 0; i < groups.length; i++) if (!done[i]) {
          const after = anchor && (done[i - 1]?.at(-1) || anchor);
          const response = await this.appendRecoverably(c, job, groups[i], after);
          if (!response.verified) throw Error('补全的识别结果尚未核验。'); done[i] = response.created_block_ids; save();
        }
      }
      job.savedAnalysis = analysisFingerprint;
      job.savedAnalysisItems = analysisItemHashes(job.analyses); save();
    }
    if (job.extraction?.text && job.savedExtraction !== hash(JSON.stringify(job.extraction))) {
      const fingerprint = hash(JSON.stringify(job.extraction));
      job.extractionBatches ||= {}; const done = job.extractionBatches[fingerprint] ||= [];
      const groups = batches(extractionBlocks(job.extraction));
      for (const [i, group] of groups.entries()) if (!done[i]) {
        const after = extractionAnchor && (done[i - 1]?.at(-1) || extractionAnchor);
        const response = await this.appendRecoverably(c, job, group.map(pageBlock), after);
        if (!response.verified) throw Error('内容提取写入尚未核验。'); done[i] = response.created_block_ids; save();
      }
      await this.writeToggleChildren(job, groups, done, signal);
      job.savedExtraction = fingerprint; save();
    }
    // A retry appends at the original anchor. Resolve only our own unchanged
    // warning in the integrity notes, never a similarly worded source paragraph.
    const original = job.writeGroups?.flat() || [];
    const end = job.writeAnchors?.analysis ?? original.length;
    const heading = original.findLastIndex((b, i) => i < end && b.type === 'heading_2' && plain(b) === '完整性说明');
    const resolveWarning = async (at, text) => {
      const id = originalIds[at];
      if (!id || heading < 0 || at <= heading || at >= end || original[at]?.type !== 'paragraph' ||
          Object.values(job.sourceSlots).some(slot => slot.ids?.includes(id))) return false;
      const current = await c.session.execute('read_block', { block_id: id });
      if (current.block.parent?.page_id === job.page.id && matchesBlockContent(current.block, original[at]) &&
          (!current.block.paragraph.color || current.block.paragraph.color === 'default')) {
        const result = await c.session.execute('update_block', { block_id: id, block_revision: current.block_revision, block: paragraph(text) });
        if (!result.verified) throw Error('内容已补全，原提示更新尚未核验。');
      }
      return true;
    };
    if (analysisAnchor && heading >= 0) for (const [index, node] of nodes.entries()) {
      const errors = job.writeAnalyses?.[node.id]?.errors, analysis = job.analyses[node.id];
      if (node.kind !== 'video' || !errors?.some(error => /^(媒体处理超时|画面文字精扫)/.test(error)) ||
          !analysis?.ocr?.dense || analysis.errors?.length || job.resources[node.id]?.error) continue;
      const warning = `素材 ${index + 1} 处理未完成：${errors.join('；')}`;
      const at = original.findLastIndex((b, i) => i < end && i > heading && plain(b) === warning);
      if (at < 0 || job.resolvedOcrWarnings?.includes(originalIds[at])) continue;
      if (await resolveWarning(at, `素材 ${index + 1} 的画面文字精扫已补全。`)) {
        (job.resolvedOcrWarnings ||= []).push(originalIds[at]); save();
      }
    }
    if (job.extraction?.text && job.savedExtraction && !job.extractionWarningResolved) {
      if (plain(original[end - 1]).startsWith('内容提取待完成：') && await resolveWarning(end - 1, '内容提取已补全，原文和素材已保留。')) {
        job.extractionWarningResolved = true; save();
      }
    }
    const ids = []; let cursor;
    do { const response = await c.session.execute('read_block_children', { block_id: job.page.id, ...(cursor ? { start_cursor: cursor } : {}) }); ids.push(...response.results.filter(b => !b.in_trash && !b.archived).map(b => b.id)); cursor = response.next_cursor; } while (cursor);
    let position = -1;
    const ordered = nodes.slice().sort((a, b) => plan.slots[a.id].start - plan.slots[b.id].start);
    for (const node of ordered) for (const id of job.sourceSlots[node.id]?.ids || []) { const next = ids.indexOf(id); if (next <= position) throw Error('补全后的原文顺序尚未核验，请检查页面。'); position = next; }
    if (job.managedStatus === '待补全' && !job.document.incomplete && !job.extraction?.error && !Object.values(job.resources).some(r => r.error) && !Object.values(job.analyses).some(a => a.errors?.length)) {
      const entry = await c.session.execute('read_database_entry', { page_id: job.page.id });
      if (entry.properties?.['处理状态'] === '待补全') {
        const response = await c.session.execute('update_database_entry', { page_id: job.page.id, property_revision: entry.property_revision, properties: { '处理状态': '已保存' } });
        if (!response.verified) throw Error('内容已补全，数据库状态更新尚未核验。');
      }
      job.managedStatus = '已保存'; save();
    }
    return job.page;
  }
}
function nodesFor(job) { const { selectedNodes } = require('./model.cjs'); return selectedNodes(job.document, job.options, job.selectedIds); }
module.exports = { CollectionNotion, textSpans, textBlocks, renderDocument, batches, mimeFor, extractionBlocks };
