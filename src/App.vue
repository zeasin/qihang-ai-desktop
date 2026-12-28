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
          <span class="tb-mark"><AppIcon name="sailboat" :size="15" /></span>
          <span class="tb-text"><b>启航</b><small>AI 工作台</small></span>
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
    router.push('/new');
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
  border-radius: 8px;
  background: var(--primary);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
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
</style>
