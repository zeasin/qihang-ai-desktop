<template>
  <div class="page today-view">
    <!-- ========== 页头 ========== -->
    <header class="today-hero">
      <div class="hero-main">
        <div class="hero-date">
          <h1 class="hero-day">{{ pageDateStr }}</h1>
          <span class="hero-week">{{ pageWeekStr }}</span>
        </div>
        <p class="hero-sub">
          <span>{{ greeting }}</span>
          <span v-if="digestMeta" class="hero-meta"><AppIcon name="file-text" :size="12" />{{ digestMeta }}</span>
        </p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" :disabled="digestLoading" @click="loadNoteDigest(true)">
          <AppIcon name="refresh-cw" :size="13" />{{ digestLoading ? '扫描中…' : '重新扫描' }}
        </button>
        <button class="btn btn-sm btn-secondary" :disabled="syncing" @click="syncDone" title="把笔记里已勾选的 - [x] 对应任务标记完成">
          <AppIcon name="check" :size="13" />同步完成项
        </button>
        <button class="btn btn-sm btn-secondary" @click="openNotes">
          <AppIcon name="book-open" :size="13" />浏览笔记
        </button>
        <button class="icon-btn" @click="openConfig" title="管理项目"><AppIcon name="settings" :size="14" /></button>
      </div>
    </header>

    <!-- 一个笔记库都没有：AI 功能门禁 -->
    <NotesGate
      v-if="notesLoaded && !kbCount"
      compact
      desc="今天的待办、跟进、工作日志全部由笔记库提炼，添加至少一个笔记库后自动可用；数据集、提醒不受影响。"
      @ready="onGateReady"
    />

    <template v-else>
      <!-- ========== 指标卡片 ========== -->
      <div v-if="notesLoaded && kbCount" class="kpi-grid">
        <div class="kpi-card kpi-primary">
          <span class="kpi-icon"><AppIcon name="list-checks" :size="17" /></span>
          <div class="kpi-info">
            <b class="kpi-value">{{ digestPending.length + todos.length }}</b>
            <span class="kpi-label">待你处理</span>
          </div>
          <span class="kpi-hint">本地 {{ todos.length }} · 笔记 {{ digestPending.length }}</span>
        </div>
        <div class="kpi-card kpi-success">
          <span class="kpi-icon"><AppIcon name="check" :size="17" /></span>
          <div class="kpi-info">
            <b class="kpi-value">{{ digestDoneCount }}</b>
            <span class="kpi-label">笔记已勾</span>
          </div>
          <span class="kpi-hint">已完成条目</span>
        </div>
        <div class="kpi-card kpi-warn">
          <span class="kpi-icon"><AppIcon name="refresh-cw" :size="17" /></span>
          <div class="kpi-info">
            <b class="kpi-value">{{ stats.todayModified }}</b>
            <span class="kpi-label">今日更新</span>
          </div>
          <span class="kpi-hint">篇笔记有改动</span>
        </div>
        <div class="kpi-card">
          <span class="kpi-icon"><AppIcon name="file-text" :size="17" /></span>
          <div class="kpi-info">
            <b class="kpi-value">{{ stats.fileCount }}</b>
            <span class="kpi-label">笔记文件</span>
          </div>
          <span class="kpi-hint">篇 Markdown</span>
        </div>
      </div>

      <div class="today-grid" :class="{ single: !(notesLoaded && kbCount) }">
        <!-- ========== 左栏：昨日简报 + 工作日志 ========== -->
        <div class="today-main">
          <!-- 昨日简报（AI 生成，昨日雷达动态 + 今日待办；失败回落原规则简报） -->
          <div class="brief-slot">
          <section class="today-card brief-card">
            <div class="card-head">
              <span class="card-icon icon-primary"><AppIcon name="sparkles" :size="15" /></span>
              <div class="card-head-text">
                <h2 class="card-title">昨日简报</h2>
                <p class="card-sub">{{ briefMetaText }}</p>
              </div>
              <div class="card-tools">
                <button class="tool-pill" :disabled="briefLoading" title="查看历史简报（笔记库「日报/AI活动」目录，按日期逐份保存）" @click="goBriefHistory">
                  <AppIcon name="history" :size="12" />历史
                </button>
                <button class="tool-icon" :disabled="briefLoading" :title="briefLoading ? '生成中…' : '重新生成（覆盖落盘文件，不重推飞书）'" @click="regenBrief">
                  <AppIcon name="refresh-cw" :size="12" :class="{ spin: briefLoading }" />
                </button>
              </div>
            </div>
            <div class="card-body">
              <div v-if="briefLoading && !briefMd" class="brief-body"><p>正在汇总昨日 AI 工具动态（按项目）、用户笔记、官网数据与外部消息，生成昨日简报…（首次约十几秒）</p></div>
              <div v-else-if="briefMd" class="brief-body brief-md brief-scroll" v-html="briefHtml"></div>
              <div v-else-if="briefEmpty" class="brief-body"><p>昨天没有 AI 会话、用户笔记更新、官网数据或外部消息。开始工作后，明天早上这里会生成昨日简报。</p></div>
              <div v-else class="brief-body">
                <p v-for="(line, i) in briefLines" :key="i" v-html="line"></p>
              </div>
              <!-- 生成失败：完整显示错误，并允许切换大模型重试 -->
              <div v-if="briefError" class="brief-error">
                <div class="brief-error-msg">❌ 昨日简报生成失败：{{ briefError }}</div>
                <div class="brief-error-actions">
                  <select v-model="briefModel" class="brief-model-select" :disabled="briefLoading" title="选择本次重试使用的大模型">
                    <option value="">默认{{ briefDefaultModelLabel || '（pi 默认模型）' }}</option>
                    <option v-for="m in briefModels" :key="m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}</option>
                  </select>
                  <button class="btn btn-sm btn-primary" :disabled="briefLoading" @click="regenBrief">{{ briefLoading ? '生成中…' : '用所选模型重试' }}</button>
                </div>
              </div>
            </div>
          </section>
          </div>

          <!-- 工作日志（笔记库最近更新的文档，默认精简显示 5 条） -->
          <section v-if="notesLoaded && kbCount" class="today-card worklog-card">
            <div class="card-head">
              <span class="card-icon icon-muted"><AppIcon name="history" :size="15" /></span>
              <div class="card-head-text">
                <h2 class="card-title">最近更新</h2>
                <p class="card-sub">笔记库最近更新的文档</p>
              </div>
              <span class="count-pill">{{ recentFiles.length }}</span>
            </div>
            <div class="worklog-list">
              <div
                v-for="f in visibleRecentFiles"
                :key="f.projectId + '/' + f.rel"
                class="worklog-row"
                :title="f.projectName + ' / ' + f.rel + '（点击在笔记中打开）'"
                @click="openNoteFile(f)"
              >
                <span class="worklog-icon"><AppIcon name="file-text" :size="12" /></span>
                <span class="worklog-text">
                  <b>{{ f.rel.split('/').pop() }}</b>
                  <em>{{ f.projectName }}{{ f.rel.includes('/') ? '/' + f.rel.split('/').slice(0, -1).join('/') : '' }}</em>
                </span>
                <span class="todo-dt">{{ fileTime(f.mtime) }}</span>
              </div>
              <div v-if="!recentFiles.length" class="empty-row">笔记库最近没有文件更新</div>
              <button v-if="recentFiles.length > 5" class="worklog-more" @click="showAllFiles = !showAllFiles">
                {{ showAllFiles ? '收起' : `展开全部 ${recentFiles.length} 篇` }}
                <span class="hidden-caret">{{ showAllFiles ? '▴' : '▾' }}</span>
              </button>
            </div>
          </section>

          <!-- 提醒日程（来自事项页「提醒」，展示最近 3 条即将触发） -->
          <section v-if="notesLoaded && kbCount" class="today-card reminder-card">
            <div class="card-head">
              <span class="card-icon icon-muted"><AppIcon name="bell-ring" :size="15" /></span>
              <div class="card-head-text">
                <h2 class="card-title">提醒日程</h2>
                <p class="card-sub">即将到来的定时提醒</p>
              </div>
              <span class="count-pill">{{ upcomingReminders.length }}</span>
            </div>
            <div class="reminder-list">
              <div
                v-for="r in upcomingReminders"
                :key="r.id"
                class="reminder-row"
                title="在事项页管理提醒"
                @click="goItems"
              >
                <span class="reminder-when">{{ r.when }}</span>
                <span class="reminder-name">{{ r.name }}</span>
                <AppIcon name="chevron-right" :size="12" />
              </div>
              <div v-if="!upcomingReminders.length" class="empty-row reminder-empty" @click="goItems">
                暂无启用的提醒，去事项页添加
              </div>
            </div>
          </section>
        </div>

        <!-- ========== 右栏：等你处理 ========== -->
        <aside v-if="notesLoaded && kbCount" class="today-side">
          <section class="today-card todo-card">
            <div class="card-head">
              <span class="card-icon icon-primary"><AppIcon name="list-checks" :size="15" /></span>
              <div class="card-head-text">
                <h2 class="card-title">等你处理</h2>
                <p class="card-sub">本地待办 + 笔记库提炼</p>
              </div>
              <span class="count-pill accent">{{ digestPending.length + todos.length }}</span>
            </div>
            <div class="todo-list">
        <!-- 本地待办（可勾选） -->
        <template v-if="todos.length">
          <div class="todo-group-head">
            <span class="todo-group-name"><AppIcon name="list-checks" :size="12" />本地待办</span>
            <span class="todo-group-count">{{ todos.length }}</span>
          </div>
          <div
            v-for="t in todos"
            :key="'lt' + t.id"
            class="todo-row"
            :class="{ done: t.status === 'done', overdue: t.due_date && t.due_date < todayStr && t.status !== 'done' }"
          >
            <button
              class="todo-check"
              :title="t.status === 'done' ? '标记为未完成' : '标记完成'"
              @click="toggleTodo(t)"
            >
              <AppIcon v-if="t.status === 'done'" name="check" :size="11" />
            </button>
            <div class="todo-main">
              <div class="todo-title">{{ t.title }}</div>
              <div class="todo-meta">
                <span class="todo-badge badge-local">本地待办</span>
                <span
                  v-if="t.due_date"
                  class="todo-badge"
                  :class="{ 'badge-warn': t.due_date < todayStr && t.status !== 'done' }"
                >到期 {{ t.due_date }}</span>
              </div>
            </div>
          </div>
        </template>

        <!-- 来自笔记的待办（循环待办 + 普通笔记待办，按 项目+文件 分组） -->
        <template v-for="g in digestTodoGroups" :key="g.project + '/' + g.file">
          <div class="todo-group-head" :title="g.project + ' / ' + g.file">
            <span class="todo-group-name"><AppIcon name="file-text" :size="12" />{{ g.file }}</span>
            <span class="todo-group-proj">{{ g.project }}</span>
            <span class="todo-group-count">{{ g.items.length }}</span>
          </div>
          <div
            v-for="t in g.items"
            :key="g.project + '/' + g.file + ':' + t.line"
            class="todo-row clickable"
            :class="{ 'is-recurring': t.recurring }"
            :title="g.project + ' / ' + g.file + ':' + t.line + (t.recurring ? ' · ' + t.schedule + ' · 本轮到期 ' + t.occurrence : '') + '（点击打开笔记编辑）'"
            @click="openDigestTodoNote(t)"
          >
            <button
              class="todo-check"
              :disabled="checking === g.project + '/' + g.file + ':' + t.line"
              :title="checking === g.project + '/' + g.file + ':' + t.line ? '正在处理…' : (t.recurring ? '标记本轮完成（下个周期自动重新出现）' : '勾选完成并回写笔记')"
              @click.stop="checkDigestTodo(t, g.file)"
            >
              <AppIcon v-if="checking === g.project + '/' + g.file + ':' + t.line" name="loader" :size="11" />
            </button>
            <div class="todo-main">
              <div class="todo-title">{{ t.text }}</div>
              <div class="todo-meta">
                <template v-if="t.recurring">
                  <span class="todo-badge badge-cycle"><AppIcon name="refresh-cw" :size="10" />{{ t.recurrence }}</span>
                  <span class="todo-badge" :class="occurrenceUrgent(t) ? 'badge-warn' : 'badge-due'">{{ occurrenceText(t) }}</span>
                  <span class="todo-meta-text">{{ t.project }}</span>
                </template>
                <template v-else>
                  <span class="todo-meta-text">第 {{ t.line }} 行</span>
                </template>
              </div>
            </div>
            <span class="todo-acts">
              <button class="todo-act" title="稍后：明天 09:00 再提醒" @click.stop="snoozeDigestTodo(t)">稍后</button>
              <button class="todo-act" title="忽略：不再出现在待办（可从下方折叠区恢复）" @click.stop="ignoreDigestTodo(t)">忽略</button>
            </span>
          </div>
        </template>

        <div v-if="digestHidden.length" class="hidden-toggle" @click="showHidden = !showHidden">
          <AppIcon name="history" :size="11" />
          <span>已忽略 / 稍后 / 本轮已完成 {{ digestHidden.length }} 条</span>
          <span class="hidden-caret">{{ showHidden ? '▴' : '▾' }}</span>
        </div>
        <template v-if="showHidden">
          <div
            v-for="h in digestHidden"
            :key="h.key"
            class="todo-row hidden-row"
            :title="h.project + ' / ' + h.file + ':' + h.line"
          >
            <span class="hidden-dot"></span>
            <div class="todo-main">
              <div class="todo-title">{{ h.text }}</div>
              <div class="todo-meta">
                <span class="todo-meta-text">{{ h.project }} · {{ hiddenStateLabel(h.state) }}</span>
              </div>
            </div>
            <button class="todo-act" title="恢复显示到待办" @click="restoreDigestTodo(h)">恢复</button>
          </div>
        </template>
        <div v-if="digestPending.length > shownTodoCount" class="empty-row">仅列出前 {{ shownTodoCount }} 条，共 {{ digestPending.length }} 条</div>
        <div v-if="!digestPending.length && !todos.length && !digestHidden.length" class="todo-empty">
          <span class="todo-empty-icon"><AppIcon name="check" :size="16" /></span>
          <span>{{ digestLoading ? '正在扫描笔记…' : '暂时没有待办，好好休息一下' }}</span>
        </div>
            </div>
          </section>

          <!-- 未处理工单（进行中的需求 / BUG / 优化，不含「待办」类型，待办已在「等你处理」） -->
          <section v-if="notesLoaded && kbCount" class="today-card ticket-card">
            <div class="card-head">
              <span class="card-icon icon-muted"><AppIcon name="clipboard-list" :size="15" /></span>
              <div class="card-head-text">
                <h2 class="card-title">未处理工单</h2>
                <p class="card-sub">待处理 / 处理中的需求与问题</p>
              </div>
              <span class="count-pill">{{ openTickets.length }}</span>
            </div>
            <div class="ticket-list">
              <div
                v-for="t in openTickets"
                :key="'tk' + t.id"
                class="ticket-row"
                :title="t.title + '（点击去事项页查看）'"
                @click="goItems"
              >
                <div class="ticket-main">
                  <div class="ticket-title">{{ t.title }}</div>
                  <div class="ticket-meta">
                    <span class="todo-badge badge-type">{{ t.type }}</span>
                    <span class="todo-badge">{{ t.status }}</span>
                    <span v-if="t.owner" class="todo-meta-text">{{ t.owner }}</span>
                  </div>
                </div>
                <span
                  v-if="t.promiseLabel"
                  class="todo-badge"
                  :class="t.promiseUrgent ? 'badge-warn' : 'badge-due'"
                >{{ t.promiseLabel }}</span>
              </div>
              <div v-if="!openTickets.length" class="empty-row">暂无未处理工单</div>
            </div>
          </section>

          <!-- 最近 AI 会话动态 -->
          <section v-if="notesLoaded && kbCount" class="today-card ai-card">
            <div class="card-head">
              <span class="card-icon icon-primary"><AppIcon name="cpu" :size="15" /></span>
              <div class="card-head-text">
                <h2 class="card-title">AI 会话动态</h2>
                <p class="card-sub">运行中 {{ aiStats.running }} 个 · 今日活跃 {{ aiStats.activeToday }} 个</p>
              </div>
              <span class="count-pill" :class="{ accent: aiStats.running > 0 }" title="运行中会话数">{{ aiStats.running }}</span>
            </div>
            <div class="ai-list">
              <div
                v-for="s in aiSessions"
                :key="s.tool + '/' + s.sessionId"
                class="ai-row"
                :title="(s.title || '（无标题）') + ' · ' + toolLabel(s.tool) + '（点击查看会话）'"
                @click="openAiSession(s)"
              >
                <i class="ai-dot" :class="{ run: s.state === 'running' }"></i>
                <span class="ai-tool">{{ toolLabel(s.tool) }}</span>
                <span class="ai-title">{{ s.title || '（无标题）' }}</span>
                <span class="todo-dt">{{ s.sourceUpdatedAt ? relTime(Date.now() - s.sourceUpdatedAt) : '' }}</span>
              </div>
              <div v-if="!aiSessions.length" class="empty-row">暂无 AI 会话记录</div>
              <button class="worklog-more" @click="router.push('/knowledge/sessions')">
                查看全部会话 <AppIcon name="chevron-right" :size="11" />
              </button>
            </div>
          </section>
        </aside>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { marked } from 'marked';
