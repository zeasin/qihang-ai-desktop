/**
 * 工作区页共享数据层：左侧列表（ProjectListView）与右侧面板（NotesWorkspacePanel）需要的是同一份数据
 * （笔记库信息、工作区总览、工作项、三来源会话、自动任务）。
 *
 * 之前两边各自串行请求了一遍（kb.list → workspaces → sessions/work → digest），同一批 IPC 在主进程里跑两遍，
 * 首屏要等所有串行步骤走完。这里统一成：
 *   - 一次并行发起全部请求（主进程同步查询不再一个等一个）；
 *   - 同一时刻的重复调用共享同一个 in-flight Promise（两边的挂载互不重复请求）；
 *   - 极短 TTL 缓存（1.5s），事件驱动的刷新传 force 绕过缓存。
 * 待办 digest 单独一档：它要走 worker 扫盘（数百毫秒），不阻塞工作区列表 / 会话的渲染。
 */

const API: any = typeof window !== 'undefined' ? (window as any).electronAPI : null;

export interface WorkspaceBundle {
  lib: any;
  workspaces: WorkspaceOverview[];
  workItems: any[];
  /** ui / feishu / mobile 三个来源合并后的会话原始行（未按工作区过滤，调用方按自己的口径筛） */
  sessions: any[];
  tasks: any[];
  fetchedAt: number;
}

const BUNDLE_TTL_MS = 1500;
let bundleCache: WorkspaceBundle | null = null;
let bundleInflight: Promise<WorkspaceBundle> | null = null;

const safe = <T>(p: Promise<T>, fallback: T): Promise<T> => (p ? p.catch(() => fallback) : Promise.resolve(fallback));

export function fetchWorkspaceBundle(opts: { force?: boolean } = {}): Promise<WorkspaceBundle> {
  if (!API) return Promise.resolve({ lib: null, workspaces: [], workItems: [], sessions: [], tasks: [], fetchedAt: 0 });
  if (!opts.force && bundleCache && Date.now() - bundleCache.fetchedAt < BUNDLE_TTL_MS) return Promise.resolve(bundleCache);
  if (bundleInflight) return bundleInflight;
  bundleInflight = (async () => {
    const [libs, w, ui, feishu, mobile, work, tasks] = await Promise.all([
      safe<any>(API.kb.list(), []),
      safe<any>(API.project.workspaces(), null),
      safe<any>(API.chat.getSessionsBySource('ui'), []),
      safe<any>(API.chat.getSessionsBySource('feishu'), []),
      safe<any>(API.chat.getSessionsBySource('mobile'), []),
      safe<any>(API.work.list(), []),
      safe<any>(API.task.list(), []),
    ]);
    const libArr = Array.isArray(libs) ? libs : [];
    const bundle: WorkspaceBundle = {
      lib: libArr.find((x: any) => x && x.isDefault) || libArr[0] || null,
      workspaces: (w && w.workspaces) || [],
      workItems: Array.isArray(work) ? work : [],
      sessions: [...(Array.isArray(ui) ? ui : []), ...(Array.isArray(feishu) ? feishu : []), ...(Array.isArray(mobile) ? mobile : [])],
      tasks: Array.isArray(tasks) ? tasks : [],
      fetchedAt: Date.now(),
    };
    bundleCache = bundle;
    return bundle;
  })().finally(() => { bundleInflight = null; });
  return bundleInflight;
}

export function invalidateWorkspaceBundle(): void { bundleCache = null; }

let digestCache: any = null;
let digestCacheAt = 0;
let digestInflight: Promise<any> | null = null;

/** 笔记库待办 digest（今天页与工作区页共用主进程缓存；这里只合并同一时刻的重复 IPC） */
export function fetchNotesDigest(force = false): Promise<any> {
  if (!API) return Promise.resolve(null);
  if (!force && digestCache && Date.now() - digestCacheAt < BUNDLE_TTL_MS) return Promise.resolve(digestCache);
  if (digestInflight) return digestInflight;
  digestInflight = safe<any>(API.noteDigest.extract(force === true), null)
    .then((d) => {
      if (d) { digestCache = d; digestCacheAt = Date.now(); }
      return d;
    })
    .finally(() => { digestInflight = null; });
  return digestInflight;
}

/** digest → 未完成待办数（与工作区页口径一致：优先 todayTodos，其次未勾选的 todos） */
export function todoCountOf(d: any): number {
  if (!d) return 0;
  if (Array.isArray(d.todayTodos)) return d.todayTodos.length;
  return (d.todos || []).filter((t: any) => !t.done).length;
}
