<!--
  ProjectListView —— 「工作区」一级模块 · 工作台（左侧工作区列表 + 右侧工作区详情）
  工作区 = 唯一配置的笔记库（内置，置顶）+ 登记在 prj_projects（type='code'）的代码 / 事项工作区。
  左侧切换：笔记库（工作项 / 待办 / AI 对话，不需要登记）/ 已登记工作区（雷达候选项折叠在底部，需要时展开认领）；
  右侧嵌入工作区详情：记忆/档案概要与真实对话时间线，底部固定「随时对话」输入框。
-->
<template>
  <div class="page pj-view pj-shell-page">
    <aside class="pj-side">
      <div class="pj-side-head">
        <div>
          <h2 class="pj-title">工作区</h2>
          <div class="pj-sub">笔记库 + 代码工作区：记笔记、推事项、派 AI 开发</div>
        </div>
        <button class="btn btn-primary btn-sm" @click="openCreate"><AppIcon name="plus" :size="13" />登记</button>
      </div>

      <span v-if="tip" class="pj-tip" :class="{ ok: tipOk }">{{ tip }}</span>
      <span v-else-if="error" class="pj-tip">{{ error }}</span>

      <div class="pj-side-scroll">
        <!-- 内置工作区：唯一配置的笔记库（不需要登记 / 认领，直接放进来；展开树与代码工作区同款） -->
        <div v-if="notesLib" class="pj-side-list">
          <div class="pj-side-node">
            <button
              class="pj-side-item"
              :class="{ active: selectedKey === 'notes' }"
              title="笔记库（内置工作区）：工作项、待办、AI 对话"
              @click="selectNotes()"
            >
              <div class="pj-side-item-top">
                <span class="pj-side-icon"><AppIcon name="library" :size="14" /></span>
                <b class="pj-side-name">{{ notesLibName }}</b>
                <AppIcon :name="selectedKey === 'notes' ? 'chevron-down' : 'chevron-right'" :size="12" class="pj-side-caret" />
              </div>
              <div class="pj-side-meta">
                <span>{{ notesSessionCount }} 对话</span>
                <span class="pj-tag">内置</span>
              </div>
              <div class="pj-side-last pj-dim">工作项 · 待办 · AI 对话</div>
            </button>

            <!-- 选中笔记库的树：工作项 / 待办 / AI 对话（最近对话），与代码工作区的树同一套样式 -->
            <div v-if="selectedKey === 'notes'" class="pj-tree">
              <div class="pj-tree-label">
                <AppIcon name="link" :size="12" /><span>工作项</span><i>{{ notesWorkItems.length }}</i>
              </div>
              <div class="pj-tree-label">
                <AppIcon name="check-square" :size="12" /><span>待办</span><i>{{ notesTodoCount }}</i>
              </div>
              <div class="pj-tree-label">
                <AppIcon name="message-square" :size="12" /><span>AI 对话</span><i>{{ notesSessionCount }}</i>
                <button
                  class="pj-tree-add"
                  type="button"
                  title="新建对话（在笔记库上下文里用 MengTide 对话）"
                  @click="newNotesConversation()"
                >
                  <AppIcon name="plus" :size="12" />
                </button>
              </div>
              <button
                v-for="c in notesTreeConversations"
                :key="c.key"
                class="pj-tree-leaf chat"
                :class="{ cur: activeChatId === c.sessionId }"
                :title="c.title"
                @click="openNotesConversation(c)"
              >
                <span class="pj-agent-ic ag-mengtide" title="MengTide">M</span>
                <span class="nm">{{ c.title }}</span>
                <span v-if="c.time" class="pj-tree-time">{{ fmtRel(c.time) }}</span>
              </button>
              <div v-if="!notesTreeConversations.length" class="pj-tree-empty">还没有对话，点上面「新建对话」开一个</div>
              <button v-else-if="notesTreeAll.length > TREE_CHAT_LIMIT" class="pj-tree-more" type="button" @click="toggleTreeMore('notes')">
                {{ treeMoreOpen['notes'] ? '收起' : `显示更多（共 ${notesTreeAll.length} 条）` }}
              </button>
            </div>
          </div>
        </div>

        <!-- 已登记工作区（记忆对话树：展开看项目记忆 / 蒸馏档案 / 开发对话） -->
        <div v-if="workspaces.length" class="pj-side-list">
          <div v-for="w in workspaces" :key="w.id" class="pj-side-node">
            <button
              class="pj-side-item"
              :class="{ active: w.id === selectedId, missing: hasDirs(w) && !w.localDirs.length }"
              @click="select(w.id)"
            >
              <div class="pj-side-item-top">
                <span class="pj-side-icon"><AppIcon name="folder" :size="14" /></span>
                <b class="pj-side-name">{{ w.name }}</b>
                <i v-if="w.running" class="pj-dot run" title="有对话进行中"></i>
                <AppIcon :name="w.id === selectedId ? 'chevron-down' : 'chevron-right'" :size="12" class="pj-side-caret" />
              </div>
              <div class="pj-side-meta">
                <span>{{ w.sessions }} 对话</span>
                <span v-if="hasDirs(w) && !w.localDirs.length" class="pj-warn">本机无目录</span>
                <span v-else-if="!hasDirs(w)" class="pj-dim">未配置代码目录</span>
              </div>
              <div v-if="w.lastTitle" class="pj-side-last" :title="w.lastTitle">{{ w.lastTitle }}</div>
              <div v-else class="pj-side-last pj-dim">还没有对话</div>
            </button>

            <!-- 选中工作区的记忆 / 对话树 -->
            <div v-if="w.id === selectedId" class="pj-tree">
              <button v-if="w.memory" class="pj-tree-leaf" title="在笔记中打开项目记忆" @click="openMemory(w)">
                <AppIcon name="brain" :size="12" /><span class="nm">项目记忆</span><i>{{ w.memory.entries }}</i>
              </button>
              <button v-if="w.archive" class="pj-tree-leaf" title="在笔记中打开蒸馏档案" @click="openArchive(w)">
                <AppIcon name="archive" :size="12" /><span class="nm">蒸馏档案</span><i>{{ w.archive.rounds }}</i>
              </button>
              <div class="pj-tree-label">
                <AppIcon name="link" :size="12" /><span>工作项</span><i>{{ workItems.length }}</i>
              </div>
              <div class="pj-tree-label">
                <AppIcon name="message-square" :size="12" /><span>AI 对话</span><i>{{ conversationsTotal(w) }}</i>
                <button
                  class="pj-tree-add"
                  type="button"
                  :disabled="!w.localDirs.length"
                  :title="w.localDirs.length ? '新建对话（可选 MengTide 或 Claude Code）' : (hasDirs(w) ? '这台电脑上没有该工作区的目录' : '这个工作区没有配置代码目录，不能发起对话')"
                  @click="newConversation(w)"
                >
                  <AppIcon name="plus" :size="12" />
                </button>
              </div>
              <button
                v-for="c in conversationsOf(w)"
                :key="c.key"
                class="pj-tree-leaf chat"
                :class="{ cur: c.kind === 'chat' ? activeChatId === c.sessionId : activeRunId === c.sessionId }"
                :title="c.title"
                @click="openConversation(w, c)"
              >
                <span class="pj-agent-ic" :class="'ag-' + c.agentKey" :title="c.agentLabel">{{ c.letter }}</span>
                <span class="nm">{{ c.title }}</span>
                <span v-if="c.time" class="pj-tree-time">{{ fmtRel(c.time) }}</span>
              </button>
              <div v-if="!conversationsOf(w).length" class="pj-tree-empty">还没有对话，点上面「新建对话」开一个</div>
              <button v-else-if="allConversationsOf(w).length > TREE_CHAT_LIMIT" class="pj-tree-more" type="button" @click="toggleTreeMore(w.id)">
                {{ treeMoreOpen[String(w.id)] ? '收起' : `显示更多（共 ${allConversationsOf(w).length} 条）` }}
              </button>
            </div>
          </div>
        </div>
        <div v-else-if="loaded && !error" class="pj-side-empty">
          <p>还没有登记代码工作区</p>
          <p class="pj-dim">从下方雷达发现里认领，或点右上角「登记」</p>
        </div>

        <!-- 雷达里发现、尚未登记：默认折叠，避免喧宾夺主 -->
        <div class="pj-side-cands">
          <button class="pj-side-cand-head" @click="candOpen = !candOpen">
            <span>雷达发现、尚未登记 <i>{{ candidates.length }}</i></span>
            <AppIcon name="chevron-right" :size="12" :style="{ transform: candOpen ? 'rotate(90deg)' : '' }" />
          </button>
          <div v-if="candOpen" class="pj-side-cand-body">
            <div v-for="c in shownCandidates" :key="c.name + '|' + c.dirs[0]" class="pj-side-cand">
              <div class="pj-side-cand-info">
                <b>{{ c.name }}</b>
                <span class="pj-dim">{{ c.sessions }} 对话<template v-if="c.lastAt"> · {{ fmtRel(c.lastAt) }}</template></span>
                <span v-if="!c.localDirs.length" class="pj-warn">本机无目录</span>
              </div>
              <button
                class="btn btn-secondary btn-sm"
                :disabled="!c.localDirs.length"
                :title="c.localDirs.length ? '' : '这台电脑上没有这个目录，暂时不能登记'"
                @click="openClaim(c)"
              >认领</button>
            </div>
            <button v-if="candidates.length > shownCandidates.length" class="pj-more" @click="showAll = true">
              还有 {{ candidates.length - shownCandidates.length }} 个，展开全部
            </button>
            <p v-if="!candidates.length" class="pj-dim" style="font-size:12px;margin:4px 0;">雷达暂时没有发现新的代码目录</p>
          </div>
        </div>
      </div>
    </aside>

    <section class="pj-main">
      <NotesWorkspacePanel
        v-if="selectedKey === 'notes'"
        :key="'notes:' + viewNonce"
        embedded
        @changed="load(false)"
      />
      <ProjectDetailView
        v-else-if="selectedId"
        :key="selectedId + ':' + viewNonce"
        :workspace-id="selectedId"
        embedded
        @changed="load(false)"
        @unregistered="onUnregistered"
      />
      <div v-else class="pj-main-empty">
        <AppIcon name="message-square" :size="30" />
        <p>选择左侧工作区，随时开始对话</p>
        <p class="pj-dim">AI 会在工作区的真实代码目录里干活，对话并入工作区时间线</p>
        <button v-if="loaded && !workspaces.length" class="btn btn-primary btn-sm" @click="openCreate">登记第一个工作区</button>
      </div>
    </section>

    <WorkspaceDialog
      :visible="dialogVisible"
      :workspace="editing"
      :preset="preset"
      @close="dialogVisible = false"
      @saved="onSaved"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import WorkspaceDialog from '@/components/WorkspaceDialog.vue';