import NotesGate from '@/components/NotesGate.vue';
import AppIcon from '@/components/AppIcon.vue';

const API = window.electronAPI;
const router = useRouter();

const kbCount = ref(0);
const notesLoaded = ref(false);

const openNotes = () => router.push('/knowledge/notes');
const openConfig = () => router.push('/config');

const stats = ref({
  fileCount: 0, notesFileCount: 0, chunkCount: 0, todayModified: 0, projectCount: 0, totalChats: 0, todoPending: 0, todoOverdue: 0, remindersActive: 0, todayDataRecords: 0
});

const todos = ref<any[]>([]);
const todayStr = ref('');

// ========== 页头日期与问候 ==========
const pageDateStr = computed(() => {
  const d = new Date();
  return `${d.getMonth() + 1}月${d.getDate()}日`;
});
const pageWeekStr = computed(() => {
  const w = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return w[new Date().getDay()];
});
const greeting = computed(() => {
  const h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 12) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
});

// ========== 引擎简报（由现有数据汇编，不额外调用 AI） ==========
const briefLines = computed(() => {
  const lines: string[] = [];
  if (digest.value) {
    const dp = digestPending.value.length;
    if (dp) {
      lines.push(`笔记库扫描 <b>${digest.value.scannedFiles ?? 0}</b> 个文件：发现未勾待办 <b>${dp}</b> 项。`);
    }
  }
  return lines.slice(0, 4);
});

