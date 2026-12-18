/**
 * 工单存储（tickets.ts）
 *
 * 2026-12-18 存储定位反转：**笔记库 md 是工单/待办内容的数据正本**（见 ticket-notes.ts），
 * 本模块负责「正本读写 + SQLite 索引 + 钩子链」：
 *   - create/update/remove：统一写入口。有笔记库时先写正本 md，再写 tickets 索引表；
 *     没有笔记库时优雅降级为纯 SQLite 存储；
 *   - tickets 表是**可重建的本机索引**（中文列名 + extra_json 自定义字段）：页面/工具/统计照常查它，
 *     启动或文件变更时由 importFromNotes 从 md 正本回填；
 *   - 人工直接改 md（字段、状态、内容、备注）→ 指纹变化 → 回填索引并触发 onSave 钩子链
 *     （状态变了照常开关流转节点，节点时间取 md 的 modified / 文件 mtime）；
 *   - 流转节点（ticket_flow_nodes）、处理记录（ticket_logs）、待办关联（ticket_todos）仍在 SQLite。
 *
 * 待办并入为 类型='待办' 的工单（状态 待处理/已完成 即 pending/done）。
 * 枚举/字段定义存 ticket_settings 单行（schema_json）。
 *
 * 时间口径（2026-12-18 修）：全部用东八区时间串（ticket-notes.nowLocal），与 SQLite 的
 * datetime('now','+8 hours') 一致。旧实现 Date.now()+8h 后再用本地 getter，在东八区机器上会多 8 小时。
 *
 * 钩子链挂在 onSave 上（承诺时间提醒 → 流水日志/待办联动 → 流转节点账），
 * main.ts 启动时按 link → tracker → flow 顺序注册。
 */
import * as fs from 'fs';
import * as path from 'path';
import { q, qOne, run } from './database';
import logger from './logger';
import * as noteStore from './ticket-notes';

/** 核心字段（其余键进 extra_json / frontmatter extra） */
export const CORE_FIELDS = ['标题', '类型', '来源', '项目', '新建人', '处理人', '内容', '备注', '状态', '承诺时间', '处理时间', '完结时间'];

/** 终态关键字兜底：状态名含这些词即视为终态（与渲染层 TERMINAL_KEYWORDS 同口径） */
const TERMINAL_KEYWORDS = ['已关闭', '已完结', '已完成', '已解决', '已取消', '已终止', '已作废', '已失效', '已废弃', '已退单', '已拒绝', '已放弃'];

/** 默认枚举（新装库 bootstrap；老库由迁移从旧 schema_json 携带） */
const DEFAULT_SCHEMA = {
  fields: [
    { name: '标题', type: 'string' }, { name: '类型', type: 'string' }, { name: '来源', type: 'string' },
    { name: '新建人', type: 'string' }, { name: '处理人', type: 'string' }, { name: '内容', type: 'text' },
    { name: '备注', type: 'text' }, { name: '状态', type: 'string' }, { name: '承诺时间', type: 'datetime' },
    { name: '处理时间', type: 'datetime' }, { name: '完结时间', type: 'datetime' },
  ],
  statusOptions: ['待处理', '处理中', '已完成', '已关闭'],
  terminalStatuses: ['已完成', '已关闭'],
  typeOptions: ['待办', '需求', '问题', '咨询', '跟进'],
  sourceOptions: ['微信', '电话', '官网', '邮件', '会议', '其他'],
};

/** 东八区时间串（与库内 datetime('now','+8 hours') 同口径；见 ticket-notes.formatLocal） */
export function nowLocal(withSeconds = true): string {
  return noteStore.nowLocal(withSeconds);
}

/** 状态是否终态：枚举命中或关键字命中 */
function isTerminalStatus(status: string, terminals: string[]): boolean {
  const st = String(status || '').trim();
  if (!st) return false;
  return terminals.includes(st) || TERMINAL_KEYWORDS.some(k => st.includes(k));
}

