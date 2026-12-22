import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCollectionBrowser } from '../scripts/update-validation.mjs';
import { updatePlatform } from '../scripts/update-platform.mjs';

const platform = updatePlatform('darwin', 'arm64');
function fixture(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'collection update '));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  for (const file of ['package.json', 'package-lock.json'])
    fs.copyFileSync(new URL('../' + file, import.meta.url), path.join(project, file));
  const script = path.join(project, 'scripts/check-collection-ui.mjs');
  fs.mkdirSync(path.dirname(script));
  fs.writeFileSync(script, '');
  const modules = path.join(project, 'node_modules');
  fs.mkdirSync(modules);
  fs.writeFileSync(path.join(modules, 'unrelated'), 'keep');
  const browser = { executablePath: '/fixture/Chrome' };
  const check = options => checkCollectionBrowser(project, project, { platform, browser, ...options });
  return { project, modules, script, browser, check };
}

test('missing Playwright Core installs from the lock in isolation and runs the UI check in the same update', async t => {
  const { project, modules, script, check } = fixture(t);
  const events = [], progress = [];
  const result = await check({ progress: message => progress.push(message), execute: async (cwd, file, args, env) => {
    events.push(file);
    if (file !== 'npm') {
      assert.equal(cwd, project);
      assert.deepEqual(args, [script]);
      assert.equal(env.NOTION_SWITCH_TEST_ROOT, project);
      assert.ok(fs.existsSync(path.join(modules, 'playwright-core/index.mjs')));
      return;
    }
    assert.equal(path.dirname(cwd), modules);
    assert.equal(args[0], 'ci');
    assert.ok(args.includes('--ignore-scripts'));
    const lock = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'))).packages['node_modules/playwright-core'];
    const { version, integrity } = lock(project);
    assert.equal(lock(cwd).integrity, integrity);
    assert.equal(lock(cwd).version, version);
    const installed = path.join(cwd, 'node_modules/playwright-core');
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: 'playwright-core', version }));
    fs.writeFileSync(path.join(installed, 'index.mjs'), '');
  } });
  assert.equal(result, '隔离窗口检查通过');
  assert.match(progress[0], /安装 Playwright Core/);
  assert.deepEqual(events, ['npm', process.execPath]);
  assert.deepEqual(fs.readdirSync(modules).sort(), ['playwright-core', 'unrelated']);
});

test('a configured Playwright Core is reused without invoking npm', async t => {
  const { check, browser, script } = fixture(t);
  browser.playwright = '/custom/playwright-core/index.mjs';
  const calls = [];
  assert.equal(await check({ execute: async (_, file, args) => calls.push([file, ...args]) }), '隔离窗口检查通过');
  assert.deepEqual(calls, [[process.execPath, script]]);
});

test('failed installs leave no partial module and can retry without exposing npm output', async t => {
  const { check, modules } = fixture(t);
  let attempts = 0;
  for (const reason of ['network', 'incomplete']) {
    const result = await check({ execute: async () => {
      attempts++;
      if (reason === 'network') throw Error('private registry credentials');
    } });
    assert.equal(result.auto, 'failed');
    assert.match(result.detail, /Playwright Core 自动安装失败/);
    assert.doesNotMatch(result.detail, /credentials/);
    assert.deepEqual(fs.readdirSync(modules), ['unrelated']);
  }
  assert.equal(attempts, 2);
});

test('a lock mismatch does not run npm or the browser test', async t => {
  const { check, project } = fixture(t);
  fs.writeFileSync(path.join(project, 'package-lock.json'), '{"packages":{}}');
  let calls = 0;
  assert.equal((await check({ execute: async () => { calls++; } })).auto, 'failed');
  assert.equal(calls, 0);
});
