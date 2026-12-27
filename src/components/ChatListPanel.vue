<!--
  ChatListPanel —— 对话列表面板（页面内嵌，非全局侧栏）
  全局侧栏固定为 64px 图标栏后，对话列表挪进对话相关页面（ChatView / NewChatView）左侧。
  包含：新建对话（Ctrl+N）、搜索、按项目分组的会话树；可整体折叠成细条（记忆折叠状态）。
-->
<template>
  <div class="clp" :class="{ folded }">
    <template v-if="!folded">
      <!-- 快捷新建对话 -->
      <button class="new-chat" type="button" @click="quickNewChat()">
        <AppIcon name="plus" :size="14" />
        <span>新建对话</span>
        <span class="kbd">Ctrl+N</span>
      </button>

      <!-- 模式切换：对话（工作区问答 / 笔记库对话） / 派发任务（派给智能体执行的任务汇总） -->
      <div class="clp-tabs" role="tablist" aria-label="对话页内容">
        <button class="clp-tab" type="button" :class="{ on: !dispatchMode }" role="tab" :aria-selected="!dispatchMode" @click="goChatMode">
          <AppIcon name="message-square" :size="13" />
          <span>对话</span>
        </button>
        <button class="clp-tab" type="button" :class="{ on: dispatchMode }" role="tab" :aria-selected="dispatchMode" title="派发给 Claude Code / DSH 等智能体的任务" @click="goDispatchMode">
          <AppIcon name="rocket" :size="13" />
          <span>派发任务</span>
          <i v-if="dispatchStore.liveCount" class="clp-tab-badge">{{ dispatchStore.liveCount }}</i>
        </button>
      </div>

      <template v-if="!dispatchMode">
        <!-- 对话列表区头 -->
        <div class="sec-head">
          <span class="sec-title">对话列表</span>
          <button class="sec-ic" :title="searchOpen ? '关闭搜索' : '搜索对话'" @click="toggleSearch">
            <AppIcon :name="searchOpen ? 'x' : 'search'" :size="13" />
          </button>
          <button class="sec-ic" title="收起面板" @click="toggleFold">
            <AppIcon name="chevron-right" :size="13" style="transform: rotate(180deg);" />
          </button>
        </div>
        <div v-if="searchOpen" class="search-box">
          <input v-model="keyword" type="text" placeholder="搜索对话标题…" />
        </div>

        <!-- 对话列表（统一收件箱：按项目分组，笔记库为默认组；组内按最近活跃倒序） -->
        <div class="tree">
          <template v-for="g in groupedSessions" :key="g.key">
            <div
              class="prj-row"
              :class="{ closed: isGroupCollapsed(g.key) }"
              :title="g.key === LIST_GROUP_NOTES ? '笔记库对话（默认）' : '工作区：' + g.label"
              @click="toggleGroup(g.key)"
            >
              <AppIcon :name="g.icon" :size="13" class="f-ic" />
              <span class="nm">{{ g.label }}</span>
              <span class="grp-count">{{ g.sessions.length }}</span>
              <AppIcon name="chevron-down" :size="12" class="grp-arrow" />
            </div>
            <template v-if="!isGroupCollapsed(g.key)">
              <div
                v-for="s in g.sessions"
                :key="sid(s)"
                class="leaf"
                :class="{ cur: sid(s) === currentSid }"
                :title="s.title || '新对话'"
                @click="openSession(s)"
              >
                <AppIcon name="message-square" :size="13" class="l-ic" />
                <span v-if="s.source === 'feishu'" class="fs-badge" title="来自飞书">飞书</span>
                <span v-else-if="s.source === 'mobile'" class="fs-badge" title="来自移动端">手机</span>
                <span v-if="taskOf(s)" class="task-badge" :title="taskTip(s)">⏱ 自动</span>
                <span class="nm">{{ s.title || '新对话' }}</span>
                <span class="tm">{{ fmtRelTime(s) }}</span>
                <button class="leaf-del" title="删除对话" @click.stop="removeSession(s)">×</button>
              </div>
            </template>
          </template>
          <div v-if="!groupedSessions.length" class="tree-empty">{{ searchOpen ? '无匹配对话' : '还没有对话' }}</div>
        </div>
      </template>

      <!-- 派发任务：派给 Claude Code / DSH 等智能体的任务（受管运行 + 雷达采集记录） -->
      <template v-else>
        <div class="sec-head">
          <span class="sec-title">派发任务</span>
          <button class="sec-ic" title="刷新派发任务" @click="dispatchStore.load(true)">
            <AppIcon name="refresh-cw" :size="13" />
          </button>
          <button class="sec-ic" title="收起面板" @click="toggleFold">
            <AppIcon name="chevron-right" :size="13" style="transform: rotate(180deg);" />
          </button>
        </div>
        <div class="dsp-side-list">
          <button
            v-for="it in dispatchStore.items"
            :key="it.key"
            type="button"
            class="dsp-side-item"
            :class="{ live: it.live }"
            :title="it.title"
            @click="openDispatch(it)"
          >
            <i class="dsp-dot" :class="it.stateKey"></i>
            <span class="dsp-side-main">
              <span class="dsp-side-title">{{ it.title }}</span>
              <span class="dsp-side-sub">{{ it.projectName }} · {{ it.statusLabel }}</span>
            </span>
          </button>
          <div v-if="!dispatchStore.items.length && !dispatchStore.loading" class="tree-empty" style="padding-left:10px;">
            还没有派发任务，在工作区问答的 AI 回答下方点「派发给其他智能体」
          </div>
          <div v-else-if="dispatchStore.loading && !dispatchStore.items.length" class="tree-empty" style="padding-left:10px;">加载中…</div>
        </div>
      </template>
    </template>
    <button v-else class="unfold" title="展开对话列表" @click="toggleFold">
      <AppIcon name="chevron-right" :size="14" />
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from './AppIcon.vue';
import { useAgentRunsStore } from '@/stores/agent-runs';
import { useDispatchTasksStore } from '@/stores/dispatch-tasks';
import type { DispatchTaskItem } from '@/stores/dispatch-tasks';

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();
const agentRuns = useAgentRunsStore();
const dispatchStore = useDispatchTasksStore();

