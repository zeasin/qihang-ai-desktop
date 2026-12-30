/**
 * 待办行内约定（纯函数，无 Electron 依赖；page-data-worker 也会加载）：
 *   - [ ] 标题 @2026-12-31 [09:00]            到期日期（可带时间）
 *   - [ ] 标题 @提醒 2026-12-31 09:00          一次性提醒
 *   - [ ] 标题 @每天09:00                      每天提醒
 *   - [ ] 标题 @每周一09:00                    每周提醒（一~日 / 1-7）
 *   - [ ] 标题 @每月20日09:00                  每月提醒
 *   - [ ] 标题 @每3个月自12月起6日09:00         自定义间隔（每 N 个月，从起始月起，按自然年内月份循环）
 *   - [ ] 标题 @每年7月31日09:00               每年提醒
 * 行内提醒默认同时推送飞书（与工单提醒默认一致）。
 */

export type NoteTodoReminderType = 'once' | 'daily' | 'weekly' | 'monthly' | 'every_months' | 'yearly';

export interface NoteTodoReminder {
  type: NoteTodoReminderType;
  time: string;
  date: string;
  day_of_week: number; // 1=周一 … 7=周日
  day_of_month: number;
  month_day: string;   // M-D
  interval_months?: number; // every_months：每几个月（仅支持 12 的约数 1/2/3/4/6/12）
  start_month?: number;     // every_months：起始月 1-12
}

export interface ParsedTodoLine {
  text: string;
  due: string;      // YYYY-MM-DD 或 ''
  dueTime: string;  // HH:MM 或 ''
  reminder: NoteTodoReminder | null;
}

const ONCE_RE = /@提醒\s*(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2}))?/g;
const DAILY_RE = /@(?:每天|每日)(?:\s*(\d{1,2}):(\d{2}))?/g;
const WEEKLY_RE = /@每周([一二三四五六日天1-7])(?:\s*(\d{1,2}):(\d{2}))?/g;
const MONTHLY_RE = /@每月(\d{1,2})[日号]?(?:\s*(\d{1,2}):(\d{2}))?/g;
// @每3个月6日09:00 / @每3个月自12月起6日09:00（未写起始月默认 1 月）
const EVERY_MONTHS_RE = /@每(\d{1,2})个月(?:自(\d{1,2})月起)?(\d{1,2})[日号]?(?:\s*(\d{1,2}):(\d{2}))?/g;
const YEARLY_RE = /@每年(\d{1,2})月(\d{1,2})[日号]?(?:\s*(\d{1,2}):(\d{2}))?/g;
const DUE_RE = /@(?:到期[:：]?)?(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/g;

export const NOTE_WEEKDAY_LABELS = ['', '一', '二', '三', '四', '五', '六', '日'];

function pad2(n: number): string { return String(n).padStart(2, '0'); }

function normDate(y: any, m: any, d: any): string {
  const year = Number(y);
  const mon = Number(m);
  const day = Number(d);
  if (!(year >= 2000 && year <= 2100 && mon >= 1 && mon <= 12 && day >= 1 && day <= 31)) return '';
  return `${year}-${pad2(mon)}-${pad2(day)}`;
}

function normTime(h: any, m: any): string {
  if (h === undefined || h === null || h === '') return '09:00';
  const hh = Number(h);
  const mm = Number(m);
  if (!(hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59)) return '09:00';
  return `${pad2(hh)}:${pad2(mm)}`;
}

function weekdayOf(ch: string): number {
  if (ch === '日' || ch === '天' || ch === '7') return 7;
  const n = Number(ch);
  if (n >= 1 && n <= 6) return n;
  return '一二三四五六'.indexOf(ch) + 1;
}

/** 自定义月间隔允许值：必须是 12 的约数，保证「每 N 个月」按自然年内月份均匀循环 */
export const EVERY_MONTHS_INTERVALS = [1, 2, 3, 4, 6, 12];

export function normalizeEveryMonthsInterval(v: any): number {
  const n = Math.round(Number(v) || 0);
  return EVERY_MONTHS_INTERVALS.includes(n) ? n : 3;
}

export function normalizeStartMonth(v: any): number {
  return Math.min(12, Math.max(1, Math.round(Number(v) || 1)));
}

/** 起始月 + 间隔 → 触发月份列表（升序，1-12），如 (3, 12) → [3,6,9,12] */
export function everyMonthsList(interval: any, startMonth: any): number[] {
  const n = normalizeEveryMonthsInterval(interval);
  const start = normalizeStartMonth(startMonth);
  const months: number[] = [];
  for (let i = 0; i < 12 / n; i++) months.push(((start - 1 + i * n) % 12) + 1);
  return months.sort((a, b) => a - b);
}

/** 解析待办正文（已去掉 `- [ ]` 前缀），剥离行内标记得到干净标题 + 到期 / 提醒 */
export function parseTodoLine(rawBody: string): ParsedTodoLine {
  let body = String(rawBody || '').replace(/＠/g, '@');
  let reminder: NoteTodoReminder | null = null;
  let due = '';
  let dueTime = '';

  const take = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = 0;
    const m = re.exec(body);
    if (m) { re.lastIndex = 0; body = body.replace(re, ' '); }
    return m;
  };

  // 1) 一次性提醒（先于到期日期解析，避免 @提醒 2026-01-01 被当成到期）
  let m = take(ONCE_RE);
  if (m) {
    const date = normDate(m[1], m[2], m[3]);
    if (date) reminder = { type: 'once', time: normTime(m[4], m[5]), date, day_of_week: 1, day_of_month: 1, month_day: '1-1' };
  }
  // 2) 周期提醒
  if (!reminder) {
    m = take(DAILY_RE);
    if (m) reminder = { type: 'daily', time: normTime(m[1], m[2]), date: '', day_of_week: 1, day_of_month: 1, month_day: '1-1' };
  }
  if (!reminder) {
    m = take(WEEKLY_RE);
    if (m) reminder = { type: 'weekly', time: normTime(m[2], m[3]), date: '', day_of_week: weekdayOf(m[1]), day_of_month: 1, month_day: '1-1' };
  }
  if (!reminder) {
    m = take(MONTHLY_RE);
    if (m) {
      const day = Math.min(31, Math.max(1, Number(m[1]) || 1));
      reminder = { type: 'monthly', time: normTime(m[2], m[3]), date: '', day_of_week: 1, day_of_month: day, month_day: '1-1' };
    }
  }
  if (!reminder) {
    m = take(EVERY_MONTHS_RE);
    if (m) {
      const interval = normalizeEveryMonthsInterval(m[1]);
      const startMonth = m[2] !== undefined ? normalizeStartMonth(m[2]) : 1;
      const day = Math.min(31, Math.max(1, Number(m[3]) || 1));
      reminder = {
        type: 'every_months', time: normTime(m[4], m[5]), date: '', day_of_week: 1, day_of_month: day, month_day: '1-1',
        interval_months: interval, start_month: startMonth,
      };
    }
  }
  if (!reminder) {
    m = take(YEARLY_RE);
    if (m) {
      const mon = Math.min(12, Math.max(1, Number(m[1]) || 1));
      const day = Math.min(31, Math.max(1, Number(m[2]) || 1));
      reminder = { type: 'yearly', time: normTime(m[3], m[4]), date: '', day_of_week: 1, day_of_month: day, month_day: `${mon}-${day}` };
    }
  }
  // 3) 到期日期
  m = take(DUE_RE);
  if (m) {
    const date = normDate(m[1], m[2], m[3]);
    if (date) { due = date; dueTime = m[4] !== undefined ? normTime(m[4], m[5]) : ''; }
  }

  const text = body.replace(/\s+/g, ' ').trim();
  return { text, due, dueTime, reminder };
}

