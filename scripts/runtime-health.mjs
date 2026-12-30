import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const windowTargets = {
  notion: { timeout: 15000, error: 'NotionSwitch 正在运行但暂时无法显示窗口，请稍后重试或从托盘退出后重新启动。' },
  settings: { timeout: 20000, error: 'NotionSwitch 正在运行但暂时无法打开配置窗口，请从托盘重试。' },
  collection: { timeout: 20000, error: '请重新启动 Switch Notion，载入新版本的快捷收集功能。' }
};

export async function openRunningWindow({ root, target }) {
  const { timeout, error } = windowTargets[target];
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(root, 'control.json'), 'utf8')); } catch { return false; }
  if (!Number.isSafeInteger(info?.pid) || info.pid <= 0 || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
      typeof info.token !== 'string' || !info.token) return false;
  try { process.kill(info.pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; }
  const url = `http://127.0.0.1:${info.port}`, headers = { authorization: `Bearer ${info.token}` };
  let pending = false;
  try {
    const response = await fetch(url + '/' + target + '/open', { method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeout) });
    pending = response.status === 503;
    if (response.ok && (await response.json())?.opened === true) return true;
  } catch (cause) { pending = cause.name === 'TimeoutError'; }
  let running = false;
  try {
    const response = await fetch(url + '/status', { headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
    running = response.ok && (await response.json())?.pid === info.pid;
  } catch {}
  if (running && pending) throw Object.assign(Error(error), { code: 'WINDOW_NOT_READY' });
  if (running) throw Error(error);
  return false;
}

export async function waitForRuntime({ root, pid, timeoutMs = 15000, requireVisibleWindow = false, onObservation = () => {}, fetchImpl = fetch, delay = sleep, alive = id => { try { process.kill(id, 0); return true; } catch { return false; } } }) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const end = Date.now() + timeoutMs;
  let activationAttempts = 0, nextActivation = 0;
  while (Date.now() < end) {
    if (!alive(pid)) { onObservation({ state: 'process-exited', pid }); return false; }
    try {
      const info = JSON.parse(fs.readFileSync(path.join(root, 'control.json'), 'utf8'));
      if (info.pid === pid) {
        const response = await fetchImpl(`http://127.0.0.1:${info.port}/status`, {
          headers: { authorization: `Bearer ${info.token}`, 'x-notion-switch-startup': '1' }, signal: AbortSignal.timeout(3000)
        });
        if (response.ok) {
          const status = await response.json();
          onObservation({ state: 'status', pid, reportedPid: status.pid, ready: !!status.appReady,
            windows: status.windows?.map(window => ({ visible: window.visible, minimized: window.minimized, destroyed: window.destroyed, quickSearch: window.quickSearch })) });
          if (status.pid === pid && status.appReady) {
            if (status.windows?.some(window => !window.destroyed && !window.quickSearch &&
              (!requireVisibleWindow || window.visible === true && !window.minimized))) return true;
            if (Date.now() >= nextActivation) {
              nextActivation = Date.now() + Math.min(15000, 500 * 2 ** activationAttempts++);
              await fetchImpl(`http://127.0.0.1:${info.port}/notion/open`, { method: 'POST',
                headers: { authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(5000) });
            }
          }
        }
      } else onObservation({ state: 'control-pid-mismatch', pid, reportedPid: info.pid });
    } catch (error) { onObservation({ state: 'control-unreachable', pid, code: error.cause?.code || error.code || error.name }); }
    await delay(200);
  }
  return false;
}
