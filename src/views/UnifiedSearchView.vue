<!--
  UnifiedSearchView —— 原知识库统一检索页（现已并入 /query 与全局 Ctrl+K，仅保留组件供旧引用）
  一次查询聚合三路本地数据：笔记（FTS5）、外部 AI 会话（radar 库消息级+会话级）、轮次定稿。
  全部同步 SQLite 查询、无 AI 调用；点击结果跳笔记视图或会话详情页。
-->
<template>
  <div class="search-view">
    <!-- 搜索框 -->
    <div class="search-bar-row">
      <div class="search-box">
        <AppIcon name="search" :size="15" />
        <input
          ref="inputEl"
          v-model="q"
          class="search-input"
          placeholder="搜索笔记、AI 会话、轮次定稿…（Enter 检索）"
          @keyup.enter="doSearch"
        >
        <button v-if="q" class="clear-btn" title="清空" @click="clearAll"><AppIcon name="x" :size="13" /></button>
      </div>
      <button class="btn btn-primary btn-sm" :disabled="!q.trim() || loading" @click="doSearch">
        {{ loading ? '检索中…' : '检索' }}
      </button>
    </div>

    <!-- 初始提示 -->
    <div v-if="!searched && !loading" class="hint-panel">
      <AppIcon name="search" :size="28" />
      <p>输入关键词，同时检索笔记库、雷达沉淀的 AI 会话与轮次定稿</p>
      <p class="text-muted">少于 3 个字符时笔记只匹配标题；无价值会话不参与检索</p>
    </div>

    <!-- 检索中 -->
    <div v-else-if="loading" class="hint-panel"><AppIcon name="loader" :size="22" /><p>检索中…</p></div>

    <!-- 无结果 -->
    <div v-else-if="!total" class="hint-panel">
      <AppIcon name="circle-help" :size="28" />
      <p>没有找到与「{{ lastQ }}」相关的内容</p>
    </div>

    <!-- 结果分组 -->
    <template v-else>
      <div class="statline text-muted">共 {{ total }} 条结果 · {{ lastQ }}</div>

      <!-- ① 笔记 -->
      <section class="group">
        <div class="group-title">
          <AppIcon name="library" :size="13" />笔记
          <span class="group-count">{{ results.notes.length }}</span>
        </div>
        <div class="group-body">
          <div
            v-for="n in results.notes"
            :key="n.absPath"
            class="result-card"
            :title="n.absPath"
            @click="openNote(n)"
          >
            <div class="rc-head">
              <b class="rc-title">{{ n.title }}</b>
              <span class="rc-meta">{{ n.project }}</span>
              <span class="rc-time">{{ fmtDay(n.mtimeMs) }}</span>
            </div>
            <div v-if="n.snippet" class="rc-snippet" v-html="hl(n.snippet)"></div>
          </div>
          <div v-if="!results.notes.length" class="group-empty text-muted">笔记库无命中</div>
        </div>
      </section>

      <!-- ② AI 会话 -->
      <section class="group">
        <div class="group-title">
          <AppIcon name="message-square" :size="13" />AI 会话
          <span class="group-count">{{ results.sessions.length }}</span>
        </div>
        <div class="group-body">
          <div
            v-for="s in results.sessions"
            :key="s.tool + '/' + s.sessionId"
            class="result-card"
            :title="'查看会话：' + (s.title || '（无标题）')"
            @click="openSession(s.tool, s.sessionId)"
          >
            <div class="rc-head">
              <b class="rc-title">{{ s.title || '（无标题）' }}</b>
              <span class="rc-meta">{{ toolLabel(s.tool) }}<template v-if="s.projectDir"> · {{ shortDir(s.projectDir) }}</template></span>
              <i class="rc-dot" :class="s.state === 'running' ? 'run' : 'idle'"></i>
              <span class="rc-time">{{ fmtDay(s.updatedAt) }}</span>
            </div>
            <div v-if="s.snippet" class="rc-snippet" v-html="hl(s.snippet)"></div>
          </div>
          <div v-if="!results.sessions.length" class="group-empty text-muted">AI 会话无命中（雷达未开启时该路为空）</div>
        </div>
      </section>

      <!-- ③ 轮次定稿 -->
      <section class="group">
        <div class="group-title">
          <AppIcon name="zap" :size="13" />轮次定稿
          <span class="group-count">{{ results.rounds.length }}</span>
        </div>
        <div class="group-body">
          <div
            v-for="r in results.rounds"
            :key="r.tool + '/' + r.sessionId + '/' + r.roundNo"
            class="result-card"
            :title="'查看会话：' + (r.title || '（无标题）')"
            @click="openSession(r.tool, r.sessionId)"
          >
            <div class="rc-head">
              <b class="rc-title">{{ r.title || '（无标题）' }}</b>
              <span class="rc-meta">{{ toolLabel(r.tool) }} · 第 {{ r.roundNo }} 轮</span>
              <span class="rc-time">{{ fmtDay(r.closedAt) }}</span>
            </div>
            <div class="rc-snippet" v-html="hl(String(r.summary || '').replace(/\s+/g, ' ').slice(0, 300))"></div>
          </div>
          <div v-if="!results.rounds.length" class="group-empty text-muted">轮次定稿无命中</div>
        </div>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();

