<!--
  RadarSummaryView —— 摘要详情页（从会话档案「摘要」视图卡片进入）
  整页专注阅读单条会话摘要：四段卡片 markdown 全文 + 元信息，
  「查看对话原文」跳会话详情页。数据来自本地 radar 库（API.radar.sessionInfo）。
-->
<template>
  <div class="rsummary-view">
    <!-- 头部 -->
    <div class="content-header">
      <div class="sh-left">
        <button class="btn btn-secondary btn-sm back-btn" title="返回" @click="goBack">
          <AppIcon name="chevron-right" :size="13" style="transform: rotate(180deg);" />
        </button>
        <div class="sh-info">
          <h1 class="sh-title">{{ info?.title || '（无标题）' }}</h1>
          <div class="sh-sub text-muted">
            <span class="tool-tag">{{ toolLabel(tool) }}</span>
            <span v-if="originalTitleText" class="rs-orig" :title="`原标题：${originalTitleText}`">原标题：{{ originalTitleText }}</span>
            <span v-if="chatTimeText" class="rs-ts" title="原始 AI 会话的时间（列表按它排序）">AI对话时间 {{ chatTimeText }}</span>
            <span v-if="createdTimeText" class="rs-ts" title="摘要首次生成的时间">创建时间 {{ createdTimeText }}</span>
            <span v-if="updatedTimeText" class="rs-ts" title="摘要内容最近一次更新的时间">更新时间 {{ updatedTimeText }}</span>
            <span v-if="dialogueTotal" :title="'对话条数 = 用户消息 + AI 正文回复（不含思考过程与工具调用记录）'">{{ dialogueTotal }} 条对话<template v-if="userMsgCount"> · {{ userMsgCount }} 轮提问</template></span>
            <span v-if="projectDir" class="rs-dir" :title="projectDir">{{ projectDir }}</span>
          </div>
        </div>
      </div>
      <div class="header-actions">
        <button
          v-if="info && info.summary && pendingCount > 0 && !info.frozen"
          class="btn btn-primary btn-sm"
          :disabled="refreshing"
          :title="`把之后 ${pendingCount} 条新对话滚动并入当前摘要（不闭合轮次、不写定稿）`"
          @click="refreshSummary"
        >
          <AppIcon name="refresh-cw" :size="13" />{{ refreshing ? '更新中…' : '立即更新摘要' }}
        </button>
        <button class="btn btn-secondary btn-sm" :disabled="openingNote" title="在笔记中打开这份摘要的正本文件（人工修改会被保留）" @click="openNoteFile">
          <AppIcon name="file-text" :size="13" />{{ openingNote ? '定位中…' : '打开摘要文件' }}
        </button>
        <button class="btn btn-secondary btn-sm" :disabled="!!acting" title="把这份 AI 会话摘要记为待办（写入笔记库待办清单）" @click="makeTodo">
          <AppIcon name="check-square" :size="13" />{{ acting === 'todo' ? '记录中…' : '记为待办' }}
        </button>
        <button class="btn btn-primary btn-sm" :disabled="!!acting" title="以这份摘要新建工作项（已归入过会直接打开），继续出计划 / 交智能体推进" @click="makeWorkItem">
          <AppIcon name="workflow" :size="13" />{{ acting === 'work' ? '处理中…' : '归入工作项' }}
        </button>
        <button class="btn btn-secondary btn-sm" @click="openSession">
          <AppIcon name="chevron-right" :size="13" style="transform: rotate(180deg);" />
          查看对话原文
        </button>
      </div>
    </div>

    <!-- 正文：居中阅读列 -->
    <div class="rsummary-body">
      <div v-if="noteTip" class="rs-notice" :class="{ err: noteTipErr }">
        <AppIcon name="circle-help" :size="14" />
        <span>{{ noteTip }}</span>
      </div>
      <div v-if="!info && !loading" class="state-note">
        <p class="text-muted">会话不存在或链接无效。</p>
        <button class="btn btn-secondary btn-sm" @click="goBack">返回</button>
      </div>
      <div v-else-if="info && !info.summary && !loading" class="state-note">
        <p class="text-muted">{{ tool === 'qihang' ? '该对话还没有摘要（对话结束后会自动生成）。' : '该会话还没有摘要（价值分达标的会话收口后自动提炼）。' }}</p>
        <div v-if="refreshTip" class="text-muted" style="font-size:12px;">{{ refreshTip }}</div>
        <div style="display:flex; gap:8px;">
          <button v-if="!info.frozen" class="btn btn-primary btn-sm" :disabled="refreshing" @click="refreshSummary">
            {{ refreshing ? '生成中…' : '立即生成摘要' }}
          </button>
          <button class="btn btn-secondary btn-sm" @click="openSession">查看对话原文</button>
        </div>
      </div>
      <div v-else-if="loading" class="state-note">
        <p class="text-muted">加载中…</p>
      </div>
      <article v-else-if="info?.summary" class="summary-article">
        <!-- 摘要覆盖范围与新旧状态（2026-12-30）：让用户一眼看到摘要覆盖到第几条、还有多少没并入 -->
        <div v-if="dialogueTotal > 0" class="rs-coverage" :class="{ stale: pendingCount > 0 }">
          <span>
            摘要已并入 {{ dialogueCovered }} / {{ dialogueTotal }} 条对话<template v-if="userMsgCount">（{{ userMsgCount }} 轮提问）</template>
            <template v-if="pendingCount > 0"> · <b>还有 {{ pendingCount }} 条对话未并入</b>{{ nextRefreshText }}</template>
            <template v-else> · 已是最新</template>
          </span>
          <span v-if="refreshTip" class="rs-tip">{{ refreshTip }}</span>
        </div>
        <!-- 原始问题：会话首条用户消息（摘要详情页别只看到结论，先看到当初问的是什么） -->
        <div v-if="firstUserText" class="rs-question">
          <div class="rq-label">原始问题</div>
          <div class="rq-text" :class="{ clamp: !qExpanded }">{{ firstUserText }}</div>
          <button v-if="firstUserLong" class="rq-toggle" @click="qExpanded = !qExpanded">{{ qExpanded ? '收起' : '展开' }}</button>
        </div>
        <div class="sum-tag"><i class="bar"></i>{{ hasNewRound ? '最新一轮（存档后重新开启）' : '会话摘要' }}</div>
        <div class="sum-body markdown-body" v-html="summaryHtml"></div>
        <template v-if="hasNewRound">
          <div class="sum-tag archive-tag"><i class="bar"></i>存档终稿</div>
          <div class="sum-body markdown-body archive-body" v-html="archiveHtml"></div>
        </template>
        <!-- 分段摘要：每段 = 用户原始问题 + 该段摘要（同一问题的多轮追问合为一段） -->
        <RadarSegments
          v-if="tool !== 'qihang'"
          class="rs-segments"
          :tool="tool"
          :session-id="sessionId"
          :version="`${info.summaryUpdatedAt || 0}:${info.summaryMsgCount || 0}`"
        />
      </article>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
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

