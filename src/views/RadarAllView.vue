<!--
  RadarAllView —— 会话档案页（AI 会话：摘要为主，原始对话为辅）
  默认展示「摘要」视图：所有已提炼摘要按提炼时间倒序卡片展示，支持摘要/标题关键词搜索、按筛选批量重摘；
  切到「原始对话」可浏览雷达沉淀的全部会话（工具筛选 + 全文搜索 + 分页），点击行进入会话详情。
  数据全部来自本地 radar 库（API.radar.sessions / API.radar.summaries）。
-->
<template>
  <div class="rall-view">
    <div class="content-header">
      <div class="sh-left">
        <button class="btn btn-secondary btn-sm back-btn" title="返回" @click="goBack">
          <AppIcon name="chevron-right" :size="13" style="transform: rotate(180deg);" />
        </button>
        <div>
          <h1>{{ viewMode === 'summaries' ? 'AI 会话摘要' : '原始对话记录' }}</h1>
          <div class="text-muted header-sub">
            {{ viewMode === 'summaries'
              ? `这里是 AI 提炼过的会话摘要（含 MengTide 自有对话），不是原始对话 · ${dateFilter ? dateFilter + ' · ' : ''}共 ${total} 条 · 点卡片看摘要详情，可再跳原文`
              : `雷达采集的原始对话列表 · 共 ${total} 个会话 · 点行看消息全文` }}
          </div>
        </div>
      </div>
      <input
        v-model="keyword"
        type="text"
        class="form-control search-input"
        :placeholder="viewMode === 'sessions' ? '全文搜索所有对话…' : '搜索摘要与标题…'"
        @input="onSearchInput"
      >
      <button
        class="btn btn-secondary btn-sm backfill-btn"
        :disabled="backfilling"
        title="笔记库里的会话摘要文件如果还没入库，这个列表就看不到它们。点此扫描笔记库，把缺的补进会话库"
        @click="backfillSessions"
      >
        <AppIcon :name="backfilling ? 'loader' : 'download'" :size="13" />
        {{ backfilling ? '扫描中…' : (gapCount > 0 ? `补齐入库 ${gapCount}` : '补齐入库') }}
      </button>
    </div>

    <!-- 工具筛选 + 视图切换 -->
    <div class="filter-row">
      <button
        v-for="t in toolOptions"
        :key="t.key"
        class="filter-chip"
        :class="{ on: toolFilter === t.key }"
        @click="setToolFilter(t.key)"
      >{{ t.label }}</button>
      <span class="view-sep"></span>
      <span class="view-label text-muted">看</span>
      <button class="filter-chip" :class="{ on: viewMode === 'summaries' }" @click="setViewMode('summaries')">摘要</button>
      <button v-if="toolFilter !== 'qihang'" class="filter-chip" :class="{ on: viewMode === 'sessions' }" @click="setViewMode('sessions')">原始对话</button>
      <template v-if="viewMode === 'summaries'">
        <div class="date-filter-wrap">
          <button
            class="filter-chip date-chip"
            :class="{ on: !!dateFilter }"
            title="按 AI 对话时间筛选某一天的摘要"
            @click="toggleCalendar"
          >
            <AppIcon name="calendar" :size="12" />{{ dateFilter ? dateFilterLabel : '按日期筛选' }}
          </button>
          <button v-if="dateFilter" class="date-clear" title="清除日期筛选" @click="clearDateFilter">✕</button>
          <div v-if="calendarOpen" class="cal-mask" @click="calendarOpen = false"></div>
          <div v-if="calendarOpen" class="cal-pop" @click.stop>
            <div class="cal-head">
              <button class="cal-nav" title="上个月" @click="shiftCalMonth(-1)">‹</button>
              <span class="cal-title">{{ calYear }} 年 {{ calMonth + 1 }} 月</span>
              <button class="cal-nav" title="下个月" @click="shiftCalMonth(1)">›</button>
            </div>
            <div class="cal-quick">
              <button class="cal-quick-btn" @click="pickDate(todayKey())">今天</button>
              <button class="cal-quick-btn" @click="pickDate(yesterdayKey())">昨天</button>
              <button class="cal-quick-btn" @click="clearDateFilter()">清除</button>
            </div>
            <div class="cal-week">
              <span v-for="w in ['日', '一', '二', '三', '四', '五', '六']" :key="w">{{ w }}</span>
            </div>
            <div class="cal-grid">
              <button
                v-for="(c, i) in calCells"
                :key="i"
                class="cal-cell"
                :class="{ blank: !c.date, on: c.date === dateFilter, today: c.date === todayKey(), has: !!c.count }"
                :disabled="!c.date"
                :title="c.date ? `${c.date} · ${c.count || 0} 条摘要` : ''"
                @click="c.date && pickDate(c.date)"
              >
                <span class="cal-day">{{ c.day }}</span>
                <span v-if="c.count" class="cal-badge">{{ c.count }}</span>
              </button>
            </div>
          </div>
        </div>
        <span v-if="regenTip" class="regen-tip text-muted" :class="{ err: regenTipErr }">{{ regenTip }}</span>
        <button
          class="btn btn-secondary btn-sm regen-btn"
          :disabled="regenning || !total"
          title="按当前筛选范围（工具/关键词/日期）命中的摘要逐条强制重新提炼：免门槛全文重摘，后台单次 AI 调用逐条排队"
          @click="regenBatch"
        >
          <AppIcon :name="regenning ? 'loader' : 'refresh-cw'" :size="13" />{{ regenning ? '提交中…' : '批量重摘' }}
        </button>
        <button
          class="btn btn-secondary btn-sm regen-btn"
          :disabled="digestAllRunning"
          title="把本机采集到的全部高价值会话按「分块摘要」重新提炼（顶层卡片按主题归并 + 每段摘要）；可取消、可续跑，人工改过的摘要文件会跳过"
          @click="startDigestAll"
        >
          <AppIcon :name="digestAllRunning ? 'loader' : 'network'" :size="13" />全量重摘（分块）
        </button>
      </template>
    </div>

    <!-- 全量重摘进度（主进程推送，节流 1s） -->
    <div v-if="digestAll" class="digest-all" :class="{ done: !digestAll.running }">
      <div class="da-bar"><i :style="{ width: `${digestAllPct}%` }"></i></div>
      <span class="da-text text-muted">{{ digestAllText }}</span>
      <button v-if="digestAll.running" class="btn btn-secondary btn-sm da-cancel" @click="stopDigestAll">取消</button>
      <button v-else class="btn btn-secondary btn-sm da-cancel" @click="digestAll = null">关闭</button>
    </div>

    <!-- 会话列表视图 -->
    <div v-if="viewMode === 'sessions'" ref="tableEl" class="session-table">
      <div v-for="s in rows" :key="s.tool + '/' + s.sessionId" class="session-row" @click="openSession(s)">
        <span class="sm-time">{{ fmtClock(s.sourceUpdatedAt) }}</span>
        <span class="sm-tool">
          <i class="sm-dot" :class="s.state === 'running' ? 'run' : 'idle'"></i>{{ toolLabel(s.tool) }}
        </span>
        <span class="sm-title">
          <template v-for="(seg, i) in hlSegments(s.title || '（无标题）')" :key="i"><mark v-if="seg.hit" class="hl">{{ seg.t }}</mark><template v-else>{{ seg.t }}</template></template>
        </span>
        <span class="sm-project text-muted">{{ shortDir(s.projectDir) }}</span>
        <span class="badge" :class="s.state === 'running' ? 'badge-primary' : 'badge-gray'">
          {{ s.frozen ? '冻结' : (s.state === 'running' ? '活跃' : '历史') }}
        </span>
        <span v-if="(s.valueScore || 0) >= 3" class="badge badge-warning" title="高价值会话：轮数/输入/时长达标，存档后提炼摘要">★ 高价值</span>
        <span v-if="s.summary || s.firstUser" class="sm-summary text-muted" :title="s.summary || s.firstUser">
          <template v-for="(seg, i) in hlSegments((s.summary || s.firstUser || '').split('\n')[0].replace(/\*\*/g, ''))" :key="i"><mark v-if="seg.hit" class="hl">{{ seg.t }}</mark><template v-else>{{ seg.t }}</template></template>
        </span>
        <span class="sm-count text-muted" title="原始记录条数（思考、工具调用各占一条），不等于对话轮数">{{ s.actual_count || s.messageCount || 0 }} 条记录</span>
      </div>
      <div v-if="!rows.length && !loading" class="row-empty text-muted">{{ keyword.trim() ? '无匹配结果' : '暂无会话' }}</div>
      <div v-if="loading" class="row-empty text-muted">加载中…</div>
    </div>

    <!-- 摘要卡片视图 -->
    <div v-else ref="tableEl" class="summary-list">
      <div v-for="s in rows" :key="s.tool + '/' + s.sessionId" class="summary-card" @click="openSummary(s)">
        <div class="sc-head">
          <span class="badge badge-primary sc-badge">摘要</span>
          <span class="sm-tool">{{ toolLabel(s.tool) }}</span>
          <span class="sc-title">
            <template v-for="(seg, i) in hlSegments(s.title || '（无标题）')" :key="i"><mark v-if="seg.hit" class="hl">{{ seg.t }}</mark><template v-else>{{ seg.t }}</template></template>
          </span>
          <span v-if="s.originalTitle && s.originalTitle !== s.title" class="sc-orig text-muted" :title="`原标题：${s.originalTitle}`">原标题：{{ s.originalTitle }}</span>
          <span class="sc-ts text-muted" title="AI 对话时间（原始 AI 会话时间；列表按它排序）">{{ fmtClock(s.summaryAt) }}</span>
        </div>
        <div class="sc-body text-muted">
          <div v-for="(line, i) in summaryLines(s.summary)" :key="i" class="sc-line">
            <template v-for="(seg, j) in hlSegments(line)" :key="j"><mark v-if="seg.hit" class="hl">{{ seg.t }}</mark><template v-else>{{ seg.t }}</template></template>
          </div>
        </div>
        <div class="sc-acts">
          <button class="sc-act" type="button" :disabled="!!actBusy" :title="'把这份 AI 会话摘要记为待办（写入笔记库待办清单）'" @click.stop="actTodo(s)">
            {{ actBusy === keyOf(s) + ':todo' ? '记录中…' : todoDoneKey === keyOf(s) ? '已记入待办' : '记为待办' }}
          </button>
          <button class="sc-act sc-act-primary" type="button" :disabled="!!actBusy" :title="'以这份摘要新建工作项（已归入过会直接打开），继续出计划 / 交智能体推进'" @click.stop="actWorkItem(s)">
            {{ actBusy === keyOf(s) + ':work' ? '处理中…' : '归入工作项' }}
          </button>
        </div>
      </div>
      <div v-if="!rows.length && !loading" class="row-empty text-muted">{{ keyword.trim() ? '无匹配摘要' : '还没有任何摘要（会话存档后自动提炼）' }}</div>
      <div v-if="loading" class="row-empty text-muted">加载中…</div>
    </div>

    <!-- 分页（会话搜索模式下为全量结果，无分页；摘要模式搜索也走后端分页） -->
    <div v-if="total > 0 && (viewMode === 'summaries' || !keyword.trim())" class="pager">
      <button class="btn btn-secondary btn-sm" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
      <span class="text-muted pager-info">共 {{ total }} {{ viewMode === 'summaries' ? '条' : '个会话' }} · 第 {{ page }} / {{ totalPages }} 页</span>
      <button class="btn btn-secondary btn-sm" :disabled="page >= totalPages" @click="goPage(page + 1)">下一页</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '../components/AppIcon.vue';
