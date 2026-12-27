import { createRouter, createWebHashHistory } from 'vue-router';

const routes = [
  {
    // 首页 = 今天（昨日回顾 · 今日重点 · 统一输入）；速查等历史页按需通过全局入口进入
    path: '/',
    redirect: '/overview'
  },
  {
    // 对话中心：纯对话 / 回答存为笔记 / 项目对话（按项目分组）/ 派发任务（?view=dispatch）/ 自动任务
    path: '/chat',
    name: 'Chat',
    component: () => import('@/views/ChatView.vue')
  },
  {
    // 旧运行页地址兼容：/runs/:id 并入项目页（?run=id），在右侧详情区展示开发对话
    path: '/runs/:id',
    redirect: (to) => ({ path: '/project', query: { run: String(to.params.id || '') } })
  },
  {
    // 旧对话历史路径兼容
    path: '/chat/history',
    redirect: (to) => ({ path: '/chat', query: to.query })
  },
  {
    // 速查页：快速查知识库 + AI 汇总答案与来源（不新建任务；原「问雷达」已并入此处）
    path: '/query',
    name: 'Query',
    component: () => import('@/views/QueryView.vue')
  },
  {
    path: '/new',
    name: 'NewChat',
    component: () => import('@/views/NewChatView.vue')
  },
  {
    // 项目（工作区 = 真实项目的代码目录）：登记簿；每个项目的真实对话时间线在详情页。
    // 知识库负责「记得」，项目负责「动手」——在工作区目录里跑 pi 的项目对话与飞书路由在后续阶段接入。
    path: '/project',
    name: 'Project',
    component: () => import('@/views/ProjectListView.vue')
  },
  {
    path: '/project/:id',
    name: 'ProjectDetail',
    component: () => import('@/views/ProjectDetailView.vue')
  },
  {
    // 远程开发并入「对话」页的「派发任务」（不再单独占页面）；旧路径重定向过去
    path: '/dev',
    redirect: (to) => ({ path: '/chat', query: { ...to.query, view: 'dispatch' } })
  },
  {
    // 审批并入「事项」页（不做独立菜单）；旧路径重定向到事项页审核区
    path: '/approvals',
    redirect: '/items'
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
    // 问雷达 / 统一查询已并入侧栏「速查」页（/query），旧入口重定向并保留 query
    path: '/knowledge/ask',
    redirect: (to) => ({ path: '/query', query: to.query })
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
    // 任务中心已并入「对话」（/chat）：任务会话出现在对话列表，定时任务在对话里管理
    path: '/planner',
    redirect: '/chat'
  },
  {
    // 工单与审批页：只保留工单与智能体审批（待办移到独立待办清单页 /todos）
    path: '/items',
    name: 'Items',
    component: () => import('@/views/ItemsView.vue')
  },
  {
    // 独立待办页：本地待办 + 笔记库提炼的待办 / 循环待办（从今天页拆出，今天页不再等待笔记库扫描）
    path: '/todos',
    name: 'Todos',
    component: () => import('@/views/TodosView.vue')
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
    redirect: (to) => ({ path: '/query', query: to.query })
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
