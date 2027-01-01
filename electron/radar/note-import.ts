/**
 * 索引回填管道（文件 → radar.db，跨设备方案前置）：
 * 扫描默认笔记库「qihang-work/会话/*.md」正本文件 → 解析 frontmatter + 轮次时间线 →
 * 经 worker 差量回填本机 radar.db（影子会话 origin='file' / 本机行内容同步 / 轮次 upsert）。
 *
 * 职责边界：
 *  - 本模块只做文件扫描与解析（复用 radar-note-save 的 parseFrontmatter/parseTimeline/summaryNoteMark，
 *    不新增解析逻辑），落库写操作统一走 worker 写入端（主进程只持只读连接的约定不破坏）；
 *  - 触发：启动延迟后台全量跑一遍 + fs.watch 会话目录防抖（增量：只回填变更的文件，
 *    会话目录的写入者是工作台自己——摘要落盘/暂存稿滚动更新，全量解析会形成自反馈空转）
 *    + 手动重建索引顺带执行（全量）；
 *  - 缺失语义：本轮扫描没看到的影子行只打缺失标记、不删行（2026-12-19 用户决策：不设任何自动清理）；
 *  - 雷达未启用（worker 不存在）时跳过，只记日志。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SESSIONS_DIR, resolveNoteDir, getDefaultNoteRoot } from './note-layout';
import { parseFrontmatter, parseTimeline, summaryNoteMark, extractTopSummary, migrateSummaryNoteTimes, bodyHash, splitQuestionLines } from './radar-note-save';
import { parseCategory } from './radar-digest';
import { invalidateSummaryNotes } from './note-summaries';
import type { NoteImportEntry } from './radar-db';
import { upgradeLegacySummaryNotes } from './note-upgrade';
import { digestHost as agentRadar } from './digest-host';
import logger from '../services/logger';

/** fs.watch 变更防抖（ms）：合并 bursts，也给编辑器完成写盘与同步盘拉取留时间 */
const WATCH_DEBOUNCE_MS = 5_000;
/** 启动后台回填延迟：等 worker 就绪与首轮采集安定 */
const STARTUP_DELAY_MS = 60_000;
/** label「YYYY-MM-DD HH:mm · 原因」解析 */
const LABEL_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})(?:\s*·\s*(.+))?$/;

/** 「YYYY-MM-DD HH:mm」（本机时区）→ { ts, reason }；解析失败返回 null */
function matchLabel(s: string): { ts: number; reason: string } | null {
  const m = String(s || '').trim().match(LABEL_RE);
  if (!m) return null;
  const [y, mo, d] = String(m[1]).split('-').map(Number);
  const ts = new Date(y, mo - 1, d, Number(m[2]), Number(m[3])).getTime();
  return Number.isFinite(ts) ? { ts, reason: (m[4] || '').trim() } : null;
}

