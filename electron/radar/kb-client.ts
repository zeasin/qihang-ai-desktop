/**
 * 知识库后台 worker 的主进程客户端：知识库索引同步/重建、知识库 MCP server、笔记导入回填。
 * 重活都在 kb-worker（worker_thread），主进程只转发调用、缓存 MCP 状态供同步读取方（mcp-manager）使用。
 */
import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import logger from '../services/logger';

const WORKER_PATH = path.join(__dirname, 'kb-worker.js').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');

let worker: Worker | null = null;
let readyPromise: Promise<void> | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let lastKbStatus: any = null;
const summariesChangedHandlers = new Set<() => void>();

function spawn(): Worker {
  const w = new Worker(WORKER_PATH);
  logger.info('[KbWorker] 已启动知识库后台 worker');
  w.on('message', (msg: any) => {
    const type = String(msg?.type || '');
    if (type === 'ready') return;
    if (type === 'rpc') {
      void handleRpc(w, msg);
      return;
    }
    if (type === 'kb-status') {
      lastKbStatus = msg.status || null;
      return;
    }
    if (type === 'event') {
      if (msg.name === 'summaries-changed') {
        for (const fn of Array.from(summariesChangedHandlers)) { try { fn(); } catch { /* ignore */ } }
      }
      return;
    }
    if (type === 'invoke-result') {
      const p = pending.get(Number(msg.id));
      if (!p) return;
      pending.delete(Number(msg.id));
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(String(msg.error || 'kb worker invoke failed')));
    }
  });
  w.on('error', (e: any) => logger.error('[KbWorker] worker 错误: %s', e?.message || String(e)));
  w.on('exit', (code) => {
    if (worker === w) {
      worker = null; readyPromise = null;
      logger.warn('[KbWorker] worker 退出 code=%s', code);
      const err = new Error('知识库后台 worker 已退出');
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    }
  });
  return w;
}

async function handleRpc(w: Worker, msg: any): Promise<void> {
  const id = Number(msg.id);
  const method = String(msg.method || '');
  const args = Array.isArray(msg.args) ? msg.args : [];
  try {
    // 笔记回填写 radar.db：交主进程 agent-radar 服务转发给雷达 worker 串行写（单写者规则不变）
    if (method !== 'importSessionNotes') throw new Error(`不允许的 RPC: ${method}`);
    // 延迟 require，避免 kb-client 被更早加载时把 agent-radar 一并拉起
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { agentRadar } = require('../services/agent-radar') as typeof import('../services/agent-radar');
    const result = agentRadar.importSessionNotes(args[0], args[1]);
    w.postMessage({ type: 'rpc-result', id, ok: true, result });
  } catch (e: any) {
    try { w.postMessage({ type: 'rpc-result', id, ok: false, error: String(e?.message || e) }); } catch { /* ignore */ }
  }
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = spawn();
  worker = w;
  readyPromise = new Promise<void>((resolve) => {
    const onMsg = (msg: any) => { if (msg?.type === 'ready') { w.off('message', onMsg); resolve(); } };
    w.on('message', onMsg);
    w.once('exit', () => resolve());
  });
  return worker;
}

function invoke<T = any>(method: string, args: any[] = []): Promise<T> {
  const w = ensureWorker();
  return (readyPromise || Promise.resolve()).then(() => new Promise<T>((resolve, reject) => {
    if (!worker || worker !== w) { reject(new Error('知识库后台 worker 未就绪')); return; }
    const id = ++seq;
    pending.set(id, { resolve, reject });
    try { w.postMessage({ type: 'invoke', id, method, args }); }
    catch (e: any) { pending.delete(id); reject(e); }
  }));
}
function invokeFire(method: string, args: any[] = []): void {
  void invoke(method, args).catch((e: any) => logger.warn('[KbWorker] %s 失败: %s', method, e?.message || e));
}

/** 摘要目录文件变动通知（worker 内 note-import watcher 触发）：主进程用于作废 note-summaries 读取缓存 */
export function onSummariesChanged(fn: () => void): () => void {
  summariesChangedHandlers.add(fn);
  return () => { summariesChangedHandlers.delete(fn); };
}

// ==================== 知识库索引 ====================
export function kbSyncNotes(force = false): Promise<any> { return invoke('kb.syncNotes', [!!force]); }
export function kbEnsureWatchers(): Promise<void> { return invoke('kb.ensureWatchers'); }
export function kbReportIndexGap(): Promise<any> { return invoke('kb.reportIndexGap'); }
export function kbRefreshIndex(): Promise<any> { return invoke('kb.refreshIndex'); }
export function kbReindexNotes(): Promise<any> { return invoke('kb.reindexNotes'); }

// ==================== 知识库 MCP ====================
export function startKbMcpServer(portOverride?: number): Promise<{ ok: boolean; port?: number; error?: string }> {
  return invoke('kb.startMcp', [portOverride]);
}
export async function stopKbMcpServer(): Promise<void> {
  if (!worker) return;
  try { await invoke('kb.stopMcp'); } catch { /* ignore */ }
}
export async function kbServerStatus(): Promise<any> {
  try {
    const s = await invoke('kb.serverStatus');
    lastKbStatus = s || lastKbStatus;
    return s;
  } catch (e: any) {
    return lastKbStatus || { running: false, port: 0, enabled: true, token: '', url: '', lastError: String(e?.message || e), notesIndexed: 0, tools: [] };
  }
}
/** 同步读取最近一次状态（mcp-manager 的指纹/注入判断用；worker 状态变化会推送并刷新缓存） */
export function kbServerStatusCached(): any {
  return lastKbStatus || { running: false, port: 0, enabled: false, token: '', url: '', lastError: '', notesIndexed: 0, tools: [] };
}
export function regenKbToken(): Promise<any> { return invoke('kb.regenToken'); }
export function manualReindex(): Promise<any> { return invoke('kb.manualReindex'); }
export function bootstrapKbIndex(reason = '启动'): Promise<any> { return invoke('kb.bootstrapIndex', [reason]); }

// ==================== 笔记导入回填 ====================
export function startNoteImport(): void {
  invokeFire('note.start');
}
export function runNoteImport(reason: string): Promise<{ ok: boolean; scanned: number; skipped?: string; error?: string }> {
  return invoke('note.run', [reason]);
}
export function ensureSessionWatch(): void {
  invokeFire('note.ensureWatch');
}
export function reportSessionGap(): Promise<{ scanned: number; missing: Array<{ file: string; tool: string; sessionId: string }> }> {
  return invoke('note.reportGap');
}

/** 退出前停止 worker 内的监听/HTTP 服务（可选，Electron 退出会结束进程） */
export async function stopKbWorker(): Promise<void> {
  const w = worker;
  if (!w) return;
  try { w.postMessage({ type: 'shutdown' }); } catch { /* ignore */ }
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => { try { void w.terminate(); } catch { /* ignore */ } resolve(); }, 1500);
    w.once('exit', () => { clearTimeout(t); resolve(); });
  });
  if (worker === w) { worker = null; readyPromise = null; }
}