/** 承诺时间统一成联动层认的 "YYYY-MM-DD HH:MM"（纯日期补当天 18:00） */
function normalizePromiseTime(v: any): string {
  const s = String(v || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + ' 18:00';
  return s.slice(0, 16);
}

// ========== 枚举/字段定义（ticket_settings 单行） ==========

/** 取枚举定义（不存在则 bootstrap 默认值） */
export function getSettings(): any {
  try {
    const row = qOne<{ schema_json: string }>('SELECT schema_json FROM ticket_settings WHERE id = 1');
    if (row && row.schema_json) {
      try { return JSON.parse(row.schema_json); } catch {}
    }
    saveSettings(DEFAULT_SCHEMA);
    return DEFAULT_SCHEMA;
  } catch (e: any) {
    logger.warn('[Tickets] 读工单设置失败: ' + (e && e.message));
    return DEFAULT_SCHEMA;
  }
}

/** 保存枚举/字段定义（事项页「工单设置」写入） */
export function saveSettings(schema: any): void {
  const json = typeof schema === 'string' ? schema : JSON.stringify(schema || DEFAULT_SCHEMA);
  run(`INSERT INTO ticket_settings (id, schema_json, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET schema_json = excluded.schema_json, updated_at = excluded.updated_at`, json, nowLocal());
}

function terminalsOf(settings?: any): string[] {
  const s = settings || getSettings();
  return Array.isArray(s.terminalStatuses) ? s.terminalStatuses : ['已完成', '已关闭'];
}

// ========== 读写路径（列 ↔ 中文键对象） ==========

/** 行 → 消费方熟悉的中文键对象（extra_json 合并，extra_json 键本身剥掉） */
function rowToRecord(r: any): any {
  const rec: any = { ...r };
  try {
    const extra = JSON.parse(r.extra_json || '{}');
    for (const [k, v] of Object.entries(extra || {})) rec[k] = v;
  } catch {}
  delete rec.extra_json;
  rec._created_at = r.created_at;
  return rec;
}

/** 从记录/表单取出一条工单的完整核心列（缺省兜底为空串） */
function coreColsOf(src: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of CORE_FIELDS) out[f] = src && src[f] != null ? String(src[f]) : '';
  return out;
}

/** 状态流转时间戳盖章（口径同旧渲染层 save：非终态流转态盖处理时间，终态盖完结时间） */
function stampTimestamps(cols: Record<string, string>, terminals: string[], prev?: any): void {
  const st = String(cols['状态'] || '').trim();
  const terminal = isTerminalStatus(st, terminals);
  const had = (k: string) => (prev && prev[k] ? true : !!cols[k]);
  if (!terminal && st && st !== '待处理' && !had('处理时间')) cols['处理时间'] = nowLocal();
  if (terminal) { if (!had('完结时间')) cols['完结时间'] = nowLocal(); }
  else if (prev && prev['完结时间']) cols['完结时间'] = '';   // 离开终态 → 清空完结时间
}

// ========== 钩子链（承诺时间提醒 → 流水 → 节点账） ==========

export interface TicketSaveMeta {
  /** app = 页面/AI/飞书等经本模块写入；import = 从笔记库正本 md 回填索引 */
  source: 'app' | 'import';
  /** 事件时刻（import 时为 md 的 modified / 文件 mtime，东八区串） */
  at?: string;
}
type TicketHook = (kind: 'insert' | 'update' | 'delete', recordId: number | null, data: any, prev?: any, meta?: TicketSaveMeta) => void;
const saveHooks: TicketHook[] = [];

/** main.ts 启动时按顺序注册（link → tracker → flow）；注册即触发设置 bootstrap */
export function onSave(fn: TicketHook): void {
  saveHooks.push(fn);
}

function fireHooks(kind: 'insert' | 'update' | 'delete', recordId: number | null, data: any, prev?: any, meta?: TicketSaveMeta): void {
  for (const h of saveHooks) {
    try { h(kind, recordId, data, prev, meta); } catch (e: any) { logger.warn('[Tickets] 钩子处理失败（不影响落库）: ' + (e && e.message)); }
  }
}

// ========== 索引写入辅助 ==========