const inputEl = ref<HTMLInputElement>();
const q = ref('');
const loading = ref(false);
const searched = ref(false);
const lastQ = ref('');
const results = ref<{ notes: any[]; sessions: any[]; rounds: any[] }>({ notes: [], sessions: [], rounds: [] });

const total = computed(() => results.value.notes.length + results.value.sessions.length + results.value.rounds.length);

const TOOL_LABELS: Record<string, string> = {
  claude: 'Claude Code', claudecode: 'Claude Code', 'claude-code': 'Claude Code',
  codex: 'Codex', zcode: 'ZCode', opencode: 'OpenCode', qoder: 'Qoder',
  trae: 'Trae', dsh: 'DSH', pi: 'Pi', qihang: 'MengTide',
};
function toolLabel(t: string) { return TOOL_LABELS[String(t || '').toLowerCase()] || String(t || ''); }
function shortDir(d: string) { const p = String(d || '').replace(/\\/g, '/'); return p.length > 36 ? '…' + p.slice(-35) : p; }
function fmtDay(ms: number) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 关键词高亮：命中片段包 <mark>（正文先转义再替换，防注入）
function esc(s: string) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function hl(text: string) {
  const terms = [...new Set(lastQ.value.trim().split(/\s+/).filter((t) => t.length >= 2))].sort((a, b) => b.length - a.length);
  let out = esc(text);
  for (const t of terms) {
    const re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    out = out.replace(re, (m) => `<mark class="hl">${m}</mark>`);
  }
  return out;
}

async function doSearch() {
  const query = q.value.trim();
  if (!query || loading.value) return;
  loading.value = true;
  lastQ.value = query;
  try {
    const r: any = await API.knowledge.search(query);
    results.value = { notes: r?.notes || [], sessions: r?.sessions || [], rounds: r?.rounds || [] };
    searched.value = true;
  } catch {
    results.value = { notes: [], sessions: [], rounds: [] };
    searched.value = true;
  } finally {
    loading.value = false;
  }
}

function clearAll() {
  q.value = '';
  searched.value = false;
  lastQ.value = '';
  results.value = { notes: [], sessions: [], rounds: [] };
  inputEl.value?.focus();
}

function openNote(n: any) {
  if (n.libId == null) return;
  router.push({ path: '/notes', query: { lib: String(n.libId), file: n.rel } });
}
function openSession(tool: string, sessionId: string) {
  router.push(`/radar/session/${tool}/${sessionId}`);
}

onMounted(async () => {
  // 支持 /knowledge/search?q=xxx 直达检索（统一检索入口分享/跳转）
  const q0 = String(route.query.q || '').trim();
  await nextTick();
  inputEl.value?.focus();
  if (q0 && q0 !== q.value) { q.value = q0; doSearch(); }
});
</script>

<style scoped>
.search-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow-y: auto;
}

/* ========== 搜索框 ========== */
.search-bar-row { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.search-box {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  height: 36px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-panel);
  color: var(--text-muted);
}
.search-box:focus-within { border-color: var(--primary); }
.search-input {
  flex: 1;
  border: none;
  outline: none;
  background: transparent;
  font-size: 13.5px;
  color: var(--text-primary);
}
.clear-btn { border: none; background: none; cursor: pointer; color: var(--text-muted); display: flex; padding: 2px; }
.clear-btn:hover { color: var(--text-primary); }

/* ========== 提示面板 ========== */
.hint-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-muted);
  font-size: 13px;
  padding: 60px 0;
}
.hint-panel p { margin: 0; }

/* ========== 分组 ========== */
.group { flex-shrink: 0; }
.group-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 8px;
}
.group-count {
  font-size: 11px;
  font-weight: 400;
  color: var(--text-muted);
  background: var(--hover);
  border-radius: 8px;
  padding: 0 7px;
  line-height: 16px;
}
.group-body { display: flex; flex-direction: column; gap: 6px; }
.group-empty { font-size: 12.5px; padding: 6px 2px; }

.result-card {
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-panel);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.result-card:hover { border-color: var(--primary); background: var(--primary-soft); }
.rc-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.rc-title {
  font-size: 13px;
  color: var(--text-primary);
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}
.rc-meta { flex: 1; font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rc-time { font-size: 11px; color: var(--text-muted); flex-shrink: 0; font-family: var(--font-mono); }
.rc-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.rc-dot.run { background: var(--success); }
.rc-dot.idle { background: var(--border); }
.rc-snippet { margin-top: 5px; font-size: 12px; color: var(--text-secondary); line-height: 1.55; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.rc-snippet :deep(mark.hl), .statline :deep(mark.hl) { background: var(--warning-soft); color: var(--warning); border-radius: 2px; padding: 0 1px; }
</style>
