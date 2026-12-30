<!--
  NotesWorkspacePanel —— 工作区页的「笔记库」内置工作区（唯一配置的笔记库，不需要登记 / 认领）。
  只做展示与入口聚合，不改动笔记正文：
    - 工作项：没有关联到代码工作区的工作项（workspaceId == null）
    - 待办：笔记库 Markdown 里的 - [ ] 待办（与待办页同一份 noteDigest 口径）
    - AI 对话：不属于任何已登记代码工作区的会话（原对话中心的「笔记库」分组）
  底部「随时对话」用 MengTide 在笔记库目录里开新对话；对话详情复用 ProjectChatPanel（notes 模式）。
-->
<template>
  <div class="page pj-view pj-detail pj-embedded nws">
    <ProjectChatPanel
      v-if="activeChat"
      :key="activeChat.sessionId"
      mode="app"
      :session-id="activeChat.sessionId"
      :project-id="0"
      :project-dir="notesDir"
      :title="activeChat.title"
      :source="activeChat.source"
      :initial-prompt="pendingPrompt"
      :initial-model="pendingModel"
      :initial-images="pendingImages"
      :notes="true"
      @close="closeChat"
      @changed="onChatChanged"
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
                📚 {{ libName }}
                <span class="pj-alias">内置工作区</span>
              </h2>
              <div class="pj-sub pj-dirs">
                <span class="pj-dir" :title="notesDir">
                  <AppIcon name="folder" :size="12" />
                  <span>{{ shortPath(notesDir) || '未配置目录' }}</span>
                </span>
              </div>
              <div class="pj-sub">配置的唯一笔记库：工作项、待办、AI 对话都收在这里；笔记正文不搬家</div>
            </div>
          </div>
          <div class="pj-actions">
            <button class="btn btn-secondary btn-sm" type="button" title="打开笔记库（浏览 / 编辑笔记）" @click="router.push('/notes')">
              <AppIcon name="book-open" :size="13" />打开笔记库
            </button>
          </div>
        </div>

        <!-- 概要条：这个内置工作区里有多少工作项 / 待办 / 对话 -->
        <div class="pj-kv">
          <span>工作项 <b>{{ workItems.length }}</b></span>
          <span>待办 <b>{{ todos.length }}</b></span>
          <span>AI 对话 <b>{{ sessions.length }}</b></span>
          <span v-if="loading" class="pj-dim">加载中…</span>
        </div>

        <div class="pj-tabs" role="tablist">
          <button class="pj-tab" :class="{ on: tab === 'work' }" role="tab" @click="setTab('work')">
            <AppIcon name="list-checks" :size="14" />
            <span>工作项</span>
            <i>{{ workItems.length }}</i>
          </button>
          <button class="pj-tab" :class="{ on: tab === 'todo' }" role="tab" @click="setTab('todo')">
            <AppIcon name="check-square" :size="14" />
            <span>待办</span>
            <i>{{ todos.length }}</i>
          </button>
          <button class="pj-tab" :class="{ on: tab === 'chat' }" role="tab" @click="setTab('chat')">
            <AppIcon name="message-square" :size="14" />
            <span>AI 对话</span>
            <i>{{ sessions.length }}</i>
          </button>
        </div>

        <!-- 工作项：没有关联到代码工作区的事 -->
        <div v-if="tab === 'work'" class="pj-pane">
          <div class="pj-pane-hint">
            没有关联到代码工作区的工作项（默认归在笔记库下）。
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
          <div v-else-if="!loading" class="pj-empty small">
            <p class="pj-dim">还没有归在笔记库下的工作项。可以从这里新建一件事，或把笔记 / 对话归入工作项。</p>
          </div>
        </div>

        <!-- 待办：笔记库 Markdown 里的 - [ ] -->
        <div v-else-if="tab === 'todo'" class="pj-pane">
          <div class="nws-todo-head">
            <div class="pj-pane-hint">
              笔记库里未勾选的待办（含循环待办），勾选会回写笔记；点开在笔记中编辑。
            </div>
            <div class="nws-todo-tools">
              <button class="btn btn-secondary btn-sm" type="button" :disabled="todosLoading" @click="loadTodos(true)">
                <AppIcon name="refresh-cw" :size="12" :class="{ 'nws-spin': todosLoading }" />
                {{ todosLoading ? '扫描中…' : '重新扫描' }}
              </button>
              <button class="btn btn-secondary btn-sm" type="button" @click="router.push('/todos')">
                打开待办清单 ›
              </button>
            </div>
          </div>
          <div v-if="todos.length" class="pj-chats nws-todos">
            <div
              v-for="t in todos"
              :key="todoKeyOf(t)"
              class="pj-chat-item nws-todo"
              :class="{ 'is-recurring': t.recurring }"
              :title="`${t.file}${t.line ? ':' + t.line : ''}（点击打开笔记编辑）\n${t.text}`"
              @click="openTodo(t)"
            >
              <button
                class="nws-todo-check"
                type="button"
                :disabled="!!checking"
                :title="t.recurring ? '标记本轮完成（下个周期自动重新出现）' : '勾选完成并回写笔记'"
                @click.stop="checkTodo(t)"
              >
                <AppIcon v-if="checking === todoKeyOf(t)" name="loader" :size="11" />
              </button>
              <div class="pj-chat-item-main">
                <div class="pj-chat-item-title nws-todo-text">{{ t.text }}</div>
                <div class="pj-chat-item-sub nws-todo-meta">
                  <span v-if="t.due" class="pj-tag">到期 {{ t.due }}</span>
                  <span v-if="t.recurring" class="pj-tag run"><AppIcon name="refresh-cw" :size="10" />{{ t.recurrence || '循环' }}</span>
                  <span class="nws-todo-file"><AppIcon name="file-text" :size="11" />{{ t.file }}<template v-if="t.line">:{{ t.line }}</template></span>
                </div>
              </div>
              <AppIcon name="chevron-right" :size="13" class="nws-todo-go" />
            </div>
          </div>
          <div v-else-if="!todosLoading" class="pj-empty small">
            <p class="pj-dim">笔记库里没有未勾的待办。</p>
          </div>
        </div>

        <!-- AI 对话：不属于任何代码工作区的会话 -->
        <div v-else class="pj-pane">
          <div class="pj-pane-hint">笔记库里的 AI 对话（不属于任何代码工作区）：点开可继续追问；删除只删对话记录，不动笔记。</div>
          <div v-if="sessions.length" class="pj-chats">
            <div v-for="s in sessions" :key="sidOf(s)" class="pj-chat-item" @click="openSession(s)">
              <span class="pj-chat-ic"><AppIcon name="message-square" :size="14" /></span>
              <div class="pj-chat-item-main">
                <div class="pj-chat-item-title" :title="s.title">{{ s.title || '新对话' }}</div>
                <div class="pj-chat-item-sub" :title="s.last_message || ''">{{ firstLine(s.last_message || '') }}</div>
              </div>
              <span class="pj-row-badges">
                <span v-if="s.source === 'feishu'" class="pj-tag">飞书</span>
                <span v-if="s.source === 'mobile'" class="pj-tag">手机</span>
                <span v-if="taskBySession[sidOf(s)]" class="pj-tag run" :title="taskTip(taskBySession[sidOf(s)])">⏱ 自动</span>
                <span class="pj-chat-item-time">{{ fmtTime(sessionTimeMs(s)) }}</span>
                <span class="pj-count">{{ Number(s.msg_count) || 0 }} 消息</span>
                <button class="nws-del" type="button" title="删除对话" @click.stop="removeSession(s)">×</button>
              </span>
            </div>
          </div>
          <div v-else-if="!loading" class="pj-empty small">
            <p class="pj-dim">还没有对话，在底部输入框提问开始第一次 AI 对话。</p>
          </div>
        </div>
      </div>

      <!-- 随时对话：在笔记库目录里用 MengTide 发起新对话 -->
      <div class="pj-chat-dock">
        <div class="pj-chat">
          <div class="pj-chat-head">
            <AppIcon name="message-square" :size="13" />
            <b>AI 对话</b>
            <span v-if="notesDir" class="pj-dim pj-chat-dir" :title="notesDir">
              工作目录：<code>{{ notesDir }}</code> · MengTide 对话（笔记库上下文）
            </span>
            <span v-else class="pj-warn">还没有配置笔记库，无法发起对话</span>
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
                :placeholder="!canChat ? '无法发起对话' : '和 MengTide 聊点什么？可 Ctrl+V 粘贴截图，Enter 开始对话…'"
                @paste="onChatPaste"
                @keydown.enter.exact.prevent="startChat"
              ></textarea>
              <div class="pj-chat-box-foot">
                <ModelPicker
                  v-model="chatModel"
                  :models="chatModels"
                  :default-label="chatModelDefaultLabel"
                  :loading="chatModelsLoading"
                  :disabled="chatSending"
                  size="sm"
                />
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
                  @click="startChat"
                >
                  <AppIcon :name="chatSending ? 'loader' : 'arrow-up'" :size="16" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import ProjectChatPanel from '@/components/ProjectChatPanel.vue';
