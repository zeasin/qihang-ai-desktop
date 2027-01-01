/// <reference types="vite/client" />

interface TreeNode {
  name: string;
  path: string;
  type: 'file' | 'folder';
}

/** 审批请求（桌面待审批面板 / 飞书卡片共用同一份结构） */
interface ApprovalRequest {
  id: string;
  agent: 'claude' | 'dsh' | 'pi' | 'opencode';
  sessionId: string;
  cwd: string;
  tool: string;
  /** 一行摘要（≤200 字符） */
  inputSummary: string;
  /** 正文：命令 / 文件内容 / diff（≤2000 字符） */
  detail: string;
  createdAt: string;
  status: 'pending' | 'decided' | 'expired';
  decision?: 'allow_once' | 'allow_session' | 'deny';
  decidedAt?: string;
  decidedBy?: string;
  feishuMessageId?: string;
}

/** 飞书发送人（最近发过消息 / 点过卡片按钮的飞书用户） */
interface FeishuSender {
  openId: string;
  /** 已知姓名，未知为空串 */
  name: string;
  /** 'p2p' | 'group'，未知为空串 */
  chatType: string;
  at: number;
}

/** 飞书长连接状态：Bot「运行中」不代表连接通着 */
interface FeishuConnInfo {
  running: boolean;
  state: 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'failed';
  /** 进入当前状态的时间戳 */
  since: number;
  /** 最近一次收到事件（消息 / 卡片回调）的时间戳，0 = 还没收到过 */
  lastEventAt: number;
}

