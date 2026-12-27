<!--
  ProjectDetailView —— 「Coding 工作区」一级模块 · 详情页（一个工作区一页）
  主体是这个工作区的真实对话时间线：雷达采集的各个 AI 编码工具在工作区代码目录（含子目录）里的会话，
  按最近活动倒序；点一条进入会话详情页看原始记录。这是工作区的原始过程，不是知识库里的 AI 摘要。
  顶部的概要条通往知识库里已经提炼好的东西（项目记忆 / 蒸馏档案）和工单——
  工作区产生对话，对话提炼成知识，知识在下次对话时再带回来。
  「工作区问答」（只读查历史、理线索）内嵌在工作区页里，与开发对话同处一个详情面板。
-->
<template>
  <div v-if="w" class="page pj-view pj-detail" :class="{ 'pj-embedded': embedded }">
    <!-- 项目开发对话（受管 Claude Code / DSH 会话）：在项目页右侧详情区直接展示，不跳独立页面 -->
    <AgentRunPanel
      v-if="activeRunId"
      :key="activeRunId"
      :session-id="activeRunId"
      @close="closeRun"
      @new="openNewDev"
    />
    <!-- 新建开发对话：项目固定当前工作区，写任务（可粘贴截图）后启动 Claude Code 并进入右侧开发对话 -->
    <NewDevTask
      v-else-if="newDevMode && w"
      :workspace-id="w.id"
      :workspace-name="w.name"
      :cwd="w.localDirs[0] || w.dirs[0] || ''"
      :can-start="canChat"
      @cancel="closeNewDev"
      @started="onDevStarted"
    />
    <!-- 项目对话：内嵌在本项目页里展示与续聊，不跳转到知识库 / 通用对话页 -->
    <ProjectChatPanel
      v-else-if="activeChat"
      :key="activeChat.mode + ':' + activeChat.tool + ':' + activeChat.sessionId"
      :mode="activeChat.mode"
      :session-id="activeChat.sessionId"
      :tool="activeChat.tool"
      :project-id="w.id"
      :project-dir="w.localDirs[0] || ''"
      :title="activeChat.title"
      :source="activeChat.source"
      :initial-prompt="pendingPrompt"
      @close="closeChat"
      @changed="onChatChanged"
      @open-ref="openRef"
    />
    <template v-else>
    <div class="pj-detail-scroll">
    <div class="pj-head">
      <div class="pj-head-left">
        <button v-if="!embedded" class="btn btn-secondary btn-sm" title="返回工作区列表" @click="router.push('/project')">
          <AppIcon name="chevron-right" :size="13" style="transform: rotate(180deg);" />
        </button>
        <div>
          <h2 class="pj-title">
            {{ w.name }}
            <span v-for="a in w.aliases" :key="a" class="pj-alias">{{ a }}</span>
          </h2>
          <div class="pj-sub pj-dirs">
            <span v-for="d in w.dirs" :key="d" class="pj-dir" :title="d">
              <AppIcon :name="w.localDirs.includes(d) ? 'folder' : 'circle-alert'" :size="12" />
              <span>{{ shortPath(d) }}</span>
              <span v-if="!w.localDirs.includes(d)" class="pj-warn">本机没有</span>
            </span>
          </div>
          <div v-if="w.description" class="pj-sub">{{ w.description }}</div>
        </div>
      </div>
      <div class="pj-actions">
        <button class="btn btn-primary btn-sm" :disabled="!canChat" :title="canChat ? '新建一条开发对话，把任务直接派给 Claude Code 在工作区代码目录里开工' : '这台电脑上没有该工作区的目录'" @click="openNewDev">
          <AppIcon name="terminal" :size="13" />直接开发
        </button>
        <button class="btn btn-secondary btn-sm" @click="dialogVisible = true"><AppIcon name="pencil" :size="13" />编辑</button>
        <button class="btn btn-secondary btn-sm" :disabled="busy" @click="unregister">解除登记</button>
      </div>
    </div>

    <!-- 概要条：这个项目有多少真实对话，以及知识库里已经提炼好的东西 -->
    <div class="pj-kv">
      <span>真实对话 <b>{{ w.sessionsAll }}</b></span>
      <span v-if="w.running || dispatchLiveCount"><i class="pj-dot run"></i>进行中 <b>{{ Math.max(w.running, dispatchLiveCount) }}</b></span>
      <span v-if="w.memory" class="pj-link" title="在笔记中打开" @click="openNote(w.memory.rel)">
        项目记忆 <b>{{ w.memory.entries }}</b> 条 ›
      </span>
      <span v-if="w.archive" class="pj-link" title="在笔记中打开" @click="openNote(w.archive.rel)">
        蒸馏档案 <b>{{ w.archive.rounds }}</b> 轮 ›
      </span>
      <span class="pj-link" title="前往工单与审批页" @click="router.push('/items')">
        工单<template v-if="w.openTickets"> · 未完结 <b>{{ w.openTickets }}</b></template> ›
      </span>
      <span v-if="!w.memory && !w.archive && !w.tickets.length" class="pj-dim">知识库里还没有这个工作区的记忆、档案或工单</span>
    </div>

    <!-- 三个分区：派发任务 / 项目对话 / 其他智能体采集 —— 各看各的，不混在一条列表里 -->
    <div class="pj-tabs" role="tablist">
      <button class="pj-tab" :class="{ on: tab === 'dispatch' }" role="tab" @click="setTab('dispatch')">
        <AppIcon name="rocket" :size="14" />
        <span>派发任务</span>
        <i>{{ dispatchCount }}</i>
        <em v-if="dispatchLiveCount" class="pj-tab-live">{{ dispatchLiveCount }} 运行中</em>
      </button>
      <button class="pj-tab" :class="{ on: tab === 'chat' }" role="tab" @click="setTab('chat')">
        <AppIcon name="message-square" :size="14" />
        <span>工作区问答</span>
        <i>{{ chatCount }}</i>
      </button>
      <button class="pj-tab" :class="{ on: tab === 'radar' }" role="tab" @click="setTab('radar')">
        <AppIcon name="radar" :size="14" />
        <span>其他智能体采集</span>
        <i>{{ radarCount }}</i>
      </button>
    </div>

    <!-- 派发任务：派给 Claude Code / DSH 去干的任务（受管会话点开在项目页右侧打开开发对话，原生界面运行的点开采集记录） -->
    <div v-if="tab === 'dispatch'" class="pj-pane">
      <div class="pj-pane-hint">
        从工作区问答派发给 Claude Code / DSH 的任务。受管任务点开在右侧「开发对话」看实时过程、工具调用与审批（支持粘贴截图与复制图片）；在原生界面 / 终端里运行的任务点开看采集到的记录。
      </div>
      <div v-if="dispatchItems.length" class="pj-tasks">
        <template v-for="it in dispatchItems" :key="it.key">
          <div v-if="it.run" class="pj-task managed" :class="{ live: it.live }" @click="agentRuns.openSession(it.run.id)">
            <span class="pj-task-state" :class="runStateKey(it.run)">{{ runLabel(it.run) }}</span>
            <span class="pj-task-agent">{{ it.run.agent === 'dsh' ? 'DSH' : 'Claude Code' }}</span>
            <div class="pj-task-main">
              <div class="pj-task-title" :title="it.run.title">{{ it.run.title || '工作区派发任务' }}</div>
              <div class="pj-task-sub">
                <span>受管会话 · {{ fmtRunTime(it.run.createdAt) }}</span>
                <span v-if="it.run.lastError" class="pj-task-err">错误：{{ it.run.lastError }}</span>
                <span v-else-if="it.run.resumable === false" class="pj-dim">应用重启前的历史记录，可回看</span>
                <span v-else class="pj-dim">可打开开发对话看过程 / 审批 / 追问</span>
              </div>
            </div>
            <span class="pj-task-go">打开开发对话 ›</span>
          </div>
          <div v-else-if="it.row" class="pj-task" :class="{ live: it.live }" @click="openSession(it.row)">
            <span class="pj-task-state" :class="it.live ? 'run' : 'ok'">{{ it.live ? '进行中' : '已记录' }}</span>
            <span class="pj-task-agent">{{ toolLabel(it.row.tool) }}</span>
            <div class="pj-task-main">
              <div class="pj-task-title" :title="it.row.title || it.row.firstUser">{{ dispatchTitle(it.row) }}</div>
              <div class="pj-task-sub" :title="rowSub(it.row)">{{ rowSub(it.row) }}</div>
            </div>
            <span class="pj-task-meta">{{ fmtTime(it.row.sourceUpdatedAt) }} · {{ it.row.messageCount }} 消息</span>
          </div>
        </template>
      </div>
      <div v-else-if="!loading" class="pj-empty small">
        <p class="pj-dim">还没有派发给智能体的任务。在「工作区问答」里得到回答后，点回答下方的「派发给其他智能体」即可派活。</p>
      </div>
      <button v-if="rows.length < (w.sessions || 0)" class="pj-more" :disabled="loading" @click="loadMore">
        {{ loading ? '加载中…' : `加载更多（还有 ${w.sessions - rows.length} 个）` }}
      </button>
    </div>

    <!-- 项目对话：应用内 / 飞书的项目对话，点开可继续聊 -->
    <div v-else-if="tab === 'chat'" class="pj-pane">
      <div class="pj-pane-hint">应用内 / 飞书的工作区问答（只读查历史、理线索，不改代码）。点开可继续对话；底部输入框可发起新的工作区问答。</div>
      <div v-if="rows.length" class="pj-chats">
        <div v-for="s in rows" :key="s.tool + '/' + s.sessionId" class="pj-chat-item" @click="openSession(s)">
          <span class="pj-chat-ic"><AppIcon name="message-square" :size="14" /></span>
          <div class="pj-chat-item-main">
            <div class="pj-chat-item-title" :title="s.title || s.firstUser">{{ s.title || s.firstUser || '工作区问答' }}</div>
            <div class="pj-chat-item-sub" :title="rowSub(s)">{{ rowSub(s) }}</div>
          </div>
          <span class="pj-row-badges">
            <span v-if="activeSessions[s.sessionId]" class="pj-tag run">进行中</span>
            <span v-if="s.origin === 'feishu'" class="pj-tag" title="从飞书派活到本工作区的工作区问答">飞书</span>
            <span class="pj-chat-item-time">{{ fmtTime(s.sourceUpdatedAt) }}</span>
            <span class="pj-count">{{ s.messageCount }} 消息</span>
          </span>
        </div>
      </div>
      <div v-else-if="!loading" class="pj-empty small">
        <p class="pj-dim">还没有工作区问答，在底部输入框提问开始第一次工作区问答。</p>
      </div>
      <button v-if="rows.length < (w.sessions || 0)" class="pj-more" :disabled="loading" @click="loadMore">
        {{ loading ? '加载中…' : `加载更多（还有 ${w.sessions - rows.length} 个）` }}
      </button>
    </div>

    <!-- 其他智能体采集：雷达从本机各 AI 编码工具采集的真实会话（只读） -->
    <div v-else class="pj-pane">
      <div class="pj-pane-hint">雷达从本机其他 AI 编码工具（Claude Code / DSH / Codex / OpenCode / Pi 等）采集的真实会话，只读查看。</div>
      <div v-if="(w.tools?.length || 0) > 0 || radarCount > 0" class="pj-chips">
        <button class="pj-chip" :class="{ on: !tool }" @click="setTool('')">全部<i>{{ radarCount }}</i></button>
        <button
          v-for="t in w.tools"
          :key="t.tool"
          class="pj-chip"
          :class="{ on: tool === t.tool }"
          @click="setTool(t.tool)"
        >{{ toolLabel(t.tool) }}<i>{{ t.count }}</i></button>
      </div>
      <div class="pj-tl">
        <div v-for="s in rows" :key="s.tool + '/' + s.sessionId" class="pj-row" @click="openSession(s)">
          <span class="pj-time">{{ fmtTime(s.sourceUpdatedAt) }}</span>
          <span class="pj-tool"><i class="pj-dot" :class="{ run: s.state === 'running' || activeSessions[s.sessionId] }"></i>{{ toolLabel(s.tool) }}</span>
          <span class="pj-row-title" :title="s.title || s.firstUser">{{ s.title || s.firstUser || '（无标题）' }}</span>
          <span class="pj-row-sub" :title="rowSub(s)">{{ rowSub(s) }}</span>
          <span class="pj-row-badges">
            <span v-if="s.state === 'running' || activeSessions[s.sessionId]" class="pj-tag run">进行中</span>
            <span v-else-if="s.frozen" class="pj-tag">冻结</span>
            <span v-if="s.category" class="pj-tag">{{ s.category }}</span>
            <span v-if="(s.valueScore || 0) >= 3" class="pj-tag star" title="高价值会话">★</span>
            <span v-if="s.origin === 'file'" class="pj-tag" title="来自笔记库里同步过来的会话摘要（另一台设备上的对话）">他机</span>
            <span class="pj-count">{{ s.messageCount }} 消息</span>
          </span>
        </div>
        <div v-if="!rows.length && !loading" class="pj-empty small">
          <p class="pj-dim">{{ tool ? '这个工具下还没有采集到对话' : '雷达里还没有这个工作区其他智能体的对话' }}</p>
        </div>
        <button v-if="rows.length < (w.sessions || 0)" class="pj-more" :disabled="loading" @click="loadMore">
          {{ loading ? '加载中…' : `加载更多（还有 ${w.sessions - rows.length} 个）` }}
        </button>
      </div>
    </div>

    </div>

    <!-- 随时对话：输入框固定在右侧底部，切换/浏览时间线时始终可用 -->
    <div class="pj-chat-dock">
      <div class="pj-chat">
        <div class="pj-chat-head">
          <AppIcon name="message-square" :size="13" />
          <b>工作区问答</b>
          <span v-if="w.localDirs.length" class="pj-dim pj-chat-dir" :title="w.localDirs[0]">
            工作目录：<code>{{ w.localDirs[0] }}</code> · 只读查历史、理线索，不改代码；动手改代码可把回答「派发给其他智能体」
          </span>
          <span v-else class="pj-warn">这台电脑上没有该工作区的目录，无法发起工作区问答</span>
        </div>
        <div class="pj-chat-bar">
          <textarea
            v-model="chatInput"
            class="pj-chat-input"
            rows="2"
            :disabled="!canChat"
            :placeholder="canChat ? '查什么工作区历史 / 要梳理什么问题？Enter 开始问答…' : '无法发起工作区问答'"
            @keydown.enter.exact.prevent="startProjectChat"
          ></textarea>
          <button
            class="btn btn-primary btn-sm pj-chat-send"
            :disabled="!canChat || !chatInput.trim() || chatSending"
            @click="startProjectChat"
          >{{ chatSending ? '创建中…' : '开始问答' }}</button>
        </div>
      </div>
    </div>

    </template>

    <WorkspaceDialog :visible="dialogVisible" :workspace="w" @close="dialogVisible = false" @saved="onSaved" />
  </div>

  <div v-else-if="error" class="page pj-view">
    <div class="pj-empty">
      <AppIcon name="circle-alert" :size="28" />
      <p>{{ error }}</p>
      <button class="btn btn-secondary btn-sm" @click="router.push('/project')">返回工作区列表</button>
    </div>
  </div>

  <div v-else class="page pj-view">
    <div class="pj-empty"><AppIcon name="loader" :size="20" />加载中…</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import WorkspaceDialog from '@/components/WorkspaceDialog.vue';