/** 提醒规则 → 行内标记（如 `@每天09:00` / `@提醒 2026-12-31 09:00`） */
export function formatReminderMarker(r: NoteTodoReminder | null | undefined): string {
  if (!r) return '';
  const hm = r.time || '09:00';
  switch (r.type) {
    case 'once': return r.date ? `@提醒 ${r.date} ${hm}` : '';
    case 'daily': return `@每天${hm}`;
    case 'weekly': return `@每周${NOTE_WEEKDAY_LABELS[r.day_of_week] || '一'}${hm}`;
    case 'monthly': return `@每月${r.day_of_month || 1}日${hm}`;
    case 'every_months': {
      const n = normalizeEveryMonthsInterval(r.interval_months);
      const start = normalizeStartMonth(r.start_month);
      return `@每${n}个月自${start}月起${r.day_of_month || 1}日${hm}`;
    }
    case 'yearly': {
      const [mon, day] = String(r.month_day || '1-1').split('-');
      return `@每年${Number(mon) || 1}月${Number(day) || 1}日${hm}`;
    }
    default: return '';
  }
}

/** 拼一行待办（带可选到期 / 提醒标记） */
export function formatTodoLine(input: { title: string; due?: string; dueTime?: string; reminder?: NoteTodoReminder | null }): string {
  const title = String(input.title || '').replace(/\s+/g, ' ').trim();
  const bits: string[] = [];
  if (input.due) bits.push(`@${input.due}${input.dueTime ? ' ' + input.dueTime : ''}`);
  const rem = formatReminderMarker(input.reminder || null);
  if (rem) bits.push(rem);
  return `- [ ] ${title}${bits.length ? ' ' + bits.join(' ') : ''}`;
}

/** 行内提醒摘要（用于通知/列表副标题） */
export function noteReminderSummary(r: NoteTodoReminder | null | undefined): string {
  if (!r) return '';
  const hm = r.time || '09:00';
  switch (r.type) {
    case 'once': return `一次 ${r.date || '未设日期'} ${hm}`;
    case 'daily': return `每天 ${hm}`;
    case 'weekly': return `每周${NOTE_WEEKDAY_LABELS[r.day_of_week] || '一'} ${hm}`;
    case 'monthly': return `每月 ${r.day_of_month || 1} 日 ${hm}`;
    case 'every_months': {
      const n = normalizeEveryMonthsInterval(r.interval_months);
      const months = everyMonthsList(n, r.start_month).join('/');
      return `每 ${n} 个月（${months} 月）${r.day_of_month || 1} 日 ${hm}`;
    }
    case 'yearly': {
      const [mon, day] = String(r.month_day || '1-1').split('-');
      return `每年 ${Number(mon) || 1} 月 ${Number(day) || 1} 日 ${hm}`;
    }
    default: return hm;
  }
}

/** 行内提醒是否仍在未来（一次性提醒过点后不再调度/展示） */
export function isNoteReminderActive(r: NoteTodoReminder | null | undefined, now = Date.now()): boolean {
  if (!r) return false;
  if (r.type === 'once') {
    if (!r.date) return false;
    const ts = Date.parse(`${r.date}T${r.time || '09:00'}:00`);
    if (isNaN(ts)) return false;
    return ts >= now - 60 * 1000;
  }
  return true;
}
