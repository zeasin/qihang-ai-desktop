/**
 * 工作台 AI 对话沉淀到笔记库（chat-digest）。
 *
 * 原始对话消息留在本地 SQLite（prj_sessions / prj_messages），这里只把「值得留存的摘要」
 * 落成笔记库正本：qihang-work/AI对话/YYYY-MM-DD-<标题>-<会话短锚>.md
 *   - frontmatter：type=chat-session / id / title / project / created / updated / chat_time /
 *     digested_up_to（已定稿到的消息 id）/ digest_mark（暂存稿覆盖到的消息 id）/ hash / human_edited；
 *   - 正文：顶部摘要卡（主题 / 结论与产出 / 决策与约定 / 遗留与下一步）+「## 轮次时间线」；
 *   - draft（暂存稿）：会话空闲后滚动修订顶部摘要卡，不推进 digested_up_to、不追加轮次；
 *   - finalize（定稿）：日界/启动补摘/手动沉淀时，从 digested_up_to 之后的新消息提炼成新的一轮，
 *     追加到轮次时间线并推进游标；
 *   - 人工修改保护：frontmatter.hash 与正文对不上（或 human_edited=true）时，暂存稿不再覆盖，
 *     定稿只追加新轮次、不动顶部摘要卡。
 *
 * 文件即正本（随笔记库跨设备同步）；SQLite 只作为原始消息与本机状态来源。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as db from './database';
import * as appConfig from './app-config';
import { generateWithPi } from './ai-generate';
import { CHAT_DIGEST_DIR, getDefaultNoteRoot } from '../radar/note-layout';
import logger from './logger';

const IDLE_DRAFT_DELAY_MS = 3 * 60_000;      // 回合结束后空闲多久做暂存稿
const BACKFILL_STARTUP_DELAY_MS = 90_000;    // 启动补定稿延迟
const BACKFILL_INTERVAL_MS = 6 * 3_600_000;  // 定时补定稿间隔
const BACKFILL_WINDOW_DAYS = 7;              // 自动补定稿只回溯最近 7 天的会话
const BACKFILL_LIMIT = 20;                   // 单轮自动补定稿上限（控制 AI 调用量）
const MIN_CONTENT_CHARS = 20;                // 少于该字数的轮次视为寒暄，不调 AI
const USER_CHARS = 600;                      // 对话稿里用户消息截断
const AI_CHARS = 1000;                       // AI 回复截断
const MAX_TRANS_CHARS = 12_000;              // 对话稿总预算
const TIMELINE_HEADING = '## 轮次时间线';

const CHAT_CARD_RULES = [
  '**主题**：一句话概括这段对话在做什么',
  '**结论与产出**：关键答案、结果、已生成的文件或笔记（没有就写「无」）',
  '**决策与约定**：达成的方案选择、口径或用户偏好（没有就写「无」）',
  '**遗留与下一步**：待跟进的事项（没有就写「无」）',
].join('\n');

const ROLLING_RULES = [
  '要求：只依据原摘要与新增片段，不要编造；与原摘要冲突时以新增片段为准。',
  '输出必须是一张独立完整的卡片：不得出现「继续」「此前」「之前提到」等相对指代，不得提及「原摘要」「新增片段」等来源。',
  '原摘要里已被新增片段推翻或完成的内容要替换掉，语言精炼，每项一行。',
].join('\n');

// ==================== 小工具 ====================

function pad2(n: number): string { return String(n).padStart(2, '0'); }
function dateKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function fmtTs(ts: number): string {
  const d = new Date(ts);
  return `${dateKey(ts)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
/** SQLite 本地时间串「YYYY-MM-DD HH:mm:ss」→ 「YYYY-MM-DD HH:mm」 */
function shortDbTs(s: string): string {
  const m = String(s || '').trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : String(s || '').trim();
}
function sanitizeTitle(s: string): string {
  return String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\- ]+|[.\- ]+$/g, '')
    .slice(0, 40)
    .replace(/[.\- ]+$/g, '');
}
function sha1(s: string): string {
  return crypto.createHash('sha1').update(s, 'utf-8').digest('hex');
}
/** 会话短锚：取会话 id 的 sha1 前 8 位，文件名稳定且不碰撞（chat_<时间戳> 前缀会重复，不能取前 8 位） */
function sessionTag(sessionId: string): string {
  return sha1(String(sessionId || '')).slice(0, 8);
}
function transcriptLine(role: string, content: string): string {
  const limit = role === 'user' ? USER_CHARS : AI_CHARS;
  const text = String(content || '').replace(/\r\n/g, '\n').trim();
  const cut = text.length > limit ? text.slice(0, limit) + '…' : text;
  return `【${role === 'user' ? '用户' : 'AI'}】\n${cut}`;
}
function buildTranscript(msgs: any[]): string[] {
  const lines = msgs.map((m) => transcriptLine(m.role, m.content));
  let out = lines.join('\n\n');
  if (out.length <= MAX_TRANS_CHARS) return [out];
  const half = Math.floor(MAX_TRANS_CHARS / 2);
  return [out.slice(0, half), '（……中间省略……）', out.slice(out.length - half)];
}

