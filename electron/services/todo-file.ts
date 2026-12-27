/**
 * 笔记库待办文件（qihang-work/待办.md，可在 config.json 用 todoFilePath 改相对路径）：
 *   - 待办唯一数据源是笔记库 Markdown 复选框（- [ ] …），应用不再保存本地待办表/待办工单；
 *   - 新建待办 = 往待办文件追加一行；完成 = 回写 [x]；删除 = 删除对应行；
 *   - 行内可带 @到期 与 @提醒 标记（见 todo-syntax.ts）；
 *   - 「转为工单」= 建一条工单并把原待办行勾掉。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as appConfig from './app-config';
import { getDefaultNoteRoot } from '../radar/note-layout';
import * as tickets from './tickets';
import { checkDigestTodo } from './note-digest';
import { parseTodoLine, formatTodoLine, type NoteTodoReminder } from './todo-syntax';
import logger from './logger';

export const DEFAULT_TODO_REL = 'qihang-work/待办.md';
export const TODO_FILE_TEMPLATE = `# 待办

> 启航AI工作台把本文件里未勾选的 \`- [ ]\` 当待办；勾选回写 \`[x]\` 即完成。
> 可选行内标记（写任意位置均可）：
> - \`@2026-12-31\` 或 \`@2026-12-31 09:00\`：到期日期 / 时间
> - \`@提醒 2026-12-31 09:00\`：一次性提醒
> - \`@每天09:00\` / \`@每周一09:00\` / \`@每月20日09:00\` / \`@每年7月31日09:00\`：周期提醒
> 行内提醒到点会发系统通知，并默认同步推送飞书。
`;

/** 待办文件相对笔记库的路径（配置 todoFilePath，默认 qihang-work/待办.md） */
export function getTodoFileRel(): string {
  let raw = '';
  try { raw = String(appConfig.getConfig('todoFilePath') || '').trim(); } catch { /* 配置不可用时用默认 */ }
  raw = (raw || DEFAULT_TODO_REL).replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+/g, '/');
  if (!raw || raw.includes('..') || !/\.md$/i.test(raw)) raw = DEFAULT_TODO_REL;
  return raw;
}

function absOf(rel: string): { root: string; abs: string } | null {
  const root = getDefaultNoteRoot();
  if (!root) return null;
  const abs = path.resolve(root, rel);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (!abs.startsWith(rootWithSep)) return null;
  return { root, abs };
}

