/**
 * 工单笔记库存储（ticket-notes）—— 工单内容正本
 *
 * 口径（2026-12-18 定稿）：工单/待办的**内容数据源在笔记库 md 文件**，流转节点（ticket_flow_nodes /
 * ticket_logs / ticket_todos）在 SQLite：
 *   - 正本文件：<默认笔记库>/qihang-work/工单/<工单号>-<标题>.md
 *     内容是 frontmatter（核心字段 + extra JSON + created/modified 完整时间戳）+ 正文（## 内容 / ## 备注）；
 *     图片在 qihang-work/工单/_附件/，md 里用相对引用 `_附件/xxx.jpg`，Obsidian 直接能显示。
 *   - SQLite 的 tickets 表退化为**可重建的本机索引**（读/查/钩子链仍走它），ticket_note_files 记
 *     文件相对路径与内容指纹（sync_mark = 文件内容 sha1），用来区分「App 自己写的」与「人工/别处改的」。
 *   - 人工编辑：直接改 md（字段、状态、内容、备注都行）→ 文件 watcher / 启动扫描发现指纹变化 →
 *     回填索引并触发钩子链（状态变了照常开关流转节点）。
 *   - 写入路径唯一：页面 / AI / 飞书 / 移动端都经 tickets.create/update/remove → 先写 md 再写索引。
 *   - 没有配置笔记库时优雅降级：退回纯 SQLite 存储（行为同旧版）。
 *
 * 注意：旧版这里是「DB 为准、笔记库只是镜像」的同步器；2026-12-18 起方向反转，md 是正本。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as db from './database';
import { TICKETS_DIR, getDefaultNoteRoot } from '../radar/note-layout';
import logger from './logger';

/** 笔记库里的专属文件夹（qihang-work/工单 + 附件子目录）与旧版顶层目录 */
const TICKET_SUBDIR = TICKETS_DIR;
const LEGACY_TICKET_SUBDIR = '工单';
const ATTACH_SUBDIR = '_附件';
/** 旧版工单图片目录（工单图片最初落在用户目录，现已改为笔记库；保留读兼容 + 一次性迁移） */
const LEGACY_ASSET_DIR = path.join(os.homedir(), '.qihang-ai-desktop', 'ticket-assets');

/** 核心字段（与 tickets 表列同名；其余键统一进 frontmatter extra JSON） */
export const TICKET_FIELD_NAMES = ['标题', '类型', '来源', '项目', '新建人', '处理人', '内容', '备注', '状态', '承诺时间', '处理时间', '完结时间'];
/** 写进 frontmatter 的核心字段（内容/备注进正文小节，其余键都是记录元数据不落 frontmatter） */
const FM_FIELDS = ['标题', '类型', '来源', '项目', '新建人', '处理人', '状态', '承诺时间', '处理时间', '完结时间'];
/** 对象里不属于「工单字段」的元数据键（写 extra 时排除） */
const META_KEYS = new Set(['id', 'created_at', 'updated_at', '_created_at', 'extra_json', 'created', 'modified', 'app', 'type', 'tags']);

// ==================== 时间工具（东八区口径，与库内 datetime('now','+8 hours') 一致） ====================

function pad2(n: number): string { return String(n).padStart(2, '0'); }

/**
 * epoch 毫秒 → 「YYYY-MM-DD HH:mm:ss」（东八区）。
 * 用 UTC getter + 固定 +8h 换算：不依赖本机时区，也不像旧代码那样「Date.now()+8h 后再用本地 getter」
 * （本机在东八区时会把时间多加 8 小时）。
 */
export function formatLocal(ts: number, withSeconds = true): string {
  const d = new Date((Number(ts) || Date.now()) + 8 * 3600 * 1000);
  const base = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  return withSeconds ? `${base}:${pad2(d.getUTCSeconds())}` : base;
}

/** 当前东八区时间串（YYYY-MM-DD HH:mm:ss） */
export function nowLocal(withSeconds = true): string {
  return formatLocal(Date.now(), withSeconds);
}