// ========== 模式切换：对话 / 派发任务 ==========
const dispatchMode = computed(() => route.path === '/chat' && route.query.view === 'dispatch');
function goChatMode() {
  if (!dispatchMode.value) return;
  if (currentSid.value) router.push({ path: '/chat', query: { session: currentSid.value } });
  else router.push('/new');
}
function goDispatchMode() {
  if (dispatchMode.value) return;
  router.push({ path: '/chat', query: { view: 'dispatch' } });
}
function openDispatch(it: DispatchTaskItem) {
  if (it.kind === 'run' && it.run) {
    agentRuns.openSession(it.run.id);
    return;
  }
  if (it.kind === 'radar' && it.row) {
    const target = dispatchStore.openRadar(it.row);
    if (target) router.push(target);
  }
}
watch(dispatchMode, (on) => { if (on) void dispatchStore.load(true); });

function quickNewChat() {
  router.push('/new');
}

// ========== 面板折叠（记忆状态） ==========
const FOLD_KEY = 'chat_list_folded';
const folded = ref(localStorage.getItem(FOLD_KEY) === '1');
function toggleFold() {
  folded.value = !folded.value;
  try { localStorage.setItem(FOLD_KEY, folded.value ? '1' : '0'); } catch {}
}

// ========== 对话列表（统一收件箱：按项目分组，笔记库为默认组，组内最近活跃倒序） ==========
const sessions = ref<any[]>([]);
const workspaces = ref<any[]>([]);
const kbLibraries = ref<any[]>([]);
const searchOpen = ref(false);
const keyword = ref('');
const currentSid = ref('');
const LIST_GROUP_NOTES = 'notes';
const COLLAPSE_KEY = 'chat_list_collapsed_groups';
const collapsedGroups = ref<string[]>(loadCollapsedGroups());
function loadCollapsedGroups(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]');
    return Array.isArray(raw) ? raw.map(String) : [];
  } catch { return []; }
}
function isGroupCollapsed(key: string): boolean {
  // 搜索时全部展开，避免命中项被折叠隐藏
  if (keyword.value.trim()) return false;
  return collapsedGroups.value.includes(key);
}
function toggleGroup(key: string) {
  const set = new Set(collapsedGroups.value);
  if (set.has(key)) set.delete(key); else set.add(key);
  collapsedGroups.value = [...set];
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsedGroups.value)); } catch {}
}

