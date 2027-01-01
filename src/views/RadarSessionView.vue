<!--
  RadarSessionView —— 雷达会话详情页（独立页面，从雷达页会话行进入）
  全页浏览单个会话的对话记录 / 状态时间线；会话活跃时状态徽标实时更新。
-->
<template>
  <div class="rsession-view">
    <!-- 头部 -->
    <div class="content-header">
      <div class="sh-left">
        <button class="btn btn-secondary btn-sm back-btn" title="返回" @click="goBack">
          <AppIcon name="chevron-right" :size="13" style="transform: rotate(180deg);" />
        </button>
        <div class="sh-info">
          <h1 class="sh-title">{{ title }}</h1>
          <div class="sh-sub text-muted">
            <span class="tool-tag">{{ toolLabel(tool) }}</span>
            <span v-if="originalTitleText" class="sh-orig" :title="`原标题：${originalTitleText}`">原标题：{{ originalTitleText }}</span>
            <span class="badge" :class="state === 'running' ? 'badge-primary' : 'badge-gray'">
              {{ state === 'running' ? '活跃' : '历史' }}
            </span>
            <span v-if="info?.frozen" class="badge badge-gray">冻结</span>
            <span v-if="info?.muted" class="badge badge-gray">无价值</span>
            <span v-if="projectDir" class="sh-dir" :title="projectDir">{{ projectDir }}</span>
            <span v-if="dialogueTotal" :title="'对话条数 = 用户消息 + AI 正文回复（不含思考过程与工具调用记录）'">{{ dialogueTotal }} 条对话<template v-if="userMsgCount"> · {{ userMsgCount }} 轮提问</template></span>
          </div>
        </div>
      </div>
      <div class="header-actions">
        <div class="seg">
          <button class="seg-btn" :class="{ on: tab === 'messages' }" @click="tab = 'messages'">对话记录</button>
          <button v-if="!isMengTide" class="seg-btn" :class="{ on: tab === 'timeline' }" @click="tab = 'timeline'">状态时间线</button>
        </div>
        <button v-if="info" class="btn btn-secondary btn-sm rs-act" :disabled="!!acting" title="把这份 AI 会话摘要记为待办（写入笔记库待办清单）" @click="makeTodo">
          {{ acting === 'todo' ? '记录中…' : '记为待办' }}
        </button>
        <button v-if="info" class="btn btn-primary btn-sm rs-act" :disabled="!!acting" title="以这份摘要新建工作项（已归入过会直接打开），继续出计划 / 交智能体推进" @click="makeWorkItem">
          {{ acting === 'work' ? '处理中…' : '归入工作项' }}
        </button>
        <button v-if="info" class="btn btn-secondary btn-sm rs-act" :disabled="regening" title="免门槛重新全文提炼 AI 摘要，完成后自动更新" @click="regenSummary">
          {{ regening ? '重摘中…' : '重新生成摘要' }}
        </button>
        <button v-if="info && !isMengTide" class="btn btn-secondary btn-sm" :title="info.muted ? '取消标记，恢复参与摘要与检索' : '标记为无价值：退出 AI 摘要与检索（问雷达/MCP），可随时取消'" @click="toggleMute">
          {{ info.muted ? '取消无价值' : '标记无价值' }}
        </button>
        <button v-if="info && !info.frozen && !isMengTide" class="btn btn-secondary btn-sm" :disabled="freezing" title="存档后自动生成 AI 摘要，并暂停正文采集" @click="archive">
          {{ freezing ? '已存档' : '存档' }}
        </button>
      </div>
    </div>

    <!-- 正文：居中阅读列 -->
    <div ref="bodyRef" class="rsession-body">
      <div v-if="actionTip" class="rs-act-tip" :class="{ err: actionErr }">{{ actionTip }}</div>
      <!-- 状态说明 / 空态 -->
      <div v-if="tab === 'messages' && !messages.length && !loading" class="msg-col">
        <div v-if="!info" class="state-note">
          <p class="text-muted">会话不存在或链接无效（可能来自旧版页面）。</p>
          <button class="btn btn-secondary btn-sm" @click="goBack">返回雷达</button>
        </div>
        <div v-else-if="info.frozen" class="state-note">
          <p class="text-muted">
            🧊 该会话已<b>冻结</b>（手动存档，或超过 30 天无活跃自动暂停采集），正文不再采集。
            已存档的会话会自动生成 AI 摘要。解冻后下一轮会重新采集完整对话。
          </p>
          <button class="btn btn-primary btn-sm" :disabled="unfreezing" @click="unfreeze">
            {{ unfreezing ? '已解冻，采集中…' : '解冻并重新采集' }}
          </button>
          <span v-if="unfreezeTip" class="text-muted" style="font-size:12px;">{{ unfreezeTip }}</span>
        </div>
        <div v-else class="state-note">
          <p class="text-muted">
            {{ isMengTide ? '本机没有这段对话的原始消息（可能来自其他电脑同步来的摘要，原始对话留在对应电脑上）。' : '元数据已入档，正文还没有采集到——可能采集仍在进行中（稍后刷新），或源会话本身没有对话内容。' }}
          </p>
          <button class="btn btn-secondary btn-sm" @click="reload">重新加载</button>
        </div>
      </div>

      <div v-else-if="tab === 'messages'" class="msg-col">
        <!-- AI 会话摘要（实时暂存稿 + 闭合定稿；状态行显示覆盖到第几条、还有多少新消息未并入） -->
        <div v-if="info?.summary" class="summary-card">
          <div class="sum-title">
            <i class="bar"></i>会话摘要
            <span v-if="pendingCount > 0" class="sum-pending">
              已并入 {{ dialogueCovered }} / {{ dialogueTotal }} 条对话 · 还有 {{ pendingCount }} 条对话未并入
            </span>
            <span v-else-if="dialogueTotal > 0" class="sum-fresh">已是最新（覆盖全部 {{ dialogueTotal }} 条对话）</span>
            <button
              v-if="pendingCount > 0 && !info.frozen"
              class="btn btn-secondary btn-sm sum-refresh"
              :disabled="refreshing"
              title="把新消息滚动并入当前摘要（不闭合轮次、不写定稿）"
              @click="refreshSummary"
            >
              {{ refreshing ? '更新中…' : '立即更新摘要' }}
            </button>
          </div>
          <div v-if="refreshTip" class="sum-tip">{{ refreshTip }}</div>
          <div class="sum-body markdown-body" v-html="summaryHtml"></div>
        </div>
        <div v-else-if="info && !info.summary" class="summary-card summary-empty">
          <div class="sum-title">
            <i class="bar"></i>会话摘要
            <span class="sum-pending">{{ summaryEmptyText }}</span>
            <button v-if="!info.frozen" class="btn btn-secondary btn-sm sum-refresh" :disabled="refreshing" @click="refreshSummary">
              {{ refreshing ? '生成中…' : '立即生成摘要' }}
            </button>
          </div>
          <div v-if="refreshTip" class="sum-tip">{{ refreshTip }}</div>
        </div>
        <!-- 分段摘要：每段 = 用户原始问题 + 该段摘要（同一问题的多轮追问合为一段）；点「查看原始对话」定位到消息流 -->
        <RadarSegments
          v-if="!isMengTide"
          :tool="tool"
          :session-id="sessionId"
          :version="`${info?.summaryUpdatedAt || 0}:${info?.summaryMsgCount || 0}`"
          locate
          @locate="locateRows"
        />
        <div v-for="m in mergedMessages" :key="m.seq" class="msg" :class="m.role" :data-row="m.row">
          <div class="msg-role">
            <span class="role-badge" :class="m.role">{{ m.role === 'user' ? '用户' : '助手' }}</span>
            <span class="text-muted msg-ts">{{ fmtFull(m.ts) }}</span>
          </div>
          <details v-if="m.thinking || m.tools.length" class="msg-activity">
            <summary>
              <span class="act-label">
                思考过程<template v-if="m.thinking && m.tools.length"> · </template><template v-if="m.tools.length">{{ m.tools.length }} 个工具调用</template>
              </span>
              <AppIcon class="act-arrow" name="chevron-right" :size="12" />
            </summary>
            <pre v-if="m.thinking" class="act-thinking">{{ m.thinking }}</pre>
            <div v-for="(t, i) in m.tools" :key="i" class="tool-call">
              <div class="tch">
                <span class="tc-name">{{ t.name }}</span>
                <span class="tc-status" :class="t.status">{{ t.status === 'error' ? '失败' : t.status === 'running' ? '运行中' : '完成' }}</span>
              </div>
              <pre v-if="t.args" class="tc-block">{{ t.args }}</pre>
              <pre v-if="t.result" class="tc-block result">{{ t.result }}</pre>
            </div>
          </details>
          <div
            v-if="m.content"
            class="msg-content markdown-body"
            v-html="renderMarkdown(m.content)"
          ></div>
        </div>
          <div v-if="!messages.length && !loading" class="col-empty text-muted">该会话还没有采集到消息</div>

          <!-- 插入对话：pi / DSH 外部会话支持追问，由原终端会话长轮询取走执行 -->
          <div v-if="followupSupported" class="followup-bar">
            <div v-if="followupTip" class="fu-tip" :class="followupOk ? 'ok' : 'err'">{{ followupTip }}</div>
            <div class="fu-row">
              <input
                v-model="followupText"
                class="fu-input"
                type="text"
                :placeholder="state === 'running' ? '会话运行中，消息将在回合收口后被取走' : '插入对话，如：继续'"
                :disabled="sending"
                @keyup.enter="sendFollowup"
              >
              <button class="btn btn-primary btn-sm fu-send" :disabled="sending || !followupText.trim()" @click="sendFollowup">
                {{ sending ? '发送中…' : '发送' }}
              </button>
            </div>
            <div class="fu-hint text-muted">{{ followupHint }}</div>
          </div>
      </div>

      <div v-else-if="tab === 'timeline'" class="msg-col">
        <div class="timeline-list">
          <div v-for="(e, i) in stateEvents" :key="i" class="tl-item">
            <span class="tl-dot" :class="e.state"></span>
            <span class="tl-state" :class="e.state">{{ e.state === 'running' ? '开始运行' : '转入空闲' }}</span>
            <span class="text-muted">{{ fmtFull(e.ts) }}</span>
          </div>
          <div v-if="!stateEvents.length" class="col-empty text-muted">暂无状态记录</div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { marked } from 'marked';