// ========== 昨日简报（AI 生成：AI 工具动态 + 笔记库动态；失败时展示错误并可换模型重试） ==========
const briefMd = ref('');
const briefGeneratedAt = ref('');
const briefLoading = ref(false);
const briefEmpty = ref(false);
const briefError = ref('');
// 简报模型：空 = 设置页「昨日简报模型」，未设置则走 pi 默认模型（不回落到后台任务模型）
const BRIEF_MODEL_KEY = 'brief_model_pi';
const briefModel = ref(localStorage.getItem(BRIEF_MODEL_KEY) || '');
const briefModels = ref<any[]>([]);
const briefDefaultModel = ref('');
const briefDefaultModelLabel = computed(() => {
  if (!briefDefaultModel.value) return '';
  const hit = briefModels.value.find((m: any) => m.pattern === briefDefaultModel.value);
  return '（' + (hit ? hit.providerLabel + ' · ' + hit.name : briefDefaultModel.value) + '）';
});
const briefHtml = computed(() => {
  try { return marked.parse(briefMd.value, { async: false }) as string; } catch { return briefMd.value; }
});
const briefMetaText = computed(() => {
  if (briefLoading.value) return '生成中…';
  if (briefGeneratedAt.value) return 'AI 生成 · ' + briefGeneratedAt.value;
  return 'AI 汇总昨日动态与今日待办';
});