import ModelPicker from '@/components/ModelPicker.vue';
import { fmtTime, firstLine, shortPath } from '@/utils/workspace';
import '@/styles/project.css';

defineProps<{ embedded?: boolean }>();
const emit = defineEmits<{ (e: 'changed'): void }>();

const API: any = window.electronAPI;
const route = useRoute();
const router = useRouter();

type NwsTab = 'work' | 'todo' | 'chat';
const tab = ref<NwsTab>(String(route.query.tab || '') === 'todo' ? 'todo' : String(route.query.tab || '') === 'chat' ? 'chat' : 'work');

const lib = ref<any>(null);
const libName = computed(() => String(lib.value?.name || '笔记库'));
const notesDir = computed(() => String(lib.value?.dir || ''));
const libId = computed(() => Number(lib.value?.id) || 0);
const canChat = computed(() => !!notesDir.value && !chatSending.value);

const workspaces = ref<WorkspaceOverview[]>([]);
const workItems = ref<any[]>([]);
const todos = ref<any[]>([]);
const sessions = ref<any[]>([]);
const tasks = ref<any[]>([]);
const loading = ref(false);
const todosLoading = ref(false);
const error = ref('');

function workStatusLabel(s: string): string {
  return ({ active: '推进中', planning: '计划中', review: '待验收', waiting: '等待', paused: '搁置', done: '已完成' } as Record<string, string>)[s] || s || '推进中';
}