import AppIcon from '../components/AppIcon.vue';
import RadarSegments from '../components/RadarSegments.vue';
import { cleanSummaryText } from '../utils/summary-text';
import { summaryToTodo, summaryToWorkItem } from '../composables/summary-actions';

// 与 ChatView 同款 markdown 渲染（GFM + 换行）
marked.setOptions({ breaks: true, gfm: true });

const API: any = (window as any).electronAPI;
const route = useRoute();
const router = useRouter();

const tool = computed(() => String(route.params.tool || ''));
const sessionId = computed(() => String(route.params.sessionId || ''));
const isMengTide = computed(() => tool.value === 'qihang');

const info = ref<any>(null);
const messages = ref<any[]>([]);
const stateEvents = ref<any[]>([]);
const tab = ref<'messages' | 'timeline'>('messages');
const loading = ref(false);

const TOOL_LABELS: Record<string, string> = {
  qihang: 'MengTide',
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = (t: string) => TOOL_LABELS[t] || t;

const title = computed(() => info.value?.title || '（无标题）');
const projectDir = computed(() => info.value?.projectDir || '');
const state = computed(() => info.value?.state || 'idle');

const summaryHtml = computed(() => {
  const s = cleanSummaryText(info.value?.summary || '');
  try { return marked(s, { async: false }) as string; } catch { return s; }
});

// ========== 摘要覆盖范围 / 新旧状态 / 立即更新摘要（2026-12-30） ==========
/** 原标题（首次采集的源标题/用户命名）与当前标题不同时展示 */
const originalTitleText = computed(() => {
  const o = String(info.value?.originalTitle || '').trim();
  const t = String(info.value?.title || '').trim();
  return o && o !== t ? o : '';
});
// 对话口径（2026-12-30）：只算用户消息 + AI 正文回复（不含思考/工具调用记录），与摘要取材一致
const dialogueTotal = computed(() => Number(info.value?.dialogueStats?.total) || 0);
const dialogueCovered = computed(() => Number(info.value?.dialogueStats?.covered) || 0);
const pendingCount = computed(() => Math.max(0, dialogueTotal.value - dialogueCovered.value));
/** 用户提问轮数（用户实际发出的消息数） */
const userMsgCount = computed(() => Number(info.value?.dialogueStats?.userTotal ?? info.value?.userMsgCount) || 0);
const summaryEmptyText = computed(() => {
  if (isMengTide.value) return '对话结束后自动生成摘要';
  if (state.value === 'running') return '会话进行中，回合结束后自动生成摘要';
  const score = Number(info.value?.valueScore) || 0;
  if (score < 3) return `会话较短（价值分 ${score}/3），达到 3 分后自动生成摘要`;
  return '待收口后自动生成摘要';
});

const refreshing = ref(false);
const refreshTip = ref('');
/** 立即更新/生成摘要：实时滚动修订（旧摘要 + 新增片段），不闭合轮次；提交后轮询等待结果 */
async function refreshSummary() {
  if (refreshing.value) return;
  refreshing.value = true;
  refreshTip.value = '';
  const prevCount = Number(info.value?.summaryMsgCount) || 0;
  const prevSummary = String(info.value?.summary || '');
  try {
    const r = await API.radar.summaryRefresh(tool.value, sessionId.value);
    if (!r?.ok) {
      refreshTip.value = r?.error || '提交失败';
      refreshing.value = false;
      return;
    }
    for (let i = 0; i < 30; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      const res = await API.radar.sessionInfo(tool.value, sessionId.value);
      const ni = res?.info;
      if (ni && ((Number(ni.summaryMsgCount) || 0) > prevCount || String(ni.summary || '') !== prevSummary)) {
        info.value = ni;
        refreshing.value = false;
        return;
      }
    }
    refreshTip.value = '仍在提炼中，稍后再重新打开本页查看';
  } catch (e: any) {
    refreshTip.value = e?.message || String(e);
  } finally {
    refreshing.value = false;
  }
}

function goBack() {
  // 从哪来回哪去：今天页雷达区进入则回今天页，会话档案进入则回会话列表
  if (window.history.length > 1) router.back();
  else router.push('/knowledge/sessions');
}

async function loadInfo() {
  try {
    const res = await API.radar.sessionInfo(tool.value, sessionId.value);
    if (res?.info) info.value = res.info;
  } catch { /* 静默，标题用兜底 */ }
}
function reload() {
  void loadInfo();
  void loadMessages();
  void loadStateEvents();
}

// ========== 记为待办 / 归入工作项：把 AI 会话摘要接进「待办 → 工作项 → 智能体推进」闭环 ==========
const acting = ref<'' | 'todo' | 'work'>('');
const actionTip = ref('');
const actionErr = ref(false);
let actionTipTimer: number | undefined;
function showActionTip(msg: string, err = false) {
  actionTip.value = msg;
  actionErr.value = err;
  if (actionTipTimer) window.clearTimeout(actionTipTimer);
  actionTipTimer = window.setTimeout(() => { actionTip.value = ''; actionErr.value = false; }, 4000);
}
async function makeTodo() {
  if (!info.value || acting.value) return;
  acting.value = 'todo';
  try {
    const r = await summaryToTodo({
      tool: tool.value,
      sessionId: sessionId.value,
      title: info.value.title,
      summary: info.value.summary,
      firstUser: info.value.firstUser,
      projectDir: info.value.projectDir,
    });
    if (r.ok) showActionTip('已写入笔记库待办清单（qihang-work/待办.md），可在「待办」页查看');
    else showActionTip(r.error || '记为待办失败', true);
  } finally {
    acting.value = '';
  }
}
async function makeWorkItem() {
  if (!info.value || acting.value) return;
  acting.value = 'work';
  try {
    const r = await summaryToWorkItem({
      tool: tool.value,
      sessionId: sessionId.value,
      title: info.value.title,
      summary: info.value.summary,
      firstUser: info.value.firstUser,
      projectDir: info.value.projectDir,
    });
    if (r.ok && r.id) router.push(`/work/${r.id}`);
    else showActionTip(r.error || '归入工作项失败', true);
  } finally {
    acting.value = '';
  }
}

// ========== 手动强制重摘（免门槛全文重摘 + 闭合一轮）/ 无价值标记 ==========
const regening = ref(false);
async function regenSummary() {
  if (regening.value) return;
  regening.value = true;
  refreshTip.value = '';
  const prevSummary = String(info.value?.summary || '');
  try {
    const r = await API.radar.summaryRegen(tool.value, sessionId.value);
    if (!r?.ok) {
      refreshTip.value = r?.error || '提交失败';
      regening.value = false;
      return;
    }
    for (let i = 0; i < 30; i++) {
      await new Promise((res) => setTimeout(res, 3000));
      const res = await API.radar.sessionInfo(tool.value, sessionId.value);
      const ni = res?.info;
      if (ni && String(ni.summary || '') !== prevSummary) break;
    }
    await loadInfo();
  } catch (e: any) {
    refreshTip.value = e?.message || String(e);
  } finally {
    regening.value = false;
  }
}
const muting = ref(false);
async function toggleMute() {
  if (muting.value) return;
  muting.value = true;
  try {
    const r = await API.radar.setMuted(tool.value, sessionId.value, !info.value?.muted);
    if (r?.ok) await loadInfo();
    else refreshTip.value = r?.error || '标记失败';
  } catch (e: any) {
    refreshTip.value = e?.message || String(e);
  } finally {
    muting.value = false;
  }
}

// ========== 手动存档（冻结）：存档后自动生成 AI 摘要 ==========
const freezing = ref(false);

async function archive() {
  freezing.value = true;
  try {
    const res = await API.radar.freeze(tool.value, sessionId.value);
    if (res?.ok) {
      await loadInfo();
    }
  } catch { /* 存档失败静默，下次可再点 */ }
  freezing.value = false;
}

// ========== 解冻重采 ==========
const unfreezing = ref(false);
const unfreezeTip = ref('');

async function unfreeze() {
  unfreezing.value = true;
  unfreezeTip.value = '';
  try {
    const res = await API.radar.unfreeze(tool.value, sessionId.value);
    if (!res?.ok) {
      unfreezeTip.value = '解冻失败：雷达服务未运行，请先在设置页开启';
      unfreezing.value = false;
      return;
    }
    // 轮询等待重新采集出结果（最多 ~80s）
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 5000));
      const fresh = await API.radar.messages(tool.value, sessionId.value);
      if ((fresh?.rows || []).length) {
        messages.value = fresh.rows;
        await loadInfo();
        unfreezeTip.value = '';
        unfreezing.value = false;
        return;
      }
      unfreezeTip.value = `重新采集中…（${(i + 1) * 5}s）`;
    }
    unfreezeTip.value = '采集仍在后台进行，稍后重新加载即可看到';
    unfreezing.value = false;
  } catch (e: any) {
    unfreezeTip.value = '解冻失败：' + (e?.message || e);
    unfreezing.value = false;
  }
}
async function loadMessages() {
  loading.value = true;
  try {
    const res = await API.radar.messages(tool.value, sessionId.value);
    messages.value = res.rows || [];
  } catch { messages.value = []; }
  finally { loading.value = false; }
  // 会话详情是回看视角：默认定位到最新消息（底部）
  scrollToBottom();
}

