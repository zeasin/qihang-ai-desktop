<template>
  <div class="page items-page" @click="closeStatusMenu">
    <header class="page-head">
      <div>
        <h1 class="page-title">{{ SHOW_TICKETS ? '工单与审批' : '审批' }}</h1>
        <p class="page-sub" v-if="SHOW_TICKETS">工单独立成表，流转状态、处理人与提醒属性都在工单表单里设置；智能体权限审批也在这里处理。待办已移到「待办清单」（笔记库 Markdown 复选框），可一键转为工单。</p>
        <p class="page-sub" v-else>智能体权限审批都在这里处理：待审批请求与最近已处理。</p>
      </div>
      <div class="page-actions">
        <button v-if="SHOW_TICKETS" class="btn btn-sm btn-secondary" title="智能体权限审批：待审批请求与最近已处理" @click="scrollToApprovals">
          <AppIcon name="key" :size="13" />审批
          <span v-if="approvalsPending.length" class="apr-btn-badge">{{ approvalsPending.length }}</span>
        </button>
        <button v-if="SHOW_TICKETS" class="btn btn-sm btn-secondary" title="工单设置（类型/来源/状态枚举与自定义字段）" @click="showTicketSettings = true"><AppIcon name="settings" :size="13" />工单设置</button>
        <button v-if="SHOW_TICKETS" class="btn btn-sm btn-secondary" title="新建工单；类型选「需求」即为原始需求（可在工单里 AI 整理并拆成工单）" @click="openTicketCreate"><AppIcon name="clipboard-list" :size="13" />新建工单</button>
      </div>
    </header>

    <!-- ========== 工单（由「工作项」替代，桌面端入口已隐藏；SHOW_TICKETS 改回 true 可恢复） ========== -->
    <div v-if="SHOW_TICKETS" id="items-tickets" ref="ticketsEl" class="sec-label"><AppIcon name="clipboard-list" :size="13" />工单<em>{{ openTicketCount }} 件未关闭 · {{ ticketHistoryCount }} 件历史</em>
      <select v-model="ticketScope" class="tl-filter" title="按状态范围筛选工单">
        <option value="all">全部（含已完成）</option>
        <option value="open">只看未关闭</option>
        <option value="done">只看已完成/已关闭</option>
      </select>
      <select v-model="projectFilter" class="tl-filter" title="按项目筛选工单">
        <option value="">全部项目</option>
        <option v-for="p in projectOptions" :key="p" :value="p">{{ p }}</option>
        <option value="__none__">（未指定项目）</option>
      </select>
    </div>
    <div class="tl-grid" v-if="SHOW_TICKETS && visibleTickets.length">
        <!-- 工单卡 -->
        <div
          v-for="t in visibleTickets" :key="'ticket-' + t.id"
          class="item-card ticket-card"
          :class="{ overdue: isTicketOverdue(t) }"
          @click="openTicketEdit(t)"
        >
          <div class="item-head">
            <span class="ticket-dot" :class="statusTone(t.状态)"></span>
            <span class="item-title" :class="{ through: isClosed(t['状态']) }">{{ t.标题 || '(无标题)' }}</span>
            <button class="row-del" title="删除工单" @click.stop="removeTicket(t)"><AppIcon name="trash-2" :size="13" /></button>
          </div>
          <div class="item-badges">
            <button class="badge badge-btn" :class="'badge-' + statusTone(t.状态)" title="点击切换状态" @click.stop="openStatusMenu($event, t)">
              {{ t.状态 || '待处理' }}<AppIcon name="chevron-down" :size="10" />
            </button>
            <button class="advance-btn" :title="isClosed(t['状态']) ? '打回处理中' : '推进到 ' + nextStatusOf(t)" @click.stop="advanceStatus(t)">
              {{ advanceLabel(t) }}
            </button>
            <span class="kind-tag" v-if="t.类型">{{ t.类型 }}</span>
            <span class="kind-tag kind-tag-dim" v-if="t.来源">{{ t.来源 }}</span>
            <span class="kind-tag kind-tag-dim" v-if="t.项目"><AppIcon name="folder" :size="10" />{{ t.项目 }}</span>
            <span class="kind-tag kind-tag-dim" v-if="t.处理人"><AppIcon name="user" :size="10" />{{ t.处理人 }}</span>
          </div>
          <div class="item-desc" v-if="t.内容 || t.备注">{{ truncate(t.内容 || t.备注, 90) }}</div>
          <div class="item-foot">
            <span class="kind-tag kind-tag-dim">工单</span>
            <span class="todo-dt" :class="{ warm: isDueSoon(t) }">
              <AppIcon v-if="promiseOf(t)" name="clock" :size="11" />{{ promiseOf(t) ? fmtPromise(t) : '无承诺时间' }}
            </span>
            <span v-if="!isClosed(t['状态']) && reminderIsActive(reminderOf(t))" class="rem-badge" :title="'提醒：' + reminderSummaryText(reminderOf(t))">
              <AppIcon name="bell" :size="10" />{{ reminderSummaryText(reminderOf(t)) }}
            </span>
          </div>
        </div>
    </div>
    <div v-else-if="SHOW_TICKETS" class="empty-row">没有匹配的工单</div>

    <!-- ========== 审批（智能体敏感权限请求；并入工单与审批页，不单独占侧栏菜单） ========== -->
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

    <!-- 工单表单弹窗 -->
    <TicketFormModal
      v-if="SHOW_TICKETS"
      :show="showTicketModal"
      :editing-id="editingTicketId"
      :initial="editingTicketInitial"
      @close="showTicketModal = false"
    />

    <!-- 工单设置弹窗（类型/来源/状态枚举与自定义字段管理） -->
    <TicketSettingsModal :show="showTicketSettings" @close="showTicketSettings = false" />

    <!-- 状态快捷切换菜单 -->
    <div
      v-if="statusMenu.open"
      class="status-pop"
      :style="{ left: statusMenu.x + 'px', top: statusMenu.y + 'px' }"
      @click.stop
    >
      <div class="status-pop-head">切换状态</div>
      <button
        v-for="s in statusOptions"
        :key="s"
        class="status-pop-item"
        :class="{ current: s === (statusMenu.ticket && statusMenu.ticket['状态']) }"
        @click="pickStatus(s)"
      >
        <span class="ticket-dot" :class="statusTone(s)"></span>
        <span class="status-pop-label">{{ s }}</span>
        <AppIcon v-if="s === (statusMenu.ticket && statusMenu.ticket['状态'])" name="check" :size="12" />
      </button>
    </div>

    <!-- 流转确认弹窗（快捷切状态 → 选处理节点 + 填处理结果，确认后状态/处理人/结果一次落库） -->
    <div v-if="handlerPick.open" class="hp-mask" @click.self="closeHandlerPick">
      <div class="handler-pick">
        <div class="status-pop-head">流转确认 · {{ handlerPick.status }}</div>
        <p class="hp-hint">「{{ handlerPick.ticket?.标题 || '(无标题)' }}」→「{{ handlerPick.status }}」。选择流转到的处理节点：换了节点（或建单后首次指派）会触发通知到该节点的 webhook。</p>
        <div class="hp-opts" v-if="enabledHandlerNodes.length">
          <button
            v-for="h in enabledHandlerNodes" :key="h.id"
            class="hp-opt" :class="{ sel: handlerPick.picked === h.name }"
            :title="h.webhook_url ? '已配 webhook：指派即通知' : '未配 webhook：指派后不通知'"
            @click="handlerPick.picked = handlerPick.picked === h.name ? '' : h.name"
          ><AppIcon name="user" :size="12" />{{ h.name }}<em v-if="h.webhook_url">🔔</em></button>
        </div>
        <p class="hp-note" v-else>还没有启用中的用户：可直接手输名字（通知走全局兜底 webhook），或到「设置 → 移动端 → 用户管理」添加用户。</p>
        <input
          v-model="handlerPick.picked"
          class="hp-input" type="text"
          placeholder="点上面节点快选；留空则保持当前处理人…"
          @keyup.enter="confirmHandlerPick"
        >
        <input
          v-model="handlerPick.result"
          class="hp-input hp-result" type="text"
          placeholder="处理结果（可留空）：这一步做了什么、结论…"
          @keyup.enter="confirmHandlerPick"
        >
        <div class="hp-foot">
          <button class="btn btn-secondary btn-sm" @click="closeHandlerPick">取消</button>
          <button class="btn btn-primary btn-sm" @click="confirmHandlerPick">确认流转</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 工单与审批页（ItemsView）：工单（tickets 表）+ 审批二合一。
 * 待办已移到独立「待办清单」页（/todos，笔记库 md 复选框），本页不再展示待办。
 */
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { SHOW_TICKETS } from '@/composables/features';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import TicketFormModal from '@/components/TicketFormModal.vue';
import TicketSettingsModal from '@/components/TicketSettingsModal.vue';
import { useTickets, isClosed, promiseOf, promiseDateOf, todayStr, ticketReminderOf, reminderSummaryText, reminderIsActive, type TicketReminder } from '@/composables/useTickets';

