<template>
  <div v-if="show" class="modal-overlay" @click="close">
    <div class="modal-box note-todo-modal" @click.stop>
      <div class="modal-header">
        <h3>{{ editing ? '编辑待办' : '新建待办' }}</h3>
        <button class="icon-btn" @click="close"><AppIcon name="x" :size="16" /></button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label>标题 <em class="req">*</em></label>
          <input v-model="title" class="form-control" type="text" placeholder="一句话说清这件事" @keyup.enter="save">
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>到期日期 <em class="hint">可选，写进笔记 @YYYY-MM-DD</em></label>
            <input v-model="due" class="form-control" type="date">
          </div>
          <div class="form-group">
            <label>到期时间 <em class="hint">可选</em></label>
            <input v-model="dueTime" class="form-control" type="time" :disabled="!due">
          </div>
        </div>
        <div class="form-group reminder-setup">
          <label>提醒 <em class="hint">行内 @提醒 标记；到点系统通知，并推送飞书</em></label>
          <div class="reminder-enable-row">
            <label class="reminder-check"><input v-model="remindEnabled" type="checkbox"> 到点提醒</label>
          </div>
          <template v-if="remindEnabled">
            <div class="form-row reminder-row">
              <div class="form-group">
                <label>重复规则</label>
                <select v-model="remindType" class="form-control">
                  <option v-for="r in NOTE_REMINDER_TYPES" :key="r.value" :value="r.value">{{ r.label }}</option>
                </select>
              </div>
              <div class="form-group">
                <label>提醒时间</label>
                <input v-model="remindTime" class="form-control" type="time">
              </div>
              <div class="form-group" v-if="remindType === 'weekly'">
                <label>星期几</label>
                <select v-model.number="remindWeekday" class="form-control">
                  <option v-for="(d, i) in ['一', '二', '三', '四', '五', '六', '日']" :key="i" :value="i + 1">周{{ d }}</option>
                </select>
              </div>
              <div class="form-group" v-if="remindType === 'monthly' || remindType === 'yearly' || remindType === 'every_months'">
                <label>几号</label>
                <input v-model.number="remindDay" class="form-control" type="number" min="1" max="31">
              </div>
              <div class="form-group" v-if="remindType === 'every_months'">
                <label>间隔</label>
                <select v-model.number="remindInterval" class="form-control">
                  <option v-for="n in EVERY_MONTHS_INTERVALS" :key="n" :value="n">每 {{ n }} 个月</option>
                </select>
              </div>
              <div class="form-group" v-if="remindType === 'every_months'">
                <label>起始月</label>
                <select v-model.number="remindStartMonth" class="form-control">
                  <option v-for="m in 12" :key="m" :value="m">{{ m }} 月</option>
                </select>
              </div>
              <div class="form-group" v-if="remindType === 'yearly'">
                <label>月份</label>
                <select v-model.number="remindMonth" class="form-control">
                  <option v-for="m in 12" :key="m" :value="m">{{ m }} 月</option>
                </select>
              </div>
            </div>
            <p class="reminder-hint" v-if="remindType === 'once'">一次性提醒按上方「到期日期 / 提醒时间」触发；未填写到期日期无法保存。</p>
            <p class="reminder-hint" v-else-if="remindType === 'daily'">每天 {{ remindTime || '09:00' }} 提醒</p>
            <p class="reminder-hint" v-else-if="remindType === 'weekly'">每周{{ ['一','二','三','四','五','六','日'][(Number(remindWeekday) || 1) - 1] }} {{ remindTime || '09:00' }} 提醒</p>
            <p class="reminder-hint" v-else-if="remindType === 'monthly'">每月 {{ Number(remindDay) || 1 }} 日 {{ remindTime || '09:00' }} 提醒</p>
            <p class="reminder-hint" v-else-if="remindType === 'every_months'">每 {{ remindInterval }} 个月（{{ everyMonthsText }} 月）的 {{ Number(remindDay) || 1 }} 日 {{ remindTime || '09:00' }} 提醒（该月没有这一天则跳过）</p>
            <p class="reminder-hint" v-else-if="remindType === 'yearly'">每年 {{ remindMonth }} 月 {{ Number(remindDay) || 1 }} 日 {{ remindTime || '09:00' }} 提醒（该月没有这一天则跳过）</p>
            <p class="reminder-hint" v-if="!feishuReady">尚未配置飞书机器人 Webhook：到点仍会发系统通知，但不会推送飞书；请先到「设置」里配置。</p>
          </template>
        </div>
        <p class="file-hint" v-if="todoFile">写入笔记库：{{ todoFile }}（勾掉即完成，编辑只改对应那一行）</p>
      </div>
      <div class="modal-footer">
        <button class="btn btn-secondary" @click="close">取消</button>
        <button class="btn btn-primary" :disabled="!title.trim() || saving" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 笔记待办 / 提醒编辑弹窗：待办唯一事实源是笔记库 md 的 `- [ ]` 行，
 * 保存时由主进程 todo-file 改写成带行内 @到期 / @提醒 标记的一行。
 */
