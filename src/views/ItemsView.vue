<template>
  <div class="page items-page" @click="closeStatusMenu">
    <header class="page-head">
      <div>
        <h1 class="page-title">事项</h1>
        <p class="page-sub">待办与工单同表存储、分开显示：要动手的是待办，要跟进的是工单，到点的都会提醒你；智能体的权限审批也在这里处理。</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" title="独立待办页：本地待办 + 笔记库提炼的待办 / 循环待办" @click="router.push('/todos')"><AppIcon name="check-square" :size="13" />待办清单</button>
        <button class="btn btn-sm btn-secondary" @click="showDone = !showDone">{{ showDone ? '隐藏已完成' : '显示已完成' }}</button>
        <button class="btn btn-sm btn-secondary" title="智能体权限审批：待审批请求与最近已处理" @click="scrollToApprovals">
          <AppIcon name="key" :size="13" />审批
          <span v-if="approvalsPending.length" class="apr-btn-badge">{{ approvalsPending.length }}</span>
        </button>
        <button class="btn btn-sm btn-secondary" title="工单设置（类型/来源/状态枚举与自定义字段）" @click="showTicketSettings = true"><AppIcon name="settings" :size="13" />工单设置</button>
        <button class="btn btn-sm btn-secondary" title="新建工单；类型选「需求」即为原始需求（可在工单里 AI 整理并拆成工单）" @click="openTicketCreate"><AppIcon name="clipboard-list" :size="13" />新建工单</button>
        <button class="btn btn-primary btn-sm" @click="createReminder()"><AppIcon name="bell" :size="13" />新建提醒</button>
      </div>
    </header>

    <!-- ========== 快速添加待办 ========== -->
    <div class="quick-add panel">
      <AppIcon name="plus" :size="14" />
      <input
        v-model="newTodoTitle"
        class="quick-input"
        type="text"
        placeholder="添加待办，回车确认（会同步写入笔记）"
        @keyup.enter="addTodo"
      >
      <input v-model="newTodoDate" class="quick-date" type="date" title="截止日期（可选）">
      <button class="btn btn-primary btn-sm" :disabled="!newTodoTitle.trim()" @click="addTodo">添加</button>
    </div>

    <!-- ========== 待办 ========== -->
    <div class="sec-label"><AppIcon name="check-square" :size="13" />待办<em>{{ visibleTodos.length }} 项</em></div>
    <div class="tl-grid" v-if="visibleTodos.length">
        <!-- 待办卡 -->
        <div
          v-for="t in visibleTodos" :key="'todo-' + t.id"
          class="item-card todo-card"
          :class="{ done: t.status === 'done', overdue: isTodoOverdue(t) }"
        >
          <div class="item-head">
            <button class="todo-box" :title="t.status === 'done' ? '标记为未完成' : '标记完成'" @click="toggleTodo(t)">
              <AppIcon v-if="t.status === 'done'" name="check" :size="11" />
            </button>
            <span class="prio" :class="t.priority"></span>
            <span class="item-title">{{ t.title }}</span>
            <button class="row-del" title="删除待办" @click="removeTodo(t)"><AppIcon name="trash-2" :size="13" /></button>
          </div>
          <div class="item-foot">
            <span class="kind-tag">待办</span>
            <span class="todo-dt" :class="{ warm: isTodoOverdue(t) }">
              <AppIcon v-if="todoDue(t)" name="calendar" :size="11" />{{ todoDue(t) || '无截止日期' }}
            </span>
          </div>
        </div>
    </div>
    <div v-else class="empty-row">没有待办，用上方输入框添加</div>

    <!-- ========== 工单 ========== -->
    <div id="items-tickets" ref="ticketsEl" class="sec-label"><AppIcon name="clipboard-list" :size="13" />工单<em>{{ openTicketCount }} 件未关闭 · {{ ticketHistoryCount }} 件历史</em>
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
    <div class="tl-grid" v-if="visibleTickets.length">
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
            <button
              v-if="linkedCount(t.id)"
              class="kind-tag kind-tag-dim link-btn"
              title="查看关联待办"
              @click.stop="toggleExpand(t.id)"
            ><AppIcon name="link" :size="10" />{{ linkedCount(t.id) }}</button>
          </div>
          <!-- 关联待办（点 🔗 展开） -->
          <div class="card-todos" v-if="linkedCount(t.id) && expandedTodos.has(t.id)">
            <div class="card-todo" v-for="td in linkedTodos" :key="'ct-' + td.id">
              <button
                class="mini-box"
                :class="{ done: td.status === 'done' }"
                :title="td.status === 'done' ? '恢复待办' : '标记完成'"
                @click.stop="flipLinkedTodo(ticketRef(t.id), td)"
              ><AppIcon v-if="td.status === 'done'" name="check" :size="10" /></button>
              <span :class="{ through: td.status === 'done' }">{{ td.title }}</span>
            </div>
          </div>
          <div class="item-desc" v-if="t.内容 || t.备注">{{ truncate(t.内容 || t.备注, 90) }}</div>
          <div class="item-foot">
            <span class="kind-tag kind-tag-dim">工单</span>
            <span class="todo-dt" :class="{ warm: isDueSoon(t) }">
              <AppIcon v-if="promiseOf(t)" name="clock" :size="11" />{{ promiseOf(t) ? fmtPromise(t) : '无承诺时间' }}
            </span>
          </div>
        </div>
    </div>
    <div v-else class="empty-row">没有匹配的工单</div>

    <!-- ========== 定时提醒 ========== -->
    <div id="items-reminders" ref="remindersEl" class="sec-label"><AppIcon name="bell" :size="13" />定时提醒<em>已启用 {{ enabledCount }} / {{ reminders.length }} 条</em></div>
    <section class="reminder-grid-wrap">
      <div v-if="reminders.length === 0" class="panel empty-panel">
        <AppIcon name="bell" :size="26" />
        <p>还没有提醒。新建一条，到点会通过系统通知和飞书提醒你。</p>
      </div>
      <div v-else class="reminder-grid">
        <div
          v-for="reminder in reminders"
          :key="reminder.id"
          class="panel reminder-card"
          :class="{ disabled: !reminder.enabled }"
          @click="editReminder(reminder)"
        >
          <div class="reminder-header">
            <span class="reminder-name">{{ reminder.name }}</span>
            <div
              class="reminder-toggle"
              :class="{ on: reminder.enabled }"
              title="启用 / 停用"
              @click.stop="toggleReminder(reminder)"
            ></div>
          </div>
          <div class="reminder-message">{{ reminder.message || '（无备注）' }}</div>
          <div class="reminder-schedule">
            <AppIcon name="clock" :size="12" />{{ getScheduleText(reminder) }}
          </div>
          <div class="reminder-ops">
            <button class="btn btn-secondary btn-xs test-btn" @click.stop="testReminder(reminder)">测试触发</button>
            <span v-if="reminder.notify_feishu" class="badge badge-blue reminder-feishu" title="到点后推送飞书">飞书</span>
            <button class="row-del" title="删除提醒" @click.stop="openDeleteModal(reminder.id)"><AppIcon name="trash-2" :size="13" /></button>
          </div>
        </div>
      </div>
    </section>

    <!-- ========== 审批（智能体敏感权限请求；并入事项页，不单独占侧栏菜单） ========== -->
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

    <!-- 提醒编辑模态框 -->
    <div v-if="showReminderModal" class="modal-overlay" @click="showReminderModal = false">
      <div class="modal-box" @click.stop>
        <div class="modal-header">
          <h3>{{ isEditingReminder ? '编辑提醒' : '新建提醒' }}</h3>
          <button class="icon-btn" @click="showReminderModal = false"><AppIcon name="x" :size="14" /></button>
        </div>
        <div class="modal-body">
          <div class="form-group">
            <label>提醒名称 *</label>
            <input type="text" class="form-control" v-model="editingReminder.name" placeholder="例如：下班日报提醒">
          </div>
          <div class="form-group">
            <label>提醒消息</label>
            <textarea class="form-control" v-model="editingReminder.message" rows="3" placeholder="提醒内容（可选）"></textarea>
          </div>
          <div class="form-group">
            <label>提醒类型 *</label>
            <select class="form-control" v-model="editingReminder.type">
              <option value="daily">每天 - 每天定时提醒</option>
              <option value="once">一次 - 指定日期提醒</option>
              <option value="weekly">每周 - 每周特定星期几提醒</option>
              <option value="monthly">每月 - 每月特定几号提醒</option>
              <option value="quarterly">每季度 - 1/4/7/10 月的特定几号提醒</option>
              <option value="yearly">每年 - 每年特定日期提醒</option>
            </select>
          </div>
          <div class="form-row">
            <div class="form-group">
              <label>提醒时间 *</label>
              <input type="time" class="form-control" v-model="editingReminder.time" value="09:00">
            </div>
            <div class="form-group" v-if="editingReminder.type === 'weekly'">
              <label>星期几</label>
              <select class="form-control" v-model.number="editingReminder.day_of_week">
                <option :value="1">周一</option>
                <option :value="2">周二</option>
                <option :value="3">周三</option>
                <option :value="4">周四</option>
                <option :value="5">周五</option>
                <option :value="6">周六</option>
                <option :value="7">周日</option>
              </select>
            </div>
            <div class="form-group" v-if="editingReminder.type === 'once'">
              <label>日期</label>
              <input type="date" class="form-control" v-model="editingReminder.date">
            </div>
            <div class="form-group" v-if="editingReminder.type === 'yearly'">
              <label>几月</label>
              <select class="form-control" v-model.number="yearlyMonth">
                <option v-for="m in 12" :key="m" :value="m">{{ m }} 月</option>
              </select>
            </div>
            <div class="form-group" v-if="editingReminder.type === 'monthly' || editingReminder.type === 'quarterly' || editingReminder.type === 'yearly'">
              <label>几号</label>
              <input type="number" class="form-control" v-model.number="editingReminder.day_of_month" min="1" max="31" placeholder="1-31">
            </div>
          </div>
          <p class="reminder-preview" v-if="editingReminder.type === 'quarterly' && quarterlyDates">
            将于每年 {{ quarterlyDates }} {{ editingReminder.time || '09:00' }} 提醒
          </p>
          <p class="reminder-preview" v-if="editingReminder.type === 'yearly' && yearlyDate">
            将于每年 {{ yearlyDate }} {{ editingReminder.time || '09:00' }} 提醒
          </p>
          <div class="reminder-notify">
            <label class="reminder-check">
              <input type="checkbox" v-model="editingReminder.notify_feishu">
              到点后推送飞书
            </label>
            <span v-if="editingReminder.notify_feishu && !feishuReady" class="reminder-check-note">尚未配置飞书机器人 Webhook，勾选后也不会推送，请先到「设置」里配置</span>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" @click="showReminderModal = false">取消</button>
          <button class="btn btn-danger" v-if="isEditingReminder" @click="openDeleteModal(editingReminder.id)">删除</button>
          <button class="btn btn-primary" @click="saveReminder">保存</button>
        </div>
      </div>
    </div>

    <!-- 删除确认模态框 -->
    <div v-if="showDeleteModal" class="modal-overlay" @click="showDeleteModal = false">
      <div class="modal-box" style="width:400px;" @click.stop>
        <div class="modal-header">
          <h3>确认删除</h3>
          <button class="icon-btn" @click="showDeleteModal = false"><AppIcon name="x" :size="14" /></button>
        </div>
        <div class="modal-body">
          <p class="del-tip">确定要删除吗？此操作不可撤销。</p>
        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" @click="showDeleteModal = false">取消</button>
          <button class="btn btn-danger" @click="confirmDelete">删除</button>
        </div>
      </div>
    </div>

    <!-- 工单表单弹窗 -->
    <TicketFormModal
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
 * 事项页（ItemsView）：待办 + 工单 + 定时提醒三合一。
 *
 * 布局（2026-11-21）：时间线日期分组移除，页面平铺「待办」「工单」两个区块——
 * 待办=类型'待办'的工单（复选框卡），工单=其余类型（状态徽章卡），工单支持按项目筛选；
 * 逾期信息不再靠分组表达，改为卡片上的红色逾期标记。定时提醒保持卡片网格收在页尾。
 */
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import TicketFormModal from '@/components/TicketFormModal.vue';
import TicketSettingsModal from '@/components/TicketSettingsModal.vue';
import { useTickets, isClosed, promiseOf, promiseDateOf, todayStr } from '@/composables/useTickets';