const API = window.electronAPI;
const router = useRouter();
const route = useRoute();
const ticketsEl = ref<HTMLElement | null>(null);

// ========== 审批（并入工单与审批页；审批通道默认关闭时只给引导） ==========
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

// ========== 工单（数据在 useTickets 单例里） ==========
const { tickets, init: initTickets, reload: reloadTickets, remove: removeTicketById, setStatus, statusOptions, projectOptions, handlers, loadHandlers } = useTickets();
const today = todayStr();
function reminderOf(t: any): TicketReminder {
  return ticketReminderOf(t);
}


const showTicketModal = ref(false);
const showTicketSettings = ref(false);
const editingTicketId = ref<number | null>(null);
const editingTicketInitial = ref<Record<string, any> | null>(null);

const openTicketCount = computed(() => tickets.value.filter(t => ticketPoolPred(t)).length);
/** 历史工单（已完成/已关闭）：默认就在列表里，不再被「显示已完成」藏起来 */
const ticketHistoryCount = computed(() => tickets.value.filter(t => matchProject(t) && isClosed(t['状态'])).length);
/** 工单状态范围：默认全部（历史看得见）；可切只看未关闭 / 只看历史 */
const ticketScope = ref<'all' | 'open' | 'done'>('all');

// ========== 项目筛选（只作用于工单卡） ==========
/** '' = 全部项目；'__none__' = 未指定项目 */
const projectFilter = ref('');
function matchProject(t: any): boolean {
  if (projectFilter.value === '') return true;
  const p = String(t['项目'] || '').trim();
  return projectFilter.value === '__none__' ? !p : p === projectFilter.value;
}
/** 未关闭工单（含项目筛选，头部统计与时间线共用同一口径） */
function ticketPoolPred(t: any): boolean {
  return !isClosed(t['状态']) && matchProject(t);
}

