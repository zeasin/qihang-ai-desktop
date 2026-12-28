<!--
  AgentRunPanel —— Coding 工作区页内嵌的智能体开发对话面板（右侧详情区）
  派发给 Claude Code / DSH 的托管会话在主进程里跑，这里按 approver:event 实时呈现：
  - 顶部：状态（启动中/执行中/等待审批/已完成/失败/已中止）、标题、Agent、耗时、工作目录
  - 会话切换：同时派发过多个任务时，在标签条里切换（切换即更新 /project?run=id）
  - 转录：流式文本（Markdown）、思考过程、结构化工具调用（运行中/完成/失败，参数与结果可展开）、系统消息、图片
  - 挂起审批：内联在面板里，直接「允许一次 / 本会话放行 / 拒绝」
  - 底部：停止任务 / 返回工作区；支持粘贴截图与复制图片
-->
<template>
  <div class="run-panel">
      <div class="as-head">
        <div class="as-head-main">
          <span class="as-status" :class="statusKey">{{ statusText }}</span>
          <b class="as-title" :title="current?.title">{{ current?.title || '工作区派发任务' }}</b>
          <span class="as-tag">{{ agentLabel }}</span>
          <span v-if="durationText" class="as-dur" title="从启动到结束的耗时">⏱ {{ durationText }}</span>
        </div>
        <div class="as-head-actions">
          <button class="as-new" title="新建开发对话任务" @click="$emit('new')">
            <AppIcon name="plus" :size="12" />新建开发对话
          </button>
          <button class="as-back" title="返回工作区时间线" @click="$emit('close')">
            <AppIcon name="chevron-left" :size="14" />返回项目
          </button>
        </div>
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
          <span class="as-tab-title">{{ s.title || '工作区派发任务' }}</span>
          <span class="as-tab-agent">{{ s.agent === 'dsh' ? 'DSH' : 'Claude' }}</span>
        </button>
      </div>

      <div ref="scrollEl" class="as-body" @scroll="onScroll">
        <div v-if="!runs.currentEntries.length" class="as-empty">
          {{ !current ? '正在读取运行记录…' : runs.currentRunning ? '等待智能体输出…' : '没有输出记录' }}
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
            <div v-if="e.images?.length" class="as-user-images">
              <div v-for="(img, ii) in e.images" :key="ii" class="as-user-image">
                <img
                  :src="imgSrc(img)"
                  class="as-user-image-thumb"
                  title="点击复制图片"
                  @click="copyImage(img, entryImgKey(e, ii))"
                />
                <button class="as-copy-img" type="button" :title="'复制这张图片到剪贴板'" @click="copyImage(img, entryImgKey(e, ii))">
                  <AppIcon :name="copiedImageKey === entryImgKey(e, ii) ? 'check' : 'copy'" :size="11" />
                  {{ copiedImageKey === entryImgKey(e, ii) ? '已复制' : '复制图片' }}
                </button>
              </div>
            </div>
          </div>

          <div v-else class="as-text markdown-body" v-html="renderMd(e.text)" @click="onTextClick"></div>
        </template>

        <div v-if="runs.currentRunning" class="as-typing">
          <AppIcon name="loader" :size="13" class="as-spin" /> {{ liveHint }}
        </div>
      </div>

      <!-- 挂起交互：计划审批 / 提问 / 权限审批内联在窗口里，无需切去手机 / 飞书 / 通知 -->
      <div v-if="runs.currentPlans.length || runs.currentQuestions.length || runs.currentApprovals.length" class="as-approvals">
        <!-- ExitPlanMode：计划审批 -->
        <div v-for="p in runs.currentPlans" :key="'plan-' + p.pid" class="as-approval as-plan">
          <div class="as-approval-head">
            <b>📋 Claude 提交了执行计划 · 待确认</b>
          </div>
          <div class="as-plan-body markdown-body" v-html="renderMd(p.plan || '（计划内容见上方输出）')"></div>
          <div class="as-approval-actions">
            <button class="btn btn-primary btn-sm" :disabled="!!decidingId" @click="planAction(p, true)">批准并执行</button>
            <button class="btn btn-secondary btn-sm" :disabled="!!decidingId" @click="planAction(p, false)">不批准，继续完善</button>
          </div>
        </div>

        <!-- AskUserQuestion：选择题 -->
        <div v-for="q in runs.currentQuestions" :key="'q-' + q.qid" class="as-approval as-question">
          <template v-for="(item, qi) in q.questions" :key="qi">
            <div class="as-approval-head">
              <b>{{ item.header || ('问题 ' + (qi + 1)) }}</b>
              <span v-if="item.multiSelect" class="as-dim">可多选</span>
            </div>
            <div class="as-question-text">{{ item.question }}</div>
            <div class="as-q-options">
              <button
                v-for="(opt, oi) in item.options"
                :key="oi"
                type="button"
                class="as-q-option"
                :class="{ on: questionSelected(q, qi).includes(opt.label) }"
                :disabled="!!decidingId"
                @click="questionOption(q, qi, oi)"
              >
                <b>{{ opt.label }}</b>
                <span v-if="opt.description">{{ opt.description }}</span>
              </button>
            </div>
            <div class="as-approval-actions">
              <button
                v-if="q.questions.length > 1 || item.multiSelect"
                class="btn btn-primary btn-sm"
                :disabled="!!decidingId || !questionSelected(q, qi).length"
                @click="questionConfirm(q, qi)"
              >确认本题选择</button>
              <button class="btn btn-secondary btn-sm" :disabled="!!decidingId" @click="questionSkip(q, qi)">跳过本题</button>
            </div>
          </template>
          <div class="as-approval-actions">
            <button class="btn btn-secondary btn-sm" :disabled="!!decidingId" @click="questionCancel(q)">取消提问，让 Claude 自行判断</button>
          </div>
        </div>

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
        <div
          class="as-composer-box"
          :class="{ focus: composerFocus, disabled: currentRunning || sending }"
          @dragover.prevent
          @drop.prevent="onDropFiles"
        >
          <div v-if="pendingImages.length" class="as-pending-images">
            <div v-for="(img, i) in pendingImages" :key="i" class="as-pending-item">
              <img :src="imgSrc(img)" class="as-pending-thumb" />
              <button class="as-pending-remove" type="button" title="移除图片" :disabled="sending" @click="removePendingImage(i)">×</button>
            </div>
            <span class="as-pending-count">{{ pendingImages.length }} 张图片待发送</span>
          </div>
          <textarea
            v-model="followText"
            class="as-composer-input"
            rows="2"
            :disabled="currentRunning || sending"
            :placeholder="currentRunning ? '当前任务执行中，结束后可继续追问…' : '继续追问这个会话：可 Ctrl+V 粘贴截图，Enter 发送，Shift+Enter 换行…'"
            @focus="composerFocus = true"
            @blur="composerFocus = false"
            @paste="handlePaste"
            @keydown.enter.exact.prevent="sendFollow"
          ></textarea>
          <div class="as-composer-bar">
            <button class="as-tool-btn" type="button" title="添加图片（也可以直接 Ctrl+V 粘贴截图 / 复制的图片）" :disabled="currentRunning || sending" @click="pickImageFile">
              <AppIcon name="image" :size="13" /><span>添加图片</span>
            </button>
            <input ref="fileInputEl" type="file" accept="image/*" multiple style="display:none" @change="onFilePick" />
            <span class="as-composer-tip">支持 Ctrl+V 粘贴截图或复制图片</span>
            <button class="btn btn-primary btn-sm" :disabled="currentRunning || sending || (!followText.trim() && !pendingImages.length)" @click="sendFollow">
              {{ sending ? '发送中…' : '继续追问' }}
            </button>
          </div>
        </div>
      </div>
      <div v-else-if="current" class="as-history-note">
        <span>历史会话（应用重启前的运行记录，仅可回看，不能继续追问）</span>
        <button class="btn btn-primary btn-sm" type="button" :disabled="restarting || !(current.agent === 'claude' && current.externalId)" :title="restartTip" @click="restartSession">
          {{ restarting ? '重启中…' : '重启会话' }}
        </button>
      </div>

      <div class="as-foot">
        <span class="as-foot-hint">返回工作区不会中止智能体，它会继续在后台执行；完成或失败后会发飞书结果卡片和桌面通知。</span>
        <button v-if="runs.currentRunning" class="btn btn-secondary btn-sm" :disabled="aborting" @click="stopTask">
          {{ aborting ? '停止中…' : '停止任务' }}
        </button>
        <button class="btn btn-primary btn-sm" @click="$emit('close')">返回工作区</button>
      </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import AppIcon from '@/components/AppIcon.vue';