import { computed, ref, watch } from 'vue';
import AppIcon from '@/components/AppIcon.vue';

const API = window.electronAPI;

const props = defineProps<{
  show: boolean;
  item?: Record<string, any> | null;
  preset?: { title?: string; reminder?: boolean } | null;
}>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved'): void }>();

const NOTE_REMINDER_TYPES = [
  { value: 'once', label: '仅一次（按到期日期）' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'every_months', label: '自定义间隔（每 N 个月）' },
  { value: 'yearly', label: '每年' },
];

/** 自定义月间隔允许值：12 的约数，保证自然年内均匀循环 */
const EVERY_MONTHS_INTERVALS = [1, 2, 3, 4, 6, 12];

const title = ref('');
const due = ref('');
const dueTime = ref('');
const remindEnabled = ref(false);
const remindType = ref('once');
const remindTime = ref('09:00');
const remindWeekday = ref(1);
const remindDay = ref(1);
const remindMonth = ref(1);
const remindInterval = ref(3);
const remindStartMonth = ref(new Date().getMonth() + 1);
const feishuReady = ref(false);
const todoFile = ref('');
const saving = ref(false);

const everyMonthsText = computed(() => {
  const n = EVERY_MONTHS_INTERVALS.includes(Number(remindInterval.value)) ? Number(remindInterval.value) : 3;
  const start = Math.min(12, Math.max(1, Number(remindStartMonth.value) || 1));
  const months: number[] = [];
  for (let i = 0; i < 12 / n; i++) months.push(((start - 1 + i * n) % 12) + 1);
  return months.sort((a, b) => a - b).join('/');
});

function pad2(n: number): string { return String(n).padStart(2, '0'); }

async function loadMeta(): Promise<void> {
  try {
    const cfg = await API.config.get();
    feishuReady.value = !!cfg.feishuWebhookUrl;
    todoFile.value = String(cfg.todoFilePath || '');
  } catch { feishuReady.value = false; }
}

watch(() => props.show, (v) => {
  if (!v) return;
  const it = props.item;
  const pre = props.preset;
  title.value = String(it?.text || (it?.recurring ? it?.text : '') || pre?.title || '');
  due.value = String(it?.due || '').trim();
  dueTime.value = String(it?.dueTime || '').trim();
  const rem = it?.reminder;
  if (rem && rem.type) {
    remindEnabled.value = true;
    remindType.value = String(rem.type || 'once');
    remindTime.value = String(rem.time || '09:00');
    remindWeekday.value = Number(rem.day_of_week) || 1;
    remindDay.value = Number(rem.day_of_month) || Number(String(rem.month_day || '1-1').split('-')[1]) || 1;
    remindMonth.value = Number(String(rem.month_day || '1-1').split('-')[0]) || 1;
    remindInterval.value = Number(rem.interval_months) || 3;
    remindStartMonth.value = Number(rem.start_month) || 1;
    if (rem.type === 'once' && !due.value && rem.date) due.value = String(rem.date);
  } else if (pre?.reminder) {
    remindEnabled.value = true;
    remindType.value = 'daily';
    remindTime.value = '09:00';
    remindWeekday.value = 1;
    remindDay.value = 1;
    remindMonth.value = 1;
    remindInterval.value = 3;
    remindStartMonth.value = new Date().getMonth() + 1;
  } else {
    remindEnabled.value = false;
    remindType.value = 'once';
    remindTime.value = '09:00';
    remindWeekday.value = 1;
    remindDay.value = 1;
    remindMonth.value = 1;
    remindInterval.value = 3;
    remindStartMonth.value = new Date().getMonth() + 1;
  }
  void loadMeta();
});