// 正文滚动容器；加载后跳到最底部
const bodyRef = ref<HTMLElement | null>(null);
function scrollToBottom() {
  void nextTick(() => {
    const el = bodyRef.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}
async function loadStateEvents() {
  try {
    const res = await API.radar.stateEvents(tool.value, sessionId.value);
    stateEvents.value = res.rows || [];
  } catch { stateEvents.value = []; }
}

function parseTools(json: string): any[] {
  if (!json) return [];
  try { return JSON.parse(json) || []; } catch { return []; }
}

// 合并连续的助手消息：终端采集里一个回合会被切成多条（思考 / 工具 / 正文各一条），
// 阅读时合并成同一个助手块，用户消息仍是天然分隔点
const mergedMessages = computed(() => {
  const out: any[] = [];
  messages.value.forEach((m, i) => {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'assistant' && m.role === 'assistant') {
      if (m.thinking) prev.thinking = prev.thinking ? `${prev.thinking}\n\n${m.thinking}` : m.thinking;
      if (m.content) prev.content = prev.content ? `${prev.content}\n\n${m.content}` : m.content;
      prev.tools = prev.tools.concat(parseTools(m.toolsJson));
    } else {
      out.push({
        seq: m.seq,
        row: i + 1, // 消息在完整消息序列里的 1-based 位置（分段摘要按块定位消息流用）
        role: m.role,
        ts: m.ts,
        thinking: m.thinking || '',
        content: m.content || '',
        tools: parseTools(m.toolsJson),
      });
    }
  });
  return out;
});

/** 分段摘要「查看原始对话」：滚到该段第一条消息并闪一下（块边界与消息位置同口径：1-based 行号） */
function locateRows(fromMsg: number) {
  const el = bodyRef.value?.querySelector(`[data-row="${fromMsg}"]`) as HTMLElement | null;
  if (!el) return;
  el.scrollIntoView({ block: 'start', behavior: 'smooth' });
  el.classList.remove('locate-flash');
  void el.offsetWidth;
  el.classList.add('locate-flash');
}

// ========== 插入对话（pi / DSH 外部会话追问） ==========
// 文本按 sessionId 暂存到审批通道（TTL 10 分钟），由原终端会话的扩展/插件长轮询取走注入执行，
// 不接管不 fork：pi 走 pi-approver-gate，DSH 走 dsh-approver 插件；终端已关时按 TTL 过期。
const FOLLOWUP_LABELS: Record<string, string> = { pi: 'Pi', dsh: 'DSH', 'claude-code': 'Claude Code', opencode: 'OpenCode' };
const followupSupported = computed(() => !!FOLLOWUP_LABELS[tool.value]);
const followupHint = computed(() => {
  if (!followupSupported.value) return '';
  if (tool.value === 'claude-code') {
    return '仅回合收口后的等待窗口（约 30 秒）内能送达终端，超窗请用飞书卡片';
  }
  return `消息将在 10 分钟内被 ${FOLLOWUP_LABELS[tool.value]} 原终端会话取走执行（终端需保持打开）`;
});
const followupText = ref('');
const sending = ref(false);
const followupTip = ref('');
const followupOk = ref(false);
let tipTimer: number | undefined;

async function sendFollowup() {
  const text = followupText.value.trim();
  if (!text || sending.value) return;
  sending.value = true;
  try {
    const res = await API.radar.followup(tool.value, sessionId.value, text);
    if (res?.ok) {
      followupText.value = '';
      followupOk.value = true;
      followupTip.value = '已提交，原终端会话将取走执行';
    } else {
      followupOk.value = false;
      followupTip.value = '提交失败：' + (res?.error || '未知错误');
    }
  } catch (e: any) {
    followupOk.value = false;
    followupTip.value = '提交失败：' + (e?.message || e);
  } finally {
    sending.value = false;
    if (tipTimer) window.clearTimeout(tipTimer);
    tipTimer = window.setTimeout(() => { followupTip.value = ''; }, 6000);
  }
}

// ========== markdown 渲染（雷达是存档阅读器：用户/助手消息都按 markdown 排版） ==========
const renderMarkdown = (content: string) => {
  if (!content) return '';
  // 剥掉注入型 system-reminder 块（claude/pi 的用户消息里常见），避免原文噪音与原始 HTML
  const cleaned = content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!cleaned) return '';
  try { return marked(cleaned); } catch { return escHtml(cleaned).replace(/\n/g, '<br>'); }
};