/** 「YYYY-MM-DD HH:mm[:ss]」东八区时间串 → epoch 毫秒；解析失败返回 0 */
export function parseLocal(s: string): number {
  const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0) - 8, Number(m[5] || 0), Number(m[6] || 0));
}

/** 归一成完整的「YYYY-MM-DD HH:mm:ss」（纯日期/缺秒返回空串：视为旧格式，不覆盖已有时间戳） */
export function fullStamp(s: string): string {
  const v = String(s || '').trim().replace(/\s+/g, ' ');
  const m = v.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return '';
  return `${m[1]} ${m[2]}:${m[3]}:${m[4] || '00'}`;
}

// ==================== 基础路径 ====================

/** 最新标题变化后旧文件名要能清掉：文件名带工单号前缀，按前缀扫 */
function ticketFilePattern(id: number): RegExp {
  return new RegExp(`^${id}-.*\\.md$`);
}

/** 默认笔记库根目录（单笔记库：config.notesDir；没有笔记库返回 null：退回纯 SQLite 存储） */
export function notesRoot(): string | null {
  try {
    const dir = getDefaultNoteRoot();
    if (dir) return dir;
  } catch (e: any) {
    logger.warn('[TicketNotes] 取笔记库失败: ' + (e && e.message));
  }
  return null;
}

function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function ticketDir(root: string): string {
  return ensureDir(path.join(root, TICKET_SUBDIR));
}
function attachDir(root: string): string {
  return ensureDir(path.join(root, TICKET_SUBDIR, ATTACH_SUBDIR));
}

