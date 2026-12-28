/**
 * 工作项（work item）—— 一件事的上下文容器。
 *
 * 工作项不是工单：工单仍是流程单据；工作项只承接目标、下一步，以及哪些资料 / 单据 / 讨论 /
 * 开发执行属于同一件事。对象本身仍是正本，这里不复制内容，只保存关联与开发执行的结构化信息。
 *
 * SQLite 保存索引与关联；笔记库 qihang-work/工作项/<id>-<标题>.md 是给人看的卷宗快照。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as db from './database';
import * as workspace from './workspace';
import * as tickets from './tickets';
import { getDefaultNoteRoot, WORK_ITEMS_DIR, TICKETS_DIR } from '../radar/note-layout';
import logger from './logger';

export const WORK_ITEM_STATUSES = ['active', 'waiting', 'review', 'done', 'paused'] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

export const WORK_ITEM_ENTITY_TYPES = ['ticket', 'requirement', 'note', 'run', 'chat', 'session', 'file', 'memory'] as const;
export type WorkItemEntityType = (typeof WORK_ITEM_ENTITY_TYPES)[number];

export const WORK_ITEM_ROLES = ['source', 'discussion', 'decision', 'ticket', 'execution', 'output', 'followup', 'related'] as const;
export type WorkItemRole = (typeof WORK_ITEM_ROLES)[number];

export interface WorkItem {
  id: number;
  title: string;
  goal: string;
  status: WorkItemStatus;
  nextAction: string;
  workspaceId: number | null;
  projectName: string;
  owner: string;
  due: string;
  noteRel: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkItemLink {
  id: number;
  workItemId: number;
  entityType: WorkItemEntityType;
  entityRef: string;
  role: WorkItemRole;
  title: string;
  createdBy: string;
  createdAt: string;
}

export interface WorkItemRun {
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

export interface WorkItemDetail extends WorkItem {
  links: WorkItemLink[];
  runs: WorkItemRun[];
}

export interface CreateWorkItemInput {
  title?: string;
  goal?: string;
  status?: string;
  nextAction?: string;
  workspaceId?: number | null;
  projectName?: string;
  owner?: string;
  due?: string;
}

export type UpdateWorkItemInput = Partial<CreateWorkItemInput>;

export interface LinkInput {
  entityType: string;
  entityRef: string | number;
  role?: string;
  title?: string;
  createdBy?: string;
}

function rowToItem(r: any): WorkItem {
  return {
    id: Number(r.id) || 0,
    title: String(r.title || ''),
    goal: String(r.goal || ''),
    status: ((WORK_ITEM_STATUSES as readonly string[]).includes(String(r.status)) ? String(r.status) : 'active') as WorkItemStatus,
    nextAction: String(r.next_action || ''),
    workspaceId: r.workspace_id == null || r.workspace_id === '' ? null : Number(r.workspace_id) || null,
    projectName: String(r.project_name || ''),
    owner: String(r.owner || ''),
    due: String(r.due || ''),
    noteRel: String(r.note_rel || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

function rowToLink(r: any): WorkItemLink {
  return {
    id: Number(r.id) || 0,
    workItemId: Number(r.work_item_id) || 0,
    entityType: String(r.entity_type || '') as WorkItemEntityType,
    entityRef: String(r.entity_ref || ''),
    role: String(r.role || 'related') as WorkItemRole,
    title: String(r.title || ''),
    createdBy: String(r.created_by || 'user'),
    createdAt: String(r.created_at || ''),
  };
}

function rowToRun(r: any): WorkItemRun {
  return {
    id: Number(r.id) || 0,
    workItemId: Number(r.work_item_id) || 0,
    runId: String(r.run_id || ''),
    workspaceId: r.workspace_id == null || r.workspace_id === '' ? null : Number(r.workspace_id) || null,
    title: String(r.title || ''),
    goal: String(r.goal || ''),
    contextText: String(r.context_text || ''),
    status: String(r.status || ''),
    resultSummary: String(r.result_summary || ''),
    resultText: String(r.result_text || ''),
    error: String(r.error || ''),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
    endedAt: String(r.ended_at || ''),
  };
}

function cleanTitle(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalStatus(value: unknown): WorkItemStatus {
  const s = String(value || '').trim();
  return (WORK_ITEM_STATUSES as readonly string[]).includes(s) ? (s as WorkItemStatus) : 'active';
}

function normalEntityType(value: unknown): WorkItemEntityType {
  const s = String(value || '').trim();
  if (!(WORK_ITEM_ENTITY_TYPES as readonly string[]).includes(s)) throw new Error('不支持的关联对象类型');
  return s as WorkItemEntityType;
}

function normalRole(value: unknown, entityType: WorkItemEntityType): WorkItemRole {
  const s = String(value || '').trim();
  if ((WORK_ITEM_ROLES as readonly string[]).includes(s)) return s as WorkItemRole;
  if (entityType === 'ticket') return 'ticket';
  if (entityType === 'run') return 'execution';
  return 'related';
}

function localStamp(ts = Date.now()): string {
  const d = new Date(ts + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function oneLine(value: unknown, cap = 300): string {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, cap);
}

function safeFileName(value: string): string {
  const s = String(value || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
  return s || '未命名';
}

function yamlQuoted(value: unknown): string {
  return JSON.stringify(String(value ?? ''));
}

function resolveProjectName(workspaceId: number | null, current = ''): string {
  if (workspaceId != null) {
    try {
      const ws = workspace.listWorkspaces().find((w) => Number(w.id) === Number(workspaceId));
      if (ws?.name) return ws.name;
    } catch { /* 工作区服务不可用时保留当前名称 */ }
  }
  return String(current || '').trim();
}

