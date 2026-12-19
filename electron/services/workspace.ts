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
import * as db from './database';
import logger from './logger';
import type { SessionRow } from '../radar/radar-db';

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

function activityOf(ws: Workspace, index: ReturnType<RadarModule['agentRadar']['projectIndex']>, opts: { limit: number; offset?: number; tool?: string }) {
  return radar().projectSessions(coveredDirs(ws, index), opts);
}

export function workspaceOverview(): WorkspaceOverview[] {
  const mem = memories();
  const tickets = allTickets();
  const index = radar().projectIndex();
  return listWorkspaces()
    .map(ws => {
      const act = activityOf(ws, index, { limit: 1 });
      const last = act.rows[0];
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
  const last = act.rows[0];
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
