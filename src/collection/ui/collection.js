'use strict';
const api = window.collection, $ = id => document.getElementById(id);
let state, chosen, expanded = false, activePanel = 'destination', selectedJob, destinationResults = [], cursors = {}, searchTimer, refreshTimer, searchVersion = 0, checkingAccounts = false;
let redistillSource, queueAction, initialRefresh, workspaceLoad, previousDestination, destinationVersion = 0;
const names = { paragraph: '正文', heading: '标题', quote: '引用', list: '列表', code: '代码', divider: '分隔', link: '链接', image: '图片', video: '视频', audio: '音频' };
const statuses = { queued: '等待下载', reading: '识别中', downloading: '下载中', waiting_processing: '等待整理', processing: '转写／识别', uploading: '上传中', saving: '保存中', awaiting_selection: '待选择', needs_login: '需检查原网页', completed: '已保存', partial: '处理未完成', failed: '失败', paused: '已暂停', cancelled: '已停止', interrupted: '可继续' };
const active = ['queued', 'reading', 'downloading', 'waiting_processing', 'processing', 'uploading', 'saving'];
const resumable = ['failed', 'partial', 'paused', 'cancelled', 'interrupted', 'needs_login'];
function taskCards() {
  const { jobs, latestCompletion } = state;
  if (jobs.length || !latestCompletion?.title) return jobs;
  return [{ ...latestCompletion, status: 'completed', message: '已保存到 Notion' }];
}
function taskStatus(jobs) {
  const processing = jobs.filter(job => active.includes(job.status)).length;
  const attention = jobs.filter(job => !active.includes(job.status) && job.status !== 'completed').length;
  const completed = jobs.length - processing - attention;
  const text = [processing ? '处理中 ' + processing : '', attention ? '未完成 ' + attention : '', completed ? '已完成 ' + completed : ''].filter(Boolean).join(' · ');
  return { text, tone: attention ? 'attention' : processing ? 'busy' : 'done' };
}
function renderQueueControls() {
  if (!state) return;
  const busy = !!queueAction || state.pausing;
  $('queue-controls').hidden = !state.jobs.some(job => job.status !== 'completed');
  $('pause-all').disabled = busy || !state.jobs.some(job => active.includes(job.status));
  $('resume-all').disabled = busy || !state.jobs.some(job => resumable.includes(job.status));
  $('pause-all').textContent = queueAction === 'pause-all' || state.pausing ? '暂停中…' : '全部暂停';
  $('resume-all').textContent = queueAction === 'resume-all' ? '继续中…' : '全部继续';
}
async function runQueueAction(action) {
  if (queueAction) return;
  queueAction = action; renderQueueControls();
  message(action === 'pause-all' ? '正在暂停全部下载和整理，保留已完成进度…' : '正在将全部未完成任务加入队列…');
  try { const result = await request(action); await refresh(); message(result.message); }
  catch {} finally { queueAction = undefined; renderQueueControls(); }
}
const element = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
function message(text, error = false) { $('message').textContent = text || ''; $('message').hidden = !text; $('message').classList.toggle('error', error); }
async function request(action, input, { reportError = true } = {}) {
  const response = await api.request(action, input);
  if (!response.ok) {
    if (reportError) message(response.error, true);
    const error = Error(response.error);
    error.code = response.code;
    throw error;
  }
  return response.result;
}
function button(label, callback, cls = 'text') { const b = element('button', cls, label); b.type = 'button'; b.addEventListener('click', () => Promise.resolve().then(callback).catch(() => {})); return b; }
const reportLinks = job => (job?.pages || []).map(page => button(page.name + ' ↗', () => request('open-page', { id: job.id, report: page.key })));
function setExpanded(value) { expanded = value; $('expanded').hidden = !value; $('expand').textContent = value ? '收起选项 ⌃' : '展开选项 ⌄'; $('expand').setAttribute('aria-expanded', String(value)); void api.request('expand', { expanded: value }); if (value && activePanel === 'destination') void loadWorkspaces().catch(() => {}); }
function setPanel(name, focus = false) {
  activePanel = name;
  for (const tab of document.querySelectorAll('[data-tab]')) { const current = tab.dataset.tab === name; tab.setAttribute('aria-selected', String(current)); tab.tabIndex = current ? 0 : -1; if (current && focus) tab.focus(); }
  for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== name;
  if (expanded && name === 'destination') void loadWorkspaces().catch(() => {});
}
// The engine is saved independently. New tasks inherit it from the service,
// while selecting items in an existing preview keeps that task's engine.
const transcriptionEngine = $('transcription-engine');
function showTranscriptionEngine(engine) {
  transcriptionEngine.querySelector(engine === 'deepseek' ? '[value="deepseek"]' : '[value="local"]').checked = true;
  transcriptionEngine.disabled = !$('transcribe').checked;
}
$('transcribe').addEventListener('change', () => { transcriptionEngine.disabled = !$('transcribe').checked; });
transcriptionEngine.addEventListener('change', async event => {
  const engine = event.target.value;
  const previous = state.settings.transcriptionEngine;
  transcriptionEngine.disabled = true;
  try {
    await request('configure', { settings: { transcriptionEngine: engine } });
    state.settings.transcriptionEngine = engine;
  } catch {
    showTranscriptionEngine(previous);
  } finally {
    transcriptionEngine.disabled = !$('transcribe').checked;
  }
});
function readOptions() {
  return { transcribe: $('transcribe').checked, vision: $('vision').checked || $('vision-local').checked,
    visionEngine: $('vision-local').checked ? 'local' : 'deepseek', denseOcr: $('dense-ocr').checked, compress: $('compress').checked, keepLocal: !$('delete-local').checked,
    ocrWorkers: Number($('ocr-workers').value),
    quality: $('quality').value, types: [...$('type-options').querySelectorAll('input:checked')].map(i => i.value), destination: chosen, extraction: state.settings.extraction };
}
function showOptions(options) { $('vision').checked = options.vision && options.visionEngine !== 'local'; $('vision-local').checked = options.vision && options.visionEngine === 'local';
  $('dense-ocr').checked = options.denseOcr;
  $('ocr-workers').value = String(options.ocrWorkers || 1);
  for (const id of ['transcribe', 'compress']) $(id).checked = options[id]; $('delete-local').checked = !options.keepLocal; $('quality').value = options.quality;
  showTranscriptionEngine(options.transcriptionEngine);
  for (const input of $('type-options').querySelectorAll('input')) input.checked = options.types.includes(input.value); }
