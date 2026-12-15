const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const features = [
  ['desktop', '启动、登录与设置', '打开客户端，确认工作区、登录、设置和快捷入口可用。', /^(app-branding|desktop-platform|login-|macos-launch|root-launchers|runtime-bootstrap|settings\.|source-discovery|windows-launcher|windows-runtime-icon|check-windows)/],
  ['chat', 'AI 对话、模型与历史', '用 Flash / Pro 各发一条消息，检查思考档位、停止、续问和历史。', /^(agent-(context|continuation|progress|collaboration)|ai-state|native-(ai-availability|history|mock|models)|provider|thinking-menu)/],
  ['references', '页面引用、研究与联网', '引用测试页和选区，分别检查工作区与网页研究的来源。', /^(inline-(records|reference)|local-ai-scope|native-(inline|selection|research|web-research)|research-scope|web-)/],
  ['files', '附件、OCR 与生成文件', '上传测试图片和 PDF，检查预览、正文和生成文件下载。', /^(chat-image|document-|file-operator|generated-files|inline-documents|local-(document|image)|native-(document|image))/],
  ['skills', '个人指令与技能', '确认个人指令生效，分别使用可读技能和关闭后的技能。', /^native-instruction-/],
  ['memory', '工作区记忆与对话共享', '在测试工作区增删记忆，检查历史迁移和只读共享文件。', /^(chat-sharing|workspace-memory)/],
  ['editor', 'AI Block、选区编辑与公式', '运行摘要、选区改写与撤销，再检查公式预览。', /^(native-(ai-block|formula|writer)|selection-chat)/],
  ['databases', '数据库、Autofill 与看板', '创建测试数据库，检查 Autofill 进度和看板。', /^(autofill-|dashboard-|database-build|native-(autofill|build|database-build))/],
  ['workspace', '页面工具与写入审批', '在测试页确认一次写入、取消一次写入，核对页面结果。', /^(agent-tools|notion-(blocks|collaboration|databases|mutations|pages|routing|write-rejection))/],
  ['calendar', '日历连接与事件', '在测试日历查询空闲并创建、修改一条非重复事件。', /^(calendar-|native-calendar)/],
  ['connections', 'MCP、可见浏览器与后台任务', '用测试连接验证 MCP、浏览器确认和后台触发。', /^(mcp-|background-agent|ai-browser)/],
  ['meeting', '会议录音、转录与摘要', '做两段短录音，核对麦克风、系统声、尾句、音频回放和摘要。', /^(check-meeting|macos-speech|meeting-|speech-(native|input|recording|stop|segmentation)\.)/],
  ['speech', '语音引擎与本地文件转写', '用合成音频检查本地／云端引擎、进度、停止和结果导出。', /^(gpu-|media-transcript|native-fp16|prepare-windows-gpu|settings-speech|speech|unified-benchmark|vendor-windows-gpu|whole120)/],
  ['collection', '快捷收集、下载与媒体处理', '用公开测试链接检查各渠道收集、附件归档和失败重试。', /^(collection-|notion-media-transfer|operator-|video-optimization)/],
  ['network', '直连网络与网页模块适配', '核对图片和视频加载，查看当前网页模块适配状态。', /^(asset-cache|check-ai-runtime|client-compat|compat-|current-client|current-web|notion-(accelerator|ip-probe|smart-network))/],
  ['updates', '更新、回退与安装包', '核对版本，并验证对应平台安装包能正常启动。', /^(client-(tests|update)|macos-adapter-update|package-|runtime-update|settings-update|staged-secrets|update-)/],
  ['other', '其他自动回归', '', /./]
];

function testGroups(files) {
  const groups = features.map(([id, name]) => ({ id, name, files: [] }));
  for (const file of files) groups[features.findIndex(([, , , pattern]) => pattern.test(path.basename(file)))].files.push(file);
  return groups;
}

const filename = root => path.join(root, 'update-checklist.local.json');
function readChecklist(root) {
  try {
    const file = filename(root);
    if (fs.statSync(file).size > 65536) return null;
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (report.schema !== 1 || typeof report.id !== 'string' || typeof report.target !== 'string' ||
        !Array.isArray(report.rows) || !report.rows.length || report.rows.some(row => typeof row?.id !== 'string' || typeof row?.name !== 'string')) return null;
    return report;
  } catch { return null; }
}

function saveChecklist(root, report) {
  const target = filename(root), temporary = target + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(report), { mode: 0o600 });
  try { fs.renameSync(temporary, target); } finally { fs.rmSync(temporary, { force: true }); }
}

function beginChecklist(root, plan) {
  const report = { schema: 1, id: randomUUID(), target: plan.after, platform: process.platform,
    rows: features.map(([id, name, scenario]) => ({ id, name, scenario, auto: 'pending', manual: 'pending' })) };
  saveChecklist(root, report);
  return report;
}

function markChecklist(root, { reportId, featureId, status }, last) {
  const report = readChecklist(root);
  if (!report || report.id !== reportId || last?.status !== 'applied' || report.target !== last.after) throw Error('请在更新完成后核对当前版本。');
  const row = report.rows.find(item => item.id === featureId && item.scenario);
  if (!row || !['passed', 'failed', 'pending'].includes(status)) throw Error('无法记录这项检查。');
  row.manual = status;
  saveChecklist(root, report);
  return report;
}

module.exports = { testGroups, readChecklist, saveChecklist, beginChecklist, markChecklist };