const escHtml = (text: string) => {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
};
function fmtFull(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// 会话活跃时实时更新徽标与时间线
let eventTimer: number | undefined;
function onRadarEvent(payload: any) {
  const events = payload?.events;
  if (payload?.type !== 'state' || !Array.isArray(events)) return;
  if (!events.some((e: any) => e.tool === tool.value && e.sessionId === sessionId.value)) return;
  void loadInfo();
  void loadStateEvents();
}

let offRadarEvent: (() => void) | undefined;
onMounted(async () => {
  offRadarEvent = API.on('radar:event', onRadarEvent);
  await Promise.all([loadInfo(), loadMessages(), loadStateEvents()]);
});
onUnmounted(() => {
  offRadarEvent?.();
  if (eventTimer) window.clearTimeout(eventTimer);
  if (actionTipTimer) window.clearTimeout(actionTipTimer);
});
</script>

<style scoped>
.rsession-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 20px 24px 16px;
  box-sizing: border-box;
  gap: 14px;
}
.content-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.sh-left { display: flex; align-items: center; gap: 14px; min-width: 0; flex: 1; }
.back-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 5px 7px;
}
.sh-info { min-width: 0; }
.sh-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sh-sub { display: flex; align-items: center; gap: 10px; margin-top: 4px; font-size: 11.5px; flex-wrap: wrap; }
.sh-orig { font-size: 11.5px; color: var(--text-secondary); max-width: 260px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sh-dir { font-family: var(--font-mono); font-size: 11px; max-width: 320px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.header-actions { display: flex; align-items: center; flex-shrink: 0; }
.rs-act { margin-left: 6px; }
.rs-act-tip {
  max-width: 900px; margin: 0 auto; padding: 7px 12px; border: 1px solid var(--border); border-radius: 8px;
  background: var(--surface); font-size: 12px; color: var(--text-secondary);
}
.rs-act-tip.err { border-color: var(--danger); color: var(--danger); }
/* 分段式 Tab（胶囊） */
.seg {
  display: flex;
  align-items: center;
  gap: 2px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 2px;
}
.seg-btn {
  border: none;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--text-secondary);
  padding: 5px 14px;
  border-radius: 999px;
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}
.seg-btn:hover { color: var(--text-primary); }
.seg-btn.on {
  background: var(--surface);
  color: var(--primary);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(30, 36, 28, 0.1);
}

.rsession-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  justify-content: center;
  align-items: flex-start; /* 面板高度跟随内容，避免背景只覆盖一屏 */
}
.msg-col {
  width: 100%;
  max-width: 900px;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 20px 24px 24px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
}
.col-empty { text-align: center; padding: 40px 0; font-size: 13px; }