// 与 ChatView 共享的当前会话标识（chat_home_state 由 ChatView.saveState 写入）
const CHAT_STATE_KEY = 'chat_home_state';
function loadCurrentSid() {
  try {
    const saved = JSON.parse(localStorage.getItem(CHAT_STATE_KEY) || '{}');
    currentSid.value = typeof saved?.sessionId === 'string' ? saved.sessionId : '';
  } catch { currentSid.value = ''; }
}

function sid(s: any): string {
  return s.session_id || String(s.id);
}

function sessionTime(s: any): number {
  const raw = String(s.updated_at || s.created_at || '').replace(' ', 'T');
  const t = raw ? new Date(raw).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

/** 相对时间：8分 / 2小时 / 3天 / MM-DD */
function fmtRelTime(s: any): string {
  const t = sessionTime(s);
  if (!t) return '';
  const diff = Date.now() - t;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)}分`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)}小时`;
  if (diff < 7 * 24 * 60 * 60 * 1000) return `${Math.floor(diff / 86400000)}天`;
  const d = new Date(t);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function projectIdOf(s: any): number | null {
  const n = Number(s.project_id ?? s.projectId);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}
function noteLibId(): number | null {
  const lib = kbLibraries.value.find((k: any) => k && k.isDefault) || kbLibraries.value[0];
  const n = Number(lib?.id);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}
function groupKeyOf(s: any): string {
  const pid = projectIdOf(s);
  if (!pid) return LIST_GROUP_NOTES;
  // 笔记库自己的 id（旧会话可能记成笔记库 id）归到笔记库组；其余按项目分组
  if (pid === noteLibId() && s.mode !== 'project') return LIST_GROUP_NOTES;
  return 'p:' + pid;
}
function projectNameOfId(pid: number): string {
  const w = workspaces.value.find((x: any) => Number(x.id) === pid);
  if (w && w.name) return String(w.name);
  const kb = kbLibraries.value.find((x: any) => Number(x.id) === pid);
  if (kb && kb.name) return String(kb.name);
  return '工作区 ' + pid;
}

const filteredSessions = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return [...sessions.value]
    .filter((s) => !kw || String(s.title || '').toLowerCase().includes(kw) || String(s.last_message || '').toLowerCase().includes(kw))
    .sort((a, b) => sessionTime(b) - sessionTime(a));
});

interface ChatGroup { key: string; label: string; icon: string; latest: number; sessions: any[] }
const groupedSessions = computed<ChatGroup[]>(() => {
  const map = new Map<string, ChatGroup>();
  for (const s of filteredSessions.value) {
    const key = groupKeyOf(s);
    let g = map.get(key);
    if (!g) {
      const isNotes = key === LIST_GROUP_NOTES;
      const pid = isNotes ? 0 : Number(key.slice(2));
      g = {
        key,
        label: isNotes ? '笔记库' : projectNameOfId(pid),
        icon: isNotes ? 'library' : 'folder',
        latest: 0,
        sessions: [],
      };
      map.set(key, g);
    }
    g.sessions.push(s);
    g.latest = Math.max(g.latest, sessionTime(s));
  }
  // 组内按最近活跃倒序；组间按组内最新一条倒序（笔记库无对话时不显示）
  const groups = [...map.values()];
  groups.forEach((g) => g.sessions.sort((a, b) => sessionTime(b) - sessionTime(a)));
  return groups.sort((a, b) => b.latest - a.latest);
});

async function openSession(s: any) {
  currentSid.value = sid(s);
  router.push({ path: '/chat', query: { session: currentSid.value } });
}

/** 删除对话 */
async function removeSession(s: any) {
  const id = sid(s);
  const boundTask = taskOf(s);
  if (!confirm(boundTask ? '该对话绑定了自动任务，删除会同时移除自动任务，确定删除？' : '确定删除此对话？')) return;
  try {
    await API.chat.deleteSession(id);
    if (boundTask) { try { await API.task.remove(boundTask.id, true); } catch {} }
    if (currentSid.value === id) {
      currentSid.value = '';
      try { localStorage.removeItem(CHAT_STATE_KEY); } catch {}
      if (route.path.startsWith('/chat')) router.push('/new');
    }
    await loadTasks();
    await loadChatTree();
  } catch {}
}