function workspaceIdForProjectName(name: string): number | null {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  try {
    const ws = workspace.listWorkspaces().find((w) => {
      const names = [w.name, ...(w.aliases || [])].map((x) => String(x || '').trim().toLowerCase());
      return names.includes(key);
    });
    return ws ? Number(ws.id) || null : null;
  } catch {
    return null;
  }
}

// ==================== 目标正文图片（笔记库 工作项/_附件/） ====================

const ATTACH_DIR = '_附件';
const IMG_EXTS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/** 图片上传：落笔记库 qihang-work/工作项/_附件/，返回正文里可引用的相对路径 */
export function uploadImage(dataUrl: string): { ok: boolean; error?: string; relPath?: string; dataUrl?: string } {
  const root = getDefaultNoteRoot();
  if (!root) return { ok: false, error: '还没有笔记库项目：先到「笔记库」添加一个项目，工作项的图片和正文会落到那里' };
  const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(String(dataUrl || ''));
  if (!m) return { ok: false, error: '图片格式不对' };
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return { ok: false, error: '图片内容为空' };
  if (buf.length > 10 * 1024 * 1024) return { ok: false, error: '图片超过 10MB' };
  const ext = IMG_EXTS[m[1]];
  if (!ext) return { ok: false, error: '只支持 png / jpg / webp / gif' };
  try {
    const dir = path.join(root, WORK_ITEMS_DIR, ATTACH_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date(Date.now() + 8 * 3600 * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
    const name = `${stamp}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}.${ext}`;
    fs.writeFileSync(path.join(dir, name), buf);
    return { ok: true, relPath: `${ATTACH_DIR}/${name}`, dataUrl: String(dataUrl) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * 读正文里引用的图片 → dataURL（渲染层没有 Node，只能主进程读盘）。
 * `_附件/...` 先找工作项目录，再回退工单目录——从工单归入的工作项会沿用工单正文里的图片引用；
 * `assets/...` 兼容旧版用户目录附件。
 */
export function readAssets(content: string): Record<string, string> {
  const assets: Record<string, string> = {};
  const text = String(content || '');
  if (!text) return assets;
  const root = getDefaultNoteRoot();
  const re = /(?:^|[\s("'])((?:_附件\/|assets\/)[\w\-./]+\.(?:png|jpe?g|webp|gif))/gi;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const rel = m[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    const candidates: { base: string; rel: string }[] = [];
    if (rel.startsWith('_附件/')) {
      if (!root) continue;
      candidates.push({ base: path.join(root, WORK_ITEMS_DIR), rel });
      candidates.push({ base: path.join(root, TICKETS_DIR), rel });
    } else {
      candidates.push({ base: path.join(os.homedir(), '.qihang-ai-desktop', 'ticket-assets'), rel: rel.replace(/^assets\//, '') });
    }
    for (const c of candidates) {
      const base = path.resolve(c.base);
      const abs = path.resolve(base, c.rel);
      if (abs !== base && !abs.startsWith(base + path.sep)) continue;
      try {
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
        const ext = path.extname(abs).toLowerCase();
        const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' } as Record<string, string>)[ext];
        if (!mime) continue;
        assets[rel] = `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
        break;
      } catch { /* 换下一个候选目录 */ }
    }
  }
  return assets;
}

/**
 * 读工单：正本在笔记库 md（tickets.get 直接读盘），SQLite 的 tickets 表只是可能尚未回填的本机索引。
 * 必须先读正本，否则刚建/人工新建但索引还没有的工单会被误判为「工单不存在」。
 */
function loadTicket(id: number): any | null {
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0) return null;
  try {
    const t = tickets.get(n);
    if (t) return t;
  } catch (e: any) {
    logger.warn('[WorkItems] 读工单正本失败，回退索引: %s', e?.message || e);
  }
  try {
    return db.qOne<any>('SELECT * FROM tickets WHERE id = ?', n) || null;
  } catch {
    return null;
  }
}

function entityTitle(type: WorkItemEntityType, ref: string): string {
  try {
    if (type === 'ticket') {
      const r = loadTicket(Number(ref));
      return String(r?.['标题'] || '');
    }
    if (type === 'requirement') {
      const r = db.qOne<any>('SELECT title FROM requirements WHERE id = ?', Number(ref));
      return String(r?.title || '');
    }
    if (type === 'run') {
      const r = db.qOne<any>('SELECT title FROM agent_run_sessions WHERE id = ?', ref);
      return String(r?.title || '');
    }
    if (type === 'chat' || type === 'session') {
      const r = db.qOne<any>('SELECT title FROM prj_sessions WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1', ref);
      return String(r?.title || '');
    }
  } catch { /* 实体可能已被删除，保留空标题 */ }
  return path.basename(ref).replace(/\.md$/i, '');
}

function validateEntity(type: WorkItemEntityType, ref: string): { ok: boolean; error?: string } {
  if (!ref) return { ok: false, error: '缺少关联对象' };
  try {
    if (type === 'ticket') {
      return loadTicket(Number(ref))
        ? { ok: true } : { ok: false, error: '工单不存在' };
    }
    if (type === 'requirement') {
      return db.qOne('SELECT 1 AS ok FROM requirements WHERE id = ?', Number(ref))
        ? { ok: true } : { ok: false, error: '需求不存在' };
    }
    if (type === 'run') {
      const exists = db.qOne('SELECT 1 AS ok FROM agent_run_sessions WHERE id = ?', ref)
        || db.qOne('SELECT 1 AS ok FROM work_item_runs WHERE run_id = ?', ref);
      return exists ? { ok: true } : { ok: false, error: '开发会话不存在' };
    }
    if (type === 'note' || type === 'file' || type === 'memory') {
      const root = getDefaultNoteRoot();
      if (!root) return { ok: false, error: '尚未配置笔记库' };
      const abs = path.resolve(root, ref);
      if (!abs.startsWith(path.resolve(root) + path.sep)) return { ok: false, error: '文件不在笔记库内' };
      return fs.existsSync(abs) ? { ok: true } : { ok: false, error: '笔记文件不存在' };
    }
    if (type === 'chat' || type === 'session') {
      return db.qOne('SELECT 1 AS ok FROM prj_sessions WHERE session_id = ? LIMIT 1', ref)
        ? { ok: true } : { ok: false, error: '对话不存在' };
    }
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
  return { ok: true };
}

function linksOf(itemId: number): WorkItemLink[] {
  return db.q<any>('SELECT * FROM work_item_links WHERE work_item_id = ? ORDER BY id ASC', itemId).map(rowToLink);
}

function runsOf(itemId: number): WorkItemRun[] {
  return db.q<any>('SELECT * FROM work_item_runs WHERE work_item_id = ? ORDER BY id DESC', itemId).map(rowToRun);
}

function markUpdated(itemId: number): void {
  try {
    db.run("UPDATE work_items SET updated_at = datetime('now', '+8 hours') WHERE id = ?", itemId);
  } catch { /* 更新失败不阻断主流程 */ }
}

/** 卷宗快照：只写内容，不改变 SQLite 索引的权威状态。 */
function syncCaseFile(itemId: number): void {
  let item: WorkItemDetail | null = null;
  try { item = get(itemId); } catch { item = null; }
  if (!item) return;
  const root = getDefaultNoteRoot();
  if (!root) return;

  try {
    const dir = path.resolve(root, WORK_ITEMS_DIR);
    if (!dir.startsWith(path.resolve(root))) return;
    fs.mkdirSync(dir, { recursive: true });
    const rel = path.join(WORK_ITEMS_DIR, `${item.id}-${safeFileName(item.title)}.md`).replace(/\\/g, '/');
    const abs = path.resolve(root, rel);
    if (item.noteRel && item.noteRel !== rel) {
      const oldAbs = path.resolve(root, item.noteRel);
      if (oldAbs.startsWith(path.resolve(root) + path.sep) && fs.existsSync(oldAbs)) {
        try { fs.unlinkSync(oldAbs); } catch { /* 旧文件名删不掉不影响新文件 */ }
      }
    }

    const lines: string[] = [
      '---',
      'app: qihang-work',
      'type: work-item',
      `id: ${item.id}`,
      `title: ${yamlQuoted(item.title)}`,
      `status: ${item.status}`,
      `project: ${yamlQuoted(item.projectName)}`,
      item.workspaceId != null ? `workspace_id: ${item.workspaceId}` : '',
      `created: ${yamlQuoted(item.createdAt)}`,
      `modified: ${yamlQuoted(localStamp())}`,
      '---',
      '',
      `# ${item.title}`,
      '',
      '## 目标',
      item.goal || '（还没有填写目标）',
      '',
      '## 下一步',
      item.nextAction || '（还没有下一步）',
      '',
      '## 关联',
      ...(item.links.length
        ? item.links.map((l) => `- ${l.entityType} #${l.entityRef} · ${l.role}${l.title ? `：${l.title}` : ''}`)
        : ['（暂无关联）']),
      '',
      '## 开发',
      ...(item.runs.length
        ? item.runs.map((r) => `- ${r.title || r.runId} · ${r.status}${r.resultSummary ? `：${oneLine(r.resultSummary)}` : ''}`)
        : ['（暂无开发）']),
      '',
    ];

    const body = lines.filter((x, i, arr) => !(x === '' && arr[i - 1] === '')).join('\n');
    fs.writeFileSync(abs, body, 'utf-8');
    if (item.noteRel !== rel) db.run('UPDATE work_items SET note_rel = ? WHERE id = ?', rel, item.id);
  } catch (e: any) {
    logger.warn('[WorkItems] 写卷宗快照失败: %s', e?.message || e);
  }
}

export function list(opts: { status?: string; q?: string; workspaceId?: number | null } = {}): WorkItem[] {
  const where: string[] = [];
  const params: any[] = [];
  if (opts.workspaceId != null && opts.workspaceId !== ('' as any) && Number.isFinite(Number(opts.workspaceId))) {
    where.push('workspace_id = ?');
    params.push(Number(opts.workspaceId));
  }
  if (opts.status) {
    where.push('status = ?');
    params.push(normalStatus(opts.status));
  }
  if (opts.q && String(opts.q).trim()) {
    where.push('(title LIKE ? OR goal LIKE ? OR next_action LIKE ? OR project_name LIKE ?)');
    const q = `%${String(opts.q).trim()}%`;
    params.push(q, q, q, q);
  }
  const sql = `SELECT * FROM work_items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY CASE status WHEN 'review' THEN 0 WHEN 'active' THEN 1 WHEN 'waiting' THEN 2 WHEN 'paused' THEN 3 ELSE 4 END, updated_at DESC, id DESC`;
  return db.q<any>(sql, ...params).map(rowToItem);
}

export function get(id: number): WorkItemDetail | null {
  const row = db.qOne<any>('SELECT * FROM work_items WHERE id = ?', Number(id));
  if (!row) return null;
  return { ...rowToItem(row), links: linksOf(Number(id)), runs: runsOf(Number(id)) };
}

export function create(input: CreateWorkItemInput): WorkItemDetail {
  const title = cleanTitle(input?.title);
  if (!title) throw new Error('请先填写这件事的标题');
  const rawWs = input?.workspaceId as any;
  const workspaceId = rawWs == null || rawWs === '' ? null : Number(rawWs) || null;
  const projectName = resolveProjectName(workspaceId, String(input?.projectName || ''));
  const id = db.runInsertId(
    `INSERT INTO work_items (title, goal, status, next_action, workspace_id, project_name, owner, due)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    title,
    String(input?.goal || '').trim(),
    normalStatus(input?.status),
    String(input?.nextAction || '').trim(),
    workspaceId,
    projectName,
    String(input?.owner || '').trim(),
    String(input?.due || '').trim(),
  );
  syncCaseFile(id);
  return get(id)!;
}

export function update(id: number, patch: UpdateWorkItemInput): WorkItemDetail | null {
  const current = get(id);
  if (!current) return null;
  const fields: string[] = [];
  const params: any[] = [];

  if (patch.title !== undefined) {
    const title = cleanTitle(patch.title);
    if (!title) throw new Error('标题不能为空');
    fields.push('title = ?');
    params.push(title);
  }
  if (patch.goal !== undefined) {
    fields.push('goal = ?');
    params.push(String(patch.goal || '').trim());
  }
  if (patch.status !== undefined) {
    fields.push('status = ?');
    params.push(normalStatus(patch.status));
  }
  if (patch.nextAction !== undefined) {
    fields.push('next_action = ?');
    params.push(String(patch.nextAction || '').trim());
  }
  if (patch.workspaceId !== undefined || patch.projectName !== undefined) {
    const rawWs = patch.workspaceId as any;
    const workspaceId = patch.workspaceId !== undefined
      ? (rawWs == null || rawWs === '' ? null : Number(rawWs) || null)
      : current.workspaceId;
    const projectName = resolveProjectName(workspaceId, patch.projectName !== undefined ? String(patch.projectName || '') : current.projectName);
    fields.push('workspace_id = ?', 'project_name = ?');
    params.push(workspaceId, projectName);
  }
  if (patch.owner !== undefined) {
    fields.push('owner = ?');
    params.push(String(patch.owner || '').trim());
  }
  if (patch.due !== undefined) {
    fields.push('due = ?');
    params.push(String(patch.due || '').trim());
  }
  if (!fields.length) return current;

  fields.push("updated_at = datetime('now', '+8 hours')");
  db.run(`UPDATE work_items SET ${fields.join(', ')} WHERE id = ?`, ...params, Number(id));
  syncCaseFile(Number(id));
  return get(Number(id));
}

export function link(itemId: number, input: LinkInput): WorkItemDetail {
  const item = get(itemId);
  if (!item) throw new Error('工作项不存在');
  const type = normalEntityType(input?.entityType);
  let ref = String(input?.entityRef ?? '').trim();
  if ((type === 'note' || type === 'file' || type === 'memory') && path.isAbsolute(ref)) {
    const root = getDefaultNoteRoot();
    if (root) {
      const abs = path.resolve(ref);
      const rootAbs = path.resolve(root);
      if (abs.startsWith(rootAbs + path.sep)) ref = path.relative(rootAbs, abs).split(path.sep).join('/');
    }
  }
  const valid = validateEntity(type, ref);
  if (!valid.ok) throw new Error(valid.error || '关联对象无效');
  const role = normalRole(input?.role, type);
  const title = cleanTitle(input?.title) || entityTitle(type, ref);
  db.run(
    `INSERT INTO work_item_links (work_item_id, entity_type, entity_ref, role, title, created_by)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(work_item_id, entity_type, entity_ref) DO UPDATE SET
       role = excluded.role,
       title = CASE WHEN IFNULL(work_item_links.title, '') = '' THEN excluded.title ELSE work_item_links.title END`,
    Number(itemId), type, ref, role, title, String(input?.createdBy || 'user'),
  );
  if (type === 'run') {
    try {
      const session = db.qOne<any>('SELECT * FROM agent_run_sessions WHERE id = ?', ref);
      if (session) {
        db.run(
          `INSERT OR IGNORE INTO work_item_runs (work_item_id, run_id, workspace_id, title, status, created_at, updated_at)
           VALUES (?, ?, NULL, ?, ?, datetime('now', '+8 hours'), datetime('now', '+8 hours'))`,
          Number(itemId), ref, String(session.title || title), String(session.status || 'unknown'),
        );
      }
    } catch (e: any) {
      logger.warn('[WorkItems] 补登已有开发会话失败: %s', e?.message || e);
    }
  }
  markUpdated(Number(itemId));
  syncCaseFile(Number(itemId));
  return get(Number(itemId))!;
}

export function unlink(itemId: number, linkId: number): WorkItemDetail {
  db.run('DELETE FROM work_item_links WHERE id = ? AND work_item_id = ?', Number(linkId), Number(itemId));
  markUpdated(Number(itemId));
  syncCaseFile(Number(itemId));
  return get(Number(itemId))!;
}

export function listByEntity(entityType: string, entityRef: string | number): WorkItem[] {
  const type = normalEntityType(entityType);
  const ref = String(entityRef ?? '').trim();
  if (!ref) return [];
  const rows = db.q<any>(
    `SELECT DISTINCT w.* FROM work_items w
       JOIN work_item_links l ON l.work_item_id = w.id
      WHERE l.entity_type = ? AND l.entity_ref = ?
      ORDER BY w.updated_at DESC`,
    type, ref,
  );
  return rows.map(rowToItem);
}

export function fromTicket(ticketId: number): WorkItemDetail {
  const ticket = loadTicket(ticketId);
  if (!ticket) throw new Error('工单不存在');
  const existing = listByEntity('ticket', ticketId)[0];
  if (existing) return get(existing.id)!;

  const projectName = String(ticket['项目'] || '').trim();
  const item = create({
    title: String(ticket['标题'] || '') || '未命名工单',
    goal: String(ticket['内容'] || ticket['备注'] || '').trim(),
    projectName,
    workspaceId: workspaceIdForProjectName(projectName),
    nextAction: '查看工单并决定下一步',
  });
  link(item.id, { entityType: 'ticket', entityRef: ticketId, role: 'ticket', title: String(ticket['标题'] || '') });
  // 工单来自需求时，把需求一并挂上，避免上下文只看到派生单据而看不到上游目标。
  try {
    const req = db.qOne<any>('SELECT id, title FROM requirements WHERE ticket_id = ? LIMIT 1', ticketId)
      || db.qOne<any>(
        'SELECT r.id, r.title FROM requirements r JOIN requirement_tickets rt ON rt.requirement_id = r.id WHERE rt.ticket_id = ? LIMIT 1',
        ticketId,
      );
    if (req && req.id) {
      link(item.id, { entityType: 'requirement', entityRef: Number(req.id), role: 'source', title: String(req.title || '') });
    }
  } catch { /* 需求关联失败不影响工单归入 */ }
  return get(item.id)!;
}

export function fromNote(input: { entityRef?: string; title?: string }): WorkItemDetail {
  const raw = String(input?.entityRef || '').trim();
  if (!raw) throw new Error('缺少笔记路径');
  let ref = raw;
  const root = getDefaultNoteRoot();
  if (root && path.isAbsolute(ref)) {
    const rootAbs = path.resolve(root);
    const abs = path.resolve(ref);
    if (abs.startsWith(rootAbs + path.sep)) ref = path.relative(rootAbs, abs).split(path.sep).join('/');
  }
  const valid = validateEntity('note', ref);
  if (!valid.ok) throw new Error(valid.error || '笔记不存在');
  const existing = listByEntity('note', ref)[0];
  if (existing) return get(existing.id)!;

  const abs = path.resolve(root!, ref);
  const content = fs.readFileSync(abs, 'utf-8');
  const body = content.replace(/^---[\s\S]*?---\s*/, '').trim();
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || '';
  const fileName = path.basename(ref).replace(/\.md$/i, '');
  const title = cleanTitle(input?.title) || cleanTitle(heading) || cleanTitle(fileName) || '未命名笔记';
  const item = create({
    title,
    goal: body.slice(0, 6000),
    nextAction: '查看笔记并决定下一步',
  });
  link(item.id, { entityType: 'note', entityRef: ref, role: 'source', title: cleanTitle(fileName) || title });
  return get(item.id)!;
}

function stripMarkdown(value: unknown, cap: number): string {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, cap);
}

function readNoteSnippet(rel: string, cap: number): string {
  const root = getDefaultNoteRoot();
  if (!root) return '';
  try {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(abs)) return '';
    return stripMarkdown(fs.readFileSync(abs, 'utf-8'), cap);
  } catch {
    return '';
  }
}

/** 交给智能体的上下文包：只带目标、约束和关联摘要，不塞整段聊天记录。 */
export function contextPack(itemId: number): { ok: boolean; text: string; refs: number; error?: string } {
  const item = get(itemId);
  if (!item) return { ok: false, text: '', refs: 0, error: '工作项不存在' };

  let refs = 0;
  const lines: string[] = [
    `# 工作项：${item.title}`,
    '',
    `目标：${item.goal || '（未填写）'}`,
    item.nextAction ? `下一步：${item.nextAction}` : '',
    item.projectName ? `项目：${item.projectName}` : '',
    item.owner ? `负责人：${item.owner}` : '',
    item.due ? `时间要求：${item.due}` : '',
    '',
    '## 相关单据与资料',
  ];

  for (const l of item.links.filter((x) => x.entityType === 'ticket')) {
    try {
      const t = loadTicket(Number(l.entityRef));
      if (!t) continue;
      refs += 1;
      lines.push(`- 工单 #${l.entityRef}「${t['标题'] || l.title}」状态：${t['状态'] || '未知'}${t['处理人'] ? `，处理人：${t['处理人']}` : ''}`);
      const body = stripMarkdown(t['内容'] || t['备注'] || '', 900);
      if (body) lines.push(`  ${body}`);
    } catch { /* 单据不可用时忽略 */ }
  }

  for (const l of item.links.filter((x) => x.entityType === 'requirement')) {
    try {
      const r = db.qOne<any>('SELECT * FROM requirements WHERE id = ?', Number(l.entityRef));
      if (!r) continue;
      refs += 1;
      lines.push(`- 需求 #${l.entityRef}「${r.title || l.title}」状态：${r.status || '未知'}`);
      const body = stripMarkdown(r.analyze_md || r.original_md || '', 900);
      if (body) lines.push(`  ${body}`);
    } catch { /* 忽略 */ }
  }

  for (const l of item.links.filter((x) => x.entityType === 'note' || x.entityType === 'file' || x.entityType === 'memory')) {
    refs += 1;
    lines.push(`- 资料「${l.title || l.entityRef}」：${l.entityRef}`);
    const body = readNoteSnippet(l.entityRef, 900);
    if (body) lines.push(`  ${body}`);
  }

  if (item.runs.length) {
    lines.push('', '## 上次开发结果');
    for (const run of item.runs.slice(0, 3)) {
      refs += 1;
      lines.push(`- ${run.title || run.runId}（${run.status}）${run.error ? `：${stripMarkdown(run.error, 300)}` : run.resultSummary ? `：${stripMarkdown(run.resultSummary, 500)}` : ''}`);
    }
  }

  lines.push(
    '',
    '## 执行要求',
    '- 先阅读工作区代码和仓库约定，再开始改动。',
    '- 只做实现目标所必需的最小改动；完成后说明改了什么、如何验证、还有哪些遗留。',
  );

  return { ok: true, text: lines.filter((x) => x !== '').join('\n'), refs };
}

export function recordRunStart(input: {
  workItemId: number;
  runId: string;
  workspaceId?: number | null;
  title?: string;
  goal?: string;
  contextText?: string;
}): WorkItemRun {
  const runId = String(input?.runId || '').trim();
  if (!runId) throw new Error('缺少开发会话 id');
  db.run(
    `INSERT INTO work_item_runs (work_item_id, run_id, workspace_id, title, goal, context_text, status)
     VALUES (?, ?, ?, ?, ?, ?, 'starting')
     ON CONFLICT(run_id) DO UPDATE SET
       work_item_id = excluded.work_item_id,
       workspace_id = excluded.workspace_id,
       title = excluded.title,
       goal = excluded.goal,
       context_text = excluded.context_text,
       status = 'starting',
       updated_at = datetime('now', '+8 hours')`,
    Number(input.workItemId),
    runId,
    input.workspaceId == null ? null : Number(input.workspaceId) || null,
    cleanTitle(input.title) || '开发任务',
    String(input.goal || '').trim(),
    String(input.contextText || '').trim(),
  );
  try {
    link(Number(input.workItemId), {
      entityType: 'run',
      entityRef: runId,
      role: 'execution',
      title: cleanTitle(input.title) || '开发任务',
    });
  } catch (e: any) {
    logger.warn('[WorkItems] 关联开发会话失败: %s', e?.message || e);
  }
  return runsOf(Number(input.workItemId)).find((r) => r.runId === runId)!;
}

export function linkExistingRun(itemId: number, runId: string): WorkItemDetail {
  return link(itemId, { entityType: 'run', entityRef: runId, role: 'execution' });
}

/**
 * 订阅审批通道事件：更新开发执行状态；收口时把结果与下一步挂回工作项。
 * 只处理已经登记在 work_item_runs 的会话，不影响其他工具里的普通会话。
 */
export function handleApproverEvent(e: any): void {
  try {
    const type = String(e?.type || '');
    if (type === 'session.started' || type === 'session.updated') {
      const runId = String(e?.session?.id || '');
      if (!runId) return;
      const status = String(e?.session?.status || '');
      db.run(
        "UPDATE work_item_runs SET status = ?, updated_at = datetime('now', '+8 hours') WHERE run_id = ?",
        status || 'running', runId,
      );
      return;
    }
    if (type !== 'task-done') return;
    const report: any = e?.report || {};
    const runId = String(report.sessionId || '').trim();
    if (!runId) return;
    const run = db.qOne<any>('SELECT * FROM work_item_runs WHERE run_id = ?', runId);
    if (!run) return;
    const ok = !!report.ok;
    const summary = oneLine(report.result || report.task || '');
    const resultText = String(report.result || '').trim();
    const error = String(report.error || '').trim();
    db.run(
      `UPDATE work_item_runs
          SET status = ?, result_summary = ?, result_text = ?, error = ?, ended_at = datetime('now', '+8 hours'),
              updated_at = datetime('now', '+8 hours')
        WHERE run_id = ?`,
      ok ? 'done' : 'failed', summary, resultText, error, runId,
    );
    const itemId = Number(run.work_item_id) || 0;
    if (itemId) {
      db.run(
        `UPDATE work_items
            SET status = CASE WHEN status = 'active' AND ? = 1 THEN 'review' ELSE status END,
                next_action = CASE WHEN TRIM(IFNULL(next_action, '')) = '' THEN ? ELSE next_action END,
                updated_at = datetime('now', '+8 hours')
          WHERE id = ?`,
        ok ? 1 : 0, ok ? '验收开发结果' : '处理开发失败', itemId,
      );
      syncCaseFile(itemId);
      appendTicketResultLogs(itemId, runId, ok, summary || error);
    }
  } catch (err: any) {
    logger.warn('[WorkItems] 处理审批事件失败: %s', err?.message || err);
  }
}

/** 开发结束只往关联工单的处理记录里追加一条结果，不改工单状态，也不覆盖人工流转。 */
function appendTicketResultLogs(itemId: number, runId: string, ok: boolean, summary: string): void {
  try {
    const links = db.q<any>(
      "SELECT entity_ref FROM work_item_links WHERE work_item_id = ? AND entity_type = 'ticket'",
      Number(itemId),
    );
    if (!links.length) return;
    const note = `智能体开发${ok ? '完成' : '失败'}：${oneLine(summary, 600)}（会话 ${runId}）`;
    let tracker: any = null;
    try { tracker = require('./ticket-tracker'); } catch { tracker = null; }
    if (!tracker || typeof tracker.addManualLog !== 'function') return;
    for (const l of links) {
      const ticketId = Number(l.entity_ref);
      if (!ticketId) continue;
      const exists = db.qOne(
        "SELECT 1 AS ok FROM ticket_logs WHERE record_id = ? AND action = 'note' AND note LIKE ? LIMIT 1",
        ticketId, `%${runId}%`,
      );
      if (exists) continue;
      tracker.addManualLog(ticketId, note);
    }
  } catch (e: any) {
    logger.warn('[WorkItems] 回写工单处理记录失败: %s', e?.message || e);
  }
}


// ---- 旧命名兼容 / IPC 入口使用的别名（保持 main.ts 与 preload 契约稳定）----
export const listItems = list;
export const getItem = get;
export const createItem = create;
export const updateItem = update;
export const unlinkEntity = unlink;
export const byEntity = listByEntity;

export function linkEntity(
  workItemId: number,
  entityType: string,
  entityRef: string | number,
  role?: string,
  title?: string,
): WorkItemDetail {
  return link(workItemId, { entityType, entityRef, role, title });
}

/** IPC 形态：调用方要的是「带了多少资料 / 单据 / 开发」，不是内部 refs 总数。 */
export function contextFor(itemId: number): { ok: boolean; text: string; counts: { links: number; runs: number; notes: number }; error?: string } {
  const result = contextPack(itemId);
  const item = get(itemId);
  return {
    ok: result.ok,
    text: result.text,
    counts: {
      links: item ? item.links.length : 0,
      runs: item ? item.runs.length : 0,
      notes: item ? item.links.filter((l) => l.entityType === 'note' || l.entityType === 'file' || l.entityType === 'memory').length : 0,
    },
    error: result.error,
  };
}
