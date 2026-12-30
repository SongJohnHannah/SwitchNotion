import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import platformModule from '../src/platform/index.cjs';
import runtimeModule from '../src/platform/macos-runtime.cjs';
import { ensureMacInstallation, openMacWindow } from '../scripts/launch-macos.mjs';
import { launchLock } from '../scripts/launch-lock.mjs';
import { prepareRuntime, acceptRuntime, rollbackRuntime, updateStatus } from '../scripts/runtime-update.mjs';
import { inspectDesktop } from '../scripts/desktop-compat.mjs';
import { readArchive, sha256 } from '../scripts/asar.mjs';
import { waitForRuntime } from '../scripts/runtime-health.mjs';
const { createDesktopPlatform } = platformModule;

test('a repeated Mac launch waits for the requested window without taking the updater lock', async t => {
  const { root } = fixture(t);
  const release = launchLock(root);
  t.after(release);
  for (const target of ['notion', 'settings']) {
    let starts = 0, attempts = 0;
    await openMacWindow(target, {
      start() { starts++; launchLock(root); },
      open(request) { assert.equal(request.target, target); return ++attempts === 2; },
      delay: async () => {}
    });
    assert.equal(starts, 1);
    assert.equal(attempts, 2);
    assert.throws(() => launchLock(root), { code: 'LAUNCH_IN_PROGRESS' });
  }
  await assert.rejects(openMacWindow('notion', { start: () => launchLock(root), timeoutMs: 0 }), { code: 'LAUNCH_IN_PROGRESS' });
  await assert.rejects(openMacWindow('settings', { start() { throw Error('signing failed'); } }), /signing failed/);
});

test('Mac retries a live workspace that is still restoring after the launch lock was released', async () => {
  const pending = Object.assign(Error('restoring'), { code: 'WINDOW_NOT_READY' });
  let attempts = 0;
  await openMacWindow('notion', {
    start() { throw pending; },
    open() { if (++attempts === 1) throw pending; return true; },
    delay: async () => {}
  });
  assert.equal(attempts, 2);
});

test('Mac GUI startup uses the native application helper, keeps credentials off argv and returns the real application PID', () => {
  const env = { NOTION_SWITCH_PROJECT: '/fixture/project', DEEPSEEK_API_KEY: 'synthetic-launch-key' };
  const result = runtimeModule.launchMacApplication({ helper: '/fixture/SwitchNotion', appRoot: '/fixture/runtime/SwitchNotion.app', root: '/fixture/state', env,
    exec: (helper, args, options) => {
      assert.equal(helper, '/fixture/SwitchNotion'); assert.deepEqual(args, ['--launch-runtime', '/fixture/runtime/SwitchNotion.app']);
      assert.ok(!args.join(' ').includes(env.DEEPSEEK_API_KEY));
      const input = JSON.parse(options.input);
      assert.equal(input.environment.DEEPSEEK_API_KEY, env.DEEPSEEK_API_KEY);
      assert.equal(input.environment.NOTION_SWITCH_ROOT, '/fixture/state');
      assert.ok(input.arguments.some(value => value.startsWith('--log-file=')));
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']); return '456\n';
    } });
  assert.equal(result.pid, 456);
  for (const output of ['', '0', 'not a pid', '456\n789']) assert.throws(() => runtimeModule.launchMacApplication({ helper: '/fixture/helper', appRoot: '/fixture/runtime.app', root: '/fixture/state', env, exec: () => output }), /进程/);
});

test('Mac startup activates the authenticated windowless process and still requires a later real window', async t => {
  fs.mkdirSync(path.resolve('.notion-switch'), { recursive: true });
  const root = fs.mkdtempSync(path.resolve('.notion-switch/test-mac-activation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pid = 123, token = 'a'.repeat(64), headers = { authorization: 'Bearer ' + token, 'x-notion-switch-startup': '1' };
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ pid, port: 32123, token }));
  let windows = [], activations = 0, probes = 0;
  const fetchImpl = runtimeModule.macRuntimeHealthFetch({ pid, fetchImpl: async (url, options) => {
    assert.deepEqual(options.headers, headers);
    if (url.endsWith('/notion/open')) {
      activations++; assert.equal(options.method, 'POST'); assert.equal(options.redirect, 'error');
      windows = [{ visible: true }]; return Response.json({ opened: true });
    }
    probes++; return Response.json({ pid, appReady: true, windows: structuredClone(windows) });
  } });
  const before = await fetchImpl('http://127.0.0.1:32123/status', { headers });
  assert.deepEqual((await before.json()).windows, [], 'Activation must not fabricate readiness in the status response');
  assert.equal(await waitForRuntime({ root, pid, fetchImpl, alive: () => true, timeoutMs: 1000 }), true);
  assert.equal(activations, 1); assert.equal(probes, 2);
});