import ProjectChatPanel from '@/components/ProjectChatPanel.vue';
import AgentRunPanel from '@/components/AgentRunPanel.vue';
import NewDevTask from '@/components/NewDevTask.vue';
import { toolLabel, shortPath, fmtTime, firstLine } from '@/utils/workspace';
import { isLiveAgentStatus, useAgentRunsStore } from '@/stores/agent-runs';
import type { AgentRunSession } from '@/stores/agent-runs';
import '@/styles/project.css';

const props = defineProps<{ workspaceId?: number; embedded?: boolean }>();
const emit = defineEmits<{ (e: 'changed'): void; (e: 'unregistered'): void }>();

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();

const PAGE = 30;
const w = ref<WorkspaceDetail | null>(null);
const rows = ref<WorkspaceSession[]>([]);
type ProjectTab = 'dispatch' | 'chat' | 'radar';
/** 当前分区：派发任务 / 工作区问答 / 其他智能体采集 */
const tab = ref<ProjectTab>('dispatch');
const tool = ref('');
const loading = ref(false);
const error = ref('');
const busy = ref(false);
const dialogVisible = ref(false);
const wsId = computed(() => Number(props.workspaceId ?? route.params.id) || 0);
/** 当前在 Coding 工作区页里查看的受管开发会话（?run=<sessionId>） */
const activeRunId = computed(() => String(route.query.run || ''));
/** 正在新建开发对话（?new=dev） */
const newDevMode = computed(() => String(route.query.new || '') === 'dev' && !activeRunId.value);
function closeRun() {
  void router.replace({ path: '/project', query: { id: String(wsId.value) } });
}
function openNewDev() {
  void router.push({ path: '/project', query: { id: String(wsId.value), new: 'dev' } });
}
function closeNewDev() {
  void router.replace({ path: '/project', query: { id: String(wsId.value) } });
}
function onDevStarted(payload: { sessionId: string; session?: any }) {
  agentRuns.openSession(payload.sessionId, payload.session, { navigate: false });
  void router.replace({ path: '/project', query: { id: String(wsId.value), run: payload.sessionId } });
}
/** 首次进入工作区时若「派发任务」为空，自动切到有内容的分区（每换一个工作区重置） */
const autoPick = ref(true);

