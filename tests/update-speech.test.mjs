import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { checkSpeechPython } from '../scripts/update-validation.mjs';
import { speechPaths, updatePlatform } from '../scripts/update-platform.mjs';

const project = path.resolve(import.meta.dirname, '..');
const root = path.join(project, '.notion-switch', 'fixture-speech');
const passed = { auto: 'passed', detail: '1 项通过' };

test('update repairs missing speech packages once, verifies the environment and tests it immediately', async () => {
  const events = [];
  const result = await checkSpeechPython(project, root, {
    candidates: ['incomplete'],
    probe: async (_, python) => { events.push(python); return python === 'managed'; },
    install: async options => {
      assert.equal(options.root, root);
      assert.ok(options.signal instanceof AbortSignal);
      options.onProgress({ message: 'installing' });
      options.onProgress({ message: 'installing' });
      return 'managed';
    },
    progress: value => events.push(value),
    suite: async (_, python) => { events.push('suite ' + python); return passed; }
  });
  assert.equal(result, passed);
  assert.deepEqual(events, ['incomplete', 'installing', 'managed', '正在运行语音 Python 测试…', 'suite managed']);
});

test('a usable existing speech Python is reused even when the first candidate is unavailable', async () => {
  const result = await checkSpeechPython(project, root, {
    candidates: ['missing', 'available'], probe: async (_, python) => python === 'available',
    install: async () => assert.fail('no download'), suite: async (_, python) => python === 'available' && passed
  });
  assert.equal(result, passed);
});

test('installation and test failures stay visible without exposing process output', async () => {
  for (const stage of ['download', 'import', 'test']) {
    let tested = false;
    const result = await checkSpeechPython(project, root, {
      candidates: [], probe: async () => stage !== 'import',
      install: async () => { if (stage === 'download') throw Error('private path'); return 'managed'; },
      suite: async () => { tested = true; throw Object.assign(Error('private path'), { stderr: 'FAIL: test_audio (private path)' }); }
    });
    assert.equal(result.auto, 'failed');
    assert.doesNotMatch(result.detail, /private path/);
    assert.equal(tested, stage === 'test');
    if (tested) assert.match(result.detail, /test_audio/);
  }
});

test('Windows reuses the managed test Python without replacing the GPU operator', () => {
  const platform = updatePlatform('win32', 'x64');
  const paths = speechPaths('D:\\state', platform, { existsSync: file => file.endsWith('Scripts\\python.exe') });
  assert.equal(paths.python, 'D:\\state\\speech\\python\\Scripts\\python.exe');
  assert.ok(paths.model.includes('windows-gpu-operator'));
});
