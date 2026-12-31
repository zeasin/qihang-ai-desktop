<template>
  <div class="page items-page" @click="closeNoop">
    <header class="page-head">
      <div>
        <h1 class="page-title">审批</h1>
        <p class="page-sub">智能体要执行敏感操作（跑命令、改文件等）前，会停下来等你确认；你选择「允许」或「拒绝」后它才会继续。</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" :disabled="approvalsLoading" :title="'刷新待审批与最近处理记录'" @click="loadApprovals()">
          <AppIcon name="refresh-cw" :size="13" />刷新
        </button>
        <button class="btn btn-sm btn-secondary" title="到设置里开关审批通道、管理各智能体接入" @click="router.push('/config')">
          <AppIcon name="settings" :size="13" />审批设置
        </button>
      </div>
    </header>

    <!-- ========== 审批通道状态 ========== -->
    <section ref="approvalsEl" id="items-approvals" class="panel apr-status-bar">
      <div class="apr-status-line">
        <span class="apr-status" :class="approvalsOn ? 'on' : 'off'">
          <i class="apr-dot"></i>{{ channelLabel }}
        </span>
        <span v-if="approvalsOn && statusPort" class="apr-status-meta">端口 {{ statusPort }}</span>
        <span v-if="approvalsOn && failedGates.length" class="apr-status-err" :title="failedGates.join('；')">{{ failedGates.join('；') }}</span>
        <span v-if="approvalsStatus?.lastError" class="apr-status-err" :title="approvalsStatus.lastError">通道错误：{{ approvalsStatus.lastError }}</span>
        <span class="apr-sp"></span>
        <span class="apr-status-meta">待你确认 <b :class="{ hot: approvalsPending.length > 0 }">{{ approvalsPending.length }}</b></span>
      </div>

      <!-- 已接入的智能体：谁会把权限请求送到这里 -->
      <div v-if="approvalsOn" class="apr-agents">
        <span class="apr-agents-label">接入的智能体</span>
        <span
          v-for="a in agentChips"
          :key="a.key"
          class="apr-agent-chip"
          :class="{ on: a.on, warn: a.warn }"
          :title="a.tip"
        >
          <i class="apr-dot"></i>{{ a.label }}<em v-if="a.note">{{ a.note }}</em>
        </span>
        <span class="apr-agents-hint">外部终端 / 编辑器里跑的会话按上面的开关接入；工作区里的开发对话始终送这里</span>
      </div>
    </section>

    <!-- ========== 审批通道未开启：引导 ========== -->
    <section v-if="!approvalsOn && !approvalsLoading" class="panel apr-guide-panel">
      <div class="apr-guide">
        <div class="apr-guide-ic"><AppIcon name="key" :size="20" /></div>
        <div class="apr-guide-body">
          <b>审批通道未开启，现在不会收到新的审批请求</b>
          <p>到「审批设置 → 智能体审批与雷达通知」勾选「启用审批通道」即可。开启后，Claude Code / DSH / pi / OpenCode 的敏感操作请求会实时出现在这里（也可同时推送到飞书审批卡）；工作区里由 Claude Code 执行的开发对话也在这里等你批准。</p>
        </div>
        <button class="btn btn-primary btn-sm" @click="router.push('/config')">去设置开启</button>
      </div>
    </section>

    <template v-else>
      <div v-if="approvalsLoading && !approvalsLoaded" class="empty-row">加载中…</div>
      <template v-else>
        <!-- ========== 待你确认 ========== -->
        <div class="apr-sec-head">
          <h2>待你确认</h2>
          <span v-if="approvalsPending.length" class="apr-count hot">{{ approvalsPending.length }}</span>
          <span class="apr-sec-hint">有请求时这里会实时出现，同时右下角弹出通知</span>
        </div>

        <section v-if="approvalsPending.length" class="panel apr-pending-panel">
          <div class="apr-list">
            <div v-for="ap in approvalsPending" :key="ap.id" class="apr-card pending">
              <div class="apr-card-head">
                <span class="apr-agent" :class="'ag-' + ap.agent">{{ agentLabel(ap.agent) }}</span>
                <span class="apr-tool">{{ ap.tool || '权限请求' }}</span>
                <span class="apr-sp"></span>
                <span class="apr-tm" :title="ap.createdAt">{{ fmtIso(ap.createdAt) }}</span>
              </div>
              <div class="apr-cwd" :title="ap.cwd"><AppIcon name="folder" :size="12" />{{ ap.cwd || '未知目录' }}</div>
              <div v-if="ap.inputSummary" class="apr-summary">{{ ap.inputSummary }}</div>
              <details v-if="ap.detail" class="apr-detail">
                <summary>查看完整内容（命令 / 文件 / diff）</summary>
                <pre>{{ ap.detail }}</pre>
              </details>
              <div class="apr-actions">
                <button class="btn btn-primary btn-sm" :disabled="decidingId === ap.id" title="只放行这一次，下次同类操作还会再问" @click="decideApproval(ap.id, 'allow_once')">允许一次</button>
                <button class="btn btn-secondary btn-sm" :disabled="decidingId === ap.id" title="当前这个会话里，同样的操作不再询问" @click="decideApproval(ap.id, 'allow_session')">本会话放行</button>
                <button class="btn btn-danger btn-sm" :disabled="decidingId === ap.id" title="阻止这次操作，智能体会收到拒绝" @click="decideApproval(ap.id, 'deny')">拒绝</button>
                <span class="apr-actions-hint">允许一次 = 只放行这一步；本会话放行 = 本次对话里同类操作不再询问；拒绝 = 这一步不执行</span>
              </div>
            </div>
          </div>
        </section>
        <section v-else class="panel apr-empty-panel">
          <div class="apr-empty">
            <div class="apr-empty-ic"><AppIcon name="circle-check" :size="18" /></div>
            <div class="apr-empty-body">
              <b>现在没有需要你确认的操作</b>
              <p>当智能体（{{ agentNames }}）准备执行敏感操作时，会实时出现在这里等你允许或拒绝。下面是你最近处理过的记录。</p>
            </div>
          </div>
        </section>

        <!-- ========== 最近已处理 ========== -->
        <div class="apr-sec-head">
          <h2>最近已处理</h2>
          <span v-if="approvalsHistory.length" class="apr-count">{{ approvalsHistory.length }}</span>
          <span class="apr-sec-hint">桌面端、飞书审批卡、手机端处理过的都在这里留痕</span>
        </div>
        <section class="panel apr-history-panel">
          <div v-if="!approvalsHistory.length" class="empty-row">还没有处理记录</div>
          <template v-else>
            <div class="apr-hist apr-hist-grid">
              <div class="apr-hist-row apr-hist-head">
                <span class="apr-h-c-time">时间</span>
                <span class="apr-h-c-res">结果</span>
                <span class="apr-h-c-agent">智能体</span>
                <span class="apr-h-c-tool">操作</span>
                <span class="apr-h-c-sum">内容</span>
                <span class="apr-h-c-by">处理方</span>
              </div>
              <div v-for="ap in shownHistory" :key="ap.id" class="apr-hist-row" :title="ap.inputSummary || ap.detail || ''">
                <span class="apr-h-c-time apr-hist-tm" :title="ap.decidedAt || ap.createdAt">{{ fmtIso(ap.decidedAt || ap.createdAt) }}</span>
                <span class="apr-h-c-res"><span class="apr-decision" :class="'d-' + (ap.status === 'expired' ? 'expired' : (ap.decision || 'none'))">{{ decisionLabel(ap) }}</span></span>
                <span class="apr-h-c-agent"><span class="apr-agent" :class="'ag-' + ap.agent">{{ agentLabel(ap.agent) }}</span></span>
                <span class="apr-h-c-tool apr-hist-tool">{{ ap.tool || '权限请求' }}</span>
                <span class="apr-h-c-sum apr-hist-sum">{{ ap.inputSummary || ap.detail || '—' }}</span>
                <span class="apr-h-c-by apr-hist-by">{{ byLabel(ap) }}</span>
              </div>
            </div>
            <div v-if="approvalsHistory.length > HIST_PREVIEW" class="apr-hist-more">
              <button class="btn btn-secondary btn-xs" @click="histExpanded = !histExpanded">
                {{ histExpanded ? '收起，只看最近 ' + HIST_PREVIEW + ' 条' : '展开全部 ' + approvalsHistory.length + ' 条' }}
              </button>
            </div>
          </template>
        </section>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * 审批页（ItemsView）：只保留智能体权限审批。
 * 页面分三块：审批通道状态（是否运行 + 接入了哪些智能体）、待你确认、最近已处理。
 * 待办在独立「待办清单」页（/todos，笔记库 md 复选框）；工单体系已下线，由工作项替代。
 */
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import { fmtTime } from '@/utils/workspace';

