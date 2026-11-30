import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { defaultOutputDirectory } from '../src/collection/media-kit/default-output.mjs';
import { MediaKit } from '../src/collection/media-kit/index.mjs';

test('Mac media defaults use its own Downloads directory, including spaces in the home path', () => {
  const home = '/Users/Example User';
  assert.equal(defaultOutputDirectory({ platform: 'darwin', home }), home + '/Downloads/NotionSwitch');
  assert.equal(defaultOutputDirectory({ platform: 'darwin', home, video: true }), home + '/Downloads/NotionSwitch/original_video');
  if (process.platform === 'darwin') assert.equal(new MediaKit().config.outputDir, path.join(os.homedir(), 'Downloads/NotionSwitch/original_video'));
});
test('Windows and WSL defaults address the same download directory using native paths', () => {
  assert.equal(defaultOutputDirectory({ platform: 'win32' }), 'D:\\Download');
  assert.equal(defaultOutputDirectory({ platform: 'win32', video: true }), 'D:\\Download\\original_video');
  assert.equal(defaultOutputDirectory({ platform: 'linux' }), '/mnt/d/Download');
  assert.equal(defaultOutputDirectory({ platform: 'linux', video: true }), '/mnt/d/Download/original_video');
  assert.equal(new MediaKit({ outputDir: '/chosen folder' }).config.outputDir, '/chosen folder');
});
