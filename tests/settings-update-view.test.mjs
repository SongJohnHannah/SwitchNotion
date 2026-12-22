import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/settings/settings.js', import.meta.url), 'utf8');
const start = source.indexOf('async function checkUpdates() {'), end = source.indexOf("$('update-switch-notion').addEventListener", start);
assert.ok(start >= 0 && end > start);
async function render(status) {
  const nodes = new Map(), messages = [];
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, hidden: false, disabled: false, textContent: '' });
    return nodes.get(id);
  };
  const context = vm.createContext({ api: { updateStatus: async () => ({ ok: true, result: status }) }, $: element,
    result: (...args) => messages.push(args), clearTimeout() {}, clientUpdatePoll: null });
  vm.runInContext(source.slice(start, end) + '\nthis.checkUpdates = checkUpdates;', context);
  await context.checkUpdates(); return { element, messages };
}
test('successful synchronization stays green when current webpage compatibility reports a separate problem', async () => {
  const message = '原型已同步，启动检查通过。';
  const view = await render({ compatible: true, clientCompatible: false, lastStatus: 'applied', lastResult: message,
    message: '检测到网页模块的实质变化，请更新 Switch Notion。' });
  assert.deepEqual(view.messages.find(args => args[0] === 'updates-result'), ['updates-result', message, false]);
  assert.match(view.element('updates-message').textContent, /网页模块/);
});
test('a failed synchronization stays red even when the installed client and webpage are compatible', async () => {
  const view = await render({ compatible: true, clientCompatible: true, lastStatus: 'blocked', lastResult: '更新未完成。' });
  assert.equal(view.messages.find(args => args[0] === 'updates-result')[2], true);
});

test('web compatibility text separates total checks, passes, automatic matches, and failures', async () => {
  const view = await render({ compatible: true, clientCompatible: false, automaticCompatibility: { checked: 7, passed: 4, adapted: 1, blocked: 3 } });
  const text = view.element('updates-web').textContent;
  assert.match(text, /检查 7 个脚本/); assert.match(text, /通过 4 个/);
  assert.match(text, /自动识别 1/); assert.match(text, /不兼容 3 个/);
});

test('the checklist displays the running row and separates real-machine marks from automatic results', async () => {
  const nodes = new Map();
  function element(tag, className, textContent) {
    return { tag, className, textContent, dataset: {}, children: [],
      append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
      setAttribute() {}, addEventListener(type, listener) { this[type] = listener; } };
  }
  function $(id) { if (!nodes.has(id)) nodes.set(id, element(id)); return nodes.get(id); }
  const marks = [];
  const report = { id: 'a-report', target: 'a'.repeat(40), platform: 'win32', rows: [
    { id: 'meeting', name: '会议录音', scenario: '做一段测试录音', auto: 'running', manual: 'pending' },
    { id: 'chat', name: 'AI 对话', scenario: '发送测试消息', auto: 'partial', manual: 'pending', passed: 2, skipped: 1 }
  ] };
  const context = vm.createContext({ $, element, busy: false, document: {}, api: { async markUpdateCheck(mark) {
    marks.push(mark);
    report.rows[0].manual = mark.status;
    return { ok: true, result: { report, last: { after: report.target, status: 'applied' }, active: false } };
  } } });
  const renderer = source.slice(source.indexOf('let checklistSignature;'), source.indexOf('async function refreshUpdateChecklist()'));
  vm.runInContext(renderer + '\nthis.renderUpdateChecklist = renderUpdateChecklist;', context);
  const view = phase => context.renderUpdateChecklist({ report, last: { after: report.target, status: phase }, active: phase === 'testing' });
  const table = $('update-checklist-rows');
  view('testing');
  assert.equal(table.children[0].dataset.state, 'running');
  assert.match($('update-checklist-progress').textContent, /正在检查会议录音/);
  report.rows[1].auto = 'running';
  view('testing');
  assert.match($('update-checklist-progress').textContent, /并行检查.*会议录音.*AI 对话/);
  report.rows[1].auto = 'partial';
  view('testing');
  assert.match(table.children[1].children[1].children[0].textContent, /跳过/);
  assert.equal(table.children[0].children[2].children.length, 1, 'Do not mark the old runtime while tests are running');
  report.rows[0].auto = 'passed';
  view('applied');
  await table.children[0].children[2].children.find(node => node.textContent === '×').click();
  assert.deepEqual(JSON.parse(JSON.stringify(marks)), [{ reportId: report.id, featureId: 'meeting', status: 'failed' }]);
  assert.match($('update-checklist-progress').textContent, /实机已验收 1\/2 · 1 项失败/);
  assert.equal(table.children[0].children[1].children[0].textContent, '✓ 通过');
  assert.equal(table.children[0].children[2].children[0].textContent, '× 失败');
  assert.equal($('update-repairs').hidden, false);
  assert.match($('update-repairs').textContent, /会议录音/);
  assert.ok(!table.children[0].children[2].children.some(node => node.textContent === '清除'));
  await table.children[0].children[2].children.find(node => node.textContent === '✓').click();
  assert.equal($('update-repairs').hidden, true);
});

test('the primary action shows the local upgrade target even without Git support', async () => {
  const view = await render({ prototypeVersion: '7.47.0', originalVersion: '7.48.0', client: { supported: false, upgradeVersion: '7.48.0' } });
  assert.equal(view.element('update-switch-notion').disabled, false);
  assert.match(view.element('client-code-help').textContent, /7\.47\.0.*7\.48\.0/);
  assert.equal((await render({ client: { supported: false } })).element('update-switch-notion').disabled, true);
});