import { renderMarkdown } from '@/utils/md-render';
import { isLiveAgentStatus, useAgentRunsStore } from '@/stores/agent-runs';
import type { AgentRunEntry, AgentRunImage, AgentRunPlan, AgentRunQuestion, AgentRunSession } from '@/stores/agent-runs';

const API: any = (window as any).electronAPI;
const props = defineProps<{ sessionId: string }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'new'): void }>();
const runs = useAgentRunsStore();

const scrollEl = ref<HTMLElement | null>(null);
const stickBottom = ref(true);
const decidingId = ref('');
const aborting = ref(false);
const restarting = ref(false);
const actionError = ref('');
const now = ref(Date.now());
const followText = ref('');
const sending = ref(false);
const composerFocus = ref(false);
const pendingImages = ref<AgentRunImage[]>([]);
const fileInputEl = ref<HTMLInputElement | null>(null);
const copiedImageKey = ref('');
const MAX_PENDING_IMAGES = 6;

const current = computed(() => runs.current);
const currentRunning = computed(() => runs.currentRunning);
const restartTip = computed(() =>
  current.value?.agent === 'claude' && current.value?.externalId
    ? '用原 Claude 会话 ID 重新拉起进程，重启后可继续追问'
    : '该会话缺少可恢复的会话 ID，无法重启',
);

