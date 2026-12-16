import { parentPort } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { sameDir } from '../sqlite-open';
import type { SerializedMessage, SessionInfo } from '../types';

/**
 * Trae 会话库 worker：SQLCipher 页级解密 + 查询都是 CPU 重活，必须在独立线程跑。
 *
 * Trae 的 database.db 是 SQLCipher 4（AES-256-CBC，页 4096，reserve 80，HMAC-SHA512），
 * 密钥写死在 ai_agent.dll 里、全用户一致，社区已逆向。
 * 做法：把整个库按页解密成明文 SQLite 临时文件（~0.6s/270MB），再用 node:sqlite 查询；
 * 源库 mtime/size 或 WAL mtime/size 变了就重新解密。WAL 帧（SQLCipher 下帧头仍是明文）
 * 会叠加进明文缓存，所以 Trae 未 checkpoint 的最新写入也能看到。
 */

/** SQLCipher 派生密钥（算法逆向自 ai_agent.dll；版本升级失效时需更新） */
const TRAE_DB_KEY_HEX = '3605f6691095a993f03d5009c918352ef5be31ae31e8f000212b81ff058da773';
const PAGE_SIZE = 4096;
const RESERVED = 80; // 每页尾部：IV(16) + HMAC-SHA512(64)
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
/** 距上次整库重解不足此间隔时，允许继续用略旧的缓存（实测一次重解约 3s CPU + 270MB 落盘） */
const MIN_REFRESH_MS = 8_000;

interface WorkerState {
  srcPath: string;
  cachePath: string;
  metaPath: string;
  activePath: string;
  srcMtimeMs: number;
  srcSize: number;
  walMtimeMs: number;
  walSize: number;
  lastDecryptMs: number;
  db: DatabaseSync | null;
}

const state: WorkerState = {
  srcPath: '',
  cachePath: '',
  metaPath: '',
  activePath: '',
  srcMtimeMs: 0,
  srcSize: -1,
  walMtimeMs: 0,
  walSize: -1,
  lastDecryptMs: 0,
  db: null,
};

const LOG = (msg: string, ...args: any[]) => console.log('[RADAR-TRAE-WORKER]', msg, ...args);

