<!--
  DispatchTasksPanel —— 对话页「派发任务」主面板
  从工作区问答里派发出去的智能体任务都汇总在这里：受管运行（点开智能体运行窗口）+
  其他工具/终端里的派发记录（雷达采集，点开只读记录）。不再占用「Coding 工作区」页。
-->
<template>
  <div class="dt-panel">
    <div class="dt-head">
      <div class="dt-head-main">
        <h3 class="dt-title"><AppIcon name="rocket" :size="16" /> 派发任务</h3>
        <span class="dt-sub">从工作区问答派发给 Claude Code / DSH 等智能体的任务都在这里跟进，不再放在 Coding 工作区页</span>
      </div>
      <div class="dt-head-actions">
        <span v-if="store.liveCount" class="dt-live-pill"><i class="dt-dot"></i>{{ store.liveCount }} 个进行中</span>
        <button class="btn btn-secondary btn-sm" type="button" :disabled="store.loading" title="刷新派发任务" @click="store.load(true)">
          <AppIcon name="refresh-cw" :size="13" /> 刷新
        </button>
        <button class="btn btn-primary btn-sm" type="button" title="新建工作区问答；在 AI 回答下方点「派发给其他智能体」即可派活" @click="router.push('/new')">
          <AppIcon name="plus" :size="13" /> 新建工作区问答
        </button>
      </div>
    </div>

    <div class="dt-hint">
      <AppIcon name="info" :size="13" />
      <span>派活方式：在「对话」页选一个工作区发起工作区问答 → 在 AI 回答下方点「<b>派发给其他智能体</b>」→ 选择 Claude Code / DSH 与执行方式。任务启动后在这里实时显示，可打开运行窗口看过程、审批、追问。</span>
    </div>

    <div v-if="store.error" class="dt-error">❌ {{ store.error }}</div>

    <div class="dt-scroll">
      <template v-if="store.groups.length">
        <section v-for="g in store.groups" :key="g.key" class="dt-group">
          <div class="dt-group-head">
            <AppIcon name="folder" :size="14" />
            <b class="dt-group-name">{{ g.projectName }}</b>
            <span class="dt-group-count">{{ g.items.length }} 个任务</span>
            <span v-if="g.live" class="dt-group-live">{{ g.live }} 运行中</span>
          </div>
          <div class="dt-list">
            <div
              v-for="it in g.items"
              :key="it.key"
              class="dt-card"
              :class="{ live: it.live }"
              role="button"
              tabindex="0"
              @click="openItem(it)"
              @keydown.enter.prevent="openItem(it)"
            >
              <span class="dt-state" :class="it.stateKey">{{ it.statusLabel }}</span>
              <span class="dt-agent">{{ it.agentLabel }}</span>
              <div class="dt-card-main">
                <div class="dt-card-title" :title="it.title">{{ it.title }}</div>
                <div class="dt-card-sub" :title="it.sub">{{ it.sub }}</div>
              </div>
              <div class="dt-card-right">
                <span class="dt-time">{{ fmtTaskTime(it.time) }}</span>
                <span class="dt-go">{{ it.kind === 'run' ? '打开运行窗口' : '查看采集记录' }} ›</span>
              </div>
            </div>
          </div>
        </section>
      </template>

      <div v-else-if="!store.loading && !store.error" class="dt-empty">
        <div class="dt-empty-ic"><AppIcon name="rocket" :size="30" /></div>
        <p class="dt-empty-title">还没有派发任务</p>
        <p class="dt-empty-desc">先去「新建工作区问答」选一个工作区，拿到 AI 回答后点回答下方的「派发给其他智能体」，任务会自动汇总到这里。</p>
        <button class="btn btn-primary btn-sm" type="button" @click="router.push('/new')">
          <AppIcon name="plus" :size="13" /> 新建工作区问答
        </button>
      </div>
      <div v-else-if="store.loading" class="dt-loading"><AppIcon name="loader" :size="16" /> 加载派发任务…</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import { useAgentRunsStore } from '@/stores/agent-runs';
import { useDispatchTasksStore } from '@/stores/dispatch-tasks';
import type { DispatchTaskItem } from '@/stores/dispatch-tasks';

const API: any = window.electronAPI;
const router = useRouter();
const runs = useAgentRunsStore();
const store = useDispatchTasksStore();

let refreshTimer: number | undefined;
function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = window.setTimeout(() => { refreshTimer = undefined; void store.load(true); }, 500);
}
function onApproverEvent(e: any) {
  const t = String(e?.type || '');
  if (t === 'task-done' || t === 'session.started' || t === 'session.updated' || t === 'approval.required' || t === 'approval.decided') scheduleRefresh();
}