// 传入的会话变化（进入面板 / 标签切换）→ 聚焦并加载对应转录
watch(
  () => props.sessionId,
  (id) => {
    if (!id) return;
    if (runs.openId !== id) runs.openSession(id, undefined, { navigate: false });
    actionError.value = '';
    followText.value = '';
    nextTick(() => scrollDown(true));
  },
  { immediate: true },
);

const agentLabel = computed(() => (current.value?.agent === 'dsh' ? 'DSH · ACP' : 'Claude Code'));

async function restartSession() {
  const id = current.value?.id;
  if (!id || restarting.value) return;
  restarting.value = true;
  actionError.value = '';
  const res = await runs.restartSession(id);
  if (!res.ok) actionError.value = res.error || '重启会话失败';
  restarting.value = false;
  if (res.ok) nextTick(() => scrollDown(true));
}

const hasPendingAnswer = computed(() => runs.currentPlans.length > 0 || runs.currentQuestions.length > 0);

const statusKey = computed(() => {
  if (hasPendingAnswer.value || (runs.currentApprovals.length && currentRunning.value)) return 'wait';
  const st = String(current.value?.status || 'starting');
  return st === 'idle' ? 'ok' : st === 'failed' ? 'err' : st === 'aborted' ? 'warn' : 'run';
});

const statusText = computed(() => {
  if (hasPendingAnswer.value) return '等待回答';
  if (runs.currentApprovals.length && currentRunning.value) return '等待审批';
  const map: Record<string, string> = {
    starting: '启动中', running: '执行中', idle: '已完成', failed: '失败', aborted: '已中止',
  };
  const st = String(current.value?.status || 'starting');
  return map[st] || st;
});

const liveHint = computed(() => {
  if (hasPendingAnswer.value) return '等待你的选择后继续…';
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
  if (runs.hasPendingAction(s.id)) return 'wait';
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
      runs.currentPlans.length,
      runs.currentQuestions.length,
      runs.current?.status || '',
    ].join('|');
  },
  () => scrollDown(),
);
watch(() => runs.openId, () => { actionError.value = ''; scrollDown(true); });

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

