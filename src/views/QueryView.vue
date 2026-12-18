<!--
  QueryView —— 查询页（原「对话」入口，2026-12-18 定位调整）
  产品定位：知识库是中心，这里只做「快速查询得到结果」，不再是 AI 对话框。
  - 输入问题/关键词回车：① 立即本地检索笔记库、AI 会话、轮次定稿（无 AI、毫秒级）；
    ② 同时让 AI 基于检索结果汇总答案与来源（问雷达），答案出现后附带来源会话可点击跳转。
  - 不再创建聊天会话；历史 AI 会话仍保留在 /chat/history（旧入口兼容）。
-->
<template>
  <div class="query-view">
    <div class="qv-header">
      <div>
        <h1>查询</h1>
        <div class="text-muted qv-sub">快速查询个人知识库：笔记、摘要、AI 会话与轮次定稿；AI 汇总答案并标注来源</div>
      </div>
    </div>

    <div class="qv-body" :class="{ centered: isEmpty }">
      <div v-if="isEmpty" class="qv-hero">
        <div class="qv-hero-icon"><AppIcon name="search" :size="26" /></div>
        <div class="qv-hero-title">查一查你的知识库</div>
        <div class="qv-hero-sub text-muted">输入关键词或一句话问题，先出本地结果，再由 AI 汇总成答案</div>
      </div>

      <div class="qv-composer" :class="{ compact: !isEmpty }">
        <AppIcon name="search" :size="15" class="qv-ic" />
        <input
          ref="inputEl"
          v-model="q"
          type="text"
          class="qv-input"
          placeholder="搜索笔记、摘要、工单、AI 会话… 例如：最近哪个会话在调 POS 折扣？"
          :disabled="searching || asking"
          @keyup.enter="doQuery"
        />
        <button v-if="q" class="qv-clear" title="清空" @click="clearAll"><AppIcon name="x" :size="13" /></button>
        <select class="qv-model" v-model="selectedModel" :disabled="asking || modelsLoading" title="选择 AI 汇总模型">
          <option value="">默认{{ defaultModelLabel ? '（' + defaultModelLabel + '）' : '' }}</option>
          <option v-for="m in piModels" :key="m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}</option>
        </select>
        <button class="btn btn-primary qv-btn" :disabled="!q.trim() || searching || asking" @click="doQuery">
          {{ searching || asking ? '查询中…' : '查询' }}
        </button>
      </div>

      <div v-if="isEmpty" class="qv-examples">
        <div v-for="(t, i) in EXAMPLES" :key="t" class="qv-example" @click="queryExample(t)">
          <AppIcon :name="EXAMPLE_ICONS[i] || 'search'" :size="15" />
          <span>{{ t }}</span>
        </div>
      </div>

      <!-- ① AI 汇总答案 -->
      <section v-if="asking || answer || answerError" class="qv-answer-card">
        <div class="qv-answer-head">
          <AppIcon name="zap" :size="14" />
          <span>AI 汇总</span>
          <span v-if="asking" class="text-muted qv-answer-status"><span class="spin">◌</span> 正在基于检索结果汇总…</span>
          <span v-else class="text-muted qv-answer-status">依据下方检索结果生成，点击来源可查看原文</span>
        </div>
        <div v-if="answerError" class="qv-answer-error">❌ {{ answerError }}</div>
        <div v-if="answer" class="qv-answer markdown-body" v-html="answerHtml"></div>
        <div v-if="answer && answerRefs.length" class="qv-refs">
          <div class="qv-refs-title text-muted">来源会话（{{ answerRefs.length }}）</div>
          <div
            v-for="(r, i) in answerRefs"
            :key="r.tool + '/' + r.sessionId"
            class="qv-ref-row"
            @click="openSession(r.tool, r.sessionId)"
          >
            <span class="badge badge-gray">S{{ i + 1 }}</span>
            <span class="qv-ref-tool">{{ toolLabel(r.tool) }}</span>
            <span class="qv-ref-title">{{ r.title || '（无标题）' }}</span>
            <span class="text-muted qv-ref-dir">{{ shortDir(r.projectDir) }}</span>
          </div>
        </div>
      </section>

      <!-- ② 本地检索结果 -->
      <div v-if="searched" class="qv-results">
        <div class="statline text-muted">
          <template v-if="searching">本地检索中…</template>
          <template v-else>本地命中 {{ total }} 条 · {{ lastQ }}</template>
        </div>

        <section v-if="results.notes.length" class="group">
          <div class="group-title">
            <AppIcon name="library" :size="13" />笔记 / 摘要 / 工单
            <span class="group-count">{{ results.notes.length }}</span>
          </div>
          <div class="group-body">
            <div v-for="n in results.notes" :key="n.absPath" class="result-card" :title="n.absPath" @click="openNote(n)">
              <div class="rc-head">
                <b class="rc-title">{{ n.title }}</b>
                <span class="rc-meta">{{ n.rel }}</span>
                <span class="rc-time">{{ fmtDay(n.mtimeMs) }}</span>
              </div>
              <div v-if="n.snippet" class="rc-snippet" v-html="hl(n.snippet)"></div>
            </div>
          </div>
        </section>

        <section v-if="results.sessions.length" class="group">
          <div class="group-title">
            <AppIcon name="message-square" :size="13" />AI 会话
            <span class="group-count">{{ results.sessions.length }}</span>
          </div>
          <div class="group-body">
            <div
              v-for="s in results.sessions"
              :key="s.tool + '/' + s.sessionId"
              class="result-card"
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
          </div>
        </section>

        <section v-if="results.rounds.length" class="group">
          <div class="group-title">
            <AppIcon name="zap" :size="13" />轮次定稿
            <span class="group-count">{{ results.rounds.length }}</span>
          </div>
          <div class="group-body">
            <div
              v-for="r in results.rounds"
              :key="r.tool + '/' + r.sessionId + '/' + r.roundNo"
              class="result-card"
              @click="openSession(r.tool, r.sessionId)"
            >
              <div class="rc-head">
                <b class="rc-title">{{ r.title || '（无标题）' }}</b>
                <span class="rc-meta">{{ toolLabel(r.tool) }} · 第 {{ r.roundNo }} 轮</span>
                <span class="rc-time">{{ fmtDay(r.closedAt) }}</span>
              </div>
              <div class="rc-snippet" v-html="hl(String(r.summary || '').replace(/\s+/g, ' ').slice(0, 300))"></div>
            </div>
          </div>
        </section>

        <div v-if="!searching && !total" class="qv-empty text-muted">
          <AppIcon name="circle-help" :size="22" />
          <span>知识库里没有找到与「{{ lastQ }}」直接相关的内容，可以换个说法，或继续看 AI 汇总</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { marked } from 'marked';
