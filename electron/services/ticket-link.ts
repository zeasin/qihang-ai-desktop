/**
 * 事项提醒联动（ticket-link，2026-12 合并提醒到待办）
 *
 * 新模型：提醒是事项（待办 / 工单）的一个可选属性，事实源始终是事项本身：
 *   - 待办（类型「待办」的工单）可设置提醒，也可以不设置；工单同样复用这套属性；
 *   - 提醒属性存在工单正本 md 的 extra JSON（核心字段之外）：
 *       提醒         是否开启提醒（缺省时兼容旧行为：有承诺时间即提醒）
 *       提醒周期     once / daily / weekly / monthly / quarterly / yearly（默认 once）
 *       提醒时间     循环提醒的 HH:MM（一次性提醒按「承诺时间」触发）
 *       提醒星期     每周：1-7
 *       提醒日期号   每月 / 每季度 / 每年：1-31
 *       提醒月日     每年：M-D
 *       飞书通知     到点是否推送飞书（默认开启）
 *   - plan_reminders 退化为**调度投影**：每条带提醒的事项最多对应一行，id 约定 `TR_<工单号>`，
 *     source_record_id 指回工单；scheduler 照旧按它触发系统通知 + 飞书。
 *   - 事项完成 / 关闭 / 删除 / 关闭提醒 / 修改时间，都会在 onSave 钩子里自动同步投影：
 *     完成即停提醒，改期自动顺延。
 *   - 旧版独立提醒（plan_reminders 里没有关联工单的行）启动时一次性迁入待办：
 *     一次性提醒 → 带承诺时间与提醒开关的待办；周期提醒 → 带周期属性的待办。
 */
import * as db from './database';
import * as tickets from './tickets';
import * as todoFile from './todo-file';
import { isNoteReminderActive, type NoteTodoReminder } from './todo-syntax';
import logger from './logger';
import * as scheduler from './scheduler';
import * as cron from 'node-cron';

/** 提醒关联口径：工单提醒 ticket_dataset_id 恒为 'tickets'（2026-11-21 工单专表化） */
export const TICKET_REF = 'tickets';
/** 笔记库待办提醒（行内 @提醒 标记）的调度投影口径 */
export const NOTE_TODO_REF = 'note_todos';
export const REMINDER_TYPES = ['once', 'daily', 'weekly', 'monthly', 'quarterly', 'yearly'];
const DEFAULT_ONCE_TIME = '09:00';
const TERMINAL_KEYWORD_RE = /已关闭|已完结|已完成|已解决|已取消|已终止|已作废|已失效|已废弃|已退单|已拒绝|已放弃/;

export interface TicketReminderConfig {
  enabled: boolean;
  type: string;
  time: string;
  date: string;
  day_of_week: number;
  day_of_month: number;
  month_day: string;
  notify_feishu: boolean;
}

function isTruthy(v: any): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  return !(s === '' || s === '0' || s === 'false' || s === 'no' || s === 'off' || s === '否');
}

function hasExplicitReminder(t: any): boolean {
  return !!(t && Object.prototype.hasOwnProperty.call(t, '提醒') && t['提醒'] !== undefined && t['提醒'] !== null && String(t['提醒']).trim() !== '');
}

function normalizeType(v: any): string {
  const s = String(v || '').trim();
  return REMINDER_TYPES.includes(s) ? s : 'once';
}

function pad2(n: number): string { return String(n).padStart(2, '0'); }

function normalizeTime(v: any, fallback = DEFAULT_ONCE_TIME): string {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return `${pad2(hh)}:${pad2(mm)}`;
}

function normalizeDate(v: any): string {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  return m ? `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}` : '';
}

function normalizeMonthDay(v: any): string {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{1,2})[-/](\d{1,2})$/);
  if (!m) return '1-1';
  const mon = Math.min(12, Math.max(1, Number(m[1]) || 1));
  const day = Math.min(31, Math.max(1, Number(m[2]) || 1));
  return `${mon}-${day}`;
}

function clampWeekday(v: any): number {
  return Math.min(7, Math.max(1, Number(v) || 1));
}
function clampDay(v: any): number {
  return Math.min(31, Math.max(1, Number(v) || 1));
}

