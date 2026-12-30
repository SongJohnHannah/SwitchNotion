const { isWorkspace } = require('./compat/speech-check.cjs');

// Observe layout only. No page text, IDs or URLs leave the tab.
function visibleWorkspace() {
  return new Promise(resolve => {
    const end = performance.now() + 90000;
    function observe() {
      if (performance.now() > end) return resolve(false);
      if (document.visibilityState === 'visible') {
        const visible = node => {
          if (!node || node.closest('nav, aside, [role="navigation"], .notion-sidebar, .notion-topbar')) return false;
          const r = node.getBoundingClientRect();
          return r.height > 0 && r.width > 0 && r.top < innerHeight && r.left < innerWidth && r.bottom > 0 && r.right > 0 &&
              getComputedStyle(node).visibility === 'visible';
        };
        const containers = '.notion-page-content, .notion-table-view, .notion-board-view, .notion-gallery-view';
        if (visible(document.querySelector?.(containers))) return resolve(true);
        let checked = 0;
        for (const node of document.querySelectorAll(containers + ', [data-block-id]')) {
          if (++checked > 64) break;
          if (visible(node)) return resolve(true);
        }
      }
      setTimeout(observe, 200);
    }
    observe();
  });
}

function launchTiming(start, now = Date.now, onMark = () => {}) {
  const initial = now(), fromLauncher = Number.isSafeInteger(start) && start > 0 && initial >= start && initial - start <= 600000;
  const origin = fromLauncher ? start : initial - Math.round(process.uptime() * 1000);
  const metrics = { fromLauncher };
  const observing = new WeakSet(), waiting = new Set();
  const releaseSearch = () => { for (const release of waiting) release(); };
  const mark = key => {
    if (metrics[key] != null) return;
    metrics[key] = Math.max(0, now() - origin);
    try { onMark({ ...metrics }); } catch { /* Diagnostics must not block startup. */ }
  };
  return {
    metrics,
    shown() { mark('windowMs'); },
    // A hidden Quick Search window starts a second copy of the workspace
    // bundle. Give the first tab a head start, never delay an explicit open.
    beforeNavigation(location, window) {
      const remaining = 4500 - (now() - initial);
      if (metrics.contentMs != null || remaining <= 0 || !window || window.isDestroyed() || window.isVisible()) return;
      let url;
      try { url = new URL(location); } catch { return; }
      if (url.origin !== 'https://app.notion.com' || !/^\/quick-search\/?$/.test(url.pathname)) return;
      return new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          waiting.delete(finish);
          window.removeListener('show', finish);
          window.removeListener('closed', finish);
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        waiting.add(finish);
        window.once('show', finish);
        window.once('closed', finish);
      });
    },
    track(contents, pageId) {
      const start = () => {
        if (metrics.contentMs != null || now() - initial > 90000 || !isWorkspace(contents)) return;
        try { if (!pageId(contents.getURL())) return; } catch { return; }
        mark('domMs');
        void this.observe(contents);
      };
      contents.on('dom-ready', start);
      contents.on('did-navigate-in-page', (_event, _url, main) => { if (main) start(); });
    },
    loaded() { if (now() - initial <= 90000) mark('pageMs'); },
    restored(time) {
      const ms = now() - Number(time);
      if (Number.isSafeInteger(ms) && ms >= 0 && ms <= 30000) metrics.restoreMs = ms;
    },
    async observe(contents) {
      if (metrics.contentMs != null || observing.has(contents) || !isWorkspace(contents) || now() - initial > 90000) return;
      observing.add(contents);
      try {
        const expression = '(' + visibleWorkspace.toString() + ')()';
        // executeJavaScript can queue behind the load event. Use the existing
        // debugger on DOM ready so a slow image cannot hold up this sample.
        let visible;
        if (contents.debugger?.isAttached()) {
          const result = await contents.debugger.sendCommand('Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true });
          visible = result.result?.value;
        } else visible = await contents.executeJavaScript(expression);
        if (visible === true && isWorkspace(contents) && now() - initial <= 90000) {
          mark('contentMs');
          releaseSearch();
        }
      } catch { /* tab closed or navigated before the first rendered block */ }
      finally { observing.delete(contents); }
    }
  };
}
module.exports = { launchTiming, visibleWorkspace };