import { cleanSummaryText } from '../utils/summary-text';
import { summaryToTodo, summaryToWorkItem } from '../composables/summary-actions';

const API: any = (window as any).electronAPI;
const router = useRouter();

const TOOL_LABELS: Record<string, string> = {
  qihang: 'MengTide',
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = (t: string) => TOOL_LABELS[t] || t;

const toolOptions = [
  { key: '', label: '全部' },
  { key: 'qihang', label: 'MengTide' },
  ...Object.keys(TOOL_LABELS).filter((k) => k !== 'qihang').map((k) => ({ key: k, label: TOOL_LABELS[k] })),
];

const rows = ref<any[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = 50;
const toolFilter = ref('');
const keyword = ref('');
const loading = ref(false);
const tableEl = ref<HTMLElement | null>(null);
const viewMode = ref<'sessions' | 'summaries'>('summaries'); // 摘要为主，原始对话为辅
let searchTimer: number | undefined;

// ========== 摘要日历：按 AI 对话时间筛选某一天（如看昨天做了什么） ==========
const dateFilter = ref('');            // YYYY-MM-DD，空 = 不过滤
const calendarOpen = ref(false);
const calYear = ref(new Date().getFullYear());
const calMonth = ref(new Date().getMonth());
const dateCounts = ref<Record<string, number>>({});
const dateFilterLabel = computed(() => {
  const d = dateFilter.value;
  if (!d) return '按日期筛选';
  if (d === todayKey()) return `今天 ${d.slice(5)}`;
  if (d === yesterdayKey()) return `昨天 ${d.slice(5)}`;
  return d;
});

function dkey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function todayKey(): string { return dkey(new Date()); }
function yesterdayKey(): string { const d = new Date(); d.setDate(d.getDate() - 1); return dkey(d); }

const calCells = computed(() => {
  const first = new Date(calYear.value, calMonth.value, 1);
  const startPad = first.getDay();
  const daysInMonth = new Date(calYear.value, calMonth.value + 1, 0).getDate();
  const cells: Array<{ date: string; day: number | string; count: number }> = [];
  for (let i = 0; i < startPad; i++) cells.push({ date: '', day: '', count: 0 });
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${calYear.value}-${String(calMonth.value + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    cells.push({ date: key, day: d, count: dateCounts.value[key] || 0 });
  }
  while (cells.length % 7 !== 0) cells.push({ date: '', day: '', count: 0 });
  return cells;
});

async function loadDateCounts() {
  try {
    const r = await API.radar.summaryDates({ tool: toolFilter.value || undefined });
    const map: Record<string, number> = {};
    for (const it of r?.dates || []) map[it.date] = Number(it.count) || 0;
    dateCounts.value = map;
  } catch { dateCounts.value = {}; }
}

function toggleCalendar() {
  calendarOpen.value = !calendarOpen.value;
  if (calendarOpen.value) {
    const d = dateFilter.value ? new Date(dateFilter.value + 'T00:00:00') : new Date();
    if (!isNaN(d.getTime())) { calYear.value = d.getFullYear(); calMonth.value = d.getMonth(); }
    void loadDateCounts();
  }
}
function shiftCalMonth(delta: number) {
  const d = new Date(calYear.value, calMonth.value + delta, 1);
  calYear.value = d.getFullYear();
  calMonth.value = d.getMonth();
}
function pickDate(key: string) {
  if (!key) return;
  dateFilter.value = key;
  calendarOpen.value = false;
  page.value = 1;
  void load();
}
function clearDateFilter() {
  if (!dateFilter.value) { calendarOpen.value = false; return; }
  dateFilter.value = '';
  calendarOpen.value = false;
  page.value = 1;
  void load();
}

/** 笔记库里有、还没入库的会话文件数（>0 时按钮上带数字） */
const gapCount = ref(0);
const backfilling = ref(false);

/** 探测未入库数量（只读） */
async function loadGap() {
  try {
    const r: any = await API.kb.gap();
    gapCount.value = (Number(r?.notes) || 0) + (Number(r?.sessions) || 0);
  } catch { gapCount.value = 0; }
}

/** 扫描笔记库并补齐入库：笔记库里有、会话库没记录的文件补进会话库 */
async function backfillSessions() {
  if (backfilling.value) return;
  backfilling.value = true;
  try {
    const r: any = await API.kb.backfill();
    if (!r?.ok) {
      alert('补齐失败：' + (r?.error || '未知错误'));
      return;
    }
    const before = r.before || { notes: 0, sessions: 0 };
    const after = r.after || { notes: 0, sessions: 0 };
    gapCount.value = (Number(after.notes) || 0) + (Number(after.sessions) || 0);
    const beforeAll = (Number(before.notes) || 0) + (Number(before.sessions) || 0);
    const afterAll = (Number(after.notes) || 0) + (Number(after.sessions) || 0);
    alert(beforeAll === 0
      ? `扫描完成：笔记库里的文件都已入库（${r.index?.total ?? 0} 篇笔记、${before.sessions} 条会话），没有需要补的`
      : `补齐完成：补进 ${beforeAll - afterAll} 个（笔记 ${before.notes} 个、会话 ${before.sessions} 条）；仍未入库 ${afterAll} 个`);
    await load();
  } catch (e: any) {
    alert('补齐失败：' + (e?.message || e));
  } finally {
    backfilling.value = false;
  }
}

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));

async function load() {
  loading.value = true;
  try {
    if (viewMode.value === 'summaries') {
      const res = await API.radar.summaries({
        tool: toolFilter.value || undefined,
        q: keyword.value.trim() || undefined,
        date: dateFilter.value || undefined,
        page: page.value,
        pageSize,
      });
      rows.value = res.rows || [];
      total.value = Number(res.total) || 0;
    } else {
      const res = await API.radar.sessions({ tool: toolFilter.value || undefined, q: keyword.value.trim() || undefined, page: page.value, pageSize });
      rows.value = res.rows || [];
      total.value = Number(res.total) || 0;
    }
  } catch { rows.value = []; total.value = 0; }
  finally { loading.value = false; }
  // 翻页/搜索后回到列表顶部
  await nextTick();
  if (tableEl.value) tableEl.value.scrollTop = 0;
}

function setToolFilter(key: string) {
  toolFilter.value = key;
  // MengTide 自有对话只有摘要（原始对话在项目 / 笔记工作区里），筛到它时自动回到摘要视图
  if (key === 'qihang' && viewMode.value === 'sessions') viewMode.value = 'summaries';
  page.value = 1;
  void load();
  if (viewMode.value === 'summaries') void loadDateCounts();
}
function setViewMode(mode: 'sessions' | 'summaries') {
  if (viewMode.value === mode) return;
  viewMode.value = mode;
  page.value = 1;
  void load();
}
/** 摘要四段卡片逐行渲染：先清洗模板噪音，再剥 ** 加粗标记，保留换行结构 */
function summaryLines(summary: string): string[] {
  return cleanSummaryText(summary).split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.replace(/\*\*/g, ''));
}
function goPage(p: number) {
  page.value = p;
  void load();
}
function onSearchInput() {
  if (searchTimer) window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => { page.value = 1; void load(); }, 300);
}
function openSession(s: any) {
  router.push({ path: `/radar/session/${encodeURIComponent(s.tool)}/${encodeURIComponent(s.sessionId)}` });
}
/** 摘要卡片 → 独立摘要详情页（整页专注阅读摘要，可再跳对话原文） */
function openSummary(s: any) {
  router.push({ path: `/radar/summary/${encodeURIComponent(s.tool)}/${encodeURIComponent(s.sessionId)}` });
}

