/**
 * 派发任务汇总 store —— 对话页「派发任务」列表 / 派发任务主面板共用
 * 两类来源合并成一份列表：
 *   1. run：本机受管会话（DispatchAgentModal 启动的 Claude Code / DSH，经审批通道托管）
 *   2. radar：其他智能体（原生界面 / 终端 / 其他工具）在项目目录里跑的派发会话（雷达采集，只读）
 * 受管会话状态来自 agentRuns store（实时）；雷达行通过 project.dispatchList 汇总。
 */
import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { isLiveAgentStatus, useAgentRunsStore } from './agent-runs';
import type { AgentRunSession } from './agent-runs';

export interface DispatchTaskItem {
  key: string;
  kind: 'run' | 'radar';
  live: boolean;
  time: number;
  projectId: number;
  projectName: string;
  title: string;
  agentLabel: string;
  statusLabel: string;
  stateKey: 'run' | 'wait' | 'ok' | 'err' | 'warn';
  sub: string;
  run?: AgentRunSession;
  row?: any;
}

const API: any = typeof window !== 'undefined' ? (window as any).electronAPI : null;

function normPath(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 派发任务的展示标题：去掉「请先完整阅读文件 …task-N.md」这类指令壳，只留可读的任务名 */
export function dispatchTaskTitle(row: any): string {
  const raw = String(row?.title || row?.firstUser || '');
  const m = raw.match(/dispatch[\\/](task-\d+)\.md/i);
  if (m && /(?:请先完整阅读文件|完整阅读文件)/.test(raw)) return `派发任务 · ${m[1]}`;
  const cleaned = raw.replace(/^#+\s*/, '').trim();
  return cleaned || '派发任务';
}

const FALLBACK_RUN_TITLE = '工作区派发任务';

export const useDispatchTasksStore = defineStore('dispatch-tasks', () => {
  const agentRuns = useAgentRunsStore();
  const workspaces = ref<any[]>([]);
  const radarRows = ref<any[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref('');
  let inflight: Promise<void> | null = null;

  const liveRunCount = computed(() => agentRuns.runningCount);

  function projectOfCwd(cwd: string): { id: number; name: string } {
    const c = normPath(cwd);
    for (const w of workspaces.value) {
      const dirs = [...(w.localDirs || []), ...(w.dirs || [])].map(normPath).filter(Boolean);
      if (c && dirs.some((d: string) => c === d || c.startsWith(d + '/'))) {
        return { id: Number(w.id) || 0, name: String(w.name || ('项目 ' + w.id)) };
      }
    }
    const tail = String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '未知项目';
    return { id: 0, name: tail };
  }

  function runItem(r: AgentRunSession, projectMap: Map<number, { id: number; name: string }>): DispatchTaskItem {
    const approvals = agentRuns.approvals[r.id]?.length || 0;
    const live = isLiveAgentStatus(r.status) || approvals > 0;
    const waiting = approvals > 0 && isLiveAgentStatus(r.status);
    const label = waiting ? '等待审批'
      : ({ starting: '启动中', running: '执行中', idle: '已完成', failed: '失败', aborted: '已中止' } as Record<string, string>)[r.status] || r.status;
    const stateKey: DispatchTaskItem['stateKey'] = waiting ? 'wait'
      : ({ starting: 'run', running: 'run', idle: 'ok', failed: 'err', aborted: 'warn' } as Record<string, string>)[r.status] as any || 'run';
    const p = projectOfCwd(r.cwd);
    const project = projectMap.get(p.id) || p;
    const t = Date.parse(String(r.createdAt || ''));
    return {
      key: 'run:' + r.id,
      kind: 'run',
      live,
      time: Number.isFinite(t) ? t : 0,
      projectId: p.id,
      projectName: project.name,
      title: r.title || FALLBACK_RUN_TITLE,
      agentLabel: r.agent === 'dsh' ? 'DSH' : 'Claude Code',
      statusLabel: label,
      stateKey,
      sub: r.lastError ? '错误：' + r.lastError
        : (r.resumable === false ? '应用重启前的历史记录，可回看' : '受管会话 · 可打开运行窗口看过程 / 审批 / 追问'),
      run: r,
    };
  }

  function radarItem(row: any): DispatchTaskItem {
    const t = Number(row?.sourceUpdatedAt) || 0;
    const live = row?.state === 'running';
    const title = dispatchTaskTitle(row);
    const rawSub = String(row?.summary || row?.firstUser || '').trim();
    return {
      key: 'radar:' + String(row?.tool || '') + '/' + String(row?.sessionId || ''),
      kind: 'radar',
      live,
      time: t,
      projectId: Number(row?.workspaceId) || 0,
      projectName: String(row?.workspaceName || '未知项目'),
      title,
      agentLabel: String(row?.tool || '智能体'),
      statusLabel: live ? '进行中' : '已记录',
      stateKey: live ? 'run' : 'ok',
      sub: rawSub && rawSub !== String(row?.title || '') ? rawSub.slice(0, 160) : '雷达采集的派发记录 · 点开查看只读会话',
      row,
    };
  }

  const items = computed<DispatchTaskItem[]>(() => {
    const projectMap = new Map<number, { id: number; name: string }>();
    for (const w of workspaces.value) projectMap.set(Number(w.id), { id: Number(w.id), name: String(w.name || '') });
    const out: DispatchTaskItem[] = [];
    for (const r of agentRuns.list) out.push(runItem(r, projectMap));
    for (const row of radarRows.value) out.push(radarItem(row));
    return out.sort((a, b) => Number(b.live) - Number(a.live) || b.time - a.time);
  });

  /** 按项目分组（组间按组内最新任务时间倒序） */
  const groups = computed(() => {
    const map = new Map<string, { key: string; projectId: number; projectName: string; latest: number; live: number; items: DispatchTaskItem[] }>();
    for (const it of items.value) {
      const key = it.projectId ? 'p:' + it.projectId : 'n:' + it.projectName;
      let g = map.get(key);
      if (!g) {
        g = { key, projectId: it.projectId, projectName: it.projectName, latest: 0, live: 0, items: [] };
        map.set(key, g);
      }
      g.items.push(it);
      g.latest = Math.max(g.latest, it.time);
      if (it.live) g.live += 1;
    }
    return [...map.values()].sort((a, b) => b.latest - a.latest);
  });

  const liveCount = computed(() => items.value.filter((i) => i.live).length);

  async function load(force = false): Promise<void> {
    if (!API || (!force && loaded.value)) return;
    if (inflight) return inflight;
    loading.value = true;
    inflight = (async () => {
      try {
        const [wsRes, listRes] = await Promise.all([
          API.project?.workspaces ? API.project.workspaces().catch(() => null) : Promise.resolve(null),
          API.project?.dispatchList ? API.project.dispatchList().catch(() => null) : Promise.resolve(null),
        ]);
        const wsList = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : (Array.isArray(wsRes) ? wsRes : []);
        workspaces.value = wsList;
        radarRows.value = Array.isArray(listRes?.tasks) ? listRes.tasks : [];
        error.value = '';
        loaded.value = true;
      } catch (e: any) {
        error.value = e?.message || '读取派发任务失败';
        loaded.value = true;
      } finally {
        loading.value = false;
        inflight = null;
      }
    })();
    return inflight;
  }

  function openRadar(row: any): { path: string; query?: Record<string, string> } | null {
    const tool = String(row?.tool || '');
    const sid = String(row?.sessionId || '');
    if (!tool || !sid) return null;
    return { path: `/radar/session/${encodeURIComponent(tool)}/${encodeURIComponent(sid)}` };
  }

  return { workspaces, radarRows, loading, loaded, error, items, groups, liveCount, liveRunCount, load, openRadar };
});
