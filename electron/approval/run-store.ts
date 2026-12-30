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

/** 毫秒时间戳 → 与库里 datetime('now','+8 hours') 同格式的东八区墙上时间 */
function dbLocalTime(ms: number): string {
  const d = new Date(ms + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** 写入统一对话表 prj_sessions（标题 / 工作区 / 智能体）；失败不影响运行态落库。updatedAt 为空表示实时活动，按当前时间刷新 */
function mirrorSessionToChat(s: AgentSession, updatedAt?: string): void {
  try {
    (db.chat as any).upsertManagedSession({
      id: String(s.id || ''),
      title: String(s.title || ''),
      cwd: String(s.cwd || ''),
      agent: String(s.agent || 'claude'),
      ...(updatedAt ? { updatedAt } : {}),
    });
  } catch (e: any) {
    logger.warn('[RunStore] 镜像会话到统一对话表失败: %s', e?.message || e);
  }
}

/**
 * 托管转录条目 → 统一对话消息（prj_messages 的 user / assistant 分组）：
 *   - 「任务：」「追问：」「出计划：」系统条目是用户发言，算 user；
 *   - 其后的 text / thinking 归入同一轮 assistant 回复（text 拼正文，thinking 拼思考）；
 *   - tool 调用不进正文（工具详情仍在 agent_run_entries，开发对话面板照常显示）。
 */
export function transcriptToChatMessages(entries: TranscriptEntry[]): Array<{ role: 'user' | 'assistant'; content: string; thinking?: string; images?: any[] }> {
  const out: Array<{ role: 'user' | 'assistant'; content: string; thinking?: string; images?: any[] }> = [];
  let textParts: string[] = [];
  let thinkingParts: string[] = [];
  const flush = (): void => {
    const content = textParts.join('\n\n').trim();
    const thinking = thinkingParts.join('\n\n').trim();
    if (content) out.push({ role: 'assistant', content, ...(thinking ? { thinking } : {}) });
    textParts = [];
    thinkingParts = [];
  };
  for (const e of entries || []) {
    if (e.kind === 'system') {
      const m = /^(任务|追问|出计划)：(.*)$/s.exec(String(e.text || ''));
      if (m) {
        flush();
        out.push({ role: 'user', content: m[2].trim(), ...(Array.isArray(e.images) && e.images.length ? { images: e.images } : {}) });
      }
      continue;
    }
    if (e.kind === 'text') {
      const t = String(e.text || '').trim();
      if (t) textParts.push(t);
    } else if (e.kind === 'thinking') {
      const t = String(e.text || '').trim();
      if (t) thinkingParts.push(t);
    }
  }
  flush();
  return out;
}

function mirrorTranscriptToChat(sessionId: string, entries: TranscriptEntry[], updatedAt?: string): void {
  try {
    (db.chat as any).replaceManagedMessages(String(sessionId || ''), transcriptToChatMessages(entries), updatedAt);
  } catch (e: any) {
    logger.warn('[RunStore] 镜像转录到统一对话消息失败: %s', e?.message || e);
  }
}

export function upsertSession(s: AgentSession): void {
  mirrorSessionToChat(s);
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
  mirrorTranscriptToChat(sessionId, entries);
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

/**
 * 启动回填（幂等）：把 agent_run_sessions / agent_run_entries 里的历史受管会话
 * 全部镜像进统一对话表 prj_sessions / prj_messages（这样左侧「AI 对话」只读 prj_* 一张表就够）。
 */
export function backfillChatMirror(limit = 500): { sessions: number } {
  let n = 0;
  try {
    const rows = db.q<any>(
      'SELECT * FROM agent_run_sessions ORDER BY created_at DESC LIMIT ?',
      Math.max(1, Math.min(2000, Number(limit) || 500)),
    );
    for (const r of rows || []) {
      const s = rowToSession(r);
      if (!s.id) continue;
      const entries = getStoredTranscript(s.id);
      // 会话真实最后活动时间取「转录最后一条时间 / agent_run_sessions.updated_at」较晚者，
      // 避免回填时把统一对话表的 updated_at 刷成当前时间（导致左侧列表不按真实更新时间排序）
      let lastMs = Date.parse(String(r.updated_at || '')) || 0;
      for (const e of entries || []) {
        const t = Date.parse(String(e.ts || ''));
        if (Number.isFinite(t) && t > lastMs) lastMs = t;
      }
      if (!lastMs) lastMs = Date.parse(String(s.createdAt || '')) || Date.parse(String(r.created_at || '')) || Date.now();
      const at = dbLocalTime(lastMs);
      mirrorSessionToChat(s, at);
      mirrorTranscriptToChat(s.id, entries, at);
      n++;
    }
  } catch (e: any) {
    logger.warn('[RunStore] 回填统一对话表失败: %s', e?.message || e);
  }
  return { sessions: n };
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
