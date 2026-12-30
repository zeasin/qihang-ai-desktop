/**
 * 提醒调度（note-reminder）
 *
 * 提醒是笔记库待办（qihang-work/待办.md 里 `- [ ]` 行）的可选属性：行内 `@提醒` 标记。
 * 事实源始终是待办文件本身；本模块只做两件事：
 *   1. 把当前可见的笔记待办行内提醒同步为内存中的调度列表（交给 scheduler 注册 cron），
 *      不再落任何 SQLite 表；
 *   2. 启动时把旧版 plan_reminders 表里的非 note_todos 提醒一次性迁入笔记库待办文件后删表，
 *      并保留旧 reminder:* IPC / 手机 /api/reminders/* / AI 查询工具的兼容层。
 *
 * 工单体系下线（2026-12-28）、提醒投影表删除（2026-12-28）后，只保留笔记待办这一条链路。
 */
import * as db from './database';
import * as todoFile from './todo-file';
import { isNoteReminderActive, type NoteTodoReminder } from './todo-syntax';
import { nowLocal } from './time-util';
import logger from './logger';
import * as scheduler from './scheduler';

/** 笔记库待办提醒（行内 @提醒 标记）的调度投影口径 */
export const NOTE_TODO_REF = 'note_todos';
export const REMINDER_TYPES = ['once', 'daily', 'weekly', 'monthly', 'every_months', 'quarterly', 'yearly'];
const DEFAULT_ONCE_TIME = '09:00';

function isTruthy(v: any): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  return !(s === '' || s === '0' || s === 'false' || s === 'no' || s === 'off' || s === '否');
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

function sqliteTableExists(name: string): boolean {
  try {
    return !!db.qOne("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name);
  } catch { return false; }
}

/**
 * 启动迁移（幂等）：旧版独立提醒 / 已删工单留下的孤儿提醒（旧 plan_reminders 表里非 note_todos 的行）
 * → 写进笔记库待办文件（带行内 @提醒 标记），全部成功后 DROP 旧表。
 */
export function migrateLegacyReminders(): { migrated: number } {
  let migrated = 0;
  if (!sqliteTableExists('plan_reminders')) return { migrated };
  let rows: any[] = [];
  try { rows = db.q<any>('SELECT * FROM plan_reminders ORDER BY created_at ASC'); } catch { rows = []; }
  let failed = 0;
  for (const r of rows) {
    if (r.ticket_dataset_id === NOTE_TODO_REF) continue;
    try {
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
      else failed++;
      logger.info(`[NoteReminder] 旧提醒「${title}」已迁入笔记库待办文件`);
    } catch (e: any) {
      failed++;
      logger.warn('[NoteReminder] 迁移提醒失败: ' + (e && e.message));
    }
  }
  if (failed === 0) {
    try { db.run('DROP TABLE IF EXISTS plan_reminders'); } catch { /* 旧表可能已不存在 */ }
  } else {
    logger.warn('[NoteReminder] 有 %d 条旧提醒未能迁入笔记库，保留旧表下次重试', failed);
  }
  if (migrated) logger.info(`[NoteReminder] 旧提醒迁入待办文件 ${migrated} 条`);
  return { migrated };
}

// ===== 内存中的当前有效提醒（来自笔记待办行内 @提醒，随待办扫描刷新） =====

export interface ActiveReminder {
  id: string;
  name: string;
  message: string;
  type: string;
  time: string;
  date: string;
  day_of_week: number;
  day_of_month: number;
  month_day: string;
  interval_months: number;
  start_month: number;
  enabled: number;
  created_at: string;
  last_triggered: string;
  notify_feishu: number;
  ticket_dataset_id: string;
  source_record_id: string;
  ticket_id: number;
}

let activeReminders: ActiveReminder[] = [];
let activeById = new Map<string, ActiveReminder>();
let keyById = new Map<string, string>();

/** 当前有效提醒（调度器 / 兼容查询读取） */
export function getActiveReminders(): ActiveReminder[] {
  return activeReminders.slice();
}

/** 按 id 查找当前提醒 */
export function findReminder(id: string): ActiveReminder | null {
  return activeById.get(String(id || '')) || null;
}

/** 提醒 id → 笔记待办条目 key（更新提醒时用） */
export function findSourceKey(id: string): string {
  return keyById.get(String(id || '')) || '';
}

function noteReminderId(key: string): string {
  return 'NT_' + String(key || '').slice(0, 20);
}

/** 把当前可见的笔记待办列表同步为内存调度列表（不写 SQLite），并刷新 scheduler */
export function syncNoteTodoReminders(items: any[]): { active: number; removed: number } {
  try {
    const now = Date.now();
    const prevById = new Map(activeReminders.map((r) => [r.id, r]));
    const desired: ActiveReminder[] = [];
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
      const prev = prevById.get(id);
      desired.push({
        id,
        name: String(it.text || '(无标题)').slice(0, 80),
        message: bits.join('\n'),
        type: r.type,
        time: r.time || '09:00',
        date: r.type === 'once' ? (r.date || '') : '',
        day_of_week: r.day_of_week || 1,
        day_of_month: r.day_of_month || 1,
        month_day: r.month_day || '1-1',
        interval_months: r.interval_months || 0,
        start_month: r.start_month || 1,
        enabled: typeof prev?.enabled === 'number' ? prev.enabled : 1,
        created_at: prev?.created_at || nowLocal(),
        last_triggered: prev?.last_triggered || '',
        notify_feishu: 1,
        ticket_dataset_id: NOTE_TODO_REF,
        source_record_id: key,
        ticket_id: 0,
      });
    }
    const desiredIds = new Set(desired.map((r) => r.id));
    const removed = activeReminders.filter((r) => !desiredIds.has(r.id)).length;
    activeReminders = desired;
    activeById = new Map(desired.map((r) => [r.id, r]));
    keyById = new Map(desired.map((r) => [r.id, r.source_record_id]));
    try { scheduler.replaceReminders(activeReminders); } catch { /* 调度器未启动时忽略 */ }
    return { active: desired.length, removed };
  } catch (e: any) {
    logger.warn('[NoteReminder] 同步笔记待办提醒失败: ' + (e && e.message));
    return { active: 0, removed: 0 };
  }
}

// ===== 旧「独立提醒」接口兼容层（IPC reminder:* / 手机 HTTP /api/reminders/* / AI 工具） =====

export interface LegacyReminderView {
  id: string; name: string; message: string; type: string; time: string; date: string;
  day_of_week: number; day_of_month: number; month_day: string; enabled: boolean;
  notify_feishu: number; ticket_id: number; created_at: string;
}

function toLegacyView(r: ActiveReminder): LegacyReminderView {
  return {
    id: r.id,
    name: r.name,
    message: r.message,
    type: r.type,
    time: r.time,
    date: r.date,
    day_of_week: r.day_of_week,
    day_of_month: r.day_of_month,
    month_day: r.month_day,
    enabled: true,
    notify_feishu: r.notify_feishu ? 1 : 0,
    ticket_id: 0,
    created_at: r.created_at,
  };
}

export function listLegacyReminders(): LegacyReminderView[] {
  return activeReminders
    .filter((r) => r.enabled)
    .slice()
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .map(toLegacyView);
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
        created_at: nowLocal(),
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
