<!--
  AutoTasksView —— 自动任务独立页（/tasks）
  原「对话中心」退场后，按周期运行的自动任务（每天 / 每周 / 每月 / Cron）在这里统一管理：
  列表 + 新建 / 编辑 / 立即执行 / 暂停 / 开启 / 移除；任务可绑定一个已有对话（session_id），
  不绑定也没关系（调度执行时会自建 task_<id> 会话），结果自动存到笔记库 qihang-work/输出/。
-->
<template>
  <div class="page tasks-view">
    <header class="tasks-head">
      <div class="tasks-head-main">
        <h1 class="tasks-title"><AppIcon name="clock" :size="18" /><span>自动任务</span></h1>
        <p class="tasks-sub">按周期自动运行的 AI 任务：每次结果追加到绑定对话并保存到笔记库；不绑对话也能独立运行。</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" type="button" @click="router.push({ path: '/project', query: { id: 'notes' } })">
          <AppIcon name="folder" :size="13" />工作区
        </button>
        <button class="btn btn-sm btn-secondary" type="button" :disabled="loading" @click="loadTasks">
          <AppIcon name="refresh-cw" :size="13" :class="{ spin: loading }" />刷新
        </button>
        <button class="btn btn-sm btn-primary" type="button" @click="openTaskModal()">
          <AppIcon name="plus" :size="13" />新建任务
        </button>
      </div>
    </header>

    <div v-if="error" class="tasks-error"><AppIcon name="alert-triangle" :size="13" />{{ error }}</div>

    <div v-if="loading && !tasks.length" class="tasks-empty">加载中…</div>
    <div v-else-if="!tasks.length" class="tasks-empty">
      <div class="tasks-empty-ico"><AppIcon name="clock" :size="22" /></div>
      <b>还没有自动任务</b>
      <p>比如「每天 9 点整理昨日笔记待办」「每周一生成开发周报」。点右上角「新建任务」创建。</p>
      <button class="btn btn-primary btn-sm" type="button" @click="openTaskModal()">
        <AppIcon name="plus" :size="13" />新建任务
      </button>
    </div>

    <div v-else class="tasks-list">
      <div v-for="t in tasks" :key="t.id" class="task-card" :class="{ paused: !isTaskOn(t) }">
        <div class="task-card-head">
          <b class="task-title">{{ t.title }}</b>
          <span class="task-status" :class="'st-' + (t.status || 'pending')">{{ taskStatusText(t) }}</span>
          <span class="task-cycle"><AppIcon name="clock" :size="12" />{{ taskTriggerText(t) }}</span>
        </div>
        <p v-if="t.prompt" class="task-prompt">{{ t.prompt }}</p>
        <div class="task-meta">
          <span v-if="t.last_run_at">最近执行：{{ t.last_run_at }}<template v-if="t.last_status"> · {{ t.last_status }}</template></span>
          <span v-else class="muted">还没有执行过</span>
          <span v-if="t.output_target" class="muted">输出：{{ t.output_target }}</span>
          <span v-else class="muted">输出：qihang-work/输出/</span>
          <span v-if="t.notify_feishu" class="task-tag">推送飞书</span>
          <span v-if="t.session_id" class="task-tag">绑定对话</span>
        </div>
        <div v-if="t.last_result" class="task-result" :title="t.last_result">{{ String(t.last_result).slice(0, 300) }}</div>
        <div class="task-actions">
          <button class="btn btn-secondary btn-sm" type="button" :disabled="t.status === 'in_progress' || busyId === t.id" @click="runTask(t)">
            <AppIcon name="play" :size="12" />立即执行
          </button>
          <button class="btn btn-secondary btn-sm" type="button" :disabled="t.status === 'in_progress' || busyId === t.id" @click="toggleTask(t)">
            {{ isTaskOn(t) ? '⏸ 暂停' : '▶ 开启' }}
          </button>
          <button class="btn btn-secondary btn-sm" type="button" @click="openTaskModal(t)">编辑</button>
          <button v-if="t.session_id" class="btn btn-secondary btn-sm" type="button" title="在所属工作区打开这条任务绑定的对话" @click="openTaskSession(t)">打开对话</button>
          <button class="btn btn-danger btn-sm" type="button" :disabled="busyId === t.id" @click="removeTask(t)">移除</button>
        </div>
      </div>
    </div>

    <!-- 新建 / 编辑弹窗（从原对话中心迁移） -->
    <div v-if="showTaskModal" class="task-modal-overlay" @click="showTaskModal = false">
      <div class="task-modal" @click.stop>
        <div class="task-modal-head">
          <h3>{{ taskEditingId ? '编辑自动任务' : '新建自动任务' }}</h3>
          <button class="task-modal-close" type="button" @click="showTaskModal = false">✕</button>
        </div>
        <div class="task-modal-body">
          <div class="cf-group">
            <label>任务标题 *</label>
            <input v-model="taskDraft.title" class="form-control" type="text" placeholder="如：每日数据总结 / 整理本周笔记" />
          </div>
          <div class="cf-group">
            <label>任务诉求（AI 将据此执行）</label>
            <textarea v-model="taskDraft.prompt" class="form-control" rows="4" placeholder="描述要让 AI 做什么，结果会自动存为笔记库里的笔记"></textarea>
          </div>
          <div class="cf-group">
            <label>运行周期（按周期自动运行）</label>
            <div class="cf-row">
              <select v-model="taskDraft.cycle_type" class="form-control">
                <option value="daily">📅 每天</option>
                <option value="weekly">📆 每周</option>
                <option value="monthly">🗓️ 每月</option>
                <option value="cron">⚙️ Cron 表达式</option>
              </select>
              <input v-if="taskDraft.cycle_type !== 'cron'" v-model="taskDraft.cycle_time" class="form-control" type="time" title="执行时间" />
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
            <label>每月几号</label>
            <input v-model="taskMonthDays" class="form-control" type="number" min="1" max="31" placeholder="如 1 或 1,15" />
          </div>
          <div v-if="taskDraft.cycle_type === 'cron'" class="cf-group">
            <label>Cron 表达式</label>
            <input v-model="taskDraft.cycle_value" class="form-control" type="text" placeholder="如 0 9 * * *（每天 9 点）" />
          </div>
          <div class="cf-row">
            <div class="cf-group">
              <label>使用模型</label>
              <select v-model="taskDraft.model" class="form-control">
                <option value="">默认（pi 默认模型）</option>
                <option v-for="m in piModels" :key="m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}</option>
              </select>
            </div>
            <div class="cf-group">
              <label>保存为笔记的位置（相对笔记库，留空自动存到 qihang-work/输出/）</label>
              <input v-model="taskDraft.output_target" class="form-control" type="text" placeholder="如 qihang-work/输出/日报.md" />
            </div>
          </div>
          <label class="cf-check"><input type="checkbox" v-model="taskDraft.notify_feishu" /> 完成后推送飞书</label>
          <div v-if="boundSessionLabel" class="cf-bound">
            <AppIcon name="link" :size="12" />绑定对话：{{ boundSessionLabel }}
            <button v-if="!taskEditingId" type="button" class="cf-bound-clear" @click="clearBoundSession">解除绑定</button>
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
import { onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';

const API: any = window.electronAPI;
const route = useRoute();
const router = useRouter();

const tasks = ref<any[]>([]);
const loading = ref(false);
const error = ref('');
const busyId = ref<number | null>(null);
const piModels = ref<{ provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[]>([]);

const WEEK_DAYS = [
  { value: 1, label: '周一' }, { value: 2, label: '周二' }, { value: 3, label: '周三' },
  { value: 4, label: '周四' }, { value: 5, label: '周五' }, { value: 6, label: '周六' }, { value: 0, label: '周日' },
];
const isTaskOn = (t: any) => t.status === 'pending' || t.status === 'in_progress';
function taskStatusText(t: any): string {
  if (t.status === 'in_progress') return '执行中';
  if (t.status === 'paused') return '已暂停';
  if (t.status === 'done') return '已完成';
  if (t.last_status === 'FAILED') return '上次失败';
  return '待执行';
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

async function loadTasks() {
  loading.value = true;
  error.value = '';
  try {
    tasks.value = (await API.task.list()) || [];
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
  if (!confirm(`移除自动任务「${t.title}」？绑定的对话内容会保留。`)) return;
  busyId.value = t.id;
  try {
    await API.task.remove(t.id, true);
    await loadTasks();
  } catch (e: any) {
    alert('移除失败: ' + (e?.message || e));
  } finally {
    busyId.value = null;
  }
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

// ========== 新建 / 编辑弹窗 ==========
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

function clearBoundSession() {
  boundSessionId.value = '';
  boundSessionLabel.value = '';
}

async function openTaskModal(task?: any) {
  modalTip.value = '';
  savingTask.value = false;
  if (task) {
    taskEditingId.value = task.id;
    boundSessionId.value = String(task.session_id || '');
    boundSessionLabel.value = boundSessionId.value ? '已绑定对话 ' + boundSessionId.value.slice(0, 16) : '';
    if (boundSessionId.value) {
      try {
        const all = await API.chat.getSessions();
        const row = (all || []).find((x: any) => String(x.session_id) === boundSessionId.value);
        if (row?.title) boundSessionLabel.value = String(row.title);
      } catch { /* 用 session id 兜底 */ }
    }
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
    if (sid) {
      try {
        const all = await API.chat.getSessions();
        const row = (all || []).find((x: any) => String(x.session_id) === sid);
        if (row?.title) boundSessionLabel.value = String(row.title);
      } catch { /* ignore */ }
    }
    taskDraft.value = {
      title: '', prompt: '', trigger_type: 'cycle', scheduled_start: '', cycle_type: 'daily', cycle_value: '',
      cycle_time: '09:00', model: '', output_target: '', notify_feishu: false,
    };
    taskWeekDays.value = [];
    taskMonthDays.value = 1;
  }
  showTaskModal.value = true;
}

async function saveTaskModal() {
  if (savingTask.value) return;
  const d = taskDraft.value;
  if (!String(d.title || '').trim()) { modalTip.value = '请输入任务标题'; return; }
  if (!String(d.prompt || '').trim()) { modalTip.value = '请输入任务诉求'; return; }
  if (d.cycle_type === 'weekly' && !taskWeekDays.value.length) { modalTip.value = '请选择星期几'; return; }
  if (d.cycle_type === 'cron' && !String(d.cycle_value || '').trim()) { modalTip.value = '请输入 Cron 表达式'; return; }
  if (d.cycle_type !== 'cron' && !d.cycle_time) { modalTip.value = '请选择执行时间'; return; }
  let cycleValue = d.cycle_value || '';
  if (d.cycle_type === 'weekly') cycleValue = taskWeekDays.value.join(',');
  if (d.cycle_type === 'monthly') cycleValue = String(taskMonthDays.value || 1);
  // 自动任务统一为「按周期运行」：trigger_type 固定 cycle
  const data: any = {
    title: String(d.title).trim(),
    prompt: String(d.prompt).trim(),
    task_type: 'note',
    project_id: null,
    trigger_type: 'cycle',
    scheduled_start: '',
    cycle_type: d.cycle_type,
    cycle_value: cycleValue,
    cycle_time: d.cycle_type === 'cron' ? '' : d.cycle_time,
    output_target: String(d.output_target || '').trim(),
    model: d.model || '',
    notify_feishu: d.notify_feishu ? 1 : 0,
    session_id: boundSessionId.value || '',
    source: 'chat',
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
onUnmounted(() => { offEvents.forEach((fn) => fn()); });
</script>

<style scoped>
.tasks-view { padding: 20px 24px; display: flex; flex-direction: column; gap: 14px; overflow-y: auto; }
.tasks-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.tasks-title { display: flex; align-items: center; gap: 8px; font-size: 18px; margin: 0; }
.tasks-sub { margin: 4px 0 0; font-size: 12.5px; color: var(--text-muted); }
.tasks-error { color: var(--danger); font-size: 12.5px; }
.tasks-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
  padding: 36px 20px; border: 1px dashed var(--border); border-radius: 10px; color: var(--text-secondary); text-align: center;
}
.tasks-empty p { margin: 0; font-size: 12.5px; color: var(--text-muted); max-width: 460px; }
.tasks-empty-ico { color: var(--text-muted); }
.tasks-list { display: flex; flex-direction: column; gap: 10px; max-width: 920px; }
.task-card {
  border: 1px solid var(--border); border-radius: 10px; background: var(--surface); padding: 12px 14px;
  display: flex; flex-direction: column; gap: 8px;
}
.task-card.paused { opacity: 0.78; }
.task-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.task-title { font-size: 14px; }
.task-status { font-size: 11px; padding: 2px 6px; border-radius: 4px; background: var(--hover); color: var(--text-muted); }
.task-status.st-pending { background: var(--primary-soft); color: var(--primary); }
.task-status.st-in_progress { background: var(--primary-soft); color: var(--primary); }
.task-status.st-paused { background: var(--hover); color: var(--text-muted); }
.task-cycle { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; color: var(--text-secondary); margin-left: auto; }
.task-prompt { margin: 0; font-size: 12.5px; color: var(--text-secondary); white-space: pre-wrap; max-height: 4.8em; overflow: hidden; }
.task-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 11.5px; color: var(--text-muted); }
.task-meta .muted { color: var(--text-muted); }
.task-tag { font-size: 10.5px; padding: 2px 6px; border-radius: 4px; background: var(--hover); color: var(--text-secondary); }
.task-result {
  font-size: 12px; color: var(--text-secondary); background: var(--bg-main); border-radius: 6px; padding: 8px 10px;
  white-space: pre-wrap; line-height: 1.5; border: 1px solid var(--border);
}
.task-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.spin { animation: tasks-spin 1s linear infinite; }
@keyframes tasks-spin { to { transform: rotate(360deg); } }

.task-modal-overlay {
  position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); display: flex; align-items: center; justify-content: center; z-index: 200;
}
.task-modal {
  width: 600px; max-width: calc(100vw - 40px); max-height: calc(100vh - 80px); overflow-y: auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
  display: flex; flex-direction: column; gap: 10px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
}
.task-modal-head { display: flex; align-items: center; justify-content: space-between; }
.task-modal-head h3 { margin: 0; font-size: 14px; }
.task-modal-close { border: none; background: none; color: var(--text-muted); cursor: pointer; font-size: 15px; }
.task-modal-body { display: flex; flex-direction: column; gap: 8px; }
.cf-group { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
.cf-group label { font-size: 12px; color: var(--text-muted); }
.cf-row { display: flex; gap: 10px; align-items: flex-end; }
.form-control {
  width: 100%; box-sizing: border-box; border: 1px solid var(--border); border-radius: 7px; padding: 6px 8px;
  font-size: 12.5px; background: var(--surface); color: var(--text-primary); font-family: inherit;
}
.cf-week { display: flex; gap: 6px; flex-wrap: wrap; }
.cf-chip { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; padding: 3px 7px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
.cf-check { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-secondary); }
.cf-bound { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-secondary); }
.cf-bound-clear { border: none; background: none; color: var(--primary); cursor: pointer; font-size: 12px; padding: 0; }
.task-modal-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.task-modal-tip { margin-right: auto; font-size: 12px; color: var(--danger); }
</style>