import AppIcon from '../components/AppIcon.vue';

const API: any = (window as any).electronAPI;
const route = useRoute();
const router = useRouter();

const MODEL_KEY = 'query_view_model_pi';
const CHAT_MODEL_KEY = 'chat_home_model_pi';
const EXAMPLES = [
  '最近哪个会话在改支付相关逻辑？',
  '有哪些会话遇到了编译报错',
  '昨天做了什么',
];
const EXAMPLE_ICONS = ['clock', 'search', 'calendar'];

const inputEl = ref<HTMLInputElement>();
const q = ref('');
const lastQ = ref('');
const searched = ref(false);
const searching = ref(false);
const results = ref<{ notes: any[]; sessions: any[]; rounds: any[] }>({ notes: [], sessions: [], rounds: [] });

const asking = ref(false);
const answer = ref('');
const answerRefs = ref<any[]>([]);
const answerError = ref('');

const isEmpty = computed(() => !searched.value && !searching.value && !asking.value && !answer.value && !answerError.value);
const total = computed(() => results.value.notes.length + results.value.sessions.length + results.value.rounds.length);
const answerHtml = computed(() => {
  const text = answer.value || '';
  try { return marked(text, { async: false }) as string; } catch { return text; }
});

// ===== 模型选择（与设置页模型接入点同源，记住上次选择） =====
const piModels = ref<any[]>([]);
const modelsLoading = ref(false);
const selectedModel = ref('');
const defaultModelLabel = ref('');
async function loadModels() {
  modelsLoading.value = true;
  try {
    const res = await API.pi.models();
    piModels.value = (res?.models || []).filter((m: any) => m.pattern);
    const dp = String(res?.defaultPattern || '');
    const dm = piModels.value.find((m: any) => m.pattern === dp);
    defaultModelLabel.value = dp ? (dm ? `${dm.providerLabel} · ${dm.name}` : dp) : '';
    const saved = localStorage.getItem(MODEL_KEY);
    if (saved && piModels.value.some((m: any) => m.pattern === saved)) selectedModel.value = saved;
    else {
      const chatSaved = localStorage.getItem(CHAT_MODEL_KEY);
      if (chatSaved && piModels.value.some((m: any) => m.pattern === chatSaved)) selectedModel.value = chatSaved;
      else {
        const first = piModels.value.find((m: any) => m.configured);
        if (first) selectedModel.value = first.pattern;
      }
    }
  } catch { piModels.value = []; }
  finally { modelsLoading.value = false; }
}

