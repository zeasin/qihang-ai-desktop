/**
 * 今天页「等你处理」的待办过滤层（笔记优先）：
 *   - 笔记里的未勾复选框 / TODO.md 条目仍是待办来源（Obsidian 里勾掉即消失）；
 *   - 但不再把全库所有未勾项原样丢到今天页：复用「完结/时效/归档/旧账/去重」闸门，
 *     只保留明确来源（TODO.md / 待办.md 始终有效；其余笔记需在窗口期内有更新）；
 *   - 应用侧叠加一层轻量状态（忽略 / 稍后），按「文件 + 归一化文本」哈希定位，行号漂移不失效；
 *     状态全部存笔记库 qihang-work/待办状态.md（不存 SQLite，也不改原笔记文件本身），跨设备同步可用。
 *     循环待办的本轮完成记录也存在同一个状态文件里。
 * 纯展示层过滤，不修改 digest 原始数据（昨日简报仍用原始 todos 做自己的挑选）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as db from './database';
import { formatLocal, parseLocal } from './time-util';
import { getDefaultNoteRoot } from '../radar/note-layout';
import logger from './logger';

export type TodoOverlayState = 'ignored' | 'snoozed';

export interface OverlayRow {
  state: TodoOverlayState;
  snooze_until: number | null;
}

export interface TodayTodo {
  project_id: number;
  project: string;
  file: string;
  line: number;
  text: string;
  mtime: number;
  section?: string;
  key: string;
  source: 'list' | 'note' | 'recurring';
  /** 循环待办的周期文案（如「每月20日」）、显示用「每月20日 · 提前3天」、本轮到期日（YYYY-MM-DD） */
  recurrence?: string;
  schedule?: string;
  occurrence?: string;
  recurring?: boolean;
  /** 行内约定解析出的到期日期 / 时间 / 提醒（普通笔记待办才有） */
  due?: string;
  dueTime?: string;
  reminder?: any;
}

export interface HiddenTodo extends TodayTodo {
  state: 'ignored' | 'snoozed' | 'done';
  snooze_until?: number | null;
}

export interface TodayView {
  todayTodos: TodayTodo[];
  hiddenTodos: HiddenTodo[];
  filteredTodos: number;
}

export const DEFAULT_WINDOW_DAYS = 14;

// 完结标记：正文自己承认已经做完（勾没勾都算），出现在待办里就是噪音
const DONE_MARK_RE = /(✅|✔️|☑)|已(?:经|全部)?(?:完成|处理|上线|交付|结清|勾销|解决|修复|申报|关闭|归档|实现|做完|办妥|办完|建好|搭好|落地|发布)|(?:可|可以|待)勾销|搞定|办妥/;
// 归档/存档目录：历史沉淀，不该出现在待办
const ARCHIVE_RE = /归档|存档|archive/i;
// 日期命名的文件：内容日期取文件名里的日期，而不是文件 mtime
const DATE_FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.md$/;
// 标题里写死的月份：整块内容按那个月算龄期
const MONTH_RE = /(20\d{2})?\s*[-/年]?\s*(\d{1,2})\s*月/;
// 人工维护的待办清单：不受时效闸限制
const LIST_FILE_RE = /^(TODO\.md|待办\.md)$/i;

/** 待办状态文件（笔记库内，跨设备同步）：记录忽略/稍后与循环待办本轮完成 */
export const TODO_STATE_FILE = 'qihang-work/待办状态.md';
export const RECURRING_TODO_FILE = '循环待办.md';

/** 归一化文本：去空白标点、转小写，用于去重/旧账判定 */
function dedupeKey(text: string): string {
  return String(text || '').toLowerCase().replace(/[\s，。、；：,.;:!?！？"'“”‘’()（）\-—_/\\|]+/g, '');
}

/**
 * 稳定主键：文件 + 归一化文本（行号漂移不影响；不含项目 id，跨设备/换库也能对上）
 * 保留 projectId 形参兼容旧调用方，但不参与哈希。
 */
export function todoKey(_projectId: number | string, file: string, text: string): string {
  const raw = `${String(file || '').replace(/\\/g, '/')}|${String(text || '').replace(/\s+/g, ' ').trim().toLowerCase()}`;
  return createHash('sha1').update(raw).digest('hex');
}

function contentDate(file: string, mtime: number): number {
  const base = String(file || '').split('/').pop() || '';
  const m = base.match(DATE_FILE_RE);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
    if (!isNaN(d.getTime())) return d.getTime();
  }
  return mtime || 0;
}

function supersedeDate(file: string, mtime: number): number {
  const base = String(file || '').split('/').pop() || '';
  const m = base.match(DATE_FILE_RE);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
    if (!isNaN(d.getTime())) return d.getTime();
  }
  return mtime || 0;
}