/** 并发 worker 共享 pid，必须各自取随机后缀 */
const INSTANCE_ID = `${process.pid.toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

function decryptPage(page: Buffer, isFirst: boolean): Buffer {
  const key = Buffer.from(TRAE_DB_KEY_HEX, 'hex');
  const iv = page.subarray(PAGE_SIZE - RESERVED, PAGE_SIZE - RESERVED + 16);
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  d.setAutoPadding(false); // SQLCipher 不用 PKCS 填充
  const ct = page.subarray(isFirst ? 16 : 0, PAGE_SIZE - RESERVED);
  return Buffer.concat([d.update(ct), d.final()]);
}

/**
 * 把 WAL 里已提交事务的页叠加到明文文件上。SQLCipher 只加密页体，WAL 头与帧头是明文。
 * 判定规则与旧内存版一致：salt 与 WAL 头一致 + 提交帧 (size_after>0)；未提交事务的帧
 * 只记录位置、不落地。这里只保存帧偏移（每项 8 字节），提交时才逐个读页解密写入，
 * 避免把整个 WAL（可能上百 MB）和所有解密页同时留在内存。
 */
function applyWalToFile(outFd: number, srcPath: string): void {
  const walPath = srcPath + '-wal';
  let walFd: number;
  try { walFd = fs.openSync(walPath, 'r'); } catch { return; }
  const pageBuf = Buffer.allocUnsafe(PAGE_SIZE);
  try {
    const walStat = fs.fstatSync(walFd);
    if (walStat.size < 32 + 24 + PAGE_SIZE) return;
    const head = Buffer.alloc(32);
    if (readFullyAt(walFd, head, 32, 0) < 32) return;
    const magic = head.readUInt32BE(0);
    if (magic !== 0x377f0682 && magic !== 0x377f0683) return;
    if (head.readUInt32BE(8) !== PAGE_SIZE) return;
    const salt1 = head.readUInt32BE(16);
    const salt2 = head.readUInt32BE(20);

    const frameHeader = Buffer.alloc(24);
    // pgno -> 该事务内最后一次出现的帧偏移；提交时每页只解密一次
    let pending = new Map<number, number>();
    for (let off = 32; off + 24 + PAGE_SIZE <= walStat.size; off += 24 + PAGE_SIZE) {
      if (readFullyAt(walFd, frameHeader, 24, off) < 24) break;
      if (frameHeader.readUInt32BE(8) !== salt1 || frameHeader.readUInt32BE(12) !== salt2) continue;
      const pgno = frameHeader.readUInt32BE(0);
      const sizeAfter = frameHeader.readUInt32BE(4);
      if (pgno >= 1) pending.set(pgno, off + 24);
      if (sizeAfter <= 0) continue;

      // 提交帧：把本事务的页落地
      for (const [p, frameOff] of pending) {
        if (readFullyAt(walFd, pageBuf, PAGE_SIZE, frameOff) < PAGE_SIZE) continue;
        const plain = decryptPage(pageBuf, p === 1);
        if (p === 1) {
          fs.writeSync(outFd, SQLITE_MAGIC, 0, SQLITE_MAGIC.length, 0);
          fs.writeSync(outFd, plain, 0, plain.length, 16);
        } else {
          fs.writeSync(outFd, plain, 0, plain.length, (p - 1) * PAGE_SIZE);
        }
      }
      // size_after 可能要求文件扩容（WAL 中有主库尚不存在的新页）。
      // 上面按页偏移写入会自然扩展文件；这里仅确保文件长度不小于 sizeAfter。
      const curSize = fs.fstatSync(outFd).size;
      if (sizeAfter * PAGE_SIZE > curSize) fs.ftruncateSync(outFd, sizeAfter * PAGE_SIZE);
      pending.clear();
    }
  } finally {
    try { fs.closeSync(walFd); } catch {}
  }
}

/** 镜像是否自洽：首页声明的页数不能超过镜像实际长度（防 checkpoint 中途读到坏镜像） */
function fileSelfConsistent(fd: number): { ok: boolean; declared: number; sizePages: number; pageSize: number; reserved: number } {
  const bad = { ok: false, declared: 0, sizePages: 0, pageSize: 0, reserved: 0 };
  try {
    const head = Buffer.alloc(100);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (n < 100) return bad;
    const pageSize = head.readUInt16BE(16);
    const reserved = head[20];
    if (pageSize !== PAGE_SIZE || reserved !== RESERVED) return { ...bad, pageSize, reserved };
    const declared = head.readUInt32BE(28);
    const size = fs.fstatSync(fd).size;
    const sizePages = Math.floor(size / PAGE_SIZE);
    return { ok: declared > 0 && declared * PAGE_SIZE <= size, declared, sizePages, pageSize, reserved };
  } catch {
    return bad;
  }
}

/** 从指定偏移读满 length 字节（普通文件通常一次就读满，这里防部分读） */
function readFullyAt(fd: number, buf: Buffer, length: number, position: number): number {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) break;
    total += n;
  }
  return total;
}

/** 从 buffer 开头完整写入 length 字节到指定文件偏移 */
function writeFullyAt(fd: number, buf: Buffer, length: number, position: number): void {
  let total = 0;
  while (total < length) {
    const n = fs.writeSync(fd, buf, total, length - total, position + total);
    if (n <= 0) throw new Error('写入明文缓存失败（短写）');
    total += n;
  }
}

/**
 * 整库解密到全新明文文件；文件名带实例+时间戳后缀，绝不覆盖别人正打开着的缓存。
 * 流式分批处理（每批 4MB），避免一次性把 500MB+ 源库、明文输出和 WAL 叠加副本同时
 * 放在内存里——旧实现峰值 1.5GB+，是工作台内存占用的主要来源之一。
 */
function decryptToFile(srcPath: string): string {
  const srcStat = fs.statSync(srcPath);
  const totalPages = Math.floor(srcStat.size / PAGE_SIZE);
  if (totalPages < 1) throw new Error('Trae 数据库文件为空或损坏');

  const dest = `${state.cachePath}.${INSTANCE_ID}-${Date.now().toString(36)}.sqlite`;
  const tmp = `${dest}.tmp`;
  const BATCH_PAGES = 1024; // 4MB/批
  const srcBuf = Buffer.allocUnsafe(BATCH_PAGES * PAGE_SIZE);
  const outBuf = Buffer.alloc(BATCH_PAGES * PAGE_SIZE); // 清零：每页尾部 reserved 区在明文缓存中保持 0
  let srcFd: number | null = null;
  let destFd: number | null = null;
  try {
    srcFd = fs.openSync(srcPath, 'r');
    destFd = fs.openSync(tmp, 'w+'); // 需要回读首页做自洽校验
    let pageIndex = 0; // 0-based
    let headerValid = false;
    while (pageIndex < totalPages) {
      const nPages = Math.min(BATCH_PAGES, totalPages - pageIndex);
      const want = nPages * PAGE_SIZE;
      const got = readFullyAt(srcFd, srcBuf, want, pageIndex * PAGE_SIZE);
      const n = Math.floor(got / PAGE_SIZE);
      if (n <= 0) break;
      outBuf.fill(0, 0, n * PAGE_SIZE);
      for (let i = 0; i < n; i++) {
        const pgno = pageIndex + i + 1;
        const page = srcBuf.subarray(i * PAGE_SIZE, (i + 1) * PAGE_SIZE);
        const plain = decryptPage(page, pgno === 1);
        plain.copy(outBuf, i * PAGE_SIZE + (pgno === 1 ? 16 : 0));
        if (pgno === 1) {
          SQLITE_MAGIC.copy(outBuf, i * PAGE_SIZE);
          // 首页明文从文件偏移 16 开始：plain[0..1]=page size，plain[4]=reserved
          if (plain.readUInt16BE(0) === PAGE_SIZE && plain[4] === RESERVED) headerValid = true;
        }
      }
      writeFullyAt(destFd, outBuf, n * PAGE_SIZE, pageIndex * PAGE_SIZE);
      pageIndex += n;
      if (n < nPages) break;
    }
    if (!headerValid) {
      throw new Error('Trae 数据库解密失败：密钥可能已随 Trae 版本更新而失效');
    }
    // 主库可能正处于 checkpoint 中间态（首页声明页数暂时大于文件长度），
    // 先叠加 WAL，再做最终自洽校验。
    const beforeWal = fileSelfConsistent(destFd);
    applyWalToFile(destFd, srcPath);
    const afterWal = fileSelfConsistent(destFd);
    if (!afterWal.ok) {
      throw new Error(`Trae 数据库镜像不完整（可能正在 checkpoint；before=${JSON.stringify(beforeWal)} after=${JSON.stringify(afterWal)}）`);
    }
    fs.closeSync(destFd);
    destFd = null;
    fs.closeSync(srcFd);
    srcFd = null;

    // Windows 上刚写完的文件可能被 Defender 短暂锁住，rename 会 EPERM，重试几次
    let renamed = false;
    for (let attempt = 0; attempt < 5 && !renamed; attempt++) {
      try {
        fs.renameSync(tmp, dest);
        renamed = true;
      } catch (e: any) {
        if (attempt === 4) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      }
    }
    return dest;
  } finally {
    if (destFd != null) { try { fs.closeSync(destFd); } catch {} }
    if (srcFd != null) { try { fs.closeSync(srcFd); } catch {} }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

interface CacheMeta {
  cache: string;
  srcMtime: number;
  srcSize: number;
  walMtime: number;
  walSize: number;
}

function readMeta(): CacheMeta | null {
  try {
    const m = JSON.parse(fs.readFileSync(state.metaPath, 'utf-8'));
    if (!m || typeof m.cache !== 'string' || !m.cache) return null;
    return { cache: m.cache, srcMtime: Number(m.srcMtime), srcSize: Number(m.srcSize), walMtime: Number(m.walMtime), walSize: Number(m.walSize) };
  } catch {
    return null;
  }
}

/** 缓存新鲜度靠 meta 文件精确判断（Trae 只写 WAL 时主库可以长时间不动） */
function cacheUpToDate(meta: CacheMeta | null, srcStat: fs.Stats, walStat: fs.Stats | null): boolean {
  if (!meta) return false;
  if (meta.srcMtime !== srcStat.mtimeMs) return false;
  if (meta.srcSize !== srcStat.size) return false;
  if (meta.walMtime !== (walStat?.mtimeMs ?? 0)) return false;
  if (meta.walSize !== (walStat?.size ?? 0)) return false;
  try {
    return fs.statSync(meta.cache).size >= Math.floor(srcStat.size / PAGE_SIZE) * PAGE_SIZE;
  } catch {
    return false;
  }
}

function writeMeta(meta: CacheMeta): void {
  const tmp = `${state.metaPath}.${INSTANCE_ID}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta));
    fs.renameSync(tmp, state.metaPath);
  } catch (e: any) {
    LOG('写 meta 失败:', String(e?.message || e).slice(0, 100));
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function unlinkQuiet(p: string): void {
  try { fs.unlinkSync(p); } catch {}
}

function unlinkCacheFiles(p: string): void {
  if (!p) return;
  unlinkQuiet(p);
  unlinkQuiet(`${p}-shm`);
  unlinkQuiet(`${p}-wal`);
}

let lastSweepMs = 0;
function sweepStaleCaches(keep: string[], force = false): void {
  if (!force && Date.now() - lastSweepMs < 10 * 60_000) return;
  lastSweepMs = Date.now();
  const dir = path.dirname(state.cachePath);
  const base = path.basename(state.cachePath);
  const keepSet = new Set(keep.filter(Boolean));
  const now = Date.now();
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(base + '.')) continue;
    const p = path.join(dir, name);
    if (keepSet.has(p)) continue;
    try {
      const st = fs.statSync(p);
      const isTmp = name.endsWith('.tmp');
      // 明文缓存单个 536MB：force 时只保留当前在用的（给正在重命名/Defender 扫描留 2 分钟），
      // 普通轮询 10 分钟。旧实现的 30 分钟窗口会让多份 536MB 缓存同时在磁盘堆积（实测 1.5GB+）。
      const ttl = isTmp ? 5 * 60_000 : (force ? 2 * 60_000 : 10 * 60_000);
      if (now - st.mtimeMs > ttl) unlinkCacheFiles(p);
    } catch {}
  }
}

