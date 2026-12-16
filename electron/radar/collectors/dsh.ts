import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as zlib from 'node:zlib';
import * as fzstd from 'fzstd';
import type { HubCollector, ProbeSignal, SerializedMessage, SessionInfo } from '../types';

const LOG = (msg: string, ...args: any[]) => console.log('[RADAR-DSH]', msg, ...args);

/**
 * DSH 的会话日志是「一个事件一个 zstd 帧」顺序追加的（实测单个大会话可达 2.4 万帧）。
 * 旧实现每次文件变化都用纯 JS fzstd 解压整个文件，冷启动/listAll 一轮实测 50~71s，
 * 是雷达采集线程长期跑满的主因。这里改为：
 *   1) 自己扫描帧边界，用 Node 原生 zlib 逐帧解压（实测比 fzstd 快约 17 倍）；
 *   2) 缓存已消费的字节偏移，文件追加时只解压新帧，探针成本与新增量成正比。
 */

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;

/** 计算一个 zstd 帧的结束位置（不含下一个帧头）；返回 null 表示尾部帧尚未写完整 */
function frameEnd(buf: Buffer, start: number): number | null {
  if (start + 4 > buf.length) return null;
  const magic = buf.readUInt32LE(start);
  // skippable frame：magic 低 4 位为 0，后 4 字节是负载长度
  if ((magic & SKIPPABLE_MASK) === SKIPPABLE_MAGIC) {
    if (start + 8 > buf.length) return null;
    const end = start + 8 + buf.readUInt32LE(start + 4);
    return end <= buf.length ? end : null;
  }
  if (magic !== ZSTD_MAGIC) {
    throw new Error(`非法 zstd 帧头 0x${magic.toString(16)} @${start}`);
  }
  if (start + 5 > buf.length) return null;
  const desc = buf[start + 4];
  const fcsCode = desc >>> 6;
  const singleSegment = !!(desc & 0x20);
  const hasChecksum = !!(desc & 0x04);
  const didFlag = desc & 0x03;
  let pos = start + 5;
  if (!singleSegment) pos += 1; // Window Descriptor
  pos += [0, 1, 2, 4][didFlag]; // Dictionary ID
  // Frame Content Size
  if (fcsCode > 0) pos += [2, 4, 8][fcsCode - 1];
  else if (singleSegment) pos += 1;

  for (;;) {
    if (pos + 3 > buf.length) return null;
    const header = buf.readUIntLE(pos, 3);
    pos += 3;
    const last = (header & 1) === 1;
    const type = (header >> 1) & 3;
    const size = header >> 3;
    if (type === 3) throw new Error(`保留 block 类型 @${pos}`);
    const payload = type === 1 ? 1 : size; // RLE block 的 payload 只有 1 字节
    if (pos + payload > buf.length) return null;
    pos += payload;
    if (last) break;
  }
  if (hasChecksum) pos += 4;
  return pos <= buf.length ? pos : null;
}

let nativeZstdAvailable: boolean | null = null;

/** 解压单个完整帧；Node 原生 zstd 不可用时回退 fzstd（Electron 旧版本） */
function decompressFrame(frame: Buffer): Uint8Array {
  if (nativeZstdAvailable === null) {
    nativeZstdAvailable = typeof (zlib as any).zstdDecompressSync === 'function';
    if (!nativeZstdAvailable) LOG('Node zstd 不可用，使用 fzstd 兜底（较慢）');
  }
  if (nativeZstdAvailable) return (zlib as any).zstdDecompressSync(frame);
  return fzstd.decompress(frame);
}

