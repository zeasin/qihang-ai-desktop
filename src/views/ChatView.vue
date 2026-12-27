<template>
  <div class="chat-home">
    <!-- ========== 对话视图 ========== -->
    <div class="chat-body">
    <!-- 页面内对话列表（可折叠，全局侧栏已固定为图标栏） -->
    <ChatListPanel />
    <!-- ========== 对话区 ========== -->
    <div class="chat-main">
      <!-- 对话页「派发任务」：派给 Claude Code / DSH 的任务汇总（工作区问答仍在上方「对话」列表） -->
      <DispatchTasksPanel v-if="isDispatchView" />

      <!-- 未添加笔记库：AI 功能门禁（工作区问答自带工作目录，不受笔记库门禁限制） -->
      <NotesGate v-else-if="kbLoaded && !kbLibraries.length && !currentProject" @ready="onGateReady" />

      <!-- 有会话：对话详情 -->
      <template v-else-if="currentSessionId">
        <div class="chat-header">
          <div class="chat-header-left">
            <h3 class="chat-title">{{ currentSession?.title || '对话' }}</h3>
            <span
              v-if="currentSession?.source === 'feishu'"
              class="chat-source-badge"
              title="来自飞书 · 在软件内回复不会推送到飞书"
            >飞书</span>
            <span v-if="notesLib && !currentProject" class="chat-project-badge" :title="notesDir">📚 {{ notesLib.name || '笔记库' }}</span>
            <span
              v-if="currentProject"
              class="chat-project-badge"
              :title="'工作区问答 · 工作目录：' + (currentProject.dir || '') + '（点击回到 Coding 工作区）'"
              style="cursor: pointer;"
              @click="router.push('/project/' + currentProject.id)"
            >📁 {{ currentProject.name }}</span>
          </div>
          <div class="chat-header-right">
            <button v-if="!currentTask" class="btn btn-secondary btn-sm task-open-btn" title="把当前对话设为按周期运行的自动任务，每次结果自动存为笔记" @click="openTaskModal()">⏱ 自动任务</button>
            <span class="agent-status-dot" :class="isStreaming ? 'busy' : 'ready'"></span>
            <span class="agent-state">{{ isStreaming ? '生成中' : '空闲' }}</span>
          </div>
        </div>

        <!-- 自动任务条：当前对话绑定了按周期运行的自动任务时展示，可立即执行/暂停/编辑/移除 -->
        <div v-if="currentTask" class="task-bar">
          <span class="tb-label">⏱ 自动任务</span>
          <span class="tb-text">{{ taskTriggerText(currentTask) }}</span>
          <span class="tb-status" :class="'st-' + (currentTask.status || 'pending')">{{ taskStatusText(currentTask) }}</span>
          <span v-if="currentTask.last_run_at" class="tb-run text-muted">最近：{{ currentTask.last_run_at }}</span>
          <span class="tb-sp"></span>
          <button v-if="currentTask.trigger_type !== 'now'" class="btn btn-secondary btn-xs" :disabled="currentTask.status === 'in_progress'" @click="runCurrentTask">▶ 立即执行</button>
          <button v-if="currentTask.trigger_type === 'cycle'" class="btn btn-secondary btn-xs" :disabled="currentTask.status === 'in_progress'" @click="toggleCurrentTask">{{ isTaskOn(currentTask) ? '⏸ 暂停' : '▶ 开启' }}</button>
          <button class="btn btn-secondary btn-xs" @click="openTaskModal(currentTask)">编辑</button>
          <button class="btn btn-secondary btn-xs" @click="removeCurrentTask">移除</button>
        </div>

        <transition name="fade">
          <div v-if="feishuHint" class="feishu-hint">📩 飞书新消息：{{ feishuHint }}</div>
        </transition>
        <div v-if="savedNoteHint" class="saved-note-hint">
          📄 回答已另存为笔记：<a href="javascript:void(0)" @click="openNoteRel(savedNoteHint)">{{ savedNoteHint }}</a>
        </div>

        <div class="chat-messages" ref="messagesContainer">
          <div v-for="(msg, idx) in viewMessages" :key="idx" class="msg" :class="msg.role">
            <div class="msg-avatar">
              <span v-if="msg.role === 'user'">👤</span>
              <span v-else-if="msg.role === 'tool'">🔧</span>
              <span v-else-if="msg.role === 'system'">⚡</span>
              <span v-else>🤖</span>
            </div>
            <div class="msg-body">
              <div class="msg-author">
                <span class="msg-name">{{ msg.role === 'user' ? '我' : msg.role === 'tool' ? '工具' : msg.role === 'system' ? '系统' : 'AI 助理' }}</span>
                <span v-if="fmtTime(msg.time)" class="msg-time">{{ fmtTime(msg.time) }}</span>
                <span v-if="msg.status" class="msg-flag">{{ msg.status }}</span>
                <button
                  v-if="msg.content"
                  class="msg-copy"
                  :class="{ ok: copiedIndex === idx }"
                  :title="copiedIndex === idx ? '已复制' : '复制这条消息'"
                  @click="copyMsg(idx, msg.content)"
                >{{ copiedIndex === idx ? '已复制' : '复制' }}</button>
              </div>
              <details v-if="msg.thinking" class="msg-thinking">
                <summary>💭 思考过程（{{ msg.thinking.length }} 字）</summary>
                <pre>{{ msg.thinking }}</pre>
              </details>
              <div v-if="msg.content" class="msg-content" :class="{ 'markdown-body': msg.role !== 'user' }"
                   v-html="msg.role === 'user' ? formatUserMessage(msg.content) : renderMarkdown(msg.content)"></div>
              <div v-if="msg.images?.length" class="msg-images">
                <img v-for="(img, i) in msg.images" :key="i" :src="`data:${img.mimeType};base64,${img.data}`" class="msg-image" />
              </div>
              <div v-if="currentProject && msg.role === 'assistant' && msg.id && String(msg.content || '').trim() && !msg.live && !msg.status" class="msg-proj-actions">
                <button
                  class="msg-proj-btn"
                  :class="{ done: memoryState[msg.id] === 'done' }"
                  :disabled="memoryState[msg.id] === 'saving' || memoryState[msg.id] === 'done'"
                  title="把这条结论写进笔记库的项目记忆，下次在工作区里问答会自动带上"
                  @click="saveProjectMemory(msg)"
                >{{ memoryState[msg.id] === 'saving' ? '沉淀中…' : memoryState[msg.id] === 'done' ? '✓ 已沉淀到项目记忆' : '沉淀到项目记忆' }}</button>
                <button class="msg-proj-btn" title="把这条线索整理成任务上下文摘要，派发给 Claude Code / DSH 等智能体执行" @click="dispatchMsg = msg">
                  <AppIcon name="send" :size="12" /> 派发给其他智能体
                </button>
                <span v-if="memoryNote[msg.id]" class="msg-proj-note" :class="memoryState[msg.id]">{{ memoryNote[msg.id] }}</span>
              </div>
            </div>
          </div>

          <div v-if="isStreaming" class="msg-status">
            <span class="spin">◌</span> {{ currentStream.status || 'AI 正在生成，切走再回来不会中断' }}
          </div>
        </div>

        <div class="chat-input-area">
          <!-- 输出模式：纯对话 / 输出结果到笔记库（输入框旁切换，每轮可切） -->
          <div class="out-mode-bar">
            <div class="out-mode-seg">
              <button type="button" :class="{ on: outputMode === 'chat' }" title="只在当前对话里回答，不生成笔记文件" @click="setOutputMode('chat')">💬 普通对话</button>
              <button type="button" :class="{ on: outputMode === 'notes' }" title="把这一轮 AI 的回答另外保存成笔记库里的 Markdown 笔记" @click="setOutputMode('notes')">📝 回答存为笔记</button>
            </div>
            <template v-if="outputMode === 'notes'">
              <input
                v-model="outputTarget"
                class="out-path-input"
                type="text"
                placeholder="保存到哪（相对笔记库，留空 → qihang-work/输出/）"
                title="可以留空自动生成；也可以填相对笔记库的路径，例如 qihang-work/输出/周报.md"
              />
              <span class="out-mode-hint text-muted">本轮的 AI 回答会另存为笔记库里的 Markdown 笔记，对话照常保留；不保存就切回「普通对话」</span>
            </template>
          </div>
          <div class="input-wrapper">
            <textarea
              v-model="inputText"
              class="chat-input"
              :placeholder="currentProject ? '输入问题，Enter 发送... (工作区：' + (currentProject.dir || currentProject.name) + ')' : (notesDir ? '输入问题，Enter 发送... (笔记库：' + notesDir + ')' : '输入问题，Enter 发送...')"
              @keydown.enter.exact.prevent="sendMessage"
              @paste="handlePaste"
              @compositionstart="composing = true"
              @compositionend="composing = false"
              ref="inputRef"
              :disabled="isStreaming"
              rows="1"
            ></textarea>
            <div v-if="pendingImages.length" class="image-preview-bar">
              <div v-for="(img, i) in pendingImages" :key="i" class="image-preview-item">
                <img :src="`data:${img.mimeType};base64,${img.data}`" class="image-preview-thumb" />
                <button class="image-preview-remove" @click="removeImage(i)">×</button>
              </div>
            </div>
            <div class="input-footer">
              <div class="input-left">
                <button class="toolbar-btn" @click="handleImageClick" title="上传图片">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                    <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                    <circle cx="8.5" cy="8.5" r="1.5"/>
                    <polyline points="21 15 16 10 5 21"/>
                  </svg>
                </button>
                <input ref="fileInputRef" type="file" accept="image/*" multiple style="display:none" @change="handleImageUpload" />
                <ModelPicker
                  v-model="selectedModel"
                  :models="piModels"
                  :default-label="piDefaultLabel"
                  :loading="modelsLoading"
                  :disabled="isStreaming"
                />
                <span class="input-hint">Enter 发送 · Shift+Enter 换行 · AI 驱动</span>
              </div>
              <div class="input-right">
                <button
                  class="send-btn"
                  :disabled="(!inputText.trim() && !pendingImages.length) || isStreaming"
                  @click="sendMessage"
                  :title="isStreaming ? '正在处理...' : '发送'"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
                    <line x1="22" y1="2" x2="11" y2="13"/>
                    <polygon points="22 2 15 22 11 13 2 9 22 2"/>
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>
      </template>

      <!-- 无对话：兜底空态（正常会被重定向到 /new） -->
      <div v-else class="chat-empty">
        <div class="empty-icon">📋</div>
        <div class="empty-desc">选择左侧对话，或开始一个新对话</div>
        <button class="btn btn-primary" @click="router.push('/new')">新建对话</button>
      </div>
    </div>
  </div>

  <!-- 自动任务设置弹窗（按周期运行：每天/每周/每月/Cron，任务挂当前对话，结果自动输出到笔记库） -->
  <div v-if="showTaskModal" class="chat-modal-overlay" @click="showTaskModal = false">
    <div class="chat-modal" @click.stop>
      <div class="chat-modal-head">
        <h3>{{ taskEditingId ? '编辑自动任务' : '设置自动任务' }}</h3>
        <button class="chat-modal-close" @click="showTaskModal = false">✕</button>
      </div>
      <div class="chat-modal-body">
        <div class="cf-group">
          <label>任务标题 *</label>
          <input v-model="taskDraft.title" class="form-control" type="text" placeholder="如：每日数据总结 / 整理本周笔记" />
        </div>
        <div class="cf-group">
          <label>任务诉求（AI 将据此执行）</label>
          <textarea v-model="taskDraft.prompt" class="form-control" rows="4" placeholder="描述要让 AI 做什么，结果会自动追加到当前对话并存为笔记库里的笔记"></textarea>
        </div>
        <div class="cf-group">
          <label>运行周期（按周期自动运行）</label>
          <div class="cf-row">
            <select v-model="taskDraft.cycle_type" class="form-control">
              <option value="daily">📅 每天</option>
              <option value="weekly">📆 每周</option>
              <option value="monthly">🗓️ 每月</option>
              <option value="cron">⚙️ Cron 表达式</option>
            </select>
            <input v-if="taskDraft.cycle_type !== 'cron'" v-model="taskDraft.cycle_time" class="form-control" type="time" title="执行时间" />
          </div>
        </div>
        <div v-if="taskDraft.cycle_type === 'weekly'" class="cf-group">
          <label>星期几（可多选）</label>
          <div class="cf-week">
            <label v-for="d in WEEK_DAYS" :key="d.value" class="cf-chip">
              <input type="checkbox" :value="d.value" v-model="taskWeekDays" />{{ d.label }}
            </label>
          </div>
        </div>
        <div v-if="taskDraft.cycle_type === 'monthly'" class="cf-group">
          <label>每月几号</label>
          <input v-model="taskMonthDays" class="form-control" type="number" min="1" max="31" placeholder="如 1 或 1,15" />
        </div>
        <div v-if="taskDraft.cycle_type === 'cron'" class="cf-group">
          <label>Cron 表达式</label>
          <input v-model="taskDraft.cycle_value" class="form-control" type="text" placeholder="如 0 9 * * *（每天 9 点）" />
        </div>
        <div class="cf-row">
          <div class="cf-group">
            <label>使用模型</label>
            <select v-model="taskDraft.model" class="form-control">
              <option value="">默认（pi 默认模型）</option>
              <option v-for="m in piModels" :key="m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}</option>
            </select>
          </div>
          <div class="cf-group">
            <label>保存为笔记的位置（相对笔记库，留空自动存到 qihang-work/输出/）</label>
            <input v-model="taskDraft.output_target" class="form-control" type="text" placeholder="如 qihang-work/输出/日报.md" />
          </div>
        </div>
        <label class="cf-check"><input type="checkbox" v-model="taskDraft.notify_feishu" /> 完成后推送飞书</label>
      </div>
      <div class="chat-modal-foot">
        <button class="btn btn-secondary btn-sm" @click="showTaskModal = false">取消</button>
        <button class="btn btn-primary btn-sm" @click="saveTaskModal">{{ taskEditingId ? '保存' : '保存并开启' }}</button>
      </div>
    </div>
  </div>
  </div>

  <!-- 派发给其他智能体：整理工作区问答回答的上下文摘要，启动 Claude Code / DSH 托管或原生执行 -->
  <DispatchAgentModal
    v-if="dispatchMsg && dispatchMsg.id && currentProject && currentSessionId"
    :key="dispatchMsg.id"
    :project-id="currentProject.id"
    :session-id="currentSessionId"
    :message-id="dispatchMsg.id"
    @close="dispatchMsg = null"
  />
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, nextTick, onBeforeUnmount } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { marked } from 'marked';
import NotesGate from '@/components/NotesGate.vue';
import ChatListPanel from '@/components/ChatListPanel.vue';
import AppIcon from '@/components/AppIcon.vue';
import ModelPicker from '@/components/ModelPicker.vue';
import DispatchTasksPanel from '@/components/DispatchTasksPanel.vue';
import DispatchAgentModal from '@/components/DispatchAgentModal.vue';

