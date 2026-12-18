import path from 'node:path';
import vm from 'node:vm';
import fs from './native-fs.mjs';
import { readArchive, sha256 } from './asar.mjs';
import windowsModule from '../src/platform/windows.cjs';
import platformModule from '../src/platform/index.cjs';

export const reviewedBuilds = windowsModule.reviewedBuilds;
export function assertReviewedBuild(version, hash) {
  if (!reviewedBuilds[version] || reviewedBuilds[version] !== hash) throw Error('Unreviewed Notion build.');
}
// Windows Notion 7.48.0 omits devDependencies from its packaged manifest.
// The version file belongs to the installation, not the running launcher.
export function installedElectronVersion(platform, layout, fsImpl = fs) {
  if (platform.id !== 'win32') return undefined;
  const file = path.join(layout.appRoot, 'version');
  try {
    const stat = fsImpl.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isFile() && stat.size <= 64) return fsImpl.readFileSync(file, 'utf8').trim();
  } catch {}
  throw Error('无法确认 Notion Electron 版本，保留现有原型。');
}

export function inspectInstallation(platform, layout, fsImpl = fs, inspect = inspectDesktop) {
  const original = fsImpl.readFileSync(layout.archive);
  const installed = installedElectronVersion(platform, layout, fsImpl);
  return { original, installed, build: inspect(original, platform.compatibility, layout.appRoot, installed) };
}

export function inspectDesktop(original, policy = platformModule.createDesktopPlatform().compatibility, appRoot, installed) {
  if (!policy.enabled) throw Error('此平台的 Notion 安装校验尚未审核，保留现有运行文件。');
  const reviewed = policy.reviewedBuilds;
  const hash = sha256(original), archive = readArchive(original), pkg = JSON.parse(archive.read('package.json'));
  if (reviewed[pkg.version] && reviewed[pkg.version] !== hash) throw Error('已识别版本的安装文件校验不一致，保留现有原型。');
  if (pkg.name !== 'Notion' || pkg.productName !== 'Notion' || !policy.versionPattern.test(pkg.version || '')) throw Error('Notion 主版本或安装结构已变化，保留现有原型。');
  const main = pkg.main?.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!main || path.posix.isAbsolute(main) || main.split('/').includes('..') || !main.startsWith('.webpack/main')) throw Error('Notion 启动入口已变化，保留现有原型。');
  const entry = [main, main + '.js', main + '/index.js'].find(name => archive.entry(name)?.size && !archive.entry(name).files);
  if (!entry) throw Error('无法识别 Notion 启动入口，保留现有原型。');
  const source = archive.read(entry).toString('utf8');
  // Electron emits session-created, and only the adapter needs to subscribe.
  // Check the integration boundaries that are present in Notion's main bundle.
  for (const token of ['"electron"', 'web-contents-created', 'protocol.handle', 'session.fromPartition', 'whenReady', 'notion.com']) {
    if (!source.includes(token)) throw Error('Notion 所需接入点已变化，保留现有原型。');
  }
  const declared = pkg.devDependencies?.electron ?? (appRoot ? policy.readElectronVersion?.(appRoot) : undefined);
  const versions = [declared, installed].filter(value => value !== undefined);
  if (!versions.length || versions.some(value => typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value))) {
    throw Error('无法确认 Notion Electron 版本，保留现有原型。');
  }
  if (versions.some(value => !policy.electronPattern.test(value))) throw Error('Notion Electron 主版本已变化，保留现有原型。');
  if (declared && installed && declared !== installed) throw Error('Notion Electron 版本信息不一致，保留现有原型。');
  new vm.Script(source, { filename: entry });
  return { version: pkg.version, hash, entry, compatibility: reviewed[pkg.version] ? 'reviewed' : 'structural' };
}
