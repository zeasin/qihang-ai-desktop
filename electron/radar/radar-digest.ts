/**
 * 雷达提炼层②：AI 会话摘要（主进程）——问题分组 + 分问题卡片流水线（2027-01-01）。
 *
 * 为什么不是简单的分块：一场会话常包含多个互不相同的问题（如售后页里连续处理了按钮归属、
 * 字段、排序、页面重构等六七个问题），机械按 10 轮 / 9000 字切块会把多个问题塞进一块，
 * 块卡只能揉成一句，顶层归并也只能按段号而不是按问题来写。
 * 现在的流水线：
 *  - 问题分组（ensureProblemGroups）：把用户轮次（类型 / 时间 / 原话）交给 AI 按「问题」预分组——
 *    同一问题的追问 / 确认 / 修复归一组，不同具体问题即使同领域也分开；输出必须严格覆盖全部轮次、
 *    每组连续，否则重试后回退分块规则的启发式分组。分组只取决于用户侧信息，按指纹缓存（内存 + 磁盘），
 *    轮次没变时不调 AI；仅 AI 输出 / 工具调用增加不会触发重新分组；
 *  - 分段（planProblemRounds）：同一问题内部再按强制边界 / ≥30 分钟间隔 / 预算拆段（共用问题号与标题）；
 *  - map（problemCardPrompt）：每个闭合段 → 一张 7 段「问题卡片」（带问题标题 / 用户诉求 / 做了什么 /
 *    关键决策 / 涉及文件 / 结果与遗留）；段指纹（问题号:标题|段号|边界+转写）没变且模型未换 → 复用；
 *  - reduce（reducePrompt）：按问题清单逐问题编号对齐（①②③…），同问题多段合并、不同问题绝不合并；
 *    多问题时 validateTopCard 校验「做了什么」条目数 ≥ 问题数，不合格重试；段数 > 25 或输入 > 24K
 *    先做中间归并；
 *  - 每张卡片过校验（问题卡 7 段齐全 / 顶层五段齐全 + 非超时半截稿 / 不相对旧稿塌缩），重试 ≤3 次；
 *    问题卡仍失败 → 归并时改喂该段原文且不落该段（下次触发自动补）；顶层仍失败 → 分段卡照常落库、
 *    顶层保留旧稿、不写 digest_mark；
 *  - 落库：radar_session_round 整体替换（round_no = 段序号 = 笔记 R{N}，带指纹 / 模型 / 首末时刻 /
 *    用户原始问题），radar_session.summary = 顶层卡片，digest_mark = 版本|模型|分组指纹|各段指纹|尾巴指纹|消息数；
 *  - 落盘：笔记文件的时间线从库里的轮次重建（每段「> 问：原始问题」+ 该段问题卡片）。
 *
 * 触发源不变（实时收口 / 采集写入 / 活跃巡检 / 手动刷新 / 存档 / 日界 / 补摘扫描 / 手动重摘 / 批量），
 * 统一经串行队列进 digestSession；digest_mark 一致 = 已是最新，直接跳过（续跑 / 重启零成本）。
 * 全量重摘走独立并发池 runDigestAll（与实时队列以会话级 in-flight 锁互斥），可取消、可续跑。
 * 人工改过的笔记文件：自动摘要整体跳过该会话（保护是粘性的），只有显式「重新生成摘要」才覆盖。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { digestHost as agentRadar } from './digest-host';
import type { SessionRow } from './radar-db';
import { generateWithPiMeta } from '../services/ai-generate';
import { reportSummaryNote, backfillSummaryNotes, humanEditedNoteFile, timelineFromDb, type SummaryNoteInfo } from './radar-note-save';
import { hasSummaryNotesDir, summariesFromNotes } from './note-summaries';
import { MENG_TIDE_TOOL } from './note-layout';
import { radarDataDir } from './radar-config';
import {
  DIGEST_PROMPT_VERSION, CARD_MAX_CHARS, CHUNK_CARD_MAX_CHARS,
  buildTurns, turnsOfChunk, chunkTranscript, chunkFingerprint, chunkQuestions, fingerprint,
  validateCard, validateProblemCard, validateTopCard, reducePrompt, reduceInputChars, foldGroups, fmtClockRange, composeTopFromSections,
  groupTurnsPrompt, parseProblemGroups, isValidGrouping, fallbackProblemGroups, planProblemRounds, problemCardPrompt,
  type DigestMessage, type Turn, type ProblemGroup, type ProblemRound, type CardCheck, type ReduceInputSection, type SessionBrief,
} from './digest-chunks';
import logger from '../services/logger';
import * as appConfig from '../services/app-config';

const MIN_SCORE = 3;          // 价值分门槛（computeValueScore 0-5）
const PROCESS_DELAY_MS = 20_000;  // 收口后延迟：给 ingest 一轮时间把末尾消息采完
const BACKFILL_STARTUP_DELAY_MS = 90_000;  // 启动补摘延迟：等 worker 首轮采集写完最新会话
const BACKFILL_INTERVAL_MS = 6 * 3_600_000;  // 兜底补摘间隔
const REALTIME_MIN_INTERVAL_MS = 30 * 60_000; // 实时摘要的会话级最小间隔（冷却期内新增攒着，下次一起刷）
/** 活跃会话巡检间隔：持续 running 的会话几乎不出现 idle 事件，每 5 分钟扫一遍达标且有新增的活跃会话 */
const ROLLING_PATROL_INTERVAL_MS = 5 * 60_000;
/** 采集轮写入新消息后的实时摘要合并窗口：一次采集轮里写进来的会话先攒 20 秒一起入队 */
const INGEST_DIGEST_DEBOUNCE_MS = 20_000;
/** 巡检兜底的回溯窗口：只捞 24 小时内更新的会话（更老的积压由补摘扫描负责） */
const RECENT_DIGEST_WINDOW_MS = 24 * 3_600_000;
const DIGEST_FAILURE_LIMIT = 3;
const DIGEST_FAILURE_COOLDOWN_MS = 30 * 60_000;
const ROUND_WINDOW_MS = 7 * 86_400_000;      // 常规轮次回溯窗（非冻结会话）
const BOOTSTRAP_WINDOW_MS = 3650 * 86_400_000; // 引导期全量回溯窗（10 年 ≈ 不设限）
/** 轮次闭合引导：功能上线后的补摘扫描不设时间窗、全量回溯历史积压会话；
 *  一轮扫到 0 才落标记（消化完才算完成，防止重启丢队列后历史积压永远扫不到） */
const ROUNDS_BOOTSTRAP_KEY = 'roundsBootstrapDone';

/** 单次卡片生成的硬超时：分块后每次输入都在 12K 字以内，2 分钟足够 */
const CARD_TIMEOUT_MS = 120_000;
/** 卡片校验重试次数（每次重试都是一次完整调用） */
const CARD_RETRIES = 3;
const CHUNK_CARD_MIN_CHARS = 60;    // 块卡最短长度（一两轮的小块五段都很短）
const TOP_CARD_MIN_CHARS = 100;     // 顶层卡片最短长度
const FOLD_SECTION_LIMIT = 25;      // 归并输入段数超过它先做中间归并
const FOLD_INPUT_CHARS = 24_000;    // 归并输入字数超过它先做中间归并
const FOLD_GROUP_CHARS = 12_000;    // 中间归并每组上限
const DIGEST_ALL_CONCURRENCY = 3;   // 全量重摘并发数

/** 从摘要卡解析「会话类型」落 category 列（档案页筛选用），解析不到返回空串 */
export function parseCategory(summary: string): string {
  const m = String(summary || '').match(/\*\*会话类型\*\*[：:]?\s*(\S+)/);
  const c = (m ? m[1] : '').replace(/\*\*/g, '').trim();
  return c.slice(0, 20);
}