async function refresh() {
  const next = await request('state'), first = !state, previousError = state?.shortcutError || state?.configError; state = next;
  if (first) { chosen = state.defaultDestination ?? state.settings.destination; showOptions(state.settings); $('shortcut-input').value = state.settings.shortcut; $('browser-port').value = state.settings.browserPort; $('browser-path').value = state.settings.browserExecutable; $('browser-profile').value = state.settings.browserProfile || ''; $('proxy').value = state.settings.proxy; }
  $('shortcut').textContent = state.settings.shortcut.replace('CommandOrControl', navigator.platform.includes('Mac') ? '⌘' : 'Ctrl').replaceAll('+', ' ');
  showDestination();
  $('queue-state').textContent = state.active ? state.active + ' 个任务处理中' : '支持链接与本地路径，原始内容优先';
  const cards = taskCards(), tasks = taskStatus(cards);
  $('task-status').hidden = !cards.length; $('queue-state').hidden = !!cards.length;
  $('task-status').className = 'task-status ' + tasks.tone; $('task-status').textContent = tasks.text;
  $('task-status').title = cards.length + ' 条收集任务，点击查看进度';
  renderQueueControls();
  $('keep-history').checked = state.settings.keepHistory;
  $('result-link').hidden = !state.latestCompletion;
  $('last-result').hidden = !!state.latestCompletion?.pages?.length;
  $('last-report-links').replaceChildren(...reportLinks(state.latestCompletion));
  $('last-redistill').hidden = !state.latestCompletion?.canRedistill;
  $('components').textContent = (state.binaries.downloader ? '下载器已就绪' : '下载器待准备') + ' · ' + (state.binaries.ffmpeg ? '媒体处理已就绪' : '媒体处理待准备') + (state.lastError ? ' · ' + state.lastError : '');
  $('prepare').disabled = state.preparing;
  $('local-directory').textContent = '本地资料保存到：' + (state.settings.outputDirectory || state.defaultDownloadDirectory || '系统下载目录 / NotionSwitch') + ' / 链接标题';
  if (state.shortcutError || state.configError) message(state.shortcutError || state.configError, true);
  else if (previousError && $('message').textContent === previousError) message('');
  renderFavorites(); renderTasks(cards);
  if (selectedJob) renderSelection(state.jobs.find(j => j.id === selectedJob));
}
function ensureState() {
  if (state) return Promise.resolve();
  return initialRefresh ??= refresh().finally(() => { initialRefresh = undefined; });
}
function loadWorkspaces() {
  if (workspaceLoad) return workspaceLoad;
  if ($('workspace').dataset.loaded) return Promise.resolve();
  return workspaceLoad = populateWorkspaces().finally(() => { workspaceLoad = undefined; });
}
async function populateWorkspaces() {
  await ensureState();
  const data = await request('workspaces'), select = $('workspace'), current = select.value;
  select.replaceChildren(element('option', '', '选择工作区'));
  select.options[0].value = '';
  for (const item of data.workspaces) { const option = element('option', '', item.name + (item.readOnly ? '（只读）' : '')); option.value = item.id; option.disabled = item.readOnly; select.append(option); }
  const writable = data.workspaces.filter(w => !w.readOnly);
  const automatic = writable.length === 1 ? (data.autoSelectWorkspaceId ?? writable[0].id) : '';
  select.value = [current, chosen?.workspaceId, automatic].find(id => writable.some(w => w.id === id)) || ''; select.dataset.loaded = '1';
  if (data.selectionHint) $('destinations').replaceChildren(element('p', 'hint', data.selectionHint));
  if (select.value) await searchDestinations();
  else updateDestinationSelection();
}
async function searchDestinations(more = false) {
  const version = ++searchVersion;
  const workspaceId = $('workspace').value, query = $('destination-search').value.trim(), list = $('destinations');
  if (!more) {
    cursors = {}; destinationResults = [];
    list.replaceChildren(); $('more-destinations').hidden = true;
  }
  if (!workspaceId) return;
  let result;
  try { result = await request('destinations', { workspaceId, query, cursors }, { reportError: false }); }
  catch (error) { if (version === searchVersion) message(error.message, true); return; }
  if (version !== searchVersion) return;
  cursors = result.cursors; destinationResults = more ? [...destinationResults, ...result.results] : result.results;
  list.replaceChildren();
  if (!destinationResults.length) list.append(element('p', 'hint', '没有找到已授权位置。请在 Notion 目标页面中添加对应连接。'));
  const databases = destinationResults.filter(item => item.kind === 'database');
  for (const item of [...databases, ...destinationResults.filter(item => item.kind === 'page')]) {
    const b = button('', () => choose(item), 'destination-item');
    b.dataset.id = item.id; b.dataset.workspaceId = item.workspaceId;
    if (item.dataSourceId) b.dataset.dataSourceId = item.dataSourceId;
    const indicator = element('span', 'destination-selected', '✓ 已选中'); indicator.setAttribute('aria-hidden', 'true');
    b.append(element('span', 'destination-label', (item.kind === 'database' ? '▦  ' : '▤  ') + item.label), element('small', '', item.kind === 'database' ? '数据库' : '父页面'), indicator); list.append(b);
  }
  $('more-destinations').hidden = !result.hasMore;
  if (!chosen && !query) {
    const favorites = state.settings.favorites.filter(item => item.kind === 'database' && item.workspaceId === workspaceId);
    const remembered = state.settings.destination?.workspaceId === workspaceId ? state.settings.destination : favorites.length === 1 ? favorites[0] : null;
    const target = databases.find(item => sameDestination(item, remembered)) || (databases.length === 1 && cursors.database === null ? databases[0] : null);
    if (target) { await choose(target, previousDestination !== undefined); return; }
  }
  updateDestinationSelection();
}
const sameDestination = (left, right) => left?.id === right?.id && left?.workspaceId === right?.workspaceId && left?.dataSourceId === right?.dataSourceId;
function updateDestinationSelection() {
  for (const node of document.querySelectorAll('.destination-item, .favorite-chip')) {
    const selected = sameDestination(node.dataset, chosen);
    node.classList.toggle('selected', selected); node.setAttribute('aria-pressed', String(selected));
    const indicator = node.querySelector('.destination-selected'); if (indicator) indicator.hidden = !selected;
    const check = node.querySelector('.favorite-check'); if (check) check.hidden = !selected;
  }
  for (const id of ['favorite', 'default-destination', 'open-destination']) $(id).disabled = !chosen;
  $('create-library').disabled = !chosen || chosen.kind !== 'page' || chosen.workspaceId !== $('workspace').value;
  const favorite = state?.settings.favorites.some(item => sameDestination(item, chosen));
  $('favorite').textContent = favorite ? '★ 已收藏 · 点击取消' : '☆ 收藏当前位置';
}
function showDestination() {
  $('destination-pill').textContent = chosen ? [chosen.workspaceName, chosen.label].filter(Boolean).join(' / ') + ' ⌄' : '选择工作区、数据库或页面 ⌄';
  $('cancel-destination-change').hidden = previousDestination === undefined;
}
async function choose(item, updateTasks = true) {
  const version = ++destinationVersion;
  const workspace = $('workspace'), anotherWorkspace = workspace.dataset.loaded && workspace.value !== item.workspaceId;
  const result = updateTasks ? await request('change-destination', { target: item }) : null;
  if (version !== destinationVersion) return;
  chosen = result?.destination || item; previousDestination = undefined;
  showDestination(); updateDestinationSelection();
  if (result) {
    const notes = [result.destination && `已选中已有数据库「${chosen.label}」。`, result.updated && `已更新 ${result.updated} 个未开始上传的任务。`,
      result.locked && `${result.locked} 个任务已开始上传、写入或关联原页面，继续使用原位置。`,
      result.duplicates && `${result.duplicates} 个任务在新位置已有相同任务，继续使用原位置。`].filter(Boolean);
    message(notes.join(' '));
  }
  if (anotherWorkspace) {
    workspace.value = item.workspaceId; $('destination-search').value = '';
    await searchDestinations();
  }
}
async function changeWorkspace() {
  clearTimeout(searchTimer);
  ++destinationVersion;
  const version = ++searchVersion;
  if (previousDestination === undefined) previousDestination = chosen ?? null;
  chosen = null; $('destination-search').value = '';
  $('destinations').replaceChildren(); $('more-destinations').hidden = true;
  showDestination(); updateDestinationSelection();
  message('请选择新工作区的保存位置。尚未开始上传的任务会等待选择。');
  await request('change-destination', { pending: true });
  if (version === searchVersion) await searchDestinations();
}
async function cancelDestinationChange() {
  const previous = previousDestination;
  if (previous === undefined) return;
  clearTimeout(searchTimer); ++searchVersion;
  const version = ++destinationVersion;
  await request('change-destination', { target: null });
  if (version !== destinationVersion) return;
  chosen = previous; previousDestination = undefined;
  $('workspace').value = chosen?.workspaceId || ''; $('destination-search').value = '';
  showDestination(); updateDestinationSelection(); message('已取消切换，任务将继续处理。');
  await searchDestinations();
}
function renderFavorites() {
  const root = $('favorites'); root.replaceChildren();
  if (!state.settings.favorites.length) root.append(element('div', 'favorites-empty', '收藏常用位置，下次点击卡片即可切换。'));
  for (const item of state.settings.favorites) {
    const b = button('', () => choose(item), 'favorite-chip'), copy = element('span', 'favorite-copy'), check = element('span', 'favorite-check', '✓');
    b.dataset.id = item.id; b.dataset.workspaceId = item.workspaceId; check.setAttribute('aria-hidden', 'true');
    if (item.dataSourceId) b.dataset.dataSourceId = item.dataSourceId;
    const star = element('span', 'favorite-star', '★'); star.setAttribute('aria-hidden', 'true');
    copy.append(element('strong', '', item.label), element('small', '', item.workspaceName)); b.append(star, copy, check); root.append(b);
  }
  updateDestinationSelection();
}
async function submit({ preview, extraction, includeVision }) {
  if (!preview && !chosen && previousDestination === undefined) await loadWorkspaces().catch(() => {});
  const input = $('links').value;
  const video = await request('video-hint', { input }).catch(() => false);
  if (!preview && !chosen) { setPanel('destination'); setExpanded(true); message('请先搜索并选择保存位置。', true); return; }
  const options = { ...readOptions(), extraction };
  options.vision = ['style', 'both'].includes(extraction.mode) || includeVision || !video && options.vision;
  if (!preview) message('正在核对 Notion 保存位置…');
  const version = destinationVersion;
  let result;
  try { result = await request('create', { input, options, preview }); }
  catch (error) {
    if (error.code === 'COLLECTION_DESTINATION') { setPanel('destination'); setExpanded(true); }
    throw error;
  }
  if (result.destination && version === destinationVersion) chosen = result.destination;
  const pending = result.jobs.filter(job => job.status !== 'completed');
  const waiting = pending.find(job => ['awaiting_selection', 'needs_login'].includes(job.status));
  if ($('links').value === input) $('links').value = '';
  message(!pending.length ? '此来源已保存，无需重复收集；点击下方打开 Notion。' : waiting ? '此来源已有待处理内容，请在下方完成选择或登录。' : preview ? '正在识别内容，完成后可逐项选择。' : '已加入后台队列，可以收起窗口继续工作。');
  if (waiting || preview && pending.length) { selectedJob = (waiting || pending[0]).id; setExpanded(true); } await refresh();
}
function renderSelection(job) {
  if (!job?.preview) { $('selection-section').hidden = true; return; }
  $('selection-section').hidden = false; $('selection-title').textContent = job.title + (job.preview.incomplete ? ' · 当前内容尚不完整' : '');
  const root = $('selection-list'), previous = new Map([...root.querySelectorAll('input')].map(i => [i.value, i.checked])); root.replaceChildren();
  for (const item of job.preview.nodes) { const label = element('label', 'selection-item'), input = document.createElement('input'); input.type = 'checkbox'; input.value = item.id; input.checked = previous.has(item.id) ? previous.get(item.id) : !job.selectedIds || job.selectedIds.includes(item.id);
    input.disabled = !['awaiting_selection', 'needs_login'].includes(job.status); label.append(input, element('span', 'kind', names[item.kind]), element('span', 'excerpt', item.text || item.caption || '按原文位置保存此媒体')); root.append(label); }
  $('save-selected').disabled = !['awaiting_selection', 'needs_login'].includes(job.status); $('save-selected').textContent = job.preview.incomplete ? '保存所选的已获取内容' : '收集所选内容';
  $('reread').hidden = !!job.page || active.includes(job.status); $('reread').textContent = job.local ? '重新读取文件' : '重新读取原文';
}
function renderTasks(cards = taskCards()) {
  const filter = $('status-filter').value, query = $('task-search').value.trim().toLowerCase();
  const jobs = cards.filter(j => (filter === 'all' || filter === 'active' && active.includes(j.status) || filter === 'completed' && j.status === 'completed' || filter === 'attention' && !active.includes(j.status) && j.status !== 'completed') &&
    [j.title, j.url, j.options?.destination?.workspaceName, j.options?.destination?.label].join(' ').toLowerCase().includes(query));
  $('tasks-section').hidden = !cards.length;
  const root = $('tasks'); root.replaceChildren(); if (!jobs.length) root.append(element('div', 'empty', '当前筛选下没有内容'));
  for (const job of jobs.slice(0, 100)) { const card = element('article', 'task ' + job.status), title = element('div', 'task-title', job.title); title.append(element('span', 'badge', statuses[job.status] || job.status));
    card.append(title);
    if (job.options) {
      const target = job.options.destination;
      const location = target ? [target.workspaceName, target.label].filter(Boolean).join(' / ') : '尚未选择位置';
      card.append(element('div', 'task-meta', (job.local ? '本地文件' : new URL(job.url).hostname) + ' · ' + location));
    }
    card.append(element('div', 'task-message', job.message));
    if (['partial', 'needs_login'].includes(job.status) && job.warnings.length) {
      const reasons = element('ul', 'task-warnings');
      for (const warning of job.warnings.slice(0, 5)) reasons.append(element('li', '', warning));
      if (job.warnings.length > 5) reasons.append(element('li', '', '另有 ' + (job.warnings.length - 5) + ' 项未完成'));
      card.append(reasons);
    }
    if (job.classification) card.append(element('div', 'task-meta', '总结类型：' + job.classification.title));
    const actions = element('div', 'task-actions');
    if (job.preview && ['awaiting_selection', 'needs_login'].includes(job.status)) {
      actions.append(button('选择内容', () => { selectedJob = job.id; renderSelection(job); }));
    } else if (job.preview || (job.options?.keepLocal && job.status === 'completed')) {
      actions.append(button('打开缓存目录', () => request('open-local', { id: job.id })));
    }
    if (job.pages?.length) actions.append(...reportLinks(job));
    else if (job.page) actions.append(button('打开 Notion ↗', () => request('open-page', { id: job.id })));
    if (job.status === 'completed' && job.options && !job.local) actions.append(button('重新收集为新记录', async () => { await request('create', { input: job.url, options: { ...readOptions(), extraction: job.options.extraction, vision: job.options.vision }, force: true }); await refresh(); }));
    if (job.canRedistill) actions.append(button('按视频制作再蒸馏', () => openRedistill({ id: job.id, title: job.title })));
    if (active.includes(job.status)) actions.append(button('停止', async () => { await request('cancel', { id: job.id }); await refresh(); }));
    if (resumable.includes(job.status)) actions.append(button('继续／重试', async () => { await request('retry', { id: job.id }); await refresh(); }));
    if (job.canDelete) {
      const remove = button('删除任务', async () => {
        remove.disabled = true;
        try {
          const result = await request('delete-task', { id: job.id });
          if (selectedJob === job.id) { selectedJob = undefined; renderSelection(null); }
          await refresh(); message(result.message);
        } catch (error) { card.querySelector('.task-message').textContent = '删除未完成：' + error.message; }
        finally { remove.disabled = false; }
      }, 'text danger');
      remove.title = '删除本机任务及相关文件，保留已保存的 Notion 页面和原始本地文件'; actions.append(remove);
    }
    if (job.options) actions.append(button(job.local ? '打开文件位置' : '打开原文／登录', () => request('open-source', { id: job.id })));
    card.append(actions); root.append(card);
  }
}
async function accounts(verify = false) {
  if (checkingAccounts) return;
  checkingAccounts = true;
  const control = $('check-accounts'), feedback = $('accounts-feedback'), root = $('accounts');
  if (verify) message('');
  control.disabled = true; control.textContent = '检测中…'; root.setAttribute('aria-busy', 'true');
  if (verify) for (const node of root.querySelectorAll('.account:not(.wechat)')) {
    node.classList.remove('valid', 'missing'); node.classList.add('checking');
    node.querySelector('.account-status').replaceChildren(element('span', 'status-dot'), document.createTextNode('正在检测…'));
    const note = node.querySelector('.account-note'); if (note) note.hidden = true;
  }
  feedback.hidden = false; feedback.classList.remove('error'); feedback.textContent = verify ? '正在检测网站登录状态，可继续收集，无需等待…' : '正在准备平台列表…';
  try {
    const data = await request('accounts', { verify });
    root.replaceChildren();
    for (const site of data) {
      const wechat = site.id === 'wechat', node = element('div', 'account ' + site.state + (wechat ? ' wechat' : '')), copy = element('div', 'account-copy');
      const icons = { douyin: '♪', xiaohongshu: '红', bilibili: 'B', tiktok: '♪', youtube: '▶', x: 'X', wechat: '微' };
      const icon = element('span', 'account-icon ' + site.id, icons[site.id] || '↗'); icon.setAttribute('aria-hidden', 'true');
      const labels = { valid: '登录有效', missing: '需要登录', saved: '收集时检查', deferred: '收集时检查', unknown: /超时|连接|启动/.test(site.message || '') ? '连接未完成' : /安全验证/.test(site.message || '') ? '需安全验证' : '暂未确认', link: '分享时检查' };
      const status = element('div', 'account-status'); status.title = site.message || '访问权限以实际读取结果为准。';
      status.append(element('span', 'status-dot'), document.createTextNode(wechat ? labels.link : labels[site.state] || labels.deferred));
      copy.append(element('div', 'account-name', site.name), status);
      if (wechat) copy.append(element('div', 'account-note', '复制微信分享链接后，直接收集即可尝试。'));
      const action = button(wechat ? '使用说明' : site.state === 'missing' ? '去登录' : '打开 ↗', async () => {
        if (wechat) { $('wechat-help').showModal(); return; }
        try { const result = await request('login', { site: site.id }); feedback.classList.remove('error'); feedback.textContent = result.message; message(result.message); }
        catch (error) { feedback.classList.add('error'); feedback.textContent = '网站未能打开：' + error.message; }
      });
      if (!wechat) { action.title = '在收集浏览器中打开' + site.name; action.setAttribute('aria-label', '打开' + site.name + '网站'); }
      node.append(icon, copy, action); root.append(node);
    }
    const unknown = data.filter(site => site.state === 'unknown'), valid = data.filter(site => site.state === 'valid').length;
    feedback.textContent = verify ? '检测完成 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' · ' + valid + ' 个已确认' + (unknown.length ? '，' + unknown.length + ' 个待确认。' : '。') : '可直接收集，需要登录时会提示。';
  } catch (error) { root.replaceChildren(); feedback.classList.add('error'); feedback.textContent = '检测未完成：' + error.message; }
  finally { checkingAccounts = false; control.disabled = false; control.textContent = '检测登录状态'; root.setAttribute('aria-busy', 'false'); }
}
$('capture-form').addEventListener('submit', event => { event.preventDefault(); void openPrompts().catch(() => {}); });
const linksInput = $('links');
const hasFiles = event => [...(event.dataTransfer?.types || [])].includes('Files') || event.dataTransfer?.files.length > 0;
// File drops outside the input must not navigate away from the collection window.
for (const type of ['dragover', 'drop']) document.addEventListener(type, event => {
  if (hasFiles(event)) { event.preventDefault(); if (type === 'dragover') event.dataTransfer.dropEffect = 'none'; }
});
for (const type of ['dragenter', 'dragover']) linksInput.addEventListener(type, event => {
  if (!hasFiles(event)) return;
  event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy'; linksInput.classList.add('file-dragover');
});
function clearFileDrag() { linksInput.classList.remove('file-dragover'); }
linksInput.addEventListener('dragleave', clearFileDrag);
document.addEventListener('drop', clearFileDrag);
document.addEventListener('dragend', clearFileDrag);
window.addEventListener('blur', clearFileDrag);
linksInput.addEventListener('drop', event => {
  if (!hasFiles(event)) return;
  event.preventDefault(); event.stopPropagation(); clearFileDrag();
  try {
    const files = [...event.dataTransfer.files];
    if (!files.length) throw Error('请从 Finder 或资源管理器拖入本机文件，或直接粘贴完整路径。');
    const paths = files.map(file => api.getPathForFile(file));
    if (paths.some(path => !path || /[\r\n\0]/.test(path))) throw Error('无法读取拖入文件的完整路径，请从 Finder 或资源管理器拖入本机文件，或直接粘贴路径。');
    const existing = new Set(linksInput.value.split(/\r?\n/).map(line => line.trim().replace(/^['"]|['"]$/g, '')));
    const additions = [...new Set(paths)].filter(path => !existing.has(path));
    const value = linksInput.value + (additions.length && linksInput.value && !linksInput.value.endsWith('\n') ? '\n' : '') + additions.join('\n');
    if (value.length > 65536 || paths.length > 100) throw Error('每次最多添加 100 个文件，输入内容不能超过 65536 个字符。');
    linksInput.value = value; linksInput.focus(); linksInput.setSelectionRange(value.length, value.length); linksInput.scrollTop = linksInput.scrollHeight;
    message(additions.length ? '已添加 ' + additions.length + ' 个文件路径，点击「提取」选择方向。' : '这些文件路径已在输入框中。');
  } catch (error) { message(error.message || '无法读取文件路径，请直接粘贴完整路径。', true); }
});
$('expand').addEventListener('click', () => setExpanded(!expanded)); $('destination-pill').addEventListener('click', () => { setPanel('destination'); setExpanded(true); }); $('hide').addEventListener('click', () => api.request('hide'));
$('task-status').addEventListener('click', () => { $('tasks-section').open = true; setExpanded(true); $('tasks-section').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
$('pause-all').addEventListener('click', () => void runQueueAction('pause-all'));
$('resume-all').addEventListener('click', () => void runQueueAction('resume-all'));
$('tasks-section').addEventListener('toggle', () => $('task-status').setAttribute('aria-expanded', String($('tasks-section').open)));
for (const tab of document.querySelectorAll('[data-tab]')) {
  tab.addEventListener('click', () => setPanel(tab.dataset.tab));
  tab.addEventListener('keydown', event => {
    const tabs = [...document.querySelectorAll('[data-tab]')], index = tabs.indexOf(tab);
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (next !== undefined) { event.preventDefault(); setPanel(tabs[next].dataset.tab, true); }
  });
}
for (const id of ['wechat-help-close', 'wechat-help-done']) $(id).addEventListener('click', () => $('wechat-help').close());
$('wechat-yuanbao').addEventListener('click', () => void request('login', { site: 'wechat' }).then(result => { $('wechat-help').close(); message(result.message); }).catch(() => {}));
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !document.querySelector('dialog[open]')) api.request('hide'); });
async function openPrompts() {
  if ($('collect').disabled || $('prompt-dialog').open) return;
  await ensureState();
  $('prompt-form').reset(); $('extraction-extra').open = false;
  updateExtractionChoices();
  await api.request('expand', { expanded: true });
  if (!$('prompt-dialog').open) { $('prompt-dialog').showModal(); $('extraction-content').focus(); }
}
async function openRedistill(source) {
  if ($('redistill-dialog').open) return;
  await ensureState();
  redistillSource = source; $('redistill-form').reset();
  $('redistill-source').textContent = source.title || source.directory;
  await api.request('expand', { expanded: true });
  $('redistill-dialog').showModal(); $('redistill-preference').focus();
}
$('redistill-local').addEventListener('click', () => void request('local-collection').then(result => result.path && openRedistill({ directory: result.path })).catch(() => {}));
$('last-redistill').addEventListener('click', () => state.latestCompletion && void openRedistill({ id: state.latestCompletion.id, title: state.latestCompletion.title }).catch(() => {}));
for (const id of ['redistill-close', 'redistill-cancel']) $(id).addEventListener('click', () => $('redistill-dialog').close());
$('redistill-dialog').addEventListener('close', () => { void api.request('expand', { expanded }); });
$('redistill-form').addEventListener('submit', async event => {
  event.preventDefault(); if (!redistillSource || $('redistill-start').disabled) return;
  $('redistill-start').disabled = true;
  try {
    const input = { ...(redistillSource.id ? { id: redistillSource.id } : { directory: redistillSource.directory }), preference: $('redistill-preference').value.trim(), destination: chosen, visionEngine: readOptions().visionEngine };
    const result = await request('redistill', input);
    $('redistill-dialog').close(); await refresh(); message(result.message);
  } catch {} finally { $('redistill-start').disabled = false; }
});
function closePrompts() { $('prompt-dialog').close(); }
const extractionChoices = ['extraction-content', 'extraction-style', 'extraction-both'];
function updateExtractionChoices() {
  const off = $('extraction-off').checked, style = $('extraction-style').checked || $('extraction-both').checked;
  for (const id of [...extractionChoices, 'prompt-editor']) $(id).disabled = off;
  $('extraction-vision').disabled = off || style;
  $('extraction-style-help').hidden = off || !style;
  $('prompt-save').textContent = off ? '开始收集' : '开始提取';
}
for (const id of [...extractionChoices, 'extraction-off']) $(id).addEventListener('change', updateExtractionChoices);
$('prompt-close').addEventListener('click', closePrompts); $('prompt-cancel').addEventListener('click', closePrompts);
$('prompt-dialog').addEventListener('close', () => { void api.request('expand', { expanded }); });
$('prompt-form').addEventListener('submit', async event => {
  event.preventDefault();
  const mode = $('extraction-off').checked ? 'off' : document.querySelector('input[name="extraction-mode"]:checked').value;
  closePrompts(); $('collect').disabled = true;
  try {
    await submit({ preview: $('extraction-preview').checked, extraction: { mode, preference: mode === 'off' ? '' : $('prompt-editor').value.trim() },
      includeVision: mode === 'auto' && $('extraction-vision').checked });
  } catch {} finally { $('collect').disabled = false; }
});
$('keep-history').addEventListener('change', () => void request('configure', { settings: { keepHistory: $('keep-history').checked } }).then(refresh).catch(() => {}));
for (const [id, other] of [['vision', 'vision-local'], ['vision-local', 'vision']]) $(id).addEventListener('change', () => { if ($(id).checked) $(other).checked = false; });
$('last-result').addEventListener('click', () => state.latestCompletion && void request('open-page', { id: state.latestCompletion.id }).catch(() => {}));
$('connections').addEventListener('click', () => api.request('settings'));
$('refresh-workspaces').addEventListener('click', () => { delete $('workspace').dataset.loaded; void loadWorkspaces().catch(() => {}); });
$('workspace').addEventListener('change', () => void changeWorkspace().catch(() => {})); $('search').addEventListener('click', () => void searchDestinations().catch(() => {}));
$('cancel-destination-change').addEventListener('click', () => void cancelDestinationChange().catch(() => {}));
$('destination-search').addEventListener('input', () => { clearTimeout(searchTimer); ++searchVersion; $('more-destinations').hidden = true; searchTimer = setTimeout(() => void searchDestinations().catch(() => {}), 450); });
$('more-destinations').addEventListener('click', () => void searchDestinations(true).catch(() => {}));
$('default-destination').addEventListener('click', () => void request('configure', { settings: { destination: chosen } }).then(() => { message('已设为默认保存位置。'); return refresh(); }).catch(() => {}));
$('open-destination').addEventListener('click', () => chosen && void request('open-destination', { target: chosen }).catch(() => {}));
$('create-library').addEventListener('click', () => {
  if (!chosen || chosen.kind !== 'page' || chosen.workspaceId !== $('workspace').value) { message('请先在上方搜索并选择当前工作区中的一个父页面。', true); return; }
  const parent = chosen;
  void request('create-library', { workspaceId: parent.workspaceId, parentId: parent.id }).then(async result => {
    if (chosen === parent) { await choose(result.destination); message(result.message); }
    await refresh();
  }).catch(() => {});
});
$('favorite').addEventListener('click', () => { if (!chosen) return; const favorites = state.settings.favorites.filter(d => !sameDestination(d, chosen)); if (favorites.length === state.settings.favorites.length) favorites.push(chosen); void request('configure', { settings: { favorites } }).then(refresh).catch(() => {}); });
$('save-defaults').addEventListener('click', () => void request('configure', { settings: readOptions() }).then(() => { message('已保存默认收集选项。'); return refresh(); }).catch(() => {}));
$('choose-directory').addEventListener('click', () => void request('directory').then(result => result.path && request('configure', { settings: { outputDirectory: result.path } })).then(refresh).catch(() => {}));
$('open-downloads').addEventListener('click', () => void request('open-downloads').catch(() => {}));
$('choose-browser').addEventListener('click', () => void request('browser').then(result => { if (result.path) $('browser-path').value = result.path; }).catch(() => {}));
$('choose-profile').addEventListener('click', () => void request('profile').then(result => { if (result.path) $('browser-profile').value = result.path; }).catch(() => {}));
$('reset-profile').addEventListener('click', () => { $('browser-profile').value = ''; });
$('save-advanced').addEventListener('click', () => void request('configure', { settings: { shortcut: $('shortcut-input').value, browserPort: Number($('browser-port').value), browserExecutable: $('browser-path').value, browserProfile: $('browser-profile').value, proxy: $('proxy').value.trim() } }).then(refresh).catch(() => {}));
$('prepare').addEventListener('click', () => void request('prepare').then(result => { message(result.message); return refresh(); }).catch(() => {}));
$('check-accounts').addEventListener('click', () => void accounts(true).catch(() => {})); $('login-site').addEventListener('click', () => void request('login', { site: $('custom-site').value.trim() }).then(r => message(r.message)).catch(() => {}));
$('select-all').addEventListener('click', () => { const inputs = [...$('selection-list').querySelectorAll('input:not(:disabled)')], all = inputs.every(i => i.checked); inputs.forEach(i => { i.checked = !all; }); });
$('save-selected').addEventListener('click', () => {
  const job = state.jobs.find(item => item.id === selectedJob);
  if (!job) return;
  const { extraction, vision, visionEngine, denseOcr } = job.options;
  const options = { ...readOptions(), extraction, vision, visionEngine, denseOcr };
  const version = destinationVersion;
  void request('select', { id: selectedJob, ids: [...$('selection-list').querySelectorAll('input:checked')].map(i => i.value), options, allowPartial: true }).then(result => {
    if (result.destination && version === destinationVersion) chosen = result.destination;
    return refresh();
  }).catch(() => {});
});
$('reread').addEventListener('click', () => void request('reread', { id: selectedJob }).then(refresh).catch(() => {}));
$('task-search').addEventListener('input', () => state && renderTasks()); $('status-filter').addEventListener('change', () => state && renderTasks());
api.onChange(() => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => void (state ? refresh() : ensureState()).catch(() => {}), 150); });
api.onShow(({ expanded: showExpanded }) => { setExpanded(showExpanded); $('links').focus(); });
void ensureState().then(() => { $('links').focus(); return accounts(); }).catch(() => {});
