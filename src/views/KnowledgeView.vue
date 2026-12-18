<!--
  KnowledgeView —— 知识库容器页
  左侧一级菜单「知识库」的落地页：顶部 tab 导航 + 子视图（概览/统一检索/笔记/AI 会话/问雷达/记忆）。
  概览承载完整雷达仪表盘（含审批通知栈，唯一入口）；其余子页复用现有视图组件。
  AI 会话以会话摘要为主、原始对话为辅；记忆页承载长期记忆与蒸馏档案。
  旧入口 /notes、/radar、/radar/all、/radar/ask 已重定向到这里。
-->
<template>
  <div class="page knowledge-view">
    <!-- tab 导航行 -->
    <nav class="kb-tabs">
      <router-link
        v-for="t in tabs"
        :key="t.path"
        :to="t.path"
        class="kb-tab"
        :class="{ on: isActive(t.path) }"
      >
        <AppIcon :name="t.icon" :size="14" />{{ t.label }}
      </router-link>
    </nav>

    <!-- 子视图（笔记页是满高布局，交给 flex 撑开） -->
    <div class="kb-body">
      <router-view />
    </div>
  </div>
</template>

<script setup lang="ts">
import { useRoute } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';

const route = useRoute();

const tabs = [
  { path: '/knowledge/overview', label: '概览', icon: 'radar' },
  { path: '/knowledge/search', label: '统一检索', icon: 'search' },
  { path: '/knowledge/notes', label: '笔记', icon: 'library' },
  { path: '/knowledge/sessions', label: 'AI 会话', icon: 'message-square' },
  { path: '/knowledge/ask', label: '问雷达', icon: 'zap' },
  { path: '/knowledge/memory', label: '记忆', icon: 'archive' },
];

// 会话详情页不在 tab 上，但语义属于知识库，保持「AI 会话」tab 高亮
const isActive = (path: string) => {
  if (path === '/knowledge/sessions' &&
      (route.path.startsWith('/radar/session/') || route.path.startsWith('/radar/summary/'))) return true;
  return route.path === path || route.path.startsWith(path + '/');
};
</script>

<style scoped>
.knowledge-view {
  display: flex;
  flex-direction: column;
  padding: 12px 16px 14px;
}

/* ========== tab 导航 ========== */
.kb-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 12px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border);
  padding-bottom: 8px;
}
.kb-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  border-radius: 7px;
  font-size: 13px;
  color: var(--text-secondary);
  text-decoration: none;
  transition: background 0.15s, color 0.15s;
}
.kb-tab:hover { background: var(--hover); color: var(--text-primary); }
.kb-tab.on { background: var(--primary-soft); color: var(--primary); font-weight: 600; }

/* ========== 子视图区域 ========== */
.kb-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.kb-body > :deep(*) { flex: 1; min-height: 0; }
</style>
