import fs from 'node:fs';
import path from 'node:path';
import parser from '../src/compat/parser.cjs';

// Only literal edits and null-safe reads. The model never supplies JavaScript,
// a filesystem path, a shell command, or a range to delete.
const eligible = /^src\/(?:[\w-]+\/)*[\w-]+\.(?:c?js)$/;
const sensitive = /(?:^|[\/-])(?:auth|login|credential|account|token|provider|permission|policy|security|crypto|routing|update|settings|preload-bridge|operator|installer|parser|vendor|approval|mutation|secret|webhook|sandbox|executor|shell|network|mcp|tools?|filesystem|file|download|upload|proxy|command|write)(?:[\/.-]|$)/i;
const privateText = /(?:sk-|ntn_|secret_|gh[pousr]_)[\w-]{6}|(?:password|private.key|api.key|authorization|bearer|cookie|secret|credential|access.token)|https?:|[A-Z]:\\|\/(?:Users|home)\/|[\w.+-]+@[\w.-]+/i;
const selector = /^[.#][a-zA-Z][\w-]{1,70}$/;
const safeMember = /^(?:length|size|width|height|top|bottom|left|right|x|y|name|label|textContent|value|type|id|items|status|title|data|target|currentTarget|children|firstChild|parentElement|classList|dataset|style|content|message)$/;

export function candidates(file, source, focus = []) {
  if (!eligible.test(file) || sensitive.test(file) || source.length > 250000) return [];
  let tree;
  try { tree = parser.parse(source, { ecmaVersion: 2024, sourceType: 'module', locations: true }); } catch { return []; }
  const lines = source.split(/\r?\n/), choices = [];
  function add(node, kind, values, start = node.start, end = node.end) {
    const line = node.loc.start.line;
    const context = lines.slice(Math.max(0, line - 3), line + 2).join('\n');
    if (privateText.test(context) || context.length > 900 || /(?:\.exec\(|eval\(|require\(|\b(?:grant|admin|allow|deny|approve|secure|isTrusted|bypass|delete|unlink|writeFile|fetch)\b)/i.test(context)) return;
    if (focus.length && !focus.some(n => Math.abs(n - line) <= 24)) return;
    choices.push({ file, line, context, kind, original: source.slice(start, end), start, end, values });
  }
  function walk(node, parent) {
    if (!node?.type) return;
    if (node.type === 'MemberExpression' && !node.optional && !node.computed && node.object.type === 'Identifier' &&
        safeMember.test(node.property.name) && ['VariableDeclarator', 'ReturnStatement', 'Property', 'TemplateLiteral', 'BinaryExpression', 'LogicalExpression'].includes(parent.type) &&
        source.slice(node.object.end, node.property.start) === '.') {
      add(node, 'null-safe read', ['?.'], node.object.end, node.property.start);
    }
    if (node.type === 'CallExpression') {
      const [first, second] = node.arguments, method = node.callee.property?.name || node.callee.name;
      if (['querySelector', 'querySelectorAll', 'matches', 'closest'].includes(method) && first?.type === 'Literal' && selector.test(first.value)) {
        add(first, 'single CSS class or id', []);
      }
      if (method === 'setTimeout' && second?.type === 'Literal' && Number.isSafeInteger(second.value) && second.value >= 16 && second.value <= 10000) {
        add(second, 'UI delay in ms', [16, 32, 50, 100, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2000].filter(n => n !== second.value && n <= 2 * second.value));
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(value => walk(value, node));
      else if (child?.type) walk(child, node);
    }
  }
  walk(tree);
  return choices;
}

export function repairChoices(project, log) {
  // Project-relative locations only. Test titles, assertions, paths, logs,
  // crash dumps and runtime settings never become part of the prompt.
  const files = new Map(), tests = new Set();
  const failed = log.split(/^not ok \d+ - /m).slice(1, 10).map(block => block.split(/^\s*\.\.\./m)[0].slice(0, 12000).replace(/\\+/g, '/'));
  for (const block of failed) {
    for (const [, file, line] of block.matchAll(/\b(src\/[\w/-]+\.c?js):(\d+)/g)) {
      if (!eligible.test(file)) continue;
      if (!files.has(file)) files.set(file, []);
      files.get(file).push(Number(line));
    }
    for (const [, test] of block.matchAll(/\btests\/([\w-]+\.test\.mjs):/g)) tests.add(test);
  }
  for (const test of tests) {
    const testFile = path.join(project, 'tests', test);
    if (!fs.lstatSync(testFile, { throwIfNoEntry: false })?.isFile()) continue;
    for (const [, file] of fs.readFileSync(testFile, 'utf8').matchAll(/['"](?:\.\.\/)?(src\/[\w/-]+\.c?js)['"]/g)) {
      if (!files.has(file)) files.set(file, []);
    }
  }
  const choices = [];
  for (const [file, focus] of files) {
    if (!eligible.test(file) || sensitive.test(file)) continue;
    const target = path.join(project, file);
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(target) !== path.resolve(target)) continue;
    const source = fs.readFileSync(target, 'utf8');
    for (const choice of candidates(file, source, focus)) {
      choices.push(choice);
      if (choices.length >= 24) return choices;
    }
  }
  return choices;
}

export function replacement(choice, value) {
  if (choice.values.length) {
    if (!choice.values.includes(value)) throw Error('Invalid value');
    return String(value);
  }
  if (choice.kind !== 'single CSS class or id' || typeof value !== 'string' || !selector.test(value) ||
      value[0] !== choice.original[1] || value === choice.original.slice(1, -1)) throw Error('Invalid selector');
  return JSON.stringify(value);
}
