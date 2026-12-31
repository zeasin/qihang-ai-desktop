<!--
  QueryView —— 完整速查页（按需高级页，/query；日常速查在首页统一输入框里内联完成）
  产品定位：笔记与档案是资料中心，这里只做「快速查资料并得到 AI 总结」，不新建任务、查完即走。
  相对首页速查框多出的能力（因此保留为按需页）：
    - 识别出的项目 / 时间范围显示成筛选 chip（项目 / 时间下拉可改、可去掉），改了就按新范围重查——「系统理解得对不对」一眼可见，随时可以纠正；
    - 完整本地结果列表（笔记 / 会话 / 轮次定稿等全部命中，不截断）；
    - 「仅本地」开关（只做本地 SQLite 检索，不调用 AI）；
    - 旧地址兼容：/knowledge/search、/knowledge/ask、/radar/ask 都重定向到这里。
  - 输入问题回车：主进程先把问题解析成「项目 / 时间范围 / 关键词 / 模式」（query-intent.ts）——
      「qihang-erp-pro 最近一个月改了什么」= 项目 qihang-erp-pro + 最近一个月 + 盘点（没有实质关键词）；
      「qihang-erp-pro 上周支付相关的会话」= 同样的范围 + 关键词「支付」。
    然后 ① 立即本地检索（毫秒级，结果全部限定在这个范围里）；
         ② 同时让 AI 基于这些结果汇总答案（带可点击的来源编号）。
  - 不再创建聊天会话。
  - 支持「仅本地」模式：只做本地 SQLite 检索（笔记 / AI 会话 / 轮次定稿），不调用 AI；原独立「检索」页已并入此处。
