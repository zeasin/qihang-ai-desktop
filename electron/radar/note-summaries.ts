/**
 * 会话摘要读取层（笔记库正本 md 直读）—— 摘要列表 / 摘要详情 / 日期筛选与日历计数
 *
 * 口径（2026-12-18）：AI 摘要正本是笔记库 qihang-work/会话/*.md；
 * UI 查询直接读这些文件（不走 radar.db 的 radar_session 索引）；
 * radar.db 只在采集/提炼等处理流程里使用。
 * 解析规则与 note-import.parseSessionFile 保持一致：frontmatter + 轮次时间线，
 * 三个显式时间：chatTime = AI 对话时间（列表排序与日期筛选口径）、created = 摘要创建时间、
 * updated = 摘要更新时间。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SESSIONS_DIR, CHAT_DIGEST_DIR, MENG_TIDE_TOOL, isManagedAgent, resolveNoteDir } from './note-layout';
import { parseFrontmatter, parseTimeline, extractTopSummary } from './radar-note-save';
import { agentRadar } from '../services/agent-radar';
import * as db from '../services/database';

const LABEL_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})(?:\s*·\s*(.+))?$/;

/** frontmatter 值去引号（chat-digest 写入的字符串字段是 JSON.stringify 过的） */
function unquote(raw: string): string {
  const s = String(raw || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  return s;
}

/** 「YYYY-MM-DD HH:mm」（东八区）→ epoch 毫秒；解析失败返回 0 */
function labelTs(s: string): number {
  const m = String(s || '').trim().match(LABEL_RE);
  if (!m) return 0;
  const [y, mo, d] = String(m[1]).split('-').map(Number);
  const ts = Date.UTC(y, mo - 1, d, Number(m[2]) - 8, Number(m[3]), 0);
  return Number.isFinite(ts) ? ts : 0;
}

/** 摘要文本里的「会话类型」 */
function categoryOf(summary: string): string {
  const m = String(summary || '').match(/\*\*会话类型\*\*[：:]?\s*(\S+)/);
  const c = (m ? m[1] : '').replace(/\*\*/g, '').trim();
  return c.slice(0, 20);
}

/** epoch 毫秒 → 东八区自然日 YYYY-MM-DD */
function bjDate(ts: number): string {
  return new Date((Number(ts) || 0) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export interface SummaryNoteRow {
  tool: string;
  sessionId: string;
  title: string;
  /** 原标题（frontmatter.originalTitle；AI 升级标题后仍保留用户原始命名） */
  originalTitle: string;
  /** 原始问题（frontmatter.originalQuestion；无本地消息的设备靠它展示） */
  originalQuestion: string;
  /** 对话口径统计（frontmatter.dialogueTotal/Covered/userTotal；落盘时采集设备的数值） */
  dialogueTotal: number;
  dialogueCovered: number;
  userTotal: number;
  projectDir: string;
  summary: string;
  category: string;
  /** AI 对话时间（原始 AI 会话时间；列表排序/日期筛选用） */
  summaryAt: number;
  /** 摘要创建时间 */
  summaryCreatedAt: number;
  /** 摘要更新时间 */
  summaryUpdatedAt: number;
  sourceUpdatedAt: number;
  createdTs: number;
  updatedTs: number;
  messageCount: number;
  state: string;
  frozen: number;
  muted: number;
  valueScore: number;
  origin: 'file';
  file: string;
}

function isChatFm(fm: Record<string, string>): boolean {
  return unquote(String(fm.type || '')) === 'chat-session';
}

/** 解析单个外部工具会话摘要正本文件；缺 tool / 摘要正文或不是外部会话摘要返回 null */
export function parseSummaryNoteFile(abs: string): SummaryNoteRow | null {
  let raw = '';
  try { raw = fs.readFileSync(abs, 'utf-8'); } catch { return null; }
  const parsed = parseFrontmatter(raw);
  if (!parsed) return null;
  if (isChatFm(parsed.fm)) return null; // 同目录的 MengTide 自有对话摘要交给 parseChatSummaryNoteFile
  return parseSummaryParsed(abs, raw, parsed);
}

function parseSummaryParsed(abs: string, raw: string, parsed: NonNullable<ReturnType<typeof parseFrontmatter>>): SummaryNoteRow | null {
  const fm = parsed.fm;
  const tool = String(fm.tool || '').trim();
  if (!tool) return null;
  let sessionId = String(fm.id || '').trim();
  if (!sessionId) {
    const tag = path.basename(abs).replace(/\.md$/i, '').split('-').pop() || '';
    const usable = !!tag && tag !== 'nosid';
    const hit = usable ? agentRadar.findSessionByTag(tool, tag) : null;
    sessionId = hit?.sessionId || (usable ? `${tag}-file` : '');
    if (!sessionId) return null;
  }
  const body = raw.slice(parsed.bodyStart);
  const entries = parseTimeline(body);
  let summary = extractTopSummary(body);
  if (!summary && entries.length) summary = entries[entries.length - 1].text.trim();
  if (!summary) return null;

  const hasChatField = !!fm.chatTime;
  const fmCreatedTs = labelTs(fm.created || '');
  const fileUpdatedTs = labelTs(fm.updated || '');
  const bodyUpdated = body.match(/(?:会话更新|AI对话时间)：(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/)?.[1] || '';
  const chatTs = labelTs(fm.chatTime || fm.summaryTime || '')
    || labelTs(bodyUpdated)
    || (!hasChatField ? fmCreatedTs : 0)
    || fileUpdatedTs;
  const updatedTs = chatTs || fileUpdatedTs;
  const createdTs = hasChatField ? (chatTs || fileUpdatedTs) : (fmCreatedTs || chatTs);
  const summaryAt = chatTs || fileUpdatedTs;
  const summaryCreatedAt = hasChatField ? (fmCreatedTs || fileUpdatedTs || chatTs) : (fileUpdatedTs || chatTs);
  const summaryUpdatedAt = fileUpdatedTs || summaryCreatedAt || chatTs;

  return {
    tool,
    sessionId,
    title: String(fm.title || '').trim(),
    originalTitle: String(fm.originalTitle || '').trim(),
    originalQuestion: String(fm.originalQuestion || '').trim(),
    dialogueTotal: Number(fm.dialogueTotal) || 0,
    dialogueCovered: Number(fm.dialogueCovered) || 0,
    userTotal: Number(fm.userTotal) || 0,
    projectDir: String(fm.project || '').trim(),
    summary,
    category: categoryOf(summary),
    summaryAt,
    summaryCreatedAt,
    summaryUpdatedAt,
    sourceUpdatedAt: updatedTs,
    createdTs,
    updatedTs,
    messageCount: 0,
    state: 'idle',
    frozen: 0,
    muted: 0,
    valueScore: 0,
    origin: 'file',
    file: path.basename(abs),
  };
}

/** 解析单个工作台对话摘要文件（type: chat-session）；缺 id 或摘要正文返回 null。
 *  派发给 Claude Code / DSH / OpenCode 的任务对话（frontmatter.agent 或本机 prj_sessions.active_agent 为托管智能体）
 *  不算 MengTide 自有对话，直接排除（它们归各自工具采集的会话摘要）。 */
export function parseChatSummaryNoteFile(abs: string): SummaryNoteRow | null {
  let raw = '';
  try { raw = fs.readFileSync(abs, 'utf-8'); } catch { return null; }
  const parsed = parseFrontmatter(raw);
  if (!parsed) return null;
  if (!isChatFm(parsed.fm)) return null;
  return parseChatParsed(abs, raw, parsed);
}

function parseChatParsed(abs: string, raw: string, parsed: NonNullable<ReturnType<typeof parseFrontmatter>>): SummaryNoteRow | null {
  const fm = parsed.fm;
  const sessionId = unquote(fm.id || '');
  if (!sessionId) return null;
  const agent = unquote(fm.agent || '');
  if (isManagedAgent(agent)) return null;
  if (!agent) {
    try {
      const row: any = db.qOne('SELECT active_agent FROM prj_sessions WHERE session_id = ?', sessionId);
      if (row && isManagedAgent(row.active_agent)) return null;
    } catch { /* 查不到本机会话按自有对话处理（他机同步来的笔记） */ }
  }
  const body = raw.slice(parsed.bodyStart);
  const summary = extractTopSummary(body);
  if (!summary) return null;
  const fmCreatedTs = labelTs(unquote(fm.created || ''));
  const fmUpdatedTs = labelTs(unquote(fm.updated || ''));
  const chatTs = labelTs(unquote(fm.chat_time || '')) || fmUpdatedTs || fmCreatedTs;
  const summaryCreatedAt = fmCreatedTs || chatTs;
  const summaryUpdatedAt = fmUpdatedTs || chatTs;
  return {
    tool: MENG_TIDE_TOOL,
    sessionId,
    title: unquote(fm.title || '').trim(),
    originalTitle: '',
    originalQuestion: '',
    dialogueTotal: 0,
    dialogueCovered: 0,
    userTotal: 0,
    projectDir: unquote(fm.project_dir || '').trim(),
    summary,
    category: '',
    summaryAt: chatTs,
    summaryCreatedAt,
    summaryUpdatedAt,
    sourceUpdatedAt: chatTs || fmUpdatedTs,
    createdTs: summaryCreatedAt,
    updatedTs: summaryUpdatedAt,
    messageCount: 0,
    state: 'idle',
    frozen: 0,
    muted: 0,
    valueScore: 0,
    origin: 'file',
    file: path.basename(abs),
  };
}

/** 扫描统一目录 会话/ 与旧目录 AI对话/ 中的 MengTide 自有对话摘要（type: chat-session），按会话 id 去重取最近更新的一份 */
export function loadChatSummaryNotes(): SummaryNoteRow[] {
  const map = new Map<string, SummaryNoteRow>();
  const dirs = [resolveNoteDir(SESSIONS_DIR), resolveNoteDir(CHAT_DIGEST_DIR)];
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { continue; }
    for (const name of names) {
      const abs = path.join(dir, name);
      try { if (!fs.statSync(abs).isFile()) continue; } catch { continue; }
      const row = parseChatSummaryNoteFile(abs);
      if (!row) continue;
      const old = map.get(row.sessionId);
      if (!old || row.summaryUpdatedAt > old.summaryUpdatedAt) map.set(row.sessionId, row);
    }
  }
  return Array.from(map.values());
}

/** 扫描统一会话目录 会话/（外部工具会话摘要 + MengTide 自有对话摘要同目录，按 frontmatter 分派），
 *  再合并旧目录 AI对话/ 的存量自有对话摘要；按工具+会话 id 去重取最近更新的一份 */
export function loadSummaryNotes(): SummaryNoteRow[] {
  const map = new Map<string, SummaryNoteRow>();
  const dir = resolveNoteDir(SESSIONS_DIR);
  let names: string[] = [];
  if (dir && fs.existsSync(dir)) {
    try { names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { names = []; }
  }
  for (const name of names) {
    const abs = path.join(dir as string, name);
    try { if (!fs.statSync(abs).isFile()) continue; } catch { continue; }
    // 统一目录里既有外部工具会话摘要（frontmatter.tool）也有工作台自有对话摘要（frontmatter type: chat-session）：只读一次文件再分派
    let raw = '';
    try { raw = fs.readFileSync(abs, 'utf-8'); } catch { continue; }
    const parsed = parseFrontmatter(raw);
    if (!parsed) continue;
    const row = isChatFm(parsed.fm)
      ? parseChatParsed(abs, raw, parsed)
      : parseSummaryParsed(abs, raw, parsed);
    if (!row) continue;
    const key = `${row.tool}/${row.sessionId}`;
    const old = map.get(key);
    if (!old || row.summaryUpdatedAt > old.summaryUpdatedAt) map.set(key, row);
  }
  for (const row of loadChatSummaryNotes()) {
    const key = `${row.tool}/${row.sessionId}`;
    const old = map.get(key);
    if (!old || row.summaryUpdatedAt > old.summaryUpdatedAt) map.set(key, row);
  }
  return Array.from(map.values());
}

/** 摘要文件名 → 笔记库内相对路径（统一目录 会话/ 优先，兼容旧目录 AI对话/）；找不到文件返回 null */
export function summaryNoteRelPath(file: string): string | null {
  const name = path.basename(String(file || ''));
  if (!name) return null;
  for (const rel of [SESSIONS_DIR, CHAT_DIGEST_DIR]) {
    const dir = resolveNoteDir(rel);
    if (dir && fs.existsSync(path.join(dir, name))) return `${rel}/${name}`;
  }
  return null;
}

/** 笔记库摘要目录是否可用（不可用时调用方可回退 radar.db） */
export function hasSummaryNotesDir(): boolean {
  const a = resolveNoteDir(SESSIONS_DIR);
  if (a && fs.existsSync(a)) return true;
  const b = resolveNoteDir(CHAT_DIGEST_DIR);
  return !!b && fs.existsSync(b);
}

/** 摘要列表（直接读笔记库 md）：筛选 + 搜索 + 日期（AI 对话时间东八区自然日）+ 分页 */
export function summariesFromNotes(opts: { tool?: string; q?: string; category?: string; date?: string; page?: number; pageSize?: number } = {}): { total: number; rows: SummaryNoteRow[] } {
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(Math.max(Number(opts.pageSize) || 50, 1), 200);
  const tool = String(opts.tool || '').trim();
  const q = String(opts.q || '').trim().toLowerCase();
  const cat = String(opts.category || '').trim().toLowerCase();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.date || '').trim()) ? String(opts.date).trim() : '';
  let rows = loadSummaryNotes();
  if (tool) rows = rows.filter((r) => r.tool === tool);
  if (cat) rows = rows.filter((r) => r.category.toLowerCase().includes(cat));
  if (date) rows = rows.filter((r) => bjDate(r.summaryAt || r.updatedTs) === date);
  if (q) rows = rows.filter((r) => `${r.title}\n${r.originalTitle}\n${r.summary}`.toLowerCase().includes(q));
  rows.sort((a, b) => (b.summaryAt - a.summaryAt) || (b.summaryCreatedAt - a.summaryCreatedAt) || (b.updatedTs - a.updatedTs));
  const total = rows.length;
  const start = (page - 1) * pageSize;
  return { total, rows: rows.slice(start, start + pageSize) };
}

/** 摘要日历计数：按 AI 对话时间的东八区自然日聚合 */
export function summaryDateCountsFromNotes(opts: { tool?: string } = {}): { date: string; count: number }[] {
  const tool = String(opts.tool || '').trim();
  let rows = loadSummaryNotes();
  if (tool) rows = rows.filter((r) => r.tool === tool);
  const counts = new Map<string, number>();
  for (const r of rows) {
    const d = bjDate(r.summaryAt || r.updatedTs);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    counts.set(d, (counts.get(d) || 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** 按工具 + 会话 id 从笔记库找摘要正本行（详情页用） */
export function findSummaryNote(tool: string, sessionId: string): SummaryNoteRow | null {
  const t = String(tool || '').trim();
  const sid = String(sessionId || '').trim();
  if (!t || !sid) return null;
  const hit = loadSummaryNotes().find((r) => r.tool === t && r.sessionId === sid);
  return hit || null;
}