test('Mac window activation rejects mismatched or unready processes and bounds unavailable-window retries', async () => {
  for (const status of [{ pid: 124, appReady: true, windows: [] }, { pid: 123, appReady: false, windows: [] },
    { pid: 123, appReady: true }, { pid: 123, appReady: true, windows: [{ visible: true }] }]) {
    let requests = 0;
    const fetchImpl = runtimeModule.macRuntimeHealthFetch({ pid: 123, fetchImpl: async () => { requests++; return Response.json(status); } });
    await fetchImpl('http://127.0.0.1:32123/status'); assert.equal(requests, 1);
  }
  let tick = 0, activations = 0;
  const status = { pid: 123, appReady: true, windows: [] };
  const fetchImpl = runtimeModule.macRuntimeHealthFetch({ pid: 123, now: () => tick, fetchImpl: async url => {
    if (url.endsWith('/notion/open')) { activations++; throw Error('not ready'); }
    return Response.json(status);
  } });
  for (const url of ['https://127.0.0.1:32123/status', 'http://localhost:32123/status', 'http://127.0.0.1:32123/status?other=1']) await fetchImpl(url);
  assert.equal(activations, 0);
  for (let i = 0; i < 5; i++) await fetchImpl('http://127.0.0.1:32123/status');
  assert.equal(activations, 1);
  for (let i = 0; i < 5; i++) { tick += 5000; assert.deepEqual(await (await fetchImpl('http://127.0.0.1:32123/status')).json(), status); }
  assert.equal(activations, 3);
});

