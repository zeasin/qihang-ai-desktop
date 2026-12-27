<!--
  ProjectChatPanel —— Coding 工作区页统一的对话详情面板（所有工作区问答记录都在同一个页面里看）
  - mode='app'：应用内 / 飞书产生的工作区问答，可继续追问（chat:* 实时流式事件）
  - mode='radar'：其他智能体采集来的会话，只读展示（含摘要、思考与工具调用），不提供继续对话
-->
<template>
  <div class="pj-conv">
    <div class="pj-conv-head">
      <button class="btn btn-secondary btn-sm" @click="$emit('close')">
        <AppIcon name="chevron-right" :size="12" style="transform: rotate(180deg);" /> 返回
      </button>
      <div class="pj-conv-title">
        <b>{{ title || (isRadar ? '会话记录' : '工作区问答') }}</b>
        <span v-if="!isRadar" class="pj-tag run">工作区问答</span>
        <span v-else class="pj-tag">{{ toolLabel }}</span>
        <span v-if="isRadar" class="pj-tag" title="其他智能体采集的对话不支持继续回答">仅查看</span>
        <span v-if="source === 'feishu'" class="pj-tag">飞书</span>
      </div>
      <span class="pj-dim pj-conv-dir" :title="projectDir">工作目录：<code>{{ projectDir }}</code></span>
    </div>

    <div class="pj-conv-scroll" ref="scrollEl">
      <div v-if="loading" class="pj-conv-empty pj-dim">加载中…</div>
      <template v-else>
        <div v-if="isRadar && summaryHtml" class="pj-conv-summary markdown-body">
          <div class="pj-conv-summary-title">会话摘要</div>
          <div v-html="summaryHtml"></div>
        </div>
        <div v-else-if="!displayMessages.length" class="pj-conv-empty pj-dim">
          {{ isRadar ? '该会话还没有采集到消息' : '还没有消息' }}
        </div>
        <div v-for="(msg, idx) in displayMessages" :key="idx" class="pj-msg" :class="msg.role">
          <div class="pj-msg-head">
            <b>{{ msg.role === 'user' ? '我' : 'AI 助理' }}</b>
            <span v-if="msg.time" class="pj-dim">{{ msg.time }}</span>
          </div>
          <details v-if="msg.thinking || (msg.tools && msg.tools.length)" class="pj-msg-thinking">
            <summary>
              💭
              <template v-if="msg.thinking">思考过程{{ msg.tools && msg.tools.length ? ' · ' : '' }}</template>
              <template v-if="msg.tools && msg.tools.length">{{ msg.tools.length }} 个工具调用</template>
            </summary>
            <pre v-if="msg.thinking">{{ msg.thinking }}</pre>
            <div v-for="(t, i) in (msg.tools || [])" :key="i" class="pj-tool-call">
              <div class="pj-tool-call-head">
                <span class="pj-tool-name">{{ t.name }}</span>
                <span class="pj-tool-status" :class="t.status">{{ t.status === 'error' ? '失败' : t.status === 'running' ? '运行中' : '完成' }}</span>
              </div>
              <pre v-if="t.args" class="pj-tool-block">{{ t.args }}</pre>
              <pre v-if="t.result" class="pj-tool-block">{{ t.result }}</pre>
            </div>
          </details>
          <div v-if="msg.content" class="pj-msg-body markdown-body"
               v-html="msg.role === 'user' ? formatUser(msg.content) : renderMd(msg.content)"></div>
          <div v-if="msg.role !== 'user' && msg.refs && msg.refs.length" class="pj-msg-refs">
            <div class="pj-msg-refs-title">参考了这些历史记录（{{ msg.refs.length }}）</div>
            <button
              v-for="(r, ri) in msg.refs"
              :key="ri"
              class="pj-ref"
              :title="r.snippet || ''"
              @click="$emit('open-ref', r)"
            >
              <span class="pj-ref-source" :class="r.mode">{{ r.sourceLabel }}</span>
              <span class="pj-ref-title">{{ r.title }}</span>
              <span v-if="r.time" class="pj-ref-time">{{ r.time }}</span>
            </button>
          </div>
          <div v-if="msg.role !== 'user' && msg.id && String(msg.content || '').trim() && !msg.live" class="pj-msg-actions">
            <button
              class="pj-mem-btn"
              :class="{ done: memoryState[msg.id] === 'done' }"
              :disabled="memoryState[msg.id] === 'saving' || memoryState[msg.id] === 'done'"
              @click="saveMemory(msg)"
            >{{ memoryState[msg.id] === 'saving' ? '沉淀中…' : memoryState[msg.id] === 'done' ? '✓ 已沉淀到项目记忆' : '沉淀到项目记忆' }}</button>
            <button class="pj-mem-btn" title="把这条线索整理成任务上下文摘要，派发给 Claude Code / DSH 等智能体执行" @click="dispatchMsg = msg">
              <AppIcon name="send" :size="12" /> 派发给其他智能体
            </button>
            <span v-if="memoryNote[msg.id]" class="pj-mem-note" :class="memoryState[msg.id]">{{ memoryNote[msg.id] }}</span>
          </div>
        </div>
        <div v-if="!isRadar && running" class="pj-conv-status">
          <i class="pj-dot run"></i>{{ status || 'AI 正在处理，离开本页也不会中断…' }}
        </div>
        <div v-if="error" class="pj-conv-error">❌ {{ error }}</div>
      </template>
    </div>

    <!-- 应用内 / 飞书工作区问答：可继续聊 -->
    <div v-if="!isRadar" class="pj-conv-dock">
      <div class="pj-chat-bar">
        <textarea
          v-model="input"
          class="pj-chat-input"
          rows="2"
          :disabled="running"
          placeholder="继续在这个工作区里查历史 / 理线索（只读，不改代码），Enter 发送，Shift+Enter 换行…"
          @keydown.enter.exact="onEnter"
        ></textarea>
        <button class="btn btn-primary btn-sm pj-chat-send" :disabled="!input.trim() || running" @click="send()">发送</button>
      </div>
    </div>
    <!-- 其他智能体采集的对话：只读，不提供继续对话 -->
    <div v-else class="pj-conv-readonly">
      <AppIcon name="message-square" :size="13" />
      该对话由 {{ toolLabel }} 采集，仅支持查看，不能在这里继续对话
    </div>

    <DispatchAgentModal
      v-if="dispatchMsg && dispatchMsg.id"
      :key="dispatchMsg.id"
      :project-id="projectId"
      :session-id="sessionId"
      :message-id="dispatchMsg.id"
      @close="dispatchMsg = null"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { marked } from 'marked';
