<template>
  <div class="app-root">
    <div
      v-if="isElectron"
      class="titlebar"
      :class="{ 'is-mac': isMac }"
      @dblclick="onTitlebarDblclick"
    >
      <template v-if="!isMac">
        <div class="tb-brand">
          <span class="tb-mark">⛵</span>
          <span class="tb-text"><b>MengTide</b><small>梦涛 · 个人 AI 工作台</small></span>
        </div>
        <div class="tb-spacer"></div>
        <router-link to="/help" class="tb-link" title="帮助">
          <AppIcon name="circle-help" :size="15" />
        </router-link>
        <div class="tb-controls">
          <button class="tb-btn" title="最小化" @click="minimizeWindow">
            <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5h10" stroke="currentColor" stroke-width="1" /></svg>
          </button>
          <button class="tb-btn" :title="isMaximized ? '还原' : '最大化'" @click="toggleMaximize">
            <svg v-if="!isMaximized" width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1" /></svg>
            <svg v-else width="10" height="10" viewBox="0 0 10 10">
              <rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1" />
              <path d="M2.5 2.5v-2h7v7h-2" fill="none" stroke="currentColor" stroke-width="1" />
            </svg>
          </button>
          <button class="tb-btn close" title="关闭" @click="closeWindow">
            <svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" stroke-width="1" /></svg>
          </button>
        </div>
      </template>
    </div>
    <div class="app-container">
      <main class="main-content">
        <!-- 无左侧菜单：除首页外的页面顶部保留极简返回条（首页 / 全部入口 / 主题 / 设置） -->
        <div v-if="showMiniNav" class="mini-nav">
          <router-link to="/overview" class="mn-home" title="返回首页">
            <AppIcon name="home" :size="14" /><span>首页</span>
          </router-link>
          <span class="mn-spacer"></span>
          <button class="mn-entry" type="button" title="全局入口（Ctrl+K）" @click="openCommandPalette()">
            <AppIcon name="search" :size="13" /><span>全部入口</span><kbd>Ctrl K</kbd>
          </button>
          <button class="mn-icon" type="button" :title="isDark ? '切换到浅色模式' : '切换到暗色模式'" @click="toggleTheme">
            <AppIcon :name="isDark ? 'sun' : 'moon'" :size="14" />
          </button>
          <router-link to="/config" class="mn-icon" title="设置"><AppIcon name="settings" :size="14" /></router-link>
        </div>
        <div class="route-shell">
          <router-view />
        </div>
      </main>
    </div>
    <WelcomeGuide v-if="showWelcome" @close="showWelcome = false" />
    <PromptDialog />
    <!-- 全局通知：待审批 / 计划待确认 / 等你回答 / 任务完成，用户不在对应开发对话里时也在任意页面可见 -->
    <div v-if="globalPending.length || globalTaskNotices.length || agentRuns.reviewNotices.length" class="gnotice-stack">
      <div v-for="n in globalPending" :key="n.key" class="gnotice" :class="'is-' + n.kind">
        <div class="gn-head">
          <span class="gn-tag">{{ n.tag }}</span>
          <span class="gn-title" :title="n.title">{{ n.title }}</span>
        </div>
        <div class="gn-brief" :title="n.brief">{{ n.brief }}</div>
        <div class="gn-actions">
          <template v-if="n.kind === 'approval' && n.approval">
            <button class="btn btn-primary btn-sm" :disabled="!!pendingActionKey" @click="decideGlobal(n.approval.id, 'allow_once')">允许一次</button>
            <button class="btn btn-secondary btn-sm" :disabled="!!pendingActionKey" @click="decideGlobal(n.approval.id, 'allow_session')">本会话放行</button>
            <button class="btn btn-danger btn-sm" :disabled="!!pendingActionKey" @click="decideGlobal(n.approval.id, 'deny')">拒绝</button>
          </template>
          <template v-else-if="n.kind === 'plan' && n.plan">
            <button class="btn btn-primary btn-sm" :disabled="!!pendingActionKey" @click="planGlobal(n.plan, true)">批准并执行</button>
            <button class="btn btn-secondary btn-sm" :disabled="!!pendingActionKey" @click="planGlobal(n.plan, false)">不批准，继续完善</button>
          </template>
          <template v-else-if="n.kind === 'question'">
            <button class="btn btn-primary btn-sm" @click="openKnownSession(n.sid)">前往回答</button>
          </template>
          <button class="gn-link gn-open" title="在工作区打开该开发对话" @click="openKnownSession(n.sid)">打开对话 ›</button>
        </div>
        <div v-if="pendingErrors[n.key]" class="gn-error">{{ pendingErrors[n.key] }}</div>
      </div>
      <div v-for="n in globalTaskNotices" :key="n.id" class="gnotice is-task" :class="{ fail: !n.ok }">
        <div class="gn-head">
          <span class="gn-title" :title="n.title">{{ n.title }}</span>
          <button class="gn-close" title="关闭" @click="agentRuns.dismissTaskNotice(n.id)">×</button>
        </div>
        <div v-if="n.brief" class="gn-brief" :title="n.brief">{{ n.brief }}</div>
        <div v-if="agentRuns.sessions[n.sessionId]" class="gn-actions">
          <button class="btn btn-secondary btn-sm" @click="openKnownSession(n.sessionId)">打开对话</button>
        </div>
      </div>
      <!-- 待验收工作项：开发执行成功后自动提醒，点「去验收」直达工作项详情 -->
      <div v-for="n in agentRuns.reviewNotices" :key="n.id" class="gnotice is-review">
        <div class="gn-head">
          <span class="gn-tag gn-tag-review">待验收</span>
          <span class="gn-title" :title="n.title">{{ n.title }}</span>
          <button class="gn-close" title="关闭" @click="agentRuns.dismissReviewNotice(n.id)">×</button>
        </div>
        <div class="gn-brief">开发任务已完成，工作项已自动转为「待验收」<template v-if="n.projectName"> · {{ n.projectName }}</template></div>
        <div class="gn-actions">
          <button class="btn btn-primary btn-sm" @click="agentRuns.openWorkItem(n.workItemId)">去验收</button>
          <button class="gn-link" @click="agentRuns.dismissReviewNotice(n.id)">稍后处理</button>
        </div>
      </div>
    </div>
    <!-- 全局悬浮入口：有智能体在跑（或等审批）且不在项目开发对话时固定右下角，点开进入项目页开发对话 -->
    <button v-if="!onRunPage && agentRuns.runningCount > 0" class="run-dock" title="打开最近运行中的智能体" @click="agentRuns.openLatestRunning()">
      <i class="run-dock-dot"></i>
      <span>智能体运行中</span>
      <b>{{ agentRuns.runningCount }}</b>
    </button>
    <!-- 全局入口：Ctrl+K / 今天页头「全部入口」/ 非今天页顶部返回条，找页面、笔记、会话、项目或直接问 AI -->
    <CommandPalette />
    <!-- 全局快速记笔记（Ctrl+Shift+N / 命令面板 / 笔记页 / 首页记笔记模式） -->
    <QuickNoteModal />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from './components/AppIcon.vue';