/** 把各种时间写法归一到 { date: 'YYYY-MM-DD', time: 'HH:MM' }；认不出返回 null */
export function parsePromiseTime(raw: any): { date: string; time: string } | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  let m = s.match(/(\d{4})-(\d{2})-(\d{2})[T\s]+(\d{1,2}):(\d{2})/);
  if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${pad2(Number(m[4]))}:${m[5]}` };
  m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return { date: `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`, time: DEFAULT_ONCE_TIME };
  m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const d = new Date();
    return { date: localDateStr(d), time: `${pad2(Number(m[1]))}:${m[2]}` };
  }
  m = s.match(/(今天|明天|后天)(\s*(\d{1,2}):(\d{2}))?/);
  if (m) {
    const offset = m[1] === '今天' ? 0 : m[1] === '明天' ? 1 : 2;
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return { date: localDateStr(d), time: m[3] ? `${pad2(Number(m[3]))}:${m[4]}` : DEFAULT_ONCE_TIME };
  }
  return null;
}

function isClosedStatus(v: string, extraTerminals?: string[]): boolean {
  if (!v) return false;
  const s = v.trim();
  if (extraTerminals && extraTerminals.indexOf(s) >= 0) return true;
  if (s === '已发布') return true;
  return TERMINAL_KEYWORD_RE.test(s);
}

function terminalStatuses(): string[] | undefined {
  const settings = tickets.getSettings();
  return Array.isArray(settings && settings.terminalStatuses) ? settings.terminalStatuses : undefined;
}

function promiseOf(t: any): { date: string; time: string } | null {
  return parsePromiseTime(t && t['承诺时间']);
}

function notifyFeishuOf(t: any): boolean {
  if (t && t['飞书通知'] !== undefined && t['飞书通知'] !== null && String(t['飞书通知']).trim() !== '') return isTruthy(t['飞书通知']);
  if (t && t['notify_feishu'] !== undefined && t['notify_feishu'] !== null && String(t['notify_feishu']).trim() !== '') return isTruthy(t['notify_feishu']);
  return true; // 提醒默认推送飞书（未配置 Webhook 时调度器静默跳过）
}

/**
 * 读取事项的提醒属性（编辑表单 / 序列化用；enabled 为 false 时其余字段仍保留，方便重新打开）。
 * 旧数据没有「提醒」字段时按旧行为：有承诺时间即视为一次性提醒。
 */
export function readTicketReminder(t: any): TicketReminderConfig {
  const explicit = hasExplicitReminder(t);
  const promise = promiseOf(t);
  const type = explicit ? normalizeType(t && t['提醒周期']) : 'once';
  const enabled = explicit ? isTruthy(t && t['提醒']) : !!promise;
  let time = normalizeTime(t && t['提醒时间'], promise ? promise.time : DEFAULT_ONCE_TIME);
  let date = normalizeDate(t && t['提醒日期']);
  if (type === 'once') {
    if (promise) { date = promise.date; time = promise.time; }
    else if (!date && t && t['承诺时间']) {
      const p = parsePromiseTime(t['承诺时间']);
      if (p) { date = p.date; time = p.time; }
    }
  }
  return {
    enabled,
    type,
    time,
    date,
    day_of_week: clampWeekday(t && t['提醒星期']),
    day_of_month: clampDay(t && t['提醒日期号']),
    month_day: normalizeMonthDay(t && t['提醒月日']),
    notify_feishu: notifyFeishuOf(t),
  };
}

/**
 * 当前可调度配置：关闭 / 已完结 / 无有效时间时返回 null。
 * 一次性提醒时间已经过去（超过 1 分钟）也不再调度，避免重存时复活历史提醒。
 */
export function getActiveTicketReminder(t: any): TicketReminderConfig | null {
  if (!t) return null;
  if (isClosedStatus(String(t['状态'] || ''), terminalStatuses())) return null;
  const cfg = readTicketReminder(t);
  if (!cfg.enabled) return null;
  if (cfg.type === 'once') {
    if (!cfg.date) return null;
    const ts = Date.parse(`${cfg.date}T${cfg.time}:00`);
    if (isNaN(ts)) return null;
    if (ts < Date.now() - 60 * 1000) return null;
    return cfg;
  }
  return cfg;
}

/** 给调度器的统一投影字段（plan_reminders） */
function toPlanReminderPayload(id: number, t: any, cfg: TicketReminderConfig): any {
  const title = String(t['标题'] || '(无标题)').trim().split('\n')[0].slice(0, 80) || '(无标题)';
  const bits: string[] = [];
  const kind = String(t['类型'] || '') === '待办' ? '待办' : '工单';
  if (t['项目']) bits.push(`项目：${String(t['项目'])}`);
  const content = String(t['内容'] || '').replace(/\s+/g, ' ').trim();
  if (content) bits.push(content.slice(0, 180));
  if (cfg.type === 'once') bits.push(`截止：${cfg.date} ${cfg.time}`);
  const message = [`[${kind}]`, ...bits].filter(Boolean).join('\n');
  return {
    name: title,
    message,
    type: cfg.type,
    time: cfg.time,
    date: cfg.type === 'once' ? cfg.date : '',
    day_of_week: cfg.day_of_week,
    day_of_month: cfg.day_of_month,
    month_day: cfg.month_day,
    enabled: 1,
    notify_feishu: cfg.notify_feishu ? 1 : 0,
    ticket_dataset_id: TICKET_REF,
    source_record_id: String(id),
  };
}

/** 查找某条事项已关联的提醒投影（同一事项只保留一条） */
function findLinkedReminder(recordId: number): { id: string; enabled: number } | null {
  return db.qOne<{ id: string; enabled: number }>(
    "SELECT id, enabled FROM plan_reminders WHERE ticket_dataset_id = ? AND source_record_id = ? ORDER BY created_at DESC LIMIT 1",
    TICKET_REF, String(recordId)
  );
}

function safeRemoveJob(reminderId: string): void {
  try { if (scheduler.isRunning()) scheduler.removeReminder(reminderId); } catch { /* ignore */ }
}

function safeAddJob(reminderId: string): void {
  try {
    if (!scheduler.isRunning()) return;
    const full = db.reminder.get(reminderId);
    if (full && full.enabled) scheduler.addReminder(full);
  } catch { /* ignore */ }
}

/** 把事项的提醒属性同步到 plan_reminders（事实源在事项，投影供调度器使用） */
export function syncTicketReminder(t: any): void {
  try {
    const recordId = Number(t && t.id);
    if (!recordId) return;
    const existing = findLinkedReminder(recordId);
    const cfg = getActiveTicketReminder(t);
    if (!cfg) {
      if (existing && existing.enabled) {
        db.reminder.setEnabled(existing.id, false);
        safeRemoveJob(existing.id);
      }
      return;
    }
    const payload = toPlanReminderPayload(recordId, t, cfg);
    const remId = existing ? existing.id : `TR_${recordId}`;
    if (!db.reminder.get(remId)) {
      db.reminder.add({ ...payload, id: remId });
    } else {
      db.reminder.update(remId, payload);
      db.reminder.setEnabled(remId, true);
    }
    safeRemoveJob(remId);
    safeAddJob(remId);
    logger.info(`[TicketLink] 已同步事项 #${recordId} 提醒 ${remId}（${cfg.type}${cfg.type === 'once' ? ` ${cfg.date} ${cfg.time}` : ` ${cfg.time}`}${cfg.notify_feishu ? ' · 飞书' : ''}）`);
  } catch (e: any) {
    logger.warn('[TicketLink] 同步提醒失败（不影响事项落库）: ' + (e && e.message));
  }
}