import ProjectDetailView from '@/views/ProjectDetailView.vue';
import NotesWorkspacePanel from '@/views/NotesWorkspacePanel.vue';
import { fmtRel } from '@/utils/workspace';
import { useAgentRunsStore } from '@/stores/agent-runs';
import type { AgentRunSession } from '@/stores/agent-runs';
import '@/styles/project.css';

const API = window.electronAPI;
const router = useRouter();
const route = useRoute();
const agentRuns = useAgentRunsStore();

const workspaces = ref<WorkspaceOverview[]>([]);
const candidates = ref<WorkspaceCandidate[]>([]);
const workItems = ref<WorkItem[]>([]);
/** 内置工作区：唯一配置的笔记库（直接放进来，不需要登记 / 认领） */
const notesLib = ref<any>(null);
const notesLibName = computed(() => String(notesLib.value?.name || '笔记库'));
const notesSessionCount = ref(0);
/** 左侧笔记库树：未关联代码工作区的工作项 / 待办数 / 最近对话 */
const notesSessions = ref<any[]>([]);
const notesWorkItems = ref<any[]>([]);
const notesTodoCount = ref(0);
function noteSessionTime(s: any): number {
  const str = String(s?.updated_at || s?.created_at || '').trim();
  if (!str) return 0;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(str) ? str : str.replace(' ', 'T') + '+08:00';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}
