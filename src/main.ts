import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import './styles/global.css';

// 纯浏览器 dev 预览垫片：npm run dev:web（不开 Electron）时提供示例数据，
// 便于 UI 开发调试；打包与 Electron 运行完全不受影响。
if (import.meta.env.DEV && !(window as any).electronAPI) {
  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const isoH = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  const fixtureEvents: Record<string, Function[]> = {};
  const fixture = {
    platform: 'win32',
    app: { firstRun: async () => ({ firstRun: false }), version: async () => '0.9.0' },
    kb: {
      list: async () => [
        { id: 1, name: '旗舰店运营', dir: 'C:/demo/notes', is_default: 1 },
        { id: 2, name: '供应链', dir: 'C:/demo/supply', is_default: 0 },
      ],
      getDefault: async () => ({ id: 1, name: '旗舰店运营', dir: 'C:/demo/notes' }),
      setDefault: async () => ({}),
    },
    service: { status: async () => ({ feishu: true, scheduler: true, radar: true }) },
    radar: (() => {
      const tools = [
        { tool: 'zcode', label: 'ZCode' }, { tool: 'claude-code', label: 'Claude Code' },
        { tool: 'codex', label: 'Codex' }, { tool: 'opencode', label: 'OpenCode' },
        { tool: 'qoder', label: 'Qoder' }, { tool: 'trae', label: 'Trae' },
        { tool: 'dsh', label: 'DSH' }, { tool: 'pi', label: 'Pi' },
        { tool: 'mcode', label: 'MiniMax Code' },
        { tool: 'autoclaw', label: 'AutoClaw' },
        { tool: 'stepcode', label: 'StepCode' },
      ];
      const sessions = tools.flatMap((t, i) => Array.from({ length: 3 }, (_, j) => ({
        tool: t.tool, sessionId: `${t.tool}-s${j}`, title: `${t.label} 示例会话 ${j + 1}`,
        projectDir: 'D:/demo/project', messageCount: 6 + i + j, actual_count: 6 + i + j,
        sourceUpdatedAt: Date.now() - (i * 3 + j) * 3600_000,
        state: i === 0 && j === 0 ? 'running' : 'idle', frozen: 0, missingSince: 0,
      })));
      return {
        status: async () => ({ enabled: true, running: true, dataDir: 'C:/demo/radar', collectors: tools.map((t) => t.tool), allTools: tools.map((t) => t.tool), lastRound: null, stats: { sessions: sessions.length, messages: 128, running: 1, activeToday: 5 } }),
        dashboard: async () => ({
          cards: tools.map((t, i) => ({
            tool: t.tool, sessions: 3, running: i === 0 ? 1 : 0,
            lastActivity: Date.now() - i * 1800_000,
            lastSessionTitle: i === 0 ? 'AgentHub监控智能体对话存入数据库研究' : '',
            lastSessionProject: 'D:/projects/qihang-ai-desktop',
            lastSessionState: i === 0 ? 'running' : 'idle',
          })),
          events: [0, 1, 2, 3, 4].flatMap((i) => [
            { tool: 'zcode', sessionId: 'zcode-s0', state: 'running', ts: Date.now() - i * 600_000 - 60_000, title: 'AgentHub监控智能体对话存入数据库研究' },
            { tool: 'zcode', sessionId: 'zcode-s0', state: 'idle', ts: Date.now() - i * 600_000, title: 'AgentHub监控智能体对话存入数据库研究' },
          ]),
          sessions: sessions.slice(0, 10),
          stats: { sessions: sessions.length, messages: 128, running: 1, activeToday: 5 },
          lastRound: null,
        }),
        setEnabled: async (v: any) => ({ ok: true }),
        scanNow: async () => ({ ok: true }),
        toolStats: async () => tools.map((t, i) => ({ tool: t.tool, sessions: 3, running: i === 0 ? 1 : 0, lastActivity: Date.now() - i * 3600_000 })),
        sessions: async (opts: any = {}) => {
          const rows = opts.tool ? sessions.filter((s) => s.tool === opts.tool) : sessions;
          return { total: rows.length, rows };
        },
        messages: async (_tool: string, sessionId: string) => ({
          ok: true,
          rows: sessionId === 'zcode-s0' ? [
            { seq: 1, role: 'user', content: '## 任务\n\n帮我看一下这个模块的报错栈：\n\n- 优先看 `a.ts:42`\n- 关注空指针', thinking: '', toolsJson: '', ts: Date.now() - 3600_000 },
            { seq: 2, role: 'assistant', content: '## 已定位\n\n是空指针，第 42 行没判空。修复建议：\n\n```ts\nif (user == null) throw new Error("用户不存在");\n```\n\n- 加参数校验\n- 补单元测试', thinking: '先读文件，再定位报错行。', toolsJson: JSON.stringify([{ name: 'read', args: '{"file":"a.ts"}', result: 'ok', status: 'done' }]), ts: Date.now() - 3500_000 },
          ] : [],
        }),
        stateEvents: async () => ({ ok: true, rows: [{ state: 'running', ts: Date.now() - 3600_000 }, { state: 'idle', ts: Date.now() - 600_000 }] }),
        sessionInfo: async (_tool: string, sessionId: string) => ({
          ok: true,
          info: sessions.find((s) => s.sessionId === sessionId)
            ? { tool: _tool, sessionId, title: 'ZCode 示例会话 1', projectDir: 'D:/projects/qihang-ai-desktop', state: 'running', messageCount: 2, frozen: 0 }
            : null,
        }),
        search: async (q: string) => sessions.slice(0, 5),
        followup: async (_tool: string, _sessionId: string, _text: string) => ({ ok: true }),
      };
    })(),
    todo: {
      list: async () => [
        { id: 1, title: '核对昨日订单与库存差异', status: 'pending', priority: 'high', due_date: '' },
        { id: 2, title: '回复供应商的报价邮件', status: 'pending', priority: 'mid', due_date: '' },
        { id: 3, title: '确认双 11 预热文案终稿', status: 'pending', priority: 'mid', due_date: '' },
        { id: 4, title: '核对竞品降价清单', status: 'done', priority: 'mid', due_date: '' },
      ],
      add: async () => ({ id: 9 }), update: async () => ({}), remove: async () => ({}),
    },
    task: (() => {
      const tasks: any[] = [
        { id: 2, title: '竞品价格巡检', status: 'pending', priority: 'mid', trigger_type: 'cycle', cycle_type: 'daily', cycle_time: '08:00', cycle_value: '', project_id: 1, source: 'ui', last_run_at: iso(1), last_status: 'SUCCESS', created_at: iso(5), notify_feishu: 0, output_target: '', scheduled_start: '', description: '', prompt: '抓取三个竞品的价格页，更新「竞品价格」数据集。', session_id: '', task_type: 'note' },
      ];
      return {
        list: async () => tasks,
        add: async (data: any) => {
          const id = Math.max(0, ...tasks.map((t) => t.id)) + 1;
          tasks.unshift({ ...data, id, last_run_at: '', last_status: '', created_at: iso(0), source: 'ui' });
          return { id };
        },
        update: async (id: number, data: any) => {
          const t = tasks.find((x) => x.id === id);
          if (t) Object.assign(t, data);
        },
        remove: async (id: number) => {
          const i = tasks.findIndex((x) => x.id === id);
          if (i >= 0) tasks.splice(i, 1);
        },
        execute: async (id: number) => {
          const t = tasks.find((x) => x.id === id);
          if (t) { t.status = 'done'; t.last_run_at = iso(0); t.last_status = 'SUCCESS'; }
          return true;
        },
        followup: async () => { throw new Error('任务不支持追问'); }, executions: async () => [],
        executionList: async () => ({ total: 0, rows: [] }),
      };
    })(),
    chat: (() => {
      const sessions: any[] = [
        { session_id: 's1', id: 's1', title: '竞品价格调研', source: 'ui', mode: 'general', project_id: 1, last_message: '一周内三个竞品都有动作…', created_at: iso(2), updated_at: isoH(5) },
        { session_id: 's2', id: 's2', title: '「帮我看看这周销量」', source: 'feishu', mode: 'general', project_id: 1, last_message: '已读取销售数据…', created_at: iso(1), updated_at: isoH(1) },
        { session_id: 's3', id: 's3', title: '物流时效跟进', source: 'ui', mode: 'general', project_id: 2, last_message: '华东线路恢复 48 小时达', created_at: iso(4), updated_at: iso(2) },
      ];
      const messages: Record<string, any[]> = {
        s1: [
          { role: 'user', content: '拉一下三个竞品最近一周的价格变化，重点看降幅。', created_at: iso(0) },
          { role: 'assistant', content: '一周内三个竞品都有动作，核心结论：**竞品 A 降价 6.2%，已低于我们的到手价**。\n\n- 竞品 A：329 → 309，降幅 6.2%，10-28 生效\n- 竞品 B：价格持平 359，新增赠品\n- 竞品 C：价格持平 349，满减门槛降低', created_at: iso(0) },
        ],
      };
      return {
        getSessions: async () => sessions,
        getSessionsBySource: async (source: string) => sessions.filter((s) => s.source === source),
        getMessages: async (sid: string) => messages[sid] || [],
        createSession: async (id: string, projectId: number | null) => {
          sessions.unshift({ session_id: id, id, title: '新对话', source: 'ui', mode: 'general', project_id: projectId, last_message: '', created_at: iso(0), updated_at: iso(0) });
          return { session_id: id, id, title: '新对话', source: 'ui', mode: 'general', project_id: projectId };
        },
        deleteSession: async (sid: string) => {
          const i = sessions.findIndex((s) => s.session_id === sid);
          if (i >= 0) sessions.splice(i, 1);
          delete messages[sid];
        },
        send: async (text: string, sid: string) => {
          (messages[sid] ||= []).push({ role: 'user', content: text, created_at: iso(0) });
          const s = sessions.find((x) => x.session_id === sid);
          if (s) { s.last_message = text.slice(0, 30); s.updated_at = iso(0); }
          setTimeout(() => {
            const fire = (ch: string, d: any) => ((fixtureEvents[ch] || []) as Function[]).forEach((cb) => cb(d));
            fire('chat:status', { sessionId: sid, text: '思考中…' });
            fire('chat:delta', { sessionId: sid, text: '（浏览器预览模式）这是一条示例回复；在 Electron 里运行会连接本地引擎真实执行。\n\n你说的是：**' + text.slice(0, 40) + '**' });
            (messages[sid] ||= []).push({ role: 'assistant', content: '（浏览器预览模式）这是一条示例回复；在 Electron 里运行会连接本地引擎真实执行。\n\n你说的是：**' + text.slice(0, 40) + '**', created_at: iso(0) });
            fire('chat:done', { sessionId: sid });
          }, 400);
        },
      };
    })(),
    project: (() => {
      // 「项目」一级模块（工作区 = 真实项目的代码目录）的示例数据
      const now = Date.now();
      const knowledge = { libId: 8, libName: 'richie_learning_notes' };
      const workspaces: WorkspaceOverview[] = [
        {
          id: 9, name: 'qihang-erp-pro', aliases: ['ERP'], dirs: ['D:/projects/qihang-erp-pro'], localDirs: ['D:/projects/qihang-erp-pro'],
          description: '', createdAt: '', updatedAt: '', ...knowledge,
          memory: { rel: 'qihang-work/项目记忆/qihang-erp-pro.md', entries: 12, latestMeta: '2026-12-18 [pi]' },
          archive: { rel: 'qihang-work/项目/qihang-erp-pro.md', rounds: 36, updatedLabel: '2026-12-18' },
          sessions: 48, running: 1, lastAt: now - 42 * 60000, lastTitle: '供应商后台登录报错 · 诊断', lastTool: 'zcode', openTickets: 3,
        },
        {
          id: 11, name: 'jby-cloud', aliases: ['金箔雲'], dirs: ['D:/projects/jby-cloud'], localDirs: [],
          description: '', createdAt: '', updatedAt: '', ...knowledge,
          memory: { rel: 'qihang-work/项目记忆/金箔雲.md', entries: 4, latestMeta: '2026-12-01 [claude-code]' }, archive: null,
          sessions: 0, running: 0, lastAt: 0, lastTitle: '', lastTool: '', openTickets: 0,
        },
      ];
      const titles = ['供应商后台登录报错 · 诊断', '订单导出超时修复', '重构库存同步任务', 'POS 提成与电子票据打印需求'];
      const sessions = Array.from({ length: 48 }, (_, i) => ({
        tool: i % 4 === 1 ? 'claude-code' : 'zcode', sessionId: 'demo-' + i, projectDir: 'D:/projects/qihang-erp-pro',
        title: titles[i % 4], messageCount: 48 - i, sourceUpdatedAt: now - i * 3 * 3600000, state: i === 0 ? 'running' : 'idle', frozen: 0,
        summary: i % 3 === 0 ? '**做了什么**：定位到供应商端登录 token 校验失败，原因是网关时间不同步。' : '',
        firstUser: '帮我看下供应商后台登录报错', category: i % 3 === 0 ? 'Bug修复' : '', valueScore: i % 5 === 0 ? 4 : 1, origin: 'local',
      }));
      return {
        list: async () => [{ id: 1, name: '旗舰店运营', dir: 'C:/demo/notes', is_default: 1 }],
        workspaces: async () => ({ ok: true, workspaces }),
        candidates: async () => ({
          ok: true,
          candidates: [
            // localDirs 为空 = 这台电脑上没有这个目录（「认领」置灰）
            { name: 'qihangerp-site', dirs: ['D:/projects/qihangerp-site'], localDirs: ['D:/projects/qihangerp-site'], sessions: 123, lastAt: now - 3 * 3600000 },
            { name: 'mcp4j', dirs: ['D:/projects/mcp4j'], localDirs: [], sessions: 72, lastAt: now - 2 * 86400000 },
            { name: 'qihang-build-studio', dirs: ['D:/projects/qihang-build-studio'], localDirs: [], sessions: 32, lastAt: now - 5 * 86400000 },
          ],
        }),
        workspaceDetail: async (id: number, opts?: { tool?: string; limit?: number; offset?: number }) => {
          const w = workspaces.find((x) => x.id === id) || workspaces[0];
          const all = w.id === 9 ? sessions.filter((s) => !opts?.tool || s.tool === opts.tool) : [];
          const offset = opts?.offset || 0;
          const page = all.slice(offset, offset + (opts?.limit || 30));
          return {
            ok: true,
            detail: {
              ...w, sessionsAll: w.sessions, sessions: all.length, loaded: offset + page.length, sessionsRows: page,
              tools: w.id === 9 ? [{ tool: 'zcode', count: 36 }, { tool: 'claude-code', count: 12 }] : [],
              tickets: [{ id: 1, title: '供应商后台登录报错', type: '问题', status: '处理中' }],
            },
          };
        },
        saveWorkspace: async (data: any) => {
          const idx = workspaces.findIndex((w) => w.id === data.id);
          const workspace = {
            id: data.id || 99, name: data.name, aliases: data.aliases || [], dirs: data.dirs, localDirs: data.dirs, description: data.description || '',
            createdAt: '', updatedAt: '', ...knowledge, memory: null, archive: null,
            sessions: 0, running: 0, lastAt: 0, lastTitle: '', lastTool: '', openTickets: 0,
          };
          if (idx >= 0) workspaces[idx] = workspace; else workspaces.push(workspace);
          return { ok: true, workspace };
        },
        unregisterWorkspace: async (id: number) => {
          const idx = workspaces.findIndex((w) => w.id === id);
          if (idx >= 0) workspaces.splice(idx, 1);
          return { ok: true };
        },
        // 对话页「派发任务」示例（dev:web 浏览器预览用）
        dispatchList: async () => ({
          ok: true,
          tasks: [
            { workspaceId: 9, workspaceName: 'qihang-erp-pro', tool: 'claude-code', sessionId: 'demo-dispatch-1', title: '项目派发：修复供应商分页边界问题', firstUser: '# 任务上下文摘要 · qihang-erp-pro', sourceUpdatedAt: now - 25 * 60000, messageCount: 18, state: 'running' },
            { workspaceId: 9, workspaceName: 'qihang-erp-pro', tool: 'dsh', sessionId: 'demo-dispatch-2', title: '项目派发：梳理订单导出超时', firstUser: '# 任务上下文摘要 · qihang-erp-pro', sourceUpdatedAt: now - 3 * 3600000, messageCount: 12, state: 'idle' },
          ],
        }),
        dispatchStart: async () => ({ ok: false, error: '浏览器预览模式不启动真实智能体' }),
      };
    })(),
    ticket: {
      data: { list: async () => [], create: async () => 0, update: async () => true, remove: async () => true },
      settings: { get: async () => ({}), save: async () => true },
      todoCounts: async () => ({}),
    },
    reminder: {
      list: async () => [
        { id: 'r1', name: '核对今日销量', message: '', type: 'once', time: '21:45', date: '', day_of_week: 1, day_of_month: 1, month_day: '', enabled: 1, created_at: '' },
      ],
    },
    insights: {
      stats: async () => ({ fileCount: 0, notesFileCount: 324, todayModified: 4, projectCount: 2, totalChats: 21, todoPending: 5, todoOverdue: 1, remindersActive: 1, todayDataRecords: 12 }),
    },
    noteDigest: {
      extract: async () => {
        const todos = [
          { project_id: 1, project: '旗舰店运营', file: '1015 运营记录.md', line: 12, text: '跟进孟总 ERP 源码合同回签与首付款', done: false },
          { project_id: 1, project: '旗舰店运营', file: '1015 运营记录.md', line: 15, text: 'CRM #131 状态改回跟进中', done: false },
        ];
        return {
          todos,
          todayTodos: todos,
          hiddenTodos: [],
          filteredTodos: 0,
          followups: [
            { file: '跟进.md', line: 8, text: '等供应商回传报价单', resolvable: true },
            { file: '跟进.md', line: 9, text: '确认物流时效', resolvable: true },
          ],
          logs: [
            { file: '2026-10-30.md', line: 1, date: '2026-10-30', preview: '今日完成 6 项待办，补货单已提交。' },
          ],
          scannedFiles: 324,
          generated_at: new Date().toISOString(),
        };
      },
      syncDone: async () => ({ touched: 0 }),
      checkTodo: async () => ({ ok: true }),
      checkFollowup: async () => ({ ok: true }),
      snooze: async () => ({ ok: true }),
      ignore: async () => ({ ok: true }),
      restore: async () => ({ ok: true }),
      recurringDone: async () => ({ ok: true }),
    },
    pi: { models: async () => ({ models: [], defaultPattern: '' }) },
    // 审批示例数据（dev:web 浏览器预览用）
    approver: {
      status: async () => ({ enabled: false, running: false, port: 8790, pending: 0, sessions: 0, lastError: '', piGate: { targetDir: '', file: '', installed: false, action: 'none', target: '' } }),
      chats: async () => ({ ok: true, chats: [] }),
      apply: async () => ({ ok: true }),
      pending: async () => [],
      history: async () => [],
      decide: async () => ({ ok: true }),
      deployGate: async () => ({ ok: true }),
      sessions: async () => [],
    },
  };
  (window as any).electronAPI = new Proxy(fixture, {
    get(target, prop) {
      if (prop in target) return (target as any)[prop];
      if (prop === 'on') return (ch: string, cb: Function) => { (fixtureEvents[ch] ||= []).push(cb); };
      if (prop === 'removeAllListeners') return (ch: string) => { delete fixtureEvents[ch]; };
      return () => Promise.resolve([]);
    },
  });
}

const app = createApp(App);
app.use(createPinia());
app.use(router);
app.mount('#app');
// Vue 已挂载：移除 index.html 里的启动占位（避免遮挡应用）
document.getElementById('app-splash')?.remove();