async function loadBriefModels() {
  try {
    const [res, cfg] = await Promise.all([API.pi.models(), API.config.get()]);
    briefModels.value = (res?.models || []).filter((m: any) => m.pattern);
    // 默认项标签：优先显示设置页「昨日简报模型」，未单独设置时显示 pi 实际默认模型
    briefDefaultModel.value = String(cfg?.briefModel || '').trim() || String(res?.defaultPattern || '').trim();
  } catch { briefModels.value = []; }
}

async function loadBrief(force = false) {
  if (briefLoading.value) return;
  briefLoading.value = true;
  briefError.value = '';
  try {
    const r: any = await API.radar.brief(force, briefModel.value || undefined);
    if (r?.ok && r.brief) {
      briefMd.value = r.brief;
      briefGeneratedAt.value = r.generatedAt || '';
      briefEmpty.value = false;
      briefError.value = '';
      if (briefModel.value) localStorage.setItem(BRIEF_MODEL_KEY, briefModel.value);
      else localStorage.removeItem(BRIEF_MODEL_KEY);
    } else if (r?.ok && r.empty) {
      briefMd.value = '';
      briefGeneratedAt.value = '';
      briefEmpty.value = true;
      briefError.value = '';
    } else {
      // 生成失败：保留已有内容，错误单独醒目展示（可换模型重试）
      briefError.value = r?.error || '未知错误';
    }
  } catch (e: any) {
    briefError.value = e?.message || String(e);
  } finally {
    briefLoading.value = false;
  }
}
function regenBrief() { void loadBrief(true); }

/** 历史简报入口：跳笔记库默认库的昨日简报文件，文件树里可浏览「日报/AI活动」全部历史 */
async function goBriefHistory() {
  try {
    const libs = (await API.kb.list()) || [];
    const lib = libs.find((l: any) => l.isDefault) || libs[0];
    if (!lib) return;
    const y = new Date();
    y.setDate(y.getDate() - 1);
    const key = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
    router.push({ path: '/knowledge/notes', query: { lib: String(lib.id), file: '日报/AI活动/' + key + '.md' } });
  } catch { /* 忽略 */ }
}

// ========== 智能体雷达：已整体搬进知识库概览页（/knowledge/overview），今天页不再嵌雷达 ==========

function relTime(diff: number): string {
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
}

// ========== 最近更新（笔记库按修改时间倒序；默认只展示前 5 条） ==========
const recentFiles = ref<any[]>([]);
const showAllFiles = ref(false);
const visibleRecentFiles = computed(() => (showAllFiles.value ? recentFiles.value : recentFiles.value.slice(0, 5)));

// ========== 提醒日程（事项页「提醒」里最近将触发的 3 条） ==========
const reminders = ref<any[]>([]);

function nextReminderTime(r: any, now: Date): number | null {
  const [hh, mm] = String(r.time || '09:00').split(':').map((x: string) => Number(x) || 0);
  const at = (y: number, m: number, d: number) => new Date(y, m, d, hh, mm, 0, 0).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const candidates: number[] = [];
  const type = String(r.type || 'once');
  if (type === 'daily') {
    for (let k = 0; k <= 1; k++) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + k);
      candidates.push(at(d.getFullYear(), d.getMonth(), d.getDate()));
    }
  } else if (type === 'weekly') {
    const target = Number(r.day_of_week) || 1; // 1=周一 ... 7=周日
    const jsTarget = target === 7 ? 0 : target;
    let diff = jsTarget - now.getDay();
    if (diff < 0) diff += 7;
    for (let k = 0; k <= 7; k += 7) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + diff + k);
      candidates.push(at(d.getFullYear(), d.getMonth(), d.getDate()));
    }
  } else if (type === 'monthly') {
    const day = Math.max(1, Number(r.day_of_month) || 1);
    for (let k = 0; k <= 2; k++) {
      const first = new Date(today.getFullYear(), today.getMonth() + k, 1);
      const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
      candidates.push(at(first.getFullYear(), first.getMonth(), Math.min(day, lastDay)));
    }
  } else if (type === 'quarterly') {
    // 固定自然季度月份 1/4/7/10；与 cron 一致，该月没有这一号就跳过（如 31 号不触发 4 月）
    const day = Math.max(1, Number(r.day_of_month) || 1);
    for (const y of [today.getFullYear(), today.getFullYear() + 1]) {
      for (const m of [0, 3, 6, 9]) {
        const lastDay = new Date(y, m + 1, 0).getDate();
        if (day <= lastDay) candidates.push(at(y, m, day));
      }
    }
  } else if (type === 'yearly') {
    const parts = String(r.month_day || '1-1').split('-').map((x: string) => Number(x) || 1);
    const month = Math.min(12, Math.max(1, parts[0] || 1));
    const day = Math.max(1, parts[1] || 1);
    for (let k = 0; k <= 1; k++) {
      const y = today.getFullYear() + k;
      const lastDay = new Date(y, month, 0).getDate();
      candidates.push(at(y, month - 1, Math.min(day, lastDay)));
    }
  } else if (type === 'once') {
    const m = String(r.date || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!m) return null;
    candidates.push(at(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  }
  const future = candidates.filter((ts) => ts >= now.getTime()).sort((a, b) => a - b);
  return future.length ? future[0] : null;
}

function formatReminderWhen(ts: number, now: Date): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - dayStart) / 86_400_000);
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}`;
  if (diff > 1 && diff < 7) return `周${'日一二三四五六'[d.getDay()]} ${hm}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

const upcomingReminders = computed(() => {
  const now = new Date();
  const list: any[] = [];
  for (const r of reminders.value) {
    if (!r || r.enabled === 0 || r.enabled === false || String(r.enabled) === '0') continue;
    const ts = nextReminderTime(r, now);
    if (ts == null) continue;
    list.push({ id: r.id, name: r.name || r.message || '提醒', when: formatReminderWhen(ts, now), ts });
  }
  return list.sort((a, b) => a.ts - b.ts).slice(0, 3);
});

const goItems = () => router.push('/items');

// ========== 未处理工单（非「待办」类型、未完结） ==========
const openTickets = ref<any[]>([]);

function ticketPromiseInfo(p: string): { label: string; urgent: boolean } | null {
  const s = String(p || '').trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { label: s.slice(0, 10), urgent: false };
  const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((due - today) / 86_400_000);
  const md = `${m[2]}-${m[3]}`;
  if (diff < 0) return { label: `${md} 已逾期`, urgent: true };
  if (diff === 0) return { label: `${md} 今天`, urgent: true };
  if (diff === 1) return { label: `${md} 明天`, urgent: false };
  return { label: md, urgent: false };
}