/** 解压整个日志（所有完整帧）；尾部写了一半的帧忽略，下次追加后再解析 */
function decompressAllFrames(buf: Buffer): string {
  const chunks: Uint8Array[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let end: number | null;
    try { end = frameEnd(buf, pos); } catch { break; }
    if (end == null) break;
    try {
      chunks.push(decompressFrame(buf.subarray(pos, end)));
    } catch (e: any) {
      LOG('帧解压失败，忽略尾部:', String(e?.message || e).slice(0, 100));
      break;
    }
    pos = end;
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

interface ParsedLog {
  meta: { id: string; cwd: string; createdAt: number } | null;
  title: string;
  messageCount: number;
  /** 回合开合（尾部 turn/start vs turn/end 回扫）：true=进行中；false=已收口；null=无回合标记 */
  turnOpen: boolean | null;
}

interface ScanState {
  parsed: ParsedLog;
  /** 跨帧的半行：DSH 通常一帧一行，这里仍做缓冲以兼容一帧多行/半行 */
  pendingText: string;
}

interface LogCacheEntry {
  /** 已消费到的压缩字节偏移（帧边界） */
  offset: number;
  /** 上次 stat 看到的文件大小（用于判断是否被截断/重写） */
  size: number;
  mtimeMs: number;
  state: ScanState;
}

function newScanState(): ScanState {
  return {
    parsed: { meta: null, title: '', messageCount: 0, turnOpen: null },
    pendingText: '',
  };
}

/**
 * 处理一行事件。messageCount/title 保持旧语义：拿到 meta + title 后不再累计
 * （旧实现在首个循环满足条件即 break，因此 messageCount 通常只用于判断「是否说过话」，
 * 一般为 1）；turn 事件始终处理，最后一个 start/end 决定状态。
 */
function processEvent(state: ScanState, line: string): void {
  if (!line.trim()) return;
  let evt: DshSessionEvent;
  try { evt = JSON.parse(line); } catch { return; }
  const parsed = state.parsed;
  if (evt.type === 'session' && !parsed.meta) {
    // session 元信息在事件顶层：{"type":"session","id":...,"cwd":...,"createdAt":...}
    const meta = evt.data || evt;
    parsed.meta = {
      id: String(meta.id || ''),
      cwd: String(meta.cwd || ''),
      createdAt: Number(meta.createdAt || 0),
    };
  }

  const headDone = !!(parsed.meta?.id && parsed.title);
  if (!headDone) {
    if (evt.type === 'session/title' && evt.data?.title && !parsed.title) {
      parsed.title = String(evt.data.title);
    } else if (evt.type === 'user/message') {
      parsed.messageCount += 1;
      if (!parsed.title) {
        const firstText = (evt.data?.content || []).find((c: any) => c.type === 'text')?.text;
        if (firstText) parsed.title = String(firstText).slice(0, 200);
      }
    }
  }

  if (evt.type === 'turn/start') parsed.turnOpen = true;
  else if (evt.type === 'turn/end') parsed.turnOpen = false;
}

/** 把一段解压文本按行喂给事件处理；flush=true 时把末尾无换行的残行也尝试解析 */
function feedText(state: ScanState, text: string, flush = false): void {
  state.pendingText += text;
  for (;;) {
    const nl = state.pendingText.indexOf('\n');
    if (nl < 0) break;
    const line = state.pendingText.slice(0, nl);
    state.pendingText = state.pendingText.slice(nl + 1);
    processEvent(state, line);
  }
  if (state.pendingText) {
    const candidate = state.pendingText.trim();
    if (flush && candidate) {
      processEvent(state, candidate);
      state.pendingText = '';
    } else if (candidate) {
      // 有些事件末尾不写换行：能完整解析成 JSON 就立即消费，否则等下一帧补齐
      try {
        JSON.parse(candidate);
        processEvent(state, candidate);
        state.pendingText = '';
      } catch { /* 半行，等后续帧 */ }
    }
  }
}

/**
 * DSH 会话根：~/.dsh/sessions/<cwd-slug>/session-xxx/session.vN.jsonl.zstd
 */
export class DshCollector implements HubCollector {
  readonly tool = 'dsh';
  /** 手动指定的源目录（设置里 override，最优先候选） */
  private readonly overridePath?: string;
  private readonly cache = new Map<string, LogCacheEntry>();

  constructor(sourcePath?: string) {
    this.overridePath = sourcePath?.trim() || undefined;
  }

  /** 源目录存在性检测（同步、廉价）：供采集/探针轮跳过未安装的工具 */
  sourceStatus(): { installed: boolean; path: string } {
    const root = this.sessionsRoot();
    return { installed: fs.existsSync(root), path: root };
  }

  private sessionsRoot(): string {
    return this.overridePath || path.join(os.homedir(), '.dsh', 'sessions');
  }

  private sessionLogPaths(): string[] {
    const root = this.sessionsRoot();
    if (!fs.existsSync(root)) return [];
    const out: string[] = [];
    const SESSION_LOG_NAMES = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd'];
    for (const dir of fs.readdirSync(root)) {
      const dirPath = path.join(root, dir);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(dirPath);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      for (const sess of fs.readdirSync(dirPath)) {
        const sessDir = path.join(dirPath, sess);
        // 会话目录有两种命名：老版 `session-<uuid>`，新版直接用裸 UUID。
        if (!/^(session-)?[0-9a-f-]{36}$/.test(sess)) continue;
        // 同一会话可能同时留有 v3/v4 文件，取最新版本
        const found = SESSION_LOG_NAMES.map((n) => path.join(sessDir, n)).find((p) => fs.existsSync(p));
        if (found) out.push(found);
      }
    }
    return out;
  }

  /** 扫描一段压缩缓冲里的完整帧；baseOffset 是该缓冲在文件中的起始偏移。
   *  返回 false 表示遇到非法帧边界（文件可能被截断/原地重写），调用方应全量重建。 */
  private scanFrames(entry: LogCacheEntry, buf: Buffer, baseOffset: number): boolean {
    let pos = 0;
    while (pos < buf.length) {
      let end: number | null;
      try { end = frameEnd(buf, pos); } catch (e: any) {
        LOG('frame scan failed @%s: %s', baseOffset + pos, String(e?.message || e).slice(0, 100));
        return false;
      }
      if (end == null) break; // 尾部帧未写完整，保留 offset 等下次追加
      try {
        const plain = decompressFrame(buf.subarray(pos, end));
        feedText(entry.state, Buffer.from(plain).toString('utf8'));
      } catch (e: any) {
        LOG('frame decompress failed @%s: %s', baseOffset + pos, String(e?.message || e).slice(0, 100));
        return false;
      }
      pos = end;
      entry.offset = baseOffset + pos;
    }
    return true;
  }

  /** 读取并解析日志（增量）：只解压上次消费位置之后的新帧 */
  private parseLogMeta(file: string): ParsedLog {
    const stat = fs.statSync(file);
    let entry = this.cache.get(file);

    if (entry && stat.size === entry.size && stat.mtimeMs === entry.mtimeMs) {
      // 文件自上次扫描后未变化：即使尾部还有半帧没消费完，也不必反复重读
      return entry.state.parsed;
    }

    // 追加写：文件确实变长时从已消费的帧边界继续。文件变小、同尺寸重写或损坏 → 全量重建。
    if (entry && stat.size > entry.size && stat.size > entry.offset) {
      let fd: number | null = null;
      let ok = true;
      try {
        fd = fs.openSync(file, 'r');
        const length = stat.size - entry.offset;
        const buf = Buffer.allocUnsafe(length);
        const read = fs.readSync(fd, buf, 0, length, entry.offset);
        ok = this.scanFrames(entry, buf.subarray(0, read), entry.offset);
      } catch (e: any) {
        LOG('incremental read failed, full rebuild:', String(e?.message || e).slice(0, 100));
        ok = false;
      } finally {
        if (fd != null) { try { fs.closeSync(fd); } catch {} }
      }
      if (ok) {
        entry.mtimeMs = stat.mtimeMs;
        entry.size = stat.size;
        return entry.state.parsed;
      }
      entry = undefined; // 帧边界损坏/读取失败：落到下面全量重建
    }

    // 全量重建（首次、文件截断、或增量失败）
    const fresh: LogCacheEntry = {
      offset: 0,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      state: newScanState(),
    };
    try {
      const raw = fs.readFileSync(file);
      this.scanFrames(fresh, raw, 0);
      feedText(fresh.state, '', true);
      // 会话创建时间缺失时回退文件 birthtime（processEvent 里拿不到 stat）
      if (fresh.state.parsed.meta && !fresh.state.parsed.meta.createdAt) {
        fresh.state.parsed.meta.createdAt = stat.birthtimeMs;
      }
    } catch (e: any) {
      LOG('parseLogMeta error:', file, String(e?.message || e).slice(0, 120));
    }
    this.cache.set(file, fresh);
    return fresh.state.parsed;
  }

  async listAll(): Promise<SessionInfo[]> {
    const out: SessionInfo[] = [];
    for (const file of this.sessionLogPaths()) {
      const parsed = this.parseLogMeta(file);
      if (!parsed.meta?.id) continue;
      if (parsed.messageCount === 0) continue; // 空会话（开了没说话）不进列表
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch {}
      out.push({
        id: parsed.meta.id,
        label: parsed.title || '',
        file,
        messageCount: parsed.messageCount,
        createdAt: new Date(parsed.meta.createdAt || mtimeMs).toISOString(),
        updatedAt: new Date(mtimeMs).toISOString(),
        projectDir: parsed.meta.cwd || '',
      });
    }
    out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return out;
  }

  async loadMessages(session: SessionInfo): Promise<SerializedMessage[]> {
    let file = session.file;
    if (!fs.existsSync(file)) {
      const found = (await this.listAll()).find((s) => s.id === session.id);
      if (!found) return [];
      file = found.file;
    }
    const messages: SerializedMessage[] = [];
    const pendingTools: { name: string; args?: string; result?: string; status?: string; callId?: string }[] = [];
    try {
      const raw = decompressAllFrames(fs.readFileSync(file));
      const lines = raw.split('\n').filter(Boolean);
      for (const line of lines) {
        let evt: DshSessionEvent;
        try { evt = JSON.parse(line); } catch { continue; }
        const ts = Number(evt.time || Date.now());
        if (evt.type === 'user/message') {
          const content = evt.data?.content || [];
          const text = content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
          messages.push({ role: 'user', content: text, timestamp: ts });
        } else if (evt.type === 'assistant/message') {
          const content = evt.data?.message?.content || [];
          const text = content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
          const thinking = content.filter((c: any) => c.type === 'reasoning').map((c: any) => c.text).join('\n');
          messages.push({
            role: 'assistant',
            content: text,
            thinking: thinking || undefined,
            tools: pendingTools.length ? [...pendingTools] as SerializedMessage['tools'] : undefined,
            timestamp: ts,
          });
          pendingTools.length = 0;
        } else if (evt.type === 'tool/call') {
          pendingTools.push({
            name: String(evt.data?.name || ''),
            args: String(evt.data?.arguments || ''),
            status: 'running',
            callId: String(evt.data?.callId || ''),
          });
        } else if (evt.type === 'tool/result') {
          const callId = evt.data?.message?.source?.callId || evt.data?.message?.toolCallId || '';
          const result = textOf(evt.data?.message?.content || []);
          const isError = !!evt.data?.message?.isError;
          const target = (callId && pendingTools.find((t) => t.callId === callId))
            || [...pendingTools].reverse().find((t) => t.status === 'running');
          if (target) {
            target.result = result;
            target.status = isError ? 'error' : 'done';
          }
        }
      }
    } catch (e) {
      LOG('loadMessages error:', e);
    }
    return messages;
  }

  /** 轻探针：mtime 在窗口内的会话文件；只解析追加的新帧。
   *  DSH 日志带显式 turn/start / turn/end 事件——尾部回扫可判回合开合，实报精确信号：
   *  turn 开着 = running，已收口 = idle（秒级，不等时间窗）。崩掉的回合由监控侧 45 分钟兜底。 */
  async probe(): Promise<Map<string, ProbeSignal>> {
    const out = new Map<string, ProbeSignal>();
    const cutoff = Date.now() - 10 * 60_000;
    try {
      for (const file of this.sessionLogPaths()) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.mtimeMs <= cutoff) continue;
        const parsed = this.parseLogMeta(file);
        if (parsed.meta?.id) {
          const sig: ProbeSignal = { ts: stat.mtimeMs };
          if (parsed.turnOpen === true) sig.running = true;
          else if (parsed.turnOpen === false) sig.running = false;
          out.set(parsed.meta.id, sig);
        }
      }
    } catch (e) {
      LOG('probe error:', e);
    }
    return out;
  }

  async dispose(): Promise<void> {
    this.cache.clear();
  }
}

interface DshSessionEvent {
  type: string;
  seq?: number;
  time?: number;
  data?: any;
}

function textOf(content: any[]): string {
  return (content || [])
    .filter((c) => c && (c.type === 'text' || c.type === 'reasoning') && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}