import AppIcon from '@/components/AppIcon.vue';
import DispatchAgentModal from '@/components/DispatchAgentModal.vue';
import { cleanSummaryText } from '@/utils/summary-text';

marked.setOptions({ breaks: true, gfm: true });

const props = defineProps<{
  mode: 'app' | 'radar';
  sessionId: string;
  projectId: number;
  projectDir: string;
  /** radar 模式下为采集工具 id（claude-code / codex / pi …） */
  tool?: string;
  title?: string;
  source?: string;
  initialPrompt?: string;
}>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'changed'): void; (e: 'open-ref', ref: any): void }>();

const API: any = window.electronAPI;
const isRadar = computed(() => props.mode === 'radar');

const TOOL_LABELS: Record<string, string> = {
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = computed(() => TOOL_LABELS[String(props.tool || '')] || String(props.tool || ''));

// ========== app 模式：应用内 / 飞书工作区问答 ==========
const messages = ref<any[]>([]);
const loading = ref(true);
const running = ref(false);
const streamText = ref('');
const streamThinking = ref('');
const status = ref('');
const error = ref('');
const input = ref('');
const scrollEl = ref<HTMLElement | null>(null);
let sendingInitial = false;

// ========== radar 模式：其他智能体采集的会话（只读） ==========
const radarRows = ref<any[]>([]);
const radarInfo = ref<any>(null);

function parseTools(json: string): any[] {
  if (!json) return [];
  try { return JSON.parse(json) || []; } catch { return []; }
}

/** 雷达采集里一个助手回合会被切成多条（思考 / 工具 / 正文），阅读时合并成同一个块 */
const radarMessages = computed(() => {
  const out: any[] = [];
  for (const m of radarRows.value) {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'assistant' && m.role === 'assistant') {
      if (m.thinking) prev.thinking = prev.thinking ? `${prev.thinking}\n\n${m.thinking}` : m.thinking;
      if (m.content) prev.content = prev.content ? `${prev.content}\n\n${m.content}` : m.content;
      prev.tools = prev.tools.concat(parseTools(m.toolsJson));
    } else {
      out.push({
        role: m.role,
        time: fmtTs(m.ts),
        thinking: m.thinking || '',
        content: m.content || '',
        tools: parseTools(m.toolsJson),
      });
    }
  }
  return out;
});

