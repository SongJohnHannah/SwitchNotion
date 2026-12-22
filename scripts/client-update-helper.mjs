import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import clientModule from '../src/client-update.cjs';
import { runProjectTests } from './client-tests.mjs';
import { updatePlatform } from './update-platform.mjs';
import { launchLock } from './launch-lock.mjs';
import checklist from '../src/update-checklist.cjs';

function startProject(project, root, checking, target) {
  return new Promise((resolve, reject) => {
    const log = fs.openSync(path.join(root, 'client-update-launch.log'), 'a', 0o600);
    // Always use a fresh Node process: modules imported before the Git update
    // must not keep the old updater cached while preparing the new code.
    const child = spawn(process.execPath, [path.join(project, 'scripts/start-desktop.mjs')], { cwd: project, windowsHide: true,
      env: { ...process.env, NOTION_SWITCH_ROOT: root, NOTION_SWITCH_PROJECT: project,
        NOTION_SWITCH_FORCE_UPDATE: '0', NOTION_SWITCH_SYNC_ORIGINAL: target ? '1' : '0', NOTION_SWITCH_OPEN_SETTINGS: '1', NOTION_SWITCH_UPDATE_VIEW: '1', NOTION_SWITCH_CLIENT_UPDATE: checking ? '1' : '0' },
      stdio: ['ignore', log, log] });
    fs.closeSync(log);
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(Error('新代码未通过启动检查。')));
  });
}
export async function applyClientUpdate({ project, root, plan, client = new clientModule.ClientUpdate({ projectDirectory: project, root }),
  checkOnly = false, local = false, external, validate, target,
  start = (checking, version) => startProject(project, root, checking, version), runTests = runProjectTests, beforeRestart, parentStillRunning = () => false }) {
  const restart = !checkOnly || !!target;
  let changed = false, release, report, retry;
  try {
    updatePlatform();
    release = launchLock(root);
    if (checkOnly) {
      if (plan.before !== plan.after || (await client.inspect()).head !== plan.after) throw Error('版本发生变化，请重新检测。');
      if (!local && !target) {
        const previous = checklist.readChecklist(root);
        retry = checklist.retryPlan(previous, external);
        if (!retry.count) {
          client.save('checked', retry.message, plan, 100);
          release();
          return true;
        }
        // Only carry successful results forward within the same checkout and OS.
        if (previous?.target === plan.after && previous.platform === process.platform) report = previous;
      }
    }
    report ||= checklist.beginChecklist(root, plan);
    report.worker = process.pid;
    checklist.saveChecklist(root, report);
    if (!checkOnly) { await client.apply(plan); changed = true; }
    client.save('testing', retry ? retry.message : target ? '正在测试，通过后将原型升级至 ' + target + '…' : '正在运行更新后的测试…', plan, 60);
    const tests = retry && !retry.groups.size ? { ok: true } : await runTests({ project, root, groupIds: retry?.groups, onGroup(id, state) {
      const row = report.rows.find(item => item.id === id);
      checklist.recordResult(row, state);
      checklist.saveChecklist(root, report);
    } });
    if (!restart) {
      if (tests.missing || tests.timedOut) throw Error(tests.missing ? '缺少测试文件。' : '自动测试超时。');
    } else {
      if (checkOnly && !tests.ok) throw Error('自动测试未通过，原型未升级。详情见 client-update-tests.log。');
      if (tests.missing) throw Object.assign(Error('更新缺少测试文件，已回退。'), { testsFailed: true });
      if (!tests.ok) throw Object.assign(Error(tests.timedOut ? '更新后的测试超时，已回退。' : '更新后的测试未通过，已回退。'), { testsFailed: true });
      const latest = await client.inspect({ clean: !local });
      if (latest.head !== plan.after) throw Error('检查期间源码版本发生变化。');
      client.save('applying', target ? '测试通过，正在升级至 ' + target + ' 并重启…' : '测试通过，正在重启并检查…', plan, 85);
      await beforeRestart?.();
      release(); release = null;
      await start(true, target);
      if (target) {
        const prepared = JSON.parse(fs.readFileSync(path.join(root, 'prepared.json'), 'utf8'));
        if (prepared.version !== target || prepared.pendingValidation) throw Error('原型升级未通过启动检查，请查看原版同步结果。');
      }
    }
    release?.();
    release = null;
  } catch (error) {
    release?.();
    if (changed) {
      try { await client.restore(plan); }
      catch { client.save('blocked', '新代码测试或启动未完成，且项目已有其他改动，未覆盖本地代码。请检查项目后重新启动。', plan); return false; }
      if (error.testsFailed) client.save('restored', error.message + '详情见 client-update-tests.log。', plan);
    } else client.save('blocked', error.message, plan);
    if (restart && !parentStillRunning()) {
      try { await start(false); } catch { client.save('blocked', '更新未完成，请重新打开 Switch Notion；本机资料已保留。', plan); }
    }
    return false;
  }
  // Optional services or an unavailable device cannot undo a healthy launch.
  try {
    if (validate && (!retry || retry.checks.size)) {
      client.save('testing', retry ? retry.message : '正在检查运行副本、网页脚本和本机功能…', plan, 90);
      await validate({ project, root, report, external, only: retry?.checks });
    }
    const failed = report.rows.filter(row => row.unresolved || row.manual === 'failed').length;
    const waiting = report.rows.filter(row => row.auto === 'waiting').length;
    const prefix = local ? '本地代码已保留，未拉取更新。' : checkOnly ? '代码已是最新。' : '已更新至 ' + plan.after.slice(0, 7) + '。';
    client.save(restart ? 'applied' : 'checked', prefix + (target ? '原型已升级至 ' + target + '。' : '') +
      (retry ? '已复测 ' + retry.count + ' 项。' : '检测完成，请查看功能清单。') +
      (failed ? '有待修复项。' : '') + (waiting ? '有待复测项。' : ''), plan, 100);
    return true;
  } catch {
    client.save('blocked', '运行检测中断，已保留当前代码，请重新检测。', plan);
    return false;
  }
}