// ==================== 笔记文件读写 ====================

interface ChatNoteMeta {
  id: string;
  title: string;
  project: string;
  project_dir: string;
  created: string;
  updated: string;
  chat_time: string;
  digested_up_to: number;
  digest_mark: number;
  hash: string;
  human_edited: boolean;
}

function yamlValue(v: string | number | boolean): string {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(String(v ?? ''));
}
function parseYamlValue(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  return s;
}

function parseNote(raw: string): { meta: ChatNoteMeta; body: string } | null {
  const s = String(raw || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!s.startsWith('---\n')) return null;
  const end = s.indexOf('\n---', 4);
  if (end < 0) return null;
  const fmText = s.slice(4, end);
  let body = s.slice(end + 4);
  if (body.startsWith('\n')) body = body.slice(1);
  const fm: Record<string, string> = {};
  for (const line of fmText.split('\n')) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    fm[line.slice(0, i).trim()] = parseYamlValue(line.slice(i + 1));
  }
  const meta: ChatNoteMeta = {
    id: fm.id || '',
    title: fm.title || '',
    project: fm.project || '',
    project_dir: fm.project_dir || '',
    created: fm.created || '',
    updated: fm.updated || '',
    chat_time: fm.chat_time || '',
    digested_up_to: Number(fm.digested_up_to) || 0,
    digest_mark: Number(fm.digest_mark) || 0,
    hash: fm.hash || '',
    human_edited: fm.human_edited === 'true',
  };
  return { meta, body };
}

function composeNote(meta: ChatNoteMeta, body: string): string {
  const lines = [
    '---',
    'type: chat-session',
    `id: ${yamlValue(meta.id)}`,
    `title: ${yamlValue(meta.title)}`,
    `project: ${yamlValue(meta.project)}`,
    `project_dir: ${yamlValue(meta.project_dir || '')}`,
    `created: ${yamlValue(meta.created)}`,
    `updated: ${yamlValue(meta.updated)}`,
    `chat_time: ${yamlValue(meta.chat_time)}`,
    `digested_up_to: ${meta.digested_up_to}`,
    `digest_mark: ${meta.digest_mark}`,
    `hash: ${yamlValue(meta.hash)}`,
    `human_edited: ${meta.human_edited}`,
    '---',
    '',
  ];
  return lines.join('\n') + body.replace(/^\s+/, '').replace(/\s*$/, '') + '\n';
}

function buildBody(tag: string, summary: string, rounds: string[]): string {
  const head = `> 来源：工作台 AI 对话 · 会话 ${tag}\n\n## 摘要\n\n${String(summary || '').trim()}`;
  if (!rounds.length) return head + '\n';
  return `${head}\n\n${TIMELINE_HEADING}\n\n${rounds.join('\n\n')}\n`;
}

