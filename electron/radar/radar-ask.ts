/**
 * 问雷达 / 速查 AI 汇总（radar-ask.ts）：基于已采集的会话对话与轮次定稿做检索问答（一次性的轻量 AI 调用）。
 *
 * 流程：
 *   1. resolveQueryIntent 把问题解析成「项目 / 时间范围 / 关键词 / 模式」（与本地检索 knowledgeSearch 同一口径）；
 *   2. 按范围取材——
 *      盘点模式（没有实质关键词，如「qihang-erp-pro 最近一个月改了什么」）：窗口内的轮次定稿 + 会话摘要
 *        （时间倒序、同题去重）+ 项目档案（背景）+ 笔记库「过程记忆 / 项目记忆」里落在窗口内的条目；
 *      检索模式（有关键词）：范围内命中的消息片段 / 轮次定稿 / 会话摘要；
 *   3. 组装带来源编号（S1/S2…）的上下文 → 复用 ai-tools 的 generateWithPi 生成答案；
 *   4. 返回 { answer, refs, intent }，refs 为来源会话（前端点击跳详情）。
 * 上下文有字数预算，防止 prompt 爆炸；范围内没有任何素材时不调 AI，直接给出可操作的提示。
 *
 * 背景（2026-12-19 重做）：旧实现把整句问题滑窗拆词（「最近一个月改了什么」拆出「最近/近一/一个/个月/月改」），
 * 项目与时间都不生效，近一个月有 110 条定稿的项目被答成「材料中没有记录」。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { agentRadar } from '../services/agent-radar';
import { generateWithPi } from '../services/ai-tools';
import { sanitizeName } from './radar-note-save';
import { PROJECTS_DIR, MEMORY_DIR, PROCESS_DIR, getDefaultNoteRoot } from './note-layout';
import type { QueryScope } from './radar-db';
import { resolveQueryIntent, scopeOf, type QueryOverride } from '../kb/knowledge-search';
import { describeIntent, rangeSpanLabel, type QueryIntent, type GramDf } from '../kb/query-intent';
import { extractKeywords as extractKeywordsPure } from '../kb/query-intent';
import logger from '../services/logger';

const MAX_MESSAGES = 32;        // 检索模式：带入上下文的最大消息条数
const MAX_CTX_CHARS = 14000;    // 检索模式：上下文字数预算
const PER_MSG_CHARS = 500;      // 检索模式：单条消息截断
const PER_QUERY_LIMIT = 30;     // 检索模式：每个关键词检索条数
const PER_SESSION_LIMIT = 5;    // 检索模式：单会话进上下文的消息上限（防高频会话刷屏挤掉其他会话）
const MESSAGE_CANDIDATES = 400; // 检索模式：一次检索取回的候选消息数（按「命中词数 → 价值分 → 时间」排后再截 MAX_MESSAGES）
const SUM_SESSIONS = 5;         // 检索模式：摘要注入的会话数上限（标题/摘要命中）
const SUM_CHARS = 400;          // 检索模式：单条摘要截断
const ROUND_HITS = 5;           // 检索模式：轮次定稿注入上限（不可变定稿，可信度高于暂存稿）
const ROUND_CHARS = 400;        // 检索模式：单轮定稿截断
const BROWSE_LINE_CHARS = 320;  // 盘点模式：单条工作记录上限（只留「做了什么 + 结果」）
const BROWSE_CTX_CHARS = 36000; // 盘点模式：上下文字数预算（一个月上百条定稿）
const PENDING_LINE_CHARS = 120; // 盘点模式：「进行中 / 遗留」单条上限
const PROJECT_MEM_CHARS = 1500; // 项目档案注入截断（跨会话蒸馏，只作背景）
const NOTE_MEM_CHARS = 5000;    // 过程记忆 / 项目记忆落在窗口内的条目总预算

export interface AskRadarRef {
  tool: string;
  sessionId: string;
  title: string;
  projectDir: string;
}

export interface AskRadarResult {
  answer: string;
  refs: AskRadarRef[];
  hits: number;
  /** 这次问答实际使用的项目 / 时间 / 关键词（筛选 chip 回显） */
  intent: QueryIntent;
}

const flat = (s: unknown): string => String(s || '').replace(/\s+/g, ' ').trim();
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** 拆检索关键词（兼容旧调用点与评测脚本）：只做关键词本身，不含项目 / 时间解析 */
export function extractKeywords(text: string, df?: GramDf): string[] {
  return extractKeywordsPure(text, df);
}