import WelcomeGuide from './components/WelcomeGuide.vue';
import PromptDialog from './components/PromptDialog.vue';
import CommandPalette from './components/CommandPalette.vue';
import QuickNoteModal from './components/QuickNoteModal.vue';
import { initTheme, toggleTheme, useTheme } from './composables/theme';import { openCommandPalette } from './composables/command-palette';
import { openQuickNote } from './composables/quick-note';
import { startBackgroundWarmup } from './composables/warmup';
import { useAgentRunsStore } from './stores/agent-runs';
import type { AgentRunApproval, AgentRunPlan } from './stores/agent-runs';

const route = useRoute();
const router = useRouter();
const theme = useTheme();
const isDark = computed(() => theme.value === 'dark');
const isMac = window.electronAPI ? window.electronAPI.platform === 'darwin' : false;
const isElectron = !!window.electronAPI;
const isMaximized = ref(false);
const showWelcome = ref(false);
const agentRuns = useAgentRunsStore();
// 只有「今天」页是首页，不需要顶部返回条；其他页面统一保留回首页 + 全局入口
const showMiniNav = computed(() => route.path !== '/' && route.path !== '/overview');
const onRunPage = computed(() => route.path === '/project' && !!route.query.run);
// 雷达页自带顶部通知栈（外部会话审批 / 任务完成），全局栈在雷达页不再重复这两类；计划/提问雷达不展示，仍由全局栈兜底
const onRadarPage = computed(() => route.path === '/radar');
const viewedSessionId = computed(() => (onRunPage.value ? String(route.query.run || agentRuns.openId || '') : ''));

