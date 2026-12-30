'use strict';
const { ipcRenderer } = require('electron');

// No observer on healthy pages. Only look in the native UI, never a page,
// transcript, selection or input. Do not hide or click an upstream notice.
if (process.isMainFrame && process.contextIsolated && location.origin === 'https://app.notion.com') {
  const surface = '[role="alert"],[role="status"],[role="dialog"],.notion-overlay-container,[data-testid*="ai-"],[class*="notion-ai-"]';
  const excluded = '.notion-page-content,[data-block-id],[contenteditable="true"],textarea,input,[role="textbox"],[data-message-id],[data-notion-switch-selection-chat-host]';
  const quota = /^(?:你已达到免费ai回复的上限[。.!！]?升级notionail?[。.!！]?|you['’]verunoutoffreeairesponses[.!]?upgradenotionai[.!]?)$/i;
  const channel = 'notion-switch:selection-chat';
  let observer, timer, host, token, answer, active = false, claimed = false;
  function match(node) {
    if (!node?.isConnected || node.childElementCount > 5 || node.closest(excluded) || node.querySelector(excluded) || !node.getClientRects().length) return false;
    const text = node.textContent;
    return text.length <= 150 && quota.test(text.replace(/\s/g, ''));
  }
  function stopScanning() {
    observer?.disconnect();
    observer = undefined;
    clearTimeout(timer);
    timer = undefined;
  }
  function close() {
    if (token) void ipcRenderer.invoke(channel, 'close', token).catch(() => {});
    host?.remove();
    host = token = answer = undefined;
  }
  function mount() {
    host = document.createElement('aside');
    host.style.cssText = 'all:initial;position:fixed;right:22px;bottom:24px;z-index:2147483646';
    const root = host.attachShadow({ mode: 'closed' });
    const element = (tag, text, parent = root) => {
      const node = document.createElement(tag);
      node.textContent = text;
      parent.appendChild(node);
      return node;
    };
    element('style', ':host{color-scheme:light dark}section{padding:12px;border:1px solid #94949466;border-radius:14px;background:Canvas;color:CanvasText;font:14px/1.5 system-ui;box-shadow:0 6px 28px #0002}button{border:0;border-radius:8px;background:#1067dc;color:white;padding:7px 12px;cursor:pointer}button+button{background:none;color:inherit}textarea{font:inherit;display:block;width:100%;box-sizing:border-box;border-radius:8px;padding:8px;margin:10px 0}article{width:min(370px,80vw);overflow:auto;max-height:42vh;white-space:pre-wrap;overflow-wrap:anywhere}small{display:block;opacity:.75;margin-top:6px}');
    const panel = element('section', '');
    const open = element('button', '使用 DeepSeek 独立对话', panel);
    const dismiss = element('button', '关闭', panel);
    dismiss.onclick = event => {
      if (!event.isTrusted) return;
      const wasOpen = !!token;
      close();
      if (wasOpen && active && document.body) mount();
    };
    const note = element('small', 'Switch · 原生聊天入口暂不可用', panel);
    open.onclick = async event => {
      if (!event.isTrusted || open.disabled) return;
      open.disabled = true;
      const id = token = crypto.randomUUID();
      const result = await ipcRenderer.invoke(channel, 'quota-open', id).catch(() => null);
      if (token !== id) return;
      if (!result?.ok) { note.textContent = result?.error || '未能连接 DeepSeek'; open.disabled = false; token = undefined; return; }
      open.textContent = 'DeepSeek'; dismiss.textContent = '结束对话';
      note.textContent = '仅发送下方输入的新问题，不读取页面。调用按模型计费。';
      const history = element('article', '', panel);
      const input = element('textarea', '', panel);
      input.placeholder = '输入问题'; input.maxLength = result.maxQuestion; input.rows = 3;
      const send = element('button', '发送', panel);
      send.onclick = async event => {
        if (!event.isTrusted || token !== id) return;
        if (answer) { await ipcRenderer.invoke(channel, 'stop', id).catch(() => {}); return; }
        const question = input.value.trim();
        if (!question) return;
        element('p', '我 · ' + question, history);
        answer = element('p', '', history);
        input.value = ''; send.textContent = '停止';
        const reply = await ipcRenderer.invoke(channel, 'send', id, question).catch(() => null);
        if (token !== id) return;
        if (!reply?.ok) answer.textContent += reply?.error || '本次请求未完成';
        if (reply?.stopped) answer.textContent += '（已停止）';
        answer = undefined; send.textContent = '发送'; input.focus();
      };
      input.focus();
    };
    document.body.appendChild(host);
  }
  ipcRenderer.on(channel + '-delta', (_event, id, delta) => {
    if (token !== id || !answer || typeof delta !== 'string') return;
    answer.append(delta);
    answer.parentElement.scrollTop = answer.parentElement.scrollHeight;
  });
  const pending = new Set();
  function inspect() {
    timer = undefined;
    const found = [...pending].some(match);
    pending.clear();
    if (!active || claimed || !found) return;
    claimed = true;
    stopScanning();
    void ipcRenderer.invoke(channel, 'quota-notice').then(result => {
      if (result?.ok && active && !host && document.body) mount();
    }).catch(() => {});
  }
  function enqueue(node) {
    if (!node || pending.size >= 40 || !node.closest(surface) || node.closest(excluded)) return;
    // The text and upgrade link may live in sibling spans.
    for (let i = 0; node && i < 3 && node.childElementCount <= 5; i++, node = node.parentElement) {
      pending.add(node);
      if (node.matches(surface)) break;
    }
    timer ??= setTimeout(inspect, 160);
  }
  function scan(node) {
    if (!node || node.nodeType !== 1 || node.closest(excluded)) return;
    enqueue(node);
    // Look for split text and upgrade links inside native notices only.
    const inspectSurface = container => {
      if (container.closest(excluded)) return;
      enqueue(container);
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      for (let i = 0; i < 80 && pending.size < 40; i++) {
        const text = walker.nextNode();
        if (!text) break;
        if (/免费\s*AI|free\s*AI|升级\s*Notion|upgrade\s*Notion/i.test(text.nodeValue)) enqueue(text.parentElement);
      }
    };
    if (node.matches(surface)) inspectSurface(node);
    if (!node.childElementCount) return;
    let count = 0;
    for (const child of node.querySelectorAll(surface)) {
      if (pending.size >= 40 || ++count > 16) break;
      inspectSurface(child);
    }
  }
  ipcRenderer.on('notion-switch:quota-check', (_event, enabled) => {
    active = enabled === true;
    if (!active) { stopScanning(); pending.clear(); if (!token) close(); return; }
    if (claimed || observer) return;
    observer = new MutationObserver(records => {
      for (const record of records) {
        if (pending.size >= 40) break;
        if (record.type === 'characterData') enqueue(record.target.parentElement);
        else for (const node of record.addedNodes) {
          if (node.nodeType === 3) enqueue(node.parentElement);
          else scan(node);
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true, characterData: true });
    scan(document.body);
  });
}