/** 多关键词检索并合并排序（每条消息记录命中了几个关键词）；导出供评测脚本复用真实链路。
 *  排序：命中词数主序 → 会话价值分次序（同命中数下高价值会话的片段排前，压低水会话噪音）→ 时间。
 *  scope 限定项目 + 消息时间窗。 */
export function searchHits(keywords: string[], scope?: QueryScope): any[] {
  let rows: any[] = [];
  if (typeof agentRadar.searchMessagesAny === 'function') {
    rows = agentRadar.searchMessagesAny(keywords, { limit: MESSAGE_CANDIDATES, scope });
  } else {
    // 旧桩（eval/run-eval.cjs 只桩了 searchMessages）：退回逐词检索
    const map = new Map<string, any>();
    for (const kw of keywords) {
      let hits: any[] = [];
      try { hits = agentRadar.searchMessages(kw, PER_QUERY_LIMIT); } catch { continue; }
      for (const r of hits) {
        const key = `${r.tool}|${r.sessionId}|${r.seq}`;
        const prev = map.get(key);
        if (prev) prev._hits += 1;
        else map.set(key, { ...r, _hits: 1 });
      }
    }
    rows = [...map.values()];
  }
  const sorted = rows.sort((a, b) => ((b._hits || 0) - (a._hits || 0))
    || ((b.valueScore || 0) - (a.valueScore || 0))
    || ((b.ts || 0) - (a.ts || 0)));
  // 单会话配额后再截总量：一个高频会话最多 PER_SESSION_LIMIT 条，剩下的名额让给别的会话
  const perCount = new Map<string, number>();
  const out: any[] = [];
  for (const x of sorted) {
    const skey = `${x.tool}|${x.sessionId}`;
    const c = perCount.get(skey) || 0;
    if (c >= PER_SESSION_LIMIT) continue;
    perCount.set(skey, c + 1);
    out.push(x);
    if (out.length >= MAX_MESSAGES) break;
  }
  return out;
}

function fmtTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function dayLabel(ts: number): string {
  const d = new Date(ts || Date.now());
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 摘要卡（**做了什么**：… 四段）里取一段 */
function cardField(summary: string, field: string): string {
  const m = String(summary || '').match(new RegExp(`\\*\\*${field}\\*\\*[：:]\\s*([\\s\\S]*?)(?=\\n\\s*\\*\\*|$)`));
  return flat(m ? m[1] : '');
}

/** 带来源编号的上下文：S 号按首次出现递增，字数预算用尽后 push 返回 false */
class Ctx {
  readonly refs: AskRadarRef[] = [];
  private budget: number;
  private readonly idx = new Map<string, number>();
  private readonly lines: string[] = [];

  constructor(budget: number) { this.budget = budget; }

  ref(r: { tool: string; sessionId: string; title?: string; projectDir?: string }): number {
    const key = `${r.tool}|${r.sessionId}`;
    let n = this.idx.get(key);
    if (!n) {
      this.refs.push({ tool: r.tool, sessionId: r.sessionId, title: r.title || '', projectDir: r.projectDir || '' });
      n = this.refs.length;
      this.idx.set(key, n);
    }
    return n;
  }

  push(line: string): boolean {
    if (!line || line.length > this.budget) return false;
    this.budget -= line.length;
    this.lines.push(line);
    return true;
  }

  get size(): number { return this.lines.length; }
  text(): string { return this.lines.join('\n\n'); }
}

/** 本次检索范围说明（写进 prompt，也让 AI 知道材料是按什么过滤的） */
function scopeLines(intent: QueryIntent, extra: string[] = []): string[] {
  const lines: string[] = [];
  lines.push(intent.project
    ? `- 项目：${intent.project.name}${intent.project.matched.length > 1 ? `（含 ${intent.project.matched.join('、')}）` : ''}`
    : '- 项目：不限（全部项目）');
  if (intent.range) {
    lines.push(`- 时间：${intent.range.label}（${rangeSpanLabel(intent.range)}，按会话创建时间筛选${intent.range.inferred ? '；用户没有明确给时长，这是默认窗口' : ''}）`);
  } else lines.push('- 时间：不限');
  return [...lines, ...extra];
}

// ========== 项目档案 / 项目记忆（笔记库） ==========

function safeRead(abs: string): string {
  try { return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : ''; } catch { return ''; }
}

/** 项目档案（qihang-work/项目/<项目>.md，跨会话蒸馏）：回答「这个项目怎么样了」的背景，不限时间 */
function loadProjectProfile(name: string): string {
  const root = getDefaultNoteRoot();
  if (!root || !name) return '';
  const abs = path.resolve(root, PROJECTS_DIR, `${sanitizeName(name) || '未命名项目'}.md`);
  if (!abs.startsWith(root)) return '';
  return safeRead(abs).replace(/^---\r?\n[\s\S]*?\r?\n---/, '').trim().slice(0, PROJECT_MEM_CHARS);
}

const SECTION_RE = /^## (.+)$/gm;
/** 分节标题里的日期：「## 交接摘要（2026-10-14 20:26 [Qoder]）」「## 2026-10-14 记忆契约…（2026-10-14 20:24）」 */
const SECTION_DATE_RE = /(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2}))?/;