/** 左侧树默认只显示最近几条对话，其余点「显示更多」展开（当前打开的对话始终保留可见） */
const TREE_CHAT_LIMIT = 5;
const treeMoreOpen = ref<Record<string, boolean>>({});
function toggleTreeMore(key: string | number) {
  const k = String(key);
  treeMoreOpen.value = { ...treeMoreOpen.value, [k]: !treeMoreOpen.value[k] };
}
function visibleTreeList(all: ConversationItem[], key: string, activeIds: string[]): ConversationItem[] {
  if (treeMoreOpen.value[key] || all.length <= TREE_CHAT_LIMIT) return all;
  const head = all.slice(0, TREE_CHAT_LIMIT);
  for (const id of activeIds) {
    if (!id || head.some((x) => x.sessionId === id)) continue;
    const hit = all.find((x) => x.sessionId === id);
    if (hit) head.push(hit);
  }
  return head;
}
const notesTreeAll = computed<ConversationItem[]>(() =>
  notesSessions.value
    .slice()
    .sort((a: any, b: any) => noteSessionTime(b) - noteSessionTime(a))
    .map((s: any) => {
      const sid = String(s?.session_id || s?.id || '');
      return {
        kind: 'chat' as const,
        key: 'chat-' + sid,
        sessionId: sid,
        title: String(s?.title || '新对话'),
        agentLabel: 'MengTide',
        letter: 'M',
        agentKey: 'mengtide' as const,
        isPlan: false,
        time: noteSessionTime(s),
        raw: s,
      };
    }),
);
const notesTreeConversations = computed<ConversationItem[]>(() =>
  visibleTreeList(notesTreeAll.value, 'notes', [activeChatId.value]),
);
/** 左侧树：当前工作区最近的工作区问答（含工作项「出计划」对话） */
const chats = ref<any[]>([]);
const chatsTotal = ref(0);
const loaded = ref(false);
const error = ref('');
const tip = ref('');
const tipOk = ref(false);
/** 上次打开的工作区（'notes' 或工作区 id；记住选择，下次进入工作区页直接打开它） */
const LAST_WS_KEY = 'project_last_workspace_id';
function savedWorkspaceRaw(): string {
  try { return String(localStorage.getItem(LAST_WS_KEY) || ''); } catch { return ''; }
}
type SelectedKey = 'notes' | number;
function initialSelectedKey(): SelectedKey {
  const q = String(route.query.id || '');
  if (q === 'notes') return 'notes';
  const qNum = Number(q) || 0;
  if (qNum > 0) return qNum;
  if (savedWorkspaceRaw() === 'notes') return 'notes';
  return Number(savedWorkspaceRaw()) || 0;
}
const selectedKey = ref<SelectedKey>(initialSelectedKey());
const selectedId = computed(() => (typeof selectedKey.value === 'number' ? selectedKey.value : 0));
/** 有配置的代码目录（空目录 = 事项 / 笔记型工作区，不是「本机无目录」） */
function hasDirs(w: WorkspaceOverview): boolean {
  return (w.dirs || []).length > 0;
}
const activeRunId = computed(() => String(route.query.run || ''));
const activeChatId = computed(() => String(route.query.chat || ''));
function isPlanChat(c: any): boolean {
  return String(c?.title || '').startsWith('出计划 ·');
}

