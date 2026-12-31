<!--
  TodosView —— 独立「待办」页（/todos）
  2026-12：待办唯一事实源是笔记库 Markdown 的 `- [ ]` 行（默认 qihang-work/待办.md + 循环待办.md），
  这里集中展示未勾待办，勾选回写笔记，稍后 / 忽略可恢复。
-->
<template>
  <div class="page todos-view">
    <!-- ========== 页头 ========== -->
    <header class="todos-head">
      <div class="th-main">
        <h1 class="th-title"><span class="th-icon"><AppIcon name="list-checks" :size="18" /></span>待办</h1>
        <p class="th-sub">
          待办直接读写笔记库 Markdown 里的 <code>- [ ]</code> 复选框，勾选完成会回写笔记，稍后 / 忽略的条目可随时恢复
          <span v-if="digestMeta" class="th-meta"><AppIcon name="file-text" :size="11" />{{ digestMeta }}</span>
        </p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" type="button" title="返回首页" @click="router.push('/overview')">
          <AppIcon name="home" :size="13" />首页
        </button>
        <button class="btn btn-sm btn-primary" type="button" title="往笔记库待办文件追加一行（可带到期 / 行内 @提醒）" @click="openCreateTodo">
          <AppIcon name="plus" :size="13" />新建待办
        </button>
        <button class="btn btn-sm btn-secondary" type="button" :disabled="refreshing" @click="refreshAll">
          <AppIcon name="refresh-cw" :size="13" :class="{ spin: refreshing }" />{{ refreshing ? '刷新中…' : '刷新' }}
        </button>
        <button
          class="btn btn-sm btn-secondary"
          type="button"
          :disabled="syncing || !kbCount"
          title="把笔记里已勾选的 - [x] 对应任务标记完成"
          @click="syncDone"
        >
          <AppIcon name="check" :size="13" />{{ syncing ? '同步中…' : '同步完成项' }}
        </button>
      </div>
    </header>

    <!-- 一个笔记库都没有：笔记待办不可用 -->
    <NotesGate
      v-if="notesLoaded && !kbCount"
      compact
      desc="待办来自笔记库里的 Markdown 复选框，需要先添加一个笔记库；添加后这里会自动出现笔记里的待办与循环待办。"
      @ready="onGateReady"
    />

    <div class="todos-grid single" :class="{ hidden: notesLoaded && !kbCount }">
      <!-- ========== 笔记库待办 ========== -->
      <section v-if="notesLoaded && kbCount" class="today-card note-card">
        <div class="card-head">
          <span class="card-icon icon-muted"><AppIcon name="file-text" :size="15" /></span>
          <div class="card-head-text">
            <h2 class="card-title">笔记库待办</h2>
            <p class="card-sub">笔记里的未勾 <code>- [ ]</code> 待办与循环待办（默认 qihang-work/待办.md，按项目 + 文件分组）</p>
          </div>
          <span class="count-pill">{{ digestPending.length }}</span>
          <button class="tool-pill" type="button" :disabled="digestLoading" title="重新扫描笔记库中的待办" @click="loadNoteDigest(true)">
            <AppIcon name="refresh-cw" :size="12" :class="{ spin: digestLoading }" />{{ digestLoading ? '扫描中…' : '重新扫描' }}
          </button>
        </div>
        <div class="todo-list">
          <div v-if="digestLoading && !digest" class="todo-empty">
            <span class="todo-empty-icon"><AppIcon name="loader" :size="16" class="spin" /></span>
            <span>正在扫描笔记库里的待办，首次可能需要几秒…</span>
          </div>
          <template v-else>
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
                  type="button"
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
                      <span
                        v-if="t.due"
                        class="todo-badge"
                        :class="t.due < todayStr ? 'badge-warn' : 'badge-due'"
                      >到期 {{ t.due }}{{ t.dueTime ? ' ' + t.dueTime : '' }}</span>
                      <span v-if="isNoteReminderActive(t.reminder)" class="todo-badge badge-remind" :title="'提醒：' + noteReminderSummary(t.reminder)">
                        <AppIcon name="bell" :size="10" />{{ noteReminderSummary(t.reminder) }}
                      </span>
                      <span class="todo-meta-text">第 {{ t.line }} 行</span>
                    </template>
                  </div>
                </div>
                <span class="todo-acts">
                  <template v-if="!t.recurring">
                    <button class="todo-act" type="button" title="编辑待办 / 设置行内提醒" @click.stop="openEditTodo(t)">编辑</button>
                    <button class="todo-act" type="button" title="从笔记库删除这一行" @click.stop="removeTodo(t)">删除</button>
                    <button
                      class="todo-act todo-act-work"
                      type="button"
                      :disabled="promotingKey === t.file + ':' + t.line"
                      title="以这条待办新建工作项（这条待办保留）；已有同名工作项时直接打开它"
                      @click.stop="promoteTodo(t)"
                    >{{ promotingKey === t.file + ':' + t.line ? '创建中…' : '记为工作项' }}</button>
                  </template>
                  <button class="todo-act" type="button" title="稍后：明天 09:00 再提醒" @click.stop="snoozeDigestTodo(t)">稍后</button>
                  <button class="todo-act" type="button" title="忽略：不再出现在待办（可从下方折叠区恢复）" @click.stop="ignoreDigestTodo(t)">忽略</button>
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
                <button class="todo-act" type="button" title="恢复显示到待办" @click="restoreDigestTodo(h)">恢复</button>
              </div>
            </template>
            <div v-if="digestPending.length > shownTodoCount" class="empty-row">仅列出前 {{ shownTodoCount }} 条，共 {{ digestPending.length }} 条</div>
            <div v-if="!digestPending.length && !digestHidden.length" class="todo-empty">
              <span class="todo-empty-icon"><AppIcon name="check" :size="16" /></span>
              <span>笔记库里没有未勾的待办，好好休息一下</span>
            </div>
          </template>
        </div>
      </section>
    </div>

    <NoteTodoFormModal
      :show="showTodoModal"
      :item="editingTodo"
      :preset="todoPreset"
      @close="showTodoModal = false"
      @saved="loadNoteDigest(true)"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import NotesGate from '@/components/NotesGate.vue';
