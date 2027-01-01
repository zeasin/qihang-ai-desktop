/**
 * 智能体雷达服务：监控本机其他 AI 编码工具的运行状态，并把会话对话增量采集到本地 SQLite。
 * 架构（防卡死）：
 *   - 采集内核（collectors + ingest + monitor）整体跑在独立工作线程（electron/radar/radar-worker.js），
 *     重 IO/CPU（整文件解析、zstd 解压、SQLCipher 解密、批量入库）不堵主进程事件循环；
 *   - 主进程持有 radar.db 的只读连接（WAL 并发读）负责 UI 查询，与线程内写入端互不阻塞；
 *   - 线程内状态跃迁经 postMessage 回主进程，转发给渲染层（radar:event）；
 *   - 自愈：worker 意外退出自动按指数退避重启；monitor 启动时清扫僵尸 running；
 *     读路径按同步心跳归位僵尸 running（worker 停摆期间 UI 也不会永远显示「运行中」）。
 * 数据全部落 ~/.qihang-ai-desktop/radar/，不出机器。
 */
import { Worker } from 'node:worker_threads';
import * as path from 'path';
import * as fs from 'fs';
import * as appConfig from './app-config';
import logger from './logger';
import { ALL_TOOLS, ensureDataDir, radarDataDir, type RadarConfig } from '../radar/radar-config';
import { defaultCollectors } from '../radar/collectors/registry';
import { RadarDb, dbPath, type QueryScope, type SessionRow, type NoteImportEntry } from '../radar/radar-db';
import type { RoundStat } from '../radar/radar-ingest';
import type { StateEvent } from '../radar/radar-monitor';

function boolOn(key: string): boolean {
  return String(appConfig.getConfig(key) || '') === '1';
}