function normDir(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
function workspaceDirs(w: WorkspaceOverview): string[] {
  return [...(w.localDirs || []), ...(w.dirs || [])].map(normDir).filter(Boolean);
}
/** 某个工作区的开发对话（受管 Claude Code / DSH 会话，cwd 落在工作区目录内） */
function runsOf(w: WorkspaceOverview): AgentRunSession[] {
  const dirs = workspaceDirs(w);
  if (!dirs.length) return [];
  return agentRuns.list.filter((r) => {
    const cwd = normDir(r.cwd);
    return !!cwd && dirs.some((d) => cwd === d || cwd.startsWith(d + '/'));
  });
}
/** 出计划对话（Claude Code）：标题约定「出计划 · 工作项名」 */
function isPlanRun(r: AgentRunSession): boolean {
  return String(r?.title || '').trim().startsWith('出计划 ·');
}
type ConversationItem = {
  kind: 'chat' | 'run';
  key: string;
  sessionId: string;
  title: string;
  agentLabel: string;
  /** 左侧列表的智能体字母标识：C = Claude Code，M = MengTide，D = DSH */
  letter: string;
  agentKey: 'mengtide' | 'claude' | 'dsh';
  isPlan: boolean;
  time: number;
  raw: any;
};
function agentOfRow(c: any): 'pi' | 'claude' | 'dsh' {
  const a = String(c?.agent || 'pi').toLowerCase();
  return a === 'claude' || a === 'dsh' ? a : 'pi';
}
function agentLabelOf(a: string): string {
  return a === 'claude' ? 'Claude Code' : a === 'dsh' ? 'DSH' : 'MengTide';
}
function agentLetterOf(a: string): string {
  return a === 'claude' ? 'C' : a === 'dsh' ? 'D' : 'M';
}
function agentKeyOf(a: string): 'mengtide' | 'claude' | 'dsh' {
  return a === 'claude' ? 'claude' : a === 'dsh' ? 'dsh' : 'mengtide';
}
/**
 * 左侧统一「AI 对话」：统一读 prj_sessions（MengTide 原生对话 + 受管 Claude Code / DSH 会话都在里面），
 * 按 active_agent 区分引擎和打开方式；agent-run 内存里尚未镜像的会话兜底追加，避免重复。
 */
function allConversationsOf(w: WorkspaceOverview): ConversationItem[] {
  const seen = new Set<string>();
  const list: ConversationItem[] = chats.value.map((c: any) => {
    const a = agentOfRow(c);
    const managed = a !== 'pi';
    const sid = String(c.sessionId || '');
    seen.add(sid);
    return {
      kind: managed ? 'run' as const : 'chat' as const,
      key: (managed ? 'run-' : 'chat-') + sid,
      sessionId: sid,
      title: String(c.title || c.firstUser || 'AI 对话'),
      agentLabel: agentLabelOf(a),
      letter: agentLetterOf(a),
      agentKey: agentKeyOf(a),
      isPlan: isPlanChat(c),
      time: Number(c.sourceUpdatedAt) || 0,
      raw: managed
        ? { id: sid, title: String(c.title || 'AI 对话'), agent: a, createdAt: new Date(Number(c.sourceUpdatedAt) || Date.now()).toISOString() }
        : c,
    };
  });
  for (const r of runsOf(w)) {
    if (seen.has(r.id)) continue;
    list.push({
      kind: 'run' as const,
      key: 'run-' + r.id,
      sessionId: r.id,
      title: r.title || 'AI 对话',
      agentLabel: agentLabelOf(String(r.agent || 'claude')),
      letter: agentLetterOf(String(r.agent || 'claude')),
      agentKey: agentKeyOf(String(r.agent || 'claude')),
      isPlan: isPlanRun(r),
      time: Date.parse(r.createdAt) || 0,
      raw: r,
    });
  }
  // 统一按真实更新时间倒序（MengTide / Claude Code / DSH 混排，不按类型分组）
  return list.sort((a, b) => (b.time - a.time) || String(a.sessionId).localeCompare(String(b.sessionId)));
}
function conversationsOf(w: WorkspaceOverview): ConversationItem[] {
  return visibleTreeList(allConversationsOf(w), String(w.id), [activeChatId.value, activeRunId.value]);
}
function conversationsTotal(_w: WorkspaceOverview): number {
  // 统一对话表口径：工作区问答 + 受管 Claude Code / DSH 对话都算在 scopes.chat 里
  return chatsTotal.value;
}
/** 新建对话：回到工作区时间线的「AI 对话」分区，在底部输入框选择 MengTide / Claude Code 开始 */
async function newConversation(w: WorkspaceOverview) {
  const same = selectedKey.value === w.id;
  await router.replace({ path: '/project', query: { id: String(w.id), tab: 'chat' } });
  selectedKey.value = w.id;
  if (same) viewNonce.value++;
}
async function openConversation(w: WorkspaceOverview, c: ConversationItem) {
  if (c.kind === 'chat') return openChat(w, c.raw);
  return openRunConversation(w, c.raw as AgentRunSession);
}
/** 打开 Claude Code 对话：出计划对话带 workItem 参数以显示「批准计划」栏；可继续追问 */
async function openRunConversation(w: WorkspaceOverview, r: AgentRunSession) {
  let wiId = '';
  if (isPlanRun(r)) {
    try {
      const items = await API.work.byEntity('run', r.id);
      if (Array.isArray(items) && items.length) wiId = String(items[0].id);
    } catch { /* ignore */ }
  }
  selectedKey.value = w.id;
  agentRuns.openSession(r.id, undefined, { navigate: false });
  const query: Record<string, string> = { id: String(w.id), run: r.id };
  if (wiId) query.workItem = wiId;
  await router.push({ path: '/project', query });
}
/** 根据开发对话的 cwd 反查它属于哪个工作区 */
function workspaceIdOfRun(runId: string): number {
  if (!runId) return 0;
  const run = agentRuns.sessions[runId];
  const cwd = normDir(run?.cwd || '');
  if (!cwd) return 0;
  const hit = workspaces.value.find((w) => workspaceDirs(w).some((d) => cwd === d || cwd.startsWith(d + '/')));
  return hit ? hit.id : 0;
}
function syncSelectionFromRoute(): void {
  const rid = activeRunId.value;
  const wid = rid ? workspaceIdOfRun(rid) : 0;
  if (wid && wid !== selectedId.value) {
    selectedKey.value = wid;
    return;
  }
  if (String(route.query.id || '') === 'notes' && selectedKey.value !== 'notes') {
    selectedKey.value = 'notes';
    return;
  }
  const fromQuery = Number(route.query.id) || 0;
  if (fromQuery && selectedKey.value !== fromQuery) selectedKey.value = fromQuery;
}
/** 左侧记忆树：打开项目记忆 / 蒸馏档案（在笔记页查看） */
function openMemory(w: WorkspaceOverview) {
  if (w.libId != null && w.memory) router.push({ path: '/notes', query: { lib: String(w.libId), file: w.memory.rel } });
  else router.push('/knowledge/memory');
}
function openArchive(w: WorkspaceOverview) {
  if (w.libId != null && w.archive) router.push({ path: '/notes', query: { lib: String(w.libId), file: w.archive.rel } });
  else router.push('/knowledge/memory');
}
watch(activeRunId, () => syncSelectionFromRoute());
watch(() => agentRuns.list, () => { if (activeRunId.value && !workspaceIdOfRun(activeRunId.value)) return; syncSelectionFromRoute(); });

// 候选项可能很多（在任何目录里开过 AI 都会算）：折叠 + 默认只列最近 8 个
const CANDIDATE_PREVIEW = 8;
const candOpen = ref(false);
const showAll = ref(false);
const shownCandidates = computed(() => (showAll.value ? candidates.value : candidates.value.slice(0, CANDIDATE_PREVIEW)));

// 弹窗状态：editing 有值 = 编辑；preset 有值 = 从候选项认领（预填名称与目录）
const dialogVisible = ref(false);
const editing = ref<Workspace | null>(null);
const preset = ref<{ name?: string; dirs?: string[] } | null>(null);

/** 笔记库会话：不属于任何已登记代码工作区、且不是受管 Claude Code / DSH 会话（与笔记库工作区面板同口径） */
function isNotesSession(s: any): boolean {
  const agent = String(s?.active_agent || 'pi').toLowerCase();
  if (agent === 'claude' || agent === 'dsh') return false;
  const pid = Number(s?.project_id ?? s?.projectId);
  if (!Number.isFinite(pid) || pid <= 0) return true;
  if (pid === Number(notesLib.value?.id || 0) && s?.mode !== 'project') return true;
  return !workspaces.value.some((w) => Number(w.id) === pid);
}
/** 读内置笔记库信息（唯一配置的笔记库）+ 它的工作项 / 待办数 / 对话列表（左侧树用） */
async function loadNotesLib() {
  try {
    const list = await API.kb.list();
    const arr = Array.isArray(list) ? list : [];
    notesLib.value = arr.find((x: any) => x && x.isDefault) || arr[0] || null;
    if (!notesLib.value) {
      notesSessions.value = [];
      notesSessionCount.value = 0;
      notesWorkItems.value = [];
      notesTodoCount.value = 0;
      return;
    }
    const [ui, feishu, mobile, works, digest] = await Promise.all([
      API.chat.getSessionsBySource('ui').catch(() => []),
      API.chat.getSessionsBySource('feishu').catch(() => []),
      API.chat.getSessionsBySource('mobile').catch(() => []),
      API.work.list().catch(() => []),
      API.noteDigest.extract(false).catch(() => null),
    ]);
    notesSessions.value = [...(ui || []), ...(feishu || []), ...(mobile || [])].filter(isNotesSession);
    notesSessionCount.value = notesSessions.value.length;
    notesWorkItems.value = (Array.isArray(works) ? works : []).filter((it: any) => it.workspaceId == null);
    notesTodoCount.value = Array.isArray(digest?.todayTodos)
      ? digest.todayTodos.length
      : (digest?.todos || []).filter((t: any) => !t.done).length;
  } catch {
    notesLib.value = null;
    notesSessions.value = [];
    notesSessionCount.value = 0;
    notesWorkItems.value = [];
    notesTodoCount.value = 0;
  }
}

async function load(syncSelection = true) {
  try {
    const [w, c] = await Promise.all([
      API.project.workspaces(),
      API.project.candidates(),
    ]);
    workspaces.value = w?.workspaces || [];
    candidates.value = c?.candidates || [];
    error.value = w?.error || c?.error || '';
    // 工作区列表先到位，再算笔记库会话（要按已登记工作区 id 排除代码工作区对话）
    await loadNotesLib();
    if (syncSelection) {
      if (activeRunId.value) {
        const ridWid = workspaceIdOfRun(activeRunId.value);
        if (ridWid && workspaces.value.some((x) => x.id === ridWid)) {
          selectedKey.value = ridWid;
          loaded.value = true;
          return;
        }
      }
      const qRaw = String(route.query.id || '');
      if (qRaw === 'notes' && notesLib.value) {
        selectedKey.value = 'notes';
      } else {
        const qNum = Number(qRaw) || 0;
        const curNum = typeof selectedKey.value === 'number' ? selectedKey.value : 0;
        const savedRaw = savedWorkspaceRaw();
        const savedNum = savedRaw === 'notes' ? 0 : (Number(savedRaw) || 0);
        const preferred = qNum || curNum || savedNum;
        const exists = workspaces.value.some(x => x.id === preferred);
        if (exists) selectedKey.value = preferred;
        else if ((savedRaw === 'notes' || selectedKey.value === 'notes') && notesLib.value && !qNum) selectedKey.value = 'notes';
        else selectedKey.value = notesLib.value ? 'notes' : (workspaces.value[0]?.id || 0);
      }
      if (!notesLib.value && selectedKey.value === 'notes') selectedKey.value = workspaces.value[0]?.id || 0;
      if (selectedKey.value) {
        try { localStorage.setItem(LAST_WS_KEY, String(selectedKey.value)); } catch { /* ignore */ }
      }
    }
  } catch (e: any) {
    workspaces.value = [];
    candidates.value = [];
    error.value = '读取失败：' + (e?.message || e);
  } finally {
    loaded.value = true;
    void loadWorkItems();
    void loadChats();
  }
}

async function loadWorkItems() {
  if (!selectedId.value) { workItems.value = []; return; }
  try {
    const rows = await API.work.list({ workspaceId: selectedId.value });
    workItems.value = Array.isArray(rows) ? rows : [];
  } catch { workItems.value = []; }
}
/** 左侧树：当前工作区最近的工作区问答（工作区时间线里的聊天记录，最多 8 条；完整列表点「打开工作区时间线」） */
async function loadChats() {
  const id = selectedId.value;
  if (!id) { chats.value = []; chatsTotal.value = 0; return; }
  try {
    const res = await API.project.workspaceDetail(id, { scope: 'chat', limit: 20, offset: 0 });
    if (id !== selectedId.value) return;
    chats.value = res?.ok && res.detail ? (res.detail.sessionsRows || []) : [];
    chatsTotal.value = Number(res?.detail?.scopes?.chat) || chats.value.length;
  } catch {
    chats.value = [];
    chatsTotal.value = 0;
  }
}
/** 在右侧打开一条工作区问答；若是工作项的「出计划」对话，带上 workItem 以启用计划保存 / 批准栏 */
async function openChat(w: WorkspaceOverview, c: any) {
  const sid = String(c?.sessionId || '');
  if (!sid) return;
  let wiId = '';
  try {
    const items = await API.work.byEntity('chat', sid);
    if (Array.isArray(items) && items.length) wiId = String(items[0].id);
  } catch { /* ignore */ }
  selectedKey.value = w.id;
  const query: Record<string, string> = { id: String(w.id), chat: sid };
  if (wiId) query.workItem = wiId;
  await router.push({ path: '/project', query });
}

/** 当前工作区详情视图的重置计数：点「打开工作区时间线」/ 再次点已选工作区时强制回到时间线列表 */
const viewNonce = ref(0);
function select(id: number) {
  const same = selectedKey.value === id;
  const hasSubPage = !!activeRunId.value || !!activeChatId.value;
  if (same && !hasSubPage) {
    // 已在时间线页：重置一次，关掉从时间线里点开的对话面板 / 回到默认分区
    viewNonce.value++;
    return;
  }
  selectedKey.value = id;
  router.replace({ path: '/project', query: { id: String(id) } }).catch(() => {});
  if (same) viewNonce.value++;
}
/** 选中内置的笔记库工作区（再点一次 = 回到时间线 / 关闭已打开的对话） */
async function selectNotes() {
  const same = selectedKey.value === 'notes';
  const hasSubPage = !!activeChatId.value;
  const hasTab = !!String(route.query.tab || '');
  selectedKey.value = 'notes';
  await router.replace({ path: '/project', query: { id: 'notes' } });
  if (same && (hasSubPage || hasTab)) viewNonce.value++;
}
/** 左侧笔记库树：打开一条笔记库对话（右侧面板按 ?chat= 打开） */
function openNotesConversation(c: ConversationItem) {
  const sid = String(c?.sessionId || '');
  if (!sid) return;
  selectedKey.value = 'notes';
  router.replace({ path: '/project', query: { id: 'notes', chat: sid } }).catch(() => {});
}
/** 左侧笔记库树：新建对话（回到笔记库时间线的「AI 对话」分区，在底部输入框开始） */
async function newNotesConversation() {
  selectedKey.value = 'notes';
  await router.replace({ path: '/project', query: { id: 'notes', tab: 'chat' } });
  viewNonce.value++;
}
watch(selectedKey, (key) => {
  if (key) { try { localStorage.setItem(LAST_WS_KEY, String(key)); } catch { /* ignore */ } }
  void loadWorkItems();
  void loadChats();
});

// 侧栏计数实时刷新：飞书 / 桌面新开或完成对话时自动更新
let listRefreshTimer: number | undefined;
function scheduleReload() {
  if (listRefreshTimer) return;
  listRefreshTimer = window.setTimeout(() => {
    listRefreshTimer = undefined;
    load(false);
    void loadChats();
  }, 500);
}
const offEvents: Array<() => void> = [];

// 路由上的 ?id= 变化（例如在当前页按 Ctrl+N 去笔记库）：同步左侧选中
watch(() => String(route.query.id || ''), (q) => {
  if (q === 'notes') {
    if (selectedKey.value !== 'notes') selectedKey.value = 'notes';
  } else {
    const n = Number(q) || 0;
    if (n > 0 && selectedKey.value !== n) selectedKey.value = n;
  }
});

function onUnregistered() {
  selectedKey.value = notesLib.value ? 'notes' : 0;
  load();
}

function flash(text: string, ok = true) {
  tip.value = text;
  tipOk.value = ok;
  setTimeout(() => { if (tip.value === text) tip.value = ''; }, 4000);
}

function openCreate() {
  editing.value = null;
  preset.value = null;
  dialogVisible.value = true;
}

function openClaim(c: WorkspaceCandidate) {
  editing.value = null;
  // 全部路径都带上（本机的排第一 = 主目录）：别的电脑上的对话同步过来后，靠那边的路径归到这个工作区；
  // 不要的行在弹窗里删掉即可
  preset.value = { name: c.name, dirs: c.dirs };
  dialogVisible.value = true;
}

async function onSaved(ws: Workspace) {
  dialogVisible.value = false;
  await load(false);
  if (ws?.id) select(ws.id);
  flash(`已登记「${ws?.name || ''}」`);
}

onMounted(() => {
  load();
  for (const ch of ['feishu:message', 'chat:created', 'chat:status', 'chat:done', 'chat:error']) {
    offEvents.push(API.on(ch, () => scheduleReload()));
  }
});
onUnmounted(() => {
  offEvents.forEach(fn => fn());
  if (listRefreshTimer) clearTimeout(listRefreshTimer);
});
</script>