test('Mac cleanup tolerates a recreated Finder file, preserves neighboring state and bounds persistent failures', t => {
  fs.mkdirSync(path.resolve('.notion-switch'), { recursive: true });
  const directory = fs.mkdtempSync(path.resolve('.notion-switch/test-mac-cleanup-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'runtime-discarded'), profile = path.join(directory, 'profile');
  fs.mkdirSync(target); fs.writeFileSync(path.join(target, '.DS_Store'), 'Finder fixture'); fs.writeFileSync(profile, 'preserved');
  let attempts = 0, waits = 0;
  runtimeModule.removeMacRuntimeDirectory(target, { fsImpl: { rmSync: (file, options) => {
    attempts++; if (attempts === 1) fs.rmdirSync(file); else fs.rmSync(file, options);
  } }, wait: () => { waits++; } });
  assert.equal(attempts, 2); assert.equal(waits, 1); assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(profile, 'utf8'), 'preserved');
  for (const [code, count] of [['ENOTEMPTY', 6], ['EACCES', 1]]) {
    let calls = 0; const failure = Object.assign(Error('fixture'), { code });
    assert.throws(() => runtimeModule.removeMacRuntimeDirectory(target, { fsImpl: { rmSync: () => { calls++; throw failure; } }, wait() {} }), error => error === failure);
    assert.equal(calls, count);
  }
});

function archive(version = '7.40.20', electron = '44.9.1') {
  const source = 'const electron=require("electron");const hooks=["session-created","web-contents-created","protocol.handle","session.fromPartition","whenReady","notion.com"];';
  const files = { 'package.json': JSON.stringify({ name: 'Notion', productName: 'Notion', version, main: './.webpack/main', devDependencies: electron === null ? undefined : { electron } }), '.webpack/main/index.js': source };
  const header = { files: {} }; let offset = 0; const content = [];
  for (const [name, value] of Object.entries(files)) {
    const bytes = Buffer.from(value), parts = name.split('/'); let node = header;
    for (const part of parts.slice(0, -1)) node = (node.files[part] ||= { files: {} });
    node.files[parts.at(-1)] = { offset: String(offset), size: bytes.length }; offset += bytes.length; content.push(bytes);
  }
  const json = Buffer.from(JSON.stringify(header)), length = Math.ceil((json.length + 4) / 4) * 4;
  const pickle = Buffer.alloc(length + 4), size = Buffer.alloc(8); pickle.writeUInt32LE(length); pickle.writeUInt32LE(json.length, 4); json.copy(pickle, 8); size.writeUInt32LE(4); size.writeUInt32LE(pickle.length, 4);
  return Buffer.concat([size, pickle, ...content]);
}
function fixture(t) {
  const parent = path.resolve('.notion-switch'); fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'test-mac-launch-')), root = path.join(directory, 'state'), project = path.join(directory, 'project');
  fs.mkdirSync(root); fs.mkdirSync(path.join(project, 'src'), { recursive: true }); fs.writeFileSync(path.join(project, 'src/desktop-hook.cjs'), '// isolated fixture');
  fs.copyFileSync('src/macos-adapter-loader.cjs', path.join(project, 'src/macos-adapter-loader.cjs'));
  t.after(() => { assert.equal(path.dirname(directory), parent); fs.rmSync(directory, { recursive: true, force: true }); });
  const calls = []; let failSign = false;
  const execFileSync = (tool, args) => {
    calls.push({ tool, args });
    if (tool.endsWith('ditto')) { fs.cpSync(args[0], args[1], { recursive: true }); return ''; }
    if (tool.endsWith('plutil')) {
      const file = args.at(-1), value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (args[0] === '-convert') return JSON.stringify(value);
      if (args[0] === '-remove') delete value[args[1]];
      else value[args[1]] = args[2] === '-json' ? JSON.parse(args[3]) : args[3];
      fs.writeFileSync(file, JSON.stringify(value)); return '';
    }
    if (tool.endsWith('codesign')) { if (failSign && args.includes('--force')) throw Error('fixture signing failure'); return ''; }
    throw Error('unexpected native command');
  };
  const platform = createDesktopPlatform({ id: 'darwin', arch: 'arm64', home: directory, env: {}, execFileSync });
  const source = platform.installationLayout(path.join(directory, 'Applications/Notion.app'));
  fs.mkdirSync(source.resources, { recursive: true }); fs.mkdirSync(path.dirname(source.executable), { recursive: true });
  fs.mkdirSync(path.join(source.resources, 'zh_CN.lproj'));
  const macho = Buffer.alloc(32); macho.writeUInt32LE(0xfeedfacf); macho.writeUInt32LE(0x0100000c, 4);
  fs.writeFileSync(source.executable, macho);
  function install(version, electron) {
    const bytes = archive(version, electron); fs.writeFileSync(source.archive, bytes);
    fs.writeFileSync(path.join(source.resources, 'app-update.yml'), 'provider: generic\nurl: https://fixture.invalid/official-installer');
    fs.writeFileSync(path.join(source.appRoot, 'Contents/Info.plist'), JSON.stringify({ CFBundleName: 'Notion', CFBundleIdentifier: 'notion.id', CFBundleDisplayName: 'Notion',
      CFBundleURLTypes: ['notion'], ElectronTeamID: 'LBQJ96FQ8D', CFBundleIconFile: 'electron.icns',
      ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash: runtimeModule.headerHash(bytes) } } }));
    return bytes;
  }
  install('7.40.20');
  return { root, source, sourceProject: project, platform, calls, install, failSign: () => { failSign = true; } };
}