/** 解析单个会话文件为回填条目；结构不完整（缺 id/tool）返回 null */
export function parseSessionFile(abs: string): NoteImportEntry | null {
  let raw = '';
  try { raw = fs.readFileSync(abs, 'utf-8'); } catch { return null; }
  const parsed = parseFrontmatter(raw);
  if (!parsed) return null;
  const fm = parsed.fm;
  if (String(fm.type || '').trim() === 'chat-session') return null; // 统一目录里同放工作台自有对话摘要，不回填雷达影子索引
  const tool = String(fm.tool || '').trim();
  if (!tool) return null;  // 非会话正本（无工具线索）不回填
  let sessionId = String(fm.id || '').trim();
  if (!sessionId) {
    // 旧格式升级产物 id 为空：先反查本机库补真实锚（升级轮会回写文件，此处兜底 watcher 场景）；
    // 仍查不到 → 合成影子锚 `<短锚>-file`（sessionTag 取前 8 位仍是短锚，重摘定位/UI 跳转
    // 依旧锚定本文件）：库中没有该会话行时补一行 origin='file' 影子记录供档案页/检索消费；
    // 真实会话行日后出现（升级补全 id）后影子锚不再出现在 seenKeys，该行只被标记为缺失、不会删除（可能与真实行并存）。
    const tag = path.basename(abs).replace(/\.md$/i, '').split('-').pop() || '';
    const usable = !!tag && tag !== 'nosid';
    const hit = usable ? agentRadar.findSessionByTag(tool, tag) : null;
    sessionId = hit?.sessionId || (usable ? `${tag}-file` : '');
    if (!sessionId) return null;
  }
  const body = raw.slice(parsed.bodyStart);
  // 人工改过的文件：frontmatter 标志 或 正文 hash 对不上（与落盘端 saveSummaryNote 同口径）
  const humanEdited = fm.humanEdited === 'true' || (!!fm.hash && fm.hash !== bodyHash(body));
  const entries = parseTimeline(body);
  // 最新轮摘要卡 = 正文首段（UI 展示口径）；无时间线的旧格式退回最后一个时间线条目
  let summary = extractTopSummary(body);
  if (!summary && entries.length) summary = splitQuestionLines(entries[entries.length - 1].text).text;
  if (!summary) return null;
  const title = String(fm.title || '').trim();
  const originalTitle = String(fm.originalTitle || '').trim();
  const projectDir = String(fm.project || '').trim();
  const hasChatField = !!fm.chatTime;
  const fmCreatedTs = matchLabel(fm.created || '')?.ts || 0;
  const fileUpdatedTs = matchLabel(fm.updated || '')?.ts || 0;
  // AI 对话时间（原始 AI 会话时间）：新格式取 frontmatter.chatTime（兼容 summaryTime），
  // 旧格式取正文引用行「会话更新：…」或旧 created（旧版 created 实际存的就是会话时间）
  const bodyUpdated = body.match(/(?:会话更新|AI对话时间)：(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/)?.[1] || '';
  const chatTs = (matchLabel(fm.chatTime || fm.summaryTime || '')?.ts || 0)
    || (matchLabel(bodyUpdated)?.ts || 0)
    || (!hasChatField ? fmCreatedTs : 0)
    || fileUpdatedTs;
  const updatedTs = chatTs || fileUpdatedTs; // 会话最近活动时间（= AI 对话时间）
  const createdTs = hasChatField ? (chatTs || fileUpdatedTs) : (fmCreatedTs || chatTs); // 会话创建时间（近似）
  // 三个显式时间（见 radar-note-save.ts 头注释）：
  //   summaryAt = AI 对话时间；summaryCreatedAt = 摘要创建时间；summaryUpdatedAt = 摘要更新时间
  const summaryAt = chatTs || fileUpdatedTs;
  const summaryCreatedAt = hasChatField
    ? (fmCreatedTs || fileUpdatedTs || chatTs)
    : (fileUpdatedTs || chatTs); // 旧格式：created 是会话时间，last write(updated) 才是摘要创建时刻
  const summaryUpdatedAt = fileUpdatedTs || summaryCreatedAt || chatTs;
  const info = { tool, sessionId, title, originalTitle, projectDir, sourceUpdatedAt: updatedTs };
  return {
    tool,
    sessionId,
    projectDir,
    title,
    originalTitle,
    createdTs,
    updatedTs,
    summaryAt,
    summaryCreatedAt,
    summaryUpdatedAt,
    summary,
    category: parseCategory(summary),
    mark: summaryNoteMark(info, summary),
    humanEdited,
    rounds: entries.map((e) => {
      const m = matchLabel(e.label);
      // 补录轮只是「把库里的旧摘要写成文件」，闭合时间用会话时间，别把老会话算成今天闭合
      const isBackfill = m?.reason === '补录' || m?.reason === 'backfill';
      // 分块摘要的块带「> 问：」原始问题行：拆出来单独回填 questions 列，摘要卡正文不含它们
      const split = splitQuestionLines(e.text);
      return {
        no: e.no,
        label: e.label,
        text: split.text,
        closedTs: isBackfill ? (chatTs || m?.ts || 0) : (m?.ts || 0),
        reason: m?.reason || String(e.label || ''),
        questions: split.questions,
      };
    }),
  };
}

export interface NoteImportResult {
  ok: boolean;
  scanned: number;    // 扫到并解析成功的会话文件数
  skipped?: string;   // 环境性跳过原因（无笔记库 / 雷达未启用）
  error?: string;
}

/**
 * 扫描会话目录并解析成回填条目（只读磁盘，幂等；runNoteImport 与缺口报告共用）。
 * 返回条目 + seenKeys（工具/会话 id 组合，worker 端用它判断影子行是否消失）。
 */
function scanSessions(): { items: Array<{ file: string; entry: NoteImportEntry }>; entries: NoteImportEntry[]; seenKeys: string[] } {
  const items: Array<{ file: string; entry: NoteImportEntry }> = [];
  const entries: NoteImportEntry[] = [];
  const seenKeys: string[] = [];
  const dir = resolveNoteDir(SESSIONS_DIR);
  if (!dir || !fs.existsSync(dir)) return { items, entries, seenKeys };
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { /* 目录暂不可读 */ }
  for (const f of names) {
    const abs = path.join(dir, f);
    try { if (!fs.statSync(abs).isFile()) continue; } catch { continue; }
    const e = parseSessionFile(abs);
    if (!e) continue;
    items.push({ file: f, entry: e });
    entries.push(e);
    seenKeys.push(`${e.tool}/${e.sessionId}`);
  }
  return { items, entries, seenKeys };
}

/**
 * 执行一轮回填（幂等，可随时重入）。扫描与解析在主进程（小文件、毫秒级），
 * 落库统一发 worker（异步 fire-and-forget，新增/更新/清理明细由 worker 记日志）；
 * worker 不在线（雷达未启用）时静默跳过。
 */
export function runNoteImport(reason: string): NoteImportResult {
  const empty: NoteImportResult = { ok: true, scanned: 0 };
  try {
    const dir = resolveNoteDir(SESSIONS_DIR);
    if (!dir || !fs.existsSync(dir)) return { ...empty, skipped: '没有可用的笔记库会话目录' };
    const { entries, seenKeys } = scanSessions();
    // 目录没有可回填的文件也要跑一遍：影子文件可能已全部同步删除，这里只更新缺失标记（不删行）
    if (!agentRadar.importSessionNotes(entries, seenKeys)) {
      return { ...empty, scanned: entries.length, skipped: '雷达服务未运行' };
    }
    logger.info('[NoteImport] 会话文件回填已提交（%s）: 解析 %d 个文件（明细见 worker 日志）', reason, entries.length);
    return { ok: true, scanned: entries.length };
  } catch (e: any) {
    logger.warn('[NoteImport] 会话文件回填失败（%s）: %s', reason, e?.message || e);
    return { ok: false, scanned: 0, error: e?.message || String(e) };
  }
}

/** 缺口报告：会话正本文件存在、但 radar.db 里查不到对应会话行的文件 */
export interface SessionGap {
  scanned: number;   // 解析成功的会话文件数
  missing: Array<{ file: string; tool: string; sessionId: string }>;
}

/**
 * 只读缺口报告（=「笔记库有文件而 SQLite 没记录」的一类）：
 * 逐个会话文件比对 radar.db 的 radar_session 行，列出没有对应行的文件。
 */
export function reportSessionGap(): SessionGap {
  const empty: SessionGap = { scanned: 0, missing: [] };
  try {
    const { items } = scanSessions();
    const missing: SessionGap['missing'] = [];
    for (const it of items) {
      const row = agentRadar.sessionInfo(it.entry.tool, it.entry.sessionId);
      if (row) continue;
      missing.push({ file: it.file, tool: it.entry.tool, sessionId: it.entry.sessionId });
    }
    return { scanned: items.length, missing };
  } catch (e: any) {
    logger.warn('[NoteImport] 会话缺口报告失败: %s', e?.message || e);
    return empty;
  }
}

// ==================== fs.watch 增量 ====================

let changeHook: (() => void) | null = null;
/** 外部（后台 worker 入口）注入的文件变更通知：摘要目录有变动时通知主进程作废读取缓存 */
export function setNoteImportChangeHook(fn: (() => void) | null): void { changeHook = fn; }

let watcher: fs.FSWatcher | null = null;
let watchedDir: string | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;
/** watcher 防抖窗口内收集到的变更文件名（只回填这些，不做全量扫描） */
const pendingFiles = new Set<string>();

/**
 * 增量回填：只解析防抖窗口内变更的文件并提交 worker（不传 seenKeys → 不做缺失标记）。
 * 缺失标记（文件被删/同步盘清理）由启动/手动重建的全量扫描兜底。
 */
function runNoteImportIncremental(): void {
  const files = Array.from(pendingFiles);
  pendingFiles.clear();
  if (!files.length) return;
  try {
    const dir = resolveNoteDir(SESSIONS_DIR);
    if (!dir || !fs.existsSync(dir)) return;
    const entries: NoteImportEntry[] = [];
    for (const f of files) {
      const e = parseSessionFile(path.join(dir, f));
      if (e) entries.push(e);
    }
    // 统一会话目录里的工作台自有对话摘要不会解析出条目：直接返回，避免每次沉淀写入都打一条 0 文件的回填日志
    if (!entries.length) return;
    if (!agentRadar.importSessionNotes(entries)) return;   // 雷达未运行，静默跳过
    logger.info('[NoteImport] 会话文件增量回填（文件变更）: %d 个文件', entries.length);
  } catch (e: any) {
    logger.warn('[NoteImport] 会话文件增量回填失败: %s', e?.message || e);
  }
}

/**
 * 对会话目录开 fs.watch（幂等；目录/笔记库变更时重建 watcher）。
 * 防抖后执行一轮回填——本机编辑摘要保存、另一设备的会话文件同步进来都从这里回流索引。
 * watcher 挂掉只记日志，正确性由启动/手动触发兜底（与 kb-index 同策略）。
 */
export function ensureSessionWatch(): void {
  const dir = resolveNoteDir(SESSIONS_DIR);
  if (!dir) return;
  if (watcher && watchedDir === dir) return;
  stopSessionWatch();
  try {
    watchedDir = dir;
    watcher = fs.watch(dir, (_event, filename) => {
      // 摘要文件有变动（本机落盘 / 人工编辑 / 他机同步进来）：读取层缓存作废，页面下次读取重新校验目录
      invalidateSummaryNotes();
      try { changeHook?.(); } catch { /* ignore */ }
      if (filename && !String(filename).toLowerCase().endsWith('.md')) return;
      if (filename) pendingFiles.add(String(filename));
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => { debounceTimer = null; runNoteImportIncremental(); }, WATCH_DEBOUNCE_MS);
    });
    watcher.on('error', (e: any) => {
      logger.warn('[NoteImport] fs.watch 失效，后续靠启动/手动触发兜底: %s', e?.message || e);
      stopSessionWatch();
    });
    logger.info('[NoteImport] 会话目录 watcher 已就绪: %s', dir);
  } catch (e: any) {
    logger.warn('[NoteImport] fs.watch 建立失败: %s', e?.message || e);
    watcher = null;
    watchedDir = null;
  }
}

