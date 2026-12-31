/**
 * 智能体运行会话 store —— 派发出去由审批通道托管的智能体会话（Claude Code / DSH）
 * 在主进程里跑，事件经 approver:event 实时推来，这里汇成前端可见的会话表：
 *   - sessions：会话状态（启动中 / 执行中 / 已完成 / 失败 / 已中止）
 *   - transcripts：转录（文本流、思考、结构化工具调用、系统消息）
 *   - approvals：该会话挂起的审批（飞书 / 桌面通知之外，开发对话里也能直接决策）
 * 项目页内嵌开发对话（AgentRunPanel，/project?run=<会话 id>）与全局悬浮入口、今天页重点、项目页开发对话列表都读这一份状态；
 * 离开开发对话不影响会话继续执行，事件照常累积，再打开即可看到完整过程。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import router from '@/router';

export type AgentRunStatus = 'starting' | 'running' | 'idle' | 'failed' | 'aborted';

export interface AgentRunSession {
  id: string;
  agent: string;
  cwd: string;
  title: string;
  status: AgentRunStatus;
  createdAt: string;
  externalId?: string;
  model?: string;
  lastError?: string;
  /** 当前进程内存里的受管会话才能继续追问；重启前的 DB 历史会话为 false（仅可回看） */
  resumable?: boolean;
}

export interface AgentRunTool {
  id?: string;
  name: string;
  args?: string;
  result?: string;
  status: 'running' | 'done' | 'error';
}

export interface AgentRunImage {
  mimeType: string;
  data: string;
}

export interface AgentRunEntry {
  ts: string;
  kind: 'text' | 'thinking' | 'tool' | 'system';
  text: string;
  id?: string;
  tool?: AgentRunTool;
  images?: AgentRunImage[];
}

export interface AgentRunApproval {
  id: string;
  agent: string;
  sessionId: string;
  cwd: string;
  tool: string;
  inputSummary: string;
  detail: string;
  createdAt: string;
  status?: string;
}

/** ExitPlanMode 计划审批（等待用户批准 / 继续完善） */
export interface AgentRunPlan {
  pid: string;
  sessionId: string;
  plan: string;
}

/** AskUserQuestion 提问（等待用户选择） */
export interface AgentRunQuestionOption {
  label: string;
  description: string;
}
export interface AgentRunQuestionItem {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AgentRunQuestionOption[];
}
export interface AgentRunQuestion {
  qid: string;
  sessionId: string;
  questions: AgentRunQuestionItem[];
  selected: Record<number, string[]>;
}

/** 回合完成 / 失败通知（全局页面提示用；非任务运行页也能收到） */
export interface AgentRunTaskNotice {
  id: string;
  sessionId: string;
  title: string;
  brief: string;
  ok: boolean;
  ts: number;
}

/** 工作项「待验收」提醒（开发执行成功、工作项自动转为待验收时主进程推送） */
export interface AgentRunReviewNotice {
  id: string;
  workItemId: number;
  title: string;
  projectName: string;
  ts: number;
}

const TERMINAL_STATUSES: AgentRunStatus[] = ['idle', 'failed', 'aborted'];
const TRANSCRIPT_MEMORY_CAP = 1200;

export function isLiveAgentStatus(status?: string): boolean {
  return status === 'starting' || status === 'running';
}

