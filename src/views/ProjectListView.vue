<!--
  ProjectListView —— 「Coding 工作区」一级模块 · 工作台（左侧工作区列表 + 右侧工作区问答 / 开发对话）
  工作区 = 本机代码目录（登记在 prj_projects，type='code'）。
  左侧切换已登记工作区（雷达发现的候选项折叠在底部，需要时展开认领）；
  右侧嵌入工作区详情：记忆/档案/工单概要与真实对话时间线，底部固定「随时对话」输入框，
  不离开工作区页就能直接发起工作区问答（只读查历史、理线索）。
-->
<template>
  <div class="page pj-view pj-shell-page">
    <aside class="pj-side">
      <div class="pj-side-head">
        <div>
          <h2 class="pj-title">Coding 工作区</h2>
          <div class="pj-sub">登记本地代码目录，查工作区历史、派 AI 开发</div>
        </div>
        <button class="btn btn-primary btn-sm" @click="openCreate"><AppIcon name="plus" :size="13" />登记</button>
      </div>

      <span v-if="tip" class="pj-tip" :class="{ ok: tipOk }">{{ tip }}</span>
      <span v-else-if="error" class="pj-tip">{{ error }}</span>

      <div class="pj-side-scroll">
        <!-- 已登记工作区（记忆对话树：展开看项目记忆 / 蒸馏档案 / 开发对话） -->
        <div v-if="workspaces.length" class="pj-side-list">
          <div v-for="w in workspaces" :key="w.id" class="pj-side-node">
            <button
              class="pj-side-item"
              :class="{ active: w.id === selectedId, missing: !w.localDirs.length }"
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
                <span v-if="w.openTickets">工单 {{ w.openTickets }}</span>
                <span v-if="!w.localDirs.length" class="pj-warn">本机无目录</span>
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
              <button
                v-for="wi in workItems.slice(0, 3)"
                :key="'work-' + wi.id"
                class="pj-tree-leaf"
                :title="wi.title"
                @click="openWorkItem(wi)"
              >
                <AppIcon name="list-checks" :size="12" /><span class="nm">{{ wi.title }}</span>
              </button>
              <button class="pj-tree-leaf new" type="button" @click="openNewWorkItem(w)">
                <AppIcon name="plus" :size="12" /><span class="nm">新建工作项</span>
              </button>
              <div v-if="!workItems.length" class="pj-tree-empty">还没有工作项，点上面新建</div>
              <div class="pj-tree-label">
                <AppIcon name="terminal" :size="12" /><span>开发对话</span><i>{{ runsOf(w).length }}</i>
              </div>
              <button
                class="pj-tree-leaf new"
                :class="{ cur: activeNewDev && w.id === selectedId }"
                :disabled="!w.localDirs.length"
                :title="w.localDirs.length ? '新建一条开发对话任务' : '这台电脑上没有该工作区的目录'"
                @click="openNewDev(w)"
              >
                <AppIcon name="plus" :size="12" /><span class="nm">新建开发对话</span>
              </button>
              <button
                v-for="r in runsOf(w)"
                :key="r.id"
                class="pj-tree-leaf run"
                :class="{ cur: activeRunId === r.id }"
                :title="r.title"
                @click="openRun(w, r)"
              >
                <i class="pj-dot" :class="{ run: isRunLive(r) }"></i>
                <span class="nm">{{ r.title || '工作区派发任务' }}</span>
              </button>
              <div v-if="!runsOf(w).length" class="pj-tree-empty">还没有开发对话，点上面「新建开发对话」开一个</div>
              <button class="pj-tree-more" type="button" @click="select(w.id)">打开工作区时间线 ›</button>
            </div>
          </div>
        </div>
        <div v-else-if="loaded && !error" class="pj-side-empty">
          <p>还没有登记工作区</p>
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
      <ProjectDetailView
        v-if="selectedId"
        :key="selectedId"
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
import { shortPath, fmtRel } from '@/utils/workspace';
import { isLiveAgentStatus, useAgentRunsStore } from '@/stores/agent-runs';
import type { AgentRunSession } from '@/stores/agent-runs';
import '@/styles/project.css';