// ========== 最近 AI 会话动态 ==========
const aiDashboard = ref<any>(null);
const aiStats = computed(() => aiDashboard.value?.stats || { sessions: 0, messages: 0, running: 0, activeToday: 0 });
const aiSessions = computed(() => (aiDashboard.value?.sessions || []).slice(0, 4));

const TOOL_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code', codex: 'Codex', trae: 'Trae', opencode: 'OpenCode',
  qoder: 'Qoder', zcode: 'ZCode', dsh: 'DSH', pi: 'Pi',
  mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
function toolLabel(tool: string): string {
  return TOOL_LABELS[String(tool || '')] || String(tool || 'AI');
}
function openAiSession(s: any) {
  router.push({ path: `/radar/session/${encodeURIComponent(s.tool)}/${encodeURIComponent(s.sessionId)}` });
}

function fileTime(ts: number): string {
  const d = new Date(ts);
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === new Date().toDateString()) return hm;
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}

// 工作日志条目点击：打开笔记库里对应的最近更新文档
function openNoteFile(f: any) {
  router.push({ path: '/knowledge/notes', query: { lib: String(f.projectId), file: f.rel } });
}

// 笔记库待办点击：直接打开来源笔记并进入编辑态，光标定位到该条待办所在行
function openDigestTodoNote(t: any) {
  router.push({
    path: '/knowledge/notes',
    query: { lib: String(t.project_id), file: t.file, line: String(t.line || ''), edit: '1' },
  });
}

