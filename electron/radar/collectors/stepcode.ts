import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HubCollector, ProbeSignal, SerializedMessage, SessionInfo } from '../types';

const LOG = (msg: string, ...args: any[]) => console.log('[RADAR-STEPCODE]', msg, ...args);

/** 回合开始后超过该时长仍无结束信号，按崩溃残留处理。 */
const RUNNING_STALE_MS = 30 * 60_000;
const ACTIVE_WINDOW_MS = 10 * 60_000;
const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 512 * 1024;

interface StepCodeMeta {
  id: string;
  cwd: string;
  createdAtMs: number;
  label: string;
}

interface MetaCache {
  mtimeMs: number;
  size: number;
  meta: StepCodeMeta;
}

interface TurnCache {
  mtimeMs: number;
  size: number;
  id: string;
  turnAt: number;
  running?: boolean;
}

/** 会话根目录：override 优先（手动指定的源路径），缺省 ~/.stepcode/agent/sessions */
function sessionsRoot(overridePath?: string): string {
  return overridePath || path.join(os.homedir(), '.stepcode', 'agent', 'sessions');
}

/** 只取原生项目目录的直接子文件；imported 与 tool-output 均不采集。 */
function nativeSessionFiles(overridePath?: string): string[] {
  const root = sessionsRoot(overridePath);
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || !dir.name.startsWith('--') || !dir.name.endsWith('--')) continue;
    const projectDir = path.join(root, dir.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (file.isFile() && file.name.endsWith('.jsonl')) out.push(path.join(projectDir, file.name));
    }
  }
  return out;
}

function eventTime(evt: any): number {
  const direct = Number(evt?.message?.timestamp);
  if (Number.isFinite(direct) && direct > 0) return direct;
  return Date.parse(evt?.timestamp || '') || 0;
}

function textOf(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c: any) => c?.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text)
    .join('\n');
}

function blocksOf(content: any): any[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return Array.isArray(content) ? content.filter((c: any) => c && typeof c === 'object') : [];
}

/** StepCode 的原生会话采集器：JSONL 为正本，不依赖内部检索索引。 */
export class StepcodeCollector implements HubCollector {
  readonly tool = 'stepcode';
  /** 手动指定的源目录（设置里 override，最优先候选） */
  private readonly overridePath?: string;
  private readonly metaCache = new Map<string, MetaCache>();
  private readonly turnCache = new Map<string, TurnCache>();

  constructor(sourcePath?: string) {
    this.overridePath = sourcePath?.trim() || undefined;
  }

  /** 源目录存在性检测（同步、廉价）：供采集/探针轮跳过未安装的工具 */
  sourceStatus(): { installed: boolean; path: string } {
    const root = sessionsRoot(this.overridePath);
    return { installed: fs.existsSync(root), path: root };
  }

  private readMeta(file: string, stat: fs.Stats): StepCodeMeta {
    const cached = this.metaCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.meta;

    const meta: StepCodeMeta = { id: '', cwd: '', createdAtMs: 0, label: '' };
    let head = '';
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(HEAD_BYTES, stat.size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      head = buf.toString('utf-8');
    } catch {
      return meta;
    }

    for (const line of head.split('\n')) {
      let evt: any;
      try { evt = JSON.parse(line); } catch { continue; }
      if (evt?.type === 'session') {
        meta.id = String(evt.id || '');
        meta.cwd = String(evt.cwd || '');
        meta.createdAtMs = Date.parse(evt.timestamp || '') || 0;
        if (!meta.id) break;
        continue;
      }
      if (!meta.id) continue;
      if (evt?.type === 'session_info' && evt.name) meta.label = String(evt.name);
      if (!meta.label && evt?.type === 'message' && evt.message?.role === 'user') {
        const text = textOf(evt.message.content).trim();
        if (text) meta.label = text.slice(0, 80);
      }
    }

    this.metaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
    return meta;
  }

  async listAll(): Promise<SessionInfo[]> {
    const out: SessionInfo[] = [];
    for (const file of nativeSessionFiles(this.overridePath)) {
      let stat: fs.Stats;
      try { stat = fs.statSync(file); } catch { continue; }
      const meta = this.readMeta(file, stat);
      if (!meta.id) continue;
      out.push({
        id: meta.id,
        label: meta.label,
        file,
        messageCount: 0,
        createdAt: new Date(meta.createdAtMs || stat.birthtimeMs || stat.mtimeMs).toISOString(),
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        projectDir: meta.cwd,
      });
    }
    return out;
  }

