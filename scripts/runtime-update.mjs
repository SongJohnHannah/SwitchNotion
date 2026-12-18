import fs from './native-fs.mjs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import platformModule from '../src/platform/index.cjs';
import macRuntime from '../src/platform/macos-runtime.cjs';
import macAdapter from '../src/macos-adapter-loader.cjs';
import { inspectInstallation, installedElectronVersion } from './desktop-compat.mjs';
import { prependToEntry, assertSourceUnchanged } from './asar.mjs';

export const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const stateOverride = process.env.NOTION_SWITCH_ROOT;
if (stateOverride && !path.isAbsolute(stateOverride)) throw Error('运行资料目录必须是绝对路径。');
export const stateRoot = stateOverride || path.join(project, '.notion-switch', ...(process.platform === 'darwin' ? ['mac-arm64'] : []));
export const runtime = path.join(stateRoot, 'runtime');
export class DesktopSourceError extends Error {}
const { createDesktopPlatform } = platformModule;
const readJson = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
function writeJson(file, value) { fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2)); fs.renameSync(file + '.tmp', file); }
function local(root, name) {
  const base = path.resolve(root), target = path.resolve(base, name), relative = path.relative(base, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() || fs.lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('更新目录校验失败。');
  for (let cursor = path.dirname(target); cursor !== base; cursor = path.dirname(cursor)) if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('更新目录含链接，未移动文件。');
  return target;
}
function remove(root, name, platform) {
  const target = local(root, name); if (!fs.existsSync(target)) return;
  if (platform.id === 'darwin') macRuntime.removeMacRuntimeDirectory(target, { fsImpl: fs });
  else fs.rmSync(target, { recursive: true, force: true });
}
function move(root, from, to) {
  const source = local(root, from), target = local(root, to);
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(source, target); return; }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      if (attempt >= 20) throw Object.assign(Error('运行目录仍被占用或无法访问，未能完成更新或回退。请完全退出 NotionSwitch，并关闭使用该目录的终端或程序后重试。', { cause: error }), { code: error.code });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
function copyTree(source, target, excludedFile) {
  fs.cpSync(source, target, { recursive: true, filter: entry => {
    if (fs.lstatSync(entry).isSymbolicLink()) throw Error('安装目录含链接，保留现有原型。');
    return entry !== excludedFile && !path.basename(entry).startsWith('Uninstall');
  } });
}
function windowsExecutableState(file) {
  const { size, birthtimeMs, ctimeMs, mtimeMs } = fs.statSync(file);
  return { fingerprint: [size, birthtimeMs, ctimeMs, mtimeMs].join(':'), changedAt: Math.floor(Math.max(birthtimeMs, ctimeMs, mtimeMs)) };
}
function installedExecutableState(file) {
  const { size, mtimeMs } = fs.statSync(file);
  return { fingerprint: [size, mtimeMs].join(':'), modifiedAt: Math.floor(mtimeMs) };
}
function currentWindowsExecutable({ root, previous, sourceLayout, runtimeLayout, platform, sourceExecutable }) {
  if (typeof previous.source !== 'string' || !platform.samePath(previous.source, sourceLayout.appRoot)) return null;
  try {
    const preparedAt = Date.parse(previous.preparedAt);
    const executable = local(root, path.relative(root, runtimeLayout.executable));
    // The desktop archive and executable can be updated separately.
    const sourceMatches = previous.sourceExecutableFingerprint
      ? previous.sourceExecutableFingerprint === sourceExecutable.fingerprint
      : sourceExecutable.changedAt > 0 && sourceExecutable.changedAt <= preparedAt;
    const installed = installedExecutableState(executable);
    const installedMatches = previous.runtimeExecutableFingerprint
      ? previous.runtimeExecutableFingerprint === installed.fingerprint
      : installed.modifiedAt <= preparedAt;
    if (!Number.isFinite(preparedAt) || !sourceMatches || !installedMatches) return null;
    return executable;
  } catch {
    return null;
  }
}
function windowsBrandingMatches(root, runtimeLayout, files) {
  try {
    const adapter = path.join(path.relative(root, runtimeLayout.resources), 'notion-switch');
    return ['app-icon.ico', 'platform/windows.cjs', 'platform/windows-icon.ps1'].every(file => {
      const current = file.split('/').reduce((dir, name) => dir?.get(name), files);
      return Buffer.isBuffer(current) && current.equals(fs.readFileSync(local(root, path.join(adapter, file))));
    });
  } catch {
    return false;
  }
}
function readAdapterTree(dir, onFile, collect = true) {
  const files = collect ? new Map() : null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw Error('接管组件目录含链接。');
    const value = entry.isDirectory() ? readAdapterTree(file, onFile, collect) : fs.readFileSync(file);
    if (!entry.isDirectory()) onFile?.(file, value);
    files?.set(entry.name, value);
  }
  return files;
}
function readAdapter(sourceProject, collect = false) {
  const src = path.join(sourceProject, 'src');
  if (fs.lstatSync(src).isSymbolicLink()) throw Error('接管组件目录含链接。');
  const hash = createHash('sha256'), assets = createHash('sha256');
  const files = readAdapterTree(src, (file, bytes) => {
    const name = path.relative(sourceProject, file);
    hash.update(name).update(bytes);
    // Unknown modules participate by default. Local tools do not change
    // the upstream pages and scripts stored in Electron's HTTP cache.
    if (!/^src\/(?:collection|settings|speech\/windows-operator)\//.test(name.split(path.sep).join('/'))) {
      assets.update(name).update(bytes);
    }
  }, collect);
  const compatibility = fs.readFileSync(new URL('./desktop-compat.mjs', import.meta.url));
  return { files, adapterHash: hash.update(compatibility).digest('hex'), assetHash: assets.update(compatibility).digest('hex') };
}
export function adapterHash(sourceProject) { return readAdapter(sourceProject).adapterHash; }