const info = ref<any>(null);
const loading = ref(true);

const TOOL_LABELS: Record<string, string> = {
  qihang: 'MengTide',
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = (t: string) => TOOL_LABELS[t] || t;

const projectDir = computed(() => info.value?.projectDir || '');
function fmtTsText(ts: any): string {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** AI 对话时间（原始 AI 会话时间；summaryAt 已按此口径归一） */
const chatTimeText = computed(() => fmtTsText(info.value?.summaryAt || info.value?.sourceUpdatedAt));
/** 摘要创建时间 / 更新时间（来自笔记库正本 frontmatter，导入时落索引） */
const createdTimeText = computed(() => fmtTsText(info.value?.summaryCreatedAt));
const updatedTimeText = computed(() => fmtTsText(info.value?.summaryUpdatedAt));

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
/** 原始问题（会话首条用户消息；剥掉注入的 system-reminder 块） */
const firstUserText = computed(() => String(info.value?.firstUser || '')
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  .trim());
const firstUserLong = computed(() => firstUserText.value.length > 180 || firstUserText.value.includes('\n'));
const qExpanded = ref(false);

function fmtClock(ts: number): string {
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** 预计自动刷新时刻：上次摘要更新时间 + 30 分钟冷却；已过冷却则巡检约 5 分钟内会处理 */
const nextRefreshText = computed(() => {
  if (tool.value === 'qihang') return '（对话结束后自动更新）';
  const last = Number(info.value?.summaryUpdatedAt) || 0;
  if (!last) return '';
  const at = last + 30 * 60_000;
  if (at <= Date.now()) return '（约 5 分钟内自动刷新）';
  return `（预计 ${fmtClock(at)} 后自动刷新）`;
});

const refreshing = ref(false);
const refreshTip = ref('');
/** 立即更新摘要：实时滚动修订（旧摘要 + 新增片段），不闭合轮次、不写定稿；提交后轮询等待结果 */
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

// 渲染前清洗模板噪音（codex 照抄的 Task handoff 开头）
const summaryHtml = computed(() => {
  const s = cleanSummaryText(info.value?.summary || '');
  try { return marked(s, { async: false }) as string; } catch { return s; }
});

// 存档新规则：archive_summary 是存档时点的终稿；存档后 resume 的新一轮摘要写在 summary。
// 两份内容不同时（= 存档后又干了一轮活）分开展示，互不覆盖。
const hasNewRound = computed(() => {
  const a = String(info.value?.archiveSummary || '').trim();
  const s = String(info.value?.summary || '').trim();
  return !!a && !!s && a !== s;
});
const archiveHtml = computed(() => {
  const s = cleanSummaryText(info.value?.archiveSummary || '');
  try { return marked(s, { async: false }) as string; } catch { return s; }
});

function goBack() {
  if (window.history.length > 1) router.back();
  else router.push('/knowledge/sessions');
}
function openSession() {
  router.push({ path: `/radar/session/${encodeURIComponent(tool.value)}/${encodeURIComponent(sessionId.value)}` });
}

// ========== 打开摘要文件：定位笔记库正本 → 跳笔记视图打开 ==========
const openingNote = ref(false);
const noteTip = ref('');
const noteTipErr = ref(false);
let noteTipTimer: number | undefined;

async function openNoteFile() {
  if (openingNote.value) return;
  openingNote.value = true;
  noteTip.value = '';
  try {
    const r = await API.radar.summaryNoteFile(tool.value, sessionId.value);
    if (r?.ok && r.rel && r.libId != null) {
      router.push({ path: '/notes', query: { lib: String(r.libId), file: r.rel } });
    } else {
      noteTipErr.value = true;
      noteTip.value = r?.error || '没有找到摘要文件';
      if (noteTipTimer) window.clearTimeout(noteTipTimer);
      noteTipTimer = window.setTimeout(() => { noteTip.value = ''; }, 4000);
    }
  } catch (e: any) {
    noteTipErr.value = true;
    noteTip.value = e?.message || String(e);
  } finally {
    openingNote.value = false;
  }
}

// ========== 记为待办 / 归入工作项：把 AI 会话摘要接进「待办 → 工作项 → 智能体推进」闭环 ==========
const acting = ref<'' | 'todo' | 'work'>('');
function setSummaryTip(msg: string, err = false) {
  noteTip.value = msg;
  noteTipErr.value = err;
  if (noteTipTimer) window.clearTimeout(noteTipTimer);
  noteTipTimer = window.setTimeout(() => { noteTip.value = ''; noteTipErr.value = false; }, 4000);
}
async function makeTodo() {
  if (acting.value) return;
  acting.value = 'todo';
  try {
    const r = await summaryToTodo({
      tool: tool.value,
      sessionId: sessionId.value,
      title: info.value?.title,
      summary: info.value?.summary,
      firstUser: info.value?.firstUser,
      projectDir: info.value?.projectDir,
    });
    if (r.ok) setSummaryTip('已写入笔记库待办清单（qihang-work/待办.md），可在「待办」页查看');
    else setSummaryTip(r.error || '记为待办失败', true);
  } finally {
    acting.value = '';
  }
}
async function makeWorkItem() {
  if (acting.value) return;
  acting.value = 'work';
  try {
    const r = await summaryToWorkItem({
      tool: tool.value,
      sessionId: sessionId.value,
      title: info.value?.title,
      summary: info.value?.summary,
      firstUser: info.value?.firstUser,
      projectDir: info.value?.projectDir,
    });
    if (r.ok && r.id) router.push(`/work/${r.id}`);
    else setSummaryTip(r.error || '归入工作项失败', true);
  } finally {
    acting.value = '';
  }
}

onMounted(async () => {
  try {
    const res = await API.radar.sessionInfo(tool.value, sessionId.value);
    if (res?.info) info.value = res.info;
  } catch { /* 保持空态 */ }
  finally { loading.value = false; }
});
</script>

<style scoped>
.rsummary-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.content-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding: 4px 4px 16px;
  border-bottom: 1px solid var(--border);
}
.sh-left { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.back-btn { flex-shrink: 0; margin-top: 2px; }
.sh-info { min-width: 0; }
.sh-title { font-size: 18px; font-weight: 650; line-height: 1.4; margin: 0; color: var(--text-primary); }
.sh-sub { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 12px; margin-top: 6px; color: var(--text-muted); }
.sh-sub > span + span::before { content: '·'; margin-right: 8px; color: var(--text-muted); opacity: 0.7; }
.tool-tag { font-weight: 600; color: var(--text-primary); }
.rs-ts { font-family: var(--font-mono); font-size: 11px; }
.rs-orig { font-size: 11.5px; color: var(--text-secondary); max-width: 320px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 摘要覆盖范围状态行：最新=普通灰字；落后=主色提示 + 立即更新按钮 */
.rs-coverage {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  max-width: 900px;
  margin: 0 auto 12px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font-size: 12px;
  color: var(--text-secondary);
}
.rs-coverage.stale { border-color: var(--primary); background: var(--primary-soft); color: var(--text-primary); }
.rs-tip { font-size: 11.5px; color: var(--text-muted); }
/* 原始问题卡片：摘要上方先给出当初的用户提问 */
.rs-question {
  max-width: 900px;
  margin: 0 auto 14px;
  padding: 12px 16px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--text-muted);
  border-radius: 10px;
  background: var(--surface-2, var(--surface));
}
.rq-label { font-size: 11.5px; font-weight: 600; color: var(--text-muted); margin-bottom: 6px; }
.rq-text { font-size: 13.5px; line-height: 1.75; color: var(--text-primary); white-space: pre-wrap; word-break: break-word; }
.rq-text.clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.rq-toggle { margin-top: 6px; border: none; background: none; padding: 0; color: var(--primary); font-size: 12px; cursor: pointer; }
.rq-toggle:hover { text-decoration: underline; }
.rs-dir { max-width: 280px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: var(--font-mono); font-size: 11px; }
.header-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; flex-shrink: 0; align-self: center; }

/* 「打开摘要文件」失败的提示：正文顶部一条，不挤在按钮行里 */
.rs-notice {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 900px;
  margin: 0 auto 14px;
  padding: 7px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font-size: 12px;
  color: var(--text-secondary);
}
.rs-notice.err { border-color: var(--danger); color: var(--danger); }

.rsummary-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 24px 24px 48px;
  box-sizing: border-box;
}
.state-note {
  max-width: 640px;
  margin: 60px auto 0;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.summary-article {
  max-width: 900px;
  width: 100%;
  margin: 0 auto;
  box-sizing: border-box;
}
.sum-tag {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--primary);
  white-space: nowrap;
  margin-bottom: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--primary-soft);
}
.sum-tag .bar { display: none; }
.sum-body {
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  padding: 24px 30px;
  font-size: 14px;
  line-height: 1.9;
  color: var(--text-primary);
}
.sum-body :deep(p) { margin: 0 0 14px; }
.sum-body :deep(p:last-child) { margin-bottom: 0; }
.sum-body :deep(strong) { color: var(--text-primary); font-weight: 650; }
.sum-body :deep(code) { font-family: var(--font-mono); font-size: 12.5px; padding: 1px 5px; border-radius: 4px; background: var(--surface-2, var(--hover)); }
.sum-body :deep(ul), .sum-body :deep(ol) { margin: 0 0 14px; padding-left: 20px; }
.archive-tag { margin-top: 24px; }
.rs-segments { margin-top: 18px; display: block; }
.archive-body {
  background: var(--surface-2, var(--surface));
  color: var(--text-secondary);
}
</style>