function sidOf(s: any): string {
  return String(s?.session_id || s?.id || '');
}
function sessionTimeMs(s: any): number {
  const str = String(s?.updated_at || s?.created_at || '').trim();
  if (!str) return 0;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(str) ? str : str.replace(' ', 'T') + '+08:00';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}
const taskBySession = computed<Record<string, any>>(() => {
  const m: Record<string, any> = {};
  for (const t of tasks.value) {
    const sid = String(t?.session_id || '');
    if (sid) m[sid] = t;
  }
  return m;
});
function taskTip(t: any): string {
  if (!t) return '';
  if (t.trigger_type === 'cycle') return `自动任务：${t.cycle_type === 'cron' ? 'Cron ' + (t.cycle_value || '') : t.cycle_type + ' ' + (t.cycle_time || '')}`;
  return '自动任务';
}

async function loadLib() {
  try {
    const list = await API.kb.list();
    const arr = Array.isArray(list) ? list : [];
    lib.value = arr.find((x: any) => x && x.isDefault) || arr[0] || null;
  } catch { lib.value = null; }
}

async function loadWorkspaces() {
  try {
    const res = await API.project.workspaces();
    workspaces.value = (res && res.workspaces) || [];
  } catch { workspaces.value = []; }
}

/** 笔记库会话：不属于任何已登记代码工作区、且不是受管 Claude Code / DSH 会话 */
function isNotesSession(s: any): boolean {
  const agent = String(s?.active_agent || 'pi').toLowerCase();
  if (agent === 'claude' || agent === 'dsh') return false;
  const pid = Number(s?.project_id ?? s?.projectId);
  if (!Number.isFinite(pid) || pid <= 0) return true;
  if (pid === libId.value && s?.mode !== 'project') return true;
  return !workspaces.value.some((w) => Number(w.id) === pid);
}

async function loadWorkItems() {
  try {
    const rows = await API.work.list();
    workItems.value = (Array.isArray(rows) ? rows : []).filter((it: any) => it.workspaceId == null);
  } catch { workItems.value = []; }
}

async function loadTodos(force = false) {
  todosLoading.value = true;
  try {
    const d = await API.noteDigest.extract(force === true);
    todos.value = Array.isArray(d?.todayTodos) ? d.todayTodos : (d?.todos || []).filter((t: any) => !t.done);
  } catch { todos.value = []; }
  finally { todosLoading.value = false; }
}

