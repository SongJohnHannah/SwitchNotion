// A project-owned reference case, never a training request or a stored conversation.
// Only the fixed case and coarse diagnostic labels can reach the repair model.
export const restoreCase = {
  revision: '9004217',
  platform: 'win32',
  beforePageMs: 56369,
  afterPageMs: [5224, 6962],
  firstVisibleMs: 8494,
  guidance: 'Windows 实测参考，Mac 共用策略。目标窗口约 5 秒内、页面约 5–7 秒，正文可见单独复测。窗口调度改变时保留工作区缓存，网页代码改变仍要刷新适配。优先恢复页面，只有隐藏的快速搜索最多等待 4500ms，主动打开立即放行。全量清理等待上限 750ms，同客户端仅刷新适配时 50ms。仅复用带指纹的公开资源。不得改计时、放宽判定、关闭功能或跳过校验。'
};

const files = new Set(['restore-budget.test.mjs', 'restore-priority.test.mjs', 'asset-cache.test.mjs',
  'windows-launcher-speed.test.mjs', 'runtime-update.test.mjs', 'macos-adapter-update.test.mjs']);
export const restoreTest = name => files.has(name);

export function restoreContext(report, baseline, phase, log = '') {
  if (phase === 'quota') return;
  const speed = phase === 'diagnostics' && report.rows.some(row => row.id === 'speed' && row.auto === 'failed') &&
    report.speedSample?.slow >= 2;
  const regression = /^not ok \d+ - restore budget - /m.test(log) || baseline.failures.some(id => baseline.states.get(id)?.failedFiles?.some(restoreTest));
  if (!speed && !regression) return;
  const symptoms = speed ? ['window', 'page', 'wake'].filter(key => report.speedSample[key] === true) : [];
  return { ...restoreCase, currentPlatform: process.platform, repeatedSlow: !!speed, symptoms };
}

// The model may select only an exact reviewed replacement at a unique site
// for which the corresponding isolated regression test actually failed.
export function restoreChoices(inputs, log) {
  const choices = [];
  const failures = new Set([...log.matchAll(/^not ok \d+ - restore budget - ([^\r\n]+)$/gm)].map(match => match[1]));
  function offer(test, file, pattern, value) {
    if (!failures.has(test)) return;
    const source = inputs.get(file);
    if (!source) return;
    const matches = [...source.matchAll(pattern)];
    if (matches.length !== 1) return;
    const [context, original] = matches[0];
    const start = matches[0].index + context.lastIndexOf(original);
    if (typeof value === 'number' && test === 'cache wait' && Number(original) > 0 && Number(original) <= value) return;
    if (original === String(value)) return;
    choices.push({ file, kind: 'restore budget - ' + test, line: source.slice(0, start).split('\n').length,
      context, original, values: [value], start, end: start + original.length });
  }
  offer('hidden search', 'src/launch-timing.cjs', /const remaining = (\d{1,6}) - \(now\(\) - initial\);/g, 4500);
  offer('cache wait', 'src/asset-cache.cjs', /function startAssetCache\(\{ whenReady, waitMs = (\d{1,6}), \.\.\.options \}\)/g, 750);
  offer('cache wait', 'src/asset-cache.cjs', /retaining \? Math\.min\(waitMs, (\d{1,6})\) : waitMs/g, 50);
  offer('desktop HTTP reuse', 'src/desktop-hook.cjs',
    /preserveHttpOnAdapterChange: (false|platform\.id === 'win32') \}\);/g, 'true');
  offer('desktop HTTP reuse', 'src/desktop-hook.cjs',
    /if \(cache\.reuseHttp \|\| cache\.canReuseAsset\(req\)\) return normal\((req|platform\.id === 'win32' \? upstreamAssetRequest\(req\) : req)\);/g,
    'upstreamAssetRequest(req)');
  return choices;
}
