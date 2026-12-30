// Explicit emergency entry when the settings window cannot start.
import fs from 'node:fs';
import path from 'node:path';
import { project, stateRoot as root } from './runtime-update.mjs';
import clients from '../src/client-update.cjs';
import { applyClientUpdate } from './client-update-helper.mjs';
import { repairUpdate } from './update-repair.mjs';
import { validateUpdate, finalizeStartup } from './update-validation.mjs';

fs.mkdirSync(root, { recursive: true });
const client = new clients.ClientUpdate({ root, projectDirectory: project });
function requireStopped() {
  const control = path.join(root, 'control.json');
  if (!fs.existsSync(control)) return;
  const { pid } = JSON.parse(fs.readFileSync(control, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error('无法确认运行状态。');
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
  throw Error('Switch 正在运行，请从配置中心更新。');
}
try {
  requireStopped();
  const plan = await client.prepare();
  const ok = await applyClientUpdate({ project, root, plan, client, validate: validateUpdate, finalize: finalizeStartup,
    repair: repairUpdate, beforeRestart: requireStopped });
  console.log(client.last()?.message);
  if (!ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