function openItem(it: DispatchTaskItem) {
  if (it.kind === 'run' && it.run) {
    runs.openSession(it.run.id);
    return;
  }
  if (it.kind === 'radar' && it.row) {
    const target = store.openRadar(it.row);
    if (target) router.push(target);
  }
}

function fmtTaskTime(t: number): string {
  if (!t) return '';
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}

let offApprover: (() => void) | undefined;
onMounted(() => {
  void store.load(true);
  if (API?.on) offApprover = API.on('approver:event', onApproverEvent);
});
onBeforeUnmount(() => {
  if (refreshTimer) clearTimeout(refreshTimer);
  if (typeof offApprover === 'function') offApprover();
});
</script>

<style scoped>
.dt-panel {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-main);
  overflow: hidden;
}
.dt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 20px 10px;
  flex-shrink: 0;
}
.dt-head-main { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.dt-title { margin: 0; display: flex; align-items: center; gap: 7px; font-size: 16px; font-weight: 650; color: var(--text-primary); }
.dt-title svg { color: var(--primary); }
.dt-sub { font-size: 12px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dt-head-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.dt-live-pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px; border-radius: 999px;
  background: var(--primary-soft); color: var(--primary);
  font-size: 11.5px; font-weight: 600;
}
.dt-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--primary); animation: dt-pulse 1.4s ease-in-out infinite; }
@keyframes dt-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }

.dt-hint {
  display: flex; align-items: flex-start; gap: 7px;
  margin: 0 20px 10px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.6;
  flex-shrink: 0;
}
.dt-hint svg { color: var(--primary); flex-shrink: 0; margin-top: 2px; }
.dt-error { margin: 0 20px 10px; padding: 8px 12px; border-radius: 8px; background: rgba(239, 68, 68, 0.08); color: var(--danger); font-size: 12px; }

.dt-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 2px 20px 24px; display: flex; flex-direction: column; gap: 16px; }
.dt-group { display: flex; flex-direction: column; gap: 7px; }
.dt-group-head { display: flex; align-items: center; gap: 7px; padding: 2px 2px 0; font-size: 12.5px; color: var(--text-secondary); }
.dt-group-head svg { color: var(--text-muted); }
.dt-group-name { color: var(--text-primary); font-weight: 600; }
.dt-group-count { font-size: 11.5px; color: var(--text-muted); }
.dt-group-live { margin-left: auto; font-size: 11px; font-weight: 600; color: var(--primary); }

.dt-list { display: flex; flex-direction: column; gap: 7px; }
.dt-card {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 12px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 11px;
  cursor: pointer;
  transition: border-color 0.15s, box-shadow 0.15s, transform 0.15s;
}
.dt-card:hover { border-color: var(--primary); box-shadow: 0 4px 14px rgba(15, 23, 42, 0.07); }
.dt-card.live { border-color: rgba(var(--primary-rgb), 0.35); }
.dt-state {
  display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0; min-width: 54px;
  padding: 3px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 600; white-space: nowrap;
  background: var(--hover); color: var(--text-secondary);
}
.dt-state.run { background: var(--primary-soft); color: var(--primary); }
.dt-state.wait { background: var(--warning-soft, rgba(245, 158, 11, 0.14)); color: var(--warning, #b45309); }
.dt-state.ok { background: rgba(34, 197, 94, 0.12); color: #15803d; }
.dt-state.err { background: rgba(239, 68, 68, 0.12); color: var(--danger, #dc2626); }
.dt-state.warn { background: rgba(148, 163, 184, 0.18); color: var(--text-secondary); }
.dt-agent { flex-shrink: 0; font-size: 11px; color: var(--text-muted); border: 1px solid var(--border); border-radius: 5px; padding: 2px 6px; white-space: nowrap; }
.dt-card-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dt-card-title { font-size: 13px; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dt-card-sub { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dt-card-right { flex-shrink: 0; display: flex; flex-direction: column; align-items: flex-end; gap: 2px; }
.dt-time { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); }
.dt-go { font-size: 11.5px; color: var(--primary); font-weight: 500; white-space: nowrap; }

.dt-empty { margin: auto; text-align: center; padding: 40px 20px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.dt-empty-ic { width: 60px; height: 60px; border-radius: 18px; display: flex; align-items: center; justify-content: center; background: var(--primary-soft); color: var(--primary); margin-bottom: 4px; }
.dt-empty-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--text-primary); }
.dt-empty-desc { margin: 0 0 6px; max-width: 420px; font-size: 12.5px; line-height: 1.7; color: var(--text-muted); }
.dt-loading { display: flex; align-items: center; gap: 8px; color: var(--text-muted); font-size: 12.5px; padding: 30px 4px; }
</style>