function openCache(cachePath: string): DatabaseSync | null {
  if (!cachePath) return null;
  try {
    return new DatabaseSync(cachePath, { readOnly: true });
  } catch (e: any) {
    LOG('打开明文缓存失败，作废重解:', String(e?.message || e).slice(0, 100));
    unlinkCacheFiles(cachePath);
    return null;
  }
}

function ensurePlainDb(allowDecrypt = true): DatabaseSync | null {
  const stat = fs.statSync(state.srcPath);
  let walStat: fs.Stats | null = null;
  try { walStat = fs.statSync(state.srcPath + '-wal'); } catch { /* 非 wal 模式 */ }
  const wm = walStat?.mtimeMs ?? 0;
  const ws = walStat?.size ?? -1;
  if (state.db && stat.mtimeMs === state.srcMtimeMs && stat.size === state.srcSize && wm === state.walMtimeMs && ws === state.walSize) {
    return state.db;
  }
  state.db?.close();
  state.db = null;
  const meta = readMeta();
  if (cacheUpToDate(meta, stat, walStat)) {
    const reused = openCache(meta!.cache);
    if (reused) {
      state.db = reused;
      state.activePath = meta!.cache;
      state.srcMtimeMs = stat.mtimeMs;
      state.srcSize = stat.size;
      state.walMtimeMs = wm;
      state.walSize = ws;
      return state.db;
    }
  }
  // 探针（allowDecrypt=false）：源库变了也不整库解密——536MB 解密一次要满核数秒且落盘 536MB，
  // 用户开着 Trae 时源库持续写入，探针会把 CPU/磁盘打满。探针只复用已有明文缓存（数据最多滞后
  // 一个 ingest 周期约 60s，状态判定本就靠时间窗口推断，可接受）；解密交给 ingest 的 list/load。
  if (!allowDecrypt) {
    const stalePath = state.activePath || meta?.cache || '';
    const stale = openCache(stalePath);
    if (stale) {
      state.db = stale;
      state.activePath = stalePath;
      return state.db;
    }
    return null;
  }
  if (Date.now() - state.lastDecryptMs < MIN_REFRESH_MS) {
    const stalePath = state.activePath || meta?.cache || '';
    const stale = openCache(stalePath);
    if (stale) {
      state.db = stale;
      state.activePath = stalePath;
      return state.db;
    }
  }
  const prev = meta?.cache || '';
  const next = decryptToFile(state.srcPath);
  state.lastDecryptMs = Date.now();
  state.activePath = next;
  writeMeta({ cache: next, srcMtime: stat.mtimeMs, srcSize: stat.size, walMtime: wm, walSize: ws < 0 ? 0 : ws });
  sweepStaleCaches([next], true); // 解密后立即回收旧的 536MB 缓存，避免磁盘堆积
  if (prev && prev !== next) unlinkCacheFiles(prev);
  state.srcMtimeMs = stat.mtimeMs;
  state.srcSize = stat.size;
  state.walMtimeMs = wm;
  state.walSize = ws;
  const db = openCache(next);
  if (!db) throw new Error('Trae 明文缓存解出来后打不开');
  state.db = db;
  return db;
}