const API = window.electronAPI;
const router = useRouter();
const route = useRoute();

const HIST_PREVIEW = 8;

const approvalsEl = ref<HTMLElement | null>(null);
const approvalsStatus = ref<any>(null);
const approvalsLoading = ref(false);
const approvalsLoaded = ref(false);
const approvalsPending = ref<ApprovalRequest[]>([]);
const approvalsHistory = ref<ApprovalRequest[]>([]);
const decidingId = ref('');
const histExpanded = ref(false);
let approvalsTimer: number | undefined;
let approvalsDebounce: number | undefined;
let offApprovalEvent: (() => void) | undefined;

const approvalsOn = computed(() => {
  const st = approvalsStatus.value;
  return !!(st && (st.running || st.enabled));
});
const statusPort = computed(() => Number(approvalsStatus.value?.port) || 0);
const channelLabel = computed(() => {
  if (approvalsLoading.value && !approvalsLoaded.value) return '读取中…';
  const st = approvalsStatus.value;
  if (!st) return '审批通道未开启';
  if (st.running) return '审批通道运行中';
  if (st.enabled) return '审批通道已开启，但未运行';
  return '审批通道未开启';
});

/** 已开启但 hook / 插件没部署成功的智能体（需要去设置里重新部署） */
const failedGates = computed<string[]>(() => {
  const st = approvalsStatus.value;
  if (!st || !st.running) return [];
  const out: string[] = [];
  const ext = st.externalAgents || {};
  if (ext.claude && st.claudeGate && st.claudeGate.action === 'failed') out.push('Claude Code hooks 部署失败');
  if (ext.opencode && st.opencodeGate && st.opencodeGate.action === 'failed') out.push('OpenCode 插件部署失败');
  if (ext.pi && st.piGate && st.piGate.action === 'failed') out.push('pi 扩展部署失败');
  return out;
});

