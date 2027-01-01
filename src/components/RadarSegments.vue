<template>
  <section v-if="segments.length" class="seg-card">
    <button class="seg-head" :title="open ? '收起分段摘要' : '展开分段摘要'" @click="open = !open">
      <i class="bar"></i>分段摘要
      <span class="seg-count">{{ rounds.length }} 段<template v-if="tail"> · 末段进行中</template></span>
      <span class="seg-hint">按问题分段：同一问题的多轮追问合为一段（长问题拆多段），每段先列用户原始问题、再是该段摘要</span>
      <AppIcon class="seg-arrow" :class="{ open }" name="chevron-right" :size="12" />
    </button>
    <div v-if="open" class="seg-list">
      <div v-for="s in segments" :key="s.key" class="seg-item" :class="{ tail: s.tail }">
        <div class="seg-meta">
          <span class="seg-no">R{{ s.no }}</span>
          <span class="text-muted">{{ s.range }}</span>
          <span v-if="s.turns" class="text-muted"> · {{ s.turns }} 轮</span>
          <span v-if="!s.tail && s.problem" class="seg-problem">{{ s.problem }}</span>
          <span v-if="s.tail" class="seg-tag">进行中</span>
          <span v-else-if="!s.fingerprint" class="seg-tag legacy" title="这一段是旧版滚动摘要留下的轮次；重新生成摘要后会按分块重建">旧版</span>
          <button
            v-if="locate && !s.tail && s.summary"
            class="seg-locate"
            title="在对话流里定位到这一段的原始消息"
            @click="$emit('locate', s.fromMsg, s.toMsg)"
          >查看原始对话</button>
        </div>
        <ul v-if="s.questions.length" class="seg-questions">
          <li v-for="(q, i) in s.questions" :key="i"><span class="q-mark">问</span>{{ q }}</li>
        </ul>
        <div v-if="s.summary" class="seg-summary markdown-body" v-html="s.html"></div>
        <div v-else class="seg-pending text-muted">这一段还在进行中，收口后自动生成摘要</div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
/**
 * 分段摘要（分块摘要流水线的展示面）：一场会话按话题切成若干段，每段 = 用户原始问题 + 该段摘要。
 * 数据来自 IPC radar:rounds（库里的块 + 进行中的尾巴）；version 变化（摘要更新）时重新拉取。
 * 超过 DEFAULT_OPEN_MAX 段默认折叠，避免把对话流挤到看不见。
 */
import { computed, ref, watch } from 'vue';
import { marked } from 'marked';
import AppIcon from './AppIcon.vue';
import { cleanSummaryText } from '../utils/summary-text';

const props = withDefaults(defineProps<{
  tool: string;
  sessionId: string;
  /** 摘要更新时间 / 版本标记：变化即重新拉取分段 */
  version?: number | string;
  /** 是否显示「查看原始对话」（会话详情页有消息流才能定位） */
  locate?: boolean;
}>(), { version: 0, locate: false });
defineEmits<{ (e: 'locate', fromMsg: number, toMsg: number): void }>();

const API: any = (window as any).electronAPI;
const DEFAULT_OPEN_MAX = 3;

const rounds = ref<any[]>([]);
const tail = ref<any>(null);
const open = ref(false);

