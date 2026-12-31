<!--
  AutoTasksView —— 自动任务独立页（/tasks）
  定位：到点让 AI 按一句指令办一件事，结果写成笔记（qihang-work/输出/ 或指定文件），
  可选同时推送飞书、追加到某条对话。只在本应用运行时执行，错过不补跑。
  页面三块：概览条（运行中数量 / 下一个任务）、任务卡片（周期 / 下次运行 / 上次结果 / 运行记录）、
  空态（用途说明 + 模板）。新建/编辑弹窗给出「下次运行」实时预览与存放位置说明。
-->
<template>
  <div class="page tasks-view">
    <header class="page-head">
      <div>
        <h1 class="page-title">自动任务</h1>
        <p class="page-sub">到点让 AI 按你写的指令办一件事：结果存成笔记，也可以同时推到飞书或追加到某条对话。</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" type="button" :disabled="loading" title="重新读取任务列表" @click="loadTasks">
          <AppIcon name="refresh-cw" :size="13" :class="{ spin: loading }" />刷新
        </button>
        <button class="btn btn-sm btn-primary" type="button" @click="openTaskModal()">
          <AppIcon name="plus" :size="13" />新建任务
        </button>
      </div>
    </header>

    <div v-if="error" class="tasks-error"><AppIcon name="alert-triangle" :size="13" />{{ error }}</div>

    <!-- ========== 概览条 ========== -->
    <section v-if="tasks.length" class="panel tasks-status-bar">
      <div class="tasks-status-line">
        <span class="tasks-status" :class="onCount ? 'on' : 'off'"><i class="tasks-dot"></i>{{ onCount }} 个已开启</span>
        <span class="tasks-status-meta">共 {{ tasks.length }} 个</span>
        <span v-if="nextTask" class="tasks-status-meta">下一个：<b>{{ nextTask.title }}</b> · {{ fmtNext(nextTask.next_run_at) }}</span>
        <span class="tasks-sp"></span>
        <span class="tasks-status-hint">只在 MengTide 开着时执行；关机或没开应用时错过的那次不会补跑</span>
      </div>
    </section>

    <div v-if="loading && !tasks.length" class="empty-row">加载中…</div>

    <!-- ========== 空态：这是什么 + 模板 ========== -->
    <template v-else-if="!tasks.length">
      <section class="panel tasks-intro-panel">
        <div class="tasks-intro">
          <div class="tasks-intro-ic"><AppIcon name="clock" :size="20" /></div>
          <div class="tasks-intro-body">
            <b>还没有自动任务：让 AI 在固定时间替你写一份东西</b>
            <p>选一个周期、写一句给 AI 的指令，到点它会自己去查笔记、对话和 AI 会话记录，把结果写成一篇 Markdown 笔记存进笔记库（默认 <code>qihang-work/输出/</code>），也可以同时推到飞书。适合「每周回顾」「每月整理」这类反复要做的固定动作。</p>
            <p>和内置自动化的分工：昨日简报、周报是固定口径；待办里的 @提醒是到点叫你；自动任务是你自己定口径，让 AI 直接做完。也可以在工作区的对话里点「⏱ 自动任务」，把那条对话变成按周期执行的任务（结果追加回该对话）。</p>
          </div>
        </div>
      </section>

      <div class="tasks-sec-head">
        <h2>从模板开始</h2>
        <span class="tasks-sec-hint">点模板会填好指令和周期，进去还能改</span>
      </div>
      <div class="tasks-tpl-grid">
        <button v-for="tp in TASK_TEMPLATES" :key="tp.key" class="panel tasks-tpl" type="button" @click="openTaskModal(undefined, tp)">
          <span class="tasks-tpl-head">
            <b>{{ tp.title }}</b>
            <span class="tasks-tpl-cycle">{{ tp.cycleLabel }}</span>
          </span>
          <span class="tasks-tpl-desc">{{ tp.desc }}</span>
          <span class="tasks-tpl-go">用这个模板 <AppIcon name="arrow-right" :size="12" /></span>
        </button>
        <button class="panel tasks-tpl tasks-tpl-custom" type="button" @click="openTaskModal()">
          <span class="tasks-tpl-head"><b>自己写一个</b></span>
          <span class="tasks-tpl-desc">自己定周期和指令。不填存放位置时，每次运行都会在 <code>qihang-work/输出/</code> 下新建一篇笔记。</span>
          <span class="tasks-tpl-go"><AppIcon name="plus" :size="12" />新建任务</span>
        </button>
      </div>
    </template>

    <!-- ========== 任务列表 ========== -->
    <div v-else class="tasks-list">
      <section
        v-for="t in tasks"
        :key="t.id"
        class="panel task-card"
        :class="{ paused: !isTaskOn(t), running: t.status === 'in_progress' }"
      >
        <div class="task-head">
          <b class="task-title">{{ t.title }}</b>
          <span class="task-chip" :class="statusClass(t)">{{ taskStatusText(t) }}</span>
          <span class="task-cycle"><AppIcon name="clock" :size="12" />{{ taskTriggerText(t) }}</span>
        </div>

        <div class="task-meta">
          <span v-if="t.status === 'in_progress'" class="task-meta-item run">正在执行…</span>
          <span v-else-if="t.next_run_at" class="task-meta-item">下次运行 <b>{{ fmtNext(t.next_run_at) }}</b></span>
          <span v-else-if="isTaskOn(t)" class="task-meta-item warn">未排期（请检查周期配置）</span>
          <span v-else class="task-meta-item">已暂停，到点不会运行</span>
          <template v-if="t.status !== 'in_progress'">
            <span class="task-meta-sep">·</span>
            <span v-if="t.last_run_at" class="task-meta-item">
              上次运行 {{ fmtDb(t.last_run_at) }}
              <span class="task-chip sm" :class="lastClass(t)">{{ lastStatusText(t) }}</span>
            </span>
            <span v-else class="task-meta-item">还没运行过</span>
          </template>
        </div>

        <p v-if="t.prompt" class="task-prompt" :title="t.prompt">{{ t.prompt }}</p>

        <div class="task-out">
          <span v-if="t.last_note" class="task-out-item">
            <AppIcon name="file-text" :size="12" />结果笔记：<button class="task-link" type="button" :title="'在笔记中打开 ' + t.last_note" @click="openNote(t.last_note)">{{ t.last_note }}</button>
          </span>
          <span v-else-if="t.status === 'in_progress'" class="task-out-item muted">完成后会存进笔记库…</span>
          <span v-else class="task-out-item muted">结果存到 {{ t.output_target || 'qihang-work/输出/（每次新建一篇）' }}</span>
          <span v-if="t.notify_feishu" class="task-tag">推送飞书</span>
          <span v-if="t.session_id" class="task-tag">追加到对话</span>
          <span v-if="t.model" class="task-tag">{{ modelLabel(t.model) }}</span>
        </div>

        <details v-if="t.last_result" class="task-result-details">
          <summary>查看上次输出</summary>
          <pre class="task-result">{{ t.last_result }}</pre>
        </details>

        <div class="task-actions">
          <button class="btn btn-primary btn-sm" type="button" :disabled="t.status === 'in_progress' || busyId === t.id" title="马上运行一次（不影响原来的周期）" @click="runTask(t)">
            <AppIcon name="play" :size="12" />立即执行
          </button>
          <button class="btn btn-secondary btn-sm" type="button" :disabled="t.status === 'in_progress' || busyId === t.id" :title="isTaskOn(t) ? '暂停后到点不再自动运行' : '恢复按周期运行'" @click="toggleTask(t)">
            {{ isTaskOn(t) ? '暂停' : '开启' }}
          </button>
          <button class="btn btn-secondary btn-sm" type="button" @click="openTaskModal(t)">编辑</button>
          <button class="btn btn-secondary btn-sm" type="button" @click="toggleExec(t)">{{ expandedId === t.id ? '收起运行记录' : '运行记录' }}</button>
          <button v-if="t.session_id" class="btn btn-secondary btn-sm" type="button" title="在所属工作区打开这条任务追加结果的对话" @click="openTaskSession(t)">打开对话</button>
          <span class="tasks-sp"></span>
          <button class="btn btn-danger btn-sm" type="button" :disabled="busyId === t.id" @click="removeTask(t)">移除</button>
        </div>

        <div v-if="expandedId === t.id" class="task-execs">
          <div v-if="execLoading" class="empty-row">加载中…</div>
          <div v-else-if="!taskExecs.length" class="empty-row">还没有运行记录</div>
          <template v-else>
            <div v-for="ex in taskExecs" :key="ex.id" class="task-exec-row">
              <span class="task-exec-tm">{{ fmtDb(ex.start_time) }}</span>
              <span class="task-chip sm" :class="execClass(ex.status)">{{ execStatusText(ex.status) }}</span>
              <span class="task-exec-trigger">{{ triggerLabel(ex.trigger_type) }}</span>
              <span class="task-exec-msg" :title="ex.error_message || ex.result_text">{{ ex.error_message ? '失败：' + ex.error_message : firstLine(ex.result_text, 100) || '（无输出）' }}</span>
              <button v-if="noteOfExec(ex)" class="task-link" type="button" @click="openNote(noteOfExec(ex))">打开笔记</button>
            </div>
          </template>
        </div>
      </section>
    </div>

    <!-- ========== 新建 / 编辑弹窗 ========== -->
    <div v-if="showTaskModal" class="task-modal-overlay" @click="showTaskModal = false">
      <div class="task-modal" @click.stop>
        <div class="task-modal-head">
          <h3>{{ taskEditingId ? '编辑自动任务' : '新建自动任务' }}</h3>
          <button class="task-modal-close" type="button" @click="showTaskModal = false">✕</button>
        </div>
        <div class="task-modal-body">
          <div class="cf-group">
            <label>任务名称 *</label>
            <input v-model="taskDraft.title" class="form-control" type="text" placeholder="如：每周工作回顾" />
          </div>
          <div class="cf-group">
            <label>给 AI 的指令 *</label>
            <textarea v-model="taskDraft.prompt" class="form-control" rows="5" placeholder="到点后 AI 会按这段话执行。例如：汇总本周的 AI 工作会话和对话，列出做完的事、没收尾的事和下周建议推进的 3 件事。"></textarea>
            <span class="cf-hint">AI 可以读笔记库文件，也能查对话记录、待办提醒和 AI 会话摘要；结果写成一篇 Markdown。</span>
          </div>
          <div class="cf-group">
            <label>什么时候运行 *</label>
            <div class="cf-row">
              <select v-model="taskDraft.cycle_type" class="form-control">
                <option value="daily">每天</option>
                <option value="weekly">每周</option>
                <option value="monthly">每月</option>
                <option value="cron">自定义 Cron 表达式</option>
              </select>
              <input v-if="taskDraft.cycle_type !== 'cron'" v-model="taskDraft.cycle_time" class="form-control cf-time" type="time" title="执行时间" />
            </div>
          </div>
          <div v-if="taskDraft.cycle_type === 'weekly'" class="cf-group">
            <label>星期几（可多选）</label>
            <div class="cf-week">
              <label v-for="d in WEEK_DAYS" :key="d.value" class="cf-chip">
                <input type="checkbox" :value="d.value" v-model="taskWeekDays" />{{ d.label }}
              </label>
            </div>
          </div>
          <div v-if="taskDraft.cycle_type === 'monthly'" class="cf-group">
            <label>每月几号（多个用逗号分隔）</label>
            <input v-model="taskMonthDays" class="form-control" type="text" inputmode="numeric" placeholder="如 1 或 1,15" />
          </div>
          <div v-if="taskDraft.cycle_type === 'cron'" class="cf-group">
            <label>Cron 表达式（分 时 日 月 周）</label>
            <input v-model="taskDraft.cycle_value" class="form-control" type="text" placeholder="如 0 9 * * 1（每周一 9 点）" />
          </div>
          <div class="cf-next" :class="{ warn: !draftNextLoading && !draftNextRun }">
            <AppIcon name="clock" :size="12" />
            <span v-if="draftNextLoading">正在计算下次运行时间…</span>
            <span v-else-if="draftNextRun">下次运行：<b>{{ fmtNext(draftNextRun) }}</b>（{{ draftNextRun }}）</span>
            <span v-else>按当前配置算不出下次运行时间，请检查周期 / Cron 表达式</span>
          </div>
          <div class="cf-row">
            <div class="cf-group">
              <label>结果存到笔记库的哪里（相对笔记库）</label>
              <input v-model="taskDraft.output_target" class="form-control" type="text" placeholder="留空 = 每次在 qihang-work/输出/ 下新建一篇" />
              <span class="cf-hint">填具体文件名（如 qihang-work/输出/周报.md）则每次运行覆盖这一篇。</span>
            </div>
            <div class="cf-group cf-group-narrow">
              <label>用哪个模型</label>
              <select v-model="taskDraft.model" class="form-control">
                <option value="">跟随默认模型</option>
                <option v-for="m in piModels" :key="m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}</option>
              </select>
            </div>
          </div>
          <label class="cf-check"><input type="checkbox" v-model="taskDraft.notify_feishu" />完成后推送到飞书（桌面通知总会发）</label>
          <div v-if="boundSessionLabel" class="cf-bound">
            <AppIcon name="link" :size="12" />结果同时追加到对话：{{ boundSessionLabel }}
            <button v-if="!taskEditingId" type="button" class="cf-bound-clear" @click="clearBoundSession">解除</button>
          </div>
        </div>
        <div class="task-modal-foot">
          <span v-if="modalTip" class="task-modal-tip">{{ modalTip }}</span>
          <button class="btn btn-secondary btn-sm" type="button" @click="showTaskModal = false">取消</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="savingTask" @click="saveTaskModal">
            {{ savingTask ? '保存中…' : (taskEditingId ? '保存' : '保存并开启') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import { fmtTime, firstLine } from '@/utils/workspace';

const API: any = window.electronAPI;
const route = useRoute();
const router = useRouter();

type TaskTemplate = {
  key: string; title: string; desc: string; cycleLabel: string;
  cycle_type: string; cycle_value: string; cycle_time: string; prompt: string;
};

/** 空态模板：都是内置自动化不覆盖的「自定口径」场景；点开后可在弹窗里改 */
const TASK_TEMPLATES: TaskTemplate[] = [
  {
    key: 'daily-notes',
    title: '每日笔记摘要',
    desc: '每天早上把昨天改过的笔记提炼成要点和待跟进的事',
    cycleLabel: '每天 08:30',
    cycle_type: 'daily', cycle_value: '', cycle_time: '08:30',
    prompt: '读取笔记库中昨天有修改的笔记（跳过 qihang-work/ 下 AI 自动生成的摘要、简报、周报），提炼成一份「昨日笔记摘要」：值得记住的结论、还没做完的事、今天要跟进的事项。',
  },
  {
    key: 'weekly',
    title: '每周工作回顾',
    desc: '每周五把本周的 AI 会话和对话汇总成一份小结',
    cycleLabel: '每周五 17:30',
    cycle_type: 'weekly', cycle_value: '5', cycle_time: '17:30',
    prompt: '调用 query_radar_sessions 和 query_messages，汇总本周一到现在的工作：按项目列出已经做完的事、还没收尾的事，以及下周值得优先推进的 3 件事，写成一份简洁的 Markdown 小结。',
  },
  {
    key: 'monthly',
    title: '每月回顾',
    desc: '每月 1 号回顾上个月的 AI 工作会话，沉淀值得留下的结论',
    cycleLabel: '每月 1 号 09:00',
    cycle_type: 'monthly', cycle_value: '1', cycle_time: '09:00',
    prompt: '调用 query_radar_sessions 汇总上个月的 AI 工作会话摘要，挑出值得长期留存的结论、经验教训和还没解决的问题，整理成一份「上月回顾」。',
  },
];

const tasks = ref<any[]>([]);
const loading = ref(false);
const error = ref('');
const busyId = ref<number | null>(null);
const piModels = ref<{ provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[]>([]);
const expandedId = ref<number | null>(null);
const taskExecs = ref<any[]>([]);
const execLoading = ref(false);

const WEEK_DAYS = [
  { value: 1, label: '周一' }, { value: 2, label: '周二' }, { value: 3, label: '周三' },
  { value: 4, label: '周四' }, { value: 5, label: '周五' }, { value: 6, label: '周六' }, { value: 0, label: '周日' },
];
const isTaskOn = (t: any) => t.status === 'pending' || t.status === 'in_progress';

const onCount = computed(() => tasks.value.filter(isTaskOn).length);
const nextTask = computed(() => {
  const list = tasks.value.filter((t: any) => isTaskOn(t) && t.next_run_at);
  if (!list.length) return null;
  return [...list].sort((a: any, b: any) => parseDbTime(a.next_run_at) - parseDbTime(b.next_run_at))[0];
});

// ===== 时间显示 =====
/** 后端时间串（"YYYY-MM-DD HH:mm" / "YYYY-MM-DD HH:mm:ss"）按本地时间解析为毫秒 */
function parseDbTime(s?: string): number {
  const str = String(s || '').trim();
  if (!str) return 0;
  const ms = Date.parse(str.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : 0;
}
/** 历史时间：今天 HH:mm / MM-DD HH:mm（解析失败原样返回） */
function fmtDb(s?: string): string {
  const ms = parseDbTime(s);
  return ms ? fmtTime(ms) : String(s || '');
}
/** 未来时间：今天 / 明天 HH:mm（周x）/ MM-DD 周x HH:mm */
function fmtNext(s?: string): string {
  const ms = parseDbTime(s);
  if (!ms) return String(s || '');
  const d = new Date(ms);
  const n = new Date();
  const p = (x: number) => String(x).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const dayOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((dayOf(d) - dayOf(n)) / 86400000);
  const wk = '日一二三四五六'[d.getDay()];
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}（周${wk}）`;
  const md = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (d.getFullYear() !== n.getFullYear()) return `${d.getFullYear()}-${md} 周${wk} ${hm}`;
  return `${md} 周${wk} ${hm}`;
}

function taskStatusText(t: any): string {
  if (t.status === 'in_progress') return '执行中';
  if (t.status === 'paused') return '已暂停';
  if (t.status === 'done') return '已完成';
  if (t.last_status === 'FAILED') return '上次失败';
  return '已开启';
}
function statusClass(t: any): string {
  if (t.status === 'in_progress') return 'st-run';
  if (t.status === 'paused' || t.status === 'done') return 'st-idle';
  if (t.last_status === 'FAILED') return 'st-err';
  return 'st-ok';
}
function lastStatusText(t: any): string {
  if (t.last_status === 'SUCCESS') return '成功';
  if (t.last_status === 'FAILED') return '失败';
  if (t.last_status === 'RUNNING') return '执行中';
  return t.last_status || '—';
}
function lastClass(t: any): string {
  if (t.last_status === 'SUCCESS') return 'st-ok';
  if (t.last_status === 'FAILED') return 'st-err';
  return 'st-idle';
}
function execStatusText(s: string): string {
  if (s === 'SUCCESS') return '成功';
  if (s === 'FAILED') return '失败';
  if (s === 'RUNNING') return '执行中';
  return s || '—';
}
function execClass(s: string): string {
  if (s === 'SUCCESS') return 'st-ok';
  if (s === 'FAILED') return 'st-err';
  return 'st-idle';
}
function triggerLabel(trigger: string): string {
  if (trigger === 'manual') return '手动';
  if (trigger === 'scheduled') return '定时';
  return trigger || '—';
}
function taskTriggerText(t: any): string {
  if (t.trigger_type === 'once') return '指定时间：' + (t.scheduled_start || '未设置');
  if (t.trigger_type === 'cycle') {
    if (t.cycle_type === 'cron') return 'Cron：' + (t.cycle_value || '');
    if (t.cycle_type === 'weekly') return `每周 ${t.cycle_value || ''} ${t.cycle_time || ''}`.trim();
    if (t.cycle_type === 'monthly') return `每月 ${t.cycle_value || ''} 号 ${t.cycle_time || ''}`.trim();
    return `每天 ${t.cycle_time || ''}`.trim();
  }
  return '立即执行';
}
function modelLabel(pattern: string): string {
  const m = piModels.value.find((x) => x.pattern === pattern);
  return m ? m.name : pattern;
}
/** 运行记录里的「已保存笔记：xxx」→ 相对路径 */
function noteOfExec(ex: any): string {
  const m = String(ex?.log_text || '').match(/已保存笔记：(.*)/);
  return m ? m[1].trim() : '';
}

// ===== 数据加载 =====
async function loadTasks() {
  loading.value = true;
  error.value = '';
  try {
    tasks.value = (await API.task.list()) || [];
    if (expandedId.value != null) {
      try { taskExecs.value = (await API.task.executions(expandedId.value)) || []; } catch { taskExecs.value = []; }
    }
  } catch (e: any) {
    tasks.value = [];
    error.value = '读取自动任务失败：' + (e?.message || e);
  } finally {
    loading.value = false;
  }
}
async function loadModels() {
  try {
    const res = await API.pi.models();
    piModels.value = (res?.models || []).filter((m: any) => m.pattern);
  } catch { piModels.value = []; }
}

async function runTask(t: any) {
  if (!t || busyId.value) return;
  busyId.value = t.id;
  try {
    await API.task.execute(t.id);
    await loadTasks();
  } catch (e: any) {
    alert('执行失败: ' + (e?.message || e));
  } finally {
    busyId.value = null;
  }
}
async function toggleTask(t: any) {
  if (!t || busyId.value) return;
  busyId.value = t.id;
  try {
    await API.task.update(t.id, { status: isTaskOn(t) ? 'paused' : 'pending' });
    await loadTasks();
  } catch (e: any) {
    alert('操作失败: ' + (e?.message || e));
  } finally {
    busyId.value = null;
  }
}
async function removeTask(t: any) {
  if (!t || busyId.value) return;
  if (!confirm(`移除自动任务「${t.title}」？之前生成的笔记和对话内容会保留。`)) return;
  busyId.value = t.id;
  try {
    await API.task.remove(t.id, true);
    if (expandedId.value === t.id) { expandedId.value = null; taskExecs.value = []; }
    await loadTasks();
  } catch (e: any) {
    alert('移除失败: ' + (e?.message || e));
  } finally {
    busyId.value = null;
  }
}

async function toggleExec(t: any) {
  if (expandedId.value === t.id) { expandedId.value = null; taskExecs.value = []; return; }
  expandedId.value = t.id;
  taskExecs.value = [];
  execLoading.value = true;
  try {
    taskExecs.value = (await API.task.executions(t.id)) || [];
  } catch { taskExecs.value = []; }
  finally { execLoading.value = false; }
}

/** 在笔记页打开结果笔记（相对笔记库路径） */
function openNote(rel: string) {
  const file = String(rel || '').trim();
  if (!file) return;
  void router.push({ path: '/notes', query: { file } });
}

/** 打开任务绑定的对话：按会话归属跳到对应工作区（代码工作区 / 笔记库 / 开发对话） */
async function openTaskSession(t: any) {
  const sid = String(t?.session_id || '').trim();
  if (!sid) return;
  try {
    const [wsRes, all] = await Promise.all([
      API.project.workspaces().catch(() => null),
      API.chat.getSessions().catch(() => []),
    ]);
    const workspaces: any[] = (wsRes && wsRes.workspaces) || [];
    const row = (all || []).find((x: any) => String(x.session_id) === sid) || null;
    const pid = Number(row?.project_id ?? row?.projectId);
    const agent = String(row?.active_agent || 'pi').toLowerCase();
    if (agent === 'claude' || agent === 'dsh') {
      const query: Record<string, string> = { run: sid };
      if (pid > 0 && workspaces.some((w) => Number(w.id) === pid)) query.id = String(pid);
      await router.push({ path: '/project', query });
      return;
    }
    if (pid > 0 && workspaces.some((w) => Number(w.id) === pid)) {
      await router.push({ path: '/project', query: { id: String(pid), chat: sid } });
      return;
    }
    await router.push({ path: '/project', query: { id: 'notes', chat: sid } });
  } catch {
    await router.push({ path: '/project', query: { id: 'notes', chat: sid } });
  }
}

// ===== 新建 / 编辑弹窗 =====
const showTaskModal = ref(false);
const taskEditingId = ref<number | null>(null);
const savingTask = ref(false);
const modalTip = ref('');
const taskWeekDays = ref<number[]>([]);
const taskMonthDays = ref<number | string>(1);
const boundSessionId = ref('');
const boundSessionLabel = ref('');
const taskDraft = ref<any>({
  title: '', prompt: '', trigger_type: 'cycle', scheduled_start: '', cycle_type: 'daily',
  cycle_value: '', cycle_time: '09:00', model: '', output_target: '', notify_feishu: false,
});

/** 草稿里实际会保存的 cycle_value（周几 / 每月几号 / Cron 表达式） */
const draftCycleValue = computed(() => {
  const d = taskDraft.value;
  if (d.cycle_type === 'weekly') return [...taskWeekDays.value].sort((a, b) => a - b).join(',');
  if (d.cycle_type === 'monthly') return String(taskMonthDays.value ?? '').trim();
  if (d.cycle_type === 'cron') return String(d.cycle_value || '').trim();
  return '';
});

const draftNextRun = ref('');
const draftNextLoading = ref(false);
let draftNextTimer: number | undefined;
async function refreshDraftNext() {
  const d = taskDraft.value;
  draftNextLoading.value = true;
  try {
    const cfg = {
      trigger_type: 'cycle',
      cycle_type: d.cycle_type,
      cycle_value: draftCycleValue.value,
      cycle_time: d.cycle_type === 'cron' ? '' : d.cycle_time,
    };
    const r = await API.task.nextRun(cfg);
    draftNextRun.value = typeof r === 'string' ? r : '';
  } catch { draftNextRun.value = ''; }
  finally { draftNextLoading.value = false; }
}
watch(
  () => [showTaskModal.value, taskDraft.value.cycle_type, taskDraft.value.cycle_time, draftCycleValue.value],
  () => {
    if (!showTaskModal.value) return;
    if (draftNextTimer) window.clearTimeout(draftNextTimer);
    draftNextTimer = window.setTimeout(() => { void refreshDraftNext(); }, 220);
  }
);

function clearBoundSession() {
  boundSessionId.value = '';
  boundSessionLabel.value = '';
}

async function resolveBoundLabel(sid: string) {
  try {
    const all = await API.chat.getSessions();
    const row = (all || []).find((x: any) => String(x.session_id) === sid);
    if (row?.title) boundSessionLabel.value = String(row.title);
  } catch { /* 用 session id 兜底 */ }
}

async function openTaskModal(task?: any, tpl?: TaskTemplate) {
  modalTip.value = '';
  savingTask.value = false;
  draftNextRun.value = '';
  if (task) {
    taskEditingId.value = task.id;
    boundSessionId.value = String(task.session_id || '');
    boundSessionLabel.value = boundSessionId.value ? '已绑定对话 ' + boundSessionId.value.slice(0, 16) : '';
    if (boundSessionId.value) await resolveBoundLabel(boundSessionId.value);
    taskDraft.value = {
      title: task.title || '', prompt: task.prompt || '', trigger_type: 'cycle',
      scheduled_start: '', cycle_type: (task.cycle_type || 'daily'),
      cycle_value: task.cycle_value || '', cycle_time: task.cycle_time || '09:00',
      model: task.model || '', output_target: task.output_target || '', notify_feishu: !!task.notify_feishu,
    };
    taskWeekDays.value = String(task.cycle_value || '').split(',').filter(Boolean).map(Number);
    taskMonthDays.value = task.cycle_value || 1;
  } else {
    taskEditingId.value = null;
    const sid = String(route.query.session || '').trim();
    boundSessionId.value = sid;
    boundSessionLabel.value = sid ? '对话 ' + sid.slice(0, 16) : '';
    if (sid) await resolveBoundLabel(sid);
    if (tpl) {
      taskDraft.value = {
        title: tpl.title, prompt: tpl.prompt, trigger_type: 'cycle', scheduled_start: '',
        cycle_type: tpl.cycle_type, cycle_value: tpl.cycle_value, cycle_time: tpl.cycle_time,
        model: '', output_target: '', notify_feishu: false,
      };
      taskWeekDays.value = tpl.cycle_type === 'weekly' ? tpl.cycle_value.split(',').filter(Boolean).map(Number) : [];
      taskMonthDays.value = tpl.cycle_type === 'monthly' ? (tpl.cycle_value || 1) : 1;
    } else {
      taskDraft.value = {
        title: '', prompt: '', trigger_type: 'cycle', scheduled_start: '', cycle_type: 'daily', cycle_value: '',
        cycle_time: '09:00', model: '', output_target: '', notify_feishu: false,
      };
      taskWeekDays.value = [];
      taskMonthDays.value = 1;
    }
  }
  showTaskModal.value = true;
}

async function saveTaskModal() {
  if (savingTask.value) return;
  const d = taskDraft.value;
  if (!String(d.title || '').trim()) { modalTip.value = '请输入任务名称'; return; }
  if (!String(d.prompt || '').trim()) { modalTip.value = '请输入给 AI 的指令'; return; }
  if (d.cycle_type === 'weekly' && !taskWeekDays.value.length) { modalTip.value = '请选择星期几'; return; }
  if (d.cycle_type === 'monthly') {
    const days = draftCycleValue.value.split(',').map((s) => s.trim()).filter(Boolean);
    if (!days.length || days.some((s) => !/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 31)) { modalTip.value = '请填写每月几号（1-31，多个用逗号分隔）'; return; }
  }
  if (d.cycle_type === 'cron') {
    const expr = String(d.cycle_value || '').trim();
    if (!expr) { modalTip.value = '请输入 Cron 表达式'; return; }
    const next = await API.task.nextRun({ trigger_type: 'cycle', cycle_type: 'cron', cycle_value: expr }).catch(() => '');
    if (typeof next !== 'string' || !next) { modalTip.value = 'Cron 表达式无法解析，请检查（格式：分 时 日 月 周，如 0 9 * * 1）'; return; }
  }
  if (d.cycle_type !== 'cron' && !d.cycle_time) { modalTip.value = '请选择执行时间'; return; }
  // 自动任务统一为「按周期运行」：trigger_type 固定 cycle
  const data: any = {
    title: String(d.title).trim(),
    prompt: String(d.prompt).trim(),
    task_type: 'note',
    project_id: null,
    trigger_type: 'cycle',
    scheduled_start: '',
    cycle_type: d.cycle_type,
    cycle_value: draftCycleValue.value,
    cycle_time: d.cycle_type === 'cron' ? '' : d.cycle_time,
    output_target: String(d.output_target || '').trim(),
    model: d.model || '',
    notify_feishu: d.notify_feishu ? 1 : 0,
    session_id: boundSessionId.value || '',
    source: 'ui',
  };
  savingTask.value = true;
  modalTip.value = '';
  try {
    if (taskEditingId.value) {
      await API.task.update(taskEditingId.value, data);
    } else {
      await API.task.add({ ...data, status: 'pending' });
      // 绑定了「新对话」这类占位标题的会话：用任务标题给它命名
      if (boundSessionId.value) {
        try {
          const all = await API.chat.getSessions();
          const row = (all || []).find((x: any) => String(x.session_id) === boundSessionId.value);
          const t = String(row?.title || '');
          if (!t || t === '新对话' || t === '新任务') await API.chat.updateSessionTitle(boundSessionId.value, data.title);
        } catch { /* ignore */ }
      }
    }
    showTaskModal.value = false;
    if (route.query.new) void router.replace({ path: '/tasks' });
    await loadTasks();
  } catch (e: any) {
    modalTip.value = '操作失败: ' + (e?.message || e);
  } finally {
    savingTask.value = false;
  }
}

const offEvents: Array<() => void> = [];
onMounted(async () => {
  await Promise.all([loadTasks(), loadModels()]);
  if (String(route.query.new || '') === '1') {
    await openTaskModal();
  }
  offEvents.push(API.on('task:changed', () => { void loadTasks(); }));
});
onUnmounted(() => {
  offEvents.forEach((fn) => fn());
  if (draftNextTimer) window.clearTimeout(draftNextTimer);
});
</script>

<style scoped>
.tasks-view { padding-bottom: 40px; }
.tasks-sp { flex: 1; }
.tasks-error { display: flex; align-items: center; gap: 6px; color: var(--danger); font-size: 12.5px; margin-bottom: 10px; }
.tasks-error :deep(svg) { flex-shrink: 0; }

/* ===== 概览条 ===== */
.tasks-status-bar { padding: 12px 14px; }
.tasks-status-line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 13px; }
.tasks-status { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; }
.tasks-status.on { color: var(--success); }
.tasks-status.off { color: var(--text-muted); }
.tasks-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
.tasks-status-meta { color: var(--text-secondary); font-size: 12px; }
.tasks-status-meta b { color: var(--text-primary); font-weight: 600; }
.tasks-status-hint { color: var(--text-muted); font-size: 11.5px; }

/* ===== 空态介绍 ===== */
.tasks-intro-panel { margin-bottom: 4px; }
.tasks-intro { display: flex; gap: 12px; padding: 16px; align-items: flex-start; }
.tasks-intro-ic {
  width: 38px; height: 38px; border-radius: 10px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: var(--primary-soft); color: var(--primary);
}
.tasks-intro-body { flex: 1; min-width: 0; }
.tasks-intro-body b { display: block; font-size: 13.5px; margin-bottom: 6px; }
.tasks-intro-body p { margin: 0 0 6px; font-size: 12.5px; color: var(--text-secondary); line-height: 1.65; }
.tasks-intro-body p:last-child { margin-bottom: 0; }
.tasks-intro-body code, .tasks-tpl-desc code {
  font-family: var(--font-mono); font-size: 11.5px; padding: 1px 4px; border-radius: 4px;
  background: var(--surface-2); color: var(--text-secondary);
}

.tasks-sec-head { display: flex; align-items: center; gap: 6px; margin: 16px 0 8px; }
.tasks-sec-head h2 { font-size: 13px; font-weight: 600; color: var(--text-primary); }
.tasks-sec-hint { font-size: 11px; color: var(--text-muted); margin-left: 2px; }

/* ===== 模板 ===== */
.tasks-tpl-grid {
  display: grid; gap: 10px;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  max-width: 980px;
}
.tasks-tpl {
  display: flex; flex-direction: column; gap: 6px; align-items: stretch; text-align: left;
  padding: 12px 14px; cursor: pointer; font-family: inherit; color: inherit;
  transition: border-color .12s, background .12s;
}
.tasks-tpl:hover { border-color: var(--primary); background: var(--surface-2); }
.tasks-tpl-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tasks-tpl-head b { font-size: 13.5px; }
.tasks-tpl-cycle {
  margin-left: auto; font-size: 11px; color: var(--text-secondary);
  background: var(--hover); padding: 2px 6px; border-radius: 999px; white-space: nowrap;
}
.tasks-tpl-desc { font-size: 12px; color: var(--text-secondary); line-height: 1.6; flex: 1; }
.tasks-tpl-go { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--primary); }
.tasks-tpl-custom { border-style: dashed; }
.tasks-tpl-custom .tasks-tpl-go { color: var(--text-secondary); }
.tasks-tpl-custom:hover .tasks-tpl-go { color: var(--primary); }

/* ===== 任务卡片 ===== */
.tasks-list { display: flex; flex-direction: column; gap: 10px; max-width: 980px; }
.task-card { padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
.task-card.paused { opacity: 0.82; }
.task-card.running { border-color: color-mix(in srgb, var(--warning) 45%, var(--border)); }
.task-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.task-title { font-size: 14px; }
.task-chip {
  font-size: 11px; line-height: 1; padding: 3px 7px; border-radius: 6px;
  background: var(--hover); color: var(--text-secondary); white-space: nowrap;
}
.task-chip.sm { padding: 2px 6px; font-size: 10.5px; }
.task-chip.st-ok { background: var(--primary-soft); color: var(--primary); }
.task-chip.st-run { background: var(--warning-soft); color: var(--warning); }
.task-chip.st-err { background: var(--danger-soft); color: var(--danger); }
.task-chip.st-idle { background: var(--hover); color: var(--text-muted); }
.task-cycle { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: var(--text-secondary); margin-left: auto; white-space: nowrap; }

.task-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; color: var(--text-secondary); }
.task-meta-item { display: inline-flex; align-items: center; gap: 5px; }
.task-meta-item b { color: var(--text-primary); font-weight: 600; }
.task-meta-item.run { color: var(--warning); font-weight: 600; }
.task-meta-item.warn { color: var(--warning); }
.task-meta-sep { color: var(--text-muted); }

.task-prompt {
  margin: 0; font-size: 12.5px; color: var(--text-secondary); line-height: 1.6;
  white-space: pre-wrap; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.task-out { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--text-secondary); }
.task-out-item { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.task-out-item.muted { color: var(--text-muted); }
.task-tag { font-size: 10.5px; padding: 2px 6px; border-radius: 4px; background: var(--hover); color: var(--text-secondary); }
.task-link {
  border: none; background: none; padding: 0; font-family: var(--font-mono); font-size: 11.5px;
  color: var(--primary); cursor: pointer; text-decoration: underline; text-underline-offset: 2px;
  max-width: 420px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.task-link:hover { color: var(--text-primary); }

.task-result-details { font-size: 12px; }
.task-result-details summary { cursor: pointer; color: var(--text-secondary); width: fit-content; }
.task-result-details summary:hover { color: var(--primary); }
.task-result {
  margin: 6px 0 0; padding: 8px 10px; border-radius: 8px; background: var(--surface-2);
  border: 1px solid var(--border); max-height: 220px; overflow: auto;
  white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 1.55; color: var(--text-secondary);
}

.task-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.task-execs {
  border-top: 1px dashed var(--border); margin-top: 2px; padding-top: 8px;
  display: flex; flex-direction: column; gap: 4px;
}
.task-exec-row {
  display: grid; align-items: center; gap: 8px; font-size: 12px;
  grid-template-columns: 96px 52px 40px minmax(0, 1fr) auto;
  padding: 4px 4px; border-radius: 6px;
}
.task-exec-row:hover { background: var(--surface-2); }
.task-exec-tm { color: var(--text-muted); font-size: 11px; white-space: nowrap; }
.task-exec-trigger { color: var(--text-muted); font-size: 11px; }
.task-exec-msg { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.empty-row { padding: 10px 4px; color: var(--text-muted); font-size: 12.5px; }

.spin { animation: tasks-spin 1s linear infinite; }
@keyframes tasks-spin { to { transform: rotate(360deg); } }

/* ===== 弹窗 ===== */
.task-modal-overlay {
  position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); display: flex; align-items: center; justify-content: center; z-index: 200;
}
.task-modal {
  width: 620px; max-width: calc(100vw - 40px); max-height: calc(100vh - 80px); overflow-y: auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
  display: flex; flex-direction: column; gap: 10px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
}
.task-modal-head { display: flex; align-items: center; justify-content: space-between; }
.task-modal-head h3 { margin: 0; font-size: 14px; }
.task-modal-close { border: none; background: none; color: var(--text-muted); cursor: pointer; font-size: 15px; }
.task-modal-body { display: flex; flex-direction: column; gap: 10px; }
.cf-group { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
.cf-group-narrow { flex: 0 0 190px; }
.cf-group label { font-size: 12px; color: var(--text-muted); }
.cf-hint { font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.cf-row { display: flex; gap: 10px; align-items: flex-start; }
.cf-time { flex: 0 0 140px; }
.form-control {
  width: 100%; box-sizing: border-box; border: 1px solid var(--border); border-radius: 7px; padding: 6px 8px;
  font-size: 12.5px; background: var(--surface); color: var(--text-primary); font-family: inherit;
}
textarea.form-control { resize: vertical; line-height: 1.55; }
.cf-week { display: flex; gap: 6px; flex-wrap: wrap; }
.cf-chip { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; padding: 3px 7px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
.cf-next {
  display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-secondary);
  padding: 7px 10px; border-radius: 8px; background: var(--primary-soft);
}
.cf-next b { color: var(--primary); font-weight: 600; }
.cf-next.warn { background: var(--warning-soft); color: var(--warning); }
.cf-check { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-secondary); }
.cf-bound { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-secondary); }
.cf-bound-clear { border: none; background: none; color: var(--primary); cursor: pointer; font-size: 12px; padding: 0; }
.task-modal-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.task-modal-tip { margin-right: auto; font-size: 12px; color: var(--danger); }
</style>