// ========== 摘要卡片快捷动作：记为待办 / 归入工作项 ==========
const actBusy = ref('');
const todoDoneKey = ref('');
let todoDoneTimer: number | undefined;
function keyOf(s: any): string {
  return `${s.tool}/${s.sessionId}`;
}
async function actTodo(s: any) {
  if (actBusy.value) return;
  const key = keyOf(s);
  actBusy.value = key + ':todo';
  try {
    const r = await summaryToTodo({ tool: s.tool, sessionId: s.sessionId, title: s.title, summary: s.summary, firstUser: s.firstUser, projectDir: s.projectDir });
    if (!r.ok) { alert('记为待办失败：' + (r.error || '未知错误')); return; }
    todoDoneKey.value = key;
    if (todoDoneTimer) window.clearTimeout(todoDoneTimer);
    todoDoneTimer = window.setTimeout(() => { todoDoneKey.value = ''; todoDoneTimer = undefined; }, 2600);
  } finally {
    actBusy.value = '';
  }
}
async function actWorkItem(s: any) {
  if (actBusy.value) return;
  actBusy.value = keyOf(s) + ':work';
  try {
    const r = await summaryToWorkItem({ tool: s.tool, sessionId: s.sessionId, title: s.title, summary: s.summary, firstUser: s.firstUser, projectDir: s.projectDir });
    if (r.ok && r.id) router.push(`/work/${r.id}`);
    else alert('归入工作项失败：' + (r.error || '未知错误'));
  } finally {
    actBusy.value = '';
  }
}