-->
<template>
  <div class="query-view">
    <div class="qv-body" :class="{ centered: isEmpty }">
      <div v-if="isEmpty" class="qv-hero">
        <div class="qv-hero-icon"><AppIcon name="search" :size="26" /></div>
        <div class="qv-hero-title">查一查你的工作与成果</div>
        <div class="qv-hero-sub text-muted">说出项目和时间，回顾做过的工作、项目和成果：先出本地结果，再由 AI 汇总成答案<br />日常速查在首页输入框即可完成；这里是完整版——可改识别出的项目 / 时间范围、查看全部本地结果、切换「仅本地」检索</div>
      </div>

      <div class="qv-composer" :class="{ compact: !isEmpty }">
        <AppIcon name="search" :size="15" class="qv-ic" />
        <input
          ref="inputEl"
          v-model="q"
          type="text"
          class="qv-input"
          :placeholder="placeholder"
          :disabled="searching || asking"
          @keyup.enter="doQuery"
        />
        <button v-if="q" class="qv-clear" title="清空" @click="clearAll"><AppIcon name="x" :size="13" /></button>
        <button
          class="qv-local"
          :class="{ on: localOnly }"
          type="button"
          :disabled="searching || asking"
          :title="localOnly ? '当前仅本地检索（不调用 AI），点击切换为 AI 速查' : '仅本地检索笔记 / AI 会话 / 定稿，不调用 AI'"
          @click="toggleLocalOnly"
        >仅本地</button>
        <select v-if="!localOnly" class="qv-model" v-model="selectedModel" :disabled="asking || modelsLoading" title="选择 AI 汇总模型">
          <option value="">默认{{ defaultModelLabel ? '（' + defaultModelLabel + '）' : '' }}</option>
          <option v-for="m in piModels" :key="m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}</option>
        </select>
        <button class="btn btn-primary qv-btn" :disabled="!q.trim() || searching || asking" @click="doQuery">
          {{ searching || asking ? (localOnly ? '检索中…' : '速查中…') : (localOnly ? '检索' : '速查') }}
        </button>
      </div>

      <div v-if="isEmpty" class="qv-examples">
        <div v-for="(t, i) in examples" :key="t" class="qv-example" @click="queryExample(t)">
          <AppIcon :name="EXAMPLE_ICONS[i] || 'search'" :size="15" />
          <span>{{ t }}</span>
        </div>
      </div>

      <!-- ① 筛选条：主进程从问题里识别出的项目 / 时间，可改可删 -->
      <div v-if="searched && intent" class="qv-scope">
        <span class="qv-scope-label"><AppIcon name="filter" :size="12" />范围</span>
        <div class="qv-filter">
          <button class="qv-chip" :class="{ on: !!intent.project, open: openMenu === 'project' }" :disabled="searching || asking" title="限定项目" @click="toggleMenu('project')">
            <AppIcon name="folder" :size="12" />
            <span class="qv-chip-text">{{ projectLabel }}</span>
            <i v-if="intent.project" class="qv-chip-x" title="不限项目" @click.stop="pickProject(null)"><AppIcon name="x" :size="11" /></i>
            <AppIcon v-else name="chevron-down" :size="12" />
          </button>
          <div v-if="openMenu === 'project'" class="qv-menu">
            <div class="qv-menu-item" :class="{ sel: !intent.project }" @click="pickProject(null)">全部项目</div>
            <div v-for="p in projectOptions" :key="p.name" class="qv-menu-item" :class="{ sel: intent.project && intent.project.matched.includes(p.name) }" @click="pickProject(p.name)">
              <span class="qv-menu-name">{{ p.name }}</span>
              <span class="qv-menu-meta">{{ p.sessions }}</span>
            </div>
          </div>
        </div>
        <div class="qv-filter">
          <button class="qv-chip" :class="{ on: !!intent.range, inferred: intent.range && intent.range.inferred, open: openMenu === 'time' }" :disabled="searching || asking" title="限定时间范围" @click="toggleMenu('time')">
            <AppIcon name="calendar" :size="12" />
            <span class="qv-chip-text">{{ rangeLabel }}</span>
            <i v-if="intent.range" class="qv-chip-x" title="不限时间" @click.stop="pickPreset('all')"><AppIcon name="x" :size="11" /></i>
            <AppIcon v-else name="chevron-down" :size="12" />
          </button>
          <div v-if="openMenu === 'time'" class="qv-menu">
            <div class="qv-menu-item" :class="{ sel: !intent.range }" @click="pickPreset('all')">不限时间</div>
            <div v-for="p in TIME_PRESETS" :key="p.id" class="qv-menu-item" :class="{ sel: intent.range && intent.range.preset === p.id }" @click="pickPreset(p.id)">{{ p.label }}</div>
          </div>
        </div>
        <span v-if="!searching" class="qv-scope-stat text-muted">{{ statText }}</span>
      </div>

      <!-- ② AI 汇总答案 -->
      <section v-if="asking || answer || answerError" class="qv-answer-card">
        <div class="qv-answer-head">
          <AppIcon name="zap" :size="14" />
          <span>AI 汇总</span>
          <span v-if="asking" class="text-muted qv-answer-status"><span class="spin">◌</span> {{ askStatus }}</span>
          <span v-else class="text-muted qv-answer-status">基于上述范围内的记录生成，点击 S 编号可查看来源</span>
        </div>
        <div v-if="answerError" class="qv-answer-error">❌ {{ answerError }}</div>
        <div v-if="answer" class="qv-answer markdown-body" @click="onAnswerClick" v-html="answerHtml"></div>
        <div v-if="answer && answerRefs.length" class="qv-refs">
          <div class="qv-refs-head text-muted" @click="refsOpen = !refsOpen">
            <span>来源（{{ answerRefs.length }}）</span>
            <AppIcon :name="refsOpen ? 'chevron-up' : 'chevron-down'" :size="13" />
          </div>
          <template v-if="refsOpen">
            <div
              v-for="(r, i) in visibleRefs"
              :key="r.tool + '/' + r.sessionId"
              class="qv-ref-row"
              @click="openSession(r.tool, r.sessionId)"
            >
              <span class="badge badge-gray">S{{ i + 1 }}</span>
              <span class="qv-ref-tool">{{ toolLabel(r.tool) }}</span>
              <span class="qv-ref-title">{{ r.title || '（无标题）' }}</span>
              <!-- 限定了项目时每个来源都在同一个项目里，目录就不用重复显示了 -->
              <span v-if="!intent?.project" class="text-muted qv-ref-dir">{{ shortDir(r.projectDir) }}</span>
            </div>
            <div v-if="answerRefs.length > refLimit" class="qv-refs-more text-muted" @click="refLimit += REF_PAGE">
              显示更多来源（还有 {{ answerRefs.length - refLimit }} 个）
            </div>
          </template>
        </div>
      </section>

      <!-- ③ 本地结果 -->
      <div v-if="searched" class="qv-results">
        <div v-if="searching" class="statline text-muted">本地检索中…</div>

        <!-- 盘点模式（按项目 + 时间看工作内容）：会话按创建日分组 -->
        <template v-if="!searching && intent && intent.mode === 'browse'">
          <section class="group">
            <div class="group-title">
              <AppIcon name="message-square" :size="13" />AI 会话
              <span class="group-count">{{ browseCount }}</span>
              <span v-if="browseCount" class="group-note text-muted">按创建时间排列</span>
            </div>
            <div v-for="g in visibleGroups" :key="g.key" class="day-block">
              <div class="day-head">
                <span class="day-label">{{ g.label }}</span>
                <span class="text-muted">{{ g.sub }} · {{ g.count }} 个</span>
              </div>
              <div class="group-body">
                <div
                  v-for="s in g.rows"
                  :key="s.tool + '/' + s.sessionId"
                  class="result-card"
                  @click="openSession(s.tool, s.sessionId)"
                >
                  <div class="rc-head">
                    <b class="rc-title">{{ s.title || '（无标题）' }}</b>
                    <span v-if="s.category" class="rc-tag">{{ s.category }}</span>
                    <span v-if="s.dup.length" class="rc-dup" title="同一天的同名会话，点击展开" @click.stop="toggleDup(s)">+{{ s.dup.length }}</span>
                    <span class="rc-meta">{{ toolLabel(s.tool) }}</span>
                    <i class="rc-dot" :class="s.state === 'running' ? 'run' : 'idle'"></i>
                    <span class="rc-time">{{ fmtTime(s.createdAt) }}</span>
                  </div>
                  <div v-if="s.snippet" class="rc-snippet" v-html="hl(s.snippet)"></div>
                  <div v-if="dupOpen[s.tool + '/' + s.sessionId]" class="rc-dup-list">
                    <div v-for="d in s.dup" :key="d.tool + '/' + d.sessionId" class="rc-dup-row" @click.stop="openSession(d.tool, d.sessionId)">
                      <span class="rc-meta">{{ toolLabel(d.tool) }}</span>
                      <span class="rc-dup-title">{{ d.title || '（无标题）' }}</span>
                      <span class="rc-time">{{ fmtTime(d.createdAt) }}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <button v-if="browseCount > sessionLimit" class="qv-more" @click="sessionLimit += 40">显示更多（还有 {{ browseCount - sessionLimit }} 个）</button>
            <div v-if="localError" class="qv-empty text-muted">
              <AppIcon name="alert-triangle" :size="18" />
              <span>本地检索失败：{{ localError }}</span>
            </div>
            <div v-else-if="!browseCount" class="qv-empty text-muted">
              <AppIcon name="circle-help" :size="22" />
              <span>{{ intent.project ? `「${intent.project.name}」` : '' }}{{ rangeLabel }}内没有会话记录，可以在上面的范围里换个时间或项目</span>
            </div>
            <div v-if="carriedSessions.length" class="carry">
              <div class="carry-head text-muted" @click="carryOpen = !carryOpen">
                <AppIcon :name="carryOpen ? 'chevron-down' : 'chevron-right'" :size="13" />
                <span>更早创建、但{{ rangeLabel }}内有新定稿的会话（{{ carriedSessions.length }}）</span>
              </div>
              <div v-if="carryOpen" class="group-body">
                <div v-for="s in carriedSessions" :key="s.tool + '/' + s.sessionId" class="result-card" @click="openSession(s.tool, s.sessionId)">
                  <div class="rc-head">
                    <b class="rc-title">{{ s.title || '（无标题）' }}</b>
                    <span class="rc-meta">{{ toolLabel(s.tool) }} · 创建于 {{ fmtDay(s.createdAt) }}</span>
                    <span class="rc-time">{{ fmtDay(s.updatedAt) }}</span>
                  </div>
                  <div v-if="s.snippet" class="rc-snippet" v-html="hl(s.snippet)"></div>
                </div>
              </div>
            </div>
          </section>

          <section v-if="results.notes.length" class="group">
            <div class="group-title">
              <AppIcon name="library" :size="13" />项目档案 / 记忆 / 笔记
              <span class="group-count">{{ results.notes.length }}</span>
            </div>
            <div class="group-body">
              <div v-for="n in results.notes" :key="n.absPath" class="result-card" :title="n.absPath" @click="openNote(n)">
                <div class="rc-head">
                  <b class="rc-title">{{ n.title }}</b>
                  <span class="rc-meta">{{ noteWhere(n.rel) }}</span>
                  <span class="rc-time">{{ fmtDay(n.mtimeMs) }}</span>
                </div>
                <div v-if="n.snippet" class="rc-snippet" v-html="hl(n.snippet)"></div>
              </div>
            </div>
          </section>
        </template>

        <!-- 检索模式（有关键词）：三路结果都在识别出的项目 + 时间范围内 -->
        <template v-else-if="!searching">
          <section v-if="results.notes.length" class="group">
            <div class="group-title">
              <AppIcon name="library" :size="13" />笔记 / 摘要 / 工作项
              <span class="group-count">{{ results.notes.length }}</span>
            </div>
            <div class="group-body">
              <div v-for="n in results.notes" :key="n.absPath" class="result-card" :title="n.absPath" @click="openNote(n)">
                <div class="rc-head">
                  <b class="rc-title">{{ n.title }}</b>
                  <span class="rc-meta">{{ noteWhere(n.rel) }}</span>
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
                  <span v-if="s.hits > 1" class="rc-tag hit">{{ s.hits }} 条相关消息</span>
                  <span class="rc-meta">{{ toolLabel(s.tool) }}<template v-if="s.projectDir && !intent?.project"> · {{ shortDir(s.projectDir) }}</template></span>
                  <i v-if="s.state" class="rc-dot" :class="s.state === 'running' ? 'run' : 'idle'"></i>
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
                  <span v-if="r.hits > 1" class="rc-tag hit">含 {{ r.hits }} 个关键词</span>
                  <span class="rc-meta">{{ toolLabel(r.tool) }} · 第 {{ r.roundNo }} 轮</span>
                  <span class="rc-time">{{ fmtDay(r.closedAt) }}</span>
                </div>
                <div class="rc-snippet" v-html="hl(String(r.summary || r.snippet || '').replace(/\s+/g, ' ').slice(0, 300))"></div>
              </div>
            </div>
          </section>

          <div v-if="localError" class="qv-empty text-muted">
            <AppIcon name="alert-triangle" :size="18" />
            <span>本地检索失败：{{ localError }}</span>
          </div>
          <div v-else-if="!hitCount" class="qv-empty text-muted">
            <AppIcon name="circle-help" :size="22" />
            <span>上述范围内没有找到与「{{ (intent?.keywords || []).join('、') || lastQ }}」直接相关的内容，可以在范围里放宽项目或时间</span>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '../components/AppIcon.vue';