// ========== 任务绑定（对话与任务合并：定时/循环任务挂在会话上，列出任务徽标） ==========
const tasks = ref<any[]>([]);
function taskOf(s: any): any {
  const id = sid(s);
  return tasks.value.find((t: any) => String(t.session_id || '') === id) || null;
}
function taskTip(s: any): string {
  const t = taskOf(s);
  if (!t) return '';
  if (t.trigger_type === 'cycle') return `自动任务：${t.cycle_type === 'cron' ? 'Cron ' + (t.cycle_value || '') : t.cycle_type + ' ' + (t.cycle_time || '')}`;
  if (t.trigger_type === 'once') return `自动任务：${t.scheduled_start || ''}`;
  return '自动任务';
}
async function loadTasks() {
  try { tasks.value = (await API.task.list()) || []; } catch { tasks.value = []; }
}

async function loadChatTree() {
  try {
    const [ui, feishu, mobile, wsRes, kbRes] = await Promise.all([
      API.chat.getSessionsBySource('ui'),
      API.chat.getSessionsBySource('feishu'),
      API.chat.getSessionsBySource('mobile'),
      API.project.workspaces().catch(() => null),
      API.kb.list().catch(() => []),
    ]);
    // 统一收件箱：UI（含工作区问答与自动任务会话）+ 飞书 + 移动端全部展示，按工作区分组
    sessions.value = [...(ui || []), ...(feishu || []), ...(mobile || [])];
    workspaces.value = (wsRes && (wsRes as any).workspaces) || [];
    kbLibraries.value = Array.isArray(kbRes) ? kbRes : ((kbRes as any)?.libraries || []);
  } catch { sessions.value = []; }
}

function toggleSearch() {
  searchOpen.value = !searchOpen.value;
  if (!searchOpen.value) keyword.value = '';
}

onMounted(() => {
  loadCurrentSid();
  loadChatTree();
  loadTasks();
  if (dispatchMode.value) void dispatchStore.load(true);
  // ChatView 选定会话后广播，同步树上的当前会话高亮
  window.addEventListener('chat-state-changed', onChatStateChanged);
  API.on('task:changed', onTaskChanged);
});

function onChatStateChanged() {
  loadCurrentSid();
  // 切换会话后树可能已有新会话入库，静默刷新一次
  loadChatTree();
}
function onTaskChanged() {
  loadTasks();
  loadChatTree();
}

onUnmounted(() => {
  window.removeEventListener('chat-state-changed', onChatStateChanged);
  API.removeAllListeners('task:changed');
});
</script>

<style scoped>
.clp {
  width: 232px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 10px 10px;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border);
  box-sizing: border-box;
  min-height: 0;
  overflow: visible;
}
.clp.folded {
  width: 30px;
  padding: 12px 4px;
  align-items: center;
}
.unfold {
  margin-top: 2px;
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
}
.unfold:hover { background: var(--hover); color: var(--text-primary); }

/* ===== 新建对话（轻量虚线框，与图标栏的轻盈风格一致） ===== */
.new-chat {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s;
  flex-shrink: 0;
}
.new-chat:hover {
  color: var(--primary);
  border-color: var(--primary);
  background: var(--primary-soft);
}
.new-chat svg { color: var(--primary); }
.kbd {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-muted);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 5px;
}

/* ===== 区头（对话列表） ===== */
.sec-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 9px 8px 4px;
  font-size: 11.5px;
  color: var(--text-muted);
  letter-spacing: 0.04em;
  flex-shrink: 0;
}
.sec-title { flex: 1; }
.sec-ic {
  border: none;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 3px;
  border-radius: 5px;
  display: flex;
  flex-shrink: 0;
}
.sec-ic:hover { background: var(--hover); color: var(--text-primary); }

.search-box { padding: 2px 2px 4px; flex-shrink: 0; }
.search-box input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text-primary);
  font: inherit;
  font-size: 12px;
  padding: 5px 9px;
  outline: none;
}
.search-box input:focus { border-color: var(--primary); }
.search-box input::placeholder { color: var(--text-muted); }