function removeTicketReminder(recordId: number): void {
  try {
    const rows = db.q<any>(
      'SELECT id FROM plan_reminders WHERE ticket_dataset_id = ? AND source_record_id = ?',
      TICKET_REF, String(recordId)
    );
    for (const r of rows) {
      db.reminder.remove(r.id);
      safeRemoveJob(r.id);
    }
  } catch (e: any) {
    logger.warn('[TicketLink] 清理提醒失败: ' + (e && e.message));
  }
}

function onTicketRecordSave(kind: 'insert' | 'update' | 'delete', recordId: number | null, data: any): void {
  try {
    if (recordId == null) return;
    if (kind === 'delete') { removeTicketReminder(recordId); return; }
    if (!data || typeof data !== 'object') return;
    syncTicketReminder(data);
  } catch (e: any) {
    logger.warn('[TicketLink] 联动处理失败（不影响工单落库）: ' + (e && e.message));
  }
}

/** 兼容旧调用：由提醒属性生成/更新投影 */
export function upsertReminderFromTicket(t: any): void {
  syncTicketReminder(t);
}

/** 旧提醒规则 → 待办行内提醒标记（每季度在笔记待办里按每月同日近似） */
function toNoteReminderFromLegacy(r: any): NoteTodoReminder {
  const type = normalizeType(r.type);
  const time = normalizeTime(r.time);
  if (type === 'once') return { type: 'once', time, date: normalizeDate(r.date), day_of_week: 1, day_of_month: 1, month_day: '1-1' };
  if (type === 'weekly') return { type: 'weekly', time, date: '', day_of_week: clampWeekday(r.day_of_week), day_of_month: 1, month_day: '1-1' };
  if (type === 'monthly' || type === 'quarterly') return { type: 'monthly', time, date: '', day_of_week: 1, day_of_month: clampDay(r.day_of_month), month_day: '1-1' };
  if (type === 'yearly') {
    const md = normalizeMonthDay(r.month_day);
    return { type: 'yearly', time, date: '', day_of_week: 1, day_of_month: Number(md.split('-')[1]) || 1, month_day: md };
  }
  return { type: 'daily', time, date: '', day_of_week: 1, day_of_month: 1, month_day: '1-1' };
}

