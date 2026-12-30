import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { updateMeter } from './update-cost.mjs';
import clientModule from '../src/client-update.cjs';
import { runProjectTests } from './client-tests.mjs';
import { updatePlatform } from './update-platform.mjs';
import { launchLock } from './launch-lock.mjs';
import checklist from '../src/update-checklist.cjs';

const testsNeedRepair = report => report.rows.some(row => row.auto === 'failed');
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
  checkOnly = false, local = false, external, validate, target, finalize, repair, meter = updateMeter(),
  start = (checking, version) => startProject(project, root, checking, version), runTests = runProjectTests, beforeRestart, parentStillRunning = () => false }) {
  const restart = !checkOnly || !!target;
  let changed = false, release, report, retry, repairMessage = '', repaired = false;
  const attempt = async phase => {
    if (!repair) return false;
    try {
      const result = await repair({ project, root, client, plan, report, meter, phase, local });
      repairMessage += result?.message || '';
      if (!result?.sha || result.sha === plan.after) return false;
      plan = { ...plan, after: result.sha };
      repaired = true;
      return true;
    } catch {
      repairMessage = '自动修复未完成，已保留本地代码和失败记录。';
      return false;
    }
  };
  try {
    updatePlatform();
    release = launchLock(root);
    if (checkOnly) {
      if (plan.before !== plan.after || (await client.inspect()).head !== plan.after) throw Error('版本发生变化，请重新检测。');
    }
    const previous = checklist.readChecklist(root);
    // A dirty working tree can change without HEAD moving. Only reuse results
    // for an identical diff, including untracked files under the project.
    let localKey = '';
    if (local && client.run) {
      try {
        if (!await client.run(['ls-files', '--others', '--exclude-standard'])) {
          localKey = createHash('sha256').update(await client.run(['diff', '--binary', 'HEAD'])).digest('hex');
        }
      } catch {}
    }
    const same = previous?.target === plan.after && previous.platform === process.platform &&
      previous.originalTarget === target && (local ? localKey && previous.localKey === localKey : !previous.local);
    if (same && (previous.fullRun || !restart && !local)) {
      report = previous;
      retry = checklist.retryPlan(report, external);
    } else if (!restart && !local && !previous) {
      retry = checklist.retryPlan(null, external);
    }
    if (retry && !restart && !retry.count && !finalize) {
      client.save('checked', retry.message, plan, 100);
      release();
      return true;
    }
    report ||= checklist.beginChecklist(root, plan);
    if (!retry) Object.assign(report, { fullRun: true, local, localKey, originalTarget: target });
    if (restart && retry) for (const id of ['startup', 'disk', 'web', 'selection-popup']) retry.checks.add(id);
    report.worker = process.pid;
    checklist.saveChecklist(root, report);
    if (!checkOnly) { await client.apply(plan); changed = true; }
    client.save('testing', retry ? retry.message : target ? '正在测试，通过后将原型升级至 ' + target + '…' : '正在运行更新后的测试…', plan, 60);
    const retryFiles = retry && new Map(report.rows.filter(row => row.auto === 'failed').map(row => [row.id, row.failedFiles]));
    let tests = retry && !retry.groups.size ? { ok: true } : await runTests({ project, root, groupIds: retry?.groups, retryFiles, onGroup(id, state) {
      const row = report.rows.find(item => item.id === id);
      checklist.recordResult(row, state);
      checklist.saveChecklist(root, report);
    } });
    const failedTests = !tests.ok && !tests.missing && !tests.timedOut;
    // A same-version check can collect test and renderer failures in one
    // repair request. A restart must first pass the test gate.
    if (restart && failedTests && await attempt('tests')) tests = { ok: true };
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
      for (;;) {
        try {
          await start(true, target);
          if (target) {
            const prepared = JSON.parse(fs.readFileSync(path.join(root, 'prepared.json'), 'utf8'));
            if (prepared.version !== target || prepared.pendingValidation) throw Error('原型升级未通过启动检查，请查看原版同步结果。');
            delete report.originalTarget;
            checklist.saveChecklist(root, report);
          }
          break;
        }
        catch (error) {
          if (!await attempt('startup')) throw error;
        }
      }
    }
    release?.();
    release = null;
  } catch (error) {
    release?.();
    if ((repair && changed) || repaired) {
      client.save('blocked', '更新或启动未通过。已保留新版本源码和检查记录。' + repairMessage, plan);
      return false;
    }
    if (changed) {
      try { await client.restore(plan); }
      catch { client.save('blocked', '新代码测试或启动未完成，且项目已有其他改动，未覆盖本地代码。请检查项目后重新启动。', plan); return false; }
      if (error.testsFailed) client.save('restored', error.message + '详情见 client-update-tests.log。', plan);
    } else client.save('blocked', error.message + repairMessage, plan);
    if (restart && !parentStillRunning() && !repair) {
      try { await start(false); } catch { client.save('blocked', '更新未完成，请重新打开 Switch Notion；本机资料已保留。', plan); }
    }
    return false;
  }
  // Optional services or an unavailable device cannot undo a healthy launch.
  try {
    if (validate && (!retry || retry.checks.size)) {
      client.save('testing', retry ? retry.message : '正在检查运行副本、网页脚本和本机功能…', plan, 90);
      await validate({ project, root, report, external, only: retry?.checks, meter });
    }
    if (finalize) {
      client.save('testing', '正在完成启动提速，校验压缩包及「询问 AI」浮窗…', plan, 98);
      await finalize({ project, root, report, probe: !validate || !!retry && !retry.checks.has('selection-popup') });
    }
    if (testsNeedRepair(report) && (!repairMessage || repaired) && await attempt('diagnostics')) {
      // The live instance still owns its files. The ordinary launcher safely
      // picks up the new adapter on its next run.
      repairMessage += '下次启动加载修复。';
    }
    const failed = report.rows.filter(row => row.unresolved || row.manual === 'failed').length;
    const waiting = report.rows.filter(row => row.auto === 'waiting').length;
    const prefix = local ? '本地代码已保留，未拉取更新。' : checkOnly ? '代码已是最新。' : '已更新至 ' + plan.after.slice(0, 7) + '。';
    client.save(restart ? 'applied' : 'checked', prefix + (target ? '原型已升级至 ' + target + '。' : '') +
      (retry?.count ? '已复测 ' + retry.count + ' 项。' : '检测完成，请查看功能清单。') + repairMessage +
      (failed ? '有待修复项。' : '') + (waiting ? '有待复测项。' : '') +
      (restart && !failed && report.rows.find(row => row.id === 'startup')?.auto === 'passed' ? meter.summary() : ''), plan, 100);
    return true;
  } catch {
    client.save('blocked', '运行检测中断，已保留当前代码，请重新检测。', plan);
    return false;
  }
}
