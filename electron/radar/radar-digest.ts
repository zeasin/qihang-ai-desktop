/**
 * 雷达提炼层②：AI 会话摘要（主进程）。暂存稿 + 轮次闭合相结合。
 *  - 暂存稿（realtime）：会话收口（idle）触发，只要有新内容就「滚动修订」radar_session.summary——
 *    旧摘要 + 新增片段增量更新，单次成本 ∝ 新增量，摘要跟随会话最新状态（问雷达/检索随时可用）；
 *    同一会话限频 30 分钟（冷却期内新增攒着，冷却结束兜底补一次），避免连续干活每回合一次 AI 调用；
 *    只写暂存稿不闭合轮次；暂存稿同步落盘（draft：只刷文件顶部摘要卡，不追加轮次时间线）；
 *  - 轮次闭合（finalize）：只有闭合才产生不可变定稿（radar_session_round 一行）并把定稿刷进笔记库文件。
 *    闭合事件三类：① 手动存档（冻结）立即；② 日界闭合——工作结束于今天之前的未闭合内容自动闭合；
 *    ③ 搁置静默兜底（与②统一由补摘扫描处理）。
 *  - 轮次游标：MAX(round.to_msg)（存档会话至少推进到终稿位置），游标之后的内容属于
 *    未闭合的进行中轮次，闭合时只提炼游标之后的新片段——摘要按轮分离，不混淆历史；
 *  - 存档规则（2026-12-17）：存档即定稿——首次成稿快照进 archive_summary（终稿）；
 *    存档后 7 天宽限期内仍会采集，resume 的新一轮工作闭合新轮次，终稿不动；
 *    存档超 7 天 ingest 彻底停扫（见 radar-ingest 的 ARCHIVE_SCAN_GRACE_MS）；
 * 两者共用一个串行队列与同一份「会话卡片」格式。
 * → 全文/增量对话稿（清洗工具标记 + 头尾双窗口：开头保意图、结尾保结论） → generateWithPi 一次性提炼
 * → 结果经 worker 写回 radar_session.summary + radar_session_round。限流环境下失败静默丢弃，下次触发自然重试。
 */
import { agentRadar } from '../services/agent-radar';
import { generateWithPi } from '../services/ai-generate';
import { reportSummaryNote, backfillSummaryNotes } from './radar-note-save';
import { hasSummaryNotesDir, summariesFromNotes } from './note-summaries';
import { MENG_TIDE_TOOL } from './note-layout';
import logger from '../services/logger';
import * as appConfig from '../services/app-config';

const MIN_SCORE = 3;          // 价值分门槛（computeValueScore 0-5）
const PROCESS_DELAY_MS = 20_000;  // 收口后延迟：给 ingest 一轮时间把末尾消息采完
const BACKFILL_STARTUP_DELAY_MS = 90_000;  // 启动补摘延迟：等 worker 首轮采集写完最新会话
const BACKFILL_INTERVAL_MS = 6 * 3_600_000;  // 兜底补摘间隔
const REALTIME_MIN_INTERVAL_MS = 30 * 60_000; // 实时滚动摘要的会话级最小间隔（冷却期内新增攒着，下次一起刷）
/** 活跃会话巡检间隔（2026-12-30）：持续 running 的会话几乎不出现 idle 事件，
 *  每 5 分钟扫一遍达标且有新增的活跃会话，保证暂存稿最多约「冷却 30 分钟 + 巡检 5 分钟」落后 */
