<!--
  ProjectDetailView —— 「工作区」一级模块 · 详情页（一个工作区一页）
  主体是这个工作区的真实对话时间线：雷达采集的各个 AI 编码工具在工作区代码目录（含子目录）里的会话，
  按最近活动倒序；点一条进入会话详情页看原始记录。这是工作区的原始过程，不是档案里的 AI 摘要。
  顶部的概要条通往档案里已经提炼好的东西（项目记忆 / 蒸馏档案）和资料——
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
      :work-item-id="Number(route.query.workItem) || null"
      @close="closeRun"
    />
    <!-- 项目对话：内嵌在本项目页里展示与续聊，不跳转到通用对话页 -->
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
      :initial-model="pendingModel"
      :initial-images="pendingImages"
      :work-item-id="activeChat.workItemId ?? null"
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
        <button class="btn btn-secondary btn-sm" @click="dialogVisible = true"><AppIcon name="pencil" :size="13" />编辑</button>
        <button class="btn btn-secondary btn-sm" :disabled="busy" @click="unregister">解除登记</button>
      </div>
    </div>

    <!-- 概要条：这个项目有多少真实对话，以及知识库里已经提炼好的东西 -->
    <div class="pj-kv">
      <span>真实对话 <b>{{ w.sessionsAll }}</b></span>
      <span v-if="w.running"><i class="pj-dot run"></i>进行中 <b>{{ w.running }}</b></span>
      <span v-if="w.memory" class="pj-link" title="在笔记中打开" @click="openNote(w.memory.rel)">
        项目记忆 <b>{{ w.memory.entries }}</b> 条 ›
      </span>
      <span v-if="w.archive" class="pj-link" title="在笔记中打开" @click="openNote(w.archive.rel)">
        蒸馏档案 <b>{{ w.archive.rounds }}</b> 轮 ›
      </span>
      <span v-if="!w.memory && !w.archive" class="pj-dim">档案里还没有这个工作区的项目记录或蒸馏档案</span>
    </div>

    <!-- 两个分区：工作区问答 / 其他智能体采集 —— 各看各的，不混在一条列表里 -->
    <div class="pj-tabs" role="tablist">
      <button class="pj-tab" :class="{ on: tab === 'work' }" role="tab" @click="setTab('work')">
        <AppIcon name="list-checks" :size="14" />
        <span>工作项</span>
        <i>{{ workItems.length }}</i>
      </button>
      <button class="pj-tab" :class="{ on: tab === 'chat' }" role="tab" @click="setTab('chat')">
        <AppIcon name="message-square" :size="14" />
        <span>AI 对话</span>
        <i>{{ chatCount }}</i>
      </button>
      <button class="pj-tab" :class="{ on: tab === 'radar' }" role="tab" @click="setTab('radar')">
        <AppIcon name="radar" :size="14" />
        <span>其他智能体采集</span>
        <i>{{ radarCount }}</i>
      </button>
    </div>

    <!-- 工作项：这个项目下正在推进的事；工作区只提供代码上下文，推进仍在工作项里 -->
    <div v-if="tab === 'work'" class="pj-pane">
      <div class="pj-pane-hint">
        这个工作区下正在推进的事。工作区只提供代码上下文和开发执行，不替代某件事的推进界面。
        <button class="btn btn-secondary btn-sm" type="button" style="margin-left: 8px" @click="newWorkItem">新建工作项</button>
      </div>
      <div v-if="workItems.length" class="pj-chats">
        <div v-for="wi in workItems" :key="'work-' + wi.id" class="pj-chat-item" @click="router.push('/work/' + wi.id)">
          <span class="pj-chat-ic"><AppIcon name="link" :size="14" /></span>
          <div class="pj-chat-item-main">
            <div class="pj-chat-item-title">{{ wi.title }}</div>
            <div class="pj-chat-item-sub">{{ workStatusLabel(wi.status) }}<template v-if="wi.nextAction"> · 下一步：{{ wi.nextAction }}</template></div>
          </div>
          <span class="pj-row-badges">
            <span class="pj-chat-item-time">{{ wi.updatedAt }}</span>
          </span>
        </div>
      </div>
      <div v-else-if="!workItemsLoading" class="pj-empty small">
        <p class="pj-dim">这个工作区还没有工作项。可以从笔记或这里新建一件事。</p>
      </div>
    </div>

    <!-- 统一 AI 对话：MengTide 原生对话 + Claude Code 对话（出计划 / 任务）合并展示，带智能体标识 -->
    <div v-else-if="tab === 'chat'" class="pj-pane">
      <div class="pj-pane-hint">统一 AI 对话：MengTide 原生对话与 Claude Code 对话（出计划 / 任务）合在一起，点开都能继续追问；底部输入框可选择 MengTide（选模型）或 Claude Code（默认配置）发起新对话。</div>
      <div v-if="chatListItems.length" class="pj-chats">
        <div v-for="it in chatListItems" :key="it.key" class="pj-chat-item" @click="openChatItem(it)">
          <span class="pj-chat-ic">
            <AppIcon :name="it.kind === 'run' ? 'terminal' : (it.isPlan ? 'workflow' : 'message-square')" :size="14" />
          </span>
          <div class="pj-chat-item-main">
            <div class="pj-chat-item-title" :title="it.title">{{ it.title }}</div>
            <div class="pj-chat-item-sub" :title="it.sub">{{ it.sub }}</div>
          </div>
          <span class="pj-row-badges">
            <span class="pj-tag" :class="{ run: it.agentLabel === 'MengTide' }">{{ it.agentLabel }}</span>
            <span v-if="it.live" class="pj-tag run">进行中</span>
            <span v-if="it.feishu" class="pj-tag" title="从飞书派活到本工作区">飞书</span>
            <span class="pj-chat-item-time">{{ fmtChatTime(it) }}</span>
            <span v-if="it.kind === 'chat'" class="pj-count">{{ it.session?.messageCount }} 消息</span>
          </span>
        </div>
      </div>
      <div v-else-if="!loading" class="pj-empty small">
        <p class="pj-dim">还没有对话，在底部输入框提问开始第一次 AI 对话。</p>
      </div>
      <button v-if="rows.length < (w.scopes?.chat || 0)" class="pj-more" :disabled="loading" @click="loadMore">
        {{ loading ? '加载中…' : `加载更多（还有 ${(w.scopes?.chat || 0) - rows.length} 个）` }}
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

    <!-- 随时对话：输入框固定在右侧底部，支持 MengTide 原生对话（选模型）与 Claude Code 对话（默认配置） -->
    <div class="pj-chat-dock">
      <div class="pj-chat">
        <div class="pj-chat-head">
          <AppIcon name="message-square" :size="13" />
          <b>AI 对话</b>
          <div class="pj-chat-engine">
            <button type="button" class="pj-chat-eng" :class="{ on: chatEngine === 'mengtide' }" :disabled="chatSending" @click="chatEngine = 'mengtide'">MengTide</button>
            <button type="button" class="pj-chat-eng" :class="{ on: chatEngine === 'claude' }" :disabled="chatSending" @click="chatEngine = 'claude'">Claude Code</button>
          </div>
          <span v-if="w.localDirs.length" class="pj-dim pj-chat-dir" :title="w.localDirs[0]">
            <template v-if="chatEngine === 'claude'">工作目录：<code>{{ w.localDirs[0] }}</code> · Claude Code 对话（默认配置）</template>
            <template v-else>工作目录：<code>{{ w.localDirs[0] }}</code> · MengTide 对话（可选模型，可读写代码）</template>
          </span>
          <span v-else-if="w.dirs.length" class="pj-warn">这台电脑上没有该工作区的目录，无法发起对话</span>
          <span v-else class="pj-warn">这个工作区没有配置代码目录，无法发起对话（可编辑工作区补填目录）</span>
        </div>
        <div class="pj-chat-bar">
          <div class="pj-chat-box" :class="{ disabled: !canChat || chatSending }" @dragover.prevent @drop.prevent="onChatDrop">
            <div v-if="chatImages.length" class="pj-pending-images">
              <div v-for="(img, i) in chatImages" :key="i" class="pj-pending-item">
                <img :src="chatImgSrc(img)" class="pj-pending-thumb" />
                <button class="pj-pending-remove" type="button" title="移除图片" :disabled="chatSending" @click="removeChatImage(i)">×</button>
              </div>
              <span class="pj-pending-count">{{ chatImages.length }} 张图片待发送</span>
            </div>
            <textarea
              v-model="chatInput"
              class="pj-chat-input pj-chat-input-inner"
              rows="2"
              :disabled="!canChat || chatSending"
              :placeholder="!canChat ? '无法发起对话' : chatEngine === 'claude' ? '给 Claude Code 发什么任务？可 Ctrl+V 粘贴截图，Enter 开始对话…' : '和 MengTide 聊点什么？可 Ctrl+V 粘贴截图，Enter 开始对话…'"
              @paste="onChatPaste"
              @keydown.enter.exact.prevent="startProjectChat"
            ></textarea>
            <div class="pj-chat-box-foot">
              <ModelPicker
                v-if="chatEngine === 'mengtide'"
                v-model="chatModel"
                :models="chatModels"
                :default-label="chatModelDefaultLabel"
                :loading="chatModelsLoading"
                :disabled="chatSending"
                size="sm"
              />
              <span v-else class="pj-chat-box-tip">Claude Code · 默认配置</span>
              <button
                type="button"
                class="pj-plan-transfer-btn"
                title="添加图片（也可以直接 Ctrl+V 粘贴截图 / 复制的图片）"
                :disabled="!canChat || chatSending"
                @click="pickChatImage"
              >
                <AppIcon name="image" :size="12" /><span>添加图片</span>
              </button>
              <input ref="chatFileInput" type="file" accept="image/*" multiple style="display:none" @change="onChatFilePick" />
              <span class="pj-chat-box-tip">支持 Ctrl+V 粘贴截图或复制图片</span>
              <span class="pj-chat-sp"></span>
              <button
                class="pj-chat-go"
                type="button"
                :disabled="!canChat || (!chatInput.trim() && !chatImages.length) || chatSending"
                :title="chatSending ? '正在创建…' : '开始对话'"
                @click="startProjectChat"
              >
                <AppIcon :name="chatSending ? 'loader' : 'arrow-up'" :size="16" />
              </button>
            </div>
          </div>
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
import ModelPicker from '@/components/ModelPicker.vue';
import AgentRunPanel from '@/components/AgentRunPanel.vue';
import { toolLabel, shortPath, fmtTime, firstLine } from '@/utils/workspace';
import { isLiveAgentStatus, useAgentRunsStore } from '@/stores/agent-runs';
import '@/styles/project.css';