function openTicketCreate(): void {
  editingTicketId.value = null;
  editingTicketInitial.value = null;
  showTicketModal.value = true;
}
function openTicketEdit(t: any): void {
  editingTicketId.value = t.id;
  editingTicketInitial.value = t;
  showTicketModal.value = true;
}
function removeTicket(t: any): void { void removeTicketById(t); }

// ========== 状态快捷切换 ==========
const statusMenu = ref<{ open: boolean; ticket: any; x: number; y: number }>({ open: false, ticket: null, x: 0, y: 0 });

/** 在徽章下方弹出状态菜单（贴边时改为向上弹） */
function openStatusMenu(e: MouseEvent, t: any): void {
  const el = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const h = statusOptions.value.length * 28 + 40;
  const below = el.bottom + 4;
  const flip = below + h > window.innerHeight - 8;
  statusMenu.value = {
    open: true,
    ticket: t,
    x: Math.max(8, Math.min(el.left, window.innerWidth - 190)),
    y: flip ? Math.max(8, el.top - h - 4) : below,
  };
}
function closeStatusMenu(): void {
  if (statusMenu.value.open) statusMenu.value = { ...statusMenu.value, open: false };
}
/** 选中状态 → 走统一保存通道（主进程记流水 + 触发终态联动）；处理人为空先弹必选 */
async function pickStatus(s: string): Promise<void> {
  const t = statusMenu.value.ticket;
  closeStatusMenu();
  if (t) await changeStatusWithHandler(t, s);
}

/**
 * 快捷推进：一键把工单推到流转链上的下一个状态。
 * 待处理 → 处理中 →（自定义流转态…）→ 已完成；终态按钮变成 ↩ 打回处理中。
 * 同样受「处理人必选」约束（见 changeStatusWithHandler）：为空时先弹选人再切。
 */