// 配置 marked 以启用换行和 GFM
marked.setOptions({
  breaks: true,
  gfm: true
});

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();
/** 对话页「派发任务」主视图（/chat?view=dispatch）：左侧 ChatListPanel 切换「对话 / 派发任务」 */
const isDispatchView = computed(() => route.path === '/chat' && String(route.query.view || '') === 'dispatch');

// ========== 状态 ==========
const sessions = ref<any[]>([]);
const currentSessionId = ref('');
const currentSession = ref<any>(null);

// 侧栏对话树：?session= 直达指定会话（已在会话中则忽略）
async function openFromQuery(sid: string) {
  if (!sid || currentSessionId.value === sid) return;
  let target = sessions.value.find((x: any) => (x.session_id || String(x.id)) === sid);
  if (!target) {
    await loadSessions();
    target = sessions.value.find((x: any) => (x.session_id || String(x.id)) === sid);
  }
  if (target) await selectSession(target);
}
watch(() => route.query.session, (v) => {
  if (typeof v === 'string' && v) void openFromQuery(v);
});
// 从「派发任务」视图切回对话（如点侧栏「对话」只到 /chat）：没带 session 时落到最近活跃会话
watch(isDispatchView, async (on) => {
  if (on) return;
  if (typeof route.query.session === 'string' && route.query.session) return;
  if (currentSessionId.value) return;
  if (sessions.value.length) {
    const latest = [...sessions.value].sort((a, b) => sessionTime(b) - sessionTime(a))[0];
    await selectSession(latest);
  } else {
    router.replace({ path: '/new' });
  }
});
const messages = ref<any[]>([]);
const inputText = ref('');
const composing = ref(false);
const kbLibraries = ref<any[]>([]);
const kbLoaded = ref(false);
// 单笔记库：对话统一以唯一笔记库目录作为工作目录（不再选择项目）
const notesLib = computed(() => kbLibraries.value[0] || null);
const notesDir = computed(() => String(notesLib.value?.dir || ''));
// 会话活跃时间：进入对话页默认展示最近活跃一条的排序依据（updated_at 为最后一条消息落库时间）
function sessionTime(s: any): number {
  const raw = String(s.updated_at || s.created_at || '').replace(' ', 'T');
  const t = raw ? new Date(raw).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

const inputRef = ref<HTMLTextAreaElement>();
const messagesContainer = ref<HTMLElement>();
const pendingImages = ref<{ data: string; mimeType: string }[]>([]);
const fileInputRef = ref<HTMLInputElement | null>(null);
// 飞书新消息临时提示（收到 feishu:message 时显示，几秒后淡出）
const feishuHint = ref('');
let feishuHintTimer: ReturnType<typeof setTimeout> | null = null;
const piModels = ref<{ provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[]>([]);
const piDefaultLabel = ref('');
const selectedModel = ref('');
const modelsLoaded = ref(false);
const modelsLoading = ref(false);

// ========== 输出模式：默认普通对话，「回答存为笔记」需要每次手动切换（不记忆、不跨会话沿用） ==========
const outputMode = ref<'chat' | 'notes'>('chat');
const outputTarget = ref('');
const savedNoteHint = ref('');
function setOutputMode(m: 'chat' | 'notes') {
  outputMode.value = m;
}

// ========== 当前对话绑定的任务（task.session_id === 当前会话） ==========
const tasks = ref<any[]>([]);
const currentTask = computed(() =>
  currentSessionId.value
    ? (tasks.value.find((t: any) => String(t.session_id || '') === currentSessionId.value) || null)
    : null,
);
async function loadTasks() {
  try { tasks.value = (await API.task.list()) || []; } catch { tasks.value = []; }
}
const WEEK_DAYS = [
  { value: 1, label: '周一' }, { value: 2, label: '周二' }, { value: 3, label: '周三' },
  { value: 4, label: '周四' }, { value: 5, label: '周五' }, { value: 6, label: '周六' }, { value: 0, label: '周日' },
];
const isTaskOn = (t: any) => t.status === 'pending' || t.status === 'in_progress';
function taskStatusText(t: any): string {
  if (t.status === 'in_progress') return '执行中';
  if (t.status === 'paused') return '已暂停';
  if (t.status === 'done') return '已完成';
  if (t.last_status === 'FAILED') return '上次失败';
  return '待执行';
}
function taskTriggerText(t: any): string {
  if (t.trigger_type === 'once') return '指定时间：' + (t.scheduled_start || '未设置');
  if (t.trigger_type === 'cycle') {
    if (t.cycle_type === 'cron') return 'Cron：' + (t.cycle_value || '');
    if (t.cycle_type === 'weekly') return `每周 ${t.cycle_value || ''} ${t.cycle_time || ''}`.trim();
    if (t.cycle_type === 'monthly') return `每月 ${t.cycle_value || ''} 号 ${t.cycle_time || ''}`.trim();
    return `每天 ${t.cycle_time || ''}`.trim();
  }
  return '立即执行';
}
function openNoteRel(rel: string) {
  if (!rel) return;
  router.push({ path: '/knowledge/notes', query: { file: rel } });
}
async function runCurrentTask() {
  if (!currentTask.value) return;
  try { await API.task.execute(currentTask.value.id); await loadTasks(); } catch (e: any) { alert('执行失败: ' + (e?.message || e)); }
}
async function toggleCurrentTask() {
  if (!currentTask.value) return;
  try {
    await API.task.update(currentTask.value.id, { status: isTaskOn(currentTask.value) ? 'paused' : 'pending' });
    await loadTasks();
  } catch (e: any) { alert('操作失败: ' + (e?.message || e)); }
}
async function removeCurrentTask() {
  if (!currentTask.value) return;
  if (!confirm('移除该对话的自动任务？对话内容会保留。')) return;
  try { await API.task.remove(currentTask.value.id, true); await loadTasks(); } catch {}
}
// ---- 任务设置弹窗 ----
const showTaskModal = ref(false);
const taskEditingId = ref<number | null>(null);
const taskWeekDays = ref<number[]>([]);
const taskMonthDays = ref<number | string>(1);
const taskDraft = ref<any>({
  title: '', prompt: '', trigger_type: 'cycle', scheduled_start: '', cycle_type: 'daily',
  cycle_value: '', cycle_time: '09:00', model: '', output_target: '', notify_feishu: false,
});
function openTaskModal(task?: any) {
  const lastUser = [...messages.value].reverse().find((m: any) => m.role === 'user');
  const defaultPrompt = (inputText.value.trim() || String(lastUser?.content || '')).slice(0, 2000);
  if (task) {
    taskEditingId.value = task.id;
    taskDraft.value = {
      title: task.title || '', prompt: task.prompt || '', trigger_type: 'cycle',
      scheduled_start: '', cycle_type: (task.cycle_type || 'daily'),
      cycle_value: task.cycle_value || '', cycle_time: task.cycle_time || '09:00',
      model: task.model || '', output_target: task.output_target || '', notify_feishu: !!task.notify_feishu,
    };
    taskWeekDays.value = String(task.cycle_value || '').split(',').filter(Boolean).map(Number);
    taskMonthDays.value = task.cycle_value || 1;
  } else {
    taskEditingId.value = null;
    taskDraft.value = {
      title: String(currentSession.value?.title || '').slice(0, 50),
      prompt: defaultPrompt,
      trigger_type: 'cycle', scheduled_start: '', cycle_type: 'daily', cycle_value: '',
      cycle_time: '09:00', model: selectedModel.value || '', output_target: '', notify_feishu: false,
    };
    taskWeekDays.value = [];
    taskMonthDays.value = 1;
  }
  showTaskModal.value = true;
}
async function saveTaskModal() {
  const d = taskDraft.value;
  if (!String(d.title || '').trim()) { alert('请输入任务标题'); return; }
  if (!String(d.prompt || '').trim()) { alert('请输入任务诉求'); return; }
  if (!currentSessionId.value) { alert('请先打开一个对话'); return; }
  if (d.cycle_type === 'weekly' && !taskWeekDays.value.length) { alert('请选择星期几'); return; }
  if (d.cycle_type === 'cron' && !String(d.cycle_value || '').trim()) { alert('请输入 Cron 表达式'); return; }
  if (d.cycle_type !== 'cron' && !d.cycle_time) { alert('请选择执行时间'); return; }
  let cycleValue = d.cycle_value || '';
  if (d.cycle_type === 'weekly') cycleValue = taskWeekDays.value.join(',');
  if (d.cycle_type === 'monthly') cycleValue = String(taskMonthDays.value || 1);
  // 自动任务统一为「按周期运行」：trigger_type 固定 cycle
  const data: any = {
    title: String(d.title).trim(),
    prompt: String(d.prompt).trim(),
    task_type: 'note',
    project_id: null,
    trigger_type: 'cycle',
    scheduled_start: '',
    cycle_type: d.cycle_type,
    cycle_value: cycleValue,
    cycle_time: d.cycle_type === 'cron' ? '' : d.cycle_time,
    output_target: String(d.output_target || '').trim(),
    model: d.model || '',
    notify_feishu: d.notify_feishu ? 1 : 0,
    session_id: currentSessionId.value,
    source: 'chat',
  };
  try {
    if (taskEditingId.value) {
      await API.task.update(taskEditingId.value, data);
    } else {
      await API.task.add({ ...data, status: 'pending' });
      if (!currentSession.value?.title || currentSession.value?.title === '新对话' || currentSession.value?.title === '新任务') {
        try { await API.chat.updateSessionTitle(currentSessionId.value, data.title); } catch {}
      }
    }
    showTaskModal.value = false;
    await loadTasks();
    await loadSessions();
  } catch (e: any) { alert('操作失败: ' + (e?.message || e)); }
}

// ========== 每会话进行中的流 ==========
// 监听只绑一次，事件按 sessionId 落到各自的缓冲：切走再切回来仍能看到这一轮的真实进度，
// 移动端发起的那一轮也一样能演出来（旧写法是发送时临时绑、收口即解绑，做不到）。
interface ChatStream { running: boolean; text: string; thinking: string; status: string; error: string }
function emptyStream(): ChatStream { return { running: false, text: '', thinking: '', status: '', error: '' }; }
const streams = ref<Record<string, ChatStream>>({});

function streamOf(sid: string): ChatStream {
  if (!streams.value[sid]) streams.value[sid] = emptyStream();
  return streams.value[sid];
}

const currentStream = computed(() =>
  currentSessionId.value ? streams.value[currentSessionId.value] || emptyStream() : emptyStream(),
);
/** 进行中的那条：正文 + 可折叠的思考过程，切走再回来还是这一条 */
const liveMessage = computed(() => {
  const s = currentStream.value;
  // 只有状态没有内容时不占一条气泡，交给下面的进度条说；
  // 但 reasoning 也算内容——模型闷头查工具时那一段就是用户唯一能看到的进展
  if (!s.text.trim() && !s.thinking && !s.error) return null;
  return {
    role: 'assistant',
    live: true,
    content: s.error ? '❌ ' + s.error : (s.text.trim() ? s.text : ''),
    thinking: s.thinking,
    status: s.error ? '错误' : '',
  };
});
/** 只有当前会话在跑才锁输入：别的会话在回答不影响这里打字 */
const isStreaming = computed(() => currentStream.value.running);

/** 历史消息 + 当前会话正在进行的那条 */
const viewMessages = computed(() => {
  const live = liveMessage.value;
  return live ? messages.value.concat([live]) : messages.value;
});

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 今天的日期前缀，与库里的 created_at 同为东八区口径 */
function todayDate(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 消息行上的时间：今天的只显示时分，其余显示完整日期时间（created_at 已是 'YYYY-MM-DD HH:mm:ss'） */
const fmtTime = (t: any) =>
  typeof t === 'string' && t.length >= 16
    ? (t.slice(0, 10) === todayDate() ? t.slice(11, 16) : `${t.slice(0, 10)} ${t.slice(11, 16)}`)
    : '';

/** 本地刚发出去的那条还没有落库时间，按同一格式造一个 */
function nowLabel(): string {
  const d = new Date();
  return `${todayDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`;
}

const copiedIndex = ref(-1);
async function copyMsg(idx: number, content: string) {
  if (!content) return;
  try {
    await navigator.clipboard.writeText(content);
    copiedIndex.value = idx;
    setTimeout(() => { if (copiedIndex.value === idx) copiedIndex.value = -1; }, 1600);
  } catch { /* 剪贴板被系统拒了，不拦用户 */ }
}

const CHAT_STATE_KEY = 'chat_home_state';
const CHAT_MODEL_KEY = 'chat_home_model_pi';

// ========== 加载数据 ==========
// 工作区问答：会话的 project_id 指向 type='code' 工作区时，工作目录 / 提示词由主进程按 project_id 解析
// （ChatView 只负责展示与把 projectDir 带上；主进程会以落库的 project_id 为准覆盖）。
const currentProject = ref<any>(null);

// ========== 工作区问答回答操作：沉淀到项目记忆 / 派发给其他智能体（原先在 Coding 工作区页的 ProjectChatPanel 里） ==========
const memoryState = ref<Record<number, 'saving' | 'done' | 'error'>>({});
const memoryNote = ref<Record<number, string>>({});
const dispatchMsg = ref<any>(null);
async function saveProjectMemory(msg: any) {
  const id = Number(msg?.id);
  const wsId = Number(currentProject.value?.id);
  if (!id || !wsId || !currentSessionId.value) return;
  memoryState.value = { ...memoryState.value, [id]: 'saving' };
  memoryNote.value = { ...memoryNote.value, [id]: '' };
  try {
    const res = await API.project.saveMemory({ workspaceId: wsId, sessionId: currentSessionId.value, messageId: id });
    if (res?.ok) {
      memoryState.value = { ...memoryState.value, [id]: 'done' };
      memoryNote.value = { ...memoryNote.value, [id]: res.already ? '这条结论已经在项目记忆里了' : '' };
    } else {
      memoryState.value = { ...memoryState.value, [id]: 'error' };
      memoryNote.value = { ...memoryNote.value, [id]: res?.error || '沉淀失败' };
    }
  } catch (e: any) {
    memoryState.value = { ...memoryState.value, [id]: 'error' };
    memoryNote.value = { ...memoryNote.value, [id]: e?.message || '沉淀失败' };
  }
}
async function loadCurrentProject(session: any) {
  const pid = session && session.mode === 'project' ? Number(session.project_id) : NaN;
  if (!Number.isFinite(pid)) { currentProject.value = null; return; }
  if (currentProject.value && currentProject.value.id === pid) return;
  try {
    const p = await API.project.get(pid);
    currentProject.value = p && p.type === 'code' ? p : null;
  } catch { currentProject.value = null; }
}

/** 会话这一轮的工作目录：工作区问答用工作区代码目录，其余统一取唯一笔记库目录 */
function chatContext(): { projectDir: string } {
  return { projectDir: currentProject.value?.dir || notesDir.value };
}
async function loadKbLibraries() {
  try { kbLibraries.value = await API.kb.list(); } catch { kbLibraries.value = []; }
  kbLoaded.value = true;
}

async function loadPiModels() {
  modelsLoading.value = true;
  try {
    const res = await API.pi.models();
    piModels.value = (res?.models || []).filter((m) => m.pattern);
    const dp = String(res?.defaultPattern || '');
    const dm = piModels.value.find((m) => m.pattern === dp);
    piDefaultLabel.value = dp ? (dm ? `${dm.providerLabel} · ${dm.name}` : dp) : '';
    const saved = localStorage.getItem(CHAT_MODEL_KEY);
    if (saved && piModels.value.some((m) => m.pattern === saved)) {
      selectedModel.value = saved;
    } else if (!selectedModel.value && piModels.value.some((m) => m.configured)) {
      // 已配置模型但没有历史选择时，默认选中第一个，降低使用门槛
      const first = piModels.value.find((m) => m.configured);
      if (first) selectedModel.value = first.pattern;
    }
  } catch { piModels.value = []; }
  finally { modelsLoading.value = false; }
  modelsLoaded.value = true;
}

async function onGateReady() {
  await Promise.all([loadKbLibraries(), loadSessions(), loadPiModels()]);
}

async function loadSessions() {
  try {
    // 统一收件箱：UI（含工作区问答与自动任务会话）+ 飞书发起 + 移动端发起的会话全部合并展示
    const [ui, feishu, mobile] = await Promise.all([
      API.chat.getSessionsBySource('ui'),
      API.chat.getSessionsBySource('feishu'),
      API.chat.getSessionsBySource('mobile'),
    ]);
    sessions.value = [...(ui || []), ...(feishu || []), ...(mobile || [])];
  } catch { sessions.value = []; }
}

async function loadMessages(sessionId: string) {
  try {
    const msgs = await API.chat.getMessages(sessionId);
    // 早期入库的空白 assistant 行（模型只吐了换行）渲染出来是空框，直接不显示
    messages.value = msgs
      .filter((m: any) => m.role !== 'assistant' || String(m.content || '').trim())
      .map((m: any) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        images: m.images || undefined,
        thinking: m.thinking || '',
        responses: m.responses,
        refs: Array.isArray(m.refs) ? m.refs : [],
        time: m.created_at,
      }));
    for (const m of messages.value) {
      if (m.images && typeof m.images === 'string') {
        try { m.images = JSON.parse(m.images); } catch { m.images = undefined; }
      }
    }
  } catch { messages.value = []; }
  scrollToBottom();
}

// ========== 对话操作 ==========
async function selectSession(session: any) {
  const sid = session.session_id || String(session.id);
  const stale = streams.value[sid];
  if (stale && !stale.running) {
    // 不在跑的那轮以落库历史为准，别把上一轮的错误/残留气泡带回来
    stale.text = '';
    stale.error = '';
    stale.status = '';
  }
  currentSessionId.value = sid;
  currentSession.value = session;
  savedNoteHint.value = '';
  // 每个会话默认普通对话，不沿用上一个会话选过的「回答存为笔记」
  outputMode.value = 'chat';
  outputTarget.value = '';
  dispatchMsg.value = null;
  await loadMessages(sid);
  await loadCurrentProject(session);
  saveState();
}


// ========== 状态持久化 ==========
function saveState() {
  try {
    localStorage.setItem(CHAT_STATE_KEY, JSON.stringify({ sessionId: currentSessionId.value }));
    // 通知侧栏对话树同步当前会话高亮（storage 事件同窗口不触发）
    window.dispatchEvent(new Event('chat-state-changed'));
  } catch (e) {
    console.error('保存对话状态失败:', e);
  }
}

// ========== 新建对话页交接的首条消息 ==========
// NewChatView 发送时才懒创建会话，然后把 {sessionId, text, images} 交给这里发送：
// 本页的 chat 事件监听已就绪，流式回包不会因为切页而丢。
const NEW_CHAT_HANDOFF_KEY = 'new_chat_handoff';
function consumeHandoff() {
  try {
    const raw = sessionStorage.getItem(NEW_CHAT_HANDOFF_KEY);
    if (!raw) return;
    sessionStorage.removeItem(NEW_CHAT_HANDOFF_KEY);
    const obj = JSON.parse(raw);
    if (obj?.sessionId !== currentSessionId.value) return;
    const text = String(obj.text || '').trim();
    const images = Array.isArray(obj.images) ? obj.images : [];
    if (!text && !images.length) return;
    if (obj.outputMode === 'notes') { outputMode.value = 'notes'; outputTarget.value = String(obj.outputTarget || ''); }
    else if (obj.outputMode === 'chat') { outputMode.value = 'chat'; }
    pendingImages.value = images;
    inputText.value = text;
    doSend(text);
  } catch {}
}

// ========== 图片处理 ==========
function handlePaste(event: ClipboardEvent) {
  const items = event.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      event.preventDefault();
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target?.result as string;
        pendingImages.value.push({ data: dataUrl.split(',')[1], mimeType: file.type });
      };
      reader.readAsDataURL(file);
    }
  }
}

