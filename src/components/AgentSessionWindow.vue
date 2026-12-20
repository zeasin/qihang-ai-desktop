<!--
  AgentSessionWindow —— 智能体运行窗口（全局挂载，App.vue 里一份）
  派发给 Claude Code / DSH 的托管会话在主进程里跑，这里按 approver:event 实时呈现：
  - 顶部：状态（启动中/执行中/等待审批/已完成/失败/已中止）、标题、Agent、耗时、工作目录
  - 会话切换：同时派发过多个任务时，在标签条里切换
  - 转录：流式文本（Markdown）、思考过程、结构化工具调用（运行中/完成/失败，参数与结果可展开）、系统消息
  - 挂起审批：内联在窗口中，直接「允许一次 / 本会话放行 / 拒绝」，与飞书卡片、桌面通知走同一审批中心
  - 底部：停止任务 / 关闭窗口（关闭窗口不中止任务，后台继续执行，完成/失败照常通知）
-->
<template>
  <div v-if="showWindow" class="as-mask" @click.self="runs.closeWindow()">
    <div class="as-window" role="dialog" aria-label="智能体运行窗口">
      <div class="as-head">
        <div class="as-head-main">
          <span class="as-status" :class="statusKey">{{ statusText }}</span>
          <b class="as-title" :title="current?.title">{{ current?.title || '项目派发任务' }}</b>
          <span class="as-tag">{{ agentLabel }}</span>
          <span v-if="durationText" class="as-dur" title="从启动到结束的耗时">⏱ {{ durationText }}</span>
        </div>
        <button class="as-x" title="关闭窗口（任务继续在后台执行）" @click="runs.closeWindow()">
          <AppIcon name="x" :size="15" />
        </button>
      </div>

      <div class="as-sub">
        <span class="as-cwd" :title="current?.cwd || ''">工作目录：<code>{{ current?.cwd || '—' }}</code></span>
        <span v-if="current?.lastError" class="as-err-inline">错误：{{ current.lastError }}</span>
      </div>

      <!-- 多会话切换 -->
      <div v-if="runs.list.length > 1" class="as-tabs">
        <button
          v-for="s in runs.list"
          :key="s.id"
          class="as-tab"
          :class="{ on: s.id === runs.openId }"
          :title="s.title"
          @click="runs.openSession(s.id)"
        >
          <i class="as-dot" :class="dotClass(s)"></i>
          <span class="as-tab-title">{{ s.title || '项目派发任务' }}</span>
          <span class="as-tab-agent">{{ s.agent === 'dsh' ? 'DSH' : 'Claude' }}</span>
        </button>
      </div>

      <div ref="scrollEl" class="as-body" @scroll="onScroll">
        <div v-if="!runs.currentEntries.length" class="as-empty">
          {{ runs.currentRunning ? '等待智能体输出…' : '没有输出记录' }}
        </div>
        <template v-for="(e, i) in runs.currentEntries" :key="(e.id || 'e') + ':' + i">
          <!-- 工具调用：结构化卡片，running → done/error 原地更新 -->
          <div v-if="e.kind === 'tool'" class="as-tool" :class="e.tool?.status || 'running'">
            <div class="as-tool-head">
              <span class="as-tool-ic">{{ toolIcon(e.tool?.status) }}</span>
              <b class="as-tool-name">{{ e.tool?.name || '工具' }}</b>
              <span class="as-tool-status">{{ toolStatusText(e.tool?.status) }}</span>
            </div>
            <details v-if="e.tool?.args" class="as-tool-block" :open="e.tool.status === 'running'">
              <summary>参数</summary>
              <pre>{{ prettyArgs(e.tool.args) }}</pre>
            </details>
            <details v-if="e.tool?.result" class="as-tool-block" :open="e.tool.status === 'error'">
              <summary>{{ e.tool.status === 'error' ? '错误输出' : '执行结果' }}</summary>
              <pre>{{ e.tool.result }}</pre>
            </details>
          </div>

          <div v-else-if="e.kind === 'thinking'" class="as-thinking">
            <details>
              <summary>💭 思考过程（{{ (e.text || '').length }} 字）</summary>
              <pre>{{ e.text }}</pre>
            </details>
          </div>

          <div v-else-if="e.kind === 'system'" class="as-system">
            <details v-if="(e.text || '').length > 220">
              <summary>{{ e.text.slice(0, 140) }}…（点击展开）</summary>
              <pre>{{ e.text }}</pre>
            </details>
            <template v-else>{{ e.text }}</template>
          </div>

          <div v-else class="as-text markdown-body" v-html="renderMd(e.text)"></div>
        </template>

        <div v-if="runs.currentRunning" class="as-typing">
          <AppIcon name="loader" :size="13" class="as-spin" /> {{ liveHint }}
        </div>
      </div>

      <!-- 挂起审批：内联在窗口里，无需切去飞书 / 通知 -->
      <div v-if="runs.currentApprovals.length" class="as-approvals">
        <div v-for="a in runs.currentApprovals" :key="a.id" class="as-approval">
          <div class="as-approval-head">
            <b>等待审批：{{ a.tool }}</b>
            <span class="as-dim">{{ a.inputSummary }}</span>
          </div>
          <pre v-if="a.detail">{{ a.detail }}</pre>
          <div class="as-approval-actions">
            <button class="btn btn-primary btn-sm" :disabled="!!decidingId" @click="decide(a.id, 'allow_once')">允许一次</button>
            <button class="btn btn-secondary btn-sm" :disabled="!!decidingId" @click="decide(a.id, 'allow_session')">本会话放行该工具</button>
            <button class="btn btn-secondary btn-sm" :disabled="!!decidingId" @click="decide(a.id, 'deny')">拒绝</button>
          </div>
        </div>
      </div>

      <div v-if="actionError" class="as-error">❌ {{ actionError }}</div>

      <!-- 继续追问：受管会话在当前进程内存里，一轮结束后可接着派活；重启前的历史会话只读 -->
      <div v-if="current && current.resumable !== false" class="as-composer">
        <textarea
          v-model="followText"
          class="as-composer-input"
          rows="2"
          :disabled="currentRunning || sending"
          :placeholder="currentRunning ? '当前任务执行中，结束后可继续追问…' : '继续追问这个会话：Enter 发送，Shift+Enter 换行…'"
          @keydown.enter.exact.prevent="sendFollow"
        ></textarea>
        <button class="btn btn-primary btn-sm" :disabled="currentRunning || sending || !followText.trim()" @click="sendFollow">
          {{ sending ? '发送中…' : '继续追问' }}
        </button>
      </div>
      <div v-else-if="current" class="as-history-note">历史会话（应用重启前的运行记录，仅可回看，不能继续追问）</div>

      <div class="as-foot">
        <span class="as-foot-hint">关闭窗口不会中止智能体，它会继续在后台执行；完成或失败后会发飞书结果卡片和桌面通知。</span>
        <button v-if="runs.currentRunning" class="btn btn-secondary btn-sm" :disabled="aborting" @click="stopTask">
          {{ aborting ? '停止中…' : '停止任务' }}
        </button>
        <button class="btn btn-primary btn-sm" @click="runs.closeWindow()">关闭</button>
      </div>
    </div>
  </div>

  <!-- 全局悬浮入口：窗口关着、还有智能体在跑（或等审批）时固定右下角，点开回到运行窗口 -->
  <button v-if="!showWindow && runs.runningCount > 0" class="as-dock" title="打开智能体运行窗口" @click="runs.openLatestRunning()">
    <i class="as-dock-dot"></i>
    <span>智能体运行中</span>
    <b>{{ runs.runningCount }}</b>
  </button>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import AppIcon from '@/components/AppIcon.vue';