// ==================== 队列与触发 ====================

interface DigestTask {
  key: string;
  tool: string;
  sessionId: string;
  at: number;
  mode: DigestMode;
  force?: boolean;
  refresh?: boolean;
}

/**
 * 摘要触发分两种（相结合）：
 *  - realtime：会话收口（idle）/ 采集写入 / 活跃巡检触发——末块不强制闭合，进行中的尾巴原文参与归并；
 *  - finalize：手动存档立即，或补摘扫描发现「工作已结束于今天之前」（日界/搁置兜底）时把尾巴闭成一块。
 * 两种都走同一条 map/reduce 流水线，区别只在末块是否闭合与门槛。
 */
type DigestMode = 'realtime' | 'finalize';

const queue: DigestTask[] = [];
const queued = new Set<string>();
let chain: Promise<void> = Promise.resolve();
let started = false;
let consecutiveDigestFailures = 0;
let digestCircuitOpenUntil = 0;

export function startRadarDigest(): void {
  if (started) return;
  started = true;
  // 实时摘要：收口触发（digestSession 内 gate）；
  // 轮次闭合（存档立即 / 日界 / 搁置兜底）靠下面的补摘周期扫到
  agentRadar.onStateEvents((events) => {
    if (!agentRadar.isEnabled()) return;
    for (const e of events) {
      if (e.state !== 'idle') continue;
      enqueue(e.tool, e.sessionId, false, 'realtime');
    }
    if (queue.length) void pump();
  });
  // 采集轮一写入新消息就排实时摘要：雷达探到对话有新动态时不等 3 分钟静默的 idle 事件，
  // 攒 INGEST_DIGEST_DEBOUNCE_MS 后入队；冷却/价值分/静音等门槛仍由 digestSession 统一把关。
  agentRadar.onRound((stat) => {
    if (!agentRadar.isEnabled()) return;
    const hits: { tool: string; sessionId: string }[] = [];
    for (const t of stat?.tools || []) {
      for (const id of t.writtenIds || []) hits.push({ tool: t.tool, sessionId: id });
    }
    if (hits.length) scheduleIngestDigest(hits);
  });
  setTimeout(() => runBackfill('启动'), BACKFILL_STARTUP_DELAY_MS);
  setInterval(() => runBackfill('定时'), BACKFILL_INTERVAL_MS);
  // 活跃会话巡检：持续 running 的会话等不到 idle 事件，靠它定期补刷
  setTimeout(() => patrolActiveSessions(), 60_000);
  setInterval(() => patrolActiveSessions(), ROLLING_PATROL_INTERVAL_MS);
  logger.info('[RadarDigest] 摘要编排器已启动（分块摘要；实时：收口 + 活跃会话每 %s 分钟巡检 + 采集写入即触发；闭合：存档立即/日界/补摘扫描；补摘：启动%ss 后 + 每 %sh）',
    ROLLING_PATROL_INTERVAL_MS / 60_000, BACKFILL_STARTUP_DELAY_MS / 1000, BACKFILL_INTERVAL_MS / 3_600_000);
}

/** 采集写入触发的实时摘要待办（攒 20 秒一起入队；从首次写入起算，不因连续写入一直往后拖） */
const ingestDigestPending = new Map<string, { tool: string; sessionId: string }>();
let ingestDigestTimer: NodeJS.Timeout | null = null;

function scheduleIngestDigest(hits: { tool: string; sessionId: string }[]): void {
  for (const h of hits) ingestDigestPending.set(`${h.tool}/${h.sessionId}`, h);
  if (ingestDigestTimer) return;
  ingestDigestTimer = setTimeout(() => {
    ingestDigestTimer = null;
    const batch = [...ingestDigestPending.values()];
    ingestDigestPending.clear();
    for (const h of batch) enqueue(h.tool, h.sessionId, true, 'realtime');
    if (batch.length) void pump();
  }, INGEST_DIGEST_DEBOUNCE_MS);
}

/**
 * 活跃会话巡检：扫 state=running、有新增消息、未冻结未静音、价值分达标、距上次摘要已过冷却期的会话，
 * 直接入队实时摘要（免 20s 延迟，数据已采集在库）。另补一路「近期新增但已不在 running」的会话
 * （启动前已收口、桌面端收口等无 idle 事件的情形），窗口 24 小时。返回本次入队的会话数。
 */