function toNoteReminderFromTicketCfg(cfg: TicketReminderConfig): NoteTodoReminder {
  return toNoteReminderFromLegacy({
    type: cfg.type, time: cfg.time, date: cfg.date,
    day_of_week: cfg.day_of_week, day_of_month: cfg.day_of_month, month_day: cfg.month_day,
  });
}

/**
 * 启动迁移（幂等）：
 *   - 清理存量「待办」工单（待办改由笔记库 md 复选框承担）：开启提醒的待办先把提醒写成笔记库里的一行带 @提醒 的待办，再删工单；
 *   - 旧独立提醒（plan_reminders 无关联工单的行）→ 写进笔记库待办文件（带行内 @提醒 标记）后删旧行；
 *   - 已关联真实工单的提醒 → 回填工单提醒属性（若还没有显式字段）；
 *   - 最后同步所有工单的提醒投影（笔记待办投影由 page-data 扫描时同步）。
 */
export function migrateLegacyReminders(): { clearedTodos: number; migrated: number; linked: number; synced: number } {
  let clearedTodos = 0;
  let migrated = 0;
  let linked = 0;
  let synced = 0;
  // 1) 清理存量待办工单
  try {
    const all = tickets.list({ limit: 500 });
    for (const t of all) {
      if (String(t['类型'] || '') !== '待办') continue;
      try {
        const cfg = readTicketReminder(t);
        const open = !isClosedStatus(String(t['状态'] || ''), terminalStatuses());
        if (open && cfg.enabled) {
          const nr = toNoteReminderFromTicketCfg(cfg);
          const due = nr.type === 'once' ? nr.date : (promiseOf(t)?.date || '');
          const res = todoFile.appendNoteTodo({
            title: String(t['标题'] || '提醒'),
            due,
            dueTime: nr.type === 'once' ? nr.time : '',
            reminder: nr,
          });
          if (res.ok) migrated++;
        }
        tickets.remove(Number(t.id), { source: 'import' });
        clearedTodos++;
      } catch (e: any) {
        logger.warn(`[TicketLink] 清理待办工单 #${t.id} 失败: ${e?.message || e}`);
      }
    }
    try { db.run('DELETE FROM ticket_todos'); } catch { /* 关联表一并清空 */ }
    try {
      const s = tickets.getSettings();
      if (Array.isArray(s?.typeOptions) && s.typeOptions.includes('待办')) {
        tickets.saveSettings({ ...s, typeOptions: s.typeOptions.filter((x: any) => x !== '待办') });
      }
    } catch { /* 设置清理失败不影响主流程 */ }
  } catch (e: any) {
    logger.warn('[TicketLink] 清理存量待办失败: ' + (e && e.message));
  }
  if (clearedTodos) logger.info(`[TicketLink] 已清理存量待办工单 ${clearedTodos} 条（待办改为笔记库 md 复选框）`);

  // 2) 旧提醒行迁移
  const rows = db.reminder.list();
  for (const r of rows) {
    try {
      if (r.ticket_dataset_id === NOTE_TODO_REF) continue;
      const srcId = Number(r.source_record_id || 0);
      if (srcId && r.ticket_dataset_id === TICKET_REF) {
        const t = tickets.get(srcId);
        if (t && String(t['类型'] || '') !== '待办') {
          if (!hasExplicitReminder(t)) {
            const type = normalizeType(r.type);
            const patch: any = {
              '提醒': r.enabled !== 0 && r.enabled !== false,
              '提醒周期': type,
              '飞书通知': r.notify_feishu === undefined || r.notify_feishu === null ? true : !!r.notify_feishu,
            };
            if (type === 'once') {
              if (!String(t['承诺时间'] || '').trim() && r.date) {
                patch['承诺时间'] = `${normalizeDate(r.date)} ${normalizeTime(r.time)}`;
              }
            } else {
              patch['提醒时间'] = normalizeTime(r.time);
              patch['提醒星期'] = clampWeekday(r.day_of_week);
              patch['提醒日期号'] = clampDay(r.day_of_month);
              patch['提醒月日'] = normalizeMonthDay(r.month_day);
            }
            tickets.update(srcId, patch, { source: 'import' });
            linked++;
          }
          continue;
        }
      }
      // 独立提醒 / 已删除工单的孤儿提醒 → 写入笔记库待办文件（行内 @提醒）
      const title = String(r.name || '提醒').trim().split('\n')[0].slice(0, 100) || '提醒';
      const reminder = toNoteReminderFromLegacy(r);
      const enabled = r.enabled !== 0 && r.enabled !== false;
      const res = todoFile.appendNoteTodo({
        title,
        due: reminder.type === 'once' ? reminder.date : '',
        dueTime: reminder.type === 'once' ? reminder.time : '',
        reminder: enabled ? reminder : null,
      });
      if (res.ok) migrated++;
      db.reminder.remove(r.id);
      safeRemoveJob(r.id);
      logger.info(`[TicketLink] 旧提醒「${title}」已迁入笔记库待办文件`);
    } catch (e: any) {
      logger.warn('[TicketLink] 迁移提醒失败: ' + (e && e.message));
    }
  }
  // 3) 补齐工单提醒投影（旧工单承诺时间等）
  try {
    const all = tickets.list({ limit: 500 });
    for (const t of all) {
      if (String(t['类型'] || '') === '待办') continue;
      syncTicketReminder(t);
      synced++;
    }
  } catch (e: any) {
    logger.warn('[TicketLink] 同步历史事项提醒失败: ' + (e && e.message));
  }
  if (clearedTodos || migrated || linked || synced) {
    logger.info(`[TicketLink] 迁移完成：清理待办工单 ${clearedTodos} 条，旧提醒迁入待办文件 ${migrated} 条，关联工单回填 ${linked} 条，同步工单投影 ${synced} 条`);
  }
  return { clearedTodos, migrated, linked, synced };
}

