const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createDesktopPlatform } = require('./platform/index.cjs');
const { ClientUpdate } = require('./client-update.cjs');
const checklist = require('./update-checklist.cjs');
function upgradeVersion({ compatible, available, held, originalVersion, prototypeVersion }) {
  if (!compatible || !available || held) return;
  if (![originalVersion, prototypeVersion].every(version => /^\d+\.\d+\.\d+$/.test(version))) return;
  if (originalVersion.localeCompare(prototypeVersion, 'en', { numeric: true }) > 0) return originalVersion;
}
class UpdateService {
  constructor({ root, projectDirectory = process.env.NOTION_SWITCH_PROJECT || path.resolve(root, '..'), platform = createDesktopPlatform(), isBusy = () => false, getCompatibility = () => ({}), onRestart = () => {}, spawnImpl = spawn, load, clientUpdates } = {}) {
    this.platform = platform;
    if (!path.isAbsolute(projectDirectory)) throw Error('项目目录必须是绝对路径。');
    this.projectDirectory = projectDirectory;
    this.root = root; this.isBusy = isBusy; this.getCompatibility = getCompatibility; this.onRestart = onRestart; this.spawnImpl = spawnImpl; this.updating = false;
    try { this.loadedAdapterHash = JSON.parse(fs.readFileSync(path.join(root, 'prepared.json'), 'utf8')).adapterHash; } catch {}
    this.clientUpdates = clientUpdates || new ClientUpdate({ root, projectDirectory });
    this.load = load || (() => import(pathToFileURL(path.join(this.projectDirectory, 'scripts', 'runtime-update.mjs')).href));
    // Resume postponed tests after a desktop restart, even with Settings closed.
    if (platform.id === 'win32') {
      const timer = setInterval(() => void this.retryGpu().catch(() => {}), 60000);
      timer.unref();
    }
  }
  async retryGpu() {
    const report = checklist.readChecklist(this.root);
    if (!report?.rows.some(row => row.id === 'gpu' && row.auto === 'waiting') || this.validationActive() || this.isBusy()) return;
    const { gpuCapacity, gpuWaitReason } = require('./speech/gpu-capacity.cjs');
    if (gpuWaitReason(await gpuCapacity()) || this.validationActive() || this.isBusy()) return;
    this.updating = true;
    try { await this.startWorker('client-gpu', [report.id]); }
    catch { this.updating = false; }
  }
  validationActive() {
    if (this.updating) return true;
    const last = this.clientUpdates.last?.();
    if (!['testing', 'applying'].includes(last?.status)) return false;
    const pid = checklist.readChecklist(this.root)?.worker;
    if (!Number.isSafeInteger(pid) || pid < 1) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  async request(action, input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !['update.status', 'update.apply', 'update.rollback', 'update.client', 'update.checklist', 'update.checklist.mark'].includes(action) ||
      (action === 'update.checklist.mark' ? Object.keys(input).length !== 3 :
        action === 'update.client' ? Object.keys(input).some(key => !['ai', 'page'].includes(key) || typeof input[key] !== 'boolean') : Object.keys(input).length)) return { ok: false, error: '无法识别这项更新操作。' };
    try {
      if (action === 'update.checklist' || action === 'update.checklist.mark') {
        const last = this.clientUpdates.last();
        const marking = action === 'update.checklist.mark';
        if (marking && this.validationActive()) throw Error('更新检查仍在进行。');
        const report = marking ? checklist.markChecklist(this.root, input, last) : checklist.readChecklist(this.root);
        return { ok: true, result: { report, last, active: this.validationActive() } };
      }
      if (action === 'update.client') return await this.updateClient(input);
      const module = await this.load();
      if (action === 'update.status') {
        const value = module.updateStatus({ root: this.root, platform: this.platform }), ui = this.getCompatibility();
        const client = await this.clientUpdates.status(); client.needsRestart = await this.needsClientRestart(module);
        client.upgradeVersion = upgradeVersion(value);
        return { ok: true, result: { ...value, client, openOnStartup: process.env.NOTION_SWITCH_UPDATE_VIEW === '1', clientCompatible: !ui.unsupportedAssets?.length,
          automaticCompatibility: { enabled: true, checked: new Set([...(ui.adaptedAssets || []), ...(ui.unsupportedAssets || [])]).size,
            passed: ui.adaptedAssets?.length || 0, adapted: ui.automaticAssets?.length || 0, blocked: ui.unsupportedAssets?.length || 0 },
          ...(value.compatible && ui.unsupportedAssets?.length ? { message: '检测到网页模块的实质变化，已暂停不兼容的接管。请更新 Switch Notion；客户端回退不一定能恢复独立更新的网页模块。' } : {}) } };
      }
      this.platform.requireCapability('prepareRuntime');
      if (this.validationActive() || this.isBusy()) throw Error('AI 或登录同步正在进行，请等待完成或停止后再更新。');
      const status = module.updateStatus({ root: this.root, platform: this.platform });
      if (action === 'update.apply' && !status.compatible) throw Error(status.message);
      if (action === 'update.rollback' && !status.previousVersion) throw Error('尚无可恢复的上一个版本。');
      this.updating = true;
      try { await this.startWorker(action === 'update.rollback' ? 'rollback' : 'update'); }
      catch { this.updating = false; throw Error('更新组件无法启动，当前原型保持运行。请通过项目内启动入口重试。'); }
      this.onRestart();
      return { ok: true, result: { message: action === 'update.rollback' ? '即将退出原型并恢复上一个版本，随后自动打开配置。' : '即将退出原型并同步更新，随后自动打开配置。登录、密钥和历史保留。' } };
    } catch (error) { return { ok: false, error: /(?:sk-|ntn_|secret_)[\w-]{8}/.test(error.message || '') ? '更新未完成，已保留现有原型。' : error.message }; }
  }
  async needsClientRestart(module) {
    if (!this.loadedAdapterHash) return false;
    module ||= await this.load();
    return typeof module.adapterHash === 'function' && module.adapterHash(this.projectDirectory) !== this.loadedAdapterHash;
  }
  async updateClient(options) {
    this.platform.requireCapability('prepareRuntime');
    if (this.validationActive() || this.isBusy()) throw Error('录音、AI 或其他任务正在进行，请结束后再更新。');
    this.updating = true;
    try {
      let plan, target;
      // A broken or missing official installation must not prevent adapter repairs.
      try {
        const module = await this.load();
        target = upgradeVersion(module.updateStatus({ root: this.root, platform: this.platform }));
      } catch {}
      try { plan = await this.clientUpdates.prepare(); }
      catch (error) {
        if (error.code === 'LOCAL_CHANGES' || target && error.code === 'FETCH_FAILED') {
          plan = { before: error.head, after: error.head, local: true };
        } else if (target && (await this.clientUpdates.status()).supported === false) {
          // Standalone packages have no Git checkout or source test suite.
          if (this.isBusy()) throw Error('录音或其他任务正在进行，请结束后再更新。');
          await this.startWorker('update');
          this.onRestart();
          return { ok: true, result: { message: '当前安装无法拉取代码，正在将原型升级至 ' + target + '。' } };
        } else throw error;
      }
      const revisions = [plan.before, plan.after];
      const probes = options.ai && options.page ? 'both' : options.ai ? 'ai' : options.page ? 'page' : '';
      if (probes || target) revisions.push(probes);
      if (target) revisions.push(target);
      const checkOnly = plan.local || !plan.available && !await this.needsClientRestart();
      if (this.isBusy()) throw Error('请先结束正在进行的录音或任务，再点击更新。');
      if (checkOnly) {
        const retry = !target && !plan.local && checklist.retryPlan(checklist.readChecklist(this.root), probes);
        if (retry && !retry.count) {
          this.clientUpdates.save('checked', retry.message, plan, 100);
          this.updating = false;
          return { ok: true, result: { message: retry.message } };
        }
        const message = retry ? retry.message : (plan.local ? '保留本地代码，未拉取更新。' : '代码已是最新。') +
          (target ? '测试通过后将原型升级至 ' + target + ' 并重启。' : '正在检测当前版本。');
        this.clientUpdates.save('testing', message, plan, 0);
        await this.startWorker(plan.local ? 'client-local' : 'client-check', revisions);
        return { ok: true, result: { message } };
      }
      await this.startWorker('client-live', revisions);
      return { ok: true, result: { message: target ? '测试通过后将同时更新代码并将原型升级至 ' + target + '。' : '更新已下载。请查看功能检查进度，自动测试通过后会重启。' } };
    } catch (error) {
      this.updating = false; this.clientUpdates.save('blocked', error.message); throw error;
    }
  }
  startWorker(mode, revisions = []) {
    this.platform.requireCapability('prepareRuntime');
    const { nodeExecutable } = JSON.parse(fs.readFileSync(path.join(this.root, 'launcher.local.json'), 'utf8'));
    if (!this.platform.isNodeExecutable(nodeExecutable)) throw Error('Node unavailable');
    const script = path.join(this.projectDirectory, 'scripts', 'update-helper.mjs');
    return new Promise((resolve, reject) => {
      // The desktop cwd is inside runtime. Inheriting it would make this
      // surviving worker lock the directory it is about to replace on Windows.
      const child = this.spawnImpl(nodeExecutable, [script, mode, String(process.pid), ...revisions], { cwd: this.projectDirectory,
        env: { ...process.env, NOTION_SWITCH_ROOT: this.root, NOTION_SWITCH_PROJECT: this.projectDirectory },
        windowsHide: true, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      let done = false;
      const live = mode === 'client-live' || (mode === 'client-check' || mode === 'client-local') && !!revisions[3];
      const finish = ok => {
        if (done) return;
        done = true; clearTimeout(timer);
        child.removeAllListeners('message'); child.removeAllListeners('exit'); child.on('error', () => {});
        if (ok && (live || mode === 'client-gpu' || mode === 'client-local' || mode === 'client-check')) {
          if (live) child.once('message', value => {
            if (value?.restart !== true || !child.connected) return;
            const allowed = !this.isBusy();
            child.send({ restart: allowed }, error => { if (allowed && !error) this.onRestart(); });
          });
          child.once('exit', () => {
            this.updating = false;
            const last = this.clientUpdates.last?.();
            if (mode === 'client-gpu') {
              const latest = checklist.readChecklist(this.root);
              const gpu = latest?.rows.find(row => row.id === 'gpu');
              if (latest?.id !== revisions[0] || !gpu) return;
              if (gpu.auto === 'running') {
                checklist.recordResult(gpu, { auto: 'failed', detail: 'GPU 复测中断' });
                checklist.saveChecklist(this.root, latest);
              }
              if (last && ['applied', 'checked'].includes(last.status)) {
                const problems = latest.rows.some(row => row.unresolved || row.manual === 'failed');
                this.clientUpdates.save(last.status, 'GPU 复测结束。' + (problems ? '有待修复项，请查看功能清单。' : '请查看功能清单。'), last, 100);
              }
              return;
            }
            if (['applying', 'testing', 'downloaded'].includes(last?.status)) this.clientUpdates.save('blocked', '更新检查中断，请重新尝试。', last);
          });
        } else if (child.connected) child.disconnect();
        child.unref();
        ok ? resolve() : reject(Error('helper unavailable'));
      };
      const timer = setTimeout(() => finish(false), 10000);
      child.once('error', () => finish(false)); child.once('exit', () => finish(false)); child.once('message', value => finish(value?.ready === true));
    });
  }
}
module.exports = { UpdateService };