// ── 会话列表 ──────────────────────────────────────────────────────

function listSessions(projectDir: string): SessionInfo[] {
  const db = ensurePlainDb();
  if (!db) return [];
  const rows = db.prepare(
    `SELECT s.session_id, s.session_title, s.created_at, s.updated_at, p.absolute_path
     FROM chat_session s
     LEFT JOIN session_project sp ON sp.session_id = s.session_id
     LEFT JOIN project p ON p.project_id = sp.project_id
     WHERE s.deleted_at = 0
     ORDER BY s.updated_at DESC`,
  ).all() as any[];
  const counts = db.prepare(
    `SELECT session_id, count(*) AS c FROM chat_message WHERE deleted_at = 0 GROUP BY session_id`,
  ).all() as any[];
  const countMap = new Map(counts.map((r) => [r.session_id, Number(r.c)]));
  return rows
    .filter((r) => !projectDir || (r.absolute_path && sameDir(r.absolute_path, projectDir)))
    .map((r) => ({
      id: r.session_id,
      label: r.session_title || '',
      file: r.session_id,
      messageCount: countMap.get(r.session_id) || 0,
      // Trae 的时间戳是秒
      createdAt: new Date(Number(r.created_at) * 1000).toISOString(),
      updatedAt: new Date(Number(r.updated_at) * 1000).toISOString(),
      projectDir: r.absolute_path || '',
    }));
}