import { renderMarkdown } from '@/utils/md-render';
import { isLiveAgentStatus, useAgentRunsStore } from '@/stores/agent-runs';
import type { AgentRunSession } from '@/stores/agent-runs';

const runs = useAgentRunsStore();

const scrollEl = ref<HTMLElement | null>(null);
const stickBottom = ref(true);
const decidingId = ref('');
const aborting = ref(false);
const actionError = ref('');
const now = ref(Date.now());
const followText = ref('');
const sending = ref(false);

const current = computed(() => runs.current);
const currentRunning = computed(() => runs.currentRunning);
const showWindow = computed(() => runs.windowOpen && !!runs.openId);

const agentLabel = computed(() => (current.value?.agent === 'dsh' ? 'DSH · ACP' : 'Claude Code'));

const statusKey = computed(() => {
  if (runs.currentApprovals.length && currentRunning.value) return 'wait';
  const st = String(current.value?.status || 'starting');
  return st === 'idle' ? 'ok' : st === 'failed' ? 'err' : st === 'aborted' ? 'warn' : 'run';
});

const statusText = computed(() => {
  if (runs.currentApprovals.length && currentRunning.value) return '等待审批';
  const map: Record<string, string> = {
    starting: '启动中', running: '执行中', idle: '已完成', failed: '失败', aborted: '已中止',
  };
  const st = String(current.value?.status || 'starting');
  return map[st] || st;
});

