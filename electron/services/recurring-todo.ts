/**
 * 循环待办（每月报账 / 社保 / 每周周报等周期性事项）：
 *   - 定义保存在每个笔记库根目录的「循环待办.md」，每条一行复选框：
 *       - [ ] 税务月报 @每月20日 提前3天
 *     周期支持：@每天 / @每周一~日 / @每月20日 / @每年7月31日；
 *     「提前N天」可选（默认提前 3 天），表示到期前多少天开始出现在今天页待办；
 *     `[x]` 表示暂停该条（不解析）。
 *   - 展示规则：到期日前 leadDays 天起出现，到到期日当天 23:59 结束；
 *     过期未完成则隐藏，等下一个周期提前窗口再从待办里出现。
 *   - 本轮完成状态存应用 SQLite（recurring_todo_done，按 todoKey + 到期日记录），
 *     不回写笔记复选框，所以下一个周期会自动重新出现；可在「已忽略 / 稍后」区恢复。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as db from './database';
import { todoKey, loadOverlay, type TodayTodo, type HiddenTodo } from './note-todo';
import logger from './logger';

export const RECURRING_FILE = '循环待办.md';
export const DEFAULT_LEAD_DAYS = 3;
const DAY_MS = 86_400_000;

export const RECURRING_TEMPLATE = `# 循环待办

> 启航AI工作台读取本文件，生成今天页的「循环待办」。
> 每条格式：- [ ] 标题 @周期 [提前N天]
> 周期写法：@每天 / @每周一 ~ @每周日 / @每月20日 / @每年7月31日
> 提前：可选，默认提前 3 天出现在今天页待办；到到期日当天结束前有效，过期未完成则等下一个周期。
> 把 [ ] 改成 [x] 可暂停该条；在今天页勾选完成只记录本轮，不会改这里的复选框。

- [ ] 税务月报（启航数链） @每月20日 提前3天
- [ ] 社保（税务官网-启航数链） @每月25日 提前3天

<!-- 示例：- [ ] 报账 @每月28日 提前2天 -->
`;

export type CycleType = 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface RecurringCycle {
  type: CycleType;
  /** weekly: 0=周日..6=周六；monthly/yearly: 几号；yearly: 几月(1-12) */
  weekday?: number;
  day?: number;
  month?: number;
}

const CHECK_RE = /^\s*[-*+]\s*\[( |x|X)\]\s*(.+)$/;
const LEAD_RE = /@?提前\s*(\d{1,3})\s*天/;
const DAILY_RE = /@(?:每天|每日)/;
const WEEKLY_RE = /@每周([一二三四五六日天1-7])/;
const MONTHLY_RE = /@每月(\d{1,2})日?/;
const YEARLY_RE = /@每年(\d{1,2})月(\d{1,2})日?|@每年(\d{1,2})[-/](\d{1,2})/;

const WEEKDAY_MAP: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0,
  1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 0,
};
const WEEKDAY_LABEL = ['日', '一', '二', '三', '四', '五', '六'];

function pad2(n: number): string { return String(n).padStart(2, '0'); }
function startOfDay(d: Date): number { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
function dateKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 解析一行循环待办；不符合格式 / 已暂停（[x]）返回 null */
export function parseRecurringLine(raw: string): { text: string; cycle: RecurringCycle; leadDays: number } | null {
  const m = raw.match(CHECK_RE);
  if (!m) return null;
  if (m[1].toLowerCase() === 'x') return null; // [x] = 暂停
  let body = m[2].replace(/＠/g, '@');

  let leadDays = DEFAULT_LEAD_DAYS;
  const lm = body.match(LEAD_RE);
  if (lm) {
    leadDays = Math.max(0, Math.min(365, Number(lm[1]) || 0));
    body = body.replace(LEAD_RE, ' ');
  }

  let cycle: RecurringCycle | null = null;
  if (DAILY_RE.test(body)) {
    cycle = { type: 'daily' };
    body = body.replace(DAILY_RE, ' ');
  } else {
    const wm = body.match(WEEKLY_RE);
    if (wm) {
      cycle = { type: 'weekly', weekday: WEEKDAY_MAP[wm[1]] };
      body = body.replace(WEEKLY_RE, ' ');
    } else {
      const mm = body.match(MONTHLY_RE);
      if (mm) {
        const day = Number(mm[1]);
        if (day >= 1 && day <= 31) {
          cycle = { type: 'monthly', day };
          body = body.replace(MONTHLY_RE, ' ');
        }
      } else {
        const ym = body.match(YEARLY_RE);
        if (ym) {
          const month = Number(ym[1] ?? ym[3]);
          const day = Number(ym[2] ?? ym[4]);
          if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            cycle = { type: 'yearly', month, day };
            body = body.replace(YEARLY_RE, ' ');
          }
        }
      }
    }
  }
  if (!cycle) return null;
  const text = body.replace(/\s+/g, ' ').trim().replace(/[\s\-—:：]+$/, '').trim();
  if (!text) return null;
  return { text, cycle, leadDays };
}