/** 笔记文件的分节 → 带时间的小节；标题里没有日期的小节（在限定了时间窗时）跳过 */
function datedSections(text: string): Array<{ time: number; title: string; body: string }> {
  const out: Array<{ time: number; title: string; body: string }> = [];
  const marks: Array<{ at: number; title: string }> = [];
  let m: RegExpExecArray | null;
  SECTION_RE.lastIndex = 0;
  while ((m = SECTION_RE.exec(text))) marks.push({ at: m.index, title: m[1].trim() });
  for (let i = 0; i < marks.length; i++) {
    const body = text.slice(marks[i].at + marks[i].title.length + 3, i + 1 < marks.length ? marks[i + 1].at : text.length).trim();
    const d = marks[i].title.match(SECTION_DATE_RE);
    const time = d ? new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(d[4] || 0), Number(d[5] || 0)).getTime() : 0;
    out.push({ time, title: marks[i].title, body });
  }
  return out;
}

/** 项目记忆 / 过程记忆里落在时间窗内的条目（交接摘要的「已完成 / 接下来」、随手记都是现成的工作记录），新的在前 */
function loadMemoryNotes(names: string[], intent: QueryIntent): string {
  const root = getDefaultNoteRoot();
  const range = intent.range;
  if (!root || !range || !names.length) return '';
  const since = range.since;
  const until = range.until;
  const lines: string[] = [];
  let used = 0;
  for (const dir of [PROCESS_DIR, MEMORY_DIR]) {
    const file = names.map((n) => path.resolve(root, dir, `${sanitizeName(n)}.md`)).find((p) => p.startsWith(root) && fs.existsSync(p));
    if (!file) continue;
    const tag = dir === PROCESS_DIR ? '过程记忆' : '项目记忆';
    for (const s of datedSections(safeRead(file))) {
      if (s.time < since || s.time >= until || !s.body) continue;
      const line = `- ${tag}（${s.title.slice(0, 48)}）：${clip(flat(s.body), 500)}`;
      if (used + line.length > NOTE_MEM_CHARS) break;
      used += line.length;
      lines.push(line);
    }
  }
  return lines.join('\n');
}

// ========== 盘点模式：按项目 + 时间归纳工作内容 ==========

interface WorkItem {
  key: string;
  time: number;
  category: string;
  title: string;
  did: string;
  result: string;
  /** 同题去重时的取舍依据：价值分高、消息多的留下 */
  weight: number;
  ref: AskRadarRef;
}

const PENDING_RE = /进行中|未完成|遗留|尚未|暂缓|待办|待处理|待确认|待验证|未做|未提交|TODO|待补|待定/;