/** 每日 09:05 扫描到期/超时承诺，汇总推飞书（提醒本身由调度器逐条触发） */
function startDailyScan(): void {
  try {
    cron.schedule('5 9 * * *', () => { void scanTicketsDaily(); });
    logger.info('[TicketLink] 每日到期扫描已排程：09:05');
  } catch (e: any) {
    logger.warn('[TicketLink] 每日扫描排程失败: ' + (e && e.message));
  }
}

export async function scanTicketsDaily(): Promise<{ scanned: number; backfilled: number; dueList: string[] }> {
  const rows = tickets.list({ limit: 500 });
  if (!rows.length) return { scanned: 0, backfilled: 0, dueList: [] };
  const terminals = terminalStatuses();
  const today = localDateStr(new Date());
  const dueList: string[] = [];
  let scanned = 0;
  for (const r of rows) {
    if (r.id == null) continue;
    const raw = r['承诺时间'];
    if (!raw) continue;
    const parsed = parsePromiseTime(raw);
    if (!parsed) continue;
    if (isClosedStatus(String(r['状态'] || ''), terminals)) continue;
    scanned++;
    const title = String(r['标题'] || '(无标题)').split('\n')[0].slice(0, 30);
    if (parsed.date <= today) {
      dueList.push(parsed.date < today ? `${title}（超时 ${parsed.date}）` : `${title}（今天 ${parsed.time}）`);
    }
  }
  if (dueList.length) {
    const msg = `📋 待办/工单到期提醒：${dueList.length} 件承诺事项需处理\n\n` +
      dueList.slice(0, 20).map((s, i) => `${i + 1}. ${s}`).join('\n') +
      (dueList.length > 20 ? `\n…另有 ${dueList.length - 20} 件` : '') +
      '\n—— 来自 启航AI工作台';
    try {
      const { getWebhook, sendViaWebhook } = await import('./feishu');
      const url = getWebhook();
      if (url) await sendViaWebhook(url, msg);
    } catch (e: any) {
      logger.warn('[TicketLink] 到期清单推飞书失败: ' + (e && e.message));
    }
  }
  return { scanned, backfilled: 0, dueList };
}