import { renderMarkdown } from '../utils/md-render';

const API: any = (window as any).electronAPI;
const route = useRoute();
const router = useRouter();

const MODEL_KEY = 'query_view_model_pi';
const CHAT_MODEL_KEY = 'chat_home_model_pi';
const PAGE_SIZE = 40;

/** 时间预设（与主进程 query-intent.ts 的 RANGE_PRESETS 同 id；问题里写出的时间说法对得上就回显为选中） */
const TIME_PRESETS: Array<{ id: string; label: string }> = [
  { id: 'today', label: '今天' },
  { id: 'yesterday', label: '昨天' },
  { id: '7d', label: '最近 7 天' },
  { id: '30d', label: '最近 30 天' },
  { id: '1m', label: '最近一个月' },
  { id: '3m', label: '最近三个月' },
  { id: 'thisWeek', label: '本周' },
  { id: 'lastWeek', label: '上周' },
  { id: 'thisMonth', label: '本月' },
  { id: 'lastMonth', label: '上月' },
  { id: 'thisYear', label: '今年' },
];
const EXAMPLE_ICONS = ['folder', 'calendar', 'search', 'alert-triangle'];

const inputEl = ref<HTMLInputElement>();
const q = ref('');
const lastQ = ref('');
const searched = ref(false);
const searching = ref(false);
const results = ref<{ notes: any[]; sessions: any[]; rounds: any[] }>({ notes: [], sessions: [], rounds: [] });
/** 本地检索失败时的原因（失败不能伪装成「没有结果」） */
const localError = ref('');