function extractSummary(body: string): string {
  const timelineIdx = body.indexOf('\n' + TIMELINE_HEADING);
  const headPart = timelineIdx >= 0 ? body.slice(0, timelineIdx) : body;
  const m = headPart.match(/## 摘要\s*\n([\s\S]*?)(?=\n## |$)/);
  return (m ? m[1] : '').trim();
}

function extractRounds(body: string): string[] {
  const idx = body.indexOf(TIMELINE_HEADING);
  if (idx < 0) return [];
  const tail = body.slice(idx + TIMELINE_HEADING.length).trim();
  if (!tail) return [];
  return tail.split(/\n(?=### 第 \d+ 轮)/).map((x) => x.trim()).filter(Boolean);
}

function nextRoundNumber(rounds: string[]): number {
  return rounds.length + 1;
}

function findNoteFile(dir: string, tag: string): string | null {
  if (!fs.existsSync(dir)) return null;
  try {
    const hit = fs.readdirSync(dir).find((f) => f.endsWith(`-${tag}.md`));
    return hit ? path.join(dir, hit) : null;
  } catch { return null; }
}

// ==================== 摘要生成 ====================

function buildFullPrompt(title: string, msgs: any[]): string {
  return [
    '下面是一段工作台 AI 对话的对话稿（用户/AI 交替）。请提炼成一张「对话摘要卡」，严格按以下格式输出（markdown，不超过 8 行）：',
    '',
    CHAT_CARD_RULES,
    '',
    '要求：只依据对话稿，不要编造；语言精炼，每项一行；没有内容的项写「无」。',
    '',
    '## 会话信息',
    `标题：${title || '（无标题）'}`,
    '',
    '## 对话稿',
    ...buildTranscript(msgs),
  ].join('\n');
}

function buildRollingPrompt(title: string, prevSummary: string, msgs: any[]): string {
  return [
    '下面是一段工作台 AI 对话的已有摘要和本次新增的对话片段。请把新增内容融合进摘要，输出更新后的「对话摘要卡」，严格按以下格式输出（markdown，不超过 8 行）：',
    '',
    CHAT_CARD_RULES,
    '',
    ROLLING_RULES,
    '',
    '## 会话信息',
    `标题：${title || '（无标题）'}`,
    '',
    '## 原摘要',
    prevSummary,
    '',
    '## 新增对话片段',
    ...buildTranscript(msgs),
  ].join('\n');
}

function deriveTitle(title: string, summary: string): string {
  const t = String(title || '').trim();
  if (t && !/^(新对话|新任务|（无标题）|\(无标题\))$/.test(t) && t.length >= 4) return t;
  const m = String(summary || '').match(/\*\*主题\*\*[：:]?\s*(.+)/);
  const raw = (m ? m[1] : String(summary || '').split('\n')[0] || '').replace(/\*\*/g, '').trim();
  return raw.slice(0, 30) || t || 'AI对话';
}

function projectInfoOf(session: any): { name: string; dir: string } {
  try {
    const pid = Number(session?.project_id);
    if (!Number.isFinite(pid) || pid <= 0) return { name: '', dir: '' };
    const row: any = db.qOne('SELECT name, dir, type FROM prj_projects WHERE id = ?', pid);
    const dir = String(row?.type || '') === 'code' ? String(row?.dir || '').replace(/\\/g, '/').replace(/\/+$/, '') : '';
    return { name: String(row?.name || ''), dir };
  } catch { return { name: '', dir: '' }; }
}

function cleanMsgs(sessionId: string): any[] {
  try {
    return db.chat.messages(sessionId)
      .filter((m: any) => (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim());
  } catch { return []; }
}

function isSubstantive(msgs: any[]): boolean {
  const hasUser = msgs.some((m) => m.role === 'user');
  const hasAi = msgs.some((m) => m.role === 'assistant');
  if (!hasUser || !hasAi) return false;
  const chars = msgs.reduce((n, m) => n + String(m.content || '').trim().length, 0);
  return chars >= MIN_CONTENT_CHARS;
}

async function summarize(prompt: string): Promise<string> {
  const model = String(appConfig.getConfig('digestModel') || '').trim() || undefined;
  const raw = await generateWithPi({
    prompt,
    sessionId: 'chat_digest_' + Date.now(),
    modelPattern: model,
    timeoutMs: 120_000,
    releaseAfterRun: true,
  });
  return String(raw || '').trim().slice(0, 2400);
}

// ==================== 串行队列与对外接口 ====================

let chain: Promise<any> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

export interface ChatDigestRound {
  no: number;
  ts: string;
  tsMs: number;
  summary: string;
}
export interface ChatDigestNote {
  file: string;
  sessionId: string;
  title: string;
  project: string;
  projectDir: string;
  chatTime: string;
  updated: string;
  rounds: ChatDigestRound[];
}

/** 「YYYY-MM-DD HH:mm」本地时间 → 毫秒时间戳（解析失败返回 0） */
function parseNoteTs(ts: string): number {
  const m = String(ts || '').trim().match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/);
  if (!m) return 0;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
}

/**
 * 列出笔记库 AI对话/ 下的全部沉淀笔记（解析 frontmatter、顶部摘要与轮次时间线）。
 * 供昨日简报 / 项目档案蒸馏等消费方读取；文件是正本，坏文件跳过。
 */
export function listChatDigestNotes(): ChatDigestNote[] {
  const out: ChatDigestNote[] = [];
  const root = getDefaultNoteRoot();
  if (!root) return out;
  const dir = path.resolve(root, CHAT_DIGEST_DIR);
  if (!fs.existsSync(dir)) return out;
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return out; }
  for (const f of files) {
    let raw = '';
    try { raw = fs.readFileSync(path.join(dir, f), 'utf-8'); } catch { continue; }
    const parsed = parseNote(raw);
    if (!parsed) continue;
    const rounds: ChatDigestRound[] = [];
    const idx = parsed.body.indexOf(TIMELINE_HEADING);
    if (idx >= 0) {
      const tail = parsed.body.slice(idx + TIMELINE_HEADING.length);
      const blocks = tail.split(/\n(?=### 第 \d+ 轮)/).map((x) => x.trim()).filter(Boolean);
      for (const block of blocks) {
        const m = /^### 第 (\d+) 轮 · ([^\n]+)\n([\s\S]*)$/.exec(block);
        if (!m) continue;
        const summary = m[3].trim();
        if (!summary) continue;
        const ts = m[2].trim();
        rounds.push({ no: Number(m[1]) || rounds.length + 1, ts, tsMs: parseNoteTs(ts) || parseNoteTs(parsed.meta.updated) || 0, summary });
      }
    }
    const top = extractSummary(parsed.body);
    if (!rounds.length && top) {
      const ts = parsed.meta.chat_time || parsed.meta.updated || '';
      rounds.push({ no: 1, ts, tsMs: parseNoteTs(ts) || 0, summary: top });
    }
    out.push({
      file: f,
      sessionId: parsed.meta.id,
      title: parsed.meta.title,
      project: parsed.meta.project,
      projectDir: parsed.meta.project_dir || '',
      chatTime: parsed.meta.chat_time,
      updated: parsed.meta.updated,
      rounds,
    });
  }
  return out;
}

export interface ChatDigestResult {
  ok: boolean;
  rel?: string;
  skipped?: string;
  updated?: boolean;
  error?: string;
}

/** 读取某会话已落盘笔记的游标（供自动补定稿快速判断是否需要处理） */
function noteCursor(sessionId: string): { file: string | null; digestedUpTo: number; digestMark: number } {
  const root = getDefaultNoteRoot();
  if (!root) return { file: null, digestedUpTo: 0, digestMark: 0 };
  const dir = path.resolve(root, CHAT_DIGEST_DIR);
  const file = findNoteFile(dir, sessionTag(sessionId));
  if (!file) return { file: null, digestedUpTo: 0, digestMark: 0 };
  try {
    const parsed = parseNote(fs.readFileSync(file, 'utf-8'));
    return { file, digestedUpTo: Number(parsed?.meta.digested_up_to) || 0, digestMark: Number(parsed?.meta.digest_mark) || 0 };
  } catch {
    return { file, digestedUpTo: 0, digestMark: 0 };
  }
}

/**
 * 沉淀单个工作台对话：
 *  - 'draft'：空闲滚动暂存稿（只刷顶部摘要卡）；
 *  - 'finalize' / 'manual'：把未定稿的新消息提炼成一轮，追加到轮次时间线并定稿。
 */
export function digestChatSession(sessionId: string, mode: 'draft' | 'finalize' | 'manual' = 'manual'): Promise<ChatDigestResult> {
  return enqueue(() => digestChatSessionNow(sessionId, mode));
}

async function digestChatSessionNow(sessionId: string, mode: 'draft' | 'finalize' | 'manual'): Promise<ChatDigestResult> {
  const sid = String(sessionId || '').trim();
  if (!sid) return { ok: false, error: '缺少会话 ID' };
  const root = getDefaultNoteRoot();
  if (!root) return { ok: false, error: '还没有笔记库，无法沉淀对话' };
  const session: any = db.chat.getSession(sid);
  if (!session) return { ok: false, error: '会话不存在' };
  const msgs = cleanMsgs(sid);
  if (!isSubstantive(msgs)) {
    if (mode !== 'manual') shortSkipped.add(sid);
    return { ok: false, error: '对话内容太少，无需沉淀' };
  }

  const dir = path.resolve(root, CHAT_DIGEST_DIR);
  const tag = sessionTag(sid);
  const existingFile = findNoteFile(dir, tag);
  let parsed: { meta: ChatNoteMeta; body: string } | null = null;
  if (existingFile) {
    try { parsed = parseNote(fs.readFileSync(existingFile, 'utf-8')); } catch { parsed = null; }
  }
  const body = parsed?.body || '';
  const meta = parsed?.meta;
  const humanEdited = !!meta && (meta.human_edited || (!!meta.hash && sha1(body) !== meta.hash));

  if (mode === 'draft') {
    if (humanEdited) return { ok: true, rel: existingFile ? path.relative(root, existingFile).replace(/\\/g, '/') : undefined, skipped: '人工修改保护，跳过暂存稿' };
    const cursor = Number(meta?.digest_mark) || 0;
    const fresh = msgs.filter((m) => Number(m.id) > cursor);
    if (!fresh.length) return { ok: true, skipped: '无新增内容' };
    if (!isSubstantive(fresh)) return { ok: true, skipped: '新增内容太少' };
    const projectInfo = projectInfoOf(session);
    const project = projectInfo.name;
    const prevSummary = extractSummary(body);
    const titleForPrompt = String(meta?.title || session.title || '未命名对话');
    const prompt = prevSummary && cursor > 0
      ? buildRollingPrompt(titleForPrompt, prevSummary, fresh)
      : buildFullPrompt(titleForPrompt, fresh);
    const summary = await summarize(prompt);
    if (!summary) return { ok: false, error: '摘要生成失败（空输出）' };
    const now = fmtTs(Date.now());
    const title = deriveTitle(String(session.title || ''), summary);
    const rounds = extractRounds(body);
    const nextBody = buildBody(tag, summary, rounds);
    const nextMeta: ChatNoteMeta = {
      id: sid,
      title,
      project,
      project_dir: projectInfo.dir || String(meta?.project_dir || ''),
      created: meta?.created || now,
      updated: now,
      chat_time: shortDbTs(msgs[msgs.length - 1].created_at) || now,
      digested_up_to: Number(meta?.digested_up_to) || 0,
      digest_mark: Number(fresh[fresh.length - 1].id) || 0,
      hash: sha1(nextBody),
      human_edited: false,
    };
    fs.mkdirSync(dir, { recursive: true });
    const target = existingFile || path.join(dir, `${dateKey(Date.now())}-${sanitizeTitle(title) || 'AI对话'}-${tag}.md`);
    fs.writeFileSync(target, composeNote(nextMeta, nextBody), 'utf-8');
    const rel = path.relative(root, target).replace(/\\/g, '/');
    logger.info('[ChatDigest] 暂存稿已更新: %s（新增 %d 条消息）', rel, fresh.length);
    return { ok: true, rel, updated: true };
  }

  // finalize / manual：定稿新消息
  const cursor = Number(meta?.digested_up_to) || 0;
  const fresh = msgs.filter((m) => Number(m.id) > cursor);
  const existingRel = existingFile ? path.relative(root, existingFile).replace(/\\/g, '/') : undefined;
  if (!fresh.length) {
    return { ok: true, rel: existingRel, skipped: existingFile ? '已是最新，无需沉淀' : '没有可沉淀的内容' };
  }
  if (!isSubstantive(fresh)) {
    if (mode !== 'manual') shortSkipped.add(sid);
    return { ok: false, error: '新增内容太少，无需沉淀' };
  }

  const projectInfo = projectInfoOf(session);
  const project = projectInfo.name;
  const prevSummary = extractSummary(body);
  const newRoundOnly = cursor > 0 && !!prevSummary;
  const titleForPrompt = String(meta?.title || session.title || '未命名对话');
  const prompt = newRoundOnly
    ? [
        '下面是一段工作台 AI 对话新的一轮对话稿（此前的轮次已单独定稿，不包含在内）。请只针对这一轮提炼成一张新的「对话摘要卡」，不要推测或编造之前轮次的内容，严格按以下格式输出（markdown，不超过 8 行）：',
        '',
        CHAT_CARD_RULES,
        '',
        '要求：只依据对话稿，不要编造；语言精炼，每项一行；没有内容的项写「无」。',
        '',
        '## 会话信息',
        `标题：${titleForPrompt}`,
        '',
        '## 对话稿',
        ...buildTranscript(fresh),
      ].join('\n')
    : buildFullPrompt(titleForPrompt, fresh);
  const summary = await summarize(prompt);
  if (!summary) return { ok: false, error: '摘要生成失败（空输出）' };

  const now = fmtTs(Date.now());
  const title = deriveTitle(String(session.title || ''), summary);
  const existingRounds = extractRounds(body);
  const roundNo = nextRoundNumber(existingRounds);
  const lastTs = shortDbTs(fresh[fresh.length - 1].created_at) || now;
  const roundBlock = `### 第 ${roundNo} 轮 · ${lastTs}\n\n${summary}`;
  let nextBody: string;
  if (existingFile && humanEdited) {
    // 人工改过：只追加轮次，顶部摘要卡与人工正文保持原样
    const base = body.replace(/\s+$/, '');
    nextBody = (/^## 轮次时间线/m.test(base) ? base + '\n\n' + roundBlock : base + `\n\n${TIMELINE_HEADING}\n\n${roundBlock}`) + '\n';
  } else {
    nextBody = buildBody(tag, summary, [...existingRounds, roundBlock]);
  }
  const nextMeta: ChatNoteMeta = {
    id: sid,
    title,
    project,
    project_dir: projectInfo.dir || String(meta?.project_dir || ''),
    created: meta?.created || now,
    updated: now,
    chat_time: lastTs,
    digested_up_to: Number(fresh[fresh.length - 1].id) || 0,
    digest_mark: Number(fresh[fresh.length - 1].id) || 0,
    hash: sha1(nextBody),
    human_edited: !!humanEdited,
  };
  fs.mkdirSync(dir, { recursive: true });
  const createdAt = meta?.created ? meta.created.slice(0, 10) : (dateKey(Number(new Date(msgs[0].created_at.replace(' ', 'T'))) || Date.now()));
  const target = existingFile || path.join(dir, `${createdAt}-${sanitizeTitle(title) || 'AI对话'}-${tag}.md`);
  fs.writeFileSync(target, composeNote(nextMeta, nextBody), 'utf-8');
  const rel = path.relative(root, target).replace(/\\/g, '/');
  logger.info('[ChatDigest] 会话定稿已落盘: %s（第 %d 轮，%d 条新消息）', rel, roundNo, fresh.length);
  return { ok: true, rel, updated: true };
}

// ==================== 自动触发：空闲暂存稿 + 日界补定稿 ====================

const pendingDrafts = new Map<string, NodeJS.Timeout>();
const shortSkipped = new Set<string>();
let started = false;

/** 一轮对话结束后调用：重置空闲计时器，会话空闲一段时间后做一次暂存稿 */
export function scheduleChatDraft(sessionId: string): void {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  shortSkipped.delete(sid);
  const old = pendingDrafts.get(sid);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => {
    pendingDrafts.delete(sid);
    if (shortSkipped.has(sid)) return;
    digestChatSession(sid, 'draft')
      .then((r) => {
        if (!r.ok && r.error && !/内容太少/.test(r.error)) logger.warn('[ChatDigest] 暂存稿失败: %s', r.error);
      })
      .catch((e: any) => logger.warn('[ChatDigest] 暂存稿异常: %s', e?.message || e));
  }, IDLE_DRAFT_DELAY_MS);
  pendingDrafts.set(sid, timer);
}

function runFinalizeBackfill(reason: string): void {
  try {
    const now = new Date();
    const todayStart = `${dateKey(now.getTime())} 00:00:00`;
    const since = new Date(now.getTime() - BACKFILL_WINDOW_DAYS * 86_400_000);
    const sinceStr = `${dateKey(since.getTime())} 00:00:00`;
    const rows: any[] = db.q(
      `SELECT s.session_id FROM prj_sessions s
       WHERE IFNULL(s.source, 'ui') = 'ui'
         AND s.updated_at < ? AND s.updated_at >= ?
         AND (SELECT COUNT(*) FROM prj_messages m
              WHERE m.session_id = s.session_id AND m.role IN ('user', 'assistant') AND TRIM(m.content) <> '') >= 2
       ORDER BY s.updated_at DESC LIMIT ?`,
      todayStart, sinceStr, BACKFILL_LIMIT,
    );
    const todo: string[] = [];
    for (const r of rows) {
      const sid = String(r.session_id || '');
      if (!sid || shortSkipped.has(sid)) continue;
      const cur = noteCursor(sid);
      const msgs = cleanMsgs(sid);
      if (!msgs.length) continue;
      const lastId = Number(msgs[msgs.length - 1].id) || 0;
      const lastTs = String(msgs[msgs.length - 1].created_at || '');
      if (lastTs >= todayStart) continue; // 今天还在活跃的会话，等明天再定稿
      if (cur.file && lastId <= cur.digestedUpTo) continue;
      todo.push(sid);
    }
    if (!todo.length) return;
    logger.info('[ChatDigest] 自动补定稿入队 %d 个会话（%s）', todo.length, reason);
    for (const sid of todo) {
      enqueue(() => digestChatSessionNow(sid, 'finalize'))
        .then((r) => {
          if (!r.ok && r.error && !/内容太少/.test(r.error)) logger.warn('[ChatDigest] 自动定稿失败 %s: %s', sid.slice(0, 20), r.error);
        })
        .catch((e: any) => logger.warn('[ChatDigest] 自动定稿异常 %s: %s', sid.slice(0, 20), e?.message || e));
    }
  } catch (e: any) {
    logger.warn('[ChatDigest] 补定稿扫描失败（%s）: %s', reason, e?.message || e);
  }
}

export function startChatDigest(): void {
  if (started) return;
  started = true;
  setTimeout(() => runFinalizeBackfill('启动'), BACKFILL_STARTUP_DELAY_MS);
  setInterval(() => runFinalizeBackfill('定时'), BACKFILL_INTERVAL_MS);
  logger.info('[ChatDigest] 对话沉淀已启动（空闲暂存稿 %.0f 分钟；启动 %ds 后 + 每 %dh 补定稿）',
    IDLE_DRAFT_DELAY_MS / 60_000, BACKFILL_STARTUP_DELAY_MS / 1000, BACKFILL_INTERVAL_MS / 3_600_000);
}