const NEXT_FALLBACK: Record<string, string> = { '待处理': '处理中', '处理中': '已完成' };
/** 快捷推进允许进入的终态：只放「已完成」（正向完结）；已发布走发布动作，已关闭人工关闭 */
const ADVANCE_TERMINAL = '已完成';
function nextStatusOf(t: any): string {
  const cur = String(t['状态'] || '待处理').trim();
  const list = statusOptions.value;               // 已按流转顺序排好
  const i = list.indexOf(cur);
  for (let j = i + 1; j < list.length; j++) {
    const s = list[j];
    if (s === ADVANCE_TERMINAL) return s;          // 正向完结允许一步推进
    if (!isClosed(s)) return s;                    // 顺序里第一个非终态
  }
  return NEXT_FALLBACK[cur] || '处理中';
}
function advanceLabel(t: any): string {
  const cur = String(t['状态'] || '待处理').trim();
  if (isClosed(cur)) return '↩ 重新打开';
  return `→ ${nextStatusOf(t)}`;
}
async function advanceStatus(t: any): Promise<void> {
  const cur = String(t['状态'] || '待处理').trim();
  const target = isClosed(cur) ? '处理中' : nextStatusOf(t);
  await changeStatusWithHandler(t, target);
}

// ========== 流转确认（快捷切状态：选处理节点 + 处理结果，确认后一次落库） ==========
const handlerPick = ref<{ open: boolean; ticket: any; status: string; picked: string; result: string }>({ open: false, ticket: null, status: '', picked: '', result: '' });
/** 启用中的用户（工单处理人快选项，来自统一用户表） */
const enabledHandlerNodes = computed(() => handlers.value.filter((h: any) => h && Number(h.enabled) === 1));

/**
 * 快捷切状态统一入口（下拉菜单 pickStatus / 一键推进 advanceStatus 都走这里）。
 * 每次状态变更都弹「流转确认」：选处理节点（默认带出当前处理人）+ 填处理结果，
 * 确认后状态+处理人+结果合并一次落库 → 钩子开关节点；若换了处理节点即触发
 * 指派通知到该节点的 webhook。
 */
async function changeStatusWithHandler(t: any, status: string): Promise<void> {
  if (!t || !status || String(t['状态'] || '') === status) return;
  handlerPick.value = { open: true, ticket: t, status, picked: String(t['处理人'] || '').trim(), result: '' };
}
function closeHandlerPick(): void {
  if (handlerPick.value.open) handlerPick.value = { open: false, ticket: null, status: '', picked: '', result: '' };
}
/** 确认流转：处理节点（可留空）+ 处理结果（可留空）+ 状态一次保存 */
async function confirmHandlerPick(): Promise<void> {
  const { ticket: t, status, picked, result } = handlerPick.value;
  if (!t) return;
  const name = picked.trim();
  const res = result.trim();
  closeHandlerPick();
  await setStatus(t, status, { handler: name || undefined, result: res || undefined });
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') { closeStatusMenu(); closeHandlerPick(); }
}

function isDueSoon(t: any): boolean {
  const v = promiseOf(t);
  if (!v || isClosed(t['状态'])) return false;
  const ts = Date.parse(v.replace(' ', 'T'));
  if (isNaN(ts)) return false;
  return ts - Date.now() <= 24 * 3600 * 1000;
}
function fmtPromise(t: any): string {
  return promiseOf(t).replace('T', ' ').slice(0, 16);
}
function statusTone(s?: string): string {
  const v = String(s || '').trim();
  if (v === '已完成') return 'green';       // 正向完结
  if (isClosed(v)) return 'gray';           // 已关闭 / 自定义终态
  if (v === '处理中') return 'blue';
  return 'amber';                            // 待处理 / 自定义流转态
}
function truncate(s: any, n: number): string {
  const v = String(s || '').replace(/\s+/g, ' ').trim();
  return v.length > n ? v.slice(0, n) + '…' : v;
}

// ========== 工单 平铺列表 ==========
/** 工单列表：默认含历史（完成后仍可回看），未关闭在前、历史在后；叠加项目/状态范围筛选 */
const visibleTickets = computed<any[]>(() => {
  const base = tickets.value.filter(t => matchProject(t));
  const byIdDesc = (a: any, b: any) => Number(b.id) - Number(a.id);
  const open = base.filter(t => !isClosed(t['状态']));
  const closed = base.filter(t => isClosed(t['状态'])).sort(byIdDesc);
  if (ticketScope.value === 'open') return open;
  if (ticketScope.value === 'done') return closed;
  return [...open, ...closed];
});

