import test from 'node:test';
import assert from 'node:assert/strict';
import { browserPaths, speechPaths, updatePlatform } from '../scripts/update-platform.mjs';

test('unsupported systems and architectures stop before any path lookup', () => {
  for (const args of [['linux', 'x64'], ['darwin', 'x64'], ['win32', 'ia32']])
    assert.throws(() => updatePlatform(...args), /暂不支持/);
});

for (const [id, arch, root] of [['darwin', 'arm64', '/Users/example/Custom Root'], ['win32', 'x64', 'D:\\Custom Root']]) {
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