const ROLLING_PATROL_INTERVAL_MS = 5 * 60_000;
/** 采集轮写入新消息后的实时摘要合并窗口：一次采集轮里写进来的会话先攒 20 秒一起入队（连续写入合并同批） */
const INGEST_DIGEST_DEBOUNCE_MS = 20_000;
/** 巡检兜底的回溯窗口：只捞 24 小时内更新的会话（更老的积压由补摘扫描负责，避免一次扫全部历史） */
const RECENT_DIGEST_WINDOW_MS = 24 * 3_600_000;
const DIGEST_FAILURE_LIMIT = 3;
const DIGEST_FAILURE_COOLDOWN_MS = 30 * 60_000;
const ROUND_WINDOW_MS = 7 * 86_400_000;      // 常规轮次回溯窗（非冻结会话）
const BOOTSTRAP_WINDOW_MS = 3650 * 86_400_000; // 引导期全量回溯窗（10 年 ≈ 不设限）
/** 轮次闭合引导：功能上线后的补摘扫描不设时间窗、全量回溯历史积压会话；
 *  一轮扫到 0 才落标记（消化完才算完成，防止重启丢队列后历史积压永远扫不到），
 *  此后恢复常规 7 天窗口（避免每次启动都重扫全部历史） */
const ROUNDS_BOOTSTRAP_KEY = 'roundsBootstrapDone';
const USER_CHARS = 300;       // 对话稿里用户消息截断（用户输入是摘要的核心素材，给足）
const AI_CHARS = 400;         // AI 输出截断：太短会把结论拦腰截掉，总量由 MAX_TRANS_CHARS 兜住
const MAX_TRANS_CHARS = 12000;
const TAIL_BUDGET_CHARS = 4000;   // 尾部窗口预算：结论/结果几乎都在会话末尾，必须进稿

/** 会话卡片格式（全文提炼与滚动修订共用，消费方按 **做了什么** 解析标题升级） */
const CARD_RULES = [
  '**会话类型**：从「功能开发 / Bug修复 / 部署运维 / 调研讨论 / 环境配置 / 其他」中选一个，只输出该词本身',
  '**做了什么**：一句话概括本次会话完成的事',
  '**关键决策/结论**：重要方案选择、发现的根因、达成的结论（没有就写「无」）',
  '**涉及文件/模块**：对话中明确提到的文件、模块或功能点（没有就写「未提及」）',
  '**结果与遗留**：完成/失败/进行中，以及待跟进的事项（没有就写「无」）',
].join('\n');

/** 滚动修订的额外护栏：增量更新容易积累漂移与相对指代（「继续之前的…」），摘要必须独立可读 */
const ROLLING_RULES = [
  '要求：只依据原摘要与新增片段，不要编造；与原摘要冲突时以新增片段为准。',
  '输出必须是一张独立完整的卡片：不得出现「继续」「此前」「之前提到」等相对指代，不得提及「原摘要」「新增片段」等来源——读者只看这一张卡也要能完整理解会话。',
  '原摘要里已被新增片段推翻或完成的内容要替换掉，不要保留过时表述；语言精炼，每项一行。',
].join('\n');

/** 从摘要卡解析「会话类型」落 category 列（档案页筛选用），解析不到返回空串 */
export function parseCategory(summary: string): string {
  const m = String(summary || '').match(/\*\*会话类型\*\*[：:]?\s*(\S+)/);
  const c = (m ? m[1] : '').replace(/\*\*/g, '').trim();
  return c.slice(0, 20);
}

interface DigestTask { tool: string; sessionId: string; at: number; mode: DigestMode; force?: boolean; refresh?: boolean; }

/**
 * 摘要触发分两种（相结合）：
 *  - realtime：会话收口（idle）触发，只要有新内容就「滚动修订」暂存稿——不重读全文，只把
 *    旧摘要 + 新增片段喂给 AI 增量更新（单次成本 ∝ 新增量），摘要始终贴近会话最新状态，
 *    服务问雷达/检索等随时消费方；不闭合轮次；暂存稿以 draft 落盘（只刷文件顶部摘要卡）；
 *  - finalize：轮次闭合——手动存档立即，或补摘扫描发现「游标之后还有未定稿内容且工作
 *    已结束于今天之前」（日界/搁置兜底）时，把新片段提炼成定稿并闭合一轮。
 */
type DigestMode = 'realtime' | 'finalize';

const queue: DigestTask[] = [];
let queued = new Set<string>();
let chain: Promise<void> = Promise.resolve();
let started = false;
let consecutiveDigestFailures = 0;
let digestCircuitOpenUntil = 0;