export const useAgentRunsStore = defineStore('agent-runs', () => {
  const sessions = ref<Record<string, AgentRunSession>>({});
  const transcripts = ref<Record<string, AgentRunEntry[]>>({});
  const approvals = ref<Record<string, AgentRunApproval[]>>({});
  /** 挂起的计划审批 / 提问（AskUserQuestion），按会话 id 归档 */
  const plans = ref<Record<string, AgentRunPlan[]>>({});
  const questions = ref<Record<string, AgentRunQuestion[]>>({});
  /** 回合完成 / 失败通知：任何页面都能看到（成功 15 秒自动消退，失败保留到手动关闭） */
  const taskNotices = ref<AgentRunTaskNotice[]>([]);
  /** 待验收工作项提醒：任何页面都能看到，点「去验收」直达工作项 */
  const reviewNotices = ref<AgentRunReviewNotice[]>([]);
  /** 会话进入终态的时刻：用于在窗口里定格显示耗时 */
  const endedAt = ref<Record<string, number>>({});
  /** 当前打开的会话（项目页内嵌开发对话 /project?run=<会话 id> 读取） */
  const openId = ref('');
  const hydrated = ref(false);

  let bound = false;

  const list = computed(() =>
    Object.values(sessions.value).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
  );

  /** 正在跑（或等审批 / 等回答）的会话：侧栏徽标、项目页运行列表用 */
  const runningIds = computed(() =>
    Object.keys(sessions.value).filter((id) => {
      const s = sessions.value[id];
      return isLiveAgentStatus(s?.status) || hasPendingAction(id);
    }),
  );
  const runningCount = computed(() => runningIds.value.length);

  const current = computed(() => (openId.value ? sessions.value[openId.value] || null : null));
  const currentEntries = computed(() => (openId.value ? transcripts.value[openId.value] || [] : []));
  const currentApprovals = computed(() => (openId.value ? approvals.value[openId.value] || [] : []));
  const currentPlans = computed(() => (openId.value ? plans.value[openId.value] || [] : []));
  const currentQuestions = computed(() => (openId.value ? questions.value[openId.value] || [] : []));
  const currentRunning = computed(() => isLiveAgentStatus(current.value?.status));

  /** 该会话是否有挂起、等用户处理的事项（审批 / 计划 / 提问） */
  function hasPendingAction(sessionId: string): boolean {
    return (
      (approvals.value[sessionId]?.length || 0) > 0 ||
      (plans.value[sessionId]?.length || 0) > 0 ||
      (questions.value[sessionId]?.length || 0) > 0
    );
  }

  function normalizeQuestion(raw: any): AgentRunQuestion | null {
    const qid = String(raw?.qid || '');
    const sid = String(raw?.sessionId || '');
    if (!qid || !sid) return null;
    const items = (Array.isArray(raw.questions) ? raw.questions : []).map((it: any) => ({
      question: String(it?.question || ''),
      header: String(it?.header || ''),
      multiSelect: !!it?.multiSelect,
      options: (Array.isArray(it?.options) ? it.options : []).map((o: any) => ({
        label: String(o?.label || ''),
        description: String(o?.description || ''),
      })),
    }));
    const selected: Record<number, string[]> = {};
    if (raw.selected && typeof raw.selected === 'object') {
      for (const k of Object.keys(raw.selected)) {
        const arr = (raw.selected as any)[k];
        if (Array.isArray(arr) && arr.length) selected[Number(k)] = arr.map((v: any) => String(v));
      }
    }
    return { qid, sessionId: sid, questions: items, selected };
  }

  function upsertQuestion(raw: any): void {
    const q = normalizeQuestion(raw);
    if (!q) return;
    const arr = questions.value[q.sessionId] || (questions.value[q.sessionId] = []);
    const idx = arr.findIndex((x) => x.qid === q.qid);
    if (idx >= 0) arr[idx] = q; else arr.push(q);
  }

  function upsertPlan(raw: any): void {
    const pid = String(raw?.pid || '');
    const sid = String(raw?.sessionId || '');
    if (!pid || !sid) return;
    const arr = plans.value[sid] || (plans.value[sid] = []);
    const item: AgentRunPlan = { pid, sessionId: sid, plan: String(raw?.plan || '') };
    const idx = arr.findIndex((x) => x.pid === pid);
    if (idx >= 0) arr[idx] = item; else arr.push(item);
  }

  function removeInteraction(kind: string, id: string): void {
    if (!id) return;
    if (kind === 'plan') {
      for (const sid of Object.keys(plans.value)) {
        const next = (plans.value[sid] || []).filter((p) => p.pid !== id);
        if (next.length) plans.value[sid] = next; else delete plans.value[sid];
      }
    } else if (kind === 'question') {
      for (const sid of Object.keys(questions.value)) {
        const next = (questions.value[sid] || []).filter((q) => q.qid !== id);
        if (next.length) questions.value[sid] = next; else delete questions.value[sid];
      }
    }
  }

  /** 用主进程快照覆盖某会话的挂起计划 / 提问（重连、轮询或操作后对齐状态） */
  function setInteractions(sessionId: string, data: any): void {
    if (!sessionId || !data) return;
    const qs = (Array.isArray(data.questions) ? data.questions : [])
      .map((q: any) => normalizeQuestion({ ...q, sessionId: q?.sessionId || sessionId }))
      .filter(Boolean) as AgentRunQuestion[];
    const ps = (Array.isArray(data.plans) ? data.plans : [])
      .filter((p: any) => p?.pid)
      .map((p: any) => ({ pid: String(p.pid), sessionId: String(p.sessionId || sessionId), plan: String(p.plan || '') }));
    if (qs.length) questions.value[sessionId] = qs; else delete questions.value[sessionId];
    if (ps.length) plans.value[sessionId] = ps; else delete plans.value[sessionId];
  }

  function upsertSession(raw: any): void {
    if (!raw?.id) return;
    const prev = sessions.value[raw.id];
    const next: AgentRunSession = {
      id: String(raw.id),
      agent: String(raw.agent || prev?.agent || 'claude'),
      cwd: String(raw.cwd || prev?.cwd || ''),
      title: String(raw.title || prev?.title || '工作区派发任务'),
      status: (raw.status || prev?.status || 'starting') as AgentRunStatus,
      createdAt: String(raw.createdAt || prev?.createdAt || new Date().toISOString()),
      externalId: raw.externalId ?? prev?.externalId,
      model: raw.model ?? prev?.model,
      lastError: raw.lastError ?? prev?.lastError,
      // 实时事件不带 resumable（新会话默认可追问）；历史会话（DB 补单）显式带 false
      resumable: raw.resumable !== undefined ? !!raw.resumable : (prev ? prev.resumable !== false : true),
    };
    sessions.value[raw.id] = next;
    if (TERMINAL_STATUSES.includes(next.status)) {
      const ended = Number(raw.endedAt) || endedAt.value[next.id] || Date.now();
      endedAt.value[next.id] = ended;
    } else {
      delete endedAt.value[next.id];
    }
  }

  function applyEntry(sessionId: string, entry: any): void {
    if (!sessionId || !entry) return;
    let arr = transcripts.value[sessionId];
    if (!arr) arr = transcripts.value[sessionId] = [];

    const kind = String(entry.kind || 'text');
    const id = entry.id ? String(entry.id) : '';

    // 流式增量：拼到同 id 的文本/思考条目末尾
    if (entry.delta && id) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].id === id && arr[i].kind === kind) {
          arr[i] = { ...arr[i], text: arr[i].text + String(entry.text || '') };
          return;
        }
      }
      arr.push({ ts: String(entry.ts || new Date().toISOString()), kind: kind as AgentRunEntry['kind'], text: String(entry.text || ''), id, images: Array.isArray(entry.images) ? entry.images : undefined });
      trim(arr);
      return;
    }

    // 同 id 整体替换或合并（工具 running → done/error，补参数与结果）
    if (id) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].id !== id || arr[i].kind !== kind) continue;
        arr[i] = {
          ...arr[i],
          ...entry,
          text: String(entry.text ?? arr[i].text ?? ''),
          tool: entry.tool ? { ...(arr[i].tool || ({} as any)), ...entry.tool } : arr[i].tool,
        };
        return;
      }
    }

    arr.push({
      ts: String(entry.ts || new Date().toISOString()),
      kind: kind as AgentRunEntry['kind'],
      text: String(entry.text || ''),
      id: id || undefined,
      tool: entry.tool,
      images: Array.isArray(entry.images) ? entry.images : undefined,
    });
    trim(arr);
  }

  function trim(arr: AgentRunEntry[]): void {
    if (arr.length > TRANSCRIPT_MEMORY_CAP) arr.splice(0, arr.length - TRANSCRIPT_MEMORY_CAP);
  }

  function addApproval(req: any): void {
    const sid = String(req?.sessionId || '');
    if (!req?.id || !sid) return;
    const listArr = approvals.value[sid] || (approvals.value[sid] = []);
    if (listArr.some((a) => a.id === req.id)) return;
    listArr.push({
      id: String(req.id),
      agent: String(req.agent || ''),
      sessionId: sid,
      cwd: String(req.cwd || ''),
      tool: String(req.tool || ''),
      inputSummary: String(req.inputSummary || ''),
      detail: String(req.detail || ''),
      createdAt: String(req.createdAt || ''),
      status: req.status,
    });
  }

  function removeApproval(approvalId: string): void {
    if (!approvalId) return;
    for (const sid of Object.keys(approvals.value)) {
      const listArr = approvals.value[sid];
      const idx = listArr.findIndex((a) => a.id === approvalId);
      if (idx >= 0) listArr.splice(idx, 1);
    }
  }

  function addTaskNotice(r: any): void {
    if (!r) return;
    const sid = String(r.sessionId || '');
    const ok = r.ok !== false;
    const dir = String(r.cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '?';
    const brief = String(ok ? (r.task || '') : (r.error || r.task || '')).replace(/\s+/g, ' ').trim().slice(0, 140);
    const notice: AgentRunTaskNotice = {
      id: `task-${sid || 'x'}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      sessionId: sid,
      title: `${ok ? '✅ 任务完成' : '❌ 任务失败'} · ${dir}`,
      brief,
      ok,
      ts: Date.now(),
    };
    taskNotices.value = [notice, ...taskNotices.value].slice(0, 5);
    // 完成 / 失败都自动消失（失败稍久一点，方便看清原因；可随时手动关闭）
    setTimeout(() => dismissTaskNotice(notice.id), ok ? 15_000 : 20_000);
  }

  function dismissTaskNotice(id: string): void {
    if (!id) return;
    taskNotices.value = taskNotices.value.filter((n) => n.id !== id);
  }

  function addReviewNotice(e: any): void {
    const workItemId = Number(e?.workItemId) || 0;
    if (!workItemId) return;
    const notice: AgentRunReviewNotice = {
      id: `review-${workItemId}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      workItemId,
      title: String(e?.title || `工作项 #${workItemId}`),
      projectName: String(e?.projectName || ''),
      ts: Date.now(),
    };
    reviewNotices.value = [notice, ...reviewNotices.value.filter((n) => n.workItemId !== workItemId)].slice(0, 5);
    // 提醒保留 60 秒后自动消退；用户可随时手动关闭或点「去验收」
    setTimeout(() => dismissReviewNotice(notice.id), 60_000);
  }

  function dismissReviewNotice(id: string): void {
    if (!id) return;
    reviewNotices.value = reviewNotices.value.filter((n) => n.id !== id);
  }

  function openWorkItem(workItemId: number): void {
    const id = Number(workItemId) || 0;
    if (!id) return;
    reviewNotices.value = reviewNotices.value.filter((n) => n.workItemId !== id);
    void router.push(`/work/${id}`).catch(() => {});
  }

  function handleEvent(e: any): void {
    if (!e || !e.type) return;
    switch (e.type) {
      case 'session.started':
      case 'session.updated':
        upsertSession(e.session);
        break;
      case 'output.delta':
        applyEntry(String(e.sessionId || ''), e.entry);
        break;
      case 'approval.required':
        addApproval(e.request);
        break;
      case 'approval.decided':
        removeApproval(String(e.request?.id || ''));
        break;
      case 'dev.plan':
        upsertPlan(e);
        break;
      case 'dev.question':
        upsertQuestion(e);
        break;
      case 'dev.interaction.done':
        removeInteraction(String(e.kind || ''), String(e.id || ''));
        break;
      case 'task-done': {
        // 兜底：适配器收尾的 session.updated 偶尔可能晚于/早于 task-done，这里按上报结果落终态
        const r = e.report;
        const sid = String(r?.sessionId || '');
        const s = sid ? sessions.value[sid] : undefined;
        if (s && isLiveAgentStatus(s.status)) {
          upsertSession({ ...s, status: r.ok === false ? 'failed' : 'idle', lastError: r.ok === false ? (r.error || '任务失败') : s.lastError });
        }
        addTaskNotice(r);
        break;
      }
      case 'open-session': {
        // 点击桌面完成通知：直接打开项目页开发对话并聚焦到该会话（历史会话也能从 DB 补单后打开）
        const sid = String(e.sessionId || '');
        if (!sid) break;
        if (sessions.value[sid]) openSession(sid);
        else void hydrate().then(() => { if (sessions.value[sid]) openSession(sid); });
        break;
      }
      case 'work-review':
        // 开发完成、工作项自动转「待验收」：全局弹出去验收提醒
        addReviewNotice(e);
        break;
      case 'open-work-item': {
        // 点击桌面待验收通知：直达工作项页验收
        const wi = Number(e.workItemId) || 0;
        if (wi) void router.push(`/work/${wi}`).catch(() => {});
        break;
      }
      default:
        break;
    }
  }

  /** 绑定主进程事件（应用启动时调一次）并补拉已有会话 */
  function bind(): void {
    if (bound) return;
    bound = true;
    const API: any = (window as any).electronAPI;
    if (!API?.on) return;
    API.on('approver:event', handleEvent);
    void hydrate();
  }

  /** 补单：应用启动/刷新后把主进程里已存在的托管会话与挂起审批拉进来 */
  async function hydrate(): Promise<void> {
    const API: any = (window as any).electronAPI;
    if (!API?.approver?.sessions) { hydrated.value = true; return; }
    try {
      const [sRes, pRes, iRes] = await Promise.all([
        API.approver.sessions(),
        API.approver.pending ? API.approver.pending() : Promise.resolve([]),
        API.approver.devInteractions ? API.approver.devInteractions('') : Promise.resolve(null),
      ]);
      for (const s of sRes?.sessions || []) upsertSession(s);
      for (const a of Array.isArray(pRes) ? pRes : []) {
        if (String(a?.status || 'pending') === 'pending') addApproval(a);
      }
      for (const q of iRes?.questions || []) upsertQuestion(q);
      for (const p of iRes?.plans || []) upsertPlan(p);
    } catch { /* 忽略：下次事件到达仍会补上 */ }
    hydrated.value = true;
  }

  /** 拉取某会话挂起的计划审批 / 提问（主进程快照覆盖本地） */
  async function loadInteractions(sessionId: string): Promise<void> {
    const API: any = (window as any).electronAPI;
    if (!sessionId || !API?.approver?.devInteractions) return;
    try {
      const data = await API.approver.devInteractions(sessionId);
      if (data) setInteractions(sessionId, data);
    } catch { /* 忽略 */ }
  }

  /** 回答 / 批准远程开发交互（计划审批、AskUserQuestion 选项），完成后刷新该会话挂起项 */
  async function devAction(value: Record<string, any>): Promise<{ ok: boolean; message?: string; error?: string }> {
    const API: any = (window as any).electronAPI;
    if (!API?.approver?.devAction) return { ok: false, error: '当前环境不支持远程交互' };
    const sid = String(value?.sid || '');
    try {
      const res = await API.approver.devAction(value);
      if (sid) await loadInteractions(sid);
      if (res && !res.ok) return { ok: false, error: res.error || res.message || '操作失败' };
      return res || { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || '操作失败' };
    }
  }

  /** 拉一次该会话的完整转录（打开窗口/切会话时用；实时事件已在本地累积的不覆盖） */
  async function loadTranscript(sessionId: string): Promise<void> {
    const API: any = (window as any).electronAPI;
    if (!sessionId || !API?.project?.dispatchStatus) return;
    try {
      const res = await API.project.dispatchStatus(sessionId);
      if (!res?.ok) return;
      if (res.session) upsertSession(res.session);
      const live = isLiveAgentStatus(res.session?.status);
      const local = transcripts.value[sessionId];
      if (Array.isArray(res.transcript) && (!local?.length || !live)) {
        transcripts.value[sessionId] = res.transcript.map((en: any) => ({
          ts: String(en.ts || ''),
          kind: String(en.kind || 'text') as AgentRunEntry['kind'],
          text: String(en.text || ''),
          id: en.id || undefined,
          tool: en.tool,
          images: Array.isArray(en.images) ? en.images : undefined,
        }));
      }
    } catch { /* 忽略 */ }
    try {
      const pending = API.approver?.pending ? await API.approver.pending() : [];
      const mine = (Array.isArray(pending) ? pending : []).filter(
        (p: any) => String(p?.sessionId || '') === sessionId && String(p?.status || 'pending') === 'pending',
      );
      approvals.value[sessionId] = mine.map((r: any) => ({
        id: String(r.id),
        agent: String(r.agent || ''),
        sessionId,
        cwd: String(r.cwd || ''),
        tool: String(r.tool || ''),
        inputSummary: String(r.inputSummary || ''),
        detail: String(r.detail || ''),
        createdAt: String(r.createdAt || ''),
      }));
    } catch { /* 忽略 */ }
    await loadInteractions(sessionId);
  }

  /** 在项目页打开某条开发对话（/project?run=<id>；项目开发不再弹窗，也不单独开页面） */
  function openSession(sessionId: string, session?: any, opts?: { navigate?: boolean }): void {
    if (!sessionId) return;
    if (session) upsertSession(session);
    openId.value = sessionId;
    void loadTranscript(sessionId);
    if (opts?.navigate === false) return;
    const cur = router.currentRoute.value;
    if (cur.path === '/project' && String(cur.query.run || '') === sessionId) return;
    void router.push({ path: '/project', query: { ...(cur.path === '/project' ? cur.query : {}), run: sessionId } }).catch(() => {});
  }

  /** 打开最近一条运行中（或等审批 / 等回答）的会话；没有运行中的就打开最近一条（全局悬浮入口用） */
  function openLatestRunning(): void {
    const target = list.value.find((s) => isLiveAgentStatus(s.status) || hasPendingAction(s.id)) || list.value[0];
    if (target) openSession(target.id);
  }

  async function abort(sessionId: string): Promise<{ ok: boolean; error?: string }> {
    const API: any = (window as any).electronAPI;
    try {
      const res = await API.project.dispatchAbort(sessionId);
      return res || { ok: false, error: '停止失败' };
    } catch (e: any) {
      return { ok: false, error: e?.message || '停止失败' };
    }
  }

  /** 重启历史会话：后端用 --resume 拉起原 Claude 会话后切回可追问 */
  async function restartSession(sessionId: string): Promise<{ ok: boolean; error?: string }> {
    const API: any = (window as any).electronAPI;
    if (!sessionId) return { ok: false, error: '缺少会话 ID' };
    try {
      const res = await API.approver?.restart?.(sessionId);
      if (!res) return { ok: false, error: '当前环境不支持重启会话' };
      if (res.ok) {
        const prev = sessions.value[sessionId];
        upsertSession({ ...(prev || {}), ...(res.session || { id: sessionId }), resumable: true });
      }
      return res;
    } catch (e: any) {
      return { ok: false, error: e?.message || '重启会话失败' };
    }
  }

  /** 在受管会话里继续追问（仅当前进程内存里的会话可追问）；可附带图片 */
  async function sendPrompt(sessionId: string, text: string, images?: AgentRunImage[]): Promise<{ ok: boolean; error?: string }> {
    const API: any = (window as any).electronAPI;
    const body = String(text || '').trim();
    // 转成纯对象再走 IPC：Vue ref 里的图片是响应式 Proxy，Electron 结构化克隆无法序列化（An object could not be cloned）
    const imgs: AgentRunImage[] = Array.isArray(images)
      ? images
          .filter((i) => i && i.data && i.mimeType)
          .map((i) => ({ mimeType: String(i.mimeType), data: String(i.data) }))
      : [];
    if (!sessionId || (!body && !imgs.length)) return { ok: false, error: '追问内容为空' };
    try {
      const res = await API.approver.prompt(sessionId, body, imgs.length ? imgs : undefined);
      if (res?.ok) {
        // 乐观切到执行中，避免输入框在首个事件回来前还能重复发送；随后 session.updated 校正真实状态
        const s = sessions.value[sessionId];
        if (s && !isLiveAgentStatus(s.status)) upsertSession({ ...s, status: 'running' });
      }
      return res || { ok: false, error: '发送失败' };
    } catch (e: any) {
      return { ok: false, error: e?.message || '发送失败' };
    }
  }

  async function decide(approvalId: string, decision: 'allow_once' | 'allow_session' | 'deny'): Promise<{ ok: boolean; error?: string }> {
    const API: any = (window as any).electronAPI;
    try {
      const res = await API.approver.decide(approvalId, decision);
      if (res?.ok) removeApproval(approvalId);
      return res || { ok: false, error: '审批操作失败' };
    } catch (e: any) {
      return { ok: false, error: e?.message || '审批操作失败' };
    }
  }

  function endedAtOf(sessionId: string): number {
    return endedAt.value[sessionId] || 0;
  }

  return {
    sessions, transcripts, approvals, plans, questions, taskNotices, reviewNotices, endedAt, openId, hydrated,
    list, runningIds, runningCount, current, currentEntries, currentApprovals, currentPlans, currentQuestions, currentRunning,
    hasPendingAction, bind, hydrate, loadTranscript, loadInteractions, openSession, openLatestRunning, abort, decide, devAction, restartSession, sendPrompt, endedAtOf, dismissTaskNotice,
    dismissReviewNotice, openWorkItem,
  };
});
