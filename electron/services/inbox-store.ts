/**
 * 外部工作消息收件箱（昨日简报的「更多工作内容」入口）。
 *
 * 两类来源统一在这里收口：
 *  1) 应用内直采：飞书 Bot 长连接收到的入站消息，经 recordInboxMessage 落 SQLite `inbox_messages`；
 *  2) 外部脚本投递：微信 / 邮箱 / 其他工具把自己的消息以 JSONL 追加到收件箱目录
 *     （默认 ~/.qihang-ai-desktop/inbox/*.jsonl，可用 config.briefInboxDir 覆盖）。
 *     每行一条 JSON：{ source, channel, sender, text, ts }（ts 毫秒；也兼容 time/date 字符串）。
 * 昨日简报通过 listInboxMessages / readInboxJsonl 读取昨日时间窗内的消息，按来源分组汇总。
 *
 * 设计边界：只读本地文件 / 本机 SQLite，不主动抓取外部账号；账号登录态与抓取脚本留在各连接器一侧。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as appConfig from './app-config';
import { q, run } from './database';
import logger from './logger';

export interface InboxMessage {
  source: string;
  msgId?: string;
  channelId?: string;
  channelType?: string;
  sender?: string;
  senderName?: string;
  text: string;
  ts: number;
}

let tableReady = false;

function ensureTable(): void {
  if (tableReady) return;
  run(`CREATE TABLE IF NOT EXISTS inbox_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL DEFAULT '',
    msg_id TEXT DEFAULT '',
    channel_id TEXT DEFAULT '',
    channel_type TEXT DEFAULT '',
    sender TEXT DEFAULT '',
    sender_name TEXT DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    ts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now', '+8 hours'))
  )`);
  try { run('CREATE INDEX IF NOT EXISTS idx_inbox_source_ts ON inbox_messages(source, ts)'); } catch { /* 忽略 */ }
  try { run("CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_msgid ON inbox_messages(source, msg_id) WHERE msg_id <> ''"); } catch { /* 忽略 */ }
  tableReady = true;
}

/** 写入一条外部消息（幂等：同来源 + 同 msgId 只记一次；text 为空跳过） */
export function recordInboxMessage(msg: InboxMessage): boolean {
  const text = String(msg?.text || '').trim();
  if (!text) return false;
  const source = String(msg.source || '').trim().toLowerCase();
  if (!source) return false;
  try {
    ensureTable();
    run(
      `INSERT OR IGNORE INTO inbox_messages
        (source, msg_id, channel_id, channel_type, sender, sender_name, text, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      source,
      String(msg.msgId || ''),
      String(msg.channelId || ''),
      String(msg.channelType || ''),
      String(msg.sender || ''),
      String(msg.senderName || ''),
      text.slice(0, 4000),
      Number(msg.ts) || Date.now(),
    );
    return true;
  } catch (e: any) {
    logger.warn('[Inbox] 写入外部消息失败: %s', e?.message || e);
    return false;
  }
}

/** 读取本机收件箱中某来源在 [start, end) 内的消息（时间升序，最多 limit 条） */
export function listInboxMessages(source: string, start: number, end: number, limit = 200): InboxMessage[] {
  try {
    ensureTable();
    const rows = q<any>(
      `SELECT source, msg_id AS msgId, channel_id AS channelId, channel_type AS channelType,
              sender, sender_name AS senderName, text, ts
       FROM inbox_messages
       WHERE source = ? AND ts >= ? AND ts < ?
       ORDER BY ts ASC LIMIT ?`,
      String(source || '').toLowerCase(), start, end, Math.max(1, Math.min(1000, limit)),
    );
    return rows.map((r) => ({
      source: String(r.source || source),
      msgId: String(r.msgId || ''),
      channelId: String(r.channelId || ''),
      channelType: String(r.channelType || ''),
      sender: String(r.sender || ''),
      senderName: String(r.senderName || ''),
      text: String(r.text || ''),
      ts: Number(r.ts) || 0,
    }));
  } catch {
    return [];
  }
}

/** 解析时间字段：毫秒 / 秒 / 本地时间字符串 */
function parseTs(v: any): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  const s = String(v || '').trim();
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) return parseTs(Number(s));
  const d = new Date(s.replace(' ', 'T'));
  return Number.isFinite(d.getTime()) ? d.getTime() : 0;
}

function normalizeJsonlLine(line: string, fallbackSource: string): InboxMessage | null {
  let obj: any;
  try { obj = JSON.parse(line); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const text = String(obj.text ?? obj.content ?? obj.message ?? '').trim();
  if (!text) return null;
  const ts = parseTs(obj.ts ?? obj.time ?? obj.date ?? obj.timestamp ?? obj.createdAt ?? obj.createTime);
  if (!ts) return null;
  return {
    source: String(obj.source || fallbackSource || 'other').toLowerCase(),
    msgId: String(obj.msgId || obj.id || ''),
    channelId: String(obj.channelId || obj.channel || obj.chatId || ''),
    channelType: String(obj.channelType || obj.chatType || ''),
    sender: String(obj.sender || obj.from || ''),
    senderName: String(obj.senderName || obj.sender || obj.from || ''),
    text: text.slice(0, 2000),
    ts,
  };
}

/** 收件箱目录：config.briefInboxDir > ~/.qihang-ai-desktop/inbox */
export function inboxDir(): string {
  let dir = '';
  try { dir = String(appConfig.getConfig('briefInboxDir') || '').trim(); } catch { /* 配置不可用 */ }
  return dir || path.join(os.homedir(), '.qihang-ai-desktop', 'inbox');
}

/** 读取收件箱目录下全部 JSONL，返回落在 [start, end) 内的消息（按时间升序） */
export function readInboxJsonl(start: number, end: number, limit = 200): InboxMessage[] {
  const dir = inboxDir();
  const out: InboxMessage[] = [];
  try {
    if (!fs.existsSync(dir)) return out;
    const names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.jsonl'));
    for (const name of names) {
      let raw = '';
      try { raw = fs.readFileSync(path.join(dir, name), 'utf-8'); } catch { continue; }
      const fallback = name.replace(/\.jsonl$/i, '').toLowerCase();
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        const m = normalizeJsonlLine(t, fallback);
        if (!m) continue;
        if (m.ts >= start && m.ts < end) out.push(m);
      }
    }
    out.sort((a, b) => a.ts - b.ts);
    return out.slice(0, Math.max(1, Math.min(1000, limit)));
  } catch (e: any) {
    logger.warn('[Inbox] 读取 JSONL 收件箱失败: %s', e?.message || e);
    return out;
  }
}