/** 接入的智能体：开关来自设置；备注是 hook / 插件部署状态（DSH 插件由 DSH 自带，无部署状态） */
const agentChips = computed(() => {
  const st = approvalsStatus.value || {};
  const ext = st.externalAgents || {};
  const gateNote = (on: boolean, g: any): string => {
    if (!on) return '';
    if (!g) return '';
    if (g.installed) return '已接入';
    if (g.action === 'failed') return '部署失败';
    if (g.action === 'removed') return '已移除';
    return '未检测';
  };
  const chips = [
    { key: 'claude', label: 'Claude Code', on: ext.claude !== false, note: gateNote(ext.claude !== false, st.claudeGate), tip: 'Claude Code 终端 / Claude Code app 里的权限请求（通过 hooks 接入）' },
    { key: 'dsh', label: 'DSH', on: ext.dsh !== false, note: ext.dsh !== false ? '已接入' : '', tip: 'DSH 里自带的 dsh-approver 插件发来的审批请求' },
    { key: 'pi', label: 'pi 终端', on: ext.pi !== false, note: gateNote(ext.pi !== false, st.piGate), tip: 'pi CLI 终端里的会话（扩展随审批通道自动部署）' },
    { key: 'opencode', label: 'OpenCode', on: ext.opencode !== false, note: gateNote(ext.opencode !== false, st.opencodeGate), tip: 'OpenCode CLI / 桌面端里判为 ask 的操作（插件随审批通道自动部署）' },
  ];
  return chips.map((c) => ({
    ...c,
    warn: c.on && /失败|未检测|已移除/.test(c.note) && c.key !== 'dsh',
    note: c.on ? (c.note === '已接入' ? '' : c.note) : '未接入',
  }));
});

