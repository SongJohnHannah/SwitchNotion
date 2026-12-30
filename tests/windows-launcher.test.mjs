import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForRuntime } from '../scripts/runtime-health.mjs';

test('launcher readiness waits for the hidden workspace even if Quick Search is visible', async t => {
  const parent = path.resolve('.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'test-launcher-readiness-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ pid: 123, port: 12345, token: 'fixture' }));
  let calls = 0;
  assert.equal(await waitForRuntime({ root, pid: 123, requireVisibleWindow: true, alive: () => true, delay: async () => {},
    fetchImpl: async (_url, options) => options?.method === 'POST' ? new Response('{"opened":true}') : new Response(JSON.stringify({ pid: 123, appReady: true,
      windows: [{ visible: true, quickSearch: true }, { visible: ++calls > 1, destroyed: false }] })) }), true);
  assert.equal(calls, 2);
});

test('a ready but hidden Windows app is explicitly opened before launch validation succeeds', async t => {
  const parent = path.resolve('.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'test-launcher-hidden-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ pid: 123, port: 12345, token: 'fixture' }));
  let visible = false, activations = 0;
  const ready = await waitForRuntime({ root, pid: 123, timeoutMs: 100, requireVisibleWindow: true,
    alive: () => true, delay: async () => {}, fetchImpl: async (url, options) => {
      assert.equal(options.headers.authorization, 'Bearer fixture');
      if (options.method === 'POST') {
        assert.equal(url, 'http://127.0.0.1:12345/notion/open');
        visible = true; activations++; return new Response('{"opened":true}');
      }
      assert.equal(options.headers['x-notion-switch-startup'], '1');
      return new Response(JSON.stringify({ pid: 123, appReady: true, windows: [{ visible, destroyed: false }] }));
    } });
  assert.equal(ready, true, 'a healthy hidden app must be surfaced instead of being rolled back');
  assert.equal(activations, 1);
});

test('a running Windows app with no windows is explicitly opened before launch validation succeeds', async t => {
  const parent = path.resolve('.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'test-launcher-windowless-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ pid: 123, port: 12345, token: 'fixture' }));
  let opened = false;
  const ready = await waitForRuntime({ root, pid: 123, timeoutMs: 100, requireVisibleWindow: true,
    alive: () => true, delay: async () => {}, fetchImpl: async (_url, options) => {
      if (options.method === 'POST') { opened = true; return new Response('{"opened":true}'); }
      return new Response(JSON.stringify({ pid: 123, appReady: true,
        windows: opened ? [{ visible: true, minimized: false, destroyed: false }] : [] }));
    } });
  assert.equal(ready, true, 'A ready background process with no window must be asked to create one');
  assert.equal(opened, true);
});

test('a minimized Windows app must be restored before launch validation succeeds', async t => {
  const parent = path.resolve('.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'test-launcher-minimized-'));
  t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ pid: 123, port: 12345, token: 'fixture' }));
  let minimized = true;
  const ready = await waitForRuntime({ root, pid: 123, timeoutMs: 100, requireVisibleWindow: true,
    alive: () => true, delay: async () => {}, fetchImpl: async (_url, options) => {
      if (options.method === 'POST') { minimized = false; return new Response('{"opened":true}'); }
      return new Response(JSON.stringify({ pid: 123, appReady: true,
        windows: [{ visible: true, minimized, destroyed: false }] }));
    } });
  assert.equal(ready, true);
  assert.equal(minimized, false, 'A minimized window is not a displayed application');
});

test('Windows double-click opens each requested window through the running runtime before any preparation',
  { skip: process.platform !== 'win32' && 'platform:win32', timeout: 25000 }, async t => {
    const parent = path.resolve('.notion-switch'); fs.mkdirSync(parent, { recursive: true });
    const root = fs.mkdtempSync(path.join(parent, 'test-launcher-restart-中文 空格-'));
    const scripts = path.join(root, 'scripts'), state = path.join(root, '.notion-switch'), runtime = path.join(state, 'runtime');
    fs.mkdirSync(scripts); fs.mkdirSync(runtime, { recursive: true });
    const children = [], requests = [];
    const server = http.createServer((req, res) => {
      requests.push([req.method, req.url, req.headers.authorization]);
      res.end('{"opened":true}');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await Promise.all(children.map(child => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('close', resolve); child.kill();
      })));
      assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true });
    });
    for (const name of ['launch.ps1', 'restart-windows-runtime.ps1', 'open-notion.mjs', 'open-settings.mjs', 'open-collection.mjs', 'runtime-health.mjs']) {
      fs.copyFileSync(path.resolve('scripts', name), path.join(scripts, name));
    }
    const executable = path.join(runtime, 'Notion.exe'); fs.copyFileSync(process.execPath, executable);
    const start = file => { const child = spawn(file, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' }); children.push(child); return child; };
    const old = start(executable), orphan = start(executable), unrelated = start(process.execPath);
    await delay(250);
    for (const child of children) assert.equal(child.exitCode, null);
    fs.writeFileSync(path.join(state, 'launcher.local.json'), JSON.stringify({ nodeExecutable: process.execPath }));
    fs.writeFileSync(path.join(state, 'control.json'), JSON.stringify({ pid: old.pid, port: server.address().port, token: 'fixture' }));
    fs.writeFileSync(path.join(state, 'private.txt'), 'keep user data');
    fs.writeFileSync(path.join(scripts, 'prepare-desktop.mjs'), `export const stateRoot = ${JSON.stringify(state)};`);
    for (const name of ['find-notion.mjs', 'start-desktop.mjs']) fs.writeFileSync(path.join(scripts, name), `throw Error('Unexpected ${name}');`);
    for (const target of ['notion', 'settings', 'collection']) {
      const launch = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, 'launch.ps1'), '-Target', target],
        { cwd: root, windowsHide: true, env: { ...process.env, NOTION_SWITCH_LAUNCHER_UI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(launch);
      let output = ''; launch.stdout.on('data', chunk => { output += chunk; }); launch.stderr.on('data', chunk => { output += chunk; });
      const code = await new Promise((resolve, reject) => { launch.once('error', reject); launch.once('close', resolve); });
      const log = path.join(state, 'launcher-last.log');
      assert.equal(code, 0, output + '\n' + (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : 'No launch log'));
      assert.match(fs.readFileSync(log, 'utf8'), /"reusedRunningPrototype":true/);
    }
    assert.deepEqual(requests, ['notion', 'settings', 'collection'].map(target => ['POST', '/' + target + '/open', 'Bearer fixture']));
    for (const process of [old, orphan, unrelated]) assert.equal(process.exitCode, null);
    assert.equal(fs.readFileSync(path.join(state, 'private.txt'), 'utf8'), 'keep user data');
  });