/* ===== 对话树 ===== */
.tree {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-bottom: 4px;
}
/* 项目/笔记库组头：与「对话列表」区头同级的弱化小字，形成 区头 → 组 → 会话 层级 */
.prj-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px 4px 10px;
  margin-top: 5px;
  border-radius: 7px;
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
  flex-shrink: 0;
}
.prj-row:hover { background: var(--hover); color: var(--text-primary); }
.prj-row .f-ic { color: var(--text-muted); flex-shrink: 0; }
.prj-row .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0; }
.prj-row .grp-count {
  font-size: 10.5px;
  font-family: var(--font-mono);
  color: var(--text-muted);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0 5px;
  line-height: 15px;
  flex-shrink: 0;
}
.prj-row .grp-arrow {
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform 0.15s;
}
.prj-row.closed .grp-arrow { transform: rotate(-90deg); }

.leaf {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5.5px 8px 5.5px 30px;
  border-radius: 7px;
  font-size: 12.5px;
  color: var(--text-secondary);
  cursor: pointer;
  flex-shrink: 0;
}
.leaf:hover { background: var(--hover); color: var(--text-primary); }
.leaf.cur { background: var(--primary-soft); color: var(--primary); }
.leaf .nm { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.leaf .l-ic { opacity: 0.75; flex-shrink: 0; }
.leaf .tm {
  font-size: 11px;
  color: var(--text-muted);
  flex-shrink: 0;
  font-family: var(--font-mono);
}
.leaf-del {
  display: none;
  border: none;
  background: none;
  color: var(--text-muted);
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  border-radius: 4px;
  cursor: pointer;
  flex-shrink: 0;
}
.leaf:hover .leaf-del { display: flex; }
.leaf-del:hover { color: var(--danger); background: var(--hover); }
.fs-badge {
  font-size: 10px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
  background: var(--primary-soft);
  color: var(--primary);
  flex-shrink: 0;
}
.task-badge {
  font-size: 9.5px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
  background: var(--warning-soft);
  color: var(--warning);
  flex-shrink: 0;
  white-space: nowrap;
}

.tree-empty {
  padding: 8px 10px 8px 30px;
  font-size: 12px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.more-btn {
  margin: 4px 8px;
  padding: 5px 10px;
  text-align: left;
  border: none;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--text-muted);
  border-radius: 7px;
  cursor: pointer;
  flex-shrink: 0;
}
.more-btn:hover { background: var(--hover); color: var(--text-primary); }

/* 项目内的「更多 N 条 / 收起」按钮：与叶子节点同层级缩进，弱化样式 */
.more-btn.inline {
  margin: 1px 8px 1px 30px;
  padding: 4px 8px;
  font-size: 11.5px;
}

/* ===== 模式切换：对话 / 派发任务 ===== */
.clp-tabs {
  display: flex;
  gap: 3px;
  padding: 3px;
  margin-top: 8px;
  border-radius: 9px;
  background: var(--surface);
  border: 1px solid var(--border);
  flex-shrink: 0;
}
.clp-tab {
  flex: 1;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 5px 4px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, color 0.15s;
}
.clp-tab:hover { color: var(--text-primary); }
.clp-tab.on { background: var(--primary-soft); color: var(--primary); }
.clp-tab-badge {
  font-style: normal;
  font-size: 9.5px;
  line-height: 1;
  padding: 1px 4px;
  border-radius: 999px;
  background: var(--primary);
  color: #fff;
  flex-shrink: 0;
}
.dsp-side-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 0 6px;
}
.dsp-side-item {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  flex-shrink: 0;
}
.dsp-side-item:hover { background: var(--hover); color: var(--text-primary); }
.dsp-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  margin-top: 5px;
  flex-shrink: 0;
  background: var(--text-muted);
}
.dsp-dot.run { background: var(--primary); animation: clp-pulse 1.4s ease-in-out infinite; }
.dsp-dot.wait { background: var(--warning, #f59e0b); }
.dsp-dot.ok { background: #22c55e; }
.dsp-dot.err { background: var(--danger, #ef4444); }
.dsp-dot.warn { background: #94a3b8; }
@keyframes clp-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.dsp-side-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.dsp-side-title { font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dsp-side-sub { font-size: 10.5px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
