const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

// Free memory is a preflight signal, never evidence that inference works.
async function gpuCapacity(run = promisify(execFile)) {
  try {
    const { stdout } = await run('nvidia-smi', ['--id=0', '--query-gpu=memory.free,utilization.gpu', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 8000, maxBuffer: 4096 });
    const match = /^(\d+),\s*(\d+)$/.exec(stdout.trim());
    if (match) return { free: Number(match[1]), load: Number(match[2]) };
  } catch {}
  return null;
}

function gpuWaitReason(capacity) {
  if (!capacity) return '无法读取 NVIDIA 显存';
  if (capacity.free < 3072 || capacity.load >= 80)
    return 'GPU 繁忙，空闲 ' + capacity.free + ' MiB，利用率 ' + capacity.load + '%';
  return '';
}
module.exports = { gpuCapacity, gpuWaitReason };