interface GlobalPendingNotice {
  key: string;
  kind: 'approval' | 'plan' | 'question';
  tag: string;
  sid: string;
  title: string;
  brief: string;
  approval?: AgentRunApproval;
  plan?: AgentRunPlan;
}
function noticeDir(sid: string, fallback?: string): string {
  const cwd = String(fallback || agentRuns.sessions[sid]?.cwd || '').replace(/[\\/]+$/, '');
  return cwd.split(/[\\/]/).pop() || cwd || '工作区';
}
/** 挂在全局通知栈里的待处理交互（审批 / 计划 / 提问）：当前正在看的那条开发对话由面板内联展示，不重复弹 */
const globalPending = computed<GlobalPendingNotice[]>(() => {
  const out: GlobalPendingNotice[] = [];
  const viewed = viewedSessionId.value;
  const skipApprovals = onRadarPage.value;
  const sids = new Set<string>([
    ...Object.keys(agentRuns.approvals),
    ...Object.keys(agentRuns.plans),
    ...Object.keys(agentRuns.questions),
  ]);
  for (const sid of sids) {
    if (sid && sid === viewed) continue;
    if (!skipApprovals) {
      for (const a of agentRuns.approvals[sid] || []) {
        out.push({
          key: `ap-${a.id}`,
          kind: 'approval',
          tag: '待审批',
          sid,
          title: `${a.tool || '权限请求'}${a.agent ? ' · ' + a.agent : ''}`,
          brief: [noticeDir(sid, a.cwd), a.inputSummary || a.detail]
            .filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim().slice(0, 180),
          approval: a,
        });
      }
    }
    for (const p of agentRuns.plans[sid] || []) {
      out.push({
        key: `plan-${p.pid}`,
        kind: 'plan',
        tag: '等你确认计划',
        sid,
        title: `执行计划 · ${noticeDir(sid)}`,
        brief: String(p.plan || '').replace(/\s+/g, ' ').trim().slice(0, 180),
        plan: p,
      });
    }
    for (const q of agentRuns.questions[sid] || []) {
      const first = q.questions[0];
      const qTitle = first?.question || first?.header || 'Claude 需要你选择';
      const all = q.questions.map((it) => it.question || it.header).filter(Boolean).join(' / ');
      out.push({
        key: `q-${q.qid}`,
        kind: 'question',
        tag: '等你回答',
        sid,
        title: qTitle,
        brief: [
          noticeDir(sid),
          q.questions.length > 1 ? `共 ${q.questions.length} 题` : '',
          all !== qTitle ? all : '',
        ].filter(Boolean).join(' · ').slice(0, 180),
      });
    }
  }
  return out;
});
/** 回合完成 / 失败通知（雷达页自带通知栈，不重复） */
const globalTaskNotices = computed(() => {
  if (onRadarPage.value) return [];
  const viewed = viewedSessionId.value;
  return agentRuns.taskNotices.filter((n) => !viewed || n.sessionId !== viewed);
});
const pendingActionKey = ref('');
const pendingErrors = ref<Record<string, string>>({});
async function decideGlobal(id: string, decision: 'allow_once' | 'allow_session' | 'deny') {
  if (pendingActionKey.value) return;
  const key = `ap-${id}`;
  pendingActionKey.value = key;
  delete pendingErrors.value[key];
  try {
    const res = await agentRuns.decide(id, decision);
    if (!res?.ok) pendingErrors.value[key] = res?.error || '审批操作失败';
  } finally {
    pendingActionKey.value = '';
  }
}
async function planGlobal(plan: AgentRunPlan, allow: boolean) {
  if (pendingActionKey.value) return;
  const key = `plan-${plan.pid}`;
  pendingActionKey.value = key;
  delete pendingErrors.value[key];
  try {
    const res = await agentRuns.devAction({ act: allow ? 'dev_plan_ok' : 'dev_plan_no', pid: plan.pid, sid: plan.sessionId });
    if (!res?.ok) pendingErrors.value[key] = res?.error || res?.message || '操作失败';
  } finally {
    pendingActionKey.value = '';
  }
}
function openKnownSession(sid: string) {
  if (!sid) return;
  agentRuns.openSession(sid);
}

