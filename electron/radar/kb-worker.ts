/**
 * 知识库后台 worker（worker_thread）：知识库索引同步/监听、知识库 MCP server、笔记导入回填。
 *
 * 主进程只做 IPC/状态缓存，重活全部在这里：
 *   - kb-index：全量差量同步 / 手动重建 / fs.watch 增量写 FTS（写主库 SQLite，WAL + busy_timeout）；
 *   - kb-server：知识库 MCP HTTP server（含 SDK 冷加载 0.9~7.2s，不再占主线程启动关键路径）；
 *   - note-import：会话正本文件解析与回填（写 radar.db 经 RPC 交回主进程 → radar worker 串行写）。
 */
import { parentPort } from 'node:worker_threads';
import * as fs from 'node:fs';
import { RadarDb, dbPath } from './radar-db';
import { radarDataDir } from './radar-config';
import { setDigestHost, type DigestHost } from './digest-host';

if (!parentPort) throw new Error('kb-worker must be started as worker_thread');
const port = parentPort;

const pendingRpc = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let rpcSeq = 0;
function rpc(method: string, args: any[]): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = ++rpcSeq;
    pendingRpc.set(id, { resolve, reject });
    port.postMessage({ type: 'rpc', id, method, args });
  });
}
function rpcFire(method: string, args: any[]): boolean {
  void rpc(method, args).catch(() => { /* 主进程日志记录 */ });
  return true;
}

let readConn: RadarDb | null = null;
function readDb(): RadarDb | null {
  if (readConn) return readConn;
  try {
    if (!fs.existsSync(dbPath(radarDataDir()))) return null;
    readConn = new RadarDb(radarDataDir(), { readonly: true });
    return readConn;
  } catch { return null; }
}

// note-import 只用到下面几个宿主方法；其余方法不会被调用（给类型占位）
const host = {
  isEnabled: () => true,
  isRunning: () => true,
  findSessionByTag: (t: string, tag: string) => { const d = readDb(); return d ? d.findSessionByTag(t, tag) : null; },
  sessionInfo: (t: string, s: string) => { const d = readDb(); return d ? d.getSession(t, s) : null; },
  importSessionNotes: (entries: any[], seenKeys?: string[]) => rpcFire('importSessionNotes', [entries, seenKeys]),
} as unknown as DigestHost;
setDigestHost(host);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const noteImport = require('./note-import') as typeof import('./note-import');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const kbIndex = require('../kb/kb-index') as typeof import('../kb/kb-index');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const kbServer = require('../kb/kb-server') as typeof import('../kb/kb-server');

noteImport.setNoteImportChangeHook(() => {
  port.postMessage({ type: 'event', name: 'summaries-changed' });
});

function postKbStatus(): void {
  try { port.postMessage({ type: 'kb-status', status: kbServer.kbServerStatus() }); } catch { /* ignore */ }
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
  if (type === 'invoke') { void handleInvoke(msg); return; }
  if (type === 'shutdown') {
    void (async () => {
      try { kbIndex.stopWatchers(); } catch { /* ignore */ }
      try { noteImport.stopSessionWatch(); } catch { /* ignore */ }
      try { await kbServer.stopKbMcpServer(); } catch { /* ignore */ }
      try { readConn?.close(); } catch { /* ignore */ }
      port.postMessage({ type: 'shutdown-done' });
    })();
  }
});

async function handleInvoke(msg: any): Promise<void> {
  const { id, method, args } = msg;
  const a = Array.isArray(args) ? args : [];
  const table: Record<string, (...x: any[]) => any> = {
    'kb.syncNotes': (force?: boolean) => kbIndex.syncNotes(!!force),
    'kb.refreshIndex': () => kbIndex.refreshIndex(),
    'kb.reindexNotes': () => kbIndex.reindexNotes(),
    'kb.reportIndexGap': () => kbIndex.reportIndexGap(),
    'kb.ensureWatchers': () => kbIndex.ensureWatchers(),
    'kb.stopWatchers': () => kbIndex.stopWatchers(),
    'kb.startMcp': (p?: number) => kbServer.startKbMcpServer(p),
    'kb.stopMcp': () => kbServer.stopKbMcpServer(),
    'kb.regenToken': () => kbServer.regenKbToken(),
    'kb.serverStatus': () => kbServer.kbServerStatus(),
    'kb.manualReindex': () => kbServer.manualReindex(),
    'kb.bootstrapIndex': (reason?: string) => kbServer.bootstrapKbIndex(reason || '启动'),
    'note.start': () => noteImport.startNoteImport(),
    'note.run': (reason?: string) => noteImport.runNoteImport(reason || '手动'),
    'note.ensureWatch': () => noteImport.ensureSessionWatch(),
    'note.reportGap': () => noteImport.reportSessionGap(),
  };
  try {
    const fn = table[method];
    if (!fn) throw new Error(`unknown method: ${method}`);
    const result = await fn(...a);
    port.postMessage({ type: 'invoke-result', id, ok: true, result });
    if (method.startsWith('kb.')) postKbStatus();
  } catch (e: any) {
    port.postMessage({ type: 'invoke-result', id, ok: false, error: String(e?.message || e) });
  }
}

port.postMessage({ type: 'ready' });
