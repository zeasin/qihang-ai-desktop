/**
 * 昨日简报：雷达 AI 简报（替代今天页原规则「引擎简报」）。
 * 内容四块：昨日 AI 工具动态（只取昨日时间窗内的消息，不用会话累计摘要）+ 昨日笔记库动态（日期命名的当日文档摘录，
 * 长期维护文档只记「有改动」不喂正文）+ 今日待办（实时）。
 * 笔记库内容由笔记库子助手读原文摘录提炼，不进会话分片；子助手失败时原文摘录直接降级给主汇总。
 * 策略：按「昨日日期」缓存（内存 + 重启后从落盘文件恢复）；当天首次生成后落盘笔记库
 * 「qihang-work/简报/<昨日日期>-<设备名>.md」并推送飞书一次（按设备分文件：两台设备各自生成的同日
 * 简报内容天然不同，分文件落盘互不覆盖，跨设备同步时不冲突）；
 * 本机还没生成过 + 笔记库同步来了其他设备同日简报时直接复用他机文件（不重复调 AI，界面标注来源设备）；
 * AI 动态素材 = 本机会话 + 他机同步来的会话摘要（笔记库「会话/」影子轮次与「AI对话/」沉淀轮次）。
 * 手动刷新重新生成并覆盖落盘文件（不重推，防刷屏）。昨日无任何 AI 会话与文档更新时不调 AI。
 * 所有时间取本机本地时间（禁止 UTC 转换）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as appConfig from '../services/app-config';
import * as db from '../services/database';
import * as feishu from '../services/feishu';
import * as pageData from '../services/page-data';
import { q } from '../services/database';
import { agentRadar } from '../services/agent-radar';
import { flushRoundClosures } from './radar-digest';
import { distillProjectMemories, radarFollowups } from './radar-project-memory';
import { generateWithPi } from '../services/ai-generate';
import { pickTodayTodos, renderTodoCandidates, type PickedTodo, type TodoContextDoc } from './todo-picker';
import { BRIEFS_DIR, getDefaultNoteRoot, isManagedAgent } from './note-layout';
import { collectSiteSide, type SiteSide } from './qihang-site-digest';
import { listInboxMessages, readInboxJsonl, type InboxMessage } from '../services/inbox-store';
import { fetchEmailsInRange } from '../services/email-imap';
import { redactSensitive, SENSITIVE_DOC_RE } from '../services/sensitive-text';
import { listChatDigestNotes } from '../services/chat-digest';
import logger from '../services/logger';

const SHARD_THRESHOLD = 20;    // 昨日会话超过该数量后分片（文档走笔记库子助手，不计入分片）
const SHARD_SIZE = 10;
const MAX_PARALLEL = 3;
const NOTE_PER_FILE_CHARS = 1800;   // 用户笔记摘录单篇上限
const NOTE_TOTAL_CHARS = 16_000;    // 用户笔记摘录总预算（篇数极多时按篇均摊，下限 200）
const NOTE_SUMMARY_CHARS = 4000;    // 笔记库子助手输出并入主汇总的上限
const PER_MSG_CHARS = 200;     // 会话首条用户消息截断
const BRIEF_TIMEOUT_MS = 120_000;
const SAVE_DIR = BRIEFS_DIR;

/** 设备名（文件名清洗版）：简报按「日期-设备」分文件，多设备各自生成不冲突 */
function deviceTag(): string {
  try {
    return String(os.hostname() || '本机')
      .replace(/[\\/:*?"<>|\r\n\t\s]/g, '-')
      .replace(/^[.\-]+|[.\-]+$/g, '')
      .slice(0, 30) || '本机';
  } catch { return '本机'; }
}

let cacheDate = '';
let cacheBrief = '';
let cacheGeneratedAt = '';
let cacheDevice = '';
let cacheFromOtherDevice = false;
let pushedDate = '';
let inflight: Promise<any> | null = null;
let inflightDate = '';
let cacheEmpty = false;
let lastJobDate = '';
let lastJobResult: any = null;
let preambleRunning = false;
let preambleDate = '';
export interface BriefEvent { type: 'started' | 'done' | 'error'; date: string; result?: any; ts: number; }
const briefListeners = new Set<(evt: BriefEvent) => void>();
/** 主进程订阅简报后台任务事件（用于推送给渲染层，避免页面等长请求） */
export function onBriefEvent(cb: (evt: BriefEvent) => void): () => void {
  briefListeners.add(cb);
  return () => { briefListeners.delete(cb); };
}
function emitBrief(evt: BriefEvent): void {
  for (const cb of Array.from(briefListeners)) {
    try { cb(evt); } catch { /* 单个监听器异常不影响生成 */ }
  }
}

/** 本地日期键 YYYY-MM-DD（本机时区，不用 toISOString） */
function dateKey(d = new Date()): string {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function timeLabel(d = new Date()): string {
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function startOfDayTs(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
/** 昨日区间（本地时间 0 点 ~ 24 点）与日期键 */
function yesterdayRange(): { start: number; end: number; key: string } {
  const s = new Date();
  s.setDate(s.getDate() - 1);
  s.setHours(0, 0, 0, 0);
  const e = new Date(s);
  e.setDate(e.getDate() + 1);
  return { start: s.getTime(), end: e.getTime(), key: dateKey(s) };
}
function fmtTs(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 消息噪声前缀：压缩续接、斜杠命令、附件块等，不是真正的对话内容 */
const NOISE_HEAD = [
  '<local-command', '<command-name>', 'This session is being continued',
  '<user_uploaded_files>', '[Image:', 'Caveat:',
];

/** 清洗消息正文：去掉上传文件块、图片标记、空白折叠 */
function cleanMsg(text: unknown): string {
  return String(text || '')
    .replace(/<user_uploaded_files>[\s\S]*?<\/user_uploaded_files>/g, '')
    .replace(/\[Image:[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function isNoiseMsg(t: string): boolean {
  return !t || NOISE_HEAD.some((p) => t.startsWith(p));
}

/** 项目目录 → 归一化分组键 */
function projectKeyOf(dir: string): string {
  return String(dir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
/** 项目目录 → 展示名（取路径最后一段；空目录归「未归属项目」） */
function projectNameOf(dir: string): string {
  const s = String(dir || '').trim().replace(/[\\/]+$/, '');
  return s.split(/[\\/]/).filter(Boolean).pop() || '未归属项目';
}

export interface AiProjectGroup {
  project: string;
  projectDir: string;
  count: number;
  latest: number;
  lines: string[];
  docs: TodoContextDoc[];
}
export interface AiSide {
  groups: AiProjectGroup[];
  count: number;
  docs: TodoContextDoc[];
  touched: number;
}

/**
 * 昨日 AI 会话聚合（按项目分组）：只取「昨天时间窗内的消息」，不用会话累计摘要。
 * 两个坑：①radar_session.source_updated_at 来自源文件 mtime，resume/压缩等触碰会让老会话落进昨日区间；
 * ②summary 是整段会话的滚动摘要，覆盖很早以前的历史，直接喂给简报会把很久以前完成的事写成昨日动态。
 * 因此以消息 ts 是否有昨日数据判定「昨天真的动过」，内容也只取昨日新增的请求与最后一条结论。
 */
function collectAiSide(range: { start: number; end: number }): AiSide {
  // 单写者规则：简报是本机活动记录（按 日期-设备名 落盘），影子会话（他机回填）不进素材
  const result = agentRadar.sessionsByRange(range.start, range.end, null, { localOnly: true });
  const groups = new Map<string, AiProjectGroup>();
  let active = 0;
  for (const s of result.rows) {
    const tool = String(s.tool);
    const sessionId = String(s.sessionId);
    let msgs: any[] = [];
    try { msgs = agentRadar.messagesByRange(tool, sessionId, range.start, range.end) || []; } catch { msgs = []; }
    if (!msgs.length) continue; // 昨天没有实际消息 → 不算昨日动态
    const title = String(s.title || '（无标题）');
    const asks: string[] = [];
    for (const m of msgs) {
      if (String(m.role) !== 'user') continue;
      const t = cleanMsg(m.content);
      if (isNoiseMsg(t) || asks.includes(t)) continue;
      asks.push(t.slice(0, PER_MSG_CHARS));
      if (asks.length >= 4) break;
    }
    let conclusion = '';
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (String(msgs[i].role) !== 'assistant') continue;
      const t = cleanMsg(msgs[i].content);
      if (isNoiseMsg(t)) continue;
      conclusion = t.slice(0, PER_MSG_CHARS * 2);
      break;
    }
    if (!asks.length && !conclusion) continue;
    const dir = String(s.projectDir || '');
    const key = projectKeyOf(dir) || '(none)';
    let g = groups.get(key);
    if (!g) {
      g = { project: projectNameOf(dir), projectDir: dir, count: 0, latest: 0, lines: [], docs: [] };
      groups.set(key, g);
    }
    active++;
    g.count++;
    const lastTs = Number(msgs[msgs.length - 1].ts) || s.sourceUpdatedAt;
    if (lastTs > g.latest) g.latest = lastTs;
    const seg = [`- [${tool}] ${title}（昨日 ${msgs.length} 条消息，最后活动 ${fmtTs(lastTs)}）`];
    if (asks.length) seg.push(`  昨日请求：${asks.join(' / ')}`);
    if (conclusion) seg.push(`  昨日结果：${conclusion}`);
    g.lines.push(seg.join('\n'));
    // 主题索引用：只取昨日片段，判断待办是否与昨天在做的事相关（标题带上项目名）
    g.docs.push({ title: `${g.project} · ${title}`, text: [asks.join(' '), conclusion].filter(Boolean).join(' ') });
  }
  const sorted = Array.from(groups.values()).sort((a, b) =>
    (b.count - a.count) || (b.latest - a.latest) || a.project.localeCompare(b.project));
  return { groups: sorted, count: active, docs: sorted.flatMap((g) => g.docs), touched: result.total };
}

/**
 * 昨日工作台 AI 对话（prj_sessions / prj_messages，source='ui'）：与雷达外部会话同口径，
 * 只取「昨天时间窗内的消息」，按项目分组并入「昨日 AI 工具动态」。
 * 绑定了代码工作区（project_id → prj_projects.type='code'）的对话按工作目录并入对应项目分组；
 * 其余归入「未归属项目」。
 */
function collectWorkbenchSide(range: { start: number; end: number }): AiSide {
  const startStr = dateKey(new Date(range.start)) + ' 00:00:00';
  const endStr = dateKey(new Date(range.end)) + ' 00:00:00';
  // MengTide 自有对话摘要（AI对话/）：按会话 id 取顶部摘要卡，并进昨日动态（派发给 Claude Code / DSH 的任务对话不算自有对话）
  const noteBySess = new Map<string, { title: string; summary: string }>();
  try {
    for (const n of listChatDigestNotes()) {
      if (!n.sessionId || isManagedAgent(n.agent)) continue;
      // 优先取落在昨日窗口内的定稿轮次（按日快照，不混入今天的内容），没有则退回顶部摘要卡
      const inWin = (n.rounds || []).filter((r) => r.tsMs >= range.start && r.tsMs < range.end);
      const pick = inWin.length ? inWin[inWin.length - 1].summary : '';
      const summary = cleanMsg(pick || n.summary || '');
      if (summary) noteBySess.set(n.sessionId, { title: n.title || '', summary });
    }
  } catch { /* 摘要笔记读取失败不影响简报 */ }
  let rows: any[] = [];
  try {
    rows = q<any>(`SELECT s.session_id AS sid, s.title AS title, p.name AS pname, p.dir AS pdir, p.type AS ptype,
        m.role AS role, m.content AS content, m.created_at AS createdAt
      FROM prj_messages m
      JOIN prj_sessions s ON s.session_id = m.session_id
      LEFT JOIN prj_projects p ON p.id = s.project_id
      WHERE IFNULL(s.source, 'ui') = 'ui' AND s.session_id NOT LIKE 'mcpchat_%'
        AND LOWER(IFNULL(s.active_agent, 'pi')) NOT IN ('claude', 'dsh', 'opencode')
        AND m.role IN ('user', 'assistant') AND TRIM(m.content) <> ''
        AND m.created_at >= ? AND m.created_at < ?
      ORDER BY m.created_at ASC LIMIT 800`, startStr, endStr) || [];
  } catch { rows = []; }
  const sessions = new Map<string, { title: string; pname: string; pdir: string; ptype: string; msgs: Array<{ role: string; content: string; ts: number }> }>();
  for (const r of rows) {
    const ts = new Date(String(r.createdAt || '').replace(' ', 'T')).getTime();
    if (!(ts >= range.start && ts < range.end)) continue;
    const sid = String(r.sid || '');
    if (!sid) continue;
    let item = sessions.get(sid);
    if (!item) {
      item = { title: String(r.title || '未命名对话'), pname: String(r.pname || ''), pdir: String(r.pdir || ''), ptype: String(r.ptype || ''), msgs: [] };
      sessions.set(sid, item);
    }
    item.msgs.push({ role: String(r.role || ''), content: String(r.content || ''), ts });
  }
  const groups = new Map<string, AiProjectGroup>();
  let active = 0;
  for (const [sid, sitem] of sessions) {
    const msgs = sitem.msgs;
    if (!msgs.length) continue;
    const asks: string[] = [];
    for (const m of msgs) {
      if (m.role !== 'user') continue;
      const t = cleanMsg(m.content);
      if (isNoiseMsg(t) || asks.includes(t)) continue;
      asks.push(t.slice(0, PER_MSG_CHARS));
      if (asks.length >= 4) break;
    }
    let conclusion = '';
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role !== 'assistant') continue;
      const t = cleanMsg(msgs[i].content);
      if (isNoiseMsg(t)) continue;
      conclusion = t.slice(0, PER_MSG_CHARS * 2);
      break;
    }
    if (!asks.length && !conclusion) continue;
    const isCodeWs = sitem.ptype === 'code' && !!sitem.pdir;
    const dir = isCodeWs ? sitem.pdir : '';
    const project = dir ? projectNameOf(dir) : '未归属项目';
    const key = dir ? projectKeyOf(dir) : '(none)';
    let g = groups.get(key);
    if (!g) {
      g = { project, projectDir: dir, count: 0, latest: 0, lines: [], docs: [] };
      groups.set(key, g);
    }
    active++;
    g.count++;
    const lastTs = Number(msgs[msgs.length - 1].ts) || 0;
    if (lastTs > g.latest) g.latest = lastTs;
    const seg = [`- [MengTide] ${sitem.title}（昨日 ${msgs.length} 条消息，最后活动 ${fmtTs(lastTs)}）`];
    if (asks.length) seg.push(`  昨日请求：${asks.join(' / ')}`);
    if (conclusion) seg.push(`  昨日结果：${conclusion}`);
    const digest = noteBySess.get(sid)?.summary || '';
    if (digest) seg.push(`  对话摘要：${digest.slice(0, PER_MSG_CHARS * 2)}`);
    g.lines.push(seg.join('\n'));
    g.docs.push({ title: `${g.project} · ${sitem.title}`, text: [asks.join(' '), conclusion, digest].filter(Boolean).join(' ') });
  }
  const sorted = Array.from(groups.values()).sort((a, b) =>
    (b.count - a.count) || (b.latest - a.latest) || a.project.localeCompare(b.project));
  return { groups: sorted, count: active, docs: sorted.flatMap((g) => g.docs), touched: sessions.size };
}

/**
 * 他机同步来的 AI 动态（笔记库是跨设备同步单元，摘要随笔记库同步）：
 *  ① 笔记库「会话/」回填的影子会话（origin='file'）昨日定稿轮次；
 *  ② 笔记库「AI对话/」工作台对话沉淀笔记中昨日轮次（排除本机 SQLite 已有会话，避免与工作台对话重复）。
 * 本机雷达只采本机采集的会话（collectAiSide localOnly），这里把他机同步的摘要补进简报，
 * 解决「A 电脑昨天干活、B 电脑打开首页昨日简报为空」的问题。
 */
function collectSyncedAiSide(range: { start: number; end: number }): AiSide {
  const groups = new Map<string, AiProjectGroup>();
  let active = 0;
  const pushLine = (projectDir: string, segs: string[], docText: string, title: string, lastTs: number) => {
    const key = projectDir ? projectKeyOf(projectDir) : '(none)';
    let g = groups.get(key);
    if (!g) {
      g = { project: projectDir ? projectNameOf(projectDir) : '未归属项目', projectDir, count: 0, latest: 0, lines: [], docs: [] };
      groups.set(key, g);
    }
    active++;
    g.count++;
    if (lastTs > g.latest) g.latest = lastTs;
    g.lines.push(segs.join('\n'));
    g.docs.push({ title: `${g.project} · ${title}`, text: docText });
  };

  // ① 影子会话（会话/ 笔记回填）：昨日定稿轮次；无轮次时用摘要时间落在昨日的顶部摘要兜底
  try {
    const bySess = new Map<string, { projectDir: string; tool: string; title: string; rounds: Array<{ summary: string; ts: number }> }>();
    for (const r of agentRadar.syncedRoundsByRange(range.start, range.end) || []) {
      const k = `${r.tool}/${r.sessionId}`;
      let it = bySess.get(k);
      if (!it) { it = { projectDir: r.projectDir, tool: r.tool, title: r.title || '（无标题）', rounds: [] }; bySess.set(k, it); }
      it.rounds.push({ summary: r.summary, ts: r.closedAt });
    }
    for (const s of agentRadar.syncedSessionsBySummaryRange(range.start, range.end) || []) {
      const k = `${s.tool}/${s.sessionId}`;
      if (bySess.has(k)) continue;
      const text = cleanMsg(s.summary);
      if (!text) continue;
      bySess.set(k, { projectDir: s.projectDir, tool: s.tool, title: s.title || '（无标题）', rounds: [{ summary: text, ts: s.summaryAt }] });
    }
    for (const it of bySess.values()) {
      const rounds = it.rounds.map((r) => ({ ts: r.ts, text: cleanMsg(r.summary) })).filter((r) => r.text);
      if (!rounds.length) continue;
      const lastTs = Math.max(...rounds.map((r) => r.ts));
      const briefText = rounds.map((r) => r.text).join(' / ').slice(0, PER_MSG_CHARS * 4);
      pushLine(it.projectDir, [
        `- [${it.tool}·同步] ${it.title}（同步自其他电脑 · 昨日 ${rounds.length} 轮定稿，最后 ${fmtTs(lastTs)}）`,
        `  昨日内容：${briefText}`,
      ], briefText.slice(0, 1200), it.title, lastTs);
    }
  } catch (e: any) {
    logger.warn('[RadarBrief] 读取同步会话轮次失败: %s', e?.message || e);
  }

  // ② 工作台 AI 对话沉淀笔记（AI对话/）：排除本机 prj_sessions 里已有的会话
  try {
    const localIds = new Set<string>();
    try {
      for (const r of q<any>('SELECT session_id FROM prj_sessions') || []) localIds.add(String(r.session_id || ''));
    } catch { /* 读取失败按无本机会话处理 */ }
    for (const note of listChatDigestNotes()) {
      if (note.sessionId && localIds.has(note.sessionId)) continue;
      if (isManagedAgent(note.agent)) continue;
      const rounds = (note.rounds || [])
        .filter((r) => r.tsMs >= range.start && r.tsMs < range.end)
        .map((r) => ({ ts: r.tsMs, text: cleanMsg(r.summary) }))
        .filter((r) => r.text);
      if (!rounds.length) continue;
      const lastTs = Math.max(...rounds.map((r) => r.ts));
      const title = note.title || '未命名对话';
      const briefText = rounds.map((r) => r.text).join(' / ').slice(0, PER_MSG_CHARS * 4);
      pushLine(note.projectDir, [
        `- [MengTide·同步] ${title}（同步自其他电脑 · 昨日 ${rounds.length} 轮，最后 ${fmtTs(lastTs)}）`,
        `  昨日内容：${briefText}`,
      ], briefText.slice(0, 1200), title, lastTs);
    }
  } catch (e: any) {
    logger.warn('[RadarBrief] 读取同步 AI对话 笔记失败: %s', e?.message || e);
  }

  const sorted = Array.from(groups.values()).sort((a, b) =>
    (b.count - a.count) || (b.latest - a.latest) || a.project.localeCompare(b.project));
  return { groups: sorted, count: active, docs: sorted.flatMap((g) => g.docs), touched: active };
}

/** 合并雷达外部会话与工作台 AI 对话（同项目分组合并，会话数相加） */
function mergeAiSides(...sides: AiSide[]): AiSide {
  const groups = new Map<string, AiProjectGroup>();
  for (const side of sides) {
    for (const g of side.groups) {
      const key = g.projectDir ? projectKeyOf(g.projectDir) : '(none)';
      const cur = groups.get(key);
      if (!cur) {
        groups.set(key, { ...g, lines: [...g.lines], docs: [...g.docs] });
      } else {
        cur.count += g.count;
        cur.latest = Math.max(cur.latest, g.latest);
        cur.lines.push(...g.lines);
        cur.docs.push(...g.docs);
        if (cur.project === '未归属项目' && g.project !== '未归属项目') cur.project = g.project;
      }
    }
  }
  const sorted = Array.from(groups.values()).sort((a, b) =>
    (b.count - a.count) || (b.latest - a.latest) || a.project.localeCompare(b.project));
  return {
    groups: sorted,
    count: sides.reduce((n, x) => n + x.count, 0),
    docs: sorted.flatMap((g) => g.docs),
    touched: sides.reduce((n, x) => n + x.touched, 0),
  };
}

/** 按项目分组渲染 AI 动态素材块（主汇总据此输出按项目小节的简报） */
function renderAiBlock(ai: AiSide): string {
  if (!ai.groups.length) return '（无）';
  const out: string[] = [`共 ${ai.count} 个会话，分布在 ${ai.groups.length} 个项目（按项目分组）：`];
  for (const g of ai.groups) {
    out.push('', `### 项目：${g.project}（${g.count} 个会话）`, ...g.lines);
  }
  return out.join('\n');
}

/** 文档正文摘录：只有「日期命名且日期正好是昨天」的当日文档才可信，长期维护文档正文是历史积累 */
const DATED_DOC_RE = /^(\d{4}-\d{2}-\d{2})(?:\D|$)/;

export interface NoteExcerpt { label: string; content: string; title: string; }
export interface NoteSide {
  lines: string[];
  pendingTodos: number;
  followups: number;
  /** 用户真实笔记（昨日更新，已排除 AI 生成内容）文件清单 */
  userFiles: string[];
  /** 被判定为 AI 生成而排除的笔记数 */
  aiGeneratedCount: number;
  excerpts: NoteExcerpt[];
  dayDocs: TodoContextDoc[];
}

/**
 * 判断笔记是否属于 AI 生成内容（会话摘要 / 项目档案 / 简报 / 周报 / 工单 / 记忆等）。
 * 判定顺序：路径（qihang-work/ 等 AI 工作区）→ 目录（AI每日总结）→ 文件头标记
 * （frontmatter app: qihang-work / tags AI总结 / 自动归档·蒸馏·简报标记）。
 * 用户真实笔记 = 其余笔记 → 昨日更新即纳入简报并喂正文摘录。
 */
function isAiGeneratedNote(f: any): boolean {
  const rel = String(f.rel || '').replace(/\\/g, '/');
  if (/^(?:qihang-work|qihang-ai)\//i.test(rel)) return true;
  if (/(?:^|\/)AI每日总结\//i.test(rel)) return true;
  try {
    const fd = fs.openSync(f.full, 'r');
    try {
      const buf = Buffer.alloc(2048);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, n).toString('utf-8');
      const fm = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (fm) {
        if (/^app:\s*qihang-work\s*$/m.test(fm[1])) return true;
        if (/^tags:[\s\S]*?(?:AI总结|AI生成)/m.test(fm[1])) return true;
      }
      if (/智能体雷达自动(?:归档|蒸馏)|由 AI 汇总生成|本文件是工单正本/.test(head)) return true;
    } finally { fs.closeSync(fd); }
  } catch { /* 读取失败按用户笔记处理 */ }
  return false;
}

/** 昨日笔记库动态：只取用户真实笔记（排除 AI 生成的摘要/档案/简报/周报/工单等），昨日更新即提炼正文 */
async function collectNoteSide(range: { start: number; end: number }, digest: any, dk: string): Promise<NoteSide> {
  const lines: string[] = [];
  let pendingTodos = 0;
  let followups = 0;
  try {
    const d: any = digest;
    pendingTodos = (d?.todos || []).filter((t: any) => !t.done).length;
    followups = (d?.followups || []).filter((f: any) => !f.done).length;
    if (followups) lines.push(`- 跟进事项 ${followups} 条`);
  } catch { /* 笔记库未配置时跳过 */ }
  const files = await pageData.getRecentFiles(null, range) || [];
  const docDate = (f: any) => (String(f.rel || '').split('/').pop() || '').match(DATED_DOC_RE)?.[1] || '';
  const userRaw = files.filter((f: any) => !isAiGeneratedNote(f));
  const aiGeneratedCount = files.length - userRaw.length;
  const userFiles = userRaw.map((f: any) => {
    const segs = String(f.rel || '').split('/');
    const base = (segs.pop() || '').replace(/\.md$/i, '');
    const parent = segs[segs.length - 1] || '';
    const title = parent ? `${base}（${parent}）` : base;
    return { f, rel: String(f.rel || ''), projectName: String(f.projectName || ''), mtime: Number(f.mtime) || 0, title, dated: docDate(f) === dk };
  });
  const userFileLabels = userFiles.map((u) =>
    `${u.rel}（${u.projectName}，${fmtTs(u.mtime)}${u.dated ? '' : '，非昨日日期命名/长期维护文档：仅表示昨日有更新，内容可能是历史积累'}）`);
  const allotment = Math.min(NOTE_PER_FILE_CHARS, Math.max(200, Math.floor(NOTE_TOTAL_CHARS / Math.max(userFiles.length, 1))));
  const excerpts: NoteExcerpt[] = [];
  for (const u of userFiles) {
    const content = readDocExcerpt(u.f.full, allotment, u.rel);
    if (!content) continue;
    excerpts.push({
      label: `${u.rel}（${u.projectName}${u.dated ? '' : '，长期维护文档'}）`,
      content,
      title: u.title,
    });
  }
  // 主题索引：文件标题 + 摘录正文（用于判断待办是否与昨天更新的笔记相关）
  const dayDocs: TodoContextDoc[] = excerpts.map((x) => ({ title: x.title, text: x.content.slice(0, 800) }));
  return { lines, pendingTodos, followups, userFiles: userFileLabels, aiGeneratedCount, excerpts, dayDocs };
}

/** 单篇文档摘录：剥 frontmatter 后按 allotment 截断并脱敏；读取失败返回空（该篇不进子助手） */
function readDocExcerpt(full: string, allotment: number, rel = ''): string {
  try {
    const raw = fs.readFileSync(full, 'utf-8')
      .replace(/^---\r?\n[\s\S]*?\r?\n---/, '')
      .trim();
    return redactSensitive(raw, SENSITIVE_DOC_RE.test(rel)).slice(0, allotment);
  } catch {
    return '';
  }
}

// ========== 外部工作消息（飞书 Bot 入站 + JSONL 收件箱：微信/邮箱等） ==========

export interface ExternalSide { count: number; lines: string[]; bySource: Record<string, number>; }

const SOURCE_LABELS: Record<string, string> = {
  feishu: '飞书消息', wechat: '微信聊天', weixin: '微信聊天', email: '邮件', mail: '邮件',
  dingtalk: '钉钉', wecom: '企业微信', other: '其他消息',
};
function sourceLabel(s: string): string { return SOURCE_LABELS[s] || s; }
function fmtClock(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/**
 * 昨日外部工作消息：
 *  ① 本机飞书 Bot 入站消息（inbox_messages，source='feishu'，2026-12-25 起采集）；
 *  ② 飞书会话里昨日发出的问题（prj_sessions/prj_messages，兼容历史数据）；
 *  ③ JSONL 收件箱（微信 / 邮箱 / 其他连接器投递，见 inbox-store.ts）。
 * 只取昨日时间窗，按来源分组，交给主汇总提炼工作相关事项。
 */
async function collectExternalSide(range: { start: number; end: number }, dk: string): Promise<ExternalSide> {
  const msgs: InboxMessage[] = [];
  try { msgs.push(...listInboxMessages('feishu', range.start, range.end, 150)); } catch { /* 表未就绪 */ }
  try {
    const startStr = dk + ' 00:00:00';
    const endStr = dateKey(new Date(range.end)) + ' 00:00:00';
    const rows = q<any>(`SELECT m.content, m.created_at AS createdAt, s.chat_id AS chatId
      FROM prj_messages m JOIN prj_sessions s ON s.session_id = m.session_id
      WHERE s.source = 'feishu' AND m.role = 'user' AND m.created_at >= ? AND m.created_at < ?
      ORDER BY m.created_at ASC LIMIT 100`, startStr, endStr) || [];
    for (const r of rows) {
      const t = cleanMsg(r.content);
      if (!t) continue;
      const ts = new Date(String(r.createdAt || '').replace(' ', 'T')).getTime();
      if (!(ts >= range.start && ts < range.end)) continue;
      if (msgs.some((m) => m.source === 'feishu' && m.text.trim() === t)) continue;
      msgs.push({ source: 'feishu', channelId: String(r.chatId || ''), senderName: '我', text: t, ts });
    }
  } catch { /* 表不存在或查询失败：跳过历史飞书消息 */ }
  // ④ 飞书工作群历史消息（可选：config.briefFeishuChatIds，未配置时回落 feishuChatId；
  //    需要飞书应用开通 im:message 历史消息读取权限，未开通时 listChatMessages 返回空）
  try {
    const configured = String(appConfig.getConfig('briefFeishuChatIds') || '')
      .split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
    const ownerChat = String(appConfig.getConfig('feishuChatId') || '').trim();
    const chatIds = configured.length ? configured : (ownerChat ? [ownerChat] : []);
    if (chatIds.length && typeof (feishu as any).listChatMessages === 'function') {
      for (const chatId of chatIds) {
        const hist = await (feishu as any).listChatMessages(chatId, range.start, range.end, 80) || [];
        for (const h of hist) {
          if (!h.text) continue;
          if (msgs.some((m) => (h.messageId && m.msgId && m.msgId === h.messageId) || (m.source === 'feishu' && m.text.trim() === String(h.text).trim() && Math.abs((m.ts || 0) - (h.ts || 0)) < 5000))) continue;
          msgs.push({
            source: 'feishu', msgId: String(h.messageId || ''), channelId: String(h.chatId || chatId),
            channelType: String(h.chatType || 'group'), sender: String(h.sender || ''),
            senderName: String(h.senderName || h.sender || ''), text: String(h.text || ''), ts: Number(h.ts) || 0,
          });
        }
      }
    }
  } catch { /* Bot 未启动或无读取权限时跳过 */ }
  // ⑤ 邮箱 IMAP（config.emailImap*；未配置/停用时静默跳过，只读拉取昨日邮件摘要）
  try {
    const mail = await fetchEmailsInRange(range.start, range.end);
    if (mail.ok) {
      for (const m of mail.messages) msgs.push(m);
      if (mail.messages.length) logger.info('[RadarBrief] 邮箱 IMAP 昨日邮件 %s 封', mail.messages.length);
    } else if (mail.error && mail.error !== '未配置邮箱 IMAP' && mail.error !== '邮箱 IMAP 已停用') {
      logger.warn('[RadarBrief] 邮箱拉取失败: %s', mail.error);
    }
  } catch (e: any) {
    logger.warn('[RadarBrief] 邮箱拉取异常（忽略，继续生成简报）: %s', e?.message || e);
  }
  try { msgs.push(...readInboxJsonl(range.start, range.end, 200)); } catch { /* 收件箱目录不可读 */ }

  const seen = new Set<string>();
  const bySource: Record<string, number> = {};
  const linesBySource = new Map<string, string[]>();
  let count = 0;
  for (const m of msgs) {
    const text = cleanMsg(m.text);
    if (!text || text.length < 2) continue;
    const src = String(m.source || 'other').toLowerCase();
    const key = `${src}|${m.ts}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bySource[src] = (bySource[src] || 0) + 1;
    const who = m.senderName || m.sender || '未知';
    const chan = m.channelType === 'group' ? '群聊' : (m.channelType === 'p2p' ? '私聊' : '');
    const label = chan ? `${who}（${chan}）` : who;
    const line = `- [${fmtClock(m.ts)}][${sourceLabel(src)}] ${label}：${text.slice(0, 220)}`;
    if (!linesBySource.has(src)) linesBySource.set(src, []);
    linesBySource.get(src)!.push(line);
    count++;
    if (count >= 160) break;
  }
  const lines: string[] = [];
  if (count) {
    lines.push(`- 昨日外部消息 ${count} 条：${Object.entries(bySource).map(([s, n]) => `${sourceLabel(s)} ${n}`).join(' / ')}`);
    for (const [src, arr] of linesBySource) {
      lines.push('', `### ${sourceLabel(src)}（${arr.length} 条）`, ...arr);
    }
  }
  return { count, lines, bySource };
}

/**
 * 今日待办（实时）：笔记库待办/跟进 + 应用手动待办，过四道闸（已完结、已过时、归档、重复），
 * 再按「与昨日动态的相关度」排序，只把候选交给 AI，避免整条待办都是陈年旧账。
 */
function collectTodayTodos(digest: any, contextDocs: TodoContextDoc[], activeSince: number): { items: PickedTodo[]; dropped: number } {
  // 2026-12 起应用不保留本地待办：全部待办来自笔记库 md 复选框（digest.todos）
  const localTasks: any[] = [];
  // 时效窗口默认 14 天，可在 config.json 里用 briefTodoWindowDays 调整
  let windowDays = 0;
  try { windowDays = Number(appConfig.getConfig('briefTodoWindowDays') || 0); } catch { windowDays = 0; }
  // 雷达遗留：轮次定稿「结果与遗留」解析出的待跟进（前置闭合刚落的新定稿也在内）
  let followups: ReturnType<typeof radarFollowups> = [];
  try { followups = radarFollowups(Math.max(windowDays > 0 ? windowDays : 14, 7)); } catch { followups = []; }
  const picked = pickTodayTodos({
    digest: digest || { todos: [], followups: [], logs: [] },
    localTasks,
    contextDocs,
    radarFollowups: followups,
    activeSince,
    windowDays: windowDays > 0 ? windowDays : undefined,
  });
  const s = picked.stats;
  const dropped = s.droppedDone + s.droppedStale + s.droppedArchive + s.droppedDup;
  logger.info(
    '[RadarBrief] 今日待办筛选：扫描 %s 条未完成条目 → 保留 %s 条（剔除 已完结 %s / App生成 %s / 过时 %s / 归档 %s / 重复 %s），取前 %s 条给 AI',
    s.total, s.kept, s.droppedDone, s.droppedApp, s.droppedStale, s.droppedArchive, s.droppedDup, picked.items.length,
  );
  return { items: picked.items, dropped };
}

/**
 * 只保留最终简报正文：部分模型会把整理过程 / 草稿连同「最终简报如下：」一起输出，
 * 这里截到最后一个「最终简报如下：」标记之后，并去掉紧贴的分隔线。
 */
export function extractFinalBrief(raw: string): string {
  let text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const marker = /(?:^|\n)(?:#{1,6}\s*[^\n]{0,20}最终(?:版)?(?:昨日)?简报[^\n]*|[^\n#]{0,30}最终(?:版)?(?:昨日)?简报(?:如下)?\s*[：:]?\s*[*_]{0,2}[ \t]*)(?:\n|$)/g;
  let cut = -1;
  let m: RegExpExecArray | null;
  while ((m = marker.exec(text))) cut = m.index + m[0].length;
  if (cut >= 0) {
    text = text.slice(cut).trim();
    text = text.replace(/^(?:-{3,}|\*{3,}|_{3,})\s*\n+/, '').trim();
  }
  return text;
}

/** 落盘：默认笔记库「qihang-work/简报/YYYY-MM-DD-<设备名>.md」，路径收敛在项目目录内 */
function saveToNote(brief: string, dk: string): { ok: boolean; rel?: string; error?: string } {
  try {
    const root = getDefaultNoteRoot();
    if (!root) return { ok: false, error: '没有可用的笔记库' };
    const abs = path.resolve(root, SAVE_DIR, `${dk}-${deviceTag()}.md`);
    if (!abs.startsWith(root)) return { ok: false, error: '非法路径' };
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `# 昨日简报 · ${dk}\n\n> 由 AI 汇总生成于 ${dateKey()} ${timeLabel()}（设备：${deviceTag()}）；刷新今天页会重新生成并覆盖本文件。\n\n${brief}\n`, 'utf-8');
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    return { ok: true, rel };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 飞书推送（10 秒超时保护，进程内每 Natural 日只推一次） */
async function pushFeishu(brief: string, dk: string): Promise<{ ok: boolean; error?: string }> {
  if (pushedDate === dk) return { ok: true, skipped: true } as any;
  const url = String(appConfig.getConfig('feishuWebhookUrl') || '');
  if (!url) return { ok: false, error: 'Webhook URL 未配置' };
  feishu.setWebhook(url); // 重启后 feishu 模块内部 webhook 为空，推送前主动注入
  const plain = brief.replace(/[#*`>\-]{1,3}/g, '').replace(/\n{3,}/g, '\n\n').trim();
  const text = `📋 昨日简报 · ${dk}\n\n${plain.length > 1500 ? plain.slice(0, 1500) + '…' : plain}`;
  try {
    const r = await Promise.race([
      feishu.sendViaWebhook(url, text),
      new Promise((_, rej) => setTimeout(() => rej(new Error('推送超时')), 10_000)),
    ]) as any;
    if (r?.ok) pushedDate = dk;
    return { ok: !!r?.ok, error: r?.error };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 读一份简报落盘文件（首行 `# 标题`，引用行 `> ...生成于 <时间>...`，其后为简报正文） */
function parseBriefFile(abs: string): { brief: string; generatedAt: string } | null {
  try {
    const lines = fs.readFileSync(abs, 'utf-8').split('\n');
    let genAt = '';
    let i = 0;
    for (; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('# ')) continue;
      if (line.startsWith('>')) {
        const m = line.match(/生成于\s*([\d-]+ [\d:]+)/);
        if (m) genAt = m[1];
        continue;
      }
      if (!line.trim()) continue;
      break;
    }
    const brief = lines.slice(i).join('\n').trim();
    if (!brief) return null;
    return { brief, generatedAt: genAt };
  } catch {
    return null;
  }
}

/**
 * 从落盘文件恢复缓存（App 重启后内存缓存清空，避免重复调 AI）。
 * 优先读本设备文件「<日期>-<设备名>.md」；本机没生成过时，回退读笔记库同步来的
 * 其他设备同日简报「<日期>-<其他设备名>.md」（取最近修改的一份，标记来自其他设备）；
 * 迁移/旧格式文件「<日期>.md」最后兜底。
 */
function loadBriefFromFile(dk: string): { brief: string; generatedAt: string; device: string; fromOtherDevice: boolean } | null {
  try {
    const root = getDefaultNoteRoot();
    if (!root) return null;
    const dir = path.resolve(root, SAVE_DIR);
    const own = path.resolve(dir, `${dk}-${deviceTag()}.md`);
    let abs = own.startsWith(root) && fs.existsSync(own) ? own : '';
    let device = abs ? deviceTag() : '';
    if (!abs && fs.existsSync(dir)) {
      let best: { abs: string; mtime: number; device: string } | null = null;
      let names: string[] = [];
      try { names = fs.readdirSync(dir); } catch { names = []; }
      for (const name of names) {
        const m = name.match(/^(\d{4}-\d{2}-\d{2})-(.+)\.md$/i);
        if (!m || m[1] !== dk) continue;
        const cand = path.resolve(dir, name);
        if (!cand.startsWith(root)) continue;
        let mt = 0;
        try { mt = fs.statSync(cand).mtimeMs; } catch { continue; }
        if (!best || mt > best.mtime) best = { abs: cand, mtime: mt, device: m[2] };
      }
      if (best) { abs = best.abs; device = best.device; }
    }
    if (!abs) {
      const legacy = path.resolve(dir, `${dk}.md`);
      if (legacy.startsWith(root) && fs.existsSync(legacy)) abs = legacy;
    }
    if (!abs || !fs.existsSync(abs)) return null;
    const parsed = parseBriefFile(abs);
    if (!parsed) return null;
    const fromOtherDevice = !!device && device !== deviceTag();
    return { ...parsed, device, fromOtherDevice };
  } catch {
    return null;
  }
}

/** 有界并发任务池：结果按提交顺序返回；任务自身负责兜底，不得 reject */
async function runPool<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= tasks.length) return;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

/**
 * 笔记库子助手：把昨天更新的用户真实笔记内容摘录提炼成清单，供主汇总合并。
 * 摘录由代码确定性读取（完整性由枚举保证，子助手只负责提炼）；失败时原文摘录降级给主汇总，内容不丢。
 */
async function runNoteSubAgent(dk: string, excerpts: NoteExcerpt[], runId: number, modelPattern?: string): Promise<string> {
  const source = excerpts.map((x) => `### ${x.label}\n${x.content}`).join('\n\n');
  try {
    const text = await generateWithPi({
      prompt: [
        '你是「昨日简报」笔记库子助手。昨天是 ' + dk + '，以下是笔记库中用户自己维护、昨日更新过的 ' + excerpts.length + ' 篇真实笔记摘录（已排除 AI 自动生成的会话摘要/项目档案/简报/周报/工单等；超出预算的部分被截断）。',
        '逐篇提炼：昨日更新或涉及的主题与内容，给出关键结论、决定或新增待办。保留每篇文档名；不同文档不得合并或漏掉；截断处不要推测补全；不要编造。',
        '注意：非日期命名的长期维护文档可能包含历史积累，重点说明这篇文档与什么工作有关、昨日更新了什么，不要把历史内容全部当成昨日成果。只输出精炼清单。',
        '',
        source,
      ].join('\n'),
      sessionId: `brief_${dk}_${runId}_note`,
      modelPattern,
      timeoutMs: BRIEF_TIMEOUT_MS,
      releaseAfterRun: true,
    });
    return text.trim().slice(0, NOTE_SUMMARY_CHARS);
  } catch (e: any) {
    logger.warn('[RadarBrief] 笔记库子助手提炼失败，原始摘录直接并入主汇总: %s', e?.message || e);
    return '【笔记库子助手提炼失败，以下为原始摘录，主汇总必须覆盖】\n' + source;
  }
}

async function generateBrief(
  dk: string,
  ai: AiSide,
  note: NoteSide,
  site: SiteSide,
  external: ExternalSide,
  todoItems: PickedTodo[],
  todoDropped: number,
  modelPattern?: string,
): Promise<string> {
  const runId = Date.now();
  const noteList = [...note.lines, ...note.userFiles.map((file) => `- ${file}`)];
  const noteHeading = '## 昨日笔记动态（用户真实笔记：昨日更新 ' + note.userFiles.length + ' 篇，其中 ' + note.excerpts.length + ' 篇有正文摘录；已排除 AI 生成摘要/档案/简报 ' + note.aiGeneratedCount + ' 篇；今日待办候选 ' + todoItems.length + ' 项，已剔除过时或已完成 ' + todoDropped + ' 项）';
  const aiHeading = '## 昨日 AI 工具动态（含工作台 AI 对话，按项目分别汇总：' + ai.groups.length + ' 个项目 / ' + ai.count + ' 个会话）';
  const siteHeading = '## 昨日官网数据动态（qihang-site）';
  const siteBlock = site.available ? [siteHeading, site.lines.join('\n') || '（昨日官网无数据）'].join('\n') : '';
  const externalSummary = Object.entries(external.bySource).map(([s, n]) => `${sourceLabel(s)} ${n}`).join(' / ');
  const externalBlock = external.count ? ['## 昨日外部消息动态（' + externalSummary + '）', external.lines.join('\n')].join('\n') : '';
  const requirements = [
    '## 要求',
    '1. 只依据提供的内容，不要编造；某方面没有信息就不要写；所有会话、文档、官网数据与外部消息时间均为昨天（' + dk + '），标题和正文不得出现其他日期。',
    '2. 「昨日动态」只写昨天实际发生或完成的动作。会话片段、文档摘录或官网记录里提到更早的工作（历史方案、旧决策、旧故障处理）时，一律不得当成昨日成果；无法确认属于昨天的事项不要写。非日期命名的长期维护文档仅代表昨日有更新，其历史内容不可全部当作昨日成果。',
    '3. 结构：先一段 2-3 句的总体概述，再按以下小节分点陈述（没有素材的小节省略）：',
    '   - 「### 昨日 AI 工作动态（按项目分别汇总）」：素材包含外部 AI 工具会话与工作台 AI 对话（标记为 [工作台对话]），必须按项目分别汇总，每个项目单独一行小标题「#### 项目名」，只写该项目昨日的工作；不同项目不得合并或混写；无明确项目的归入「#### 未归属项目」；工作台对话与外部工具会话讲同一件事时合并成一条。',
    '   - 「### 昨日笔记动态」：汇总用户自己维护的真实笔记（已排除 AI 生成的会话摘要/档案/简报），保留文档名与要点；长期维护文档只说明昨日更新，不要把历史积累写成昨日全部成果。',
    '   - 「### 官网数据动态」：汇总 qihang-site 的昨日新增与存量更新（线索、官网留言、跟进、工作项、服务订单、收款、对话等），保留关键数字、名称与状态；只依据提供的官网数据。',
    '   - 「### 外部消息动态」：提炼昨日飞书/微信/邮件等工作沟通中与工作相关的事项，忽略寒暄、通知与机器人指令；仅在提供了外部消息素材时输出。',
    '   - 「### 今日待办」：只能取自下面的候选清单，最多 5 条，按「现在就需要处理」的程度排序；每条一行，写成 `- 事项 —— 为什么现在做：<一句话，25 字以内>`。',
    '4. 「为什么现在做」只能依据候选清单给出的来源、时效、昨日关联，或事项原文里已有的表述；没有依据就只写事项本身，不要编造理由。候选清单为空时写「（暂无需要立即处理的待办）」。',
    '5. 语言精炼（全文 1000 字以内），按项目和小节分别陈述，突出做了什么、有什么值得注意的，不复述原始细节。',
    '6. 只输出最终简报正文：不要输出整理过程、草稿、素材复述、核对说明或「最终简报如下：」之类的引导语，不要用「」包裹小节标题。直接从总体概述开始写。',
  ].join('\n');
  const todoBlock = [
    '## 今日待办（候选清单，已剔除过时/已完成）',
    renderTodoCandidates(todoItems),
  ].join('\n');
  if (ai.count <= SHARD_THRESHOLD) {
    const noteSummary = note.excerpts.length ? await runNoteSubAgent(dk, note.excerpts, runId, modelPattern) : '';
    const ctx = [
      aiHeading,
      renderAiBlock(ai),
      '',
      noteHeading,
      noteSummary || noteList.join('\n') || '（无）',
      '',
      ...(siteBlock ? [siteBlock, ''] : []),
      ...(externalBlock ? [externalBlock, ''] : []),
      todoBlock,
    ].join('\n');
    const prompt = [
      '你是「昨日简报」助手。今天是 ' + dateKey() + '，昨天是 ' + dk + '。以下是从本机采集的 AI 工具会话与工作台 AI 对话（按项目分组）、用户真实笔记提炼、qihang-site 官网数据、外部工作消息，以及今日待办候选清单，请汇总成一份简洁的中文 markdown 简报。',
      '', ctx, '', requirements,
    ].join('\n');
    const raw = await generateWithPi({ prompt, sessionId: 'brief_' + dk, modelPattern, timeoutMs: BRIEF_TIMEOUT_MS, releaseAfterRun: true });
    return extractFinalBrief(raw);
  }

  // 会话分片（保留项目归属标记）+ 笔记库子助手同池竞争，并发上限 MAX_PARALLEL
  const flatLines: string[] = [];
  for (const g of ai.groups) {
    flatLines.push(`【项目：${g.project}】`);
    for (const line of g.lines) flatLines.push(line);
  }
  const shards: string[][] = [];
  for (let i = 0; i < flatLines.length; i += SHARD_SIZE) shards.push(flatLines.slice(i, i + SHARD_SIZE));
  const tasks: Array<() => Promise<string>> = shards.map((lines, index) => async () => {
    const source = lines.join('\n');
    try {
      return await generateWithPi({
        prompt: [
          '你是「昨日简报」分片提炼助手。昨天是 ' + dk + '，这是第 ' + (index + 1) + '/' + shards.length + ' 个分片。',
          '逐条提炼每项的核心动作、结果、关键决策和待办，保留工具、项目或文档名称；必须保留「项目」归属，不同项目的事项不得合并；不同事项不得合并或漏掉，不要编造。只输出本分片的精炼清单。',
          '', source,
        ].join('\n'),
        sessionId: `brief_${dk}_${runId}_shard_${index + 1}`,
        modelPattern,
        timeoutMs: BRIEF_TIMEOUT_MS,
        releaseAfterRun: true,
      });
    } catch (e: any) {
      logger.warn('[RadarBrief] 分片 %s 提炼失败，保留原文参与主汇总: %s', index + 1, e?.message || e);
      return '【本分片提炼失败，以下为原始内容，主汇总必须覆盖】\n' + source;
    }
  });
  if (note.excerpts.length) tasks.push(() => runNoteSubAgent(dk, note.excerpts, runId, modelPattern));

  const results = await runPool(tasks, MAX_PARALLEL);
  const shardResults = results.slice(0, shards.length);
  const noteSummary = note.excerpts.length ? results[shards.length] : '';
  const degraded = shardResults.filter((r) => r.startsWith('【本分片提炼失败')).length;

  const prompt = [
    '你是「昨日简报」主汇总助手。今天是 ' + dateKey() + '，昨天是 ' + dk + '。下面是覆盖昨日全部 ' + ai.count + ' 个会话（' + ai.groups.length + ' 个项目）的 ' + shards.length + ' 份分片结果，以及用户真实笔记提炼、官网数据、外部工作消息。',
    '综合全部分片：优先按项目分别归组（每个项目独立小节），同一项目内重复事项去重，不同项目、工具或文档的独立事项不得错误合并；失败分片附带的原文也必须纳入。不要只关注前几个分片。',
    '输出中不要提及分片、并行、数据来源或统计口径等过程性说明。',
    '',
    '## 项目分组参考',
    ...ai.groups.map((g) => `- ${g.project}（${g.count} 个会话）`),
    '',
    '## 分片结果',
    ...shardResults.map((text, index) => `### 分片 ${index + 1}/${shards.length}\n${text}`),
    '',
    noteHeading,
    noteSummary || noteList.join('\n') || '（无）',
    '',
    ...(siteBlock ? [siteBlock, ''] : []),
    ...(externalBlock ? [externalBlock, ''] : []),
    todoBlock,
    '', requirements,
  ].join('\n');
  logger.info('[RadarBrief] 自适应分片: %s 个项目 / %s 个会话 → %s 片 + 笔记库子助手 %s 篇摘录，最多 %s 路并行，失败降级 %s 片', ai.groups.length, ai.count, shards.length, note.excerpts.length, MAX_PARALLEL, degraded);
  const raw = await generateWithPi({ prompt, sessionId: `brief_${dk}_${runId}`, modelPattern, timeoutMs: BRIEF_TIMEOUT_MS, releaseAfterRun: true });
  return extractFinalBrief(raw);
}

/**
 * 简报使用的模型：显式指定 > 设置页「昨日简报模型」 > pi 默认模型。
 * 简报走专属简报模型，不再回落到「其他后台任务模型」。
 * 空字符串表示不指定（走 pi 默认）。
 */
function resolveBriefModel(override?: string): string | undefined {
  const explicit = String(override || '').trim();
  if (explicit) return explicit;
  const brief = String(appConfig.getConfig('briefModel') || '').trim();
  return brief || undefined;
}

/** 把「前置闭合 + 项目记忆蒸馏」挪到后台，不再阻塞简报本身（以前最坏要等 90s + 90s） */
function kickBriefPreamble(dk: string): void {
  if (preambleRunning || preambleDate === dk) return;
  preambleRunning = true;
  preambleDate = dk;
  void (async () => {
    try {
      try {
        const closed = await flushRoundClosures(90_000);
        if (closed) logger.info('[RadarBrief] 简报前置闭合 %s 个未闭合轮次', closed);
      } catch (e: any) {
        logger.warn('[RadarBrief] 前置闭合轮次失败（忽略）: %s', e?.message || e);
      }
      try {
        const distilled = await distillProjectMemories();
        if (distilled) logger.info('[RadarBrief] 简报前置蒸馏 %s 个项目档案', distilled);
      } catch (e: any) {
        logger.warn('[RadarBrief] 项目记忆蒸馏失败（忽略）: %s', e?.message || e);
      }
    } finally {
      preambleRunning = false;
    }
  })();
}

let countsDate = '';
let countsCache: any = null;
let countsInflight: Promise<any> | null = null;

/**
 * 轻量统计昨日动态数量（不调用 AI、不生成简报）：首页图标角标用。
 * total = 昨日 AI 会话 + 昨日更新笔记 + 昨日外部消息。
 */
export async function getBriefCounts(force = false): Promise<any> {
  const range = yesterdayRange();
  const dk = range.key;
  if (!force && countsDate === dk && countsCache) return countsCache;
  if (!force && countsInflight) return countsInflight;
  const task = (async () => {
    try {
      const ai = mergeAiSides(collectAiSide(range), collectWorkbenchSide(range), collectSyncedAiSide(range));
      let digest: any = null;
      try { digest = await pageData.getDigest(); } catch { digest = null; }
      const [note, external] = await Promise.all([
        collectNoteSide(range, digest, dk).catch(() => ({ userFiles: [] } as any)),
        collectExternalSide(range, dk).catch(() => ({ count: 0 } as any)),
      ]);
      const sessions = Number(ai?.count) || 0;
      const notes = Array.isArray((note as any)?.userFiles) ? (note as any).userFiles.length : 0;
      const ticketEvents = 0;
      const externalCount = Number((external as any)?.count) || 0;
      const out = {
        ok: true,
        date: dk,
        sessions,
        notes,
        tickets: ticketEvents,
        external: externalCount,
        total: sessions + notes + ticketEvents + externalCount,
        generatedAt: cacheDate === dk ? cacheGeneratedAt : '',
      };
      countsDate = dk;
      countsCache = out;
      return out;
    } catch (e: any) {
      return { ok: false, date: dk, sessions: 0, notes: 0, tickets: 0, external: 0, total: 0, error: e?.message || String(e) };
    }
  })();
  countsInflight = task;
  try { return await task; } finally { if (countsInflight === task) countsInflight = null; }
}

function cachedBriefStatus(): any {
  const running = !!(inflight && inflightDate === yesterdayRange().key);
  if (cacheBrief) {
    return {
      ok: true, brief: cacheBrief, generatedAt: cacheGeneratedAt, fromCache: true, pending: false, running,
      device: cacheDevice, fromOtherDevice: cacheFromOtherDevice,
    };
  }
  return { ok: true, empty: true, brief: '', fromCache: true, pending: false, running };
}

/**
 * 轻量状态查询（不触发 AI）：已缓存 / 后台生成中 / 上次失败结果 / 尚未开始。
 * 首页轮询它即可，不需要发会挂住几十秒的长请求。
 */
export function getBriefStatus(): any {
  const dk = yesterdayRange().key;
  if (inflight && inflightDate === dk) {
    return { ok: true, pending: true, running: true, date: dk };
  }
  if (cacheDate === dk && (cacheBrief || cacheEmpty)) return cachedBriefStatus();
  if (lastJobDate === dk && lastJobResult) {
    return { ...lastJobResult, pending: false, running: false };
  }
  const fromFile = loadBriefFromFile(dk);
  if (fromFile) {
    cacheDate = dk;
    cacheBrief = fromFile.brief;
    cacheGeneratedAt = fromFile.generatedAt;
    cacheEmpty = false;
    cacheDevice = fromFile.device;
    cacheFromOtherDevice = fromFile.fromOtherDevice;
    logger.info('[RadarBrief] 从落盘文件恢复缓存: %s', dk);
    return cachedBriefStatus();
  }
  return { ok: true, idle: true, pending: false, running: false, date: dk };
}

/**
 * 首页异步入口：立即返回。
 * - 有缓存（内存 / 落盘）直接返回缓存结果；
 * - 没缓存 / force=true 时在后台启动生成并立刻返回 { pending: true }，
 *   生成完成后通过 onBriefEvent 推送，渲染层也可用 getBriefStatus 轮询兜底。
 */
export function requestBrief(force = false, model?: string): any {
  const dk = yesterdayRange().key;
  if (inflight && inflightDate === dk) {
    return { ok: true, pending: true, running: true, started: false, date: dk };
  }
  if (!force) {
    if (cacheDate === dk && (cacheBrief || cacheEmpty)) return cachedBriefStatus();
    const fromFile = loadBriefFromFile(dk);
    if (fromFile) {
      cacheDate = dk;
      cacheBrief = fromFile.brief;
      cacheGeneratedAt = fromFile.generatedAt;
      cacheEmpty = false;
      cacheDevice = fromFile.device;
      cacheFromOtherDevice = fromFile.fromOtherDevice;
      logger.info('[RadarBrief] 从落盘文件恢复缓存: %s', dk);
      return cachedBriefStatus();
    }
  }
  void getBrief(force, model);
  return { ok: true, pending: true, running: true, started: true, date: dk };
}

/**
 * 昨日简报生成（完整等待版，移动端网关等仍可直接 await）。
 * force=true 手动刷新（重新生成并覆盖落盘，不重推）。
 * model 可选：本次生成临时指定模型（优先于设置页「昨日简报模型」；未设置时走 pi 默认模型）。
 * 缓存两级：内存 → 落盘文件恢复（重启后）→ 生成。同一天生成中并发请求复用同一任务。
 * 桌面端首页不再直接 await 本函数，而是走 requestBrief（后台生成 + 事件通知）。
 */
export async function getBrief(force = false, model?: string): Promise<any> {
  const range = yesterdayRange();
  const dk = range.key; // 缓存/落盘/推送都按「昨日」日期键
  if (!force) {
    if (cacheDate === dk && (cacheBrief || cacheEmpty)) return cachedBriefStatus();
    if (inflightDate === dk && inflight) {
      return inflight;
    }
    const fromFile = loadBriefFromFile(dk);
    if (fromFile) {
      cacheDate = dk;
      cacheBrief = fromFile.brief;
      cacheGeneratedAt = fromFile.generatedAt;
      cacheEmpty = false;
      cacheDevice = fromFile.device;
      cacheFromOtherDevice = fromFile.fromOtherDevice;
      logger.info('[RadarBrief] 从落盘文件恢复缓存: %s', dk);
      return cachedBriefStatus();
    }
  }
  const job = (async () => {
    const modelPattern = resolveBriefModel(model);
    let res: any;
    try {
      // 前置闭合 / 项目记忆蒸馏挪到后台独立跑，不让简报等它们（它们仍会照常落盘补齐）
      kickBriefPreamble(dk);
      const radarAi = collectAiSide(range);
      const wbAi = collectWorkbenchSide(range);
      const syncedAi = collectSyncedAiSide(range);
      const ai = mergeAiSides(radarAi, wbAi, syncedAi);
      logger.info('[RadarBrief] 昨日会话：mtime 命中 %s 个，实际昨日有消息 %s 个（外部 %s + 工作台对话 %s + 他机同步 %s，%s 个项目）', ai.touched, ai.count, radarAi.count, wbAi.count, syncedAi.count, ai.groups.length);
      // digest 只采集一次：待办筛选与笔记动态共用同一份口径
      let digest: any = null;
      try { digest = await pageData.getDigest(); } catch { digest = null; }
      const note = await collectNoteSide(range, digest, dk);
      const site = await collectSiteSide(dk);
      if (!site.available) logger.warn('[RadarBrief] qihang-site 官网数据未纳入: %s', site.error || '未配置');
      const external = await collectExternalSide(range, dk);
      if (external.count) logger.info('[RadarBrief] 昨日外部消息 %s 条: %s', external.count, JSON.stringify(external.bySource));
      logger.info('[RadarBrief] 昨日笔记：用户真实笔记 %s 篇（摘录 %s 篇），排除 AI 生成 %s 篇', note.userFiles.length, note.excerpts.length, note.aiGeneratedCount);
      const todos = collectTodayTodos(digest, [...ai.docs, ...note.dayDocs], range.start);
      if (!ai.count && !note.userFiles.length
        && !(site.available && (site.totalCreated || site.totalUpdated)) && !external.count) {
        res = { ok: true, empty: true, brief: '' };
      } else {
        const brief = await generateBrief(dk, ai, note, site, external, todos.items, todos.dropped, modelPattern);
        const generatedAt = dateKey() + ' ' + timeLabel();
        // 先回填内存缓存，渲染层可立刻看到结果；落盘与飞书推送随后完成
        cacheDate = dk;
        cacheBrief = brief;
        cacheGeneratedAt = generatedAt;
        cacheEmpty = false;
        cacheDevice = deviceTag();
        cacheFromOtherDevice = false;
        const saved = saveToNote(brief, dk);
        const pushed = await pushFeishu(brief, dk);
        if (saved.ok) logger.info('[RadarBrief] 落盘成功: %s（推送: %s）', saved.rel, pushed.ok ? '是' : '否(' + (pushed.error || '') + ')');
        else logger.warn('[RadarBrief] 落盘失败: ' + saved.error);
        res = { ok: true, brief, generatedAt, fromCache: false, savedRel: saved.rel || '', savedError: saved.error || '', pushed: !!pushed.ok, model: modelPattern || '', device: deviceTag(), fromOtherDevice: false };
      }
    } catch (e: any) {
      logger.warn('[RadarBrief] 生成失败（模型 %s）: %s', modelPattern || '默认', e?.message || e);
      res = { ok: false, error: e?.message || String(e), model: modelPattern || '' };
    }
    if (res?.ok) {
      cacheDate = dk;
      if (res.empty) {
        cacheBrief = '';
        cacheGeneratedAt = '';
        cacheEmpty = true;
        cacheDate = dk;
        cacheDevice = '';
        cacheFromOtherDevice = false;
      }
    }
    lastJobDate = dk;
    lastJobResult = res;
    emitBrief({ type: res?.ok ? 'done' : 'error', date: dk, result: res, ts: Date.now() });
    return res;
  })();
  inflight = job;
  inflightDate = dk;
  emitBrief({ type: 'started', date: dk, result: { model: resolveBriefModel(model) || '' }, ts: Date.now() });
  // 手动刷新会顶掉 inflight，旧任务结束时不得清掉新任务的登记
  void job.then(() => {
    if (inflight === job) { inflight = null; inflightDate = ''; }
  });
  return job;
}