/* ===== 会话摘要卡（提炼层②） ===== */
.summary-card {
  border: 1px solid var(--border);
  border-left: 3px solid var(--primary);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 12px 16px;
}
.sum-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 8px;
}
.sum-title .bar { width: 3px; height: 12px; background: var(--primary); border-radius: 2px; }
.sum-pending { font-size: 11.5px; font-weight: 500; color: var(--primary); }
.sum-fresh { font-size: 11.5px; font-weight: 500; color: var(--text-muted); }
.sum-refresh { margin-left: auto; flex-shrink: 0; }
.sum-tip { font-size: 11.5px; color: var(--text-muted); margin-bottom: 6px; }
.summary-empty .sum-body { display: none; }
.sum-body { font-size: 12.5px; line-height: 1.7; color: var(--text-secondary, var(--text-muted)); }
.sum-body p { margin: 0 0 4px; }
.sum-body p:last-child { margin-bottom: 0; }
/* 分段摘要定位到消息时闪一下 */
@keyframes locate-flash { 0% { box-shadow: 0 0 0 2px var(--primary); } 100% { box-shadow: 0 0 0 0 transparent; } }
.msg.locate-flash { animation: locate-flash 1.6s ease-out 1; border-radius: 6px; }
/* 分段摘要卡与摘要卡之间留一行 */
.summary-card + .seg-card, .seg-card + .msg { margin-top: 10px; }