import AppIcon from '@/components/AppIcon.vue';
import NoteTodoFormModal from '@/components/NoteTodoFormModal.vue';

const API: any = window.electronAPI;
const router = useRouter();

const kbCount = ref(0);
const notesLoaded = ref(false);
const todayStr = ref('');
const refreshing = ref(false);

// ========== 笔记待办编辑弹窗 ==========
const showTodoModal = ref(false);
const editingTodo = ref<any | null>(null);
const todoPreset = ref<{ title?: string; reminder?: boolean } | null>(null);
function openCreateTodo(): void {
  editingTodo.value = null;
  todoPreset.value = { title: '' };
  showTodoModal.value = true;
}
function openEditTodo(t: any): void {
  editingTodo.value = t;
  todoPreset.value = null;
  showTodoModal.value = true;
}
async function removeTodo(t: any): Promise<void> {
  if (!confirm(`从笔记库删除待办「${t.text}」？\n将删除 ${t.file}:${t.line} 这一行，无法撤销。`)) return;
  try {
    const r = await API.noteTodo.remove({ file: t.file, line: t.line, text: t.text });
    if (!r?.ok) { alert(r?.error || '删除失败'); return; }
    await loadNoteDigest(true);
  } catch (e: any) { alert('删除失败: ' + (e?.message || e)); }
}