/** 取一页对话；offset > 0 为续拉。请求期间切了工作区（wsId 变了）就丢弃这次结果 */
async function fetchPage(offset: number) {
  const id = wsId.value;
  loading.value = true;
  try {
    const res = await API.project.workspaceDetail(id, {
      tool: tab.value === 'radar' && tool.value ? tool.value : undefined,
      scope: tab.value,
      limit: PAGE,
      offset,
    });
    if (id !== wsId.value) return;
    if (!res?.ok || !res.detail) {
      error.value = res?.error || '读取失败';
      w.value = null;
      return;
    }
    error.value = '';
    w.value = res.detail;
    rows.value = offset ? [...rows.value, ...res.detail.sessionsRows] : res.detail.sessionsRows;
    if (!offset && autoPick.value) {
      autoPick.value = false;
      const sc = res.detail.scopes;
      if (tab.value === 'dispatch' && sc && sc.dispatch === 0 && projectRuns.value.length === 0) {
        if (sc.chat > 0) {
          tab.value = 'chat';
          window.setTimeout(() => fetchPage(0), 0);
        } else if (sc.radar > 0) {
          tab.value = 'radar';
          window.setTimeout(() => fetchPage(0), 0);
        }
      }
    }
  } catch (e: any) {
    if (id !== wsId.value) return;
    error.value = '读取失败：' + (e?.message || e);
    w.value = null;
  } finally {
    loading.value = false;
  }
}