/** 工单卡逾期标记（承诺日早于今天且未关闭） */
function isTicketOverdue(t: any): boolean {
  const due = promiseDateOf(t);
  return !!due && due < today && !isClosed(t['状态']);
}

function scrollBySectionQuery() {
  const section = String(route.query.section || '');
  if (!section) return;
  const target = section === 'tickets' ? ticketsEl : section === 'approvals' ? approvalsEl : null;
  if (!target || (section === 'tickets' && !SHOW_TICKETS)) return;
  window.setTimeout(() => target.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 180);
}
watch(() => route.query.section, () => scrollBySectionQuery());

onMounted(() => {
  initTickets();
  loadHandlers();   // 处理人必选弹窗的快选项
  loadApprovals();  // 审批：待审批 + 最近已处理（并入工单与审批页）
  offApprovalEvent = API.on('approver:event', onApprovalEvent);
  approvalsTimer = window.setInterval(() => { if (!document.hidden) void loadApprovals(true); }, 8000);
  window.addEventListener('keydown', onKeydown);
  // 首页快速入口进入：定位到工单 / 审批分区
  scrollBySectionQuery();
  // 今天页快捷入口：直接打开新建工单
  if (SHOW_TICKETS && route.query.action === 'new-ticket') {
    window.setTimeout(() => openTicketCreate(), 120);
  }
});
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
  if (approvalsTimer) window.clearInterval(approvalsTimer);
  if (approvalsDebounce) window.clearTimeout(approvalsDebounce);
  offApprovalEvent?.();
});
</script>

<style scoped>
/* ========== 快速添加 ========== */
.quick-add {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  margin-bottom: 4px;
}
.quick-add > svg { color: var(--text-muted); flex-shrink: 0; }
.quick-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: none;
  font: inherit;
  font-size: 13px;
  color: var(--text-primary);
}
.quick-input::placeholder { color: var(--text-muted); }
.quick-date {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  padding: 5px 8px;
}
.quick-remind {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 12px; color: var(--text-secondary); cursor: pointer; white-space: nowrap;
}
.quick-remind.disabled { opacity: 0.45; cursor: not-allowed; }
.quick-remind input { width: 14px; height: 14px; margin: 0; accent-color: var(--primary); }
.item-title[role], .todo-card .item-title { cursor: pointer; }
.rem-badge {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 11px; line-height: 1.4; padding: 1px 7px; border-radius: 999px;
  color: var(--primary); background: var(--primary-soft); white-space: nowrap;
}
.item-foot .rem-badge { margin-left: auto; }
.row-edit {
  width: 24px; height: 24px; border: none; background: none; border-radius: 6px;
  color: var(--text-muted); cursor: pointer; display: flex; align-items: center;
  justify-content: center; flex-shrink: 0; opacity: 0; transition: opacity 0.15s;
}
.item-card:hover .row-edit { opacity: 1; }
.row-edit:hover { color: var(--primary); background: var(--primary-soft); }
.row-convert {
  flex-shrink: 0; height: 22px; padding: 0 8px; border: 1px dashed var(--border);
  background: none; border-radius: 6px; color: var(--text-muted); cursor: pointer;
  font: inherit; font-size: 11px; white-space: nowrap; opacity: 0; transition: opacity 0.15s, color 0.15s, border-color 0.15s;
}
.item-card:hover .row-convert { opacity: 1; }
.row-convert:hover { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }

/* ========== 统一时间线 ========== */
/* ========== 时间线卡片（与提醒卡同一套视觉语言） ========== */
.tl-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
  /* 卡片按自身内容高度自适应：待办卡信息少，不被同行工单卡拉出大片空洞 */
  align-items: start;
}
/* 工单标题行内的项目筛选（em 的 margin-left:auto 负责把右侧顶齐，这里只留间距） */
.tl-filter {
  margin-left: 12px;
  font: inherit;
  font-size: 11px;
  font-weight: 400;
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text-secondary);
  outline: none;
  cursor: pointer;
}
.tl-filter:focus { border-color: var(--primary); }
.sec-label .tl-filter + em { margin-left: 12px; }
.item-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  transition: box-shadow 0.2s, border-color 0.2s;
}
.item-card:hover { box-shadow: var(--shadow-md); border-color: var(--text-muted); }
.ticket-card { cursor: pointer; }
.item-card.overdue { background: var(--danger-soft); border-color: var(--danger); }
.item-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.item-title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.item-title.through { color: var(--text-muted); text-decoration: line-through; }
.item-card.done .item-title { color: var(--text-muted); text-decoration: line-through; }
.item-badges { display: flex; flex-wrap: wrap; gap: 5px; }
.item-desc {
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.item-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: auto;
  padding-top: 7px;
  border-top: 1px dashed var(--border);
}
.badge { flex-shrink: 0; padding: 1px 8px; border-radius: 10px; font-size: 11px; }
.badge-gray { background: var(--surface-2); color: var(--text-muted); }
.badge-blue { background: var(--primary-soft); color: var(--primary); }
.badge-amber { background: var(--warning-soft, #fef3c7); color: var(--warning); }
.badge-green { background: var(--success-soft, #dcfce7); color: var(--success, #16a34a); }
/* 状态徽章可点 → 快捷切换状态 */
.badge-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: 1px solid transparent;
  cursor: pointer;
  font-family: inherit;
  transition: box-shadow 0.15s, border-color 0.15s;
}
.badge-btn:hover { border-color: var(--text-muted); box-shadow: var(--shadow-sm, 0 1px 2px rgba(0,0,0,0.12)); }
/* 快捷推进按钮：一键推到下一个状态 */
.advance-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 8px;
  border-radius: 10px;
  font-size: 11px;
  font-family: inherit;
  border: 1px dashed var(--border);
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s, background 0.15s;
}
.advance-btn:hover { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.status-pop {
  position: fixed;
  z-index: 1200;
  min-width: 168px;
  padding: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
}
.status-pop-head {
  font-size: 11px;
  color: var(--text-muted);
  padding: 4px 8px 6px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 4px;
}
.status-pop-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  background: none;
  border-radius: var(--radius-sm);
  font: inherit;
  font-size: 12.5px;
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;
}
.status-pop-item:hover { background: var(--primary-soft); }
.status-pop-item.current { color: var(--primary); font-weight: 600; }
.status-pop-label { flex: 1; min-width: 0; }

/* ========== 处理人必选弹窗 ========== */
.hp-mask {
  position: fixed; inset: 0; z-index: 1300;
  background: rgba(15, 22, 18, 0.32);
  display: flex; align-items: center; justify-content: center;
}
.handler-pick {
  width: 340px; max-width: calc(100vw - 48px);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  padding: 12px 14px;
}
.hp-hint { font-size: 12px; color: var(--text-secondary); line-height: 1.6; margin: 8px 0; }
.hp-opts { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.hp-opt {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 4px 10px; font: inherit; font-size: 12px;
  border: 1px solid var(--border); border-radius: 999px;
  background: var(--surface); color: var(--text-primary); cursor: pointer;
}
.hp-opt:hover { border-color: var(--primary); color: var(--primary); }
.hp-opt.sel { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); font-weight: 600; }
.hp-opt em { font-style: normal; font-size: 11px; color: var(--text-muted); }
.hp-note { font-size: 12px; color: var(--text-muted); line-height: 1.6; margin: 4px 0 8px; }
.hp-input {
  width: 100%; padding: 6px 10px; font: inherit; font-size: 12.5px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--surface); color: var(--text-primary); outline: none;
}
.hp-input:focus { border-color: var(--primary); }
.hp-result { margin-top: 6px; }
.hp-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
.ticket-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.ticket-dot.gray { background: var(--text-muted); opacity: 0.5; }
.ticket-dot.blue { background: var(--primary); }
.ticket-dot.amber { background: var(--warning); }
.ticket-dot.green { background: var(--success, #16a34a); }
.todo-box {
  width: 15px;
  height: 15px;
  border: 1.5px solid var(--text-muted);
  border-radius: 5px;
  background: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  flex-shrink: 0;
  padding: 0;
}
.todo-box:hover { border-color: var(--primary); }
.todo-card.done .todo-box { background: var(--primary); border-color: var(--primary); }
.prio { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: var(--text-muted); opacity: 0.6; }
.prio.high { background: var(--danger); opacity: 1; }
.prio.mid { background: var(--warning); opacity: 1; }
.prio.low { background: var(--success); opacity: 1; }
.kind-tag {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  padding: 1px 7px;
  border-radius: 9px;
  background: var(--primary-soft);
  color: var(--primary);
}
.kind-tag-dim { background: var(--surface-2); color: var(--text-muted); }
.todo-dt {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.todo-dt.warm { color: var(--warning); font-weight: 600; }
.row-del {
  width: 24px;
  height: 24px;
  border: none;
  background: none;
  border-radius: 6px;
  color: var(--text-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 0.15s;
}
.item-card:hover .row-del, .reminder-card:hover .row-del { opacity: 1; }
.row-del:hover { color: var(--danger); background: var(--danger-soft); }
.empty-row {
  font-size: 12px;
  color: var(--text-muted);
  padding: 14px;
  margin-bottom: 14px;
  text-align: center;
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
}

/* ========== 提醒卡片 ========== */
.reminder-grid-wrap { min-height: 120px; }
.reminder-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 12px;
}
.reminder-card {
  padding: 14px;
  cursor: pointer;
  transition: box-shadow 0.2s, border-color 0.2s;
}
.reminder-card:hover { box-shadow: var(--shadow-md); border-color: var(--text-muted); }
.reminder-card.disabled { opacity: 0.55; }
.reminder-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.reminder-name { font-size: 13.5px; font-weight: 600; color: var(--text-primary); }
.reminder-toggle {
  width: 36px;
  height: 20px;
  border-radius: 11px;
  background: var(--border);
  cursor: pointer;
  position: relative;
  transition: all 0.2s;
  flex-shrink: 0;
}
.reminder-toggle.on { background: var(--primary); }
.reminder-toggle::after {
  content: '';
  position: absolute;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--surface);
  top: 2px;
  left: 2px;
  transition: all 0.2s;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.15);
}
.reminder-toggle.on::after { left: 18px; }
.reminder-message {
  font-size: 12.5px;
  color: var(--text-secondary);
  margin-bottom: 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.reminder-schedule {
  font-size: 12px;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 10px;
}
.reminder-preview { font-size: 12px; color: var(--text-secondary); line-height: 1.6; margin: -8px 0 0; }
.reminder-notify { margin-bottom: 4px; }
.reminder-check { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text-secondary); cursor: pointer; }
.reminder-check-note { display: block; margin: 6px 0 0 23px; font-size: 12px; line-height: 1.6; color: var(--warning); }
.reminder-feishu { margin-left: auto; margin-right: 4px; }
.reminder-ops { display: flex; align-items: center; justify-content: space-between; }
.test-btn { padding: 4px 10px; font-size: 12px; }
.empty-panel {
  padding: 36px 20px;
  text-align: center;
  color: var(--text-muted);
}
.empty-panel svg { color: var(--text-muted); opacity: 0.6; }
.empty-panel p { font-size: 13px; margin-top: 10px; }

/* ========== 模态框 ========== */
.modal-overlay {
  position: fixed;
  top: 0; left: 0; right: 0; bottom: 0;
  background: rgba(0,0,0,0.5);
  display: flex;
  justify-content: center;
  align-items: center;
  z-index: 1000;
}
.modal-box {
  background: var(--surface);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  max-width: 90%;
  max-height: 90vh;
  overflow-y: auto;
  width: 520px;
}
.modal-header {
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.modal-header h3 { font-size: 16px; font-weight: 600; }
.modal-body { padding: 20px; }
.modal-footer {
  padding: 16px 20px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.del-tip { color: var(--text-secondary); font-size: 13px; }
.form-group { margin-bottom: 16px; }
.form-group label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: 6px;
}
.form-row { display: flex; gap: 12px; }
.form-row .form-group { flex: 1; }
textarea.form-control { resize: vertical; min-height: 80px; }
select.form-control { cursor: pointer; }
.icon-btn { background: none; border: none; color: var(--text-secondary); cursor: pointer; padding: 4px; }

/* ========== 审批区（并入工单与审批页） ========== */
.apr-btn-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  margin-left: 3px;
  border-radius: 999px;
  background: var(--warning-soft);
  color: var(--warning);
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
}
.apr-head-right { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.apr-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--text-muted);
  background: var(--surface);
}
.apr-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); }
.apr-status.on { color: #15803d; border-color: rgba(22, 163, 74, 0.3); background: rgba(22, 163, 74, 0.08); }
.apr-status.on .apr-dot { background: #16a34a; box-shadow: 0 0 0 2px rgba(22, 163, 74, 0.2); }
.approvals-panel { padding: 14px 16px; }
.apr-guide { display: flex; align-items: center; gap: 12px; }
.apr-guide-ic {
  width: 38px; height: 38px; border-radius: 10px; background: var(--primary-soft); color: var(--primary);
  display: flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.apr-guide-body { flex: 1; min-width: 0; }
.apr-guide-body b { display: block; font-size: 13px; color: var(--text-primary); margin-bottom: 3px; }
.apr-guide-body p { margin: 0; font-size: 12px; line-height: 1.65; color: var(--text-secondary); }
.apr-none { display: flex; align-items: center; gap: 7px; padding: 6px 0 2px; font-size: 12.5px; color: var(--text-muted); }
.apr-none svg { color: #16a34a; flex-shrink: 0; }
.apr-list { display: flex; flex-direction: column; gap: 9px; }
.apr-card {
  border: 1px solid var(--border); border-radius: 11px; padding: 11px 12px;
  display: flex; flex-direction: column; gap: 7px; background: var(--surface);
}
.apr-card.pending {
  border-color: color-mix(in srgb, var(--warning) 35%, var(--border));
  background: color-mix(in srgb, var(--warning-soft) 40%, var(--surface));
}
.apr-card-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
.apr-agent {
  font-size: 10.5px; font-weight: 600; padding: 2px 6px; border-radius: 6px;
  background: var(--hover); color: var(--text-secondary); white-space: nowrap; flex-shrink: 0;
}
.apr-agent.ag-claude { background: rgba(217, 119, 6, 0.14); color: #b45309; }
.apr-agent.ag-dsh { background: rgba(37, 99, 235, 0.12); color: #2563eb; }
.apr-agent.ag-opencode { background: rgba(5, 150, 105, 0.13); color: #047857; }
.apr-agent.ag-pi { background: rgba(124, 58, 237, 0.12); color: #6d28d9; }
.apr-tool { font-size: 13px; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.apr-sp { flex: 1; }
.apr-tm { font-size: 11px; color: var(--text-muted); font-family: var(--font-mono); flex-shrink: 0; }
.apr-cwd { display: flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--text-muted); word-break: break-all; }
.apr-cwd svg { flex-shrink: 0; }
.apr-summary { font-size: 12.5px; color: var(--text-primary); line-height: 1.55; word-break: break-word; }
.apr-detail summary { cursor: pointer; font-size: 11.5px; color: var(--text-secondary); }
.apr-detail pre {
  margin: 6px 0 0; padding: 8px 10px; border-radius: 8px; background: var(--bg-main);
  border: 1px solid var(--border); font-size: 11.5px; line-height: 1.55;
  white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow: auto; color: var(--text-secondary);
}
.apr-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.apr-history-wrap { margin-top: 12px; border-top: 1px dashed var(--border); padding-top: 9px; }
.apr-history-wrap summary { cursor: pointer; font-size: 12px; font-weight: 600; color: var(--text-secondary); }
.apr-hist { margin-top: 6px; display: flex; flex-direction: column; }
.apr-hist-row { display: flex; align-items: center; gap: 7px; padding: 6px 0; border-bottom: 1px solid var(--border); font-size: 11.5px; min-width: 0; }
.apr-hist-row:last-child { border-bottom: 0; }
.apr-decision { font-size: 10px; font-weight: 600; padding: 2px 6px; border-radius: 6px; white-space: nowrap; flex-shrink: 0; }
.apr-decision.d-allow_once { background: rgba(22, 163, 74, 0.12); color: #15803d; }
.apr-decision.d-allow_session { background: rgba(37, 99, 235, 0.12); color: #2563eb; }
.apr-decision.d-deny { background: rgba(220, 38, 38, 0.1); color: #b91c1c; }
.apr-decision.d-expired { background: var(--hover); color: var(--text-muted); }
.apr-hist-tool { font-weight: 500; color: var(--text-primary); white-space: nowrap; flex-shrink: 0; }
.apr-hist-sum { flex: 1; min-width: 0; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.apr-hist-tm { font-size: 10.5px; color: var(--text-muted); font-family: var(--font-mono); flex-shrink: 0; }
</style>