const liveHint = computed(() => {
  if (runs.currentApprovals.length) return '等待审批决策后继续…';
  if (current.value?.status === 'starting') return '正在启动智能体…';
  return '智能体执行中…';
});

function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s ? `${m} 分 ${s} 秒` : `${m} 分`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

const durationText = computed(() => {
  const s = current.value;
  if (!s) return '';
  const started = Date.parse(s.createdAt);
  if (!Number.isFinite(started)) return '';
  const live = isLiveAgentStatus(s.status);
  const end = live ? now.value : (runs.endedAtOf(s.id) || Date.now());
  if (!live && !runs.endedAtOf(s.id)) return '';
  return fmtDuration(end - started);
});

function toolIcon(status?: string): string {
  return status === 'error' ? '✖' : status === 'done' ? '✔' : '⏳';
}

function toolStatusText(status?: string): string {
  return status === 'error' ? '失败' : status === 'done' ? '完成' : '运行中';
}

function prettyArgs(args?: string): string {
  if (!args) return '';
  try { return JSON.stringify(JSON.parse(args), null, 2); } catch { return args; }
}

function renderMd(text: string): string {
  const cleaned = String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!cleaned) return '';
  try { return renderMarkdown(cleaned); } catch { return ''; }
}

function dotClass(s: AgentRunSession): string {
  if ((runs.approvals[s.id]?.length || 0) > 0) return 'wait';
  return s.status === 'idle' ? 'ok' : s.status === 'failed' ? 'err' : s.status === 'aborted' ? 'warn' : 'run';
}

function onScroll() {
  const el = scrollEl.value;
  if (!el) return;
  stickBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
}

