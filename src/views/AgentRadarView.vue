<!--
  AgentRadarView —— 雷达页（对齐 AgentHub 监控台布局）
  ① 近 14 天活跃 ② 工具卡片状态 ③ 断点续接 ④ 最近活跃会话（点击进入会话详情页）
  数据来自主进程 radar IPC（本地 SQLite，只读连接），不出机器。
-->
<template>
  <div class="radar-view">
    <!-- 头部 -->
    <div class="content-header">
      <div>
        <h1>雷达</h1>
        <div class="text-muted header-sub">
          本机 AI 工具动态与用量 · 会话对话自动存档在本地，数据不出机器
        </div>
      </div>
      <div class="header-actions">
        <span v-if="status.running" class="badge badge-success">监控中</span>
        <span v-else-if="status.enabled" class="badge badge-gray">启动中…</span>
        <span v-else class="badge badge-gray">未开启</span>
        <span v-if="status.stats" class="text-muted collect-info">
          已采 {{ status.stats.sessions }} 会话 · {{ status.stats.messages }} 条<template v-if="status.lastRound?.finishedAt"> · 上次采集 {{ fmtClock(status.lastRound.finishedAt) }}</template>
        </span>
        <button class="btn btn-primary btn-sm" title="打开完整速查页（按需高级页）" @click="router.push('/query')">🔍 完整速查</button>
        <button class="btn btn-secondary btn-sm" :disabled="!status.running" title="给高价值但还没摘要的历史会话补 AI 摘要" @click="digestBackfill">
          补摘要
        </button>
        <button class="btn btn-secondary btn-sm" :disabled="scanning || !status.running" @click="scanNow">
          {{ scanning ? '扫描中…' : '立即扫描' }}
        </button>
        <span v-if="pendingStatus" class="badge" :class="pendingStatus.startsWith('✅') ? 'badge-success' : 'badge-danger'">{{ pendingStatus }}</span>
      </div>
    </div>

    <!-- 页面通知：回合完成/失败 + 待审批，可就地决策或追加对话（事件推送驱动，固定在应用顶部右侧）
         待审批只有这一处入口：桌面不再另开「待审批」列表，避免同一条审批在页面上出现两遍 -->
    <div v-if="notices.length" class="notice-stack">
      <div v-for="n in notices" :key="n.id" class="notice" :class="{ fail: n.kind === 'task' && n.ok === false, sent: n.sent }">
        <div class="nt-head" title="点击查看详情" @click="openDetail(n)">
          <span class="badge" :class="agentBadgeClass(n.agent)">{{ agentLabel(n.agent) }}</span>
          <span class="nt-title">{{ n.title }}</span>
          <!-- 待审批必须决策（或等 TTL 过期）才消失，不给关闭按钮，避免审批被藏起来 -->
          <button v-if="n.kind !== 'approval'" class="nt-close" title="关闭" @click.stop="dismiss(n.id)">×</button>
        </div>
        <div class="nt-brief nt-clickable" :title="n.brief" @click="openDetail(n)">{{ n.brief }}</div>
        <div v-if="n.kind === 'approval'" class="nt-actions">
          <button class="btn btn-primary btn-sm" @click="decideNotice(n, 'allow_once')">允许一次</button>
          <button class="btn btn-secondary btn-sm" @click="decideNotice(n, 'allow_session')">本会话放行</button>
          <button class="btn btn-danger btn-sm" @click="decideNotice(n, 'deny')">拒绝</button>
          <span v-if="!feishuOn" class="text-muted nt-tip-inline">飞书未启用，仅桌面可决策</span>
        </div>
        <div v-if="n.kind === 'task' && canFollowup(n.agent) && !n.sent" class="nt-actions">
          <button class="btn btn-primary btn-sm" @click="sendNoticeFollowup(n, '继续')">▶️ 继续</button>
          <input v-model="n.text" class="nt-input" placeholder="或输入要追加的内容…" @keyup.enter="sendNoticeFollowup(n, n.text || '')">
          <button class="btn btn-secondary btn-sm" @click="sendNoticeFollowup(n, n.text || '')">发送</button>
        </div>
        <div v-if="n.tip" class="nt-tip" :class="n.tipOk ? 'ok' : 'err'">{{ n.tip }}</div>
      </div>
    </div>

    <!-- 通知详情弹层：完整任务 / 回复正文（markdown）/ 错误全文 + 就地继续对话 -->
    <div v-if="detailNotice" class="nt-modal-mask" @click.self="closeDetail">
      <div class="nt-modal" :class="{ fail: detailNotice.kind === 'task' && detailNotice.ok === false }">
        <div class="nt-modal-head">
          <span class="badge" :class="agentBadgeClass(detailNotice.agent)">{{ agentLabel(detailNotice.agent) }}</span>
          <span class="nt-modal-title">{{ detailNotice.title }}</span>
          <button class="nt-close" title="关闭" @click="closeDetail">×</button>
        </div>
        <div class="nt-modal-meta">
          <span v-if="detailNotice.sessionId" class="nt-meta-item" :title="detailNotice.sessionId">会话 {{ String(detailNotice.sessionId).slice(0, 20) }}</span>
          <span v-if="detailNotice.report?.cwd || detailNotice.request?.cwd" class="nt-meta-item">{{ shortDir(detailNotice.report?.cwd || detailNotice.request?.cwd) }}</span>
          <span v-if="detailDuration" class="nt-meta-item">耗时 {{ detailDuration }}</span>
        </div>
        <div class="nt-modal-body">
          <!-- 待审批：完整请求详情 + 决策 -->
          <template v-if="detailNotice.kind === 'approval'">
            <div class="nt-sec-label">请求详情</div>
            <pre class="nt-detail-pre">{{ detailNotice.request?.detail || detailNotice.brief || '（无正文）' }}</pre>
            <div class="nt-actions nt-modal-actions">
              <button class="btn btn-primary btn-sm" @click="decideNotice(detailNotice, 'allow_once')">允许一次</button>
              <button class="btn btn-secondary btn-sm" @click="decideNotice(detailNotice, 'allow_session')">本会话放行</button>
              <button class="btn btn-danger btn-sm" @click="decideNotice(detailNotice, 'deny')">拒绝</button>
            </div>
          </template>
          <!-- 回合收口：任务全文 + 回复正文/错误全文 -->
          <template v-else>
            <div class="nt-sec-label">任务</div>
            <div class="nt-task-full">{{ detailNotice.report?.task || detailNotice.brief || '（无任务描述）' }}</div>
            <template v-if="detailNotice.ok === false">
              <div class="nt-sec-label nt-sec-err">错误</div>
              <pre class="nt-detail-pre nt-detail-err">{{ detailNotice.report?.error || '（无错误信息）' }}</pre>
            </template>
            <template v-else-if="detailNotice.report?.result">
              <div class="nt-sec-label">回复</div>
              <div class="nt-result-md" v-html="detailResultHtml"></div>
            </template>
            <div v-else class="text-muted nt-no-result">（无正文）</div>
            <div v-if="canFollowup(detailNotice.agent) && !detailNotice.sent" class="nt-followup-bar">
              <input
                v-model="detailText"
                class="nt-input"
                placeholder="输入要追加的内容，如：继续"
                @keyup.enter="sendDetailFollowup"
              >
              <button class="btn btn-primary btn-sm" :disabled="!detailText.trim()" @click="sendDetailFollowup">发送</button>
            </div>
            <div v-if="detailNotice.tip" class="nt-tip" :class="detailNotice.tipOk ? 'ok' : 'err'">{{ detailNotice.tip }}</div>
          </template>
        </div>
      </div>
    </div>

    <!-- 未开启引导 -->
    <div v-if="!status.enabled" class="radar-off">
      <div class="off-icon"><AppIcon name="radar" :size="40" /></div>
      <h2>雷达未开启</h2>
      <p class="text-muted">
        开启后将只读扫描本机 AI 工具（ZCode / Claude Code / Codex / OpenCode / Qoder / Trae / DSH / Pi）的会话记录，
        运行状态实时展示，对话正文存档在本地 <code>~/.qihang-ai-desktop/radar/</code>，不上传任何数据。
      </p>
      <div class="off-actions">
        <button class="btn btn-primary" :disabled="toggling" @click="setEnabled(true)">
          {{ toggling ? '开启中…' : '开启雷达' }}
        </button>
        <router-link class="btn btn-secondary" to="/config">去设置</router-link>
      </div>
    </div>

    <div v-else class="dashboard">
      <!-- ① 近 14 天活跃（纯本地聚合，零 AI）。框架始终渲染，数据延迟填充，避免启动时整块插入闪动 -->
      <div class="section">
        <div class="sec-title">
          <i class="bar"></i>近 14 天活跃
          <span class="sec-note" v-if="usageLoaded && usageTotal > 0">近 14 天消息 {{ usageTotal }} 条 · 会话 {{ usageSessions }} 个（按消息时间统计）</span>
          <span class="sec-note" v-else-if="!usageLoaded">统计加载中…</span>
          <span class="sec-note" v-else>近 14 天暂无采集数据</span>
        </div>
        <div class="usage-grid">
          <div class="usage-block">
            <div class="ub-label">每日活跃</div>
            <div class="ub-rows">
              <template v-if="usageLoaded">
                <div v-for="d in usageDaily" :key="d.date" class="ub-row" :title="d.date + '：' + d.messages + ' 条消息 · ' + d.sessions + ' 个会话'">
                  <span class="ub-date">{{ d.date.slice(5) }}</span>
                  <div class="ub-bar"><i :style="{ width: d.pct + '%' }"></i></div>
                  <span class="ub-num">{{ d.messages }}</span>
                </div>
              </template>
              <!-- 骨架行：与真实行同构同高，数据到位后原位替换，不撑版 -->
              <div v-else v-for="i in 14" :key="i" class="ub-row ub-skeleton">
                <span class="ub-date">&nbsp;</span>
                <div class="ub-bar"><i style="width: 100%"></i></div>
                <span class="ub-num">&nbsp;</span>
              </div>
            </div>
          </div>
          <div class="usage-block">
            <div class="ub-label">活跃时段（本地时间）</div>
            <div class="ub-hours" :class="{ 'ub-skeleton': !usageLoaded }">
              <div v-for="(c, h) in usage.hours" :key="h" class="ub-hour" :title="usageLoaded ? h + ' 点 · ' + c + ' 条消息' : ''">
                <i :style="{ height: (usageLoaded ? hourPct(c as number) : 2) + '%' }"></i>
              </div>
            </div>
            <div class="ub-hour-axis"><span>0</span><span>6</span><span>12</span><span>18</span><span>23</span></div>
            <template v-if="usageLoaded && usage.tools.length">
              <div class="ub-label" style="margin-top: 10px;">各工具分布</div>
              <div class="ub-tools">
                <span v-for="t in usage.tools.slice(0, 8)" :key="t.tool" class="ub-tool">{{ toolLabel(t.tool) }} {{ t.messages }}</span>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- ② 工具卡片状态（整幅一行行铺开） -->
      <div class="card-grid">
        <div v-for="c in cards" :key="c.tool" class="tool-card">
          <div class="tc-top">
            <span class="tc-dot" :class="cardState(c)"></span>
            <span class="tc-name">{{ toolLabel(c.tool) }}</span>
            <!-- 未安装/已停用：快捷入口跳设置区调整启用开关或源路径 -->
            <button v-if="cardNeedsSetup(c)" class="tc-setup" title="去设置中调整启用状态或源路径" @click="router.push('/config')">路径设置</button>
            <span class="badge" :class="cardBadgeClass(c)">{{ cardBadgeText(c) }}</span>
          </div>
          <div class="tc-sub text-muted">{{ cardSub(c) }}</div>
          <div class="tc-bottom">
            <span class="tc-info" :title="c.lastSessionTitle || c.lastSessionProject">
              {{ c.lastSessionTitle || c.lastSessionProject || '—' }}
            </span>
            <span class="tc-time">{{ fmtClock(c.lastActivity) }}</span>
          </div>
        </div>
        <div v-if="!cards.length" class="text-muted grid-empty">等待首轮扫描…</div>
      </div>

      <!-- ③ 断点续接：每个项目最近一轮定稿的「结果与遗留」，点击进该轮会话详情 -->
      <div class="section" v-if="resumeCards.length">
        <div class="sec-title">
          <i class="bar"></i>断点续接
          <span class="sec-note">各项目上次做到哪（来自最近轮次定稿，有新定稿自动更新）</span>
        </div>
        <div class="resume-grid">
          <div
            v-for="c in resumeCards"
            :key="c.tool + '/' + c.sessionId"
            class="resume-card"
            :title="'查看上次会话：' + (c.title || '（无标题）')"
            @click="openSession(c)"
          >
            <div class="rc-top">
              <b class="rc-name">{{ c.project }}</b>
              <span class="rc-time">{{ fmtDay(c.closedAt) }}</span>
            </div>
            <div class="rc-body">{{ c.resume || '（无遗留记录）' }}</div>
            <div class="rc-sub text-muted">上次会话：{{ c.title || '（无标题）' }} · {{ toolLabel(c.tool) }}</div>
          </div>
        </div>
      </div>

      <!-- ④ 最近活跃会话 -->
      <div class="section">
        <div class="sec-title">
          <i class="bar"></i>最近活跃会话
          <router-link class="sec-more" to="/knowledge/sessions">查看全部<AppIcon name="chevron-right" :size="11" /></router-link>
        </div>
        <div class="session-table">
          <div v-for="s in sessions" :key="s.tool + '/' + s.sessionId" class="session-row" @click="openSession(s)">
            <span class="sm-time">{{ fmtClock(s.sourceUpdatedAt) }}</span>
            <span class="sm-tool">
              <i class="sm-dot" :class="s.state === 'running' ? 'run' : 'idle'"></i>{{ toolLabel(s.tool) }}
            </span>
            <span class="sm-title">{{ s.title || '（无标题）' }}</span>
            <span class="sm-project text-muted">{{ shortDir(s.projectDir) }}</span>
            <span class="badge" :class="s.state === 'running' ? 'badge-primary' : 'badge-gray'">
              {{ s.frozen ? '冻结' : (s.state === 'running' ? '活跃' : '历史') }}
            </span>
            <span v-if="(s.valueScore || 0) >= 3" class="badge badge-warning" title="高价值会话：轮数/输入/时长达标，存档后提炼摘要">★ 高价值</span>
            <span v-if="s.summary || s.firstUser" class="sm-summary text-muted" :title="s.summary || s.firstUser">{{ (s.summary || s.firstUser || '').split('\n')[0].replace(/\*\*/g, '') }}</span>
            <span class="sm-count text-muted" title="原始记录条数（思考、工具调用各占一条），不等于对话轮数">{{ s.actual_count || s.messageCount || 0 }} 条记录</span>
          </div>
          <div v-if="!sessions.length" class="row-empty text-muted">暂无会话，等待扫描…</div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { marked } from 'marked';