// 主进程解析出的项目 / 时间 / 关键词 / 模式（筛选 chip 回显），以及盘点模式的统计
const intent = ref<any>(null);
const total = ref({ sessions: 0, withSummary: 0, rounds: 0 });
const projectOptions = ref<Array<{ name: string; sessions: number }>>([]);
/** 用户在 chip 上改过的项目 / 时间（以界面为准；换一个问题文本就作废） */
const override = ref<{ project?: string | null; preset?: string }>({});
let lastRunQuery = '';
const openMenu = ref<'' | 'project' | 'time'>('');
const sessionLimit = ref(PAGE_SIZE);
const dupOpen = ref<Record<string, boolean>>({});
const carryOpen = ref(false);

const asking = ref(false);
const answer = ref('');
const answerRefs = ref<any[]>([]);
const answerError = ref('');
const refsOpen = ref(false);
/** 来源列表一次最多展示的条数（盘点一个月常有上百条来源） */
const REF_PAGE = 30;
const refLimit = ref(REF_PAGE);
const visibleRefs = computed(() => answerRefs.value.slice(0, refLimit.value));

const isEmpty = computed(() => !searched.value && !searching.value && !asking.value && !answer.value && !answerError.value);
const hitCount = computed(() => results.value.notes.length + results.value.sessions.length + results.value.rounds.length);
const browseCount = computed(() => results.value.sessions.filter((s: any) => !s.carried).length);
const carriedSessions = computed(() => results.value.sessions.filter((s: any) => s.carried));

// ===== 示例问题：第一个用最近在做、会话最多的项目，直接示范「项目 + 时间」的问法 =====
const examples = computed(() => {
  const top = projectOptions.value.slice(0, 5).sort((a, b) => b.sessions - a.sessions)[0]?.name;
  return [
    top ? `${top} 最近一个月改了什么` : '最近一个月改了什么',
    '昨天做了什么',
    '最近哪个会话在调 POS 折扣？',
    '有哪些会话遇到了编译报错',
  ];
});
const placeholder = computed(() => (examples.value[0] ? `搜做过的项目、工作记录、会话… 例如：${examples.value[0]}` : '搜做过的项目、工作记录、会话…'));

