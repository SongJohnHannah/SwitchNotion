import fs from 'node:fs';
import path from 'node:path';

// Index only project sources in the detached Git checkout. Never follow
// workspace links, inspect runtime data, or send the dependency graph.
const sources = /^(?:[\w-]+\/)*[\w-]+\.(?:[cm]?js|py|ps1|css|html|ts|tsx|jsx|sh)$/;
const excluded = /(?:^|\/)(?:outputs?|dist|vendor|third-party|original|fixtures|node_modules|implementations|research|assets|media-kit)\//i;
const tests = /^(?:[\w-]+\/)*tests\/[\w./-]+\.test\.mjs$/;

function closure(graph, initial) {
  const visited = new Set(initial);
  for (const file of visited) for (const next of graph.get(file) || []) visited.add(next);
  return visited;
}

export function repairScope(project, tracked) {
  const root = fs.realpathSync(project);
  const inputs = new Map(), imports = new Map(), consumers = new Map();
  for (const file of tracked) {
    if ((!sources.test(file) && !tests.test(file)) || excluded.test(file) || file.split('/').includes('..')) continue;
    const target = path.join(root, file);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 512000 || fs.realpathSync(target) !== target) continue;
    inputs.set(file, fs.readFileSync(target, 'utf8'));
  }
  for (const [file, source] of inputs) {
    const dependencies = new Set();
    const add = name => {
      if (!inputs.has(name) || name === file) return;
      dependencies.add(name);
      if (!consumers.has(name)) consumers.set(name, new Set());
      consumers.get(name).add(file);
    };
    // Include literal paths used by fixture loaders as well as import/require.
    for (const [, spec] of source.matchAll(/['"]((?:\.{1,2}\/|[\w-]+\/)[\w./-]+)['"]/g)) {
      const relative = path.posix.join(path.posix.dirname(file), spec);
      add(spec);
      add(relative);
      if (!path.posix.extname(relative)) {
        for (const suffix of ['.js', '.cjs', '.mjs', '/index.js', '/index.cjs']) add(relative + suffix);
      }
    }
    if (file.endsWith('.py')) {
      for (const [, spec] of source.matchAll(/^\s*(?:from|import)\s+([\w.]+)/gm)) {
        const module = spec.replace(/^\./, '').replaceAll('.', '/') + '.py';
        add(module);
        add(path.posix.join(path.posix.dirname(file), module));
      }
    }
    imports.set(file, dependencies);
  }
  return {
    inputs,
    affected(files) { return closure(consumers, files); },
    failures(log) {
      const direct = new Map(), failedTests = new Set(), reasons = new Set();
      const blocks = log.split(/^not ok \d+ - /m).slice(1, 25);
      for (const part of blocks) {
        const block = part.split(/^\s*\.\.\./m)[0].slice(0, 16000).replace(/\\+/g, '/');
        for (const [, name, line] of block.matchAll(/(?:^|[/'"(\s])((?:[\w-]+\/)*[\w.-]+\.(?:[cm]?js|py|ps1|css|html|ts|tsx|jsx|sh)):(\d+)/gm)) {
          const segments = name.split('/');
          while (segments.length) {
            const file = segments.join('/');
            if (inputs.has(file)) {
              if (tests.test(file)) failedTests.add(file);
              else {
                if (!direct.has(file)) direct.set(file, []);
                direct.get(file).push(Number(line));
              }
              break;
            }
            segments.shift();
          }
        }
        for (const reason of ['TypeError', 'RangeError', 'ReferenceError', 'AssertionError', 'SyntaxError', 'ERR_TEST_FAILURE', 'ERR_MODULE_NOT_FOUND']) {
          if (block.includes(reason)) reasons.add(reason);
        }
      }
      const reachable = closure(imports, failedTests);
      // A stack frame is stronger evidence than a broad import from a test.
      // Keep the fallback for assertion failures without production frames.
      for (const file of reachable) if (!direct.has(file) && !tests.test(file)) direct.set(file, []);
      return { files: direct, reasons: [...reasons] };
    }
  };
}