test('another double-click brings forward the compiled Windows loading window and keeps the pending launch',
  { skip: process.platform !== 'win32' && 'platform:win32', timeout: 25000 }, async t => {
    const parent = path.resolve('.notion-switch'); fs.mkdirSync(parent, { recursive: true });
    const root = fs.mkdtempSync(path.join(parent, 'test-launcher-中文 空格-'));
    const scripts = path.join(root, 'scripts'), state = path.join(root, '.notion-switch');
    fs.mkdirSync(scripts); fs.mkdirSync(state);
    const children = [];
    t.after(() => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
      assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true });
    });
    fs.copyFileSync(path.resolve('scripts/launch.ps1'), path.join(scripts, 'launch.ps1'));
    fs.writeFileSync(path.join(state, 'launcher.local.json'), JSON.stringify({ nodeExecutable: process.execPath }));
    fs.writeFileSync(path.join(scripts, 'find-notion.mjs'), "throw Error('Unexpected installation preflight');");
    fs.writeFileSync(path.join(scripts, 'open-notion.mjs'), `import fs from 'node:fs';
fs.appendFileSync('launch-count.txt', 'started\\n');
if (process.env.NOTION_SWITCH_LAUNCHER_UI !== '1') throw Error('Loading UI missing');
console.log('NOTION_SWITCH_STATUS:正在打开测试窗口…');
setTimeout(() => {}, 2200);
`);
    const exe = path.join(root, 'Switch Notion.exe');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('scripts/compile-launcher.ps1'),
      '-Source', path.resolve('scripts/windows-launcher.cs'), '-Destination', exe], { windowsHide: true, stdio: 'pipe', timeout: 15000 });
    const start = () => {
      const child = spawn(exe, [], { cwd: root, stdio: 'ignore' }); children.push(child);
      const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
      return { child, closed };
    };
    const first = start(), count = path.join(root, 'launch-count.txt');
    for (let i = 0; !fs.existsSync(count) && i < 100; i++) await delay(50);
    assert.ok(fs.existsSync(count), 'The launcher must reach its real PowerShell/Node path');
    assert.equal(first.child.exitCode, null, 'The loading window must remain open while launch is pending');
    const second = start();
    assert.equal((await second.closed).code, 0);
    assert.equal(first.child.exitCode, null, 'The loading window keeps the original launch');
    assert.equal((await first.closed).code, 0);
    assert.equal(fs.readFileSync(count, 'utf8'), 'started\n', 'The pending launch must run only once');
    assert.match(fs.readFileSync(path.join(state, 'launcher-last.log'), 'utf8'), /正在打开测试窗口/);
  });

test('Windows opens the installation picker only after preparation requests it and retries the same target',
  { skip: process.platform !== 'win32' && 'platform:win32', timeout: 15000 }, async t => {
    const parent = path.resolve('.notion-switch'), root = fs.mkdtempSync(path.join(parent, 'test-launcher-bootstrap-'));
    const scripts = path.join(root, 'scripts'), state = path.join(root, '.notion-switch');
    fs.mkdirSync(scripts); fs.mkdirSync(state);
    t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
    fs.copyFileSync(path.resolve('scripts/launch.ps1'), path.join(scripts, 'launch.ps1'));
    fs.writeFileSync(path.join(state, 'launcher.local.json'), JSON.stringify({ nodeExecutable: process.execPath }));
    fs.writeFileSync(path.join(scripts, 'find-notion.mjs'), "throw Error('Unexpected installation preflight');");
    fs.writeFileSync(path.join(scripts, 'open-settings.mjs'), `import fs from 'node:fs';
if (process.env.NOTION_SWITCH_WINDOWS_BOOTSTRAP !== '1') throw Error('Missing bootstrap contract');
fs.appendFileSync('attempts.txt', 'settings\\n');
if (!fs.existsSync('selected.txt')) process.exit(20);
console.log('opened after selection');
`);
    fs.writeFileSync(path.join(scripts, 'bootstrap-windows.ps1'), `param($NodePath, $ProjectRoot)
[IO.File]::WriteAllText((Join-Path $ProjectRoot 'selected.txt'), 'selected')
$true
`);
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, 'launch.ps1'), '-Target', 'settings'],
      { cwd: root, windowsHide: true, env: { ...process.env, NOTION_SWITCH_LAUNCHER_UI: '1' }, timeout: 10000, stdio: 'pipe' });
    assert.equal(fs.readFileSync(path.join(root, 'attempts.txt'), 'utf8'), 'settings\nsettings\n');
    assert.equal(fs.readFileSync(path.join(state, 'launcher-last.log'), 'utf8'), 'opened after selection');
  });