// ========== 批量重摘（按当前筛选范围，免门槛全文重摘） ==========
const regenning = ref(false);
const regenTip = ref('');
const regenTipErr = ref(false);
let regenTipTimer: number | undefined;

async function regenBatch() {
  if (regenning.value) return;
  const scope = `${toolFilter.value ? toolLabel(toolFilter.value) : '全部工具'}${dateFilter.value ? ` · ${dateFilter.value}` : ''}${keyword.value.trim() ? ` · 关键词「${keyword.value.trim()}」` : ''}`;
  if (!window.confirm(`将对「${scope}」命中的摘要会话逐条强制重新提炼（免门槛全文重摘，后台单次 AI 调用逐条排队）。\n\n可能耗时较长，期间可继续浏览，确认继续？`)) return;
  regenning.value = true;
  if (regenTipTimer) { window.clearTimeout(regenTipTimer); regenTipTimer = undefined; }
  regenTip.value = '';
  try {
    const r = await API.radar.summaryRegenBatch({ tool: toolFilter.value || undefined, q: keyword.value.trim() || undefined, date: dateFilter.value || undefined });
    if (r?.ok) {
      const n = Number(r.count) || 0;
      regenTipErr.value = false;
      regenTip.value = n
        ? `已入队 ${n} 条${n >= 200 ? '（单批上限 200 条，剩余可再点一次）' : ''}，后台逐条重摘中`
        : '当前筛选没有可重摘的摘要';
      // 后台逐条消化，稍后自动刷新一次列表，让先完成的摘要先显示出来
      if (n) window.setTimeout(() => { void load(); }, 8000);
    } else {
      regenTipErr.value = true;
      regenTip.value = r?.error || '批量重摘提交失败';
    }
  } catch (e: any) {
    regenTipErr.value = true;
    regenTip.value = e?.message || String(e);
  } finally {
    regenning.value = false;
    regenTipTimer = window.setTimeout(() => { regenTip.value = ''; }, 8000);
  }
}