function setTab(t: ProjectTab) {
  if (tab.value === t) return;
  tab.value = t;
  tool.value = '';
  rows.value = [];
  fetchPage(0);
}

function setTool(t: string) {
  if (tool.value === t) return;
  tool.value = t;
  fetchPage(0);
}

function loadMore() {
  if (w.value) fetchPage(w.value.loaded);
}

// ========== 工作区内嵌问答：工作区问答留在 Coding 工作区页里显示 / 续聊，不进知识库问答 ==========
const activeChat = ref<{ mode: 'app' | 'radar'; sessionId: string; tool?: string; title: string; source?: string } | null>(null);
const pendingPrompt = ref('');
/** 在同一个面板里点开「历史记录」引用时，记住来路：返回键先退回上一条对话，退完再回时间线 */
const chatStack = ref<Array<{ mode: 'app' | 'radar'; sessionId: string; tool?: string; title: string; source?: string }>>([]);

function openSession(s: WorkspaceSession) {
  pendingPrompt.value = '';
  chatStack.value = [];
  // 所有工作区问答都在 Coding 工作区页同一个详情面板里打开：
  // 应用内 / 飞书产生的可继续聊；其他智能体采集的只读展示，不能继续对话
  if (s.tool === 'qihang') {
    activeChat.value = {
      mode: 'app',
      sessionId: s.sessionId,
      title: s.title || s.firstUser || '工作区问答',
      source: s.origin === 'feishu' ? 'feishu' : 'ui',
    };
    return;
  }
  activeChat.value = {
    mode: 'radar',
    tool: s.tool,
    sessionId: s.sessionId,
    title: s.title || s.firstUser || '会话记录',
    source: s.tool,
  };
}