/** 启动时注册到 tickets.onSave（幂等） */
let registered = false;
export function registerTicketLink(): void {
  if (registered) return;
  registered = true;
  tickets.onSave(onTicketRecordSave);
  startDailyScan();
  logger.info('[TicketLink] 提醒属性联动已注册：事项提醒 → 调度投影 + 每日到期汇总');
}

// ===== 笔记库待办（行内 @提醒）→ 调度投影 =====
function noteReminderId(key: string): string {
  return 'NT_' + String(key || '').slice(0, 20);
}

/** 把当前可见的笔记待办列表同步到 plan_reminders（note_todos 投影）：新增/更新/移除过期项 */
export function syncNoteTodoReminders(items: any[]): { active: number; removed: number } {
  try {
    const now = Date.now();
    const desired = new Map<string, any>();
    for (const it of items || []) {
      if (!it || it.recurring || it.source === 'recurring') continue;
      const r = it.reminder as NoteTodoReminder | null | undefined;
      if (!r || !isNoteReminderActive(r, now)) continue;
      const key = String(it.key || '');
      if (!key) continue;
      const id = noteReminderId(key);
      const fileLine = `${it.file || ''}${it.line ? ':' + it.line : ''}`;
      const bits: string[] = ['[待办]'];
      if (fileLine) bits.push(`文件：${fileLine}`);
      if (it.due) bits.push(`到期：${it.due}${it.dueTime ? ' ' + it.dueTime : ''}`);
      desired.set(id, {
        id,
        name: String(it.text || '(无标题)').slice(0, 80),
        message: bits.join('\n'),
        type: r.type,
        time: r.time || '09:00',
        date: r.type === 'once' ? (r.date || '') : '',
        day_of_week: r.day_of_week || 1,
        day_of_month: r.day_of_month || 1,
        month_day: r.month_day || '1-1',
        enabled: 1,
        notify_feishu: 1,
        ticket_dataset_id: NOTE_TODO_REF,
        source_record_id: key,
      });
    }
    const existing = db.q<any>(
      'SELECT id, name, message, type, time, date, day_of_week, day_of_month, month_day, enabled FROM plan_reminders WHERE ticket_dataset_id = ?',
      NOTE_TODO_REF
    );
    const existingMap = new Map(existing.map((r: any) => [String(r.id), r]));
    for (const [id, payload] of desired) {
      const cur = existingMap.get(id);
      if (cur) {
        const same = String(cur.name || '') === payload.name
          && String(cur.message || '') === payload.message
          && String(cur.type || '') === payload.type
          && String(cur.time || '') === payload.time
          && String(cur.date || '') === payload.date
          && Number(cur.day_of_week || 0) === Number(payload.day_of_week)
          && Number(cur.day_of_month || 1) === Number(payload.day_of_month)
          && String(cur.month_day || '') === payload.month_day
          && Number(cur.enabled) === 1;
        if (same) continue;
        db.reminder.update(id, payload);
        db.reminder.setEnabled(id, true);
        safeRemoveJob(id);
        safeAddJob(id);
      } else {
        db.reminder.add(payload);
        safeAddJob(id);
      }
    }
    let removed = 0;
    for (const r of existing) {
      if (!desired.has(String(r.id))) {
        db.reminder.remove(r.id);
        safeRemoveJob(r.id);
        removed++;
      }
    }
    return { active: desired.size, removed };
  } catch (e: any) {
    logger.warn('[TicketLink] 同步笔记待办提醒失败: ' + (e && e.message));
    return { active: 0, removed: 0 };
  }
}

