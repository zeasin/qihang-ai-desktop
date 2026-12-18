/**
 * 雷达工作线程入口：采集内核（collectors + ingest + monitor）整体跑在独立线程，
 * 重 IO/CPU（整文件解析、zstd 解压、SQLCipher 解密、批量入库）不堵 Electron 主进程。
 * 与主进程的协议（postMessage）：
 *   主 → 线程：{ type: 'start', cfg, root } / { type: 'scan-now' } / { type: 'stop' }
 *   线程 → 主：{ type: 'ready', collectors } / { type: 'state', events } / { type: 'round', stat } / { type: 'error', message }
 */
import { parentPort, workerData } from 'node:worker_threads';
import { RadarDb } from './radar-db';
import type { NoteImportEntry } from './radar-db';
import { FingerprintStore } from './fingerprint-store';
import { RadarIngestLoop } from './radar-ingest';
import { RadarMonitorLoop } from './radar-monitor';
import { defaultCollectors } from './collectors/registry';
import type { HubCollector } from './types';
import type { RadarConfig } from './radar-config';

const LOG = (msg: string, ...args: any[]) => console.log('[RADAR-WORKER]', msg, ...args);

interface StartPayload {
  type: 'start';
  cfg: RadarConfig;
  root: string;
}

type WorkerInMessage = StartPayload | { type: 'scan-now' } | { type: 'stop' }
  | { type: 'unfreeze'; tool: string; sessionId: string }
  | { type: 'set-frozen'; tool: string; sessionId: string }
  | { type: 'save-summary'; tool: string; sessionId: string; summary: string; msgCount: number; category?: string; summaryAt?: number }
  | { type: 'save-note-sync-mark'; tool: string; sessionId: string; mark: string }
  | { type: 'save-archive-snapshot'; tool: string; sessionId: string; summary: string; msgCount: number }
  | { type: 'insert-round'; tool: string; sessionId: string; fromMsg: number; toMsg: number; summary: string; reason: string; closedAt?: number }
  | { type: 'save-project-memory'; projectKey: string; projectDir: string; roundCount: number; maxClosedAt: number }
  | { type: 'save-title'; tool: string; sessionId: string; title: string }
  | { type: 'save-muted'; tool: string; sessionId: string; muted: boolean }
  | { type: 'import-session-notes'; entries: NoteImportEntry[]; seenKeys: string[] };

const post = (msg: any): void => {
  try { parentPort?.postMessage(msg); } catch { /* 主进程已退出等场景 */ }
};

let db: RadarDb | null = null;
let fps: FingerprintStore | null = null;
let ingest: RadarIngestLoop | null = null;
let monitor: RadarMonitorLoop | null = null;
let scoreTimer: NodeJS.Timeout | null = null;
let maintenanceTimer: NodeJS.Timeout | null = null;
let collectors: HubCollector[] = [];

/** 定期维护间隔（6 小时）：裁剪超保留期的正文 + 状态事件，并把 WAL 归零 */
const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60_000;

/**
 * 库维护：正本库只增不减是最大的问题（FTS 索引 + 正文 + WAL 一路涨）。
 * 这里做三件事：裁剪超保留期的消息正文、裁剪旧状态事件、WAL 归零。
 * 裁剪只删 radar_message 行，会话行与 AI 摘要照常保留 —— 列表/统计/摘要检索不受影响。
 */
function runMaintenance(cfg: RadarConfig, tag: string): void {
  if (!db) return;
  try {
    const cutMsgs = db.pruneOldMessages(cfg.retentionDays);
    const cutEvents = db.pruneStateEvents(30);
    db.checkpointWal('TRUNCATE');
    const usage = db.diskUsage();
    LOG(`maintenance(${tag}): pruned ${cutMsgs} messages / ${cutEvents} events, `
      + `disk=${(usage.total / 1048576).toFixed(0)}MB (db=${(usage.db / 1048576).toFixed(0)}MB wal=${(usage.wal / 1048576).toFixed(0)}MB)`);
  } catch (e: any) {
    LOG('maintenance failed:', String(e?.message || e));
  }
}

