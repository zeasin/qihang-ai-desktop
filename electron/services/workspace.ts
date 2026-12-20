/**
 * 工作区服务 —— 「项目」一级模块的登记簿与只读聚合（2026-12-19）。
 *
 * 概念：知识库只有一个（笔记库，负责「记得」）；工作区 = 真实项目的代码目录（负责「动手」），
 * 登记在 prj_projects（type='code'），模型是 { 名称, 别名, 目录[] }。两者按项目名相连。
 *
 * 本模块不跑 AI、不删任何数据（登记行除外）：
 *   - 登记簿：工作区的登记、修改、解除登记；未登记的候选取自雷达 projectIndex()
 *     （它已按文件夹名聚合了会话数与最近活跃时间——认领一下、起个名字即可）。
 *   - 按项目聚合的只读视图：雷达的真实对话按「目录及其子目录」归项目（雷达库只按 project_dir
 *     精确匹配，在子目录里开的会话会各自算一个"项目"）；笔记库里的项目记忆 / 蒸馏档案、
 *     工单按「名称 / 别名 / 目录名」归项目。
 *
 * 在工作区目录里跑 pi 的「项目对话」与飞书路由不在这里，见后续阶段。
 * 雷达 / 知识库 / 工单三个模块一律惰性 require：它们之间已有循环依赖，顶层 import 会在启动期拿到半成品。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as db from './database';
import logger from './logger';
import type { SessionRow } from '../radar/radar-db';

/** 时间线上应用内「项目对话」的 tool 标识（雷达采集的外部工具各有自己的 tool 名） */
export const PROJECT_CHAT_TOOL = 'qihang';

export interface Workspace {
  id: number;
  name: string;
  aliases: string[];
  /** 这个项目的全部已知目录（跨设备 / 多平台路径都算）；第一个是主目录 */
  dirs: string[];
  /** 其中本机存在的目录——项目对话只能在有代码的那台机器上跑 */
  localDirs: string[];
  description: string;
  createdAt: string;
  updatedAt: string;
}

/** 雷达里发现、尚未登记的项目（按文件夹名聚合） */
export interface WorkspaceCandidate {
  name: string;
  /** 雷达库里这个项目的全部路径：同一路径的不同写法（斜杠方向、大小写）已合并，本机存在的排前面 */
  dirs: string[];
  localDirs: string[];
  /** 有内容的会话数——与认领之后卡片 / 详情页同口径 */
  sessions: number;
  lastAt: number;
}

/** 笔记库里已经有的、属于这个项目的东西（按项目名对上） */
export interface WorkspaceKnowledge {
  libId: number | null;
  libName: string;
  /** qihang-work/项目记忆/<项目名>.md（一条记忆一节） */
  memory: { rel: string; entries: number; latestMeta: string } | null;
  /** 雷达蒸馏的项目档案 qihang-work/项目/<项目名>.md */
  archive: { rel: string; rounds: number; updatedLabel: string } | null;
}

export interface WorkspaceTicket { id: number; title: string; type: string; status: string }

export interface WorkspaceOverview extends Workspace, WorkspaceKnowledge {
  /** 雷达采集到的真实对话数（只算有内容的会话） */
  sessions: number;
  running: number;
  /** 最近一次活动时间；0 = 还没有对话 */
  lastAt: number;
  lastTitle: string;
  lastTool: string;
  openTickets: number;
}

export interface WorkspaceDetail extends WorkspaceOverview {
  sessionsRows: SessionRow[];
  /** 已返回的行数（前端据此续拉） */
  loaded: number;
  /** 不带工具筛选的对话总数（当前按了工具筛选时，sessions 只是该工具的数） */
  sessionsAll: number;
  tools: Array<{ tool: string; count: number }>;
  tickets: WorkspaceTicket[];
}

export interface WorkspaceInput { name?: unknown; aliases?: unknown; dirs?: unknown; description?: unknown }

// ========== 纯函数（便于单测） ==========

/** 目录归一化（只用于比较）：统一斜杠、去尾斜杠；Windows / macOS 的文件系统不分大小写 */
export function normDir(dir: unknown): string {
  const s = String(dir == null ? '' : dir).trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  return process.platform === 'linux' ? s : s.toLowerCase();
}

/** child 是否就是 parent 或在它之下（工作区认领「目录及其子目录」） */
export function isUnder(child: unknown, parent: unknown): boolean {
  const c = normDir(child), p = normDir(parent);
  if (!c || !p) return false;
  return c === p || c.startsWith(p + '/');
}