test('M1 launch prepares a separate bundle, updates ASAR integrity, identity and personal icon and signs before promotion', t => {
  const f = fixture(t), original = fs.readFileSync(f.source.archive), beforePlist = fs.readFileSync(path.join(f.source.appRoot, 'Contents/Info.plist'));
  const result = prepareRuntime({ ...f, source: f.source.appRoot });
  const staged = f.platform.runtimeLayout(path.join(f.root, 'runtime'));
  assert.equal(result.pendingValidation, true); assert.equal(result.platform, 'darwin');
  const info = JSON.parse(fs.readFileSync(path.join(staged.appRoot, 'Contents/Info.plist'), 'utf8'));
  assert.equal(path.basename(staged.appRoot), 'SwitchNotion.app');
  assert.equal(info.CFBundleDisplayName, 'SwitchNotion'); assert.equal(info.CFBundleName, 'Notion'); assert.equal(info.CFBundleIdentifier, 'com.notionswitch.desktop');
  assert.match(fs.readFileSync(path.join(staged.resources, 'zh_CN.lproj/InfoPlist.strings'), 'utf8'), /CFBundleName" = "SwitchNotion"/);
  assert.equal(info.CFBundleIconFile, 'SwitchNotion.icns'); assert.equal(info.CFBundleURLTypes, undefined);
  assert.equal(fs.existsSync(path.join(staged.resources, 'app-update.yml')), false);
  assert.equal(fs.existsSync(path.join(f.source.resources, 'app-update.yml')), true);
  assert.equal(info.ElectronAsarIntegrity['Resources/app.asar'].hash, runtimeModule.headerHash(fs.readFileSync(staged.archive)));
  assert.ok(readArchive(fs.readFileSync(staged.archive)).read('.webpack/main/index.js').toString().startsWith('require(require('));
  assert.deepEqual(fs.readFileSync(f.source.archive), original); assert.deepEqual(fs.readFileSync(path.join(f.source.appRoot, 'Contents/Info.plist')), beforePlist);
  assert.ok(f.calls.some(c => c.args.includes('=anchor apple generic and certificate leaf[subject.OU] = "LBQJ96FQ8D"'))); assert.ok(f.calls.some(c => c.args.includes('--force')));
  let launch;
  f.platform.launchRuntime({ container: path.join(f.root, 'runtime'), stateRoot: f.root, spawnImpl: (...args) => { launch = args; } });
  assert.equal(launch[0], staged.executable); assert.equal(launch[2].env.NOTION_SWITCH_ROOT, f.root);
});

test('signature failure preserves the working Mac runtime and never changes the official source', t => {
  const f = fixture(t), options = { ...f, source: f.source.appRoot }; prepareRuntime(options); acceptRuntime(options);
  const app = f.platform.runtimeLayout(path.join(f.root, 'runtime')), before = fs.readFileSync(app.archive);
  const next = f.install('7.40.21'); f.failSign();
  assert.equal(prepareRuntime({ ...options, force: true }).updateStatus, 'blocked');
  assert.deepEqual(fs.readFileSync(app.archive), before); assert.equal(sha256(fs.readFileSync(f.source.archive)), sha256(next));
});

test('renamed runtime can roll back to an existing legacy Notion.app without changing the profile', t => {
  const f = fixture(t), options = { ...f, source: f.source.appRoot };
  prepareRuntime(options); acceptRuntime(options);
  const container = path.join(f.root, 'runtime');
  fs.renameSync(path.join(container, 'SwitchNotion.app'), path.join(container, 'Notion.app'));
  const local = path.join(f.root, 'profile', 'fixture-session');
  fs.mkdirSync(path.dirname(local)); fs.writeFileSync(local, 'preserved');
  assert.equal(f.platform.runtimeLayout(container).appRoot, path.join(container, 'Notion.app'));
  assert.equal(prepareRuntime({ ...options, force: true }).pendingValidation, true);
  assert.equal(path.basename(f.platform.runtimeLayout(container).appRoot), 'SwitchNotion.app');
  rollbackRuntime(options);
  assert.equal(path.basename(f.platform.runtimeLayout(container).appRoot), 'Notion.app');
  assert.equal(fs.readFileSync(local, 'utf8'), 'preserved');
});

test('M1 upgrades to Notion 7.46.1 with Electron 45 and preserves signed bundle metadata and rollback', t => {
  const f = fixture(t), options = { ...f, source: f.source.appRoot };
  prepareRuntime(options); acceptRuntime(options);
  const runtime = f.platform.runtimeLayout(path.join(f.root, 'runtime'));
  const previous = f.platform.runtimeLayout(path.join(f.root, 'runtime-previous'));
  const original = fs.readFileSync(runtime.archive);
  const local = path.join(f.root, 'profile', 'fixture-session');
  fs.mkdirSync(path.dirname(local)); fs.writeFileSync(local, 'fixture local state');
  const next = f.install('7.46.1', '45.3.1');
  const status = updateStatus(options);
  assert.equal(status.originalVersion, '7.46.1', status.message);
  assert.equal(status.available, true);
  assert.equal(prepareRuntime({ ...options, syncOriginal: true }).pendingValidation, true);
  assert.deepEqual(fs.readFileSync(previous.archive), original);
  assert.equal(fs.existsSync(previous.executable), true);
  const info = JSON.parse(fs.readFileSync(path.join(runtime.appRoot, 'Contents/Info.plist'), 'utf8'));
  assert.equal(info.CFBundleIdentifier, 'com.notionswitch.desktop');
  assert.equal(info.ElectronAsarIntegrity['Resources/app.asar'].hash, runtimeModule.headerHash(fs.readFileSync(runtime.archive)));
  acceptRuntime(options);
  assert.equal(updateStatus(options).prototypeVersion, '7.46.1');
  assert.equal(updateStatus(options).previousVersion, '7.40.20');
  rollbackRuntime(options);
  assert.deepEqual(fs.readFileSync(runtime.archive), original);
  assert.equal(updateStatus(options).prototypeVersion, '7.40.20');
  assert.equal(prepareRuntime(options).updateStatus, 'held');
  assert.equal(prepareRuntime({ ...options, syncOriginal: true }).version, '7.46.1');
  acceptRuntime(options);
  assert.equal(fs.readFileSync(local, 'utf8'), 'fixture local state');
  assert.deepEqual(fs.readFileSync(f.source.archive), next);
});

test('Mac 7.48 without devDependencies requires a supported Electron framework from the same bundle', t => {
  const f = fixture(t), options = { ...f, source: f.source.appRoot };
  f.install('7.48.0', null);
  const plist = path.join(f.source.appRoot, 'Contents/Frameworks/Electron Framework.framework/Resources/Info.plist');
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  const write = (version, id = 'com.github.Electron.framework') =>
    fs.writeFileSync(plist, JSON.stringify({ CFBundleVersion: version, CFBundleIdentifier: id }));
  assert.equal(updateStatus(options).compatible, false);
  write('45.3.1', 'other.framework');
  assert.equal(updateStatus(options).compatible, false);
  write('46.0.0');
  assert.throws(() => prepareRuntime(options), /Electron/);
  write('45.3.1');
  assert.equal(ensureMacInstallation({ root: f.root, platform: f.platform }), true);
  assert.equal(updateStatus(options).originalVersion, '7.48.0');
  assert.equal(prepareRuntime({ ...options, syncOriginal: true }).version, '7.48.0');
  f.install('7.48.0', '46.0.0');
  assert.equal(updateStatus(options).compatible, false);
});

test('Mac refreshes enabled Electron integrity digests across slices only in the staged framework', t => {
  const f = fixture(t), options = { ...f, source: f.source.appRoot };
  const relative = 'Contents/Frameworks/Electron Framework.framework/Electron Framework';
  const file = path.join(f.source.appRoot, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sentinel = Buffer.from('AGbevlPCksUGKNL8TSn7wGmJEuJsXb2A');
  const digest = archive => createHash('sha256').update('Resources/app.asarSHA256' + runtimeModule.headerHash(archive)).digest();
  const framework = archive => Buffer.concat([Buffer.alloc(4 * 1024 * 1024 - 10),
    sentinel, Buffer.from([1, 1]), digest(archive), sentinel, Buffer.alloc(34), sentinel, Buffer.from([1, 1]), digest(archive)]);
  const original = framework(fs.readFileSync(f.source.archive));
  fs.writeFileSync(file, original);
  assert.equal(prepareRuntime(options).pendingValidation, true);
  const staged = f.platform.runtimeLayout(path.join(f.root, 'runtime'));
  assert.deepEqual(fs.readFileSync(path.join(staged.appRoot, relative)), framework(fs.readFileSync(staged.archive)));
  assert.deepEqual(fs.readFileSync(file), original);
});

test('Mac rejects unknown or mismatched framework integrity before signing', t => {
  const f = fixture(t);
  const file = path.join(f.source.appRoot, 'Contents/Frameworks/Electron Framework.framework/Electron Framework');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const version of [1, 2]) {
    fs.writeFileSync(file, Buffer.concat([Buffer.from('AGbevlPCksUGKNL8TSn7wGmJEuJsXb2A'), Buffer.from([1, version]), Buffer.alloc(32)]));
    assert.throws(() => prepareRuntime({ ...f, source: f.source.appRoot }), /完整性摘要/);
  }
  assert.equal(f.calls.some(call => call.args.includes('--force')), false);
});

test('a corrupt source integrity header is rejected before copying the Mac bundle', t => {
  const f = fixture(t), plist = path.join(f.source.appRoot, 'Contents/Info.plist');
  const info = JSON.parse(fs.readFileSync(plist)); info.ElectronAsarIntegrity['Resources/app.asar'].hash = 'invalid'; fs.writeFileSync(plist, JSON.stringify(info));
  assert.throws(() => prepareRuntime({ ...f, source: f.source.appRoot }), /完整性/);
  assert.equal(f.calls.some(c => c.tool.endsWith('ditto')), false);
});

test('an Intel-only Notion executable is rejected before signing or copying', t => {
  const f = fixture(t), macho = Buffer.alloc(32); macho.writeUInt32LE(0xfeedfacf); macho.writeUInt32LE(0x01000007, 4);
  fs.writeFileSync(f.source.executable, macho);
  assert.throws(() => prepareRuntime({ ...f, source: f.source.appRoot }), /Intel/);
  assert.equal(f.calls.some(c => c.tool.endsWith('ditto') || c.tool.endsWith('codesign')), false);
});

test('bundle link validation preserves internal framework links and rejects references outside the app', () => {
  let outside = false;
  const root = path.resolve('fixture-app'), link = path.join(root, 'Framework');
  const fsImpl = { realpathSync: file => file === root ? root : outside ? path.resolve('outside') : path.join(root, 'Versions/A'),
    readdirSync: () => [{ name: path.basename(link), isSymbolicLink: () => true }] };
  runtimeModule.validateBundleLinks(root, fsImpl); outside = true;
  assert.throws(() => runtimeModule.validateBundleLinks(root, fsImpl), /外部/);
});

test('Mac scanning uses the current platform automatically and needs no selection dialog when Notion exists', t => {
  const f = fixture(t);
  assert.equal(ensureMacInstallation({ root: f.root, platform: f.platform, exec: () => { throw Error('unexpected dialog'); } }), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'installation.local.json'))).source, f.source.appRoot);
});

