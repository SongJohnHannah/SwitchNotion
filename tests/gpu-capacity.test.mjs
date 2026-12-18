import test from 'node:test';
import assert from 'node:assert/strict';
import capacity from '../src/speech/gpu-capacity.cjs';

test('defer GPU inference under pressure or unknown telemetry without touching other jobs', async () => {
  const { gpuCapacity, gpuWaitReason } = capacity;
  assert.match(gpuWaitReason(await gpuCapacity(async () => ({ stdout: '1031, 98\r\n' }))), /1031/);
  assert.ok(gpuWaitReason({ free: 8192, load: 95 }));
  assert.ok(gpuWaitReason(await gpuCapacity(async () => ({ stdout: 'N/A' }))));
  assert.equal(gpuWaitReason({ free: 8192, load: 15 }), '');
});