function render(text: string): string {
  const s = cleanSummaryText(text || '');
  try { return marked(s, { async: false }) as string; } catch { return s; }
}
const fmtTime = (ts: number) => {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

interface Segment {
  key: string; no: number; range: string; turns?: number; tail: boolean;
  fingerprint?: string; problem?: string; questions: string[]; summary: string; html: string; fromMsg: number; toMsg: number;
}

/** 问题卡片的「**问题**：xxx」抽出来放段头，正文里不再重复渲染这一行 */
function splitProblem(text: string): { problem: string; body: string } {
  const s = String(text || '');
  const m = s.match(/^\*\*问题\*\*[：:]\s*(.+)$/m);
  if (!m) return { problem: '', body: s };
  return { problem: m[1].replace(/\*\*/g, '').trim(), body: s.replace(/^\*\*问题\*\*[：:].*\n?/m, '') };
}

const segments = computed<Segment[]>(() => {
  const list: Segment[] = rounds.value
    .filter((r) => r && String(r.summary || '').trim())
    .map((r) => {
      const from = Number(r.fromTs) || 0;
      const to = Number(r.toTs) || Number(r.closedAt) || 0;
      const sp = splitProblem(String(r.summary || ''));
      return {
        key: `r${r.roundNo}`,
        no: Number(r.roundNo) || 0,
        range: from && to && from !== to ? `${fmtTime(from)} – ${fmtTime(to)}` : fmtTime(to || from),
        turns: undefined,
        tail: false,
        fingerprint: r.fingerprint || '',
        problem: sp.problem,
        questions: Array.isArray(r.questions) ? r.questions : [],
        summary: String(r.summary || ''),
        html: render(sp.body),
        fromMsg: Number(r.fromMsg) || 0,
        toMsg: Number(r.toMsg) || 0,
      };
    });
  if (tail.value) {
    const t = tail.value;
    list.push({
      key: 'tail', no: Number(t.index) || list.length + 1,
      range: t.fromTs && t.toTs && t.fromTs !== t.toTs ? `${fmtTime(t.fromTs)} – ${fmtTime(t.toTs)}` : fmtTime(t.toTs || t.fromTs),
      turns: Number(t.turns) || undefined, tail: true, questions: Array.isArray(t.questions) ? t.questions : [],
      summary: '', html: '', fromMsg: Number(t.fromMsg) || 0, toMsg: Number(t.toMsg) || 0,
    });
  }
  return list;
});

let touched = false;

async function load() {
  if (!props.tool || !props.sessionId) return;
  try {
    const res = await API.radar.rounds(props.tool, props.sessionId);
    rounds.value = res?.ok ? (res.rounds || []) : [];
    tail.value = res?.ok ? res.tail || null : null;
    // 首次：段数不多直接展开；之后保持用户自己的开合状态
    if (!touched) open.value = segments.value.length > 0 && segments.value.length <= DEFAULT_OPEN_MAX;
  } catch {
    rounds.value = [];
    tail.value = null;
  }
}
watch(open, () => { touched = true; });

watch(() => [props.tool, props.sessionId, props.version], () => { void load(); }, { immediate: true });
</script>

<style scoped>
.seg-card {
  border: 1px solid var(--border);
  border-left: 3px solid var(--primary);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 0 16px;
}
.seg-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  width: 100%;
  padding: 12px 0;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.seg-head .bar { width: 3px; height: 12px; background: var(--primary); border-radius: 2px; }
.seg-count { font-size: 11.5px; font-weight: 500; color: var(--primary); }
.seg-hint { font-size: 11.5px; font-weight: 400; color: var(--text-muted); }
.seg-arrow { margin-left: auto; transition: transform 0.15s; }
.seg-arrow.open { transform: rotate(90deg); }
.seg-list { padding-bottom: 12px; display: flex; flex-direction: column; gap: 10px; }
.seg-item {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  padding: 10px 12px;
}
.seg-item.tail { border-style: dashed; }
.seg-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 12px; }
.seg-no { font-weight: 650; color: var(--primary); }
.seg-problem { font-weight: 600; color: var(--text-primary); }
.seg-tag {
  font-size: 11px; padding: 0 6px; border-radius: 999px;
  background: color-mix(in srgb, var(--primary) 14%, transparent); color: var(--primary);
}
.seg-tag.legacy { background: var(--surface-2); color: var(--text-muted); }
.seg-locate {
  margin-left: auto; border: 0; background: transparent; color: var(--primary);
  font-size: 11.5px; cursor: pointer; padding: 0;
}
.seg-locate:hover { text-decoration: underline; }
.seg-questions { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.seg-questions li { font-size: 12.5px; line-height: 1.6; color: var(--text-primary); display: flex; gap: 6px; }
.q-mark {
  flex-shrink: 0; font-size: 11px; line-height: 18px; height: 18px; padding: 0 5px; border-radius: 4px;
  background: var(--surface-2); color: var(--text-muted);
}
.seg-summary { margin-top: 8px; font-size: 12.5px; line-height: 1.7; color: var(--text-secondary, var(--text-muted)); }
.seg-summary :deep(p) { margin: 0 0 4px; }
.seg-summary :deep(p:last-child) { margin-bottom: 0; }
.seg-summary :deep(strong) { color: var(--text-primary); font-weight: 650; }
.seg-summary :deep(code) { font-family: var(--font-mono); font-size: 12px; padding: 1px 5px; border-radius: 4px; background: var(--surface-2); }
.seg-pending { margin-top: 8px; font-size: 12px; }
</style>