async function runDevAction(key: string, value: Record<string, any>) {
  if (!key || decidingId.value) return;
  decidingId.value = key;
  actionError.value = '';
  try {
    const res = await runs.devAction(value);
    if (!res?.ok) actionError.value = res?.error || '操作失败';
  } finally {
    decidingId.value = '';
  }
}
function planAction(p: AgentRunPlan, allow: boolean) {
  return runDevAction(p.pid, { act: allow ? 'dev_plan_ok' : 'dev_plan_no', pid: p.pid, sid: p.sessionId });
}
function questionSelected(q: AgentRunQuestion, qi: number): string[] {
  return (q.selected && q.selected[qi]) || [];
}
function questionOption(q: AgentRunQuestion, qi: number, oi: number) {
  return runDevAction(q.qid, { act: 'dev_q_opt', qid: q.qid, qi, oi, sid: q.sessionId });
}
function questionConfirm(q: AgentRunQuestion, qi: number) {
  return runDevAction(q.qid, { act: 'dev_q_done', qid: q.qid, qi, sid: q.sessionId });
}
function questionSkip(q: AgentRunQuestion, qi: number) {
  return runDevAction(q.qid, { act: 'dev_q_skip', qid: q.qid, qi, sid: q.sessionId });
}
function questionCancel(q: AgentRunQuestion) {
  return runDevAction(q.qid, { act: 'dev_q_cancel', qid: q.qid, sid: q.sessionId });
}

async function stopTask() {
  const s = current.value;
  if (!s || aborting.value) return;
  if (!confirm(`停止任务「${s.title || '工作区派发任务'}」？`)) return;
  aborting.value = true;
  actionError.value = '';
  try {
    const res = await runs.abort(s.id);
    if (!res?.ok) actionError.value = res?.error || '停止失败';
  } finally {
    aborting.value = false;
  }
}

// ========== 图片：粘贴截图 / 添加图片 / 复制图片 ==========
function imgSrc(img: AgentRunImage): string {
  return `data:${img.mimeType};base64,${img.data}`;
}
function entryImgKey(e: AgentRunEntry, idx: number): string {
  return `${e.ts}|${idx}|${(e.images?.[idx]?.data || '').length}`;
}
function readImageFile(file: File): Promise<AgentRunImage | null> {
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
async function addImageFiles(files: File[]) {
  const room = MAX_PENDING_IMAGES - pendingImages.value.length;
  if (room <= 0) { actionError.value = `一次最多附带 ${MAX_PENDING_IMAGES} 张图片`; return; }
  const picked = files.filter((f) => f.type.startsWith('image/')).slice(0, room);
  if (!picked.length) return;
  const imgs = (await Promise.all(picked.map(readImageFile))).filter(Boolean) as AgentRunImage[];
  if (imgs.length) pendingImages.value.push(...imgs);
  if (files.filter((f) => f.type.startsWith('image/')).length > room) {
    actionError.value = `一次最多附带 ${MAX_PENDING_IMAGES} 张图片，多余的已忽略`;
  }
}
function handlePaste(event: ClipboardEvent) {
  const items = event.clipboardData?.items;
  if (!items || currentRunning.value || sending.value) return;
  const files: File[] = [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    event.preventDefault();
    void addImageFiles(files);
  }
}
function onDropFiles(event: DragEvent) {
  if (currentRunning.value || sending.value) return;
  const files = Array.from(event.dataTransfer?.files || []);
  if (files.some((f) => f.type.startsWith('image/'))) void addImageFiles(files);
}
function pickImageFile() {
  if (currentRunning.value || sending.value) return;
  fileInputEl.value?.click();
}
function onFilePick(event: Event) {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) void addImageFiles(Array.from(input.files));
  input.value = '';
}
function removePendingImage(index: number) {
  pendingImages.value.splice(index, 1);
}
async function blobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return blob;
  ctx.drawImage(bitmap, 0, 0);
  return await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b || blob), 'image/png'));
}
async function writeImageToClipboard(img: AgentRunImage): Promise<boolean> {
  // 桌面端优先走主进程 Electron clipboard（file:// 下也可靠）
  try {
    if (API?.app?.copyImage) {
      const res = await API.app.copyImage({ mimeType: img.mimeType, data: img.data });
      if (res?.ok) return true;
    }
  } catch { /* 回退到浏览器 Clipboard API */ }
  try {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return false;
    const bytes = Uint8Array.from(atob(img.data), (c) => c.charCodeAt(0));
    const png = await blobToPng(new Blob([bytes], { type: img.mimeType }));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return true;
  } catch {
    return false;
  }
}
async function copyImage(img: AgentRunImage, key: string) {
  actionError.value = '';
  const ok = await writeImageToClipboard(img);
  if (!ok) { actionError.value = '复制图片失败：系统剪贴板不可用'; return; }
  copiedImageKey.value = key;
  window.setTimeout(() => { if (copiedImageKey.value === key) copiedImageKey.value = ''; }, 1800);
}
/** 点击 AI 内容里的图片也可以复制（支持 data URL；外链图片尝试拉取转 PNG） */
async function onTextClick(event: MouseEvent) {
  const el = (event.target as HTMLElement | null)?.closest?.('img') as HTMLImageElement | null;
  if (!el?.src) return;
  if (el.src.startsWith('data:')) {
    const m = el.src.match(/^data:([^;]+);base64,(.*)$/);
    if (m) {
      const ok = await writeImageToClipboard({ mimeType: m[1], data: m[2] });
      if (!ok) actionError.value = '复制图片失败';
      return;
    }
  }
  try {
    const resp = await fetch(el.src);
    const blob = await resp.blob();
    if (!blob.type.startsWith('image/')) return;
    const png = await blobToPng(blob);
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) { actionError.value = '复制图片失败'; return; }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  } catch {
    actionError.value = '复制图片失败';
  }
}