/** 文件名安全的标题（去掉 Windows 非法字符，限长） */
function safeTitle(s: string): string {
  const t = String(s || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
  return (t || '未命名').slice(0, 40);
}

/** 工单 md 文件名（工单号前缀，标题变了也能按前缀找到旧文件） */
export function ticketFileName(t: any): string {
  return `${t.id}-${safeTitle(t['标题'])}.md`;
}

// ==================== 图片 ====================

/** 图片上传：落笔记库 工单/_附件/，返回 md 里的相对引用 */
export function uploadImage(dataUrl: string): { ok: boolean; error?: string; relPath?: string; dataUrl?: string } {
  const root = notesRoot();
  if (!root) return { ok: false, error: '还没有笔记库项目：先到「笔记库」添加一个项目，工单的图片和正文会落到那里' };
  const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(String(dataUrl || ''));
  if (!m) return { ok: false, error: '图片格式不对' };
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return { ok: false, error: '图片内容为空' };
  if (buf.length > 10 * 1024 * 1024) return { ok: false, error: '图片超过 10MB' };
  const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as any)[m[1]];
  if (!ext) return { ok: false, error: '只支持 png / jpg / webp / gif' };
  try {
    const name = `${formatLocal(Date.now(), true).replace(/[-: ]/g, '').slice(0, 13)}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}.${ext}`;
    fs.writeFileSync(path.join(attachDir(root), name), buf);
    return { ok: true, relPath: `${ATTACH_SUBDIR}/${name}`, dataUrl: String(dataUrl) };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/**
 * 读工单内容里引用的图片 → dataURL（渲染层无 Node，只能主进程读）。
 * 新引用是 `_附件/xxx.jpg`（笔记库内），兼容旧的 `assets/...`（用户目录）。
 */
export function readAssets(content: string): Record<string, string> {
  const assets: Record<string, string> = {};
  const text = String(content || '');
  if (!text) return assets;
  const root = notesRoot();
  const re = /(?:^|[\s("'])((?:_附件\/|assets\/)[\w\-./]+\.(?:png|jpe?g|webp|gif))/gi;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const rel = m[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    let abs = '';
    if (rel.startsWith('_附件/')) {
      if (!root) continue;
      const base = path.resolve(root, TICKET_SUBDIR);
      abs = path.resolve(base, rel);
      if (abs !== base && !abs.startsWith(base + path.sep)) continue;
    } else {
      const base = path.resolve(LEGACY_ASSET_DIR);
      abs = path.resolve(base, rel.replace(/^assets\//, ''));
      if (!abs.startsWith(base + path.sep)) continue;
    }
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      const ext = path.extname(abs).toLowerCase();
      const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' } as any)[ext];
      if (!mime) continue;
      assets[rel] = `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
    } catch {}
  }
  return assets;
}

// ==================== md 序列化 / 解析 ====================

function oneLine(v: any): string {
  return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim();
}

/** 取自定义字段（record 里不属于核心字段/元数据的键） */
export function extrasOf(record: any, base: Record<string, any> = {}): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(record || {})) {
    if (META_KEYS.has(k) || TICKET_FIELD_NAMES.includes(k)) continue;
    if (v === undefined) continue;
    out[k] = v === null ? '' : v;
  }
  return out;
}

/** 组装工单正本 md（frontmatter 含完整时间戳，正文含 内容/备注 小节） */
export function buildTicketMarkdown(t: any): string {
  const fm: string[] = ['---', 'app: qihang-work', 'type: ticket', 'tags: [工单]'];
  const put = (k: string, v: any) => fm.push(`${k}: ${oneLine(v)}`);
  put('工单号', t.id);
  for (const k of FM_FIELDS) put(k, t[k]);
  put('created', fullStamp(t.created_at) || oneLine(t.created_at) || nowLocal());
  put('modified', fullStamp(t.updated_at) || oneLine(t.updated_at) || nowLocal());
  const extras = extrasOf(t);
  if (Object.keys(extras).length) fm.push(`extra: ${JSON.stringify(extras)}`);
  fm.push('---', '');

  const body: string[] = [];
  body.push('> 本文件是工单正本：工单内容以本文件为准，工作台读取并索引这里的内容；流转节点/处理记录在本机 SQLite。', '');
  body.push(`# ${String(t['标题'] || '(无标题)')}`, '');
  body.push('## 内容', '', String(t['内容'] || '').trim(), '');
  const remark = String(t['备注'] || '').trim();
  if (remark) body.push('## 备注', '', remark, '');
  return fm.join('\n') + body.join('\n');
}

export interface ParsedTicketNote {
  /** frontmatter 里的中文核心字段（仅含出现的键；缺省 = 旧文件没写该字段） */
  fields: Record<string, string>;
  /** 自定义字段（extra JSON）；hasExtra=false 表示旧文件没有 extra，应保留索引里已有值 */
  extras: Record<string, any>;
  hasExtra: boolean;
  content: string;
  remark: string;
  created: string;
  modified: string;
  /** 是否新版正本格式（app: qihang-work + type: ticket） */
  isCurrentFormat: boolean;
}

/** 正本小节标记：只有这两个标题才是格式结构，工单内容里用户自己写的 ## 标题不算 */
const SECTION_MARKERS = ['## 内容', '## 备注'];

function mdSection(body: string, name: string): string | null {
  const lines = body.split('\n');
  const marker = `## ${name}`;
  const start = lines.findIndex((l) => l.trim() === marker);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (SECTION_MARKERS.includes(t)) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n').trim();
}

/** 解析工单正本 md；没有 frontmatter 返回 null */
export function parseTicketMarkdown(raw: string): ParsedTicketNote | null {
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
  if (!('工单号' in fm) && !('标题' in fm) && !('tags' in fm) && !('type' in fm)) return null;

  let bodyStart = end + 4;
  while (s[bodyStart] === '\n') bodyStart++;
  const body = s.slice(bodyStart);

  const fields: Record<string, string> = {};
  for (const k of FM_FIELDS) if (k in fm) fields[k] = fm[k];
  if ('工单号' in fm) fields['工单号'] = fm['工单号'];

  let extras: Record<string, any> = {};
  let hasExtra = false;
  if ('extra' in fm) {
    hasExtra = true;
    try {
      const parsed = JSON.parse(fm['extra'] || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) extras = parsed;
    } catch { /* extra 损坏按无自定义字段处理 */ }
  }

  // 旧版镜像空内容写的是「（空）」占位
  let content = mdSection(body, '内容');
  if (content === null || content === '（空）') content = '';
  const remark = mdSection(body, '备注') ?? '';

  return {
    fields,
    extras,
    hasExtra,
    content,
    remark,
    created: fm['created'] || '',
    modified: fm['modified'] || '',
    isCurrentFormat: fm['app'] === 'qihang-work' && fm['type'] === 'ticket',
  };
}

/** 文件内容指纹（归一化行尾后 sha1）：区分 App 自写与人工修改，也作 note_sync_mark */
export function ticketFileHash(raw: string): string {
  return crypto.createHash('sha1').update(String(raw || '').replace(/^﻿/, '').replace(/\r\n/g, '\n'), 'utf-8').digest('hex').slice(0, 16);
}

// ==================== 文件 ↔ 索引映射表（ticket_note_files） ====================

function upsertNoteFile(ticketId: number, relPath: string, hash: string, stateJson?: string): void {
  try {
    if (stateJson === undefined) {
      db.run(
        `INSERT INTO ticket_note_files (ticket_id, rel_path, sync_mark, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET rel_path = excluded.rel_path, sync_mark = excluded.sync_mark, updated_at = excluded.updated_at`,
        ticketId, relPath, hash, nowLocal()
      );
    } else {
      db.run(
        `INSERT INTO ticket_note_files (ticket_id, rel_path, sync_mark, state_json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET rel_path = excluded.rel_path, sync_mark = excluded.sync_mark, state_json = excluded.state_json, updated_at = excluded.updated_at`,
        ticketId, relPath, hash, stateJson, nowLocal()
      );
    }
  } catch (e: any) {
    logger.warn('[TicketNotes] 记录文件路径失败 #%s: %s', ticketId, e && e.message);
  }
}

/** 读某工单对应的正本文件记录（rel_path 相对笔记库根；sync_mark 为上次写入/导入时的内容 sha1） */
export function noteFileRow(ticketId: number): { rel_path: string; sync_mark: string; state_json: string } {
  try {
    const r = db.qOne<any>('SELECT rel_path, sync_mark, state_json FROM ticket_note_files WHERE ticket_id = ?', ticketId);
    return {
      rel_path: String((r && r.rel_path) || ''),
      sync_mark: String((r && r.sync_mark) || ''),
      state_json: String((r && r.state_json) || ''),
    };
  } catch { return { rel_path: '', sync_mark: '', state_json: '' }; }
}

/** 读某工单对应的笔记库文件相对路径（没有返回空串） */
export function noteFileOf(ticketId: number): string {
  return noteFileRow(ticketId).rel_path;
}

/** 记录/更新映射（导入管道用：文件指纹、相对路径与上次字段快照） */
export function recordTicketFile(ticketId: number, relPath: string, hash: string, stateJson?: string): void {
  upsertNoteFile(ticketId, relPath, hash, stateJson);
}

// ==================== 正本文件读写 ====================

/**
 * 把一条工单写入笔记库正本 md（内容未变不写盘，避免刷 mtime 污染「最近更新」/ git 假 modified）。
 * 标题变了旧文件名按工单号前缀清理；映射表记相对路径 + 内容指纹。
 */
export function writeTicketFile(t: any, stateJson?: string): { ok: boolean; relPath?: string; hash?: string; changed?: boolean; error?: string } {
  const root = notesRoot();
  if (!root) return { ok: false, error: '没有可用的笔记库' };
  let dir: string;
  try { dir = ticketDir(root); } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
  const id = Number(t.id);
  const abs = path.join(dir, ticketFileName(t));
  const content = buildTicketMarkdown(t);
  const hash = ticketFileHash(content);
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f !== path.basename(abs) && ticketFilePattern(id).test(f)) {
        try { fs.unlinkSync(path.join(dir, f)); } catch {}
      }
    }
  } catch {}
  try {
    let same = false;
    try { same = fs.readFileSync(abs, 'utf-8').replace(/\r\n/g, '\n') === content; } catch {}
    if (!same) fs.writeFileSync(abs, content, 'utf-8');
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    upsertNoteFile(id, rel, hash, stateJson);
    return { ok: true, relPath: rel, hash, changed: !same };
  } catch (e: any) {
    logger.warn('[TicketNotes] 写工单正本失败 #%s: %s', id, e && e.message);
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 删除某工单的正本文件（含旧标题残留文件）与映射 */
export function deleteTicketFile(id: number): boolean {
  const root = notesRoot();
  if (root) {
    try {
      const dir = path.join(root, TICKET_SUBDIR);
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          if (ticketFilePattern(id).test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
        }
      }
    } catch (e: any) { logger.warn('[TicketNotes] 删除工单正本失败 #%s: %s', id, e && e.message); }
  }
  try { db.run('DELETE FROM ticket_note_files WHERE ticket_id = ?', id); } catch {}
  return true;
}

export interface TicketFileRef { abs: string; rel: string; fileName: string }

/** 列出笔记库工单目录里的全部 md 文件（不递归子目录） */
export function listTicketFiles(root: string): TicketFileRef[] {
  const out: TicketFileRef[] = [];
  const dir = path.join(root, TICKET_SUBDIR);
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

// ==================== 旧版迁移 ====================

/**
 * 一次性迁移（幂等）：把旧位置 <笔记库根>/工单/（md + _附件/ 整目录）搬进 qihang-work/工单/。
 * 目标已有同名不覆盖；搬完旧目录为空则删除；rel_path 带 旧工单/ 前缀的记录同步改写。
 */
export function migrateToWorkDir(): { moved: number } {
  const root = notesRoot();
  if (!root) return { moved: 0 };
  const oldDir = path.join(root, LEGACY_TICKET_SUBDIR);
  if (!fs.existsSync(oldDir)) return { moved: 0 };
  const newDir = ticketDir(root);
  let moved = 0;
  try {
    for (const name of fs.readdirSync(oldDir)) {
      const from = path.join(oldDir, name);
      const to = path.join(newDir, name);
      if (fs.existsSync(to)) continue;
      try { fs.renameSync(from, to); moved++; }
      catch (e: any) { logger.warn('[TicketNotes] 迁移 工单/%s 失败: %s', name, e && e.message); }
    }
    try {
      if (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length === 0) fs.rmdirSync(oldDir);
    } catch {}
    if (moved) {
      try {
        db.run(`UPDATE ticket_note_files SET rel_path = '${TICKET_SUBDIR}/' || rel_path WHERE rel_path LIKE '${LEGACY_TICKET_SUBDIR}/%'`);
      } catch {}
      logger.info('[TicketNotes] 工单文件已迁入 %s：%d 个文件', TICKET_SUBDIR, moved);
    }
  } catch (e: any) {
    logger.warn('[TicketNotes] 工单目录迁移失败: ' + (e && e.message));
  }
  return { moved };
}

/**
 * 一次性迁移：把旧版落在用户目录的 assets/xxx 图片搬进笔记库 工单/_附件/，
 * 并把工单内容里的引用改成 _附件/xxx（幂等：只处理含 assets/ 的工单）。
 * 改完内容直接同步回正本 md（懒加载 tickets 避免循环依赖）。
 */
export function migrateLegacyAssets(): { moved: number } {
  const root = notesRoot();
  if (!root) return { moved: 0 };
  let moved = 0;
  try {
    // 直接扫笔记库工单正本（内容只以 md 为准，不读 SQLite tickets 表）
    for (const f of listTicketFiles(root)) {
      let raw = '';
      try { raw = fs.readFileSync(f.abs, 'utf-8'); } catch { continue; }
      const parsed = parseTicketMarkdown(raw);
      if (!parsed) continue;
      const original = parsed.content;
      if (!original.includes('assets/')) continue;
      let id = Number(parsed.fields['工单号'] || '') || 0;
      if (!id) {
        const mm = f.fileName.match(/^(\d+)-/);
        if (mm) id = Number(mm[1]);
      }
      if (!id) continue;
      let content = original;
      const re = /assets\/[\w\-./]+\.(?:png|jpe?g|webp|gif)/gi;
      let m: RegExpExecArray | null;
      const replaced = new Set<string>();
      while ((m = re.exec(content)) !== null) {
        const rel = m[0];
        if (replaced.has(rel)) continue;
        replaced.add(rel);
        const srcAbs = path.join(LEGACY_ASSET_DIR, rel.replace(/^assets\//, ''));
        try {
          if (!fs.existsSync(srcAbs)) continue;
          const base = path.basename(srcAbs);
          const destAbs = path.join(attachDir(root), base);
          if (!fs.existsSync(destAbs)) fs.copyFileSync(srcAbs, destAbs);
          content = content.split(rel).join(`${ATTACH_SUBDIR}/${base}`);
          moved++;
        } catch {}
      }
      if (content === original) continue;
      const cols: Record<string, string> = {};
      for (const k of TICKET_FIELD_NAMES) cols[k] = '';
      for (const k of FM_FIELDS) if (parsed.fields[k] !== undefined) cols[k] = parsed.fields[k];
      cols['标题'] = parsed.fields['标题'] || '';
      cols['内容'] = content;
      cols['备注'] = parsed.remark;
      const created = fullStamp(parsed.created) || nowLocal();
      const modified = fullStamp(parsed.modified) || created;
      const rec: any = { id, ...cols, ...(parsed.hasExtra ? parsed.extras : {}), created_at: created, updated_at: modified };
      writeTicketFile(rec);
    }
    if (moved) logger.info('[TicketNotes] 已把 %d 张旧图片迁入笔记库 工单/_附件/', moved);
  } catch (e: any) {
    logger.warn('[TicketNotes] 旧图片迁移失败: ' + (e && e.message));
  }
  return { moved };
}

// ==================== fs.watch ====================

let watcher: fs.FSWatcher | null = null;
let watchedDir: string | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
const WATCH_DEBOUNCE_MS = 3_000;

/**
 * 监听工单目录：人工编辑 / 其他设备同步进来的 md 变更后防抖回调（由 tickets.importFromNotes 处理）。
 * 幂等；watcher 挂掉只记日志，正确性由启动扫描兜底。
 */
export function startTicketWatch(onChange: () => void): void {
  const root = notesRoot();
  if (!root) return;
  const dir = path.join(root, TICKET_SUBDIR);
  if (!fs.existsSync(dir)) return;
  if (watcher && watchedDir === dir) return;
  stopTicketWatch();
  try {
    watchedDir = dir;
    watcher = fs.watch(dir, (_event, filename) => {
      if (filename && !String(filename).toLowerCase().endsWith('.md')) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => { debounceTimer = null; try { onChange(); } catch (e: any) { logger.warn('[TicketNotes] 变更处理失败: %s', e?.message || e); } }, WATCH_DEBOUNCE_MS);
    });
    watcher.on('error', (e: any) => {
      logger.warn('[TicketNotes] fs.watch 失效，后续靠启动扫描兜底: %s', e?.message || e);
      stopTicketWatch();
    });
    logger.info('[TicketNotes] 工单目录 watcher 已就绪: %s', dir);
  } catch (e: any) {
    logger.warn('[TicketNotes] fs.watch 建立失败: %s', e?.message || e);
    watcher = null;
    watchedDir = null;
  }
}

export function stopTicketWatch(): void {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (watcher) { try { watcher.close(); } catch { /* 已关闭 */ } }
  watcher = null;
  watchedDir = null;
}