/** 窗口内的工作记录：轮次定稿（真实对话时间）+ 没有定稿的会话摘要；同一件事跨工具的多个会话按标题去重 */
function collectWork(scope: QueryScope): { items: WorkItem[]; sessions: number } {
  const items = new Map<string, WorkItem>();
  const titleKey = (it: WorkItem) => flat(it.title).toLowerCase().replace(/\s+/g, '').slice(0, 24) || it.key;
  const add = (it: WorkItem) => {
    const prev = items.get(titleKey(it));
    if (prev && prev.weight >= it.weight) return;
    items.set(titleKey(it), it);
  };
  const roundKeys = new Set<string>();
  for (const r of agentRadar.browseRounds(scope, 800)) {
    const key = `${r.tool}|${r.sessionId}`;
    roundKeys.add(key);
    add({
      key, time: Number(r.endTs) || Number(r.closedAt) || 0,
      category: r.category || cardField(r.summary, '会话类型'), title: r.title || '',
      did: cardField(r.summary, '做了什么'), result: cardField(r.summary, '结果与遗留'),
      weight: (Number(r.valueScore) || 0) * 10000 + (Number(r.messageCount) || 0),
      ref: { tool: r.tool, sessionId: r.sessionId, title: r.title || '', projectDir: r.projectDir || '' },
    });
  }
  const b = agentRadar.browseSessions(scope, { limit: 500 });
  for (const s of b.rows) {
    const key = `${s.tool}|${s.sessionId}`;
    if (roundKeys.has(key) || !s.summary) continue;   // 有定稿的会话用定稿（不可变，比暂存稿可信）
    add({
      key, time: s.summaryAt || s.sourceUpdatedAt || s.sourceCreatedAt,
      category: s.category || cardField(s.summary, '会话类型'), title: s.title || '',
      did: cardField(s.summary, '做了什么'), result: cardField(s.summary, '结果与遗留'),
      weight: (s.valueScore || 0) * 10000 + (s.messageCount || 0),
      ref: { tool: s.tool, sessionId: s.sessionId, title: s.title || '', projectDir: s.projectDir || '' },
    });
  }
  return { items: [...items.values()].sort((a, b) => b.time - a.time), sessions: b.total };
}

function askBrowse(question: string, intent: QueryIntent, scope: QueryScope, modelPattern?: string): Promise<AskRadarResult> | AskRadarResult {
  const { items, sessions } = collectWork(scope);
  const where = intent.project ? `「${intent.project.name}」` : '';
  const when = intent.range ? `${intent.range.label}（${rangeSpanLabel(intent.range)}）` : '';
  if (!items.length) {
    return {
      answer: [
        `${where}${when ? when + '范围内' : '全部时间里'}没有找到会话记录。可以试试：`,
        '- 把时间范围放宽（筛选条上的时间下拉）',
        '- 换个项目名，或先到「知识库 → 概览」点「立即扫描」确保最新会话已入库',
      ].join('\n'),
      refs: [], hits: 0, intent,
    };
  }

  const ctx = new Ctx(BROWSE_CTX_CHARS);
  // 「进行中 / 遗留」单独一节，预算先留给它（时间线再长也不能把未完成事项挤掉）
  const pending = items.filter((it) => it.result && PENDING_RE.test(it.result));
  const pendingLines: string[] = [];
  let pendingUsed = 0;
  for (const it of pending) {
    const line = `[S${ctx.ref(it.ref)}] ${clip(flat(it.title) || '（无标题）', 30)}：${clip(it.result, PENDING_LINE_CHARS)}`;
    if (pendingUsed + line.length > 3000) break;
    pendingUsed += line.length;
    pendingLines.push(line);
  }
  // 时间线：新的在前，装到预算为止
  let included = 0;
  for (const it of items) {
    const body = [it.did ? `做了什么：${it.did}` : '', it.result ? `结果：${it.result}` : ''].filter(Boolean).join('；');
    const head = `[S${ctx.ref(it.ref)}] ${dayLabel(it.time)}${it.category ? ` ${it.category}` : ''}${it.title ? ` · ${clip(flat(it.title), 24)}` : ''}`;
    if (!ctx.push(`${head}：${clip(body || '（摘要无正文）', BROWSE_LINE_CHARS)}`)) break;
    included++;
  }

  const profile = intent.project ? loadProjectProfile(intent.project.matched[0] || intent.project.name) : '';
  const memoryNotes = intent.project ? loadMemoryNotes(intent.project.matched, intent) : '';
  const coverage = [
    `- 覆盖：范围内共 ${sessions} 个会话，整理出 ${items.length} 条工作记录，下面按时间倒序给出最新的 ${included} 条`
      + (included < items.length ? `（其余 ${items.length - included} 条较早的记录未提供，回答时说明这一点）` : ''),
  ];
  const prompt = [
    '你是「速查」助手。下面是从本机 AI 编码工具（Claude Code / ZCode / OpenCode 等）历史会话中整理的材料，每段开头的 [S1] [S2] 是来源编号，与来源列表一一对应。',
    '',
    '## 本次检索范围（材料已按此过滤，回答也不要超出这个范围）',
    ...scopeLines(intent, coverage),
    ...(profile ? ['', '## 项目背景（跨会话蒸馏的项目档案，不限时间；只用于理解术语和现状，不要当成本时间段内的改动）', clip(flat(profile), PROJECT_MEM_CHARS)] : []),
    ...(memoryNotes ? ['', '## 项目记忆（笔记库「过程记忆 / 项目记忆」里落在这个时间段内的条目）', memoryNotes] : []),
    '',
    '## 这个时间段内的工作记录（按时间倒序）',
    ctx.text(),
    ...(pendingLines.length ? ['', '## 材料里明确写着未完成 / 遗留的事项', ...pendingLines] : []),
    '',
    '## 用户问题',
    question,
    '',
    '## 要求',
    '1. 这是「回顾盘点」类问题：按主题归纳这个时间段内做的工作（功能开发 / Bug 修复 / 调研设计 / 运维发布等），同一件事的多个会话合并成一条，每条 1~2 句说清「改了什么」，并标注来源编号，如 [S1][S3]。',
    '2. 只依据材料回答，不要编造；不要把「项目背景」里的内容当成本时间段的新改动；材料不足以回答时明确说明缺什么。',
    '3. 结尾单列「进行中 / 遗留」，只写材料里明确出现的未完成事项。',
    '4. 用简洁的中文 markdown，重点是结论和事实，不要复述检索过程；只能引用来源列表中实际存在的编号，不得编造编号。',
  ].join('\n');

  return generate(prompt, ctx.refs, items.length, intent, modelPattern, 180_000);
}