initTheme();

function minimizeWindow() { window.electronAPI?.win.minimize(); }
async function toggleMaximize() { await window.electronAPI?.win.toggleMaximize(); }
function closeWindow() { window.electronAPI?.win.close(); }
function onTitlebarDblclick() { if (!isMac) toggleMaximize(); }

// 全局快捷键：Ctrl+N 新建对话（原侧栏承载，去掉左侧菜单后放到应用壳层）
// Ctrl+Shift+N 快速记笔记（全局弹窗，不跳页）
function onGlobalKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
    e.preventDefault();
    openQuickNote();
    return;
  }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && (e.key === 'n' || e.key === 'N')) {
    e.preventDefault();
    router.push({ path: '/project', query: { id: 'notes' } });
  }
}

onMounted(async () => {
  document.addEventListener('keydown', onGlobalKeydown);
  // 智能体运行会话：订阅 approver:event 并补拉已有会话（窗口关着也持续累积，徽标/项目页可见）
  try { agentRuns.bind(); } catch {}
  if (isElectron && !isMac) {
    try { isMaximized.value = await window.electronAPI.win.isMaximized(); } catch {}
    window.electronAPI.on('win:maximized', (v: boolean) => { isMaximized.value = !!v; });
  }
  try {
    const res = await window.electronAPI.app.firstRun();
    showWelcome.value = !!(res && res.firstRun);
  } catch { showWelcome.value = false; }
  // 首屏（今天）之后再在后台预热知识库/事项/任务页数据，首次切换页面无需等待
  try { startBackgroundWarmup(window.electronAPI); } catch {}
});

onUnmounted(() => {
  document.removeEventListener('keydown', onGlobalKeydown);
});
</script>

<style scoped>
.app-root {
  display: flex;
  flex-direction: column;
  height: 100vh;
  overflow: hidden;
}

.titlebar {
  flex-shrink: 0;
  height: 38px;
  background: var(--bg-sidebar);
  -webkit-app-region: drag;
  -webkit-user-select: none;
  user-select: none;
  display: flex;
  align-items: center;
}

/* 品牌区（从侧栏上移，样式与侧栏 brand 保持一致；左缩进对齐侧栏：10px 侧栏内边距 + 6px 品牌内边距） */
.tb-brand {
  display: flex;
  align-items: center;
  gap: 9px;
  padding-left: 16px;
  flex-shrink: 0;
}

.tb-mark {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: linear-gradient(135deg, #0ea5e9, #2563eb);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 13px;
  line-height: 1;
  font-family: "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif;
  box-shadow: 0 3px 10px rgba(37, 99, 235, .25);
}

.tb-text b { display: block; font-size: 13px; font-weight: 600; line-height: 1.25; color: var(--text-primary); }
.tb-text small { display: block; font-size: 11px; color: var(--text-muted); line-height: 1.3; }

.tb-spacer {
  flex: 1;
  height: 100%;
}

/* 帮助入口（从侧栏底部上移，位于窗口按钮左侧） */
.tb-link {
  width: 36px;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary);
  -webkit-app-region: no-drag;
}

.tb-link:hover {
  background: rgba(128, 128, 128, 0.15);
  color: var(--text-primary);
}

/* 顶栏图标类控件不需要焦点外框（点击后会残留一圈系统强调色描边） */
.tb-link:focus,
.tb-link:focus-visible,
.tb-btn:focus,
.tb-btn:focus-visible {
  outline: none;
}

.tb-controls {
  display: flex;
  height: 100%;
  -webkit-app-region: no-drag;
}

.tb-btn {
  width: 46px;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  padding: 0;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}

.tb-btn:hover {
  background: rgba(128, 128, 128, 0.15);
  color: var(--text-primary);
}

.tb-btn.close:hover {
  background: #e81123;
  color: #fff;
}