function handleImageClick() {
  fileInputRef.value?.click();
}

function handleImageUpload(event: Event) {
  const input = event.target as HTMLInputElement;
  if (!input.files) return;
  for (const file of Array.from(input.files)) {
    if (!file.type.startsWith('image/')) continue;
    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = e.target?.result as string;
      pendingImages.value.push({ data: dataUrl.split(',')[1], mimeType: file.type });
    };
    reader.readAsDataURL(file);
  }
  input.value = '';
}

function removeImage(index: number) {
  pendingImages.value.splice(index, 1);
}

// ========== 发送消息 ==========
async function sendMessage() {
  const text = inputText.value.trim();
  if ((!text && !pendingImages.value.length) || isStreaming.value) return;
  // 详情页只处理已存在的会话；新建走独立的 /new 页
  if (!currentSessionId.value) {
    router.replace({ path: '/new' });
    return;
  }
  doSend(text);
}

async function doSend(text: string) {
  const images = pendingImages.value.map(img => ({ data: img.data, mimeType: img.mimeType }));
  pendingImages.value = [];

  const userMsg: any = { role: 'user', content: text, time: nowLabel() };
  if (images.length) userMsg.images = images;
  messages.value.push(userMsg);

  inputText.value = '';
  autoResizeTextarea();

  const sid = currentSessionId.value;
  const stream = streamOf(sid);
  stream.running = true;
  stream.text = '';
  stream.thinking = '';
  stream.error = '';
  stream.status = '准备中...';
  scrollToBottom();

  const { projectDir } = chatContext();

  try {
    const outTargetArg = outputMode.value === 'notes' ? outputTarget.value.trim() : undefined;
    await API.chat.send(text, sid, projectDir, images.length ? images : undefined, 'general', selectedModel.value || undefined, undefined, outTargetArg);
    if (selectedModel.value) localStorage.setItem(CHAT_MODEL_KEY, selectedModel.value);
    else localStorage.removeItem(CHAT_MODEL_KEY);
  } catch (err: any) {
    stream.running = false;
    stream.thinking = '';
    stream.error = err.message || '发送失败';
  }
}