async function sendFollow() {
  const s = current.value;
  const text = followText.value.trim();
  const imgs = pendingImages.value.slice();
  if (!s || (!text && !imgs.length) || currentRunning.value || sending.value) return;
  sending.value = true;
  actionError.value = '';
  try {
    const res = await runs.sendPrompt(s.id, text, imgs);
    if (res?.ok) {
      followText.value = '';
      pendingImages.value = [];
      scrollDown(true);
    } else {
      actionError.value = res?.error || '发送失败';
    }
  } finally {
    sending.value = false;
  }
}

let tickTimer: number | undefined;

onMounted(() => {
  tickTimer = window.setInterval(() => {
    if (currentRunning.value) now.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  if (tickTimer) window.clearInterval(tickTimer);
});
</script>

<style scoped>
.run-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-main);
}
.as-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 20px 6px; flex-shrink: 0;
  background: var(--surface); border-bottom: 1px solid var(--border);
  padding-bottom: 8px;
}
.as-head-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.as-title { font-size: 13.5px; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 720px; }
.as-head-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.as-new {
  display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary);
  border-radius: 8px; padding: 4px 9px; font: inherit; font-size: 12px; cursor: pointer;
  transition: all 0.15s;
}
.as-new:hover { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.as-back {
  display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary);
  border-radius: 8px; padding: 4px 9px 4px 6px; font: inherit; font-size: 12px; cursor: pointer;
  transition: all 0.15s;
}
.as-back:hover { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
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

.as-approvals { display: flex; flex-direction: column; gap: 8px; padding: 10px 16px 0; flex-shrink: 0; max-height: 46vh; overflow-y: auto; }
.as-approval {
  border: 1px solid var(--warning); border-radius: 9px;
  background: var(--warning-soft); padding: 8px 10px; display: flex; flex-direction: column; gap: 6px;
}
.as-approval.as-plan, .as-approval.as-question { border-color: var(--primary); background: var(--primary-soft); }
.as-plan-body {
  max-height: 200px; overflow-y: auto; background: var(--surface); border-radius: 6px;
  padding: 6px 8px; font-size: 12px; line-height: 1.6;
}
.as-question-text { font-size: 12.5px; font-weight: 600; color: var(--text-primary); line-height: 1.5; }
.as-q-options { display: flex; flex-direction: column; gap: 5px; }
.as-q-option {
  display: flex; flex-direction: column; align-items: flex-start; gap: 2px;
  border: 1px solid var(--border); border-radius: 7px; background: var(--surface);
  padding: 6px 9px; text-align: left; font: inherit; font-size: 12px; color: var(--text-primary); cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.as-q-option b { font-weight: 600; }
.as-q-option span { font-size: 11px; color: var(--text-secondary); line-height: 1.45; }
.as-q-option:hover:not(:disabled) { border-color: var(--primary); }
.as-q-option.on { border-color: var(--primary); background: var(--primary-soft); }
.as-q-option:disabled { opacity: 0.6; cursor: default; }
.as-approval-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; min-width: 0; }
.as-approval-head .as-dim { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; font-size: 11.5px; color: var(--text-secondary); }
.as-approval pre {
  margin: 0; white-space: pre-wrap; word-break: break-word; max-height: 130px; overflow: auto;
  background: var(--bg-main); border-radius: 6px; padding: 6px 8px;
  font-family: var(--font-mono); font-size: 11px; line-height: 1.5;
}
.as-approval-actions { display: flex; gap: 6px; flex-wrap: wrap; }

.as-error { padding: 6px 16px 0; font-size: 12px; color: var(--danger); flex-shrink: 0; }
.as-composer { flex-shrink: 0; padding: 10px 20px 0; }
.as-composer-box {
  display: flex; flex-direction: column; gap: 6px;
  padding: 8px 10px 7px; border: 1px solid var(--border); border-radius: 10px;
  background: var(--surface); transition: border-color 0.15s, box-shadow 0.15s;
}
.as-composer-box.focus { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.as-composer-box.disabled { opacity: 0.75; }
.as-composer-input {
  width: 100%; box-sizing: border-box; flex: none; resize: vertical; max-height: 140px;
  border: none; background: transparent; color: var(--text-primary);
  font: inherit; font-size: 12.5px; line-height: 1.6; padding: 2px; outline: none;
}
.as-composer-input::placeholder { color: var(--text-muted); }
.as-composer-input:disabled { cursor: not-allowed; }
.as-composer-bar { display: flex; align-items: center; gap: 8px; }
.as-tool-btn {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 8px;
  border: 1px solid var(--border); border-radius: 7px; background: var(--bg-main);
  color: var(--text-secondary); font: inherit; font-size: 11.5px; cursor: pointer; transition: all 0.15s;
}
.as-tool-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.as-tool-btn:disabled { opacity: 0.55; cursor: default; }
.as-composer-tip { margin-right: auto; font-size: 11px; color: var(--text-muted); }
.as-pending-images { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.as-pending-item {
  position: relative; width: 52px; height: 52px; border-radius: 8px; overflow: hidden;
  border: 1px solid var(--border); background: var(--bg-main); flex-shrink: 0;
}
.as-pending-thumb { width: 100%; height: 100%; object-fit: cover; display: block; }
.as-pending-remove {
  position: absolute; top: 2px; right: 2px; width: 16px; height: 16px; border: none; border-radius: 50%;
  background: rgba(15, 23, 42, 0.65); color: #fff; font-size: 11px; line-height: 1; cursor: pointer;
  display: flex; align-items: center; justify-content: center; padding: 0;
}
.as-pending-remove:disabled { opacity: 0.5; cursor: default; }
.as-pending-count { font-size: 11px; color: var(--text-muted); }
.as-user-images { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.as-user-image { display: inline-flex; flex-direction: column; align-items: flex-start; gap: 3px; }
.as-user-image-thumb {
  max-width: 260px; max-height: 200px; border-radius: 8px; border: 1px solid var(--border);
  cursor: pointer; display: block; object-fit: contain; background: var(--surface); transition: border-color 0.15s;
}
.as-user-image-thumb:hover { border-color: var(--primary); }
.as-copy-img {
  display: inline-flex; align-items: center; gap: 3px; border: none; background: transparent; padding: 0 2px;
  color: var(--text-muted); font: inherit; font-size: 10.5px; cursor: pointer;
}
.as-copy-img:hover { color: var(--primary); }
.as-text :deep(img) { max-width: 100%; border-radius: 8px; cursor: pointer; }
.as-history-note { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 20px 0; font-size: 11.5px; color: var(--text-muted); flex-shrink: 0; }
.as-foot {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
  padding: 10px 20px 12px; flex-shrink: 0;
}
.as-foot-hint { margin-right: auto; font-size: 11.5px; color: var(--text-muted); line-height: 1.45; }
</style>