export function stopSessionWatch(): void {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
  if (watcher) { try { watcher.close(); } catch { /* 已关闭 */ } }
  watcher = null;
  watchedDir = null;
  pendingFiles.clear();
}

/** 启动后台首轮回填：先做存量旧格式结构升级，再建 watcher 并回填索引（延迟避开启动关键路径） */
export function startNoteImport(): void {
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = setTimeout(() => {
    startupTimer = null;
    // 结构升级先行：升级后的文件才带 frontmatter，索引回填才能识别（失败不影响回填）
    try { upgradeLegacySummaryNotes('启动'); } catch (e: any) { logger.warn('[NoteUpgrade] 启动升级失败: %s', e?.message || e); }
    // 三时间字段迁移：给存量摘要补上 created(摘要创建)/updated(摘要更新)/chatTime(AI对话时间)
    try { migrateSummaryNoteTimes('启动'); } catch (e: any) { logger.warn('[RadarDigest] 摘要时间字段迁移失败: %s', e?.message || e); }
    ensureSessionWatch();
    runNoteImport('启动');
  }, STARTUP_DELAY_MS);
}

/**
 * 按会话短 id 定位落盘正本文件（目录里找 `-<短id>.md`，幂等定位规则与 radar-note-save 一致）。
 * 返回 { rel, fileName }（rel 为笔记库内相对路径，跳笔记视图打开用）；找不到返回 null。
 */
export function findSummaryNoteFile(sessionId: string): { rel: string; fileName: string } | null {
  const dir = resolveNoteDir(SESSIONS_DIR);
  if (!dir) return null;
  const tag = String(sessionId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  if (!tag) return null;
  try {
    const cands = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(`-${tag.toLowerCase()}.md`));
    const hit = cands.find((f) => {
      try {
        const p = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf-8'));
        return !!p && String(p.fm.type || '').trim() !== 'chat-session'; // 跳过同目录的工作台自有对话摘要
      } catch { return false; }
    });
    if (!hit) return null;
    const root = getDefaultNoteRoot();
    if (!root) return null;
    return {
      rel: path.relative(root, path.join(dir, hit)).replace(/\\/g, '/'),
      fileName: hit,
    };
  } catch { return null; }
}
