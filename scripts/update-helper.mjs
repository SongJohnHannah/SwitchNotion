import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stateRoot, rollbackRuntime, updateStatus } from './runtime-update.mjs';
import platformModule from '../src/platform/index.cjs';
platformModule.createDesktopPlatform().requireCapability('prepareRuntime');

const mode = process.argv[2], parentPid = Number(process.argv[3]);
const checkOnly = mode === 'client-local' || mode === 'client-check';
const target = process.argv[7] || undefined;
if (target && !/^\d+\.\d+\.\d+$/.test(target)) throw Error('Invalid Notion version');
const live = mode === 'client-live' || checkOnly && !!target;
if ((!checkOnly && !['update', 'rollback', 'client', 'client-live', 'client-quota'].includes(mode)) || !Number.isSafeInteger(parentPid) || parentPid <= 0 || parentPid === process.pid || !process.connected) throw Error('Invalid update helper invocation');
const plan = mode === 'client' || live || checkOnly ? { before: process.argv[4], after: process.argv[5] } : null;
if (plan && ![plan.before, plan.after].every(value => /^[a-f\d]{40}$/.test(value || ''))) throw Error('Invalid client update revisions');
if (mode === 'client-quota' && !/^\d+-[a-f0-9]{16}\.js$/.test(process.argv[4])) throw Error('Invalid chat asset');
process.send({ ready: true });
if (mode === 'client-quota') {
  const { repairQuota } = await import('./update-repair.mjs');
  await repairQuota({ project: path.resolve(import.meta.dirname, '..'), root: stateRoot, asset: process.argv[4] });
  process.exit(0);
}
const alive = () => { try { process.kill(parentPid, 0); return true; } catch { return false; } };
async function waitForExit() {
  const until = Date.now() + 30000;
  while (alive() && Date.now() < until) await sleep(250);
  if (alive()) throw Error('原型尚未完全退出，请结束任务后重新更新。');
}
if (!live && !checkOnly) try { await waitForExit(); } catch {
  fs.writeFileSync(path.join(stateRoot, 'update-status.json'), JSON.stringify({ status: 'blocked', message: '原型尚未完全退出，更新未应用。请退出原型后重新启动。', checkedAt: new Date().toISOString() }));
  process.exit(1);
}
if (plan) {
  const { applyClientUpdate } = await import('./client-update-helper.mjs');
  const applied = await applyClientUpdate({ root: stateRoot, project: path.resolve(import.meta.dirname, '..'), plan,
    checkOnly, local: mode === 'client-local', external: process.argv[6], target,
    repair: (live || checkOnly) && process.argv[8] !== 'no-repair' && (async options => (await import('./update-repair.mjs')).repairUpdate(options)),
    finalize: async options => (await import('./update-validation.mjs')).finalizeStartup(options),
    validate: async options => (await import('./update-validation.mjs')).validateUpdate(options),
    ...(live ? { parentStillRunning: alive, async beforeRestart() {
      if (target && updateStatus().originalVersion !== target) throw Error('检测期间本机原版发生变化，请重新更新。');
      if (alive() && process.connected) {
        const allowed = await new Promise(resolve => {
          const reply = value => finish(value?.restart === true);
          const disconnected = () => finish(true);
          const finish = value => { clearTimeout(timer); process.off('message', reply); process.off('disconnect', disconnected); resolve(value); };
          const timer = setTimeout(() => finish(false), 10000);
          process.once('message', reply); process.once('disconnect', disconnected);
          process.send({ restart: true }, error => { if (error) finish(false); });
        });
        if (!allowed) throw Error('录音或其他任务正在进行，请结束后再更新。');
      }
      await waitForExit();
    } } : {}) });
  process.exit(applied ? 0 : 1);
}
if (mode === 'rollback') rollbackRuntime();
process.env.NOTION_SWITCH_FORCE_UPDATE = '0';
process.env.NOTION_SWITCH_SYNC_ORIGINAL = mode === 'update' ? '1' : '0';
process.env.NOTION_SWITCH_OPEN_SETTINGS = '1'; process.env.NOTION_SWITCH_UPDATE_VIEW = '1';
process.argv = [process.execPath, fileURLToPath(new URL('./start-desktop.mjs', import.meta.url))];
await import('./start-desktop.mjs');