test('missing Mac Notion offers the official website and cancellation without launching a runtime', t => {
  const f = fixture(t), calls = [], platform = { ...f.platform, discoverInstallation: () => null };
  const result = ensureMacInstallation({ root: f.root, platform, exec: (tool, args) => { calls.push({ tool, args }); return tool.endsWith('osascript') ? '打开官网' : ''; } });
  assert.equal(result, false); assert.ok(calls.some(c => c.tool.endsWith('/open') && c.args[0] === 'https://www.notion.com/desktop'));
  assert.equal(fs.existsSync(path.join(f.root, 'prepared.json')), false);
});

test('installed Mac Notion matches its bundle integrity and native hook contracts',
  { skip: process.platform !== 'darwin' && 'platform:darwin' }, t => {
    const platform = createDesktopPlatform();
    const layout = platform.discoverInstallation(process.env.NOTION_SWITCH_TEST_ROOT || path.resolve('.notion-switch/mac-arm64'));
    if (!layout) return t.skip('Mac Notion is not installed');
    const bytes = fs.readFileSync(layout.archive);
    const build = inspectDesktop(bytes, platform.compatibility, layout.appRoot);
    const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(layout.appRoot, 'Contents/Info.plist')]));
    assert.equal(build.version, info.CFBundleShortVersionString);
    assert.equal(runtimeModule.headerHash(bytes), info.ElectronAsarIntegrity['Resources/app.asar'].hash);
  });
