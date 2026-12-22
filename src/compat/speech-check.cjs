const { createHash } = require('node:crypto');
const { verifiedClient } = require('../speech/client-state.cjs');

// Only these reviewed workspace builds have the loader and export map below.
const workspaces = new Map([
  ['UISpacePermissionGroupToken-5b6fa8ed61cd20f3.js', 'e8679131c8e59a58cd31175b87291e5fa2e3033482b8e3c480e9a0e9173a7374'],
  ['UISpacePermissionGroupToken-501cb114ed9ac1df.js', 'ad16ea8ba099bdf11d3f437966234a1605baa06501f61ba672c376cab5a0dd9d'],
  ['UISpacePermissionGroupToken-a583ec672e316ad9.js', '7f210833092f70f3d3266839af63b8782551a39319c570c6a90546f33a3e332f'],
  ['UISpacePermissionGroupToken-e778c6a10e4cd947.js', '6a46482ac14b45725ec1ead5f7d1826125334d19392a2b5ff29bb6e3a4afef29'],
  ['UISpacePermissionGroupToken-1bf3ad8a22f885cb.js', 'f5e5c7fa430b46daba0a832dff808c29178512bde5fc45777f5b693335099ec1']
]);

// Serialized as the chunk's runtime callback. Keep require private and only
// resolve the same lazy actions as the meeting UI. Never call a capture API.
function installSpeechCheck(nativeRequire) {
  let pending;
  async function check() {
    const { DictationManager: manager } = await nativeRequire(10386).i.load();
    const audio = nativeRequire(328616), connection = nativeRequire(697264);
    const encoder = nativeRequire(392719), sender = nativeRequire(216735);
    if (![manager?.startDictation, manager?.stopDictation, manager?.stopDictationAfterLocalFlush,
      manager?.resetAudioBuffers, manager?.audioEncoderQueue?.afterFlush, manager?.audioEncoderQueue?.enqueue,
      manager?.sessionOwnership?.getCurrentGeneration, manager?.sessionOwnership?.isCurrentGeneration,
      audio?.createClient, connection?.H1, connection?.Tg, manager?.localAudioEncoder ?? encoder?.Rk, encoder?.c9, sender?.$g]
      .every(fn => typeof fn === 'function')) return null;
    const state = globalThis.__notionSwitchSpeechClient;
    return JSON.stringify({ version: 1, audio: state?.audio, connection: state?.connection,
      recording: state?.recording, inputMode: state?.inputMode });
  }
  globalThis.__notionSwitchVerifySpeech = () => pending ??= check().catch(() => null).finally(() => { pending = undefined; });
}

function adaptSpeechCheck(source, asset, patched) {
  const digest = workspaces.get(asset);
  if (!digest || createHash('sha256').update(source).digest('hex') !== digest || !patched.endsWith('}}]);')) return patched;
  return patched.slice(0, -3) + ',' + installSpeechCheck.toString() + ']);';
}

function isWorkspace(contents) {
  if (contents.isDestroyed()) return false;
  try {
    const url = new URL(contents.getURL());
    return url.origin === 'https://app.notion.com' && !/^\/quick-search(?:\/|$)/i.test(url.pathname);
  } catch { return false; }
}

async function workspaceProbe(contents, script) {
  if (!isWorkspace(contents)) return;
  let timeout;
  try {
    const url = contents.getURL();
    const result = await Promise.race([
      contents.executeJavaScript(script),
      new Promise(resolve => { timeout = setTimeout(resolve, 10000); })
    ]);
    if (!contents.isDestroyed() && contents.getURL() === url) return result;
  } catch { return; }
  finally { clearTimeout(timeout); }
}

async function checkRenderer(contents, inputMode) {
  return verifiedClient(await workspaceProbe(contents, 'globalThis.__notionSwitchVerifySpeech?.()'), inputMode);
}

async function checkSelectionRenderer(contents) {
  const result = await workspaceProbe(contents, 'globalThis.__notionSwitchVerifySelectionChat?.()');
  return ['menu', 'loader', 'popup', 'ready'].includes(result) ? result : 'unavailable';
}

module.exports = { adaptSpeechCheck, installSpeechCheck, isWorkspace, checkRenderer, checkSelectionRenderer };
