/**
 * 原始需求（需求 → 工单 → 跟进 的上游实体）
 *
 * 一、权威划分（与《工作流与笔记库编辑设计方案 v9》一致）
 *   原始需求正文：笔记库文件为主，requirements.original_md 是快照
 *   分析后的需求：requirements.analyze_md（本表是唯一权威）
 *   需求状态 / 进度：由派生工单聚合，只读（要改就改工单）
 *   流水线阶段：pipeline_stage（跑到哪）+ pipeline_state（运行态：pending/running/paused/failed/done）
 *
 * 二、为什么需求要落库
 *   列表、筛选、状态、进度、派生工单聚合、事件时间轴都需要可查询的实体；
 *   笔记库文件只是原始素材（可能被改名/移动/删除），不能当需求身份。
 *
 * 三、需求 ↔ 工单走独立关联表 requirement_tickets
 *   工单表单保存时会重建 extra_json（tickets.ts splitRecord），把关联塞进 __wf 会被冲掉，
 *   所以关联关系必须独立存表。
 */
import { q, qOne, run, runInsertId } from './database';
import logger from './logger';

/** 需求业务状态（聚合结果，不允许人工直接改） */
export const REQ_STATUSES = ['新建', '已整理', '已分配', '处理中', '已完成', '已发布', '已关闭'];

/** 允许从渲染层直接更新的字段（camelCase → DB 列） */
const FIELD_MAP: Record<string, string> = {
  ticketId: 'ticket_id',
  title: 'title',
  project: 'project',
  noteProject: 'note_project',
  noteFile: 'note_file',
  customer: 'customer',
  source: 'source',
  requester: 'requester',
  originalMd: 'original_md',
  analyzeMd: 'analyze_md',
  status: 'status',
  progress: 'progress',
  pipelineStage: 'pipeline_stage',
  pipelineState: 'pipeline_state',
  nextAction: 'next_action',
  lastError: 'last_error',
  autoCreated: 'auto_created',
  batch: 'batch',
};

export interface RequirementInput {
  title?: string;
  project?: string;
  noteProject?: string;
  noteFile?: string;
  customer?: string;
  source?: string;
  requester?: string;
  originalMd?: string;
}