async function loadSessions() {
  try {
    const [ui, feishu, mobile, taskList] = await Promise.all([
      API.chat.getSessionsBySource('ui').catch(() => []),
      API.chat.getSessionsBySource('feishu').catch(() => []),
      API.chat.getSessionsBySource('mobile').catch(() => []),
      API.task.list().catch(() => []),
    ]);
    const all = [...(ui || []), ...(feishu || []), ...(mobile || [])];
    sessions.value = all.filter(isNotesSession).sort((a: any, b: any) => sessionTimeMs(b) - sessionTimeMs(a));
    tasks.value = Array.isArray(taskList) ? taskList : [];
  } catch { sessions.value = []; }
}

async function loadAll() {
  loading.value = true;
  try {
    await loadLib();
    await loadWorkspaces();
    await Promise.all([loadWorkItems(), loadSessions()]);
    error.value = '';
  } catch (e: any) {
    error.value = '读取失败：' + (e?.message || e);
  } finally {
    loading.value = false;
  }
}

function setTab(t: NwsTab) {
  if (tab.value === t) return;
  tab.value = t;
  if (t === 'todo') void loadTodos(false);
  if (t === 'chat') void loadSessions();
  if (t === 'work') void loadWorkItems();
}

function newWorkItem() {
  void router.push({ path: '/work', query: { new: '1' } });
}

// ========== 待办 ==========
const checking = ref('');
function todoKeyOf(t: any): string {
  return String(t?.key || `${t?.project_id || ''}/${t?.file || ''}:${t?.line || 0}`);
}
function openTodo(t: any) {
  router.push({
    path: '/notes',
    query: { lib: String(t.project_id || ''), file: t.file, line: String(t.line || ''), edit: '1' },
  });
}
async function checkTodo(t: any) {
  const key = todoKeyOf(t);
  if (checking.value) return;
  checking.value = key;
  try {
    if (t.recurring) {
      const r = await API.noteDigest.recurringDone({ key: t.key, occurrence: t.occurrence, text: t.text });
      if (r?.ok) await loadTodos(false);
      else alert(r?.error || '操作失败');
    } else {
      const r = await API.noteDigest.checkTodo(t.project_id, t.file, t.line, t.text, true);
      if (r?.ok) await loadTodos(false);
      else alert(r?.error || '回写失败');
    }
  } catch (e: any) {
    alert('操作失败: ' + (e?.message || e));
  }
  checking.value = '';
}

// ========== AI 对话（内嵌 ProjectChatPanel） ==========
type ActiveChat = { sessionId: string; title: string; source?: string };
const activeChat = ref<ActiveChat | null>(null);
const pendingPrompt = ref('');
const pendingModel = ref('');
const pendingImages = ref<ChatImage[]>([]);
const chatFromQuery = ref(false);
const queryChatId = computed(() => String(route.query.chat || ''));

function openFromRouteQuery() {
  const sid = queryChatId.value;
  if (!sid) {
    if (chatFromQuery.value) {
      chatFromQuery.value = false;
      activeChat.value = null;
      pendingPrompt.value = '';
      pendingModel.value = '';
      pendingImages.value = [];
      void loadSessions();
    }
    return;
  }
  if (activeChat.value?.sessionId === sid) return;
  const row = sessions.value.find((x: any) => sidOf(x) === sid);
  chatFromQuery.value = true;
  pendingPrompt.value = '';
  pendingModel.value = '';
  pendingImages.value = [];
  activeChat.value = {
    sessionId: sid,
    title: String(row?.title || '对话'),
    source: String(row?.source || 'ui'),
  };
}
watch(queryChatId, () => openFromRouteQuery());

function openSession(s: any) {
  const sid = sidOf(s);
  if (!sid) return;
  void router.replace({ path: '/project', query: { id: 'notes', chat: sid } });
}

async function removeSession(s: any) {
  const sid = sidOf(s);
  if (!sid) return;
  if (!confirm('确定删除此对话？只删对话记录，不动笔记。')) return;
  try {
    await API.chat.deleteSession(sid);
    if (activeChat.value?.sessionId === sid) closeChat();
    await loadSessions();
    emit('changed');
  } catch (e: any) {
    alert('删除失败: ' + (e?.message || e));
  }
}

function closeChat() {
  activeChat.value = null;
  chatFromQuery.value = false;
  pendingPrompt.value = '';
  pendingModel.value = '';
  pendingImages.value = [];
  if (route.query.chat) {
    void router.replace({ path: '/project', query: { id: 'notes', ...(route.query.tab ? { tab: String(route.query.tab) } : {}) } });
  }
  void loadSessions();
  emit('changed');
}