function scrollDown(force = false) {
  if (force) stickBottom.value = true;
  if (!stickBottom.value) return;
  nextTick(() => {
    const el = scrollEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

// 转录增长 / 状态变化 / 挂起审批变化时跟随到底部（用户上翻看历史时不抢滚动）
watch(
  () => {
    const arr = runs.currentEntries;
    const last = arr[arr.length - 1];
    return [
      runs.openId,
      arr.length,
      last ? (last.text || '').length : 0,
      last?.tool?.status || '',
      runs.currentApprovals.length,
      runs.current?.status || '',
    ].join('|');
  },
  () => scrollDown(),
);
watch(() => runs.openId, () => { actionError.value = ''; scrollDown(true); });
watch(() => runs.windowOpen, (open) => { if (open) scrollDown(true); });

async function decide(id: string, decision: 'allow_once' | 'allow_session' | 'deny') {
  if (!id || decidingId.value) return;
  decidingId.value = id;
  actionError.value = '';
  try {
    const res = await runs.decide(id, decision);
    if (!res?.ok) actionError.value = res?.error || '审批操作失败';
  } finally {
    decidingId.value = '';
  }
}

async function stopTask() {
  const s = current.value;
  if (!s || aborting.value) return;
  if (!confirm(`停止任务「${s.title || '项目派发任务'}」？`)) return;
  aborting.value = true;
  actionError.value = '';
  try {
    const res = await runs.abort(s.id);
    if (!res?.ok) actionError.value = res?.error || '停止失败';
  } finally {
    aborting.value = false;
  }
}

async function sendFollow() {
  const s = current.value;
  const text = followText.value.trim();
  if (!s || !text || currentRunning.value || sending.value) return;
  sending.value = true;
  actionError.value = '';
  try {
    const res = await runs.sendPrompt(s.id, text);
    if (res?.ok) {
      followText.value = '';
      scrollDown(true);
    } else {
      actionError.value = res?.error || '发送失败';
    }
  } finally {
    sending.value = false;
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && runs.windowOpen) runs.closeWindow();
}

let tickTimer: number | undefined;

onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  tickTimer = window.setInterval(() => {
    if (runs.windowOpen && runs.currentRunning) now.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  document.removeEventListener('keydown', onKeydown);
  if (tickTimer) window.clearInterval(tickTimer);
});
</script>

<style scoped>
.as-mask {
  position: fixed; inset: 0; z-index: 215;
  background: rgba(0, 0, 0, 0.42);
  display: flex; align-items: center; justify-content: center;
}
.as-window {
  width: min(920px, calc(100vw - 40px));
  height: min(780px, calc(100vh - 64px));
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.22);
  display: flex; flex-direction: column; min-height: 0; overflow: hidden;
}
.as-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 12px 16px 6px; flex-shrink: 0;
}
.as-head-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.as-title { font-size: 14px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 460px; }
.as-x { border: none; background: none; cursor: pointer; color: var(--text-muted); display: flex; padding: 2px; flex-shrink: 0; }
.as-x:hover { color: var(--text-primary); }
.as-status { font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; flex-shrink: 0; }
.as-status.run { color: var(--primary); background: var(--primary-soft); }
.as-status.ok { color: var(--success); background: var(--success-soft); }
.as-status.err { color: var(--danger); background: var(--danger-soft); }
.as-status.warn { color: var(--warning); background: var(--warning-soft); }
.as-status.wait { color: var(--warning); background: var(--warning-soft); }
.as-tag {
  font-size: 11px; padding: 1px 6px; border-radius: 4px;
  background: var(--bg-main); border: 1px solid var(--border); color: var(--text-secondary);
}
.as-dur { font-size: 11.5px; color: var(--text-muted); }
.as-sub { display: flex; align-items: center; gap: 12px; padding: 0 16px 8px; flex-shrink: 0; flex-wrap: wrap; }
.as-cwd { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.as-cwd code { font-family: var(--font-mono); font-size: 11px; }
.as-err-inline { font-size: 11.5px; color: var(--danger); }

.as-tabs { display: flex; gap: 6px; padding: 0 16px 8px; flex-shrink: 0; overflow-x: auto; }
.as-tab {
  display: flex; align-items: center; gap: 6px; max-width: 240px;
  border: 1px solid var(--border); background: var(--bg-main); color: var(--text-secondary);
  border-radius: 7px; padding: 4px 8px; font-size: 11.5px; cursor: pointer; flex-shrink: 0;
}
.as-tab.on { border-color: var(--primary); background: var(--primary-soft); color: var(--text-primary); }
.as-tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.as-tab-agent { font-size: 10px; color: var(--text-muted); flex-shrink: 0; }
.as-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; background: var(--text-muted); }
.as-dot.run { background: var(--warning); animation: as-pulse 1.4s ease-in-out infinite; }
.as-dot.wait { background: var(--warning); }
.as-dot.ok { background: var(--success); }
.as-dot.err { background: var(--danger); }
.as-dot.warn { background: var(--text-muted); }
@keyframes as-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }

