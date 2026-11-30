const { parse } = require('../vendor/parse5/dist/cjs/index.js');

const ignored = new Set(['script', 'style', 'template', 'noscript', 'svg', 'nav', 'header', 'footer', 'button', 'form']);
const attr = (node, name) => node.attrs?.find(item => item.name === name)?.value;
const hidden = node => attr(node, 'hidden') !== undefined || attr(node, 'aria-hidden') === 'true';
function* walk(root, allowed) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!allowed(node)) continue;
    yield node;
    for (let i = (node.childNodes?.length || 0) - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
}
const visible = node => !ignored.has(node.tagName) && !hidden(node);

// Same identity and streaming-slot checks as MediaKit's X article reader.
// The HTML is parsed as data. The response's scripts are never evaluated.
function extractPublicXArticle(body, contentType, url) {
  const source = new URL(url);
  const match = /^\/(\w+)\/(?:status|article)\/(\d+)\/?$/i.exec(source.pathname);
  if (!match || !/(^|\.)(?:x|twitter)\.com$/i.test(source.hostname) || !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType)) return null;
  const html = new TextDecoder('utf-8', { fatal: true }).decode(body);
  const document = parse(html);
  const prefix = `/${match[1].toLowerCase()}/article/${match[2]}/media/`;
  function resolve(href) {
    if (!href) return;
    try { const target = new URL(href, source); if (/^https?:$/.test(target.protocol) && !target.username && !target.password) return target; } catch {}
  }
  const isAttachment = node => {
    if (node.tagName !== 'a') return false;
    const target = resolve(attr(node, 'href'));
    return target && /(^|\.)(?:x|twitter)\.com$/i.test(target.hostname) && target.pathname.toLowerCase().startsWith(prefix);
  };
  const templates = new Set(), headings = [];
  for (const node of walk(document, node => !['script', 'style'].includes(node.tagName))) {
    if (node.tagName === 'template') templates.add(attr(node, 'id'));
    if (node.tagName === 'h1') headings.push(node);
  }
  let heading, article;
  for (const candidate of headings) {
    let root = candidate.parentNode, publicSlot = true;
    for (let ancestor = candidate; ancestor; ancestor = ancestor.parentNode) {
      if (!hidden(ancestor)) continue;
      const stream = /^S:([a-z\d]+)$/i.exec(attr(ancestor, 'id') || '');
      if (!stream || ancestor.tagName !== 'div' || !templates.has('B:' + stream[1])) { publicSlot = false; break; }
    }
    if (!publicSlot) continue;
    while (root && !['main', 'body', 'html'].includes(root.tagName) && !hidden(root)) {
      const descendants = [...walk(root, visible)];
      if (descendants.some(isAttachment) && descendants.some(node => node.tagName === 'p' || /^h[2-6]$/.test(node.tagName))) {
        heading = candidate; article = root; break;
      }
      root = root.parentNode;
    }
    if (article) break;
  }
  if (!article) return null;

  function spansOf(node, style = {}) {
    if (!visible(node)) return [];
    if (node.nodeName === '#text' || node.tagName === 'br') return [{ text: node.value ?? '\n', ...style }];
    const tag = node.tagName, link = tag === 'a' && resolve(attr(node, 'href'));
    const next = { ...style, ...(link ? { href: link.href } : {}), ...(/^(?:strong|b)$/.test(tag) ? { bold: true } : {}), ...(/^(?:em|i)$/.test(tag) ? { italic: true } : {}) };
    return (node.childNodes || []).flatMap(child => spansOf(child, next));
  }
  const textOf = node => spansOf(node).map(span => span.text).join('').trim();
  const nodes = [];
  const attachmentCount = [...walk(article, visible)].filter(isAttachment).length;
  function collect(node) {
    if (!visible(node) || node === heading || node.tagName === 'figcaption') return;
    const tag = node.tagName;
    if (isAttachment(node)) {
      const descendants = [...walk(node, visible)];
      const image = descendants.find(child => child.tagName === 'img');
      const target = image && resolve(attr(image, 'src'));
      if (!target || target.protocol !== 'https:' || target.hostname !== 'pbs.twimg.com' || !target.pathname.startsWith('/media/') || descendants.some(child => ['video', 'audio', 'iframe'].includes(child.tagName))) return;
      target.searchParams.set('name', 'orig');
      if (target.searchParams.get('format') === 'webp') target.searchParams.set('format', 'jpg');
      nodes.push({ kind: 'image', url: target.href, caption: attr(image, 'alt') || '', direct: true, platform: 'x-public' });
      return;
    }
    if (tag === 'hr') { nodes.push({ kind: 'divider' }); return; }
    if (/^(?:p|h[2-6]|li|blockquote|pre)$/.test(tag) || node.nodeName === '#text') {
      const kind = /^h[2-6]$/.test(tag) ? 'heading' : tag === 'li' ? 'list' : tag === 'blockquote' ? 'quote' : tag === 'pre' ? 'code' : 'paragraph';
      const spans = spansOf(node), text = spans.map(span => span.text).join('').trim();
      if (text) nodes.push({ kind, text, spans, ...(kind === 'heading' ? { level: Number(tag[1]) } : {}), ...(tag === 'li' && node.parentNode?.tagName === 'ol' ? { ordered: true } : {}) });
      return;
    }
    for (const child of node.childNodes || []) collect(child);
  }
  collect(article);
  const title = textOf(heading);
  if (!title || !nodes.some(node => node.text) || nodes.filter(node => node.kind === 'image').length !== attachmentCount) return null;
  return { url, title, author: match[1], nodes };
}

module.exports = { extractPublicXArticle };