const API = window.electronAPI;
const router = useRouter();
const route = useRoute();
const remindersEl = ref<HTMLElement | null>(null);
const ticketsEl = ref<HTMLElement | null>(null);

// ========== 审批（并入事项页；审批通道默认关闭时只给引导） ==========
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

// ========== 待办 ==========
interface Todo {
  id: number;
  title: string;
  status: string;
  priority: string;
  due_date?: string;
  scheduled_start?: string;
}
const todos = ref<Todo[]>([]);
const newTodoTitle = ref('');
const newTodoDate = ref('');
const showDone = ref(false);
const today = todayStr();

function todoDue(t: Todo): string {
  return (t.due_date || (t.scheduled_start || '').slice(0, 10) || '').trim();
}

async function loadTodos() {
  // 2026-11-21 待办并入工单：待办 = 类型'待办'的 tickets，映射回待办形状（status: done/pending）
  try {
    const rows = await API.ticket.data.list();
    todos.value = (rows || [])
      .filter((t: any) => t['类型'] === '待办')
      .map((t: any) => ({
        id: t.id,
        title: t['标题'] || '',
        status: isClosed(t['状态']) ? 'done' : 'pending',
        priority: 'mid',
        scheduled_start: t['承诺时间'] || '',
        description: t['内容'] || '',
        created_at: t.created_at,
      }));
  } catch { todos.value = []; }
}

