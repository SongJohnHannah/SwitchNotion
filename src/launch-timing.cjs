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
        for (const node of document.querySelectorAll(containers + ', [data-block-id]')) {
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
  const mark = key => {
    if (metrics[key] != null) return;
    metrics[key] = Math.max(0, now() - origin);
    try { onMark({ ...metrics }); } catch { /* Diagnostics must not block startup. */ }
  };
  return {
    metrics,
    shown() { mark('windowMs'); },
    loaded() { if (now() - initial <= 90000) mark('pageMs'); },
    restored(time) {
      const ms = now() - Number(time);
      if (Number.isSafeInteger(ms) && ms >= 0 && ms <= 30000) metrics.restoreMs = ms;
    },
    async observe(contents) {
      if (metrics.contentMs != null || !isWorkspace(contents) || now() - initial > 90000) return;
      try {
        const visible = await contents.executeJavaScript('(' + visibleWorkspace.toString() + ')()');
        if (visible === true && isWorkspace(contents) && now() - initial <= 90000) mark('contentMs');
      } catch { /* tab closed or navigated before the first rendered block */ }
    }
  };
}
module.exports = { launchTiming, visibleWorkspace };
