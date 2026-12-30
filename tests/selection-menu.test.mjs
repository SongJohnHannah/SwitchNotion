import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const preload = fs.readFileSync(new URL('../src/selection-chat-menu-preload.cjs', import.meta.url), 'utf8');

test('selection menu ignores unrelated changes and stops watching text while chat is open', async () => {
  const events = {}, frames = [], requests = [];
  let observe, reads = 0, scans = 0, item, host;
  class Node extends EventTarget {
    static ELEMENT_NODE = 1;
    nodeType = 1;
    isConnected = true;
    style = {};
    contains(other) { return other === this; }
    matches() { return false; }
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    getAttributeNames() { return []; }
    getAttribute() { return null; }
    setAttribute() {}
    hasAttribute() { return true; }
    getClientRects() { return [{}]; }
    remove() { this.isConnected = false; }
  }
  const page = new Node(), menu = new Node(), edit = new Node(), other = new Node(), overlay = new Node();
  overlay.closest = () => overlay;
  overlay.matches = selector => selector.includes('notion-overlay-container');
  page.closest = selector => selector.includes('data-block-id') ? page : null;
  menu.matches = selector => selector.includes('notion-text-action-menu');
  menu.contains = node => node === edit || node === item;
  edit.closest = () => edit;
  edit.parentElement = menu;
  edit.cloneNode = () => new Node();
  edit.after = button => { item = button; };
  edit.click = () => { host = new Node(); };
  let text = '正文';
  const selection = { rangeCount: 1, isCollapsed: false, anchorNode: page, focusNode: page,
    toString() { reads++; return text; } };
  const document = {
    documentElement: { dataset: { notionSwitchSelectionChatReady: '1' } },
    addEventListener(name, fn) {
      const previous = events[name];
      events[name] = event => { previous?.(event); fn(event); };
    },
    querySelectorAll(selector) { scans++; return [menu, overlay].filter(node => node.isConnected && node.matches(selector)); },
    querySelector() { return host; },
    createTreeWalker() {
      let visited = false;
      return { currentNode: { textContent: '使用 AI 编辑', parentElement: edit },
        nextNode() { if (visited) return false; visited = true; return true; } };
    }
  };
  vm.runInNewContext(preload, {
    process: { isMainFrame: true, contextIsolated: true }, location: new URL('https://app.notion.com/'),
    require: () => ({ ipcRenderer: { on() {}, async invoke(_, action) { requests.push(action); return { ok: true }; } } }),
    document, window: { getSelection: () => selection, addEventListener: document.addEventListener },
    Node, HTMLButtonElement: Node, NodeFilter: { SHOW_TEXT: 4 }, crypto, CustomEvent,
    MutationObserver: class { constructor(fn) { observe = fn; } observe() {} },
    requestAnimationFrame: fn => frames.push(fn), setTimeout() {}, clearTimeout() {},
  });
  const flush = () => frames.splice(0).forEach(fn => fn());
  const mutate = () => observe([{ type: 'childList', target: other, addedNodes: [new Node()] }]);
  events.pointerdown({ type: 'pointerdown', button: 0, isTrusted: true, target: page });
  for (let i = 0; i < 60; i++) { events.selectionchange(); flush(); }
  assert.equal(scans, 0);
  assert.equal(reads, 0);
  menu.isConnected = false;
  events.pointerup(); flush();
  for (let i = 0; i < 12; i++) {
    observe([{ type: 'childList', target: overlay, addedNodes: [new Node()] }]); flush();
  }
  assert.equal(reads, 0, 'overlay changes must not serialize selected text');
  assert.ok(scans <= 2, 'overlay changes must not rescan the document');
  menu.isConnected = true;
  observe([{ type: 'childList', target: overlay, addedNodes: [menu] }]); flush();
  assert.ok(item?.isConnected);
  const initialScans = scans, initialReads = reads;
  for (let i = 0; i < 60; i++) { mutate(); flush(); }
  assert.equal(scans, initialScans);
  assert.equal(reads, initialReads);
  text = '最新正文';
  for (let i = 0; i < 30; i++) { events.selectionchange(); flush(); }
  assert.equal(reads, 0);
  assert.equal(scans, initialScans);
  item.remove();
  mutate(); flush();
  assert.ok(item.isConnected);
  const press = { target: item, button: 0, isTrusted: true, preventDefault() {}, stopImmediatePropagation() {} };
  events.pointerdown({ ...press, type: 'pointerdown' });
  selection.isCollapsed = true;
  events.selectionchange(); flush();
  assert.ok(item.isConnected, 'keep the button until the trusted click is delivered');
  events.pointerup({ ...press, type: 'pointerup' });
  events.click(press);
  flush();
  assert.deepEqual(requests, ['open']);
  assert.equal(host.title, '最新正文');
  assert.equal(reads, 1);
  for (let i = 0; i < 60; i++) { events.selectionchange(); mutate(); }
  assert.equal(frames.length, 0);
  host.remove();
  selection.isCollapsed = true;
  mutate(); flush();
  assert.deepEqual(requests, ['open', 'close']);
});
