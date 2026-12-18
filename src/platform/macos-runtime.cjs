const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

function launchMacApplication({ helper, appRoot, root, env, exec = execFileSync } = {}) {
  if (![helper, appRoot, root].every(value => typeof value === 'string' && path.isAbsolute(value)) || !env || typeof env !== 'object') throw Error('Mac 应用启动参数无效。');
  // Environment values can contain API credentials. Send them through a pipe,
  // never as command-line arguments or a persistent launch file.
  const input = JSON.stringify({ environment: { ...env, NOTION_SWITCH_ROOT: root },
    arguments: ['--enable-logging=file', '--log-file=' + path.join(root, 'desktop-launchservices.log')] });
  const output = exec(helper, ['--launch-runtime', appRoot], { input, encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000, maxBuffer: 65536 }).trim();
  const pid = /^\d+$/.test(output) ? Number(output) : NaN;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Mac 系统未返回可核对的应用进程。');
  return { pid };
}

function macRuntimeHealthFetch({ pid, fetchImpl = fetch, now = Date.now } = {}) {
  let attempts = 0, lastActivation = 0;
  return async (url, options) => {
    const response = await fetchImpl(url, options);
    let target, status;
    try {
      target = new URL(url);
      if (!response.ok || target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port ||
          target.pathname !== '/status' || target.search || target.hash || target.username || target.password) return response;
      status = await response.clone().json();
    } catch { return response; }
    if (!Number.isSafeInteger(pid) || pid <= 0 || status.pid !== pid || status.appReady !== true || !Array.isArray(status.windows) || status.windows.length ||
        attempts >= 3 || attempts && now() - lastActivation < 5000) return response;
    attempts++; lastActivation = now();
    // A Mac app launched from another app may be ready without receiving its
    // normal activate event. Ask that same authenticated instance to open its
    // own window; leave the status body untouched for the real health check.
    try {
      await fetchImpl(target.origin + '/notion/open', { method: 'POST', headers: options?.headers,
        redirect: 'error', signal: AbortSignal.timeout(1000) });
    } catch {}
    return response;
  };
}

