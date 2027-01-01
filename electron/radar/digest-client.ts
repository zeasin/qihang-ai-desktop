/**
 * 摘要 / 项目记忆 / 对话沉淀 后台 worker 的主进程客户端。
 *
 * 主进程不再直接执行雷达摘要等重活：所有请求经本客户端投递给 digest-worker（worker_thread），
 * 主进程只做三件事：
 *   1. 把 agentRadar 的 state/round 事件转发进 worker（实时摘要触发源不变）；
 *   2. 承接 worker 的写库 RPC → 调 agentRadar 的写方法（交给 radar-worker 串行写 radar.db，单写者不变）；
 *   3. 把全量重摘进度转发给渲染层，并维护后台重摘锁文件 / 状态文件（日常实例与后台重摘进程互不抢活）。
 *
 * 锁协调：
 *   - 任何进程调用 runDigestAll 时写 digest-all.lock（pid）；
 *   - 日常实例发现锁属于别的存活进程 → 暂停自己的 digest worker，锁释放后自动恢复启动；
 *   - 锁 pid 已退出（作业异常退出）视为陈旧锁，直接忽略/覆盖。
 */
import { Worker } from 'node:worker_threads';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { agentRadar } from '../services/agent-radar';
import logger from '../services/logger';
import { radarDataDir } from './radar-config';

export interface DigestAllProgress {
  running: boolean; total: number; done: number; ok: number; failed: number;
  skippedEmpty: number; skippedMark: number; skippedHuman: number; skippedBusy: number;
  mapped: number; calls: number; startedAt: number; finishedAt?: number;
  current?: string; cancelled?: boolean; error?: string; backupFile?: string;
  humanEditedFiles?: string[];
  [k: string]: any;
}

const WORKER_PATH = path.join(__dirname, 'digest-worker.js').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const LOCK_FILE = path.join(radarDataDir(), 'digest-all.lock');
const STATUS_FILE = path.join(radarDataDir(), 'digest-all-status.json');

function layoutDir(): void { try { fs.mkdirSync(radarDataDir(), { recursive: true }); } catch { /* ignore */ } }

