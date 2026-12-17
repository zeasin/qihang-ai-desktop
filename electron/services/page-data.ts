/**
 * 页面数据服务：IPC 快速返回，繁重文件 IO 由 page-data-worker 执行。
 * digest 有独立短缓存，供“今天”页与昨日简报共享。
 */
import * as path from 'path';
import { Worker } from 'node:worker_threads';
import * as db from './database';
import * as appConfig from './app-config';
import { buildTodayView, DEFAULT_WINDOW_DAYS } from './note-todo';
import { buildRecurringView } from './recurring-todo';

const WORKER_PATH = path.join(__dirname, 'page-data-worker.js');
const DIGEST_CACHE_TTL_MS = 60_000;
const DIGEST_CACHE_KEY = 'note_digest_v3';

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

let worker: Worker | null = null;
let requestSeq = 0;
const pending = new Map<number, PendingRequest>();

let digestCache: any = null;
let digestCacheAt = 0;
let digestInflight: Promise<any> | null = null;

function projectConfig(): any[] {
  return (db.project.list() as any[]).map((p) => ({
    id: Number(p.id),
    name: p.name || '',
    type: p.type || 'note',
    dir: p.dir || '',
    ignore_dirs: p.ignore_dirs || '',
    ignore_files: p.ignore_files || '',
    is_default: p.is_default || 0,
  }));
}

function startWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(WORKER_PATH);
  w.on('message', (msg: any) => {
    const task = pending.get(msg.id);
    if (!task) return;
    pending.delete(msg.id);
    if (msg.type === 'done') task.resolve(msg.result);
    else task.reject(new Error(msg.error || 'page data worker failed'));
  });
  w.on('error', (error: Error) => failAll(error));
  w.on('exit', (code) => {
    if (worker === w) worker = null;
    if (code !== 0) failAll(new Error(`page data worker exited: ${code}`));
  });
  worker = w;
  return w;
}

function failAll(error: Error): void {
  for (const task of pending.values()) task.reject(error);
  pending.clear();
}

function post<T>(type: string, payload: Record<string, any> = {}): Promise<T> {
  const id = ++requestSeq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      startWorker().postMessage({ id, type, projects: projectConfig(), ...payload });
    } catch (e: any) {
      pending.delete(id);
      reject(e);
    }
  });
}

export function getStats(): Promise<{ fileCount: number; todayModified: number }> {
  return post('stats');
}

export function getRecentFiles(limit: number | null = 6, range?: { start: number; end: number }): Promise<any[]> {
  return post('recent-files', { limit, range });
}

export function getPerProject(): Promise<any[]> {
  return post('per-project');
}

export function getSubProjects(): Promise<any[]> {
  let analyses: any[] = [];
  try {
    analyses = db.q("SELECT dir_path, content FROM ai_analysis WHERE type = 'project_analysis'") as any[];
  } catch { /* 老库缺表时返回空分析 */ }
  return post('sub-projects', { analyses });
}

export function getTags(): Promise<any[]> {
  return post('tags');
}

export function getHeatmap(): Promise<Record<string, number>> {
  return post('heatmap');
}

// ========== digest 落库缓存：重启后/worker 失败时兜底，写回笔记时失效 ==========
let cacheTableReady = false;
function ensureCacheTable(): void {
  if (cacheTableReady) return;
  db.run('CREATE TABLE IF NOT EXISTS page_data_cache (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)');
  cacheTableReady = true;
}

function savePersistedDigest(raw: any): void {
  try {
    ensureCacheTable();
    db.run(
      `INSERT INTO page_data_cache (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      DIGEST_CACHE_KEY, JSON.stringify(raw), Date.now(),
    );
  } catch { /* 缓存写失败不影响返回 */ }
}

function loadPersistedDigest(): any | null {
  try {
    ensureCacheTable();
    const row = db.qOne<any>('SELECT value FROM page_data_cache WHERE key = ?', DIGEST_CACHE_KEY);
    return row?.value ? JSON.parse(row.value) : null;
  } catch { return null; }
}

function clearPersistedDigest(): void {
  try {
    ensureCacheTable();
    db.run('DELETE FROM page_data_cache WHERE key = ?', DIGEST_CACHE_KEY);
  } catch { /* 忽略 */ }
}

function todoWindowDays(): number {
  try {
    const n = Number(appConfig.getConfig('todoWindowDays') || 0);
    if (n > 0) return n;
  } catch { /* 默认窗口 */ }
  return DEFAULT_WINDOW_DAYS;
}

/** 原始 digest + 今天页过滤后的待办视图（overlay 每次实时读取，忽略/稍后无需重扫） */
function decorateDigest(raw: any): any {
  if (!raw) return raw;
  try {
    const view = buildTodayView(raw, { windowDays: todoWindowDays() });
    // 循环待办（笔记库根目录 循环待办.md）与普通笔记待办合并展示：循环待办排在前面
    let recurring: { todayTodos: any[]; hiddenTodos: any[] } = { todayTodos: [], hiddenTodos: [] };
    try { recurring = buildRecurringView(); } catch { /* 循环待办读取失败不影响普通待办 */ }
    return {
      ...raw,
      todayTodos: [...recurring.todayTodos, ...view.todayTodos],
      hiddenTodos: [...recurring.hiddenTodos, ...view.hiddenTodos],
      filteredTodos: view.filteredTodos,
    };
  } catch {
    return raw;
  }
}

export function getDigest(force = false): Promise<any> {
  if (!force && Date.now() - digestCacheAt < DIGEST_CACHE_TTL_MS && digestCache) {
    return Promise.resolve(decorateDigest(digestCache));
  }
  if (digestInflight) return digestInflight;
  digestInflight = (async () => {
    try {
      const raw = await post<any>('digest');
      digestCache = raw;
      digestCacheAt = Date.now();
      savePersistedDigest(raw);
      return decorateDigest(raw);
    } catch (e) {
      // worker 失败：用上次落库的缓存兜底
      const persisted = loadPersistedDigest();
      if (persisted) {
        digestCache = persisted;
        digestCacheAt = Date.now();
        return decorateDigest(persisted);
      }
      throw e;
    }
  })().finally(() => { digestInflight = null; });
  return digestInflight;
}

export function invalidateDigest(): void {
  digestCache = null;
  digestCacheAt = 0;
  clearPersistedDigest();
}

export function stop(): void {
  const w = worker;
  worker = null;
  if (w) void w.terminate();
  failAll(new Error('page data worker stopped'));
}