// ========== 全局事件绑定（只绑一次） ==========
async function settleStream(sid: string) {
  const stream = streamOf(sid);
  stream.running = false;
  stream.thinking = '';
  stream.status = '';
  await loadSessions();
  if (sid === currentSessionId.value) await loadMessages(sid);
  stream.text = '';
}

function bindChatEvents() {
  API.on('chat:status', (data: { sessionId: string; text: string }) => {
    const stream = streamOf(String(data.sessionId));
    stream.running = true;
    stream.error = '';
    stream.status = data.text || '';
  });

  API.on('chat:delta', (data: { sessionId: string; text: string }) => {
    const stream = streamOf(String(data.sessionId));
    if (!stream.running) { stream.running = true; stream.text = ''; stream.thinking = ''; }
    stream.error = '';
    stream.text += data.text || '';
    stream.status = '';
    if (String(data.sessionId) === currentSessionId.value) scrollToBottom();
  });

  API.on('chat:thinking', (data: { sessionId: string; text: string }) => {
    const stream = streamOf(String(data.sessionId));
    if (!stream.running) { stream.running = true; stream.text = ''; stream.thinking = ''; }
    stream.error = '';
    stream.thinking += data.text || '';
    if (String(data.sessionId) === currentSessionId.value) scrollToBottom();
  });

  API.on('chat:tool', (data: { sessionId: string; type: string; name: string; text?: string; error?: boolean }) => {
    const stream = streamOf(String(data.sessionId));
    // MCP 工具名是 mcp__<server>__<tool>：显示成「🔌 <server> · <tool>」，让用户知道在查外部数据源
    const label = data.name.startsWith('mcp__')
      ? '🔌 ' + data.name.replace(/^mcp__/, '').replace(/__/g, ' · ')
      : '🔧 ' + data.name;
    if (data.type === 'start') {
      stream.status = `${label} 正在执行`;
    } else if (data.type === 'end') {
      stream.status = `${data.error ? '❌' : '✅'} ${label} ${data.error ? '失败' : '完成'}`;
    }
    if (String(data.sessionId) === currentSessionId.value) scrollToBottom();
  });

  API.on('chat:done', (data: { sessionId: string }) => { void settleStream(String(data.sessionId)); });

  // 输出到笔记库成功：显示可点击的保存位置提示
  API.on('chat:note-saved', (data: { sessionId: string; relPath: string }) => {
    if (String(data.sessionId) === currentSessionId.value && data.relPath) savedNoteHint.value = data.relPath;
  });

  API.on('chat:error', (data: { sessionId: string; text: string }) => {
    const stream = streamOf(String(data.sessionId));
    stream.running = false;
    stream.thinking = '';
    stream.status = '';
    stream.text = '';
    stream.error = data.text || '未知错误';
    void loadSessions();
  });
}

