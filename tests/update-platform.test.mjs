import test from 'node:test';
import assert from 'node:assert/strict';
import { browserPaths, speechPaths, transcriberPython, updatePlatform, runChecks, updateConcurrency } from '../scripts/update-platform.mjs';

test('update concurrency stays within CPU and memory limits without disabling checks', async () => {
  const gb = 1024 ** 3;
  assert.equal(updateConcurrency(1, gb / 2), 1);
  assert.equal(updateConcurrency(4, 16 * gb), 2);
  assert.equal(updateConcurrency(16, 6 * gb), 3);
  assert.equal(updateConcurrency(32, 32 * gb), 4);
  await assert.rejects(runChecks([() => {}], 0), RangeError);
});

test('an update worker failure waits for started work before releasing the checkout', async () => {
  const events = [];
  await assert.rejects(runChecks([
    async () => { await Promise.resolve(); throw Error('save failed'); },
    async () => { events.push('start'); await new Promise(setImmediate); events.push('done'); },
    () => events.push('queued')
  ], 2), /save failed/);
  assert.deepEqual(events, ['start', 'done']);
});

test('unsupported systems and architectures stop before any path lookup', () => {
  for (const args of [['linux', 'x64'], ['darwin', 'x64'], ['win32', 'ia32']])
    assert.throws(() => updatePlatform(...args), /暂不支持/);
});

for (const [id, arch, root] of [['darwin', 'arm64', '/Users/example/Custom Root'], ['win32', 'x64', 'D:\\Custom Root']]) {
  test(id + ' transcriber tests prefer the configured interpreter, then the project venv', () => {
    const platform = updatePlatform(id, arch);
    const local = platform.paths.join(root, '.notion-switch/transcriber-tests', platform.win ? 'Scripts/python.exe' : 'bin/python3');
    const io = { existsSync: file => file === local };
    assert.equal(transcriberPython(root, platform, { TRANSCRIBER_PYTHON: 'custom' }, io), 'custom');
    assert.equal(transcriberPython(root, platform, {}, io), local);
    assert.equal(transcriberPython(root, platform, {}, { existsSync: () => false }), platform.win ? 'python.exe' : 'python3');
  });
  test(id + ' update resolves only its own speech runtime, browser and Playwright', () => {
    const platform = updatePlatform(id, arch), seen = [];
    const io = {
      readFileSync(file) { seen.push(file); return '{"model":"large-v3-turbo"}'; },
      existsSync(file) { seen.push(file); return true; }
    };
    const { python, model } = speechPaths(root, platform, io);
    const foreign = platform.win ? '/Applications/Chrome' : 'C:\\Chrome.exe';
    const { playwright, executablePath } = browserPaths(root, platform,
      { CHROME_PATH: foreign, COLLECTION_PLAYWRIGHT_PATH: foreign }, io, root);
    assert.ok(!seen.includes(foreign));
    assert.ok(playwright.startsWith(root));
    if (id === 'darwin') {
      assert.equal(python, root + '/speech/python/bin/python3');
      assert.equal(model, root + '/speech/faster-whisper-large-v3-turbo');
      assert.ok(executablePath.startsWith('/Applications/'));
      assert.ok(seen.every(file => !/windows-gpu|\.exe|\\\\/.test(file)));
    } else {
      assert.equal(python, root + '\\windows-gpu-operator\\resources\\speech\\python\\python.exe');
      assert.equal(model, root + '\\windows-gpu-operator\\resources\\speech\\model');
      assert.match(executablePath, /chrome\.exe$/);
      assert.ok(seen.every(file => !/Applications|mac-arm64|\/bin|speech\.local/.test(file)));
    }
  });
}