function close(): void { emit('close'); }

async function save(): Promise<void> {
  const t = title.value.trim();
  if (!t || saving.value) return;
  let reminder: any = null;
  if (remindEnabled.value) {
    const type = remindType.value;
    const time = remindTime.value || '09:00';
    if (type === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(due.value.trim())) {
      alert('一次性提醒需要先填写到期日期');
      return;
    }
    reminder = {
      type,
      time,
      date: type === 'once' ? due.value.trim() : '',
      day_of_week: Math.min(7, Math.max(1, Number(remindWeekday.value) || 1)),
      day_of_month: Math.min(31, Math.max(1, Number(remindDay.value) || 1)),
      month_day: `${Math.min(12, Math.max(1, Number(remindMonth.value) || 1))}-${pad2(Math.min(31, Math.max(1, Number(remindDay.value) || 1)))}`,
      interval_months: Math.min(12, Math.max(1, Number(remindInterval.value) || 3)),
      start_month: Math.min(12, Math.max(1, Number(remindStartMonth.value) || 1)),
    };
  }
  const dueV = due.value.trim();
  const dueTimeV = dueV ? dueTime.value.trim() : '';
  saving.value = true;
  try {
    let r: any;
    if (props.item) {
      r = await API.noteTodo.update({
        file: props.item.file, line: Number(props.item.line) || 0, text: props.item.text,
        title: t, due: dueV, dueTime: dueTimeV, reminder,
      });
    } else {
      r = await API.noteTodo.add({ title: t, due: dueV, dueTime: dueTimeV, reminder });
    }
    if (!r?.ok) { alert(r?.error || '保存失败'); return; }
    emit('saved');
    emit('close');
  } catch (e: any) {
    alert('保存失败：' + (e?.message || e));
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
.modal-overlay {
  position: fixed; inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex; justify-content: center; align-items: center;
  z-index: 1000;
}
.modal-box {
  background: var(--surface);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  width: 520px;
  max-width: 92vw;
  max-height: 90vh;
  overflow-y: auto;
}
.modal-header {
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
  display: flex; align-items: center; justify-content: space-between;
}
.modal-header h3 { font-size: 16px; font-weight: 600; }
.icon-btn { background: none; border: none; color: var(--text-secondary); cursor: pointer; padding: 4px; }
.modal-body { padding: 18px 20px 6px; }
.modal-footer {
  padding: 14px 20px;
  border-top: 1px solid var(--border);
  display: flex; justify-content: flex-end; gap: 8px;
}
.form-group { margin-bottom: 12px; }
.form-group label { display: block; font-size: 13px; font-weight: 500; color: var(--text-secondary); margin-bottom: 4px; }
.form-group .req { color: #dc2626; }
.form-group .hint { color: var(--text-tertiary); font-style: normal; margin-left: 6px; font-weight: 400; }
.form-row { display: flex; gap: 12px; }
.form-row .form-group { flex: 1; }
.reminder-enable-row { display: flex; align-items: center; gap: 18px; margin-top: 2px; }
.reminder-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text-secondary); cursor: pointer; font-weight: 400; }
.reminder-check input { width: 15px; height: 15px; margin: 0; accent-color: var(--primary); }
.reminder-row { margin-top: 8px; flex-wrap: wrap; }
.reminder-row .form-group { min-width: 120px; }
.reminder-hint { margin: 6px 0 0; font-size: 12px; line-height: 1.6; color: var(--text-muted); }
.file-hint { margin: 0; font-size: 11.5px; color: var(--text-muted); line-height: 1.6; }
</style>