export function cycleLabel(cycle: RecurringCycle): string {
  switch (cycle.type) {
    case 'daily': return '每天';
    case 'weekly': return `每周${WEEKDAY_LABEL[cycle.weekday ?? 1] || '一'}`;
    case 'monthly': return `每月${cycle.day}日`;
    case 'yearly': return `每年${cycle.month}月${cycle.day}日`;
  }
}

/** 围绕当前时间的候选到期日（本地 0 点时间戳）；范围覆盖「提前 leadDays 天」可能触及的未来周期 */
function candidateOccurrences(cycle: RecurringCycle, now: Date, leadDays: number): number[] {
  const out: number[] = [];
  const span = Math.max(0, leadDays);
  if (cycle.type === 'daily') {
    for (let k = -1; k <= span + 1; k++) {
      out.push(startOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + k)));
    }
  } else if (cycle.type === 'weekly') {
    const target = cycle.weekday ?? 1;
    const diff = target - now.getDay();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff);
    const weeks = Math.ceil(span / 7) + 1;
    for (let k = -2; k <= weeks; k++) {
      out.push(startOfDay(new Date(base.getFullYear(), base.getMonth(), base.getDate() + k * 7)));
    }
  } else if (cycle.type === 'monthly') {
    const months = Math.ceil(span / 30) + 1;
    for (let k = -1; k <= months; k++) {
      const first = new Date(now.getFullYear(), now.getMonth() + k, 1);
      const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
      const day = Math.min(cycle.day || 1, lastDay);
      out.push(startOfDay(new Date(first.getFullYear(), first.getMonth(), day)));
    }
  } else if (cycle.type === 'yearly') {
    const years = Math.ceil(span / 365) + 1;
    for (let k = -1; k <= years; k++) {
      const year = now.getFullYear() + k;
      const month = cycle.month || 1; // 1-based
      const lastDay = new Date(year, month, 0).getDate();
      const day = Math.min(cycle.day || 1, lastDay);
      out.push(startOfDay(new Date(year, month - 1, day)));
    }
  }
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

/**
 * 当前处于「提前窗口」内的到期日；不在窗口内返回 null。
 * 窗口 = [到期日 00:00 - leadDays 天, 到期日 23:59:59.999]；过期后等下一个周期。
 */
export function activeOccurrence(cycle: RecurringCycle, leadDays: number, nowTs: number): number | null {
  const now = new Date(nowTs);
  const candidates = candidateOccurrences(cycle, now, leadDays);
  for (const occStart of candidates) {
    const winStart = occStart - leadDays * DAY_MS;
    const winEnd = occStart + DAY_MS - 1;
    if (nowTs >= winStart && nowTs <= winEnd) return occStart;
  }
  return null;
}

// ==================== 本轮完成状态（应用 SQLite） ====================

let doneTableReady = false;
function ensureDoneTable(): void {
  if (doneTableReady) return;
  db.run(`CREATE TABLE IF NOT EXISTS recurring_todo_done (
    key TEXT NOT NULL,
    occurrence TEXT NOT NULL,
    text TEXT,
    done_at TEXT,
    PRIMARY KEY (key, occurrence)
  )`);
  doneTableReady = true;
}

function loadDoneSet(): Set<string> {
  const set = new Set<string>();
  try {
    ensureDoneTable();
    const rows = db.q<any>('SELECT key, occurrence FROM recurring_todo_done');
    for (const r of rows) set.add(`${r.key}|${r.occurrence}`);
  } catch { /* 状态表不可用时按未完成处理 */ }
  return set;
}

