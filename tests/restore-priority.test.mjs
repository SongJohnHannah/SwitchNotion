import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { launchTiming } from '../src/launch-timing.cjs';
import { pageId } from '../src/notion-tools.cjs';
import { setImmediate as tick } from 'node:timers/promises';

const origin = 'https://app.notion.com';
const url = origin + '/test-' + 'b'.repeat(32);
function page(location = url) {
  return Object.assign(new EventEmitter(), { isDestroyed: () => false, getURL: () => location, executeJavaScript: async () => true });
}
test('workspace DOM can report visible content before a slow subresource finishes', async () => {
  let now = 3000;
  const t = launchTiming(1000, () => now);
  const p = page();
  t.track(p, pageId);
  p.emit('dom-ready');
  await tick();
  assert.equal(t.metrics.domMs, 2000);
  assert.equal(t.metrics.contentMs, 2000);
  assert.equal(t.metrics.pageMs, undefined);
  now = 57369;
  t.loaded();
  assert.equal(t.metrics.pageMs, 56369);
  assert.equal(t.metrics.contentMs, 2000);
});
test('SPA restore starts after navigation to a real workspace, without duplicating probes', async () => {
  const t = launchTiming(1000, () => 2000);
  const p = page(origin + '/');
  let count = 0;
  const ready = Promise.withResolvers();
  p.executeJavaScript = () => { count++; return ready.promise; };
  t.track(p, pageId);
  p.emit('dom-ready');
  assert.equal(count, 0);
  p.getURL = () => url;
  p.emit('did-navigate-in-page', {}, url, false);
  assert.equal(count, 0);
  p.emit('did-navigate-in-page', {}, url, true);
  p.emit('dom-ready');
  void t.observe(p);
  assert.equal(count, 1);
  ready.resolve(true);
  await tick();
  assert.equal(t.metrics.contentMs, 1000);
});
test('only a hidden Quick Search preload waits for workspace priority, activation releases immediately', async () => {
  const t = launchTiming(1000, () => 2000);
  const p = page(), window = Object.assign(new EventEmitter(), { isVisible: () => false, isDestroyed: () => false });
  const search = origin + '/quick-search?test';
  for (const location of [url, origin + '/', origin + '/quick-search-other', 'https://example.com/quick-search']) {
    assert.equal(t.beforeNavigation(location, window), undefined);
  }
  let started = false;
  const pending = t.beforeNavigation(search, window).then(() => { started = true; });
  await tick();
  assert.equal(started, false);
  window.emit('show');
  await pending;
  assert.equal(window.listenerCount('closed'), 0);
  const second = t.beforeNavigation(search, window);
  t.track(p, pageId);
  p.emit('dom-ready');
  await second;
  assert.equal(window.listenerCount('show'), 0);
  assert.equal(t.beforeNavigation(search, window), undefined);
});

test('early content sampling does not wait behind the final load event or retain workspace text', async () => {
  const t = launchTiming(1000, () => 4000);
  const p = page();
  let commands = 0;
  p.executeJavaScript = () => { throw Error('would wait for all resources'); };
  p.debugger = { isAttached: () => true, async sendCommand(name, args) {
    assert.equal(name, 'Runtime.evaluate');
    assert.equal(args.awaitPromise, true);
    assert.doesNotMatch(args.expression, /textContent|innerText|innerHTML/);
    commands++;
    return { result: { value: true } };
  } };
  t.track(p, pageId);
  p.emit('dom-ready');
  await tick();
  assert.equal(t.metrics.contentMs, 3000);
  assert.equal(commands, 1);
  assert.equal(JSON.stringify(t.metrics).includes(url), false);
});