/** 标题里的日期/月份线索 → 该月末时间戳（没有则 null） */
function sectionMonthEnd(section: string, now: number): number | null {
  const s = String(section || '');
  const nowYear = new Date(now).getFullYear();
  const monthEndOf = (year: number, month: number): number | null => {
    if (!(month >= 1 && month <= 12) || year < 2000 || year > nowYear + 1) return null;
    return new Date(year, month, 0, 23, 59, 59, 999).getTime();
  };
  const iso = s.match(/(20\d{2})\s*[-/年.]\s*(\d{1,2})/);
  if (iso) {
    const end = monthEndOf(Number(iso[1]), Number(iso[2]));
    if (end !== null) return end;
  }
  const mon = s.match(MONTH_RE);
  if (mon) {
    const end = monthEndOf(mon[1] ? Number(mon[1]) : nowYear, Number(mon[2]));
    if (end !== null) return end;
  }
  const md = s.match(/(\d{1,2})\s*[-/]\s*(\d{1,2})/);
  if (md) return monthEndOf(nowYear, Number(md[1]));
  return null;
}

function lcsLen(a: string, b: string): number {
  if (!a || !b) return 0;
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) { cur[j] = prev[j - 1] + 1; if (cur[j] > best) best = cur[j]; }
    }
    prev.splice(0, prev.length, ...cur);
  }
  return best;
}

/** 旧账判定：更近的记录里已经出现「同一件事已完成」，老文件里这条只是没回勾 */
function shadowedByDone(text: string, date: number, doneItems: Array<{ text: string; date: number }>): boolean {
  const a = dedupeKey(text);
  if (a.length < 4) return false;
  for (const d of doneItems) {
    if (d.date <= date) continue;
    const b = dedupeKey(d.text);
    if (!b) continue;
    if (b.includes(a) || a.includes(b)) return true;
    const l = lcsLen(a, b);
    if (l >= 6 && (a.length + b.length - 2 * l) <= 8) return true;
  }
  return false;
}

// ==================== 笔记库状态文件（忽略 / 稍后 / 循环本轮完成） ====================

interface StoredOverlayEntry {
  state: TodoOverlayState;
  until: string;
  file: string;
  text: string;
}
interface StoredDoneEntry {
  occurrence: string;
  file: string;
  text: string;
}
interface TodoStateData {
  overlay: StoredOverlayEntry[];
  done: StoredDoneEntry[];
}

function stateRoot(): string | null {
  return getDefaultNoteRoot();
}

function stateAbs(root: string): string {
  return path.join(root, TODO_STATE_FILE);
}

function normalizeFile(file: string): string {
  return String(file || '').replace(/\\/g, '/').trim();
}

function entryKey(file: string, text: string): string {
  return todoKey(0, normalizeFile(file), String(text || ''));
}

