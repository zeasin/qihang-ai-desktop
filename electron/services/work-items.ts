/**
 * 工作项（work item）—— 一件事的上下文容器。
 *
 * 2026-12-28 起：**笔记库里的 Markdown 是工作项的唯一正本**，不再写 SQLite 索引。
 *   - 正本文件：<默认笔记库>/qihang-work/工作项/<编号>-<标题>.md
 *     frontmatter 结构化字段（编号/标题/状态/项目/工作区/负责人/时间要求/created/modified），
 *     正文小节：## 目标 / ## 下一步 / ## 关联 / ## 开发；图片在 工作项/_附件/。
 *   - 读取：直接扫描并解析 md（人工在 Obsidian 里改字段/状态/正文/关联，下次打开即生效）。
 *   - 写入：页面 / 智能体回写统一改写 md 文件；标题变了文件跟着改名。
 *   - 工作项只是把关联对象收在一起；笔记、会话本身仍是各自的正本。
 *   - 旧版存在 SQLite（work_items / work_item_links / work_item_runs）里的存量数据，
 *     启动时一次性导出为 md（见 initWorkItemNotes），成功后直接 DROP 旧表。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as db from './database';
import * as workspace from './workspace';
import { getDefaultNoteRoot, WORK_ITEMS_DIR } from '../radar/note-layout';
import { formatLocal, fullStamp, nowLocal, parseLocal } from './time-util';
import logger from './logger';

export const WORK_ITEM_STATUSES = ['active', 'planning', 'waiting', 'review', 'done', 'paused'] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];

export const WORK_ITEM_ENTITY_TYPES = ['note', 'run', 'chat', 'session', 'file', 'memory'] as const;
export type WorkItemEntityType = (typeof WORK_ITEM_ENTITY_TYPES)[number];

export const WORK_ITEM_ROLES = ['source', 'discussion', 'decision', 'ticket', 'execution', 'output', 'followup', 'related'] as const;
export type WorkItemRole = (typeof WORK_ITEM_ROLES)[number];

export interface WorkItem {
  id: number;
  title: string;
  goal: string;
  status: WorkItemStatus;
  nextAction: string;
  /** MengTide 只读读代码后为这件工作项生成的执行计划（Markdown；计划与执行分开，确认后才交给外部智能体执行） */
  plan: string;
  workspaceId: number | null;
  projectName: string;
  owner: string;
  due: string;
  noteRel: string;
  /**
   * 来源笔记（笔记库相对路径，posix 写法，跨设备可直接用）。
   * 工作项索引只指向原笔记、不复制正文：内容始终以这篇原笔记为准（原笔记不会被改动）。
   * 为空表示工作项自带目标正文（旧数据 / 手动新建）。
   */
  sourceNoteRel: string;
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
  plan?: string;
  workspaceId?: number | null;
  projectName?: string;
  owner?: string;
  due?: string;
  /** 来源笔记（相对笔记库路径或绝对值）；有值时工作项只是索引，正文读原笔记 */
  sourceNoteRel?: string;
}

export type UpdateWorkItemInput = Partial<CreateWorkItemInput>;

export interface LinkInput {
  entityType: string;
  entityRef: string | number;
  role?: string;
  title?: string;
  createdBy?: string;
}

const ATTACH_DIR = '_附件';
const SECTION_MARKERS = ['## 目标', '## 下一步', '## 计划', '## 关联', '## 开发'];
const EMPTY_GOAL = '（还没有填写目标）';
const EMPTY_NEXT = '（还没有下一步）';
const EMPTY_PLAN = '（还没有计划）';
const EMPTY_LINKS = '（暂无关联）';
const EMPTY_RUNS = '（暂无开发）';

/**
 * 计划正文写进 md 的「## 计划」小节：如果模型输出里恰好有一级标题和专题分节同名，
 * 会把小节截断——统一降为 `###`，保证回读时计划完整。
 */