const TOOL_LABELS: Record<string, string> = {
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = (t: string) => TOOL_LABELS[String(t || '').toLowerCase()] || String(t || '');
function shortDir(dir: string): string {
  const d = String(dir || '').replace(/\\/g, '/');
  if (!d) return '';
  const parts = d.split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : d;
}
function fmtDay(ms: number) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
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

async function doQuery() {
  const query = q.value.trim();
  if (!query || searching.value || asking.value) return;
  await nextTick();
  lastQ.value = query;
  searched.value = true;
  searching.value = true;
  asking.value = true;
  answer.value = '';
  answerRefs.value = [];
  answerError.value = '';
  results.value = { notes: [], sessions: [], rounds: [] };
  if (selectedModel.value) localStorage.setItem(MODEL_KEY, selectedModel.value);
  else localStorage.removeItem(MODEL_KEY);

  // 两路并发：本地检索（毫秒级先出结果）；AI 汇总（基于已采集知识，慢一些）
  const localTask = (async () => {
    try {
      const r: any = await API.knowledge.search(query);
      results.value = { notes: r?.notes || [], sessions: r?.sessions || [], rounds: r?.rounds || [] };
    } catch {
      results.value = { notes: [], sessions: [], rounds: [] };
    } finally { searching.value = false; }
  })();
  const askTask = (async () => {
    try {
      const r: any = await API.radar.ask(query, selectedModel.value || undefined);
      if (r?.ok) {
        answer.value = String(r.answer || '');
        answerRefs.value = r.refs || [];
      } else {
        answerError.value = r?.error || 'AI 汇总失败';
      }
    } catch (e: any) {
      answerError.value = e?.message || String(e);
    } finally { asking.value = false; }
  })();
  await Promise.all([localTask, askTask]);
}

function queryExample(t: string) {
  if (searching.value || asking.value) return;
  q.value = t;
  void doQuery();
}

function clearAll() {
  q.value = '';
  lastQ.value = '';
  searched.value = false;
  searching.value = false;
  asking.value = false;
  answer.value = '';
  answerRefs.value = [];
  answerError.value = '';
  results.value = { notes: [], sessions: [], rounds: [] };
  inputEl.value?.focus();
}

function openNote(n: any) {
  router.push({ path: '/knowledge/notes', query: { file: n.rel } });
}
function openSession(tool: string, sessionId: string) {
  router.push({ path: `/radar/session/${encodeURIComponent(tool)}/${encodeURIComponent(sessionId)}` });
}

onMounted(async () => {
  await loadModels();
  await nextTick();
  inputEl.value?.focus();
  // 支持 /chat?q=xxx 直达查询
  const q0 = String(route.query.q || '').trim();
  if (q0 && q0 !== q.value) { q.value = q0; void doQuery(); }
});
</script>

<style scoped>
.query-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 20px 24px 16px;
  box-sizing: border-box;
  gap: 14px;
}
.qv-header h1 { margin: 0; font-size: 18px; }
.qv-sub { font-size: 12.5px; margin-top: 2px; }

.qv-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  width: 100%;
  max-width: 900px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-bottom: 12px;
}
.qv-body.centered { justify-content: center; padding-bottom: 10vh; }

.qv-hero { display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center; }
.qv-hero-icon {
  width: 56px; height: 56px; border-radius: 16px;
  background: var(--primary-soft); color: var(--primary);
  display: flex; align-items: center; justify-content: center; margin-bottom: 2px;
}
.qv-hero-title { font-size: 20px; font-weight: 700; color: var(--text-primary); }
.qv-hero-sub { font-size: 13px; }

