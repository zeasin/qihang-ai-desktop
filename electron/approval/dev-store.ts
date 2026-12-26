/**
 * 飞书远程开发会话（Claude Code）元数据持久化。
 *
 * 一条「开发会话」= 审批通道里的一个受管 claude 会话（SessionManager 内存态 + agent_run_sessions 转录）
 * + 这里的飞书来源信息（群/私聊 chatId、项目、git 检查点、进度卡 message_id）。
 * 会话状态与转录仍由 run-store 落库；本表只补飞书远程场景需要、run-store 没有的字段。
 * 应用重启后：内存会话没了，但 claude_session_id 还在 → 继续对话时用 --resume 重新拉起。
 */
import * as db from '../services/database';
import logger from '../services/logger';

export interface DevCheckpoint {
  isGit: boolean;
  head: string;
  branch: string;
  /** git stash create 产生的快照（有未提交改动时非空），回滚时用来恢复原有改动 */
  dirtyRef: string;
  untrackedBefore: string[];
}

export interface DevSessionRecord {
  id: string;
  chatId: string;
  chatType: string;
  projectId: number | null;
  projectName: string;
  cwd: string;
  title: string;
  claudeSessionId: string;
  status: string;
  permissionMode: string;
  model: string;
  checkpoint: DevCheckpoint | null;
  progressCardId: string;
  createdAt: number;
  updatedAt: number;
}

let tablesReady = false;
function ensureTables(): void {
  if (tablesReady) return;
  try {
    db.getDb().exec(`
      CREATE TABLE IF NOT EXISTS claude_dev_sessions (
        id TEXT PRIMARY KEY,
        chat_id TEXT DEFAULT '',
        chat_type TEXT DEFAULT '',
        project_id INTEGER,
        project_name TEXT DEFAULT '',
        cwd TEXT DEFAULT '',
        title TEXT DEFAULT '',
        claude_session_id TEXT DEFAULT '',
        status TEXT DEFAULT 'idle',
        permission_mode TEXT DEFAULT '',
        model TEXT DEFAULT '',
        checkpoint_json TEXT DEFAULT '',
        progress_card_id TEXT DEFAULT '',
        created_at INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS claude_dev_active (
        chat_id TEXT PRIMARY KEY,
        session_id TEXT DEFAULT '',
        updated_at INTEGER DEFAULT 0
      );
    `);
    tablesReady = true;
  } catch (e: any) {
    logger.warn('[DevStore] 建表失败: %s', e?.message || e);
  }
}

function rowToRecord(r: any): DevSessionRecord {
  let checkpoint: DevCheckpoint | null = null;
  if (r.checkpoint_json) {
    try { checkpoint = JSON.parse(String(r.checkpoint_json)); } catch { checkpoint = null; }
  }
  return {
    id: String(r.id || ''),
    chatId: String(r.chat_id || ''),
    chatType: String(r.chat_type || ''),
    projectId: r.project_id === null || r.project_id === undefined ? null : Number(r.project_id),
    projectName: String(r.project_name || ''),
    cwd: String(r.cwd || ''),
    title: String(r.title || ''),
    claudeSessionId: String(r.claude_session_id || ''),
    status: String(r.status || 'idle'),
    permissionMode: String(r.permission_mode || ''),
    model: String(r.model || ''),
    checkpoint,
    progressCardId: String(r.progress_card_id || ''),
    createdAt: Number(r.created_at) || 0,
    updatedAt: Number(r.updated_at) || 0,
  };
}