  async loadMessages(session: SessionInfo): Promise<SerializedMessage[]> {
    if (!session.file || !fs.existsSync(session.file)) return [];
    try {
      const lines = fs.readFileSync(session.file, 'utf-8').split('\n');
      const out: SerializedMessage[] = [];
      const toolResults = new Map<string, { result: string; isError: boolean }>();
      const callIds = new Map<NonNullable<SerializedMessage['tools']>[number], string>();

      for (const line of lines) {
        if (!line) continue;
        let evt: any;
        try { evt = JSON.parse(line); } catch { continue; }
        if (evt?.type !== 'message' || !evt.message) continue;
        const message = evt.message;
        const ts = eventTime(evt) || Date.parse(evt.timestamp || '') || Date.now();

        if (message.role === 'user') {
          const content = textOf(message.content).trim();
          if (content) out.push({ role: 'user', content, timestamp: ts });
          continue;
        }
        if (message.role === 'toolResult') {
          const id = String(message.toolCallId || '');
          if (id) toolResults.set(id, { result: textOf(message.content), isError: !!message.isError });
          continue;
        }
        if (message.role !== 'assistant') continue;

        const textParts: string[] = [];
        const thinkingParts: string[] = [];
        const tools: NonNullable<SerializedMessage['tools']> = [];
        for (const block of blocksOf(message.content)) {
          if (block.type === 'text' && typeof block.text === 'string') textParts.push(block.text);
          else if (block.type === 'thinking' && typeof block.thinking === 'string') thinkingParts.push(block.thinking);
          else if (block.type === 'toolCall') {
            const tool: NonNullable<SerializedMessage['tools']>[number] = {
              name: String(block.name || ''),
              args: JSON.stringify(block.arguments ?? {}),
              status: 'running',
              result: '',
            };
            tools.push(tool);
            callIds.set(tool, String(block.id || ''));
          }
        }
        if (textParts.length || thinkingParts.length || tools.length) {
          out.push({
            role: 'assistant',
            content: textParts.join('\n'),
            thinking: thinkingParts.length ? thinkingParts.join('\n') : undefined,
            tools: tools.length ? tools : undefined,
            timestamp: ts,
          });
        }
      }

      // toolResult 是独立 message，跨 assistant 条目按 toolCallId 回填。
      for (const message of out) {
        for (const tool of message.tools || []) {
          const hit = toolResults.get(callIds.get(tool) || '');
          if (hit) {
            tool.result = hit.result;
            tool.status = hit.isError ? 'error' : 'done';
          } else {
            tool.status = 'done';
          }
        }
      }
      return out;
    } catch (e) {
      LOG('loadMessages error:', e);
      return [];
    }
  }

  private readTurn(file: string, stat: fs.Stats, id: string): { running?: boolean; cached: boolean } {
    const cached = this.turnCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { running: cached.running, cached: true };
    }

    const previous = cached?.id === id ? cached : undefined;
    let turnAt = previous?.turnAt || 0;
    let running: boolean | undefined;
    let found = false;
    try {
      const fd = fs.openSync(file, 'r');
      const start = Math.max(0, stat.size - TAIL_BYTES);
      const buf = Buffer.alloc(Math.min(TAIL_BYTES, stat.size));
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      let tail = buf.toString('utf-8');
      if (start > 0) tail = tail.slice(tail.indexOf('\n') + 1);
      for (const line of tail.split('\n').reverse()) {
        if (!line) continue;
        let evt: any;
        try { evt = JSON.parse(line); } catch { continue; }
        if (evt?.type !== 'custom' || evt.customType !== 'step.turn') continue;
        turnAt = Number(evt.data?.at) || stat.mtimeMs;
        if (evt.data?.phase === 'end') running = false;
        else if (evt.data?.phase === 'start') running = Date.now() - turnAt <= RUNNING_STALE_MS;
        found = true;
        break;
      }
    } catch { /* 文件可能正在轮转或删除，降级为时间窗探针 */ }

    // 长工具输出可能把 step.turn 挤出尾部窗口：已知运行中的回合继续继承，
    // 超过僵死窗口则翻 false；已知空闲时不继承 false，给新回合留出时间窗推断。
    if (!found && previous?.running === true) running = Date.now() - turnAt <= RUNNING_STALE_MS;
    this.turnCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, id, turnAt, running });
    return { running, cached: false };
  }

  async probe(): Promise<Map<string, ProbeSignal>> {
    const out = new Map<string, ProbeSignal>();
    const cutoff = Date.now() - ACTIVE_WINDOW_MS;
    for (const file of nativeSessionFiles(this.overridePath)) {
      let stat: fs.Stats;
      try { stat = fs.statSync(file); } catch { continue; }
      if (stat.mtimeMs <= cutoff) continue;
      const meta = this.readMeta(file, stat);
      if (!meta.id) continue;
      const signal = this.readTurn(file, stat, meta.id);
      out.set(meta.id, {
        ts: stat.mtimeMs,
        ...(signal.running === undefined ? {} : { running: signal.running }),
      });
    }
    return out;
  }

  async dispose(): Promise<void> {
    this.metaCache.clear();
    this.turnCache.clear();
  }
}