/** 点击 AI 回答里的参考记录：在同一个面板里打开那条历史对话（应用内 / 飞书可继续聊，雷达采集只读） */
function openRef(ref: any) {
  if (!activeChat.value || !ref || !ref.sessionId) return;
  if (ref.mode === 'app') {
    if (ref.sessionId === activeChat.value.sessionId) return;
    chatStack.value.push(activeChat.value);
    pendingPrompt.value = '';
    activeChat.value = {
      mode: 'app',
      sessionId: ref.sessionId,
      title: ref.title || '工作区问答',
      source: ref.source === 'feishu' ? 'feishu' : 'ui',
    };
    return;
  }
  if (ref.mode === 'radar' && ref.tool) {
    if (activeChat.value.mode === 'radar' && activeChat.value.sessionId === ref.sessionId && activeChat.value.tool === ref.tool) return;
    chatStack.value.push(activeChat.value);
    pendingPrompt.value = '';
    activeChat.value = {
      mode: 'radar',
      tool: ref.tool,
      sessionId: ref.sessionId,
      title: ref.title || '会话记录',
      source: ref.tool,
    };
  }
}

function closeChat() {
  if (chatStack.value.length) {
    activeChat.value = chatStack.value.pop() || null;
    pendingPrompt.value = '';
    fetchPage(0);
    emit('changed');
    return;
  }
  activeChat.value = null;
  pendingPrompt.value = '';
  fetchPage(0);
  emit('changed');
}