function parseJsonBlock(section: string): any[] {
  const m = /```json\s*([\s\S]*?)```/i.exec(section);
  if (!m) return [];
  try {
    const parsed = JSON.parse(m[1]);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function splitStateSections(content: string): { overlayPart: string; donePart: string } {
  const s = String(content || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const i1 = s.indexOf('## 忽略 / 稍后');
  const i2 = s.indexOf('## 循环待办本轮完成');
  if (i1 < 0 && i2 < 0) return { overlayPart: s, donePart: '' };
  if (i2 < 0) return { overlayPart: s.slice(i1), donePart: '' };
  if (i1 < 0) return { overlayPart: '', donePart: s.slice(i2) };
  return i1 < i2
    ? { overlayPart: s.slice(i1, i2), donePart: s.slice(i2) }
    : { overlayPart: s.slice(i1), donePart: s.slice(i2, i1) };
}

function readStateData(): TodoStateData {
  const out: TodoStateData = { overlay: [], done: [] };
  const root = stateRoot();
  if (!root) return out;
  try {
    const abs = stateAbs(root);
    if (!fs.existsSync(abs)) return out;
    const raw = fs.readFileSync(abs, 'utf-8');
    const { overlayPart, donePart } = splitStateSections(raw);
    for (const e of parseJsonBlock(overlayPart)) {
      if (!e || typeof e !== 'object') continue;
      const state = e.state === 'ignored' ? 'ignored' : e.state === 'snoozed' ? 'snoozed' : null;
      const file = normalizeFile(String(e.file || ''));
      const text = String(e.text || '').trim();
      if (!state || !file || !text) continue;
      out.overlay.push({ state, until: String(e.until || ''), file, text });
    }
    for (const e of parseJsonBlock(donePart)) {
      if (!e || typeof e !== 'object') continue;
      const occurrence = String(e.occurrence || '').trim();
      const text = String(e.text || '').trim();
      if (!occurrence || !text) continue;
      out.done.push({ occurrence, file: normalizeFile(String(e.file || RECURRING_TODO_FILE)), text });
    }
  } catch (e: any) {
    logger.warn('[NoteTodo] 读待办状态文件失败: %s', e?.message || e);
  }
  return out;
}

function buildStateMarkdown(data: TodoStateData): string {
  const overlayJson = JSON.stringify(data.overlay.map((e) => ({
    state: e.state,
    ...(e.until ? { until: e.until } : {}),
    file: e.file,
    text: e.text,
  })), null, 2);
  const doneJson = JSON.stringify(data.done.map((e) => ({
    occurrence: e.occurrence,
    file: e.file,
    text: e.text,
  })), null, 2);
  return [
    '---',
    'app: qihang-work',
    'type: todo-state',
    `modified: ${JSON.stringify(formatLocal(Date.now(), true))}`,
    '---',
    '',
    '# 待办状态',
    '',
    '> 本文件由 MengTide 梦涛维护：记录待办的「忽略 / 稍后」与循环待办「本轮完成」。',
    '> 待办内容本身在各自的笔记（待办.md / 循环待办.md / 其他笔记的复选框）里，这里只是今天页的展示状态。',
    '',
    '## 忽略 / 稍后',
    '',
    '```json',
    overlayJson,
    '```',
    '',
    '## 循环待办本轮完成',
    '',
    '```json',
    doneJson,
    '```',
    '',
  ].join('\n');
}

function writeStateData(data: TodoStateData): { ok: boolean; error?: string } {
  const root = stateRoot();
  if (!root) return { ok: false, error: '还没有可用的笔记库：待办状态保存在笔记库 qihang-work/待办状态.md' };
  try {
    const abs = stateAbs(root);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buildStateMarkdown(data), 'utf-8');
    return { ok: true };
  } catch (e: any) {
    logger.warn('[NoteTodo] 写待办状态文件失败: %s', e?.message || e);
    return { ok: false, error: e?.message || String(e) };
  }
}

function sameEntryKey(e: StoredOverlayEntry, key: string): boolean {
  return entryKey(e.file, e.text) === key;
}

function sameDoneKey(e: StoredDoneEntry, key: string, occurrence: string): boolean {
  return entryKey(e.file, e.text) === key && e.occurrence === occurrence;
}

/** 读「忽略 / 稍后」覆盖层（key = 文件+文本哈希） */
export function loadOverlay(): Map<string, OverlayRow> {
  const map = new Map<string, OverlayRow>();
  const data = readStateData();
  for (const e of data.overlay) {
    map.set(entryKey(e.file, e.text), {
      state: e.state,
      snooze_until: e.state === 'snoozed' ? (parseLocal(e.until) || null) : null,
    });
  }
  return map;
}

/** 读循环待办本轮完成集合（`key|occurrence`） */
export function loadRecurringDoneSet(): Set<string> {
  const set = new Set<string>();
  for (const e of readStateData().done) {
    set.add(`${entryKey(e.file, e.text)}|${e.occurrence}`);
  }
  return set;
}

/** 稍后：默认次日 09:00 本地时间重新出现 */
export function snoozeUntilTomorrow(now = Date.now()): number {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

export function setTodoState(
  state: TodoOverlayState,
  item: { projectId?: number; project_id?: number; file?: string; line?: number; text?: string },
  snoozeUntil?: number | null,
): { ok: boolean; key?: string; error?: string } {
  try {
    const file = normalizeFile(String(item.file || ''));
    const text = String(item.text || '').trim();
    if (!file || !text) return { ok: false, error: '缺少待办来源或文本' };
    const key = entryKey(file, text);
    const until = state === 'snoozed' ? formatLocal(Number(snoozeUntil ?? snoozeUntilTomorrow()), true) : '';
    const data = readStateData();
    data.overlay = data.overlay.filter((e) => !sameEntryKey(e, key));
    data.overlay.push({ state, until, file, text });
    const out = writeStateData(data);
    return out.ok ? { ok: true, key } : { ok: false, error: out.error };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

export function restoreTodo(key: string): { ok: boolean; error?: string } {
  try {
    if (!key) return { ok: false, error: '缺少条目 key' };
    const data = readStateData();
    const next = data.overlay.filter((e) => !sameEntryKey(e, key));
    if (next.length === data.overlay.length) return { ok: true };
    return writeStateData({ ...data, overlay: next });
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 循环待办：记录本轮（到期日）已完成 */
export function markRecurringOccurrenceDone(item: { key?: string; occurrence?: string; text?: string; projectId?: number; project_id?: number; file?: string }): { ok: boolean; error?: string } {
  try {
    const file = normalizeFile(String(item.file || RECURRING_TODO_FILE));
    const text = String(item.text || '').trim();
    const occurrence = String(item.occurrence || '').trim();
    const key = String(item.key || '') || (text ? entryKey(file, text) : '');
    if (!key || !occurrence) return { ok: false, error: '缺少循环待办标识或到期日' };
    if (!text) return { ok: false, error: '缺少循环待办文本' };
    const data = readStateData();
    data.done = data.done.filter((e) => !sameDoneKey(e, key, occurrence));
    data.done.push({ occurrence, file, text });
    const out = writeStateData(data);
    return out.ok ? { ok: true } : { ok: false, error: out.error };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

export function restoreRecurringOccurrence(key: string, occurrence: string): { ok: boolean; error?: string } {
  try {
    if (!key || !occurrence) return { ok: false, error: '缺少循环待办标识或到期日' };
    const data = readStateData();
    const next = data.done.filter((e) => !sameDoneKey(e, key, occurrence));
    if (next.length === data.done.length) return { ok: true };
    return writeStateData({ ...data, done: next });
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * 一次性迁移（启动时调用，幂等）：把旧版 SQLite 的待办状态（note_todo_state / recurring_todo_done）
 * 搬进笔记库 qihang-work/待办状态.md，成功后删掉旧表（状态文件是唯一正本）。
 */
export function initTodoStateNotes(): { migrated: number; skipped?: string } {
  const root = stateRoot();
  if (!root) return { migrated: 0, skipped: '没有可用的笔记库' };
  try {
    const hasOverlay = !!db.qOne("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'note_todo_state'");
    const hasDone = !!db.qOne("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'recurring_todo_done'");
    if (!hasOverlay && !hasDone) return { migrated: 0, skipped: '没有旧待办状态' };
    db.run("CREATE TABLE IF NOT EXISTS app_migrations (id TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now','+8 hours')))");
    if (db.qOne("SELECT 1 AS ok FROM app_migrations WHERE id = 'todo_state_to_notes_v1'")) {
      try { db.run('DROP TABLE IF EXISTS note_todo_state'); } catch { /* 忽略 */ }
      try { db.run('DROP TABLE IF EXISTS recurring_todo_done'); } catch { /* 忽略 */ }
      return { migrated: 0, skipped: '已迁移过' };
    }
    const data = readStateData();
    let migrated = 0;
    if (hasOverlay) {
      for (const r of db.q<any>('SELECT key, file, text, state, snooze_until FROM note_todo_state')) {
        const file = normalizeFile(String(r.file || ''));
        const text = String(r.text || '').trim();
        if (!file || !text) continue;
        const state: TodoOverlayState = r.state === 'ignored' ? 'ignored' : 'snoozed';
        const key = entryKey(file, text);
        if (data.overlay.some((e) => sameEntryKey(e, key))) continue;
        const until = state === 'snoozed'
          ? formatLocal(Number(r.snooze_until ?? snoozeUntilTomorrow()), true)
          : '';
        data.overlay.push({ state, until, file, text });
        migrated++;
      }
    }
    if (hasDone) {
      for (const r of db.q<any>('SELECT key, occurrence, text FROM recurring_todo_done')) {
        const occurrence = String(r.occurrence || '').trim();
        const text = String(r.text || '').trim();
        if (!occurrence || !text) continue;
        const key = entryKey(RECURRING_TODO_FILE, text);
        if (data.done.some((e) => sameDoneKey(e, key, occurrence))) continue;
        data.done.push({ occurrence, file: RECURRING_TODO_FILE, text });
        migrated++;
      }
    }
    const out = writeStateData(data);
    if (!out.ok) return { migrated: 0, skipped: out.error || '写待办状态文件失败' };
    try { db.run('DROP TABLE IF EXISTS note_todo_state'); } catch { /* 忽略 */ }
    try { db.run('DROP TABLE IF EXISTS recurring_todo_done'); } catch { /* 忽略 */ }
    db.run("INSERT OR REPLACE INTO app_migrations (id) VALUES ('todo_state_to_notes_v1')");
    if (migrated) logger.info('[NoteTodo] 旧 SQLite 待办状态已迁入 %s：%d 条', TODO_STATE_FILE, migrated);
    return { migrated };
  } catch (e: any) {
    logger.warn('[NoteTodo] 旧待办状态迁移失败: %s', e?.message || e);
    return { migrated: 0, skipped: e?.message || String(e) };
  }
}

// ==================== 今天页视图 ====================

/**
 * 从原始 digest 计算今天页展示的待办：
 *   - 完结闸：正文写着 ✅/已处理/已上线/可勾销 等，直接剔除；
 *   - 归档闸：归档/存档目录剔除；
 *   - 时效闸：TODO.md / 待办.md 以外，内容日期超过窗口（默认 14 天）剔除；
 *   - 旧账闸：更近的记录里已勾掉的同一件事剔除；
 *   - 去重：同一文本只留一条（清单文件优先）；
 *   - 覆盖层：已忽略的进 hiddenTodos；稍后未到期的进 hiddenTodos，到期自动恢复展示。
 */
export function buildTodayView(
  digest: any,
  opts: { overlay?: Map<string, OverlayRow>; now?: number; windowDays?: number } = {},
): TodayView {
  const now = opts.now ?? Date.now();
  const windowDays = opts.windowDays && opts.windowDays > 0 ? opts.windowDays : DEFAULT_WINDOW_DAYS;
  const windowMs = windowDays * 86_400_000;
  const overlay = opts.overlay || loadOverlay();
  const rawTodos: any[] = Array.isArray(digest?.todos) ? digest.todos : [];
  const doneSource: any[] = digest?.doneItems?.length
    ? digest.doneItems
    : rawTodos.filter((t: any) => t.done);
  const doneItems = doneSource.map((t: any) => ({ text: String(t.text || ''), date: supersedeDate(t.file, t.mtime) }));

  const isList = (file: string) => LIST_FILE_RE.test(String(file || '').split('/').pop() || '');
  // 清单文件（TODO.md / 待办.md）排前面，其余保持原始顺序
  const ordered = rawTodos
    .filter((t: any) => !t.done)
    .map((t: any, i: number) => ({ t, i }))
    .sort((a, b) => (isList(a.t.file) ? 0 : 1) - (isList(b.t.file) ? 0 : 1) || a.i - b.i)
    .map((x) => x.t);

  const todayTodos: TodayTodo[] = [];
  const hiddenTodos: HiddenTodo[] = [];
  const seen = new Set<string>();
  let filteredTodos = 0;

  for (const t of ordered) {
    const text = String(t.text || '').trim();
    const file = String(t.file || '');
    if (!text) continue;
    if (DONE_MARK_RE.test(text)) { filteredTodos++; continue; }
    if (ARCHIVE_RE.test(file)) { filteredTodos++; continue; }
    const listFile = isList(file);
    if (!listFile) {
      let ageDate = contentDate(file, Number(t.mtime) || 0);
      const monthEnd = sectionMonthEnd(String(t.section || ''), now);
      if (monthEnd !== null && monthEnd < ageDate) ageDate = monthEnd;
      if (now - ageDate > windowMs) { filteredTodos++; continue; }
    }
    if (shadowedByDone(text, supersedeDate(file, Number(t.mtime) || 0), doneItems)) { filteredTodos++; continue; }
    const dk = dedupeKey(text);
    if (!dk || seen.has(dk)) { filteredTodos++; continue; }
    seen.add(dk);

    const key = todoKey(Number(t.project_id) || 0, file, text);
    const base: TodayTodo = {
      project_id: Number(t.project_id) || 0,
      project: String(t.project || ''),
      file,
      line: Number(t.line) || 0,
      text,
      mtime: Number(t.mtime) || 0,
      section: t.section || '',
      key,
      source: listFile ? 'list' : 'note',
      due: t.due || '',
      dueTime: t.dueTime || '',
      reminder: t.reminder || null,
    };
    const ov = overlay.get(key);
    if (ov?.state === 'ignored') {
      hiddenTodos.push({ ...base, state: 'ignored', snooze_until: null });
      continue;
    }
    if (ov?.state === 'snoozed' && (ov.snooze_until || 0) > now) {
      hiddenTodos.push({ ...base, state: 'snoozed', snooze_until: ov.snooze_until });
      continue;
    }
    todayTodos.push(base);
  }

  return { todayTodos, hiddenTodos, filteredTodos };
}
