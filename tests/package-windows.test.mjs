import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stageWindows } from '../scripts/package-windows.mjs';
import { verifyPackagedImagePreview } from './helpers/packaged-image-preview.mjs';
import { verifyPackagedReferences, verifyPackagedInlineReferences, verifyPackagedAiBlockSources, verifyPackagedFormulaPreview, verifyPackagedAutofill, verifyPackagedDatabaseBuild, verifyPackagedInstructionSelection, verifyPackagedConversationScope, verifyPackagedWebSources, verifyPackagedResearchScope, verifyPackagedNativeWebResearch } from './helpers/packaged-references.mjs';
test('Windows ZIP streams only manifest entries and preserves Unicode and hidden directory paths', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.resolve('.notion-switch/test-zip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'NotionSwitch'), target = path.join(root, 'bundle.zip');
  fs.mkdirSync(path.join(source, '.notion-switch'), { recursive: true });
  const file = '.notion-switch/离线运行库.bin';
  fs.writeFileSync(path.join(source, file), 'synthetic');
  fs.writeFileSync(path.join(source, 'ignored.txt'), 'not in manifest');
  fs.writeFileSync(path.join(source, 'package-manifest.json'), JSON.stringify({ files: [{ file }] }));
  const options = { windowsHide: true, encoding: 'utf8', env: { ...process.env, TEST_BUNDLE: target } };
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.resolve('scripts/pack-zip.ps1'), '-Source', source, '-Destination', target], options);
  const list = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.IO.Compression.FileSystem; $zip=[IO.Compression.ZipFile]::OpenRead($env:TEST_BUNDLE); try { $zip.Entries.FullName } finally { $zip.Dispose() }'], options);
  assert.deepEqual(list.trim().split(/\r?\n/), ['NotionSwitch/package-manifest.json', 'NotionSwitch/' + file]);
});

test('the portable package uses an allowlist, carries its runtime and licenses, and excludes private state and Notion binaries', async t => {
  const parent = path.resolve('.notion-switch'), root = fs.mkdtempSync(path.join(parent, 'test-package-')), project = path.join(root, 'project');
  fs.mkdirSync(project); t.after(() => { assert.equal(path.dirname(root), parent); fs.rmSync(root, { recursive: true, force: true }); });
  for (const folder of ['src', 'scripts', 'docs']) fs.cpSync(path.resolve(folder), path.join(project, folder), { recursive: true });
  for (const folder of ['.notion-switch', 'research']) fs.mkdirSync(path.join(project, folder));
  for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'WINDOWS-使用说明.md', 'MAC-USAGE.md', 'package.json', 'NotionSwitch 启动.vbs', 'NotionSwitch 配置.vbs', 'NotionSwitch 更新.vbs']) fs.copyFileSync(path.resolve(name), path.join(project, name));
  fs.writeFileSync(path.join(project, '.notion-switch/deepseek-api-key.txt'), 'fixture secret that must never ship');
  fs.writeFileSync(path.join(project, 'research/private.txt'), 'fixture private research');
  const binary = path.join(root, 'node.exe'), license = path.join(root, 'LICENSE'); fs.writeFileSync(binary, 'synthetic Node runtime'); fs.writeFileSync(license, 'synthetic license');
  const destination = path.join(project, 'dist/test/NotionSwitch');
  const manifest = stageWindows({ sourceProject: project, destination, nodeExecutable: binary, nodeLicense: license, launcherBuilder: dir => fs.writeFileSync(path.join(dir, 'NotionSwitch.exe'), 'fixture launcher') });
  assert.equal(fs.existsSync(path.join(destination, '.notion-switch')), false); assert.equal(fs.existsSync(path.join(destination, 'research')), false);
  assert.equal(fs.existsSync(path.join(destination, 'bin/node.exe')), true); assert.equal(fs.existsSync(path.join(destination, 'licenses/NODE-LICENSE.txt')), true);
  assert.equal(manifest.requiresOfficialNotion, true); assert.equal(manifest.includesUserData, false); assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.includesWindowsGpuNative, false); assert.equal(manifest.includesWindowsGpuRuntime, false);
  assert.ok(manifest.files.some(item => item.file === 'NotionSwitch.exe'));
  const updater = await import(pathToFileURL(path.join(destination, 'scripts/client-update-helper.mjs')).href);
  assert.equal(typeof updater.applyClientUpdate, 'function', 'The packaged updater must include every static dependency');
  assert.equal(manifest.files.some(item => /Notion\.exe|private\.txt|deepseek-api-key\.txt/.test(item.file)), false);
  const documents = ['WINDOWS-使用说明.md'], visited = new Set();
  while (documents.length) {
    const name = documents.shift(); if (visited.has(name)) continue; visited.add(name);
    const content = fs.readFileSync(path.join(destination, name), 'utf8');
    for (const [, target] of content.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      if (/^[a-z][a-z\d+.-]*:|^#/i.test(target)) continue;
      const linked = path.normalize(path.join(path.dirname(name), decodeURIComponent(target.split('#')[0])));
      assert.ok(fs.existsSync(path.join(destination, linked)), `${name} links to a missing packaged document: ${linked}`);
      if (/\.md$/i.test(linked)) documents.push(linked);
    }
  }
  assert.ok(visited.has(path.normalize('docs/WINDOWS-VALIDATION-CHECKLIST.md')));
  await verifyPackagedImagePreview(path.join(destination, 'src'), path.join(root, 'Windows 用户资料', 'image state'));
  await verifyPackagedReferences(path.join(destination, 'src'), path.join(root, 'Windows 用户资料', '引用 state'));
  await verifyPackagedInlineReferences(path.join(destination, 'src'), path.join(root, 'Windows 用户资料', '浮动引用 state'));
  await verifyPackagedAiBlockSources(path.join(destination, 'src'));
  await verifyPackagedFormulaPreview(path.join(destination, 'src'));
  await verifyPackagedAutofill(path.join(destination, 'src'), path.join(root, 'Windows 用户资料', '填充 state'));
  await verifyPackagedDatabaseBuild(path.join(destination, 'src'));
  verifyPackagedInstructionSelection(path.join(destination, 'src'));
  await verifyPackagedConversationScope(path.join(destination, 'src'));
  await verifyPackagedWebSources(path.join(destination, 'src'), path.join(root, 'Windows 用户资料', '网页 sources'));
  await verifyPackagedResearchScope(path.join(destination, 'src'), path.join(root, 'Windows 用户资料', '研究 scope'));
  await verifyPackagedNativeWebResearch(path.join(destination, 'src'), path.join(root, 'Windows 用户资料', '网页研究 conversations'));
  assert.throws(() => stageWindows({ sourceProject: project, destination: path.join(root, 'outside') }), /dist/);
});
