import { createRouter, createWebHashHistory } from 'vue-router';

const routes = [
  {
    path: '/',
    redirect: '/overview'
  },
  {
    // 查询页：原「对话」入口改为快速查询（本地检索 + AI 汇总答案），不再是 AI 对话框
    path: '/chat',
    name: 'Query',
    component: () => import('@/views/QueryView.vue')
  },
  {
    // 旧 AI 对话页：保留访问（历史 AI 会话），不再作为主导航入口
    path: '/chat/history',
    name: 'Chat',
    component: () => import('@/views/ChatView.vue')
  },
  {
    path: '/new',
    name: 'NewChat',
    component: () => import('@/views/NewChatView.vue')
  },
  {
    // 知识库：笔记 + AI 会话 + 问雷达 + 项目记忆 + 统一检索（原「笔记」菜单升级）
    path: '/knowledge',
    component: () => import('@/views/KnowledgeView.vue'),
    children: [
      { path: '', redirect: '/knowledge/overview' },
      {
        // 知识库概览：完整雷达仪表盘（工具卡片/断点续接/最近活跃会话/用量统计/审批通知栈）
        path: 'overview',
        name: 'KnowledgeOverview',
        component: () => import('@/views/AgentRadarView.vue')
      },
      {
        path: 'search',
        name: 'KnowledgeSearch',
        component: () => import('@/views/UnifiedSearchView.vue')
      },
      {
        path: 'notes',
        name: 'KnowledgeNotes',
        component: () => import('@/views/NotesView.vue')
      },
      {
        // 会话档案：雷达沉淀的全部对话记录（筛选/搜索/分页浏览）
        path: 'sessions',
        name: 'KnowledgeSessions',
        component: () => import('@/views/RadarAllView.vue')
      },
      {
        // 项目记忆：雷达蒸馏的项目档案（AI活动/项目/*.md）
        path: 'memory',
        name: 'KnowledgeMemory',
        component: () => import('@/views/ProjectMemoryView.vue')
      },
    ]
  },
  {
    // 问雷达已并入侧栏「查询」页（/chat），旧入口重定向并保留 query
    path: '/knowledge/ask',
    redirect: (to) => ({ path: '/chat', query: to.query })
  },
  {
    // 旧「笔记」入口重定向到知识库（保留 query：概览页跳转带 lib/file）
    path: '/notes',
    redirect: (to) => ({ path: '/knowledge/notes', query: to.query })
  },
  {
    // MCP 数据源（新模块）：配置 / 域浏览 / AI 分类
    path: '/sources',
    name: 'Sources',
    component: () => import('@/views/SourcesView.vue')
  },
  {
    // 旧数据页已退役（2026-11-21 data_center 通用层整体移除），旧入口一律重定向
    path: '/data',
    redirect: '/sources'
  },
  {
    path: '/data-module',
    redirect: '/sources'
  },

  {
    path: '/planner',
    name: 'Planner',
    component: () => import('@/views/PlannerView.vue')
  },
  {
    // 事项页：待办与提醒 + 工单合并为一个入口（旧路由重定向过来）
    path: '/items',
    name: 'Items',
    component: () => import('@/views/ItemsView.vue')
  },
  {
    path: '/reminders',
    redirect: '/items'
  },
  {
    path: '/tickets',
    redirect: '/items'
  },
  {
    path: '/task/:id',
    name: 'TaskDetail',
    component: () => import('@/views/TaskDetailView.vue')
  },
  {
    path: '/tools',
    name: 'Tools',
    component: () => import('@/views/ToolsView.vue')
  },
  {
    path: '/overview',
    name: 'Overview',
    component: () => import('@/views/OverviewView.vue')
  },
  {
    // 雷达仪表盘已整体搬进知识库概览页，旧入口重定向
    path: '/radar',
    redirect: '/knowledge/overview'
  },
  {
    path: '/radar/ask',
    redirect: (to) => ({ path: '/chat', query: to.query })
  },
  {
    // 会话档案已并入知识库，旧入口重定向
    path: '/radar/all',
    redirect: '/knowledge/sessions'
  },
  {
    path: '/radar/session/:tool/:sessionId',
    name: 'RadarSession',
    component: () => import('@/views/RadarSessionView.vue')
  },
  {
    // 摘要详情页：从会话档案「摘要」视图卡片进入，整页专注阅读单条摘要
    path: '/radar/summary/:tool/:sessionId',
    name: 'RadarSummary',
    component: () => import('@/views/RadarSummaryView.vue')
  },
  {
    path: '/config',
    name: 'Config',
    component: () => import('@/views/ConfigView.vue')
  },
  {
    path: '/log',
    name: 'Log',
    component: () => import('@/views/LogView.vue')
  },
  {
    path: '/help',
    name: 'Help',
    component: () => import('@/views/HelpView.vue')
  }
];

const router = createRouter({
  history: createWebHashHistory(),
  routes
});

export default router;
