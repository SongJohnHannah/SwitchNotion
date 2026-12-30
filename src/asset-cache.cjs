const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function assetCacheRevision(root) {
  // Older runtimes recorded only the full adapter hash, including on rollback.
  const { version, sourceHash, adapterHash, assetHash = adapterHash } = readJson(path.join(root, 'prepared.json')) || {};
  if (typeof version !== 'string' || !version ||
      ![sourceHash, adapterHash, assetHash].every(hash => typeof hash === 'string' && /^[a-f\d]{64}$/.test(hash))) return null;
  return [version, sourceHash, assetHash].join(':');
}

// DevTools bypasses the renderer cache to keep scripts on the adapter path.
// Do not propagate that reload to the upstream HTTP cache for immutable URLs.
function immutableAsset(request) {
  return request.method === 'GET' && /^https:\/\/app\.notion\.com\/_assets\/[\w-]+-[a-f\d]{16}\.(?:js|css)$/.test(request.url);
}
function upstreamAssetRequest(request) {
  if (!immutableAsset(request)) return request;
  const headers = new Headers(request.headers);
  if (headers.has('range') || headers.has('if-none-match') || headers.has('if-modified-since')) return request;
  if (headers.get('pragma') === 'no-cache') headers.delete('pragma');
  if (['no-cache', 'max-age=0'].includes(headers.get('cache-control'))) headers.delete('cache-control');
  return new Request(request, { headers, cache: 'default' });
}

async function prepareAssetCache({ session, profile, revision, log, preserveHttpOnAdapterChange = false, onRetainHttp }) {
  const directory = session.storagePath;
  if (!directory) return true;
  const partition = path.relative(profile, directory);
  if (partition === '..' || partition.startsWith('..' + path.sep) || path.isAbsolute(partition)) return true;
  const marker = path.join(directory, 'notion-switch-asset-cache.json');
  const event = type => log({ type, partition: partition || '.' });
  const previous = readJson(marker)?.revision;
  if (revision && previous === revision) {
    event('prototype-asset-cache-retained');
    return true;
  }

  // Adapted scripts are returned with no-store. The underlying HTTP cache
  // contains upstream responses, but service workers can retain old scripts.
  const desktop = value => typeof value === 'string' && /^([^:]+:[a-f0-9]{64}):[a-f0-9]{64}$/.exec(value)?.[1];
  const currentDesktop = desktop(revision);
  const retainHttp = preserveHttpOnAdapterChange && currentDesktop && currentDesktop === desktop(previous);
  if (retainHttp) onRetainHttp?.();
  // A failed clear must not leave a matching marker if this launch rolls back.
  try { fs.rmSync(marker, { force: true }); }
  catch { event('prototype-asset-cache-marker-failed'); }
  try {
    await session.clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
    if (!retainHttp) await session.clearCache();
  } catch {
    event('prototype-asset-cache-clear-failed');
    return false;
  }
  event(retainHttp ? 'prototype-asset-http-retained' : 'prototype-asset-cache-cleared');
  if (revision) {
    const temporary = marker + '.' + randomUUID() + '.tmp';
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify({ revision }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, marker);
    } catch {
      event('prototype-asset-cache-marker-failed');
    } finally {
      try { fs.unlinkSync(temporary); } catch {}
    }
  }
  return true;
}

function startAssetCache({ whenReady, waitMs = 750, ...options }) {
  let reuseHttp = false, retaining = false;
  const ready = whenReady.then(() => {
    let timer;
    const cleared = prepareAssetCache({ ...options, onRetainHttp: () => { retaining = true; } })
      .then(success => { reuseHttp = success; })
      .finally(() => { retaining = false; });
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => {
        options.log({ type: 'prototype-asset-cache-clear-deferred' });
        resolve();
      }, retaining ? Math.min(waitMs, 50) : waitMs);
    });
    return Promise.race([cleared, deadline]).finally(() => clearTimeout(timer));
  });
  // The existing upstream HTTP cache is not being cleared on this path.
  // Keep API and page requests uncached until worker cleanup succeeds.
  return { ready, get reuseHttp() { return reuseHttp; },
    canReuseAsset: request => retaining && immutableAsset(request) };
}

module.exports = { assetCacheRevision, prepareAssetCache, startAssetCache, upstreamAssetRequest };