// ========== 记为工作项：以这条待办新建工作项（待办保留），然后打开工作项继续出计划 / 交智能体 ==========
const promotingKey = ref('');
async function promoteTodo(t: any): Promise<void> {
  const key = `${t.file}:${t.line}`;
  if (promotingKey.value) return;
  const title = String(t.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!title) return;
  promotingKey.value = key;
  try {
    // 已有同名且未完成的工作项：直接打开，不重复创建
    let itemId = 0;
    try {
      const rows = await API.work.list();
      const existing = (Array.isArray(rows) ? rows : []).find((w: any) => String(w.title || '').trim() === title && w.status !== 'done');
      if (existing?.id) itemId = Number(existing.id) || 0;
    } catch { /* 查重失败时直接新建 */ }
    if (!itemId) {
      // 新模型：先在笔记库保存一篇普通笔记（默认根目录），再建工作项索引指向它；原待办保留
      const body = `来自待办（${t.file}${t.line ? ':' + t.line : ''}）：\n\n${t.text}`;
      let noteRel = '';
      try {
        const dir = String(await API.kb.getDir() || '');
        if (dir) {
          const saved = await API.notes.quickCapture(dir, { mode: 'note', title, content: body, folder: '' });
          if (saved?.ok && saved.relPath) noteRel = String(saved.relPath);
        }
      } catch { noteRel = ''; }
      if (noteRel) {
        const item = await API.work.fromNote(noteRel, title);
        itemId = Number(item?.id) || 0;
      } else {
        // 笔记库不可用时退回旧方式（直接建工作项，目标正文来自待办）
        const item = await API.work.create({ title, goal: body });
        itemId = Number(item?.id) || 0;
      }
    }
    if (!itemId) { alert('创建或打开工作项失败'); return; }
    router.push(`/work/${itemId}`);
  } catch (e: any) {
    alert('记为工作项失败: ' + (e?.message || e));
  } finally {
    promotingKey.value = '';
  }
}
function isNoteReminderActive(r: any): boolean {
  if (!r || !r.type) return false;
  if (r.type === 'once') {
    if (!r.date) return false;
    const ts = Date.parse(`${r.date}T${r.time || '09:00'}:00`);
    return !isNaN(ts) && ts >= Date.now() - 60000;
  }
  return true;
}
function noteReminderSummary(r: any): string {
  if (!r || !r.type) return '';
  const hm = r.time || '09:00';
  const days = ['', '一', '二', '三', '四', '五', '六', '日'];
  switch (r.type) {
    case 'daily': return `每天 ${hm}`;
    case 'weekly': return `每周${days[Number(r.day_of_week) || 1] || '一'} ${hm}`;
    case 'monthly': return `每月 ${Number(r.day_of_month) || 1} 日 ${hm}`;
    case 'every_months': {
      const n = Number(r.interval_months) || 3;
      const start = Math.min(12, Math.max(1, Number(r.start_month) || 1));
      const months: number[] = [];
      for (let i = 0; i < 12 / n; i++) months.push(((start - 1 + i * n) % 12) + 1);
      return `每 ${n} 个月（${months.sort((a, b) => a - b).join('/')} 月）${Number(r.day_of_month) || 1} 日 ${hm}`;
    }
    case 'yearly': {
      const [m, d] = String(r.month_day || '1-1').split('-');
      return `每年 ${Number(m) || 1} 月 ${Number(d) || 1} 日 ${hm}`;
    }
    default: return r.date ? `一次 ${r.date} ${hm}` : `一次 ${hm}`;
  }
}

// ========== 笔记库提炼 ==========
const digest = ref<any>(null);
const digestLoading = ref(false);
const syncing = ref(false);
const digestAt = ref('');

const digestPending = computed(() => {
  const d = digest.value;
  if (!d) return [];
  if (Array.isArray(d.todayTodos)) return d.todayTodos;
  return (d.todos || []).filter((t: any) => !t.done);
});
const digestHidden = computed(() => digest.value?.hiddenTodos || []);
const showHidden = ref(false);
const digestMeta = computed(() => {
  if (digestLoading.value) return '扫描中…';
  if (!digestAt.value) return '';
  const filtered = Number(digest.value?.filteredTodos) || 0;
  return `已扫描 ${digest.value?.scannedFiles ?? 0} 个文件${filtered ? `，已过滤 ${filtered} 条过时/已完成` : ''}`;
});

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

function pendingDigestCount(d: any): number {
  if (!d) return 0;
  if (Array.isArray(d.todayTodos)) return d.todayTodos.length;
  return (d.todos || []).filter((t: any) => !t.done).length;
}
/** 把笔记待办数量写入轻量缓存，今天页「今天重点」打开即可显示统计（不用等扫描） */
function writeTodoStatsCache(d: any) {
  try {
    localStorage.setItem('today_todo_stats_v1', JSON.stringify({ note: pendingDigestCount(d), at: Date.now() }));
  } catch { /* ignore */ }
}

