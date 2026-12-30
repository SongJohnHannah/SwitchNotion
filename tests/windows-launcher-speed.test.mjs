import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import vm from 'node:vm';
import { launchTiming, visibleWorkspace } from '../src/launch-timing.cjs';
import { speedResult } from '../scripts/update-validation.mjs';

test('a sidebar block or an offscreen block cannot count as visible page content', async () => {
  const block = (sidebar, top) => ({ closest: () => sidebar, getBoundingClientRect: () =>
    ({ height: 30, width: 200, top, bottom: top + 30, left: 50, right: 250 }) });
  let elapsed = 0;
  const blocks = [block(true, 10), block(false, 1200)];
  const context = { performance: { now: () => elapsed }, document: { visibilityState: 'visible', querySelectorAll: () => blocks },
    getComputedStyle: () => ({ visibility: 'visible' }), innerHeight: 600, innerWidth: 800,
    setTimeout: fn => { elapsed += 200; blocks.push(block(false, 200)); fn(); } };
  assert.equal(await vm.runInNewContext('(' + visibleWorkspace.toString() + ')()', context), true);
  assert.equal(elapsed, 200);
});

test('launch timings exclude quick search, hidden documents, late pages and invalid reopen timestamps', async () => {
  let now = 4000;
  const marks = [];
  const t = launchTiming(1000, () => now, metrics => marks.push(metrics));
  t.shown();
  now += 300;
  t.shown();
  assert.equal(t.metrics.windowMs, 3000);
  assert.equal(speedResult(t.metrics).auto, 'partial');
  const page = { isDestroyed: () => false, getURL: () => 'https://app.notion.com/page',
    executeJavaScript: async () => true };
  await t.observe({ ...page, getURL: () => 'https://app.notion.com/quick-search' });
  await t.observe({ ...page, executeJavaScript: async () => false });
  assert.equal(t.metrics.contentMs, undefined);
  t.loaded();
  assert.equal(t.metrics.pageMs, 3300);
  assert.equal(speedResult(t.metrics).auto, 'partial');
  await t.observe(page);
  now += 200;
  await t.observe(page);
  t.restored(5000);
  assert.equal(t.metrics.restoreMs, undefined);
  t.restored(4400);
  assert.equal(t.metrics.contentMs, 3300);
  assert.deepEqual(marks, [
    { fromLauncher: true, windowMs: 3000 },
    { fromLauncher: true, windowMs: 3000, pageMs: 3300 },
    { fromLauncher: true, windowMs: 3000, pageMs: 3300, contentMs: 3300 }
  ]);
  assert.match(speedResult(t.metrics), /主窗口 3.00 秒.*页面加载 3.30 秒.*内容可见 3.30 秒.*快速唤起 0.10 秒/);
  const late = launchTiming(0, () => now);
  now += 100000;
  await late.observe(page);
  assert.equal(late.metrics.contentMs, undefined);
  assert.equal(speedResult(null).auto, 'skipped');
});

test('compiled EXE restores only its own running prototype and falls back to bundled Node on stale state',
  { skip: process.platform !== 'win32' && 'platform:win32', timeout: 30000 }, async t => {
    const parent = path.resolve('.notion-switch');
    fs.mkdirSync(parent, { recursive: true });
    const root = fs.mkdtempSync(path.join(parent, 'test-launcher-fast-'));
    const state = path.join(root, '.notion-switch'), runtime = path.join(state, 'runtime'), scripts = path.join(root, 'scripts');
    const exe = path.join(root, 'Switch Notion.exe'), marker = path.join(root, 'fallback.txt');
    fs.mkdirSync(runtime, { recursive: true }); fs.mkdirSync(scripts); fs.mkdirSync(path.join(root, 'bin'));
    const requests = [], server = http.createServer((req, res) => {
      requests.push([req.method, req.url, req.headers.authorization, req.headers['x-notion-switch-started']]);
      res.end('{"opened":true}');
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const children = [];
    t.after(async () => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) {
        const done = once(child, 'close'); child.kill(); await done;
      }
      await new Promise(resolve => server.close(resolve));
      assert.equal(path.dirname(root), parent);
      fs.rmSync(root, { recursive: true, force: true });
    });
    const env = { ...process.env }; delete env.NOTION_SWITCH_ROOT;
    const start = (file, args = []) => {
      const child = spawn(file, args, { env, cwd: root, stdio: 'ignore', windowsHide: true });
      children.push(child); return child;
    };
    const stub = path.join(runtime, 'Notion.exe');
    fs.copyFileSync(process.execPath, stub);
    fs.copyFileSync(process.execPath, path.join(root, 'bin', 'node.exe'));
    fs.writeFileSync(path.join(scripts, 'launch.ps1'), 'exit 1');
    fs.writeFileSync(path.join(scripts, 'open-notion.mjs'), "import fs from 'node:fs';fs.writeFileSync('fallback.txt',process.env.NOTION_SWITCH_STARTED_MS);console.log('fallback ran');");
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('scripts/compile-launcher.ps1'),
      '-Source', path.resolve('scripts/windows-launcher.cs'), '-Destination', exe], { windowsHide: true, timeout: 15000 });
    const child = start(stub, ['-e', 'setInterval(()=>{},1000)']);
    await once(child, 'spawn');
    const token = 'b'.repeat(64);
    const setPid = pid => fs.writeFileSync(path.join(state, 'control.json'), JSON.stringify({ port: server.address().port, pid, token }));
    setPid(child.pid);
    await once(start(exe), 'close');
    assert.equal(fs.existsSync(marker), false);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].slice(0, 3), ['POST','/notion/open','Bearer ' + token]);
    assert.match(requests[0][3], /^\d{13}$/);
    setPid(process.pid);
    await once(start(exe), 'close');
    assert.equal(requests.length, 1);
    assert.match(fs.readFileSync(marker, 'utf8'), /^\d{13}$/);
    assert.match(fs.readFileSync(path.join(state, 'launcher-last.log'), 'utf8'), /fallback ran/);
  });
