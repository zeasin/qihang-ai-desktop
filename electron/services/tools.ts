import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as db from './database';
import * as pageData from './page-data';
import * as tickets from './tickets';
import * as ticketLink from './ticket-link';
import * as todoFile from './todo-file';
import * as prefDrafts from './pref-drafts';
import { agentRadar } from './agent-radar';
import { getDefaultNoteRoot, getNoteLibrary } from '../radar/note-layout';
import logger from './logger';

// typebox 是 ESM-only 包，而本文件编译为 CJS，用 Function 构造器保留运行时真正的动态 import()
let cachedType: any = null;
async function ensureT() {
  if (!cachedType) cachedType = await new Function('spec', 'return import(spec)')('typebox');
  return cachedType;
}

// LLM 可能传数字或字符串，统一转换为数字
const toNumber = (v: any, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};

const IGNORED_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '.cache', 'dist', 'build', 'target', '.idea', '.vscode', 'release', 'out', 'tmp', 'temp']);

function projectRoot(projectDir) {
  return projectDir || process.cwd();
}

function safePath(fullPath, projectDir) {
  const root = projectRoot(projectDir);
  const rootNorm = path.resolve(root);
  const fullNorm = path.resolve(fullPath);
  if (!fullNorm.startsWith(rootNorm) && !fullNorm.startsWith(os.homedir())) return null;
  return fullNorm;
}

// ========== 外网工具 (多引擎聚合 + API 通道，见 ./search) ==========

import { webSearch as _webSearch, fetchPage as _fetchPage, getSearchConfig } from './search';

async function webSearchTool({ query, maxResults }) {
  try {
    return await _webSearch(String(query || ''), maxResults, getSearchConfig());
  } catch (e) {
    return '搜索失败: ' + (e && e.message ? e.message : e);
  }
}

async function webFetchTool({ url, maxLength }) {
  return await _fetchPage(String(url || ''), maxLength);
}
// ========== 路径安全 ==========
// 笔记 CRUD 工具（list_notes/read_note/write_note/edit_note/delete_note）已按新设计移除：
// 项目库的检索与读写交给 pi agent 用自己的 read/bash/write 直接完成，工作台不再提供笔记层工具。
// 这里只保留路径越权校验，供待办自动落盘等内部逻辑使用。

function safeNotePath(noteDir, p) {
  const full = path.isAbsolute(p) ? p : path.join(noteDir, p);
  const norm = path.resolve(full);
  return norm.startsWith(path.resolve(noteDir)) ? norm : null;
}

// 在 rootDir 中按文件名相似度搜索，返回相对路径候选（用于读取失败时的纠错引导）
function findSimilarFiles(rootDir, relTarget, max = 5) {
  const target = String(relTarget || '').replace(/\\/g, '/').replace(/^\.?\//, '');
  const targetBase = path.basename(target, path.extname(target)).toLowerCase();
  const targetTokens = targetBase.replace(/[^\w\u4e00-\u9fa5]+/g, ' ').split(' ').filter(t => t.length >= 2);
  if (!targetTokens.length) return [];
  const hits: any[] = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        walk(full);
      } else {
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        const relLower = rel.toLowerCase();
        let score = 0;
        for (const t of targetTokens) if (relLower.includes(t)) score += t.length;
        if (score > 0) hits.push({ rel, score });
      }
    }
  };
  walk(rootDir);
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, max).map(h => h.rel);
}

function notFoundHint(rootDir, relPath) {
  const similar = findSimilarFiles(rootDir, relPath);
  const hint = similar.length
    ? ` 目录中相似的文件:\n${similar.map(s => '  - ' + s).join('\n')}\n`
    : '';
  return `文件不存在: ${relPath}。\n${hint}请先用 bash（ls/find）查看目录结构，确认准确的文件路径后重试。`;
}

// ========== 待办落笔记（2026-12：待办唯一事实源是笔记库 md 复选框，统一走 todo-file） ==========

function appendTodoNote(_projectId: any, title: string): { ok: boolean; rel?: string; error?: string } {
  return todoFile.appendNoteTodo({ title });
}

/** 工具参数 → 笔记待办行内提醒（once/daily/weekly/monthly/yearly；quarterly 近似为 monthly） */
function noteReminderFromArgs(args: any): any | null {
  const a = args || {};
  const has = ['repeat', 'remind_time', 'remind_weekday', 'remind_day', 'remind_month_day', 'date']
    .some(k => a[k] !== undefined && a[k] !== null && String(a[k]).trim() !== '');
  if (!has) return null;
  if (a.remind !== undefined && a.remind !== null && String(a.remind).trim() !== '' && !truthyFlag(a.remind)) return null;
  let type = String(a.repeat || (a.date ? 'once' : 'daily')).trim();
  if (type === 'quarterly') type = 'monthly';
  if (!['once', 'daily', 'weekly', 'monthly', 'yearly'].includes(type)) type = 'once';
  const rem: any = {
    type,
    time: String(a.remind_time || a.time || '09:00').trim(),
    date: type === 'once' ? String(a.date || '').trim() : '',
    day_of_week: Number(a.remind_weekday || a.day_of_week) || 1,
    day_of_month: Number(a.remind_day || a.day_of_month) || 1,
    month_day: String(a.remind_month_day || a.month_day || '1-1').trim(),
  };
  if (type === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(rem.date)) return null;
  return rem;
}