function start(payload: StartPayload): void {
  const { cfg, root } = payload;
  db = new RadarDb(root);
  fps = new FingerprintStore(root);
  // 价值分动态刷新：启动校准一次 + 运行中每 10 分钟滚动重算（会话续聊长出新内容后分数跟着涨）
  try {
    const n = db.refreshValueScores();
    if (n) LOG(`value scores refreshed for ${n} session(s)`);
  } catch (e: any) {
    LOG('refresh value scores failed:', String(e?.message || e));
  }
  scoreTimer = setInterval(() => {
    try {
      const n = db?.refreshValueScores() || 0;
      if (n) LOG(`value scores refreshed for ${n} session(s)`);
    } catch { /* 下一轮再试 */ }
  }, 10 * 60_000);
  // 库维护：启动后先跑一轮（延迟避开首轮采集），之后每 6 小时一次
  setTimeout(() => runMaintenance(cfg, 'startup'), 120_000);
  maintenanceTimer = setInterval(() => runMaintenance(cfg, 'scheduled'), MAINTENANCE_INTERVAL_MS);
  collectors = defaultCollectors(cfg);
  ingest = new RadarIngestLoop(db, fps, collectors, cfg);
  ingest.onRound = (stat) => post({ type: 'round', stat });
  monitor = new RadarMonitorLoop(db, collectors, cfg, (tool) => ingest?.markDirty(tool));
  monitor.onStateEvents((events) => {
    // 会话收口（idle）时落规则价值分：先算分再转发，主进程的摘要门槛读到的就是最新分
    const wdb = db;
    for (const e of events) {
      if (e.state !== 'idle' || !wdb) continue;
      try { wdb.saveValueScore(e.tool, e.sessionId, wdb.computeValueScore(e.tool, e.sessionId)); } catch { /* 打分失败不影响转发 */ }
    }
    post({ type: 'state', events });
  });
  ingest.start();
  monitor.start();
  LOG(`started (tools=${collectors.map((c) => c.tool).join(',') || 'none'})`);
  post({ type: 'ready', collectors: collectors.map((c) => c.tool) });
}

async function stop(): Promise<void> {
  if (scoreTimer) { clearInterval(scoreTimer); scoreTimer = null; }
  if (maintenanceTimer) { clearInterval(maintenanceTimer); maintenanceTimer = null; }
  try { monitor?.stop(); } catch {}
  try { ingest?.stop(); } catch {}
  for (const c of collectors) {
    try { await c.dispose(); } catch { /* 单个清理失败不影响退出 */ }
  }
  collectors = [];
  monitor = null;
  ingest = null;
  try { fps?.dispose(); } catch {}
  fps = null;
  try { db?.conn.close(); } catch {}
  db = null;
  LOG('stopped');
}