import AppIcon from '../components/AppIcon.vue';

const API: any = (window as any).electronAPI;
const router = useRouter();

// ========== 状态 ==========
const status = ref<any>({ enabled: false, running: false, collectors: [], allTools: [], stats: null });
const cards = ref<any[]>([]);
const sessions = ref<any[]>([]);
const resumeCards = ref<any[]>([]);
const usage = ref<any>({ daily: [], tools: [], hours: new Array(24).fill(0) });
const usageLoaded = ref(false); // 用量接口已返回（无论有无数据），用于骨架→实数据原位切换
const scanning = ref(false);
const toggling = ref(false);

// 用量统计派生：按日合并工具维度、算柱宽百分比
const usageDaily = computed(() => {
  const byDate = new Map<string, { date: string; messages: number; sessions: number }>();
  for (const r of usage.value.daily || []) {
    const d = byDate.get(r.date) || { date: r.date, messages: 0, sessions: 0 };
    d.messages += Number(r.messages) || 0;
    d.sessions = Math.max(d.sessions, Number(r.sessions) || 0);
    byDate.set(r.date, d);
  }
  const rows = [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 14);
  const max = Math.max(...rows.map((r) => r.messages), 1);
  for (const r of rows) r.pct = Math.max(4, Math.round((r.messages / max) * 100));
  return rows;
});
const usageTotal = computed(() => (usage.value.tools || []).reduce((s: number, t: any) => s + (Number(t.messages) || 0), 0));
const usageSessions = computed(() => (usage.value.tools || []).reduce((s: number, t: any) => s + (Number(t.sessions) || 0), 0));
function hourPct(c: number): number {
  const max = Math.max(...(usage.value.hours || []), 1);
  return Math.max(2, Math.round((c / max) * 100));
}