export function startRadarDigest(): void {
  if (started) return;
  started = true;
  // 实时摘要：收口触发，滚动修订暂存稿（digestOne 内 gate）；
  // 轮次闭合（存档立即 / 日界 / 搁置兜底）靠下面的补摘周期扫到，产生定稿并落盘
  agentRadar.onStateEvents((events) => {
    if (!agentRadar.isEnabled()) return;
    for (const e of events) {
      if (e.state !== 'idle') continue;
      enqueue(e.tool, e.sessionId, false, 'realtime');
    }
    if (queue.length) void pump();
  });
  // 采集轮一写入新消息就排实时摘要：雷达探到对话有新动态（新消息入库）时不等 3 分钟静默的 idle 事件，
  // 攒 INGEST_DIGEST_DEBOUNCE_MS 后入队滚动修订暂存稿；冷却/价值分/静音等门槛仍由 digestOne 统一把关。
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
  // 活跃会话巡检：持续 running 的会话等不到 idle 事件，靠它定期补刷暂存稿
  setTimeout(() => patrolActiveSessions(), 60_000);
  setInterval(() => patrolActiveSessions(), ROLLING_PATROL_INTERVAL_MS);
  logger.info('[RadarDigest] 摘要编排器已启动（实时：收口滚动暂存稿 + 活跃会话每 %s 分钟巡检 + 采集写入即触发；闭合：存档立即/日界/补摘扫描；补摘：启动%ss 后 + 每 %sh）',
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
 * 活跃会话巡检（2026-12-30）：扫 state=running、有新增消息、未冻结未静音、价值分达标、
 * 距上次摘要已过冷却期的会话，直接入队实时滚动（免 20s 延迟，数据已采集在库）。
 * 解决「连续活跃的会话永远等不到 3 分钟静默 → 暂存稿长期不刷新」的缺口。
 * 另补一路「近期新增但已不在 running」的会话（启动前已收口、桌面端收口等无 idle 事件的情形），
 * 窗口 24 小时，抬眼就能看到今天那些刚采到还没来得及摘要的会话。
 * 返回本次入队的会话数。
 */
export function patrolActiveSessions(): number {
  if (!agentRadar.isEnabled()) return 0;
  let rows: any[] = [];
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
  if (n) logger.info('[RadarDigest] 活跃会话巡检：入队 %s 个暂存稿刷新', n);
  return n;
}

/** 其他智能体（审批层）的回合收口事件 → 雷达工具名映射 */
const APPROVER_AGENT_TOOL: Record<string, string> = {
  claude: 'claude-code', dsh: 'dsh', opencode: 'opencode', pi: 'pi',
};

/**
 * 审批层回合收口（精确信号）接入摘要（2026-12-30）：claude-code 等外部会话在 Stop hook
 * 上报 task-done 时立即按 realtime 入队（仍有 20 秒采集收尾延迟），不再等 3 分钟静默。
 * 冷却期内的入队会由 digestOne 挂定时器，到期补一次。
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
  // 存量补落盘先行：把补摘扫描永远够不到的断链会话（旧冻结存档 / 出窗老会话）补成正本并推进
  // 游标，之后的未闭合扫描就不会再捞它们触发无谓的 AI 重摘（幂等：指纹/文件在即跳过）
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

/** 实时滚动被冷却拦截的会话 → 冷却到期后兜底补一次（同一会话只挂一个定时器，去重） */
const realtimeRetryTimers = new Map<string, NodeJS.Timeout>();
function scheduleRealtimeRetry(tool: string, sessionId: string, delayMs: number): void {
  const key = `${tool}/${sessionId}`;
  if (realtimeRetryTimers.has(key)) return;
  const t = setTimeout(() => {
    realtimeRetryTimers.delete(key);
    if (!agentRadar.isEnabled()) return;
    enqueue(tool, sessionId, true, 'realtime');
  }, delayMs);
  realtimeRetryTimers.set(key, t);
}

/** 入队（按模式去重 + 唤醒队列）；immediate=true 免 20s 延迟（补摘时数据早已采完，没必要等）
 *  refresh=true = 用户手动「立即更新摘要」：实时滚动语义，只绕过冷却与价值分门槛，不闭合轮次 */
function enqueue(tool: string, sessionId: string, immediate: boolean, mode: DigestMode, force = false, refresh = false): void {
  if (!force && !refresh && Date.now() < digestCircuitOpenUntil) return;
  const key = `${mode}/${tool}/${sessionId}`;
  if (queued.has(key)) return;
  queued.add(key);
  queue.push({ tool, sessionId, at: Date.now() - (immediate ? PROCESS_DELAY_MS : 0), mode, force, refresh });
}

/**
 * 存量补摘要：两路入队——①「已终结但没摘要 / 摘要后新内容 ≥2 条」的会话；
 * ② 未闭合轮次的会话（游标之后有未定稿内容且工作结束于今天之前：日界闭合/搁置兜底）。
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
      // 引导标记收敛：等历史积压真正消化完（一轮扫描扫不到未闭合会话）才落标记。
      // 此前「扫描即写标记」：标记落了而内存队列还没消化，应用重启清空队列后，
      // 出窗的历史会话永远扫不到（2026-12-18 复盘的断链根因）。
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

/** 手动强制重摘（详情页「重新生成摘要」）：免门槛（静默期/新增数/价值分/muted）直接全文重摘 */
export function requestDigestForce(tool: string, sessionId: string): void {
  enqueue(String(tool || ''), String(sessionId || ''), true, 'finalize', true);
  void pump();
}

/**
 * 手动「立即更新摘要」（摘要页/会话页按钮，2026-12-30）：只做实时滚动修订
 * （旧摘要 + 新增片段），绕过 30 分钟冷却与价值分门槛；不闭合轮次、不写 round。
 * 与 requestDigestForce 的区别：后者是全文重摘 + 闭合一轮（不可变定稿），语义偏重、用于纠错。
 */
export function requestDigestRefresh(tool: string, sessionId: string): void {
  if (!agentRadar.isEnabled()) return;
  enqueue(String(tool || ''), String(sessionId || ''), true, 'realtime', false, true);
  void pump();
}

/**
 * 批量强制重摘（摘要视图按筛选范围「批量重摘」）：对当前筛选命中的摘要会话逐条免门槛全文重摘。
 * 走同一串行队列（单次 AI 调用逐条消化）；单批最多 200 条（与摘要分页上限一致，超出部分不重复入队）。
 * 返回本次实际入队的条数（UI 据此提示，必然等于真正排队的数量）。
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
    if (!task.force && !task.refresh && Date.now() < digestCircuitOpenUntil) {
      queued.delete(`${task.tool}/${task.sessionId}`);
      continue;
    }
    const key = `${task.tool}/${task.sessionId}`;
    queued.delete(key);
    try {
      // 延迟到 ingest 把末尾消息采完再读数据（补摘要的场景也顺延 20s，无伤大雅）
      const wait = PROCESS_DELAY_MS - (Date.now() - task.at);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      await digestOne(task.tool, task.sessionId, task.mode, task.force === true, task.refresh === true);
      consecutiveDigestFailures = 0;
    } catch (e: any) {
      consecutiveDigestFailures++;
      logger.warn('[RadarDigest] 摘要失败 %s/%s: %s', task.tool, task.sessionId.slice(0, 24), String(e?.message || e).slice(0, 120));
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
}

/**
 * 正文清洗：剥离混进消息正文的结构性标记——工具调用标记碎片（trae/codex 等会把
 * <tool_call>/<arg_value> 残留在 content 里）、claude-code 的 /命令包装
 * （<command-name>/compact</command-name> 之类，剥壳后保留命令本身）。
 * AI 会把这些原样照抄进摘要；只剥标记，不动正文语义。
 */
const NOISE_TAG_RE = /<\/?(?:tool_call|tool_result|tool_use|arg_value|arg_key|function|function_results|invoke|parameter|command-name|command-message|command-args|command-contents|local-command-stdout|local-command-stderr|antml:[a-z_]+|le:[a-z_]+)\b[^>]*>/gi;

export function cleanContent(s: string): string {
  return String(s || '').replace(NOISE_TAG_RE, '');
}

interface TransLine { text: string; len: number; }

function toLines(msgs: any[]): TransLine[] {
  const lines: TransLine[] = [];
  for (const m of msgs) {
    const isUser = m.role === 'user';
    const text = cleanContent(m.content).replace(/\s+/g, ' ').trim().slice(0, isUser ? USER_CHARS : AI_CHARS);
    if (!text) continue;
    const line = `${isUser ? '用户' : 'AI'}：${text}`;
    lines.push({ text: line, len: line.length });
  }
  return lines;
}

/**
 * 头尾双窗口取材：预算装不下全部对话时，头部保「用户要干什么」，
 * 尾部保「最后干成了什么」（结论几乎都在末尾），中间以省略标记代替。
 * 旧逻辑从头顺序拼、预算用尽即停，长会话的后半段（结论）完全进不了摘要。
 */
export function buildTranscript(msgs: any[]): string[] {
  const lines = toLines(msgs);
  const totalLen = lines.reduce((a, l) => a + l.len + 1, 0);
  if (totalLen <= MAX_TRANS_CHARS) return lines.map((l) => l.text);

  let headEnd = 0;
  let used = 0;
  while (headEnd < lines.length && used + lines[headEnd].len + 1 <= MAX_TRANS_CHARS - TAIL_BUDGET_CHARS) {
    used += lines[headEnd].len + 1;
    headEnd++;
  }
  let tailStart = lines.length;
  let tailUsed = 0;
  while (tailStart > headEnd && tailUsed + lines[tailStart - 1].len + 1 <= TAIL_BUDGET_CHARS) {
    tailUsed += lines[tailStart - 1].len + 1;
    tailStart--;
  }
  const out = lines.slice(0, headEnd).map((l) => l.text);
  if (tailStart > headEnd) {
    out.push(`（……中间省略 ${tailStart - headEnd} 条……）`);
    out.push(...lines.slice(tailStart).map((l) => l.text));
  }
  return out;
}

/** 单会话摘要提炼（幂等门槛在函数内自行判断；mode 决定触发面，force=true 免全部门槛；
 *  refresh=true = 手动「立即更新摘要」：实时滚动语义，只绕过冷却与价值分门槛，不闭合轮次；见 DigestMode 注释） */
export async function digestOne(tool: string, sessionId: string, mode: DigestMode = 'finalize', force = false, refresh = false): Promise<void> {
  const info: any = agentRadar.sessionInfo(tool, sessionId);
  if (!info) return;
  const msgCount = Number(info.messageCount) || 0;
  const frozen = !!info.frozen;
  const delta = msgCount - (Number(info.summaryMsgCount) || 0);
  const todayStart = new Date().setHours(0, 0, 0, 0);
  if (!force) {
    if (mode === 'realtime') {
      // 存档会话不走实时滚动：滚动会改写旧摘要（存档终稿），存档后的更新只走 finalize 另起新一轮
      if (frozen) return;
      // 实时摘要不限轮次：只要有新内容（delta>0）就滚动修订暂存稿；无新内容的收口不花一次调用
      if (delta <= 0) return;
      // 实时滚动限频：同一会话两次滚动摘要至少间隔 REALTIME_MIN_INTERVAL_MS。
      // 连续干活时回合几分钟收口一次，不限频就是每个回合一次 AI 调用（实测全天几十次）；
      // 冷却期内的新增不丢——滚动更新覆盖 delta>0 的全部新增，攒到冷却结束后一次刷掉；
      // 会话停下不再收口时由 scheduleRealtimeRetry 兜底补最后一次。
      // 手动「立即更新摘要」（refresh）不受冷却限制。
      if (!refresh) {
        const lastAt = Number(info.summaryUpdatedAt) || 0;
        const since = Date.now() - lastAt;
        if (lastAt > 0 && since < REALTIME_MIN_INTERVAL_MS) {
          scheduleRealtimeRetry(tool, sessionId, REALTIME_MIN_INTERVAL_MS - since);
          return;
        }
      }
    } else {
      // 轮次闭合门槛：轮次游标之后还有未定稿内容（或存档缺终稿快照）才提炼。
      // 存档会话的游标至少推进到终稿位置（archive_msg_count），存档后无新内容不会重复摘。
      const cursor = agentRadar.lastRoundPoint(tool, sessionId);
      const unclosed = msgCount > cursor;
      const needsTerminal = frozen && !String(info.archiveSummary || '').trim();
      if (!unclosed && !needsTerminal) return;
      // 日界闭合只收「今天之前结束」的工作；今天仍活跃的会话等明天闭合（手动存档不受限）
      if (!frozen && (Number(info.sourceUpdatedAt) || 0) >= todayStart) return;
    }
    // 人工标记无价值的会话不进摘要（详情页手动重摘走 force，不受此限）
    if (Number(info.muted) === 1) return;
    // 价值分门槛：手动「立即更新摘要」绕过（refresh 只绕冷却与门槛，不闭合轮次）
    if (!refresh && (info.valueScore ?? 0) < MIN_SCORE) return;
  }

  const msgs: any[] = agentRadar.getMessages(tool, sessionId) || [];
  if (!msgs.length) return;
  // 本轮起点：轮次游标（force 全文重摘除外）；源重采缩水时夹到现有消息数内
  const cursor = force ? 0 : Math.min(agentRadar.lastRoundPoint(tool, sessionId), msgs.length);
  const archiveSummary = String(info.archiveSummary || '').trim();
  const needsTerminal = frozen && !archiveSummary;

  // 存档定稿补漏：存档时已有闭合轮次且之后无新内容 → 直接把最近一轮定稿升格为终稿快照，不调 AI
  if (!force && needsTerminal && cursor >= msgs.length) {
    const last = agentRadar.latestRound(tool, sessionId);
    if (last?.summary) agentRadar.saveArchiveSnapshot(tool, sessionId, last.summary, last.toMsg);
    return;
  }

  const prevSummary = String(info.summary || '').trim();
  const prevCount = Number(info.summaryMsgCount) || 0;
  // 滚动修订可用性：有旧摘要、有游标、且本地消息没缩水（缩水时 delta<0 已被 finalize 强制全文，realtime 保守回退全文）
  const rolling = mode === 'realtime' && !!prevSummary && prevCount > 0
    && prevCount <= msgs.length && delta > 0;

  let prompt: string;
  if (rolling) {
    // 只喂旧摘要 + 新增片段：单次成本 ∝ 新增量，支持高频更新而不重读全文
    const freshTranscript = buildTranscript(msgs.slice(prevCount));
    if (freshTranscript.length < 2) return;
    prompt = [
      '下面是一份 AI 编码工具会话的已有摘要和本次新增的对话片段。请把新增内容融合进摘要，输出更新后的「会话卡片」，严格按以下格式输出（markdown，不超过 8 行）：',
      '',
      CARD_RULES,
      '',
      ROLLING_RULES,
      '',
      '## 会话信息',
      `项目：${info.projectDir || '未知'}`,
      `标题：${info.title || '（无标题）'}`,
      '',
      '## 原摘要',
      prevSummary,
      '',
      '## 新增对话片段',
      freshTranscript.join('\n'),
    ].join('\n');
  } else {
    // 轮次闭合提炼：游标之后的新片段单独成轮（此前轮次已定稿，互不混淆）；游标为 0 时全文成轮
    const newRoundOnly = cursor > 0;
    const transcript = buildTranscript(msgs.slice(cursor));
    if (transcript.length < 3) {
      // 清洗后无有效内容的片段：推进游标避免补摘反复重扫，不产生摘要与落盘
      if (mode !== 'realtime') agentRadar.insertRound(tool, sessionId, cursor, msgCount, '', 'skip');
      return;
    }
    prompt = [
      newRoundOnly
        ? '下面是一场 AI 编码工具会话新的一轮对话稿（此前轮次已单独定稿，不包含在内）。请只针对这一轮对话提炼成一张新的「会话卡片」，不要推测或编造之前轮次的内容，严格按以下格式输出（markdown，不超过 8 行）：'
        : '下面是一场 AI 编码工具会话的对话稿（用户/AI 交替）。请提炼成一张「会话卡片」，严格按以下格式输出（markdown，不超过 8 行）：',
      '',
      CARD_RULES,
      '',
      '要求：只依据对话稿，不要编造；语言精炼，每项一行。',
      '',
      '## 会话信息',
      `项目：${info.projectDir || '未知'}`,
      `标题：${info.title || '（无标题）'}`,
      '',
      '## 对话稿',
      transcript.join('\n'),
    ].join('\n');
  }

  // 会话摘要使用设置页「会话摘要模型」（digestModel，简报同级的独立专项），未设置时明确记录回落到 pi 默认模型
  const digestModel = String(appConfig.getConfig('digestModel') || '').trim() || undefined;
  logger.info('[RadarDigest] 会话摘要使用模型: %s', digestModel || '(pi 默认)');
  const summary = (await generateWithPi({ prompt, sessionId: 'radar_digest_' + Date.now(), modelPattern: digestModel, timeoutMs: 120_000, releaseAfterRun: true })).trim();
  if (!summary) return;
  const finalText = summary.slice(0, 2000);
  // summary_at = 摘要对应的会话时间（会话最近活动时刻）：补摘/重摘老会话时不会把摘要时间写成今天
  const summaryAt = Number(info.sourceUpdatedAt) || Date.now();
  agentRadar.saveSummary(tool, sessionId, finalText, msgCount, parseCategory(summary), summaryAt);
  // 原标题（首次采集的源标题/用户命名）单独保留：AI 升级标题不会把它冲掉，落盘写进 originalTitle
  const origTitle = String(info.originalTitle || (String(info.titleSource || '') === 'ai' ? '' : info.title || '')).trim();
  const title = upgradeTitle(tool, sessionId, summary, info.title || '', String(info.titleSource || ''));
  // 原始问题 + 对话口径统计写进笔记正本 frontmatter：消息只存采集设备本机 SQLite，
  // 其他设备（读同步来的笔记文件）靠 frontmatter 展示「原始问题」与对话条数
  const dlg = agentRadar.dialogueStats(tool, sessionId, msgCount);
  const noteBase = {
    tool, sessionId, title, originalTitle: origTitle,
    originalQuestion: agentRadar.firstUserMessage(tool, sessionId),
    dialogueTotal: dlg.total, dialogueCovered: dlg.covered, userTotal: dlg.userTotal,
    projectDir: info.projectDir || '', sourceUpdatedAt: info.sourceUpdatedAt || 0,
  };
  if (mode === 'realtime') {
    // 实时模式：滚动暂存稿 + 暂存稿落盘（draft：只刷文件顶部摘要卡，不闭合轮次、不追加时间线；
    // 人工改过的文件自动跳过）。时间线里的 R 轮仍只有闭合定稿才产生。
    reportSummaryNote(noteBase, summary, false, true);
    logger.info('[RadarDigest] 暂存稿滚动更新: %s/%s %s字', tool, sessionId.slice(0, 24), summary.length);
    return;
  }
  // 闭合一轮：不可变定稿落库 + 存档终稿快照（首次成稿）+ 笔记库落盘
  const closeReason = frozen ? 'archive' : (force ? 'manual' : 'day');
  agentRadar.insertRound(tool, sessionId, cursor, msgCount, finalText, closeReason);
  if (frozen && !archiveSummary) {
    agentRadar.saveArchiveSnapshot(tool, sessionId, finalText, msgCount);
  }
  // 落盘导出正本（默认笔记库 qihang-work/会话/）：只有闭合定稿才落盘
  reportSummaryNote(noteBase, summary);
  logger.info('[RadarDigest] 轮次闭合（%s）: %s/%s %s字', closeReason, tool, sessionId.slice(0, 24), summary.length);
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
 *  规则（2026-12-30）：用户自命名（custom）与人工改名（manual）永不覆盖，多短都不覆盖；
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