export function markOccurrenceDone(item: { key?: string; occurrence?: string; text?: string; projectId?: number; project_id?: number; file?: string }): { ok: boolean; error?: string } {
  try {
    const key = String(item.key || '') || todoKey(Number(item.projectId ?? item.project_id) || 0, String(item.file || RECURRING_FILE), String(item.text || ''));
    const occurrence = String(item.occurrence || '');
    if (!key || !occurrence) return { ok: false, error: '缺少循环待办标识或到期日' };
    ensureDoneTable();
    db.run(
      `INSERT INTO recurring_todo_done (key, occurrence, text, done_at)
       VALUES (?, ?, ?, datetime('now', '+8 hours'))
       ON CONFLICT(key, occurrence) DO UPDATE SET text = excluded.text, done_at = excluded.done_at`,
      key, occurrence, String(item.text || ''),
    );
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

export function restoreOccurrence(key: string, occurrence: string): { ok: boolean; error?: string } {
  try {
    if (!key || !occurrence) return { ok: false, error: '缺少循环待办标识或到期日' };
    ensureDoneTable();
    db.run('DELETE FROM recurring_todo_done WHERE key = ? AND occurrence = ?', key, occurrence);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 确保默认笔记库有「循环待办.md」模板文件（首次启动时创建，已有则不覆盖） */
export function ensureRecurringFile(): { created: boolean; file?: string } {
  try {
    const projects = db.project.list() as any[];
    const proj = db.project.getDefault() || projects.find((p) => p.type !== 'code' && p.dir);
    if (!proj?.dir || !fs.existsSync(proj.dir)) return { created: false };
    const full = path.join(proj.dir, RECURRING_FILE);
    if (fs.existsSync(full)) return { created: false };
    fs.writeFileSync(full, RECURRING_TEMPLATE, 'utf-8');
    logger.info('[RecurringTodo] 已创建循环待办文件：%s', full);
    return { created: true, file: full };
  } catch (e: any) {
    logger.warn('[RecurringTodo] 创建循环待办文件失败: %s', e?.message || e);
    return { created: false };
  }
}

// ==================== 今天页视图 ====================

export interface RecurringView {
  todayTodos: TodayTodo[];
  hiddenTodos: HiddenTodo[];
}

/** 扫描各笔记库根目录的「循环待办.md」，返回当前窗口内应展示的循环待办（已完成/忽略/稍后进 hidden） */
export function buildRecurringView(opts: { now?: number } = {}): RecurringView {
  const nowTs = opts.now ?? Date.now();
  const overlay = loadOverlay();
  const doneSet = loadDoneSet();
  const todayTodos: TodayTodo[] = [];
  const hiddenTodos: HiddenTodo[] = [];
  const seen = new Set<string>();

  let projects: any[] = [];
  try { projects = db.project.list() as any[]; } catch { projects = []; }

  for (const proj of projects) {
    if (proj.type === 'code' || !proj.dir) continue;
    const full = path.join(proj.dir, RECURRING_FILE);
    let content = '';
    let st: fs.Stats;
    try {
      st = fs.statSync(full);
      if (!st.isFile()) continue;
      content = fs.readFileSync(full, 'utf-8');
    } catch { continue; }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const parsed = parseRecurringLine(lines[i]);
      if (!parsed) continue;
      const occStart = activeOccurrence(parsed.cycle, parsed.leadDays, nowTs);
      if (occStart === null) continue; // 不在提前窗口内 / 已过期，等下一个周期
      const occurrence = dateKey(occStart);
      const key = todoKey(Number(proj.id) || 0, RECURRING_FILE, parsed.text);
      const unique = `${key}|${occurrence}`;
      if (seen.has(unique)) continue;
      seen.add(unique);

      const label = cycleLabel(parsed.cycle);
      const base: TodayTodo = {
        project_id: Number(proj.id) || 0,
        project: String(proj.name || ''),
        file: RECURRING_FILE,
        line: i + 1,
        text: parsed.text,
        mtime: st.mtimeMs,
        section: '',
        key,
        source: 'recurring',
        recurring: true,
        recurrence: label,
        schedule: `${label} · 提前${parsed.leadDays}天`,
        occurrence,
      };
      const ov = overlay.get(key);
      if (ov?.state === 'ignored') {
        hiddenTodos.push({ ...base, state: 'ignored', snooze_until: null });
        continue;
      }
      if (ov?.state === 'snoozed' && (ov.snooze_until || 0) > nowTs) {
        hiddenTodos.push({ ...base, state: 'snoozed', snooze_until: ov.snooze_until });
        continue;
      }
      if (doneSet.has(`${key}|${occurrence}`)) {
        hiddenTodos.push({ ...base, state: 'done', occurrence });
        continue;
      }
      todayTodos.push(base);
    }
  }

  todayTodos.sort((a, b) => String(a.occurrence || '').localeCompare(String(b.occurrence || '')) || a.line - b.line);
  return { todayTodos, hiddenTodos };
}