function removeMacRuntimeDirectory(target, { fsImpl = fs, wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = {}) {
  // Finder can recreate .DS_Store between recursive removal and rmdir.
  // Retry only that transient failure, with a bounded wait.
  for (let attempt = 0; ; attempt++) {
    try { fsImpl.rmSync(target, { recursive: true, force: true }); return; }
    catch (error) { if (error.code !== 'ENOTEMPTY' || attempt >= 5) throw error; wait(100); }
  }
}

function supportsArm64(bytes) {
  if (bytes.length < 8) return false;
  if (bytes.readUInt32LE(0) === 0xfeedfacf) return bytes.readUInt32LE(4) === 0x0100000c;
  const magic = bytes.readUInt32BE(0), count = bytes.readUInt32BE(4), stride = magic === 0xcafebabe ? 20 : magic === 0xcafebabf ? 32 : 0;
  if (!stride || count > 32 || 8 + count * stride > bytes.length) return false;
  for (let index = 0; index < count; index++) if (bytes.readUInt32BE(8 + index * stride) === 0x0100000c) return true;
  return false;
}

function headerHash(bytes) {
  const length = bytes.readUInt32LE(12);
  if (!length || length > 16 * 1024 * 1024 || length + 16 > bytes.length) throw Error('Mac ASAR 头部格式无效。');
  return createHash('sha256').update(bytes.subarray(16, 16 + length)).digest('hex');
}

// Electron Packager can bind the Info.plist dictionary to each framework slice.
// Keep its validation flags intact and refresh only verified v1 digests in the staged copy.
// https://github.com/electron/electron/blob/main/shell/common/asar/integrity_digest.mm
function integrityDigest(entries) {
  const hash = createHash('sha256');
  for (const name of Object.keys(entries || {}).sort()) {
    hash.update(name).update(entries[name].algorithm).update(entries[name].hash);
  }
  return hash.digest();
}
function syncFrameworkIntegrity(appRoot, before, after, fsImpl) {
  const framework = path.join(appRoot, 'Contents/Frameworks/Electron Framework.framework/Electron Framework');
  if (!fsImpl.existsSync(framework)) return;
  const sentinel = Buffer.from('AGbevlPCksUGKNL8TSn7wGmJEuJsXb2A');
  const slotSize = sentinel.length + 2 + 32;
  const chunkSize = 4 * 1024 * 1024, buffer = Buffer.allocUnsafe(chunkSize + slotSize - 1);
  const oldDigest = integrityDigest(before), newDigest = integrityDigest(after);
  const fd = fsImpl.openSync(framework, 'r+');
  try {
    const { size } = fsImpl.fstatSync(fd), offsets = [];
    for (let pos = 0; pos < size; pos += chunkSize) {
      const length = Math.min(buffer.length, size - pos);
      if (fsImpl.readSync(fd, buffer, 0, length, pos) !== length) throw Error('读取 Electron 框架未完成。');
      const chunk = buffer.subarray(0, length);
      for (let i = chunk.indexOf(sentinel); i !== -1 && i < chunkSize; i = chunk.indexOf(sentinel, i + 1)) {
        const flags = i + sentinel.length;
        if (i + slotSize > length) throw Error('Electron 完整性摘要不完整。');
        if (chunk[flags] === 0) continue;
        if (chunk[flags] !== 1 || chunk[flags + 1] !== 1 || !chunk.subarray(flags + 2, i + slotSize).equals(oldDigest))
          throw Error('Electron 完整性摘要版本或内容不匹配。');
        offsets.push(pos + flags + 2);
      }
    }
    for (const offset of offsets) {
      if (fsImpl.writeSync(fd, newDigest, 0, newDigest.length, offset) !== newDigest.length) throw Error('写入 Electron 完整性摘要未完成。');
    }
  } finally { fsImpl.closeSync(fd); }
}
function validateBundleLinks(root, fsImpl = fs) {
  const realRoot = fsImpl.realpathSync(root);
  function visit(directory) {
    for (const item of fsImpl.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isSymbolicLink()) {
        const resolved = fsImpl.realpathSync(file), relative = path.relative(realRoot, resolved);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw Error('Mac 应用包包含指向外部的链接，未复制。');
      } else if (item.isDirectory()) visit(file);
    }
  }
  visit(root);
}
function createMacRuntime({ execFileSync, fsImpl = fs }) {
  const run = (tool, args) => execFileSync(tool, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  const plist = (file, args) => run('/usr/bin/plutil', [...args, file]);
  function readPlist(file) { return JSON.parse(plist(file, ['-convert', 'json', '-o', '-'])); }
  return {
    stageInstallation({ source, target }) {
      if (fsImpl.existsSync(target.appRoot)) throw Error('Mac 应用暂存位置已经存在。');
      if (!supportsArm64(fsImpl.readFileSync(source.executable))) throw Error('请选择支持 Apple Silicon 的官方 Notion，不能使用 Intel 专用客户端。');
      // Check the installed source before modifying the independent copy.
      run('/usr/bin/codesign', ['--verify', '--deep', '--strict', source.appRoot]);
      const sourceInfo = readPlist(path.join(source.appRoot, 'Contents', 'Info.plist'));
      if (sourceInfo.CFBundleIdentifier !== 'notion.id' || sourceInfo.ElectronTeamID !== 'LBQJ96FQ8D') throw Error('选择的应用不是已识别的官方 Notion。');
      // Verify the signing authority rather than trusting Info.plist alone.
      run('/usr/bin/codesign', ['--verify', '-R', '=anchor apple generic and certificate leaf[subject.OU] = "LBQJ96FQ8D"', source.appRoot]);
      const expected = sourceInfo.ElectronAsarIntegrity?.['Resources/app.asar'];
      if (expected && (expected.algorithm !== 'SHA256' || expected.hash !== headerHash(fsImpl.readFileSync(source.archive)))) throw Error('官方 Mac Notion ASAR 完整性检查失败。');
      validateBundleLinks(source.appRoot, fsImpl);
      fsImpl.mkdirSync(path.dirname(target.appRoot), { recursive: true });
      run('/usr/bin/ditto', [source.appRoot, target.appRoot]);
      validateBundleLinks(target.appRoot, fsImpl);
    },
    finalizeRuntime(layout) {
      const file = path.join(layout.appRoot, 'Contents', 'Info.plist');
      const info = readPlist(file);
      const set = (key, value) => plist(file, [Object.hasOwn(info, key) ? '-replace' : '-insert', key, '-string', value]);
      set('CFBundleDisplayName', 'SwitchNotion');
      set('CFBundleIdentifier', 'com.notionswitch.desktop');
      const brandIcon = path.join(__dirname, '..', 'app-icon.icns');
      if (fsImpl.existsSync(brandIcon)) {
        fsImpl.copyFileSync(brandIcon, path.join(layout.resources, 'SwitchNotion.icns'));
        set('CFBundleIconFile', 'SwitchNotion.icns');
      }
      for (const item of fsImpl.readdirSync(layout.resources, { withFileTypes: true })) {
        if (!item.isDirectory() || !item.name.endsWith('.lproj')) continue;
        const strings = path.join(layout.resources, item.name, 'InfoPlist.strings');
        if (!fsImpl.existsSync(strings)) fsImpl.writeFileSync(strings, '"CFBundleName" = "SwitchNotion";\n"CFBundleDisplayName" = "SwitchNotion";\n');
        else {
          const localized = readPlist(strings);
          for (const key of ['CFBundleName', 'CFBundleDisplayName']) plist(strings, [Object.hasOwn(localized, key) ? '-replace' : '-insert', key, '-string', 'SwitchNotion']);
        }
      }
      for (const key of ['CFBundleURLTypes', 'CFBundleDocumentTypes', 'ElectronTeamID']) if (Object.hasOwn(info, key)) plist(file, ['-remove', key]);
      // Preserve Electron integrity validation; update its expected header hash.
      const integrity = { ...info.ElectronAsarIntegrity, 'Resources/app.asar': { algorithm: 'SHA256', hash: headerHash(fsImpl.readFileSync(layout.archive)) } };
      syncFrameworkIntegrity(layout.appRoot, info.ElectronAsarIntegrity, integrity, fsImpl);
      plist(file, [Object.hasOwn(info, 'ElectronAsarIntegrity') ? '-replace' : '-insert', 'ElectronAsarIntegrity', '-json', JSON.stringify(integrity)]);
      // The official bundle's team-restricted entitlements cannot be carried
      // over to an ad-hoc signature. Re-sign the isolated copy without them.
      run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', layout.appRoot]);
      run('/usr/bin/codesign', ['--verify', '--deep', '--strict', layout.appRoot]);
    }
  };
}
module.exports = { createMacRuntime, validateBundleLinks, headerHash, supportsArm64, removeMacRuntimeDirectory, macRuntimeHealthFetch, launchMacApplication };