/** 本地日期串 yyyymmdd（批次号用；禁止 toISOString 产生 UTC 日期） */
function localYmd(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

/** 记一条需求事件（只追加） */
export function addEvent(requirementId: number, event: string, fromStatus = '', toStatus = '', note = ''): void {
  try {
    run(
      'INSERT INTO requirement_events (requirement_id, event, from_status, to_status, note) VALUES (?, ?, ?, ?, ?)',
      requirementId, event, fromStatus, toStatus, note
    );
  } catch (e: any) {
    logger.warn('[Requirements] 写事件失败: ' + (e && e.message));
  }
}

/** 单条工单 → 需求进度（人工填了就用人工值，否则按状态映射） */
export function ticketProgress(status: string, manual?: number | null): number {
  if (manual != null && !Number.isNaN(Number(manual))) return Math.max(0, Math.min(100, Number(manual)));
  const s = String(status || '').trim();
  if (s === '待处理') return 0;
  if (s === '处理中') return 40;
  if (s === '已完成') return 80;
  if (s === '已发布') return 100;
  if (s === '已关闭') return 100;
  return 20;   // 自定义流转态：起步分
}

/**
 * 需求状态聚合（确定性，可单测）：
 *   有关闭 → 已关闭；有处理中 → 处理中；全待处理 → 已分配；全完成 → 已完成；
 *   全发布 → 已发布；完成+发布混合 → 已发布；其余 → 处理中。
 * 没有工单时看有没有 analyze_md（已整理）否则新建。
 */
export function aggregateStatus(statuses: string[], hasAnalyze: boolean, closedByUser = false): string {
  if (closedByUser) return '已关闭';
  const st = (statuses || []).map(s => String(s || '').trim()).filter(Boolean);
  if (!st.length) return hasAnalyze ? '已整理' : '新建';
  if (st.some(s => s === '处理中')) return '处理中';
  if (st.every(s => s === '待处理')) return '已分配';
  if (st.every(s => s === '已关闭')) return '已关闭';
  if (st.includes('已关闭')) {
    const rest = st.filter(s => s !== '已关闭');
    return rest.every(s => s === '已完成' || s === '已发布') ? '已关闭' : '处理中';
  }
  if (st.every(s => s === '已完成')) return '已完成';
  if (st.every(s => s === '已发布')) return '已发布';
  return st.includes('已发布') ? '已发布' : '处理中';
}

/** 由派生工单重算需求状态与进度（工单状态一变就调） */
export function recompute(id: number): any {
  const row = qOne<any>('SELECT * FROM requirements WHERE id = ?', id);
  if (!row) return null;
  const rows = q<any>(
    `SELECT t."状态" AS status, rt.progress AS progress
       FROM requirement_tickets rt LEFT JOIN tickets t ON t.id = rt.ticket_id
      WHERE rt.requirement_id = ?`,
    id
  );
  const hasAnalyze = !!String(row.analyze_md || '').trim();
  const status = aggregateStatus(rows.map((r: any) => r.status || ''), hasAnalyze, !!row.closed_at);
  const progress = rows.length
    ? Math.round(rows.reduce((sum: number, r: any) => sum + ticketProgress(r.status, r.progress), 0) / rows.length)
    : (hasAnalyze ? 10 : 0);
  if (status !== row.status || progress !== Number(row.progress || 0)) {
    run(
      `UPDATE requirements SET status = ?, progress = ?, updated_at = datetime('now', '+8 hours') WHERE id = ?`,
      status, progress, id
    );
    if (status !== row.status) addEvent(id, 'status', row.status || '', status, '由派生工单聚合');
  }
  return getRequirement(id);
}

/** 登记原始需求（新需求默认：新建 + 流水线 registered/pending） */
export function createRequirement(input: RequirementInput): any {
  const title = String(input?.title || '').trim();
  if (!title) throw new Error('需求标题不能为空');
  const id = runInsertId(
    `INSERT INTO requirements (title, project, note_project, note_file, customer, source, requester, original_md, status, pipeline_stage, pipeline_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, '新建', 'registered', 'pending')`,
    title,
    String(input?.project || ''),
    String(input?.noteProject || ''),
    String(input?.noteFile || ''),
    String(input?.customer || ''),
    String(input?.source || ''),
    String(input?.requester || ''),
    String(input?.originalMd || '')
  );
  // 批次号只是人看的标签（关联关系不靠它），id 出来后补写
  const batch = `REQ-${localYmd()}-${id}`;
  run(`UPDATE requirements SET batch = ? WHERE id = ?`, batch, id);
  addEvent(id, 'create', '', '新建', '登记原始需求');
  return getRequirement(id);
}

/** 需求列表（带派生工单数；默认全部，可按状态过滤） */
export function listRequirements(opts: { status?: string; includeClosed?: boolean } = {}): any[] {
  const where: string[] = [];
  const params: any[] = [];
  if (opts.status) { where.push('r.status = ?'); params.push(opts.status); }
  if (opts.includeClosed === false) { where.push("r.status <> '已关闭'"); }
  const sql = `
    SELECT r.*, COUNT(rt.id) AS ticket_count
      FROM requirements r
      LEFT JOIN requirement_tickets rt ON rt.requirement_id = r.id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     GROUP BY r.id
     ORDER BY r.id DESC`;
  const rows = q<any>(sql, ...params);
  return rows.map((r: any) => ({ ...r, ticket_count: Number(r.ticket_count || 0) }));
}

/** 需求详情：本体 + 事件时间轴 + 派生工单 */
export function getRequirement(id: number): any {
  const row = qOne<any>('SELECT * FROM requirements WHERE id = ?', id);
  if (!row) return null;
  const events = q<any>('SELECT * FROM requirement_events WHERE requirement_id = ? ORDER BY id ASC', id);
  const tickets = q<any>(
    `SELECT rt.id AS link_id, rt.ticket_id, rt.item, rt.snippet, rt.images_json, rt.progress AS manual_progress,
            t."标题" AS title, t."状态" AS status, t."处理人" AS handler, t."项目" AS project, t."类型" AS type
       FROM requirement_tickets rt LEFT JOIN tickets t ON t.id = rt.ticket_id
      WHERE rt.requirement_id = ?
      ORDER BY rt.id ASC`,
    id
  );
  return { ...row, events, tickets, ticket_count: tickets.length };
}

/** 更新需求（白名单字段；状态仍由 recompute 聚合，这里只留流水线/文本用） */
export function updateRequirement(id: number, patch: Record<string, any>): any {
  const sets: string[] = [];
  const params: any[] = [];
  for (const [k, v] of Object.entries(patch || {})) {
    const col = FIELD_MAP[k];
    if (!col) continue;
    sets.push(`${col} = ?`);
    params.push(v == null ? '' : v);
  }
  if (!sets.length) return getRequirement(id);
  sets.push(`updated_at = datetime('now', '+8 hours')`);
  params.push(id);
  run(`UPDATE requirements SET ${sets.join(', ')} WHERE id = ?`, ...params);
  return getRequirement(id);
}

/** 删除需求（关联表、事件一并清；工单本身不删） */
export function removeRequirement(id: number): void {
  run('DELETE FROM requirement_tickets WHERE requirement_id = ?', id);
  run('DELETE FROM requirement_events WHERE requirement_id = ?', id);
  run('DELETE FROM requirements WHERE id = ?', id);
}