.as-body {
  flex: 1; min-height: 0; overflow-y: auto;
  margin: 0 16px; padding: 10px 12px;
  border: 1px solid var(--border); border-radius: 9px; background: var(--bg-main);
  display: flex; flex-direction: column; gap: 8px;
}
.as-empty { color: var(--text-muted); font-size: 12px; padding: 18px 2px; }
.as-text { font-size: 12.5px; line-height: 1.65; color: var(--text-primary); word-break: break-word; }
.as-thinking details summary { cursor: pointer; font-size: 11.5px; color: var(--text-muted); }
.as-thinking pre {
  margin: 6px 0 0; white-space: pre-wrap; word-break: break-word;
  font-family: var(--font-mono); font-size: 11.5px; line-height: 1.55; color: var(--text-secondary);
}
.as-system { font-size: 11.5px; color: var(--text-muted); line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
.as-system details summary { cursor: pointer; }
.as-system pre { margin: 4px 0 0; white-space: pre-wrap; word-break: break-word; font-family: var(--font-mono); font-size: 11px; }

.as-tool {
  border: 1px solid var(--border); border-radius: 8px; background: var(--surface);
  padding: 7px 9px; display: flex; flex-direction: column; gap: 5px;
}
.as-tool.running { border-color: var(--primary); }
.as-tool.error { border-color: var(--danger); }
.as-tool-head { display: flex; align-items: center; gap: 6px; font-size: 12px; min-width: 0; }
.as-tool-ic { flex-shrink: 0; }
.as-tool-name { font-family: var(--font-mono); font-size: 11.5px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.as-tool-status { margin-left: auto; font-size: 10.5px; color: var(--text-muted); flex-shrink: 0; }
.as-tool.running .as-tool-status { color: var(--primary); }
.as-tool.done .as-tool-status { color: var(--success); }
.as-tool.error .as-tool-status { color: var(--danger); }
.as-tool-block summary { cursor: pointer; font-size: 11px; color: var(--text-secondary); }
.as-tool-block pre {
  margin: 5px 0 0; padding: 6px 8px; border-radius: 6px; background: var(--bg-main);
  white-space: pre-wrap; word-break: break-word; max-height: 200px; overflow: auto;
  font-family: var(--font-mono); font-size: 11px; line-height: 1.5; color: var(--text-primary);
}

.as-typing { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-muted); padding: 2px 0 4px; }
.as-spin { animation: as-rotate 1s linear infinite; }
@keyframes as-rotate { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

.as-approvals { display: flex; flex-direction: column; gap: 8px; padding: 10px 16px 0; flex-shrink: 0; max-height: 240px; overflow-y: auto; }
.as-approval {
  border: 1px solid var(--warning); border-radius: 9px;
  background: var(--warning-soft); padding: 8px 10px; display: flex; flex-direction: column; gap: 6px;
}
.as-approval-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; min-width: 0; }
.as-approval-head .as-dim { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; font-size: 11.5px; color: var(--text-secondary); }
.as-approval pre {
  margin: 0; white-space: pre-wrap; word-break: break-word; max-height: 130px; overflow: auto;
  background: var(--bg-main); border-radius: 6px; padding: 6px 8px;
  font-family: var(--font-mono); font-size: 11px; line-height: 1.5;
}
.as-approval-actions { display: flex; gap: 6px; flex-wrap: wrap; }

.as-error { padding: 6px 16px 0; font-size: 12px; color: var(--danger); flex-shrink: 0; }
.as-composer { display: flex; align-items: flex-end; gap: 8px; padding: 10px 16px 0; flex-shrink: 0; }
.as-composer-input {
  flex: 1; min-width: 0; resize: vertical; max-height: 140px;
  border: 1px solid var(--border); border-radius: 7px; background: var(--bg-main); color: var(--text-primary);
  font: inherit; font-size: 12.5px; line-height: 1.55; padding: 7px 10px; outline: none;
}
.as-composer-input:focus { border-color: var(--primary); }
.as-composer-input:disabled { opacity: 0.6; cursor: not-allowed; }
.as-history-note { padding: 10px 16px 0; font-size: 11.5px; color: var(--text-muted); flex-shrink: 0; }
.as-foot {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
  padding: 10px 16px 12px; flex-shrink: 0;
}
.as-foot-hint { margin-right: auto; font-size: 11.5px; color: var(--text-muted); line-height: 1.45; }

.as-dock {
  position: fixed; right: 18px; bottom: 18px; z-index: 180;
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 12px; border-radius: 999px; cursor: pointer;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-primary);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.16);
  font-size: 12px;
}
.as-dock:hover { border-color: var(--primary); background: var(--primary-soft); }
.as-dock b { font-size: 11px; padding: 0 5px; border-radius: 999px; background: var(--primary); color: #fff; }
.as-dock-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--warning); animation: as-pulse 1.4s ease-in-out infinite; }
</style>