// ========== 审批（飞书兜底决策面，同一 ApprovalCenter 状态机） ==========
// 桌面侧只有顶部通知栈一个入口：待审批卡片常驻到人决策，完整选项在卡片和详情弹层里。
const feishuOn = ref(false);
const pendingStatus = ref('');

const TOOL_LABELS: Record<string, string> = {
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = (t: string) => TOOL_LABELS[t] || t;

// 审批来源标识：pi 走 pi-approver-gate 扩展上报，此前被写死成 DSH 分支导致显示错误
const AGENT_LABELS: Record<string, string> = {
  claude: 'Claude Code', dsh: 'DSH', pi: 'Pi', opencode: 'OpenCode',
};
const agentLabel = (a: string) => AGENT_LABELS[a] || a;
const agentBadgeClass = (a: string) =>
  a === 'claude' ? 'badge-primary' : a === 'pi' ? 'badge-warning' : a === 'opencode' ? 'badge-info' : 'badge-success';

// ========== 页面通知：回合完成/失败 + 待审批（approver:event 推送驱动，固定在应用顶部） ==========
// 完成的通知 30s 自动消退；失败/待审批保留到人处理（就地决策或追加对话后关闭）。
// 状态回调：点过「继续/发送」的通知转入 sent 态（按钮隐藏，提示常驻），同一会话的下一轮
// task-done 到达时自动收掉——新结果弹新通知，形成「失败 → 继续 → 新结果」闭环。
interface Notice {
  id: string;
  kind: 'approval' | 'task';
  agent: string;
  ok?: boolean;
  title: string;
  brief: string;
  sessionId?: string;
  sent?: boolean;
  text?: string;
  tip?: string;
  tipOk?: boolean;
  /** task-done 完整上报 / approval.required 完整请求：详情弹层展示全文用 */
  report?: any;
  request?: any;
}
const notices = ref<Notice[]>([]);
const FOLLOWUP_AGENTS = new Set(['pi', 'dsh', 'claude', 'opencode']); // 外部会话追问走暂存，由原终端取走执行
const canFollowup = (a: string) => FOLLOWUP_AGENTS.has(a);
// claude 无常驻长轮询，只有回合收口后的等待窗口能接住追问（注回原终端）；pi/DSH/OpenCode 收口后轮询 10 分钟
const followupHint = (a: string) =>
  a === 'claude'
    ? '终端会话正在等待窗口内，追问会注回原窗口；超窗请回 Claude Code 窗口继续输入'
    : '原终端会话将在 10 分钟内取走执行（终端需保持打开）';

function dirName(cwd: string): string {
  return (cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd || '?';
}
function dismiss(id: string) {
  notices.value = notices.value.filter((n) => n.id !== id);
}
function pushNotice(n: Notice) {
  if (notices.value.some((x) => x.id === n.id)) return;
  notices.value.unshift(n);
  // 任务类最多留 5 条防刷屏；待审批卡片要留到人决策，不参与裁剪（否则审批会被挤掉、等不到决策）
  if (n.kind === 'task') {
    const tasks = notices.value.filter((x) => x.kind === 'task');
    if (tasks.length > 5) {
      const oldest = tasks[tasks.length - 1];
      notices.value = notices.value.filter((x) => x.id !== oldest.id);
    }
  }
  if (n.kind === 'task') {
    setTimeout(() => dismiss(n.id), 30_000);
  }
}
/** 补单：组件挂载之前发起的审批（事件被错过）→ 拉一次挂起列表补进顶部栈 */
async function hydratePendingNotices() {
  let list: any[] = [];
  try { list = (await API.approver.pending()) || []; } catch { return; }
  for (const r of list) {
    pushNotice({
      id: 'ap-' + r.id,
      kind: 'approval',
      agent: r.agent,
      title: `待审批 · ${r.tool}`,
      brief: r.inputSummary || '（无摘要）',
      request: r,
    });
  }
}
function onApproverNotice(e: any) {
  if (e?.type === 'approval.required' && e.request) {
    pushNotice({
      id: 'ap-' + e.request.id,
      kind: 'approval',
      agent: e.request.agent,
      title: `待审批 · ${e.request.tool}`,
      brief: e.request.inputSummary || '（无摘要）',
      request: e.request,
    });
  } else if (e?.type === 'approval.decided') {
    dismiss('ap-' + e.request?.id);
  } else if (e?.type === 'task-done' && e.report) {
    const r = e.report;
    // 状态回调：该会话此前「已发送继续」的通知，等的就是这一轮结果 → 收掉旧通知，弹新结果
    if (r.sessionId) {
      notices.value = notices.value.filter(
        (x) => !(x.kind === 'task' && x.sent && x.agent === r.agent && x.sessionId === r.sessionId),
      );
    }
    pushNotice({
      id: `task-${r.agent}-${r.sessionId || ''}-${Date.now()}`,
      kind: 'task',
      agent: r.agent,
      ok: r.ok !== false,
      title: `${r.ok !== false ? '任务完成' : '任务失败'} · ${dirName(r.cwd)}`,
      brief: String(r.ok !== false ? r.task : r.error || r.task || '').replace(/\s+/g, ' ').trim().slice(0, 140),
      sessionId: r.sessionId,
      report: r,
    });
  }
}

// ========== 通知详情弹层：通知只有一行摘要，点开看全文（任务/回复正文/错误）并就地继续对话 ==========
const detailNotice = ref<Notice | null>(null);
const detailText = ref('');
const detailResultHtml = computed(() => {
  const text = String(detailNotice.value?.report?.result || '');
  if (!text) return '';
  try { return marked(text, { async: false }) as string; } catch { return text; }
});
const detailDuration = computed(() => {
  const ms = Number(detailNotice.value?.report?.durationMs || 0);
  return ms > 0 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : '';
});
function openDetail(n: Notice) {
  detailNotice.value = n;
  detailText.value = '';
}
function closeDetail() {
  detailNotice.value = null;
  detailText.value = '';
}
/** 弹层里发送追问：复用通知栈同款逻辑，成功后收起弹层（通知本体转 sent 态继续收后续结果） */
async function sendDetailFollowup() {
  const n = detailNotice.value;
  if (!n) return;
  const body = detailText.value.trim();
  if (!body) { n.tip = '请先输入要追加的内容'; n.tipOk = false; return; }
  await sendNoticeFollowup(n, body);
  if (n.sent) closeDetail();
}
async function decideNotice(n: Notice, decision: 'allow_once' | 'allow_session' | 'deny') {
  const r = await API.approver.decide(n.id.slice(3), decision);
  n.tipOk = !!r?.ok;
  n.tip = r?.ok ? `已${{ allow_once: '允许一次', allow_session: '本会话放行', deny: '拒绝' }[decision]}` : (r?.error || '决策失败');
  if (r?.ok) {
    if (detailNotice.value === n) setTimeout(closeDetail, 1200);
    setTimeout(() => dismiss(n.id), 1500);
  }
}
async function sendNoticeFollowup(n: Notice, text: string) {
  const body = String(text || '').trim();
  if (!body) { n.tip = '请先输入要追加的内容'; n.tipOk = false; return; }
  const r = await API.radar.followup(n.agent, n.sessionId || '', body);
  if (r?.ok) {
    // 转入已发送态：追问暂存是单槽位（同会话再发会覆盖），按钮收起防误触；
    // 提示常驻，等该会话下一轮 task-done 到达时整条收掉（见 onApproverNotice）
    n.sent = true;
    n.text = '';
    n.tip = r?.tip ? String(r.tip) : '已发送，' + followupHint(n.agent);
    n.tipOk = true;
  } else {
    n.tip = '提交失败：' + (r?.error || '未知错误');
    n.tipOk = false;
    setTimeout(() => { if (!n.sent) n.tip = ''; }, 6000);
  }
}

// ========== 卡片展示逻辑（三态：已停用 / 未安装 / 正常） ==========
function cardState(c: any): string {
  if (c.enabled === false) return 'off';
  if (c.installed === false) return 'notinstalled';
  if ((c.running || 0) > 0) return 'run';
  if (c.lastActivity && Date.now() - c.lastActivity < 5 * 60_000) return 'just';
  return 'idle';
}
function cardBadgeClass(c: any): string {
  const s = cardState(c);
  if (s === 'run' || s === 'just') return 'badge-success';
  if (s === 'notinstalled') return 'badge-warning';
  return 'badge-gray';
}
function cardBadgeText(c: any): string {
  const s = cardState(c);
  return s === 'off' ? '已停用' : s === 'notinstalled' ? '未安装' : s === 'run' ? '运行中' : s === 'just' ? '刚完成' : '空闲';
}
function cardSub(c: any): string {
  if (c.enabled === false) return '已在设置中停用采集';
  if (c.installed === false) return `未检测到源存储（${shortDir(c.sourcePath) || '默认路径'}）`;
  if ((c.running || 0) > 0) return `正在运行 · ${c.running} 个会话`;
  if (!c.lastActivity) return '已连接 · 暂无活动';
  const diff = Date.now() - c.lastActivity;
  if (diff < 30 * 60_000) return `已连接 · 最近活动 ${relTime(diff)}`;
  return '已连接 · 近30分钟无活动';
}
/** 未安装/已停用的卡片展示「路径设置」快捷入口 */
function cardNeedsSetup(c: any): boolean {
  return c.enabled === false || c.installed === false;
}
function relTime(diff: number): string {
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
}
function shortDir(dir: string): string {
  const d = String(dir || '').replace(/\\/g, '/');
  if (!d) return '';
  const parts = d.split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : d;
}

/** 卡片三态合并：DB 卡片（有采集数据的工具）装饰 enabled/installed；
 *  已停用或未安装且没有 DB 卡片的工具也补一张卡片展示 */
function mergeToolStates(dbCards: any[], states: any[]): any[] {
  const byTool = new Map(states.map((s: any) => [s.tool, s]));
  const out: any[] = [];
  const seen = new Set<string>();
  for (const c of dbCards) {
    const st = byTool.get(c.tool);
    out.push(st ? { ...c, ...st } : c);
    seen.add(c.tool);
  }
  for (const st of states) {
    // 启用且已安装的工具维持原状（无采集数据不展示，等首轮扫描）；未安装/已停用补展示
    if (seen.has(st.tool) || (st.enabled && st.installed !== false)) continue;
    out.push({
      tool: st.tool, sessions: 0, running: 0, lastActivity: 0,
      lastSessionTitle: '', lastSessionProject: '', lastSessionState: 'idle',
      ...st,
    });
  }
  return out;
}

// ========== 数据加载 ==========
async function loadStatus() {
  try { status.value = await API.radar.status(); } catch { /* 静默 */ }
}
async function loadDashboard() {
  // 三路并发拉取（仪表盘/断点续接/近 14 天活跃），互不阻塞
  const [d, resumeRes, usageRes] = await Promise.all([
    API.radar.dashboard().catch(() => null),
    API.radar.resume().catch(() => []),
    API.radar.usage(14).catch(() => null),
  ]);
  if (d) {
    // 卡片排序：先按固定默认顺序（常用工具在前），未列出的工具跟随其后；未安装的统一排到最后
    const TOOL_ORDER = ['claude-code', 'codex', 'opencode', 'pi', 'dsh', 'trae', 'qoder', 'zcode'];
    const rank = (c: any) => {
      const i = TOOL_ORDER.indexOf(c.tool);
      return (c.installed === false ? 1000 : 0) + (i === -1 ? 100 : i);
    };
    const merged = mergeToolStates(d.cards || [], d.toolStates || []);
    cards.value = [...merged].sort((a: any, b: any) => rank(a) - rank(b));
    sessions.value = d.sessions || [];
  }
  resumeCards.value = resumeRes || [];
  if (usageRes) usage.value = usageRes;
  usageLoaded.value = true;
}

// ========== 交互 ==========
function openSession(s: any) {
  router.push({ path: `/radar/session/${encodeURIComponent(s.tool)}/${encodeURIComponent(s.sessionId)}` });
}
async function scanNow() {
  scanning.value = true;
  try {
    await API.radar.scanNow();
    await Promise.all([loadStatus(), loadDashboard()]);
  } finally { scanning.value = false; }
}
// 存量补摘要：高价值但没摘要的历史会话排队提炼（串行执行，结果陆续出现在列表/详情页）
const backfilling = ref(false);
async function digestBackfill() {
  if (backfilling.value) return;
  backfilling.value = true;
  try {
    const r = await API.radar.digestBackfill();
    pendingStatus.value = r?.ok
      ? (r.count > 0 ? `已排队 ${r.count} 个会话，摘要提炼中…` : '没有待补的高价值会话')
      : '❌ ' + (r?.error || '补摘要失败');
    setTimeout(() => { pendingStatus.value = ''; }, 6000);
  } finally { backfilling.value = false; }
}
async function setEnabled(on: boolean) {
  toggling.value = true;
  try {
    const res = await API.radar.setEnabled(on);
    if (res?.status) status.value = res.status;
    else await loadStatus();
    if (on) await loadDashboard();
  } finally { toggling.value = false; }
}

function fmtClock(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 断点续接卡片日期：今年内只显示 MM-DD，跨年带年份 */
function fmtDay(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

// 实时状态推送（防抖合并刷新）
let eventTimer: number | undefined;
function onRadarEvent() {
  if (eventTimer) window.clearTimeout(eventTimer);
  eventTimer = window.setTimeout(() => { void loadDashboard(); }, 800);
}

// 审批/回合收口事件推送：页面通知（完成/失败/待审批）
// 待审批由事件推送进顶部栈；已决策/过期（TTL）会再推 approval.decided 把卡片收掉
function onApproverEvent(payload?: any) {
  onApproverNotice(payload);
}

let offRadarEvent: (() => void) | undefined;
let offApproverEvent: (() => void) | undefined;

onMounted(async () => {
  // 只注销本页自己的监听：removeAllListeners 会把 App 级 agent-runs store 注册的
  // approver:event 监听一起删掉，导致离开雷达页后开发对话再也收不到实时进展
  offRadarEvent = API.on('radar:event', onRadarEvent);
  offApproverEvent = API.on('approver:event', onApproverEvent);
  // 状态/服务/待审批并发拉取，减少打开页面时的串行等待
  const [, svc] = await Promise.all([
    loadStatus(),
    API.service.status().catch(() => null),
    hydratePendingNotices(),
  ]);
  feishuOn.value = !!svc?.feishu;
  if (status.value.enabled) await loadDashboard();
});
onUnmounted(() => {
  offRadarEvent?.();
  offApproverEvent?.();
  if (eventTimer) window.clearTimeout(eventTimer);
});
</script>

<style scoped>
.radar-view {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: 20px 24px 16px;
  box-sizing: border-box;
  gap: 14px;
}
.radar-view .content-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.radar-view h1 { font-size: 18px; font-weight: 600; margin: 0; }
.header-sub { font-size: 12.5px; margin-top: 4px; }
.header-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.collect-info { font-size: 11.5px; }

.header-sub code, .radar-off code {
  font-family: var(--font-mono);
  font-size: 11px;
  background: var(--hover);
  padding: 1px 5px;
  border-radius: 4px;
}

/* ===== 未开启引导 ===== */
.radar-off {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  text-align: center;
  padding: 40px;
}
.off-icon { color: var(--text-muted); opacity: 0.5; }
.radar-off h2 { font-size: 18px; margin: 0; color: var(--text-primary); }
.radar-off p { max-width: 560px; font-size: 13px; line-height: 1.7; margin: 0; }
.off-actions { display: flex; gap: 10px; margin-top: 8px; }

/* ===== 仪表盘滚动区 ===== */
.dashboard {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding-bottom: 8px;
}

/* ===== ① 工具卡片 ===== */
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 12px;
}
.grid-empty { grid-column: 1 / -1; text-align: center; padding: 24px; font-size: 13px; }
.tool-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tc-top { display: flex; align-items: center; gap: 9px; }
.tc-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
.tc-dot.run { background: var(--success); box-shadow: 0 0 0 3px var(--success-soft); animation: pulse 2s infinite; }
.tc-dot.just { background: var(--success); opacity: 0.75; }
.tc-dot.idle { background: var(--text-muted); opacity: 0.4; }
/* 已停用/未安装：更暗的灰点，不参与脉冲动画 */
.tc-dot.off, .tc-dot.notinstalled { background: var(--text-muted); opacity: 0.3; }
@keyframes pulse {
  0%, 100% { box-shadow: 0 0 0 3px var(--success-soft); }
  50% { box-shadow: 0 0 0 6px var(--success-soft); }
}
.tc-name { flex: 1; font-size: 14.5px; font-weight: 600; color: var(--text-primary); }
.tc-sub { font-size: 12px; }
/* 未安装/已停用卡片的「路径设置」快捷入口 */
.tc-setup {
  border: none;
  background: none;
  font: inherit;
  font-size: 11px;
  color: var(--primary);
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
}
.tc-setup:hover { text-decoration: underline; }
.tc-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 2px;
}
.tc-info {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.tc-time { font-family: var(--font-mono); font-size: 11.5px; color: var(--text-muted); flex-shrink: 0; }

/* ===== 分区通用 ===== */
.sec-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 10px;
}
.sec-more {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--text-muted);
  text-decoration: none;
  cursor: pointer;
}
.sec-more:hover { color: var(--primary); }
.sec-title .bar {
  width: 4px;
  height: 16px;
  border-radius: 2px;
  background: var(--primary);
  flex-shrink: 0;
}
.session-table {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}
.row-empty { padding: 22px; text-align: center; font-size: 12.5px; }

/* ===== ③ 断点续接卡片 ===== */
.sec-note { font-size: 11px; font-weight: 400; color: var(--text-muted); margin-left: 4px; }
.resume-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 10px;
}
.resume-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  padding: 11px 13px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  cursor: pointer;
  transition: background 0.12s;
}
.resume-card:hover { background: var(--hover); }
.rc-top { display: flex; align-items: center; gap: 8px; }
.rc-name { font-size: 13px; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rc-time { margin-left: auto; flex-shrink: 0; font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); }
.rc-body {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-all;
}
.rc-sub { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ===== ① 近 14 天活跃 ===== */
.usage-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 900px) { .usage-grid { grid-template-columns: minmax(0, 1fr); } }
.usage-block {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  padding: 12px 14px;
}
.ub-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-bottom: 8px; }
.ub-rows { display: flex; flex-direction: column; gap: 5px; }
.ub-row { display: flex; align-items: center; gap: 8px; }
.ub-date { width: 40px; flex-shrink: 0; font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); }
.ub-bar { flex: 1; height: 10px; background: var(--hover); border-radius: 5px; overflow: hidden; }
.ub-bar i { display: block; height: 100%; background: var(--primary); border-radius: 5px; transition: width 0.2s; }
.ub-num { width: 44px; flex-shrink: 0; text-align: right; font-family: var(--font-mono); font-size: 11px; color: var(--text-secondary); }
.ub-hours { display: flex; align-items: flex-end; gap: 3px; height: 56px; }
.ub-hour { flex: 1; height: 100%; display: flex; align-items: flex-end; }
.ub-hour i { display: block; width: 100%; background: var(--primary); opacity: 0.75; border-radius: 2px 2px 0 0; min-height: 2px; }
.ub-hour-axis { display: flex; justify-content: space-between; font-family: var(--font-mono); font-size: 10px; color: var(--text-muted); margin-top: 3px; }
/* 骨架态：同构占位 + 呼吸动画，数据到位后原位替换，版面不跳动 */
.ub-skeleton .ub-bar i,
.ub-skeleton.ub-hours .ub-hour i { background: var(--hover); animation: ub-breathe 1.4s ease-in-out infinite; }
@keyframes ub-breathe { 0%, 100% { opacity: 0.45; } 50% { opacity: 1; } }
.ub-tools { display: flex; flex-wrap: wrap; gap: 6px; }
.ub-tool {
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--hover);
  border-radius: 6px;
  padding: 2px 8px;
  font-variant-numeric: tabular-nums;
}

