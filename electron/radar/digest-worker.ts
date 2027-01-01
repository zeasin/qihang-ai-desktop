/**
 * AI 摘要 / 项目记忆 / 对话沉淀 后台 worker（worker_thread）。
 *
 * 主进程不再直接跑 radar-digest / radar-project-memory / chat-digest 的重活：
 *   - 本 worker 复用原有流水线模块（radar-digest.ts / radar-project-memory.ts / chat-digest.ts），
 *     通过 setDigestHost 注入宿主适配器——
 *       读：直接打开 radar.db 的只读连接（WAL 并发读安全，不占主线程）；
 *       写：发 RPC 给主进程，由主进程交给 radar-worker 写入端串行落库（单写者规则不变）；
 *   - 实时触发事件（state / round）由主进程转发进来；
 *   - 全量重摘进度经 progress 消息推回主进程，再转发渲染层 / 写状态文件。
 *
 * 同时适用于日常实例（主进程 spawn Worker）与命令行后台重摘（无窗口 + digest-only 雷达 worker）。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { RadarDb, dbPath } from './radar-db';
import { radarDataDir } from './radar-config';
import { setDigestHost, type DigestHost } from './digest-host';
import * as fs from 'node:fs';

if (!parentPort) throw new Error('digest-worker must be started as worker_thread');
const port = parentPort;

interface PendingRpc { resolve: (v: any) => void; reject: (e: Error) => void }
const pendingRpc = new Map<number, PendingRpc>();
let rpcSeq = 0;
function rpc<T = any>(method: string, args: any[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++rpcSeq;
    pendingRpc.set(id, { resolve, reject });
    port.postMessage({ type: 'rpc', id, method, args });
  });
}
function rpcFire(method: string, args: any[]): boolean {
  void rpc(method, args).catch(() => { /* 写 RPC 失败由主进程日志记录 */ });
  return true;
}

// ---------- 只读雷达库连接（懒打开；文件不存在返回 null） ----------
let readConn: RadarDb | null = null;
function db(): RadarDb | null {
  if (readConn) return readConn;
  try {
    if (!fs.existsSync(dbPath(radarDataDir()))) return null;
    readConn = new RadarDb(radarDataDir(), { readonly: true });
    return readConn;
  } catch { return null; }
}
function snapshotJson(): string | null {
  const d = db();
  if (!d) return null;
  try {
    const dumpTable = (table: string, where?: string): { columns: string[]; rows: any[] } => {
      const cols = (d.conn.prepare(`PRAGMA table_info(${table})`).all() as any[]).map((c) => c.name);
      const sql = `SELECT ${cols.map((c) => `"${c}"`).join(',')} FROM "${table}"${where ? ' WHERE ' + where : ''}`;
      return { columns: cols, rows: d.conn.prepare(sql).all() as any[] };
    };
    return JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      tables: {
        radar_session: dumpTable('radar_session', `IFNULL(summary,'') <> '' OR IFNULL(archive_summary,'') <> '' OR IFNULL(muted,0) = 1`),
        radar_session_round: dumpTable('radar_session_round'),
        radar_project_memory: dumpTable('radar_project_memory'),
      },
    });
  } catch { return null; }
}

let radarEnabled = true;
const stateListeners = new Set<(events: any[]) => void>();
const roundListeners = new Set<(stat: any) => void>();

