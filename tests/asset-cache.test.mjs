import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cache from '../src/asset-cache.cjs';

const { assetCacheRevision, prepareAssetCache, startAssetCache } = cache;
const metadata = { version: '7.41.0', sourceHash: 'a'.repeat(64), adapterHash: 'b'.repeat(64) };

test('renderer reloads allow ordinary upstream HTTP caching only for fingerprinted public assets', () => {
  const url = 'https://app.notion.com/_assets/34706-9f9a53675c2a1868.js';
  const request = new Request(url, { cache: 'reload', headers: { 'cache-control': 'no-cache', pragma: 'no-cache', accept: '*/*' } });
  const upstream = cache.upstreamAssetRequest(request);
  assert.equal(upstream.cache, 'default');
  assert.equal(upstream.headers.has('pragma'), false);
  assert.equal(upstream.headers.has('cache-control'), false);
  assert.equal(upstream.headers.get('accept'), '*/*');
  assert.equal(request.headers.get('pragma'), 'no-cache');
  for (const other of [new Request(url + '?x=1'), new Request(url.replace('app.', 'www.')), new Request(url, { method: 'POST' }),
    new Request(url, { headers: { range: 'bytes=0-10' } }), new Request('https://app.notion.com/_assets/app.js'),
    new Request('https://app.notion.com/api/v3/getThreadTranscript')]) assert.equal(cache.upstreamAssetRequest(other), other);
});

function fixture(t) {
  const parent = path.resolve('.notion-switch');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'test-asset-cache-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  const profile = path.join(root, 'profile');
  const writePrepared = value => fs.writeFileSync(path.join(root, 'prepared.json'), JSON.stringify(value));
  writePrepared(metadata);
  const calls = [], events = [];
  function session(storagePath = profile) {
    return {
      storagePath,
      async clearStorageData(options) {
        assert.deepEqual(options, { storages: ['serviceworkers', 'cachestorage'] });
        calls.push('storage');
      },
      async clearCache() { calls.push('http'); }
    };
  }
  const run = target => prepareAssetCache({ session: target, profile, revision: assetCacheRevision(root), log: event => events.push(event) });
  return { root, profile, calls, events, session, run, writePrepared };
}

test('legacy preparations retain the original cache key until the runtime or adapter changes', async t => {
  const f = fixture(t);
  assert.equal(assetCacheRevision(f.root), [metadata.version, metadata.sourceHash, metadata.adapterHash].join(':'));
  await f.run(f.session());
  await f.run(f.session());
  assert.deepEqual(f.calls, ['storage', 'http']);
  assert.deepEqual(f.events.map(event => event.type), ['prototype-asset-cache-cleared', 'prototype-asset-cache-retained']);

  const updates = [
    { ...metadata, version: '7.42.0' },
    { ...metadata, sourceHash: 'c'.repeat(64) },
    { ...metadata, adapterHash: 'd'.repeat(64) },
    metadata
  ];
  for (const [index, update] of updates.entries()) {
    f.writePrepared(update);
    await f.run(f.session());
    await f.run(f.session());
    assert.equal(f.calls.length, (index + 2) * 2);
  }
});

test('an adapter-only update retains the cache when the web assets are unchanged', async t => {
  const f = fixture(t), prepared = { ...metadata, assetHash: 'c'.repeat(64) };
  f.writePrepared(prepared);
  await f.run(f.session());
  f.writePrepared({ ...prepared, adapterHash: 'd'.repeat(64) });
  await f.run(f.session());
  assert.deepEqual(f.calls, ['storage', 'http']);
  assert.equal(f.events.at(-1).type, 'prototype-asset-cache-retained');

  f.writePrepared({ ...prepared, adapterHash: 'd'.repeat(64), assetHash: 'e'.repeat(64) });
  await f.run(f.session());
  assert.deepEqual(f.calls, ['storage', 'http', 'storage', 'http']);
});

test('invalid web asset or adapter hashes prevent cache reuse', t => {
  const f = fixture(t);
  for (const invalid of [null, '', 'c'.repeat(63), 'z'.repeat(64)]) {
    f.writePrepared({ ...metadata, assetHash: invalid });
    assert.equal(assetCacheRevision(f.root), null);
    f.writePrepared({ ...metadata, assetHash: 'c'.repeat(64), adapterHash: invalid });
    assert.equal(assetCacheRevision(f.root), null);
  }
});