const API = window.electronAPI;
const router = useRouter();
const route = useRoute();
const agentRuns = useAgentRunsStore();

const workspaces = ref<WorkspaceOverview[]>([]);
const candidates = ref<WorkspaceCandidate[]>([]);
const workItems = ref<WorkItem[]>([]);
const loaded = ref(false);
const error = ref('');
const tip = ref('');
const tipOk = ref(false);
const selectedId = ref(Number(route.query.id) || 0);
const activeRunId = computed(() => String(route.query.run || ''));
const activeNewDev = computed(() => String(route.query.new || '') === 'dev' && !activeRunId.value);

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
function isRunLive(r: AgentRunSession): boolean {
  return isLiveAgentStatus(r.status) || agentRuns.hasPendingAction(r.id);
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
    selectedId.value = wid;
    return;
  }
  const fromQuery = Number(route.query.id) || 0;
  if (!selectedId.value && fromQuery) selectedId.value = fromQuery;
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
/** 在 Coding 工作区页右侧打开一条开发对话（不跳独立页面） */
function openRun(w: WorkspaceOverview, r: AgentRunSession) {
  selectedId.value = w.id;
  agentRuns.openSession(r.id, undefined, { navigate: false });
  void router.push({ path: '/project', query: { id: String(w.id), run: r.id } });
}
/** 在 Coding 工作区页右侧打开「新建开发对话」输入区 */
function openNewDev(w: WorkspaceOverview) {
  selectedId.value = w.id;
  void router.push({ path: '/project', query: { id: String(w.id), new: 'dev' } });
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

async function load(syncSelection = true) {
  try {
    const [w, c] = await Promise.all([API.project.workspaces(), API.project.candidates()]);
    workspaces.value = w?.workspaces || [];
    candidates.value = c?.candidates || [];
    error.value = w?.error || c?.error || '';
    if (syncSelection) {
      if (activeRunId.value) {
        const ridWid = workspaceIdOfRun(activeRunId.value);
        if (ridWid && workspaces.value.some((x) => x.id === ridWid)) {
          selectedId.value = ridWid;
          loaded.value = true;
          return;
        }
      }
      const fromQuery = Number(route.query.id) || 0;
      const preferred = selectedId.value || fromQuery;
      const exists = workspaces.value.some(x => x.id === preferred);
      if (exists) selectedId.value = preferred;
      else selectedId.value = workspaces.value[0]?.id || 0;
    }
  } catch (e: any) {
    workspaces.value = [];
    candidates.value = [];
    error.value = '读取失败：' + (e?.message || e);
  } finally {
    loaded.value = true;
    void loadWorkItems();
  }
}

async function loadWorkItems() {
  if (!selectedId.value) { workItems.value = []; return; }
  try {
    const rows = await API.work.list({ workspaceId: selectedId.value });
    workItems.value = Array.isArray(rows) ? rows : [];
  } catch { workItems.value = []; }
}
function openWorkItem(wi: WorkItem) {
  router.push('/work/' + wi.id);
}
function openNewWorkItem(w: WorkspaceOverview) {
  router.push({ path: '/work', query: { new: '1', workspaceId: String(w.id) } });
}

function select(id: number) {
  if (selectedId.value === id && !activeRunId.value && !activeNewDev.value) return;
  selectedId.value = id;
  router.replace({ path: '/project', query: { id: String(id) } }).catch(() => {});
}
watch(selectedId, () => { void loadWorkItems(); });

// 侧栏计数实时刷新：飞书 / 桌面新开或完成对话时自动更新
let listRefreshTimer: number | undefined;
function scheduleReload() {
  if (listRefreshTimer) return;
  listRefreshTimer = window.setTimeout(() => { listRefreshTimer = undefined; load(false); }, 500);
}
const offEvents: Array<() => void> = [];

function onUnregistered() {
  selectedId.value = 0;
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