/** 飞书接收权限自检：连接通不代表私聊 / 群 @ 消息都能收到，缺权限飞书就不推 */
interface FeishuScopeCheck {
  /** 工作台依赖的接收权限都已开通 */
  ok: boolean;
  /** 缺失的接收能力：scope 名 + 现象说明 */
  missing: Array<{ scope: string; label: string }>;
  /** 已授权的权限名 */
  granted: string[];
  /** 查询失败时的原因 */
  error?: string;
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

/** 本机知识库 MCP 服务状态（qihang-kb） */
interface KbMcpStatus {
  running: boolean;
  port: number;
  enabled: boolean;
  token: string;
  url: string;
  lastError: string;
  notesIndexed: number;
  tools: string[];
}

/** 笔记库 ↔ SQLite 缺口报告（有文件、没记录） */
interface KbGapReport {
  ok: boolean;
  error?: string;
  /** 笔记索引缺口数（磁盘有 .md、kb_note_docs 没有） */
  notes: number;
  /** 会话缺口数（会话文件有、radar_session 没有对应行） */
  sessions: number;
  /** 索引库当前总篇数 */
  total: number;
  noteFiles: string[];
  sessionFiles: string[];
}

/** 一键补齐结果 */
interface KbBackfillResult {
  ok: boolean;
  error?: string;
  before: { notes: number; sessions: number; noteFiles: string[]; sessionFiles: string[] };
  after: { notes: number; sessions: number };
  index?: { projects: number; indexed: number; removed: number; total: number };
  imported?: { ok: boolean; scanned: number; skipped?: string; error?: string };
}

/** 速查筛选 chip 的覆盖参数（界面上改过项目 / 时间就以界面为准）；project=null / preset='all' 表示明确不限 */
interface QueryOverride {
  project?: string | null;
  preset?: string;
  since?: number;
  until?: number;
}

/** 速查意图：主进程从问题里解析出的项目 / 时间范围 / 关键词 / 模式 */
interface QueryIntent {
  /** 识别出的项目；exact=精确命中已知项目名，matched=命中的全部项目名 */
  project: { name: string; exact: boolean; matched: string[] } | null;
  /** 时间范围 [since, until)；inferred=不是用户明说、按默认补的 */
  range: { since: number; until: number; label: string; preset?: string; inferred?: boolean } | null;
  /** 剥掉项目名、时间词、虚词后的检索关键词 */
  keywords: string[];
  /** browse=按项目+时间盘点（无实质关键词）；search=范围内做关键词检索 */
  mode: 'browse' | 'search';
}

/** 速查本地检索结果（knowledge:search） */
interface KnowledgeSearchResult {
  ok: boolean;
  error?: string;
  intent: QueryIntent;
  /** 项目下拉数据 */
  projects: Array<{ name: string; sessions: number }>;
  /** 盘点模式：窗口内会话总数 / 其中有摘要的 / 轮次定稿数 */
  total: { sessions: number; withSummary: number; rounds: number };
  notes: any[];
  sessions: any[];
  rounds: any[];
}

/** 工作区（「项目」一级模块）：prj_projects 里 type='code' 的行 = 真实项目的代码目录 */
interface Workspace {
  id: number;
  name: string;
  aliases: string[];
  /** 全部已知目录（跨设备路径都算），第一个是主目录 */
  dirs: string[];
  /** 其中本机存在的目录 */
  localDirs: string[];
  description: string;
  createdAt: string;
  updatedAt: string;
}

/** 笔记库里已经有的、属于这个项目的东西（按项目名对上） */
interface WorkspaceKnowledge {
  libId: number | null;
  libName: string;
  /** qihang-work/项目记忆/<项目名>.md */
  memory: { rel: string; entries: number; latestMeta: string } | null;
  /** 雷达蒸馏的项目档案 qihang-work/项目/<项目名>.md */
  archive: { rel: string; rounds: number; updatedLabel: string } | null;
}

interface WorkspaceOverview extends Workspace, WorkspaceKnowledge {
  /** 雷达采集到的真实对话数（只算有内容的会话） */
  sessions: number;
  running: number;
  /** 最近一次活动时间；0 = 还没有对话 */
  lastAt: number;
  lastTitle: string;
  lastTool: string;
  openTickets: number;
}

/** 项目时间线上的一条真实对话（雷达会话行的子集） */
interface WorkspaceSession {
  tool: string;
  sessionId: string;
  /** 应用内对话的智能体：pi（MengTide）/ claude / dsh */
  agent?: string;
  projectDir: string;
  title: string;
  messageCount: number;
  sourceUpdatedAt: number;
  state: string;
  frozen: number;
  summary?: string;
  firstUser?: string;
  category?: string;
  valueScore?: number;
  origin?: string;
}

interface WorkspaceDetail extends WorkspaceOverview {
  sessionsRows: WorkspaceSession[];
  /** 已返回的行数（据此续拉） */
  loaded: number;
  /** 不带工具筛选的对话总数（按了工具筛选时，继承来的 sessions 只是该工具的数） */
  sessionsAll: number;
  tools: Array<{ tool: string; count: number }>;
  /** 按用途分区的总数（传 scope 时返回）：工作区问答 / 其他智能体采集 */
  scopes?: { chat: number; radar: number };
}

/** 雷达里发现、尚未登记的项目（按文件夹名聚合） */
interface WorkspaceCandidate {
  name: string;
  /** 雷达库里这个项目的全部路径：同一路径的不同写法已合并，本机存在的排前面（认领时第一个是主目录） */
  dirs: string[];
  localDirs: string[];
  sessions: number;
  lastAt: number;
}

interface WorkspaceInput {
  id?: number;
  name: string;
  aliases: string[];
  dirs: string[];
  description?: string;
}

/** 项目对话里 AI 参考过的一条历史记录（回答下方「参考了这些历史记录」可点击打开） */
interface ProjectHistoryRef {
  mode: 'app' | 'radar';
  sessionId: string;
  tool: string;
  title: string;
  source: string;
  sourceLabel: string;
  time: string;
  timeMs: number;
  snippet: string;
  hits?: number;
}

interface WorkItem {
  id: number;
  title: string;
  goal: string;
  status: 'active' | 'planning' | 'waiting' | 'review' | 'done' | 'paused';
  nextAction: string;
  /** 计划正文（工作项 md 的「## 计划」小节，出计划对话每轮回复自动保存） */
  plan?: string;
  workspaceId: number | null;
  projectName: string;
  owner: string;
  due: string;
  noteRel: string;
  /** 来源笔记（相对笔记库的 posix 路径，跨设备可用）；有值时工作项只是索引，正文读原笔记 */
  sourceNoteRel?: string;
  createdAt: string;
  updatedAt: string;
}
interface WorkItemInput {
  title: string;
  goal: string;
  status: WorkItem['status'];
  nextAction: string;
  plan?: string;
  workspaceId: number | null;
  projectName: string;
  owner: string;
  due: string;
  sourceNoteRel?: string;
}
interface WorkItemLink {
  id: number;
  workItemId: number;
  entityType: 'note' | 'file' | 'memory' | 'run' | 'chat' | 'session';
  entityRef: string;
  role: string;
  title: string;
  createdBy: string;
  createdAt: string;
}
interface WorkItemRun {
  id: number;
  workItemId: number;
  runId: string;
  workspaceId: number | null;
  title: string;
  goal: string;
  contextText: string;
  status: string;
  resultSummary: string;
  resultText: string;
  error: string;
  createdAt: string;
  updatedAt: string;
  endedAt: string;
}
interface WorkItemDetail extends WorkItem {
  links: WorkItemLink[];
  runs: WorkItemRun[];
}

/** 分段摘要的一个块（radar_session_round）：用户原始问题 + 该段摘要成对展示 */
interface RadarRound {
  roundNo: number;
  summary: string;
  fromMsg: number;
  toMsg: number;
  closedAt: number;
  closeReason: string;
  /** 块转写指纹（空 = 旧流水线的轮次） */
  fingerprint?: string;
  model?: string;
  fromTs?: number;
  toTs?: number;
  /** 块内用户原始问题（"确认 / 继续"类短回复不算） */
  questions?: string[];
}
/** 进行中的尾巴（尚未闭合的块）：只有范围与原始问题，没有摘要 */
interface RadarTail {
  index: number;
  fromTs: number;
  toTs: number;
  turns: number;
  chars: number;
  fromMsg: number;
  toMsg: number;
  questions: string[];
}
/** 全量重摘进度 */
interface RadarDigestAllProgress {
  running: boolean;
  total: number;
  done: number;
  ok: number;
  failed: number;
  skippedMark: number;
  skippedHuman: number;
  skippedBusy: number;
  mapped: number;
  calls: number;
  startedAt: number;
  finishedAt?: number;
  cancelled?: boolean;
  error?: string;
  current?: string;
  backupFile?: string;
  humanEditedFiles?: string[];
}

interface ElectronAPI {
  platform: string;
  app: {
    version: () => Promise<string>;
    firstRun: () => Promise<{ firstRun: boolean }>;
    firstRunDone: () => Promise<boolean>;
    /** 用系统默认浏览器打开外部链接（仅 http/https） */
    openExternal: (url: string) => Promise<{ ok: boolean; error?: string }>;
    /** 把 base64 图片写入系统剪贴板（开发对话里复制图片用） */
    copyImage?: (payload: { mimeType: string; data: string }) => Promise<{ ok: boolean; error?: string }>;
    startupGet: () => Promise<{ enabled: boolean }>;
    startupSet: (enabled: boolean) => Promise<{ ok: boolean; enabled: boolean }>;
  };
  win: {
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<boolean>;
    close: () => Promise<void>;
    isMaximized: () => Promise<boolean>;
  };
  dialog: {
    openDirectory: () => Promise<string | null>;
    openFile: (filters?: { name: string; extensions: string[] }[]) => Promise<string | null>;
  };
  notes: {
    tree: (dir: string) => Promise<TreeNode[]>;
    treeChildren: (dirPath: string) => Promise<TreeNode[]>;
    /** 默认笔记库里的全部 Markdown 笔记（相对路径，按修改时间倒序） */
    listMarkdown: () => Promise<Array<{ rel: string; name: string; mtime: number }>>;
    read: (dir: string, filePath: string) => Promise<{ ok: boolean; content?: string; error?: string; filePath?: string; mtimeMs?: number; assets?: Record<string, string> }>;
    write: (dir: string, filePath: string, content: string, baseMtimeMs?: number) =>
      Promise<{ ok: boolean; error?: string; mtimeMs?: number; currentMtimeMs?: number }>;
    uploadImage: (dir: string, filePath: string, dataUrl: string) =>
      Promise<{ ok: boolean; error?: string; relPath?: string; dataUrl?: string }>;
    create: (dir: string, filePath: string, type: 'file' | 'folder', content?: string) =>
      Promise<{ ok: boolean; error?: string; relPath?: string }>;
    rename: (dir: string, fromPath: string, toPath: string) =>
      Promise<{ ok: boolean; error?: string; relPath?: string }>;
    move: (dir: string, filePath: string, folder: string) =>
      Promise<{ ok: boolean; error?: string; relPath?: string; fromRel?: string; movedAttachments?: number; copiedAttachments?: number }>;
    remove: (dir: string, filePath: string) =>
      Promise<{ ok: boolean; error?: string; relPath?: string }>;
    quickCapture: (
      dir: string,
      opts: { mode?: 'inbox' | 'note'; title?: string; content: string; folder?: string },
    ) => Promise<{ ok: boolean; error?: string; relPath?: string; mode?: 'inbox' | 'note' }>;
  };
  prefs: {
    get: () => Promise<{ ok: boolean; error?: string; path?: string; content?: string; mtimeMs?: number }>;
    save: (content: string, baseMtimeMs?: number) =>
      Promise<{ ok: boolean; error?: string; mtimeMs?: number; currentMtimeMs?: number }>;
  };
  prefsDrafts: {
    list: (status?: string) =>
      Promise<{ ok: boolean; error?: string; drafts?: Array<{ id: number; source_session: string; source_kind: string; category: string; draft: string; confidence: number; status: string; created_at: string }> }>;
    decide: (id: number, decision: 'accepted' | 'rejected', draft?: string) => Promise<{ ok: boolean; error?: string }>;
    pendingCount: () => Promise<{ ok: boolean; error?: string; count?: number }>;
  };
  log: {
    lines: (options?: { count?: number; tail?: boolean }) => Promise<string[]>;
    files: () => Promise<{ name: string; size: number; mtime: string }[]>;
    readFile: (fileName: string, options?: { count?: number; tail?: boolean }) => Promise<string[]>;
    dir: () => Promise<string>;
  };
  feishu: {
    setWebhook: (url: string) => Promise<{ ok: boolean }>;
    testWebhook: (url: string) => Promise<{ ok: boolean; error?: string }>;
    send: (message: string) => Promise<{ ok: boolean; error?: string }>;
    saveBot: (appId: string, appSecret: string, model?: string, ownerOpenId?: string) => Promise<{ ok: boolean }>;
    testBot: (appId: string, appSecret: string) => Promise<{ ok: boolean; botName?: string; error?: string }>;
    recentSenders: () => Promise<FeishuSender[]>;
    connection: () => Promise<FeishuConnInfo>;
    scopeCheck: () => Promise<FeishuScopeCheck>;
  };
  kb: {
    getDir: () => Promise<string>;
    list: () => Promise<any[]>;
    add: (name: string, path: string) => Promise<any>;
    update: (id: number, data: { name?: string; dir?: string }) => Promise<any>;
    setDir: (dir: string) => Promise<any>;
    remove: (id: number) => Promise<any>;
    search: (dir: string, query: string) => Promise<any[]>;
    setDefault: (id: number) => Promise<any>;
    gap: () => Promise<KbGapReport>;
    backfill: () => Promise<KbBackfillResult>;
  };
  gitSync: {
    status: () => Promise<any>;
    runNow: () => Promise<any>;
    setEnabled: (enabled: boolean) => Promise<any>;
  };
  chat: {
    send: (question: string, sessionId?: string, projectDir?: string, images?: any[], agent?: string, modelName?: string, mcpServerId?: string, outputTarget?: string, purpose?: 'plan' | 'query' | 'exec') => Promise<void>;
    abort: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
    createSession: (sessionId?: string, projectId?: number, title?: string, mode?: string, agent?: string, source?: string) => Promise<any>;
    getSessions: (projectId?: number) => Promise<any[]>;
    getSessionsBySource: (source: string, projectId?: number) => Promise<any[]>;
    getMessages: (sessionId: string) => Promise<any[]>;
    deleteSession: (sessionId: string) => Promise<void>;
    updateSessionTitle: (sessionId: string, title: string) => Promise<void>;
    updateAgent: (sessionId: string, agent: string) => Promise<void>;
    updateProject: (sessionId: string, projectId: number | null) => Promise<{ ok: boolean; error?: string }>;
    digest: (sessionId: string) => Promise<{ ok: boolean; rel?: string; skipped?: string; updated?: boolean; error?: string }>;
    /** 统一 AI 对话的 Claude Code 形式：在工作区目录启动受管 Claude Code 会话（默认配置） */
    startClaude: (payload: { workspaceId: number; prompt: string; title?: string; images?: Array<{ data: string; mimeType: string }> }) =>
      Promise<{ ok: boolean; sessionId?: string; session?: any; error?: string }>;
  };
  radar: {
    status: () => Promise<any>;
    setEnabled: (enabled: boolean | string) => Promise<{ ok: boolean; status?: any; error?: string }>;
    scanNow: () => Promise<{ ok: boolean; skipped?: boolean; round?: any; error?: string }>;
    toolStats: () => Promise<{ tool: string; sessions: number; running: number; lastActivity: number }[]>;
    brief: (force?: boolean, model?: string) => Promise<{ ok: boolean; brief?: string; generatedAt?: string; fromCache?: boolean; empty?: boolean; savedRel?: string; pushed?: boolean; model?: string; device?: string; fromOtherDevice?: boolean; error?: string }>;
    briefCounts: (force?: boolean) => Promise<{ ok: boolean; date?: string; sessions?: number; notes?: number; tickets?: number; external?: number; total?: number; generatedAt?: string; error?: string }>;
    dashboard: () => Promise<{ cards: any[]; events: any[]; sessions: any[]; stats: any; lastRound: any }>;
    sessions: (opts?: { tool?: string; q?: string; page?: number; pageSize?: number }) =>
      Promise<{ total: number; rows: any[] }>;
    messages: (tool: string, sessionId: string, limit?: number) => Promise<{ ok: boolean; rows: any[] }>;
    /** 分段摘要：已闭合的块（含用户原始问题）+ 进行中的尾巴 */
    rounds: (tool: string, sessionId: string) => Promise<{ ok: boolean; rounds: RadarRound[]; tail: RadarTail | null; error?: string }>;
    digestAll: (concurrency?: number) => Promise<{ ok: boolean; progress?: RadarDigestAllProgress; error?: string }>;
    digestAllStatus: () => Promise<{ ok: boolean; progress: RadarDigestAllProgress | null }>;
    digestAllCancel: () => Promise<{ ok: boolean; cancelled: boolean }>;
    stateEvents: (tool: string, sessionId: string) => Promise<{ ok: boolean; rows: any[] }>;
    sessionInfo: (tool: string, sessionId: string) => Promise<{ ok: boolean; info: any }>;
    summaries: (opts?: { tool?: string; q?: string; category?: string; date?: string; page?: number; pageSize?: number }) =>
      Promise<{ ok?: boolean; total: number; rows: any[]; error?: string }>;
    summaryDates: (opts?: { tool?: string }) =>
      Promise<{ ok?: boolean; dates: Array<{ date: string; count: number }>; error?: string }>;
    unfreeze: (tool: string, sessionId: string) => Promise<{ ok: boolean; error?: string }>;
    freeze: (tool: string, sessionId: string) => Promise<{ ok: boolean; error?: string }>;
    search: (q: string, limit?: number) => Promise<{ ok: boolean; rows: any[] }>;
    ask: (question: string, model?: string, opts?: QueryOverride) => Promise<{ ok: boolean; answer?: string; refs?: any[]; hits?: number; intent?: QueryIntent; error?: string }>;
    digestBackfill: () => Promise<{ ok: boolean; count?: number; error?: string }>;
    summaryRegen: (tool: string, sessionId: string) => Promise<{ ok: boolean; error?: string }>;
    summaryRefresh: (tool: string, sessionId: string) => Promise<{ ok: boolean; error?: string }>;
    summaryRegenBatch: (opts?: { tool?: string; q?: string; category?: string; date?: string }) =>
      Promise<{ ok: boolean; count?: number; error?: string }>;
    summaryNoteFile: (tool: string, sessionId: string) =>
      Promise<{ ok: boolean; rel?: string; fileName?: string; libId?: number | null; error?: string }>;
    setMuted: (tool: string, sessionId: string, muted: boolean) => Promise<{ ok: boolean; error?: string }>;
    weekly: (force?: boolean, model?: string) =>
      Promise<{ ok: boolean; report?: string; weekKey?: string; generatedAt?: string; fromCache?: boolean; empty?: boolean; savedRel?: string; savedError?: string; error?: string }>;
    followup: (tool: string, sessionId: string, text: string) => Promise<{ ok: boolean; error?: string }>;
  };
  knowledge: {
    search: (q: string, opts?: QueryOverride) => Promise<KnowledgeSearchResult>;
    memoryList: () => Promise<{ ok: boolean; libId: number | null; libName: string; files: any[]; memories: any[]; error?: string }>;
    memoryEntryAdd: (project: string, name: string, content: string, agent?: string) =>
      Promise<{ ok: boolean; message?: string; error?: string }>;
    memoryDistill: (project: string) =>
      Promise<{ ok: boolean; entries?: Array<{ name: string; content: string }>; skipped?: string; error?: string }>;
  };
  mcp: {
    list: () => Promise<{ ok: boolean; servers: any[]; error?: string }>;
    save: (servers: unknown[]) => Promise<{ ok: boolean; servers: any[]; fingerprintChanged?: boolean; error?: string }>;
    test: (url: string, token: string) =>
      Promise<{ ok: boolean; serverName?: string; version?: string; instructions?: string; tools?: any[]; error?: string }>;
    tools: (serverId: string, refresh?: boolean) =>
      Promise<{ ok: boolean; instructions?: string; tools?: any[]; error?: string }>;
    overview: (serverId: string, refresh?: boolean) =>
      Promise<{ ok: boolean; error?: string; instructions?: string; tools?: any[]; metrics?: any; counts?: any }>;
    fetch: (serverId: string, tool: string, opts?: { from?: string; to?: string; page?: number }) =>
      Promise<{ ok: boolean; error?: string; rows?: any[]; text?: string; hasMore?: boolean }>;
    classify: (serverId: string, tool: string, opts?: { limit?: number; force?: boolean; model?: string }) =>
      Promise<{ ok: boolean; error?: string; dimensions?: any[]; labeled?: number; cached?: number }>;
    classifications: (serverId: string, tool: string) =>
      Promise<{ ok: boolean; error?: string; items: { key: string; labels: any; created_at: string }[] }>;
  };
  project: {
    list: (type?: string) => Promise<any[]>;
    get: (id: number) => Promise<any>;
    add: (name: string, type?: string, dir?: string, description?: string, defaultBranch?: string) => Promise<any>;
    update: (id: number, data: any) => Promise<void>;
    delete: (id: number) => Promise<void>;
    /** 「项目」一级模块：已登记的工作区（含对话数 / 记忆 / 工单等聚合） */
    workspaces: () => Promise<{ ok: boolean; error?: string; workspaces: WorkspaceOverview[] }>;
    /** 雷达里发现、尚未登记的项目（一键认领的候选） */
    candidates: () => Promise<{ ok: boolean; error?: string; candidates: WorkspaceCandidate[] }>;
    workspaceDetail: (id: number, opts?: { tool?: string; limit?: number; offset?: number; scope?: string }) =>
      Promise<{ ok: boolean; error?: string; detail?: WorkspaceDetail }>;
    /** 登记（不带 id）/ 修改（带 id）工作区 */
    saveWorkspace: (data: WorkspaceInput) => Promise<{ ok: boolean; error?: string; workspace?: Workspace }>;
    /** 解除登记：只删登记行，对话 / 记忆 / 工单都不动 */
    unregisterWorkspace: (id: number) => Promise<{ ok: boolean; error?: string }>;
    /** 把某条项目对话回答沉淀为一条项目记忆 */
    saveMemory: (payload: { workspaceId: number; sessionId: string; messageId?: number }) =>
      Promise<{ ok: boolean; error?: string; message?: string; rel?: string; already?: boolean }>;
    /** 整理派发给其他智能体的任务上下文摘要 */
    dispatchPrepare: (payload: { workspaceId: number; sessionId: string; messageId?: number }) =>
      Promise<{ ok: boolean; error?: string; title?: string; summary?: string; projectName?: string; cwd?: string; refs?: number }>;
    /** 把摘要派发给 Claude Code / DSH(ACP) 在项目目录里执行 */
    dispatchStart: (payload: { workspaceId: number; agent: 'claude' | 'dsh'; title?: string; summary: string; mode?: 'managed' | 'terminal'; permissionMode?: 'acceptEdits' | 'default' | 'plan' | 'bypassPermissions' }) =>
      Promise<{ ok: boolean; error?: string; sessionId?: string; session?: any; workItemId?: number }>;
    dispatchStatus: (sessionId: string) =>
      Promise<{ ok: boolean; error?: string; session?: any; transcript?: Array<{ ts: string; kind: string; text: string }> }>;
    dispatchAbort: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  };
  work: {
    list: (opts?: { status?: string; q?: string; workspaceId?: number | null }) => Promise<WorkItem[]>;
    get: (id: number) => Promise<WorkItemDetail | null>;
    create: (input: Partial<WorkItemInput>) => Promise<WorkItemDetail>;
    update: (id: number, patch: Partial<WorkItemInput>) => Promise<WorkItemDetail>;
    link: (payload: { workItemId: number; entityType: string; entityRef: string; role?: string; title?: string }) => Promise<WorkItemDetail>;
    unlink: (workItemId: number, linkId: number) => Promise<WorkItemDetail>;
    byEntity: (entityType: string, entityRef: string) => Promise<WorkItem[]>;
    fromNote: (entityRef: string, title?: string) => Promise<WorkItemDetail>;
    /** 删除工作项（卷宗 md 进回收站；关联笔记与会话保留） */
    remove: (id: number) => Promise<{ ok: boolean; error?: string }>;
    /** AI 会话摘要 → 工作项（已归入过返回原工作项） */
    fromSummary: (payload: { tool: string; sessionId: string; title?: string; summary?: string; firstUser?: string; projectDir?: string; sourceNoteRel?: string; nextAction?: string }) => Promise<WorkItemDetail>;
    /** 旧版工作项正文 → 笔记库笔记（folder 为相对笔记库的保存目录，空 = 根目录） */
    migrateToNote: (payload: { id: number; folder?: string }) => Promise<WorkItemDetail>;
    /** 更改工作项来源笔记的位置（移动到所选目录，图片复制到新目录 _附件 并改写引用） */
    relocateNote: (payload: { id: number; folder?: string }) => Promise<WorkItemDetail>;
    context: (id: number, forPlan?: boolean) => Promise<{ ok: boolean; text: string; counts: { links: number; runs: number; notes: number }; error?: string }>;
    /** 启动出计划对话：新建 AI 对话（MengTide 工作区问答 / Claude Code 出计划对话）并自动跳转 */
    planStart: (payload: { workItemId: number; workspaceId?: number | null; contextText?: string; planner?: 'mengtide' | 'claude'; modelPattern?: string }) =>
      Promise<{ ok: boolean; planner?: 'mengtide' | 'claude'; workspaceId?: number; sessionId?: string; prompt?: string; title?: string; error?: string }>;
    image: {
      upload: (dataUrl: string) => Promise<{ ok: boolean; relPath?: string; dataUrl?: string; error?: string }>;
    };
    readAssets: (content: string) => Promise<Record<string, string>>;
    dispatchStart: (payload: { workItemId: number; workspaceId: number; agent: 'claude' | 'dsh'; title?: string; prompt: string; permissionMode?: 'acceptEdits' | 'default' | 'plan' | 'bypassPermissions' }) =>
      Promise<{ ok: boolean; error?: string; sessionId?: string; session?: any }>;
  };
  agent: {
    status: () => Promise<{ pi: any; langchain?: any }>;
    versions: () => Promise<{
      pi: { sdk: string | null; installed: string | null };
    }>;
  };
  pi: {
    models: () => Promise<{
      models: { provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[];
      /** pi settings.json 里的默认模型 pattern，用于界面展示「默认」具体是哪个模型 */
      defaultPattern?: string;
      error?: string;
    }>;
    configGet: () => Promise<{ providers: { name: string; displayName: string; baseUrl: string; apiKey: string; models: { id: string; name?: string }[] }[] }>;
    configSet: (providers: { name: string; displayName?: string; baseUrl: string; apiKey: string; modelNames: string[] }[]) => Promise<{ ok: boolean; error?: string }>;
    configTest: (cfg: { baseUrl: string; apiKey: string; modelName: string }) => Promise<{ ok: boolean; error?: string; latencyMs?: number }>;
  };
  service: {
    status: () => Promise<{ feishu: boolean; scheduler: boolean; radar?: boolean; feishuConn?: FeishuConnInfo }>;
    startFeishu: (config: any) => Promise<boolean>;
    stopFeishu: () => Promise<boolean>;
    startScheduler: () => Promise<boolean>;
    stopScheduler: () => Promise<boolean>;
  };
  approver: {
    status: () => Promise<{
      enabled: boolean;
      externalHooksEnabled?: boolean;
      externalAgents?: { claude: boolean; dsh: boolean; pi: boolean; opencode: boolean };
      running: boolean;
      port: number;
      pending: number;
      sessions: number;
      lastError: string;
      piGate: {
        targetDir: string;
        file: string;
        installed: boolean;
        action: 'skipped' | 'installed' | 'updated' | 'failed' | 'none';
        target: string;
        error?: string;
      };
      opencodeGate?: {
        targetDir: string;
        file: string;
        installed: boolean;
        action: 'skipped' | 'installed' | 'updated' | 'removed' | 'failed' | 'none';
        target: string;
        error?: string;
      };
      claudeGate?: {
        installed: boolean;
        action: 'skipped' | 'installed' | 'updated' | 'removed' | 'failed' | 'none';
        target: string;
        error?: string;
      };
    }>;
    chats: () => Promise<{ ok: boolean; error?: string; chats: { chatId: string; name: string }[] }>;
    apply: () => Promise<{ ok: boolean; error?: string }>;
    restart?: (sessionId: string) => Promise<{ ok: boolean; session?: any; error?: string }>;
    sessions?: () => Promise<{ ok: boolean; sessions: any[] }>;
    prompt?: (sessionId: string, text: string, images?: Array<{ mimeType: string; data: string }>) => Promise<{ ok: boolean; error?: string }>;
    pending: () => Promise<ApprovalRequest[]>;
    history: (limit?: number) => Promise<ApprovalRequest[]>;
    decide: (id: string, decision: 'allow_once' | 'allow_session' | 'deny') => Promise<{ ok: boolean; error?: string }>;
    devInteractions?: (sessionId?: string) => Promise<{
      questions: Array<{
        qid: string;
        sessionId: string;
        questions: Array<{ question: string; header: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }>;
        selected: Record<number, string[]>;
      }>;
      plans: Array<{ pid: string; sessionId: string; plan: string }>;
    }>;
    devAction?: (value: Record<string, any>) => Promise<{ ok: boolean; message?: string; error?: string }>;
    deployGate: () => Promise<{
      ok: boolean;
      error?: string;
      piGate: { installed: boolean; action: string; target: string; error?: string };
      opencodeGate?: { installed: boolean; action: string; target: string; error?: string };
      claudeGate?: { installed: boolean; action: string; target: string; error?: string };
    }>;
  };
  frpc: {
    status: () => Promise<{
      running: boolean;
      pid: number | null;
      enabled: boolean;
      binPath: string;
      configPath: string;
      startedAt: number;
      restarts: number;
      lastError: string;
      lastExit: string;
    }>;
    set: (payload: { enabled: boolean; binPath: string; configPath: string }) => Promise<{
      ok: boolean;
      error?: string;
      status: {
        running: boolean;
        pid: number | null;
        enabled: boolean;
        binPath: string;
        configPath: string;
        startedAt: number;
        restarts: number;
        lastError: string;
        lastExit: string;
      };
    }>;
  };
  config: {
    get: () => Promise<any>;
    set: (config: any) => Promise<boolean>;
  };
  email: {
    test: (cfg?: { host?: string; port?: number; secure?: boolean; user?: string; pass?: string; folder?: string }) =>
      Promise<{ ok: boolean; error?: string; mailbox?: string; total?: number }>;
  };
  kbmcp: {
    status: () => Promise<KbMcpStatus>;
    setEnabled: (enabled: boolean) => Promise<{ ok: boolean; error?: string; status: KbMcpStatus }>;
    regenToken: () => Promise<{ ok: boolean; status: KbMcpStatus }>;
    reindex: () => Promise<{ ok: boolean; error?: string; projects?: number; indexed?: number; removed?: number; total?: number; status: KbMcpStatus }>;
  };
  mobile: {
    status: () => Promise<{
      running: boolean;
      port: number;
      address: string;
      devices: number;
      clients: number;
    }>;
    pairCode: () => Promise<{ code: string; expiresAt: number }>;
    setEnabled: (enabled: boolean, port: number) => Promise<{
      ok: boolean;
      error?: string;
      status: { running: boolean; port: number; address: string; devices: number; clients: number };
    }>;
  };
  noteDigest: {
    extract: (force?: boolean) => Promise<{
      todos: any[];
      todayTodos?: any[];
      hiddenTodos?: any[];
      filteredTodos?: number;
      followups: any[];
      logs: any[];
      scannedFiles: number;
      generated_at: string;
    }>;
    syncDone: () => Promise<{ touched: number }>;
    checkTodo: (projectId: number, file: string, line: number, text: string, done: boolean) => Promise<{ ok: boolean; error?: string; line?: number }>;
    checkFollowup: (projectId: number, file: string, line: number, text: string) => Promise<{ ok: boolean; error?: string; line?: number }>;
    snooze: (item: { projectId: number; file: string; line?: number; text: string }) => Promise<{ ok: boolean; key?: string; error?: string }>;
    ignore: (item: { projectId: number; file: string; line?: number; text: string }) => Promise<{ ok: boolean; key?: string; error?: string }>;
    restore: (key: string, occurrence?: string) => Promise<{ ok: boolean; error?: string }>;
    recurringDone: (item: { key: string; occurrence: string; text?: string }) => Promise<{ ok: boolean; error?: string }>;
  };
  /** 笔记库待办（qihang-work/待办.md 的 - [ ] 行）：新增 / 编辑 / 删除 */
  noteTodo: {
    info: () => Promise<{ file: string }>;
    add: (input: { title: string; due?: string; dueTime?: string; reminder?: any }) => Promise<{ ok: boolean; rel?: string; line?: string; error?: string }>;
    update: (input: { file: string; line: number; text: string; title?: string; due?: string | null; dueTime?: string | null; reminder?: any }) => Promise<{ ok: boolean; line?: number; error?: string }>;
    remove: (input: { file: string; line: number; text: string }) => Promise<{ ok: boolean; error?: string }>;
  };
  reminder: {
    list: () => Promise<any[]>;
    add: (data: any) => Promise<{ id: string }>;
    update: (id: string, data: any) => Promise<void>;
    remove: (id: string) => Promise<void>;
    setEnabled: (id: string, enabled: boolean) => Promise<void>;
    test: (id: string) => Promise<boolean>;
  };
  task: {
    list: () => Promise<any[]>;
    add: (data: any) => Promise<{ id: number }>;
    update: (id: number, data: any) => Promise<void>;
    remove: (id: number) => Promise<void>;
    execute: (id: number, model?: string) => Promise<boolean>;
    executions: (taskId: number) => Promise<any[]>;
    executionList: (page: number, pageSize: number) => Promise<{ total: number; rows: any[] }>;
    executionGet: (id: number) => Promise<any>;
  };
  llm: {
    test: (opts: { provider?: string; model?: string; apiKey?: string; baseUrl?: string }) => Promise<{ ok: boolean; message: string; response?: string }>;
  };
  insights: {
    stats: () => Promise<{
      fileCount: number; notesFileCount: number; todayModified: number;
      projectCount: number; totalChats: number; todoPending: number; todoOverdue: number;
      remindersActive: number; radarSessions: number; todayDataRecords: number;
    }>;
    /** 最近更新的笔记文件（跳过代码仓库，按修改时间倒序） */
    recentFiles: (limit?: number) => Promise<Array<{ projectId: number; projectName: string; rel: string; mtime: number }>>;
    tags: () => Promise<Array<{ name: string; count: number }>>;
    heatmap: () => Promise<Record<string, number>>;
    /** 实时扫盘得到的每项目文件统计（原先读索引表） */
    libraryStats: () => Promise<Array<{ projectId: number; name: string; isDefault: boolean; docCount: number; todayModified: number }>>;
  };
  on: (channel: string, callback: (...args: any[]) => void) => () => void;
  removeAllListeners: (channel: string) => void;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