const host: DigestHost = {
  isEnabled: () => radarEnabled,
  isRunning: () => radarEnabled,
  onStateEvents: (fn) => { stateListeners.add(fn); return () => stateListeners.delete(fn); },
  onRound: (fn) => { roundListeners.add(fn); return () => roundListeners.delete(fn); },
  sessionInfo: (t, s) => { const d = db(); return d ? d.getSession(t, s) : null; },
  getDigestMessages: (t, s) => { const d = db(); return d ? d.getDigestMessages(t, s) : []; },
  listRounds: (t, s) => { const d = db(); return d ? d.listRounds(t, s) : []; },
  replaceRounds: (t, s, rounds) => rpc('replaceRounds', [t, s, rounds]),
  saveSummarySync: (t, s, sum, n, cat, at, model) => rpc('saveSummarySync', [t, s, sum, n, cat, at, model]),
  saveDigestMark: (t, s, m) => rpc('saveDigestMark', [t, s, m]),
  saveArchiveSnapshotSync: (t, s, sum, n) => rpc('saveArchiveSnapshotSync', [t, s, sum, n]),
  saveArchiveSnapshot: (t, s, sum, n) => rpcFire('saveArchiveSnapshot', [t, s, sum, n]),
  insertRound: (t, s, f, to, sum, r, c) => rpcFire('insertRound', [t, s, f, to, sum, r, c]),
  latestRound: (t, s) => { const d = db(); return d ? d.latestRound(t, s) : null; },
  lastRoundPoint: (t, s) => { const d = db(); return d ? d.lastRoundPoint(t, s) : 0; },
  dialogueStats: (t, s, c) => { const d = db(); return d ? d.dialogueStats(t, s, c) : { total: 0, covered: 0, userTotal: 0 }; },
  firstUserMessage: (t, s) => { const d = db(); return d ? d.firstUserMessage(t, s) : ''; },
  updateTitle: (t, s, title, src) => rpcFire('updateTitle', [t, s, title, src]),
  getNoteSyncMark: (t, s) => { const d = db(); return d ? d.getNoteSyncMark(t, s) : ''; },
  saveNoteSyncMark: (t, s, m) => rpcFire('saveNoteSyncMark', [t, s, m]),
  sessionsNeedingSummary: (m, l) => { const d = db(); return d ? d.sessionsNeedingSummary(m as number, l as number) : []; },
  sessionsWithUnclosedRounds: (m, l, w) => { const d = db(); return d ? d.sessionsWithUnclosedRounds(m as number, l as number, w as number) : []; },
  sessionsNeedingRollingRefresh: (m, a, l) => { const d = db(); return d ? d.sessionsNeedingRollingRefresh(m as number, a as number, l as number) : []; },
  sessionsNeedingRecentRealtime: (m, since, a, l) => { const d = db(); return d ? d.sessionsNeedingRecentRealtime(m as number, since as number, a as number, l as number) : []; },
  summaries: (o) => { const d = db(); return d ? d.summariesPage(o) : { total: 0, rows: [] }; },
  sessionsForDigestAll: (m, l, o) => { const d = db(); return d ? d.sessionsForDigestAll(m as number, l as number, o as number) : []; },
  radarSnapshotJson: () => snapshotJson(),
  projectSessionCards: (m, o) => { const d = db(); return d ? d.projectSessionCards(m as number, o) : new Map(); },
  getProjectMemory: (k) => { const d = db(); return d ? d.projectMemory(k) : null; },
  saveProjectMemory: (k, dir, rc, max) => rpcFire('saveProjectMemory', [k, dir, rc, max]),
  latestRoundPerProject: (m, l) => { const d = db(); return d ? d.latestRoundPerProject(m as number, l as number) : []; },
  recentSessionCards: (w, l) => { const d = db(); return d ? d.recentSessionCards(w, l as number) : []; },
  findSessionByTag: (t, tag) => { const d = db(); return d ? d.findSessionByTag(t, tag) : null; },
  importSessionNotes: (entries, seen) => rpcFire('importSessionNotes', [entries, seen]),
};
setDigestHost(host);

// 在注入宿主之后再加载业务模块（模块内通过 digestHost 代理调用，延迟取宿主）
// eslint-disable-next-line @typescript-eslint/no-var-requires
const radarDigest = require('./radar-digest') as typeof import('./radar-digest');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const projectMemory = require('./radar-project-memory') as typeof import('./radar-project-memory');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const chatDigest = require('../services/chat-digest') as typeof import('../services/chat-digest');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const radarBrief = require('./radar-brief') as typeof import('./radar-brief');

radarBrief.onBriefEvent((evt: any) => {
  try { port.postMessage({ type: 'brief-event', evt }); } catch { /* ignore */ }
});

radarDigest.onDigestAllProgress((p: any) => {
  port.postMessage({ type: 'progress', progress: p });
});

type Api = Record<string, (...args: any[]) => any>;
const waiters = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let invokeSeq = 0;