.state-note {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}
.state-note p { margin: 0; font-size: 13px; line-height: 1.7; }

/* 消息流 */
.msg { max-width: 100%; }
/* 用户消息：右对齐收窄气泡，与助手消息形成明确的阅读流向 */
.msg.user {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
}
.msg.user .msg-role { flex-direction: row-reverse; }
.msg.user .msg-content { max-width: 76%; }
.msg-role { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.role-badge {
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  letter-spacing: 0.02em;
}
.role-badge.user { background: var(--primary-soft); color: var(--primary); }
.role-badge.assistant {
  background: var(--surface-2);
  color: var(--text-secondary);
  border: 1px solid var(--border);
}
.msg-ts { font-size: 11px; font-family: var(--font-mono); }
.msg-content {
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-primary);
  word-break: break-word;
  border-radius: 10px;
  padding: 11px 14px;
}
/* 用户消息：主色气泡，右下角收角 */
.msg.user .msg-content {
  background: var(--primary-soft);
  border: 1px solid var(--border);
  border-bottom-right-radius: 4px;
}
/* 助手消息：正文直接排在白面板上，阅读更自然 */
.msg.assistant .msg-content {
  background: transparent;
  border: none;
  padding: 0 1px;
}
.msg-content :deep(pre) {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  overflow-x: auto;
}
.msg-content :deep(code) { font-family: var(--font-mono); font-size: 12px; }
.msg-content :deep(table) { border-collapse: collapse; margin-bottom: 12px; }
.msg-content :deep(th),
.msg-content :deep(td) { border: 1px solid var(--border); padding: 5px 10px; font-size: 12px; }
.msg-content :deep(blockquote) {
  border-left: 3px solid var(--border);
  margin: 0 0 12px;
  padding: 2px 12px;
  color: var(--text-secondary);
}
/* 折叠条：思考过程 + 工具调用合并为一条，默认收起，点击展开 */
.msg-activity {
  margin-top: 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 7px 12px;
}
.msg-activity summary {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
  list-style: none;
}
.msg-activity summary::-webkit-details-marker { display: none; }
.act-label { flex: 1; }
.act-arrow {
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform 0.15s;
}
.msg-activity[open] > summary .act-arrow { transform: rotate(90deg); }
.msg-activity summary:hover { color: var(--text-secondary); }
.act-thinking {
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  margin: 8px 0 2px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 280px;
  overflow-y: auto;
}
.tc-block {
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  margin: 8px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 280px;
  overflow-y: auto;
}
.tc-block.result { background: var(--surface-2); }
.tool-call { margin-top: 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 8px 10px; background: var(--surface); }
.tool-call:first-of-type { margin-top: 8px; }
.tch { display: flex; align-items: center; justify-content: space-between; }
.tc-name { font-family: var(--font-mono); font-size: 11.5px; font-weight: 600; color: var(--text-primary); }
.tc-status { font-size: 10.5px; }
.tc-status.done { color: var(--success); }
.tc-status.error { color: var(--danger); }
.tc-status.running { color: var(--warning); }

/* 时间线 */
.timeline-list { display: flex; flex-direction: column; gap: 10px; padding-top: 8px; }
.tl-item { display: flex; align-items: center; gap: 10px; font-size: 12.5px; }
.tl-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.tl-dot.running { background: var(--success); }
.tl-dot.idle { background: var(--text-muted); opacity: 0.4; }
.tl-state { font-weight: 500; }
.tl-state.running { color: var(--success); }
.tl-state.idle { color: var(--text-secondary); }

.tool-tag {
  font-size: 10px;
  font-family: var(--font-mono);
  background: var(--hover);
  color: var(--text-secondary);
  padding: 1px 5px;
  border-radius: 4px;
  flex-shrink: 0;
}

/* 插入对话栏 */
.followup-bar {
  margin-top: 8px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.fu-row { display: flex; align-items: center; gap: 8px; }
.fu-input {
  flex: 1;
  font: inherit;
  font-size: 13px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text-primary);
  outline: none;
}
.fu-input:focus { border-color: var(--primary); }
.fu-send { flex-shrink: 0; }
.fu-hint { font-size: 11px; }
.fu-tip { font-size: 12px; }
.fu-tip.ok { color: var(--success); }
.fu-tip.err { color: var(--danger); }
</style>