/** 循环待办到期文案：12-20 · 3 天后 / 今天到期 / 明天到期 */
function occurrenceText(t: any): string {
  const m = String(t.occurrence || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return t.occurrence || '';
  const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((due - today) / 86_400_000);
  const md = `${m[2]}-${m[3]}`;
  if (diff < 0) return `${md} · 已过期`;
  if (diff === 0) return `${md} · 今天到期`;
  if (diff === 1) return `${md} · 明天到期`;
  return `${md} · ${diff} 天后到期`;
}

function occurrenceUrgent(t: any): boolean {
  const m = String(t.occurrence || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((due - today) / 86_400_000) <= 1;
}

async function toggleTodo(t: any) {
  // 2026-11-21 待办并入工单：勾选 = 待办工单 状态流转（已完成/待处理）
  const done = t.status === 'done';
  const nextStatus = done ? '待处理' : '已完成';
  await API.ticket.data.update(t.id, { '状态': nextStatus });
  t.status = done ? 'pending' : 'done';
}

async function loadOverviewData() {
  const d = new Date();
  todayStr.value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  try { stats.value = await API.insights.stats(); } catch {}
  // 待办 = 类型'待办'的未完结工单（2026-11-21 待办并入工单）；其余未完结工单进「未处理工单」卡片
  try {
    const all = (await API.ticket.data.list()) || [];
    const isClosed = (t: any) => ['已完成', '已关闭'].includes(String(t['状态'] || ''));
    todos.value = all
      .filter((t: any) => t['类型'] === '待办' && !isClosed(t))
      .map((t: any) => ({ id: t.id, title: t['标题'], status: 'pending' }))
      .slice(0, 8);
    const ts = (v: any): number => {
      const s = String(v || '').trim().replace(' ', 'T');
      const d = new Date(s);
      return isNaN(d.getTime()) ? Number.MAX_SAFE_INTEGER : d.getTime();
    };
    openTickets.value = all
      .filter((t: any) => t['类型'] !== '待办' && !isClosed(t))
      .map((t: any) => {
        const pinfo = ticketPromiseInfo(String(t['承诺时间'] || ''));
        return {
          id: t.id,
          title: String(t['标题'] || '(无标题)'),
          type: String(t['类型'] || '工单'),
          status: String(t['状态'] || '待处理'),
          owner: String(t['处理人'] || ''),
          promiseLabel: pinfo?.label || '',
          promiseUrgent: !!pinfo?.urgent,
          _sort: ts(t['承诺时间']),
          _created: String(t['created_at'] || ''),
        };
      })
      .sort((a: any, b: any) => (a._sort - b._sort) || b._created.localeCompare(a._created))
      .slice(0, 5);
  } catch {}
  try { recentFiles.value = await API.insights.recentFiles(12); } catch {}
  try { reminders.value = (await API.reminder.list()) || []; } catch { reminders.value = []; }
  try { aiDashboard.value = await API.radar.dashboard(); } catch { aiDashboard.value = null; }
  // 数据页退役（本地数据集隐藏）：pendingRecords 不再加载
}

async function loadKbCount() {
  try { kbCount.value = ((await API.kb.list()) || []).length; } catch { kbCount.value = 0; }
  notesLoaded.value = true;
}

// ========== 来自笔记（规则提炼：待办/跟进/日志，出处到项目+文件+行） ==========
const digest = ref<any>(null);
const digestLoading = ref(false);
const syncing = ref(false);
const digestAt = ref('');

// 今天页待办 = 过滤后的 todayTodos（清单文件 + 窗口期内的笔记；忽略/稍后已剔除）；旧版数据回落到原始 todos
const digestPending = computed(() => {
  const d = digest.value;
  if (!d) return [];
  if (Array.isArray(d.todayTodos)) return d.todayTodos;
  return (d.todos || []).filter((t: any) => !t.done);
});
const digestHidden = computed(() => digest.value?.hiddenTodos || []);
const showHidden = ref(false);
const digestDoneCount = computed(() => (digest.value?.todos || []).filter((t: any) => t.done).length);
const digestMeta = computed(() => {
  if (digestLoading.value) return '扫描中…';
  if (!digestAt.value) return '';
  const filtered = Number(digest.value?.filteredTodos) || 0;
  return `已扫描 ${digest.value?.scannedFiles ?? 0} 个文件${filtered ? `，已过滤 ${filtered} 条过时/已完成` : ''}`;
});

// 待办按 项目+来源文件 分组展示；一屏最多 40 条，多了不截断出处信息
const shownTodoCount = 40;
const digestTodoGroups = computed(() => {
  const groups: { project: string; file: string; items: any[] }[] = [];
  const byKey: Record<string, { project: string; file: string; items: any[] }> = {};
  let n = 0;
  for (const t of digestPending.value) {
    if (n >= shownTodoCount) break;
    n++;
    const key = t.project_id + '|' + t.file;
    let g = byKey[key];
    if (!g) { g = byKey[key] = { project: t.project, file: t.file, items: [] }; groups.push(g); }
    g.items.push(t);
  }
  return groups;
});

async function loadNoteDigest(force = false) {
  digestLoading.value = true;
  try {
    const d = await API.noteDigest.extract(force);
    digest.value = d;
    const t = new Date(d.generated_at);
    digestAt.value = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  } catch { digest.value = null; }
  digestLoading.value = false;
}

/** 稍后 / 忽略 / 恢复 后静默刷新：原始扫描结果走缓存，只重新套一遍过滤层 */
async function refreshDigestSilent() {
  try {
    const d = await API.noteDigest.extract(false);
    digest.value = d;
  } catch { /* 保持现有视图 */ }
}

async function snoozeDigestTodo(t: any) {
  try {
    const r = await API.noteDigest.snooze({ projectId: t.project_id, file: t.file, line: t.line, text: t.text });
    if (r?.ok) await refreshDigestSilent();
    else alert(r?.error || '操作失败');
  } catch (e: any) {
    alert('操作失败: ' + (e?.message || e));
  }
}

async function ignoreDigestTodo(t: any) {
  try {
    const r = await API.noteDigest.ignore({ projectId: t.project_id, file: t.file, line: t.line, text: t.text });
    if (r?.ok) await refreshDigestSilent();
    else alert(r?.error || '操作失败');
  } catch (e: any) {
    alert('操作失败: ' + (e?.message || e));
  }
}

async function restoreDigestTodo(h: any) {
  try {
    const r = await API.noteDigest.restore(h.key, h.occurrence);
    if (r?.ok) await refreshDigestSilent();
    else alert(r?.error || '恢复失败');
  } catch (e: any) {
    alert('恢复失败: ' + (e?.message || e));
  }
}

// 来自笔记的待办：页内勾选，状态直接回写笔记文件里的复选框
const checking = ref('');
async function checkDigestTodo(t: any, file: string) {
  const key = t.project + '/' + file + ':' + t.line;
  if (checking.value) return;
  checking.value = key;
  try {
    if (t.recurring) {
      // 循环待办：只记录本轮（到期日）已完成，不改笔记复选框；下个周期自动重新出现
      const r = await API.noteDigest.recurringDone({ key: t.key, occurrence: t.occurrence, text: t.text });
      if (r?.ok) await refreshDigestSilent();
      else alert(r?.error || '操作失败');
    } else {
      const r = await API.noteDigest.checkTodo(t.project_id, file, t.line, t.text, !t.done);
      if (r?.ok) {
        await loadNoteDigest();
      } else {
        alert(r?.error || '回写失败');
      }
    }
  } catch (e: any) {
    alert('操作失败: ' + (e?.message || e));
  }
  checking.value = '';
}

function hiddenStateLabel(state: string): string {
  if (state === 'ignored') return '已忽略';
  if (state === 'snoozed') return '稍后';
  if (state === 'done') return '本轮已完成';
  return state;
}

async function syncDone() {
  syncing.value = true;
  try {
    const r = await API.noteDigest.syncDone();
    if (r?.touched) await loadOverviewData();
    await loadNoteDigest();
    alert(r?.touched ? `已将 ${r.touched} 个勾选完成的任务标记为 done` : '没有匹配的已勾选待办可回写');
  } catch (e: any) {
    alert('同步失败: ' + (e?.message || e));
  }
  syncing.value = false;
}

async function onGateReady() {
  await loadKbCount();
  await loadOverviewData();
  loadNoteDigest();
}

onMounted(() => {
  loadOverviewData();
  loadKbCount();
  loadNoteDigest();
  // 模型列表只用于失败重试，后台加载即可，不能挡在简报生成前面（首次会加载 pi SDK）
  void loadBriefModels();
  loadBrief();
});
</script>

<style scoped>
.today-view { display: flex; flex-direction: column; }
/* 根节点同时是 .page（视口高度 + overflow-y:auto）：内容超高时 flex 会把子项压扁，这里禁止压缩 */
.today-view > * { flex-shrink: 0; }

/* ========== 页头 ========== */
.today-hero {
  display: flex; align-items: flex-end; justify-content: space-between;
  gap: 16px; flex-wrap: wrap; margin-bottom: 18px;
}
.hero-main { min-width: 0; }
.hero-date { display: flex; align-items: baseline; gap: 10px; }
.hero-day { font-size: 26px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.15; color: var(--text-primary); }
.hero-week {
  font-size: 12px; font-weight: 500; color: var(--primary);
  background: var(--primary-soft); padding: 3px 10px; border-radius: 999px;
}
.hero-sub {
  margin-top: 6px; font-size: 12.5px; color: var(--text-muted);
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
}
.hero-meta { display: inline-flex; align-items: center; gap: 4px; color: var(--text-muted); }

/* ========== 指标卡片 ========== */
.kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
.kpi-card {
  display: flex; align-items: center; gap: 12px;
  padding: 14px 16px; min-height: 72px;
  background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
  transition: box-shadow 0.18s, transform 0.18s, border-color 0.18s;
}
.kpi-card:hover { box-shadow: var(--shadow-md); transform: translateY(-1px); }
.kpi-icon {
  width: 38px; height: 38px; border-radius: 11px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: var(--hover); color: var(--text-secondary);
}
.kpi-card.kpi-primary .kpi-icon { background: var(--primary-soft); color: var(--primary); }
.kpi-card.kpi-success .kpi-icon { background: var(--success-soft); color: var(--success); }
.kpi-card.kpi-warn .kpi-icon { background: var(--warning-soft); color: var(--warning); }
.kpi-info { display: flex; flex-direction: column; min-width: 0; }
.kpi-value {
  font-size: 22px; font-weight: 700; line-height: 1.1; color: var(--text-primary);
  font-variant-numeric: tabular-nums; letter-spacing: -0.02em;
}
.kpi-card.kpi-primary .kpi-value { color: var(--primary); }
.kpi-label { font-size: 12px; color: var(--text-muted); margin-top: 3px; }
.kpi-hint {
  margin-left: auto; font-size: 10.5px; color: var(--text-muted);
  text-align: right; line-height: 1.5; max-width: 100px; flex-shrink: 0;
}
.kpi-card.kpi-primary { border-color: rgba(var(--primary-rgb), 0.3); }

/* ========== 主体网格：首行 昨日简报 / 等你处理 等高对齐，次行 工作日志 落在左栏 ========== */
.today-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  grid-template-areas:
    "brief todo"
    "worklog tickets"
    "reminders ai";
  gap: 16px;
  align-items: stretch;
}
.today-grid.single {
  grid-template-columns: minmax(0, 1fr);
  grid-template-areas: "brief";
}
/* 两栏包装只负责 DOM 分组：用 display:contents 让卡片直接参与网格布局 */
.today-main, .today-side { display: contents; }
.brief-slot { grid-area: brief; min-width: 0; }
.worklog-card { grid-area: worklog; }
.reminder-card { grid-area: reminders; }
.ticket-card { grid-area: tickets; }
.ai-card { grid-area: ai; }
.todo-card { grid-area: todo; }
/* 宽屏双栏：首行高度以右侧「等你处理」为主（min 440 / max 620），
   左侧简报脱离文档流铺满同一行高，内容多时内部滚动，不反过来撑高整行 */
@media (min-width: 1181px) {
  .today-grid:not(.single) .brief-slot { position: relative; min-height: 0; }
  .today-grid:not(.single) .brief-slot .brief-card { position: absolute; inset: 0; max-height: none; }
}

/* ========== 卡片通用 ========== */
.today-card {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-sm); overflow: hidden;
}
.card-head {
  display: flex; align-items: center; gap: 10px;
  padding: 13px 16px; border-bottom: 1px solid var(--border);
}
.card-icon {
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
}
.card-icon.icon-primary { background: var(--primary-soft); color: var(--primary); }
.card-icon.icon-muted { background: var(--hover); color: var(--text-secondary); }
.card-head-text { flex: 1; min-width: 0; }
.card-title { font-size: 13.5px; font-weight: 600; color: var(--text-primary); line-height: 1.3; margin: 0; }
.card-sub {
  font-size: 11px; color: var(--text-muted); margin-top: 2px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.card-tools { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.count-pill {
  min-width: 24px; height: 24px; padding: 0 8px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums;
  background: var(--hover); color: var(--text-secondary); flex-shrink: 0;
}
.count-pill.accent { background: var(--primary-soft); color: var(--primary); }
.tool-pill {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 10px;
  border: 1px solid var(--border); border-radius: 999px; background: var(--surface);
  color: var(--text-secondary); font-size: 11.5px; cursor: pointer; transition: all 0.15s;
}
.tool-pill:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.tool-icon {
  width: 26px; height: 26px; border-radius: 50%;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-muted);
  cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: all 0.15s;
}
.tool-icon:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.tool-pill:disabled, .tool-icon:disabled { opacity: 0.5; cursor: default; }
.spin { animation: today-spin 1s linear infinite; }
@keyframes today-spin { to { transform: rotate(360deg); } }

/* ========== 昨日简报 ========== */
/* 限高 + 内部滚动，避免简报/待办把首行拉得过高；待办卡片最少 440px，内容少时不塌 */
.brief-card { display: flex; flex-direction: column; min-width: 0; max-height: 620px; }
.todo-card { display: flex; flex-direction: column; min-width: 0; min-height: 440px; max-height: 620px; }
.brief-card .card-body { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 14px 18px 16px; }
.brief-scroll { flex: 1; min-height: 0; overflow-y: auto; padding-right: 6px; }
.brief-body { display: flex; flex-direction: column; gap: 5px; }
.brief-body p { font-size: 12.5px; line-height: 1.75; color: var(--text-secondary); }
.brief-body p :deep(b) {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  background: var(--primary-soft); color: var(--primary); font-weight: 600;
  font-variant-numeric: tabular-nums; line-height: 1.6;
}
.brief-md { font-size: 13px; line-height: 1.75; color: var(--text-primary); }
.brief-md :deep(h1), .brief-md :deep(h2) { font-size: 14px; margin: 14px 0 6px; color: var(--text-primary); font-weight: 600; }
.brief-md :deep(h1:first-child), .brief-md :deep(h2:first-child) { margin-top: 0; }
.brief-md :deep(h3) { font-size: 13.5px; margin: 12px 0 6px; color: var(--text-primary); font-weight: 600; }
.brief-md :deep(p) { margin: 0 0 8px; }
.brief-md :deep(ul), .brief-md :deep(ol) { margin: 0 0 8px; padding-left: 18px; }
.brief-md :deep(li) { margin-bottom: 3px; color: var(--text-primary); }
.brief-md :deep(strong) { font-weight: 600; }
.brief-md :deep(code) { font-size: 12px; background: var(--hover); border-radius: 4px; padding: 1px 5px; }
/* 生成失败：错误醒目展示 + 换模型重试 */
.brief-error {
  margin-top: 10px; padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, var(--danger) 8%, transparent);
  display: flex; flex-direction: column; gap: 8px;
}
.brief-error-msg { font-size: 12.5px; line-height: 1.6; color: var(--danger); word-break: break-all; }
.brief-error-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.brief-model-select {
  max-width: 280px; font-size: 12px; padding: 4px 8px;
  border: 1px solid var(--border); border-radius: 6px;
  background: var(--surface); color: var(--text-primary); outline: none;
}

