<template>
  <div class="page items-page" @click="closeNoop">
    <header class="page-head">
      <div>
        <h1 class="page-title">审批</h1>
        <p class="page-sub">智能体权限审批都在这里处理：待审批请求与最近已处理。</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" title="智能体权限审批：待审批请求与最近已处理" @click="scrollToApprovals">
          <AppIcon name="key" :size="13" />审批
          <span v-if="approvalsPending.length" class="apr-btn-badge">{{ approvalsPending.length }}</span>
        </button>
      </div>
    </header>

    <!-- ========== 审批（智能体敏感权限请求） ========== -->
    <div ref="approvalsEl" id="items-approvals" class="sec-label">
      <AppIcon name="key" :size="13" />审批
      <em>{{ approvalsOn ? (approvalsPending.length ? '待审批 ' + approvalsPending.length + ' 个' : '暂无待审批') : '审批通道未开启' }}</em>
      <span class="apr-head-right">
        <span class="apr-status" :class="approvalsOn ? 'on' : 'off'"><i class="apr-dot"></i>{{ approvalsLoading && !approvalsLoaded ? '读取中…' : (approvalsOn ? '审批通道运行中' : '审批通道未开启') }}</span>
        <button v-if="!approvalsOn && !approvalsLoading" class="btn btn-secondary btn-xs" @click="router.push('/config')"><AppIcon name="settings" :size="11" />去设置开启</button>
        <button class="btn btn-secondary btn-xs" :disabled="approvalsLoading" @click="loadApprovals()"><AppIcon name="refresh-cw" :size="11" />刷新</button>
      </span>
    </div>
    <section class="panel approvals-panel">
      <div v-if="!approvalsOn && !approvalsLoading" class="apr-guide">
        <div class="apr-guide-ic"><AppIcon name="key" :size="20" /></div>
        <div class="apr-guide-body">
          <b>审批通道默认关闭，现在不会收到新的审批请求</b>
          <p>需要时到「设置 → 智能体审批与雷达通知」开启。开启后，Claude Code / DSH / OpenCode 的敏感操作请求会出现在这里（也可同时推送到飞书审批卡）；「项目 → 远程开发」里的 Claude Code 任务也在这里等你批准。</p>
        </div>
      </div>
      <template v-else>
        <div v-if="approvalsLoading && !approvalsLoaded" class="empty-row">加载中…</div>
        <template v-else>
          <div v-if="approvalsPending.length" class="apr-list">
            <div v-for="ap in approvalsPending" :key="ap.id" class="apr-card pending">
              <div class="apr-card-head">
                <span class="apr-agent" :class="'ag-' + ap.agent">{{ agentLabel(ap.agent) }}</span>
                <span class="apr-tool">{{ ap.tool || '权限请求' }}</span>
                <span class="apr-sp"></span>
                <span class="apr-tm">{{ ap.createdAt }}</span>
              </div>
              <div class="apr-cwd" :title="ap.cwd"><AppIcon name="folder" :size="12" />{{ ap.cwd || '未知目录' }}</div>
              <div v-if="ap.inputSummary" class="apr-summary">{{ ap.inputSummary }}</div>
              <details v-if="ap.detail" class="apr-detail">
                <summary>查看完整内容（命令 / 文件 / diff）</summary>
                <pre>{{ ap.detail }}</pre>
              </details>
              <div class="apr-actions">
                <button class="btn btn-primary btn-sm" :disabled="decidingId === ap.id" @click="decideApproval(ap.id, 'allow_once')">允许一次</button>
                <button class="btn btn-secondary btn-sm" :disabled="decidingId === ap.id" @click="decideApproval(ap.id, 'allow_session')">本会话放行</button>
                <button class="btn btn-danger btn-sm" :disabled="decidingId === ap.id" @click="decideApproval(ap.id, 'deny')">拒绝</button>
              </div>
            </div>
          </div>
          <div v-else class="apr-none"><AppIcon name="circle-check" :size="18" /><span>没有待审批的权限请求，有智能体需要确认时会实时出现在这里</span></div>
          <details v-if="approvalsHistory.length" class="apr-history-wrap">
            <summary>最近已处理（{{ approvalsHistory.length }}）</summary>
            <div class="apr-hist">
              <div v-for="ap in approvalsHistory" :key="ap.id" class="apr-hist-row" :title="ap.inputSummary || ap.detail || ''">
                <span class="apr-decision" :class="'d-' + (ap.decision || ap.status)">{{ decisionLabel(ap) }}</span>
                <span class="apr-agent" :class="'ag-' + ap.agent">{{ agentLabel(ap.agent) }}</span>
                <span class="apr-hist-tool">{{ ap.tool || '权限请求' }}</span>
                <span class="apr-hist-sum">{{ ap.inputSummary || ap.detail || '—' }}</span>
                <span class="apr-hist-tm">{{ ap.decidedAt || ap.createdAt }}</span>
              </div>
            </div>
          </details>
        </template>
      </template>
    </section>
  </div>