// ========== 全量重摘（分块摘要作业：3 路并发 / 可取消 / 可续跑） ==========
const digestAll = ref<RadarDigestAllProgress | null>(null);
const digestAllRunning = computed(() => !!digestAll.value?.running);
const digestAllPct = computed(() => {
  const p = digestAll.value;
  if (!p || !p.total) return 0;
  return Math.min(100, Math.round((p.done / p.total) * 100));
});
const digestAllText = computed(() => {
  const p = digestAll.value;
  if (!p) return '';
  const parts = [`已重摘 ${p.ok}`, `失败 ${p.failed}`, `指纹一致跳过 ${p.skippedMark}`, `人工修改保留 ${p.skippedHuman}`];
  const cost = `新摘分段 ${p.mapped} · AI 调用 ${p.calls}`;
  if (p.running) return `${p.done} / ${p.total} 个会话 · ${parts.join('，')} · ${cost}${p.current ? ` · 正在处理「${p.current}」` : ''}`;
  const tail = p.cancelled ? '（已取消，再次点击可续跑）' : p.error ? `（中止：${p.error}）` : '（完成）';
  return `${p.done} / ${p.total} 个会话${tail} · ${parts.join('，')} · ${cost}`;
});
let offDigestAll: (() => void) | undefined;
let digestAllReloadTimer: number | undefined;
async function startDigestAll() {
  if (digestAllRunning.value) return;
  if (!window.confirm('将把本机采集到的全部高价值会话按「分块摘要」重新提炼（顶层卡片 + 每段摘要），后台 3 路并发，耗时可能 1~2 小时。\n\n人工改过的摘要文件会跳过；可随时取消，再次点击从中断处续跑。确认开始？')) return;
  try {
    const r = await API.radar.digestAll();
    if (r?.ok) digestAll.value = r.progress;
    else window.alert(r?.error || '全量重摘启动失败');
  } catch (e: any) {
    window.alert(e?.message || String(e));
  }
}
async function stopDigestAll() {
  try { await API.radar.digestAllCancel(); } catch { /* 状态以事件为准 */ }
}
function onDigestAllEvent(p: RadarDigestAllProgress) {
  const wasRunning = !!digestAll.value?.running;
  digestAll.value = p;
  // 作业结束（或每隔 15 秒）刷新一次摘要列表，让新摘要显示出来
  if (wasRunning && !p.running) {
    void load();
    void loadDateCounts();
    return;
  }
  if (p.running && !digestAllReloadTimer) {
    digestAllReloadTimer = window.setTimeout(() => {
      digestAllReloadTimer = undefined;
      if (viewMode.value === 'summaries' && digestAll.value?.running) void load();
    }, 15_000);
  }
}

