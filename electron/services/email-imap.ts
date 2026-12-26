/**
 * 邮箱（IMAP）数据源：昨日简报读取昨日邮件摘要。
 *
 * 配置（config.json）：
 *   emailImapEnabled     '1' 启用（默认）/'0' 停用
 *   emailImapHost        如 imap.qq.com / imap.163.com / imap.exmail.qq.com
 *   emailImapPort        默认 993（SSL）
 *   emailImapSecure      '1' SSL（默认）/'0' 非 SSL
 *   emailImapUser        邮箱账号（完整邮箱地址）
 *   emailImapPass        授权码 / 应用专用密码（QQ、163 等不能直接用登录密码）
 *   emailImapFolder      邮箱文件夹，默认 INBOX
 *   emailImapMaxMessages 昨日最多读取封数，默认 20（上限 100）
 *
 * 行为约束：
 *  - 只读：getMailboxLock(folder, { readOnly: true })，不改邮件已读状态；
 *  - 只输出「时间 / 发件人 / 主题 / 正文摘要（截断 300 字）/ 附件名」，正文喂给 AI 前做凭据脱敏；
 *  - 失败只返回错误信息，不抛异常，不阻塞简报生成。
 */
import type { ImapFlow as ImapFlowClient } from 'imapflow';
import * as appConfig from './app-config';
import logger from './logger';
import { redactInline } from './sensitive-text';
import type { InboxMessage } from './inbox-store';

export interface EmailImapConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  folder: string;
  maxMessages: number;
}

function num(v: string, dflt: number): number {
  const n = Number(String(v || '').trim());
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

export function readEmailImapConfig(): EmailImapConfig {
  const get = (k: string) => { try { return String(appConfig.getConfig(k) || ''); } catch { return ''; } };
  const secureRaw = get('emailImapSecure').trim();
  const secure = secureRaw === '' ? true : secureRaw !== '0';
  return {
    enabled: get('emailImapEnabled').trim() !== '0',
    host: get('emailImapHost').trim(),
    port: num(get('emailImapPort'), secure ? 993 : 143),
    secure,
    user: get('emailImapUser').trim(),
    pass: get('emailImapPass').trim(),
    folder: get('emailImapFolder').trim() || 'INBOX',
    maxMessages: Math.min(100, Math.max(1, Math.round(num(get('emailImapMaxMessages'), 20)))),
  };
}

type ImapDeps = {
  ImapFlow: typeof import('imapflow').ImapFlow;
  simpleParser: typeof import('mailparser').simpleParser;
};

// imapflow / mailparser 依赖链较重（冷启动 require 可达数秒），只在真正拉取/测试邮箱时按需加载，
// 避免拖慢主进程启动。
let depsPromise: Promise<ImapDeps> | null = null;
function loadDeps(): Promise<ImapDeps> {
  if (!depsPromise) {
    depsPromise = Promise.all([import('imapflow'), import('mailparser')])
      .then(([imap, mail]) => ({ ImapFlow: imap.ImapFlow, simpleParser: mail.simpleParser }))
      .catch((e) => { depsPromise = null; throw e; });
  }
  return depsPromise;
}

function makeClient(deps: ImapDeps, cfg: EmailImapConfig): ImapFlowClient {
  const ImapFlow = deps.ImapFlow;
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
    // 网易/QQ 等邮箱要求客户端先发 IMAP ID 才允许登录/选择文件夹
    clientInfo: { name: 'qihang-ai-desktop', version: '1.0.0', vendor: 'qihang' },
    logger: false,
    socketTimeout: 30_000,
    greetingTimeout: 15_000,
    connectionTimeout: 15_000,
  });
}

function friendlyError(e: any): string {
  const msg = String(e?.message || e || '未知错误');
  if (e?.authenticationFailed || /auth|login|credential|invalid user|password/i.test(msg)) {
    return '邮箱认证失败：请确认账号正确，并使用邮箱「授权码 / 应用专用密码」（QQ/163 需先在邮箱设置中开启 IMAP 并生成授权码）';
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout|connect/i.test(msg)) {
    return '连接不上 IMAP 服务器：' + msg;
  }
  return msg;
}