function onChatChanged() {
  // 对话完成 / 沉淀到项目记忆后，顺手刷新工作区概要（记忆条数、时间线副标题）
  fetchPage(0);
  emit('changed');
}

// ========== 工作区问答：新建会话并把首条消息交接给对话页发送（与新建对话页同一套交接） ==========
// ========== 实时刷新：飞书 / 桌面发起或完成工作区问答时，时间线自动更新 ==========
const activeSessions = ref<Record<string, boolean>>({});
let refreshTimer: number | undefined;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = window.setTimeout(() => { refreshTimer = undefined; fetchPage(0); }, 400);
}
function markActive(sessionId: string, on: boolean) {
  if (!sessionId) return;
  const next = { ...activeSessions.value };
  if (on) next[sessionId] = true; else delete next[sessionId];
  activeSessions.value = next;
}
function rowSub(s: WorkspaceSession): string {
  if (s.tool === 'qihang' && !s.summary) return activeSessions.value[s.sessionId] ? 'AI 正在处理…' : '等待 AI 回复…';
  return firstLine(s.summary || s.firstUser);
}
const offEvents: Array<() => void> = [];

const agentRuns = useAgentRunsStore();
function normPath(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
/** 这个工作区登记的目录（本机 + 仅档案）：派发出去的会话 cwd 落在目录内即归本工作区 */
const projectDirs = computed(() => {
  const wv = w.value as any;
  const dirs = [...(wv?.localDirs || []), ...(wv?.dirs || [])];
  return [...new Set(dirs.map(normPath).filter(Boolean))];
});
const projectRuns = computed(() => {
  const dirs = projectDirs.value;
  if (!dirs.length) return [];
  return agentRuns.list.filter((r) => {
    const cwd = normPath(r.cwd);
    return !!cwd && dirs.some((d) => cwd === d || cwd.startsWith(d + '/'));
  });
});
function isRunLive(r: AgentRunSession): boolean {
  return isLiveAgentStatus(r.status) || (agentRuns.approvals[r.id]?.length || 0) > 0;
}
function runLabel(r: AgentRunSession): string {
  if ((agentRuns.approvals[r.id]?.length || 0) > 0 && isLiveAgentStatus(r.status)) return '等待审批';
  return ({ starting: '启动中', running: '执行中', idle: '已完成', failed: '失败', aborted: '已中止' } as Record<string, string>)[r.status] || r.status;
}

function runStateKey(r: AgentRunSession): string {
  if ((agentRuns.approvals[r.id]?.length || 0) > 0 && isLiveAgentStatus(r.status)) return 'wait';
  return ({ starting: 'run', running: 'run', idle: 'ok', failed: 'err', aborted: 'warn' } as Record<string, string>)[r.status] || 'run';
}

function fmtRunTime(iso?: string): string {
  const ms = Date.parse(String(iso || ''));
  return Number.isFinite(ms) ? fmtTime(ms) : '';
}

/** 派发任务的展示标题：去掉「请先完整阅读文件 …task-N.md」这类指令壳，只留可读的任务名 */
function dispatchTitle(s: WorkspaceSession): string {
  const raw = String(s.title || s.firstUser || '');
  const m = raw.match(/dispatch[\\/](task-\d+)\.md/i);
  if (m && /(?:请先完整阅读文件|完整阅读文件)/.test(raw)) return `派发任务 · ${m[1]}`;
  const cleaned = raw.replace(/^#+\s*/, '').trim();
  return cleaned || '派发任务';
}

interface DispatchItem {
  key: string;
  live: boolean;
  time: number;
  run?: AgentRunSession;
  row?: WorkspaceSession;
}

/** 「派发任务」分区：本机受管会话（可开开发对话）+ 雷达采集到的派发任务（原生界面 / 终端运行） */
const dispatchItems = computed<DispatchItem[]>(() => {
  const items: DispatchItem[] = [];
  for (const r of projectRuns.value) {
    const t = Date.parse(String(r.createdAt || ''));
    items.push({ key: 'run:' + r.id, live: isRunLive(r), time: Number.isFinite(t) ? t : 0, run: r });
  }
  for (const s of rows.value) {
    if (s.tool === 'qihang') continue;
    items.push({
      key: 'row:' + s.tool + '/' + s.sessionId,
      live: s.state === 'running' || !!activeSessions.value[s.sessionId],
      time: Number(s.sourceUpdatedAt) || 0,
      row: s,
    });
  }
  return items.sort((a, b) => Number(b.live) - Number(a.live) || b.time - a.time);
});

const dispatchLiveCount = computed(() => dispatchItems.value.filter((i) => i.live).length);
const dispatchCount = computed(() => {
  const scoped = w.value?.scopes?.dispatch;
  const n = scoped != null ? scoped : 0;
  return Math.max(n, projectRuns.value.length);
});
const chatCount = computed(() => w.value?.scopes?.chat ?? 0);
const radarCount = computed(() => w.value?.scopes?.radar ?? 0);

const chatInput = ref('');
const chatSending = ref(false);
const canChat = computed(() => !!w.value && w.value.localDirs.length > 0);

async function startProjectChat() {
  const text = chatInput.value.trim();
  if (!text || chatSending.value || !w.value || !canChat.value) return;
  const wsId = w.value.id;
  chatSending.value = true;
  const id = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const title = text.length > 30 ? text.slice(0, 30) + '...' : text;
  try {
    // project_id = 工作区 id，mode='project'：主进程按它解析代码目录并走项目提示词
    await API.chat.createSession(id, wsId, title, 'project', 'pi', 'ui');
    chatInput.value = '';
    // 不跳转：直接在本工作区页内嵌面板里打开并发送首条消息
    pendingPrompt.value = text;
    chatStack.value = [];
    activeChat.value = { mode: 'app', sessionId: id, title, source: 'ui' };
  } catch (e: any) {
    alert('创建工作区问答失败: ' + (e?.message || e));
  } finally {
    chatSending.value = false;
  }
}

/** 跳笔记视图打开（与知识库「记忆」页同一个入口） */
function openNote(rel: string) {
  if (w.value?.libId == null) return;
  router.push({ path: '/knowledge/notes', query: { lib: String(w.value.libId), file: rel } });
}

async function unregister() {
  if (!w.value || busy.value) return;
  const name = w.value.name;
  if (!confirm(`解除「${name}」的登记？\n只移除这条登记；雷达里的对话、笔记库里的记忆和工单都不会被删除。`)) return;
  busy.value = true;
  try {
    const res = await API.project.unregisterWorkspace(wsId.value);
    if (res?.ok) {
      if (props.embedded) emit('unregistered');
      else router.push('/project');
    } else alert('❌ 解除登记失败：' + (res?.error || '未知错误'));
  } catch (e: any) {
    alert('❌ 解除登记失败：' + (e?.message || e));
  } finally {
    busy.value = false;
  }
}

async function onSaved() {
  dialogVisible.value = false;
  await fetchPage(0);
  emit('changed');
}

onMounted(() => {
  fetchPage(0);
  for (const ch of ['feishu:message', 'chat:created', 'chat:remote', 'chat:status', 'chat:done', 'chat:error']) {
    offEvents.push(API.on(ch, (ev: any) => {
      const sid = String(ev?.sessionId || '');
      if (sid && ch === 'chat:status') markActive(sid, true);
      if (sid && (ch === 'chat:done' || ch === 'chat:error')) markActive(sid, false);
      scheduleRefresh();
    }));
  }
});
onUnmounted(() => {
  offEvents.forEach(fn => fn());
  if (refreshTimer) clearTimeout(refreshTimer);
});
watch(wsId, () => {
  tool.value = '';
  tab.value = 'dispatch';
  autoPick.value = true;
  rows.value = [];
  w.value = null;
  error.value = '';
  activeSessions.value = {};
  activeChat.value = null;
  pendingPrompt.value = '';
  chatStack.value = [];
  fetchPage(0);
});
</script>
