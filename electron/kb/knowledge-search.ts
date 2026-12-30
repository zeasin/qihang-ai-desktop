/**
 * 知识库 —— 速查检索 + 项目记忆档案列表（knowledge-search.ts）
 *
 * 首页速查（/query）与知识库「检索」页（/knowledge/search）的后端：
 *   - resolveQueryIntent(q, override)：把问题解析成「项目 / 时间范围 / 关键词 / 模式」（query-intent.ts），
 *     再应用筛选 chip 上的覆盖（用户在界面上改过项目 / 时间以界面为准）。
 *   - 检索核心（browseCandidates / searchCandidates）：一次查询只查一次库、只排一次序，产出候选集
 *     （会话 + 每个会话命中的消息、轮次定稿）。首页的本地结果列表（knowledgeSearch）和 AI 汇总的取材
 *     （radar-ask 的 askRadar）都从这同一份候选集里取，所以两边看到的会话 / 定稿和先后顺序一致，
 *     只是各自截断的条数不同。要调检索与排序只改这里。
 *       盘点模式（无实质关键词，如「qihang-erp-pro 最近一个月改了什么」）：项目 + 创建时间窗内的会话与定稿；
 *       检索模式（有关键词）：会话（消息级 + 标题 / 摘要级）、轮次定稿都限定在项目 + 时间范围内，按命中的关键词数排。
 *   - knowledgeSearch(q, override)：候选集 + 笔记检索 → 列表行（纯 SQLite，毫秒级，无 AI）。
 *   - listProjectMemories()：知识库「记忆」页数据源（以 MCP 记忆为主）——
 *     memories 枚举「qihang-work/项目记忆/*.md」（各 AI 工具经记忆 MCP 沉淀的长期记忆，解析分节计数）；
 *     files 枚举「qihang-work/项目/*.md」蒸馏项目档案（雷达自动生成），从文件头解析覆盖轮数与更新时间。
 *     会话摘要已并入「AI 会话」页，不在此列。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionRow, QueryScope } from '../radar/radar-db';
import { agentRadar } from '../services/agent-radar';
import { searchNotesScoped, type NoteHit } from './kb-index';
import {
  parseQueryIntent, resolveRangePreset, describeIntent,
  type KnownProject, type QueryIntent, type GramDf,
} from './query-intent';
import { MEMORY_SAVE_DIR } from '../radar/radar-project-memory';
import { MEMORY_DIR, PROCESS_DIR, MENG_TIDE_TOOL, getDefaultNoteRoot, getNoteLibrary } from '../radar/note-layout';
import { loadSummaryNotes, type SummaryNoteRow } from '../radar/note-summaries';
import { listMemoryFiles } from '../memory/memory-store';
import logger from '../services/logger';

// ========== MengTide 自有对话摘要（qihang-work/会话/ 中的 type: chat-session 文件，兼容旧目录 AI对话/）纳入速查 ==========
// 外部工具会话来自 radar.db；自有对话的 AI 摘要正本是笔记库 会话/ 下的 chat-session 笔记（已排除派发给 Claude Code / DSH 的会话）。
let chatSummaryCache: { at: number; rows: SummaryNoteRow[] } | null = null;
function chatSummaryRows(): SummaryNoteRow[] {
  if (!chatSummaryCache || Date.now() - chatSummaryCache.at > 10_000) {
    let rows: SummaryNoteRow[] = [];
    try { rows = loadSummaryNotes().filter((r) => r.tool === MENG_TIDE_TOOL); } catch { rows = []; }
    chatSummaryCache = { at: Date.now(), rows };
  }
  return chatSummaryCache.rows;
}
function normDirKey(d: string): string {
  return String(d || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
function dirNameOf(dir: string): string {
  const s = String(dir || '').trim().replace(/[\\/]+$/, '');
  return s.split(/[\\/]/).filter(Boolean).pop() || '';
}
/** 目录是否在速查的项目范围内（不限项目 = 全部；否则按归一化目录精确匹配） */
function dirInScope(dir: string, scope: QueryScope): boolean {
  const dirs = scope?.projectDirs;
  if (!dirs || !dirs.length) return true;
  const n = normDirKey(dir);
  return !!n && dirs.some((d) => normDirKey(d) === n);
}
function hasTimeWindow(scope: QueryScope): boolean {
  return !!(scope && (scope.since || scope.until));
}
function tsInWindow(ts: number, scope: QueryScope): boolean {
  const since = Number(scope?.since) || 0;
  const until = Number(scope?.until) || Number.MAX_SAFE_INTEGER;
  return ts >= since && ts < until;
}

// ========== 意图 / 范围（knowledgeSearch 与 askRadar 共用） ==========