export function sanitizePlanText(value: unknown): string {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (/^##\s+(目标|下一步|计划|关联|开发)\s*$/.test(line.trim()) ? line.replace(/^(\s*)##/, '$1###') : line))
    .join('\n')
    .trim();
}

const NO_NOTES_ERROR = '还没有可用的笔记库：工作项以笔记库里的 Markdown 为唯一正本，请先到「笔记库」添加项目目录';

function cleanTitle(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/** 把笔记引用归一成「相对笔记库的 posix 路径」（跨设备可用） */
function normalizeNoteRel(value: unknown): string {
  let ref = String(value || '').trim();
  if (!ref) return '';
  const root = getDefaultNoteRoot();
  if (root && path.isAbsolute(ref)) {
    const rootAbs = path.resolve(root);
    const abs = path.resolve(ref);
    if (abs.startsWith(rootAbs + path.sep)) ref = path.relative(rootAbs, abs).split(path.sep).join('/');
  } else {
    ref = ref.replace(/\\/g, '/').replace(/^\.?\//, '');
  }
  return ref;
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
  if (entityType === 'run') return 'execution';
  return 'related';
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

function unquote(value: string): string {
  const s = String(value ?? '').trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try { const p = JSON.parse(s); if (typeof p === 'string') return p; } catch { /* 按原文处理 */ }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1);
  return s;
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
    const name = `${formatLocal(Date.now(), true).replace(/[-: ]/g, '').slice(0, 13)}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}.${ext}`;
    fs.writeFileSync(path.join(dir, name), buf);
    return { ok: true, relPath: `${ATTACH_DIR}/${name}`, dataUrl: String(dataUrl) };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/**
 * 正文里 `_附件/…` 引用的图片实际可能落在几处：
 *   1. qihang-work/工作项/_附件/（工作项自己的附件）
 *   2. qihang-work/工单/_附件/（旧版工单迁成工作项后保留的附件目录）
 *   3. qihang-work/收件箱/_附件/（快速记录早期附件）
 *   4. 笔记库根目录 _附件/（快速记录 / 旧工单同步过来的共享附件）
 * 都要求在笔记库根目录内，返回第一个存在的文件。
 */
function resolveLegacyAttachment(root: string, rel: string): string | null {
  const rootAbs = path.resolve(root);
  const workDir = path.join(rootAbs, WORK_ITEMS_DIR);
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const candidates: string[] = [path.resolve(workDir, clean)];
  if (/^_附件\//.test(clean)) {
    const sub = clean.replace(/^_附件\//, '');
    candidates.push(path.resolve(rootAbs, 'qihang-work', '工单', ATTACH_DIR, sub));
    candidates.push(path.resolve(rootAbs, 'qihang-work', '收件箱', ATTACH_DIR, sub));
    candidates.push(path.resolve(rootAbs, ATTACH_DIR, sub));
  }
  for (const abs of candidates) {
    if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) continue;
    try {
      if (fs.statSync(abs).isFile()) return abs;
    } catch { /* 继续找下一处 */ }
  }
  return null;
}

/** 读正文引用的图片 → dataURL（渲染层无 Node，只能主进程读） */
export function readAssets(content: string): Record<string, string> {
  const assets: Record<string, string> = {};
  const text = String(content || '');
  if (!text) return assets;
  const root = getDefaultNoteRoot();
  if (!root) return assets;
  // 正文里的图片相对 工作项/ 目录：常规是 _附件/xxx；快速记录粘贴的图落在 收件箱/_附件/，写成 ../收件箱/_附件/xxx
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  const re = /(?:^|[\s("'])((?:\.\.\/[^)\s"'/]+\/)?_附件\/[\w\-./]+\.(?:png|jpe?g|webp|gif))/gi;
  while ((m = re.exec(text)) !== null) {
    const rel = m[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = resolveLegacyAttachment(root, rel);
    if (!abs) continue;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      const ext = path.extname(abs).toLowerCase();
      const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' } as any)[ext];
      if (!mime) continue;
      assets[rel] = `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
    } catch { /* 图片不存在忽略 */ }
  }
  return assets;
}

// ==================== md 序列化 / 解析 ====================

function workItemDir(root: string): string {
  return path.join(root, WORK_ITEMS_DIR);
}

/** 工作项 md 文件名（编号前缀，标题变了也能按前缀找到旧文件） */
export function workItemFileName(item: { id: number; title: string }): string {
  return `${item.id}-${safeFileName(item.title)}.md`;
}

function filePattern(id: number): RegExp {
  return new RegExp(`^${id}-.*\\.md$`);
}

function mdSection(body: string, name: string): string | null {
  const lines = body.split('\n');
  const marker = `## ${name}`;
  const start = lines.findIndex((l) => l.trim() === marker);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (SECTION_MARKERS.includes(lines[i].trim())) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n').trim();
}

function buildLinkLine(l: WorkItemLink): string {
  return `- ${l.entityType} #${l.entityRef} · ${l.role}${l.title ? `：${oneLine(l.title, 300)}` : ''}`;
}

function buildRunBlock(r: WorkItemRun): string[] {
  const out: string[] = [`- ${oneLine(r.title || r.runId || '开发任务', 200)}`];
  const put = (k: string, v: string) => { if (String(v || '').trim()) out.push(`  - ${k}: ${String(v).replace(/\s+/g, ' ').trim()}`); };
  put('run', r.runId);
  put('status', r.status);
  if (r.workspaceId != null) put('workspace_id', String(r.workspaceId));
  put('created', r.createdAt);
  put('updated', r.updatedAt);
  put('ended', r.endedAt);
  put('result', r.resultSummary);
  put('error', r.error);
  return out;
}

/** 组装工作项正本 md */
export function buildWorkItemMarkdown(item: WorkItemDetail): string {
  const fm: string[] = ['---', 'app: qihang-work', 'type: work-item'];
  fm.push(`id: ${item.id}`);
  fm.push(`title: ${yamlQuoted(item.title)}`);
  fm.push(`status: ${item.status}`);
  fm.push(`project: ${yamlQuoted(item.projectName)}`);
  if (item.workspaceId != null) fm.push(`workspace_id: ${item.workspaceId}`);
  if (item.owner) fm.push(`owner: ${yamlQuoted(item.owner)}`);
  if (item.due) fm.push(`due: ${yamlQuoted(item.due)}`);
  if (item.sourceNoteRel) fm.push(`source_note: ${yamlQuoted(item.sourceNoteRel)}`);
  fm.push(`created: ${yamlQuoted(fullStamp(item.createdAt) || item.createdAt || nowLocal())}`);
  fm.push(`modified: ${yamlQuoted(fullStamp(item.updatedAt) || item.updatedAt || nowLocal())}`);
  fm.push('---', '');

  const body: string[] = [];
  body.push(`# ${item.title}`, '');
  body.push('## 目标', '', String(item.goal || '').trim() || EMPTY_GOAL, '');
  body.push('## 下一步', '', String(item.nextAction || '').trim() || EMPTY_NEXT, '');
  body.push('## 计划', '', sanitizePlanText(item.plan) || EMPTY_PLAN, '');
  body.push('## 关联', '');
  if (item.links.length) body.push(...item.links.map(buildLinkLine));
  else body.push(EMPTY_LINKS);
  body.push('', '## 开发', '');
  if (item.runs.length) {
    for (const r of item.runs) body.push(...buildRunBlock(r));
  } else {
    body.push(EMPTY_RUNS);
  }
  body.push('');
  return fm.join('\n') + body.join('\n');
}

interface ParsedLink { entityType: WorkItemEntityType; entityRef: string; role: WorkItemRole; title: string }
interface ParsedRun { runId: string; workspaceId: number | null; title: string; status: string; resultSummary: string; error: string; createdAt: string; updatedAt: string; endedAt: string }

interface ParsedWorkItemNote {
  fm: Record<string, string>;
  heading: string;
  goal: string;
  nextAction: string;
  plan: string;
  sourceNoteRel: string;
  links: ParsedLink[];
  hasLinksSection: boolean;
  runs: ParsedRun[];
}

/** 解析工作项正本 md；没有 frontmatter 或不是工作项返回 null */
export function parseWorkItemMarkdown(raw: string): ParsedWorkItemNote | null {
  const s = String(raw || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  if (!s.startsWith('---')) return null;
  const end = s.indexOf('\n---', 3);
  if (end < 0) return null;
  const fm: Record<string, string> = {};
  for (const line of s.slice(4, end).split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k) fm[k] = v;
  }
  if (!fm['id'] && !fm['title'] && fm['type'] !== 'work-item') return null;

  let bodyStart = end + 4;
  while (s[bodyStart] === '\n') bodyStart++;
  const body = s.slice(bodyStart);
  const heading = (body.match(/^#\s+(.+)$/m)?.[1] || '').trim();

  let goal = mdSection(body, '目标');
  if (goal === null || goal === EMPTY_GOAL) goal = '';
  let nextAction = mdSection(body, '下一步');
  if (nextAction === null || nextAction === EMPTY_NEXT) nextAction = '';
  let plan = mdSection(body, '计划');
  if (plan === null || plan === EMPTY_PLAN) plan = '';

  const linksSection = mdSection(body, '关联');
  const hasLinksSection = linksSection !== null;
  const links: ParsedLink[] = [];
  if (linksSection && linksSection !== EMPTY_LINKS) {
    for (const line of linksSection.split('\n')) {
      const m = /^-\s+([a-z]+)\s+#(.+?)\s+·\s+([a-z]+)(?:：(.*))?$/.exec(line.trim());
      if (!m) continue;
      if (!(WORK_ITEM_ENTITY_TYPES as readonly string[]).includes(m[1])) continue;
      const type = m[1] as WorkItemEntityType;
      links.push({
        entityType: type,
        entityRef: m[2].trim(),
        role: normalRole(m[3], type),
        title: (m[4] || '').trim(),
      });
    }
  }

  const runsSection = mdSection(body, '开发');
  const runs: ParsedRun[] = [];
  if (runsSection && runsSection !== EMPTY_RUNS) {
    let cur: (ParsedRun & { hadSub?: boolean }) | null = null;
    const flush = () => {
      if (!cur) return;
      if (!cur.hadSub) {
        // 旧版快照格式：`- 标题 · status：结果摘要`（没有 runId，跑不出关联，仅保留展示）
        const legacy = /^(.*?)\s+·\s+([A-Za-z_-]+)(?:：(.*))?$/.exec(cur.title);
        if (legacy) {
          cur.title = legacy[1].trim();
          cur.status = legacy[2].trim();
          cur.resultSummary = (legacy[3] || '').trim();
        }
      }
      delete cur.hadSub;
      runs.push(cur);
      cur = null;
    };
    for (const line of runsSection.split('\n')) {
      if (/^-\s+/.test(line)) {
        flush();
        const title = line.replace(/^-\s+/, '').trim();
        if (!title || title === EMPTY_RUNS) continue;
        cur = { runId: '', workspaceId: null, title, status: '', resultSummary: '', error: '', createdAt: '', updatedAt: '', endedAt: '' };
        continue;
      }
      if (!cur) continue;
      const m = /^\s+-\s+([A-Za-z_]+)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      cur.hadSub = true;
      const key = m[1].toLowerCase();
      const val = m[2].trim();
      if (key === 'run') cur.runId = val;
      else if (key === 'status') cur.status = val;
      else if (key === 'workspace_id') cur.workspaceId = Number(val) || null;
      else if (key === 'created') cur.createdAt = val;
      else if (key === 'updated') cur.updatedAt = val;
      else if (key === 'ended') cur.endedAt = val;
      else if (key === 'result') cur.resultSummary = val;
      else if (key === 'error') cur.error = val;
    }
    flush();
  }

  return { fm, heading, goal, nextAction, plan, sourceNoteRel: unquote(fm['source_note'] || '').trim(), links, hasLinksSection, runs };
}

/** 文件内容指纹（sha1 前 16 位，归一化行尾） */
export function workItemFileHash(raw: string): string {
  return crypto.createHash('sha1').update(String(raw || '').replace(/^﻿/, '').replace(/\r\n/g, '\n'), 'utf-8').digest('hex').slice(0, 16);
}

function fileMtime(abs: string): string {
  try { return formatLocal(fs.statSync(abs).mtimeMs, true); } catch { return nowLocal(); }
}

interface ScannedFile {
  abs: string;
  rel: string;
  fileName: string;
  raw: string;
  parsed: ParsedWorkItemNote;
  mtime: string;
}

function listWorkItemFiles(root: string): Array<{ abs: string; rel: string; fileName: string }> {
  const out: Array<{ abs: string; rel: string; fileName: string }> = [];
  const dir = workItemDir(root);
  if (!fs.existsSync(dir)) return out;
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { return out; }
  for (const f of names) {
    const abs = path.join(dir, f);
    try { if (!fs.statSync(abs).isFile()) continue; } catch { continue; }
    out.push({ abs, rel: path.relative(root, abs).replace(/\\/g, '/'), fileName: f });
  }
  return out;
}

function readScanned(f: { abs: string; rel: string; fileName: string }): ScannedFile | null {
  let raw = '';
  try { raw = fs.readFileSync(f.abs, 'utf-8'); } catch { return null; }
  const parsed = parseWorkItemMarkdown(raw);
  if (!parsed) return null;
  return { ...f, raw, parsed, mtime: fileMtime(f.abs) };
}

function idOfScanned(f: ScannedFile): number {
  const fromFm = Number(unquote(f.parsed.fm['id'] || '')) || 0;
  if (fromFm > 0) return fromFm;
  const m = f.fileName.match(/^(\d+)-/);
  return m ? Number(m[1]) || 0 : 0;
}

/** 跨设备解析工作项所属工作区：优先按项目名（工作区名 / 别名）匹配本机工作区，其次才信本机自增 id */
function resolveWorkItemWorkspaceId(projectName: string, storedWsId: number | null, wsList?: Array<{ id: number; name: string; aliases?: string[] }>): number | null {
  let list = wsList;
  if (!list) {
    try { list = workspace.listWorkspaces(); } catch { list = []; }
  }
  const key = String(projectName || '').trim().toLowerCase();
  if (key) {
    const hit = list.find((w) => [w.name, ...(w.aliases || [])].map((x) => String(x || '').trim().toLowerCase()).includes(key));
    if (hit) return Number(hit.id) || null;
  }
  if (storedWsId != null && list.some((w) => Number(w.id) === storedWsId)) return storedWsId;
  return null;
}

function detailFromScanned(f: ScannedFile, id: number, wsList?: Array<{ id: number; name: string; aliases?: string[] }>): WorkItemDetail {
  const { fm } = f.parsed;
  const parsed = f.parsed;
  const title = cleanTitle(unquote(fm['title'] || '')) || cleanTitle(parsed.heading) || cleanTitle(path.basename(f.fileName, '.md').replace(/^\d+-/, '')) || '未命名工作项';
  const wsRaw = unquote(fm['workspace_id'] || '').trim();
  const storedWsId = wsRaw !== '' && Number.isFinite(Number(wsRaw)) ? Number(wsRaw) : null;
  const projectName = unquote(fm['project'] || '');
  // 跨设备：workspace_id 是本机自增 id，换电脑后对不上；优先按项目名（工作区名/别名）解析本机工作区 id
  const workspaceId: number | null = resolveWorkItemWorkspaceId(projectName, storedWsId, wsList);
  const createdFull = fullStamp(unquote(fm['created'] || ''));
  const modifiedFull = fullStamp(unquote(fm['modified'] || ''));
  const createdAt = createdFull || modifiedFull || f.mtime;
  let updatedAt = modifiedFull || createdAt;
  if (parseLocal(f.mtime) > parseLocal(updatedAt) + 1000) updatedAt = f.mtime;

  const links: WorkItemLink[] = parsed.links.map((l, i) => ({
    id: i + 1,
    workItemId: id,
    entityType: l.entityType,
    entityRef: l.entityRef,
    role: l.role,
    title: l.title,
    createdBy: 'user',
    createdAt: '',
  }));

  const runs: WorkItemRun[] = parsed.runs.map((r, i) => ({
    id: i + 1,
    workItemId: id,
    runId: r.runId,
    workspaceId: r.workspaceId,
    title: r.title,
    goal: '',
    contextText: '',
    status: r.status,
    resultSummary: r.resultSummary,
    resultText: '',
    error: r.error,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt || r.endedAt || r.createdAt,
    endedAt: r.endedAt,
  }));

  return {
    id,
    title,
    goal: parsed.goal,
    status: normalStatus(unquote(fm['status'] || '')),
    nextAction: parsed.nextAction,
    plan: parsed.plan,
    workspaceId,
    projectName,
    owner: unquote(fm['owner'] || ''),
    due: unquote(fm['due'] || ''),
    noteRel: f.rel,
    sourceNoteRel: parsed.sourceNoteRel,
    createdAt,
    updatedAt,
    links,
    runs,
  };
}

function requireRoot(): string {
  const root = getDefaultNoteRoot();
  if (!root) throw new Error(NO_NOTES_ERROR);
  return root;
}

function maxLegacyId(): number {
  let maxId = 0;
  try {
    const r = db.qOne<any>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_items'");
    if (r) {
      const m = db.qOne<any>('SELECT COALESCE(MAX(id), 0) AS m FROM work_items');
      maxId = Math.max(maxId, Number(m?.m) || 0);
    }
  } catch { /* 旧表不存在 */ }
  return maxId;
}

function nextWorkItemId(root: string): number {
  let maxId = maxLegacyId();
  for (const f of listWorkItemFiles(root)) {
    const mm = f.fileName.match(/^(\d+)-/);
    if (mm) maxId = Math.max(maxId, Number(mm[1]) || 0);
  }
  return maxId + 1;
}

/** 扫描笔记库 工作项/ 目录里的全部工作项（md 是正本，直接解析） */
function scanAll(opts: { normalize?: boolean } = {}): WorkItemDetail[] {
  const root = getDefaultNoteRoot();
  if (!root) return [];
  const scanned: ScannedFile[] = [];
  for (const f of listWorkItemFiles(root)) {
    const s = readScanned(f);
    if (s) scanned.push(s);
  }
  // 人工新建/改名后 frontmatter 缺编号的文件：分配新号并归一成标准正本
  let maxId = maxLegacyId();
  for (const f of scanned) maxId = Math.max(maxId, idOfScanned(f));
  let wsList: Array<{ id: number; name: string; aliases?: string[] }> | undefined;
  if (scanned.length) {
    try { wsList = workspace.listWorkspaces(); } catch { wsList = []; }
  }
  const items: WorkItemDetail[] = [];
  for (const f of scanned) {
    let id = idOfScanned(f);
    if (!id) {
      id = ++maxId;
      const detail = detailFromScanned(f, id, wsList);
      try {
        writeWorkItemFile(detail);
        if (path.resolve(f.abs) !== path.resolve(root, detail.noteRel)) {
          try { fs.unlinkSync(f.abs); } catch { /* 旧无号文件清不掉不影响新文件 */ }
        }
      } catch (e: any) { logger.warn('[WorkItems] 补写工作项编号失败 %s: %s', f.fileName, e?.message || e); }
      if (opts.normalize !== false) items.push(detail);
      continue;
    }
    items.push(detailFromScanned(f, id, wsList));
  }
  return items;
}

/** 把一件工作项写回笔记库正本 md（标题变了旧文件名按编号前缀清理） */
function writeWorkItemFile(item: WorkItemDetail): { ok: boolean; relPath?: string; error?: string } {
  const root = requireRoot();
  const dir = workItemDir(root);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const fileName = workItemFileName(item);
    const abs = path.join(dir, fileName);
    const content = buildWorkItemMarkdown(item);
    fs.writeFileSync(abs, content, 'utf-8');
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f !== fileName && filePattern(item.id).test(f)) {
          try { fs.unlinkSync(path.join(dir, f)); } catch { /* 旧文件删不掉不影响新文件 */ }
        }
      }
    } catch { /* 清理旧文件名失败忽略 */ }
    item.noteRel = path.relative(root, abs).replace(/\\/g, '/');
    return { ok: true, relPath: item.noteRel };
  } catch (e: any) {
    logger.warn('[WorkItems] 写工作项正本失败 #%s: %s', item.id, e?.message || e);
    return { ok: false, error: e?.message || String(e) };
  }
}

function findById(id: number): WorkItemDetail | null {
  const root = getDefaultNoteRoot();
  if (!root) return null;
  const n = Number(id);
  if (!Number.isFinite(n) || n <= 0) return null;
  const files = listWorkItemFiles(root);
  const re = filePattern(n);
  for (const f of files) {
    if (!re.test(f.fileName)) continue;
    const s = readScanned(f);
    if (s && idOfScanned(s) === n) return detailFromScanned(s, n);
  }
  for (const f of files) {
    const s = readScanned(f);
    if (s && idOfScanned(s) === n) return detailFromScanned(s, n);
  }
  return null;
}

/** 修改后统一落盘并回读最新内容 */
function saveItem(item: WorkItemDetail): WorkItemDetail {
  const root = requireRoot();
  const oldRel = item.noteRel;
  item.updatedAt = nowLocal();
  const out = writeWorkItemFile(item);
  if (!out.ok) throw new Error(out.error || '写工作项失败');
  // 旧文件名与这次写出的文件名不同（改标题 / 人工改过文件名）→ 清掉旧文件，避免同号出现两份
  if (oldRel && oldRel !== item.noteRel) {
    try {
      const oldAbs = path.resolve(root, oldRel);
      if (oldAbs.startsWith(path.resolve(root) + path.sep) && fs.existsSync(oldAbs) && fs.statSync(oldAbs).isFile()) fs.unlinkSync(oldAbs);
    } catch { /* 旧文件清理失败不影响新文件 */ }
  }
  return findById(item.id) || item;
}

// ==================== 关联对象校验 ====================

function hasRun(runId: string): boolean {
  for (const item of scanAll({ normalize: false })) {
    if (item.runs.some((r) => r.runId === runId)) return true;
  }
  return false;
}

/** 雷达会话引用：radar:<tool>:<sessionId>（AI 会话档案里的会话，跨设备只有摘要正本时也能关联） */
function parseRadarSessionRef(ref: string): { tool: string; sessionId: string } | null {
  const s = String(ref || '').trim();
  if (!s.startsWith('radar:')) return null;
  const rest = s.slice(6);
  const i = rest.indexOf(':');
  if (i <= 0 || i >= rest.length - 1) return null;
  return { tool: rest.slice(0, i), sessionId: rest.slice(i + 1) };
}

/** 查询雷达会话（摘要正本优先，其次本机 radar.db）；不存在返回 null */
function radarSessionRefInfo(ref: string): { title: string; exists: boolean } | null {
  const parsed = parseRadarSessionRef(ref);
  if (!parsed) return null;
  try {
    // 懒加载：note-summaries 会拉起雷达服务，避免启动期循环依赖
    const { findSummaryNote } = require('../radar/note-summaries');
    const row = findSummaryNote(parsed.tool, parsed.sessionId);
    if (row) return { title: String(row.title || ''), exists: true };
  } catch { /* 摘要文件读取失败时继续查 radar.db */ }
  try {
    const { agentRadar } = require('./agent-radar');
    const row = agentRadar.sessionInfo(parsed.tool, parsed.sessionId);
    if (row) return { title: String(row.title || ''), exists: true };
  } catch { /* radar 不可用 */ }
  return { title: '', exists: false };
}

function entityTitle(type: WorkItemEntityType, ref: string): string {
  try {
    if (type === 'run') {
      const r = db.qOne<any>('SELECT title FROM agent_run_sessions WHERE id = ?', ref);
      return String(r?.title || '');
    }
    if (type === 'chat' || type === 'session') {
      const radar = radarSessionRefInfo(ref);
      if (radar) return radar.title;
      const r = db.qOne<any>('SELECT title FROM prj_sessions WHERE session_id = ? ORDER BY updated_at DESC LIMIT 1', ref);
      return String(r?.title || '');
    }
  } catch { /* 实体可能已被删除，保留空标题 */ }
  return path.basename(ref).replace(/\.md$/i, '');
}

function validateEntity(type: WorkItemEntityType, ref: string): { ok: boolean; error?: string } {
  if (!ref) return { ok: false, error: '缺少关联对象' };
  try {
    if (type === 'run') {
      const exists = db.qOne('SELECT 1 AS ok FROM agent_run_sessions WHERE id = ?', ref) || (hasRun(ref) ? { ok: 1 } : null);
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
      if (parseRadarSessionRef(ref)) {
        const radar = radarSessionRefInfo(ref);
        return radar?.exists ? { ok: true } : { ok: false, error: '会话不存在' };
      }
      return db.qOne('SELECT 1 AS ok FROM prj_sessions WHERE session_id = ? LIMIT 1', ref)
        ? { ok: true } : { ok: false, error: '对话不存在' };
    }
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
  return { ok: true };
}

// ==================== 工作项读写 API ====================

export function list(opts: { status?: string; q?: string; workspaceId?: number | null } = {}): WorkItem[] {
  let items = scanAll();
  if (opts.workspaceId != null && opts.workspaceId !== ('' as any) && Number.isFinite(Number(opts.workspaceId))) {
    const wid = Number(opts.workspaceId);
    items = items.filter((it) => it.workspaceId === wid);
  }
  if (opts.status) {
    const st = normalStatus(opts.status);
    items = items.filter((it) => it.status === st);
  }
  const q = String(opts.q || '').trim().toLowerCase();
  if (q) {
    items = items.filter((it) => [it.title, it.goal, it.nextAction, it.projectName].some((v) => String(v || '').toLowerCase().includes(q)));
  }
  const rank: Record<string, number> = { review: 0, planning: 1, active: 2, waiting: 3, paused: 4 };
  items.sort((a, b) => {
    const ra = rank[a.status] ?? 4;
    const rb = rank[b.status] ?? 4;
    if (ra !== rb) return ra - rb;
    const u = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    return u !== 0 ? u : b.id - a.id;
  });
  return items;
}

export function get(id: number): WorkItemDetail | null {
  return findById(id);
}

export function create(input: CreateWorkItemInput): WorkItemDetail {
  const title = cleanTitle(input?.title);
  if (!title) throw new Error('请先填写这件事的标题');
  const root = requireRoot();
  const rawWs = input?.workspaceId as any;
  const workspaceId = rawWs == null || rawWs === '' ? null : Number(rawWs) || null;
  const projectName = resolveProjectName(workspaceId, String(input?.projectName || ''));
  const now = nowLocal();
  const id = nextWorkItemId(root);
  const item: WorkItemDetail = {
    id,
    title,
    goal: String(input?.goal || '').trim(),
    status: normalStatus(input?.status),
    nextAction: String(input?.nextAction || '').trim(),
    plan: sanitizePlanText(input?.plan),
    workspaceId,
    projectName,
    owner: String(input?.owner || '').trim(),
    due: String(input?.due || '').trim(),
    noteRel: '',
    sourceNoteRel: normalizeNoteRel(input?.sourceNoteRel),
    createdAt: now,
    updatedAt: now,
    links: [],
    runs: [],
  };
  const out = writeWorkItemFile(item);
  if (!out.ok) throw new Error(out.error || '写工作项失败');
  return findById(id) || item;
}

export function update(id: number, patch: UpdateWorkItemInput): WorkItemDetail | null {
  const current = get(id);
  if (!current) return null;
  if (patch.title !== undefined) {
    const title = cleanTitle(patch.title);
    if (!title) throw new Error('标题不能为空');
    current.title = title;
  }
  if (patch.goal !== undefined) current.goal = String(patch.goal || '').trim();
  if (patch.status !== undefined) current.status = normalStatus(patch.status);
  if (patch.nextAction !== undefined) current.nextAction = String(patch.nextAction || '').trim();
  if (patch.plan !== undefined) current.plan = sanitizePlanText(patch.plan);
  if (patch.workspaceId !== undefined || patch.projectName !== undefined) {
    const rawWs = patch.workspaceId as any;
    const workspaceId = patch.workspaceId !== undefined
      ? (rawWs == null || rawWs === '' ? null : Number(rawWs) || null)
      : current.workspaceId;
    current.workspaceId = workspaceId;
    current.projectName = resolveProjectName(workspaceId, patch.projectName !== undefined ? String(patch.projectName || '') : current.projectName);
  }
  if (patch.owner !== undefined) current.owner = String(patch.owner || '').trim();
  if (patch.due !== undefined) current.due = String(patch.due || '').trim();
  if (patch.sourceNoteRel !== undefined) current.sourceNoteRel = normalizeNoteRel(patch.sourceNoteRel);
  return saveItem(current);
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
  const existing = item.links.find((l) => l.entityType === type && l.entityRef === ref);
  if (existing) {
    existing.role = role;
    if (!existing.title && title) existing.title = title;
  } else {
    item.links.push({
      id: item.links.length + 1,
      workItemId: item.id,
      entityType: type,
      entityRef: ref,
      role,
      title,
      createdBy: String(input?.createdBy || 'user'),
      createdAt: nowLocal(),
    });
  }
  if (type === 'run' && !item.runs.some((r) => r.runId === ref)) {
    try {
      const session = db.qOne<any>('SELECT * FROM agent_run_sessions WHERE id = ?', ref);
      if (session) {
        const now = nowLocal();
        item.runs.unshift({
          id: item.runs.length + 1,
          workItemId: item.id,
          runId: ref,
          workspaceId: null,
          title: String(session.title || title),
          goal: '',
          contextText: '',
          status: String(session.status || 'unknown'),
          resultSummary: '',
          resultText: '',
          error: '',
          createdAt: now,
          updatedAt: now,
          endedAt: '',
        });
      }
    } catch (e: any) {
      logger.warn('[WorkItems] 补登已有开发会话失败: %s', e?.message || e);
    }
  }
  return saveItem(item);
}

export function unlink(itemId: number, linkId: number): WorkItemDetail {
  const item = get(itemId);
  if (!item) throw new Error('工作项不存在');
  const idx = Number(linkId) - 1;
  if (Number.isInteger(idx) && idx >= 0 && idx < item.links.length) {
    item.links.splice(idx, 1);
    item.links.forEach((l, i) => { l.id = i + 1; });
    return saveItem(item);
  }
  return item;
}

export function listByEntity(entityType: string, entityRef: string | number): WorkItem[] {
  const type = normalEntityType(entityType);
  const ref = String(entityRef ?? '').trim();
  if (!ref) return [];
  return scanAll({ normalize: false })
    .filter((it) => it.links.some((l) => l.entityType === type && l.entityRef === ref))
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

export function fromNote(input: { entityRef?: string; title?: string }): WorkItemDetail {
  const raw = String(input?.entityRef || '').trim();
  if (!raw) throw new Error('缺少笔记路径');
  // 一律归一成相对笔记库的 posix 路径（跨设备可用）
  const ref = normalizeNoteRel(raw);
  const valid = validateEntity('note', ref);
  if (!valid.ok) throw new Error(valid.error || '笔记不存在');
  const existing = listByEntity('note', ref)[0];
  if (existing) return get(existing.id)!;

  const root = requireRoot();
  const abs = path.resolve(root, ref);
  let heading = '';
  try {
    const content = fs.readFileSync(abs, 'utf-8');
    const body = content.replace(/^---[\s\S]*?---\s*/, '').trim();
    heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim() || '';
  } catch { /* 读不到标题时退回文件名 */ }
  const fileName = path.basename(ref).replace(/\.md$/i, '');
  const title = cleanTitle(input?.title) || cleanTitle(heading) || cleanTitle(fileName) || '未命名笔记';
  // 工作项只是索引：只记录来源笔记路径，不复制正文，也不改动原笔记
  const item = create({
    title,
    goal: '',
    nextAction: '交给智能体调研并出计划',
    sourceNoteRel: ref,
  });
  link(item.id, { entityType: 'note', entityRef: ref, role: 'source', title: cleanTitle(fileName) || title });
  return get(item.id)!;
}

export interface MigrateLegacyToNoteInput {
  id?: number;
  /** 保存目录（相对笔记库的 posix 路径；空 = 笔记库根目录；不允许 qihang-work） */
  folder?: string;
}

function normalizeTargetFolder(raw: unknown): string {
  const s = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  if (!s) return '';
  if (s.split('/').some((seg) => !seg || seg === '.' || seg === '..')) throw new Error('保存目录无效');
  if (s === 'qihang-work' || s.startsWith('qihang-work/')) throw new Error('qihang-work 由 MengTide 自动维护，笔记请保存到普通目录');
  return s;
}

function sameFileBytes(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch { return false; }
}

/**
 * 旧版正文里的图片引用（`_附件/xxx` 相对 工作项/，或 `../收件箱/_附件/xxx` 等）：
 * 把图片移到目标笔记同目录的 _附件/ 下，引用改写成 `./_附件/xxx`（笔记渲染按笔记所在目录解析）。
 * 工作项 _附件/ 里的图若没有别的旧工作项在用就移动，否则复制；其他目录的图（如共享收件箱附件）只复制。
 */
function relocateGoalAttachments(root: string, goal: string, destFolderAbs: string, itemId: number): string {
  const rootAbs = path.resolve(root);
  const workDir = path.resolve(rootAbs, WORK_ITEMS_DIR);
  const workAttDir = path.join(workDir, ATTACH_DIR);
  const destAtt = path.join(destFolderAbs, ATTACH_DIR);
  const re = /(?:^|[\s("'])((?:\.\.\/[^)\s"'/]+\/)?_附件\/[\w\-./]+\.(?:png|jpe?g|webp|gif))/gi;
  const refs = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(goal)) !== null) refs.add(m[1]);
  if (!refs.size) return goal;
  const otherGoals = scanAll({ normalize: false })
    .filter((it) => it.id !== itemId).map((it) => it.goal || '').join('\n');
  const map = new Map<string, string>();
  for (const rel of refs) {
    const srcAbs = resolveLegacyAttachment(root, rel);
    if (!srcAbs) continue;
    let name = path.basename(srcAbs);
    const ext = path.extname(name);
    const base = name.slice(0, name.length - ext.length);
    fs.mkdirSync(destAtt, { recursive: true });
    let destAbs = path.join(destAtt, name);
    for (let i = 2; i < 50 && fs.existsSync(destAbs) && !sameFileBytes(srcAbs, destAbs); i++) {
      name = `${base}-${i}${ext}`;
      destAbs = path.join(destAtt, name);
    }
    if (!fs.existsSync(destAbs)) {
      const underWorkAtt = srcAbs.startsWith(workAttDir + path.sep);
      const shared = !underWorkAtt || otherGoals.includes(rel);
      if (shared) {
        fs.copyFileSync(srcAbs, destAbs);
      } else {
        try { fs.renameSync(srcAbs, destAbs); }
        catch {
          fs.copyFileSync(srcAbs, destAbs);
          try { fs.unlinkSync(srcAbs); } catch { /* 删除旧图失败不影响笔记可用 */ }
        }
      }
    }
    map.set(rel, `./${ATTACH_DIR}/${name}`);
  }
  if (!map.size) return goal;
  return goal.replace(/!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (whole, alt: string, ref: string, title: string) => {
    const clean = String(ref).replace(/^\.\//, '');
    const hit = map.get(ref) || map.get(clean);
    return hit ? `![${alt}](${hit}${title || ''})` : whole;
  });
}

/**
 * 旧版工作项（正文写在索引里）→ 把正文转成笔记库里的一篇普通笔记并让工作项指向它：
 *   - 笔记写到所选目录（默认根目录），内容原样（已有 # 一级标题就不重复加），旧工作项的图片一并搬到该目录 _附件/ 并改写引用
 *   - 原工作项索引清空 goal、写入 source_note，并补一条来源笔记关联
 */
export function migrateLegacyToNote(input: MigrateLegacyToNoteInput): WorkItemDetail {
  const id = Number(input?.id);
  const item = get(id);
  if (!item) throw new Error('工作项不存在');
  if (item.sourceNoteRel) return item;
  const goalRaw = String(item.goal || '').trim();
  if (!goalRaw) throw new Error('这个工作项没有旧版正文可转为笔记');
  const root = requireRoot();
  const rootAbs = path.resolve(root);
  const folder = normalizeTargetFolder(input?.folder);
  const folderAbs = folder ? path.resolve(rootAbs, folder) : rootAbs;
  if (folderAbs !== rootAbs && !folderAbs.startsWith(rootAbs + path.sep)) throw new Error('保存目录无效');
  const title = cleanTitle(item.title) || '工作项';
  const baseName = safeFileName(title) || '未命名工作项';
  const compact = formatLocal(Date.now(), true).replace(/[-: ]/g, '').slice(0, 13);
  let relPath = path.posix.join(folder, `${baseName}.md`);
  if (fs.existsSync(path.resolve(rootAbs, relPath))) {
    relPath = path.posix.join(folder, `${baseName}-${compact}.md`);
    for (let i = 2; fs.existsSync(path.resolve(rootAbs, relPath)) && i < 50; i++) {
      relPath = path.posix.join(folder, `${baseName}-${compact}-${i}.md`);
    }
  }
  const abs = path.resolve(rootAbs, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const body = relocateGoalAttachments(root, goalRaw, folderAbs, id);
  const firstLine = body.split('\n')[0].trim();
  const content = /^#\s+/.test(firstLine) ? `${body}\n` : `# ${title}\n\n${body}\n`;
  fs.writeFileSync(abs, content, 'utf-8');
  update(id, { goal: '', sourceNoteRel: relPath });
  link(id, { entityType: 'note', entityRef: relPath, role: 'source', title });
  return get(id)!;
}

export interface RelocateSourceNoteInput {
  id?: number;
  /** 新的保存目录（相对笔记库 posix 路径；空 = 笔记库根目录；不允许 qihang-work） */
  folder?: string;
}

/**
 * 更改工作项来源笔记的位置：把来源笔记移到所选目录，并把笔记里引用的本地图片
 * 复制到新目录的 _附件/（引用统一改写为 ./_附件/xxx），旧位置文件保留不删；
 * 同步更新所有指向这篇笔记的工作项（source_note + 来源笔记关联）。
 */
export function relocateSourceNote(input: RelocateSourceNoteInput): WorkItemDetail {
  const id = Number(input?.id);
  const item = get(id);
  if (!item) throw new Error('工作项不存在');
  const oldRel = item.sourceNoteRel;
  if (!oldRel) throw new Error('这个工作项还没有来源笔记，无法更改位置');
  const root = requireRoot();
  const rootAbs = path.resolve(root);
  const oldAbs = path.resolve(rootAbs, oldRel);
  if (oldAbs !== rootAbs && !oldAbs.startsWith(rootAbs + path.sep)) throw new Error('来源笔记路径无效');
  if (!fs.existsSync(oldAbs) || !fs.statSync(oldAbs).isFile()) throw new Error('来源笔记不存在：' + oldRel);
  const folder = normalizeTargetFolder(input?.folder);
  const destDir = folder ? path.resolve(rootAbs, folder) : rootAbs;
  if (destDir !== rootAbs && !destDir.startsWith(rootAbs + path.sep)) throw new Error('保存目录无效');
  const fileName = path.basename(oldRel);
  const newRel = path.posix.join(folder, fileName);
  if (newRel === oldRel) return item;
  const newAbs = path.resolve(rootAbs, newRel);
  if (fs.existsSync(newAbs)) throw new Error('目标目录已有同名笔记：' + newRel);
  const oldDir = path.dirname(oldAbs);
  const destAtt = path.join(destDir, ATTACH_DIR);
  fs.mkdirSync(path.dirname(newAbs), { recursive: true });

  // 读原笔记，把本地图片引用复制到新目录 _附件/ 并改写引用
  let content = fs.readFileSync(oldAbs, 'utf-8');
  const map = new Map<string, string>();
  content.replace(/!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (_w, _alt: string, ref: string) => {
    if (!/^(https?:|data:|mailto:)/i.test(ref) && !path.isAbsolute(ref)) {
      const clean = ref.replace(/^\.\//, '');
      const srcAbs = path.resolve(oldDir, clean);
      if ((srcAbs === rootAbs || srcAbs.startsWith(rootAbs + path.sep)) && fs.existsSync(srcAbs) && fs.statSync(srcAbs).isFile()) {
        const srcName = path.basename(srcAbs);
        const ext = path.extname(srcName);
        const base = srcName.slice(0, srcName.length - ext.length);
        fs.mkdirSync(destAtt, { recursive: true });
        let name = srcName;
        let dstAbs = path.join(destAtt, name);
        for (let i = 2; i < 50 && fs.existsSync(dstAbs) && !sameFileBytes(srcAbs, dstAbs); i++) {
          name = `${base}-${i}${ext}`;
          dstAbs = path.join(destAtt, name);
        }
        if (!fs.existsSync(dstAbs)) fs.copyFileSync(srcAbs, dstAbs);
        map.set(ref, `./${ATTACH_DIR}/${name}`);
      }
    }
    return '';
  });
  if (map.size) {
    content = content.replace(/!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (whole, alt: string, ref: string, title: string) => {
      const hit = map.get(ref);
      return hit ? `![${alt}](${hit}${title || ''})` : whole;
    });
  }
  fs.writeFileSync(newAbs, content, 'utf-8');
  try { fs.unlinkSync(oldAbs); } catch { /* 删除旧文件失败不影响新位置使用 */ }

  syncNoteMoved(oldRel, newRel);
  return get(id)!;
}

/**
 * 笔记在笔记库里换了路径（改名 / 移动文件夹）后，把所有指向它的工作项同步到新路径：
 * 更新 sourceNoteRel，并把「note 关联」的 entityRef 改成新路径（保留角色与标题）。返回受影响的工作项数。
 */
export function syncNoteMoved(oldRelRaw: string, newRelRaw: string): number {
  const oldRel = normalizeNoteRel(oldRelRaw);
  const newRel = normalizeNoteRel(newRelRaw);
  if (!oldRel || !newRel || oldRel === newRel) return 0;
  const ids = new Set<number>();
  for (const it of scanAll({ normalize: false })) {
    if (it.sourceNoteRel === oldRel) ids.add(it.id);
    if (it.links.some((l) => l.entityType === 'note' && l.entityRef === oldRel)) ids.add(it.id);
  }
  for (const wid of ids) {
    const detail = get(wid);
    if (!detail) continue;
    let title = '';
    let role: WorkItemRole = 'source';
    for (;;) {
      const l = detail.links.find((x) => x.entityType === 'note' && x.entityRef === oldRel);
      if (!l) break;
      if (l.title) title = l.title;
      if (l.role) role = l.role;
      try { unlink(wid, l.id); } catch { break; }
      const fresh = get(wid);
      if (!fresh) break;
      detail.links = fresh.links;
    }
    if (detail.sourceNoteRel === oldRel) {
      try { update(wid, { sourceNoteRel: newRel }); } catch { /* 单个失败不影响其它 */ }
    }
    if (title || role) {
      try {
        const cur = get(wid);
        if (cur && cur.links.some((l) => l.entityType === 'note' && l.entityRef === oldRel)) continue;
        link(wid, { entityType: 'note', entityRef: newRel, role, title: title || cleanTitle(path.basename(newRel).replace(/\.md$/i, '')) });
      } catch { /* 关联失败不影响索引指向 */ }
    }
  }
  return ids.size;
}

export interface FromSummaryInput {
  tool?: string;
  sessionId?: string;
  title?: string;
  summary?: string;
  firstUser?: string;
  projectDir?: string;
  /** 摘要正本在笔记库的相对路径（radar:summary-note-file）；有就一并关联为来源资料 */
  sourceNoteRel?: string;
  nextAction?: string;
}

/**
 * AI 会话摘要 → 工作项：
 * 用摘要正文和原始问题建一件工作项，关联「会话（radar:<tool>:<sessionId>）」和摘要正本笔记，
 * 按会话所在目录自动匹配已登记的工作区（匹配上后续点一下就能出计划 / 交智能体推进）。
 * 已经归入过的工作项直接返回，不重复创建。
 */
export function fromSummary(input: FromSummaryInput): WorkItemDetail {
  const tool = String(input?.tool || '').trim();
  const sid = String(input?.sessionId || '').trim();
  if (!tool || !sid) throw new Error('缺少会话信息');
  const sessionRef = `radar:${tool}:${sid}`;
  const noteRel = normalizeNoteRel(input?.sourceNoteRel);
  const existing = listByEntity('session', sessionRef)[0] || (noteRel ? listByEntity('note', noteRel)[0] : undefined);
  if (existing) return get(existing.id)!;

  const summary = String(input?.summary || '').trim();
  const firstUser = String(input?.firstUser || '').trim();
  const summaryLine = summary.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) || '';
  const title = (cleanTitle(input?.title) || cleanTitle(summaryLine) || 'AI 会话摘要').slice(0, 60);

  // 按会话所在目录匹配工作区（含子目录）；跨设备路径对不上时留空，不影响创建
  let workspaceId: number | null = null;
  const projectDir = String(input?.projectDir || '').trim();
  if (projectDir) {
    try {
      const norm = (p: string) => path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
      const pd = norm(projectDir);
      const ws = workspace.listWorkspaces().find((w) =>
        [...(w.localDirs || []), ...(w.dirs || [])].some((d) => {
          const nd = norm(d);
          return !!nd && (pd === nd || pd.startsWith(nd + path.sep));
        }));
      if (ws) workspaceId = Number(ws.id) || null;
    } catch { /* 工作区匹配失败不影响创建 */ }
  }

  // 有摘要正本笔记：只建索引并指向它，不复制摘要正文；没有正本时才退回把摘要写进目标兜底
  let sourceNoteRel = '';
  if (noteRel) {
    const root = getDefaultNoteRoot();
    if (root) {
      const abs = path.resolve(root, noteRel);
      if (abs.startsWith(path.resolve(root) + path.sep) && fs.existsSync(abs)) sourceNoteRel = noteRel;
    }
  }
  let goal = '';
  if (!sourceNoteRel) {
    const parts: string[] = [];
    if (firstUser) parts.push('## 原始问题', '', firstUser.slice(0, 2000), '');
    if (summary) parts.push('## 会话摘要', '', summary.slice(0, 12000), '');
    parts.push(`> 来源：AI 会话摘要（${tool} · ${sid}）`);
    goal = parts.join('\n').trim();
  }
  const item = create({
    title,
    goal,
    workspaceId,
    nextAction: String(input?.nextAction || '').trim() || '交给智能体调研并出计划',
    sourceNoteRel,
  });
  try {
    link(item.id, { entityType: 'session', entityRef: sessionRef, role: 'source', title: cleanTitle(input?.title) || title });
  } catch (e: any) {
    logger.warn('[WorkItems] 关联 AI 会话失败 #%s: %s', item.id, e?.message || e);
  }
  if (noteRel) {
    try {
      link(item.id, { entityType: 'note', entityRef: noteRel, role: 'source' });
    } catch (e: any) {
      logger.warn('[WorkItems] 关联摘要笔记失败 #%s: %s', item.id, e?.message || e);
    }
  }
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

/** 来源笔记正文（保留 Markdown 结构，去掉 frontmatter）给 AI 上下文用 */
function readNoteBody(rel: string, cap: number): string {
  const root = getDefaultNoteRoot();
  if (!root) return '';
  try {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(abs)) return '';
    return fs.readFileSync(abs, 'utf-8').replace(/^---[\s\S]*?---\s*/, '').trim().slice(0, cap);
  } catch {
    return '';
  }
}

/**
 * 交给智能体的上下文包：只带目标、约束和关联摘要，不塞整段聊天记录。
 * forPlan=true 时执行要求换成「只出计划、只读不改代码」的小口径（MengTide 出计划阶段用）。
 */
export function contextPack(itemId: number, opts: { forPlan?: boolean } = {}): { ok: boolean; text: string; refs: number; error?: string } {
  const item = get(itemId);
  if (!item) return { ok: false, text: '', refs: 0, error: '工作项不存在' };

  let refs = 0;
  const sourceBody = item.sourceNoteRel ? readNoteBody(item.sourceNoteRel, 6000) : '';
  const lines: string[] = [
    `# 工作项：${item.title}`,
    '',
    `目标：${item.goal || (item.sourceNoteRel ? '（见下方来源笔记）' : '（未填写）')}`,
    item.nextAction ? `下一步：${item.nextAction}` : '',
    item.projectName ? `项目：${item.projectName}` : '',
    item.owner ? `负责人：${item.owner}` : '',
    item.due ? `时间要求：${item.due}` : '',
    '',
  ];
  if (item.sourceNoteRel) {
    refs += 1;
    lines.push('## 来源笔记', `- 笔记路径（相对笔记库）：${item.sourceNoteRel}`, '');
    if (sourceBody) lines.push(sourceBody, '');
    else lines.push('（来源笔记不存在或为空）', '');
  }
  lines.push('## 相关单据与资料');

  for (const l of item.links.filter((x) => x.entityType === 'note' || x.entityType === 'file' || x.entityType === 'memory')) {
    // 来源笔记正文已完整带入，关联列表里不再重复
    if (l.entityType === 'note' && l.entityRef === item.sourceNoteRel) continue;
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

  if (opts.forPlan) {
    lines.push(
      '',
      '## 出计划要求',
      '- 本次只出执行计划：只读浏览工作区代码与仓库约定，不修改任何文件，也不执行会改动文件的命令。',
      '- 计划要基于真实代码现状：写清涉及的文件路径（相对仓库根目录）、关键位置、改动要点、执行顺序和验证方式。',
    );
  } else {
    lines.push(
      '',
      '## 执行要求',
      '- 先阅读工作区代码和仓库约定，再开始改动。',
      '- 只做实现目标所必需的最小改动；完成后说明改了什么、如何验证、还有哪些遗留。',
    );
  }

  return { ok: true, text: lines.filter((x) => x !== '').join('\n'), refs };
}

/** 出计划阶段的工作项上下文（执行要求为只读只出计划） */
export function planContext(itemId: number): { ok: boolean; text: string; error?: string } {
  const res = contextPack(itemId, { forPlan: true });
  return { ok: res.ok, text: res.text, error: res.error };
}

function normalizeRun(r: WorkItemRun, idx: number, itemId: number): WorkItemRun {
  return {
    id: idx + 1,
    workItemId: itemId,
    runId: r.runId,
    workspaceId: r.workspaceId ?? null,
    title: r.title || '',
    goal: '',
    contextText: '',
    status: r.status || 'starting',
    resultSummary: r.resultSummary || '',
    resultText: '',
    error: r.error || '',
    createdAt: r.createdAt || '',
    updatedAt: r.updatedAt || r.createdAt || '',
    endedAt: r.endedAt || '',
  };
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
  const item = get(Number(input.workItemId));
  if (!item) throw new Error('工作项不存在');
  const title = cleanTitle(input.title) || '开发任务';
  const now = nowLocal();
  let run = item.runs.find((r) => r.runId === runId);
  if (run) {
    run.title = title;
    run.workspaceId = input.workspaceId == null ? null : Number(input.workspaceId) || null;
    run.status = 'starting';
    run.updatedAt = now;
  } else {
    run = normalizeRun({
      id: 0, workItemId: item.id, runId, workspaceId: input.workspaceId == null ? null : Number(input.workspaceId) || null,
      title, goal: '', contextText: '', status: 'starting', resultSummary: '', resultText: '', error: '',
      createdAt: now, updatedAt: now, endedAt: '',
    }, 0, item.id);
    item.runs.unshift(run);
  }
  if (!item.links.some((l) => l.entityType === 'run' && l.entityRef === runId)) {
    item.links.push({
      id: item.links.length + 1,
      workItemId: item.id,
      entityType: 'run',
      entityRef: runId,
      role: 'execution',
      title,
      createdBy: 'user',
      createdAt: now,
    });
  }
  saveItem(item);
  return item.runs.find((r) => r.runId === runId)!;
}

export function linkExistingRun(itemId: number, runId: string): WorkItemDetail {
  return link(itemId, { entityType: 'run', entityRef: runId, role: 'execution' });
}

export interface WorkItemReviewNotice {
  workItemId: number;
  runId: string;
  title: string;
  projectName: string;
}

/**
 * 订阅审批通道事件：更新开发执行状态；收口时把结果与下一步写回工作项 md。
 * 只处理已经登记在工作项里的开发会话，不影响其他工具里的普通会话。
 * 执行成功且工作项转成「待验收」时返回验收提醒信息（调用方据此弹桌面通知 / 发飞书）。
 */
export function handleApproverEvent(e: any): WorkItemReviewNotice | null {
  try {
    const type = String(e?.type || '');
    if (type === 'session.started' || type === 'session.updated') {
      const runId = String(e?.session?.id || '');
      if (!runId) return null;
      const status = String(e?.session?.status || '');
      const item = findItemByRun(runId);
      if (!item) return null;
      const run = item.runs.find((r) => r.runId === runId);
      if (!run) return null;
      const nextStatus = status || 'running';
      if (run.status === nextStatus) return null;
      run.status = nextStatus;
      run.updatedAt = nowLocal();
      saveItem(item);
      return null;
    }
    if (type !== 'task-done') return null;
    const report: any = e?.report || {};
    const runId = String(report.sessionId || '').trim();
    if (!runId) return null;
    const item = findItemByRun(runId);
    if (!item) return null;
    const run = item.runs.find((r) => r.runId === runId);
    if (!run) return null;
    const ok = !!report.ok;
    const summary = oneLine(report.result || report.task || '');
    const error = String(report.error || '').trim();
    const now = nowLocal();
    run.status = ok ? 'done' : 'failed';
    run.resultSummary = summary;
    run.error = error;
    run.endedAt = now;
    run.updatedAt = now;
    let review: WorkItemReviewNotice | null = null;
    if (ok && (item.status === 'active' || item.status === 'planning')) {
      item.status = 'review';
      review = { workItemId: item.id, runId, title: item.title, projectName: item.projectName };
    }
    if (!String(item.nextAction || '').trim()) item.nextAction = ok ? '验收开发结果' : '处理开发失败';
    // 执行成功：下一步统一改为「验收开发结果」（覆盖出计划前写的旧下一步），验收通过时自动清掉
    if (ok && item.status === 'review') item.nextAction = '验收开发结果';
    saveItem(item);
    return review;
  } catch (err: any) {
    logger.warn('[WorkItems] 处理审批事件失败: %s', err?.message || err);
    return null;
  }
}

function findItemByRun(runId: string): WorkItemDetail | null {
  for (const item of scanAll({ normalize: false })) {
    if (item.runs.some((r) => r.runId === runId)) return item;
  }
  return null;
}

// ==================== 一次性迁移：旧 SQLite → 笔记库 md ====================

interface LegacyTables { work_items: boolean }

function legacyTables(): LegacyTables {
  let work_items = false;
  try {
    work_items = !!db.qOne("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_items'");
  } catch { /* 忽略 */ }
  return { work_items };
}

/** 迁移标记已落库后清理旧 SQLite 备份表（md 已是唯一正本） */
function dropLegacyWorkItemTables(): void {
  for (const t of ['work_items', 'work_item_links', 'work_item_runs']) {
    try { db.run(`DROP TABLE IF EXISTS ${t}`); } catch { /* 旧表不存在或已删 */ }
  }
}

function rowToLegacyItem(r: any): WorkItemDetail {
  return {
    id: Number(r.id) || 0,
    title: String(r.title || ''),
    goal: String(r.goal || ''),
    status: normalStatus(r.status),
    nextAction: String(r.next_action || ''),
    plan: '',
    workspaceId: r.workspace_id == null || r.workspace_id === '' ? null : Number(r.workspace_id) || null,
    projectName: String(r.project_name || ''),
    owner: String(r.owner || ''),
    due: String(r.due || ''),
    noteRel: '',
    sourceNoteRel: '',
    createdAt: fullStamp(String(r.created_at || '')) || String(r.created_at || '') || nowLocal(),
    updatedAt: fullStamp(String(r.updated_at || '')) || String(r.updated_at || '') || nowLocal(),
    links: [],
    runs: [],
  };
}

/**
 * 启动时调用一次（幂等）：把旧版 SQLite 里的工作项一次性导出为笔记库正本 md。
 * - 用 app_migrations 标记 `work_items_to_notes_v1`，成功后不再重复写；
 * - 没有任何旧表或没有笔记库时直接跳过；
 * - 旧表保留不删（作为升级前的本地备份），运行期不再读写。
 */
export function initWorkItemNotes(): { migrated: number; skipped?: string } {
  const root = getDefaultNoteRoot();
  if (!root) return { migrated: 0, skipped: '没有可用的笔记库' };
  try {
    const tables = legacyTables();
    if (!tables.work_items) return { migrated: 0, skipped: '没有旧工作项数据' };
    db.run(`CREATE TABLE IF NOT EXISTS app_migrations (id TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now','+8 hours')))`);
    const done = db.qOne("SELECT 1 AS ok FROM app_migrations WHERE id = 'work_items_to_notes_v1'");
    if (done) {
      dropLegacyWorkItemTables();
      return { migrated: 0, skipped: '已迁移过' };
    }

    const rows = db.q<any>('SELECT * FROM work_items ORDER BY id ASC');
    if (!rows.length) {
      db.run("INSERT OR REPLACE INTO app_migrations (id) VALUES ('work_items_to_notes_v1')");
      dropLegacyWorkItemTables();
      return { migrated: 0 };
    }
    const linksByItem = new Map<number, any[]>();
    try {
      for (const l of db.q<any>('SELECT * FROM work_item_links ORDER BY id ASC')) {
        const key = Number(l.work_item_id) || 0;
        if (!linksByItem.has(key)) linksByItem.set(key, []);
        linksByItem.get(key)!.push(l);
      }
    } catch { /* 旧表可能不存在 */ }
    const runsByItem = new Map<number, any[]>();
    try {
      for (const r of db.q<any>('SELECT * FROM work_item_runs ORDER BY id DESC')) {
        const key = Number(r.work_item_id) || 0;
        if (!runsByItem.has(key)) runsByItem.set(key, []);
        runsByItem.get(key)!.push(r);
      }
    } catch { /* 旧表可能不存在 */ }

    let migrated = 0;
    let failed = 0;
    for (const row of rows) {
      const item = rowToLegacyItem(row);
      if (!item.id) continue;
      item.links = (linksByItem.get(item.id) || []).map((l, i) => ({
        id: i + 1,
        workItemId: item.id,
        entityType: (WORK_ITEM_ENTITY_TYPES as readonly string[]).includes(String(l.entity_type)) ? l.entity_type : 'note',
        entityRef: String(l.entity_ref || ''),
        role: normalRole(l.role, (WORK_ITEM_ENTITY_TYPES as readonly string[]).includes(String(l.entity_type)) ? l.entity_type : 'note'),
        title: String(l.title || ''),
        createdBy: String(l.created_by || 'user'),
        createdAt: String(l.created_at || ''),
      })).filter((l) => l.entityRef);
      item.runs = (runsByItem.get(item.id) || []).map((r, i) => normalizeRun({
        id: i + 1,
        workItemId: item.id,
        runId: String(r.run_id || ''),
        workspaceId: r.workspace_id == null || r.workspace_id === '' ? null : Number(r.workspace_id) || null,
        title: String(r.title || ''),
        goal: '',
        contextText: '',
        status: String(r.status || ''),
        resultSummary: String(r.result_summary || ''),
        resultText: '',
        error: String(r.error || ''),
        createdAt: String(r.created_at || ''),
        updatedAt: String(r.updated_at || ''),
        endedAt: String(r.ended_at || ''),
      }, i, item.id)).filter((r) => r.runId);
      const out = writeWorkItemFile(item);
      if (out.ok) migrated++;
      else failed++;
    }
    if (failed) {
      logger.warn('[WorkItems] 旧工作项导出 md 部分失败：成功 %d，失败 %d（下次启动重试）', migrated, failed);
    } else {
      db.run("INSERT OR REPLACE INTO app_migrations (id) VALUES ('work_items_to_notes_v1')");
      dropLegacyWorkItemTables();
      logger.info('[WorkItems] 旧 SQLite 工作项已导出到笔记库正本 md：%d 条（旧表已清理）', migrated);
    }
    return { migrated };
  } catch (e: any) {
    logger.warn('[WorkItems] 旧工作项迁移失败: %s', e?.message || e);
    return { migrated: 0, skipped: e?.message || String(e) };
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
export function contextFor(itemId: number, opts: { forPlan?: boolean } = {}): { ok: boolean; text: string; counts: { links: number; runs: number; notes: number }; error?: string } {
  const result = contextPack(itemId, opts);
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