// Only the offline adapter is writable. Never follow links or overwrite an
// existing inode (it may have another hard link outside the runtime).
function syncAdapterFiles(directory, files, existing = new Map()) {
  for (const [name, old] of existing) {
    const value = files.get(name);
    if (old instanceof Map ? value instanceof Map : Buffer.isBuffer(value) && old.equals(value)) continue;
    fs.rmSync(path.join(directory, name), { recursive: old instanceof Map });
  }
  for (const [name, value] of files) {
    const target = path.join(directory, name), old = existing.get(name);
    if (value instanceof Map) {
      if (!(old instanceof Map)) fs.mkdirSync(target);
      syncAdapterFiles(target, value, old instanceof Map ? old : undefined);
    } else if (!Buffer.isBuffer(old) || !old.equals(value)) fs.writeFileSync(target, value, { flag: 'wx' });
  }
}
function matchingWindowsBackup(root, current, backup, archive) {
  if (backup?.platform !== 'win32' || backup.pendingValidation !== false ||
      backup.sourceHash !== current.sourceHash || backup.source !== current.source ||
      !current.sourceExecutableFingerprint || backup.sourceExecutableFingerprint !== current.sourceExecutableFingerprint ||
      !current.runtimeExecutableFingerprint || backup.runtimeExecutableFingerprint !== current.runtimeExecutableFingerprint) return false;
  try {
    const exe = local(root, 'runtime-previous/Notion.exe');
    return installedExecutableState(exe).fingerprint === current.runtimeExecutableFingerprint &&
      ['runtime', 'runtime-previous'].every(name =>
        fs.lstatSync(local(root, name + '/resources/notion-switch')).isDirectory() &&
        !fs.existsSync(local(root, name + '/resources/app-update.yml')) &&
        fs.readFileSync(local(root, name + '/resources/app.asar')).equals(archive));
  } catch { return false; }
}