interface LockInfo { pid: number; startedAt: number; job: string }
function readLock(): LockInfo | null {
  try {
    const raw = fs.readFileSync(LOCK_FILE, 'utf-8');
    const o = JSON.parse(raw);
    const pid = Number(o?.pid);
    if (!pid) return null;
    return { pid, startedAt: Number(o?.startedAt) || 0, job: String(o?.job || '') };
  } catch { return null; }
}
function pidAlive(pid: number): boolean {
  if (!pid || pid === process.pid) return pid === process.pid;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function foreignLock(): LockInfo | null {
  const l = readLock();
  if (!l || l.pid === process.pid) return null;
  if (!pidAlive(l.pid)) return null;
  return l;
}
function acquireLock(job: string): void {
  layoutDir();
  try { fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, startedAt: Date.now(), job }), 'utf-8'); } catch { /* ignore */ }
}
function releaseLock(): void {
  try {
    const l = readLock();
    if (l && l.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch { /* ignore */ }
}
function writeStatusFile(p: DigestAllProgress | null): void {
  try {
    layoutDir();
    if (!p) { if (fs.existsSync(STATUS_FILE)) fs.unlinkSync(STATUS_FILE); return; }
    fs.writeFileSync(STATUS_FILE, JSON.stringify({ ...p, humanEditedFiles: undefined, updatedAt: Date.now() }), 'utf-8');
  } catch { /* ignore */ }
}

// ==================== worker 生命周期 ====================

let worker: Worker | null = null;
let workerReady: Promise<void> | null = null;
let invokeSeq = 0;
const pendingInvoke = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
const progressListeners = new Set<(p: DigestAllProgress) => void>();
const briefListeners = new Set<(evt: any) => void>();
let briefStatusCache: any = null;
let lastProgress: DigestAllProgress | null = null;
let shouldRunDigest = false;       // 日常实例：是否应保持实时摘要编排运行
let digestStartedOnWorker = false;
let monitorTimer: NodeJS.Timeout | null = null;
let chatStarted = false;
let pausedByLock = false;
let lastLockWarnAt = 0;

const WRITE_METHODS = new Set([
  'replaceRounds', 'saveSummarySync', 'saveDigestMark', 'saveArchiveSnapshotSync',
  'saveArchiveSnapshot', 'insertRound', 'updateTitle', 'saveNoteSyncMark', 'saveProjectMemory', 'importSessionNotes',
]);

function spawnWorker(): Worker {
  layoutDir();
  // 让 worker 内的 app-config 在打包环境下走 ~/.qihang-ai-desktop/config.json（子线程可继承环境变量）
  try { const { app } = require('electron'); if (app?.isPackaged) process.env.QIHANG_APP_PACKAGED = '1'; } catch { /* ignore */ }
  const w = new Worker(WORKER_PATH);
  logger.info('[DigestWorker] 已启动后台摘要 worker');
  w.on('message', (msg: any) => {
    const type = String(msg?.type || '');
    if (type === 'ready') { try { w.postMessage({ type: 'radar-state', enabled: agentRadar.isEnabled() }); } catch { /* ignore */ } return; }
    if (type === 'rpc') {
      void handleRpc(w, msg);
      return;
    }
    if (type === 'brief-event') {
      const evt = msg.evt || {};
      if (evt.type === 'started') {
        briefStatusCache = { ok: true, pending: true, running: true, date: evt.date };
      } else if (evt.result) {
        briefStatusCache = { ...(evt.result || {}), pending: false, running: false, date: evt.date };
      }
      for (const fn of Array.from(briefListeners)) { try { fn(evt); } catch { /* ignore */ } }
      return;
    }
    if (type === 'brief-status') {
      if (msg.status) briefStatusCache = msg.status;
      return;
    }
    if (type === 'progress') {
      const p = msg.progress as DigestAllProgress;
      if (p) {
        lastProgress = p;
        // 本进程持有后台重摘锁时同步写状态文件（供另一进程/UI 查询）
        const l = readLock();
        if (l && l.pid === process.pid) writeStatusFile(p);
        for (const fn of Array.from(progressListeners)) { try { fn(p); } catch { /* ignore */ } }
      }
      return;
    }
    if (type === 'invoke-result') {
      const p = pendingInvoke.get(Number(msg.id));
      if (!p) return;
      pendingInvoke.delete(Number(msg.id));
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(String(msg.error || 'worker invoke failed')));
      return;
    }
  });
  w.on('error', (e: any) => logger.error('[DigestWorker] worker 错误: %s', e?.message || String(e)));
  w.on('exit', (code) => {
    if (worker === w) {
      worker = null; workerReady = null; digestStartedOnWorker = false;
      logger.warn('[DigestWorker] worker 退出 code=%s', code);
      const err = new Error('摘要后台 worker 已退出');
      for (const p of pendingInvoke.values()) p.reject(err);
      pendingInvoke.clear();
      // 日常实例：意外退出后自动重启（后台重摘出错时由调用方收到 reject）
      if (shouldRunDigest && !pausedByLock) {
        setTimeout(() => { if (shouldRunDigest && !pausedByLock) void ensureStarted(); }, 3000);
      }
    }
  });
  return w;
}

async function handleRpc(w: Worker, msg: any): Promise<void> {
  const id = Number(msg.id);
  const method = String(msg.method || '');
  const args = Array.isArray(msg.args) ? msg.args : [];
  try {
    if (!WRITE_METHODS.has(method)) throw new Error(`不允许的写入 RPC: ${method}`);
    const fn = (agentRadar as any)[method];
    if (typeof fn !== 'function') throw new Error(`agentRadar 缺少方法: ${method}`);
    const result = await Promise.resolve(fn.apply(agentRadar, args));
    w.postMessage({ type: 'rpc-result', id, ok: true, result });
  } catch (e: any) {
    try { w.postMessage({ type: 'rpc-result', id, ok: false, error: String(e?.message || e) }); } catch { /* ignore */ }
  }
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = spawnWorker();
  worker = w;
  workerReady = new Promise<void>((resolve) => {
    const onMsg = (msg: any) => {
      if (msg?.type === 'ready') { w.off('message', onMsg); resolve(); }
    };
    w.on('message', onMsg);
    // 兜底：ready 未达但 worker 已退出
    w.once('exit', () => resolve());
  });
  // 事件转发：主进程收到雷达状态/采集轮事件 → worker（worker 内 startRadarDigest 注册的监听器消费）
  try {
    agentRadar.onStateEvents((events) => { try { worker?.postMessage({ type: 'state-events', events }); } catch { /* ignore */ } });
    agentRadar.onRound((stat) => { try { worker?.postMessage({ type: 'round', stat }); } catch { /* ignore */ } });
  } catch { /* ignore */ }
  return worker;
}

function invoke<T = any>(method: string, args: any[] = [], allowForeign = false): Promise<T> {
  if (!allowForeign && foreignLock()) {
    return Promise.reject(new Error('后台全量重摘进行中，摘要任务暂缓执行'));
  }
  const w = ensureWorker();
  return (workerReady || Promise.resolve()).then(() => new Promise<T>((resolve, reject) => {
    if (!worker || worker !== w) { reject(new Error('摘要后台 worker 未就绪')); return; }
    const id = ++invokeSeq;
    pendingInvoke.set(id, { resolve, reject });
    try { w.postMessage({ type: 'invoke', id, method, args }); }
    catch (e: any) { pendingInvoke.delete(id); reject(e); }
  }));
}

function invokeFire(method: string, args: any[] = []): void {
  void invoke(method, args).catch((e: any) => logger.warn('[DigestWorker] %s 失败: %s', method, e?.message || e));
}

/** 后台重摘锁占用中：暂停本进程的 digest worker，锁释放后自动恢复实时编排 */
function ensureMonitor(): void {
  if (monitorTimer) return;
  monitorTimer = setInterval(() => {
    try {
      const fl = foreignLock();
      if (fl && worker && shouldRunDigest) {
        pausedByLock = true;
        digestStartedOnWorker = false;
        logger.warn('[DigestWorker] 检测到其他进程正在全量重摘（pid=%s），暂停本进程摘要编排', fl.pid);
        try { worker.postMessage({ type: 'shutdown' }); } catch { /* ignore */ }
        try { void worker.terminate(); } catch { /* ignore */ }
        worker = null; workerReady = null;
        for (const p of pendingInvoke.values()) p.reject(new Error('后台全量重摘进行中，本进程摘要 worker 已暂停'));
        pendingInvoke.clear();
        return;
      }
      if (!fl && shouldRunDigest && (!worker || pausedByLock)) {
        if (pausedByLock) logger.info('[DigestWorker] 后台全量重摘已结束，恢复本进程摘要编排');
        pausedByLock = false;
        void ensureStarted();
      }
    } catch { /* ignore */ }
  }, 10_000);
  try { (monitorTimer as any).unref?.(); } catch { /* ignore */ }
}

async function ensureStarted(): Promise<void> {
  if (foreignLock()) {
    pausedByLock = true;
    const now = Date.now();
    if (now - lastLockWarnAt > 60_000) {
      lastLockWarnAt = now;
      logger.info('[DigestWorker] 后台全量重摘进行中（其他进程），本进程实时摘要编排暂缓');
    }
    return;
  }
  pausedByLock = false;
  ensureWorker();
  await workerReady;
  if (!digestStartedOnWorker) {
    digestStartedOnWorker = true;
    try {
      await invoke('digest.startRadarDigest');
    } catch (e: any) {
      digestStartedOnWorker = false;
      logger.warn('[DigestWorker] 启动摘要编排失败: %s', e?.message || e);
    }
  }
  if (shouldRunDigest && chatStarted && !startedChatOnWorker) {
    startedChatOnWorker = true;
    invokeFire('chat.start');
  }
}
let startedChatOnWorker = false;

// ==================== 对外 API（与旧 radar-digest 导出一致） ====================

export function setRadarDigestEnabled(enabled: boolean): void {
  try { worker?.postMessage({ type: 'radar-state', enabled: !!enabled }); } catch { /* ignore */ }
}

export function startRadarDigest(): void {
  if (shouldRunDigest) return;
  shouldRunDigest = true;
  ensureMonitor();
  void ensureStarted();
}

/** 活跃会话巡检：现由 worker 内定时器负责；保留导出仅为兼容旧调用 */
export function patrolActiveSessions(): number { return 0; }

export function notifyAgentTurnDone(agent: string, sessionId: string): void {
  if (!shouldRunDigest || pausedByLock) return;
  if (foreignLock()) return;
  invokeFire('digest.notifyAgentTurnDone', [String(agent || ''), String(sessionId || '')]);
}

export function backfillSummaries(): Promise<number> {
  return invoke<number>('digest.backfillSummaries');
}

export function flushRoundClosures(timeoutMs = 90_000): Promise<number> {
  return invoke<number>('digest.flushRoundClosures', [timeoutMs]);
}

export function requestDigest(tool: string, sessionId: string): void {
  if (foreignLock()) return;
  invokeFire('digest.requestDigest', [String(tool || ''), String(sessionId || '')]);
}
export function requestDigestForce(tool: string, sessionId: string): void {
  if (foreignLock()) return;
  invokeFire('digest.requestDigestForce', [String(tool || ''), String(sessionId || '')]);
}
export function requestDigestRefresh(tool: string, sessionId: string): void {
  if (foreignLock()) return;
  invokeFire('digest.requestDigestRefresh', [String(tool || ''), String(sessionId || '')]);
}
export function requestDigestForceBatch(opts: { tool?: string; q?: string; category?: string; date?: string } = {}): Promise<number> {
  return invoke<number>('digest.requestDigestForceBatch', [opts]);
}
export function digestSession(tool: string, sessionId: string, opts: any = {}): Promise<any> {
  return invoke('digest.digestSession', [tool, sessionId, opts]);
}
export function sessionRounds(tool: string, sessionId: string): Promise<{ rounds: any[]; tail: any | null }> {
  return invoke<{ rounds: any[]; tail: any | null }>('digest.sessionRounds', [tool, sessionId]);
}

export function onDigestAllProgress(fn: (p: DigestAllProgress) => void): () => void {
  progressListeners.add(fn);
  return () => { progressListeners.delete(fn); };
}
export function digestAllStatus(): DigestAllProgress | null {
  return lastProgress;
}
export function cancelDigestAll(): boolean {
  const running = !!lastProgress?.running;
  if (running) invokeFire('digest.cancelDigestAll');
  return running;
}

export async function runDigestAll(opts: { concurrency?: number; only?: string[]; limit?: number } = {}): Promise<DigestAllProgress> {
  // 命令行 / 手动全量重摘：先等主进程的雷达采集 worker 就绪（写库 RPC 由它串行落 radar.db）
  for (let i = 0; i < 60 && !agentRadar.isRunning(); i++) {
    if (!agentRadar.isEnabled()) throw new Error('智能体雷达未开启');
    await new Promise((r) => setTimeout(r, 1000));
  }
  acquireLock('regen');
  lastProgress = {
    running: true, total: 0, done: 0, ok: 0, failed: 0, skippedEmpty: 0, skippedMark: 0, skippedHuman: 0, skippedBusy: 0,
    mapped: 0, calls: 0, startedAt: Date.now(), humanEditedFiles: [],
  };
  try {
    const p = await invoke<DigestAllProgress>('digest.runDigestAll', [opts || {}]);
    lastProgress = p || lastProgress;
    return p;
  } finally {
    releaseLock();
    writeStatusFile(null);
  }
}

// ==================== 项目记忆 / 对话沉淀 ====================

export function distillProjectMemories(force = false): Promise<number> {
  return invoke<number>('projectMemory.distill', [!!force]);
}
export function distillProjectsManual(): Promise<{ ok: boolean; count: number; error?: string }> {
  return invoke('projectMemory.distillManual');
}

export function startChatDigest(): void {
  chatStarted = true;
  if (foreignLock()) { pausedByLock = true; ensureMonitor(); return; }
  ensureMonitor();
  void ensureStarted().then(() => {
    if (chatStarted && !startedChatOnWorker && worker && !foreignLock()) {
      startedChatOnWorker = true;
      invokeFire('chat.start');
    }
  });
}
export function digestChatSession(sessionId: string, mode: 'draft' | 'finalize' | 'manual' | 'regen' = 'manual'): Promise<any> {
  return invoke('chat.digest', [String(sessionId || ''), mode]);
}
export function digestAfterTurn(sessionId: string): Promise<any> {
  return invoke('chat.afterTurn', [String(sessionId || '')]);
}

// ==================== 昨日简报 / 后台任务执行 / 备份快照 ====================

export function requestBrief(force = false, model?: string): any {
  if (foreignLock()) return { ok: true, pending: true, running: true, started: true };
  void invoke('brief.request', [!!force, model], true).catch((e: any) => logger.warn('[DigestWorker] brief.request 失败: %s', e?.message || e));
  return { ok: true, pending: true, running: true, started: true };
}
export function getBriefStatus(): any {
  return briefStatusCache || { ok: true, pending: true, running: true };
}
export function getBriefCounts(force = false): Promise<any> {
  return invoke('brief.counts', [!!force], true);
}
export function onBriefEvent(fn: (evt: any) => void): () => void {
  briefListeners.add(fn);
  return () => { briefListeners.delete(fn); };
}

/** 定时/托管 AI 任务执行：在后台 worker 里跑 pi agent，主进程只接收最终文本（不占主线程） */
export function generateTaskResult(sessionId: string, prompt: string, opts: { taskModel?: string; overrideModel?: string; cwd?: string } = {}): Promise<string> {
  return invoke<string>('task.generate', [sessionId, prompt, opts]);
}

/** 备份用：导出雷达提炼层快照 JSON（在后台 worker 里读库生成，主线程不碰大查询） */
export async function radarSnapshotForBackup(): Promise<string | null> {
  return invoke<string | null>('backup.radarSnapshot');
}

/** 问雷达：后台 worker 检索 + AI 汇总（主进程不跑 AI） */
export function askRadar(question: string, model?: string, opts?: any): Promise<any> {
  return invoke('radar.ask', [String(question || ''), model, opts]);
}
/** 本周开发动态（周报）：后台 worker 聚合 + AI 汇总 + 落盘 */
export function getWeekly(force = false, model?: string): Promise<any> {
  return invoke('weekly.get', [!!force, model]);
}
/** 项目记忆草稿蒸馏：后台 worker 生成（主进程不跑 AI） */
export function distillProjectMemoryDraft(project: string): Promise<any> {
  return invoke('memory.distillDraft', [String(project || '')]);
}

/** 当前锁文件信息（供日志/排查） */
export function digestLockInfo(): LockInfo | null { return readLock(); }