function stripHtml(html: string): string {
  return String(html || '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanText(s: unknown, maxChars: number): string {
  const t = redactInline(String(s || ''))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > maxChars ? t.slice(0, maxChars) + '…' : t;
}

const BODY_CHARS = 300;

function formatAddress(a: any): string {
  if (!a) return '';
  const name = String(a.name || '').trim();
  const addr = String(a.address || '').trim();
  if (name && addr) return `${name} <${addr}>`;
  return name || addr;
}

/** 解析单封邮件为收件箱消息；失败时用信封兜底 */
async function parseMessage(deps: ImapDeps, msg: any, cfg: EmailImapConfig, start: number, end: number): Promise<InboxMessage | null> {
  const env: any = msg.envelope || {};
  const internalDate = msg.internalDate ? new Date(msg.internalDate) : null;
  let parsed: any = null;
  if (msg.source) {
    try { parsed = await deps.simpleParser(msg.source); } catch { parsed = null; }
  }
  const dateObj: Date | null = (parsed?.date instanceof Date && !isNaN(parsed.date.getTime()))
    ? parsed.date
    : (env.date ? new Date(env.date) : internalDate);
  const ts = dateObj && !isNaN(dateObj.getTime()) ? dateObj.getTime() : 0;
  if (!ts || ts < start || ts >= end) return null;

  const fromList = parsed?.from?.value || (Array.isArray(env.from) ? env.from : []);
  const fromAddr = fromList[0] || {};
  const from = formatAddress(fromAddr);
  const subjectRaw = String(parsed?.subject ?? env.subject ?? '').replace(/\s+/g, ' ').trim();
  const subject = cleanText(subjectRaw || '（无主题）', 120);

  let body = '';
  if (typeof parsed?.text === 'string' && parsed.text.trim()) body = parsed.text;
  else if (typeof parsed?.html === 'string') body = stripHtml(parsed.html);
  body = cleanText(body, BODY_CHARS);

  const attNames: string[] = [];
  for (const a of (Array.isArray(parsed?.attachments) ? parsed.attachments : [])) {
    const name = cleanText(a?.filename || '', 60);
    if (name) attNames.push(name);
    if (attNames.length >= 5) break;
  }
  const parts = [`主题：${subject}`];
  if (body) parts.push(`摘要：${body}`);
  if (attNames.length) parts.push(`附件：${attNames.join('、')}`);

  return {
    source: 'email',
    msgId: `${cfg.user}|${cfg.folder}|${msg.uid}`,
    channelId: cfg.folder,
    channelType: 'email',
    sender: String(fromAddr.address || from || ''),
    senderName: from || String(fromAddr.address || '未知发件人'),
    text: parts.join('｜'),
    ts,
  };
}

/**
 * 拉取 [start, end) 内的邮件摘要。未配置/停用/失败时返回 ok=false（调用方忽略即可）。
 */
export async function fetchEmailsInRange(
  start: number,
  end: number,
  opts: { limit?: number } = {},
): Promise<{ ok: boolean; error?: string; messages: InboxMessage[] }> {
  const cfg = readEmailImapConfig();
  if (!cfg.host || !cfg.user || !cfg.pass) return { ok: false, error: '未配置邮箱 IMAP', messages: [] };
  if (!cfg.enabled) return { ok: false, error: '邮箱 IMAP 已停用', messages: [] };
  const limit = Math.min(100, Math.max(1, Math.round(Number(opts.limit) || cfg.maxMessages)));
  let client: ImapFlowClient | null = null;
  try {
    const deps = await loadDeps();
    client = makeClient(deps, cfg);
    await client.connect();
    const lock = await client.getMailboxLock(cfg.folder, { readOnly: true });
    const out: InboxMessage[] = [];
    try {
      // IMAP SINCE/BEFORE 按服务器内部日期且只到日粒度，前后各放宽 1 天，最终按邮件时间精确过滤
      const found: any = await client.search(
        { since: new Date(start - 86_400_000), before: new Date(end + 86_400_000) },
        { uid: true },
      );
      const uids: number[] = Array.isArray(found) ? found.map(Number).filter((n) => Number.isFinite(n)) : [];
      if (!uids.length) return { ok: true, messages: [] };
      const picked = uids.slice(-limit);
      for await (const msg of client.fetch(picked, { uid: true, envelope: true, source: { maxLength: 256 * 1024 }, internalDate: true }, { uid: true })) {
        try {
          const m = await parseMessage(deps, msg, cfg, start, end);
          if (m) out.push(m);
        } catch (e: any) {
          logger.warn('[EmailImap] 解析邮件失败（uid=%s）: %s', msg?.uid, e?.message || e);
        }
      }
    } finally {
      try { lock.release(); } catch { /* 忽略 */ }
    }
    out.sort((a, b) => a.ts - b.ts);
    return { ok: true, messages: out };
  } catch (e: any) {
    const err = friendlyError(e);
    logger.warn('[EmailImap] 拉取邮件失败: %s', err);
    return { ok: false, error: err, messages: [] };
  } finally {
    if (client) {
      try { await client.logout(); } catch { try { client.close(); } catch { /* 忽略 */ } }
    }
  }
}

/** 测试连接（设置页「测试连接」用；override 为表单当前值，未传的字段回落 config.json） */
export async function testEmailImap(override: Partial<EmailImapConfig> = {}): Promise<{ ok: boolean; error?: string; mailbox?: string; total?: number }> {
  const base = readEmailImapConfig();
  const secure = override.secure !== undefined ? !!override.secure : base.secure;
  const cfg: EmailImapConfig = {
    ...base,
    ...override,
    host: String(override.host ?? base.host).trim(),
    port: Number(override.port ?? base.port) || (secure ? 993 : 143),
    secure,
    user: String(override.user ?? base.user).trim(),
    pass: String(override.pass ?? base.pass).trim(),
    folder: String(override.folder ?? base.folder ?? 'INBOX').trim() || 'INBOX',
  };
  if (!cfg.host || !cfg.user || !cfg.pass) return { ok: false, error: '请填写 IMAP 服务器、邮箱账号和授权码/密码' };
  let client: ImapFlowClient | null = null;
  try {
    const deps = await loadDeps();
    client = makeClient(deps, cfg);
    await client.connect();
    const lock = await client.getMailboxLock(cfg.folder, { readOnly: true });
    try {
      const exists = Number((client as any).mailbox?.exists) || 0;
      return { ok: true, mailbox: cfg.folder, total: exists };
    } finally {
      try { lock.release(); } catch { /* 忽略 */ }
    }
  } catch (e: any) {
    return { ok: false, error: friendlyError(e) };
  } finally {
    if (client) {
      try { await client.logout(); } catch { try { client.close(); } catch { /* 忽略 */ } }
    }
  }
}