test('Windows adapter changes refresh service workers while retaining the same desktop HTTP cache', async t => {
  const f = fixture(t), session = f.session();
  const run = () => prepareAssetCache({ session, profile: f.profile, revision: assetCacheRevision(f.root),
    log: event => f.events.push(event), preserveHttpOnAdapterChange: true });
  f.writePrepared({ ...metadata, assetHash: 'c'.repeat(64) });
  await run();
  f.writePrepared({ ...metadata, adapterHash: 'd'.repeat(64), assetHash: 'e'.repeat(64) });
  await run();
  await run();
  assert.deepEqual(f.calls, ['storage', 'http', 'storage']);
  assert.equal(f.events.at(-2).type, 'prototype-asset-http-retained');
  f.writePrepared({ ...metadata, sourceHash: 'f'.repeat(64) });
  await run();
  assert.deepEqual(f.calls.slice(3), ['storage', 'http']);
  fs.writeFileSync(path.join(f.profile, 'notion-switch-asset-cache.json'),
    JSON.stringify({ revision: assetCacheRevision(f.root).slice(0, -1) }));
  await run();
  assert.deepEqual(f.calls.slice(5), ['storage', 'http']);
});

test('persistent partitions keep independent markers and in-memory sessions have no disk cache to clear', async t => {
  const f = fixture(t);
  await f.run(f.session());
  await f.run(f.session(null));
  await f.run(f.session(path.join(f.root, 'external-profile')));
  assert.deepEqual(f.calls, ['storage', 'http']);
  const partition = path.join(f.profile, 'Partitions', 'notion');
  await f.run(f.session(partition));
  await f.run(f.session(partition));
  assert.deepEqual(f.calls, ['storage', 'http', 'storage', 'http']);
  assert.equal(f.events.at(-1).partition, path.join('Partitions', 'notion'));
});

test('an interrupted clear and invalid revision cannot mark a cache as reusable', async t => {
  const f = fixture(t);
  const failed = f.session();
  failed.clearCache = async () => { throw Error('fixture clear failure'); };
  await f.run(failed);
  assert.equal(f.events.at(-1).type, 'prototype-asset-cache-clear-failed');
  assert.deepEqual(f.calls, ['storage']);
  await f.run(f.session());
  assert.deepEqual(f.calls, ['storage', 'storage', 'http']);
  f.writePrepared({ ...metadata, version: '7.42.0' });
  await f.run(failed);
  f.writePrepared(metadata);
  await f.run(f.session());
  assert.deepEqual(f.calls.slice(3), ['storage', 'storage', 'http']);
  f.writePrepared({ ...metadata, adapterHash: null });
  assert.equal(assetCacheRevision(f.root), null);
  await f.run(f.session());
  await f.run(f.session());
  assert.deepEqual(f.calls.slice(6), ['storage', 'http', 'storage', 'http']);
});

test('a slow clear releases navigation while cache reuse stays disabled until the clear succeeds', async t => {
  const f = fixture(t), session = f.session();
  let release;
  session.clearStorageData = () => new Promise(resolve => { release = resolve; });
  const startup = startAssetCache({
    whenReady: Promise.resolve(), session, profile: f.profile, revision: assetCacheRevision(f.root),
    log: event => f.events.push(event), waitMs: 5
  });
  await startup.ready;
  assert.equal(startup.reuseHttp, false);
  assert.deepEqual(f.events.map(e => e.type), ['prototype-asset-cache-clear-deferred']);
  assert.equal(fs.existsSync(path.join(f.profile, 'notion-switch-asset-cache.json')), false);

  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(startup.reuseHttp, true);
  assert.equal(f.events.at(-1).type, 'prototype-asset-cache-cleared');
  await f.run(f.session());
  assert.equal(f.events.at(-1).type, 'prototype-asset-cache-retained');
});

test('a Windows adapter refresh can reuse only immutable assets while service worker cleanup is pending', async t => {
  const f = fixture(t), session = f.session();
  await f.run(session);
  f.writePrepared({ ...metadata, adapterHash: 'c'.repeat(64) });
  const clear = Promise.withResolvers();
  session.clearStorageData = () => clear.promise;
  const cache = startAssetCache({ whenReady: Promise.resolve(), session, profile: f.profile,
    revision: assetCacheRevision(f.root), log() {}, waitMs: 1, preserveHttpOnAdapterChange: true });
  await cache.ready;
  const url = 'https://app.notion.com/_assets/34706-9f9a53675c2a1868.js';
  assert.equal(cache.reuseHttp, false);
  assert.equal(cache.canReuseAsset(new Request(url)), true);
  for (const other of [new Request(url + '?x'), new Request(url, { method: 'POST' }),
    new Request('https://app.notion.com/api/v3/getThreadTranscript'), new Request('https://app.notion.com/')]) {
    assert.equal(cache.canReuseAsset(other), false);
  }
  clear.reject(Error('failed cleanup'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.canReuseAsset(new Request(url)), false);
  assert.equal(cache.reuseHttp, false);
});