// ========== 搜索词高亮（与 findSessions 同口径：整词 + 中文 2 字词兜底） ==========
const hlTerms = computed(() => {
  const kw = keyword.value.trim();
  if (!kw) return [];
  const terms = new Set<string>([kw]);
  const chars = [...kw.replace(/[^\u4e00-\u9fa5]/g, '')];
  if (chars.length >= 2) {
    for (let i = 0; i + 1 < chars.length; i += 2) terms.add(chars[i] + chars[i + 1]);
    if (chars.length % 2 === 1) terms.add(chars[chars.length - 2] + chars[chars.length - 1]);
  }
  return [...terms];
});

function hlSegments(text: string): { t: string; hit: boolean }[] {
  const src = String(text || '');
  const terms = hlTerms.value;
  if (!terms.length || !src) return [{ t: src, hit: false }];
  const lower = src.toLowerCase();
  const ranges: [number, number][] = [];
  for (const term of terms) {
    const t = term.toLowerCase();
    let idx = lower.indexOf(t);
    while (idx !== -1) {
      ranges.push([idx, idx + t.length]);
      idx = lower.indexOf(t, idx + 1);
    }
  }
  if (!ranges.length) return [{ t: src, hit: false }];
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r] as [number, number]);
  }
  const segs: { t: string; hit: boolean }[] = [];
  let pos = 0;
  for (const [s, e] of merged) {
    if (s > pos) segs.push({ t: src.slice(pos, s), hit: false });
    segs.push({ t: src.slice(s, e), hit: true });
    pos = e;
  }
  if (pos < src.length) segs.push({ t: src.slice(pos), hit: false });
  return segs;
}
function goBack() {
  router.push('/overview');
}