if (parentPort) {
  parentPort.on('message', (msg: WorkerInMessage) => {
    try {
      if (msg.type === 'start') {
        start(msg);
      } else if (msg.type === 'scan-now') {
        void ingest?.syncNow('manual');
      } else if (msg.type === 'unfreeze') {
        // 解冻并强制重采：清冻结标记 + 归零指纹（下一轮按 full 重建），随后立刻触发一轮
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && fps && tool && sessionId) {
          db.setFrozen(tool, [sessionId], false, '');
          fps.set(tool, sessionId, { sourceUpdatedAt: 0, messageCount: 0, lastSyncedSeq: 0 });
          LOG('unfroze', `${tool}/${sessionId.slice(0, 24)}, recollect queued`);
          void ingest?.syncNow('unfreeze');
        }
      } else if (msg.type === 'set-frozen') {
        // 手动存档：只写冻结标记；摘要由主进程收到成功返回后自行入队（requestDigest）
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && tool && sessionId) {
          db.setFrozen(tool, [sessionId], true, 'manual');
          LOG('froze', `${tool}/${sessionId.slice(0, 24)} (manual archive)`);
        }
      } else if (msg.type === 'save-summary') {
        // 主进程 AI 摘要写回（主进程只持只读连接，写操作统一回到 worker 写入端）
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && tool && sessionId) db.saveSummary(tool, sessionId, String(msg.summary || ''), Number(msg.msgCount) || 0, String(msg.category || ''), Number(msg.summaryAt) || 0);
      } else if (msg.type === 'save-note-sync-mark') {
        // 摘要落盘笔记库指纹写回（增量同步去重：一致则下次跳过重写）
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && tool && sessionId) db.saveNoteSyncMark(tool, sessionId, String(msg.mark || ''));
      } else if (msg.type === 'save-archive-snapshot') {
        // 存档终稿写回：存档时点的定稿，之后新一轮摘要不覆盖它
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && tool && sessionId) db.saveArchiveSnapshot(tool, sessionId, String(msg.summary || ''), Number(msg.msgCount) || 0);
      } else if (msg.type === 'insert-round') {
        // 轮次闭合写回：不可变定稿落 radar_session_round（轮次游标随之推进）
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && tool && sessionId) {
          db.insertRound(tool, sessionId, Number(msg.fromMsg) || 0, Number(msg.toMsg) || 0, String(msg.summary || ''), String(msg.reason || ''), Number(msg.closedAt) || 0);
        }
      } else if (msg.type === 'save-project-memory') {
        // 项目记忆蒸馏游标写回：记录上次蒸馏覆盖的定稿数与最新闭合时间（去重判断）
        const projectKey = String(msg.projectKey || '');
        if (db && projectKey) db.saveProjectMemory(projectKey, String(msg.projectDir || ''), Number(msg.roundCount) || 0, Number(msg.maxClosedAt) || 0);
      } else if (msg.type === 'save-title') {
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && tool && sessionId) db.updateTitle(tool, sessionId, String(msg.title || ''));
      } else if (msg.type === 'save-muted') {
        // 无价值标记写回：muted=1 退出摘要队列与检索面（列表仍可见，可取消）
        const tool = String(msg.tool || '');
        const sessionId = String(msg.sessionId || '');
        if (db && tool && sessionId) db.setMuted(tool, sessionId, msg.muted === true);
      } else if (msg.type === 'import-session-notes') {
        // 笔记库会话文件回填（note-import 管道）：影子行/本机行差量 upsert + 影子清理（24h 宽限期）
        const entries = Array.isArray(msg.entries) ? msg.entries : [];
        const seenKeys = Array.isArray(msg.seenKeys) ? msg.seenKeys.map(String) : [];
        if (db) {
          let inserted = 0;
          let updated = 0;
          for (const e of entries) {
            try {
              const r = db.upsertSessionFromNote(e);
              if (r === 'inserted') inserted++;
              else if (r === 'updated') updated++;
            } catch (err: any) {
              LOG('import session note failed:', `${e?.tool}/${String(e?.sessionId || '').slice(0, 24)}`, String(err?.message || err));
            }
          }
          let removed = 0;
          try { removed = db.pruneShadowSessions(seenKeys); } catch (err: any) { LOG('prune shadow sessions failed:', String(err?.message || err)); }
          if (inserted || updated || removed) {
            LOG(`note import: scanned=${entries.length} inserted=${inserted} updated=${updated} removed=${removed}`);
          }
        }
      } else if (msg.type === 'stop') {
        void stop().then(() => process.exit(0));
      }
    } catch (e: any) {
      LOG('message error:', String(e?.message || e));
      post({ type: 'error', message: String(e?.message || e) });
    }
  });
  // workerData 兜底：worker_threads 构造参数直接带配置，避免主进程错过 start 消息窗口
  if (workerData && workerData.cfg && workerData.root) {
    start({ type: 'start', cfg: workerData.cfg, root: workerData.root });
  }
}