// ===== 旧「独立提醒」接口兼容层（IPC reminder:* / 手机 HTTP /api/reminders/* / AI 工具） =====
// 2026-12 起待办只来自笔记库 md 复选框、提醒写成行内 @提醒 标记；旧接口读投影、新建写进行内标记，
// 不再往 tickets 或 plan_reminders 写孤儿数据。

export interface LegacyReminderView {
  id: string; name: string; message: string; type: string; time: string; date: string;
  day_of_week: number; day_of_month: number; month_day: string; enabled: boolean;
  notify_feishu: number; ticket_id: number; created_at: string;
}

export function listLegacyReminders(): LegacyReminderView[] {
  try {
    const rows = db.q<any>(
      "SELECT * FROM plan_reminders WHERE ticket_dataset_id = ? AND enabled = 1 ORDER BY created_at DESC",
      NOTE_TODO_REF
    );
    return rows.map((r: any) => ({
      id: String(r.id || ''),
      name: String(r.name || ''),
      message: String(r.message || ''),
      type: String(r.type || 'once'),
      time: String(r.time || '09:00'),
      date: String(r.date || ''),
      day_of_week: Number(r.day_of_week) || 0,
      day_of_month: Number(r.day_of_month) || 1,
      month_day: String(r.month_day || ''),
      enabled: true,
      notify_feishu: r.notify_feishu ? 1 : 0,
      ticket_id: 0,
      created_at: String(r.created_at || ''),
    }));
  } catch { return []; }
}

export function saveLegacyReminder(data: any): { ok: boolean; reminder?: LegacyReminderView; error?: string } {
  try {
    const d = data && typeof data === 'object' ? data : {};
    const name = String(d.name || '').trim().slice(0, 100);
    if (!name) return { ok: false, error: '请填写提醒名称' };
    const enabled = d.enabled === undefined ? true : isTruthy(d.enabled);
    const reminder = enabled ? toNoteReminderFromLegacy(d) : null;
    const res = todoFile.appendNoteTodo({
      title: name,
      due: reminder?.type === 'once' ? reminder.date : '',
      dueTime: reminder?.type === 'once' ? reminder.time : '',
      reminder,
    });
    if (!res.ok) return { ok: false, error: res.error || '写入笔记库待办失败' };
    return {
      ok: true,
      reminder: {
        id: 'NT_' + Date.now(),
        name,
        message: String(d.message || ''),
        type: reminder?.type || 'once',
        time: reminder?.time || '09:00',
        date: reminder?.type === 'once' ? reminder.date : '',
        day_of_week: reminder?.day_of_week || 1,
        day_of_month: reminder?.day_of_month || 1,
        month_day: reminder?.month_day || '1-1',
        enabled: !!reminder,
        notify_feishu: 1,
        ticket_id: 0,
        created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      },
    };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 旧接口不再支持按 id 开关/更新（行内标记由待办文件行直接决定） */
export function setLegacyReminderEnabled(_id: any, _enabled: boolean): boolean {
  return false;
}

export function removeLegacyReminder(_id: any): boolean {
  return true;
}

/** 本地日期字符串 YYYY-MM-DD */
function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