.qv-composer {
  display: flex; align-items: center; gap: 8px;
  background: var(--surface); border: 1px solid var(--border);
  border-radius: 12px; padding: 10px 12px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
  transition: border-color 0.15s, box-shadow 0.15s;
}
.qv-composer:focus-within { border-color: var(--primary, #2563eb); box-shadow: 0 0 0 3px var(--primary-soft, rgba(37, 99, 235, 0.12)); }
.qv-composer.compact { padding: 8px 10px; border-radius: 10px; }
.qv-ic { color: var(--text-muted); flex-shrink: 0; }
.qv-input { flex: 1; min-width: 0; border: none; outline: none; background: transparent; font: inherit; font-size: 13.5px; color: var(--text-primary); }
.qv-input::placeholder { color: var(--text-muted); }
.qv-clear { border: none; background: none; cursor: pointer; color: var(--text-muted); display: flex; padding: 2px; flex-shrink: 0; }
.qv-clear:hover { color: var(--text-primary); }
.qv-model {
  flex-shrink: 0; font-size: 12px; padding: 5px 8px;
  border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-main); color: var(--text-primary); max-width: 170px; outline: none; cursor: pointer;
}
.qv-btn { flex-shrink: 0; border-radius: 8px; }

.qv-examples { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.qv-example {
  display: flex; align-items: center; gap: 9px; padding: 12px 14px;
  border: 1px solid var(--border); border-radius: 10px; background: var(--surface);
  font-size: 12.5px; color: var(--text-secondary); cursor: pointer; transition: all 0.15s; min-width: 0;
}
.qv-example span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qv-example:hover { border-color: var(--primary); background: var(--primary-soft); color: var(--primary); }

/* AI 汇总答案 */
.qv-answer-card { border: 1px solid var(--border); border-radius: 12px; background: var(--surface); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.qv-answer-head { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 600; color: var(--primary); }
.qv-answer-status { font-weight: 400; font-size: 12px; display: inline-flex; align-items: center; gap: 5px; }
.qv-answer-error { font-size: 12.5px; color: var(--danger, #d9534f); }
.qv-answer { font-size: 13.5px; line-height: 1.8; color: var(--text-primary); }
.qv-answer :deep(p) { margin: 0 0 10px; }
.qv-answer :deep(p:last-child) { margin-bottom: 0; }
.qv-answer :deep(strong) { font-weight: 650; }
.qv-refs { border-top: 1px dashed var(--border); padding-top: 8px; display: flex; flex-direction: column; gap: 4px; }
.qv-refs-title { font-size: 11.5px; margin-bottom: 2px; }
.qv-ref-row { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; font-size: 12.5px; cursor: pointer; }
.qv-ref-row:hover { background: var(--hover); }
.qv-ref-tool { color: var(--text-muted); flex-shrink: 0; }
.qv-ref-title { color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.qv-ref-dir { font-size: 11px; font-family: var(--font-mono); flex-shrink: 0; }

/* 本地结果 */
.qv-results { display: flex; flex-direction: column; gap: 14px; }
.statline { font-size: 12px; }
.qv-empty { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 12px 4px; }

.group { flex-shrink: 0; }
.group-title { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--text-primary); margin-bottom: 8px; }
.group-count { font-size: 11px; font-weight: 400; color: var(--text-muted); background: var(--hover); border-radius: 8px; padding: 0 7px; line-height: 16px; }
.group-body { display: flex; flex-direction: column; gap: 6px; }
.result-card { padding: 9px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel); cursor: pointer; transition: border-color 0.15s, background 0.15s; }
.result-card:hover { border-color: var(--primary); background: var(--primary-soft); }
.rc-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.rc-title { font-size: 13px; color: var(--text-primary); max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; }
.rc-meta { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.rc-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--border); flex-shrink: 0; }
.rc-dot.run { background: var(--success, #22c55e); }
.rc-time { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); flex-shrink: 0; }
.rc-snippet { font-size: 12.5px; color: var(--text-secondary); line-height: 1.6; margin-top: 4px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.rc-snippet :deep(mark.hl) { background: var(--primary-soft); color: var(--primary); border-radius: 2px; padding: 0 1px; }

.spin { display: inline-block; animation: qv-spin 1s linear infinite; }
@keyframes qv-spin { to { transform: rotate(360deg); } }
</style>