async function handleInvoke(msg: any): Promise<void> {
  const { id, method, args } = msg;
  const table: Record<string, (...a: any[]) => any> = {
    'digest.startRadarDigest': () => radarDigest.startRadarDigest(),
    'digest.patrolActiveSessions': () => radarDigest.patrolActiveSessions(),
    'digest.notifyAgentTurnDone': (agent: string, sid: string) => radarDigest.notifyAgentTurnDone(agent, sid),
    'digest.backfillSummaries': () => radarDigest.backfillSummaries(),
    'digest.flushRoundClosures': (t?: number) => radarDigest.flushRoundClosures(t),
    'digest.requestDigest': (t: string, s: string) => radarDigest.requestDigest(t, s),
    'digest.requestDigestForce': (t: string, s: string) => radarDigest.requestDigestForce(t, s),
    'digest.requestDigestRefresh': (t: string, s: string) => radarDigest.requestDigestRefresh(t, s),
    'digest.requestDigestForceBatch': (opts: any) => radarDigest.requestDigestForceBatch(opts),
    'digest.digestSession': (t: string, s: string, opts: any) => radarDigest.digestSession(t, s, opts),
    'digest.runDigestAll': (opts: any) => radarDigest.runDigestAll(opts),
    'digest.cancelDigestAll': () => radarDigest.cancelDigestAll(),
    'digest.digestAllStatus': () => radarDigest.digestAllStatus(),
    'digest.sessionRounds': (t: string, s: string) => radarDigest.sessionRounds(t, s),
    'digest.buildTitleFromSummary': (sum: string) => radarDigest.buildTitleFromSummary(sum),
    'digest.parseCategory': (sum: string) => radarDigest.parseCategory(sum),
    'projectMemory.distill': (force?: boolean) => projectMemory.distillProjectMemories(!!force),
    'projectMemory.distillManual': () => projectMemory.distillProjectsManual(),
    'chat.digest': (sid: string, mode?: string) => chatDigest.digestChatSession(sid, (mode || 'manual') as any),
    'chat.afterTurn': (sid: string) => chatDigest.digestAfterTurn(sid),
    'chat.start': () => chatDigest.startChatDigest(),
    'task.generate': (sessionId: string, prompt: string, opts: any) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const piAgent = require('../services/pi-agent') as typeof import('../services/pi-agent');
      return piAgent.generateTaskResult(sessionId, prompt, opts || {});
    },
    'brief.request': (force?: boolean, model?: string) => radarBrief.requestBrief(!!force, model),
    'brief.status': () => radarBrief.getBriefStatus(),
    'brief.counts': (force?: boolean) => radarBrief.getBriefCounts(!!force),
    'brief.get': (force?: boolean, model?: string) => radarBrief.getBrief(!!force, model),
    'backup.radarSnapshot': () => host.radarSnapshotJson(),
    'radar.ask': (question: string, model?: string, opts?: any) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { askRadar } = require('./radar-ask') as typeof import('./radar-ask');
      return askRadar(question, model, opts);
    },
    'weekly.get': (force?: boolean, model?: string) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getWeekly } = require('./radar-weekly') as typeof import('./radar-weekly');
      return getWeekly(!!force, model);
    },
    'memory.distillDraft': (project: string) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { distillProjectMemoryDraft } = require('../memory/memory-distill') as typeof import('../memory/memory-distill');
      return distillProjectMemoryDraft(project);
    },
  };
  try {
    const fn = table[method];
    if (!fn) throw new Error(`unknown method: ${method}`);
    const result = await fn(...(Array.isArray(args) ? args : []));
    port.postMessage({ type: 'invoke-result', id, ok: true, result });
  } catch (e: any) {
    port.postMessage({ type: 'invoke-result', id, ok: false, error: String(e?.message || e) });
  }
}

port.on('message', (msg: any) => {
  const type = String(msg?.type || '');
  if (type === 'rpc-result') {
    const p = pendingRpc.get(Number(msg.id));
    if (!p) return;
    pendingRpc.delete(Number(msg.id));
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(String(msg.error || 'rpc failed')));
    return;
  }
  if (type === 'radar-state') {
    radarEnabled = msg.enabled !== false;
    return;
  }
  if (type === 'state-events') {
    const events = Array.isArray(msg.events) ? msg.events : [];
    for (const fn of Array.from(stateListeners)) { try { fn(events); } catch { /* ignore */ } }
    return;
  }
  if (type === 'round') {
    for (const fn of Array.from(roundListeners)) { try { fn(msg.stat); } catch { /* ignore */ } }
    return;
  }
  if (type === 'invoke') { void handleInvoke(msg); return; }
  if (type === 'shutdown') {
    try { readConn?.close(); } catch { /* ignore */ }
    port.postMessage({ type: 'shutdown-done' });
  }
});

port.postMessage({ type: 'ready' });
try { port.postMessage({ type: 'brief-status', status: radarBrief.getBriefStatus() }); } catch { /* ignore */ }
