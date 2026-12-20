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
            <span v-if="chatTimeText" class="rs-ts" title="原始 AI 会话的时间（列表按它排序）">AI对话时间 {{ chatTimeText }}</span>
            <span v-if="createdTimeText" class="rs-ts" title="摘要首次生成的时间">创建时间 {{ createdTimeText }}</span>
            <span v-if="updatedTimeText" class="rs-ts" title="摘要内容最近一次更新的时间">更新时间 {{ updatedTimeText }}</span>
            <span v-if="info?.messageCount">{{ info.messageCount }} 条消息</span>
            <span v-if="projectDir" class="rs-dir" :title="projectDir">{{ projectDir }}</span>
          </div>
        </div>
      </div>
      <div class="header-actions">
        <button class="btn btn-secondary btn-sm" :disabled="openingNote" title="在笔记中打开这份摘要的正本文件（人工修改会被保留）" @click="openNoteFile">
          <AppIcon name="file-text" :size="13" />{{ openingNote ? '定位中…' : '打开摘要文件' }}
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
        <p class="text-muted">该会话还没有摘要（价值分达标的会话收口后自动提炼）。</p>
        <button class="btn btn-secondary btn-sm" @click="openSession">查看对话原文</button>
      </div>
      <div v-else-if="loading" class="state-note">
        <p class="text-muted">加载中…</p>
      </div>
      <article v-else-if="info?.summary" class="summary-article">
        <div class="sum-tag"><i class="bar"></i>{{ hasNewRound ? '最新一轮（存档后重新开启）' : '会话摘要' }}</div>
        <div class="sum-body markdown-body" v-html="summaryHtml"></div>
        <template v-if="hasNewRound">
          <div class="sum-tag archive-tag"><i class="bar"></i>存档终稿</div>
          <div class="sum-body markdown-body archive-body" v-html="archiveHtml"></div>
        </template>
      </article>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { marked } from 'marked';
import AppIcon from '../components/AppIcon.vue';
import { cleanSummaryText } from '../utils/summary-text';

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
      router.push({ path: '/knowledge/notes', query: { lib: String(r.libId), file: r.rel } });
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
.archive-body {
  background: var(--surface-2, var(--surface));
  color: var(--text-secondary);
}
</style>