function onChatChanged() {
  void loadSessions();
  emit('changed');
}

// ========== 底部「随时对话」输入框 ==========
const CHAT_MODEL_KEY = 'chat_home_model_pi';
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
type ChatImage = { data: string; mimeType: string };
const MAX_CHAT_IMAGES = 8;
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

async function startChat() {
  const text = chatInput.value.trim();
  const imgs = chatImages.value.slice();
  if ((!text && !imgs.length) || chatSending.value || !canChat.value) return;
  chatSending.value = true;
  try {
    const id = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const baseTitle = text || (imgs.length ? '图片对话' : '');
    const title = baseTitle.length > 30 ? baseTitle.slice(0, 30) + '...' : baseTitle;
    // 笔记库对话：project_id = null、mode='general'；主进程以传入的笔记库目录为工作目录
    await API.chat.createSession(id, null, title, 'general', 'pi', 'ui');
    chatInput.value = '';
    chatImages.value = [];
    pendingPrompt.value = text;
    pendingModel.value = chatModel.value || '';
    pendingImages.value = imgs.slice();
    chatFromQuery.value = false;
    activeChat.value = { sessionId: id, title, source: 'ui' };
    await router.replace({ path: '/project', query: { id: 'notes', chat: id } });
    void loadSessions();
  } catch (e: any) {
    alert('创建对话失败: ' + (e?.message || e));
  } finally {
    chatSending.value = false;
  }
}

const offEvents: Array<() => void> = [];
let refreshTimer: number | undefined;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = window.setTimeout(() => { refreshTimer = undefined; void loadSessions(); void loadWorkItems(); emit('changed'); }, 500);
}

onMounted(async () => {
  await loadAll();
  void loadChatModels();
  void loadTodos(false);
  // 首屏直接打开 ?chat= 指定的会话（等会话列表回来后再解析标题）
  openFromRouteQuery();
  for (const ch of ['chat:created', 'chat:done', 'chat:error', 'feishu:message', 'task:changed']) {
    offEvents.push(API.on(ch, () => scheduleRefresh()));
  }
});
onUnmounted(() => {
  offEvents.forEach((fn) => fn());
  if (refreshTimer) clearTimeout(refreshTimer);
});
</script>

<style scoped>
.nws-todo-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.nws-todo-head .pj-pane-hint { flex: 1; min-width: 200px; }
.nws-todo-tools { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.nws-spin { animation: nws-spin 1s linear infinite; }
@keyframes nws-spin { to { transform: rotate(360deg); } }

/* 待办行：复用项目页列表卡片 pj-chat-item，左侧复选框代替图标 */
.nws-todo { align-items: flex-start; padding: 10px 12px; gap: 10px; }
.nws-todo.is-recurring { position: relative; }
.nws-todo.is-recurring::before {
  content: ''; position: absolute; left: 0; top: 9px; bottom: 9px; width: 2.5px;
  border-radius: 0 2px 2px 0; background: var(--primary); opacity: 0.65;
}
.nws-todo:hover .nws-todo-text { color: var(--primary); }
.nws-todo-check {
  width: 18px; height: 18px; margin-top: 1px; flex-shrink: 0; padding: 0;
  border-radius: 6px; border: 1.5px solid var(--text-muted);
  background: var(--surface); color: var(--primary); cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.nws-todo-check:hover:not(:disabled) { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.nws-todo-check:disabled { cursor: wait; opacity: 0.7; }
.nws-todo-text {
  white-space: normal; overflow: visible; text-overflow: clip; word-break: break-word;
  font-size: 13px; line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
}
.nws-todo-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.nws-todo-meta .pj-tag { display: inline-flex; align-items: center; gap: 3px; font-size: 10.5px; padding: 2px 6px; }
.nws-todo-file { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); min-width: 0; }
.nws-todo-go { flex-shrink: 0; margin-top: 3px; color: var(--text-muted); opacity: 0.55; transition: opacity 0.15s, transform 0.15s; }
.nws-todo:hover .nws-todo-go { opacity: 1; transform: translateX(2px); color: var(--primary); }
.nws-del {
  border: none; background: none; color: var(--text-muted); cursor: pointer; font-size: 14px; line-height: 1;
  padding: 0 2px; border-radius: 4px;
}
.nws-del:hover { color: var(--danger); background: var(--hover); }
</style>
