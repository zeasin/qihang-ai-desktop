/**
 * 工单追踪（ticket-tracker）
 *
 * 两件事，都挂在 tickets.onSave 钩子上，因此**所有写入路径都留痕**——
 * 事项页新建、AI 工具建单、飞书指令建单，一个不落：
 *
 *   1. 处理记录（ticket_logs）：新建工单 / 状态变化 / 关键字段流转，逐条流水。
 *
 *   2. 工单 ↔ 待办联动（ticket_todos）：一张工单可拆出多条待办。
 *      待办本身是 tickets 表里 类型='待办' 的工单（2026-11-21「所有事项都放进工单」），
 *      状态用 待处理/已完成 表达 pending/done。工单进入终态 → 关联待办自动收尾；
 *      工单退回流转态 → 待办自动复活。
 *
 * 刻意不做反向联动（待办勾掉 → 自动关工单）：双向同步容易打架，
 * 与 ticket-link.ts 里「不做反向流转」的既有原则一致。
 */
import * as db from './database';
import * as tickets from './tickets';
import logger from './logger';

/** 终态关键字（与前端 useTickets 的 TERMINAL_KEYWORDS 对齐） */
const TERMINAL_KEYWORDS = ['已关闭', '已完结', '已完成', '已解决', '已取消', '已终止', '已作废', '已失效', '已废弃', '已退单', '已拒绝', '已放弃'];

/** 记流水时要盯的字段（其余字段变化不记，避免刷屏） */
const TRACKED_FIELDS: Array<{ field: string; label: string }> = [
  { field: '状态', label: '状态' },
  { field: '标题', label: '标题' },
  { field: '处理人', label: '处理人' },
  { field: '承诺时间', label: '承诺时间' },
  { field: '备注', label: '备注' },
  { field: '类型', label: '类型' },
  { field: '来源', label: '来源' },
  { field: '项目', label: '项目' },
];

/** 状态是否终态（与前端 isClosed 同口径） */
function isTerminalStatus(v: any): boolean {
  const s = String(v || '').trim();
  if (!s) return false;
  return TERMINAL_KEYWORDS.some(k => s.includes(k));
}

/** 写一条处理记录（at 给出时用指定时刻——正本回填取 md 的 modified / 文件 mtime，不用当前时间） */
function addLog(recordId: number | null, action: string, opts?: { field?: string; from?: string; to?: string; note?: string; at?: string }): void {
  if (recordId == null) return;
  try {
    if (opts && opts.at) {
      db.run(
        'INSERT INTO ticket_logs (record_id, action, field, from_value, to_value, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        recordId, action, opts.field || '', opts.from || '', opts.to || '', opts.note || '', opts.at
      );
    } else {
      db.run(
        'INSERT INTO ticket_logs (record_id, action, field, from_value, to_value, note) VALUES (?, ?, ?, ?, ?, ?)',
        recordId, action, (opts && opts.field) || '', (opts && opts.from) || '', (opts && opts.to) || '', (opts && opts.note) || ''
      );
    }
  } catch (e) { logger.warn('[TicketTracker] 写处理记录失败: ' + (e && e.message)); }
}

/** 读某工单的处理记录（最新在前） */
export function listLogs(recordId: number): any[] {
  try {
    return db.q(
      'SELECT id, action, field, from_value, to_value, note, created_at FROM ticket_logs WHERE record_id = ? ORDER BY id DESC LIMIT 200',
      recordId
    );
  } catch (e) {
    logger.warn('[TicketTracker] 读处理记录失败: ' + (e && e.message));
    return [];
  }
}

/** 手工补一条处理记录（表单里「添加处理记录」） */
export function addManualLog(recordId: number, note: string): boolean {
  const text = String(note || '').trim();
  if (!text) return false;
  addLog(recordId, 'note', { note: text });
  return true;
}

// ==================== 工单 ↔ 待办（已下线：2026-12 起待办只来自笔记库 md 复选框） ====================
// 旧接口保留为空实现，避免旧引用报错；工单处理记录（ticket_logs）照常记录。

export function listLinkedTodos(_recordId: number): any[] {
  return [];
}

export function linkedCounts(): Record<string, number> {
  return {};
}

export function linkTodo(_recordId: number, _todoId: number): boolean {
  return false;
}

export function unlinkTodo(_recordId: number, _todoId: number): boolean {
  return false;
}

export function createTodoForTicket(_recordId: number, _data: { title: string; priority?: string; scheduled_start?: string }): any {
  return null;
}

export function toggleLinkedTodo(_todoId: number, _done: boolean): boolean {
  return false;
}

// ==================== 记录钩子 ====================

/**
 * 记录保存回调：新建 / 状态变化 / 关键字段流转，全部落 ticket_logs。
 */
function onRecordSave(kind: 'insert' | 'update' | 'delete', recordId: number | null, data: any, prev?: any, meta?: tickets.TicketSaveMeta): void {
  if (recordId == null) return;
  const at = meta && meta.source === 'import' ? meta.at : undefined;

  if (kind === 'insert') {
    addLog(recordId, 'create', { to: String((data && data['标题']) || ''), note: '新建工单', at: at || String((data && data['created_at']) || '') });
    return;
  }
  if (kind === 'delete') {
    addLog(recordId, 'delete', { from: String((prev && prev['标题']) || ''), note: '删除工单', at });
    return;
  }
  // update：比对新旧，记录变化
  const before = prev || {};
  const after = data || {};
  for (const f of TRACKED_FIELDS) {
    const from = String(before[f.field] == null ? '' : before[f.field]);
    const to = String(after[f.field] == null ? '' : after[f.field]);
    if (from === to) continue;
    if (f.field === '状态') {
      addLog(recordId, 'status', { field: f.label, from, to, note: '状态变化', at });
    } else {
      addLog(recordId, 'update', { field: f.label, from, to, note: f.label + '变更', at });
    }
  }
}

let registered = false;
/** 启动时注册（幂等） */
export function registerTicketTracker(): void {
  if (registered) return;
  registered = true;
  tickets.onSave(onRecordSave);
  logger.info('[TicketTracker] 已注册：处理记录流水');
}
