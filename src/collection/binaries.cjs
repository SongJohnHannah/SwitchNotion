const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createHash, randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { download } = require('./network.cjs');
const { atomicJson } = require('./model.cjs');
const { run, workerEnvironment } = require('./process.cjs');
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;
const RETRY_INTERVAL = 60 * 60 * 1000;
function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
function stableAsset(release, pinned) {
  const [repo, , filename] = pinned;
  const version = release?.tag_name;
  const asset = release?.assets?.find(item => item.name === filename);
  if (release?.draft !== false || release.prerelease !== false || release.immutable !== true ||
      typeof version !== 'string' || !/^\d{4}\.\d{2}\.\d{2}$/.test(version) ||
      asset?.state !== 'uploaded' || asset.browser_download_url !== 'https://github.com/' + repo + '/releases/download/' + version + '/' + filename ||
      !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw Error('无法验证 yt-dlp 官方稳定版信息。');
  return [repo, version, filename, asset.digest.slice(7)];
}
const assets = {
  'win32-x64': {
    'yt-dlp': ['yt-dlp/yt-dlp', '2026.12.12', 'yt-dlp.exe', '4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6'],
    ffmpeg: ['eugeneware/ffmpeg-static', 'b6.1.1', 'ffmpeg-win32-x64.gz', '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77'],
    license: ['eugeneware/ffmpeg-static', 'b6.1.1', 'win32-x64.LICENSE', '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903'] },
  'darwin-arm64': {
    'yt-dlp': ['yt-dlp/yt-dlp', '2026.12.12', 'yt-dlp_macos', '1f5896e8d8f6a29c97ce1b9831923284cbe852d086a52b9d7286065e5bbed619'],
    ffmpeg: ['eugeneware/ffmpeg-static', 'b6.1.1', 'ffmpeg-darwin-arm64.gz', '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa'],
    license: ['eugeneware/ffmpeg-static', 'b6.1.1', 'darwin-arm64.LICENSE', 'cb48bf09a11f5fb576cddb0431c8f5ed0a60157a9ec942adffc13907cbe083f2'] }
};
function resolveBinary(name, directory, { platform = process.platform, env = process.env } = {}) {
  const extensions = platform === 'win32' ? ['.exe'] : [''];
  for (const dir of [directory, ...(env.PATH || '').split(platform === 'win32' ? ';' : ':'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
    if (!dir) continue;
    for (const ext of extensions) { const file = path.join(dir, name + ext); try { if (fs.statSync(file).isFile()) { if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK); return file; } } catch {} }
  }
  return null;
}
class CollectionBinaries {
  constructor({ root, platform = process.platform, arch = process.arch, downloadImpl = download, getProxy = () => '' } = {}) {
    Object.assign(this, { platform, arch, downloadImpl, getProxy }); this.directory = path.join(root, 'collection', 'bin'); this.preparation = Promise.resolve();
  }
  status() { return { supported: !!assets[this.platform + '-' + this.arch], downloader: !!this.find('yt-dlp'), ffmpeg: !!this.find('ffmpeg') }; }
  find(name) { return resolveBinary(name, this.directory, { platform: this.platform }); }
  async version(file, signal) {
    try { return (await run(file, ['--version'], { signal, timeout: 10000, env: workerEnvironment(this.directory) })).stdout.trim().match(/^\d{4}\.\d{2}\.\d{2}/)?.[0] || ''; }
    catch { signal?.throwIfAborted(); return ''; }
  }
  async ensureDownloader(options = {}) {
    return this.prepare({ ...options, downloaderOnly: true, checkUpdates: 'auto' });
  }
  prepare(options = {}) {
    const task = this.preparation.then(() => this.prepareAssets(options));
    this.preparation = task.catch(() => {}); return task;
  }
  async latest(pinned, signal) {
    const file = path.join(this.directory, randomUUID() + '.json');
    try {
      await this.downloadImpl('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', file, {
        signal: deadline(signal, 8000), maxBytes: 1024 ** 2, proxy: this.getProxy(), headers: { accept: 'application/vnd.github+json' }
      });
      return stableAsset(JSON.parse(fs.readFileSync(file, 'utf8')), pinned);
    } finally { try { fs.unlinkSync(file); } catch {} }
  }
  async prepareDownloader(pinned, output, { signal, progress, checkUpdates }) {
    const existing = this.find('yt-dlp');
    const local = existing && path.resolve(existing) === path.resolve(output);
    if (local && checkUpdates === 'auto' && this.readyUntil > Date.now()) return;
    // Collection workers require a standalone build. Other tools can reuse PATH.
    let installed = existing && (local || !checkUpdates) ? await this.version(existing, signal) : '';
    const state = path.join(this.directory, 'yt-dlp-update.json');
    if (checkUpdates === 'auto' && local && installed >= pinned[1]) {
      try {
        const saved = JSON.parse(fs.readFileSync(state, 'utf8'));
        if (saved.version === installed && Number.isFinite(saved.nextCheck) && saved.nextCheck > Date.now() && saved.nextCheck <= Date.now() + CHECK_INTERVAL) {
          this.readyUntil = saved.nextCheck;
          return;
        }
      } catch { /* First use or an unreadable timestamp: check again. */ }
    }
    let failed = false;
    if (checkUpdates) {
      progress('正在检查 yt-dlp 官方稳定版…');
      try {
        const latest = await this.latest(pinned, signal);
        signal?.throwIfAborted();
        if (latest[1] > pinned[1] && latest[1] > installed) {
          await this.install(latest, output, { signal: deadline(signal, 90000), progress, verifyVersion: true });
          installed = latest[1];
        }
      } catch {
        signal?.throwIfAborted();
        failed = true;
        progress('yt-dlp 更新未完成，将使用已验证的版本。');
      }
    }
    if (installed < pinned[1]) {
      await this.install(pinned, output, { signal, progress });
      installed = pinned[1];
    }
    if (!checkUpdates) return;
    this.readyUntil = Date.now() + (failed ? RETRY_INTERVAL : CHECK_INTERVAL);
    try { atomicJson(state, { version: installed, nextCheck: this.readyUntil, failed }); } catch { /* Cache is optional. */ }
    return failed ? 'yt-dlp 更新检查或安装未完成，继续使用 ' + installed + '，稍后自动重试。' : 'yt-dlp ' + installed + ' 已就绪。';
  }
  async prepareAssets({ signal, progress = () => {}, downloaderOnly = false, checkUpdates } = {}) {
    signal?.throwIfAborted();
    const selected = assets[this.platform + '-' + this.arch]; if (!selected) throw Error('收集组件支持 Windows x64 和 Apple Silicon Mac。');
    fs.mkdirSync(this.directory, { recursive: true });
    let updateMessage;
    for (const [name, asset] of Object.entries(selected)) {
      if (downloaderOnly && name !== 'yt-dlp') continue;
      const output = path.join(this.directory, name === 'license' ? 'FFMPEG-LICENSE.txt' : name + (this.platform === 'win32' ? '.exe' : ''));
      if (name === 'yt-dlp') {
        updateMessage = await this.prepareDownloader(asset, output, { signal, progress, checkUpdates });
        continue;
      }
      if (name === 'license' && !fs.existsSync(path.join(this.directory, 'ffmpeg' + (this.platform === 'win32' ? '.exe' : '')))) continue;
      if (name === 'license' && fs.existsSync(output) && createHash('sha256').update(fs.readFileSync(output)).digest('hex') === asset[3]) continue;
      if (name === 'ffmpeg' && this.find(name)) continue;
      await this.install(asset, output, { signal, progress, name });
    }
    return { ...this.status(), ...(updateMessage ? { updateMessage } : {}) };
  }
  async install([repository, version, filename, digest], output, { signal, progress, name = 'yt-dlp', verifyVersion = false }) {
    progress('正在下载并校验 ' + name + '…');
    const temporary = path.join(this.directory, randomUUID() + '.download');
    const ready = output + '.' + randomUUID() + '.ready' + (verifyVersion && this.platform === 'win32' ? '.exe' : '');
    try {
      await this.downloadImpl(`https://github.com/${repository}/releases/download/${version}/${filename}`, temporary, { signal, maxBytes: 200 * 1024 ** 2, proxy: this.getProxy() });
      const hasher = createHash('sha256'); for await (const chunk of fs.createReadStream(temporary)) hasher.update(chunk);
      if (hasher.digest('hex') !== digest) throw Error('收集组件校验失败，未安装下载文件。');
      if (filename.endsWith('.gz')) { await pipeline(fs.createReadStream(temporary), zlib.createGunzip(), fs.createWriteStream(ready, { mode: 0o700 }), { signal }); }
      else fs.copyFileSync(temporary, ready);
      if (this.platform !== 'win32' && name !== 'license') fs.chmodSync(ready, 0o700);
      if (verifyVersion && await this.version(ready, signal) !== version) throw Error('yt-dlp 新版启动检查失败。');
      signal?.throwIfAborted();
      fs.renameSync(ready, output);
    } finally { for (const file of [temporary, ready]) try { fs.unlinkSync(file); } catch {} }
  }
}
module.exports = { CollectionBinaries, resolveBinary, assets };