.app-container {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.main-content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-main);
}

/* 页面承载区：占满 mini-nav 以下空间，子页面 height:100% / flex:1 都按实际高度计算 */
.route-shell {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* ========== 非首页的极简返回条 ========== */
.mini-nav {
  flex-shrink: 0;
  height: 38px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 14px;
  background: var(--bg-sidebar);
  border-bottom: 1px solid var(--border);
  box-sizing: border-box;
}
.mn-home {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 8px;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  text-decoration: none;
  transition: all 0.15s;
}
.mn-home:hover { background: var(--primary-soft); color: var(--primary); }
.mn-entry {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text-muted);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.15s;
}
.mn-entry:hover { border-color: var(--primary); color: var(--primary); }
.mn-entry kbd {
  font-family: var(--font-mono);
  font-size: 9.5px;
  padding: 1px 4px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--bg-main);
  color: var(--text-muted);
}
.mn-spacer { flex: 1; }
.mn-icon {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  text-decoration: none;
  transition: all 0.15s;
}
.mn-icon:hover { background: var(--hover); color: var(--text-primary); }

/* 全局悬浮入口：智能体运行中（不在项目开发对话时显示），点开进入项目页开发对话 */
.run-dock {
  position: fixed; right: 18px; bottom: 18px; z-index: 180;
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 12px; border-radius: 999px; cursor: pointer;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-primary);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.16);
  font-size: 12px;
}
.run-dock:hover { border-color: var(--primary); background: var(--primary-soft); }
.run-dock b { font-size: 11px; padding: 0 5px; border-radius: 999px; background: var(--primary); color: #fff; }
.run-dock-dot {
  width: 7px; height: 7px; border-radius: 50%; background: var(--warning);
  animation: run-dock-pulse 1.4s ease-in-out infinite;
}
@keyframes run-dock-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }

/* 全局通知栈：待审批 / 计划确认 / 等你回答 / 任务完成（右下角，位于运行入口上方，任意页面可见） */
.gnotice-stack {
  position: fixed; right: 18px; bottom: 62px; z-index: 190;
  width: 380px; max-width: calc(100vw - 36px);
  max-height: calc(100vh - 110px); overflow-y: auto;
  display: flex; flex-direction: column; gap: 8px;
}
.gnotice {
  border: 1px solid var(--border);
  border-left: 4px solid var(--warning);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  padding: 10px 12px;
  display: flex; flex-direction: column; gap: 6px;
  animation: gn-in 0.18s ease-out;
}
@keyframes gn-in { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
.gnotice.is-approval { border-left-color: var(--warning); }
.gnotice.is-plan, .gnotice.is-question { border-left-color: #7c3aed; }
.gnotice.is-task { border-left-color: var(--success); }
.gnotice.is-task.fail { border-left-color: var(--danger); }
.gnotice.is-review { border-left-color: var(--primary); }
.gnotice.is-review .gn-tag-review { background: color-mix(in srgb, var(--primary) 14%, transparent); color: var(--primary); }
.gn-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.gn-tag {
  flex-shrink: 0; font-size: 10.5px; font-weight: 600; line-height: 1;
  padding: 3px 6px; border-radius: 5px;
  background: rgba(217, 119, 6, 0.14); color: #b45309;
}
.gnotice.is-plan .gn-tag, .gnotice.is-question .gn-tag { background: rgba(124, 58, 237, 0.12); color: #6d28d9; }
.gn-title {
  flex: 1; min-width: 0; font-size: 12.5px; font-weight: 600; color: var(--text-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.gn-close {
  border: none; background: none; color: var(--text-muted); font: inherit;
  font-size: 16px; line-height: 1; cursor: pointer; padding: 0 2px; flex-shrink: 0;
}
.gn-close:hover { color: var(--text-primary); }
.gn-brief {
  font-size: 12px; line-height: 1.5; color: var(--text-secondary); word-break: break-word;
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}
.gn-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.gn-link {
  border: none; background: none; color: var(--primary); font: inherit; font-size: 12px;
  cursor: pointer; padding: 2px 0; margin-left: auto;
}
.gn-link:hover { text-decoration: underline; }
.gn-error { font-size: 11.5px; color: var(--danger); }
</style>