function updateWindowsAdapter(root, previous, files, verifySource) {
  const backup = 'runtime-previous/resources/notion-switch', directory = local(root, backup);
  const marker = local(root, 'runtime-previous.json'), prior = readJson(marker);
  // The two desktops are independent. Reuse only the offline adapter as
  // scratch space, retaining its old bytes until the exchange succeeds.
  const before = readAdapterTree(directory), moves = [];
  const rename = (from, to) => { move(root, from, to); moves.push([to, from]); };
  fs.unlinkSync(marker);
  try {
    syncAdapterFiles(directory, files, before);
    verifySource();
    // As in a full upgrade, a surviving Windows process with runtime as
    // its working directory must block the update, even without control.json.
    const locked = 'runtime-staging-' + randomUUID(), stage = 'adapter-staging-' + randomUUID();
    const offline = locked + '/resources/notion-switch';
    rename('runtime', locked);
    rename(backup, stage);
    rename(offline, backup);
    rename(stage, offline);
    rename(locked, 'runtime');
    writeJson(marker, previous);
  } catch (error) {
    for (const [from, to] of moves.reverse()) move(root, from, to);
    syncAdapterFiles(directory, before, readAdapterTree(directory));
    writeJson(marker, prior);
    throw error;
  }
}
function snapshotAdapter(root, sourceProject, hash, copy) {
  const target = local(root, path.join('adapters', hash));
  if (fs.existsSync(target)) {
    try { if (macAdapter.adapterDigest(target) === hash) return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const stage = 'adapter-staging-' + randomUUID(), temporary = local(root, stage);
  try {
    copy(path.join(sourceProject, 'src'), path.join(temporary, 'src'));
    fs.copyFileSync(new URL('./desktop-compat.mjs', import.meta.url), path.join(temporary, 'desktop-compat.mjs'));
    if (macAdapter.adapterDigest(temporary) !== hash) throw Error('接管组件复制校验失败。');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A damaged snapshot is repaired only while this runtime is stopped.
    fs.rmSync(target, { recursive: true, force: true }); fs.renameSync(temporary, target);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
export function previousRuntime({ root = stateRoot } = {}) {
  const current = readJson(local(root, 'prepared.json')), adapter = readJson(local(root, 'adapter-previous.json'));
  if (current?.updateKind === 'adapter' && current.previousAdapterHash === adapter?.adapterHash &&
      current.sourceHash === adapter?.sourceHash && current.macBootstrapHash === adapter?.macBootstrapHash) return adapter;
  return readJson(local(root, 'runtime-previous.json'));
}
export function sourceDirectory(root = stateRoot, platform = createDesktopPlatform()) {
  const saved = readJson(local(root, 'prepared.json'));
  return platform.discoverInstallation(root)?.appRoot || saved?.source;
}
export function updateStatus({ root = stateRoot, platform = createDesktopPlatform(), source = sourceDirectory(root, platform) } = {}) {
  const prepared = readJson(local(root, 'prepared.json')), last = readJson(local(root, 'update-status.json')), previous = previousRuntime({ root });
  let candidate, error;
  try {
    platform.requireCapability('prepareRuntime');
    if (!source) throw Error('未找到完整的官方 Notion 安装。');
    candidate = inspectInstallation(platform, platform.installationLayout(source)).build;
  }
  catch (e) { error = e.message; }
  const held = last?.heldHash && last.heldHash === candidate?.hash;
  return { platform: platform.id, capabilities: platform.capabilities, prototypeVersion: prepared?.version || '未准备', originalVersion: candidate?.version || '无法识别', available: !!candidate && candidate.hash !== prepared?.sourceHash, compatible: !!candidate, previousVersion: previous?.version, held: !!held,
    message: error || (held ? '已保留上一个可用版本。需要重新尝试时点击“同步原版 Notion 并重启”。' : candidate?.hash !== prepared?.sourceHash ? platform.id === 'darwin' ? '检测到原版更新，已保留当前版本。点击“同步原版 Notion 并重启”后升级；Mac 可能要求重新授权录音。' : '检测到原版更新，下次完全退出并启动原型时自动同步。' : '当前已与本机原版 Notion 同步。'), lastResult: last?.message, lastStatus: last?.status, checkedAt: new Date().toISOString() };
}
export function rollbackRuntime({ root = stateRoot, platform = createDesktopPlatform(), holdHash, reason = '已恢复上一个原型版本。' } = {}) {
  platform.requireCapability('prepareRuntime');
  const rejected = readJson(local(root, 'prepared.json'));
  const prior = previousRuntime({ root });
  if (!prior) throw Error('尚无可恢复的上一个版本。');
  if (rejected?.updateKind === 'adapter' && rejected.previousAdapterHash === prior.adapterHash && rejected.sourceHash === prior.sourceHash && rejected.macBootstrapHash === prior.macBootstrapHash) {
    const directory = local(root, path.join('adapters', prior.adapterHash));
    if (macAdapter.adapterDigest(directory) !== prior.adapterHash) throw Error('上一个接管组件完整性检查失败。');
    writeJson(local(root, 'prepared.json'), { ...prior, updateKind: 'runtime', pendingValidation: false });
    writeJson(local(root, 'update-status.json'), { status: 'restored', message: reason, heldAdapterHash: rejected.adapterHash, checkedAt: new Date().toISOString() });
    fs.unlinkSync(local(root, 'adapter-previous.json')); return prior;
  }
  if (!fs.existsSync(local(root, 'runtime-previous'))) throw Error('尚无可恢复的上一个版本。');
  const discarded = 'runtime-discarded-' + randomUUID();
  if (fs.existsSync(local(root, 'runtime'))) move(root, 'runtime', discarded);
  try { move(root, 'runtime-previous', 'runtime'); }
  catch (error) { if (fs.existsSync(local(root, discarded))) move(root, discarded, 'runtime'); throw error; }
  writeJson(local(root, 'prepared.json'), { ...prior, pendingValidation: false });
  writeJson(local(root, 'update-status.json'), { status: 'restored', message: reason, heldHash: holdHash || rejected?.sourceHash,
    ...(rejected?.macBootstrapHash || (platform.id === 'win32' && rejected?.sourceHash === prior.sourceHash)
      ? { heldAdapterHash: rejected.adapterHash } : {}), checkedAt: new Date().toISOString() });
  fs.unlinkSync(local(root, 'runtime-previous.json')); remove(root, discarded, platform);
  return prior;
}
export function acceptRuntime({ root = stateRoot, platform = createDesktopPlatform() } = {}) {
  platform.requireCapability('prepareRuntime');
  const file = local(root, 'prepared.json'), current = readJson(file);
  if (current) { writeJson(file, { ...current, pendingValidation: false }); writeJson(local(root, 'update-status.json'), { status: 'applied', message: '原型已同步，启动检查通过。', checkedAt: new Date().toISOString() }); }
}
export function prepareRuntime({ root = stateRoot, platform = createDesktopPlatform(), source, sourceProject = project, force = false, syncOriginal = false, copy = copyTree } = {}) {
  // Gate before mkdir, copying or rollback; discovery alone is not Mac support.
  platform.requireCapability('prepareRuntime');
  source ||= sourceDirectory(root, platform);
  fs.mkdirSync(root, { recursive: true });
  const control = readJson(local(root, 'control.json'));
  if (Number.isSafeInteger(control?.pid) && control.pid > 0) {
    let running = true; try { process.kill(control.pid, 0); } catch (error) { if (error.code === 'ESRCH') running = false; }
    if (running && platform.processMatchesExecutable?.(control.pid, platform.runtimeLayout(local(root, 'runtime')).executable) === false) running = false;
    if (running) throw Error('原型尚未退出，未替换运行文件。请退出原型后重新启动。');
  }
  const marker = local(root, 'prepared.json'); let previous = readJson(marker);
  if (previous?.platform && previous.platform !== platform.id) throw Error('运行目录属于其他操作系统，请使用此电脑上的独立运行目录。');
  const validatedPrevious = previousRuntime({ root });
  if (previous?.pendingValidation && validatedPrevious && !validatedPrevious.pendingValidation) { rollbackRuntime({ root, platform, reason: '上次更新未完成启动验证，已自动恢复。' }); previous = readJson(marker); }
  const sourceLayout = source && platform.installationLayout(path.resolve(source)), originalPath = sourceLayout?.archive;
  const runtimeLayout = platform.runtimeLayout(local(root, 'runtime'));
  const canReuse = () => fs.existsSync(runtimeLayout.executable) && fs.existsSync(runtimeLayout.archive);
  if (source) {
    const relative = path.relative(path.resolve(root), path.resolve(source));
    if (!relative || !relative.startsWith('..') && !path.isAbsolute(relative)) throw Error('更新源不能位于原型资料目录中。');
  }
  let stage, installed = false;
  try {
    const { adapterHash: adapter, assetHash, files } = readAdapter(sourceProject, platform.id === 'win32'), last = readJson(local(root, 'update-status.json'));
    const explicitSync = syncOriginal || force;
    const mac = platform.id === 'darwin', bootstrap = mac && createHash('sha256').update(fs.readFileSync(path.join(sourceProject, 'src/macos-adapter-loader.cjs'))).digest('hex');
    const sameBootstrap = mac && previous?.macBootstrapHash === bootstrap && canReuse() && path.basename(runtimeLayout.appRoot) === 'SwitchNotion.app' &&
      fs.existsSync(path.join(runtimeLayout.resources, 'notion-switch/macos-adapter-loader.cjs')) &&
      createHash('sha256').update(fs.readFileSync(path.join(runtimeLayout.resources, 'notion-switch/macos-adapter-loader.cjs'))).digest('hex') === bootstrap;
    let original, build, installed, sourceError;
    try {
      if (!sourceLayout || !platform.findInstallation(source, root)) throw Error('未找到完整的官方 Notion 安装，保留现有原型。');
      ({ original, build, installed } = inspectInstallation(platform, sourceLayout));
    } catch (error) {
      // An incompatible official update must not prevent fixes to an already
      // working, unchanged Mac bundle. Explicit upgrades still fail closed.
      if (!sameBootstrap || explicitSync) throw new DesktopSourceError(error.message);
      sourceError = error; build = { hash: previous.sourceHash, version: previous.version };
    }
    const deferred = mac && previous && (sourceError || previous.sourceHash !== build.hash) && !explicitSync && canReuse();
    if (!explicitSync && mac && last?.heldAdapterHash === adapter && canReuse()) return { ...previous, updateStatus: 'held', message: last.message };
    if (deferred && !sameBootstrap) return { ...previous, updateStatus: 'deferred', message: '已保留当前 Mac 客户端，确认更新后再升级。' };
    if (sameBootstrap && (previous.sourceHash === build.hash || deferred)) {
      snapshotAdapter(root, sourceProject, adapter, copy);
      if (previous.adapterHash === adapter) return { ...previous, updateStatus: deferred ? 'deferred' : 'current' };
      writeJson(local(root, 'adapter-previous.json'), previous);
      const prepared = { ...previous, adapterHash: adapter, assetHash, previousAdapterHash: previous.adapterHash, updateKind: 'adapter', preparedAt: new Date().toISOString(), pendingValidation: true };
      writeJson(local(root, 'update-status.json'), { status: 'prepared', message: '已更新接管组件，正在验证启动；Mac 应用签名保持不变。', checkedAt: new Date().toISOString() });
      writeJson(marker, prepared);
      return { ...prepared, updateStatus: 'prepared', signaturePreserved: true };
    }
    if (!explicitSync && last?.heldHash === build.hash && (previous?.adapterHash === adapter || last.heldAdapterHash === adapter) && canReuse()) return { ...previous, updateStatus: 'held', message: last.message };
    const windows = platform.id === 'win32', sameBuild = !force && previous?.sourceHash === build.hash && canReuse();
    const sourceExecutable = windows ? windowsExecutableState(sourceLayout.executable) : null;
    const existingExecutable = windows && sameBuild ? currentWindowsExecutable({ root, previous, sourceLayout, runtimeLayout, platform, sourceExecutable }) : null;
    if (!mac && sameBuild && previous.adapterHash === adapter && (!windows || existingExecutable)) return { ...previous, updateStatus: 'current' };
    if (mac) snapshotAdapter(root, sourceProject, adapter, copy);
    const reusedExecutable = existingExecutable && previous.pendingValidation === false && windowsBrandingMatches(root, runtimeLayout, files);
    const prefix = mac ? 'require(require("node:path").join(process.resourcesPath,"notion-switch","macos-adapter-loader.cjs")).loadMacAdapter();\n' : 'require(require("node:path").join(process.resourcesPath,"notion-switch","desktop-hook.cjs"));\n';
    const archive = prependToEntry(original, build.entry, prefix);
    const verifySource = () => {
      assertSourceUnchanged(originalPath, build.hash);
      if (installedElectronVersion(platform, sourceLayout) !== installed) throw Error('官方 Notion Electron 版本在准备期间发生变化，请重试。');
      if (windows && windowsExecutableState(sourceLayout.executable).fingerprint !== sourceExecutable.fingerprint) throw Error('官方 Notion 可执行文件在准备期间发生变化，请重试。');
    };
    if (reusedExecutable && matchingWindowsBackup(root, previous, validatedPrevious, archive)) {
      updateWindowsAdapter(root, previous, files, verifySource);
      installed = true;
      const prepared = { ...previous, adapterHash: adapter, assetHash, preparedAt: new Date().toISOString(), pendingValidation: true };
      writeJson(marker, prepared);
      writeJson(local(root, 'update-status.json'), { status: 'prepared', message: '已更新接管组件，正在验证启动。', checkedAt: new Date().toISOString() });
      return { ...prepared, updateStatus: 'prepared', sourceArchiveUnchanged: true, executableReused: true, adapterOnly: true };
    }
    const copyInstallation = reusedExecutable ? (from, to) => {
      copy(from, to, sourceLayout.executable);
      fs.copyFileSync(existingExecutable, path.join(to, path.basename(sourceLayout.executable)));
    } : copy;
    stage = 'runtime-staging-' + randomUUID(); const target = local(root, stage);
    const staged = platform.stageInstallation({ source: sourceLayout, container: target, copy: copyInstallation });
    if (installedElectronVersion(platform, staged) !== installed) throw Error('暂存的 Notion Electron 版本不一致，保留现有原型。');
    if (mac) { fs.mkdirSync(path.join(staged.resources, 'notion-switch'), { recursive: true }); fs.copyFileSync(path.join(sourceProject, 'src/macos-adapter-loader.cjs'), path.join(staged.resources, 'notion-switch/macos-adapter-loader.cjs')); }
    else if (windows && copy === copyTree) {
      const directory = path.join(staged.resources, 'notion-switch');
      fs.mkdirSync(directory);
      syncAdapterFiles(directory, files);
    } else copy(path.join(sourceProject, 'src'), path.join(staged.resources, 'notion-switch'));
    // The official installer can rewrite normal Notion shortcuts and install
    // into the clone. Only our own updater may replace this isolated runtime.
    fs.rmSync(path.join(staged.resources, 'app-update.yml'), { force: true });
    fs.writeFileSync(staged.archive, archive);
    if (!reusedExecutable) platform.finalizeRuntime(staged);
    verifySource();
    const runtimeExecutableFingerprint = windows ? installedExecutableState(staged.executable).fingerprint : undefined;
    remove(root, 'runtime-previous', platform); if (fs.existsSync(local(root, 'runtime-previous.json'))) fs.unlinkSync(local(root, 'runtime-previous.json'));
    if (fs.existsSync(local(root, 'runtime'))) { move(root, 'runtime', 'runtime-previous'); if (previous) writeJson(local(root, 'runtime-previous.json'), previous); }
    try { move(root, stage, 'runtime'); installed = true; }
    catch (error) { if (fs.existsSync(local(root, 'runtime-previous'))) move(root, 'runtime-previous', 'runtime'); throw error; }
    const prepared = { platform: platform.id, version: build.version, source: sourceLayout.appRoot, sourceHash: build.hash, adapterHash: adapter, assetHash,
      ...(windows ? { sourceExecutableFingerprint: sourceExecutable.fingerprint, runtimeExecutableFingerprint } : {}),
      ...(mac ? { macBootstrapHash: bootstrap, updateKind: 'runtime' } : {}),
      compatibility: build.compatibility, preparedAt: new Date().toISOString(), runtime: local(root, 'runtime'), pendingValidation: true };
    writeJson(marker, prepared);
    writeJson(local(root, 'update-status.json'), { status: 'prepared', message: '已同步原版更新，正在验证启动。', checkedAt: new Date().toISOString() });
    return { ...prepared, updateStatus: 'prepared', sourceArchiveUnchanged: true, ...(reusedExecutable ? { executableReused: true } : {}) };
  } catch (error) {
    if (installed && fs.existsSync(local(root, 'runtime-previous.json'))) rollbackRuntime({ root, platform, reason: '更新失败，已恢复原型。' });
    if (stage) remove(root, stage, platform);
    const message = /(?:sk-|ntn_|secret_)/.test(error.message) ? '更新未完成，保留现有原型。' : error.message;
    writeJson(local(root, 'update-status.json'), { status: 'blocked', message, checkedAt: new Date().toISOString() });
    if (previous && canReuse()) return { ...previous, updateStatus: 'blocked', message };
    if (error instanceof DesktopSourceError) throw new DesktopSourceError(message);
    throw Error(message);
  }
}