// 飞书新消息到达：主进程已唤醒窗口，这里刷新会话列表 + 临时横幅提示
function onFeishuMessage(data: any) {
  const text = String(data?.text || '').trim();
  feishuHint.value = text ? text.slice(0, 60) + (text.length > 60 ? '…' : '') : '收到一条飞书消息';
  if (feishuHintTimer) clearTimeout(feishuHintTimer);
  feishuHintTimer = setTimeout(() => { feishuHint.value = ''; }, 4000);
  void loadSessions();
}

// ========== 飞书侧发起的对话 ==========
// 进行中的那一轮已经由全局 chat:delta/status/tool 按会话缓冲演出来了；
// 这个通道只补「飞书刚发来的那条问题」。
async function onRemoteMessage(data: any) {
  const sid = String(data?.sessionId || '');
  if (!sid) return;
  // 先推问题气泡再 await：runChatTurn 的 chat:status 几乎同时到，
  // 等 loadSessions 回来 running 已被置真，原来的 guard 会把气泡永久跳过。
  if (sid === currentSessionId.value) {
    messages.value.push({ role: 'user', content: String(data.text || ''), time: nowLabel() });
    scrollToBottom();
  }
  await loadSessions();
}

/** 点系统通知跳过来的会话 */
async function onOpenSession(data: any) {
  const sid = String(data?.sessionId || '');
  if (!sid || sid === currentSessionId.value) return;
  const find = () => sessions.value.find((s: any) => (s.session_id || String(s.id)) === sid);
  let target = find();
  if (!target) { await loadSessions(); target = find(); }
  if (target) await selectSession(target);
}