/** 筛选 chip 的覆盖参数：用户在界面上改过项目 / 时间，以界面为准 */
export interface QueryOverride {
  /** 项目名（下拉选中的规范名）；null = 明确不限项目 */
  project?: string | null;
  /** 时间预设 id（见 RANGE_PRESETS）；'all' = 明确不限时间 */
  preset?: string;
  /** 自定义时间窗（优先于 preset） */
  since?: number;
  until?: number;
}

/** IPC 参数兜底：只认合法字段与类型，别让渲染层传来的任意对象进检索层 */
export function sanitizeQueryOverride(raw: any): QueryOverride {
  if (!raw || typeof raw !== 'object') return {};
  const o: QueryOverride = {};
  if (typeof raw.project === 'string' && raw.project.trim()) o.project = raw.project.trim();
  else if (raw.project === null) o.project = null;
  if (typeof raw.preset === 'string') o.preset = raw.preset;
  const num = (v: any): number => (typeof v === 'number' ? v : Number(v));
  if (raw.since != null && Number.isFinite(num(raw.since))) o.since = Math.max(0, num(raw.since));
  if (raw.until != null && Number.isFinite(num(raw.until))) o.until = Math.max(0, num(raw.until));
  return o;
}

/** 项目清单缓存：会话表千级行聚合约 5ms，一次速查里意图解析 / 范围展开 / 下拉数据要用三四次，10s 内复用 */
let indexCache: { at: number; idx: ReturnType<typeof agentRadar.projectIndex> } | null = null;
function projectIndex(): ReturnType<typeof agentRadar.projectIndex> {
  if (!indexCache || Date.now() - indexCache.at > 10_000) indexCache = { at: Date.now(), idx: agentRadar.projectIndex() };
  return indexCache.idx;
}

/** 已知项目：雷达项目清单（目录 basename）+ 笔记库「项目记忆 / 过程记忆」的文件名（有记忆但本机没会话的项目也认得出来） */
function knownProjects(): KnownProject[] {
  const known: KnownProject[] = projectIndex().map((p) => ({ name: p.name, sessions: p.sessions, junk: p.junk }));
  // MengTide 自有对话摘要里的项目目录（项目只在工作台对话里出现过时也能认出来）
  try {
    const byName = new Map<string, number>();
    for (const r of chatSummaryRows()) {
      const name = dirNameOf(r.projectDir);
      if (name) byName.set(name, (byName.get(name) || 0) + 1);
    }
    for (const [name, count] of byName) {
      const hit = known.find((k) => k.name.toLowerCase() === name.toLowerCase());
      if (hit) hit.sessions = Math.max(hit.sessions || 0, count);
      else known.push({ name, sessions: count });
    }
  } catch { /* 自有对话摘要不可用时不影响项目清单 */ }
  const root = (() => { try { return getDefaultNoteRoot(); } catch { return null; } })();
  if (root) {
    for (const dir of [MEMORY_DIR, PROCESS_DIR]) {
      let files: string[] = [];
      try { files = fs.readdirSync(path.resolve(root, dir)); } catch { continue; }
      for (const f of files) {
        if (!/\.md$/i.test(f)) continue;
        const name = f.replace(/\.md$/i, '');
        if (!known.some((k) => k.name.toLowerCase() === name.toLowerCase())) known.push({ name, sessions: 0 });
      }
    }
  }
  return known;
}

/** 词频语料缓存：标题 + 摘要 + 定稿约 1MB，重建十几毫秒；60s 内复用（切词数词频每次速查要查几十次） */
let corpusCache: { at: number; corpus: string } | null = null;
let dfCache = new Map<string, number>();
function gramDf(): GramDf | undefined {
  if (!corpusCache || Date.now() - corpusCache.at > 60_000) {
    const corpus = agentRadar.keywordCorpus();
    if (!corpus) return undefined;
    if (!corpusCache || corpusCache.corpus !== corpus) dfCache = new Map();
    corpusCache = { at: Date.now(), corpus };
  }
  const corpus = corpusCache.corpus;
  return (g: string): number => {
    let n = dfCache.get(g);
    if (n === undefined) {
      n = 0;
      let i = 0;
      while (n < 5000 && (i = corpus.indexOf(g, i)) >= 0) { n++; i += 1; }
      dfCache.set(g, n);
    }
    return n;
  };
}

/** 速查意图：解析问题 + 应用筛选 chip 的覆盖 */
export function resolveQueryIntent(q: string, override: QueryOverride = {}): QueryIntent {
  const intent = parseQueryIntent(String(q || ''), knownProjects(), { df: gramDf() });
  if (override.project !== undefined) {
    if (!override.project) intent.project = null;
    else {
      const hit = projectIndex().find((p) => p.name.toLowerCase() === String(override.project).toLowerCase());
      intent.project = { name: hit?.name || String(override.project), exact: true, matched: [hit?.name || String(override.project)] };
    }
  }
  if (override.since != null || override.until != null) {
    const now = Date.now();
    intent.range = { since: Number(override.since) || 0, until: Number(override.until) || now, label: '自定义时间' };
  } else if (override.preset !== undefined) {
    intent.range = override.preset === 'all' ? null : resolveRangePreset(String(override.preset));
  }
  return intent;
}