function refreshDigestSoon(): void {
  try { pageData.invalidateDigest(); } catch { /* ignore */ }
  try { pageData.getDigest(true).catch(() => {}); } catch { /* ignore */ }
}

// ========== 本地数据工具 ==========
// （通用数据集工具已随 data_center 通用层退役：结构化数据由工单三件套 + MCP 数据源承担）

async function readProjectFileTool({ filePath }, projectDir) {
  const root = projectRoot(projectDir);
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(root, filePath);
  const checked = safePath(fullPath, projectDir);
  if (!checked) return '无权访问该路径';
  try {
    const content = fs.readFileSync(checked, 'utf-8');
    return content.length > 10000 ? content.slice(0, 10000) + '\n... (截断)' : content;
  } catch (e) {
    if (e.code === 'ENOENT') return notFoundHint(root, filePath);
    return `读取失败: ${e.message}`;
  }
}

// ========== 日报工具 ==========

function getChinaDate(offsetDays = 0) {
  const d = new Date();
  const china = new Date(d.getTime() + 8 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return china.toISOString().slice(0, 10);
}

function truthyFlag(v: any): boolean {
  return v === true || v === 1 || ['1', 'true', 'yes', 'on', '是'].includes(String(v ?? '').trim().toLowerCase());
}

/** 把提醒参数归一为事项属性（提醒 = 待办/工单的可选属性） */
function reminderPatchFromArgs(args: any): Record<string, any> {
  const out: Record<string, any> = {};
  const hasReminderArgs = ['remind', 'repeat', 'remind_time', 'remind_weekday', 'remind_day', 'remind_month_day', 'feishu_notify']
    .some(k => args && args[k] !== undefined && args[k] !== null && String(args[k]).trim() !== '');
  if (!hasReminderArgs) return out;
  const typeRaw = String(args.repeat || 'once').trim();
  const type = ticketLink.REMINDER_TYPES.includes(typeRaw) ? typeRaw : 'once';
  if (args.remind !== undefined && args.remind !== null && String(args.remind).trim() !== '') out['提醒'] = truthyFlag(args.remind);
  else out['提醒'] = true;
  out['提醒周期'] = type;
  if (args.remind_time) out['提醒时间'] = String(args.remind_time).trim();
  if (args.remind_weekday) out['提醒星期'] = Number(args.remind_weekday) || 1;
  if (args.remind_day) out['提醒日期号'] = Number(args.remind_day) || 1;
  if (args.remind_month_day) out['提醒月日'] = String(args.remind_month_day).trim();
  if (args.feishu_notify !== undefined && args.feishu_notify !== null && String(args.feishu_notify).trim() !== '') {
    out['飞书通知'] = truthyFlag(args.feishu_notify);
  }
  return out;
}

async function addReminderTool({ name, message, type, time, day_of_week, day_of_month, date, notify_feishu }) {
  if (!name || !name.trim()) return '请提供提醒名称（name）';
  const title = String(name).trim() + (message ? ' — ' + String(message).trim() : '');
  const reminder = noteReminderFromArgs({ repeat: type || 'daily', time: time || '09:00', day_of_week, day_of_month, date });
  const r = todoFile.appendNoteTodo({
    title,
    due: reminder?.type === 'once' ? reminder.date : '',
    dueTime: reminder?.type === 'once' ? reminder.time : '',
    reminder: reminder || { type: 'daily', time: time || '09:00', date: '', day_of_week: 1, day_of_month: 1, month_day: '1-1' },
  });
  if (!r.ok) return r.error || '创建提醒失败';
  refreshDigestSoon();
  logger.info('[Tools] add_reminder: %s → %s', name, r.rel);
  return `已写入笔记库待办「${String(name).trim()}」（${r.rel}，行内提醒 ${reminder?.type || 'daily'} ${reminder?.time || time || '09:00'}，默认推飞书）`;
}

async function updateReminderTool({ id, name, message, time, enabled, type, day_of_week, day_of_month, date, notify_feishu }) {
  const row: any = db.qOne(
    'SELECT source_record_id FROM plan_reminders WHERE id = ? AND ticket_dataset_id = ?',
    String(id || ''), 'note_todos'
  );
  const key = row && row.source_record_id ? String(row.source_record_id) : '';
  if (!key) return `提醒 id=${id} 不存在（可先用 query_reminders 查询 id）`;
  const digest = await pageData.getDigest(false);
  const item = (digest?.todayTodos || []).find((t: any) => String(t.key) === key);
  if (!item) return '提醒对应的待办已不可见（可能已勾掉或删除），请重新扫描';
  const cur = item.reminder || {};
  const next: any = {
    type: cur.type || 'once', time: cur.time || '09:00', date: cur.date || '',
    day_of_week: cur.day_of_week || 1, day_of_month: cur.day_of_month || 1, month_day: cur.month_day || '1-1',
  };
  if (type) next.type = String(type) === 'quarterly' ? 'monthly' : String(type);
  if (time) next.time = String(time);
  if (day_of_week !== undefined && day_of_week !== null) next.day_of_week = Number(day_of_week) || 1;
  if (day_of_month !== undefined && day_of_month !== null) next.day_of_month = Number(day_of_month) || 1;
  if (date) next.date = String(date);
  if (next.type === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(next.date)) return '一次性提醒需要 date（YYYY-MM-DD）';
  const wantReminder = enabled === undefined || enabled === null ? true : truthyFlag(enabled);
  let title = name || undefined;
  if (message) title = String(name || item.text) + ' — ' + String(message).trim();
  const r = todoFile.updateNoteTodo({
    file: item.file, line: item.line, text: item.text,
    title, reminder: wantReminder ? next : null,
  });
  if (!r.ok) return r.error || '更新提醒失败';
  refreshDigestSoon();
  return `已更新笔记待办提醒（${item.file}:${r.line || item.line}）`;
}

async function queryMessagesTool({ date_from, date_to, role, limit }) {
  let sql = "SELECT id, session_id, role, substr(content, 1, 200) as content, created_at FROM prj_messages WHERE 1=1";
  const p: any[] = [];
  if (role) { sql += ' AND role = ?'; p.push(role); }
  if (date_from) { sql += ' AND created_at >= ?'; p.push(date_from); }
  if (date_to) { sql += ' AND created_at <= ?'; p.push(date_to); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  p.push(limit || 20);
  const rows = db.q(sql, ...p);
  return rows.length ? JSON.stringify(rows, null, 2) : '暂无对话数据';
}

// query_data_records 已随 data_center 通用层退役：结构化查询由 query_tickets 承担

async function queryRemindersTool() {
  const rows = ticketLink.listLegacyReminders();
  return rows.length ? JSON.stringify(rows, null, 2) : '暂无启用中的提醒（提醒是笔记待办/工单的行内或属性标记）';
}

// 智能体雷达：本机 AI 工具会话（含提炼层②的 AI 摘要），日报/周报汇总「AI 工具干了什么」用
async function queryRadarSessionsTool({ date_from, date_to, limit }) {
  const lim = toNumber(limit, 20);
  const from = date_from ? new Date(date_from + 'T00:00:00+08:00').getTime() : 0;
  const to = date_to ? new Date(date_to + 'T23:59:59+08:00').getTime() : Date.now();
  let rows: any[] = [];
  try {
    rows = agentRadar.listSessions({ pageSize: 300 }).rows || [];
  } catch (e: any) {
    return '雷达数据不可用：' + (e?.message || e);
  }
  const hit = rows
    .filter((s: any) => (s.sourceUpdatedAt || 0) >= from && (s.sourceUpdatedAt || 0) <= to)
    .sort((a: any, b: any) => (b.valueScore || 0) - (a.valueScore || 0) || (b.sourceUpdatedAt || 0) - (a.sourceUpdatedAt || 0))
    .slice(0, lim);
  if (!hit.length) return '该时间范围内没有雷达会话（雷达未开启或当天无外部 AI 工具活动）';
  return JSON.stringify(hit.map((s: any) => ({
    tool: s.tool,
    project: s.projectDir,
    title: s.title,
    value_score: s.valueScore || 0,
    messages: s.messageCount || 0,
    updated_at: s.sourceUpdatedAt,
    summary: String(s.summary || '').slice(0, 500),
  })), null, 2);
}

async function getTodayInfoTool({}, kbId) {
  // 单笔记库口径：库名从 getNoteLibrary 取（已不再依赖 prj_projects 里的笔记库行）
  const lib = getNoteLibrary();
  const projectName = (lib && lib.name) || (kbId ? (db.qOne("SELECT name FROM prj_projects WHERE id = ?", kbId) || {}).name : '') || '项目';
  // 笔记统计改为实时扫盘（原先来自已下线的索引表 kb_documents / query_documents 工具）
  let notes: any = null;
  try {
    const [perProject, scan] = await Promise.all([pageData.getPerProject(), pageData.getStats()]);
    notes = {
      totalFiles: scan.fileCount,
      todayModified: scan.todayModified,
      perProject: perProject.map((p: any) => ({ name: p.name, files: p.docCount, todayModified: p.todayModified })),
    };
  } catch (e: any) {
    notes = { error: e.message };
  }
  return JSON.stringify({ today: getChinaDate(), yesterday: getChinaDate(-1), weekAgo: getChinaDate(-7), projectId: kbId || null, projectName, notes }, null, 2);
}

// ========== AI 任务工具 ==========

function resolveProjectId(project_name?: string): { id: number | null; type: string; name: string } | string {
  // 单笔记库：可选「项目」只有笔记库一个（prj_projects 里已没有笔记库行）
  const lib = getNoteLibrary();
  const projects = lib ? [{ id: Number(lib.id) || 0, name: lib.name || '笔记库', type: 'note' }] : [];
  if (!project_name) return { id: null, type: '', name: '' };
  const match = projects.find((p: any) => p.name && (p.name.includes(project_name) || project_name.includes(p.name)));
  if (!match) return `未找到项目"${project_name}"，可用项目：${projects.map((p: any) => p.name).join('、') || '（无）'}`;
  return { id: match.id, type: match.type || '', name: match.name };
}

async function queryTasksTool({ status, limit }) {
  const rows = db.task.list(status || undefined).slice(0, limit || 20);
  return rows.length ? JSON.stringify(rows.map((r: any) => ({
    id: r.id, title: r.title, status: r.status, priority: r.priority, task_type: r.task_type, project_id: r.project_id,
    trigger_type: r.trigger_type, scheduled_start: r.scheduled_start,
    cycle_type: r.cycle_type, cycle_value: r.cycle_value, cycle_time: r.cycle_time,
    last_status: r.last_status, last_run_at: r.last_run_at, prompt: String(r.prompt || '').slice(0, 200),
  })), null, 2) : '暂无任务';
}

async function createTaskTool({ title, prompt, project_name, trigger_type, scheduled_start, cycle_type, cycle_value, cycle_time, notify_feishu, output_target }) {
  if (!title || !title.trim()) return '请提供任务标题（title）';
  const proj = resolveProjectId(project_name);
  if (typeof proj === 'string') return proj;
  const r = db.task.add({
    title: title.trim(),
    prompt: prompt || '',
    priority: 'mid',
    status: 'pending',
    task_type: 'note',
    project_id: proj.id,
    source: 'ai',
    trigger_type: trigger_type || 'now',
    scheduled_start: scheduled_start || '',
    cycle_type: cycle_type || '',
    cycle_value: cycle_value || '',
    cycle_time: cycle_time || '',
    notify_feishu: notify_feishu ? 1 : 0,
    output_target: output_target || '',
  });
  try {
    const scheduler = require('./scheduler');
    if (scheduler.reloadTasks) scheduler.reloadTasks();
    if ((trigger_type || 'now') === 'now' && scheduler.executeTaskNow) scheduler.executeTaskNow(r.id);
  } catch (e) { logger.warn('[Tools] create_task reload failed: ' + e.message); }
  logger.info('[Tools] create_task: %s → id %s', title, r.id);
  const where = proj.name ? `项目「${proj.name}」` : '（未指定项目，仅记录）';
  const trigger = (trigger_type || 'now') === 'now' ? '已开始执行。' : '到点将自动执行。';
  return '已创建任务 "' + title + '" (id: ' + r.id + ', 归属: ' + where + ', 触发: ' + (trigger_type || 'now')
    + (scheduled_start ? ' @ ' + scheduled_start : '') + ')。' + trigger;
}

async function updateTaskTool({ id, title, prompt, status, trigger_type, scheduled_start, cycle_type, cycle_value, cycle_time }) {
  const exists = db.task.get(id);
  if (!exists) return `任务 id=${id} 不存在。可先用 query_tasks 查询任务 id。`;
  const patch: any = {};
  if (title !== undefined && title !== null) patch.title = title;
  if (prompt !== undefined && prompt !== null) patch.prompt = prompt;
  if (status !== undefined && status !== null) patch.status = status;
  if (trigger_type !== undefined && trigger_type !== null) patch.trigger_type = trigger_type;
  if (scheduled_start !== undefined && scheduled_start !== null) patch.scheduled_start = scheduled_start;
  if (cycle_type !== undefined && cycle_type !== null) patch.cycle_type = cycle_type;
  if (cycle_value !== undefined && cycle_value !== null) patch.cycle_value = cycle_value;
  if (cycle_time !== undefined && cycle_time !== null) patch.cycle_time = cycle_time;
  if (!Object.keys(patch).length) return '没有需要更新的字段';
  db.task.update(id, patch);
  try {
    const scheduler = require('./scheduler');
    if (scheduler.reloadTasks) scheduler.reloadTasks();
  } catch (e) { logger.warn('[Tools] update_task reload failed: ' + e.message); }
  return `已更新任务 id=${id}：${Object.keys(patch).join(', ')}`;
}

// ========== 工单工具（对话 / 飞书 / 定时任务共用） ==========
// 写入走 tickets 服务 → onSave 钩子链（ticket-link → ticket-tracker → ticket-flow）
// 自动接住：承诺时间提醒、流水日志、流转节点账、处理人指派通知。工具层只管把字段给对。
// （2026-11-21 存储专表化：数据不再经 data_center，枚举从 ticket_settings 来）

/** 工单状态枚举（ticket_settings；给默认值兜底） */
function ticketStatusOptions(): string[] {
  const s = tickets.getSettings();
  return Array.isArray(s && s.statusOptions) && s.statusOptions.length ? s.statusOptions : ['待处理', '处理中', '已完成', '已关闭'];
}

async function createTicketTool({ title, content, handler, type, source, project, status, promise_time, remark, creator, ...remArgs }) {
  const t = String(title || '').trim();
  if (!t) return '请提供工单标题（title）';
  // 「待办」不再是工单类型：写进笔记库待办文件（行内 @提醒）
  if (String(type || '').trim() === '待办') {
    const pt = String(promise_time || '').trim();
    const due = pt ? pt.slice(0, 10) : '';
    const dueTime = pt && pt.length > 10 ? pt.slice(11, 16) : '';
    const reminder = noteReminderFromArgs(remArgs) || (pt && !remArgs.repeat ? { type: 'once', time: dueTime || '09:00', date: due, day_of_week: 1, day_of_month: 1, month_day: '1-1' } : null);
    const res = todoFile.appendNoteTodo({ title: t, due, dueTime, reminder });
    if (!res.ok) return res.error || '写入笔记库待办失败';
    refreshDigestSoon();
    return `已写入笔记库待办「${t}」（${res.rel}${reminder ? `，行内提醒 ${reminder.type} ${reminder.time}` : ''}）`;
  }
  const statusOptions = ticketStatusOptions();
  const st = String(status || '').trim();
  if (st && !statusOptions.includes(st)) return `状态「${st}」不在工单状态枚举里，可用：${statusOptions.join(' / ')}`;
  const form: any = { '标题': t, '状态': st || '待处理' };
  if (content) form['内容'] = String(content).trim();
  if (handler) form['处理人'] = String(handler).trim();
  if (type) form['类型'] = String(type).trim();
  if (source) form['来源'] = String(source).trim();
  if (project) form['项目'] = String(project).trim();
  if (creator) form['新建人'] = String(creator).trim();
  if (promise_time) form['承诺时间'] = String(promise_time).trim();   // 纯日期由服务层补 18:00
  if (remark) form['备注'] = String(remark).trim();
  Object.assign(form, reminderPatchFromArgs(remArgs));
  const id = tickets.create(form);
  // 偏好自动沉淀：登记 AI 建单，之后被人工修改时才触发偏好判断
  try { prefDrafts.markAiCreatedTicket(id); } catch {}
  const saved = tickets.get(id) || form;
  // 通知口径与 ticket-flow 一致：处理人匹配到节点档案且有 webhook 才定向通知
  let notify = '承诺时间到点会自动提醒。';
  if (form['处理人']) {
    const node = db.qOne('SELECT webhook_url FROM app_users WHERE name = ? AND enabled = 1', form['处理人']);
    notify = node && node.webhook_url
      ? '已按处理人触发飞书指派通知。'
      : '处理人没匹配到节点档案/webhook，走全局兜底 webhook（未配置则不通知）。';
  }
  return `已创建工单 #${id}「${t}」（状态：${saved['状态']}`
    + (saved['处理人'] ? `，处理人：${saved['处理人']}` : '')
    + (saved['类型'] ? `，类型：${saved['类型']}` : '')
    + (saved['承诺时间'] ? `，承诺时间：${saved['承诺时间']}` : '') + `）。${notify}`;
}

async function queryTicketsTool({ status, handler, project, keyword, limit }) {
  const lim = Math.max(1, Math.min(50, toNumber(limit, 20)));
  const all = tickets.list({ limit: 500 });
  const st = String(status || '').trim();
  const hd = String(handler || '').trim();
  const pj = String(project || '').trim();
  const kw = String(keyword || '').trim().toLowerCase();
  let hit = all;
  if (st) hit = hit.filter(r => String(r['状态'] || '').trim() === st);
  if (hd) hit = hit.filter(r => String(r['处理人'] || '').includes(hd));
  if (pj) hit = hit.filter(r => String(r['项目'] || '').includes(pj));
  if (kw) hit = hit.filter(r =>
    String(r['标题'] || '').toLowerCase().includes(kw) || String(r['内容'] || '').toLowerCase().includes(kw) || String(r['备注'] || '').toLowerCase().includes(kw));
  if (!hit.length) return `没有匹配的工单（当前共 ${all.length} 条在库）。`;
  return `${all.length} 条在库，命中 ${hit.length} 条：\n` + hit.slice(0, lim).map(r =>
    `#${r.id} 「${r['标题'] || '(无标题)'}」[${r['状态'] || '待处理'}]`
    + (r['项目'] ? ` 项目:${r['项目']}` : '')
    + ` 处理人:${r['处理人'] || '未指派'}`
    + ` 承诺:${r['承诺时间'] || '无'}`
    + (r['备注'] ? ` 备注:${String(r['备注']).slice(0, 60)}` : '')
  ).join('\n');
}

async function updateTicketTool({ id, status, handler, remark, promise_time, ...remArgs }) {
  const recId = toNumber(id, 0);
  const cur = tickets.get(recId);
  if (!cur) return `工单 #${id} 不存在。可先用 query_tickets 查询工单 id。`;
  const statusOptions = ticketStatusOptions();
  const patch: any = {};
  const st = String(status || '').trim();
  if (st) {
    if (!statusOptions.includes(st)) return `状态「${st}」不在工单状态枚举里，可用：${statusOptions.join(' / ')}`;
    if (st !== String(cur['状态'] || '').trim()) patch['状态'] = st;
  }
  const hd = String(handler || '').trim();
  if (hd && hd !== String(cur['处理人'] || '').trim()) patch['处理人'] = hd;
  const pt = String(promise_time || '').trim();
  if (pt && pt !== String(cur['承诺时间'] || '').trim()) patch['承诺时间'] = pt;   // 归一由服务层做
  const rk = String(remark || '').trim();
  if (rk) {
    // 追加而非覆盖（对齐编辑弹窗「处理结果并入备注尾部」的口径）；状态变更时钩子会拿它当节点处理结果
    patch['备注'] = cur['备注'] ? `${String(cur['备注']).trim()}\n${rk}` : rk;
  }
  Object.assign(patch, reminderPatchFromArgs(remArgs));
  if (!Object.keys(patch).length) return `工单 #${recId}「${cur['标题'] || ''}」没有需要变更的字段`;
  // tickets.update 触发钩子链：状态变 → 关旧节点+开新节点；处理人变 → 指派通知
  // 置 AI 写入标记：偏好自动沉淀的钩子里要区分「AI 自己改」与「人工修改」
  prefDrafts.beginAiWrite();
  try {
    tickets.update(recId, { ...cur, ...patch });
  } finally {
    prefDrafts.endAiWrite();
  }
  logger.info('[Tools] update_ticket: #%s %j', recId, Object.keys(patch));
  const changed = Object.keys(patch).map(k => `${k} → ${patch[k]}`).join('，');
  let tail = '';
  if (patch['处理人']) tail += ' 处理人变更将触发飞书指派通知（若已配置）。';
  else if (patch['状态']) tail += ' 状态变更已记入流转节点账。';
  return `已更新工单 #${recId}「${cur['标题'] || ''}」：${changed}。${tail}`;
}

async function buildTicketToolDefs() {
  const { Type } = await ensureT();
  const optStr = (description?: string) => Type.Optional(Type.Union([Type.String({ description }), Type.Null()]));
  const optNum = (description?: string) => Type.Optional(Type.Union([Type.Number({ description }), Type.String(), Type.Null()]));
  return [
    {
      name: 'create_ticket', label: 'create_ticket',
      description: '创建一条工单（挂在事项页）。当用户说"记个工单 / 加个需求 / 建个工单 / 这件事要跟进 / 帮我记一下要处理"等要求登记待跟进事项时应调用本工具。标题要短（一句话），详情放 content；填了 handler（处理人）会触发飞书指派通知；填了 promise_time 到点自动提醒；提醒是事项的可选属性，用 remind/repeat/remind_time/feishu_notify 设置（默认推送飞书）。类型用 需求/问题/咨询/跟进；如果用户说"记个待办/待办事项"则把 type 设为 待办（会写进笔记库待办文件）；project 填项目名（可选项见工单设置）。',
      parameters: Type.Object({
        title: Type.String({ description: '工单标题，一句话概括，如 "按月统计销售员提成"' }),
        content: optStr('详细描述：需求背景、具体要求等'),
        handler: optStr('处理人名字（须与工单设置里的处理人节点对齐才能定向通知，如 "老齐"）'),
        type: optStr('类型：需求 / 问题 / 咨询 / 跟进；写 待办 则写入笔记库待办文件'),
        source: optStr('来源：微信 / 电话 / 官网 / 邮件 / 会议 / 其他（飞书里说的一般填 "其他" 或 "会议"）'),
        project: optStr('归属项目名（与工单设置里的项目枚举对齐，如 "金箔雲"；用户说"XX项目的需求"时填 XX）'),
        status: optStr('初始状态，默认 "待处理"'),
        promise_time: optStr('承诺完成时间 YYYY-MM-DD HH:MM（只给日期则默认当天 18:00），到点自动提醒'),
        remind: Type.Optional(Type.Union([Type.Boolean(), Type.String(), Type.Null()], { description: '是否开启提醒（默认不开启；只给 repeat 等提醒字段时自动开启）' })),
        repeat: optStr('提醒重复规则：once（一次性，按承诺时间）/ daily / weekly / monthly / quarterly / yearly'),
        remind_time: optStr('循环提醒时间 HH:MM（默认 09:00）'),
        remind_weekday: optNum('每周提醒：星期几 1-7（7=周日）'),
        remind_day: optNum('每月 / 每季 / 每年提醒：几号 1-31'),
        remind_month_day: optStr('每年提醒：月-日，如 3-15'),
        feishu_notify: Type.Optional(Type.Union([Type.Boolean(), Type.String(), Type.Null()], { description: '到点是否推送飞书，默认 true' })),
        remark: optStr('备注'),
        creator: optStr('新建人（谁提的，如飞书消息里的发送人名字）'),
      }),
      execute: exec(createTicketTool),
    },
    {
      name: 'query_tickets', label: 'query_tickets',
      description: '查询工单列表（事项页时间线里的工单）。可按状态/处理人/项目/关键词过滤。用户问"现在有哪些工单 / 某件事登记了没有 / 谁手里压着单 / XX项目有什么需求"时调用；建单前也可先查一下避免重复登记。',
      parameters: Type.Object({
        status: optStr('按状态过滤：待处理 / 处理中 / 已完成 / 已关闭'),
        handler: optStr('按处理人过滤（模糊匹配）'),
        project: optStr('按项目过滤（模糊匹配，如 "金箔雲"）'),
        keyword: optStr('按标题/内容关键词过滤'),
        limit: optNum('返回条数上限，默认20，最大50'),
      }),
      execute: exec(queryTicketsTool),
    },
    {
      name: 'update_ticket', label: 'update_ticket',
      description: '更新一条工单（改状态 / 换处理人 / 补承诺时间 / 追加备注）。先调用 query_tickets 拿到工单 id。状态变更（如推到"处理中"/"已完成"）会自动记入流转节点账；处理人变更会触发飞书指派通知。变更原因/处理结果建议写进 remark（会随通知发出、记入节点账）。',
      parameters: Type.Object({
        id: Type.Number({ description: '工单 id（query_tickets 返回的 #N）' }),
        status: optStr('新状态：待处理 / 处理中 / 已完成 / 已关闭'),
        handler: optStr('新处理人名字'),
        promise_time: optStr('承诺完成时间 YYYY-MM-DD HH:MM'),
        remind: Type.Optional(Type.Union([Type.Boolean(), Type.String(), Type.Null()], { description: '开启 / 关闭该事项的提醒' })),
        repeat: optStr('提醒重复规则：once / daily / weekly / monthly / quarterly / yearly'),
        remind_time: optStr('循环提醒时间 HH:MM'),
        remind_weekday: optNum('每周提醒：星期几 1-7'),
        remind_day: optNum('每月 / 每季 / 每年提醒：几号 1-31'),
        remind_month_day: optStr('每年提醒：月-日，如 3-15'),
        feishu_notify: Type.Optional(Type.Union([Type.Boolean(), Type.String(), Type.Null()], { description: '到点是否推送飞书' })),
        remark: optStr('要追加的备注/处理结果，如 "提成算法已上线"'),
      }),
      execute: exec(updateTicketTool),
    },
  ];
}

// ========== 组装 ==========
// 输出格式与 pi SDK 的 ToolDefinition 兼容：{ name, label, description, parameters, execute }
// execute 返回 AgentToolResult：{ content: [{ type: 'text', text }], details: {} }

const exec = (fn) => async (_toolCallId, params) => ({
  content: [{ type: 'text', text: String(await fn(params) ?? '') }],
  details: {},
});

async function buildDataToolDefs(projectDir, opts: { noWeb?: boolean } = {}) {
  // 本地数据集（data_center）已退役隐藏：query/list/create/insert/update_dataset 五个工具下线，
  // 结构化数据改由「MCP 数据源（mcp__*）+ 笔记库文件」承担；read_project_file / web 工具保留。
  const { Type } = await ensureT();
  const optStr = (description?: string) => Type.Optional(Type.Union([Type.String({ description }), Type.Null()]));
  const optNum = (description?: string) => Type.Optional(Type.Union([Type.Number({ description }), Type.String(), Type.Null()]));
  const bind = (fn) => (args) => fn(args, projectDir);
  const defs = [
    { name: 'read_project_file', label: 'read_project_file', description: '读取项目目录下的文件内容。若文件不存在会返回相似文件名建议，可据此用 bash（ls/find）确认准确路径。', parameters: Type.Object({ filePath: Type.String({ description: '相对于项目根目录的文件路径，或绝对路径' }) }), execute: exec(bind(readProjectFileTool)) },
    { name: 'web_search', label: 'web_search', description: '搜索外网资料，通过搜索引擎获取与查询词相关的网页标题、链接和摘要。适合查询最新资讯、技术文档、百科知识等。', parameters: Type.Object({ query: Type.String({ description: '搜索关键词，尽量精确' }), maxResults: optNum('返回结果条数上限，默认8，最大15') }), execute: exec((args) => webSearchTool({ ...args, maxResults: toNumber(args.maxResults, 8) })) },
    { name: 'web_fetch', label: 'web_fetch', description: '读取外部 URL 的文本内容，自动去除 HTML 标签和脚本，返回纯文本。适合阅读网页文章、API 文档、新闻等。', parameters: Type.Object({ url: Type.String({ description: '要读取的完整 URL（须以 http:// 或 https:// 开头）' }), maxLength: optNum('返回内容最大字符数，默认8000，最大50000') }), execute: exec((args) => webFetchTool({ ...args, maxLength: toNumber(args.maxLength, 8000) })) },
  ];
  return opts.noWeb ? defs.filter(d => d.name !== 'web_search' && d.name !== 'web_fetch') : defs;
}

async function buildReportToolDefs(kbId) {
  const { Type } = await ensureT();
  const optStr = (description?: string) => Type.Optional(Type.Union([Type.String({ description }), Type.Null()]));
  const optNum = (description?: string) => Type.Optional(Type.Union([Type.Number({ description }), Type.String(), Type.Null()]));
  return [
    { name: 'query_messages', label: 'query_messages', description: '查询聊天/对话记录（prj_messages）。可过滤日期范围、角色( user / assistant )。', parameters: Type.Object({ date_from: optStr('起始日期 YYYY-MM-DD'), date_to: optStr('结束日期 YYYY-MM-DD'), role: optStr('角色: user / assistant'), limit: optNum('返回条数上限，默认20') }), execute: exec((args) => queryMessagesTool({ ...args, limit: toNumber(args.limit, 20) })) },
    { name: 'query_reminders', label: 'query_reminders', description: '查询已启用的提醒（笔记待办行内 @提醒 / 工单提醒属性）。', parameters: Type.Object({}), execute: exec(() => queryRemindersTool()) },
    { name: 'add_reminder', label: 'add_reminder', description: '往笔记库待办文件加一条带行内提醒的待办（到点系统通知 + 默认推送飞书）。类型: once(需 date YYYY-MM-DD)/daily/weekly(需 day_of_week 1-7)/monthly(需 day_of_month 1-31)/yearly(需 month_day 如 3-15)。', parameters: Type.Object({ name: Type.String({ description: '提醒/待办标题，如 "喝水"' }), message: optStr('提醒内容'), type: optStr('类型: once / daily / weekly / monthly / yearly，默认 daily'), time: optStr('时间 HH:MM，默认 09:00'), day_of_week: optNum('weekly 用: 1-7，7=周日'), day_of_month: optNum('monthly 用: 1-31'), month_day: optStr('yearly 用: 月-日，如 3-15'), date: optStr('once 用: 日期 YYYY-MM-DD'), notify_feishu: optNum('是否推送飞书通知: 1 / 0，默认 1') }), execute: exec(addReminderTool) },
    { name: 'update_reminder', label: 'update_reminder', description: '更新笔记待办的行内提醒（标题、时间、启用状态等）。先调用 query_reminders 获取 id。', parameters: Type.Object({ id: Type.String({ description: '提醒 id（如 NT_xxx）' }), name: optStr('新名称'), message: optStr('新内容'), time: optStr('时间 HH:MM'), enabled: optStr('是否启用: true / false'), type: optStr('类型: once / daily / weekly / monthly / yearly'), day_of_week: optNum('weekly 用: 1-7，7=周日'), day_of_month: optNum('monthly 用: 1-31'), date: optStr('once 用: YYYY-MM-DD'), notify_feishu: optNum('是否推送飞书通知: 1 / 0') }), execute: exec(updateReminderTool) },
    { name: 'query_tasks', label: 'query_tasks', description: '查询任务（plan_tasks），可按状态( pending / in_progress / done )、优先级过滤。', parameters: Type.Object({ status: optStr('过滤状态: pending / in_progress / done'), priority: optStr('过滤优先级: high / mid / low'), limit: optNum('返回条数上限，默认20') }), execute: exec((args) => queryTasksTool({ ...args, limit: toNumber(args.limit, 20) })) },
    { name: 'create_task', label: 'create_task', description: '创建一条任务（挂在笔记库下）。当用户要求"定时执行/自动执行/记录一件事"（如每天生成日报、每周总结、定时整理数据）时应调用本工具。trigger_type: now(立即执行)/once(一次性定时，需 scheduled_start YYYY-MM-DD HH:MM)/cycle(循环，需 cycle_type+cycle_time)。', parameters: Type.Object({ title: Type.String({ description: '任务标题' }), prompt: optStr('任务详细说明，AI 将据此自主执行'), project_name: optStr('项目名称（笔记库名），不传则用当前上下文'), trigger_type: optStr('触发类型: now / once / cycle，默认 now'), scheduled_start: optStr('once 用: 执行时间 YYYY-MM-DD HH:MM'), cycle_type: optStr('cycle 用: daily / weekly / monthly / cron'), cycle_value: optStr('cycle 用: weekly 为星期(逗号分隔)或 cron 表达式；daily 可为空'), cycle_time: optStr('cycle 用: 执行时间 HH:MM，如 09:00'), notify_feishu: optNum('是否推送飞书通知: 1 / 0'), output_target: optStr('结果保存路径（相对笔记库），默认存到 任务输出/ 目录') }), execute: exec(createTaskTool) },
    { name: 'update_task', label: 'update_task', description: '更新任务（标题、说明、触发配置、状态）。先调用 query_tasks 获取任务 id。', parameters: Type.Object({ id: Type.Number({ description: '任务 id' }), title: optStr('新标题'), prompt: optStr('新说明'), status: optStr('状态: pending / in_progress / done'), trigger_type: optStr('触发类型: now / once / cycle'), scheduled_start: optStr('once 用: YYYY-MM-DD HH:MM'), cycle_type: optStr('cycle 用: daily / weekly / monthly / cron'), cycle_value: optStr('cycle 用'), cycle_time: optStr('cycle 用: HH:MM') }), execute: exec(updateTaskTool) },
    { name: 'get_today_info', label: 'get_today_info', description: '获取当前日期信息（今天的中国日期、项目/知识库名称等）。', parameters: Type.Object({}), execute: exec((args) => getTodayInfoTool(args, kbId)) },
    { name: 'query_radar_sessions', label: 'query_radar_sessions', description: '查询智能体雷达采集的本机 AI 编码工具会话（Pi / Claude Code / Codex 等），带 AI 提炼的会话摘要与价值分。用于汇总「AI 工具今天/本周干了什么」。', parameters: Type.Object({ date_from: optStr('起始日期 YYYY-MM-DD'), date_to: optStr('结束日期 YYYY-MM-DD'), limit: optNum('返回条数上限，默认20') }), execute: exec((args) => queryRadarSessionsTool({ ...args, limit: toNumber(args.limit, 20) })) },
    // 工单三件套：飞书 kb 会话 / 定时任务 共用（桌面对话经 buildTicketToolDefs 单独注入）
    ...(await buildTicketToolDefs()),
  ];
}

export { buildDataToolDefs, buildReportToolDefs, buildTicketToolDefs, getChinaDate, appendTodoNote };