async function addTodo() {
  const title = newTodoTitle.value.trim();
  if (!title) return;
  try {
    await API.ticket.data.create({
      '标题': title,
      '类型': '待办',
      '状态': '待处理',
      '承诺时间': newTodoDate.value ? newTodoDate.value + ' 09:00' : '',
    });
    newTodoTitle.value = '';
    newTodoDate.value = '';
    await loadTodos();
  } catch (e: any) { alert('添加失败: ' + (e?.message || e)); }
}

async function toggleTodo(t: Todo) {
  const done = t.status === 'done';
  const nextStatus = done ? '待处理' : '已完成';
  try {
    await API.ticket.data.update(t.id, { '状态': nextStatus });
    t.status = done ? 'pending' : 'done';
  } catch {}
}

async function removeTodo(t: Todo) {
  if (!confirm('删除待办「' + t.title + '」？（待办本身也是一条工单）')) return;
  try {
    await API.ticket.data.remove(t.id);
    await loadTodos();
  } catch {}
}

// ========== 工单（数据在 useTickets 单例里） ==========
const { tickets, init: initTickets, remove: removeTicketById, setStatus, statusOptions, projectOptions, handlers, loadHandlers, linkedCountsMap, linkedTodos, loadLinkedTodos, toggleTodo: toggleLinkedTodo } = useTickets();