/* ===== ④ 会话表 ===== */
.session-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.12s;
}
.session-row:last-child { border-bottom: none; }
.session-row:hover { background: var(--hover); }
.sm-summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}
.sm-time { font-family: var(--font-mono); font-size: 11.5px; color: var(--text-muted); width: 70px; flex-shrink: 0; }
.sm-tool { display: flex; align-items: center; gap: 7px; font-weight: 600; color: var(--text-primary); min-width: 110px; flex-shrink: 0; white-space: nowrap; }
.sm-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.sm-dot.run { background: var(--primary); }
.sm-dot.idle { background: var(--text-muted); opacity: 0.45; }
.sm-title {
  flex: 1;
  min-width: 0;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sm-project {
  font-family: var(--font-mono);
  font-size: 11px;
  max-width: 200px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex-shrink: 0;
}
.sm-count { flex-shrink: 0; font-size: 11.5px; }
.tool-tag {
  font-size: 10px;
  font-family: var(--font-mono);
  background: var(--hover);
  color: var(--text-secondary);
  padding: 1px 5px;
  border-radius: 4px;
  flex-shrink: 0;
}

/* ===== 页面通知（应用顶部右侧浮动栈） ===== */
/* 固定在窗口顶部（标题栏 38px 下方），不随页面内容滚动。
   早前是 absolute + 锚在 .radar-view 上，雷达整体并入「今天」页后，
   通知会跟着版块掉到页面中部——这里改为相对视口定位。 */
.notice-stack {
  position: fixed;
  top: 46px;
  right: 22px;
  width: 380px;
  max-height: calc(100vh - 62px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 50;
}
.notice {
  border: 1px solid var(--border);
  border-left: 3px solid var(--success);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  animation: nt-drop 0.18s ease-out;
}
/* 自顶部滑入（与手机端顶部横幅一致的手感） */
@keyframes nt-drop {
  from { opacity: 0; transform: translateY(-10px); }
  to { opacity: 1; transform: none; }
}
.notice.fail { border-left-color: var(--danger); }
.notice.sent { border-left-color: var(--warning); }
.nt-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.nt-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nt-close {
  border: none;
  background: none;
  font: inherit;
  font-size: 15px;
  line-height: 1;
  color: var(--text-muted);
  cursor: pointer;
  padding: 0 2px;
  flex-shrink: 0;
}
.nt-close:hover { color: var(--text-primary); }
.nt-brief {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  word-break: break-all;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.nt-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.nt-input {
  flex: 1;
  min-width: 120px;
  font: inherit;
  font-size: 12px;
  padding: 5px 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--hover);
  color: var(--text-primary);
  outline: none;
}
.nt-input:focus { border-color: var(--primary); }
.nt-tip { font-size: 11.5px; }
.nt-tip.ok { color: var(--success); }
.nt-tip.err { color: var(--danger); }
.nt-tip-inline { font-size: 11px; }
.nt-clickable { cursor: pointer; }
.nt-clickable:hover { color: var(--primary); }

/* ===== 通知详情弹层 ===== */
.nt-modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
}
.nt-modal {
  width: min(720px, calc(100vw - 80px));
  max-height: min(680px, calc(100vh - 80px));
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-top: 3px solid var(--success);
  border-radius: 12px;
  box-shadow: 0 12px 48px rgba(0, 0, 0, 0.22);
  overflow: hidden;
}
.nt-modal.fail { border-top-color: var(--danger); }
.nt-modal-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 18px 10px;
}
.nt-modal-title {
  flex: 1;
  min-width: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text-primary);
}
.nt-modal-meta {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 0 18px 10px;
  border-bottom: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-muted);
}
.nt-meta-item { font-family: var(--font-mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 320px; }
.nt-modal-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 18px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.nt-sec-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); }
.nt-sec-err { color: var(--danger); }
.nt-task-full {
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--hover);
  border-radius: 8px;
  padding: 10px 12px;
}
.nt-detail-pre {
  margin: 0;
  padding: 10px 12px;
  background: var(--hover);
  border-radius: 8px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 320px;
  overflow-y: auto;
  color: var(--text-secondary);
}
.nt-detail-err { color: var(--danger); }
.nt-result-md { font-size: 13px; line-height: 1.75; color: var(--text-primary); word-break: break-word; }
.nt-result-md :deep(p) { margin: 0 0 10px; }
.nt-result-md :deep(p:last-child) { margin-bottom: 0; }
.nt-result-md :deep(h1), .nt-result-md :deep(h2), .nt-result-md :deep(h3), .nt-result-md :deep(h4) {
  font-size: 14px;
  margin: 14px 0 8px;
  color: var(--text-primary);
}
.nt-result-md :deep(ul), .nt-result-md :deep(ol) { margin: 4px 0 10px; padding-left: 22px; }
.nt-result-md :deep(li) { margin: 2px 0; }
.nt-result-md :deep(code) {
  font-family: var(--font-mono);
  font-size: 11.5px;
  background: var(--hover);
  padding: 1px 5px;
  border-radius: 4px;
}
.nt-result-md :deep(pre) {
  background: var(--hover);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  overflow-x: auto;
  margin: 8px 0 12px;
}
.nt-result-md :deep(pre code) { background: none; padding: 0; }
.nt-result-md :deep(blockquote) {
  margin: 8px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--border);
  color: var(--text-secondary);
}
.nt-result-md :deep(a) { color: var(--primary); }
.nt-result-md :deep(table) { border-collapse: collapse; margin: 8px 0 12px; font-size: 12px; }
.nt-result-md :deep(th), .nt-result-md :deep(td) { border: 1px solid var(--border); padding: 5px 10px; }
.nt-no-result { font-size: 12.5px; padding: 8px 0; }
.nt-followup-bar { display: flex; gap: 8px; margin-top: 6px; }
.nt-modal-actions { margin-top: 6px; }
</style>