// ========== 工具函数 ==========
const renderMarkdown = (content: string) => {
  if (!content) return '';
  try { return marked(content); } catch { return escHtml(content).replace(/\n/g, '<br>'); }
};

const escHtml = (text: string) => {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
};

const formatUserMessage = (text: string) => {
  return escHtml(text).replace(/\n/g, '<br>');
};

const scrollToBottom = () => {
  nextTick(() => {
    if (messagesContainer.value) {
      messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight;
    }
  });
};

const autoResizeTextarea = () => {
  if (inputRef.value) {
    inputRef.value.style.height = 'auto';
    inputRef.value.style.height = Math.min(inputRef.value.scrollHeight, 120) + 'px';
  }
};

// ========== 生命周期 ==========
onMounted(async () => {
  await Promise.all([loadKbLibraries(), loadSessions(), loadPiModels(), loadTasks()]);

  // 对话事件全程只绑这一次：桌面自己发的、移动端发的都走同一套缓冲
  // （先绑定再分支：派发任务视图切到会话时不用重新挂载）
  bindChatEvents();
  API.on('chat:remote', onRemoteMessage);
  API.on('feishu:message', onFeishuMessage);
  API.on('chat:created', () => { void loadSessions(); });
  API.on('nav:open-session', onOpenSession);
  // 任务执行/变更（对话与任务合并）：刷新任务条与对话列表，当前会话是任务会话时刷新消息
  API.on('task:changed', onTaskChanged);

  // 派发任务视图：不自动选中/跳转会话
  if (isDispatchView.value) return;

  const qs = typeof route.query.session === 'string' ? route.query.session : '';
  if (qs) {
    // 侧栏对话树点进来的：直达指定会话
    await openFromQuery(qs);
  } else if (sessions.value.length > 0) {
    // 进入对话页默认展示最近活跃的一条（以最后一条消息时间为准）
    const latest = [...sessions.value].sort((a, b) => sessionTime(b) - sessionTime(a))[0];
    await selectSession(latest);
  }

  if (!currentSessionId.value) {
    // 没有可展示的会话（或 ?session= 没找到）：新建对话走独立页面
    router.replace({ path: '/new' });
    return;
  }

  // 工具箱跳转：?prompt= 预填输入框
  const qp = route.query.prompt;
  if (typeof qp === 'string' && qp.trim()) {
    inputText.value = qp.trim();
    nextTick(() => inputRef.value?.focus());
  }

  // 新建对话页交接的首条消息（监听已就绪，此时发出不丢流）
  consumeHandoff();
});