const agentNames = computed(() => {
  const on = agentChips.value.filter((c) => c.on).map((c) => c.label);
  return on.length ? on.join(' / ') : 'Claude Code / DSH / pi / OpenCode';
});

const shownHistory = computed(() =>
  histExpanded.value ? approvalsHistory.value : approvalsHistory.value.slice(0, HIST_PREVIEW),
);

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
/** 谁做的决定：桌面端 / 飞书 / 手机 / 超时 / 会话结束 等（decidedBy 原始值兜底显示） */
function byLabel(ap: ApprovalRequest): string {
  const by = String(ap.decidedBy || '').trim();
  if (!by) return '—';
  if (by === 'desktop:local' || by.startsWith('desktop:')) return '桌面端';
  if (by.startsWith('feishu:')) return '飞书';
  if (by.startsWith('mobile:')) return '手机';
  if (by === 'ttl-expired' || by === 'auto-timeout') return '超时过期';
  if (by === 'session-closed') return '会话已结束';
  if (by === 'session-allowlist') return '自动放行';
  if (by === 'terminal-answered') return '终端已处理';
  if (by === 'restart') return '应用重启';
  return by;
}
/** ISO 时间串 → 今天 HH:mm / MM-DD HH:mm（解析失败原样返回） */
function fmtIso(s?: string): string {
  const str = String(s || '').trim();
  if (!str) return '';
  const t = Date.parse(str);
  return Number.isFinite(t) ? fmtTime(t) : str;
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
    if (st) approvalsStatus.value = st;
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
.btn-xs { padding: 4px 10px; font-size: 12px; }
.apr-sp { flex: 1; }

/* ===== 通道状态卡 ===== */
.apr-status-bar { padding: 12px 14px; }
.apr-status-line { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 13px; }
.apr-status { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13px; }
.apr-status.on { color: var(--success); }
.apr-status.off { color: var(--text-muted); }
.apr-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
.apr-status-meta { color: var(--text-secondary); font-size: 12px; }
.apr-status-meta b { color: var(--text-primary); font-weight: 600; }
.apr-status-meta b.hot { color: var(--warning); }
.apr-status-err { color: var(--danger); font-size: 12px; max-width: 360px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.apr-agents { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 10px; padding-top: 10px; border-top: 1px dashed var(--border); }
.apr-agents-label { font-size: 12px; color: var(--text-muted); margin-right: 2px; }
.apr-agent-chip {
  display: inline-flex; align-items: center; gap: 4px; font-size: 11px; line-height: 1;
  padding: 4px 8px; border-radius: 999px; border: 1px solid var(--border);
  color: var(--text-muted); background: var(--surface-2);
}
.apr-agent-chip.on { color: var(--success); border-color: color-mix(in srgb, var(--success) 35%, var(--border)); background: var(--success-soft); }
.apr-agent-chip.warn { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 35%, var(--border)); background: var(--warning-soft); }
.apr-agent-chip em { font-style: normal; opacity: 0.85; }
.apr-agents-hint { font-size: 11px; color: var(--text-muted); margin-left: auto; }

/* ===== 未开启引导 ===== */
.apr-guide-panel { margin-top: 12px; }
.apr-guide { display: flex; gap: 12px; padding: 16px; align-items: flex-start; }
.apr-guide-ic {
  width: 38px; height: 38px; border-radius: 10px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: var(--primary-soft); color: var(--primary);
}
.apr-guide-body { flex: 1; min-width: 0; }
.apr-guide-body b { display: block; font-size: 13px; margin-bottom: 4px; }
.apr-guide-body p { margin: 0; font-size: 12px; color: var(--text-secondary); line-height: 1.6; }

/* ===== 分区标题 ===== */
.apr-sec-head { display: flex; align-items: center; gap: 6px; margin: 18px 0 8px; }
.apr-sec-head h2 { font-size: 13px; font-weight: 600; color: var(--text-primary); }
.apr-count {
  font-size: 11px; line-height: 1; padding: 3px 7px; border-radius: 999px;
  background: var(--hover); color: var(--text-secondary);
}
.apr-count.hot { background: var(--warning-soft); color: var(--warning); }
.apr-sec-hint { font-size: 11px; color: var(--text-muted); margin-left: 2px; }

/* ===== 待你确认 ===== */
.apr-list { display: flex; flex-direction: column; gap: 8px; padding: 10px; }
.apr-card { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: var(--surface); }
.apr-card.pending { border-color: color-mix(in srgb, var(--warning) 45%, var(--border)); }
.apr-card-head { display: flex; align-items: center; gap: 6px; font-size: 12px; }
.apr-agent { font-weight: 600; }
.apr-agent.ag-claude { color: var(--warning); }
.apr-agent.ag-dsh { color: #6d28d9; }
.apr-agent.ag-opencode { color: var(--primary); }
.apr-tool { color: var(--text-secondary); font-family: var(--font-mono); font-size: 11.5px; }
.apr-tm { color: var(--text-muted); font-size: 11px; }
.apr-cwd { display: flex; align-items: center; gap: 4px; margin-top: 6px; font-size: 12px; color: var(--text-secondary); word-break: break-all; }
.apr-summary { margin-top: 6px; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
.apr-detail { margin-top: 6px; font-size: 12px; }
.apr-detail summary { cursor: pointer; color: var(--text-secondary); }
.apr-detail pre { margin: 6px 0 0; padding: 8px; border-radius: 8px; background: var(--surface-2); max-height: 240px; overflow: auto; font-size: 11px; white-space: pre-wrap; word-break: break-all; }
.apr-actions { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; align-items: center; }
.apr-actions-hint { font-size: 11px; color: var(--text-muted); }

/* ===== 空态 ===== */
.apr-empty-panel { padding: 16px; }
.apr-empty { display: flex; align-items: flex-start; gap: 10px; }
.apr-empty-ic {
  width: 32px; height: 32px; border-radius: 9px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  background: var(--success-soft); color: var(--success);
}
.apr-empty-body b { display: block; font-size: 13px; margin-bottom: 3px; }
.apr-empty-body p { margin: 0; font-size: 12px; color: var(--text-secondary); line-height: 1.6; }

/* ===== 最近已处理 ===== */
.apr-history-panel { padding: 6px 10px 10px; }
.apr-hist { display: flex; flex-direction: column; gap: 2px; }
.apr-hist-row {
  display: grid; align-items: center; gap: 8px; font-size: 12px;
  grid-template-columns: 88px 84px 84px minmax(64px, 0.6fr) minmax(120px, 2fr) 64px;
  padding: 6px 6px; border-radius: 6px;
}
.apr-hist-row:not(.apr-hist-head):hover { background: var(--surface-2); }
.apr-hist-head { font-size: 11px; color: var(--text-muted); border-bottom: 1px solid var(--border); border-radius: 0; padding-bottom: 6px; margin-bottom: 2px; }
.apr-hist-tm { color: var(--text-muted); font-size: 11px; white-space: nowrap; }
.apr-hist-tool { color: var(--text-secondary); font-family: var(--font-mono); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.apr-hist-sum { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-secondary); }
.apr-hist-by { color: var(--text-muted); font-size: 11px; white-space: nowrap; }
.apr-h-c-res, .apr-h-c-agent { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.apr-decision {
  display: inline-block; flex-shrink: 0; padding: 1px 6px; border-radius: 6px;
  background: var(--hover); color: var(--text-secondary); font-size: 11px;
}
.apr-decision.d-allow_once { background: var(--primary-soft); color: var(--primary); }
.apr-decision.d-allow_session { background: var(--success-soft); color: var(--success); }
.apr-decision.d-deny { background: var(--danger-soft); color: var(--danger); }
.apr-decision.d-expired { background: var(--hover); color: var(--text-muted); }
.apr-hist-more { display: flex; justify-content: center; padding: 8px 0 2px; }
.empty-row { padding: 16px; color: var(--text-muted); font-size: 13px; }
</style>