export function patrolActiveSessions(): number {
  if (!agentRadar.isEnabled()) return 0;
  let rows: SessionRow[] = [];
  try {
    rows = agentRadar.sessionsNeedingRollingRefresh(MIN_SCORE, REALTIME_MIN_INTERVAL_MS, 200);
    rows = rows.concat(agentRadar.sessionsNeedingRecentRealtime(MIN_SCORE, RECENT_DIGEST_WINDOW_MS, REALTIME_MIN_INTERVAL_MS, 200) || []);
  } catch { return 0; }
  const seen = new Set<string>();
  let n = 0;
  for (const r of rows) {
    if (!r?.tool || !r?.sessionId) continue;
    const key = `${r.tool}/${r.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    enqueue(r.tool, r.sessionId, true, 'realtime');
    n++;
  }
  if (n) logger.info('[RadarDigest] 活跃会话巡检：入队 %s 个会话摘要刷新', n);
  return n;
}

/** 其他智能体（审批层）的回合收口事件 → 雷达工具名映射 */
const APPROVER_AGENT_TOOL: Record<string, string> = {
  claude: 'claude-code', dsh: 'dsh', opencode: 'opencode', pi: 'pi',
};

/**
 * 审批层回合收口（精确信号）接入摘要：claude-code 等外部会话在 Stop hook 上报 task-done 时
 * 立即按 realtime 入队（仍有 20 秒采集收尾延迟），不再等 3 分钟静默。冷却期内的入队由 digestSession 挂定时器补一次。
 */
export function notifyAgentTurnDone(agent: string, sessionId: string): void {
  const tool = APPROVER_AGENT_TOOL[String(agent || '').trim()];
  const sid = String(sessionId || '').trim();
  if (!tool || !sid || !agentRadar.isEnabled()) return;
  // 托管会话 / 未采集的会话（雷达库里没有这一行）直接跳过，不占队列
  if (!agentRadar.sessionInfo(tool, sid)) return;
  enqueue(tool, sid, false, 'realtime');
  void pump();
}

function runBackfill(reason: string): void {
  if (Date.now() < digestCircuitOpenUntil) return;
  // 存量补落盘先行：把补摘扫描永远够不到的断链会话（旧冻结存档 / 出窗老会话）补成正本
  //（幂等：指纹/文件在即跳过）
  try {
    const stock = backfillSummaryNotes();
    if (stock.written || stock.marked || stock.failed) {
      logger.info('[RadarDigest] 存量摘要补落盘（%s）: 扫描 %s 条，新建 %s，补指纹 %s，补快照 %s，失败 %s',
        reason, stock.checked, stock.written, stock.marked, stock.snapshots, stock.failed);
    }
  } catch (e: any) {
    logger.warn('[RadarDigest] 存量摘要补落盘失败（%s）: %s', reason, e?.message || e);
  }
  try {
    const n = backfillSummaries();
    if (n) logger.info('[RadarDigest] 自动补摘入队 %s 个会话（%s）', n, reason);
  } catch (e: any) {
    logger.warn('[RadarDigest] 自动补摘失败（%s）: %s', reason, e?.message || e);
  }
}

function pump(): Promise<void> {
  chain = chain.then(processNext).catch(() => {});
  return chain;
}

/** 实时摘要被冷却拦截的会话 → 冷却到期后兜底补一次（同一会话只挂一个定时器，去重） */
const realtimeRetryTimers = new Map<string, NodeJS.Timeout>();
function scheduleRealtimeRetry(tool: string, sessionId: string, delayMs: number): void {
  const key = `${tool}/${sessionId}`;
  if (realtimeRetryTimers.has(key)) return;
  const t = setTimeout(() => {
    realtimeRetryTimers.delete(key);
    if (!agentRadar.isEnabled()) return;
    enqueue(tool, sessionId, true, 'realtime');
    void pump();
  }, delayMs);
  realtimeRetryTimers.set(key, t);
}

/** 入队（按「模式/工具/会话」去重 + 唤醒队列）；immediate=true 免 20s 延迟（补摘时数据早已采完）
 *  force=true = 显式「重新生成摘要」：免全部门槛、覆盖人工修改；refresh=true = 手动「立即更新摘要」：只绕过冷却与价值分门槛 */
function enqueue(tool: string, sessionId: string, immediate: boolean, mode: DigestMode, force = false, refresh = false): void {
  if (!force && !refresh && Date.now() < digestCircuitOpenUntil) return;
  const key = `${mode}/${tool}/${sessionId}`;
  if (queued.has(key)) return;
  queued.add(key);
  queue.push({ key, tool, sessionId, at: Date.now() - (immediate ? PROCESS_DELAY_MS : 0), mode, force, refresh });
}

/**
 * 存量补摘要：两路入队——①「已终结但没摘要 / 摘要后新内容 ≥2 条」的会话；
 * ② 未闭合轮次的会话（最后一块之后还有内容且工作结束于今天之前：日界闭合/搁置兜底）。
 * 供雷达页手动触发 + 启动/定时自动触发。返回本次入队的数量（含重复计数，去重在 enqueue）。
 */
export function backfillSummaries(): number {
  if (!agentRadar.isEnabled()) return 0;
  const rows = agentRadar.sessionsNeedingSummary(MIN_SCORE, 200);
  for (const r of rows) enqueue(r.tool, r.sessionId, true, 'finalize');
  let unclosed = 0;
  try {
    // 引导机制：首次扫描（游标未写）全量回溯历史积压，让断点续接/项目记忆/定稿检索开箱有货；
    // 跑完写标记，此后走常规 7 天窗口（今天仍活跃的等明天日界闭合）
    const bootstrapped = !!appConfig.getConfig(ROUNDS_BOOTSTRAP_KEY);
    const rounds = agentRadar.sessionsWithUnclosedRounds(
      MIN_SCORE, 500, bootstrapped ? ROUND_WINDOW_MS : BOOTSTRAP_WINDOW_MS);
    for (const r of rounds) enqueue(r.tool, r.sessionId, true, 'finalize');
    unclosed = rounds.length;
    if (!bootstrapped) {
      // 引导标记收敛：等历史积压真正消化完（一轮扫描扫不到未闭合会话）才落标记，
      // 否则应用重启清空队列后出窗的历史会话永远扫不到
      if (unclosed) {
        logger.info('[RadarDigest] 轮次闭合引导：全量回溯扫描到 %s 个未闭合会话（消化完毕前不落引导标记）', unclosed);
      } else {
        appConfig.saveConfig({ roundsBootstrapDone: true });
        logger.info('[RadarDigest] 轮次闭合引导完成：历史积压已清零，此后走 %s 天窗口', ROUND_WINDOW_MS / 86_400_000);
      }
    }
  } catch { /* 轮次表未迁移（只读连接早于 worker 迁移打开）时跳过 */ }
  if (queue.length) void pump();
  if (rows.length || unclosed) logger.info('[RadarDigest] 存量补摘要入队 %s 个会话（含未闭合轮次 %s 个）', rows.length + unclosed, unclosed);
  return rows.length + unclosed;
}

/**
 * 轮次闭合前置（昨日简报生成前调用）：把未闭合轮次立即入队（immediate 免 20s 延迟）
 * 并等待串行队列消化完成（带超时兜底，超时不阻塞简报）。返回本次入队的会话数。
 */
export async function flushRoundClosures(timeoutMs = 90_000): Promise<number> {
  if (!agentRadar.isEnabled()) return 0;
  let n = 0;
  try {
    const rows = agentRadar.sessionsWithUnclosedRounds(MIN_SCORE, 200);
    for (const r of rows) enqueue(r.tool, r.sessionId, true, 'finalize');
    n = rows.length;
  } catch { /* 轮次表未就绪时跳过 */ }
  if (!n) return 0;
  void pump();
  await Promise.race([chain, new Promise<void>((r) => setTimeout(r, timeoutMs))]);
  return n;
}

/** 手动存档后即时入队终稿摘要（走正常 20s 延迟：给 worker 写 frozen 标记和 ingest 收尾留时间） */
export function requestDigest(tool: string, sessionId: string): void {
  if (!agentRadar.isEnabled()) return;
  enqueue(String(tool || ''), String(sessionId || ''), false, 'finalize');
  void pump();
}

/** 手动强制重摘（详情页「重新生成摘要」）：免门槛（静默期/价值分/muted/人工修改保护/指纹）全文重摘 */
export function requestDigestForce(tool: string, sessionId: string): void {
  enqueue(String(tool || ''), String(sessionId || ''), true, 'finalize', true);
  void pump();
}

/**
 * 手动「立即更新摘要」（摘要页/会话页按钮）：绕过 30 分钟冷却与价值分门槛，尾巴不强制闭合。
 * 与 requestDigestForce 的区别：后者是显式重建（覆盖人工修改、无视指纹），语义偏重、用于纠错。
 */
export function requestDigestRefresh(tool: string, sessionId: string): void {
  if (!agentRadar.isEnabled()) return;
  enqueue(String(tool || ''), String(sessionId || ''), true, 'realtime', false, true);
  void pump();
}

/**
 * 批量强制重摘（摘要视图按筛选范围「批量重摘」）：对当前筛选命中的摘要会话逐条免门槛全文重摘。
 * 走同一串行队列；单批最多 200 条（与摘要分页上限一致）。返回本次实际入队的条数。
 */
export function requestDigestForceBatch(opts: { tool?: string; q?: string; category?: string; date?: string } = {}): number {
  if (!agentRadar.isEnabled()) return 0;
  // 筛选范围与摘要页一致：直接按笔记库正本 md 命中的摘要会话入队（没有笔记库时才用 radar.db）
  const rows = hasSummaryNotesDir()
    ? summariesFromNotes({
        tool: opts.tool || undefined,
        q: opts.q || undefined,
        category: opts.category || undefined,
        date: opts.date || undefined,
        page: 1,
        pageSize: 200,
      }).rows
    : agentRadar.summaries({
        tool: opts.tool || undefined,
        q: opts.q || undefined,
        category: opts.category || undefined,
        date: opts.date || undefined,
        page: 1,
        pageSize: 200,
      }).rows;
  // MengTide 自有对话摘要（AI对话/）不归雷达队列重摘：由 chat-digest 处理（main 里单独分流）
  const radarRows = rows.filter((r: any) => String(r.tool || '') !== MENG_TIDE_TOOL);
  for (const r of radarRows) enqueue(r.tool, r.sessionId, true, 'finalize', true);
  void pump();
  logger.info('[RadarDigest] 批量强制重摘入队 %s 个会话（筛选 tool=%s q=%s category=%s）',
    radarRows.length, opts.tool || '-', opts.q || '-', opts.category || '-');
  return radarRows.length;
}

/** 循环消化队列直到取空；处理中新入队的任务也会被顺带取走，调用方 pump 一次即可 */
async function processNext(): Promise<void> {
  for (;;) {
    const task = queue.shift();
    if (!task) { queued.clear(); return; }
    queued.delete(task.key);
    if (!task.force && !task.refresh && Date.now() < digestCircuitOpenUntil) continue;
    try {
      // 延迟到 ingest 把末尾消息采完再读数据（补摘要的场景也顺延 20s，无伤大雅）
      const wait = PROCESS_DELAY_MS - (Date.now() - task.at);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const out = await digestSession(task.tool, task.sessionId, {
        force: task.force === true, refresh: task.refresh === true, final: task.mode === 'finalize',
      });
      // busy = 全量重摘作业正在处理这个会话，由它完成
      consecutiveDigestFailures = out.status === 'failed' ? consecutiveDigestFailures + 1 : 0;
      if (out.status === 'failed') {
        logger.warn('[RadarDigest] 摘要失败 %s/%s: %s', task.tool, task.sessionId.slice(0, 24), String(out.reason || '').slice(0, 120));
      }
    } catch (e: any) {
      consecutiveDigestFailures++;
      logger.warn('[RadarDigest] 摘要异常 %s/%s: %s', task.tool, task.sessionId.slice(0, 24), String(e?.message || e).slice(0, 120));
    }
    if (consecutiveDigestFailures >= DIGEST_FAILURE_LIMIT) {
      const dropped = queue.length;
      digestCircuitOpenUntil = Date.now() + DIGEST_FAILURE_COOLDOWN_MS;
      queue.length = 0;
      queued.clear();
      logger.warn(
        '[RadarDigest] 连续 %s 次摘要失败，自动摘要熔断 %s 分钟（丢弃待重试 %s 个）；请检查会话摘要模型配置',
        consecutiveDigestFailures, DIGEST_FAILURE_COOLDOWN_MS / 60_000, dropped,
      );
    }
  }
}

// ==================== 分块摘要流水线 ====================

export interface DigestOptions {
  /** 显式「重新生成摘要」：免全部门槛、覆盖人工修改、无视 digest_mark、不做防塌缩 */
  force?: boolean;
  /** 全量重摘：同 force 的门槛语义，但 digest_mark 命中仍跳过（续跑零成本） */
  regen?: boolean;
  /** 手动「立即更新摘要」：只绕过冷却与价值分门槛 */
  refresh?: boolean;
  /** 末块按闭合处理（存档 / 日界 / 手动 / 简报前） */
  final?: boolean;
  /** 成功后同步刷新存档终稿（全量重摘） */
  refreshArchive?: boolean;
}

export interface DigestOutcome {
  /** done=写了新摘要；skipped=无需处理（冷却/指纹一致）；noop=门槛拦截；failed=顶层卡片没出来；human-edited=人工修改保护；busy=另一路正在处理 */
  status: 'done' | 'skipped' | 'noop' | 'failed' | 'human-edited' | 'busy';
  reason?: string;
  /** 闭合块数 */
  chunks?: number;
  /** 本次实际调 AI 生成的块卡数 */
  mapped?: number;
  /** 块卡生成失败（归并时喂了原文）的块数 */
  failedChunks?: number;
  calls?: number;
  cardChars?: number;
  noteError?: string;
}

interface RoundRow {
  roundNo: number; fromMsg: number; toMsg: number; summary: string; reason: string; closedAt: number;
  fingerprint: string; model: string; fromTs: number; toTs: number; questions: string[];
}

interface PreparedChunk { chunk: ProblemRound; turns: Turn[]; lines: string[]; fp: string }

/** 会话级 in-flight 锁：实时队列与全量重摘并发池不撞同一个会话 */
const inflight = new Set<string>();
const humanEditedLogged = new Set<string>();

export function digestSession(tool: string, sessionId: string, opts: DigestOptions = {}): Promise<DigestOutcome> {
  const key = `${tool}/${sessionId}`;
  if (inflight.has(key)) return Promise.resolve({ status: 'busy' });
  inflight.add(key);
  return runDigest(tool, sessionId, opts).finally(() => inflight.delete(key));
}

/** digest_mark：提示词版本 | 模型 | 轮次分组指纹 | 已落库段的指纹 | 尾巴指纹 | 消息数。任一变化 = 不是最新 */
function buildMark(model: string, groupSig: string, chunkFps: string[], tailFp: string, msgCount: number): string {
  return [DIGEST_PROMPT_VERSION, model, groupSig, chunkFps.join(','), tailFp || '', String(msgCount)].join('|');
}

// ==================== 问题分组（AI 预分组 + 缓存 + 兜底） ====================
const GROUP_BATCH_TURNS = 80;   // 单次分组调用最多喂多少条用户轮次
const GROUP_TIMEOUT_MS = 60_000;
const GROUP_RETRIES = 2;
const GROUP_CACHE_MAX = 64;
const groupCache = new Map<string, { sig: string; groups: ProblemGroup[] }>();

/** 分组只取决于用户侧信息（轮次类型 / 提问时刻 / 用户原话）：仅新增 AI 输出或工具调用不会触发重新分组 */
function turnsGroupSig(turns: Turn[]): string {
  return fingerprint(turns.map((t) => `${t.kind}|${t.startTs}|${t.userText}`).join('\n'));
}

function groupCacheFile(tool: string, sessionId: string): string {
  return path.join(radarDataDir(), 'digest-groups', `${fingerprint(`${tool}/${sessionId}`)}.json`);
}

function rememberGroups(tool: string, sessionId: string, sig: string, groups: ProblemGroup[]): void {
  const key = `${tool}/${sessionId}`;
  groupCache.set(key, { sig, groups });
  if (groupCache.size > GROUP_CACHE_MAX) {
    const first = groupCache.keys().next().value;
    if (first) groupCache.delete(first);
  }
  try {
    const file = groupCacheFile(tool, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ sig, groups }), 'utf-8');
  } catch { /* 缓存写失败不影响摘要 */ }
}

/** 读分组缓存（内存 → 磁盘）：重启后轮次没变时分组仍可复用，digest_mark 校验零 AI 成本 */
function loadCachedGroups(tool: string, sessionId: string, sig: string, turnCount: number): ProblemGroup[] | null {
  const key = `${tool}/${sessionId}`;
  const mem = groupCache.get(key);
  if (mem && mem.sig === sig && isValidGrouping(mem.groups, turnCount)) return mem.groups;
  try {
    const file = groupCacheFile(tool, sessionId);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (raw && raw.sig === sig && isValidGrouping(raw.groups, turnCount)) {
      groupCache.set(key, { sig, groups: raw.groups });
      return raw.groups;
    }
  } catch { /* 缓存损坏按无缓存处理 */ }
  return null;
}

/**
 * 确保拿到当前轮次的问题分组：
 *  - 轮次没变（指纹一致）→ 直接复用缓存的分组，不调 AI；
 *  - 否则调 AI 按「问题」预分组（长会话按 80 轮一批），输出必须严格覆盖全部轮次且每组连续，不合格重试；
 *  - 仍失败 → 回退到分块规则的启发式分组（不写缓存，下次触发会再试 AI）。
 */
async function ensureProblemGroups(
  tool: string, sessionId: string, turns: Turn[], groupSig: string, brief: SessionBrief, digestModel: string, calls: { n: number },
): Promise<ProblemGroup[]> {
  const cached = loadCachedGroups(tool, sessionId, groupSig, turns.length);
  if (cached) return cached;
  if (turns.length <= 1) {
    const groups = fallbackProblemGroups(turns);
    if (groups.length) rememberGroups(tool, sessionId, groupSig, groups);
    return groups;
  }
  const totalBatches = Math.ceil(turns.length / GROUP_BATCH_TURNS);
  const all: ProblemGroup[] = [];
  let reason = '';
  for (let bi = 0; bi < totalBatches; bi++) {
    const start = bi * GROUP_BATCH_TURNS;
    const slice = turns.slice(start, start + GROUP_BATCH_TURNS);
    const prompt = groupTurnsPrompt(brief, slice, { index: bi, total: totalBatches });
    let got: ProblemGroup[] | null = null;
    for (let attempt = 1; attempt <= GROUP_RETRIES; attempt++) {
      calls.n++;
      try {
        const r = await generateWithPiMeta({
          prompt, sessionId: `radar_group_${groupSig}_${bi}_${attempt}_${Date.now()}`, modelPattern: digestModel || undefined,
          timeoutMs: GROUP_TIMEOUT_MS, releaseAfterRun: true,
        });
        if (r.incomplete) { reason = '分组超时'; }
        else {
          const parsed = parseProblemGroups(r.text, slice.length, start);
          if (parsed.ok) { got = parsed.groups; break; }
          reason = parsed.reason;
        }
      } catch (e: any) {
        reason = String(e?.message || e).slice(0, 120);
      }
      logger.info('[RadarDigest] 问题分组第 %s 批第 %s 次输出拒收：%s', bi + 1, attempt, reason);
    }
    if (!got) {
      logger.warn('[RadarDigest] 问题分组失败，回退按分块规则切分（%s/%s）: %s', tool, sessionId.slice(0, 24), reason || '校验失败');
      return fallbackProblemGroups(turns);
    }
    all.push(...got);
  }
  if (!isValidGrouping(all, turns.length)) {
    logger.warn('[RadarDigest] 问题分组拼接校验失败，回退按分块规则切分（%s/%s）', tool, sessionId.slice(0, 24));
    return fallbackProblemGroups(turns);
  }
  all.sort((a, b) => a.turnIndexes[0] - b.turnIndexes[0]);
  rememberGroups(tool, sessionId, groupSig, all);
  return all;
}

async function runDigest(tool: string, sessionId: string, opts: DigestOptions): Promise<DigestOutcome> {
  const force = !!opts.force || !!opts.regen;
  const refresh = !!opts.refresh;
  const info: any = agentRadar.sessionInfo(tool, sessionId);
  if (!info) return { status: 'noop', reason: 'no-session' };
  const msgCount = Number(info.messageCount) || 0;
  const frozen = !!info.frozen;
  const final = !!opts.final || force || frozen;
  const todayStart = new Date().setHours(0, 0, 0, 0);
  if (!force) {
    // 人工标记无价值的会话不进摘要
    if (Number(info.muted) === 1) return { status: 'noop', reason: 'muted' };
    // 价值分门槛：手动「立即更新摘要」绕过
    if (!refresh && (info.valueScore ?? 0) < MIN_SCORE) return { status: 'noop', reason: 'low-score' };
    if (!final) {
      // 实时摘要限频：同一会话两次摘要至少间隔 REALTIME_MIN_INTERVAL_MS；冷却期内的新增不丢——
      // 下次摘要覆盖全部新增，会话停下时由 scheduleRealtimeRetry 兜底补最后一次
      const lastAt = Number(info.summaryUpdatedAt) || 0;
      const since = Date.now() - lastAt;
      if (!refresh && lastAt > 0 && since < REALTIME_MIN_INTERVAL_MS) {
        scheduleRealtimeRetry(tool, sessionId, REALTIME_MIN_INTERVAL_MS - since);
        return { status: 'skipped', reason: 'cooldown' };
      }
    } else if (!frozen && (Number(info.sourceUpdatedAt) || 0) >= todayStart) {
      // 日界闭合只收「今天之前结束」的工作；今天仍活跃的会话等明天闭合（手动存档不受限）
      return { status: 'noop', reason: 'today' };
    }
    // 人工改过的笔记文件：保护是粘性的，这个会话的自动摘要整体跳过（库与文件都不动）
    const edited = humanEditedNoteFile(tool, sessionId);
    if (edited) {
      if (!humanEditedLogged.has(sessionId)) {
        humanEditedLogged.add(sessionId);
        logger.info('[RadarDigest] 会话 %s/%s 的摘要笔记被人工修改过，自动摘要跳过（「重新生成摘要」才会覆盖）: %s',
          tool, sessionId.slice(0, 24), path.basename(edited));
      }
      return { status: 'human-edited', reason: edited };
    }
  }

  const msgs: DigestMessage[] = agentRadar.getDigestMessages(tool, sessionId) || [];
  if (!msgs.length) return { status: 'noop', reason: 'no-messages' };
  const digestModel = String(appConfig.getConfig('digestModel') || '').trim();
  const modelKey = digestModel || '(pi默认)';
  const turns = buildTurns(msgs);
  const now = Date.now();
  const brief: SessionBrief = { projectDir: info.projectDir || '', title: info.title || '' };
  const calls = { n: 0 };
  // 1) AI 按「问题」预分组（同一问题的追问/确认/修复归一组；不同问题分开），再按预算切成可执行的分段
  const groupSig = turnsGroupSig(turns);
  const groups = await ensureProblemGroups(tool, sessionId, turns, groupSig, brief, digestModel, calls);
  const problemTitles = groups.map((g) => g.title);
  const plan = planProblemRounds(turns, groups, { final, now });
  const prepare = (c: ProblemRound): PreparedChunk => {
    const ct = turnsOfChunk(turns, c);
    const lines = chunkTranscript(ct);
    const fp = fingerprint(`${c.problemNo}:${c.problemTitle}|${c.partNo}/${c.parts}|${chunkFingerprint(c, lines)}`);
    return { chunk: c, turns: ct, lines, fp };
  };
  const prepared = plan.filter((c) => c.closed).map(prepare);
  const tailPrep = plan.length && !plan[plan.length - 1].closed ? prepare(plan[plan.length - 1]) : null;

  const prevRounds = new Map<number, any>();
  for (const r of agentRadar.listRounds(tool, sessionId)) prevRounds.set(Number(r?.roundNo) || 0, r);
  const desiredMark = buildMark(modelKey, groupSig, prepared.map((p) => p.fp), tailPrep ? tailPrep.fp : '', msgCount);
  if (!opts.force && desiredMark === String(info.digestMark || '')) {
    return { status: 'skipped', reason: 'mark', chunks: prepared.length };
  }

  // ---- map：每个闭合的分段 → 一张「问题卡片」（指纹与模型都没变 → 复用库里的卡片） ----
  // 库里的 fingerprint = 提示词版本:分段指纹：提示词改了旧卡片作废，即使归并失败没写 digest_mark 也能判断
  const roundRow = (p: PreparedChunk, card: string): RoundRow => ({
    roundNo: p.chunk.index, fromMsg: p.chunk.fromRow, toMsg: p.chunk.toRow, summary: card,
    reason: p.chunk.reason || 'finalize', closedAt: p.chunk.toTs || Date.now(),
    fingerprint: `${DIGEST_PROMPT_VERSION}:${p.fp}`, model: modelKey, fromTs: p.chunk.fromTs, toTs: p.chunk.toTs,
    questions: chunkQuestions(p.turns),
  });
  const sections: ReduceInputSection[] = [];
  const rows: RoundRow[] = [];
  let mapped = 0;
  let failedChunks = 0;
  for (const p of prepared) {
    const c = p.chunk;
    const label = `R${c.index}（${fmtClockRange(c.fromTs, c.toTs)}，问题${c.problemNo}：${c.problemTitle}${c.parts > 1 ? ` ${c.partNo}/${c.parts}` : ''}）`;
    const prev = prevRounds.get(c.index);
    const prevCard = prev && prev.fingerprint === `${DIGEST_PROMPT_VERSION}:${p.fp}` && prev.model === modelKey
      ? String(prev.summary || '').trim() : '';
    if (prevCard && validateProblemCard(prevCard, { minLen: 0 }).ok) {
      sections.push({ label, text: prevCard, problems: [c.problemNo] });
      rows.push(roundRow(p, prevCard));
      continue;
    }
    const card = await generateCard(problemCardPrompt(brief, c, p.lines, c.parts), {
      minLen: CHUNK_CARD_MIN_CHARS, maxChars: CHUNK_CARD_MAX_CHARS, model: digestModel,
      sid: `radar_problem_${p.fp}`, what: `问题卡 R${c.index}`, calls, kind: 'problem',
    });
    if (card.ok) {
      mapped++;
      sections.push({ label, text: card.text, problems: [c.problemNo] });
      rows.push(roundRow(p, card.text));
    } else {
      failedChunks++;
      sections.push({ label, text: p.lines.join('\n'), raw: true, problems: [c.problemNo] });
    }
  }

  // ---- reduce：问题卡片 + 尾巴原文 → 顶层卡片（多问题按问题编号逐条对齐） ----
  const prevSummary = String(info.summary || '').trim();
  const prevLen = !force && validateCard(prevSummary, { minLen: 0 }).ok ? prevSummary.length : 0;
  const tailLines = tailPrep ? tailPrep.lines : null;
  const tailProblem = tailPrep ? { no: tailPrep.chunk.problemNo, title: tailPrep.chunk.problemTitle } : null;
  let top: CardCheck;
  if (!sections.length && !tailPrep) {
    return { status: 'noop', reason: 'empty' };
  } else if (sections.length === 1 && !tailPrep && !sections[0].raw && !(prevLen && sections[0].text.length < prevLen * 0.4)) {
    // 只有一个问题一段：问题卡片即顶层卡片，省一次归并调用
    top = { ok: true, text: sections[0].text };
  } else if (!sections.length && tailPrep) {
    // 只有未结束的尾巴（刚开始的会话）：把尾巴当一段提炼成临时顶层卡片，不落段
    top = await generateCard(problemCardPrompt(brief, { ...tailPrep.chunk, index: 1 }, tailPrep.lines, 1), {
      minLen: TOP_CARD_MIN_CHARS, maxChars: CARD_MAX_CHARS, model: digestModel,
      sid: `radar_tail_${tailPrep.fp}`, what: '尾巴提炼', calls, kind: 'problem',
    });
  } else {
    top = await reduceCard(brief, sections, tailLines, digestModel, prevLen, calls, problemTitles, tailProblem);
  }

  if (!top.ok && String(top.reason || '').startsWith('问题条目不全')) {
    // 问题数很多时模型归并可能漏写/合并条目：用各段问题卡片做确定性汇总，保证每个问题都有编号条目
    const composed = composeTopFromSections(sections, problemTitles, tailProblem);
    const chk = validateTopCard(composed, { minLen: TOP_CARD_MIN_CHARS, problemCount: problemTitles.length >= 2 ? problemTitles.length : 0 });
    if (chk.ok) {
      logger.warn('[RadarDigest] 顶层卡片逐问题编号不全（%s），改用问题卡片确定性汇总 %s/%s（%s 个问题）',
        top.reason, tool, sessionId.slice(0, 24), problemTitles.length);
      top = { ok: true, text: chk.text };
    }
  }

  if (!top.ok) {
    // 顶层没出来：分段卡片照常落库（下次直接复用），顶层保留旧稿，不写 digest_mark → 下次触发只重做归并
    if (rows.length || !prevRounds.size) { try { await agentRadar.replaceRounds(tool, sessionId, rows); } catch { /* 下次再写 */ } }
    logger.warn('[RadarDigest] 顶层卡片归并失败（保留旧稿；分段卡 %s 新摘 / %s 失败）%s/%s: %s',
      mapped, failedChunks, tool, sessionId.slice(0, 24), top.reason);
    return { status: 'failed', reason: top.reason, chunks: prepared.length, mapped, failedChunks, calls: calls.n };
  }

  // ---- 落库 ----
  const finalText = top.text.slice(0, CARD_MAX_CHARS);
  const summaryAt = Number(info.sourceUpdatedAt) || Date.now(); // 摘要时间 = 会话时间：重摘老会话不会写成今天
  // 一块都没成功时不抹掉库里的旧轮次（检索 / 续接还有货），等下次补齐再整体替换
  if (rows.length || !failedChunks || !prevRounds.size) await agentRadar.replaceRounds(tool, sessionId, rows);
  await agentRadar.saveSummarySync(tool, sessionId, finalText, msgCount, parseCategory(finalText), summaryAt, modelKey);
  const archiveSummary = String(info.archiveSummary || '').trim();
  if (frozen && (!archiveSummary || opts.refreshArchive)) {
    await agentRadar.saveArchiveSnapshotSync(tool, sessionId, finalText, msgCount);
  }
  // 原标题（首次采集的源标题/用户命名）单独保留：AI 升级标题不会把它冲掉
  const origTitle = String(info.originalTitle || (String(info.titleSource || '') === 'ai' ? '' : info.title || '')).trim();
  const title = upgradeTitle(tool, sessionId, finalText, info.title || '', String(info.titleSource || ''));
  // 原始问题 + 对话口径统计写进笔记正本 frontmatter：消息只存采集设备本机 SQLite，其他设备靠它展示
  const dlg = agentRadar.dialogueStats(tool, sessionId, msgCount);
  const noteInfo: SummaryNoteInfo = {
    tool, sessionId, title, originalTitle: origTitle,
    originalQuestion: agentRadar.firstUserMessage(tool, sessionId),
    dialogueTotal: dlg.total, dialogueCovered: dlg.covered, userTotal: dlg.userTotal,
    projectDir: info.projectDir || '', sourceUpdatedAt: info.sourceUpdatedAt || 0,
  };
  const roundsChanged = rows.length !== prevRounds.size
    || rows.some((r) => { const p = prevRounds.get(r.roundNo); return !p || p.fingerprint !== r.fingerprint || String(p.summary || '') !== r.summary; });
  const note = reportSummaryNote(noteInfo, finalText, { forceRewrite: force, rewrite: force || roundsChanged, timeline: timelineFromDb(tool, sessionId) });
  if (!note.error) {
    // 标记只含真正落了库的分段：有段失败时标记必然对不上期望值，下次触发自动补那一段
    await agentRadar.saveDigestMark(tool, sessionId, buildMark(modelKey, groupSig, rows.map((r) => r.fingerprint.split(':').pop() || ''), tailPrep ? tailPrep.fp : '', msgCount));
  }
  logger.info('[RadarDigest] %s %s/%s：%s 个问题 / %s 段（新摘 %s / 复用 %s / 失败 %s）%s 次调用，顶层 %s 字%s%s',
    force ? '全文重摘' : final ? '闭合定稿' : '实时更新', tool, sessionId.slice(0, 24), groups.length, prepared.length,
    mapped, prepared.length - mapped - failedChunks, failedChunks, calls.n, finalText.length,
    tailPrep ? '，尾巴进行中' : '', note.error ? `；笔记落盘失败：${note.error}` : '');
  return { status: 'done', chunks: prepared.length, mapped, failedChunks, calls: calls.n, cardChars: finalText.length, noteError: note.error };
}

interface GenOptions {
  minLen: number; maxChars: number; model: string; sid: string; what: string;
  prevLen?: number; calls: { n: number };
  /** problem = 问题卡片（七段）；top = 顶层卡片（五段 + 多问题时要求逐问题编号） */
  kind?: 'problem' | 'top';
  /** 顶层卡片校验：期望的问题条目数（≥2 时生效） */
  problemCount?: number;
}

/** 生成一张卡片并校验，不合格重试（≤ CARD_RETRIES 次）；返回最后一次校验结果 */
async function generateCard(prompt: string, o: GenOptions): Promise<CardCheck> {
  let last: CardCheck = { ok: false, text: '', reason: '未调用' };
  for (let attempt = 1; attempt <= CARD_RETRIES; attempt++) {
    o.calls.n++;
    try {
      const r = await generateWithPiMeta({
        prompt, sessionId: `${o.sid}_${Date.now()}_${attempt}`, modelPattern: o.model || undefined,
        timeoutMs: CARD_TIMEOUT_MS, releaseAfterRun: true,
      });
      const chk = o.kind === 'problem'
        ? validateProblemCard(r.text, { minLen: o.minLen, incomplete: r.incomplete, prevLen: o.prevLen })
        : validateTopCard(r.text, { minLen: o.minLen, incomplete: r.incomplete, prevLen: o.prevLen, problemCount: o.problemCount });
      if (chk.ok) return { ok: true, text: chk.text.slice(0, o.maxChars) };
      last = chk;
    } catch (e: any) {
      last = { ok: false, text: '', reason: String(e?.message || e).slice(0, 120) };
    }
    logger.info('[RadarDigest] %s第 %s 次输出拒收：%s', o.what, attempt, last.reason);
  }
  return last;
}

/** 归并：段数过多 / 输入过大时先把相邻段分组做中间归并，再做最终归并；多问题时按问题编号逐条对齐 */
async function reduceCard(
  brief: SessionBrief, sections: ReduceInputSection[], tailLines: string[] | null,
  model: string, prevLen: number, calls: { n: number },
  problemTitles: string[], tailProblem?: { no: number; title: string } | null,
): Promise<CardCheck> {
  let secs = sections;
  if (secs.length > FOLD_SECTION_LIMIT || reduceInputChars(secs, null) > FOLD_INPUT_CHARS) {
    const groups = foldGroups(secs.map((s) => s.text.length + 20), FOLD_GROUP_CHARS);
    const folded: ReduceInputSection[] = [];
    for (const g of groups) {
      const parts = g.map((i) => secs[i]);
      if (parts.length === 1) { folded.push(parts[0]); continue; }
      const tag = (s: ReduceInputSection) => s.label.split('（')[0];
      const label = `${tag(parts[0])}–${tag(parts[parts.length - 1])}`;
      const nos = Array.from(new Set(parts.flatMap((s) => s.problems || []))).sort((a, b) => a - b);
      const subTitles = nos.map((n) => problemTitles[n - 1] || `问题${n}`);
      const mid = await generateCard(reducePrompt(brief, parts, null, subTitles), {
        minLen: CHUNK_CARD_MIN_CHARS, maxChars: CARD_MAX_CHARS, model, sid: `radar_fold_${label}`,
        what: `中间归并 ${label} `, calls, kind: 'top', problemCount: subTitles.length >= 2 ? subTitles.length : 0,
      });
      // 中间归并失败就原样带着这几段进最终归并（输入大一点，不丢信息）
      folded.push(...(mid.ok ? [{ label, text: mid.text, problems: nos }] : parts));
    }
    secs = folded;
  }
  return generateCard(reducePrompt(brief, secs, tailLines, problemTitles, tailProblem), {
    minLen: TOP_CARD_MIN_CHARS, maxChars: CARD_MAX_CHARS, model, prevLen, sid: 'radar_reduce', what: '顶层卡片 ', calls,
    kind: 'top', problemCount: problemTitles.length >= 2 ? problemTitles.length : 0,
  });
}

/** 详情页「分段摘要」数据：库里的分段（含用户原始问题）+ 进行中的尾巴（只算问题与范围，不调 AI） */
export function sessionRounds(tool: string, sessionId: string): { rounds: any[]; tail: any | null } {
  const rounds = agentRadar.listRounds(tool, sessionId);
  let tail: any = null;
  try {
    const info = agentRadar.sessionInfo(tool, sessionId);
    if (info && Number(info.messageCount) > 0 && agentRadar.isRunning() && !info.frozen) {
      const maxTo = rounds.length ? Math.max(...rounds.map((r: any) => Number(r?.toMsg) || 0)) : 0;
      const turns = buildTurns(agentRadar.getDigestMessages(tool, sessionId) || []);
      const tailTurns = turns.filter((t) => t.fromRow > maxTo);
      if (tailTurns.length) {
        const first = tailTurns[0];
        const last = tailTurns[tailTurns.length - 1];
        tail = {
          index: rounds.length + 1, fromTs: first.startTs, toTs: last.endTs, turns: tailTurns.length,
          chars: tailTurns.reduce((a, t) => a + t.chars, 0), fromMsg: first.fromRow, toMsg: last.toRow,
          questions: chunkQuestions(tailTurns),
        };
      }
    }
  } catch { /* 尾巴算不出来就不展示 */ }
  return { rounds, tail };
}

// ==================== 全量重摘作业 ====================

export interface DigestAllProgress {
  running: boolean;
  total: number;        // 候选会话数（含人工修改跳过的）
  done: number;         // 已处理
  ok: number;           // 写了新摘要
  failed: number;       // 顶层卡片没出来（块卡已落库，下次触发自动补）
  /** 会话行有 message_count 但消息表实际为空（元数据漂移）：不是流水线问题，单列出来 */
  skippedEmpty: number;
  skippedMark: number;  // digest_mark 已是最新，零成本跳过
  skippedHuman: number; // 笔记被人工修改，保留
  skippedBusy: number;  // 实时队列正在处理，让给它
  mapped: number;       // 生成的块卡数
  calls: number;        // AI 调用次数
  startedAt: number;
  finishedAt?: number;
  cancelled?: boolean;
  error?: string;
  current?: string;
  backupFile?: string;
  humanEditedFiles?: string[];
}

let batch: { cancel: boolean; promise: Promise<DigestAllProgress> | null; progress: DigestAllProgress } | null = null;
const batchSubs = new Set<(p: DigestAllProgress) => void>();
let batchEmitAt = 0;
let batchEmitTimer: NodeJS.Timeout | null = null;

export function onDigestAllProgress(fn: (p: DigestAllProgress) => void): () => void {
  batchSubs.add(fn);
  return () => batchSubs.delete(fn);
}

/** 进度推送（节流 1s；force=true 立即推） */
function emitProgress(force = false): void {
  if (!batch) return;
  const now = Date.now();
  const send = () => {
    batchEmitTimer = null;
    batchEmitAt = Date.now();
    const snap = { ...batch!.progress };
    for (const fn of batchSubs) { try { fn({ ...snap }); } catch { /* 订阅方异常不影响作业 */ } }
  };
  if (force || now - batchEmitAt >= 1000) {
    if (batchEmitTimer) { clearTimeout(batchEmitTimer); batchEmitTimer = null; }
    send();
    return;
  }
  if (!batchEmitTimer) batchEmitTimer = setTimeout(send, 1000 - (now - batchEmitAt));
}

export function digestAllStatus(): DigestAllProgress | null {
  return batch ? { ...batch.progress } : null;
}

export function cancelDigestAll(): boolean {
  if (!batch || !batch.promise || !batch.progress.running) return false;
  batch.cancel = true;
  batch.progress.cancelled = true;
  emitProgress(true);
  return true;
}

/**
 * 全量重摘（分块摘要）：本机采集、未静音、价值分达标、有内容的全部会话，最近更新优先，
 * 3 路并发跑 digestSession（regen：免门槛但 digest_mark 命中即跳过 → 可续跑）。
 * 开跑前导出提炼层快照作回滚包；人工改过的笔记文件整体跳过并单列。
 * opts.only = 只处理会话 id 以这些片段开头的会话（试跑 / 定向重摘）；opts.limit = 最多处理几个。
 * 同一时刻只跑一个作业，重复调用返回进行中的那个。
 */
export function runDigestAll(opts: { concurrency?: number; only?: string[]; limit?: number } = {}): Promise<DigestAllProgress> {
  if (batch?.promise && batch.progress.running) return batch.promise;
  const b = {
    cancel: false,
    promise: null as Promise<DigestAllProgress> | null,
    progress: <DigestAllProgress>{
      running: true, total: 0, done: 0, ok: 0, failed: 0, skippedEmpty: 0, skippedMark: 0, skippedHuman: 0, skippedBusy: 0,
      mapped: 0, calls: 0, startedAt: Date.now(), humanEditedFiles: [],
    },
  };
  batch = b;
  b.promise = digestAllLoop(b, opts).finally(() => {
    b.progress.running = false;
    b.progress.finishedAt = Date.now();
    b.progress.current = undefined;
    emitProgress(true);
  });
  return b.promise;
}

async function digestAllLoop(b: { cancel: boolean; progress: DigestAllProgress }, opts: { concurrency?: number; only?: string[]; limit?: number }): Promise<DigestAllProgress> {
  const p = b.progress;
  try {
    if (!agentRadar.isEnabled()) throw new Error('智能体雷达未开启');
    // 写回要等 worker 落库回执：最多等 60 秒
    for (let i = 0; i < 60 && !agentRadar.isRunning(); i++) await new Promise((r) => setTimeout(r, 1000));
    if (!agentRadar.isRunning()) throw new Error('雷达采集线程未就绪');
    // 回滚包：提炼层快照（radar_session 摘要列 + 全部轮次 + 项目记忆游标）
    try {
      const json = await Promise.resolve(agentRadar.radarSnapshotJson());
      if (json) {
        const dir = radarDataDir();
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `regen-backup-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.json`);
        fs.writeFileSync(file, json, 'utf-8');
        p.backupFile = file;
        logger.info('[RadarDigest] 全量重摘回滚包: %s', file);
      }
    } catch (e: any) {
      logger.warn('[RadarDigest] 回滚包导出失败（继续重摘）: %s', e?.message || e);
    }
    const only = (opts.only || []).map((s) => String(s || '').trim()).filter(Boolean);
    let cands: SessionRow[] = [];
    for (let offset = 0; ; offset += 200) {
      const rows = agentRadar.sessionsForDigestAll(MIN_SCORE, 200, offset);
      cands.push(...rows);
      if (rows.length < 200) break;
    }
    if (only.length) cands = cands.filter((r) => only.some((p) => String(r.sessionId).startsWith(p)));
    if (opts.limit && opts.limit > 0) cands = cands.slice(0, opts.limit);
    const todo: SessionRow[] = [];
    for (const r of cands) {
      // 只认 humanEdited 标志（见 humanEditedNoteFile）：hash 失配的存量文件多是旧流水线自己写坏的，不算人工修改
      const edited = humanEditedNoteFile(r.tool, r.sessionId, { flagOnly: true });
      if (edited) {
        p.skippedHuman++;
        (p.humanEditedFiles as string[]).push(path.basename(edited));
        continue;
      }
      todo.push(r);
    }
    p.total = cands.length;
    p.done = p.skippedHuman;
    logger.info('[RadarDigest] 全量重摘开始：%s 个会话（人工修改保留 %s），模型 %s，并发 %s',
      cands.length, p.skippedHuman, String(appConfig.getConfig('digestModel') || '(pi默认)'), opts.concurrency || DIGEST_ALL_CONCURRENCY);
    emitProgress(true);
    let idx = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (b.cancel) return;
        const i = idx++;
        if (i >= todo.length) return;
        const r = todo[i];
        p.current = String(r.title || r.sessionId).slice(0, 40);
        let out: DigestOutcome;
        try {
          out = await digestSession(r.tool, r.sessionId, { regen: true, final: true, refreshArchive: true });
        } catch (e: any) {
          // 单会话异常（如落库回执超时）只记一次失败，不中止整批作业（实测曾在 301/787 处被一次回执超时整批中止）
          p.failed++;
          p.done++;
          logger.warn('[RadarDigest] 全量重摘 %s/%s 异常: %s', r.tool, r.sessionId.slice(0, 24), String(e?.message || e).slice(0, 120));
          emitProgress();
          continue;
        }
        if (out.status === 'done') p.ok++;
        else if (out.status === 'skipped') p.skippedMark++;
        else if (out.status === 'busy') p.skippedBusy++;
        else if (out.status === 'noop') p.skippedEmpty++;
        else p.failed++;
        p.mapped += out.mapped || 0;
        p.calls += out.calls || 0;
        p.done++;
        if (out.status === 'failed') {
          logger.warn('[RadarDigest] 全量重摘 %s/%s 失败: %s', r.tool, r.sessionId.slice(0, 24), String(out.reason || '').slice(0, 120));
        }
        emitProgress();
      }
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(opts.concurrency || DIGEST_ALL_CONCURRENCY, 1), 6) }, worker));
  } catch (e: any) {
    p.error = String(e?.message || e);
    logger.warn('[RadarDigest] 全量重摘中止: %s', p.error);
  }
  logger.info('[RadarDigest] 全量重摘结束：共 %s，成功 %s，失败 %s，空会话 %s，指纹一致跳过 %s，人工修改保留 %s，并发让行 %s；新摘块卡 %s，AI 调用 %s%s%s',
    p.total, p.ok, p.failed, p.skippedEmpty, p.skippedMark, p.skippedHuman, p.skippedBusy, p.mapped, p.calls,
    p.cancelled ? '，已取消' : '', p.error ? `，错误：${p.error}` : '');
  return p;
}

const MIN_TITLE_CHARS = 6;  // 标题少于该字数视为低质（「你好」「继续任务」），摘要完成后升级
const TITLE_CHARS = 30;     // 生成标题的截断长度

/** 从摘要「做了什么」段生成短标题；提取不到就退回摘要首行 */
export function buildTitleFromSummary(summary: string): string {
  const s = String(summary || '');
  const m = s.match(/\*\*做了什么\*\*[：:]?\s*(.+)/);
  const raw = (m ? m[1] : s.split('\n')[0] || '').replace(/\*\*/g, '').replace(/^[：:\s]+/, '').trim();
  return raw.slice(0, TITLE_CHARS);
}

/** 低质标题升级：空/占位/过短的标题用摘要生成的新标题写回（标题同时参与会话级检索，升级即检索面变好）。
 *  规则：用户自命名（custom）与人工改名（manual）永不覆盖，多短都不覆盖；
 *  原标题由 radar_session.original_title 保留（updateTitle 写入 ai 来源时不会丢原标题）。
 *  返回生效标题（升级成功为新标题，否则原标题），供落盘文件使用统一口径。 */
function upgradeTitle(tool: string, sessionId: string, summary: string, oldTitle: string, source = ''): string {
  const t = String(oldTitle || '').trim();
  if (source === 'custom' || source === 'manual') return t;
  const placeholder = !t || /^(?:（无标题）|\(无标题\))$/.test(t);
  if (!placeholder && t.length >= MIN_TITLE_CHARS) return t;
  const next = buildTitleFromSummary(summary);
  if (next.length < 4 || next === t) return t;
  agentRadar.updateTitle(tool, sessionId, next);
  logger.info('[RadarDigest] 标题升级: %s/%s 「%s」→「%s」（原标题保留）', tool, sessionId.slice(0, 16), t, next);
  return next;
}