export function saveDevSession(rec: DevSessionRecord): void {
  ensureTables();
  try {
    db.run(
      `INSERT INTO claude_dev_sessions
         (id, chat_id, chat_type, project_id, project_name, cwd, title, claude_session_id, status,
          permission_mode, model, checkpoint_json, progress_card_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         chat_id = excluded.chat_id,
         chat_type = excluded.chat_type,
         project_id = excluded.project_id,
         project_name = excluded.project_name,
         cwd = excluded.cwd,
         title = excluded.title,
         claude_session_id = excluded.claude_session_id,
         status = excluded.status,
         permission_mode = excluded.permission_mode,
         model = excluded.model,
         checkpoint_json = excluded.checkpoint_json,
         progress_card_id = excluded.progress_card_id,
         updated_at = excluded.updated_at`,
      rec.id,
      rec.chatId || '',
      rec.chatType || '',
      rec.projectId === null ? null : rec.projectId,
      rec.projectName || '',
      rec.cwd || '',
      rec.title || '',
      rec.claudeSessionId || '',
      rec.status || 'idle',
      rec.permissionMode || '',
      rec.model || '',
      rec.checkpoint ? JSON.stringify(rec.checkpoint) : '',
      rec.progressCardId || '',
      rec.createdAt || Date.now(),
      rec.updatedAt || Date.now(),
    );
  } catch (e: any) {
    logger.warn('[DevStore] 保存开发会话失败: %s', e?.message || e);
  }
}

export function updateDevSession(id: string, patch: Partial<DevSessionRecord>): DevSessionRecord | null {
  const cur = getDevSession(id);
  if (!cur) return null;
  const next: DevSessionRecord = { ...cur, ...patch, id: cur.id, updatedAt: Date.now() };
  saveDevSession(next);
  return next;
}

export function getDevSession(id: string): DevSessionRecord | null {
  ensureTables();
  try {
    const r = db.qOne<any>('SELECT * FROM claude_dev_sessions WHERE id = ?', String(id || ''));
    return r ? rowToRecord(r) : null;
  } catch (e: any) {
    logger.warn('[DevStore] 读取开发会话失败: %s', e?.message || e);
    return null;
  }
}

export function listDevSessions(limit = 30): DevSessionRecord[] {
  ensureTables();
  try {
    return db.q<any>('SELECT * FROM claude_dev_sessions ORDER BY updated_at DESC LIMIT ?', Math.max(1, Math.min(200, limit))).map(rowToRecord);
  } catch {
    return [];
  }
}

/** 会话卡住重启时：把 DB 里还标着 running 的收口为 failed（不会再有结果推回） */
export function recoverInterruptedDevSessions(): void {
  ensureTables();
  try {
    db.run(`UPDATE claude_dev_sessions SET status = 'failed', updated_at = ? WHERE status IN ('running', 'starting')`, Date.now());
  } catch { /* ignore */ }
}

/** 标记某飞书会话当前的「活跃开发会话」（后续普通消息默认续聊它） */
export function setActiveDevSession(chatId: string, sessionId: string): void {
  ensureTables();
  if (!chatId || !sessionId) return;
  try {
    db.run(
      `INSERT INTO claude_dev_active (chat_id, session_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      chatId, sessionId, Date.now(),
    );
  } catch (e: any) {
    logger.warn('[DevStore] 设置活跃开发会话失败: %s', e?.message || e);
  }
}

export function getActiveDevSession(chatId: string, ttlMs: number): DevSessionRecord | null {
  ensureTables();
  if (!chatId) return null;
  try {
    const r = db.qOne<any>('SELECT * FROM claude_dev_active WHERE chat_id = ?', chatId);
    if (!r) return null;
    const ts = Number(r.updated_at) || 0;
    if (ttlMs > 0 && Date.now() - ts > ttlMs) {
      clearActiveDevSession(chatId);
      return null;
    }
    return getDevSession(String(r.session_id || ''));
  } catch {
    return null;
  }
}

/** 查看某飞书会话当前活跃开发会话 id（不校验 TTL、不触发清理）；没有返回空串 */
export function peekActiveDevSessionId(chatId: string): string {
  ensureTables();
  if (!chatId) return '';
  try {
    const r = db.qOne<any>('SELECT session_id FROM claude_dev_active WHERE chat_id = ?', chatId);
    return r ? String(r.session_id || '') : '';
  } catch {
    return '';
  }
}

export function clearActiveDevSession(chatId: string): void {
  ensureTables();
  if (!chatId) return;
  try { db.run('DELETE FROM claude_dev_active WHERE chat_id = ?', chatId); } catch { /* ignore */ }
}