async function onTaskChanged() {
  await loadTasks();
  await loadSessions();
  if (currentSessionId.value && !isStreaming.value && currentTask.value) {
    await loadMessages(currentSessionId.value);
  }
}

onBeforeUnmount(() => {
  for (const channel of ['chat:delta', 'chat:status', 'chat:tool', 'chat:done', 'chat:error', 'chat:note-saved',
    'chat:remote', 'feishu:message', 'chat:created', 'nav:open-session', 'task:changed']) {
    API.removeAllListeners(channel);
  }
});
</script>

<style scoped>
.chat-home {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--bg-main);
}

/* ========== 对话视图 ========== */
.chat-body {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  position: relative;
}

/* 飞书来源会话的来源徽标（列表条目 + 聊天区头部共用飞书品牌蓝） */
.conv-badge,
.chat-source-badge {
  display: inline-block;
  vertical-align: 1px;
  padding: 0 5px;
  margin-right: 4px;
  border-radius: 4px;
  font-size: 10px;
  line-height: 15px;
  font-weight: 600;
  flex-shrink: 0;
  background: rgba(51, 112, 255, 0.12);
  color: #3370ff;
}

.chat-source-badge {
  padding: 1px 7px;
  font-size: 11px;
  line-height: 17px;
}

/* ========== 右栏 ========== */
.chat-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--surface);
}

/* 飞书新消息临时横幅 */
.feishu-hint {
  margin: 8px 16px 0;
  padding: 8px 12px;
  background: rgba(51, 112, 255, 0.1);
  border: 1px solid rgba(51, 112, 255, 0.3);
  border-radius: 8px;
  font-size: 13px;
  color: #3370ff;
  text-align: center;
}

.fade-enter-active, .fade-leave-active {
  transition: opacity 0.3s ease;
}
.fade-enter-from, .fade-leave-to {
  opacity: 0;
}

.chat-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 60px 20px;
  gap: 16px;
  background: linear-gradient(135deg, var(--surface-2) 0%, var(--surface) 50%, var(--bg-main) 100%);
}

.chat-empty .empty-icon {
  font-size: 72px;
  opacity: 0.4;
  filter: drop-shadow(0 4px 12px rgba(0, 0, 0, 0.1));
}

.chat-empty .empty-title {
  font-size: 24px;
  font-weight: 600;
  color: var(--text-primary);
  margin-top: 8px;
}

.chat-empty .empty-desc {
  font-size: 15px;
  line-height: 1.7;
  color: var(--text-secondary);
  margin-bottom: 12px;
}

.btn-lg {
  padding: 12px 28px;
  font-size: 15px;
  border-radius: 12px;
  background: linear-gradient(135deg, var(--primary), var(--primary-light));
  box-shadow: 0 4px 12px rgba(var(--primary-rgb), 0.3);
  transition: all 0.2s;
}

.btn-lg:hover {
  transform: translateY(-2px);
  box-shadow: 0 6px 16px rgba(var(--primary-rgb), 0.4);
}

/* ========== 空状态引导卡 ========== */
.guide-card {
  width: 520px;
  max-width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 8px 24px;
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.06);
  text-align: left;
}

.guide-step {
  display: flex;
  gap: 14px;
  padding: 16px 0;
  border-bottom: 1px solid var(--hover);
}

.guide-step:last-child {
  border-bottom: none;
}

.step-index {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: linear-gradient(135deg, var(--primary), var(--primary-light));
  color: white;
  font-size: 14px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 2px;
}

.guide-step.done .step-index {
  background: var(--success);
}

.step-content {
  flex: 1;
  min-width: 0;
}

.step-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 4px;
}

.step-desc {
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-muted);
  margin-bottom: 10px;
}

.step-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.guide-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.guide-link {
  font-size: 12px;
  color: var(--primary);
  background: rgba(var(--primary-rgb), 0.08);
  border: 1px solid rgba(var(--primary-rgb), 0.2);
  padding: 5px 12px;
  border-radius: 20px;
  text-decoration: none;
  transition: all 0.15s;
}

.guide-link:hover {
  background: var(--primary);
  color: white;
}


.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  height: 48px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  flex-shrink: 0;
}

.chat-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.chat-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chat-project-badge {
  font-size: 11px;
  color: var(--primary-dark);
  background: rgba(var(--primary-rgb), 0.1);
  border: 1px solid rgba(var(--primary-rgb), 0.2);
  border-radius: 6px;
  padding: 2px 8px;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}

.chat-header-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.agent-state {
  font-size: 11px;
  color: var(--text-secondary);
}

.agent-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.agent-status-dot.ready {
  background: var(--success);
}

.agent-status-dot.busy {
  background: #fbbf24;
  animation: pulse 1.5s infinite;
}

@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

.chat-messages {
  flex: 1;
  overflow-y: auto;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  scroll-behavior: smooth;
}

/* ========== 消息（版式对齐 qihang-coding-assist 的对话详情） ========== */
.msg {
  display: flex;
  gap: 10px;
  max-width: 98%;
  animation: fadeInUp 0.2s ease-out;
}

.msg.user {
  flex-direction: row-reverse;
  align-self: flex-end;
}

.msg.assistant {
  align-self: flex-start;
}

.msg-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 12px;
  flex-shrink: 0;
}

.msg.user .msg-avatar {
  background: var(--primary);
  color: white;
}

.msg.assistant .msg-avatar {
  background: var(--hover);
}

.msg.tool .msg-avatar,
.msg.system .msg-avatar {
  background: #ecfeff;
}

.msg-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
}

.msg-author {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
}

.msg.user .msg-author {
  justify-content: flex-end;
}

.msg-name {
  font-weight: 600;
}

.msg-time {
  font-size: 10px;
  font-weight: 400;
  color: var(--text-muted);
}

.msg-flag {
  font-size: 10px;
  color: #b45309;
  background: #fef3c7;
  border-radius: 4px;
  padding: 1px 5px;
}

.msg-copy {
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--surface);
  color: var(--text-muted);
  font-size: 10px;
  padding: 0 6px;
  cursor: pointer;
}

.msg-copy:hover {
  border-color: #c7d2fe;
  color: var(--primary-dark);
}