</template>

<script setup lang="ts">
/**
 * 审批页（ItemsView）：只保留智能体权限审批。
 * 待办在独立「待办清单」页（/todos，笔记库 md 复选框）；工单体系已下线，由工作项替代。
 */
import { ref, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';

const API = window.electronAPI;
const router = useRouter();
const route = useRoute();

const approvalsEl = ref<HTMLElement | null>(null);
const approvalsOn = ref(false);
const approvalsLoading = ref(false);
const approvalsLoaded = ref(false);
const approvalsPending = ref<ApprovalRequest[]>([]);
const approvalsHistory = ref<ApprovalRequest[]>([]);
const decidingId = ref('');
let approvalsTimer: number | undefined;
let approvalsDebounce: number | undefined;
let offApprovalEvent: (() => void) | undefined;

function agentLabel(agent: string): string {
  switch (String(agent || '')) {
    case 'claude': return 'Claude Code';
    case 'dsh': return 'DSH';
    case 'opencode': return 'OpenCode';
    case 'pi': return 'pi';
    default: return agent || '智能体';
  }
}
function decisionLabel(ap: ApprovalRequest): string {
  if (ap.status === 'expired') return '已过期';
  if (ap.decision === 'allow_once') return '允许一次';
  if (ap.decision === 'allow_session') return '本会话放行';
  if (ap.decision === 'deny') return '已拒绝';
  return ap.status === 'pending' ? '待处理' : '已处理';
}
function scrollToApprovals() {
  approvalsEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function closeNoop() {}
async function loadApprovals(silent = false) {
  if (!silent) approvalsLoading.value = true;
  try {
    const [st, p, h] = await Promise.all([
      API.approver.status().catch(() => null),
      API.approver.pending().catch(() => []),
      API.approver.history(30).catch(() => []),
    ]);
    if (st) approvalsOn.value = !!(st.running || st.enabled);
    approvalsPending.value = Array.isArray(p) ? p : [];
    approvalsHistory.value = Array.isArray(h) ? h : [];
    approvalsLoaded.value = true;
  } finally {
    approvalsLoading.value = false;
  }
}
async function decideApproval(id: string, decision: 'allow_once' | 'allow_session' | 'deny') {
  decidingId.value = id;
  try {
    const r = await API.approver.decide(id, decision);
    if (!r || !r.ok) { alert((r && r.error) || '处理失败'); return; }
    approvalsPending.value = approvalsPending.value.filter((x) => x.id !== id);
    await loadApprovals(true);
  } catch (e: any) {
    alert(e?.message || '处理失败');
  } finally { decidingId.value = ''; }
}
function onApprovalEvent(e: any) {
  const t = String(e?.type || '');
  if (!t.startsWith('approval.') && !t.startsWith('dev.')) return;
  if (approvalsDebounce) window.clearTimeout(approvalsDebounce);
  approvalsDebounce = window.setTimeout(() => { approvalsDebounce = undefined; void loadApprovals(true); }, 300);
}

onMounted(() => {
  loadApprovals();
  offApprovalEvent = API.on('approver:event', onApprovalEvent);
  approvalsTimer = window.setInterval(() => { if (!document.hidden) void loadApprovals(true); }, 8000);
  const section = String(route.query.section || '');
  if (section === 'approvals') {
    window.setTimeout(() => approvalsEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 180);
  }
});
onUnmounted(() => {
  if (approvalsTimer) window.clearInterval(approvalsTimer);
  if (approvalsDebounce) window.clearTimeout(approvalsDebounce);
  offApprovalEvent?.();
});
</script>

<style scoped>
.items-page { padding-bottom: 40px; }
.apr-btn-badge {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 16px; height: 16px; padding: 0 4px; margin-left: 4px;
  border-radius: 999px; font-size: 10px; line-height: 16px;
  color: #fff; background: var(--danger, #dc2626);
}
.apr-head-right { display: inline-flex; align-items: center; gap: 8px; margin-left: auto; }
.apr-status { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; }
.apr-status.on { color: var(--success, #16a34a); }
.apr-status.off { color: var(--text-muted); }
.apr-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.approvals-panel { padding: 4px 0; }
.apr-guide { display: flex; gap: 12px; padding: 16px; }
.apr-guide-ic {
  width: 38px; height: 38px; border-radius: 10px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: var(--primary-soft); color: var(--primary);
}
.apr-guide-body b { display: block; font-size: 13px; margin-bottom: 4px; }
.apr-guide-body p { margin: 0; font-size: 12px; color: var(--text-secondary); line-height: 1.6; }
.apr-list { display: flex; flex-direction: column; gap: 8px; padding: 6px 10px 10px; }
.apr-card { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: var(--surface); }
.apr-card.pending { border-color: var(--warning, #d97706); }
.apr-card-head { display: flex; align-items: center; gap: 6px; font-size: 12px; }
.apr-agent { font-weight: 600; }
.apr-tool { color: var(--text-secondary); }
.apr-sp { flex: 1; }
.apr-tm { color: var(--text-muted); font-size: 11px; }
.apr-cwd { display: flex; align-items: center; gap: 4px; margin-top: 6px; font-size: 12px; color: var(--text-secondary); word-break: break-all; }
.apr-summary { margin-top: 6px; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
.apr-detail { margin-top: 6px; font-size: 12px; }
.apr-detail summary { cursor: pointer; color: var(--text-secondary); }
.apr-detail pre { margin: 6px 0 0; padding: 8px; border-radius: 8px; background: var(--surface-2); max-height: 240px; overflow: auto; font-size: 11px; white-space: pre-wrap; word-break: break-all; }
.apr-actions { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
.apr-none { display: flex; align-items: center; gap: 8px; padding: 16px; color: var(--text-secondary); font-size: 13px; }
.apr-history-wrap { padding: 4px 10px 10px; }
.apr-history-wrap summary { cursor: pointer; font-size: 12px; color: var(--text-secondary); padding: 6px 2px; }
.apr-hist { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; }
.apr-hist-row { display: flex; align-items: center; gap: 8px; font-size: 12px; padding: 4px 6px; border-radius: 6px; }
.apr-hist-row:hover { background: var(--surface-2); }
.apr-decision { flex-shrink: 0; padding: 1px 6px; border-radius: 6px; background: var(--surface-2); font-size: 11px; }
.apr-hist-tool { flex-shrink: 0; color: var(--text-secondary); }
.apr-hist-sum { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-muted); }
.apr-hist-tm { flex-shrink: 0; color: var(--text-muted); font-size: 11px; }
.empty-row { padding: 16px; color: var(--text-muted); font-size: 13px; }
</style>
