import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

function loadWithClock(file) {
  const url = new URL(file, import.meta.url), module = { exports: {} }, delays = [];
  vm.runInNewContext(fs.readFileSync(url, 'utf8'), {
    module, require: createRequire(url), URL, process, clearTimeout() {},
    setTimeout(_fn, ms) { delays.push(ms); return 1; }
  }, { filename: file });
  return { api: module.exports, delays };
}

test('restore budget - hidden search', async () => {
  const { api, delays } = loadWithClock('../src/launch-timing.cjs');
  const t = api.launchTiming(1000, () => 1000);
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, isVisible: () => false });
  const preload = t.beforeNavigation('https://app.notion.com/quick-search', window);
  assert.deepEqual(delays, [4500]);
  window.emit('show');
  await preload;
  assert.equal(window.listenerCount('closed'), 0);
});

test('restore budget - cache wait', async t => {
  const { api, delays } = loadWithClock('../src/asset-cache.cjs');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-cache-budget-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const session = { storagePath: profile, async clearStorageData() {}, async clearCache() {} };
  for (const digit of ['b', 'c']) {
    const revision = ['7.48.0', 'a'.repeat(64), digit.repeat(64)].join(':');
    const cache = api.startAssetCache({ whenReady: Promise.resolve(), session, profile, revision, log() {},
      preserveHttpOnAdapterChange: true });
    await cache.ready;
    assert.equal(cache.reuseHttp, true);
  }
  assert.ok(delays.length === 2 && delays[0] > 0 && delays[0] <= 750 && delays[1] > 0 && delays[1] <= 50, delays.join(','));
});

test('restore budget - desktop HTTP reuse', () => {
  const hook = fs.readFileSync(new URL('../src/desktop-hook.cjs', import.meta.url), 'utf8');
  const install = hook.slice(hook.indexOf('function install(ses)'), hook.indexOf("app.on('session-created'"));
  assert.match(install, /startAssetCache\(\{[^{}]*preserveHttpOnAdapterChange:\s*true\s*\}\)/);
  assert.match(install, /if \(cache\.reuseHttp \|\| cache\.canReuseAsset\(req\)\) return normal\(upstreamAssetRequest\(req\)\);/);
});