// ========== 检索模式：范围内做关键词检索 ==========

function askSearch(question: string, intent: QueryIntent, scope: QueryScope, modelPattern?: string): Promise<AskRadarResult> | AskRadarResult {
  const keywords = intent.keywords;
  const rows = searchHits(keywords, scope);
  // 会话级兜底（摘要注入）：标题/摘要整串命中直接点名会话，不受消息级刷屏影响
  let sumHits: any[] = [];
  try { sumHits = agentRadar.searchSessionsByText(keywords, SUM_SESSIONS, scope); } catch { /* 检索失败不阻塞消息级 */ }
  // 轮次定稿检索：不可变定稿作一等素材（跨关键词合并去重，最新优先）
  const roundMap = new Map<string, any>();
  for (const kw of keywords) {
    let hits: any[] = [];
    try { hits = agentRadar.searchRounds(kw, 6, scope); } catch { /* 表未就绪时跳过 */ }
    for (const r of hits) {
      const key = `${r.tool}|${r.sessionId}|${r.round_no}`;
      if (!roundMap.has(key)) roundMap.set(key, r);
    }
  }
  const roundHits = [...roundMap.values()]
    .sort((a, b) => (Number(b.endTs) || b.closedAt || 0) - (Number(a.endTs) || a.closedAt || 0))
    .slice(0, ROUND_HITS);
  const profile = intent.project ? loadProjectProfile(intent.project.matched[0] || intent.project.name) : '';
  if (!rows.length && !sumHits.length && !roundHits.length) {
    const where = [intent.project ? `项目「${intent.project.name}」` : '', intent.range ? `${intent.range.label}（${rangeSpanLabel(intent.range)}）` : ''].filter(Boolean).join(' ');
    return {
      answer: `在${where ? where + '范围内' : '已采集的对话中'}没有找到与「${keywords.join('、')}」相关的内容。可以试试：\n- 放宽筛选条上的项目 / 时间范围\n- 换个关键词（工具名、功能名、报错原文）\n- 先点「立即扫描」确保最新会话已入库`,
      refs: [], hits: 0, intent,
    };
  }

  const ctx = new Ctx(MAX_CTX_CHARS);
  const covered = new Set<string>();
  if (profile) {
    // 项目档案挂在它最近一轮定稿的会话上（前端可点击跳详情）；没有会话时挂在第一条命中的来源
    ctx.push(`项目档案（${intent.project!.name}，跨会话蒸馏，不限时间）：${clip(flat(profile), PROJECT_MEM_CHARS)}`);
  }
  for (const r of roundHits) {
    covered.add(`${r.tool}|${r.sessionId}`);
    const text = clip(flat(r.summary), ROUND_CHARS);
    ctx.push(`[S${ctx.ref(r)}] ${fmtTime(Number(r.endTs) || r.closedAt)} 轮次定稿（${r.title || '无标题'}）：${text}`);
  }
  const sumSet = new Set<string>();
  for (const s of sumHits) {
    if (covered.has(`${s.tool}|${s.sessionId}`)) continue;
    sumSet.add(`${s.tool}|${s.sessionId}`);
    const summary = clip(flat(s.summary), SUM_CHARS);
    const line = summary
      ? `[S${ctx.ref(s)}] ${fmtTime(s.sourceUpdatedAt)} 会话摘要（${s.title || '无标题'}）：${summary}`
      : `[S${ctx.ref(s)}] ${fmtTime(s.sourceUpdatedAt)} 会话（标题命中）：${s.title || '无标题'}`;
    ctx.push(line);
  }
  for (const r of rows) {
    if (sumSet.has(`${r.tool}|${r.sessionId}`) || covered.has(`${r.tool}|${r.sessionId}`)) continue;
    const content = clip(flat(r.content), PER_MSG_CHARS);
    if (!content) continue;
    ctx.push(`[S${ctx.ref(r)}] ${fmtTime(r.ts)} ${r.role === 'user' ? '用户' : 'AI'}：${content}`);
  }

  const prompt = [
    '你是「速查」助手。下面是从本机 AI 编码工具（Claude Code / ZCode / OpenCode 等）历史会话中检索到的材料，每段开头的 [S1] [S2] 是来源编号，与来源列表一一对应。以「项目档案」开头的来源是跨会话蒸馏的项目级记忆（不限时间，只作背景），以「轮次定稿」或「会话摘要」开头的来源是该会话的 AI 提炼卡片（可信度高，可直接作答），其余是原始对话片段。',
    '',
    '## 本次检索范围（材料已按此过滤，回答也不要超出这个范围）',
    ...scopeLines(intent, [`- 关键词：${keywords.join('、')}`]),
    '',
    '## 检索到的材料',
    ctx.text(),
    '',
    '## 用户问题',
    question,
    '',
    '## 要求',
    '1. 只依据材料内容回答，不要编造；材料不足以回答时明确说明哪些方面缺少信息。',
    '2. 引用材料信息时标注来源编号，如 [S1]；只能引用来源列表中实际存在的编号，不得编造编号。',
    intent.review
      ? '3. 这是「回顾」类问题：按主题归纳材料里与问题相关的改动，同一件事的多个会话合并成一条，每条说清「改了什么」并标注来源。'
      : '3. 直接回答问题，重点是结论和事实。',
    '4. 用简洁的中文 markdown，不要复述检索过程。',
  ].join('\n');
  return generate(prompt, ctx.refs, rows.length + sumHits.length + roundHits.length + (profile ? 1 : 0), intent, modelPattern, 120_000);
}

