/**
 * 托管会话持久化（智能体运行窗口的历史回看 / 重启恢复）。
 *
 * SessionManager 的会话与转录只在内存里，应用重启即丢；这里把会话状态与转录快照写进
 * SQLite（agent_run_sessions / agent_run_entries）：
 *   - 会话状态随 session.started / session.updated 实时 upsert；
 *   - 转录由 approver 节流快照（轮内约 1.5s 一次，回合结束立即落盘），整表替换该会话的条目；
 *   - 重启后 recoverInterruptedRuns 把上次没跑完的 running/starting 会话收口为失败；
 *   - listStoredSessions / getStoredSession / getStoredTranscript 供运行窗口与项目页回看。
 * 持久化失败只记日志不抛出：落库是增强，不能影响任务执行。
 */
import * as db from '../services/database';
import logger from '../services/logger';
import type { AgentSession, TranscriptEntry } from './types';

export interface StoredSession extends AgentSession {
  /** 存储在 DB 的历史会话不能在当前进程里继续追问（内存里没有对应 adapter 会话） */
  resumable: boolean;
  /** 进入终态的时间（毫秒） */
  endedAt?: number;
}

const TERMINAL = new Set(['idle', 'failed', 'aborted']);

export function upsertSession(s: AgentSession): void {
  try {
    const now = new Date().toISOString();
    const terminal = TERMINAL.has(String(s.status || ''));
    db.run(
      `INSERT INTO agent_run_sessions
         (id, agent, cwd, title, status, created_at, updated_at, ended_at, external_id, model, last_error, permission_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent = excluded.agent,
         cwd = excluded.cwd,
         title = excluded.title,
         status = excluded.status,
         updated_at = excluded.updated_at,
         ended_at = excluded.ended_at,
         external_id = excluded.external_id,
         model = excluded.model,
         last_error = excluded.last_error,
         permission_mode = excluded.permission_mode`,
      String(s.id),
      String(s.agent || ''),
      String(s.cwd || ''),
      String(s.title || ''),
      String(s.status || ''),
      String(s.createdAt || now),
      now,
      terminal ? Date.now() : 0,
      String(s.externalId || ''),
      String(s.model || ''),
      String(s.lastError || ''),
      String(s.permissionMode || ''),
    );
  } catch (e: any) {
    logger.warn('[RunStore] 保存会话失败: %s', e?.message || e);
  }
}

/** 整表替换某会话的转录快照（一次事务写入，避免逐条提交拖慢主进程） */
export function saveTranscript(sessionId: string, entries: TranscriptEntry[]): void {
  if (!sessionId) return;
  try {
    db.transaction(() => {
      db.run('DELETE FROM agent_run_entries WHERE session_id = ?', sessionId);
      (entries || []).forEach((e, i) => {
        db.run(
          `INSERT INTO agent_run_entries (session_id, seq, entry_key, ts, kind, text, tool_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          sessionId,
          i,
          String(e.id || ''),
          String(e.ts || ''),
          String(e.kind || 'text'),
          String(e.text || ''),
          e.tool ? JSON.stringify(e.tool) : '',
        );
      });
    });
  } catch (e: any) {
    logger.warn('[RunStore] 保存转录失败: %s', e?.message || e);
  }
}

/** 应用启动时调用一次：上次进程退出时还在 starting/running 的会话不可能复活，收口为失败 */
export function recoverInterruptedRuns(): void {
  try {
    db.run(
      `UPDATE agent_run_sessions
          SET status = 'failed',
              last_error = CASE WHEN IFNULL(last_error, '') = '' THEN '应用重启，任务已中断' ELSE last_error END,
              ended_at = ?
        WHERE status IN ('starting', 'running')`,
      Date.now(),
    );
  } catch (e: any) {
    logger.warn('[RunStore] 恢复中断会话失败: %s', e?.message || e);
  }
}

function rowToSession(r: any): StoredSession {
  const endedAt = Number(r.ended_at) || 0;
  return {
    id: String(r.id),
    agent: (r.agent || 'claude') as AgentSession['agent'],
    cwd: String(r.cwd || ''),
    title: String(r.title || '项目派发任务'),
    status: (r.status || 'idle') as AgentSession['status'],
    createdAt: String(r.created_at || ''),
    externalId: r.external_id ? String(r.external_id) : undefined,
    model: r.model ? String(r.model) : undefined,
    permissionMode: r.permission_mode ? String(r.permission_mode) : undefined,
    lastError: r.last_error ? String(r.last_error) : undefined,
    resumable: false,
    endedAt: endedAt || undefined,
  };
}

export function listStoredSessions(limit = 60): StoredSession[] {
  try {
    const rows = db.q<any>(
      'SELECT * FROM agent_run_sessions ORDER BY created_at DESC LIMIT ?',
      Math.max(1, Math.min(300, Number(limit) || 60)),
    );
    return rows.map(rowToSession);
  } catch (e: any) {
    logger.warn('[RunStore] 读取会话列表失败: %s', e?.message || e);
    return [];
  }
}

export function getStoredSession(sessionId: string): StoredSession | null {
  try {
    const row = db.qOne<any>('SELECT * FROM agent_run_sessions WHERE id = ?', String(sessionId || ''));
    return row ? rowToSession(row) : null;
  } catch (e: any) {
    logger.warn('[RunStore] 读取会话失败: %s', e?.message || e);
    return null;
  }
}

export function getStoredTranscript(sessionId: string): TranscriptEntry[] {
  try {
    const rows = db.q<any>(
      'SELECT * FROM agent_run_entries WHERE session_id = ? ORDER BY seq ASC',
      String(sessionId || ''),
    );
    return rows.map((r) => {
      let tool: TranscriptEntry['tool'];
      if (r.tool_json) {
        try { tool = JSON.parse(String(r.tool_json)); } catch { /* 忽略坏数据 */ }
      }
      return {
        ts: String(r.ts || ''),
        kind: String(r.kind || 'text') as TranscriptEntry['kind'],
        text: String(r.text || ''),
        id: r.entry_key ? String(r.entry_key) : undefined,
        tool,
      };
    });
  } catch (e: any) {
    logger.warn('[RunStore] 读取转录失败: %s', e?.message || e);
    return [];
  }
}