function fmtClock(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function shortDir(dir: string): string {
  const d = String(dir || '').replace(/\\/g, '/');
  if (!d) return '';
  const parts = d.split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : d;
}

let offDigestUpdated: (() => void) | undefined;
let digestReloadTimer: number | undefined;
onMounted(() => {
  load();
  void loadGap();
  void loadDateCounts();
  // 全量重摘进度：进入页面先查一次状态（作业可能还在后台跑），之后靠事件
  offDigestAll = API.on('radar:digest:event', onDigestAllEvent);
  void API.radar.digestAllStatus?.().then((r: any) => { if (r?.ok && r.progress) digestAll.value = r.progress; }).catch(() => { /* 无状态 */ });
  // 工作台对话结束、即时摘要落盘后刷新摘要列表（同一轮内多次落盘只刷一次）
  offDigestUpdated = API.on('chat:digest-updated', () => {
    if (viewMode.value !== 'summaries') return;
    if (digestReloadTimer) window.clearTimeout(digestReloadTimer);
    digestReloadTimer = window.setTimeout(() => { void load(); void loadDateCounts(); }, 400);
  });
});
onUnmounted(() => {
  offDigestUpdated?.();
  offDigestAll?.();
  if (digestReloadTimer) window.clearTimeout(digestReloadTimer);
  if (digestAllReloadTimer) window.clearTimeout(digestAllReloadTimer);
  if (todoDoneTimer) window.clearTimeout(todoDoneTimer);
});
</script>

<style scoped>
.rall-view {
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
.sh-left { display: flex; align-items: center; gap: 12px; min-width: 0; }
.sh-left h1 { margin: 0; font-size: 18px; }
.header-sub { font-size: 12px; margin-top: 3px; }
.back-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  padding: 5px 7px;
}
.search-input { width: 260px; font-size: 12.5px; }
.backfill-btn { flex-shrink: 0; display: inline-flex; align-items: center; gap: 5px; }

.filter-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.filter-chip {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 999px;
  cursor: pointer;
  transition: all 0.15s;
}
.filter-chip:hover { color: var(--text-primary); border-color: var(--text-muted); }
.filter-chip.on { background: var(--primary); border-color: var(--primary); color: #fff; font-weight: 600; }
.view-sep { width: 1px; height: 16px; background: var(--border); margin: 0 4px; flex-shrink: 0; }
.view-label { font-size: 12px; flex-shrink: 0; }
.regen-btn { margin-left: auto; display: inline-flex; align-items: center; gap: 5px; }
.regen-btn + .regen-btn { margin-left: 8px; }
.regen-tip { font-size: 12px; }
.regen-tip.err { color: var(--danger); }
/* 全量重摘进度条 */
.digest-all { display: flex; align-items: center; gap: 12px; padding: 8px 4px 0; }
.digest-all.done { opacity: 0.85; }
.da-bar { flex-shrink: 0; width: 160px; height: 6px; border-radius: 999px; background: var(--surface-2); overflow: hidden; }
.da-bar i { display: block; height: 100%; background: var(--primary); border-radius: 999px; transition: width 0.4s; }
.da-text { font-size: 12px; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.da-cancel { flex-shrink: 0; }

.summary-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px;
}
.summary-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  padding: 12px 16px;
  cursor: pointer;
  transition: border-color 0.15s;
}
.summary-card:hover { border-color: var(--primary); }
.sc-head { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
.sc-badge { flex-shrink: 0; font-size: 10px; padding: 1px 6px; }
.sc-title { flex: 1; min-width: 0; font-weight: 600; color: var(--text-primary); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sc-orig { font-size: 11px; max-width: 200px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0; }
.sc-ts { font-family: var(--font-mono); font-size: 11px; flex-shrink: 0; }
.sc-body { font-size: 12px; line-height: 1.7; display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; }
.sc-line { white-space: pre-wrap; word-break: break-word; }
.sc-acts { display: flex; align-items: center; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border); }
.sc-act {
  padding: 2px 9px; border: 1px solid var(--border); border-radius: 6px; background: transparent;
  color: var(--text-secondary); font: inherit; font-size: 11.5px; cursor: pointer; transition: all 0.15s;
}
.sc-act:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.sc-act:disabled { opacity: 0.6; cursor: default; }
.sc-act-primary:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }

.session-table {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
}
.session-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 9px 16px;
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
  cursor: pointer;
}
.session-row:last-child { border-bottom: none; }
.session-row:hover { background: var(--primary-soft); }
.sm-time { font-family: var(--font-mono); font-size: 11.5px; color: var(--text-muted); width: 108px; flex-shrink: 0; }
.sm-tool { font-weight: 600; color: var(--text-primary); min-width: 92px; flex-shrink: 0; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
/* 摘要卡片头部工具名按内容宽度，不占固定列宽也不换行（mac 字体较宽时 Claude Code 会被 92px 挤成两行） */
.sc-head .sm-tool { min-width: 0; }
.sm-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: var(--text-muted); opacity: 0.4; }
.sm-dot.run { background: var(--primary); opacity: 1; }
.sm-title { flex: 1; min-width: 0; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sm-project { font-family: var(--font-mono); font-size: 11px; max-width: 180px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0; }
.sm-summary { font-size: 11.5px; max-width: 260px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0; }
.sm-count { flex-shrink: 0; font-size: 11px; }
.row-empty { padding: 24px; text-align: center; font-size: 12.5px; }

.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 14px;
  flex-shrink: 0;
}
.pager-info { font-size: 12px; font-variant-numeric: tabular-nums; }

