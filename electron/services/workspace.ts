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
 *
 * 在工作区目录里跑 pi 的「项目对话」与飞书路由不在这里，见后续阶段。
 * 雷达 / 知识库两个模块一律惰性 require：它们之间已有循环依赖，顶层 import 会在启动期拿到半成品。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as db from './database';
import logger from './logger';
import type { SessionRow } from '../radar/radar-db';

/** 时间线上应用内「项目对话」的 tool 标识（雷达采集的外部工具各有自己的 tool 名） */
export const PROJECT_CHAT_TOOL = 'qihang';
/** 在软件里派发运行的智能体（对话不入 MengTide 自有对话摘要/引用） */
function isManagedAgentName(agent: unknown): boolean {
  const a = String(agent || '').trim().toLowerCase();
  return a === 'claude' || a === 'dsh' || a === 'opencode';
}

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
  /** 按用途分区的总数（传 scope 时返回）：工作区问答 / 其他智能体采集 */
  scopes?: WorkspaceScopes;
  tickets: WorkspaceTicket[];
}

export interface WorkspaceScopes {
  chat: number;
  radar: number;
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
function noteRoot(): string {
  try { return require('../radar/note-layout').getDefaultNoteRoot() || ''; } catch { return ''; }
}

function dirExists(d: string): boolean {
  try { return fs.statSync(d).isDirectory(); } catch { return false; }
}

// ========== 笔记库正本：qihang-work/工作区/<名称>.md（跨设备同步） ==========
// 工作区登记的正本是笔记库 md（随笔记库跨设备同步），本机 prj_projects 行只是投影：
//   - 登记 / 修改 / 解除登记先改 md，再同步回本机表；
//   - 本地旧登记（没有 sync_key）首次同步时自动导出为 md 并回填 key；
//   - 他机改了名字 / 别名 / 目录 / 说明，本机同步后按 key 更新对应行；
//   - 他机解除登记（md 被删），本机同步后移除该行（不动任何会话）。

export interface WorkspaceNote {
  key: string;
  name: string;
  aliases: string[];
  dirs: string[];
  description: string;
  created: string;
  modified: string;
}

function workspacesLayout(): { dir: string; rel: string } | null {
  const root = noteRoot();
  if (!root) return null;
  let rel = 'qihang-work/工作区';
  try {
    const layout: any = require('../radar/note-layout');
    if (layout && layout.WORKSPACES_DIR) rel = String(layout.WORKSPACES_DIR);
  } catch { /* 用默认目录 */ }
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(root)) return null;
  return { dir: abs, rel };
}

function yq(v: unknown): string { return JSON.stringify(String(v ?? '')); }
function yunq(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (s.startsWith('"')) { try { const p = JSON.parse(s); if (typeof p === 'string') return p; } catch { /* 按原文 */ } }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  return s;
}
function yList(raw: unknown): string[] {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  try {
    const a = JSON.parse(s);
    if (Array.isArray(a)) return a.map((x) => String(x ?? '').trim()).filter(Boolean);
  } catch { /* 非法 JSON 按空处理 */ }
  return [];
}

function workspaceFileName(name: string): string {
  const s = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\- ]+|[.\- ]+$/g, '')
    .slice(0, 60);
  return (s || '未命名工作区') + '.md';
}

function serializeWorkspaceNote(n: WorkspaceNote): string {
  return [
    '---',
    'app: qihang-work',
    'type: workspace',
    `key: ${yq(n.key)}`,
    `name: ${yq(n.name)}`,
    `aliases: ${JSON.stringify(n.aliases || [])}`,
    `dirs: ${JSON.stringify(n.dirs || [])}`,
    `description: ${yq(n.description || '')}`,
    `created: ${yq(n.created || '')}`,
    `modified: ${yq(n.modified || '')}`,
    '---',
    '',
    `# ${n.name}`,
    '',
  ].join('\n');
}

function parseWorkspaceNote(raw: string): WorkspaceNote | null {
  const s = String(raw || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!s.startsWith('---\n')) return null;
  const end = s.indexOf('\n---', 4);
  if (end < 0) return null;
  const fm: Record<string, string> = {};
  for (const line of s.slice(4, end).split('\n')) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (yunq(fm.type) !== 'workspace') return null;
  const name = yunq(fm.name).trim();
  if (!name) return null;
  return {
    key: yunq(fm.key).trim(),
    name,
    aliases: yList(fm.aliases),
    dirs: yList(fm.dirs),
    description: yunq(fm.description).trim(),
    created: yunq(fm.created).trim(),
    modified: yunq(fm.modified).trim(),
  };
}