// ===== 筛选 chip =====
const projectLabel = computed(() => {
  const p = intent.value?.project;
  if (!p) return '全部项目';
  return p.exact ? p.name : `${p.name} · ${p.matched.length} 个项目`;
});
const rangeLabel = computed(() => {
  const r = intent.value?.range;
  if (!r) return '不限时间';
  return `${r.label}${r.inferred ? '（默认）' : ''}`;
});
/** 「11-19 ~ 12-19」；截止在自然日 0 点的整天区间显示到前一天 */
function rangeSpan(r: { since: number; until: number }): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const a = new Date(r.since);
  const end = new Date(r.until);
  if (r.until > r.since && end.getHours() === 0 && end.getMinutes() === 0 && end.getSeconds() === 0) end.setTime(r.until - 1);
  const fmt = (d: Date) => `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return a.getFullYear() === end.getFullYear() ? `${fmt(a)} ~ ${fmt(end)}` : `${a.getFullYear()}-${fmt(a)} ~ ${end.getFullYear()}-${fmt(end)}`;
}
const scopedLabel = computed(() => {
  const i = intent.value;
  if (!i) return '';
  const r = i.range ? `${i.range.label}（${rangeSpan(i.range)}）` : '全部时间';
  return `${i.project ? `项目「${i.project.name}」· ` : ''}${r}`;
});
const statText = computed(() => {
  const i = intent.value;
  if (!i) return `本地命中 ${hitCount.value} 条 · ${lastQ.value}`;
  if (i.mode === 'browse') {
    const t = total.value;
    return `${scopedLabel.value} · ${t.sessions} 个会话${t.withSummary ? `，${t.withSummary} 篇摘要` : ''}${t.rounds ? `，${t.rounds} 条定稿` : ''}`;
  }
  return `${scopedLabel.value} · 关键词：${(i.keywords || []).join('、') || '—'} · 本地命中 ${hitCount.value} 条`;
});
const askStatus = computed(() => (intent.value?.mode === 'browse' && total.value.withSummary
  ? `正在汇总 ${total.value.sessions} 个会话的工作记录…`
  : '正在基于检索结果汇总…'));

function toggleMenu(which: '' | 'project' | 'time') {
  openMenu.value = openMenu.value === which ? '' : which;
}
function pickProject(name: string | null) {
  override.value.project = name;
  openMenu.value = '';
  void doQuery();
}
function pickPreset(id: string) {
  override.value.preset = id;
  openMenu.value = '';
  void doQuery();
}
function onDocClick(e: MouseEvent) {
  if (!(e.target as HTMLElement | null)?.closest?.('.qv-filter')) openMenu.value = '';
}

// ===== AI 汇总：markdown 渲染 + 可点击的来源编号 =====
const attrEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const answerHtml = computed(() => {
  const refs = answerRefs.value;
  // 先把 [S3] / [S3, S5] 换成占位符再渲染：既防 markdown 把 [S1][S2] 当引用链接，也不会把来源标题里的网址自动连成链接。
  // 占位符里只放编号——标题等渲染完再从 refs 取、转义后放进 title。
  const src = String(answer.value || '').replace(/\[\s*S(\d+(?:\s*[,，、]\s*S?\d+)*)\s*\]/g, (m, list: string) => {
    const nums = list.split(/\s*[,，、]\s*S?/).map((n) => Number(n.replace(/^S/, '')));
    if (!nums.every((n) => refs[n - 1])) return m;   // 引用了不存在的编号：原样留着，让问题看得见
    return nums.map((n) => `⟦CITE:${n}⟧`).join(' ');
  });
  return renderMarkdown(src).replace(/⟦CITE:(\d+)⟧/g, (_m, n) => {
    const r = refs[Number(n) - 1];
    return r ? `<span class="qv-cite" data-s="${n}" title="${attrEsc(String(r.title || ''))}">S${n}</span>` : '';
  });
});
function onAnswerClick(e: MouseEvent) {
  const el = (e.target as HTMLElement | null)?.closest?.('.qv-cite') as HTMLElement | null;
  if (!el) return;
  const r = answerRefs.value[Number(el.dataset.s) - 1];
  if (r) openSession(r.tool, r.sessionId);
}

// ===== 模型选择（与设置页模型接入点同源，记住上次选择） =====
const piModels = ref<any[]>([]);
const modelsLoading = ref(false);
const selectedModel = ref('');
const localOnly = ref(false);
function toggleLocalOnly() {
  if (searching.value || asking.value) return;
  localOnly.value = !localOnly.value;
}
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
async function loadProjects() {
  try {
    // 空查询只回项目清单（筛选下拉 + 示例问题用），不做检索
    const r: any = await API.knowledge.search('');
    projectOptions.value = r?.projects || [];
  } catch { projectOptions.value = []; }
}

const TOOL_LABELS: Record<string, string> = {
  qihang: 'MengTide',
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = (t: string) => TOOL_LABELS[String(t || '').toLowerCase()] || String(t || '');
/** 项目目录只显示最后一段（项目身份就是目录名，与筛选 chip 上的名字一致） */
function shortDir(dir: string): string {
  const parts = String(dir || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}
/** 笔记所在位置：qihang-work/ 下给中文名，其余给一级目录 */
function noteWhere(rel: string): string {
  const parts = String(rel || '').replace(/\\/g, '/').split('/');
  if (parts[0] === 'qihang-work') return parts.slice(1, -1).join('/') || 'qihang-work';
  return parts.length > 1 ? parts.slice(0, -1).join('/') : '笔记';
}
const pad = (n: number) => String(n).padStart(2, '0');
function fmtDay(ms: number) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtTime(ms: number) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** 创建日：今天 / 昨天 / 前天 / N月N日 */
function dayInfo(ms: number): { key: string; label: string; sub: string } {
  const d = new Date(ms);
  const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const now = new Date();
  const diff = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86400000);
  const weekday = `周${'日一二三四五六'[d.getDay()]}`;
  // 相对日（今天 / 昨天 / 前天）补上具体日期；其余 label 本身就是日期，只补星期
  const label = diff === 0 ? '今天' : diff === 1 ? '昨天' : diff === 2 ? '前天' : `${d.getMonth() + 1}月${d.getDate()}日`;
  return { key, label, sub: diff >= 0 && diff <= 2 ? `${key.slice(5)} ${weekday}` : weekday };
}

// ===== 高亮：用解析出的关键词（整串当词高亮不到中文；盘点模式没有关键词就不高亮） =====
const highlightTerms = computed(() => {
  const kws: string[] = intent.value?.keywords || [];
  const terms = kws.length ? kws : lastQ.value.trim().split(/\s+/).filter((t) => t.length >= 2);
  return [...new Set(terms)].sort((a, b) => b.length - a.length);
});
function esc(s: string) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function hl(text: string) {
  const terms = highlightTerms.value.filter((t) => t.length >= 2);
  // 一趟正则替换：逐个词替换会把 <mark class="hl"> 标签本身再高亮一遍
  const re = terms.length ? new RegExp(terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi') : null;
  return re ? esc(text).replace(re, (m) => `<mark class="hl">${m}</mark>`) : esc(text);
}

// ===== 盘点模式：按创建日分组；同一天的同名会话并成一行（Claude Code / ZCode 各留一份的那种） =====
const titleKey = (t: string) => String(t || '').trim().toLowerCase().replace(/\s+/g, '').slice(0, 24);
const sessionGroups = computed(() => {
  const groups: Array<{ key: string; label: string; sub: string; count: number; rows: any[] }> = [];
  if (intent.value?.mode !== 'browse') return groups;
  let cur: typeof groups[number] | null = null;
  for (const s of results.value.sessions) {
    if (s.carried) continue;
    const d = dayInfo(s.createdAt || s.updatedAt);
    if (!cur || cur.key !== d.key) {
      cur = { key: d.key, label: d.label, sub: d.sub, count: 0, rows: [] };
      groups.push(cur);
    }
    const prev = cur.rows[cur.rows.length - 1];
    if (prev && titleKey(prev.title) === titleKey(s.title) && (s.messageCount || 0) <= (prev.messageCount || 0)) prev.dup.push(s);
    else cur.rows.push({ ...s, dup: [] });
    cur.count += 1;
  }
  return groups;
});
const visibleGroups = computed(() => {
  let left = sessionLimit.value;
  const out: typeof sessionGroups.value = [];
  for (const g of sessionGroups.value) {
    if (left <= 0) break;
    const rows = [];
    for (const r of g.rows) {
      if (left <= 0) break;
      rows.push(r);
      left -= 1 + r.dup.length;
    }
    out.push({ ...g, rows });
  }
  return out;
});
function toggleDup(s: any) {
  const key = s.tool + '/' + s.sessionId;
  dupOpen.value[key] = !dupOpen.value[key];
}

/** 速查序号：清空或发起新的速查后，还在路上的旧结果按序号丢弃，不会把已清掉的页面又填回去 */
let runSeq = 0;

async function doQuery() {
  const query = q.value.trim();
  if (!query || searching.value || asking.value) return;
  await nextTick();
  // 换了问题文本 → 之前在 chip 上做的选择作废（那是针对上一个问题的），旧的范围也先清掉，免得闪一下误导人
  if (query !== lastRunQuery) { override.value = {}; intent.value = null; }
  const seq = ++runSeq;
  lastRunQuery = query;
  lastQ.value = query;
  searched.value = true;
  searching.value = true;
  asking.value = !localOnly.value;
  answer.value = '';
  answerRefs.value = [];
  answerError.value = '';
  refLimit.value = REF_PAGE;
  localError.value = '';
  results.value = { notes: [], sessions: [], rounds: [] };
  total.value = { sessions: 0, withSummary: 0, rounds: 0 };
  sessionLimit.value = PAGE_SIZE;
  dupOpen.value = {};
  carryOpen.value = false;
  if (selectedModel.value) localStorage.setItem(MODEL_KEY, selectedModel.value);
  else localStorage.removeItem(MODEL_KEY);

  // 两路并发，带同一份范围：本地检索（毫秒级先出结果）；AI 汇总（同一范围内的材料，慢一些）
  const opts = { ...override.value };
  const stale = () => seq !== runSeq;
  const localTask = (async () => {
    try {
      const r: any = await API.knowledge.search(query, opts);
      if (stale()) return;
      results.value = { notes: r?.notes || [], sessions: r?.sessions || [], rounds: r?.rounds || [] };
      // 检索失败时主进程回的是一份空意图，不能拿它盖掉范围（AI 那一路会带回正确的）
      if (r?.ok !== false && r?.intent) intent.value = r.intent;
      total.value = r?.total || total.value;
      if (r?.projects?.length) projectOptions.value = r.projects;
      if (r?.ok === false) localError.value = r?.error || '检索失败';
    } catch (e: any) {
      if (stale()) return;
      results.value = { notes: [], sessions: [], rounds: [] };
      localError.value = e?.message || String(e);
    } finally { if (!stale()) searching.value = false; }
  })();
  const askTask = localOnly.value ? Promise.resolve() : (async () => {
    try {
      const r: any = await API.radar.ask(query, selectedModel.value || undefined, opts);
      if (stale()) return;
      if (r?.ok) {
        answer.value = String(r.answer || '');
        answerRefs.value = r.refs || [];
        if (r.intent) intent.value = r.intent;
        refsOpen.value = answerRefs.value.length <= 6;
      } else {
        answerError.value = r?.error || 'AI 汇总失败';
      }
    } catch (e: any) {
      if (stale()) return;
      answerError.value = e?.message || String(e);
    } finally { if (!stale()) asking.value = false; }
  })();
  await Promise.all([localTask, askTask]);
}

function queryExample(t: string) {
  if (searching.value || asking.value) return;
  q.value = t;
  void doQuery();
}

function clearAll() {
  runSeq++;
  q.value = '';
  lastQ.value = '';
  lastRunQuery = '';
  searched.value = false;
  searching.value = false;
  asking.value = false;
  answer.value = '';
  answerRefs.value = [];
  answerError.value = '';
  localError.value = '';
  intent.value = null;
  override.value = {};
  openMenu.value = '';
  results.value = { notes: [], sessions: [], rounds: [] };
  inputEl.value?.focus();
}

function openNote(n: any) {
  router.push({ path: '/notes', query: { file: n.rel } });
}
function openSession(tool: string, sessionId: string) {
  router.push({ path: `/radar/session/${encodeURIComponent(tool)}/${encodeURIComponent(sessionId)}` });
}

onMounted(async () => {
  document.addEventListener('click', onDocClick);
  localOnly.value = String(route.query.local || '') === '1';
  await Promise.all([loadModels(), loadProjects()]);
  await nextTick();
  inputEl.value?.focus();
  // 支持 /query?q=xxx 直达速查
  const q0 = String(route.query.q || '').trim();
  if (q0 && q0 !== q.value) { q.value = q0; void doQuery(); }
});
onBeforeUnmount(() => document.removeEventListener('click', onDocClick));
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
.qv-local { flex-shrink: 0; font-size: 11.5px; padding: 5px 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text-secondary); cursor: pointer; white-space: nowrap; }
.qv-local:hover { border-color: var(--primary); color: var(--primary); }
.qv-local.on { background: var(--primary-soft); border-color: var(--primary); color: var(--primary); font-weight: 600; }

.qv-examples { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
.qv-example {
  display: flex; align-items: center; gap: 9px; padding: 12px 14px;
  border: 1px solid var(--border); border-radius: 10px; background: var(--surface);
  font-size: 12.5px; color: var(--text-secondary); cursor: pointer; transition: all 0.15s; min-width: 0;
}
.qv-example span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qv-example:hover { border-color: var(--primary); background: var(--primary-soft); color: var(--primary); }

/* 筛选条 */
.qv-scope { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.qv-scope-label { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: var(--text-muted); }
.qv-filter { position: relative; }
.qv-chip {
  display: inline-flex; align-items: center; gap: 5px; max-width: 320px;
  padding: 4px 9px; border-radius: 999px; font-size: 12px; font-family: inherit;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary);
  cursor: pointer; transition: all 0.15s;
}
.qv-chip:hover:not(:disabled), .qv-chip.open { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.qv-chip.on { border-color: var(--primary); background: var(--primary-soft); color: var(--primary); font-weight: 500; }
.qv-chip.inferred { border-style: dashed; }
.qv-chip:disabled { opacity: 0.7; cursor: default; }
.qv-chip-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qv-chip-x { display: inline-flex; margin: 0 -3px 0 1px; padding: 1px; border-radius: 50%; color: var(--text-muted); }
.qv-chip-x:hover { color: var(--danger, #d9534f); background: rgba(128, 128, 128, 0.15); }
.qv-menu {
  position: absolute; z-index: 20; top: calc(100% + 4px); left: 0; min-width: 220px; max-width: 340px; max-height: 300px; overflow-y: auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14); padding: 4px;
}
.qv-menu-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 10px; border-radius: 7px; font-size: 12.5px; color: var(--text-primary); cursor: pointer; }
.qv-menu-item:hover { background: var(--hover); }
.qv-menu-item.sel { color: var(--primary); background: var(--primary-soft); font-weight: 500; }
.qv-menu-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); font-size: 12px; }
.qv-menu-meta { font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.qv-scope-stat { font-size: 12px; margin-left: 2px; }

/* AI 汇总答案 */
.qv-answer-card { border: 1px solid var(--border); border-radius: 12px; background: var(--surface); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.qv-answer-head { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 600; color: var(--primary); }
.qv-answer-status { font-weight: 400; font-size: 12px; display: inline-flex; align-items: center; gap: 5px; }
.qv-answer-error { font-size: 12.5px; color: var(--danger, #d9534f); }
.qv-answer { font-size: 13.5px; line-height: 1.8; color: var(--text-primary); }
.qv-answer :deep(p) { margin: 0 0 10px; }
.qv-answer :deep(p:last-child) { margin-bottom: 0; }
.qv-answer :deep(strong) { font-weight: 650; }
.qv-answer :deep(ul), .qv-answer :deep(ol) { margin: 0 0 10px; padding-left: 22px; }
.qv-answer :deep(li) { margin-bottom: 3px; }
.qv-answer :deep(h1) { font-size: 16px; }
.qv-answer :deep(h2) { font-size: 15px; }
.qv-answer :deep(h3), .qv-answer :deep(h4) { font-size: 13.5px; }
.qv-answer :deep(h1), .qv-answer :deep(h2), .qv-answer :deep(h3), .qv-answer :deep(h4) { margin: 14px 0 6px; color: var(--text-primary); }
.qv-answer :deep(h1:first-child), .qv-answer :deep(h2:first-child), .qv-answer :deep(h3:first-child) { margin-top: 0; }
.qv-answer :deep(hr) { border: none; border-top: 1px solid var(--border); margin: 10px 0; }
.qv-answer :deep(blockquote) { margin: 0 0 10px; padding: 4px 12px; border-left: 3px solid var(--border); color: var(--text-muted); }
.qv-answer :deep(code) { font-family: var(--font-mono); font-size: 12px; }
.qv-answer :deep(pre) { margin: 0 0 10px; padding: 10px 12px; border-radius: 8px; background: var(--bg-main); overflow-x: auto; }
.qv-answer :deep(pre code) { font-size: 12px; line-height: 1.6; }
.qv-answer :deep(table) { border-collapse: collapse; margin: 0 0 10px; font-size: 12.5px; display: block; overflow-x: auto; max-width: 100%; }
.qv-answer :deep(th), .qv-answer :deep(td) { border: 1px solid var(--border); padding: 5px 10px; text-align: left; }
.qv-answer :deep(th) { background: var(--bg-main); font-weight: 600; }
/* 引用编号是 v-html 插入的节点，没有 scoped 标记，必须走 :deep */
.qv-answer :deep(.qv-cite) {
  display: inline-flex; align-items: center; margin: 0 1px; padding: 0 5px; border-radius: 999px;
  font-size: 11px; font-weight: 600; line-height: 16px; vertical-align: 1px;
  background: var(--primary-soft); color: var(--primary); cursor: pointer; white-space: nowrap;
}
.qv-answer :deep(.qv-cite:hover) { background: var(--primary); color: var(--on-primary, #fff); }
.qv-refs { border-top: 1px dashed var(--border); padding-top: 8px; display: flex; flex-direction: column; gap: 2px; }
.qv-refs-head { display: flex; align-items: center; gap: 4px; font-size: 11.5px; margin-bottom: 4px; cursor: pointer; user-select: none; }
.qv-refs-head:hover { color: var(--text-secondary); }
.qv-ref-row { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 6px; font-size: 12.5px; cursor: pointer; }
.qv-ref-row:hover { background: var(--hover); }
.qv-ref-tool { color: var(--text-muted); flex-shrink: 0; }
.qv-ref-title { color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.qv-ref-dir { font-size: 11px; font-family: var(--font-mono); flex-shrink: 0; }
.qv-refs-more { padding: 5px 8px; font-size: 12px; cursor: pointer; border-radius: 6px; }
.qv-refs-more:hover { color: var(--primary); background: var(--hover); }

/* 本地结果 */
.qv-results { display: flex; flex-direction: column; gap: 14px; }
.statline { font-size: 12px; }
.qv-empty { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 12px 4px; }

.group { flex-shrink: 0; }
.group-title { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--text-primary); margin-bottom: 8px; }
.group-count { font-size: 11px; font-weight: 400; color: var(--text-muted); background: var(--hover); border-radius: 8px; padding: 0 7px; line-height: 16px; }
.group-note { font-size: 11.5px; font-weight: 400; }
.group-body { display: flex; flex-direction: column; gap: 6px; }

.day-block { margin-bottom: 10px; }
.day-head { display: flex; align-items: baseline; gap: 8px; padding: 4px 2px 6px; font-size: 12px; }
.day-label { font-weight: 600; color: var(--text-primary); }

.result-card { padding: 9px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel); cursor: pointer; transition: border-color 0.15s, background 0.15s; }
.result-card:hover { border-color: var(--primary); background: var(--primary-soft); }
.rc-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.rc-title { font-size: 13px; color: var(--text-primary); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rc-tag { flex-shrink: 0; font-size: 11px; line-height: 16px; padding: 0 7px; border-radius: 999px; background: var(--bg-main); border: 1px solid var(--border); color: var(--text-secondary); }
.rc-tag.hit { background: var(--primary-soft); border-color: transparent; color: var(--primary); }
.rc-dup { flex-shrink: 0; font-size: 11px; line-height: 16px; padding: 0 6px; border-radius: 999px; background: var(--warning-soft, rgba(217, 160, 84, 0.15)); color: var(--warning, #d9a054); cursor: pointer; }
.rc-meta { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1; min-width: 0; max-width: 46%; }
.rc-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--border); flex-shrink: 0; }
.rc-dot.run { background: var(--success, #22c55e); }
.rc-time { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); flex-shrink: 0; }
.rc-snippet { font-size: 12.5px; color: var(--text-secondary); line-height: 1.6; margin-top: 4px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.rc-snippet :deep(mark.hl) { background: var(--primary-soft); color: var(--primary); border-radius: 2px; padding: 0 1px; }
.rc-dup-list { margin-top: 6px; padding-left: 10px; border-left: 2px solid var(--border); display: flex; flex-direction: column; gap: 2px; }
.rc-dup-row { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 2px 4px; border-radius: 4px; font-size: 12px; }
.rc-dup-row:hover { background: var(--hover); }
.rc-dup-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-secondary); }
.qv-more { align-self: flex-start; margin-top: 2px; padding: 5px 12px; font-size: 12px; font-family: inherit; color: var(--primary); background: var(--primary-soft); border: none; border-radius: 999px; cursor: pointer; }
.qv-more:hover { filter: brightness(0.96); }
.carry { margin-top: 8px; }
.carry-head { display: flex; align-items: center; gap: 4px; font-size: 12px; cursor: pointer; user-select: none; }
.carry-head:hover { color: var(--text-secondary); }
.carry .group-body { margin-top: 6px; }

.spin { display: inline-block; animation: qv-spin 1s linear infinite; }
@keyframes qv-spin { to { transform: rotate(360deg); } }
</style>