/* ========== 摘要日历（按日期筛选） ========== */
.date-filter-wrap { position: relative; display: inline-flex; align-items: center; gap: 4px; }
.date-chip { display: inline-flex; align-items: center; gap: 5px; }
.date-clear {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-muted);
  border-radius: 999px;
  width: 24px; height: 24px;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}
.date-clear:hover { color: var(--danger); border-color: var(--danger); }
.cal-mask { position: fixed; inset: 0; z-index: 40; }
.cal-pop {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 41;
  width: 268px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.16);
  box-sizing: border-box;
}
.cal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.cal-title { font-size: 13px; font-weight: 600; color: var(--text-primary); font-variant-numeric: tabular-nums; }
.cal-nav {
  border: none; background: transparent; color: var(--text-secondary);
  font-size: 18px; line-height: 1; width: 28px; height: 28px; border-radius: 7px; cursor: pointer;
}
.cal-nav:hover { background: var(--hover); color: var(--text-primary); }
.cal-quick { display: flex; gap: 6px; margin-bottom: 10px; }
.cal-quick-btn {
  flex: 1;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-secondary);
  border-radius: 7px;
  padding: 4px 0;
  font-size: 11.5px;
  cursor: pointer;
}
.cal-quick-btn:hover { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.cal-week { display: grid; grid-template-columns: repeat(7, 1fr); margin-bottom: 4px; }
.cal-week span { text-align: center; font-size: 11px; color: var(--text-muted); padding: 2px 0; }
.cal-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
.cal-cell {
  position: relative;
  height: 34px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 0;
}
.cal-cell.blank { cursor: default; pointer-events: none; }
.cal-cell:not(.blank):hover { background: var(--primary-soft); color: var(--primary); }
.cal-cell.today { box-shadow: inset 0 0 0 1px var(--primary); }
.cal-cell.has { font-weight: 600; }
.cal-cell.on { background: var(--primary); color: #fff; }
.cal-cell.on .cal-badge { color: #fff; opacity: 0.9; }
.cal-badge {
  position: absolute;
  right: 3px;
  top: 2px;
  font-size: 9px;
  line-height: 1;
  color: var(--primary);
  font-weight: 600;
}

mark.hl {
  background: color-mix(in srgb, var(--primary) 16%, transparent);
  color: var(--primary);
  font-weight: 600;
  padding: 0 1px;
  border-radius: 2px;
}
</style>