/** 意图 → 检索范围：项目名展开成该项目的全部路径（Windows / macOS 写法都算），时间窗原样 */
export function scopeOf(intent: QueryIntent): QueryScope {
  const names = new Set((intent.project?.matched || []).map((n) => n.toLowerCase()));
  const dirs = projectIndex().filter((p) => names.has(p.name.toLowerCase())).flatMap((p) => p.dirs);
  // 自有对话摘要的项目目录也纳入范围（雷达里没有会话、只在工作台对话里出现的项目同样能查到）
  try {
    for (const r of chatSummaryRows()) {
      if (!r.projectDir || !names.has(dirNameOf(r.projectDir).toLowerCase())) continue;
      if (!dirs.some((d) => normDirKey(d) === normDirKey(r.projectDir))) dirs.push(r.projectDir);
    }
  } catch { /* 忽略 */ }
  return {
    // 认出了项目但本机没有它的会话：给一个不可能命中的值，让会话 / 定稿 / 消息三路为空（笔记仍按项目名检索）
    projectDirs: intent.project ? (dirs.length ? dirs : ['\u0000no-session']) : undefined,
    since: intent.range?.since,
    until: intent.range?.until,
  };
}

// ========== 本地检索结果（列表用的数据形状） ==========

export interface KnowledgeSearchResult {
  ok: boolean;
  error?: string;
  /** 解析出的项目 / 时间 / 关键词 / 模式（筛选 chip 回显用） */
  intent: QueryIntent;
  /** 项目下拉数据（按最近活跃排序，只列像正经项目的） */
  projects: KnownProject[];
  /** 盘点模式：窗口内会话总数 / 其中有摘要的 / 轮次定稿数 */
  total: { sessions: number; withSummary: number; rounds: number };
  notes: NoteHit[];
  sessions: any[];
  rounds: any[];
}

/** 盘点模式不列的笔记：会话摘要与会话列表重复，简报 / 周报是二次汇总 */
const DERIVED_NOTE_DIRS = ['qihang-work/会话/', 'qihang-work/AI对话/', 'qihang-work/简报/', 'qihang-work/周报/'];

const sessionKey = (r: { tool: string; sessionId: string }) => `${r.tool}|${r.sessionId}`;