const summaryHtml = computed(() => {
  const s = cleanSummaryText(radarInfo.value?.summary || '');
  if (!s) return '';
  try { return marked(s, { async: false }) as string; } catch { return escapeHtml(s); }
});

/** 统一渲染模型：app 模式用实时流；radar 模式用合并后的只读记录 */
const displayMessages = computed(() => {
  if (isRadar.value) return radarMessages.value;
  const list = messages.value.slice();
  if (streamText.value || streamThinking.value || error.value) {
    list.push({
      role: 'assistant',
      live: true,
      content: error.value ? '❌ ' + error.value : streamText.value,
      thinking: streamThinking.value,
      time: '',
      tools: [],
    });
  }
  return list;
});

function scrollToBottom() {
  nextTick(() => {
    if (scrollEl.value) scrollEl.value.scrollTop = scrollEl.value.scrollHeight;
  });
}

async function loadMessages() {
  try {
    const msgs = await API.chat.getMessages(props.sessionId);
    messages.value = (msgs || [])
      .filter((m: any) => m.role !== 'assistant' || String(m.content || '').trim())
      .map((m: any) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        thinking: m.thinking || '',
        time: fmtTime(m.created_at),
        tools: [],
        refs: Array.isArray(m.refs) ? m.refs : [],
      }));
  } catch { messages.value = []; }
  loading.value = false;
  scrollToBottom();
}

async function loadRadarMessages() {
  try {
    const [res, infoRes] = await Promise.all([
      API.radar.messages(props.tool, props.sessionId),
      API.radar.sessionInfo(props.tool, props.sessionId),
    ]);
    radarRows.value = res?.rows || [];
    radarInfo.value = infoRes?.info || null;
  } catch { radarRows.value = []; }
  loading.value = false;
  scrollToBottom();
}

