/**
 * 知识库 —— 速查检索 + 项目记忆档案列表（knowledge-search.ts）
 *
 * 知识库页（/knowledge）与首页速查（/query）的后端聚合层：
 *   - resolveQueryIntent(q, override)：把问题解析成「项目 / 时间范围 / 关键词 / 模式」（query-intent.ts），
 *     再应用筛选 chip 上的覆盖（用户在界面上改过项目 / 时间以界面为准）；knowledgeSearch 与 askRadar 共用，保证两路口径一致。
 *   - knowledgeSearch(q, override)：按意图做本地检索（纯 SQLite，毫秒级，无 AI）——
 *       盘点模式（无实质关键词，如「qihang-erp-pro 最近一个月改了什么」）：项目 + 创建时间窗内的会话（按创建时间倒序）；
 *       检索模式（有关键词）：会话 / 轮次定稿 / 笔记三路都限定在项目 + 时间范围内。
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
import { MEMORY_DIR, PROCESS_DIR, getDefaultNoteRoot, getNoteLibrary } from '../radar/note-layout';
import { listMemoryFiles } from '../memory/memory-store';
import logger from '../services/logger';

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
  return {
    // 认出了项目但本机没有它的会话：给一个不可能命中的值，让会话 / 定稿 / 消息三路为空（笔记仍按项目名检索）
    projectDirs: intent.project ? (dirs.length ? dirs : ['\u0000no-session']) : undefined,
    since: intent.range?.since,
    until: intent.range?.until,
  };
}

// ========== 本地检索 ==========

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
const DERIVED_NOTE_DIRS = ['qihang-work/会话/', 'qihang-work/简报/', 'qihang-work/周报/'];

const sessionKey = (r: { tool: string; sessionId: string }) => `${r.tool}|${r.sessionId}`;

/** 摘要卡里的「做了什么」一行（列表副标题用） */
export function briefOf(summary: string): string {
  const m = String(summary || '').match(/\*\*做了什么\*\*[：:]\s*(.+)/);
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

/** 盘点模式：项目 + 创建时间窗内的会话，按创建时间倒序；轮次定稿并进会话行（副标题取窗口内最新一稿的「做了什么」） */
function browse(intent: QueryIntent, scope: QueryScope): Pick<KnowledgeSearchResult, 'sessions' | 'rounds' | 'total'> {
  const b = agentRadar.browseSessions(scope, { limit: 500 });
  const rounds = agentRadar.browseRounds(scope, 800);
  const latest = new Map<string, any>();
  const counts = new Map<string, number>();
  for (const r of rounds) {
    const k = sessionKey(r);
    counts.set(k, (counts.get(k) || 0) + 1);
    if (!latest.has(k)) latest.set(k, r);   // rounds 已按时间倒序，第一条即最新
  }
  const toRow = (s: SessionRow, carried: boolean) => {
    const k = `${s.tool}|${s.sessionId}`;
    const round = latest.get(k);
    return {
      tool: s.tool, sessionId: s.sessionId, title: s.title || '', projectDir: s.projectDir || '',
      createdAt: s.sourceCreatedAt || s.sourceUpdatedAt, updatedAt: s.sourceUpdatedAt,
      state: s.state, category: s.category || '', valueScore: s.valueScore || 0, messageCount: s.messageCount,
      hasSummary: !!s.summary, roundsInWindow: counts.get(k) || 0, carried,
      snippet: briefOf(round?.summary || '') || briefOf(s.summary || '') || String(s.firstUser || '').slice(0, 160),
    };
  };
  return {
    sessions: [...b.rows.map((s) => toRow(s, false)), ...b.carried.map((s) => toRow(s, true))],
    rounds: [],
    total: { sessions: b.total, withSummary: b.withSummary, rounds: rounds.length },
  };
}

/** 检索模式：会话（消息级 + 标题/摘要级）、轮次定稿、笔记三路都在项目 + 时间范围内 */
function search(intent: QueryIntent, scope: QueryScope): Pick<KnowledgeSearchResult, 'sessions' | 'rounds'> {
  const kws = intent.keywords;
  // 会话：消息级命中按「命中词数 → 时间」排；标题/摘要命中的会话补进来（同一会话只出一条）
  const bySess = new Map<string, any>();
  for (const m of agentRadar.searchMessagesAny(kws, { limit: 60, scope })) {
    const k = sessionKey(m);
    const prev = bySess.get(k);
    if (!prev) {
      bySess.set(k, {
        tool: m.tool, sessionId: m.sessionId, title: m.title || '', projectDir: m.projectDir || '',
        createdAt: m.createdAt || 0, updatedAt: m.ts, state: m.state, category: m.category || '', valueScore: m.valueScore || 0,
        hits: m._hits, snippet: m.content,
      });
    } else prev.hits += m._hits;
  }
  for (const s of agentRadar.searchSessionsByText(kws, 12, scope)) {
    const k = sessionKey(s);
    const prev = bySess.get(k);
    const extra = s._hits || 1;
    if (prev) { prev.hits += extra; prev.title = prev.title || s.title; prev.category = s.category || ''; prev.valueScore = Math.max(prev.valueScore, s.valueScore || 0); continue; }
    bySess.set(k, {
      tool: s.tool, sessionId: s.sessionId, title: s.title || '', projectDir: s.projectDir || '',
      createdAt: s.sourceCreatedAt || 0, updatedAt: s.sourceUpdatedAt || 0, state: '', category: s.category || '',
      valueScore: s.valueScore || 0, hits: extra,
      snippet: briefOf(s.summary) || aroundKeywords(s.summary, kws, 220),
    });
  }
  const sessions = [...bySess.values()].sort((a, b) => (b.hits - a.hits) || (b.updatedAt - a.updatedAt)).slice(0, 20);
  // 轮次定稿：每个词各查一次，按命中词数 → 轮次时间排
  const roundMap = new Map<string, any>();
  for (const kw of kws) {
    for (const r of agentRadar.searchRounds(kw, 8, scope)) {
      const k = `${r.tool}|${r.sessionId}|${r.round_no}`;
      const prev = roundMap.get(k);
      if (prev) prev.hits += 1;
      else roundMap.set(k, {
        tool: r.tool, sessionId: r.sessionId, title: r.title || '', projectDir: r.projectDir || '',
        roundNo: r.round_no, category: r.category || '', hits: 1,
        closedAt: r.endTs || r.closedAt, snippet: aroundKeywords(r.summary, kws, 300),
      });
    }
  }
  const rounds = [...roundMap.values()].sort((a, b) => (b.hits - a.hits) || (b.closedAt - a.closedAt)).slice(0, 10);
  return { sessions, rounds };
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
      picked = browse(intent, scope);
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