const props = defineProps<{ workspaceId?: number; embedded?: boolean }>();
const emit = defineEmits<{ (e: 'changed'): void; (e: 'unregistered'): void }>();

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();

const PAGE = 30;
const w = ref<WorkspaceDetail | null>(null);
const rows = ref<WorkspaceSession[]>([]);
type ProjectTab = 'work' | 'chat' | 'radar';
/** 当前分区：工作项 / AI 对话 / 其他智能体采集（支持 ?tab=chat 直达） */
const tab = ref<ProjectTab>(String(route.query.tab || '') === 'chat' ? 'chat' : 'work');
const workItems = ref<any[]>([]);
const workItemsLoading = ref(false);
const tool = ref('');
const loading = ref(false);
const error = ref('');
const busy = ref(false);
const dialogVisible = ref(false);
const wsId = computed(() => Number(props.workspaceId ?? route.params.id) || 0);
/** 当前在 工作区页里查看的受管开发会话（?run=<sessionId>） */
const activeRunId = computed(() => String(route.query.run || ''));
function closeRun() {
  void router.replace({ path: '/project', query: { id: String(wsId.value) } });
}
/** 首次进入工作区时若「工作区问答」为空，自动切到有内容的分区（每换一个工作区重置） */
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
      if (tab.value === 'chat' && sc && sc.chat === 0 && sc.radar > 0) {
        tab.value = 'radar';
        window.setTimeout(() => fetchPage(0), 0);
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

function workStatusLabel(s: string): string {
  return ({ active: '推进中', planning: '计划中', review: '待验收', waiting: '等待', paused: '搁置', done: '已完成' } as Record<string, string>)[s] || s || '推进中';
}

async function loadWorkItems() {
  if (!wsId.value) { workItems.value = []; return; }
  workItemsLoading.value = true;
  try {
    const rows = await API.work.list({ workspaceId: wsId.value });
    workItems.value = Array.isArray(rows) ? rows : [];
  } catch {
    workItems.value = [];
  } finally {
    workItemsLoading.value = false;
  }
}

function newWorkItem() {
  void router.push({ path: '/work', query: { new: '1', workspaceId: String(wsId.value) } });
}

function setTab(t: ProjectTab) {
  if (tab.value === t) return;
  tab.value = t;
  tool.value = '';
  rows.value = [];
  if (t === 'work') { void loadWorkItems(); return; }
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

// ========== 工作区内嵌问答：工作区问答留在 工作区页里显示 / 续聊，不进知识库问答 ==========
type ActiveChat = { mode: 'app' | 'radar'; sessionId: string; tool?: string; title: string; source?: string; workItemId?: number };
const activeChat = ref<ActiveChat | null>(null);
const pendingPrompt = ref('');
const pendingModel = ref('');
/** 工作项「出计划」跳转过来的对话（?chat=<sessionId>&workItem=<id>） */
const queryChatId = computed(() => String(route.query.chat || ''));
const queryWorkItemId = computed(() => Number(route.query.workItem) || 0);
/** 当前右侧问答面板是从路由 ?chat= 打开的（路由清掉 chat 时要退出面板） */
const chatFromQuery = ref(false);
/** 在同一个面板里点开「历史记录」引用时，记住来路：返回键先退回上一条对话，退完再回时间线 */
const chatStack = ref<ActiveChat[]>([]);

/**
 * 从工作项「出计划」跳转过来：打开新建的出计划对话，并用 sessionStorage 里的交接数据
 * （首轮提示词 / 模型）由对话面板发送首条消息；消息落库后再打开不会重复发送。
 */
function openFromRouteQuery() {
  const sid = queryChatId.value;
  if (!sid) {
    // 路由上的 chat 被清掉（点「打开工作区时间线」/ 关闭对话）→ 退出问答面板回到时间线
    if (chatFromQuery.value) {
      chatFromQuery.value = false;
      activeChat.value = null;
      pendingPrompt.value = '';
      pendingModel.value = '';
  pendingImages.value = [];
      chatStack.value = [];
      fetchPage(0);
    }
    return;
  }
  if (activeChat.value?.sessionId === sid) return;
  let handoff: any = {};
  try {
    const raw = sessionStorage.getItem('plan_chat_start:' + sid);
    if (raw) {
      handoff = JSON.parse(raw) || {};
      sessionStorage.removeItem('plan_chat_start:' + sid);
    }
  } catch { /* ignore */ }
  const wi = Number(handoff.workItemId || queryWorkItemId.value) || 0;
  chatFromQuery.value = true;
  chatStack.value = [];
  pendingPrompt.value = String(handoff.prompt || '');
  pendingModel.value = String(handoff.modelPattern || '');
  activeChat.value = {
    mode: 'app',
    sessionId: sid,
    title: handoff.title || '对话',
    source: 'ui',
    workItemId: wi || undefined,
  };
  // 从首页「新对话」/ 其它入口直接带 ?chat= 进来的普通会话：解析出会话真实标题与来源
  if (!handoff.title) {
    API.chat.getSessions().then((rows: any[]) => {
      const r = (rows || []).find((x: any) => String(x.session_id) === sid);
      if (!r || activeChat.value?.sessionId !== sid) return;
      activeChat.value = {
        ...activeChat.value,
        title: String(r.title || activeChat.value.title || '对话'),
        source: String(r.source || 'ui'),
      };
    }).catch(() => { /* ignore */ });
  }
}
watch([queryChatId, queryWorkItemId], () => { openFromRouteQuery(); }, { immediate: true });

async function openSession(s: WorkspaceSession) {
  pendingPrompt.value = '';
  pendingModel.value = '';
  pendingImages.value = [];
  chatFromQuery.value = false;
  chatStack.value = [];
  // 所有工作区问答都在 工作区页同一个详情面板里打开：
  // 应用内 / 飞书产生的可继续聊；其他智能体采集的只读展示，不能继续对话
  if (s.tool === 'qihang') {
    const sid = s.sessionId;
    activeChat.value = {
      mode: 'app',
      sessionId: sid,
      title: s.title || s.firstUser || '工作区问答',
      source: s.origin === 'feishu' ? 'feishu' : 'ui',
    };
    // 若是工作项的「出计划」对话：补上 workItemId，恢复计划保存 / 批准执行栏
    try {
      const items = await API.work.byEntity('chat', sid);
      const wi = Array.isArray(items) && items.length ? Number(items[0].id) || 0 : 0;
      if (wi && activeChat.value?.sessionId === sid) activeChat.value = { ...activeChat.value, workItemId: wi };
    } catch { /* ignore */ }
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
    pendingModel.value = '';
  pendingImages.value = [];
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
    pendingModel.value = '';
  pendingImages.value = [];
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
    pendingModel.value = '';
  pendingImages.value = [];
    fetchPage(0);
    emit('changed');
    return;
  }
  activeChat.value = null;
  pendingPrompt.value = '';
  pendingModel.value = '';
  pendingImages.value = [];
  chatFromQuery.value = false;
  if (route.query.chat) {
    void router.replace({ path: '/project', query: { id: String(wsId.value) } });
  }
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
function agentOfRow(s: any): string {
  const a = String(s?.agent || 'pi').toLowerCase();
  return a === 'claude' || a === 'dsh' ? a : 'pi';
}
function agentLabelOf(a: string): string {
  return a === 'claude' ? 'Claude Code' : a === 'dsh' ? 'DSH' : 'MengTide';
}
type ChatListItem = {
  kind: 'chat' | 'run';
  key: string;
  time: number;
  title: string;
  sub: string;
  agentLabel: string;
  isPlan: boolean;
  live: boolean;
  feishu: boolean;
  session?: any;
  run?: any;
};
/**
 * 统一 AI 对话列表：全部读 prj_sessions（MengTide 原生对话 + 受管 Claude Code / DSH 会话同表），
 * 按 active_agent 区分智能体与打开方式（Claude Code / DSH 打开开发对话面板）。
 */
const chatListItems = computed<ChatListItem[]>(() => {
  return rows.value.map((s: any) => {
    const a = agentOfRow(s);
    const managed = a !== 'pi';
    const liveRun = managed ? agentRuns.sessions[s.sessionId] : null;
    const live = managed
      ? (isLiveAgentStatus(liveRun?.status) || agentRuns.hasPendingAction(s.sessionId))
      : !!activeSessions.value[s.sessionId];
    const runSub = managed
      ? (liveRun?.lastError || (live ? 'AI 正在处理…' : liveRun?.status === 'failed' ? '失败' : liveRun?.status === 'aborted' ? '已中止' : liveRun?.status === 'idle' ? '已完成' : rowSub(s)))
      : rowSub(s);
    return {
      kind: managed ? 'run' as const : 'chat' as const,
      key: (managed ? 'run-' : 'chat-') + s.sessionId,
      time: Number(s.sourceUpdatedAt) || 0,
      title: String(s.title || s.firstUser || 'AI 对话'),
      sub: runSub,
      agentLabel: agentLabelOf(a),
      isPlan: String(s.title || '').startsWith('出计划 ·'),
      live,
      feishu: !managed && s.origin === 'feishu',
      session: s,
      run: managed ? { id: String(s.sessionId || ''), title: String(s.title || ''), agent: a } : undefined,
    } as ChatListItem;
  });
});
/** 打开受管 Claude Code 对话：出计划对话带 workItem 参数以显示「批准计划」栏 */
async function openManagedRun(r: any) {
  if (!r?.id) return;
  let wiId = '';
  if (String(r.title || '').startsWith('出计划 ·')) {
    try {
      const items = await API.work.byEntity('run', r.id);
      if (Array.isArray(items) && items.length) wiId = String(items[0].id);
    } catch { /* ignore */ }
  }
  pendingPrompt.value = '';
  pendingModel.value = '';
  pendingImages.value = [];
  const query: Record<string, string> = { id: String(wsId.value), run: String(r.id) };
  if (wiId) query.workItem = wiId;
  await router.push({ path: '/project', query });
}
function openChatItem(it: ChatListItem) {
  if (it.kind === 'chat') void openSession(it.session);
  else void openManagedRun(it.run);
}
function fmtChatTime(it: ChatListItem): string {
  if (it.kind === 'chat') return fmtTime(it.session?.sourceUpdatedAt);
  const d = new Date(Number(it.time) || 0);
  if (!d.getTime()) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const chatCount = computed(() => w.value?.scopes?.chat ?? 0);
const radarCount = computed(() => w.value?.scopes?.radar ?? 0);

// ========== 统一 AI 对话：输入框支持 MengTide（可选模型）与 Claude Code（默认配置）两种形式 ==========
const CHAT_MODEL_KEY = 'chat_home_model_pi';
const chatEngine = ref<'mengtide' | 'claude'>('mengtide');
const chatModels = ref<{ provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[]>([]);
const chatModelDefaultLabel = ref('');
const chatModelsLoading = ref(false);
const chatModel = ref('');
async function loadChatModels() {
  chatModelsLoading.value = true;
  try {
    const res = await API.pi.models();
    chatModels.value = (res?.models || []).filter((m: any) => m.pattern);
    const dp = String(res?.defaultPattern || '');
    const dm = chatModels.value.find((m) => m.pattern === dp);
    chatModelDefaultLabel.value = dp ? (dm ? `${dm.providerLabel} · ${dm.name}` : dp) : '';
    const saved = localStorage.getItem(CHAT_MODEL_KEY) || '';
    if (saved && chatModels.value.some((m) => m.pattern === saved)) chatModel.value = saved;
    else if (!chatModel.value && chatModels.value.some((m) => m.configured)) chatModel.value = chatModels.value.find((m) => m.configured)!.pattern;
  } catch { chatModels.value = []; }
  finally { chatModelsLoading.value = false; }
}
watch(chatModel, (v) => { try { localStorage.setItem(CHAT_MODEL_KEY, v || ''); } catch { /* ignore */ } });

const chatInput = ref('');
const chatSending = ref(false);
const canChat = computed(() => !!w.value && w.value.localDirs.length > 0);
// 新建对话时的图片（MengTide / Claude Code 都支持）：添加 / Ctrl+V 粘贴 / 拖入
type ChatImage = { data: string; mimeType: string };
const MAX_CHAT_IMAGES = 8;
const pendingImages = ref<ChatImage[]>([]);
const chatImages = ref<ChatImage[]>([]);
const chatFileInput = ref<HTMLInputElement | null>(null);
function chatImgSrc(img: ChatImage): string {
  return `data:${img.mimeType || 'image/png'};base64,${img.data || ''}`;
}
function readChatImage(file: File): Promise<ChatImage | null> {
  return new Promise((resolve) => {
    if (!file.type.startsWith('image/')) { resolve(null); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const comma = dataUrl.indexOf(',');
      if (comma < 0) { resolve(null); return; }
      resolve({ mimeType: file.type || 'image/png', data: dataUrl.slice(comma + 1) });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}
async function addChatImageFiles(files: File[]) {
  if (chatSending.value) return;
  const room = MAX_CHAT_IMAGES - chatImages.value.length;
  if (room <= 0) return;
  const picked = files.filter((f) => f.type.startsWith('image/')).slice(0, room);
  if (!picked.length) return;
  const imgs = (await Promise.all(picked.map(readChatImage))).filter(Boolean) as ChatImage[];
  if (imgs.length) chatImages.value.push(...imgs);
}
function onChatPaste(event: ClipboardEvent) {
  const items = event.clipboardData?.items;
  if (!items || chatSending.value) return;
  const files: File[] = [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    event.preventDefault();
    void addChatImageFiles(files);
  }
}
function onChatDrop(event: DragEvent) {
  const files = Array.from(event.dataTransfer?.files || []);
  if (files.some((f) => f.type.startsWith('image/'))) void addChatImageFiles(files);
}
function pickChatImage() {
  if (chatSending.value || !canChat.value) return;
  chatFileInput.value?.click();
}
function onChatFilePick(event: Event) {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) void addChatImageFiles(Array.from(input.files));
  input.value = '';
}
function removeChatImage(index: number) {
  chatImages.value.splice(index, 1);
}

async function startProjectChat() {
  const text = chatInput.value.trim();
  const imgs = chatImages.value.slice();
  if ((!text && !imgs.length) || chatSending.value || !w.value || !canChat.value) return;
  const wsId = w.value.id;
  chatSending.value = true;
  try {
    if (chatEngine.value === 'claude') {
      // Claude Code 对话：用默认配置在工作区目录启动受管会话，在右侧开发对话面板里继续追问
      const prompt = text || '请查看这张图片';
      const res = await API.chat.startClaude({ workspaceId: wsId, prompt, ...(imgs.length ? { images: imgs } : {}) });
      if (!res?.ok || !res.sessionId) {
        alert('启动 Claude Code 对话失败：' + (res?.error || '未知错误'));
        return;
      }
      chatInput.value = '';
      chatImages.value = [];
      agentRuns.openSession(res.sessionId, res.session ? { ...res.session, status: 'running' } : undefined, { navigate: false });
      await router.push({ path: '/project', query: { id: String(wsId), run: res.sessionId } });
      return;
    }
    const id = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const fallbackTitle = imgs.length ? '图片对话' : '';
    const baseTitle = text || fallbackTitle;
    const title = baseTitle.length > 30 ? baseTitle.slice(0, 30) + '...' : baseTitle;
    // project_id = 工作区 id，mode='project'：主进程按它解析代码目录并走项目提示词
    await API.chat.createSession(id, wsId, title, 'project', 'pi', 'ui');
    chatInput.value = '';
    const sentImgs = imgs.slice();
    chatImages.value = [];
    // 不跳转：直接在本工作区页内嵌面板里打开并发送首条消息
    pendingPrompt.value = text;
    pendingModel.value = chatModel.value || '';
    pendingImages.value = sentImgs;
    chatFromQuery.value = false;
    chatStack.value = [];
    activeChat.value = { mode: 'app', sessionId: id, title, source: 'ui' };
  } catch (e: any) {
    alert('创建对话失败: ' + (e?.message || e));
  } finally {
    chatSending.value = false;
  }
}

/** 跳笔记视图打开（与档案「项目记录」页同一个入口） */
function openNote(rel: string) {
  if (w.value?.libId == null) return;
  router.push({ path: '/notes', query: { lib: String(w.value.libId), file: rel } });
}

async function unregister() {
  if (!w.value || busy.value) return;
  const name = w.value.name;
  if (!confirm(`解除「${name}」的登记？\n只移除这条登记；雷达里的对话和笔记库里的记忆都不会被删除。`)) return;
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
  void loadWorkItems();
  void loadChatModels();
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
  tab.value = 'work';
  autoPick.value = true;
  rows.value = [];
  workItems.value = [];
  w.value = null;
  error.value = '';
  activeSessions.value = {};
  activeChat.value = null;
  pendingPrompt.value = '';
  pendingModel.value = '';
  pendingImages.value = [];
  chatStack.value = [];
  fetchPage(0);
  void loadWorkItems();
});
</script>