function numCfg(key: string, dflt: number): number {
  const n = Number(appConfig.getConfig(key));
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

/** 同 numCfg，但允许 0（agentRadarAutoFreezeDays=0 表示关闭自动冻结） */
function numCfgAllowZero(key: string, dflt: number): number {
  const n = Number(appConfig.getConfig(key));
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/** usageStats 结果缓存时长：与采集轮默认间隔（60s）同节奏，窗口内直方图不会变 */
const USAGE_CACHE_MS = 60_000;

function buildConfig(): RadarConfig {
  const tools = String(appConfig.getConfig('agentRadarTools') || '')
    .split(',').map((s) => s.trim()).filter(Boolean)
    .filter((t) => (ALL_TOOLS as readonly string[]).includes(t));
  const exclude = String(appConfig.getConfig('agentRadarExclude') || '')
    .split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  // 手动指定的各工具源路径（JSON 字符串，如 {"qoder":"/path/to/main.sqlite"}）；
  // 非法 JSON / 非字符串值 / 未知工具名一律忽略，只保留有效 override
  const toolPaths: Record<string, string> = {};
  try {
    const raw = JSON.parse(String(appConfig.getConfig('agentRadarToolPaths') || '{}'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' && v.trim() && (ALL_TOOLS as readonly string[]).includes(k)) {
          toolPaths[k] = v.trim();
        }
      }
    }
  } catch { /* 配置不是合法 JSON：忽略 override，走默认探测 */ }
  return {
    tools,
    toolPaths,
    excludeProjects: exclude,
    autoFreezeDays: numCfgAllowZero('agentRadarAutoFreezeDays', 30),
    syncIntervalMs: numCfg('agentRadarIntervalMs', 60_000),
    monitorIntervalMs: numCfg('agentRadarMonitorMs', 3_000),
    activeWindowMs: numCfg('agentRadarActiveWindowMs', 3 * 60_000),
    idleTimeoutMs: numCfg('agentRadarIdleTimeoutMs', 3 * 60_000),
    // 采集侧截断上限（KB → 字节）：thinking 16KB、工具总量 16KB。
    // 实测（2026-12-14，全量 102,161 条消息）：thinking 合计 160.0 MiB、tools_json 合计 196.5 MiB，
    // 超 16KB 的分别是 1,445 条 / 1,319 条 —— 占全部消息 1.4% / 1.3%（占各自非空消息 2.9% / 1.9%），都是少数。
    maxThinkingBytes: numCfg('agentRadarThinkingKB', 16) * 1024,
    maxToolsBytes: numCfg('agentRadarToolsKB', 16) * 1024,
  };
}

/** 打包后 worker 文件在 asar 外（asarUnpack），开发态直接在编译目录 */
function workerJsPath(): string {
  return path.join(__dirname, '..', 'radar', 'radar-worker.js')
    .replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

class AgentRadarService {
  private worker: Worker | null = null;
  private queryConn: RadarDb | null = null;
  private runningFlag = false;
  private workerCollectors: string[] = [];
  private lastRound: RoundStat | null = null;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartAttempts = 0;
  private readonly subs = new Set<(events: StateEvent[]) => void>();
  private readonly roundSubs = new Set<(stat: RoundStat) => void>();
  /** usageStats 短缓存（按天数分桶；与采集轮同节奏，见 usageStats） */
  private readonly usageCache = new Map<number, { at: number; result: { since: number; daily: any[]; tools: any[]; hours: number[] } }>();
  /** 带 reqId 的写回消息 → 等待 worker 回执（落库完成 / 失败原因） */
  private readonly pendingAcks = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private ackSeq = 0;

  /** 发一条写回消息并等 worker 回执；worker 未运行 / 超时 / 处理失败都 reject，调用方决定是否重试 */
  private callWorker(msg: Record<string, any>, timeoutMs = 15_000): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.worker) { reject(new Error('雷达 worker 未运行')); return; }
      const reqId = `${++this.ackSeq}_${Date.now().toString(36)}`;
      const timer = setTimeout(() => {
        this.pendingAcks.delete(reqId);
        reject(new Error('雷达 worker 回执超时'));
      }, timeoutMs);
      this.pendingAcks.set(reqId, { resolve, reject, timer });
      try {
        this.worker.postMessage({ ...msg, reqId });
      } catch (e: any) {
        clearTimeout(timer);
        this.pendingAcks.delete(reqId);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private rejectPendingAcks(err: Error): void {
    for (const p of this.pendingAcks.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pendingAcks.clear();
  }

  onStateEvents(fn: (events: StateEvent[]) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }

  /** 订阅采集轮结束（渲染层推送用：把各工具 installed/sourcePath 带到 UI 卡片） */
  onRound(fn: (stat: RoundStat) => void): () => void {
    this.roundSubs.add(fn);
    return () => this.roundSubs.delete(fn);
  }

  isRunning(): boolean {
    return this.runningFlag;
  }

  isEnabled(): boolean {
    return boolOn('agentRadarEnabled');
  }

  async start(): Promise<void> {
    if (this.runningFlag || this.worker) return;
    this.stopping = false;
    this.clearRestartTimer();
    const cfg = buildConfig();
    const root = ensureDataDir();
    const jsPath = workerJsPath();
    if (!fs.existsSync(jsPath)) {
      throw new Error(`雷达工作线程不存在: ${jsPath}`);
    }
    const worker = new Worker(jsPath, { workerData: { cfg, root } });
    this.worker = worker;
    worker.on('message', (msg: any) => {
      if (msg?.type === 'ready') {
        this.workerCollectors = Array.isArray(msg.collectors) ? msg.collectors : [];
        this.runningFlag = true;
        this.restartAttempts = 0;
        logger.info('[Radar] worker ready (tools=%s)', this.workerCollectors.join(',') || 'none');
      } else if (msg?.type === 'state') {
        const events: StateEvent[] = Array.isArray(msg.events) ? msg.events : [];
        for (const fn of this.subs) {
          try { fn(events); } catch { /* 订阅者异常不影响采集 */ }
        }
      } else if (msg?.type === 'round') {
        this.lastRound = msg.stat || null;
        if (this.lastRound) {
          for (const fn of this.roundSubs) {
            try { fn(this.lastRound); } catch { /* 订阅者异常不影响采集 */ }
          }
        }
      } else if (msg?.type === 'ack') {
        // 带 reqId 的写回消息处理完毕：摘要流水线据此等落库完成再读库 / 写笔记
        const key = String(msg.reqId || '');
        const p = this.pendingAcks.get(key);
        if (p) {
          this.pendingAcks.delete(key);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg);
          else p.reject(new Error(String(msg.error || '雷达 worker 处理失败')));
        }
      } else if (msg?.type === 'error') {
        logger.error('[Radar] worker error: %s', msg.message);
      }
    });
    worker.on('error', (e: any) => {
      logger.error('[Radar] worker crashed: %s', e?.message || e);
      this.runningFlag = false;
    });
    worker.on('exit', (code) => {
      if (code !== 0) logger.info('[Radar] worker exited (code=%s)', code);
      this.rejectPendingAcks(new Error('雷达 worker 已退出'));
      if (this.worker === worker) {
        this.worker = null;
        this.runningFlag = false;
        this.workerCollectors = [];
      }
      // 意外退出（崩溃/异常）→ 指数退避自动重启；此前卡在 running 的会话
      // 由 monitor 启动清扫 + 读路径防僵尸投影归位，不再依赖用户重启应用
      this.scheduleRestart();
    });
  }

  /** worker 意外退出后的自动重启：5s 起指数退避，上限 60s，ready 后清零 */
  private scheduleRestart(): void {
    if (this.stopping || this.worker || this.restartTimer) return;
    if (!this.isEnabled()) return;
    this.restartAttempts += 1;
    const delay = Math.min(5_000 * 2 ** (this.restartAttempts - 1), 60_000);
    logger.info('[Radar] worker restart in %ss (attempt %s)', Math.round(delay / 1000), this.restartAttempts);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || this.worker) return;
      this.start().catch((e: any) => {
        logger.error('[Radar] worker restart failed: %s', e?.message || e);
        this.scheduleRestart();
      });
    }, delay);
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearRestartTimer();
    const worker = this.worker;
    if (!worker) {
      this.runningFlag = false;
      return;
    }
    this.worker = null;
    this.runningFlag = false;
    this.workerCollectors = [];
    try { worker.postMessage({ type: 'stop' }); } catch { /* 已退出 */ }
    // 给线程 2.5s 优雅收尾（关库/清缓存），超时强杀（WAL 保证不脏库）
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { worker.terminate(); } catch {}
        resolve();
      }, 2500);
      worker.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }

  /** 手动触发一轮增量采集 */
  scanNow(): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'scan-now' });
      return true;
    } catch {
      return false;
    }
  }

  /** 解冻会话并强制重采（清指纹，下一轮 full 重建） */
  unfreeze(tool: string, sessionId: string): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'unfreeze', tool, sessionId });
      return true;
    } catch {
      return false;
    }
  }

  /** 手动存档（冻结）：标记写回 worker；调用方随后调 requestDigest 入队摘要 */
  freeze(tool: string, sessionId: string): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'set-frozen', tool, sessionId });
      return true;
    } catch {
      return false;
    }
  }

  /** AI 摘要写回（转交 worker 写入端；worker 未运行时静默丢弃，下次收口会重新提炼）
   *  summaryAt = 摘要对应的会话时间（不传则由 worker 取会话最近活动时间） */
  saveSummary(tool: string, sessionId: string, summary: string, msgCount: number, category = '', summaryAt = 0): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'save-summary', tool, sessionId, summary, msgCount, category, summaryAt });
      return true;
    } catch {
      return false;
    }
  }

  // ==================== 分块摘要：等待落库完成的写回 + 取材查询 ====================
  // 摘要流水线"写块 → 读块生成笔记时间线"必须看到刚写入的行，这几处都等 worker 回执而不是发了就算。
  // 回执超时 60s（默认 15s 过短：worker 偶尔赶上 WAL checkpoint / 大事务写入，15s 会误判超时）。
  private static readonly DIGEST_WRITE_ACK_TIMEOUT_MS = 60_000;

  /** 分块摘要整体替换（事务内清掉该会话全部轮次再写入）；落库完成后 resolve */
  replaceRounds(tool: string, sessionId: string, rounds: any[]): Promise<void> {
    return this.callWorker({ type: 'replace-rounds', tool, sessionId, rounds }, AgentRadarService.DIGEST_WRITE_ACK_TIMEOUT_MS).then(() => undefined);
  }

  /** AI 摘要写回并等待落库；model = 产出该摘要的模型（provider/modelId） */
  saveSummarySync(tool: string, sessionId: string, summary: string, msgCount: number, category = '', summaryAt = 0, model = ''): Promise<void> {
    return this.callWorker({ type: 'save-summary', tool, sessionId, summary, msgCount, category, summaryAt, model }, AgentRadarService.DIGEST_WRITE_ACK_TIMEOUT_MS).then(() => undefined);
  }

  /** 分块摘要指纹写回并等待落库 */
  saveDigestMark(tool: string, sessionId: string, mark: string): Promise<void> {
    return this.callWorker({ type: 'save-digest-mark', tool, sessionId, mark }, AgentRadarService.DIGEST_WRITE_ACK_TIMEOUT_MS).then(() => undefined);
  }

  /** 存档终稿写回并等待落库 */
  saveArchiveSnapshotSync(tool: string, sessionId: string, summary: string, msgCount: number): Promise<void> {
    return this.callWorker({ type: 'save-archive-snapshot', tool, sessionId, summary, msgCount }, AgentRadarService.DIGEST_WRITE_ACK_TIMEOUT_MS).then(() => undefined);
  }

  /** 分块摘要取材：某会话全部消息（正文 / 工具 JSON 在 SQL 内截断，不设条数上限） */
  getDigestMessages(tool: string, sessionId: string): any[] {
    const db = this.queryDb();
    return db ? db.getDigestMessages(tool, sessionId) : [];
  }

  /** 全量重摘候选（分页枚举，最近更新优先） */
  sessionsForDigestAll(minScore = 3, limit = 100, offset = 0): SessionRow[] {
    const db = this.queryDb();
    return db ? db.sessionsForDigestAll(minScore, limit, offset) : [];
  }

  /** 近期活跃会话的顶层卡片（待办候选原料） */
  recentSessionCards(windowMs: number, limit = 100): Array<{ tool: string; sessionId: string; title: string; summary: string; sourceUpdatedAt: number }> {
    const db = this.queryDb();
    return db ? db.recentSessionCards(windowMs, limit) : [];
  }

  /** 每个项目最近 N 个会话的顶层卡片（项目记忆 / 记忆蒸馏素材；形状同 projectRounds） */
  projectSessionCards(minScore = 3, opts: { localOnly?: boolean; limitPerProject?: number } = {}): Map<string, { projectDir: string; rounds: any[] }> {
    const db = this.queryDb();
    return db ? db.projectSessionCards(minScore, opts) : new Map();
  }

  /** 上次摘要落盘笔记库的指纹（只读连接查；无记录返回空串） */
  getNoteSyncMark(tool: string, sessionId: string): string {
    const db = this.queryDb();
    return db ? db.getNoteSyncMark(tool, sessionId) : '';
  }

  /** 摘要落盘指纹写回（转交 worker 写入端；落盘成功后调用，下次一致即跳过重写） */
  saveNoteSyncMark(tool: string, sessionId: string, mark: string): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'save-note-sync-mark', tool, sessionId, mark });
      return true;
    } catch {
      return false;
    }
  }

  /** 存档终稿写回（转交 worker 写入端；存档时点的定稿，之后新一轮摘要不覆盖它） */
  saveArchiveSnapshot(tool: string, sessionId: string, summary: string, msgCount: number): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'save-archive-snapshot', tool, sessionId, summary, msgCount });
      return true;
    } catch {
      return false;
    }
  }

  /** 闭合一轮定稿写回（转交 worker 写入端；radar_session_round 一行不可变定稿）
   *  closedAt = 本轮闭合时间（0=当前时间；补录轮传会话自身时间） */
  insertRound(tool: string, sessionId: string, fromMsg: number, toMsg: number, summary: string, reason: string, closedAt = 0): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'insert-round', tool, sessionId, fromMsg, toMsg, summary, reason, closedAt });
      return true;
    } catch {
      return false;
    }
  }

  /** 项目记忆蒸馏游标写回（转交 worker 写入端；记录上次蒸馏覆盖的定稿范围，去重判断用） */
  saveProjectMemory(projectKey: string, projectDir: string, roundCount: number, maxClosedAt: number): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'save-project-memory', projectKey, projectDir, roundCount, maxClosedAt });
      return true;
    } catch {
      return false;
    }
  }

  /** 按「工具 + 会话短锚」反查完整会话 id（旧格式摘要文件结构升级用） */
  findSessionByTag(tool: string, tag: string): { sessionId: string; summary: string } | null {
    const db = this.queryDb();
    return db ? db.findSessionByTag(tool, tag) : null;
  }

  /**
   * 笔记库会话文件回填（note-import 管道，转交 worker 写入端；异步执行，明细见 worker 日志）。
   * 传 seenKeys = 全量扫描语义（顺带做影子缺失标记）；不传 = 增量语义（只 upsert 变更条目）。
   */
  importSessionNotes(entries: NoteImportEntry[], seenKeys?: string[]): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'import-session-notes', entries, seenKeys });
      return true;
    } catch {
      return false;
    }
  }

  /** 项目轮次定稿清单（跨工具聚合，按项目分组；项目记忆蒸馏原料） */
  projectRounds(minScore = 3, opts: { localOnly?: boolean } = {}): Map<string, { projectDir: string; rounds: any[] }> {
    const db = this.queryDb();
    return db ? db.projectRounds(minScore, opts) : new Map();
  }

  /** 项目记忆蒸馏游标（无记录返回 null） */
  getProjectMemory(projectKey: string): { distilledAt: number; roundCount: number; maxClosedAt: number } | null {
    const db = this.queryDb();
    return db ? db.projectMemory(projectKey) : null;
  }

  /** 断点续接：每个项目最近一轮定稿（项目维度去重取最新） */
  latestRoundPerProject(minScore = 3, limit = 8): any[] {
    const db = this.queryDb();
    return db ? db.latestRoundPerProject(minScore, limit) : [];
  }

  /** 轮次定稿检索（问雷达一等素材；表未迁移时回退空）。scope 限定项目 + 轮次真实对话时间窗 */
  searchRounds(q: string, limit = 6, scope?: QueryScope): any[] {
    const db = this.queryDb();
    return db ? db.searchRounds(q, limit, scope) : [];
  }

  /** 按范围取轮次定稿（速查盘点素材）：项目 + 真实对话时间与窗口有交集，最新在前 */
  browseRounds(scope: QueryScope, limit = 400): any[] {
    const db = this.queryDb();
    return db ? db.browseRounds(scope, limit) : [];
  }

  /** 按范围浏览会话（速查盘点）：创建时间落在窗口内，按创建时间倒序；carried = 窗口前创建但窗口内有新定稿 */
  browseSessions(scope: QueryScope, opts: { limit?: number } = {}): { total: number; withSummary: number; rows: SessionRow[]; carried: SessionRow[] } {
    const db = this.queryDb();
    return db ? db.browseSessions(scope, opts) : { total: 0, withSummary: 0, rows: [], carried: [] };
  }

  /** 「项目」一级模块：某项目的真实对话（目录精确值由 services/workspace.ts 算好），最近活动倒序分页 */
  projectSessions(projectDirs: string[], opts: { limit?: number; offset?: number; tool?: string; excludeSessionIds?: string[] } = {}): {
    total: number; totalAll: number; running: number; lastAt: number; rows: SessionRow[];
    tools: Array<{ tool: string; count: number }>;
  } {
    const db = this.queryDb();
    return db ? db.projectSessions(projectDirs, opts) : { total: 0, totalAll: 0, running: 0, lastAt: 0, rows: [], tools: [] };
  }

  /** 项目清单（目录 basename 聚合；junk=临时/探针目录里的伪项目）：速查把问题里的项目名解析成过滤条件、筛选 chip 下拉的数据源 */
  projectIndex(): Array<{ name: string; dirs: string[]; sessions: number; lastAt: number; junk: boolean }> {
    const db = this.queryDb();
    return db ? db.projectIndex() : [];
  }

  /** 各 project_dir 下有内容的会话数与最近活动（口径同 projectSessions）：「项目」候选列表用 */
  projectActivity(): Map<string, { sessions: number; lastAt: number }> {
    const db = this.queryDb();
    return db ? db.projectActivity() : new Map();
  }

  /** 多关键词消息检索（一条 FTS + 一条 LIKE，标出每行命中的词）；scope 限定项目 + 消息时间窗 */
  searchMessagesAny(keywords: string[], opts: { limit?: number; scope?: QueryScope } = {}): any[] {
    const db = this.queryDb();
    return db ? db.searchMessagesAny(keywords, opts) : [];
  }

  /** 词频语料：全部会话标题 + 摘要 + 轮次定稿拼成一个字符串（速查切词数词频用；约 1MB，调用方自行缓存） */
  keywordCorpus(): string {
    const db = this.queryDb();
    if (!db) return '';
    try {
      const one = (sql: string): string => String((db.conn.prepare(sql).get() as any)?.t || '');
      return [
        one("SELECT group_concat(title, '\n') AS t FROM radar_session WHERE muted = 0"),
        one("SELECT group_concat(summary, '\n') AS t FROM radar_session WHERE muted = 0"),
        one("SELECT group_concat(summary, '\n') AS t FROM radar_session_round"),
      ].join('\n');
    } catch { return ''; }
  }

  /** 近期轮次定稿（遗留闭环原料，按闭合时间新鲜度） */
  recentRounds(windowMs: number, limit = 100): any[] {
    const db = this.queryDb();
    return db ? db.recentRounds(windowMs, limit) : [];
  }

  /** 用量统计（近 N 天每日/各工具/时段分布，纯 SQL 零 AI）。
   *  结果短缓存：这是按天粒度的直方图，数据最多随采集轮（默认 60s）变一次；而雷达页挂载、启动预热、
   *  雷达事件后的刷新都会打这个 5 万行的覆盖索引扫描 + JS 聚合（≈100ms 同步占主进程），没缓存就是每次都算 */
  usageStats(days = 14): { since: number; daily: any[]; tools: any[]; hours: number[] } {
    const empty: { since: number; daily: any[]; tools: any[]; hours: number[] } = { since: 0, daily: [], tools: [], hours: new Array(24).fill(0) };
    const hit = this.usageCache.get(days);
    if (hit && Date.now() - hit.at < USAGE_CACHE_MS) return { ...hit.result, daily: hit.result.daily.slice(), tools: hit.result.tools.slice(), hours: hit.result.hours.slice() };
    const db = this.queryDb();
    let result = empty;
    if (db) {
      try { result = db.usageStats(days); } catch { /* 查询失败按空统计 */ }
    }
    this.usageCache.set(days, { at: Date.now(), result });
    return { ...result, daily: result.daily.slice(), tools: result.tools.slice(), hours: result.hours.slice() };
  }

  /** 无价值标记写回（转交 worker 写入端；worker 未运行时返回 false 由调用方提示） */
  setMuted(tool: string, sessionId: string, muted: boolean): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'save-muted', tool, sessionId, muted });
      return true;
    } catch {
      return false;
    }
  }

  /** 会话标题写回（转交 worker 写入端；worker 未运行时静默丢弃） */
  updateTitle(tool: string, sessionId: string, title: string): boolean {
    if (!this.worker) return false;
    try {
      this.worker.postMessage({ type: 'save-title', tool, sessionId, title });
      return true;
    } catch {
      return false;
    }
  }

  status(): any {
    const enabled = this.isEnabled();
    const db = this.queryDb();
    return {
      enabled,
      running: this.runningFlag,
      dataDir: radarDataDir(),
      collectors: this.workerCollectors,
      allTools: [...ALL_TOOLS],
      lastRound: this.lastRound,
      stats: db ? db.stats() : null,
    };
  }

  roundStat(): RoundStat | null {
    return this.lastRound;
  }

  toolStats(): { tool: string; sessions: number; running: number; lastActivity: number }[] {
    const db = this.queryDb();
    return db ? db.toolStats() : [];
  }

  /** 工具状态清单（雷达页卡片三态用）：启用集（config 口径，与 defaultCollectors 一致）
   *  + 最近采集轮回报的 installed/sourcePath；首轮未跑完无回报数据时，主进程同步探测一次
   *  （sourceStatus 只是 fs.existsSync 级别的检查，代价可忽略），避免未安装工具开局被误标已安装 */
  private toolStates(): { tool: string; enabled: boolean; installed: boolean; sourcePath: string }[] {
    const cfgTools = String(appConfig.getConfig('agentRadarTools') || '')
      .split(',').map((s) => s.trim()).filter(Boolean)
      .filter((t) => (ALL_TOOLS as readonly string[]).includes(t));
    const enabled = new Set(cfgTools.length ? cfgTools : [...ALL_TOOLS]);
    const round = new Map((this.lastRound?.tools || []).map((t) => [t.tool, t]));
    let probe: Map<string, { installed: boolean; path: string }> | null = null;
    return [...ALL_TOOLS].map((tool) => {
      const stat = round.get(tool);
      if (stat) {
        return { tool, enabled: enabled.has(tool), installed: stat.installed !== false, sourcePath: stat.sourcePath || '' };
      }
      if (!probe) {
        probe = new Map();
        try {
          for (const c of defaultCollectors(buildConfig())) {
            try { const st = c.sourceStatus?.(); if (st) probe.set(c.tool, st); } catch { /* 单工具探测失败跳过 */ }
          }
        } catch { /* 探测整体失败则全部按已安装兜底 */ }
      }
      const p = probe.get(tool);
      return {
        tool,
        enabled: enabled.has(tool),
        installed: p ? p.installed : true,
        sourcePath: p?.path || '',
      };
    });
  }

  /** 雷达页仪表盘一次取全：工具卡片 + 工具状态清单 + 最近跃迁 + 最近活跃会话 */
  dashboard(): any {
    const db = this.queryDb();
    return {
      cards: db ? db.overviewCards() : [],
      toolStates: this.toolStates(),
      sessions: db ? db.recentSessions(15) : [],
      stats: db ? db.stats() : null,
      lastRound: this.lastRound,
    };
  }

  listSessions(opts: { tool?: string; page?: number; pageSize?: number }): any {
    const db = this.queryDb();
    if (!db) return { total: 0, rows: [] };
    const pageSize = Math.min(Math.max(opts.pageSize || 50, 1), 200);
    const page = Math.max(opts.page || 1, 1);
    return db.listSessions({ tool: opts.tool || undefined, limit: pageSize, offset: (page - 1) * pageSize });
  }

  sessionsByRange(start: number, end: number, limit: number | null = 20, opts: { localOnly?: boolean } = {}): { total: number; rows: SessionRow[] } {
    const db = this.queryDb();
    return db ? db.sessionsByRange(start, end, limit, opts) : { total: 0, rows: [] };
  }

  /** 他机同步影子会话在时间窗内定稿的轮次（跨设备昨日简报素材） */
  syncedRoundsByRange(start: number, end: number): Array<{ projectDir: string; tool: string; sessionId: string; title: string; roundNo: number; summary: string; closedAt: number }> {
    const db = this.queryDb();
    return db ? db.syncedRoundsByRange(start, end) : [];
  }

  /** 摘要时间落在时间窗内的他机影子会话（跨设备昨日简报素材，顶部摘要兜底） */
  syncedSessionsBySummaryRange(start: number, end: number): Array<{ projectDir: string; tool: string; sessionId: string; title: string; summary: string; summaryAt: number }> {
    const db = this.queryDb();
    return db ? db.syncedSessionsBySummaryRange(start, end) : [];
  }

  findSessions(q: string): any[] {
    const db = this.queryDb();
    return db ? db.findSessions(q) : [];
  }

  searchMessages(q: string, limit = 50): any[] {
    const db = this.queryDb();
    return db ? db.searchMessages(q, limit) : [];
  }

  /** 会话级检索（摘要注入）：关键词命中标题/摘要的会话，按命中词数排序；scope 限定项目 + 会话创建时间窗 */
  searchSessionsByText(keywords: string[], limit = 8, scope?: QueryScope): any[] {
    const db = this.queryDb();
    return db ? db.searchSessionsByText(keywords, limit, scope) : [];
  }

  getMessages(tool: string, sessionId: string, limit?: number): any[] {
    const db = this.queryDb();
    // 详情页"分段摘要 + 原始问题"要能看到超长会话的尾部：允许显式放大上限（缺省仍 2000）
    return db ? db.getMessages(tool, sessionId, Math.min(Math.max(limit || 2000, 1), 10_000)) : [];
  }

  /** 时间窗内的消息（昨日简报按日切片用） */
  messagesByRange(tool: string, sessionId: string, start: number, end: number): any[] {
    const db = this.queryDb();
    return db ? db.messagesByRange(tool, sessionId, start, end) : [];
  }

  /** 单个会话元信息（会话详情页头部用） */
  sessionInfo(tool: string, sessionId: string): any {
    const db = this.queryDb();
    return db ? db.getSession(tool, sessionId) : null;
  }

  /** 会话首条用户消息（原始问题；摘要详情页展示用） */
  firstUserMessage(tool: string, sessionId: string): string {
    const db = this.queryDb();
    return db ? db.firstUserMessage(tool, sessionId) : '';
  }

  /** 会话用户提问条数（区别于按原始记录计的 message_count） */
  userMessageCount(tool: string, sessionId: string): number {
    const db = this.queryDb();
    return db ? db.userMessageCount(tool, sessionId) : 0;
  }

  /** 对话口径统计（用户/AI 有正文的消息条数，及其中已被摘要覆盖的条数） */
  dialogueStats(tool: string, sessionId: string, coveredSeq: number): { total: number; covered: number; userTotal: number } {
    const db = this.queryDb();
    return db ? db.dialogueStats(tool, sessionId, coveredSeq) : { total: 0, covered: 0, userTotal: 0 };
  }

  /** 摘要分页列表（会话档案「摘要」视图；只读查询，支持工具/会话类型/日期筛选，按 AI 对话时间倒序） */
  summaries(opts: { tool?: string; q?: string; category?: string; date?: string; page?: number; pageSize?: number }): any {
    const db = this.queryDb();
    return db ? db.summariesPage(opts) : { total: 0, rows: [] };
  }

  /** 摘要日期分布计数（摘要日历用：按 AI 对话时间归到东八区自然日） */
  summaryDateCounts(opts: { tool?: string } = {}): { date: string; count: number }[] {
    const db = this.queryDb();
    return db ? db.summaryDateCounts(opts) : [];
  }

  /** 高价值但还没摘要的会话（存量补摘要用） */
  sessionsNeedingSummary(minScore = 3, limit = 200): any[] {
    const db = this.queryDb();
    return db ? db.sessionsNeedingSummary(minScore, limit) : [];
  }

  /** 活跃会话的暂存稿补刷新候选（定时巡检用：持续 running 的会话不再依赖 idle 事件） */
  sessionsNeedingRollingRefresh(minScore = 3, minAgeMs = 30 * 60_000, limit = 200): SessionRow[] {
    const db = this.queryDb();
    return db ? db.sessionsNeedingRollingRefresh(minScore, minAgeMs, limit) : [];
  }

  /** 近期有新增但已不在 running 的会话（实时摘要兜底：应用启动前已收口、等不到 idle 事件的会话） */
  sessionsNeedingRecentRealtime(minScore = 3, sinceMs = 86_400_000, minAgeMs = 30 * 60_000, limit = 200): SessionRow[] {
    const db = this.queryDb();
    return db ? db.sessionsNeedingRecentRealtime(minScore, sinceMs, minAgeMs, limit) : [];
  }

  /** 未闭合轮次的会话（补摘扫描用；windowMs 传超大值可全量回溯历史积压，见 radar-digest 引导机制） */
  sessionsWithUnclosedRounds(minScore = 3, limit = 200, windowMs = 7 * 86_400_000): SessionRow[] {
    const db = this.queryDb();
    return db ? db.sessionsWithUnclosedRounds(minScore, limit, windowMs) : [];
  }

  /** 轮次游标：最后一轮闭合到的消息数（摘要闭合门槛用；表未迁移时回退 0） */
  lastRoundPoint(tool: string, sessionId: string): number {
    const db = this.queryDb();
    return db ? db.lastRoundPoint(tool, sessionId) : 0;
  }

  /** 最近一轮定稿（存档定稿补漏用） */
  latestRound(tool: string, sessionId: string): { summary: string; toMsg: number } | null {
    const db = this.queryDb();
    return db ? db.latestRound(tool, sessionId) : null;
  }

  /** 某会话的轮次定稿时间线（轮次升序，档案页展示用） */
  listRounds(tool: string, sessionId: string): any[] {
    const db = this.queryDb();
    return db ? db.listRounds(tool, sessionId) : [];
  }

  stateEvents(tool: string, sessionId: string): any[] {
    const db = this.queryDb();
    return db ? db.stateEvents(tool, sessionId) : [];
  }

  /** 会话消息流（移动端会话详情只读用） */
  sessionMessages(tool: string, sessionId: string): any[] {
    const db = this.queryDb();
    return db ? db.getMessages(tool, sessionId) : [];
  }

  /** UI 查询专用只读连接：库文件出现后才建立（首次开启时线程先建库） */
  private queryDb(): RadarDb | null {
    if (this.queryConn) return this.queryConn;
    if (!fs.existsSync(dbPath(radarDataDir()))) return null;
    try {
      this.queryConn = new RadarDb(radarDataDir(), { readonly: true });
    } catch (e: any) {
      logger.error('[Radar] open readonly query db failed: %s', e?.message || e);
      return null;
    }
    return this.queryConn;
  }

  // ==================== 提炼层快照（备份 / 恢复） ====================
  //
  // radar.db 全文库可达 GB 级，整库备份不现实也无必要：radar_message 全文可从本机 AI 工具源
  // 重新采集，真正不可再生的是「提炼层 + 人工状态」。快照只导出三张小表：
  //   radar_session（元数据 + summary/archive_summary + muted 等人工标记，只取有摘要/存档终稿/人工标记的行）
  //   radar_session_round（全部轮次定稿，不可变）
  //   radar_project_memory（项目蒸馏去重游标）
  // 快照 JSON 随主库备份生成同名伴随文件（<主备份名>-radar.json），恢复时一并回灌。

  /** 导出提炼层快照 JSON（radar.db 不存在/雷达未开启返回 null） */
  radarSnapshotJson(): string | null {
    const db = this.queryDb();
    if (!db) return null;
    try {
      const dumpTable = (table: string, where?: string): { columns: string[]; rows: any[] } => {
        const cols = (db.conn.prepare(`PRAGMA table_info(${table})`).all() as any[]).map((c) => c.name);
        const sql = `SELECT ${cols.map((c) => `"${c}"`).join(',')} FROM "${table}"${where ? ' WHERE ' + where : ''}`;
        return { columns: cols, rows: db.conn.prepare(sql).all() as any[] };
      };
      const snap = {
        version: 1,
        createdAt: new Date().toISOString(),
        tables: {
          radar_session: dumpTable(
            'radar_session',
            `IFNULL(summary,'') <> '' OR IFNULL(archive_summary,'') <> '' OR IFNULL(muted,0) = 1`,
          ),
          radar_session_round: dumpTable('radar_session_round'),
          radar_project_memory: dumpTable('radar_project_memory'),
        },
      };
      return JSON.stringify(snap);
    } catch (e: any) {
      logger.warn('[Radar] 提炼层快照导出失败: %s', e?.message || e);
      return null;
    }
  }

  /**
   * 恢复提炼层快照（一次性写连接，用完即关；与 worker 写入端 WAL 并发安全，busy_timeout 兜底）。
   * radar_session 只 UPDATE 已有行（保护 last_synced_seq 等采集游标）+ INSERT 缺失行；
   * 轮次与游标表不可变，INSERT OR REPLACE 直写。返回 { ok, counts?, error? }。
   * replaceRounds=true（全量重摘回滚）：先把快照涉及会话的轮次全部清掉再写回——重摘后的分块数可能比
   * 快照里的旧轮次多，不清理会留下快照里没有的新块。
   */
  restoreRadarSnapshot(json: string, opts: { replaceRounds?: boolean } = {}): { ok: boolean; counts?: Record<string, number>; error?: string } {
    let snap: any;
    try { snap = JSON.parse(String(json || '')); } catch (e: any) { return { ok: false, error: '快照 JSON 解析失败' }; }
    if (!snap || snap.version !== 1 || !snap.tables) return { ok: false, error: '快照格式不认识（version != 1）' };
    const counts: Record<string, number> = {};
    let conn: RadarDb | null = null;
    try {
      conn = new RadarDb(radarDataDir());
      const c = conn.conn;
      for (const table of ['radar_session', 'radar_session_round', 'radar_project_memory']) {
        const t = snap.tables[table];
        if (!t || !Array.isArray(t.rows)) continue;
        const existing = (c.prepare(`PRAGMA table_info(${table})`).all() as any[]).map((x) => x.name);
        const cols = (t.columns as string[]).filter((x) => existing.includes(x));
        if (!cols.length) continue;
        const placeholders = cols.map(() => '?').join(',');
        const setClause = cols.filter((x) => !['tool', 'session_id', 'round_no', 'project_key'].includes(x))
          .map((x) => `"${x}" = ?`).join(',');
        const upStmt = setClause
          ? c.prepare(`UPDATE "${table}" SET ${setClause} WHERE "tool" = ? AND "session_id" = ?`)
          : null;
        const insStmt = c.prepare(`INSERT OR REPLACE INTO "${table}" (${cols.map((x) => `"${x}"`).join(',')}) VALUES (${placeholders})`);
        if (table === 'radar_session_round' && opts.replaceRounds) {
          const delStmt = c.prepare('DELETE FROM radar_session_round WHERE tool = ? AND session_id = ?');
          const seen = new Set<string>();
          for (const row of t.rows) {
            const k = `${row.tool}/${row.session_id}`;
            if (seen.has(k)) continue;
            seen.add(k);
            delStmt.run(row.tool, row.session_id);
          }
        }
        let n = 0;
        for (const row of t.rows) {
          const vals = cols.map((x) => row[x] ?? null);
          if (table === 'radar_session' && upStmt) {
            const has = c.prepare(`SELECT 1 FROM radar_session WHERE "tool" = ? AND "session_id" = ?`)
              .get(row.tool, row.session_id);
            if (has) {
              upStmt.run(...vals, row.tool, row.session_id);
              n++;
              continue;
            }
          }
          insStmt.run(...vals);
          n++;
        }
        counts[table] = n;
      }
      logger.info('[Radar] 提炼层快照恢复完成: %s', JSON.stringify(counts));
      return { ok: true, counts };
    } catch (e: any) {
      logger.error('[Radar] 提炼层快照恢复失败: %s', e?.message || e);
      return { ok: false, error: e?.message || String(e) };
    } finally {
      try { conn?.close(); } catch { /* 忽略 */ }
    }
  }
}

export const agentRadar = new AgentRadarService();
