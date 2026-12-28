import { contextBridge, ipcRenderer } from 'electron';

const VALID_CHANNELS = [
  'chat:delta', 'chat:status', 'chat:thinking', 'chat:tool', 'chat:done', 'chat:error',
  'chat:remote', 'chat:created', 'nav:open-session',
  'service:status', 'service:toggle', 'feishu:message',
  'aitool:delta', 'task:changed', 'tickets:changed',
  'radar:event', 'radar:brief:event', 'win:maximized', 'approver:event',
];

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  app: {
    version: () => ipcRenderer.invoke('app:version'),
    firstRun: () => ipcRenderer.invoke('app:firstRun'),
    firstRunDone: () => ipcRenderer.invoke('app:firstRun:done'),
    openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
    copyImage: (payload: { mimeType: string; data: string }) => ipcRenderer.invoke('app:copyImage', payload),
    startupGet: () => ipcRenderer.invoke('app:startup:get'),
    startupSet: (enabled: boolean) => ipcRenderer.invoke('app:startup:set', { enabled }),
  },
  // 无边框窗口标题栏按钮（Windows/Linux）
  win: {
    minimize: () => ipcRenderer.invoke('win:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('win:toggleMaximize'),
    close: () => ipcRenderer.invoke('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  },
  dialog: {
    openDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
    openFile: (filters?: { name: string; extensions: string[] }[]) => ipcRenderer.invoke('dialog:openFile', filters),
  },
  notes: {
    tree: (dir: string) => ipcRenderer.invoke('notes:tree', { dir }),
    treeChildren: (dirPath: string) => ipcRenderer.invoke('notes:treeChildren', { dirPath }),
    read: (dir: string, filePath: string) => ipcRenderer.invoke('notes:read', { dir, filePath }),
    write: (dir: string, filePath: string, content: string, baseMtimeMs?: number) =>
      ipcRenderer.invoke('notes:write', { dir, filePath, content, baseMtimeMs }),
    uploadImage: (dir: string, filePath: string, dataUrl: string) =>
      ipcRenderer.invoke('notes:image:upload', { dir, filePath, dataUrl }),
    create: (dir: string, filePath: string, type: 'file' | 'folder', content?: string) =>
      ipcRenderer.invoke('notes:create', { dir, filePath, type, content }),
    rename: (dir: string, fromPath: string, toPath: string) =>
      ipcRenderer.invoke('notes:rename', { dir, fromPath, toPath }),
    remove: (dir: string, filePath: string) => ipcRenderer.invoke('notes:delete', { dir, filePath }),
    quickCapture: (
      dir: string,
      opts: { mode?: 'inbox' | 'note'; title?: string; content: string; folder?: string },
    ) => ipcRenderer.invoke('notes:quickCapture', { dir, ...opts }),
  },
  prefs: {
    get: () => ipcRenderer.invoke('prefs:get'),
    save: (content: string, baseMtimeMs?: number) => ipcRenderer.invoke('prefs:save', { content, baseMtimeMs }),
  },
  prefsDrafts: {
    list: (status?: string) => ipcRenderer.invoke('prefs:drafts:list', { status }),
    decide: (id: number, decision: 'accepted' | 'rejected', draft?: string) =>
      ipcRenderer.invoke('prefs:drafts:decide', { id, decision, draft }),
    pendingCount: () => ipcRenderer.invoke('prefs:drafts:pendingCount'),
  },
  log: {
    lines: (options: unknown) => ipcRenderer.invoke('log:lines', options),
    files: () => ipcRenderer.invoke('log:files'),
    readFile: (fileName: string, options: unknown) => ipcRenderer.invoke('log:readFile', { fileName, options }),
    clear: () => ipcRenderer.invoke('log:clear'),
    dir: () => ipcRenderer.invoke('log:dir'),
  },
  feishu: {
    setWebhook: (url: string) => ipcRenderer.invoke('feishu:webhook:set', { url }),
    testWebhook: (url: string) => ipcRenderer.invoke('feishu:webhook:test', { url }),
    send: (message: string) => ipcRenderer.invoke('feishu:send', { message }),
    saveBot: (app_id: string, app_secret: string, model?: string, owner_open_id?: string) => ipcRenderer.invoke('feishu:bot:save', { app_id, app_secret, model, owner_open_id }),
    testBot: (app_id: string, app_secret: string) => ipcRenderer.invoke('feishu:testBot', { app_id, app_secret }),
    recentSenders: () => ipcRenderer.invoke('feishu:recentSenders'),
    connection: () => ipcRenderer.invoke('feishu:connection'),
    scopeCheck: () => ipcRenderer.invoke('feishu:scopeCheck'),
  },

  kb: {
    getDir: () => ipcRenderer.invoke('kb:getDir'),
    list: () => ipcRenderer.invoke('kb:list'),
    add: (name: string, path: string) => ipcRenderer.invoke('kb:add', { name, path }),
    update: (id: number, data: { name?: string; dir?: string }) => ipcRenderer.invoke('kb:update', { id, ...data }),
    setDir: (dir: string) => ipcRenderer.invoke('kb:setDir', { dir }),
    remove: (id: number) => ipcRenderer.invoke('kb:remove', { id }),
    search: (dir: string, query: string) => ipcRenderer.invoke('kb:search', { dir, query }),
    setDefault: (id: number) => ipcRenderer.invoke('kb:setDefault', { id }),
    /** 缺口报告：笔记库有文件但 SQLite 没记录的数量与清单 */
    gap: () => ipcRenderer.invoke('kb:gap'),
    /** 一键补齐：把笔记库里有、SQLite 里缺的文件补进索引/会话表 */
    backfill: () => ipcRenderer.invoke('kb:backfill'),
    getDefault: () => ipcRenderer.invoke('kb:getDefault'),
    ensureLayout: () => ipcRenderer.invoke('kb:ensureLayout'),
  },

  // （2026-11-21：dm / ds / suites 已随 data_center 通用层退役，工单改走 ticket.*）

  // Backup / Restore
  backup: {
    create: (dir?: string) => ipcRenderer.invoke('backup:create', { dir }),
    list: () => ipcRenderer.invoke('backup:list'),
    restore: (file: string) => ipcRenderer.invoke('backup:restore', { file }),
    prune: (retention: number) => ipcRenderer.invoke('backup:prune', { retention }),
    setAuto: (enabled: boolean) => ipcRenderer.invoke('backup:auto:set', { enabled }),
    autoStatus: () => ipcRenderer.invoke('backup:auto:status'),
    pickFile: () => ipcRenderer.invoke('backup:pickFile'),
    deleteFile: (file: string) => ipcRenderer.invoke('backup:deleteFile', { file }),
    openDir: (dir?: string) => ipcRenderer.invoke('backup:openDir', { dir }),
    setDir: (dir: string) => ipcRenderer.invoke('backup:setDir', { dir }),
    pickDir: () => ipcRenderer.invoke('backup:pickDir'),
  },

  // Chat (general)
  chat: {
    send: (question: string, sessionId: string, projectDir: string, images: unknown, agent: string, modelName: string, mcpServerId?: string, outputTarget?: string) =>
      ipcRenderer.invoke('chat:send', { question, sessionId, projectDir, images, agent, modelName, mcpServerId, outputTarget }),
    createSession: (sessionId: string, projectId: number, title: string, mode: string, agent: string, source: string) =>
      ipcRenderer.invoke('chat:session:create', { id: sessionId, projectId, title, mode, source, agent }),
    getSessions: (projectId?: number) => projectId ? ipcRenderer.invoke('chat:session:listByProject', { projectId }) : ipcRenderer.invoke('chat:session:list'),
    getSessionsBySource: (source: string, projectId?: number) => ipcRenderer.invoke('chat:session:listBySource', { source, projectId }),
    getMessages: (sessionId: string) => ipcRenderer.invoke('chat:session:messages', { sessionId }),
    deleteSession: (sessionId: string) => ipcRenderer.invoke('chat:session:delete', { sessionId }),
    updateSessionTitle: (sessionId: string, title: string) => ipcRenderer.invoke('chat:session:updateTitle', { sessionId, title }),
    updateAgent: (sessionId: string, agent: string) => ipcRenderer.invoke('chat:session:updateAgent', { sessionId, agent }),
    updateProject: (sessionId: string, projectId: number | null) => ipcRenderer.invoke('chat:session:updateProject', { sessionId, projectId }),
  },

  // 智能体雷达（监控本机其他 AI 工具 + 会话对话本地沉淀）
  radar: {
    status: () => ipcRenderer.invoke('radar:status'),
    setEnabled: (enabled: boolean | string) => ipcRenderer.invoke('radar:set-enabled', { enabled }),
    scanNow: () => ipcRenderer.invoke('radar:scan-now'),
    toolStats: () => ipcRenderer.invoke('radar:tool-stats'),
    brief: (force?: boolean, model?: string) => ipcRenderer.invoke('radar:brief', force === true, model || ''),
    briefStatus: () => ipcRenderer.invoke('radar:briefStatus'),
    briefCounts: (force?: boolean) => ipcRenderer.invoke('radar:briefCounts', force === true),
    dashboard: () => ipcRenderer.invoke('radar:dashboard'),
    resume: () => ipcRenderer.invoke('radar:resume'),
    usage: (days?: number) => ipcRenderer.invoke('radar:usage', days || 14),
    memoryDistill: () => ipcRenderer.invoke('radar:memory-distill'),
    sessions: (opts?: { tool?: string; q?: string; page?: number; pageSize?: number }) =>
      ipcRenderer.invoke('radar:sessions', opts || {}),
    messages: (tool: string, sessionId: string) => ipcRenderer.invoke('radar:messages', { tool, sessionId }),
    stateEvents: (tool: string, sessionId: string) => ipcRenderer.invoke('radar:state-events', { tool, sessionId }),
    sessionInfo: (tool: string, sessionId: string) => ipcRenderer.invoke('radar:session-info', { tool, sessionId }),
    summaries: (opts?: { tool?: string; q?: string; category?: string; date?: string; page?: number; pageSize?: number }) =>
      ipcRenderer.invoke('radar:summaries', opts || {}),
    summaryDates: (opts?: { tool?: string }) =>
      ipcRenderer.invoke('radar:summary-dates', opts || {}),
    unfreeze: (tool: string, sessionId: string) => ipcRenderer.invoke('radar:unfreeze', { tool, sessionId }),
    freeze: (tool: string, sessionId: string) => ipcRenderer.invoke('radar:freeze', { tool, sessionId }),
    search: (q: string, limit?: number) => ipcRenderer.invoke('radar:search', { q, limit }),
    // opts = 筛选 chip 的覆盖（project / preset / since / until）：界面上改过项目、时间就以界面为准
    ask: (question: string, model?: string, opts?: { project?: string | null; preset?: string; since?: number; until?: number }) =>
      ipcRenderer.invoke('radar:ask', { question, model, opts }),
    digestBackfill: () => ipcRenderer.invoke('radar:digest-backfill'),
    summaryRegen: (tool: string, sessionId: string) => ipcRenderer.invoke('radar:summary-regen', { tool, sessionId }),
    summaryRegenBatch: (opts?: { tool?: string; q?: string; category?: string; date?: string }) =>
      ipcRenderer.invoke('radar:summary-regen-batch', opts || {}),
    summaryNoteFile: (tool: string, sessionId: string) =>
      ipcRenderer.invoke('radar:summary-note-file', { tool, sessionId }),
    setMuted: (tool: string, sessionId: string, muted: boolean) => ipcRenderer.invoke('radar:set-muted', { tool, sessionId, muted }),
    weekly: (force?: boolean, model?: string) => ipcRenderer.invoke('radar:weekly', force === true, model || ''),
    followup: (tool: string, sessionId: string, text: string) =>
      ipcRenderer.invoke('radar:followup', { tool, sessionId, text }),
  },

  // 知识库（速查检索：按意图解析出的项目 + 时间范围聚合三路结果；项目记忆）
  knowledge: {
    search: (q: string, opts?: { project?: string | null; preset?: string; since?: number; until?: number }) =>
      ipcRenderer.invoke('knowledge:search', { q, opts }),
    memoryList: () => ipcRenderer.invoke('knowledge:memory-list'),
    memoryEntryAdd: (project: string, name: string, content: string, agent?: string) =>
      ipcRenderer.invoke('memory:entry-add', { project, name, content, agent }),
    memoryDistill: (project: string) => ipcRenderer.invoke('memory:distill', { project }),
  },

  // MCP 数据源（配置 / 连接测试 / 拉数 / AI 分类）
  mcp: {
    list: () => ipcRenderer.invoke('mcp:list'),
    save: (servers: unknown[]) => ipcRenderer.invoke('mcp:save', { servers }),
    test: (url: string, token: string) => ipcRenderer.invoke('mcp:test', { url, token }),
    tools: (serverId: string, refresh?: boolean) => ipcRenderer.invoke('mcp:tools', { serverId, refresh }),
    overview: (serverId: string, refresh?: boolean) => ipcRenderer.invoke('mcp:overview', { serverId, refresh }),
    fetch: (serverId: string, tool: string, opts?: { from?: string; to?: string; page?: number }) =>
      ipcRenderer.invoke('mcp:fetch', { serverId, tool, ...(opts || {}) }),
    classify: (serverId: string, tool: string, opts?: { limit?: number; force?: boolean; model?: string }) =>
      ipcRenderer.invoke('mcp:classify', { serverId, tool, ...(opts || {}) }),
    classifications: (serverId: string, tool: string) =>
      ipcRenderer.invoke('mcp:classifications', { serverId, tool }),
  },

  // Projects
  project: {
    list: (type?: string) => ipcRenderer.invoke('project:list', { type }),
    get: (id: number) => ipcRenderer.invoke('project:get', { id }),
    add: (name: string, type: string, dir: string, description: string, defaultBranch: string) =>
      ipcRenderer.invoke('project:add', { name, type: type || 'note', dir, description, defaultBranch }),
    update: (id: number, data: unknown) => ipcRenderer.invoke('project:update', { id, data }),
    delete: (id: number) => ipcRenderer.invoke('project:delete', { id }),
    // 「项目」一级模块（工作区 = 真实项目的代码目录）：登记簿 + 按项目聚合的只读视图
    workspaces: () => ipcRenderer.invoke('project:workspaces'),
    candidates: () => ipcRenderer.invoke('project:candidates'),
    workspaceDetail: (id: number, opts?: { tool?: string; limit?: number; offset?: number; scope?: string }) =>
      ipcRenderer.invoke('project:workspace:detail', { id, ...(opts || {}) }),
    saveWorkspace: (data: { id?: number; name: string; aliases: string[]; dirs: string[]; description?: string }) =>
      ipcRenderer.invoke('project:workspace:save', data),
    unregisterWorkspace: (id: number) => ipcRenderer.invoke('project:workspace:unregister', { id }),
    saveMemory: (payload: { workspaceId: number; sessionId: string; messageId?: number }) =>
      ipcRenderer.invoke('project:memory:save', payload),
    dispatchPrepare: (payload: { workspaceId: number; sessionId: string; messageId?: number }) =>
      ipcRenderer.invoke('project:dispatch:prepare', payload),
    dispatchStart: (payload: { workspaceId: number; agent: 'claude' | 'dsh'; title?: string; summary: string; mode?: 'managed' | 'terminal'; permissionMode?: 'acceptEdits' | 'default' | 'plan' | 'bypassPermissions'; images?: Array<{ mimeType: string; data: string }> }) =>
      ipcRenderer.invoke('project:dispatch:start', {
        ...payload,
        images: Array.isArray(payload?.images)
          ? payload.images.filter((i) => i && typeof i.mimeType === 'string' && typeof i.data === 'string').map((i) => ({ mimeType: i.mimeType, data: i.data }))
          : undefined,
      }),
    dispatchStatus: (sessionId: string) => ipcRenderer.invoke('project:dispatch:status', { sessionId }),
    dispatchAbort: (sessionId: string) => ipcRenderer.invoke('project:dispatch:abort', { sessionId }),
  },

  // 工作项（一件事的上下文容器）
  work: {
    list: (opts?: { status?: string; q?: string; workspaceId?: number | null }) => ipcRenderer.invoke('work:list', opts || {}),
    get: (id: number) => ipcRenderer.invoke('work:get', { id }),
    create: (input: Record<string, any>) => ipcRenderer.invoke('work:create', input || {}),
    update: (id: number, patch: Record<string, any>) => ipcRenderer.invoke('work:update', { id, patch: patch || {} }),
    link: (payload: { workItemId: number; entityType: string; entityRef: string; role?: string; title?: string }) =>
      ipcRenderer.invoke('work:link', payload),
    unlink: (workItemId: number, linkId: number) => ipcRenderer.invoke('work:unlink', { workItemId, linkId }),
    byEntity: (entityType: string, entityRef: string) => ipcRenderer.invoke('work:byEntity', { entityType, entityRef }),
    fromTicket: (ticketId: number) => ipcRenderer.invoke('work:fromTicket', { ticketId }),
    fromNote: (entityRef: string, title?: string) => ipcRenderer.invoke('work:fromNote', { entityRef, title }),
    context: (id: number) => ipcRenderer.invoke('work:context', { id }),
    image: {
      upload: (dataUrl: string) => ipcRenderer.invoke('work:image:upload', { dataUrl }),
    },
    readAssets: (content: string) => ipcRenderer.invoke('work:readAssets', { content }),
    dispatchStart: (payload: { workItemId: number; workspaceId: number; agent: 'claude' | 'dsh'; title?: string; prompt: string; permissionMode?: 'acceptEdits' | 'default' | 'plan' | 'bypassPermissions' }) =>
      ipcRenderer.invoke('work:dispatch:start', payload),
  },

  // Agent
  agent: {
    status: () => ipcRenderer.invoke('agent:status'),
    versions: () => ipcRenderer.invoke('agent:versions'),
  },

  // pi agent 模型
  pi: {
    models: () => ipcRenderer.invoke('pi:models'),
    configGet: () => ipcRenderer.invoke('pi:config:get'),
    configSet: (providers: unknown) => ipcRenderer.invoke('pi:config:set', { providers }),
    configTest: (cfg: { baseUrl: string; apiKey: string; modelName: string }) => ipcRenderer.invoke('pi:config:test', cfg),
  },

  // 网络搜索（多引擎聚合）
  search: {
    configGet: () => ipcRenderer.invoke('search:config:get'),
    configSet: (cfg: { provider: string; apiKey: string }) => ipcRenderer.invoke('search:config:set', cfg),
    test: () => ipcRenderer.invoke('search:test'),
  },

  // Service Management
  service: {
    status: () => ipcRenderer.invoke('service:status'),
    startFeishu: (config: unknown) => ipcRenderer.invoke('service:startFeishu', config),
    stopFeishu: () => ipcRenderer.invoke('service:stopFeishu'),
    startScheduler: () => ipcRenderer.invoke('service:startScheduler'),
    stopScheduler: () => ipcRenderer.invoke('service:stopScheduler'),
    reloadScheduler: () => ipcRenderer.invoke('service:reloadScheduler'),
  },

  // 审批通道（Claude Code / DSH 权限拦截 + 飞书审批卡 + 桌面审批页）
  approver: {
    status: () => ipcRenderer.invoke('approver:status'),
    chats: () => ipcRenderer.invoke('approver:chats'),
    apply: () => ipcRenderer.invoke('approver:apply'),
    pending: () => ipcRenderer.invoke('approver:pending'),
    sessions: () => ipcRenderer.invoke('approver:sessions'),
    prompt: (sessionId: string, text: string, images?: Array<{ mimeType: string; data: string }>) => {
      // 只传纯对象，避免渲染层传入 Proxy / 非可克隆值导致 IPC 报 An object could not be cloned
      const plainImages = Array.isArray(images)
        ? images
            .filter((i) => i && typeof i.mimeType === 'string' && typeof i.data === 'string')
            .map((i) => ({ mimeType: i.mimeType, data: i.data }))
        : undefined;
      return ipcRenderer.invoke('approver:session:prompt', { sessionId: String(sessionId || ''), text: String(text || ''), images: plainImages });
    },
    restart: (sessionId: string) => ipcRenderer.invoke('approver:session:restart', String(sessionId || '')),
    history: (limit?: number) => ipcRenderer.invoke('approver:history', limit ?? 20),
    decide: (id: string, decision: string) => ipcRenderer.invoke('approver:decide', id, decision),
    devInteractions: (sessionId?: string) => ipcRenderer.invoke('approver:devInteractions', sessionId ? String(sessionId) : ''),
    devAction: (value: Record<string, any>) => {
      // 只传纯对象，避免渲染层 Proxy 触发结构化克隆失败
      const plain: Record<string, any> = {};
      for (const k of Object.keys(value || {})) plain[k] = value[k];
      return ipcRenderer.invoke('approver:devAction', plain);
    },
    deployGate: () => ipcRenderer.invoke('approver:deployGate'),
  },


  // Reminders
  reminder: {
    list: () => ipcRenderer.invoke('reminder:list'),
    add: (data: unknown) => ipcRenderer.invoke('reminder:add', data),
    update: (id: number, data: unknown) => ipcRenderer.invoke('reminder:update', id, data),
    remove: (id: number) => ipcRenderer.invoke('reminder:remove', id),
    setEnabled: (id: number, enabled: boolean) => ipcRenderer.invoke('reminder:setEnabled', id, enabled),
    test: (id: string) => ipcRenderer.invoke('reminder:test', id),
  },

  // 工单（tickets 专表，2026-11-21 起待办并入：类型='待办' 的工单）
  ticket: {
    data: {
      list: () => ipcRenderer.invoke('ticket:data:list'),
      create: (form: Record<string, any>) => ipcRenderer.invoke('ticket:data:create', form),
      update: (id: number, form: Record<string, any>) => ipcRenderer.invoke('ticket:data:update', { id, form }),
      remove: (id: number) => ipcRenderer.invoke('ticket:data:remove', { id }),
    },
    settings: {
      get: () => ipcRenderer.invoke('ticket:settings:get'),
      save: (schema: unknown) => ipcRenderer.invoke('ticket:settings:save', schema),
    },
    // 内容里的图片（Markdown 图文）：上传落盘 + 读取成 dataURL
    image: {
      upload: (dataUrl: string) => ipcRenderer.invoke('ticket:image:upload', { dataUrl }),
    },
    readAssets: (content: string) => ipcRenderer.invoke('ticket:readAssets', { content }),
    noteFile: (id: number) => ipcRenderer.invoke('ticket:noteFile', { id }),
    // 追踪：处理记录流水 + 工单↔待办联动
    logList: (recordId: number) => ipcRenderer.invoke('ticket:log:list', { recordId }),
    logAdd: (recordId: number, note: string) => ipcRenderer.invoke('ticket:log:add', { recordId, note }),
    todoList: (recordId: number) => ipcRenderer.invoke('ticket:todo:list', { recordId }),
    todoCounts: () => ipcRenderer.invoke('ticket:todo:counts'),
    todoLink: (recordId: number, todoId: number) => ipcRenderer.invoke('ticket:todo:link', { recordId, todoId }),
    todoUnlink: (recordId: number, todoId: number) => ipcRenderer.invoke('ticket:todo:unlink', { recordId, todoId }),
    todoCreate: (recordId: number, data: { title: string; priority?: string; scheduled_start?: string }) =>
      ipcRenderer.invoke('ticket:todo:create', { recordId, ...data }),
    todoToggle: (todoId: number, done: boolean) => ipcRenderer.invoke('ticket:todo:toggle', { todoId, done }),
    // 流转：处理人节点 + 节点时间轴
    handler: {
      list: () => ipcRenderer.invoke('ticket:handler:list'),
      add: (data: { name: string; webhook_url?: string; remark?: string }) => ipcRenderer.invoke('ticket:handler:add', data),
      update: (id: number, data: { name?: string; webhook_url?: string; remark?: string; enabled?: boolean }) =>
        ipcRenderer.invoke('ticket:handler:update', { id, data }),
      remove: (id: number) => ipcRenderer.invoke('ticket:handler:remove', { id }),
    },
    flowNodes: {
      list: (recordId: number) => ipcRenderer.invoke('ticket:flowNodes:list', { recordId }),
    },
  },

  // 原始需求（需求 → 工单 → 跟进 的上游实体）
  requirement: {
    list: (opts?: { status?: string; includeClosed?: boolean }) => ipcRenderer.invoke('requirement:list', opts || {}),
    get: (id: number) => ipcRenderer.invoke('requirement:get', { id }),
    create: (input: Record<string, any>) => ipcRenderer.invoke('requirement:create', input),
    update: (id: number, patch: Record<string, any>) => ipcRenderer.invoke('requirement:update', { id, patch }),
    remove: (id: number) => ipcRenderer.invoke('requirement:remove', { id }),
    organize: (id: number) => ipcRenderer.invoke('requirement:organize', { id }),
    planTickets: (id: number) => ipcRenderer.invoke('requirement:planTickets', { id }),
    undoTickets: (id: number) => ipcRenderer.invoke('requirement:undoTickets', { id }),
    // 与工单同体：需求 = 「类型=需求」的工单
    byTicket: (ticketId: number) => ipcRenderer.invoke('requirement:byTicket', { ticketId }),
    organizeByTicket: (ticketId: number) => ipcRenderer.invoke('requirement:organizeByTicket', { ticketId }),
    planByTicket: (ticketId: number) => ipcRenderer.invoke('requirement:planByTicket', { ticketId }),
    undoByTicket: (ticketId: number) => ipcRenderer.invoke('requirement:undoByTicket', { ticketId }),
  },

  // 笔记提炼（概览「来自笔记」）
  noteDigest: {
    extract: (force = false) => ipcRenderer.invoke('noteDigest:extract', force),
    syncDone: () => ipcRenderer.invoke('noteDigest:syncDone'),
    checkTodo: (projectId: number, file: string, line: number, text: string, done: boolean) =>
      ipcRenderer.invoke('noteDigest:checkTodo', { projectId, file, line, text, done }),
    checkFollowup: (projectId: number, file: string, line: number, text: string) =>
      ipcRenderer.invoke('noteDigest:checkFollowup', { projectId, file, line, text }),
    snooze: (item: { projectId: number; file: string; line?: number; text: string }) =>
      ipcRenderer.invoke('noteDigest:snooze', item),
    ignore: (item: { projectId: number; file: string; line?: number; text: string }) =>
      ipcRenderer.invoke('noteDigest:ignore', item),
    restore: (key: string, occurrence?: string) => ipcRenderer.invoke('noteDigest:restore', key, occurrence),
    recurringDone: (item: { key: string; occurrence: string; text?: string }) =>
      ipcRenderer.invoke('noteDigest:recurringDone', item),
  },

  // 笔记库待办（qihang-work/待办.md 的 - [ ] 行）：待办唯一事实源
  noteTodo: {
    info: () => ipcRenderer.invoke('noteTodo:info'),
    add: (input: Record<string, any>) => ipcRenderer.invoke('noteTodo:add', input),
    update: (input: Record<string, any>) => ipcRenderer.invoke('noteTodo:update', input),
    remove: (input: Record<string, any>) => ipcRenderer.invoke('noteTodo:remove', input),
    toTicket: (input: Record<string, any>) => ipcRenderer.invoke('noteTodo:toTicket', input),
  },

  // AI 自执行任务
  task: {
    list: () => ipcRenderer.invoke('task:list'),
    add: (data: unknown) => ipcRenderer.invoke('task:add', data),
    update: (id: number, data: unknown) => ipcRenderer.invoke('task:update', id, data),
    remove: (id: number, keepSession?: boolean) => ipcRenderer.invoke('task:remove', id, keepSession === true),
    execute: (id: number, model?: string) => ipcRenderer.invoke('task:execute', id, model),
    executions: (taskId: number) => ipcRenderer.invoke('task:executions', taskId),
    executionList: (page: number, pageSize: number) => ipcRenderer.invoke('task:execution:list', page, pageSize),
    executionGet: (id: number) => ipcRenderer.invoke('task:execution:get', id),
  },

  // Insights
  insights: {
    stats: () => ipcRenderer.invoke('insights:stats'),
    recentFiles: (limit = 6) => ipcRenderer.invoke('insights:recentFiles', limit),
    tags: () => ipcRenderer.invoke('insights:tags'),
    heatmap: () => ipcRenderer.invoke('insights:heatmap'),
    libraryStats: () => ipcRenderer.invoke('insights:libraryStats'),
  },

  // Archive
  archive: {
    report: (moduleId: string) => ipcRenderer.invoke('archive:report', { moduleId }),
    moduleAnalysis: (moduleId: string, force?: boolean) => ipcRenderer.invoke('archive:moduleAnalysis', { moduleId, force }),
    moduleAnalysisLatest: (moduleId: string) => ipcRenderer.invoke('archive:moduleAnalysisLatest', { moduleId }),
    moduleAnalysisList: (moduleId: string) => ipcRenderer.invoke('archive:moduleAnalysisList', { moduleId }),
    saveAnalysisToNotes: (moduleId: string, analysisId: number) => ipcRenderer.invoke('archive:saveAnalysisToNotes', { moduleId, analysisId }),
    moduleOverview: (moduleId: string) => ipcRenderer.invoke('archive:moduleOverview', { moduleId }),
  },

  // AI 工具箱
  aitool: {
    generate: (tool: string, prompt: string, sessionId: string, name?: string, params?: string, model?: string) =>
      ipcRenderer.invoke('aitool:generate', { tool, prompt, sessionId, name, params, model }),
    cancel: (sessionId: string) => ipcRenderer.invoke('aitool:cancel', { sessionId }),
    exportPptx: (md: string, defaultName: string) =>
      ipcRenderer.invoke('aitool:exportPptx', { md, defaultName }),
    exportHtml: (md: string, defaultName: string) =>
      ipcRenderer.invoke('aitool:exportHtml', { md, defaultName }),
    exportMindmap: (md: string, defaultName: string) =>
      ipcRenderer.invoke('aitool:exportMindmap', { md, defaultName }),
    exportText: (text: string, defaultName: string, ext?: string) =>
      ipcRenderer.invoke('aitool:exportText', { text, defaultName, ext }),
    fetch: (url: string) => ipcRenderer.invoke('aitool:fetch', { url }),
    imageGenerate: (prompt: string, width: number, height: number, name?: string) =>
      ipcRenderer.invoke('aitool:image:generate', { prompt, width, height, name }),
    imageSave: (b64: string, mimeType: string, defaultName: string) =>
      ipcRenderer.invoke('aitool:image:save', { b64, mimeType, defaultName }),
    imageConfig: () => ipcRenderer.invoke('aitool:image:config'),
    imageSetConfig: (baseUrl: string, apiKey: string, model: string) =>
      ipcRenderer.invoke('aitool:image:setConfig', { baseUrl, apiKey, model }),
    historyList: (tool?: string) => ipcRenderer.invoke('aitool:history:list', { tool }),
    historyGet: (id: number) => ipcRenderer.invoke('aitool:history:get', { id }),
    historyRemove: (id: number) => ipcRenderer.invoke('aitool:history:remove', { id }),
    historyClear: (tool?: string) => ipcRenderer.invoke('aitool:history:clear', { tool }),
    historyImage: (filePath: string) => ipcRenderer.invoke('aitool:history:image', { filePath }),
  },

  // 本机知识库 MCP 服务（qihang-kb，对外提供笔记/会话检索）
  kbmcp: {
    status: () => ipcRenderer.invoke('kbmcp:status'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('kbmcp:set-enabled', { enabled }),
    regenToken: () => ipcRenderer.invoke('kbmcp:regen-token'),
    reindex: () => ipcRenderer.invoke('kbmcp:reindex'),
  },

  // 移动端本机网关（手机浏览器访问）
  mobile: {
    status: () => ipcRenderer.invoke('mobile:status'),
    pairCode: () => ipcRenderer.invoke('mobile:pair-code'),
    setEnabled: (enabled: boolean, port: number) =>
      ipcRenderer.invoke('mobile:set-enabled', { enabled, port }),
  },

  // frpc 内网穿透（App 托管）
  frpc: {
    status: () => ipcRenderer.invoke('frpc:status'),
    set: (payload: { enabled: boolean; binPath: string; configPath: string }) =>
      ipcRenderer.invoke('frpc:set', payload),
  },

  // 用户管理（统一用户：飞书身份 + 工单处理人 + 角色）
  users: {
    list: () => ipcRenderer.invoke('users:list'),
    add: (data: { name: string; feishu_open_id?: string; webhook_url?: string; role?: string; enabled?: number | boolean; remark?: string }) =>
      ipcRenderer.invoke('users:add', data),
    update: (id: number, data: { name?: string; feishu_open_id?: string; webhook_url?: string; role?: string; enabled?: number | boolean; remark?: string }) =>
      ipcRenderer.invoke('users:update', { id, data }),
    remove: (id: number) => ipcRenderer.invoke('users:remove', { id }),
  },

  // Config
  config: {
    get: () => ipcRenderer.invoke('config:get'),
    set: (cfg: unknown) => ipcRenderer.invoke('config:set', cfg),
  },

  // 昨日简报 · 邮箱（IMAP）
  email: {
    test: (cfg?: any) => ipcRenderer.invoke('email:test', cfg || {}),
  },

  // Event listeners (streaming)
  on: (channel: string, callback: (...args: any[]) => void) => {
    if (VALID_CHANNELS.includes(channel)) {
      const listener = (_event: unknown, ...args: any[]) => callback(...args);
      ipcRenderer.on(channel, listener);
      // 返回取消函数：组件卸载时只移除自己的回调，避免 removeAllListeners 误删其他页面的监听
      return () => { ipcRenderer.removeListener(channel, listener); };
    }
    return () => {};
  },
  removeAllListeners: (channel: string) => {
    ipcRenderer.removeAllListeners(channel);
  },
});