.msg-copy.ok {
  border-color: var(--success-soft);
  color: var(--success);
}

.msg-content {
  padding: 10px 14px;
  border-radius: 12px;
  font-size: 13px;
  line-height: 1.6;
  word-break: break-word;
}

.msg.user .msg-content {
  background: var(--primary-soft);
  color: var(--text-primary);
  border: 1px solid #e0e7ff;
  border-bottom-right-radius: 4px;
}

.msg.assistant .msg-content {
  background: transparent;
  color: var(--text-primary);
  border: 1px solid var(--border);
  border-bottom-left-radius: 4px;
}

.msg.tool .msg-content,
.msg.system .msg-content {
  background: var(--bg-main);
  color: #334155;
  border: 1px solid var(--border);
}

/* 思考过程：默认折叠，生成中也能点开看全文 */
.msg-thinking {
  background: transparent;
  border: 1px dashed var(--border);
  border-radius: 10px;
  padding: 6px 10px;
  font-size: 11px;
  color: var(--text-secondary);
}

.msg-thinking summary {
  cursor: pointer;
  user-select: none;
  font-weight: 500;
}

.msg-thinking pre {
  margin: 6px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-secondary);
  max-height: 240px;
  overflow-y: auto;
}

.msg-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}

.msg-image {
  max-width: 200px;
  max-height: 200px;
  border-radius: 8px;
  border: 1px solid var(--border);
  object-fit: contain;
}

/* 进行中的那一行：切走再回来看得到，不靠气泡里塞占位 */
.msg-status {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  font-size: 11px;
  color: var(--primary);
  background: var(--primary-soft);
  border-radius: 8px;
  align-self: flex-start;
}

.spin {
  display: inline-block;
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

/* ========== 输入区 ========== */
.chat-input-area {
  padding: 16px 24px 20px;
  border-top: 1px solid var(--border);
  background: linear-gradient(to top, var(--surface), var(--surface-2));
  flex-shrink: 0;
}

.input-wrapper {
  max-width: 900px;
  margin: 0 auto;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  padding: 10px 14px;
  transition: border-color 0.2s, box-shadow 0.2s;
}

.input-wrapper:focus-within {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px rgba(var(--primary-rgb), 0.1);
}

.chat-input {
  width: 100%;
  border: none;
  outline: none;
  resize: none;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-primary);
  background: transparent;
  max-height: 120px;
  font-family: inherit;
}

.chat-input::placeholder {
  color: var(--text-muted);
}

.image-preview-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 10px;
}

.image-preview-item {
  position: relative;
}

.image-preview-thumb {
  width: 64px;
  height: 64px;
  object-fit: cover;
  border-radius: 10px;
  border: 1px solid var(--border);
}

.image-preview-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 2px solid white;
  background: var(--danger);
  color: white;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: transform 0.15s;
}

.image-preview-remove:hover {
  transform: scale(1.1);
}

.input-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 8px;
  margin-top: 2px;
}

.input-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.toolbar-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  padding: 6px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  transition: all 0.2s;
}

.toolbar-btn:hover {
  color: var(--primary);
  background: rgba(var(--primary-rgb), 0.08);
  transform: scale(1.05);
}

.model-selector {
  font-size: 12px;
  padding: 5px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-main);
  color: var(--text-primary);
  max-width: 180px;
  outline: none;
  cursor: pointer;
  transition: all 0.2s;
}

.model-selector:hover {
  border-color: var(--primary);
  background: var(--surface);
}

.input-hint {
  font-size: 12px;
  color: var(--text-muted);
}

.send-btn {
  border: none;
  background: var(--primary);
  color: white;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.15s;
  flex-shrink: 0;
}

.send-btn:hover:not(:disabled) {
  background: var(--primary-dark);
}

.send-btn:disabled {
  background: var(--border);
  cursor: not-allowed;
}

/* ===== 输出模式切换（纯对话 / 输出到笔记库） ===== */
.out-mode-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.out-mode-seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--bg-main);
  flex-shrink: 0;
}
.out-mode-seg button {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
  transition: all 0.15s;
}
.out-mode-seg button:hover { color: var(--text-primary); }
.out-mode-seg button.on { background: var(--primary); color: #fff; }
.out-path-input {
  flex: 1;
  min-width: 180px;
  max-width: 420px;
  font: inherit;
  font-size: 12px;
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-main);
  color: var(--text-primary);
  outline: none;
}
.out-path-input:focus { border-color: var(--primary); }
.out-mode-hint { font-size: 11.5px; }

/* ===== 任务条 ===== */
.task-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--warning-soft, rgba(245, 158, 11, 0.08));
  font-size: 12px;
  color: var(--text-secondary);
  flex-shrink: 0;
  flex-wrap: wrap;
}
.tb-label { font-weight: 600; color: var(--warning, #b45309); flex-shrink: 0; }
.tb-text { color: var(--text-primary); }
.tb-status {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--hover);
  color: var(--text-secondary);
  flex-shrink: 0;
}
.tb-status.st-in_progress { background: var(--primary-soft); color: var(--primary); }
.tb-status.st-paused { background: var(--hover); color: var(--text-muted); }
.tb-status.st-done { background: var(--success-soft, rgba(34, 197, 94, 0.12)); color: var(--success, #16a34a); }
.tb-run { font-size: 11.5px; }
.tb-sp { flex: 1; }
.task-open-btn { flex-shrink: 0; }

/* ===== 输出保存提示 ===== */
.saved-note-hint {
  padding: 6px 14px;
  font-size: 12px;
  color: var(--success, #16a34a);
  background: var(--success-soft, rgba(34, 197, 94, 0.08));
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.saved-note-hint a { color: var(--primary); text-decoration: underline; cursor: pointer; word-break: break-all; }

/* ===== 任务设置弹窗 ===== */
.chat-modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}
.chat-modal {
  width: 560px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 48px);
  background: var(--surface);
  border-radius: 12px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.chat-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.chat-modal-head h3 { margin: 0; font-size: 15px; }
.chat-modal-close {
  border: none;
  background: none;
  font-size: 16px;
  color: var(--text-muted);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 6px;
}
.chat-modal-close:hover { background: var(--hover); color: var(--text-primary); }
.chat-modal-body {
  padding: 14px 18px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.chat-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--border);
  flex-shrink: 0;
}
.cf-group { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
.cf-group label { font-size: 12px; color: var(--text-secondary); }
.cf-row { display: flex; gap: 12px; }
.cf-week { display: flex; flex-wrap: wrap; gap: 6px; }
.cf-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  cursor: pointer;
  color: var(--text-secondary);
}
.cf-chip:hover { border-color: var(--primary); color: var(--primary); }
.cf-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-secondary); cursor: pointer; }

/* ===== 工作区问答消息操作：沉淀到项目记忆 / 派发给其他智能体 ===== */
.msg-proj-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.msg-proj-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.msg-proj-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.msg-proj-btn:disabled { cursor: default; opacity: 0.75; }
.msg-proj-btn.done { border-color: transparent; background: rgba(34, 197, 94, 0.12); color: #15803d; opacity: 1; }
.msg-proj-note { font-size: 11px; color: var(--text-muted); }
.msg-proj-note.error { color: var(--danger); }
</style>