function renderMd(content: string): string {
  if (!content) return '';
  // 剥掉注入型 system-reminder 块（外部工具用户消息里常见），避免原文噪音与原始 HTML
  const cleaned = String(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!cleaned) return '';
  try { return marked(cleaned) as string; } catch { return escapeHtml(cleaned).replace(/\n/g, '<br>'); }
}
function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}
function formatUser(text: string): string {
  const cleaned = String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return escapeHtml(cleaned || text).replace(/\n/g, '<br>');
}
function fmtTime(t: any): string {
  if (typeof t !== 'string' || t.length < 16) return '';
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return t.slice(0, 10) === today ? t.slice(11, 16) : `${t.slice(0, 10)} ${t.slice(11, 16)}`;
}
function fmtTs(ts: any): string {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function send(textArg?: string) {
  if (isRadar.value) return;
  const text = String(textArg !== undefined ? textArg : input.value).trim();
  if (!text || running.value) return;
  input.value = '';
  messages.value.push({ role: 'user', content: text, time: '', tools: [] });
  running.value = true;
  streamText.value = '';
  streamThinking.value = '';
  status.value = '准备中...';
  error.value = '';
  scrollToBottom();
  try {
    await API.chat.send(text, props.sessionId, props.projectDir, undefined, 'general');
  } catch (e: any) {
    running.value = false;
    error.value = e?.message || '发送失败';
    emit('changed');
  }
}

function onEnter(e: KeyboardEvent) {
  if (e.isComposing) return;
  e.preventDefault();
  send();
}

// ========== 结论沉淀到项目记忆（写进笔记库 qihang-work/项目记忆/<项目名>.md，下次对话自动带上） ==========
const memoryState = ref<Record<number, 'saving' | 'done' | 'error'>>({});
const memoryNote = ref<Record<number, string>>({});
/** 派发给其他智能体的答案（打开上下文摘要 / 启动弹窗） */
const dispatchMsg = ref<any>(null);
async function saveMemory(msg: any) {
  const id = Number(msg?.id);
  if (!id || !props.projectId || isRadar.value) return;
  memoryState.value = { ...memoryState.value, [id]: 'saving' };
  memoryNote.value = { ...memoryNote.value, [id]: '' };
  try {
    const res = await API.project.saveMemory({ workspaceId: props.projectId, sessionId: props.sessionId, messageId: id });
    if (res?.ok) {
      memoryState.value = { ...memoryState.value, [id]: 'done' };
      memoryNote.value = { ...memoryNote.value, [id]: res.already ? '这条结论已经在项目记忆里了' : '' };
      emit('changed');
    } else {
      memoryState.value = { ...memoryState.value, [id]: 'error' };
      memoryNote.value = { ...memoryNote.value, [id]: res?.error || '沉淀失败' };
    }
  } catch (e: any) {
    memoryState.value = { ...memoryState.value, [id]: 'error' };
    memoryNote.value = { ...memoryNote.value, [id]: e?.message || '沉淀失败' };
  }
}

const offEvents: Array<() => void> = [];
onMounted(async () => {
  if (isRadar.value) {
    await loadRadarMessages();
    return;
  }
  await loadMessages();
  for (const ch of ['chat:status', 'chat:delta', 'chat:thinking', 'chat:tool', 'chat:done', 'chat:error'] as const) {
    offEvents.push(API.on(ch, (data: any) => {
      if (String(data?.sessionId || '') !== props.sessionId) return;
      if (ch === 'chat:status') {
        running.value = true;
        error.value = '';
        status.value = data.text || '';
      } else if (ch === 'chat:delta') {
        if (!running.value) { running.value = true; streamText.value = ''; streamThinking.value = ''; }
        streamText.value += data.text || '';
        status.value = '';
        scrollToBottom();
      } else if (ch === 'chat:thinking') {
        if (!running.value) { running.value = true; streamText.value = ''; streamThinking.value = ''; }
        streamThinking.value += data.text || '';
        scrollToBottom();
      } else if (ch === 'chat:tool') {
        const label = String(data.name || '').startsWith('mcp__')
          ? '🔌 ' + String(data.name).replace(/^mcp__/, '').replace(/__/g, ' · ')
          : '🔧 ' + String(data.name || '');
        if (data.type === 'start') status.value = `${label} 正在执行`;
        else if (data.type === 'end') status.value = `${data.error ? '❌' : '✅'} ${label} ${data.error ? '失败' : '完成'}`;
        scrollToBottom();
      } else if (ch === 'chat:done') {
        running.value = false;
        streamText.value = '';
        streamThinking.value = '';
        status.value = '';
        void loadMessages();
        emit('changed');
      } else if (ch === 'chat:error') {
        running.value = false;
        error.value = String(data.text || '未知错误');
        emit('changed');
      }
    }));
  }
  if (props.initialPrompt && !sendingInitial) {
    sendingInitial = true;
    send(props.initialPrompt);
  }
});
onUnmounted(() => { offEvents.forEach(fn => fn()); });
</script>