// ── 探针 ──────────────────────────────────────────────────────────

/** 探针：活跃窗口附近有写入的会话（ts 毫秒）。源库变了也不触发整库解密，只用已有缓存 */
function probeSessions(cutoffSec: number): Array<{ id: string; ts: number }> {
  const db = ensurePlainDb(false);
  if (!db) return [];
  const rows = db.prepare(
    `SELECT session_id, updated_at FROM chat_session
     WHERE deleted_at = 0 AND updated_at > ?`,
  ).all(cutoffSec) as any[];
  return rows.map((r) => ({ id: String(r.session_id), ts: Number(r.updated_at) * 1000 }));
}

// ── 历史消息 ──────────────────────────────────────────────────────

interface TraeRawMessage {
  role: string;
  content: Array<{ type: string; text?: string }>;
}

/** 提取真实用户输入：优先 <user_input> 标签，其余剥掉 system-reminder 注入块 */
function extractUserText(raw: TraeRawMessage[]): string {
  const tagged: string[] = [];
  const plain: string[] = [];
  for (const m of raw) {
    if (m.role !== 'user') continue;
    for (const part of m.content || []) {
      const text = part.text || '';
      if (!text) continue;
      const matches = [...text.matchAll(/<user_input>([\s\S]*?)<\/user_input>/g)];
      if (matches.length) {
        for (const match of matches) tagged.push(match[1]);
      } else if (!text.includes('<system-reminder>')) {
        plain.push(text);
      }
    }
  }
  const merged = tagged.length ? tagged.join('\n') : plain.join('\n');
  return merged.trim();
}

function collectToolResult(raw: TraeRawMessage[]): string {
  for (const m of raw) {
    if (m.role !== 'tool') continue;
    for (const part of m.content || []) {
      if (part.text) return part.text;
    }
  }
  return '';
}

/**
 * assistant 快照关联（兼容新旧两种 Trae 结构）：
 * 旧版快照挂在触发它的用户消息 ID 下，新版（2026-12 验证）挂在 assistant 消息自身 ID 下。
 * 两个键都收；单键内部保持 history_v2 的全局 id 序，拼接顺序即采集顺序。
 * 键相同（reply_to == 自身 id）或为空时自然去重。
 */