/** 调模型 + 引用校验（模型偶尔编造 [S99] 这类越界编号，剔除防误导跳转） */
async function generate(prompt: string, refs: AskRadarRef[], hits: number, intent: QueryIntent, modelPattern?: string, timeoutMs = 120_000): Promise<AskRadarResult> {
  // 一次性问答：独立会话（不复用上下文，避免历史大 prompt 反复计费）；
  // 硬超时快速失败——服务商限流（429）时 pi SDK 会无限退避重试，不设超时会一直挂在「思考中」
  const raw = await generateWithPi({ prompt, sessionId: 'radar_' + Date.now(), modelPattern, timeoutMs, releaseAfterRun: true });
  const valid = new Set(refs.map((_, i) => i + 1));
  const answer = raw.replace(/\[S(\d+)\]/g, (m, n) => (valid.has(Number(n)) ? m : ''));
  return { answer, refs, hits, intent };
}

/**
 * 问雷达主入口。返回 answer + refs（命中会话，前端跳详情用）+ intent。
 * override：筛选 chip 的项目 / 时间覆盖（见 knowledge-search 的 QueryOverride），与本地检索同一口径。
 * modelPattern 可选（provider/modelId），缺省用 pi 默认模型。
 */
export function askRadar(question: string, modelPattern?: string, override: QueryOverride = {}): Promise<AskRadarResult> {
  const q = String(question || '').trim();
  if (!q) return Promise.reject(new Error('请输入要问的问题'));

  const intent = resolveQueryIntent(q, override);
  const scope = scopeOf(intent);
  logger.info('[RadarAsk] %s', describeIntent(intent));
  if (intent.mode === 'browse') return Promise.resolve(askBrowse(q, intent, scope, modelPattern));
  if (!intent.keywords.length) return Promise.reject(new Error('没能从问题里提取出可检索的关键词，换个具体些的问法试试'));
  return Promise.resolve(askSearch(q, intent, scope, modelPattern));
}