/** 确保待办文件存在（不存在时创建带格式说明的模板） */
export function ensureTodoFile(): { ok: boolean; rel?: string; error?: string } {
  try {
    const rel = getTodoFileRel();
    const hit = absOf(rel);
    if (!hit) return { ok: false, error: '尚未配置笔记库目录' };
    fs.mkdirSync(path.dirname(hit.abs), { recursive: true });
    if (!fs.existsSync(hit.abs)) fs.writeFileSync(hit.abs, TODO_FILE_TEMPLATE, 'utf-8');
    return { ok: true, rel };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function cleanTitle(s: string): string {
  return String(s || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normLineTitle(raw: string): string {
  const body = String(raw || '').replace(/^\s*[-*+]\s+(\[[ xX]\]\s*)?/, '');
  return cleanTitle(parseTodoLine(body).text);
}

const ITEM_RE = /^\s*[-*+]\s+(\[[ xX]\]\s*)?\S/;

/** 在文件行里定位待办：先信行号，对不上再按标题全文兜底 */
function locateLine(lines: string[], line: number, text: string): number {
  const want = cleanTitle(text);
  const matchAt = (i: number) => i >= 0 && i < lines.length && ITEM_RE.test(lines[i]) && (!want || normLineTitle(lines[i]).includes(want));
  if (matchAt(line - 1)) return line - 1;
  if (!want) return -1;
  return lines.findIndex((raw) => ITEM_RE.test(raw) && normLineTitle(raw).includes(want));
}

function readLines(rel: string): { ok: true; abs: string; lines: string[] } | { ok: false; error: string } {
  const hit = absOf(rel);
  if (!hit) return { ok: false, error: '尚未配置笔记库目录' };
  if (!fs.existsSync(hit.abs)) return { ok: false, error: '笔记文件不存在：' + rel };
  try {
    return { ok: true, abs: hit.abs, lines: fs.readFileSync(hit.abs, 'utf-8').split(/\r?\n/) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

export interface NoteTodoInput {
  title: string;
  due?: string;
  dueTime?: string;
  reminder?: NoteTodoReminder | null;
}

/** 追加一条待办到待办文件（行内带 @到期 / @提醒 标记） */
export function appendNoteTodo(input: NoteTodoInput): { ok: boolean; rel?: string; error?: string; line?: string } {
  try {
    const title = String(input?.title || '').replace(/\s+/g, ' ').trim();
    if (!title) return { ok: false, error: '标题为空' };
    const ens = ensureTodoFile();
    if (!ens.ok || !ens.rel) return { ok: false, error: ens.error || '无法创建待办文件' };
    const rel = ens.rel;
    const hit = absOf(rel);
    if (!hit) return { ok: false, error: '尚未配置笔记库目录' };
    const line = formatTodoLine({
      title,
      due: String(input.due || '').trim(),
      dueTime: String(input.dueTime || '').trim(),
      reminder: input.reminder || null,
    });
    let content = fs.existsSync(hit.abs) ? fs.readFileSync(hit.abs, 'utf-8') : '';
    if (!content) content = TODO_FILE_TEMPLATE;
    if (content.split(/\r?\n/).some((l) => l.trim() === line)) return { ok: true, rel, line };
    if (!content.endsWith('\n')) content += '\n';
    fs.writeFileSync(hit.abs, content + line + '\n', 'utf-8');
    logger.info('[TodoFile] 追加待办：%s → %s', rel, line);
    return { ok: true, rel, line };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 改写已有待办行（标题 / 到期 / 提醒标记），保留原复选框勾选状态与列表缩进 */
export function updateNoteTodo(input: {
  file: string; line: number; text: string; title?: string;
  due?: string | null; dueTime?: string | null; reminder?: NoteTodoReminder | null;
}): { ok: boolean; line?: number; error?: string } {
  try {
    const rel = String(input.file || '').replace(/\\/g, '/');
    const rd = readLines(rel);
    if (!rd.ok) return { ok: false, error: rd.error };
    const idx = locateLine(rd.lines, Number(input.line) || 0, String(input.text || ''));
    if (idx < 0) return { ok: false, error: '笔记里没找到对应的待办行（可能已被修改），请重新扫描' };
    const raw = rd.lines[idx];
    const prefixM = raw.match(/^(\s*[-*+]\s*\[)( |x|X)(\]\s*)/);
    const prefix = prefixM ? prefixM[1] + prefixM[2] + prefixM[3] : (raw.match(/^(\s*[-*+]\s+)/) || ['- '])[0] + '[ ] ';
    const existing = parseTodoLine(raw.replace(/^\s*[-*+]\s+(\[[ xX]\]\s*)?/, ''));
    const title = (input.title !== undefined && input.title !== null && String(input.title).trim())
      ? String(input.title).replace(/\s+/g, ' ').trim() : existing.text;
    const due = input.due === undefined ? existing.due : String(input.due || '').trim();
    const dueTime = input.dueTime === undefined ? existing.dueTime : String(input.dueTime || '').trim();
    const reminder = input.reminder === undefined ? existing.reminder : (input.reminder || null);
    const lineWithoutCheck = formatTodoLine({ title, due, dueTime, reminder }).replace(/^-\s*\[ \]\s*/, '');
    rd.lines[idx] = prefix + lineWithoutCheck;
    fs.writeFileSync(rd.abs, rd.lines.join('\n'), 'utf-8');
    logger.info('[TodoFile] 更新待办：%s:%d', rel, idx + 1);
    return { ok: true, line: idx + 1 };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 删除待办行 */
export function removeNoteTodo(input: { file: string; line: number; text: string }): { ok: boolean; error?: string } {
  try {
    const rel = String(input.file || '').replace(/\\/g, '/');
    const rd = readLines(rel);
    if (!rd.ok) return { ok: false, error: rd.error };
    const idx = locateLine(rd.lines, Number(input.line) || 0, String(input.text || ''));
    if (idx < 0) return { ok: false, error: '笔记里没找到对应的待办行（可能已被修改），请重新扫描' };
    rd.lines.splice(idx, 1);
    fs.writeFileSync(rd.abs, rd.lines.join('\n'), 'utf-8');
    logger.info('[TodoFile] 删除待办：%s:%d', rel, idx + 1);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 待办转为工单：建一条工单（承接到期 / 提醒属性）→ 原待办行勾掉 */
export function noteTodoToTicket(input: {
  project_id?: number; file: string; line: number; text: string;
  due?: string; dueTime?: string; reminder?: NoteTodoReminder | null;
}): { ok: boolean; id?: number; error?: string } {
  try {
    const rel = String(input.file || '').replace(/\\/g, '/');
    const rd = readLines(rel);
    if (!rd.ok) return { ok: false, error: rd.error };
    const idx = locateLine(rd.lines, Number(input.line) || 0, String(input.text || ''));
    if (idx < 0) return { ok: false, error: '笔记里没找到对应的待办行（可能已被修改），请重新扫描' };
    const parsed = parseTodoLine(rd.lines[idx].replace(/^\s*[-*+]\s+(\[[ xX]\]\s*)?/, ''));
    const title = parsed.text || String(input.text || '').trim();
    if (!title) return { ok: false, error: '待办标题为空' };
    const settings = tickets.getSettings();
    const typeOptions = (Array.isArray(settings?.typeOptions) ? settings.typeOptions : []).filter((t: any) => String(t) !== '待办');
    const statusOptions = Array.isArray(settings?.statusOptions) && settings.statusOptions.length ? settings.statusOptions : ['待处理', '处理中', '已完成', '已关闭'];
    const due = input.due !== undefined ? String(input.due || '') : parsed.due;
    const dueTime = input.dueTime !== undefined ? String(input.dueTime || '') : parsed.dueTime;
    const reminder = input.reminder !== undefined ? input.reminder : parsed.reminder;
    const form: any = {
      '标题': title,
      '类型': typeOptions[0] || '需求',
      '状态': statusOptions[0] || '待处理',
      '来源': '其他',
      '承诺时间': due ? `${due} ${dueTime || '18:00'}` : '',
      '内容': `由待办转入（${rel}:${idx + 1}）`,
    };
    if (reminder) {
      form['提醒'] = true;
      form['提醒周期'] = reminder.type;
      form['提醒时间'] = reminder.time || '09:00';
      form['提醒星期'] = reminder.day_of_week || 1;
      form['提醒日期号'] = reminder.day_of_month || 1;
      form['提醒月日'] = reminder.month_day || '1-1';
      form['提醒日期'] = reminder.date || '';
      form['飞书通知'] = true;
    }
    const id = tickets.create(form, { source: 'app' });
    // 原行勾掉（保留出处可追溯）
    try { checkDigestTodo(Number(input.project_id) || 0, rel, idx + 1, parsed.text || String(input.text || ''), true); } catch { /* 回写失败不影响工单 */ }
    logger.info('[TodoFile] 待办转为工单 #%s：%s ← %s:%d', id, title, rel, idx + 1);
    return { ok: true, id };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}