/** 项目名归一化（只用于比较）：忽略大小写、空白和常见分隔符 */
export function normName(name: unknown): string {
  return String(name == null ? '' : name).trim().toLowerCase().replace(/[\s_\-·.]+/g, '');
}

/** 「名称, 别名」或 JSON 数组字符串 → 去空去重的列表 */
export function parseList(raw: unknown): string[] {
  let arr: any = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return [];
    if (s.startsWith('[')) { try { arr = JSON.parse(s); } catch { arr = []; } }
    else arr = s.split(/[\n,，;；]+/);
  }
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  for (const x of arr) {
    const v = String(x == null ? '' : (typeof x === 'object' ? ((x as any).dir ?? '') : x)).trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/** 项目在笔记库 / 工单里的名字候选：名称、别名、各目录的文件夹名 */
export function nameKeysOf(ws: Pick<Workspace, 'name' | 'aliases' | 'dirs'>): string[] {
  const base = (d: string) => String(d || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  return [...new Set([ws.name, ...ws.aliases, ...ws.dirs.map(base)].map(normName).filter(Boolean))];
}

// ========== 惰性依赖 ==========

type RadarModule = typeof import('./agent-radar');
type MemoryList = ReturnType<typeof import('../kb/knowledge-search').listProjectMemories>;

function radar(): RadarModule['agentRadar'] { return (require('./agent-radar') as RadarModule).agentRadar; }
function memories(): MemoryList {
  try { return require('../kb/knowledge-search').listProjectMemories() as MemoryList; }
  catch (e: any) { logger.warn('[Workspace] 读取项目记忆失败: %s', e?.message || e); return { ok: false, libId: null, libName: '', files: [], memories: [] }; }
}
function allTickets(): any[] {
  try { return require('./tickets').list() as any[]; } catch { return []; }
}
function noteRoot(): string {
  try { return require('../radar/note-layout').getDefaultNoteRoot() || ''; } catch { return ''; }
}

function dirExists(d: string): boolean {
  try { return fs.statSync(d).isDirectory(); } catch { return false; }
}

// ========== 登记行 ⇄ 视图模型 ==========

function toWorkspace(row: any): Workspace {
  // 历史遗留的代码项目行只有 dir（早年的「代码项目」扫描）：当作单目录工作区；主目录永远排第一
  const dirs = parseList(row.dirs);
  const primary = String(row.dir || '').trim();
  if (primary) {
    const i = dirs.indexOf(primary);
    if (i >= 0) dirs.splice(i, 1);
    dirs.unshift(primary);
  }
  return {
    id: Number(row.id),
    name: String(row.name || '').trim(),
    aliases: parseList(row.aliases),
    dirs,
    localDirs: dirs.filter(dirExists),
    description: String(row.description || ''),
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

export function listWorkspaces(): Workspace[] {
  return (db.project.list('code') as any[]).map(toWorkspace);
}

/** 雷达库里落在工作区目录（含子目录）之内的 project_dir 精确值列表 */
function coveredDirs(ws: Workspace, index: ReturnType<RadarModule['agentRadar']['projectIndex']>): string[] {
  if (!ws.dirs.length) return [];
  return index.flatMap(e => e.dirs || []).filter(d => ws.dirs.some(p => isUnder(d, p)));
}

function knowledgeOf(ws: Workspace, mem: MemoryList): WorkspaceKnowledge {
  const keys = new Set(nameKeysOf(ws));
  const find = <T extends { name: string }>(list: T[]): T | null => (list || []).find(x => keys.has(normName(x.name))) || null;
  const memory = find(mem.memories || []);
  const archive = find(mem.files || []);
  return {
    libId: mem.libId ?? null,
    libName: mem.libName || '',
    memory: memory ? { rel: memory.rel, entries: memory.entries || 0, latestMeta: memory.latestMeta || '' } : null,
    archive: archive ? { rel: archive.rel, rounds: archive.rounds || 0, updatedLabel: archive.updatedLabel || '' } : null,
  };
}

function ticketsOf(ws: Workspace, all: any[]): WorkspaceTicket[] {
  const keys = new Set(nameKeysOf(ws));
  return all
    .filter(t => keys.has(normName(t['项目'])))
    .map(t => ({ id: Number(t.id), title: String(t['标题'] || ''), type: String(t['类型'] || ''), status: String(t['状态'] || '') }));
}

const isOpenTicket = (status: string) => !['已完成', '已关闭'].includes(status);

/** 库里 datetime('now', '+8 hours') 的东八区墙上时间（无时区后缀）→ 毫秒时间戳 */
function parseDbTime(s: unknown): number {
  const str = String(s || '').trim();
  if (!str) return 0;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(str) ? str : str.replace(' ', 'T') + '+08:00';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** 应用内「项目对话」（prj_sessions.mode='project'）→ 与雷达会话同形的时间线行，tool 固定 'qihang' */
function conversationsOf(ws: Workspace): SessionRow[] {
  let rows: any[] = [];
  try {
    const chat: any = (db as any).chat;
    if (chat && typeof chat.projectConversations === 'function') rows = chat.projectConversations(ws.id) || [];
  } catch (e: any) {
    logger.warn('[Workspace] 读取项目对话失败: %s', e?.message || e);
    rows = [];
  }
  return rows.map(r => ({
    tool: PROJECT_CHAT_TOOL,
    sessionId: String(r.session_id || ''),
    projectDir: ws.localDirs[0] || ws.dirs[0] || '',
    title: String(r.title || ''),
    messageCount: Number(r.msg_count) || 0,
    sourceUpdatedAt: parseDbTime(r.updated_at) || parseDbTime(r.created_at),
    state: 'idle',
    frozen: 0,
    summary: String(r.last_assistant || ''),
    firstUser: String(r.first_user || ''),
    // 时间线据此显示来源：飞书派活的项目对话带「飞书」标签，桌面项目对话是 'chat'
    origin: String(r.source || '') === 'feishu' ? 'feishu' : 'chat',
  }) as any);
}

/**
 * 项目对话的合并时间线：雷达采集的外部工具会话（按目录及子目录）+ 应用内项目对话（按 project_id），
 * 按最近活动时间倒序，同一分页口径返回总数 / 工具分布 / 进行中数。
 * 两个关键口径：不带工具筛选时的总数与分布用于顶部概要条；过滤只影响返回的行与本工具的总数。
 */
function activityOf(ws: Workspace, index: ReturnType<RadarModule['agentRadar']['projectIndex']>, opts: { limit: number; offset?: number; tool?: string }) {
  const dirs = coveredDirs(ws, index);
  const tool = String(opts.tool || '').trim();
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 200);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const appAll = conversationsOf(ws);
  const appRows = !tool || tool === PROJECT_CHAT_TOOL ? appAll : [];
  const radarAll = radar().projectSessions(dirs, { limit: 1, offset: 0 });
  const radarScopedTotal = tool === PROJECT_CHAT_TOOL
    ? 0
    : (tool ? radar().projectSessions(dirs, { limit: 1, offset: 0, tool }).total : radarAll.total);
  const tools = radarAll.tools.slice();
  if (appAll.length) {
    tools.push({ tool: PROJECT_CHAT_TOOL, count: appAll.length });
    tools.sort((a, b) => b.count - a.count);
  }
  // 合并分页：拿到前 offset+limit 条雷达会话就够（合并后的前 N 条最多用到雷达的前 N 条）
  const need = offset + limit;
  const radarRows: SessionRow[] = [];
  if (tool !== PROJECT_CHAT_TOOL) {
    while (radarRows.length < need && radarRows.length < radarScopedTotal) {
      const chunkLimit = Math.min(200, need - radarRows.length);
      const chunk = radar().projectSessions(dirs, { limit: chunkLimit, offset: radarRows.length, tool: tool || undefined });
      if (!chunk.rows.length) break;
      radarRows.push(...chunk.rows);
      if (chunk.rows.length < chunkLimit) break;
    }
  }
  const rowTime = (r: any) => Number(r.sourceUpdatedAt) || 0;
  // 雷达与项目对话各自已按时间倒序；同刻的雷达行在前（稳定、可预期）
  const merged: SessionRow[] = [...radarRows, ...appRows].sort((a: any, b: any) =>
    rowTime(b) - rowTime(a) || Number(a.tool === PROJECT_CHAT_TOOL) - Number(b.tool === PROJECT_CHAT_TOOL));
  const appLast = appAll[0] ? rowTime(appAll[0]) : 0;
  return {
    total: radarScopedTotal + appRows.length,
    totalAll: radarAll.totalAll + appAll.length,
    running: radarAll.running,
    lastAt: Math.max(radarAll.lastAt, appLast),
    rows: merged.slice(offset, offset + limit),
    tools,
    first: (merged[0] || null) as any,
  };
}

// ========== 对外：项目对话 ==========

export interface ProjectChatTarget {
  ok: boolean;
  error?: string;
  workspace?: Workspace;
  /** 项目对话的工作目录（本机存在的第一个目录） */
  cwd?: string;
}

/**
 * 解析一轮项目对话的目标工作区：会话的 project_id 指向 type='code' 的工作区时返回工作目录。
 * 不是工作区（笔记库项目 / 空 / 非数字）返回 null。
 * 工作目录只取本机存在的目录——项目对话只能在有代码的那台机器上跑。
 */
export function resolveChatProject(projectId: unknown): ProjectChatTarget | null {
  const id = Number(projectId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const row = db.project.get(id);
  if (!row || row.type !== 'code') return null;
  const ws = toWorkspace(row);
  if (!ws.localDirs.length) {
    return {
      ok: false,
      workspace: ws,
      error: `本机没有项目「${ws.name}」的目录（${ws.dirs.join('、') || '未配置'}），无法发起项目对话`,
    };
  }
  return { ok: true, workspace: ws, cwd: ws.localDirs[0] };
}

/**
 * 项目对话的提示词骨架：工作目录、项目身份、知识库里已有的沉淀（项目记忆 / 蒸馏档案 / 未完结工单），
 * 再附用户请求。项目对话的 cwd 是真实代码目录，与笔记库会话的提示词（buildKbPrompt）不是一份口径。
 */
export function buildProjectPrompt(ws: Workspace, question: string, cwd?: string, extraNote?: string): string {
  const workDir = cwd || ws.localDirs[0] || ws.dirs[0] || '';
  const kn = knowledgeOf(ws, memories());
  const root = noteRoot();
  const abs = (rel: string) => (root ? path.join(root, rel) : rel);
  const openTickets = ticketsOf(ws, allTickets()).filter(t => isOpenTicket(t.status));
  const lines = [
    `你现在在「项目对话」中：项目「${ws.name}」的工作目录是 ${workDir}（也是本次会话的当前工作目录）。`,
    '请直接在这个代码目录里工作：用 read / bash 查看代码与运行命令，需要改动时用 edit / write；遵守仓库里的 AGENTS.md / CLAUDE.md / README 等约定。',
  ];
  if (ws.description) lines.push(`项目说明：${ws.description}`);
  if (ws.aliases.length) lines.push(`项目别名：${ws.aliases.join('、')}`);
  const kbLines: string[] = [];
  if (kn.memory) kbLines.push(`- 项目记忆（${kn.memory.entries} 条）：${abs(kn.memory.rel)}`);
  if (kn.archive) kbLines.push(`- 项目蒸馏档案（${kn.archive.rounds} 轮）：${abs(kn.archive.rel)}`);
  if (kbLines.length) lines.push('', '知识库里这个项目已有的沉淀（动手前可按需先读，了解历史与既有约定）：', ...kbLines);
  if (openTickets.length) {
    lines.push('', `未完结工单（${openTickets.length} 条）：` + openTickets.slice(0, 8).map(t => `#${t.id} [${t.type || '工单'}/${t.status}] ${t.title}`).join('；'));
  }
  lines.push(
    '',
    '完成工作后，在回复末尾用简短中文小结：做了什么 / 改了哪些文件 / 还有什么遗留。',
  );
  if (extraNote && String(extraNote).trim()) lines.push('', String(extraNote).trim());
  lines.push('', `用户请求：${question}`);
  return lines.join('\n');
}

// ========== 对外：候选 / 总览 / 详情 ==========

/** 雷达里发现、尚未登记的项目：目录已被某个工作区覆盖的不再出现；笔记库自身不算项目。
 *  名称与目录取自 projectIndex()（按文件夹名聚合）；对话数与最近活跃 = 这些目录及其子目录里有内容的会话，
 *  与认领之后卡片 / 项目页是同一个算法——projectIndex 数的是全部会话，含探针 / 空会话，也不含子目录 */
export function listCandidates(): WorkspaceCandidate[] {
  const parents = listWorkspaces().flatMap(w => w.dirs);
  const root = noteRoot();
  const activity = radar().projectActivity();
  return radar().projectIndex()
    .filter(e => e && !e.junk)
    .filter(e => !(e.dirs || []).some(d => parents.some(p => isUnder(d, p)) || (root && isUnder(d, root))))
    .map(e => {
      // 同一路径的不同写法（同步过来的 /users/x 与 \users\x）只留一个；本机存在的排前面，认领时第一个就是主目录
      const dirs: string[] = [];
      for (const d of e.dirs || []) if (!dirs.some(x => normDir(x) === normDir(d))) dirs.push(d);
      const localDirs = dirs.filter(dirExists);
      dirs.sort((a, b) => Number(localDirs.includes(b)) - Number(localDirs.includes(a)));
      let sessions = 0, lastAt = 0;
      for (const [d, a] of activity) {
        if (dirs.some(p => isUnder(d, p))) { sessions += a.sessions; lastAt = Math.max(lastAt, a.lastAt); }
      }
      return { name: e.name, dirs, localDirs, sessions, lastAt };
    })
    .filter(c => c.sessions > 0)
    .sort((a, b) => b.lastAt - a.lastAt);
}

export function workspaceOverview(): WorkspaceOverview[] {
  const mem = memories();
  const tickets = allTickets();
  const index = radar().projectIndex();
  return listWorkspaces()
    .map(ws => {
      const act = activityOf(ws, index, { limit: 1 });
      const last = act.first;
      return {
        ...ws,
        ...knowledgeOf(ws, mem),
        sessions: act.total,
        running: act.running,
        lastAt: act.lastAt,
        lastTitle: last ? (last.title || last.firstUser || '') : '',
        lastTool: last ? last.tool : '',
        openTickets: ticketsOf(ws, tickets).filter(t => isOpenTicket(t.status)).length,
      };
    })
    .sort((a, b) => b.lastAt - a.lastAt || a.name.localeCompare(b.name));
}

export function workspaceDetail(id: number, opts: { limit?: number; offset?: number; tool?: string } = {}):
  { ok: boolean; error?: string; detail?: WorkspaceDetail } {
  const row = db.project.get(Number(id));
  if (!row || row.type !== 'code') return { ok: false, error: '项目不存在或已解除登记' };
  const ws = toWorkspace(row);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const tool = String(opts.tool || '').trim();
  const act = activityOf(ws, radar().projectIndex(), { limit: Math.min(Math.max(Number(opts.limit) || 30, 1), 200), offset, tool });
  const mem = memories();
  const tickets = ticketsOf(ws, allTickets());
  const last = act.first;
  return {
    ok: true,
    detail: {
      ...ws,
      ...knowledgeOf(ws, mem),
      sessions: act.total,
      running: act.running,
      lastAt: act.lastAt,
      lastTitle: last ? (last.title || last.firstUser || '') : '',
      lastTool: last ? last.tool : '',
      openTickets: tickets.filter(t => isOpenTicket(t.status)).length,
      tools: act.tools,
      sessionsAll: act.totalAll,
      sessionsRows: act.rows,
      loaded: offset + act.rows.length,
      tickets,
    },
  };
}

// ========== 对外：登记 / 修改 / 解除登记 ==========

function cleanInput(input: WorkspaceInput): { name: string; aliases: string[]; dirs: string[]; description: string; error?: string } {
  const name = String(input.name || '').trim();
  const dirs = parseList(input.dirs);
  const description = String(input.description || '').trim();
  if (!name) return { name, aliases: [], dirs, description, error: '请填写项目名称' };
  if (!dirs.length) return { name, aliases: [], dirs, description, error: '至少需要一个项目目录' };
  // 别名不能和名称重复（重复没有意义，还会让按名匹配多算一次）
  const aliases = parseList(input.aliases).filter(a => normName(a) !== normName(name));
  return { name, aliases, dirs, description };
}

/** 登记（不传 id）或修改（传 id）工作区 */
export function saveWorkspace(input: WorkspaceInput, id?: number):
  { ok: boolean; error?: string; workspace?: Workspace } {
  const c = cleanInput(input || {});
  if (c.error) return { ok: false, error: c.error };
  const wid = Number(id) || 0;
  const dup = listWorkspaces().find(w => w.id !== wid && normName(w.name) === normName(c.name));
  if (dup) return { ok: false, error: `已经有一个叫「${dup.name}」的项目了` };
  const data = {
    name: c.name,
    dir: c.dirs[0],
    description: c.description,
    dirs: JSON.stringify(c.dirs),
    aliases: JSON.stringify(c.aliases),
  };
  let target = wid;
  if (target) {
    if (!db.project.get(target)) return { ok: false, error: '项目不存在或已解除登记' };
    db.project.update(target, data);
  } else {
    target = Number(db.project.add(c.name, 'code', c.dirs[0], c.description, '').id);
    db.project.update(target, data);
  }
  logger.info('[Workspace] %s「%s」: %s', wid ? '已更新' : '已登记', c.name, c.dirs.join(' | '));
  return { ok: true, workspace: toWorkspace(db.project.get(target)) };
}

/** 解除登记：只删登记行，雷达里的对话、笔记库里的记忆与工单都不动 */
export function unregisterWorkspace(id: number): { ok: boolean; error?: string } {
  const row = db.project.get(Number(id));
  if (!row || row.type !== 'code') return { ok: false, error: '项目不存在或已解除登记' };
  db.project.removeWorkspace(Number(id));
  logger.info('[Workspace] 已解除登记「%s」(id=%s)', row.name, id);
  return { ok: true };
}