/* ========== 最近更新（精简单行，默认 5 条） ========== */
.worklog-list, .reminder-list, .ticket-list, .ai-list { display: flex; flex-direction: column; flex: 1; }
.worklog-row {
  display: flex; align-items: center; gap: 9px;
  padding: 7px 16px; border-top: 1px solid var(--border);
  cursor: pointer; transition: background 0.15s;
}
.worklog-row:first-child { border-top: none; }
.worklog-row:hover { background: var(--primary-soft); }
.worklog-icon {
  width: 24px; height: 24px; border-radius: 7px; flex-shrink: 0;
  background: var(--primary-soft); color: var(--primary);
  display: flex; align-items: center; justify-content: center;
}
.worklog-text { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 6px; overflow: hidden; }
.worklog-text b {
  font-size: 12px; font-weight: 500; color: var(--text-primary);
  flex-shrink: 0; max-width: 62%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.worklog-text em {
  font-style: normal; font-size: 10.5px; color: var(--text-muted);
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.worklog-more {
  display: flex; align-items: center; justify-content: center; gap: 4px;
  width: 100%; border: none; border-top: 1px solid var(--border);
  background: var(--surface-2); color: var(--text-muted);
  font-size: 11px; padding: 7px 12px; cursor: pointer; transition: all 0.15s;
  margin-top: auto;
}
.worklog-more:hover { color: var(--primary); background: var(--primary-soft); }

/* ========== 未处理工单 ========== */
.ticket-row {
  display: flex; align-items: center; gap: 10px;
  padding: 9px 16px; border-top: 1px solid var(--border);
  cursor: pointer; transition: background 0.15s;
}
.ticket-row:first-child { border-top: none; }
.ticket-row:hover { background: var(--primary-soft); }
.ticket-main { flex: 1; min-width: 0; }
.ticket-title {
  font-size: 12.5px; font-weight: 500; color: var(--text-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ticket-meta { display: flex; align-items: center; gap: 6px; margin-top: 4px; flex-wrap: wrap; }
.badge-type { background: var(--primary-soft); color: var(--primary); font-weight: 500; }

/* ========== AI 会话动态 ========== */
.ai-row {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 16px; border-top: 1px solid var(--border);
  cursor: pointer; transition: background 0.15s;
}
.ai-row:first-child { border-top: none; }
.ai-row:hover { background: var(--primary-soft); }
.ai-dot {
  width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
  background: var(--text-muted); opacity: 0.5;
}
.ai-dot.run { background: var(--success); opacity: 1; box-shadow: 0 0 0 3px var(--success-soft); }
.ai-tool {
  font-size: 10.5px; color: var(--primary); background: var(--primary-soft);
  padding: 1px 6px; border-radius: 999px; flex-shrink: 0; white-space: nowrap;
}
.ai-title {
  flex: 1; min-width: 0; font-size: 12px; color: var(--text-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* ========== 提醒日程 ========== */
.reminder-list { display: flex; flex-direction: column; }
.reminder-row {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 16px; border-top: 1px solid var(--border);
  cursor: pointer; transition: background 0.15s;
}
.reminder-row:first-child { border-top: none; }
.reminder-row:hover { background: var(--primary-soft); }
.reminder-when {
  font-size: 11px; font-family: var(--font-mono); color: var(--primary);
  background: var(--primary-soft); padding: 2px 8px; border-radius: 999px;
  flex-shrink: 0; white-space: nowrap;
}
.reminder-name {
  flex: 1; min-width: 0; font-size: 12.5px; color: var(--text-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.reminder-row :deep(svg) { color: var(--text-muted); flex-shrink: 0; }
.reminder-empty { cursor: pointer; }
.reminder-empty:hover { color: var(--primary); }
.todo-dt { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
.empty-row { font-size: 12px; color: var(--text-muted); padding: 18px 14px; text-align: center; }

/* ========== 等你处理 ========== */
.todo-list { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow-y: auto; }
.todo-group-head {
  display: flex; align-items: center; gap: 7px;
  padding: 8px 14px 6px;
  background: var(--surface-2);
  border-top: 1px solid var(--border);
  font-size: 11.5px; color: var(--text-secondary);
}
.todo-group-head:first-child { border-top: none; }
.todo-group-name {
  display: inline-flex; align-items: center; gap: 5px;
  font-weight: 600; color: var(--text-secondary);
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-group-name :deep(svg) { color: var(--primary); flex-shrink: 0; }
.todo-group-proj {
  font-size: 10.5px; color: var(--text-muted);
  padding: 1px 6px; border-radius: 999px; background: var(--hover);
  flex-shrink: 0; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-group-count {
  margin-left: auto; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10.5px; font-family: var(--font-mono); color: var(--text-muted);
  background: var(--hover); flex-shrink: 0;
}
.todo-row {
  position: relative;
  display: flex; align-items: flex-start; gap: 10px;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  transition: background 0.15s;
}
.todo-row:first-child { border-top: none; }
.todo-row:hover { background: var(--primary-soft); }
.todo-row.clickable { cursor: pointer; }
.todo-row.done .todo-title { color: var(--text-muted); text-decoration: line-through; }
.todo-row.overdue { background: var(--danger-soft); }
.todo-row.is-recurring::before {
  content: '';
  position: absolute; left: 0; top: 9px; bottom: 9px; width: 2.5px;
  border-radius: 0 2px 2px 0; background: var(--primary); opacity: 0.65;
}
.todo-check {
  width: 17px; height: 17px; margin-top: 1px;
  border: 1.5px solid var(--text-muted); border-radius: 6px;
  background: var(--surface); cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  color: #fff; flex-shrink: 0; padding: 0;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.todo-check:hover:not(:disabled) { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.todo-check:disabled { cursor: wait; opacity: 0.7; }
.todo-row.done .todo-check { background: var(--primary); border-color: var(--primary); }
.todo-main { flex: 1; min-width: 0; }
.todo-title {
  font-size: 13px; line-height: 1.45; color: var(--text-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-row.clickable:hover .todo-title { color: var(--primary-dark, var(--primary)); }
.todo-meta { display: flex; align-items: center; gap: 6px; margin-top: 4px; flex-wrap: wrap; }
.todo-meta-text { font-size: 11px; color: var(--text-muted); }
.todo-badge {
  display: inline-flex; align-items: center; gap: 3px;
  font-size: 10.5px; line-height: 1.5; padding: 1px 7px; border-radius: 999px;
  background: var(--hover); color: var(--text-secondary); white-space: nowrap;
}
.badge-local { background: var(--primary-soft); color: var(--primary); font-weight: 500; }
.badge-cycle { background: var(--primary-soft); color: var(--primary-dark, var(--primary)); font-weight: 600; }
.badge-due { background: var(--hover); color: var(--text-secondary); }
.badge-warn { background: var(--warning-soft); color: var(--warning); font-weight: 600; }
.todo-acts { display: flex; gap: 3px; flex-shrink: 0; margin-top: 1px; opacity: 0.45; transition: opacity 0.15s; }
.todo-row:hover .todo-acts, .todo-row:focus-within .todo-acts { opacity: 1; }
.todo-act {
  border: 1px solid transparent; background: transparent;
  color: var(--text-muted); border-radius: 999px;
  font-size: 11px; line-height: 1.5; padding: 2px 8px; cursor: pointer; flex-shrink: 0;
  transition: all 0.15s;
}
.todo-act:hover { color: var(--primary); background: var(--surface); border-color: var(--border); }
.hidden-toggle {
  display: flex; align-items: center; justify-content: center; gap: 5px;
  font-size: 11.5px; color: var(--text-muted);
  padding: 9px 14px; border-top: 1px solid var(--border);
  background: var(--surface-2); cursor: pointer; transition: all 0.15s;
}
.hidden-toggle:hover { color: var(--primary); background: var(--primary-soft); }
.hidden-caret { font-size: 10px; opacity: 0.7; }
.hidden-row { opacity: 0.78; padding-top: 8px; padding-bottom: 8px; }
.hidden-dot {
  width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted);
  margin: 7px 5px 0 6px; flex-shrink: 0; opacity: 0.5;
}
.todo-empty {
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 28px 16px; font-size: 12px; color: var(--text-muted);
}
.todo-empty-icon {
  width: 32px; height: 32px; border-radius: 50%;
  background: var(--primary-soft); color: var(--primary);
  display: flex; align-items: center; justify-content: center;
}

/* ========== 响应式 ========== */
@media (max-width: 1180px) {
  .today-grid { grid-template-columns: minmax(0, 1fr); grid-template-areas: "todo" "brief" "worklog" "tickets" "reminders" "ai"; }
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .kpi-grid { grid-template-columns: minmax(0, 1fr); }
  .kpi-hint { display: none; }
}
</style>
