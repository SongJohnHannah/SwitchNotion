import fs from 'node:fs';
import path from 'node:path';
import parser from '../src/compat/parser.cjs';

// Only locally generated edits and constrained CSS identifiers. The model never supplies JavaScript,
// a filesystem path, a shell command, or a range to delete.
const eligible = /^(?:[\w-]+\/)*[\w-]+\.[cm]?js$/;
const sensitive = /(?:^|[\/-])(?:tests?|spec|check|repair|release|publish|deploy|build|package|start-desktop|compat|original|fixtures|ci|auth|login|credential|session|consent|billing|key|keys|notion|permissions|validation|signature|integrity|safety|git|payment|tokens|access|accessibility|secrets|credentials|account|token|provider|permission|policy|security|crypto|routing|update|settings|preload-bridge|operator|installer|parser|vendor|approval|mutation|secret|webhook|sandbox|executor|shell|network|mcp|tools?|filesystem|file|download|upload|proxy|command|write)(?:[\/.-]|$)/i;
const privateText = /(?:sk-|ntn_|secret_|gh[pousr]_)[\w-]{6}|(?:password|private.key|api.key|authorization|bearer|cookie|secret|credential|access.token)|https?:|[A-Z]:\\|\/(?:Users|home)\/|[\w.+-]+@[\w.-]+/i;
const selector = /^[.#][a-zA-Z][\w-]{1,70}$/;
const safeMember = /^(?:length|size|width|height|top|bottom|left|right|x|y|name|label|textContent|value|type|id|items|status|title|data|target|currentTarget|children|rows|blocks|results|options|tags|entries|groups|pages|lines|records|attributes|description|subtitle|body|detail|text|summary|firstChild|parentElement|classList|dataset|style|content|message)$/;

const listMethod = /^(?:map|flatMap|filter|find|findIndex|some|every|forEach)$/;
const textMethod = /^(?:trim|trimStart|trimEnd|toLowerCase|toUpperCase|startsWith|endsWith|split)$/;
const valuePath = node => node.type === 'Identifier' ||
  node.type === 'MemberExpression' && !node.computed && safeMember.test(node.property.name) && valuePath(node.object);
const domQuery = node => node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
  !node.callee.computed && ['querySelector', 'closest', 'getElementById'].includes(node.callee.property.name);

export function candidates(file, source, focus = []) {
  if (!eligible.test(file) || sensitive.test(file) || source.length > 250000) return [];
  let tree;
  try { tree = parser.parse(source, { ecmaVersion: 2024, sourceType: 'module', locations: true }); } catch { return []; }
  const lines = source.split(/\r?\n/), choices = [];
  function add(node, kind, values, start = node.start, end = node.end) {
    const line = node.loc.start.line;
    const context = lines.slice(Math.max(0, line - 3), line + 2).join('\n');
    if (node.loc.end.line !== line || end - start > 128 || privateText.test(context) || context.length > 900 || /(?:\.exec\(|eval\(|require\(|\b(?:grant|admin|allow|deny|approve|secure|isTrusted|bypass|delete|unlink|writeFile|fetch)\b)/i.test(context)) return;
    if (focus.length && !focus.some(n => Math.abs(n - line) <= 24)) return;
    choices.push({ file, line, context, kind, original: source.slice(start, end), start, end, values });
  }
  function walk(node, parent) {
    if (!node?.type) return;
    if (node.type === 'MemberExpression' && !node.optional && !node.computed && (valuePath(node.object) || domQuery(node.object)) &&
        safeMember.test(node.property.name) && (['VariableDeclarator', 'ReturnStatement', 'Property', 'TemplateLiteral', 'BinaryExpression', 'LogicalExpression'].includes(parent.type) ||
          parent.type === 'MemberExpression' && parent.object === node && valuePath(parent)) &&
        source.slice(node.object.end, node.property.start) === '.') {
      add(node, 'null-safe read', ['?.'], node.object.end, node.property.start);
    }
    // Keep an explicit 0, false or empty label when applying display defaults.
    if (node.type === 'LogicalExpression' && node.operator === '||' && valuePath(node.left) &&
        node.right.type === 'Literal' && ['number', 'string', 'boolean'].includes(typeof node.right.value) &&
        ['VariableDeclarator', 'ReturnStatement', 'Property', 'TemplateLiteral'].includes(parent.type)) {
      const gap = source.slice(node.left.end, node.right.start);
      if (/^\s*\|\|\s*$/.test(gap)) {
        const start = node.left.end + gap.indexOf('||');
        add(node, 'preserve explicit zero, false or empty text', ['??'], start, start + 2);
      }
    }
    if (node.type === 'CallExpression') {
      const [first, second] = node.arguments, method = node.callee.property?.name || node.callee.name;
      const receiver = node.callee.object;
      if (node.callee.type === 'MemberExpression' && !node.callee.computed && !node.callee.optional && valuePath(receiver)) {
        const input = source.slice(receiver.start, receiver.end);
        if (/^[\w$]+(?:\.[\w$]+)*$/.test(input)) {
          if (listMethod.test(method)) add(receiver, 'missing list', ['(' + input + ' ?? [])']);
          if (textMethod.test(method)) add(receiver, 'missing text', ["(" + input + " ?? '')"]);
        }
      }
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

export function repairChoices(inputs, files) {
  const byFile = [];
  for (const [file, focus] of files) {
    if (!eligible.test(file) || sensitive.test(file)) continue;
    const source = inputs.get(file);
    if (!source) continue;
    const items = candidates(file, source, focus);
    if (focus.length) {
      const distance = item => Math.min(...focus.map(line => Math.abs(line - item.line)));
      items.sort((a, b) => distance(a) - distance(b));
    }
    if (items.length) byFile.push(items);
    if (byFile.length >= 24) break;
  }
  // One busy renderer file must not crowd out a related failing module.
  const choices = [];
  for (let index = 0; choices.length < 24 && byFile.some(items => items[index]); index++) {
    for (const items of byFile) if (items[index] && choices.length < 24) choices.push(items[index]);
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

// Decode model output as references to reviewed operations. Build every edit
// in memory before writing any part of a multi-file change to the worktree.
export function decodeEdits(response, choices) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw Error('Invalid response');
  if (!Object.keys(response).length) return [];
  const list = Object.hasOwn(response, 'edits') && Object.keys(response).length === 1 ? response.edits : [response];
  if (!Array.isArray(list) || list.length > 6) throw Error('Invalid edit count');
  const edits = [];
  for (const edit of list) {
    if (!Number.isInteger(edit?.id) || !choices[edit.id] || !Object.hasOwn(edit, 'value') || Object.keys(edit).length !== 2) throw Error('Invalid edit');
    const choice = choices[edit.id];
    if (edits.some(({ choice: old }) => old.file === choice.file && choice.start < old.end && choice.end > old.start)) throw Error('Overlapping edits');
    edits.push({ choice, text: replacement(choice, edit.value) });
  }
  if (new Set(edits.map(edit => edit.choice.file)).size > 3) throw Error('Too many files');
  return edits;
}

export function prepareEdits(work, edits) {
  const files = new Map();
  for (const { choice, text } of [...edits].sort((a, b) => b.choice.start - a.choice.start)) {
    const { file, start, end, original } = choice;
    const target = path.join(fs.realpathSync(work), file);
    if (!files.has(file)) {
      if (!eligible.test(file) || sensitive.test(file) || !fs.lstatSync(target).isFile() ||
          fs.realpathSync(target) !== path.resolve(target)) throw Error('Invalid repair target');
      const source = fs.readFileSync(target, 'utf8');
      files.set(file, { target, source, patched: source });
    }
    const entry = files.get(file);
    if (entry.patched.slice(start, end) !== original) throw Error('Source changed');
    entry.patched = entry.patched.slice(0, start) + text + entry.patched.slice(end);
  }
  for (const [file, { patched }] of files) {
    // Electron loads the desktop entry as CommonJS, including its early return.
    const hook = file === 'src/desktop-hook.cjs';
    parser.parse(patched, { ecmaVersion: 2024, sourceType: hook ? 'script' : 'module', allowReturnOutsideFunction: hook });
  }
  return files;
}