/** 下一个工单号：sqlite AUTOINCREMENT 序列与已有最大 id 取大 + 1（删除过的号不复用，流转节点账不错位） */
function nextTicketId(): number {
  let seq = 0;
  try {
    const r = qOne<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'tickets'");
    if (r && r.seq != null) seq = Number(r.seq) || 0;
  } catch {}
  const m = qOne<{ m: number }>('SELECT COALESCE(MAX(id), 0) AS m FROM tickets');
  return Math.max(seq, Number(m && m.m) || 0) + 1;
}

function insertIndexRow(rec: any): void {
  run(`INSERT INTO tickets (id, "标题", "类型", "来源", "项目", "新建人", "处理人", "内容", "备注", "状态", "承诺时间", "处理时间", "完结时间", extra_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    Number(rec.id), rec['标题'] || '', rec['类型'] || '', rec['来源'] || '', rec['项目'] || '', rec['新建人'] || '',
    rec['处理人'] || '', rec['内容'] || '', rec['备注'] || '', rec['状态'] || '待处理', rec['承诺时间'] || '',
    rec['处理时间'] || '', rec['完结时间'] || '', JSON.stringify(noteStore.extrasOf(rec)),
    rec.created_at || nowLocal(), rec.updated_at || rec.created_at || nowLocal());
}

function updateIndexRow(id: number, rec: any): void {
  run(`UPDATE tickets SET "标题" = ?, "类型" = ?, "来源" = ?, "项目" = ?, "新建人" = ?, "处理人" = ?, "内容" = ?, "备注" = ?,
        "状态" = ?, "承诺时间" = ?, "处理时间" = ?, "完结时间" = ?, extra_json = ?, created_at = ?, updated_at = ? WHERE id = ?`,
    rec['标题'] || '', rec['类型'] || '', rec['来源'] || '', rec['项目'] || '', rec['新建人'] || '', rec['处理人'] || '',
    rec['内容'] || '', rec['备注'] || '', rec['状态'] || '待处理', rec['承诺时间'] || '', rec['处理时间'] || '',
    rec['完结时间'] || '', JSON.stringify(noteStore.extrasOf(rec)),
    rec.created_at || '', rec.updated_at || '', id);
}

/** 记录对象 → 给 md 正本/钩子的完整形状（id + 核心列 + 自定义字段 + 时间戳） */
function composeRecord(id: number, cols: Record<string, string>, extras: Record<string, any>, createdAt: string, updatedAt: string): any {
  const rec: any = { id, ...cols, ...extras, created_at: createdAt, updated_at: updatedAt };
  return rec;
}

// ========== CRUD（统一写入口：md 正本优先 → SQLite 索引） ==========

/**
 * 工单列表（合并 extra 后返回）。opts.type 过滤类型（'待办' 供今天页/侧栏用），
 * opts.openOnly=true 时不含已关闭/终态。默认按创建时间倒序（事项页时间线口径）。
 */
export function list(opts: { type?: string; openOnly?: boolean; limit?: number } = {}): any[] {
  const terminals = terminalsOf();
  const limit = Math.max(1, Math.min(500, opts.limit || 500));
  const rows = q<any>(`SELECT * FROM tickets ORDER BY created_at DESC, id DESC LIMIT ?`, limit);
  let out = rows.map(rowToRecord);
  if (opts.type) out = out.filter(t => String(t['类型'] || '') === opts.type);
  if (opts.openOnly) out = out.filter(t => !isTerminalStatus(String(t['状态'] || ''), terminals));
  return out;
}

export function get(id: number): any | null {
  const r = qOne<any>('SELECT * FROM tickets WHERE id = ?', id);
  return r ? rowToRecord(r) : null;
}

/** 新建工单。返回新 id。 */
export function create(form: any, opts: { source?: 'app' | 'import' } = {}): number {
  const terminals = terminalsOf();
  const cols = coreColsOf({});
  for (const f of CORE_FIELDS) {
    if (form && form[f] !== undefined && form[f] !== null) cols[f] = String(form[f]);
  }
  if (!cols['状态']) cols['状态'] = '待处理';
  if (cols['承诺时间']) cols['承诺时间'] = normalizePromiseTime(cols['承诺时间']);
  stampTimestamps(cols, terminals);
  const extra = noteStore.extrasOf(form);
  const now = nowLocal();
  const id = nextTicketId();
  const rec = composeRecord(id, cols, extra, now, now);

  // 正本优先：有笔记库先写 md（失败只告警，不丢用户数据——索引照落，后续编辑/启动补写）
  if (noteStore.notesRoot()) {
    const out = noteStore.writeTicketFile(rec);
    if (!out.ok) logger.warn('[Tickets] 写工单正本失败 #%s: %s', id, out.error || '');
  }
  insertIndexRow(rec);
  const merged = get(id) || rec;
  logger.info('[Tickets] create #%s「%s」', id, cols['标题'] || '');
  fireHooks('insert', id, merged, undefined, { source: opts.source || 'app', at: now });
  return id;
}

/** 更新工单（form 可为完整字段对象或增量 patch，未给出的字段保留原值）。返回是否落库。 */
export function update(id: number, form: any, opts: { source?: 'app' | 'import' } = {}): boolean {
  const prev = get(id);
  if (!prev) return false;
  const terminals = terminalsOf();
  const cols = coreColsOf(prev);
  for (const f of CORE_FIELDS) {
    if (form && form[f] !== undefined && form[f] !== null) cols[f] = String(form[f]);
  }
  if (cols['承诺时间']) cols['承诺时间'] = normalizePromiseTime(cols['承诺时间']);
  stampTimestamps(cols, terminals, prev);
  const extra = noteStore.extrasOf(form, noteStore.extrasOf(prev));
  const now = nowLocal();
  const createdAt = String(prev.created_at || prev._created_at || now);
  const rec = composeRecord(id, cols, extra, createdAt, now);

  if (noteStore.notesRoot()) {
    const out = noteStore.writeTicketFile(rec);
    if (!out.ok) logger.warn('[Tickets] 写工单正本失败 #%s: %s', id, out.error || '');
  }
  updateIndexRow(id, rec);
  const merged = get(id) || rec;
  logger.info('[Tickets] update #%s fields=%j', id, Object.keys(form || {}));
  fireHooks('update', id, merged, prev, { source: opts.source || 'app', at: now });
  return true;
}

/** 删除工单（删正本 md + 索引行 + 关联待办，别留悬空行；流转节点/处理记录保留作审计）。 */
export function remove(id: number, opts: { source?: 'app' | 'import' } = {}): boolean {
  const prev = get(id);
  if (!prev) return false;
  if (noteStore.notesRoot()) noteStore.deleteTicketFile(id);
  run('DELETE FROM tickets WHERE id = ?', id);
  try { run('DELETE FROM ticket_todos WHERE record_id = ? OR todo_id = ?', id, id); } catch (e: any) { logger.warn('[Tickets] 清理关联失败: ' + (e && e.message)); }
  logger.info('[Tickets] remove #%s「%s」', id, prev['标题'] || '');
  fireHooks('delete', id, prev, undefined, { source: opts.source || 'app', at: nowLocal() });
  return true;
}

/** 把索引里某条工单重新写回正本 md（迁移等直接改索引的路径用） */
export function syncNoteFromIndex(id: number): boolean {
  const t = get(id);
  if (!t) return false;
  if (!noteStore.notesRoot()) return false;
  return noteStore.writeTicketFile(t).ok;
}

/** 状态是否终态（供 IPC 层/AI 工具判定，枚举从 ticket_settings 来） */
export function isClosed(status: string): boolean {
  return isTerminalStatus(status, terminalsOf());
}

// ========== 笔记库正本 → SQLite 索引（回填管道） ==========

export interface TicketImportResult {
  ok: boolean;
  scanned: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped?: string;
  error?: string;
}

/**
 * 扫描笔记库 工单/*.md 正本 → 回填本机 SQLite 索引。
 *
 * - 指纹一致（sync_mark == 文件 sha1）：App 自己写的 / 已回填过 → 跳过；
 * - 人工修改：字段/内容/备注/状态/自定义字段以文件为准写回索引，并触发钩子链
 *   （mtime 晚于 frontmatter modified 时以 mtime 作为本次更新时间）；
 * - 时间戳：created/modified 为完整时间串时直接采用（回填不把旧工单的时间改成今天）；
 *   旧版镜像文件只有日期 → 保留索引里已有的完整时间戳，并把文件升级成新版正本格式；
 * - 新文件（人工/其他设备新建）：没有工单号时分配新号并写回 frontmatter；正文原样保留。
 * - 文件删除不做自动清理（用户手动删文件不会误删索引），删除走 remove()。
 */
export function importFromNotes(reason = '扫描'): TicketImportResult {
  const res: TicketImportResult = { ok: true, scanned: 0, inserted: 0, updated: 0, unchanged: 0 };
  const root = noteStore.notesRoot();
  if (!root) return { ...res, skipped: '没有可用的笔记库' };
  const files = noteStore.listTicketFiles(root);
  for (const f of files) {
    try {
      const raw = fs.readFileSync(f.abs, 'utf-8');
      const norm = raw.replace(/^﻿/, '').replace(/\r\n/g, '\n');
      const parsed = noteStore.parseTicketMarkdown(norm);
      if (!parsed) continue;
      res.scanned++;
      const hash = noteStore.ticketFileHash(norm);
      let id = Number(parsed.fields['工单号'] || '') || 0;
      if (!id) {
        const mm = f.fileName.match(/^(\d+)-/);
        if (mm) id = Number(mm[1]);
      }
      const existing = id ? get(id) : null;

      // 指纹没变 = 自上次写入/回填后文件没动过
      if (existing) {
        const row = noteStore.noteFileRow(id);
        if (row.sync_mark === hash) {
          if (row.rel_path !== f.rel) noteStore.recordTicketFile(id, f.rel, hash);
          res.unchanged++;
          continue;
        }
      }

      let mtime = nowLocal();
      try { mtime = noteStore.formatLocal(fs.statSync(f.abs).mtimeMs, true); } catch {}

      // 核心列：索引已有值为底，文件里出现的字段覆盖；内容/备注来自正文小节
      const cols: Record<string, string> = {};
      for (const k of CORE_FIELDS) {
        if (k === '内容' || k === '备注') continue;
        cols[k] = existing ? String(existing[k] == null ? '' : existing[k]) : '';
        if (parsed.fields[k] !== undefined) cols[k] = parsed.fields[k];
      }
      cols['内容'] = parsed.content;
      cols['备注'] = parsed.remark;
      if (!cols['状态']) cols['状态'] = '待处理';
      if (cols['承诺时间']) cols['承诺时间'] = normalizePromiseTime(cols['承诺时间']);

      const prevExtras = existing ? noteStore.extrasOf(existing) : {};
      const extras = parsed.hasExtra ? parsed.extras : prevExtras;
      const extrasJson = JSON.stringify(extras);
      const prevExtrasJson = JSON.stringify(prevExtras);

      // 时间戳：完整时间串直接采用；旧格式只有日期 → 沿用索引已有值，不把历史时间冲成今天
      const createdFull = noteStore.fullStamp(parsed.created);
      const modifiedFull = noteStore.fullStamp(parsed.modified);
      const prevCreated = existing ? String(existing.created_at || existing._created_at || '') : '';
      const prevUpdated = existing ? String(existing.updated_at || existing._created_at || '') : '';
      const createdAt = createdFull || prevCreated || mtime;
      let updatedAt: string;
      if (existing) {
        if (modifiedFull) {
          // 人工改了正文却没改 frontmatter 的 modified：以文件 mtime 为准
          updatedAt = noteStore.parseLocal(mtime) > noteStore.parseLocal(modifiedFull) + 1000 ? mtime : modifiedFull;
        } else {
          updatedAt = prevUpdated || mtime;
        }
      } else {
        updatedAt = modifiedFull || mtime;
      }

      const fieldsSame = existing
        ? CORE_FIELDS.every((k) => String(existing[k] == null ? '' : existing[k]) === String(cols[k] == null ? '' : cols[k]))
          && extrasJson === prevExtrasJson
        : false;

      if (existing && fieldsSame) {
        // 字段没变：只补映射；旧版镜像文件升级成新版正本格式（保留原时间戳）
        noteStore.recordTicketFile(id, f.rel, hash);
        if (!parsed.isCurrentFormat) {
          const rec = composeRecord(id, cols, extras, createdAt, updatedAt);
          noteStore.writeTicketFile(rec);
        }
        res.unchanged++;
        continue;
      }

      if (existing) {
        const rec = composeRecord(id, cols, extras, createdAt, updatedAt);
        updateIndexRow(id, rec);
        const merged = get(id) || rec;
        logger.info('[Tickets] 正本变更回填 #%s「%s」（%s）', id, cols['标题'] || '', reason);
        noteStore.recordTicketFile(id, f.rel, hash);
        if (!parsed.isCurrentFormat) noteStore.writeTicketFile(merged);
        fireHooks('update', id, merged, existing, { source: 'import', at: updatedAt });
        res.updated++;
        continue;
      }

      // 新文件：人工/其他设备新建的工单
      if (!id) id = nextTicketId();
      const rec = composeRecord(id, cols, extras, createdAt, updatedAt);
      insertIndexRow(rec);
      const merged = get(id) || rec;
      logger.info('[Tickets] 正本新工单入库 #%s「%s」（%s）', id, cols['标题'] || '', reason);
      if (!parsed.fields['工单号'] || !parsed.isCurrentFormat) {
        const out = noteStore.writeTicketFile(merged);
        // 补了工单号后文件名变成 `<号>-标题.md`，原来的无号文件要清掉，否则下次扫描会被当成新工单重复入库
        if (out.ok && path.basename(f.abs) !== noteStore.ticketFileName(merged)) {
          try { fs.unlinkSync(f.abs); } catch {}
        }
      } else {
        noteStore.recordTicketFile(id, f.rel, hash);
      }
      fireHooks('insert', id, merged, undefined, { source: 'import', at: createdAt });
      res.inserted++;
    } catch (e: any) {
      logger.warn('[Tickets] 导入正本文件失败 %s: %s', f.fileName, e && e.message);
    }
  }
  if (res.inserted || res.updated) {
    logger.info('[Tickets] 笔记库正本回填（%s）：扫描 %d，新增 %d，更新 %d，未变 %d', reason, res.scanned, res.inserted, res.updated, res.unchanged);
  }
  return res;
}

/**
 * 一次性迁移（md 正本化切换）：索引里有、笔记库还没落过文件的工单（旧数据 / 没配笔记库时建的），
 * 以索引现有内容（含原始 created_at/updated_at）写出正本文件。
 * 已有映射但文件被删掉的（用户手动删了 md）不重建——删了就是删了。
 */
export function exportMissingTicketNotes(): { written: number } {
  if (!noteStore.notesRoot()) return { written: 0 };
  let written = 0;
  try {
    const rows = q<any>('SELECT id FROM tickets ORDER BY id ASC');
    for (const r of rows) {
      const id = Number(r.id);
      if (!id) continue;
      if (noteStore.noteFileRow(id).rel_path) continue;
      const t = get(id);
      if (!t) continue;
      const out = noteStore.writeTicketFile(t);
      if (out.ok) written++;
    }
    if (written) logger.info('[Tickets] 已将 %d 条未落盘的工单写出正本 md', written);
  } catch (e: any) {
    logger.warn('[Tickets] 存量工单导出正本失败: ' + (e && e.message));
  }
  return { written };
}

/**
 * 工单正本初始化（启动时调用一次，幂等）：
 *   1. importFromNotes：把笔记库里的正本 md 回填/同步进索引（并升级旧格式镜像文件）；
 *   2. exportMissingTicketNotes：索引里从没落过盘的工单补写正本；
 *   3. startTicketWatch：监听 工单/ 目录，人工编辑或跨设备同步进来 → 防抖回填。
 */
export function initTicketNotes(): { imported: TicketImportResult; exported: number } {
  const imported = importFromNotes('启动');
  const exported = exportMissingTicketNotes().written;
  try {
    noteStore.startTicketWatch(() => { void importFromNotes('文件变更'); });
  } catch (e: any) { logger.warn('[Tickets] 工单目录监听启动失败: ' + (e && e.message)); }
  return { imported, exported };
}