/** 扫描笔记库工作区目录，返回解析出的每条工作区正本（缺 key 的旧文件补一个 key 并回写） */
function scanWorkspaceNotes(): Array<{ abs: string; note: WorkspaceNote }> {
  const lay = workspacesLayout();
  if (!lay || !fs.existsSync(lay.dir)) return [];
  const out: Array<{ abs: string; note: WorkspaceNote }> = [];
  let names: string[] = [];
  try { names = fs.readdirSync(lay.dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { return []; }
  for (const f of names) {
    const abs = path.join(lay.dir, f);
    try { if (!fs.statSync(abs).isFile()) continue; } catch { continue; }
    let raw = '';
    try { raw = fs.readFileSync(abs, 'utf-8'); } catch { continue; }
    const note = parseWorkspaceNote(raw);
    if (!note) continue;
    if (!note.key) {
      note.key = crypto.randomUUID();
      try { fs.writeFileSync(abs, serializeWorkspaceNote(note), 'utf-8'); } catch { /* 只读也能用 */ }
    }
    out.push({ abs, note });
  }
  return out;
}

/** 写一条工作区正本 md（按 key 找旧文件：改名后写新文件名并删掉旧文件） */
function writeWorkspaceNote(note: WorkspaceNote): { ok: boolean; error?: string } {
  const lay = workspacesLayout();
  if (!lay) return { ok: false, error: '没有可用的笔记库' };
  try {
    fs.mkdirSync(lay.dir, { recursive: true });
    const existing = scanWorkspaceNotes().filter((x) => x.note.key === note.key);
    let target = path.resolve(lay.dir, workspaceFileName(note.name));
    if (!target.startsWith(lay.dir)) return { ok: false, error: '非法路径' };
    // 目标文件名被别的工作区占用：加 key 短码避免覆盖
    if (existing.some((x) => x.abs !== target) && fs.existsSync(target)) {
      const ext = target.slice(0, -3);
      target = `${ext}-${note.key.slice(0, 6)}.md`;
    }
    fs.writeFileSync(target, serializeWorkspaceNote(note), 'utf-8');
    for (const x of existing) {
      if (x.abs !== target) { try { fs.unlinkSync(x.abs); } catch { /* 旧文件删不掉不影响 */ } }
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 目录路径归一化（比较重复 / 解除登记用） */
function normDirPath(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function removeWorkspaceNote(key: string): void {
  if (!key) return;
  for (const x of scanWorkspaceNotes()) {
    if (x.note.key !== key) continue;
    try { fs.unlinkSync(x.abs); } catch { /* 忽略 */ }
  }
}

function nowStamp(): string {
  try { return require('./time-util').nowLocal(); } catch { /* 兜底 */ }
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

let workspacesSyncAt = 0;
let workspacesSyncRoot = '';
let workspacesSyncing = false;

export interface WorkspaceSyncResult { imported: number; updated: number; exported: number; removed: number }

/**
 * 把笔记库「工作区/」正本同步进本机 prj_projects（type='code'）：
 *   - 按 sync_key 匹配本地行；本地还没 key 的旧登记先按名称匹配，再兜底导出为 md；
 *   - 本机有 key 但 md 已不存在 → 视为他机已解除登记，移除本机行（不动会话）。
 * 默认 2 秒节流（列表读取时自动触发），force=true 立即执行。
 */
export function syncWorkspacesFromNotes(force = false): WorkspaceSyncResult {
  const res: WorkspaceSyncResult = { imported: 0, updated: 0, exported: 0, removed: 0 };
  const root = noteRoot();
  const lay = workspacesLayout();
  if (!root || !lay) return res;
  if (!force && workspacesSyncing) return res;
  if (!force && workspacesSyncRoot === root && Date.now() - workspacesSyncAt < 2000) return res;
  workspacesSyncing = true;
  try {
    try { fs.mkdirSync(lay.dir, { recursive: true }); } catch { /* 不存在也能继续 */ }
    const notes = scanWorkspaceNotes();
    const noteByKey = new Map(notes.map((x) => [x.note.key, x.note]));
    const rows = db.project.list('code') as any[];
    const usedKeys = new Set<string>();
    for (const row of rows) {
      const key = String(row.sync_key || '').trim();
      const current = toWorkspace(row);
      let note = key ? noteByKey.get(key) : undefined;
      if (note) {
        usedKeys.add(note.key);
        // 清理同一工作区的重复正本（历史上同一登记被写成多个不同 key 的 md，解除登记时会漏删导致复活）
        const sameDirs = (a: string[], b: string[]) => a.length === b.length
          && a.map((d) => normDirPath(d)).sort().join('|') === b.map((d) => normDirPath(d)).sort().join('|');
        for (const x of notes) {
          if (x.note.key === note.key) continue;
          if (normName(x.note.name) === normName(note.name) && sameDirs(x.note.dirs, note.dirs)) {
            try { fs.unlinkSync(x.abs); } catch { /* 删不掉不影响同步 */ }
            logger.info('[Workspace] 清理重复的工作区正本: %s', path.basename(x.abs));
          }
        }
        // 内容有差异（他机改名/改别名/改目录/改说明）→ 更新本机行
        const same = note.name === current.name
          && JSON.stringify(note.aliases) === JSON.stringify(current.aliases)
          && JSON.stringify(note.dirs) === JSON.stringify(current.dirs)
          && String(note.description || '') === current.description;
        if (!same) {
          db.project.update(Number(row.id), {
            name: note.name,
            dir: note.dirs[0] || '',
            dirs: JSON.stringify(note.dirs),
            aliases: JSON.stringify(note.aliases),
            description: note.description,
          });
          res.updated++;
        }
        continue;
      }
      if (key) {
        // 本地有 key 但 md 已消失 = 被其他设备解除登记（或手工删掉了正本）
        db.project.removeWorkspace(Number(row.id));
        res.removed++;
        continue;
      }
      // 本地旧登记还没有 key：先按名称/别名匹配已有正本（他机已导出过），否则导出为本机正本
      const byName = notes.find((x) => !usedKeys.has(x.note.key) && normName(x.note.name) === normName(current.name))
        || notes.find((x) => !usedKeys.has(x.note.key) && x.note.aliases.some((a) => normName(a) === normName(current.name)));
      if (byName) {
        usedKeys.add(byName.note.key);
        const n = byName.note;
        db.project.update(Number(row.id), {
          name: n.name,
          dir: n.dirs[0] || '',
          dirs: JSON.stringify(n.dirs),
          aliases: JSON.stringify(n.aliases),
          description: n.description,
          sync_key: n.key,
        });
        res.updated++;
        continue;
      }
      const newKey = crypto.randomUUID();
      const written = writeWorkspaceNote({
        key: newKey, name: current.name, aliases: current.aliases, dirs: current.dirs,
        description: current.description, created: current.createdAt || nowStamp(), modified: current.updatedAt || nowStamp(),
      });
      if (written.ok) {
        db.project.update(Number(row.id), { sync_key: newKey });
        usedKeys.add(newKey);
        res.exported++;
      }
    }
    // 他机新建的工作区正本 → 本机登记行
    for (const { note } of notes) {
      if (usedKeys.has(note.key)) continue;
      const dup = (db.project.list('code') as any[]).some((r) => normName(r.name) === normName(note.name));
      if (dup) continue; // 同名本地行已在上面按名称认领过
      const added = db.project.add(note.name, 'code', note.dirs[0] || '', note.description, '');
      db.project.update(Number(added.id), {
        dirs: JSON.stringify(note.dirs),
        aliases: JSON.stringify(note.aliases),
        sync_key: note.key,
      });
      usedKeys.add(note.key);
      res.imported++;
    }
    if (res.imported || res.updated || res.exported || res.removed) {
      logger.info('[Workspace] 笔记库工作区同步：新增 %d / 更新 %d / 导出 %d / 移除 %d', res.imported, res.updated, res.exported, res.removed);
    }
  } catch (e: any) {
    logger.warn('[Workspace] 同步笔记库工作区失败: %s', e?.message || e);
  } finally {
    workspacesSyncing = false;
    workspacesSyncAt = Date.now();
    workspacesSyncRoot = root;
  }
  return res;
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
  // 懒同步：把笔记库「工作区/」正本（含他机同步过来的）并进本机登记表，2 秒节流
  try { syncWorkspacesFromNotes(); } catch { /* 同步失败不阻断列表 */ }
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
    // 统一对话表里的智能体：pi = MengTide 原生对话，claude / dsh = 受管智能体会话（前端据此打开开发对话面板）
    agent: String(r.active_agent || 'pi'),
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

/** 本机托管派发（智能体运行窗口那批）落在项目目录里的会话：用 external_id 把雷达里同一会话去重 */
function managedRunsOf(dirs: string[]): Array<{ id: string; cwd: string; externalId: string }> {
  if (!dirs.length) return [];
  try {
    const rows = db.q('SELECT id, cwd, external_id FROM agent_run_sessions') as any[];
    return (Array.isArray(rows) ? rows : [])
      .map(r => ({ id: String(r?.id || ''), cwd: String(r?.cwd || ''), externalId: String(r?.external_id || '') }))
      .filter(r => r.id && dirs.some(d => isUnder(r.cwd, d)));
  } catch { return []; }
}

/**
 * 项目对话的合并时间线：雷达采集的外部工具会话（按目录及子目录）+ 应用内项目对话（按 project_id），
 * 按最近活动时间倒序，同一分页口径返回总数 / 工具分布 / 进行中数。
 * 两个关键口径：不带工具筛选时的总数与分布用于顶部概要条；过滤只影响返回的行与本工具的总数。
 * 传 scope 时按用途分区返回（chat / radar），并带回两个分区的总数 scopes。
 */
function activityOf(ws: Workspace, index: ReturnType<RadarModule['agentRadar']['projectIndex']>, opts: { limit: number; offset?: number; tool?: string; scope?: string }) {
  const dirs = coveredDirs(ws, index);
  const tool = String(opts.tool || '').trim();
  const scope = String(opts.scope || '').trim();
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 200);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const appAll = conversationsOf(ws);
  const rowTime0 = (r: any) => Number(r.sourceUpdatedAt) || 0;
  const byTime0 = (a: any, b: any) => rowTime0(b) - rowTime0(a);

  // 分区视图：工作区问答 / 其他智能体采集
  if (scope === 'chat' || scope === 'radar') {
    const radarAll = radar().projectSessions(dirs, { limit: 1, offset: 0 });
    // 拉全量雷达行（按 200 条分块，最多 20 块防极端情况）用来归类计数——工作区页按需分页，计数需要看全
    const radarRows: SessionRow[] = [];
    for (let i = 0, guard = 0; i < radarAll.totalAll && guard < 20; guard++) {
      const chunk = radar().projectSessions(dirs, { limit: 200, offset: i });
      if (!chunk.rows.length) break;
      radarRows.push(...chunk.rows);
      i += chunk.rows.length;
      if (chunk.rows.length < 200) break;
    }
    // 受管派发的会话已经在左侧「开发对话」树里出现，雷达里的同一会话不再重复出现在其他智能体采集
    const managed = managedRunsOf(ws.dirs);
    const managedExt = new Set(managed.map(m => m.externalId).filter(Boolean));
    const radarSorted = radarRows.filter(r => !managedExt.has(String(r.sessionId || ''))).sort(byTime0);
    const chatSorted = appAll.slice().sort(byTime0);
    const toolCounts = (list: SessionRow[]) => {
      const m = new Map<string, number>();
      for (const r of list) m.set(r.tool, (m.get(r.tool) || 0) + 1);
      return [...m.entries()].map(([t, count]) => ({ tool: t, count })).sort((a, b) => b.count - a.count);
    };
    const scopes: WorkspaceScopes = {
      chat: appAll.length,
      radar: radarSorted.length,
    };
    let picked: SessionRow[];
    let toolsOut: Array<{ tool: string; count: number }>;
    if (scope === 'chat') {
      picked = tool && tool !== PROJECT_CHAT_TOOL ? [] : chatSorted;
      toolsOut = appAll.length ? [{ tool: PROJECT_CHAT_TOOL, count: appAll.length }] : [];
    } else {
      toolsOut = toolCounts(radarSorted);
      picked = tool ? radarSorted.filter(r => r.tool === tool) : radarSorted;
    }
    return {
      total: picked.length,
      totalAll: scopes.chat + scopes.radar,
      running: picked.filter(r => String(r.state || '') === 'running').length,
      lastAt: Math.max(radarAll.lastAt, chatSorted[0] ? rowTime0(chatSorted[0]) : 0),
      rows: picked.slice(offset, offset + limit),
      tools: toolsOut,
      scopes,
      first: (picked[0] || null) as any,
    };
  }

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
  // 分区计数（工作区问答 / 其他智能体采集）在默认时间线请求里也要带回：
  // 受管派发的会话已在左侧「开发对话」树里，雷达里的同一会话不计入「其他智能体采集」
  let radarScoped = radarAll.totalAll;
  const managedExtN = new Set(managedRunsOf(ws.dirs).map(m => m.externalId).filter(Boolean));
  if (managedExtN.size && radarAll.totalAll > 0) {
    const seen = new Set<string>();
    for (let i = 0, guard = 0; i < radarAll.totalAll && guard < 20; guard++) {
      const chunk = radar().projectSessions(dirs, { limit: 200, offset: i });
      if (!chunk.rows.length) break;
      for (const r of chunk.rows) {
        const sid = String(r.sessionId || '');
        if (managedExtN.has(sid)) seen.add(sid);
      }
      i += chunk.rows.length;
      if (chunk.rows.length < 200) break;
    }
    radarScoped = Math.max(0, radarAll.totalAll - seen.size);
  }
  const scopesOut: WorkspaceScopes = { chat: appAll.length, radar: radarScoped };
  return {
    total: radarScopedTotal + appRows.length,
    totalAll: radarAll.totalAll + appAll.length,
    running: radarAll.running,
    lastAt: Math.max(radarAll.lastAt, appLast),
    rows: merged.slice(offset, offset + limit),
    tools,
    scopes: scopesOut,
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

// ========== 项目对话：历史对话检索（让每次上下文更精准） ==========

/** 一条可供 AI 参考、也能在项目页点开的历史记录 */
export interface ProjectHistoryRef {
  /** app = 应用内 / 飞书项目对话（可继续聊）；radar = 其他智能体采集的会话（只读） */
  mode: 'app' | 'radar';
  sessionId: string;
  /** 雷达工具 id；应用内项目对话固定 'qihang' */
  tool: string;
  title: string;
  /** app：'ui' | 'feishu'；radar：工具 id */
  source: string;
  sourceLabel: string;
  /** 展示用时间（东八区） */
  time: string;
  timeMs: number;
  /** 与本次问题相关的对话片段（截断后） */
  snippet: string;
  /** 关键词命中数（仅用于排序，可不展示） */
  hits?: number;
}

export interface ProjectPromptContext {
  prompt: string;
  refs: ProjectHistoryRef[];
  keywords: string[];
}

const HISTORY_TOOL_LABELS: Record<string, string> = {
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code',
  autoclaw: 'AutoClaw', stepcode: 'StepCode', qihang: 'MengTide',
};
function historyToolLabel(tool: string): string {
  return HISTORY_TOOL_LABELS[tool] || tool || '会话';
}

/** 提问里的虚词 / 指令词：检索历史前先去掉，避免「查一下」「做好了没有」之类干扰命中 */
const HISTORY_STOP_PHRASES = [
  '查一下', '查一查', '查询一下', '帮我查一下', '帮我看一下', '帮我看看', '帮我查', '帮忙查', '帮我看',
  '看一下', '看看', '看下', '请问', '告诉我', '帮我', '帮忙', '这个项目', '那个项目', '项目里',
  '做好了没有', '做好了吗', '做好了没', '做好没有', '做好了', '做好没', '做好',
  '完成了没有', '完成了吗', '完成了没', '完成没有', '完成了', '完成没', '完成',
  '做完了没', '做完了吗', '做完了', '做完没', '做完', '写完了没', '写完了吗', '写完了', '写完没', '写完',
  '改完了没', '改完了吗', '改完了', '改完没', '改完', '实现了没', '实现了吗', '实现了', '实现',
  '上线了吗', '上线没', '进度如何', '进度怎么样', '进展情况', '目前', '现在', '是否', '有没有',
  '怎么样', '怎么', '如何', '什么', '哪些', '为什么', '是不是', '能否', '可以', '没有',
  '相关', '历史', '记录', '对话', '功能', '模块', '页面', '接口', '逻辑', '问题', '情况', '进度',
  '检查一下', '排查一下', '确认一下', '分析一下', '了解一下', '说明一下', '解释一下',
  '检查', '排查', '确认', '分析', '了解', '说明', '解释', '一下', '这个', '那个', '我们', '需要', '应该',
].sort((a, b) => b.length - a.length);

const HISTORY_ASCII_STOP = new Set([
  'the', 'and', 'for', 'how', 'what', 'is', 'are', 'to', 'in', 'of', 'with', 'on', 'a', 'an', 'can', 'do', 'does',
  'check', 'please', 'project', 'code', 'fix', 'done', 'status', 'about', 'this', 'that', 'it',
]);

/** 从用户问题里提取检索关键词（纯函数，便于单测）：中文整词 + 2 字切片、英文单词；去掉提问虚词与项目名本身 */
export function extractHistoryKeywords(question: string, opts: { projectName?: string; aliases?: string[] } = {}): string[] {
  let s = String(question || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ');
  s = s.replace(/https?:\/\/\S+/g, ' ');
  for (const p of HISTORY_STOP_PHRASES) s = s.split(p).join(' ');
  const skip = new Set<string>([opts.projectName || '', ...(opts.aliases || [])].map(normName).filter(Boolean));
  const out: string[] = [];
  const add = (raw: string) => {
    if (out.length >= 8) return;
    const k = String(raw || '').trim().replace(/^[的]+/, '').replace(/[的了吗呢吧啊呀哦嘛]+$/, '');
    if (k.length < 2 || k.length > 24) return;
    if (/^[\d._-]+$/.test(k)) return;
    if (skip.has(normName(k))) return;
    const lower = k.toLowerCase();
    if (HISTORY_ASCII_STOP.has(lower)) return;
    if (out.some(x => x.toLowerCase() === lower)) return;
    out.push(k);
  };
  const tokens = s.split(/[^一-龥A-Za-z0-9_.-]+/).filter(Boolean);
  for (const token of tokens) {
    const runs = token.match(/[A-Za-z0-9_.-]+|[一-龥]+/g) || [];
    for (const run of runs) {
      if (/^[A-Za-z0-9_.-]+$/.test(run)) {
        add(run);
      } else {
        if (run.length < 2) continue;
        add(run.slice(0, 16));
        // 中文长词补 2 字切片：口语里常带「拼多多打单」这类连写词，切片能命中正文或标题里的部分词
        if (run.length <= 12) {
          for (let i = 0; i + 1 < run.length && out.length < 8; i++) add(run.slice(i, i + 2));
        }
      }
    }
  }
  return out;
}

function countKeywordHits(text: string, keywords: string[]): number {
  if (!text || !keywords.length) return 0;
  const lower = text.toLowerCase();
  let hits = 0;
  for (const k of keywords) {
    const kw = String(k || '').toLowerCase();
    if (kw && lower.includes(kw)) hits++;
  }
  return hits;
}

function cleanHistoryText(text: unknown): string {
  return String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function snippetAround(text: unknown, keywords: string[], max = 260): string {
  const s = cleanHistoryText(text);
  if (!s) return '';
  const lower = s.toLowerCase();
  let first = -1;
  for (const k of keywords) {
    const at = lower.indexOf(String(k || '').toLowerCase());
    if (at >= 0 && (first < 0 || at < first)) first = at;
  }
  const start = first > 90 ? first - 70 : 0;
  let out = s.slice(start, start + max);
  if (start > 0) out = '…' + out;
  if (start + max < s.length) out += '…';
  return out;
}

function fmtHistoryTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  } catch { return ''; }
}

/** 应用内 / 飞书项目对话里检索：项目下 mode='project' 的历史消息，排除当前会话 */
function searchAppHistory(ws: Workspace, keywords: string[], excludeSessionId?: string, limit = 4): ProjectHistoryRef[] {
  try {
    const chat: any = (db as any)?.chat;
    if (!chat) return [];
    let metaRows: any[] = [];
    if (typeof chat.projectConversations === 'function') metaRows = chat.projectConversations(ws.id) || [];
    const meta = new Map<string, any>(metaRows.map(r => [String(r.session_id || ''), r]));
    const rows: any[] = (typeof chat.searchProjectMessages === 'function' && keywords.length)
      ? (chat.searchProjectMessages(ws.id, keywords, excludeSessionId, Math.min(300, Math.max(160, limit * 20))) || [])
      : [];
    const bySession = new Map<string, { row: any; hits: number; snippet: string }>();
    for (const r of rows) {
      const sid = String(r.session_id || '');
      if (!sid || (excludeSessionId && sid === excludeSessionId)) continue;
      const content = String(r.content || '');
      const hits = countKeywordHits(content, keywords);
      if (!hits) continue;
      const prev = bySession.get(sid);
      if (!prev || hits > prev.hits) bySession.set(sid, { row: r, hits, snippet: snippetAround(content, keywords) });
    }
    // 兼容没有 searchProjectMessages 的旧实现 / 测试桩：用会话的首条问题与最后回复匹配
    if (!rows.length && typeof chat.searchProjectMessages !== 'function') {
      for (const m of metaRows) {
        const sid = String(m.session_id || '');
        if (!sid || (excludeSessionId && sid === excludeSessionId)) continue;
        const text = `${m.first_user || ''}\n${m.last_assistant || ''}`;
        const hits = countKeywordHits(text, keywords);
        if (hits) bySession.set(sid, { row: m, hits, snippet: snippetAround(m.last_assistant || m.first_user || '', keywords) });
      }
    }
    const out: ProjectHistoryRef[] = [];
    for (const [sid, item] of bySession) {
      const m = meta.get(sid) || item.row;
      // 受管 Claude Code / DSH 对话（统一入库后也在 prj_messages 里）不作为 MengTide 对话的历史引用：
      // 它们要在开发对话面板里继续，引用了也打不开成工作区问答
      if (String(m.active_agent || 'pi').toLowerCase() !== 'pi') continue;
      const source = String(item.row.source || m.source || 'ui');
      const title = String(m.title || item.row.title || '').trim() || cleanHistoryText(m.first_user || '').slice(0, 60) || '项目对话';
      const timeMs = parseDbTime(m.updated_at || item.row.updated_at) || parseDbTime(item.row.created_at || m.created_at);
      out.push({
        mode: 'app', sessionId: sid, tool: PROJECT_CHAT_TOOL, title, source,
        sourceLabel: source === 'feishu' ? '飞书' : '应用内',
        time: fmtHistoryTime(timeMs), timeMs,
        snippet: item.snippet || cleanHistoryText(m.last_assistant || m.first_user || '').slice(0, 260),
        hits: item.hits,
      });
    }
    return out.sort((a, b) => (b.hits || 0) - (a.hits || 0) || b.timeMs - a.timeMs).slice(0, limit);
  } catch (e: any) {
    logger.warn('[Workspace] 检索应用内项目对话失败: %s', e?.message || e);
    return [];
  }
}

function radarScopeDirs(ws: Workspace): string[] {
  try {
    const r: any = radar();
    if (r && typeof r.projectIndex === 'function') {
      const dirs = coveredDirs(ws, r.projectIndex() || []);
      if (dirs.length) return dirs;
    }
  } catch { /* 忽略，退回工作区自身目录 */ }
  return ws.dirs.slice();
}

// ========== 自有对话 AI 摘要（统一目录 qihang-work/会话/，type: chat-session；兼容旧目录 AI对话/）作为资料引用 ==========
// 摘要正本在笔记库（随笔记库跨设备同步）；派发给 Claude Code / DSH / OpenCode 的任务对话不算自有对话。
interface ChatDigestSummaryOnDisk { sessionId: string; title: string; projectDir: string; summary: string; agent: string; ts: number }
function yamlStr(raw: string): string {
  const s = String(raw || '').trim();
  if (s.startsWith('"') && s.endsWith('"')) { try { return JSON.parse(s); } catch { return s.slice(1, -1); } }
  return s;
}
function tsFromNoteTime(s: string): number {
  const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]) - 8, Number(m[5]), 0);
}
/** 只读文件头几百字节，快速判断是否自有对话摘要（统一目录里混放大量外部工具会话摘要） */
function fileHead(abs: string, bytes = 768): string {
  try {
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(bytes);
      const n = fs.readSync(fd, buf, 0, bytes, 0);
      return buf.subarray(0, n).toString('utf-8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}
function readChatDigestSummaries(): ChatDigestSummaryOnDisk[] {
  const root = noteRoot();
  if (!root) return [];
  const byId = new Map<string, ChatDigestSummaryOnDisk>();
  // 统一目录 会话/ 优先，旧目录 AI对话/ 兼容读（同会话取较新的一份）
  for (const rel of [path.join('qihang-work', '会话'), path.join('qihang-work', 'AI对话')]) {
    const dir = path.join(root, rel);
    if (!dirExists(dir)) continue;
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { continue; }
    for (const f of files) {
      const abs = path.join(dir, f);
      const head = fileHead(abs);
      if (!/^---\n[\s\S]*?\ntype:\s*"?chat-session"?\s*\n/.test(head)) continue;
      let raw = '';
      try { raw = fs.readFileSync(abs, 'utf-8'); } catch { continue; }
      const s = raw.replace(/^﻿/, '').replace(/\r\n/g, '\n');
      if (!s.startsWith('---\n')) continue;
      const end = s.indexOf('\n---', 4);
      if (end < 0) continue;
      const fm: Record<string, string> = {};
      for (const line of s.slice(4, end).split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) fm[line.slice(0, i).trim()] = yamlStr(line.slice(i + 1));
      }
      if (fm.type !== 'chat-session' || !fm.id) continue;
      if (isManagedAgentName(fm.agent)) continue;
      const body = s.slice(end + 4).replace(/^\s+/, '');
      const m = body.match(/## 摘要\s*\n([\s\S]*?)(?=\n## 轮次时间线|$)/);
      const summary = (m ? m[1] : '').trim();
      if (!summary) continue;
      const item: ChatDigestSummaryOnDisk = {
        sessionId: fm.id,
        title: fm.title || '',
        projectDir: fm.project_dir || '',
        summary,
        agent: fm.agent || '',
        ts: tsFromNoteTime(fm.chat_time || '') || tsFromNoteTime(fm.updated || '') || tsFromNoteTime(fm.created || ''),
      };
      const old = byId.get(item.sessionId);
      if (!old || item.ts > old.ts) byId.set(item.sessionId, item);
    }
  }
  return Array.from(byId.values());
}

/** 自有对话 AI 摘要里检索：按项目目录（含子目录）归属 + 标题 / 摘要命中关键词 */
function searchChatDigestHistory(ws: Workspace, keywords: string[], excludeSessionId?: string, limit = 4): ProjectHistoryRef[] {
  try {
    if (!keywords.length) return [];
    const out: ProjectHistoryRef[] = [];
    for (const n of readChatDigestSummaries()) {
      if (!n.sessionId || (excludeSessionId && n.sessionId === excludeSessionId)) continue;
      if (!n.projectDir || !ws.dirs.some((d) => isUnder(n.projectDir, d))) continue;
      let local: any = null;
      try { local = typeof (db as any)?.chat?.getSession === 'function' ? (db as any).chat.getSession(n.sessionId) : null; } catch { local = null; }
      if (local && isManagedAgentName(local.active_agent)) continue;
      const hits = countKeywordHits(`${n.title}\n${n.summary}`, keywords);
      if (!hits) continue;
      const source = local ? String(local.source || 'ui') : '';
      const useApp = !!local;
      out.push({
        mode: useApp ? 'app' : 'radar',
        sessionId: n.sessionId,
        tool: PROJECT_CHAT_TOOL,
        title: n.title || cleanHistoryText(n.summary).slice(0, 60) || 'MengTide 对话',
        source: useApp ? (source || 'ui') : PROJECT_CHAT_TOOL,
        sourceLabel: useApp ? (source === 'feishu' ? '飞书' : '应用内') : 'MengTide',
        time: fmtHistoryTime(n.ts), timeMs: n.ts,
        snippet: snippetAround(n.summary, keywords),
        hits,
      });
    }
    return out.sort((a, b) => (b.hits || 0) - (a.hits || 0) || b.timeMs - a.timeMs).slice(0, limit);
  } catch (e: any) {
    logger.warn('[Workspace] 检索自有对话摘要失败: %s', e?.message || e);
    return [];
  }
}

/** 雷达采集的其他智能体会话里检索（限定本项目目录） */
function searchRadarHistory(ws: Workspace, keywords: string[], limit = 4): ProjectHistoryRef[] {
  try {
    const r: any = radar();
    if (!r || !keywords.length) return [];
    const dirs = radarScopeDirs(ws);
    if (!dirs.length) return [];
    const scope = { projectDirs: dirs };
    const msgHits: any[] = typeof r.searchMessagesAny === 'function'
      ? (r.searchMessagesAny(keywords, { limit: Math.min(600, Math.max(120, limit * 20)), scope }) || []) : [];
    const sessionHits: any[] = typeof r.searchSessionsByText === 'function'
      ? (r.searchSessionsByText(keywords, Math.min(30, Math.max(8, limit * 2)), scope) || []) : [];
    const byKey = new Map<string, ProjectHistoryRef>();
    const makeRef = (row: any, snippet: string, hits: number, extraMs?: number): ProjectHistoryRef => {
      const tool = String(row.tool || '');
      const sessionId = String(row.sessionId || row.session_id || '');
      const timeMs = Number(row.sourceUpdatedAt) || Number(row.updatedAt) || Number(extraMs) || Number(row.sourceCreatedAt) || Number(row.createdAt) || 0;
      const title = String(row.title || '').trim() || cleanHistoryText(snippet).slice(0, 60) || '会话记录';
      return {
        mode: 'radar', sessionId, tool, title, source: tool, sourceLabel: historyToolLabel(tool),
        time: fmtHistoryTime(timeMs), timeMs,
        snippet: snippet || cleanHistoryText(row.summary || row.title || '').slice(0, 260),
        hits,
      };
    };
    for (const row of msgHits) {
      const tool = String(row.tool || '');
      const sid = String(row.sessionId || '');
      if (!tool || !sid) continue;
      const key = `${tool}|${sid}`;
      const content = String(row.content || '');
      const hits = Math.max(1, countKeywordHits(content, keywords) || Number(row._hits) || 1);
      const prev = byKey.get(key);
      if (!prev || hits > (prev.hits || 0)) {
        byKey.set(key, makeRef(row, snippetAround(content, keywords) || content.slice(0, 260), hits, row.ts));
      }
    }
    for (const row of sessionHits) {
      const tool = String(row.tool || '');
      const sid = String(row.sessionId || row.session_id || '');
      if (!tool || !sid) continue;
      const key = `${tool}|${sid}`;
      if (byKey.has(key)) {
        const old = byKey.get(key)!;
        old.hits = Math.max(old.hits || 0, (Number(row._hits) || 0) + 1);
        continue;
      }
      const hits = Math.max(1, Number(row._hits) || 1) - 0.5;
      const snip = cleanHistoryText(row.summary || row.title || '');
      byKey.set(key, makeRef(row, snippetAround(snip, keywords) || snip.slice(0, 260), hits));
    }
    return [...byKey.values()].sort((a, b) => (b.hits || 0) - (a.hits || 0) || b.timeMs - a.timeMs).slice(0, limit);
  } catch (e: any) {
    logger.warn('[Workspace] 检索雷达历史会话失败: %s', e?.message || e);
    return [];
  }
}

/** 问题里没有可用关键词（或关键词没命中）时，退回最近几条项目对话，保证上下文不断档；仍只取少量 */
function recentProjectHistory(ws: Workspace, excludeSessionId?: string, limit = 3): ProjectHistoryRef[] {
  const out: ProjectHistoryRef[] = [];
  const appCap = Math.min(4, limit);
  const radarCap = Math.min(4, limit);
  try {
    const chat: any = (db as any)?.chat;
    const rows: any[] = chat && typeof chat.projectConversations === 'function' ? (chat.projectConversations(ws.id) || []) : [];
    let appAdded = 0;
    for (const m of rows) {
      const sid = String(m.session_id || '');
      if (!sid || (excludeSessionId && sid === excludeSessionId)) continue;
      if (appAdded >= appCap) break;
      const source = String(m.source || 'ui');
      const timeMs = parseDbTime(m.updated_at || m.created_at);
      const title = String(m.title || '').trim() || cleanHistoryText(m.first_user || '').slice(0, 60) || '项目对话';
      const snippet = cleanHistoryText(m.last_assistant || m.first_user || '').slice(0, 260);
      if (!snippet) continue;
      out.push({
        mode: 'app', sessionId: sid, tool: PROJECT_CHAT_TOOL, title, source,
        sourceLabel: source === 'feishu' ? '飞书' : '应用内',
        time: fmtHistoryTime(timeMs), timeMs, snippet, hits: 0,
      });
      appAdded++;
    }
  } catch { /* 忽略 */ }
  try {
    const r: any = radar();
    const dirs = radarScopeDirs(ws);
    if (r && typeof r.projectSessions === 'function' && dirs.length) {
      const res = r.projectSessions(dirs, { limit: Math.min(20, Math.max(6, radarCap * 2)), offset: 0 }) || { rows: [] };
      let added = 0;
      for (const row of (res.rows || [])) {
        if (added >= radarCap) break;
        const sid = String(row.sessionId || '');
        const tool = String(row.tool || '');
        if (!sid || !tool || tool === PROJECT_CHAT_TOOL) continue;
        if (out.some(x => x.mode === 'radar' && x.tool === tool && x.sessionId === sid)) continue;
        const timeMs = Number(row.sourceUpdatedAt) || 0;
        const snippet = cleanHistoryText(row.summary || row.firstUser || row.title || '').slice(0, 260);
        if (!snippet) continue;
        out.push({
          mode: 'radar', sessionId: sid, tool,
          title: String(row.title || '').trim() || cleanHistoryText(row.firstUser || '').slice(0, 60) || '会话记录',
          source: tool, sourceLabel: historyToolLabel(tool),
          time: fmtHistoryTime(timeMs), timeMs, snippet, hits: 0,
        });
        added++;
      }
    }
  } catch { /* 忽略 */ }
  return out.sort((a, b) => b.timeMs - a.timeMs).slice(0, limit);
}

/** 检索与本次问题相关的项目历史记录（应用内 / 飞书项目对话 + 雷达采集的会话） */
export function findProjectHistory(
  ws: Workspace, question: string,
  opts: { excludeSessionId?: string; limit?: number } = {},
): { refs: ProjectHistoryRef[]; keywords: string[] } {
  const limit = Math.min(Math.max(Number(opts.limit) || 4, 1), 20);
  const keywords = extractHistoryKeywords(question, { projectName: ws.name, aliases: ws.aliases });
  let refs: ProjectHistoryRef[] = [];
  if (keywords.length) {
    const app = searchAppHistory(ws, keywords, opts.excludeSessionId, limit);
    // 自有对话 AI 摘要（笔记库 AI对话/）：按摘要检索，与消息级命中按会话去重（app 模式可继续聊优先）
    const appIds = new Set(app.map((r) => r.sessionId));
    const dig = searchChatDigestHistory(ws, keywords, opts.excludeSessionId, limit).filter((r) => !appIds.has(r.sessionId));
    const rad = searchRadarHistory(ws, keywords, limit);
    refs = [...app, ...dig, ...rad].sort((a, b) => (b.hits || 0) - (a.hits || 0) || b.timeMs - a.timeMs);
  }
  if (!refs.length) refs = recentProjectHistory(ws, opts.excludeSessionId, Math.min(limit, 8));
  const seen = new Set<string>();
  const picked: ProjectHistoryRef[] = [];
  for (const r of refs) {
    const key = `${r.mode}|${r.tool}|${r.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(r);
    if (picked.length >= limit) break;
  }
  return { refs: picked, keywords };
}

/**
 * 项目对话的完整上下文：提示词 + 本轮参考过的历史记录（给前端展示与入库）。
 * 默认是「查询 / 线索梳理」模式（只读，不写代码）：除了项目身份、项目记忆 / 档案 / 工单，
 * 还会把本项目里与当前问题相关的历史对话尽量找全、截断后注入，供 AI 串成完整线索。
 * mode='exec' 才保留旧的项目内动手改代码口径（默认不用，动手交给派发给其他智能体）。
 */
export function buildProjectContext(
  ws: Workspace, question: string, cwd?: string, extraNote?: string,
  opts: { excludeSessionId?: string; historyLimit?: number; mode?: 'query' | 'exec' | 'plan' | 'chat' } = {},
): ProjectPromptContext {
  const mode = opts.mode || 'query';
  const isPlan = mode === 'plan';
  // exec / chat：项目内正常对话口径（chat = 统一 AI 对话里 MengTide 的普通对话，不限制只读）
  const isExec = mode === 'exec' || mode === 'chat';
  const workDir = cwd || ws.localDirs[0] || ws.dirs[0] || '';
  const kn = knowledgeOf(ws, memories());
  const root = noteRoot();
  const abs = (rel: string) => (root ? path.join(root, rel) : rel);
  let refs: ProjectHistoryRef[] = [];
  let keywords: string[] = [];
  try {
    const hist = findProjectHistory(ws, question, {
      excludeSessionId: opts.excludeSessionId,
      limit: opts.historyLimit ?? (mode === 'chat' ? 6 : mode === 'exec' ? 4 : 12),
    });
    refs = hist.refs;
    keywords = hist.keywords;
  } catch (e: any) {
    logger.warn('[Workspace] 检索项目历史失败（忽略，继续对话）: %s', e?.message || e);
  }
  const lines = mode === 'query'
    ? [
        `你现在在「项目查询」中：项目「${ws.name}」的工作目录是 ${workDir}（本次会话的当前工作目录）。`,
        '你的任务不是改代码或执行操作，而是查项目历史、把零散记录串成完整线索并回答用户。',
        '只读要求：禁止修改、创建、删除任何文件，禁止运行会改变项目或系统状态的命令；只能只读查看（read / grep / find / ls / read_project_file，以及项目记忆 / 档案 / 知识库）。',
        '输出要求：用中文按时间线或主题把相关历史串成一条完整线索——背景与目标、关键进展与结论、当前未闭环 / 风险 / 分歧、建议的下一步；引用历史时标明来源（如 [历史记录 3] / 项目记忆 / 代码路径）。找不到或不确定的地方明确说明，不要编造。',
      ]
    : isPlan
      ? [
          `你现在在「出计划」对话中：项目「${ws.name}」的工作目录是 ${workDir}（本次会话的当前工作目录）。`,
          '你的任务是为用户在工作项里推进的事情制定 / 修改一份可直接执行的开发计划；这是一条可继续追问的对话，用户会接着提修改意见。',
          '只读要求：禁止修改、创建、删除任何文件，禁止运行会改变项目或系统状态的命令；只能只读查看代码（read / grep / find / ls / read_project_file，以及项目记忆 / 档案 / 知识库）。',
          '输出要求：每次回复都输出「完整的最新计划」Markdown（不是只给差异），分节标题统一用 `###`（不要用 `##`）：目标与范围 / 现状与关键代码位置（写明文件相对路径）/ 改动方案与分步步骤 / 验证方式 / 风险与注意事项；不要寒暄、不要加「以下是计划」之类的前缀，不要编造不存在的代码位置。',
        ]
      : [
          `你现在在「项目对话」中：项目「${ws.name}」的工作目录是 ${workDir}（也是本次会话的当前工作目录）。`,
          '请直接在这个代码目录里工作：用 read / bash 查看代码与运行命令，需要改动时用 edit / write；遵守仓库里的 AGENTS.md / CLAUDE.md / README 等约定。',
        ];
  if (ws.description) lines.push(`项目说明：${ws.description}`);
  if (ws.aliases.length) lines.push(`项目别名：${ws.aliases.join('、')}`);
  const kbLines: string[] = [];
  if (kn.memory) kbLines.push(`- 项目记忆（${kn.memory.entries} 条）：${abs(kn.memory.rel)}`);
  if (kn.archive) kbLines.push(`- 项目蒸馏档案（${kn.archive.rounds} 轮）：${abs(kn.archive.rel)}`);
  if (kbLines.length) {
    lines.push('', isExec
      ? '知识库里这个项目已有的沉淀（动手前可按需先读，了解历史与既有约定）：'
      : '知识库里这个项目已有的沉淀（可按需用只读方式查阅，补全线索）：', ...kbLines);
  }
  if (refs.length) {
    lines.push(
      '',
      isExec
        ? '与本问题相关的历史对话（系统根据本次问题，从本项目的应用内 / 飞书对话与其他 AI 工具采集的对话里自动检索出的片段，仅作参考；可能不完整或已过时，涉及代码现状请以工作目录里的实际代码为准）：'
        : `与本问题相关的历史对话（系统根据本次问题，从本项目的应用内 / 飞书对话与其他 AI 工具采集的对话里检索出的 ${refs.length} 条记录及片段；按相关度排序，可能不全或已过时，请结合它们整理线索，涉及代码现状可只读核对）：`,
    );
    refs.forEach((r, i) => {
      lines.push(`[历史记录 ${i + 1}] 来源：${r.sourceLabel}${r.time ? ' · ' + r.time : ''}${r.title ? ' · 标题：' + r.title : ''}`);
      lines.push(`片段：${r.snippet || '（无摘要）'}`);
    });
  }
  if (mode === 'query') {
    lines.push(
      '',
      '请基于以上信息给出完整线索。如果相关历史记录较多，优先按时间线归纳阶段结论，并指出还缺哪些信息才能闭环；不要修改项目文件。',
    );
  } else if (isPlan) {
    lines.push(
      '',
      '请基于以上信息先只读核对工作目录里的真实代码，再输出完整的最新计划（Markdown，用 `###` 分节）。如果用户是在要求修改计划，请结合用户意见输出修改后的完整计划全文，不要修改任何项目文件。',
    );
  } else if (mode === 'chat') {
    lines.push(
      '',
      '请结合以上项目信息与工作目录里的真实代码正常对话；需要改代码或执行命令时直接做（遵守仓库约定），完成后在回复末尾简短说明改动与验证。',
    );
  } else {
    lines.push(
      '',
      '完成工作后，在回复末尾用简短中文小结：做了什么 / 改了哪些文件 / 还有什么遗留。',
    );
  }
  if (extraNote && String(extraNote).trim()) lines.push('', String(extraNote).trim());
  lines.push('', `用户请求：${question}`);
  return { prompt: lines.join('\n'), refs, keywords };
}

/** 兼容旧调用：只要提示词字符串（默认查询模式；历史检索仍生效，参考记录由 buildProjectContext 返回） */
export function buildProjectPrompt(
  ws: Workspace, question: string, cwd?: string, extraNote?: string,
  opts: { excludeSessionId?: string; historyLimit?: number; mode?: 'query' | 'exec' | 'plan' | 'chat' } = {},
): string {
  return buildProjectContext(ws, question, cwd, extraNote, opts).prompt;
}

/** 整理「派发给其他智能体执行」用的任务上下文摘要（Markdown，可在派发弹窗里再编辑） */
export function buildDispatchSummary(
  workspaceId: unknown, sessionId: unknown, messageId?: unknown,
): {
  ok: boolean; error?: string; title?: string; summary?: string;
  projectName?: string; cwd?: string; refs?: number;
} {
  try {
    const row = db.project.get(Number(workspaceId));
    if (!row || row.type !== 'code') return { ok: false, error: '找不到这个项目' };
    const ws = toWorkspace(row);
    const target = resolveChatProject(ws.id);
    if (!target || !target.ok || !target.cwd) return { ok: false, error: target?.error || '本机没有这个项目的目录' };
    const sid = String(sessionId || '').trim();
    if (!sid) return { ok: false, error: '缺少会话 ID' };
    const chat: any = (db as any).chat;
    const msgs: any[] = chat && typeof chat.messages === 'function' ? (chat.messages(sid) || []) : [];
    let idx = -1;
    const mid = Number(messageId);
    if (Number.isFinite(mid) && mid > 0) idx = msgs.findIndex(m => Number(m.id) === mid);
    if (idx < 0 || msgs[idx]?.role !== 'assistant') {
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'assistant' && String(msgs[i].content || '').trim()) { idx = i; break; }
      }
    }
    if (idx < 0) return { ok: false, error: '找不到可派发的回答' };
    const answer = cleanHistoryAnswer(msgs[idx].content);
    if (!answer) return { ok: false, error: '这条回答是空的，无法整理上下文' };
    let question = '';
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && String(msgs[i].content || '').trim()) { question = cleanHistoryText(msgs[i].content); break; }
    }
    if (!question) question = String(msgs[idx].content || '').slice(0, 200);
    let refs: ProjectHistoryRef[] = Array.isArray(msgs[idx].refs) ? msgs[idx].refs : [];
    if (!refs.length) {
      try { refs = findProjectHistory(ws, question, { excludeSessionId: sid, limit: 8 }).refs; } catch { refs = []; }
    }
    const kn = knowledgeOf(ws, memories());
    const root = noteRoot();
    const abs = (rel: string) => (root ? path.join(root, rel) : rel);
    const shortQ = question.length > 40 ? question.slice(0, 40) + '…' : question;
    const title = `项目派发：${shortQ || ws.name}`;
    const lines: string[] = [
      `# 任务上下文摘要 · ${ws.name}`,
      '',
      '> 由 MengTide 梦涛「项目对话」根据项目历史与沉淀整理；请先核对项目当前代码与状态，再开始执行。',
      '',
      '## 项目与工作目录',
      `- 项目：${ws.name}${ws.aliases.length ? '（别名：' + ws.aliases.join('、') + '）' : ''}`,
      `- 工作目录：${target.cwd}`,
    ];
    if (ws.description) lines.push(`- 项目说明：${ws.description}`);
    lines.push(
      '',
      '## 要处理的问题',
      question || '（未找到明确的用户问题，请结合下方线索判断）',
      '',
      '## 已整理的线索 / 结论',
      answer.slice(0, 6000),
    );
    if (refs.length) {
      lines.push('', `## 相关历史记录（${refs.length} 条）`);
      refs.forEach((r, i) => {
        lines.push(`${i + 1}. [${r.sourceLabel}${r.time ? ' · ' + r.time : ''}] ${r.title || '（无标题）'}`);
        if (r.snippet) lines.push(`   > ${r.snippet.slice(0, 240)}`);
      });
    }
    const kb: string[] = [];
    if (kn.memory) kb.push(`- 项目记忆：${abs(kn.memory.rel)}（${kn.memory.entries} 条，需要时可查阅）`);
    if (kn.archive) kb.push(`- 项目蒸馏档案：${abs(kn.archive.rel)}（${kn.archive.rounds} 轮）`);
    if (kb.length) lines.push('', '## 项目沉淀', ...kb);
    lines.push(
      '',
      '## 执行要求',
      '- 在项目工作目录中处理上述问题；先读相关代码与仓库约定（AGENTS.md / CLAUDE.md / README）。',
      '- 需要修改时直接落地改动并做必要验证；完成后用简短中文说明：做了什么 / 改了哪些文件 / 验证结果 / 遗留问题。',
    );
    return { ok: true, title, summary: lines.join('\n'), projectName: ws.name, cwd: target.cwd, refs: refs.length };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 把某条项目对话的回答沉淀为项目记忆（笔记库 qihang-work/项目记忆/<项目名>.md 的一条分节） */
export function saveProjectChatMemory(
  workspaceId: unknown, sessionId: unknown, messageId?: unknown,
): { ok: boolean; error?: string; message?: string; rel?: string; already?: boolean } {
  try {
    const row = db.project.get(Number(workspaceId));
    if (!row || row.type !== 'code') return { ok: false, error: '找不到这个项目' };
    const ws = toWorkspace(row);
    const sid = String(sessionId || '').trim();
    if (!sid) return { ok: false, error: '缺少会话 ID' };
    const chat: any = (db as any).chat;
    const msgs: any[] = chat && typeof chat.messages === 'function' ? (chat.messages(sid) || []) : [];
    let idx = -1;
    const mid = Number(messageId);
    if (Number.isFinite(mid) && mid > 0) idx = msgs.findIndex(m => Number(m.id) === mid);
    if (idx < 0 || msgs[idx]?.role !== 'assistant') {
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'assistant' && String(msgs[i].content || '').trim()) { idx = i; break; }
      }
    }
    if (idx < 0) return { ok: false, error: '找不到可沉淀的回答' };
    const answer = cleanHistoryAnswer(msgs[idx].content);
    if (!answer) return { ok: false, error: '这条回答是空的，无法沉淀' };
    let question = '';
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i].role === 'user' && String(msgs[i].content || '').trim()) { question = cleanHistoryText(msgs[i].content); break; }
    }
    const shortQ = question.length > 50 ? question.slice(0, 50) + '…' : question;
    const name = (shortQ ? `对话：${shortQ}` : '项目对话结论').slice(0, 100);
    const content = [
      question ? `问题：${question}` : '',
      `结论：\n${answer.slice(0, 4000)}`,
      `来源：项目对话（${sid}${msgs[idx].created_at ? ' · ' + msgs[idx].created_at : ''}）`,
    ].filter(Boolean).join('\n\n');
    const memory: any = require('../memory/memory-store');
    const layout: any = require('../radar/note-layout');
    const dirRel = layout.MEMORY_DIR || 'qihang-work/项目记忆';
    const safeName = ws.name.replace(/[\\/:*?"<>|]/g, '_');
    const rel = `${dirRel}/${safeName}.md`;
    try {
      const existing = typeof memory.projectMemorySections === 'function' ? (memory.projectMemorySections(ws.name) || []) : [];
      const last = existing[existing.length - 1];
      if (last && last.name === name && String(last.content || '').trim() === content.trim()) {
        return { ok: true, already: true, message: '这条结论已经在项目记忆里了', rel };
      }
    } catch { /* 读现有记忆失败不阻断写入 */ }
    memory.addProjectEntryByName(ws.name, name, content, '项目对话');
    logger.info('[Workspace] 项目对话结论已沉淀到项目记忆: %s ← %s', rel, sid);
    return { ok: true, message: '已沉淀到项目记忆', rel };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function cleanHistoryAnswer(raw: unknown): string {
  return String(raw || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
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
        openTickets: 0,
      };
    })
    .sort((a, b) => b.lastAt - a.lastAt || a.name.localeCompare(b.name));
}

export function workspaceDetail(id: number, opts: { limit?: number; offset?: number; tool?: string; scope?: string } = {}):
  { ok: boolean; error?: string; detail?: WorkspaceDetail } {
  const row = db.project.get(Number(id));
  if (!row || row.type !== 'code') return { ok: false, error: '项目不存在或已解除登记' };
  const ws = toWorkspace(row);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const tool = String(opts.tool || '').trim();
  const act = activityOf(ws, radar().projectIndex(), {
    limit: Math.min(Math.max(Number(opts.limit) || 30, 1), 200), offset, tool, scope: opts.scope,
  });
  const mem = memories();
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
      openTickets: 0,
      tools: act.tools,
      sessionsAll: act.totalAll,
      sessionsRows: act.rows,
      loaded: offset + act.rows.length,
      scopes: act.scopes,
      tickets: [],
    },
  };
}

// ========== 对外：登记 / 修改 / 解除登记 ==========

function cleanInput(input: WorkspaceInput): { name: string; aliases: string[]; dirs: string[]; description: string; error?: string } {
  const name = String(input.name || '').trim();
  const dirs = parseList(input.dirs);
  const description = String(input.description || '').trim();
  if (!name) return { name, aliases: [], dirs, description, error: '请填写项目名称' };
  // 代码目录可选：没有目录的工作区（事项 / 笔记型）只挂工作项与笔记，不能发起代码开发对话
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
    dir: c.dirs[0] || '',
    description: c.description,
    dirs: JSON.stringify(c.dirs),
    aliases: JSON.stringify(c.aliases),
  };
  let target = wid;
  const beforeRow: any = wid ? db.project.get(wid) : null;
  const before = beforeRow ? toWorkspace(beforeRow) : null;
  if (target) {
    if (!beforeRow) return { ok: false, error: '项目不存在或已解除登记' };
    db.project.update(target, data);
  } else {
    target = Number(db.project.add(c.name, 'code', c.dirs[0] || '', c.description, '').id);
    db.project.update(target, data);
  }
  // 工作区正本落笔记库（跨设备同步）：没有 key 的补一个，再写 md（改名会同步改文件名）
  try {
    const row: any = db.project.get(target);
    const key = String(row?.sync_key || '').trim() || crypto.randomUUID();
    if (!String(row?.sync_key || '').trim()) db.project.update(target, { sync_key: key });
    const written = writeWorkspaceNote({
      key,
      name: c.name,
      aliases: c.aliases,
      dirs: c.dirs,
      description: c.description,
      created: String(row?.created_at || nowStamp()),
      modified: nowStamp(),
    });
    if (!written.ok && written.error && !/没有可用的笔记库/.test(written.error)) {
      logger.warn('[Workspace] 写笔记库工作区正本失败: %s', written.error);
    }
  } catch (e: any) {
    logger.warn('[Workspace] 写笔记库工作区正本异常: %s', e?.message || e);
  }
  // 改名：把挂在这个工作区下的工作项 project 字段一并改成新名字（跨设备靠项目名认领）
  if (before && normName(before.name) !== normName(c.name)) {
    try {
      const wi: any = require('./work-items');
      const oldKeys = new Set([before.name, ...before.aliases].map(normName));
      for (const item of wi.list() || []) {
        if (oldKeys.has(normName(item.projectName)) && normName(item.projectName) !== normName(c.name)) {
          try { wi.update(item.id, { workspaceId: target }); } catch { /* 单条失败不影响改名 */ }
        }
      }
    } catch (e: any) {
      logger.warn('[Workspace] 改名同步工作项失败: %s', e?.message || e);
    }
  }
  logger.info('[Workspace] %s「%s」: %s', wid ? '已更新' : '已登记', c.name, c.dirs.join(' | '));
  return { ok: true, workspace: toWorkspace(db.project.get(target)) };
}

/** 解除登记：删本机登记行 + 笔记库正本 md（随笔记库同步到其他设备），雷达对话与项目记忆不动 */
export function unregisterWorkspace(id: number): { ok: boolean; error?: string } {
  const row = db.project.get(Number(id));
  if (!row || row.type !== 'code') return { ok: false, error: '项目不存在或已解除登记' };
  try {
    // 按 key 删之外，再按同名 / 同目录兜底删除所有正本：
    // 历史上同一工作区可能被写成多个不同 key 的 md（或旧登记没有 sync_key），只删一个会导致重启后从剩余正本复活
    const key = String(row.sync_key || '').trim();
    const name = String(row.name || '').trim();
    const rowDirs = new Set<string>();
    for (const d of parseList(row.dirs)) rowDirs.add(normDirPath(d));
    if (row.dir) rowDirs.add(normDirPath(row.dir));
    removeWorkspaceNote(key);
    for (const x of scanWorkspaceNotes()) {
      const sameName = !!name && normName(x.note.name) === normName(name);
      const sameDir = x.note.dirs.length > 0 && x.note.dirs.some((d) => rowDirs.has(normDirPath(d)));
      if ((key && x.note.key === key) || sameName || sameDir) {
        try { fs.unlinkSync(x.abs); logger.info('[Workspace] 删除工作区正本: %s', path.basename(x.abs)); } catch { /* 忽略 */ }
      }
    }
  } catch (e: any) { logger.warn('[Workspace] 删除工作区正本失败: %s', e?.message || e); }
  db.project.removeWorkspace(Number(id));
  logger.info('[Workspace] 已解除登记「%s」(id=%s)', row.name, id);
  return { ok: true };
}
