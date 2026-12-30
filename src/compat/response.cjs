const { likelyTarget, knownAsset, scriptAsset } = require('./automatic.cjs');
const { adaptThinkingClient, isThinkingCandidate } = require('./thinking-menu.cjs');
const { adaptSelectionChatClient, isSelectionChatCandidate, storeAsset, popupAsset, loaderAsset } = require('./selection-chat.cjs');
const legacyKinds = { '34706': 'availability', '95271': 'availability', '96975': 'models', '32453': 'provider', '58104': 'provider',
  '17521': 'audio', '89269': 'recording', '91814': 'recording', '58970': 'recording', '17048': 'connection', '57590': 'autofill', '51103': 'attachments' };
const moduleKinds = { '811656': 'availability', '459724': 'models', '60217': 'provider', '328616': 'audio',
  '331787': 'recording', '372201': 'recording', '329948': 'recording', '329462': 'recording', '837559': 'recording', '757417': 'recording',
  '241978': 'connection', '697264': 'connection', '414741': 'autofill', '175529': 'attachments' };
const kindForAsset = asset => legacyKinds[asset.split('-')[0]] ? { notionSwitchKind: legacyKinds[asset.split('-')[0]] } : {};
// Classification only scopes dependencies and failure reporting. It never
// authorizes an adaptation; the full hash/fingerprint checks still run below.
function scriptKinds(source, asset) {
  const result = new Set(), legacy = legacyKinds[asset.split('-')[0]];
  if (legacy) result.add(legacy);
  for (const match of source.matchAll(/[,{]\s*(\d+)\s*\(/g)) if (moduleKinds[match[1]]) result.add(moduleKinds[match[1]]);
  return [...result];
}
const limit = 2 * 1024 * 1024;
// Workspace tabs share a multi-megabyte store bundle. Keep one exact input
// and its patched text in memory. Response headers and streams stay per tab.
let lastStore;
const isCompatScriptAsset = asset => scriptAsset.test(asset) || storeAsset.test(asset) || popupAsset.test(asset);
async function candidateScript(response, asset) {
  if (!isCompatScriptAsset(asset) || !response.ok) return null;
  const assetLimit = storeAsset.test(asset) ? 6 * 1024 * 1024 : limit;
  if (Number(response.headers.get('content-length')) > assetLimit) {
    if (knownAsset.test(asset)) throw Object.assign(Error('Native script exceeds limit'), kindForAsset(asset));
    return null;
  }
  const reader = response.clone().body?.getReader(); if (!reader) return null;
  let length = 0; const chunks = [];
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      length += part.value.length;
      if (length > assetLimit) {
        void reader.cancel().catch(() => {});
        if (knownAsset.test(asset)) throw Object.assign(Error('Native script exceeds limit'), kindForAsset(asset));
        return null;
      }
      chunks.push(Buffer.from(part.value));
    }
  } finally { reader.releaseLock(); }
  const source = Buffer.concat(chunks, length).toString('utf8');
  return isSelectionChatCandidate(source) || likelyTarget(source, asset) || isThinkingCandidate(source) ? source : null;
}
async function adaptResponse(response, asset, options = {}) {
  const writer = popupAsset.test(asset) || loaderAsset.test(asset);
  const source = await candidateScript(response, asset);
  if (source === null) {
    if (writer && response.ok) throw Object.assign(Error('Unrecognized selection popup'), { notionSwitchKind: 'selection' });
    return null;
  }
  const store = storeAsset.test(asset), speech = !!options.localSpeechEnabled;
  if (store && lastStore?.asset === asset && lastStore.speech === speech && lastStore.source === source) {
    return adaptedResponse(response, asset, source, lastStore.patched, lastStore.records);
  }
  const kinds = scriptKinds(source, asset), records = [];
  if (writer) kinds.push('selection');
  let patched;
  try {
    if (kinds.some(kind => ['audio', 'recording', 'connection'].includes(kind))) await options.prepare?.();
    const nativeAdapter = scriptAsset.test(asset) && source.length <= limit && likelyTarget(source, asset);
    patched = nativeAdapter ? await require('../client-compat.cjs').adaptClientAsync(source, asset, { ...options, onAdaptation: record => records.push(record) }) : source;
    if (isThinkingCandidate(source)) {
      const output = adaptThinkingClient(patched);
      if (output !== patched && !nativeAdapter) records.push({ kind: 'thinking' });
      patched = output;
    }
    if (isSelectionChatCandidate(source) || writer) {
      const output = adaptSelectionChatClient(patched);
      if (writer && output === patched) throw Error('Changed selection popup');
      if (output !== patched) records.push({ kind: 'selection' });
      patched = output;
    }
    if (speech && store) patched = require('./speech-check.cjs').adaptSpeechCheck(source, asset, patched);
    if (!nativeAdapter && patched === source) return null;
  } catch (error) {
    error.notionSwitchKinds = kinds;
    if (!error.notionSwitchKind && kinds.length === 1) error.notionSwitchKind = kinds[0];
    throw error;
  }
  if (store && !kinds.some(kind => ['audio', 'recording', 'connection'].includes(kind))) {
    lastStore = { asset, source, speech, patched, records };
  }
  return adaptedResponse(response, asset, source, patched, records);
}
function adaptedResponse(response, asset, source, patched, records) {
  const headers = new Headers(response.headers);
  for (const key of ['content-length', 'content-encoding', 'etag', 'content-md5']) headers.delete(key);
  headers.set('cache-control', 'no-store');
  const legacyKind = legacyKinds[asset.split('-')[0]];
  const result = { response: new Response(patched, { status: response.status, headers }), changed: patched !== source,
    kinds: records.length ? records.map(record => record.kind) : legacyKind ? [legacyKind] : [], automatic: records.filter(record => record.mode === 'automatic') };
  void response.body?.cancel().catch(() => {});
  return result;
}
module.exports = { candidateScript, adaptResponse };