/** 摘要卡里的「做了什么」一行（列表副标题用）；MengTide 自有对话摘要卡用「主题 / 结论与产出」 */
export function briefOf(summary: string): string {
  const s = String(summary || '');
  const m = s.match(/\*\*做了什么\*\*[：:]\s*(.+)/)
    || s.match(/\*\*主题\*\*[：:]\s*(.+)/)
    || s.match(/\*\*结论与产出\*\*[：:]\s*(.+)/);
  return (m ? m[1] : '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** 正文截到首个关键词附近（比截开头更有信息量） */
function aroundKeywords(text: string, kws: string[], width: number): string {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  const low = flat.toLowerCase();
  let at = -1;
  for (const k of kws) { const i = low.indexOf(k.toLowerCase()); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return flat.slice(0, width);
  const start = at > Math.floor(width / 4) ? at - Math.floor(width / 4) : 0;
  return (start > 0 ? '…' : '') + flat.slice(start, start + width) + (start + width < flat.length ? '…' : '');
}

// ========== 检索核心：本地结果列表与 AI 汇总共用 ==========
// 同一次查询只查一次库、只排一次序。knowledgeSearch 把候选集整形成列表行，askRadar 整形成 prompt 材料：
// 列表里排在前面的会话 / 定稿，就是 AI 先看到的材料。下面这一段是检索与排序的唯一实现。

/** 消息级命中（正文已截到首个命中词附近，见 radar-db.searchMessagesAny） */
export interface MessageHit {
  seq: number;
  role: string;
  ts: number;
  content: string;
  /** 这条消息命中的关键词数，以及具体命中了哪些词 */
  hits: number;
  hitWords: string[];
}

/** 检索模式（有关键词）的会话候选 */
export interface SessionCandidate {
  tool: string;
  sessionId: string;
  title: string;
  projectDir: string;
  createdAt: number;
  /** 会话最近更新时间；只有消息级命中时取命中的消息里最新的一条 */
  updatedAt: number;
  state: string;
  category: string;
  valueScore: number;
  /** 命中的不同关键词数（消息 + 标题 / 摘要合计）：越多说明越贴着问题 */
  kwHits: number;
  /** 命中的消息条数（单会话最多计 MSG_PER_SESSION 条） */
  hits: number;
  /** 标题 / 摘要命中的关键词数：> 0 时摘要可以直接作答 */
  textHits: number;
  /** 排序分：命中的关键词每个 1 分，其中在标题 / 摘要里命中的再各加 2 分 */
  score: number;
  summary: string;
  /** 消息级命中，命中词数多的在前 */
  messages: MessageHit[];
}

/** 轮次定稿（检索模式 = 关键词命中的定稿；盘点模式 = 窗口内的全部定稿） */
export interface RoundCandidate {
  tool: string;
  sessionId: string;
  roundNo: number;
  title: string;
  projectDir: string;
  category: string;
  valueScore: number;
  messageCount: number;
  /** 真实对话时间（消息已裁剪 / 影子会话取不到时为 0） */
  startTs: number;
  endTs: number;
  closedAt: number;
  summary: string;
  /** 命中的关键词数（盘点模式为 0） */
  hits: number;
}

/** 盘点模式的一个会话：窗口内创建（carried = 窗口前创建但窗口内有新定稿），带窗口内的定稿 */
export interface BrowseSession extends SessionRow {
  carried: boolean;
  roundsInWindow: number;
  /** 窗口内最新的一稿（没有定稿时为 null） */
  latest: RoundCandidate | null;
}

export interface BrowseCandidates {
  total: number;
  withSummary: number;
  sessions: BrowseSession[];
  /** 窗口内的全部定稿，最新在前 */
  rounds: RoundCandidate[];
}

const MSG_CANDIDATES = 400;   // 检索模式：一次取回的消息候选上限
const MSG_PER_SESSION = 5;    // 检索模式：单会话计入的消息上限（防一个高频会话刷屏挤掉别的会话）
const TEXT_SESSIONS = 60;     // 检索模式：标题 / 摘要命中的会话最多归并多少个（底层每个词本来就查 500 个，多留一些不吃成本）
const LIST_SESSIONS = 20;     // 本地结果列表：会话上限
const LIST_ROUNDS = 10;       // 本地结果列表：定稿上限

/** 一次速查里本地检索与 AI 取材前后脚到：同一份查询 5 秒内直接复用候选集，主进程少跑一遍同步 SQL */
const candidateMemo = new Map<string, { at: number; value: unknown }>();
/** 范围的缓存键：时间取整到分钟。「最近 N 天 / 本周」这类开放范围的截止时刻是解析时的当前时刻，
 *  本地检索与 AI 取材两次调用会差几十到几百毫秒，不取整的话同一份查询对不上号。
 *  取整只影响能否命中缓存（恰好跨过整分的那一次会重新查库），不会让缓存留得更久——过期时间另算。 */
const scopeKey = (s: QueryScope): string =>
  JSON.stringify([s.projectDirs || [], s.since ? Math.floor(s.since / 60_000) : 0, s.until ? Math.floor(s.until / 60_000) : 0]);
function memoized<T>(key: string, build: () => T): T {
  const hit = candidateMemo.get(key);
  if (hit && Date.now() - hit.at < 5000) return hit.value as T;
  const value = build();
  if (candidateMemo.size > 20) candidateMemo.clear();
  candidateMemo.set(key, { at: Date.now(), value });
  return value;
}

const roundOf = (r: any): RoundCandidate => ({
  tool: r.tool, sessionId: r.sessionId, roundNo: r.round_no, title: r.title || '', projectDir: r.projectDir || '',
  category: r.category || '', valueScore: r.valueScore || 0, messageCount: r.messageCount || 0,
  startTs: Number(r.startTs) || 0, endTs: Number(r.endTs) || 0, closedAt: Number(r.closedAt) || 0, summary: r.summary || '',
  hits: 0,
});

/** MengTide 自有对话摘要 → 盘点模式的会话行（与雷达会话同形） */
function toChatBrowseSession(r: SummaryNoteRow, carried: boolean): any {
  const createdAt = r.summaryCreatedAt || r.createdTs || r.updatedTs || r.summaryAt || 0;
  const updatedAt = r.summaryAt || r.summaryUpdatedAt || r.updatedTs || createdAt;
  return {
    tool: r.tool, sessionId: r.sessionId, projectDir: r.projectDir, title: r.title,
    messageCount: r.messageCount || 0, sourceUpdatedAt: updatedAt, sourceCreatedAt: createdAt,
    capturedAt: 0, syncedAt: 0, lastSyncedSeq: 0, state: 'idle', stateChangedAt: 0,
    frozen: 0, frozenReason: '', missingSince: 0, valueScore: 0,
    summary: r.summary, summaryAt: r.summaryAt || updatedAt, category: r.category || '',
    firstUser: r.originalQuestion || '',
    carried, roundsInWindow: 0, latest: null,
  };
}

/** 盘点模式取材：项目 + 创建时间窗内的会话（外部工具 + MengTide 自有对话摘要），和窗口内的轮次定稿，一次查齐 */
export function browseCandidates(scope: QueryScope): BrowseCandidates {
  return memoized(`b|${scopeKey(scope)}`, () => {
    const rounds = agentRadar.browseRounds(scope, 800).map(roundOf);
    // browseRounds 已按时间倒序：第一次见到某个会话时那一轮就是它在窗口内最新的
    const latest = new Map<string, RoundCandidate>();
    const counts = new Map<string, number>();
    for (const r of rounds) {
      const k = sessionKey(r);
      counts.set(k, (counts.get(k) || 0) + 1);
      if (!latest.has(k)) latest.set(k, r);
    }
    const b = agentRadar.browseSessions(scope, { limit: 500 });
    const toSession = (s: SessionRow, carried: boolean): BrowseSession => {
      const k = sessionKey(s);
      return { ...s, carried, roundsInWindow: counts.get(k) || 0, latest: latest.get(k) || null };
    };
    const hasWin = hasTimeWindow(scope);
    const chatIn: BrowseSession[] = [];
    const chatCarried: BrowseSession[] = [];
    try {
      for (const r of chatSummaryRows()) {
        if (!dirInScope(r.projectDir, scope)) continue;
        const created = r.summaryCreatedAt || r.createdTs || r.updatedTs || r.summaryAt || 0;
        const active = r.summaryAt || r.summaryUpdatedAt || r.updatedTs || created;
        if (!hasWin || tsInWindow(created, scope)) chatIn.push(toChatBrowseSession(r, false));
        else if (tsInWindow(active, scope)) chatCarried.push(toChatBrowseSession(r, true));
      }
    } catch { /* 自有对话摘要不可用时只用雷达会话 */ }
    const sortByCreated = (a: BrowseSession, b2: BrowseSession) =>
      (Number(b2.sourceCreatedAt) || 0) - (Number(a.sourceCreatedAt) || 0);
    return {
      total: b.total + chatIn.length,
      withSummary: b.withSummary + chatIn.length,
      sessions: [
        ...b.rows.map((s) => toSession(s, false)),
        ...chatIn,
        ...b.carried.map((s) => toSession(s, true)),
        ...chatCarried,
      ].sort(sortByCreated),
      rounds,
    };
  });
}

/** 盘点模式的列表行：一个会话一行，副标题取窗口内最新一稿的「做了什么」 */
function browse(scope: QueryScope): Pick<KnowledgeSearchResult, 'sessions' | 'rounds' | 'total'> {
  const c = browseCandidates(scope);
  return {
    sessions: c.sessions.map((s) => ({
      tool: s.tool, sessionId: s.sessionId, title: s.title || '', projectDir: s.projectDir || '',
      createdAt: s.sourceCreatedAt || s.sourceUpdatedAt, updatedAt: s.sourceUpdatedAt,
      state: s.state, category: s.category || '', valueScore: s.valueScore || 0, messageCount: s.messageCount,
      hasSummary: !!s.summary, roundsInWindow: s.roundsInWindow, carried: s.carried,
      snippet: briefOf(s.latest?.summary || '') || briefOf(s.summary || '') || String(s.firstUser || '').slice(0, 160),
    })),
    rounds: [],
    total: { sessions: c.total, withSummary: c.withSummary, rounds: c.rounds.length },
  };
}

/**
 * 检索模式取材：会话（消息级 + 标题 / 摘要级）与轮次定稿，都限定在项目 + 时间范围内。
 * 排序（会话）：标题 / 摘要里命中的关键词算 3 分，只在消息里命中的算 1 分，总分高的在前；同分依次比命中的关键词数、
 *   命中的消息数、价值分、时间。标题 / 摘要是提炼过的主题描述，比消息里的词更能说明「这个会话就是讲这件事」，
 *   多算一些免得消息里凑齐了泛词的会话把它挤下去；但不做绝对优先，标题只蹭到一个泛词的会话仍排在消息里
 *   命中多个具体词的会话之后。同分才比消息数，且单会话最多计 MSG_PER_SESSION 条，不让一个高频会话刷屏。
 * 排序（定稿）：命中的关键词数 → 轮次时间。
 */
export function searchCandidates(keywords: string[], scope: QueryScope): { sessions: SessionCandidate[]; rounds: RoundCandidate[] } {
  const kws = [...new Set((keywords || []).map((k) => String(k || '').trim()).filter((k) => k.length >= 2))];
  if (!kws.length) return { sessions: [], rounds: [] };
  return memoized(`s|${scopeKey(scope)}|${[...kws].sort().join('\u0001')}`, () => {
    const bySess = new Map<string, SessionCandidate & { words: Set<string> }>();
    const sess = (r: any) => {
      const k = sessionKey(r);
      let c = bySess.get(k);
      if (!c) {
        c = {
          tool: r.tool, sessionId: r.sessionId, title: r.title || '', projectDir: r.projectDir || '',
          createdAt: r.createdAt || r.sourceCreatedAt || 0, updatedAt: r.sourceUpdatedAt || 0,
          state: r.state || '', category: r.category || '', valueScore: r.valueScore || 0,
          kwHits: 0, hits: 0, textHits: 0, score: 0, summary: r.summary || '', messages: [], words: new Set<string>(),
        };
        bySess.set(k, c);
      }
      return c;
    };
    // ① 消息级：命中消息按会话归并，每个会话只留命中最多的几条
    for (const m of agentRadar.searchMessagesAny(kws, { limit: MSG_CANDIDATES, scope })) {
      const c = sess(m);
      c.messages.push({ seq: m.seq, role: m.role, ts: m.ts, content: m.content, hits: m._hits || 1, hitWords: m._hitWords || [] });
      c.updatedAt = Math.max(c.updatedAt, m.ts || 0);
    }
    // ② 标题 / 摘要级：摘要本身就是提炼过的结论，命中的会话可以直接拿摘要作答
    for (const s of agentRadar.searchSessionsByText(kws, TEXT_SESSIONS, scope)) {
      const c = sess(s);
      const text = `${s.title || ''}\n${s.summary || ''}`.toLowerCase();
      for (const kw of kws) if (text.includes(kw.toLowerCase())) c.words.add(kw.toLowerCase());
      c.title = c.title || s.title || '';
      c.summary = s.summary || c.summary;
      c.category = c.category || s.category || '';
      c.valueScore = Math.max(c.valueScore, s.valueScore || 0);
      if (s.sourceUpdatedAt) c.updatedAt = Math.max(c.updatedAt, s.sourceUpdatedAt);
      c.textHits = c.words.size;
    }
    const sessions = [...bySess.values()].map(({ words, ...c }): SessionCandidate => {
      // 命中的词按全部候选消息统计（截断前），否则排在后面的消息带的新词会被漏掉
      for (const m of c.messages) for (const w of m.hitWords) words.add(w.toLowerCase());
      c.messages.sort((a, b) => b.hits - a.hits || a.ts - b.ts);
      c.messages = c.messages.slice(0, MSG_PER_SESSION);
      c.kwHits = words.size;
      c.hits = c.messages.length;
      c.score = c.kwHits + 2 * c.textHits;
      return c;
    });
    // ①.5 MengTide 自有对话摘要（AI对话/）：按标题 / 摘要命中关键词，命中即拿摘要作答
    const hasWin = hasTimeWindow(scope);
    try {
      for (const r of chatSummaryRows()) {
        if (!dirInScope(r.projectDir, scope)) continue;
        const text = `${r.title || ''}\n${r.summary || ''}`.toLowerCase();
        const words = new Set<string>();
        for (const kw of kws) if (text.includes(kw.toLowerCase())) words.add(kw.toLowerCase());
        if (!words.size) continue;
        const createdAt = r.summaryCreatedAt || r.createdTs || r.updatedTs || r.summaryAt || 0;
        const updatedAt = r.summaryUpdatedAt || r.summaryAt || r.updatedTs || createdAt;
        if (hasWin && !tsInWindow(createdAt || updatedAt, scope) && !tsInWindow(updatedAt, scope)) continue;
        sessions.push({
          tool: r.tool, sessionId: r.sessionId, title: r.title, projectDir: r.projectDir,
          createdAt: createdAt || updatedAt, updatedAt, state: 'idle', category: r.category || '', valueScore: 0,
          kwHits: words.size, hits: 0, textHits: words.size, score: words.size + 2 * words.size,
          summary: r.summary, messages: [],
        });
      }
    } catch { /* 自有对话摘要不可用时只用雷达会话 */ }
    sessions.sort((a, b) => b.score - a.score || b.kwHits - a.kwHits || b.hits - a.hits
      || b.valueScore - a.valueScore || b.updatedAt - a.updatedAt);
    // ③ 轮次定稿：每个词各查一次，合并后按命中的关键词数 → 轮次时间排
    const roundMap = new Map<string, RoundCandidate>();
    for (const kw of kws) {
      for (const r of agentRadar.searchRounds(kw, 8, scope)) {
        const k = `${r.tool}|${r.sessionId}|${r.round_no}`;
        const prev = roundMap.get(k);
        if (prev) prev.hits += 1;
        else roundMap.set(k, { ...roundOf(r), hits: 1 });
      }
    }
    const rounds = [...roundMap.values()].sort((a, b) => b.hits - a.hits || b.endTs - a.endTs || b.closedAt - a.closedAt);
    return { sessions, rounds };
  });
}

/** 检索模式的列表行：会话取前 LIST_SESSIONS 个；副标题 = 命中摘要的「做了什么」，没有摘要命中就是命中最多的那条消息 */
function search(intent: QueryIntent, scope: QueryScope): Pick<KnowledgeSearchResult, 'sessions' | 'rounds'> {
  const kws = intent.keywords;
  const { sessions, rounds } = searchCandidates(kws, scope);
  return {
    sessions: sessions.slice(0, LIST_SESSIONS).map((c) => ({
      tool: c.tool, sessionId: c.sessionId, title: c.title, projectDir: c.projectDir,
      createdAt: c.createdAt, updatedAt: c.updatedAt, state: c.state, category: c.category, valueScore: c.valueScore,
      hits: c.hits,
      snippet: c.textHits > 0 && c.summary
        ? (briefOf(c.summary) || aroundKeywords(c.summary, kws, 220))
        : (c.messages[0]?.content || ''),
    })),
    rounds: rounds.slice(0, LIST_ROUNDS).map((r) => ({
      tool: r.tool, sessionId: r.sessionId, title: r.title, projectDir: r.projectDir,
      roundNo: r.roundNo, category: r.category, hits: r.hits,
      closedAt: r.endTs || r.closedAt, snippet: aroundKeywords(r.summary, kws, 300),
    })),
  };
}

/**
 * 速查本地检索主入口（同步 SQLite，毫秒级）。
 * 「qihang-erp-pro最近一个月改了什么」→ 盘点模式：该项目近一个月创建的会话；
 * 「qihang-erp-pro 上周支付相关的会话」→ 检索模式：范围内提到「支付」的会话 / 定稿 / 笔记。
 */
export function knowledgeSearch(q: string, override: QueryOverride = {}): KnowledgeSearchResult {
  const empty: KnowledgeSearchResult = {
    ok: true, intent: parseQueryIntent('', []), projects: [], total: { sessions: 0, withSummary: 0, rounds: 0 }, notes: [], sessions: [], rounds: [],
  };
  const queryStr = String(q || '').trim();
  // 空查询：不检索，只回项目清单（速查页一进来就要渲染筛选下拉和示例问题）
  if (!queryStr) return { ...empty, intent: parseQueryIntent('', knownProjects(), { df: gramDf() }), projects: pickerProjects() };

  try {
    const intent = resolveQueryIntent(queryStr, override);
    const scope = scopeOf(intent);
    logger.info('[KnowledgeSearch] %s', describeIntent(intent));
    const noteScope = { project: intent.project?.matched, since: intent.range?.since, until: intent.range?.until, limit: 12 };
    let notes: NoteHit[] = [];
    let picked: Pick<KnowledgeSearchResult, 'sessions' | 'rounds' | 'total'>;
    if (intent.mode === 'browse') {
      notes = rankProjectNotes(
        searchNotesScoped({ scope: { ...noteScope, exclude: DERIVED_NOTE_DIRS } }),
        intent.project?.matched || [],
      );
      picked = browse(scope);
    } else {
      notes = searchNotesScoped({ keywords: intent.keywords, scope: noteScope });
      picked = { ...search(intent, scope), total: { sessions: 0, withSummary: 0, rounds: 0 } };
    }
    return {
      ok: true, intent, projects: pickerProjects(), total: picked.total,
      notes: notes.map((h) => ({ ...h, snippet: plainSnippet(h.snippet), libId: resolveLibId(h.absPath) })),
      sessions: picked.sessions, rounds: picked.rounds,
    };
  } catch (e: any) {
    logger.warn('[KnowledgeSearch] 检索失败: %s', e?.message || e);
    return { ...empty, ok: false, error: e?.message || String(e) };
  }
}

/**
 * 盘点模式的笔记排序：本项目的档案 / 记忆（文件名就是项目名）→ 提到本项目的普通笔记（工单等）→
 * 别的项目的档案 / 记忆（只是正文提到了本项目，对盘点没什么用，最多留 2 条）
 */
function rankProjectNotes(notes: NoteHit[], projects: string[]): NoteHit[] {
  if (!projects.length) return notes;
  const own = new Set(projects.map((n) => n.toLowerCase()));
  const known = new Set(projectIndex().map((p) => p.name.toLowerCase()));
  const key = (n: NoteHit) => n.title.trim().toLowerCase();
  const isOwn = (n: NoteHit) => own.has(key(n));
  const isForeign = (n: NoteHit) => !isOwn(n) && known.has(key(n));
  return [...notes.filter(isOwn), ...notes.filter((n) => !isOwn(n) && !isForeign(n)), ...notes.filter(isForeign).slice(0, 2)];
}

/** 笔记摘要去 markdown 记号（# 标题、** 加粗、> 引用、` 代码、全文索引的 『』 高亮），列表里只看纯文本 */
function plainSnippet(s: string): string {
  return String(s || '')
    .replace(/\*\*/g, '').replace(/`/g, '').replace(/[『』]/g, '')
    .replace(/(^|\s)#{1,6}\s+/g, '$1').replace(/(^|\s)>\s*/g, '$1')
    .replace(/\s+/g, ' ').trim();
}

/** 筛选 chip 的项目下拉：按最近活跃排序，只列像正经项目的（会话 ≥3、不是临时目录） */
function pickerProjects(): KnownProject[] {
  return projectIndex()
    .filter((p) => !p.junk && p.sessions >= 3)
    .slice(0, 60)
    .map((p) => ({ name: p.name, sessions: p.sessions }));
}

/** 笔记命中 → 单笔记库固定 id（统一检索点击后带 file 跳笔记视图打开） */
function resolveLibId(absPath: string): number | null {
  try {
    const lib = getNoteLibrary();
    if (lib && lib.dir && absPath.startsWith(path.resolve(lib.dir))) return Number(lib.id) || 0;
  } catch { /* 无笔记库 */ }
  return null;
}

export interface ProjectMemoryFile {
  name: string;        // 项目名（文件名去 .md）
  rel: string;         // 相对默认笔记库的路径（跳笔记打开用）
  mtimeMs: number;
  rounds: number;      // 档案头声明的覆盖轮数（解析不到为 0）
  updatedLabel: string; // 档案头声明的更新日期
}

/** MCP 项目记忆文件（qihang-work/项目记忆/，主列表） */
export interface MemoryFileInfo {
  name: string;        // 项目名（文件名去 .md）
  rel: string;         // 相对默认笔记库的路径（跳笔记打开用）
  mtimeMs: number;
  entries: number;     // 记忆条目数（## 分节数）
  latestMeta: string;  // 最新条目的「时间 [agent]」元信息
}

/** 记忆页数据源：MCP 项目长期记忆（主）+ 蒸馏项目档案（次） */
export function listProjectMemories(): {
  ok: boolean; libId: number | null; libName: string;
  files: ProjectMemoryFile[]; memories: MemoryFileInfo[]; error?: string;
} {
  let lib: { id: number; name: string; dir: string } | null = null;
  try { lib = getNoteLibrary(); } catch { /* 无笔记库 */ }
  if (!lib?.dir || !fs.existsSync(lib.dir)) return { ok: true, libId: null, libName: '', files: [], memories: [] };
  const root = path.resolve(lib.dir);
  const files: ProjectMemoryFile[] = [];
  const memories: MemoryFileInfo[] = [];

  // 主列表：MCP 项目长期记忆（qihang-work/项目记忆/<项目名>.md，一条记忆一节）——解析收口在 memory-store
  try {
    memories.push(...listMemoryFiles(MEMORY_DIR));
  } catch (e: any) {
    return { ok: false, libId: Number(lib.id), libName: lib.name, files: [], memories: [], error: e?.message || String(e) };
  }

  // 次列表：雷达蒸馏项目档案（qihang-work/项目/*.md）
  const dir = path.resolve(root, MEMORY_SAVE_DIR);
  try {
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.md')) continue;
        const abs = path.join(dir, f);
        let st: fs.Stats;
        try { st = fs.statSync(abs); } catch { continue; }
        if (!st.isFile()) continue;
        // 档案头：`> 更新：2026-12-17 · 覆盖最近 12 轮会话定稿…`（蒸馏产出格式，手工改坏就显示 0）
        let rounds = 0;
        let updatedLabel = '';
        try {
          const head = fs.readFileSync(abs, 'utf-8').slice(0, 600);
          const m = head.match(/^>\s*更新：(\d{4}-\d{2}-\d{2})(?:\s*·\s*覆盖最近\s*(\d+)\s*轮)?/m);
          if (m) { updatedLabel = m[1]; rounds = Number(m[2]) || 0; }
        } catch { /* 读失败不影响列表 */ }
        files.push({
          name: f.replace(/\.md$/i, ''),
          rel: path.relative(root, abs).replace(/\\/g, '/'),
          mtimeMs: st.mtimeMs,
          rounds,
          updatedLabel,
        });
      }
    }
  } catch (e: any) {
    return { ok: false, libId: Number(lib.id), libName: lib.name, files: [], memories: [], error: e?.message || String(e) };
  }
  memories.sort((a, b) => b.mtimeMs - a.mtimeMs);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { ok: true, libId: Number(lib.id), libName: lib.name, files, memories };
}