const showTicketModal = ref(false);
const showTicketSettings = ref(false);
const editingTicketId = ref<number | null>(null);
const editingTicketInitial = ref<Record<string, any> | null>(null);

const openTicketCount = computed(() => tickets.value.filter(t => ticketPoolPred(t)).length);
/** 历史工单（已完成/已关闭）：默认就在列表里，不再被「显示已完成」藏起来 */
const ticketHistoryCount = computed(() => tickets.value.filter(t => String(t['类型'] || '') !== '待办' && matchProject(t) && isClosed(t['状态'])).length);
/** 工单状态范围：默认全部（历史看得见）；可切只看未关闭 / 只看历史 */
const ticketScope = ref<'all' | 'open' | 'done'>('all');

// ========== 项目筛选（只作用于工单卡；待办不受影响） ==========
/** '' = 全部项目；'__none__' = 未指定项目 */
const projectFilter = ref('');
function matchProject(t: any): boolean {
  if (projectFilter.value === '') return true;
  const p = String(t['项目'] || '').trim();
  return projectFilter.value === '__none__' ? !p : p === projectFilter.value;
}
/** 未关闭的非待办工单（含项目筛选，头部统计与时间线共用同一口径） */
function ticketPoolPred(t: any): boolean {
  return String(t['类型'] || '') !== '待办' && !isClosed(t['状态']) && matchProject(t);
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

/** 工单关联的待办数（卡片上显示 🔗 N） */
function linkedCount(id: number): number {
  return Number(linkedCountsMap.value[String(id)] || 0);
}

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

/** 卡片上的关联待办（点 🔗 展开勾选） */
const expandedTodos = ref<Set<number>>(new Set());
function toggleExpand(id: number): void {
  const s = new Set(expandedTodos.value);
  if (s.has(id)) s.delete(id); else s.add(id);
  expandedTodos.value = s;
  if (s.has(id)) void loadLinkedTodos({ id } as any);
}
/** 模板里给 expand 用的对象包装（避免每行拼对象） */
function ticketRef(id: number): any { return { id }; }
async function flipLinkedTodo(t: any, td: any): Promise<void> {
  await toggleLinkedTodo(t, td.id, td.status !== 'done');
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

// ========== 待办 / 工单 平铺列表（2026-11-21：时间线日期分组移除） ==========
const openTodos = computed(() => todos.value.filter(t => t.status !== 'done'));

/** 待办列表：未完成在前、已完成在后（显示已完成时划线可见） */
const visibleTodos = computed<Todo[]>(() => {
  const pool = showDone.value ? todos.value : openTodos.value;
  return [...pool.filter(t => t.status !== 'done'), ...pool.filter(t => t.status === 'done')];
});

/** 工单列表：默认含历史（完成后仍可回看），未关闭在前、历史在后；叠加项目/状态范围筛选；待办工单不在此列（已在待办区） */
const visibleTickets = computed<any[]>(() => {
  const base = tickets.value.filter(t => String(t['类型'] || '') !== '待办' && matchProject(t));
  const byIdDesc = (a: any, b: any) => Number(b.id) - Number(a.id);
  const open = base.filter(t => !isClosed(t['状态']));
  const closed = base.filter(t => isClosed(t['状态'])).sort(byIdDesc);
  if (ticketScope.value === 'open') return open;
  if (ticketScope.value === 'done') return closed;
  return [...open, ...closed];
});

/** 待办卡逾期标记（截止日早于今天且未完成） */
function isTodoOverdue(t: Todo): boolean {
  const due = todoDue(t);
  return !!due && due < today && t.status !== 'done';
}
/** 工单卡逾期标记（承诺日早于今天且未关闭） */
function isTicketOverdue(t: any): boolean {
  const due = promiseDateOf(t);
  return !!due && due < today && !isClosed(t['状态']);
}

// ========== 提醒 ==========
interface Reminder {
  id: string; name: string; message: string; type: string; time: string; date: string;
  day_of_week: number; day_of_month: number; month_day: string; enabled: boolean; created_at: string;
  notify_feishu: boolean;
}
const reminders = ref<Reminder[]>([]);
const enabledCount = computed(() => reminders.value.filter(r => r.enabled).length);

async function loadReminders() {
  try {
    reminders.value = (await API.reminder.list()).map((r: Reminder) => ({ ...r, notify_feishu: !!r.notify_feishu }));
  } catch { reminders.value = []; }
}

const showReminderModal = ref(false);
const isEditingReminder = ref(false);
const editingReminder = ref<Reminder>({
  id: '', name: '', message: '', type: 'daily', time: '09:00',
  date: '', day_of_week: 1, day_of_month: 1,
  month_day: '', enabled: true, created_at: '', notify_feishu: true
});

// 飞书机器人 Webhook 是否已配置：没配时在弹窗里提示「勾了也不会推送」
const feishuReady = ref(false);
async function loadFeishuReady() {
  try { const cfg = await API.config.get(); feishuReady.value = !!cfg.feishuWebhookUrl; } catch { feishuReady.value = false; }
}

function createReminder(presetName = '') {
  isEditingReminder.value = false;
  editingReminder.value = {
    id: '', name: String(presetName || ''), message: '', type: 'daily', time: '09:00',
    date: '', day_of_week: 1, day_of_month: 1,
    month_day: '', enabled: true, created_at: '', notify_feishu: true
  };
  loadFeishuReady();
  showReminderModal.value = true;
}

function editReminder(reminder: Reminder) {
  isEditingReminder.value = true;
  const r = { ...reminder };
  // 每年提醒的「几号」存在 month_day（"M-D"）里，回填到表单的几号输入框
  if (r.type === 'yearly') r.day_of_month = Number(String(r.month_day || '').split('-')[1]) || 1;
  editingReminder.value = r;
  loadFeishuReady();
  showReminderModal.value = true;
}

// 季度提醒：固定自然季度月份 1/4/7/10；该月没有这一号就不触发（如 31 号不含 4 月）
const quarterlyDates = computed(() => {
  const day = Number(editingReminder.value.day_of_month);
  if (!(Number.isInteger(day) && day >= 1 && day <= 31)) return '';
  const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return [1, 4, 7, 10]
    .filter(m => day <= daysInMonth[m - 1])
    .map(m => `${m}月${day}日`)
    .join('、');
});

// 每年提醒：月份存 month_day 的月位（"M-D"，调度器和今天页都按这个格式解析），日期沿用几号输入框
const yearlyMonth = computed({
  get: () => {
    const m = Number(String(editingReminder.value.month_day || '').split('-')[0]);
    return m >= 1 && m <= 12 ? m : 1;
  },
  set: (m: number) => {
    editingReminder.value.month_day = `${m}-${Number(editingReminder.value.day_of_month) || 1}`;
  },
});
// 各月允许的最大号（2 月按闰年 29 天算）；该月没有这一号就不让存
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const yearlyDate = computed(() => {
  const day = Number(editingReminder.value.day_of_month);
  if (!(Number.isInteger(day) && day >= 1 && day <= DAYS_IN_MONTH[yearlyMonth.value - 1])) return '';
  return `${yearlyMonth.value}月${day}日`;
});

async function saveReminder() {
  if (!editingReminder.value.name.trim()) { alert('请输入提醒名称'); return; }
  const d = editingReminder.value;
  const isByDay = d.type === 'monthly' || d.type === 'quarterly';
  const day = Number(d.day_of_month);
  if ((isByDay || d.type === 'yearly') && !(Number.isInteger(day) && day >= 1 && day <= 31)) { alert('几号需为 1-31 的整数'); return; }
  if (d.type === 'yearly' && !yearlyDate.value) { alert(`${yearlyMonth.value} 月没有 ${day} 号，请换个日期`); return; }
  const data = {
    name: d.name, message: d.message, type: d.type, time: d.time,
    day_of_week: d.type === 'weekly' ? d.day_of_week : 0,
    day_of_month: isByDay ? d.day_of_month : 1,
    month_day: d.type === 'yearly' ? `${yearlyMonth.value}-${day}` : '',
    date: d.type === 'once' ? d.date : '',
    notify_feishu: d.notify_feishu ? 1 : 0,
  };
  try {
    if (isEditingReminder.value) await API.reminder.update(d.id, data);
    else await API.reminder.add(data);
    showReminderModal.value = false;
    await loadReminders();
  } catch (e: any) { alert('操作失败: ' + (e.message || e)); }
}

async function toggleReminder(reminder: Reminder) {
  try {
    await API.reminder.setEnabled(reminder.id, !reminder.enabled);
    reminder.enabled = !reminder.enabled;
  } catch {}
}

async function testReminder(reminder: Reminder) {
  try {
    await API.reminder.test(reminder.id);
    alert('已触发「' + reminder.name + '」通知（系统通知' + (reminder.notify_feishu ? ' + 飞书' : '') + '）');
  } catch (e: any) { alert('触发失败: ' + (e.message || e)); }
}

const showDeleteModal = ref(false);
const deleteId = ref('');
function openDeleteModal(id: string) { deleteId.value = id; showDeleteModal.value = true; }
async function confirmDelete() {
  try {
    await API.reminder.remove(deleteId.value);
    await loadReminders();
  } catch {}
  showDeleteModal.value = false;
}

/** "M-D" → "M月D日"；空值或格式不对（旧数据默认 1 月 1 日）返回空串 */
function yearlyLabel(monthDay: string): string {
  const parts = String(monthDay || '').split('-').map(x => Number(x));
  return parts.length === 2 && parts[0] >= 1 && parts[0] <= 12 && parts[1] >= 1 && parts[1] <= 31
    ? `${parts[0]}月${parts[1]}日` : '';
}

function getScheduleText(reminder: Reminder): string {
  const time = reminder.time || '09:00';
  switch (reminder.type) {
    case 'daily': return '每天 ' + time;
    case 'once': return '一次 ' + (reminder.date || '') + ' ' + time;
    case 'weekly': {
      const days = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
      return '每周' + (days[reminder.day_of_week] || '周一') + ' ' + time;
    }
    case 'monthly': return '每月' + (reminder.day_of_month || 1) + '号 ' + time;
    case 'quarterly': return '每季度（1/4/7/10月）' + (reminder.day_of_month || 1) + '号 ' + time;
    case 'yearly': return '每年 ' + (yearlyLabel(reminder.month_day) || '1月1日') + ' ' + time;
    default: return time;
  }
}

function scrollBySectionQuery() {
  const section = String(route.query.section || '');
  if (!section) return;
  const target = section === 'reminders' ? remindersEl : section === 'tickets' ? ticketsEl : section === 'approvals' ? approvalsEl : null;
  if (!target) return;
  window.setTimeout(() => target.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 180);
}
watch(() => route.query.section, () => scrollBySectionQuery());

onMounted(() => {
  loadTodos();
  loadReminders();
  initTickets();
  loadHandlers();   // 处理人必选弹窗的快选项
  loadApprovals();  // 审批：待审批 + 最近已处理（并入事项页）
  offApprovalEvent = API.on('approver:event', onApprovalEvent);
  approvalsTimer = window.setInterval(() => { if (!document.hidden) void loadApprovals(true); }, 8000);
  window.addEventListener('keydown', onKeydown);
  // 首页快速入口进入：定位到定时提醒 / 工单 / 审批分区
  scrollBySectionQuery();
  // 今天页快捷入口：直接打开新建工单 / 新建提醒
  if (route.query.action === 'new-ticket') {
    window.setTimeout(() => openTicketCreate(), 120);
  } else if (route.query.action === 'new-reminder') {
    const presetName = Array.isArray(route.query.name) ? String(route.query.name[0] || '') : String(route.query.name || '');
    window.setTimeout(() => createReminder(presetName), 120);
  }
});
// 工单表一变（含外部写入：AI/飞书/移动端）→ 待办映射跟着重建
watch(tickets, () => { void loadTodos(); });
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
/* 🔗 关联数可点 → 展开卡片上的关联待办 */
.link-btn { cursor: pointer; border: none; font-family: inherit; }
.link-btn:hover { color: var(--primary); }
.card-todos {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.card-todo {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-secondary);
  min-width: 0;
}
.card-todo > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.card-todo .through { color: var(--text-muted); text-decoration: line-through; }
.mini-box {
  width: 13px; height: 13px;
  border: 1.5px solid var(--text-muted);
  border-radius: 4px;
  background: none;
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  color: #fff; flex-shrink: 0; padding: 0;
}
.mini-box:hover { border-color: var(--primary); }
.mini-box.done { background: var(--primary); border-color: var(--primary); }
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

/* ========== 审批区（并入事项页） ========== */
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
