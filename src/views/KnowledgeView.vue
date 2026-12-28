<!--
  KnowledgeView —— 档案容器页（路由 /knowledge）
  AI 自动沉淀的两类资料：AI 会话 + 项目记录（原「记忆」）。
  手写内容在独立顶层页「笔记」（/notes），本机工具监控在独立顶层页「雷达」（/radar）。
  AI 会话以会话摘要为主、原始对话为辅；项目记录页承载长期记忆与蒸馏档案。
  原「问雷达」「检索」已并入「速查」页（/query）与全局 Ctrl+K，旧入口重定向。
-->
<template>
  <div class="page knowledge-view">
    <div class="kb-head">
      <h1 class="kb-title">档案</h1>
      <span class="kb-sub">AI 自动沉淀的会话摘要与项目记录</span>
    </div>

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

    <!-- 子视图 -->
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
  { path: '/knowledge/sessions', label: 'AI 会话', icon: 'message-square' },
  { path: '/knowledge/memory', label: '项目记录', icon: 'archive' },
];

// 会话详情页不在 tab 上，但语义属于档案，保持「AI 会话」tab 高亮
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

.kb-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 8px;
  flex-shrink: 0;
}
.kb-title {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  color: var(--text-primary);
}
.kb-sub {
  font-size: 12px;
  color: var(--text-muted);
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