function mergeHistoryRows(
  map: Map<string, Array<{ source: string; raw: TraeRawMessage[] }>>,
  keys: Array<string | null | undefined>,
): Array<{ source: string; raw: TraeRawMessage[] }> {
  const seen = new Set<string>();
  const out: Array<{ source: string; raw: TraeRawMessage[] }> = [];
  for (const k of keys) {
    if (!k || seen.has(k)) continue;
    seen.add(k);
    for (const row of map.get(k) || []) out.push(row);
  }
  return out;
}

function loadSessionMessages(sessionId: string): SerializedMessage[] {
  const db = ensurePlainDb();
  if (!db) return [];
  // chat_message 是消息骨架，history_v2 是每步的快照，content_source 记录该步由哪个动作产生。
  // 快照关联键随 Trae 版本变化（旧版挂用户消息 ID、新版挂 assistant 自身 ID），统一在
  // mergeHistoryRows 里双键兼容，见其注释。
  const skeleton = db.prepare(
    `SELECT message_id, message_role, reply_to_message_id, created_at FROM chat_message
     WHERE session_id = ? AND deleted_at = 0 ORDER BY message_index`,
  ).all(sessionId) as any[];
  const historyRows = db.prepare(
    `SELECT message_id, content_source, messages FROM history_v2
     WHERE session_id = ? AND deleted_at = 0 ORDER BY id`,
  ).all(sessionId) as any[];

  const historyByMessage = new Map<string, Array<{ source: string; raw: TraeRawMessage[] }>>();
  for (const row of historyRows) {
    let raw: TraeRawMessage[];
    try {
      raw = JSON.parse(row.messages)?.raw_messages || [];
    } catch {
      continue;
    }
    const list = historyByMessage.get(row.message_id) || [];
    list.push({ source: String(row.content_source || ''), raw });
    historyByMessage.set(row.message_id, list);
  }

  const out: SerializedMessage[] = [];
  for (const msg of skeleton) {
    const role = msg.message_role === 'user' ? 'user' : 'assistant';
    const rows = role === 'assistant'
      ? mergeHistoryRows(historyByMessage, [msg.message_id, msg.reply_to_message_id])
      : (historyByMessage.get(msg.message_id) || []);
    const timestamp = Number(msg.created_at) * 1000;

    if (role === 'user') {
      const text = extractUserText(rows[0]?.raw || rows[1]?.raw || []);
      if (!text) continue;
      out.push({ role, content: text, timestamp });
      continue;
    }

    // assistant：把逐步快照拼成"叙述 + 工具序列 + 最终回答"
    const texts: string[] = [];
    const tools: SerializedMessage['tools'] = [];
    for (const row of rows) {
      const isTool = row.source && row.source !== 'user_input' && row.source !== 'llm_default';
      if (isTool) {
        tools.push({ name: row.source, args: '', result: collectToolResult(row.raw), status: 'done' });
      }
      for (const m of row.raw) {
        if (m.role !== 'assistant') continue;
        for (const part of m.content || []) {
          if (part.type === 'text' && part.text?.trim()) {
            const last = texts[texts.length - 1];
            if (last !== part.text) texts.push(part.text); // 连续快照会重复同一段叙述，去重
          }
        }
      }
    }
    const content = texts.join('\n\n');
    if (!content && !tools.length) continue;
    out.push({
      role,
      content,
      tools: tools.length ? tools : undefined,
      timestamp,
    });
  }
  return out;
}

// ── worker 入口 ───────────────────────────────────────────────────

if (parentPort) {
  parentPort.on('message', (msg: { id: number; op: string; args?: any }) => {
    const { id, op, args } = msg;
    try {
      if (op === 'init') {
        state.srcPath = String(args?.srcPath || '');
        state.cachePath = String(args?.cachePath || '');
        state.metaPath = state.cachePath + '.meta.json';
        ensurePlainDb();
        sweepStaleCaches([state.activePath, `${state.cachePath}.meta.json`], true);
        parentPort!.postMessage({ id, result: { ok: true } });
        return;
      }
      if (!state.srcPath) throw new Error('Trae worker 未初始化');
      const result = op === 'list'
        ? listSessions(String(args?.projectDir || ''))
        : op === 'probe'
          ? probeSessions(Number(args?.cutoffSec || 0))
          : loadSessionMessages(String(args?.sessionId || ''));
      parentPort!.postMessage({ id, result });
    } catch (e: any) {
      parentPort!.postMessage({ id, error: String(e?.message || e) });
    }
  });
}