async function loadNoteDigest(force = false) {
  digestLoading.value = true;
  try {
    const d = await API.noteDigest.extract(force);
    digest.value = d;
    writeTodoStatsCache(d);
    const t = new Date(d.generated_at);
    digestAt.value = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  } catch { digest.value = null; }
  digestLoading.value = false;
}

async function refreshDigestSilent() {
  try {
    const d = await API.noteDigest.extract(false);
    digest.value = d;
    writeTodoStatsCache(d);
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

function openDigestTodoNote(t: any) {
  router.push({
    path: '/notes',
    query: { lib: String(t.project_id), file: t.file, line: String(t.line || ''), edit: '1' },
  });
}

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

const checking = ref('');
async function checkDigestTodo(t: any, file: string) {
  const key = t.project + '/' + file + ':' + t.line;
  if (checking.value) return;
  checking.value = key;
  try {
    if (t.recurring) {
      const r = await API.noteDigest.recurringDone({ key: t.key, occurrence: t.occurrence, text: t.text });
      if (r?.ok) await refreshDigestSilent();
      else alert(r?.error || '操作失败');
    } else {
      const r = await API.noteDigest.checkTodo(t.project_id, file, t.line, t.text, !t.done);
      if (r?.ok) await loadNoteDigest();
      else alert(r?.error || '回写失败');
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
    await loadNoteDigest();
    alert(r?.touched ? `已将 ${r.touched} 个勾选完成的任务标记为 done` : '没有匹配的已勾选待办可回写');
  } catch (e: any) {
    alert('同步失败: ' + (e?.message || e));
  }
  syncing.value = false;
}

async function loadKbCount() {
  try { kbCount.value = ((await API.kb.list()) || []).length; } catch { kbCount.value = 0; }
  notesLoaded.value = true;
}

async function refreshAll() {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await Promise.all([loadKbCount(), kbCount.value ? loadNoteDigest(false) : Promise.resolve()]);
  } finally {
    refreshing.value = false;
  }
}

async function onGateReady() {
  await loadKbCount();
  if (kbCount.value) await loadNoteDigest(false);
}

onMounted(async () => {
  const d = new Date();
  todayStr.value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  await loadKbCount();
  if (kbCount.value) await loadNoteDigest(false);
});
</script>

<style scoped>
.todos-view { display: flex; flex-direction: column; gap: 16px; }
.todos-view > * { flex-shrink: 0; }
.spin { animation: todos-spin 1s linear infinite; }
@keyframes todos-spin { to { transform: rotate(360deg); } }

/* ========== 页头 ========== */
.todos-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.th-main { min-width: 0; }
.th-title { margin: 0; display: flex; align-items: center; gap: 9px; font-size: 21px; font-weight: 700; letter-spacing: -0.02em; color: var(--text-primary); }
.th-icon {
  width: 32px; height: 32px; border-radius: 10px; background: var(--primary); color: #fff;
  display: inline-flex; align-items: center; justify-content: center; box-shadow: 0 4px 12px rgba(var(--primary-rgb), 0.25);
}
.th-sub { margin: 7px 0 0; font-size: 12px; color: var(--text-muted); line-height: 1.6; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.th-meta { display: inline-flex; align-items: center; gap: 4px; }

/* ========== 主体 ========== */
.todos-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
.todos-grid.hidden { display: none; }

/* ========== 卡片通用 ========== */
.today-card {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-sm); overflow: hidden; min-width: 0;
  display: flex; flex-direction: column; max-height: calc(100vh - 190px);
}
.card-head { display: flex; align-items: center; gap: 10px; padding: 12px 15px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
.card-icon { width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
.card-icon.icon-primary { background: var(--primary-soft); color: var(--primary); }
.card-icon.icon-muted { background: var(--hover); color: var(--text-secondary); }
.card-head-text { flex: 1; min-width: 0; }
.card-title { font-size: 13.5px; font-weight: 600; color: var(--text-primary); line-height: 1.3; margin: 0; }
.card-sub { font-size: 11px; color: var(--text-muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
  color: var(--text-secondary); font-size: 11.5px; cursor: pointer; transition: all 0.15s; flex-shrink: 0;
}
.tool-pill:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.tool-pill:disabled { opacity: 0.5; cursor: default; }
.empty-row { font-size: 12px; color: var(--text-muted); padding: 18px 14px; text-align: center; }

/* ========== 待办列表 ========== */
.todo-list { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow-y: auto; }
.todo-group-head {
  display: flex; align-items: center; gap: 7px; padding: 8px 14px 6px;
  background: var(--surface-2); border-top: 1px solid var(--border);
  font-size: 11.5px; color: var(--text-secondary);
}
.todo-group-head:first-child { border-top: none; }
.todo-group-name {
  display: inline-flex; align-items: center; gap: 5px; font-weight: 600; color: var(--text-secondary);
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-group-name :deep(svg) { color: var(--primary); flex-shrink: 0; }
.todo-group-proj {
  font-size: 10.5px; color: var(--text-muted); padding: 1px 6px; border-radius: 999px;
  background: var(--hover); flex-shrink: 0; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-group-count {
  margin-left: auto; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10.5px; font-family: var(--font-mono); color: var(--text-muted);
  background: var(--hover); flex-shrink: 0;
}
.todo-row {
  position: relative; display: flex; align-items: flex-start; gap: 10px;
  padding: 10px 14px; border-top: 1px solid var(--border); transition: background 0.15s;
}
.todo-row:first-child { border-top: none; }
.todo-row:hover { background: var(--primary-soft); }
.todo-row.clickable { cursor: pointer; }
.todo-row.done .todo-title { color: var(--text-muted); text-decoration: line-through; }
.todo-row.overdue { background: var(--danger-soft); }
.todo-row.is-recurring::before {
  content: ''; position: absolute; left: 0; top: 9px; bottom: 9px; width: 2.5px;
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
  white-space: normal; overflow: visible; text-overflow: clip;
  word-break: break-word; overflow-wrap: anywhere;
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
.badge-remind { background: var(--primary-soft); color: var(--primary); }
.badge-remind :deep(svg) { margin-right: 3px; vertical-align: -1px; }
.todo-acts { display: flex; gap: 3px; flex-shrink: 0; margin-top: 1px; opacity: 0.45; transition: opacity 0.15s; }
.todo-row:hover .todo-acts, .todo-row:focus-within .todo-acts { opacity: 1; }
.todo-act {
  border: 1px solid transparent; background: transparent; color: var(--text-muted); border-radius: 999px;
  font-size: 11px; line-height: 1.5; padding: 2px 8px; cursor: pointer; flex-shrink: 0; transition: all 0.15s;
}
.todo-act:hover { color: var(--primary); background: var(--surface); border-color: var(--border); }
.todo-act:disabled { opacity: 0.6; cursor: default; }
.hidden-toggle {
  display: flex; align-items: center; justify-content: center; gap: 5px;
  font-size: 11.5px; color: var(--text-muted); padding: 9px 14px; border-top: 1px solid var(--border);
  background: var(--surface-2); cursor: pointer; transition: all 0.15s;
}
.hidden-toggle:hover { color: var(--primary); background: var(--primary-soft); }
.hidden-caret { font-size: 10px; opacity: 0.7; }
.hidden-row { opacity: 0.78; padding-top: 8px; padding-bottom: 8px; }
.hidden-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); margin: 7px 5px 0 6px; flex-shrink: 0; opacity: 0.5; }
.todo-empty {
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 30px 16px; font-size: 12px; color: var(--text-muted); text-align: center;
}
.todo-empty-icon {
  width: 32px; height: 32px; border-radius: 50%; background: var(--primary-soft); color: var(--primary);
  display: flex; align-items: center; justify-content: center;
}

@media (max-width: 1000px) {
  .todos-grid { grid-template-columns: minmax(0, 1fr); }
  .today-card { max-height: none; }
}
</style>
