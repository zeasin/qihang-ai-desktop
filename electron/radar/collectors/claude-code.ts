import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { HubCollector, ProbeSignal, SerializedMessage, SessionInfo } from '../types';

const LOG = (msg: string, ...args: any[]) => console.log('[RADAR-CLAUDE]', msg, ...args);

interface ClaudeFileInfo {
  cwd: string;
  label: string;
  /** 标题来源：custom=用户自命名（custom-title）/ tool=源工具摘要标题 / first_message=首条消息兜底 */
  labelSource: string;
}

/**
 * claude-code 采集：扫 ~/.claude/projects/<encoded-dir>/*.jsonl。
 * cwd/标题从文件头部提取（不解析正文）；消息自包含解析 JSONL。
 */
export class ClaudeCodeCollector implements HubCollector {
  readonly tool = 'claude-code';
  /** 手动指定的源目录（设置里 override，最优先候选） */
  private readonly overridePath?: string;
  private readonly cache = new Map<string, { mtimeMs: number; size: number; info: ClaudeFileInfo }>();
  /** sessionId → 所在 jsonl 路径（loadMessages 用） */
  private readonly bySession = new Map<string, string>();

  constructor(sourcePath?: string) {
    this.overridePath = sourcePath?.trim() || undefined;
  }

  /** 源目录存在性检测（同步、廉价）：供采集/探针轮跳过未安装的工具 */
  sourceStatus(): { installed: boolean; path: string } {
    const root = this.projectsRoot();
    return { installed: fs.existsSync(root), path: root };
  }

  private projectsRoot(): string {
    return this.overridePath || path.join(os.homedir(), '.claude', 'projects');
  }

  async listAll(): Promise<SessionInfo[]> {
    const root = this.projectsRoot();
    if (!fs.existsSync(root)) return [];
    const out: SessionInfo[] = [];
    let dirs: string[];
    try {
      dirs = fs.readdirSync(root);
    } catch {
      return [];
    }
    for (const encoded of dirs) {
      const dirPath = path.join(root, encoded);
      let files: string[];
      try {
        files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const f of files) {
        const full = path.join(dirPath, f);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        const cached = this.cache.get(full);
        let info: ClaudeFileInfo;
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          info = cached.info;
        } else {
          info = this.probeFile(full, stat);
          this.cache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, info });
        }
        if (!info.cwd) continue; // 空壳文件（queue-operation 之类）不采集
        const sessionId = f.replace(/\.jsonl$/, '');
        this.bySession.set(sessionId, full);
        out.push({
          id: sessionId,
          file: sessionId,
          label: info.label,
          labelSource: info.labelSource || '',
          messageCount: 0,
          createdAt: new Date(stat.birthtimeMs || stat.mtimeMs).toISOString(),
          updatedAt: new Date(stat.mtimeMs).toISOString(),
          projectDir: info.cwd,
        });
      }
    }
    return out;
  }

  /**
   * 只读文件头部：cwd 和标题都在前面几条记录里。
   * 注意不能固定读前 256KB：Claude Code 会把用户粘贴的图片以 base64 直接内嵌在首条
   * user 记录里（一条可达数百 KB 甚至数 MB），cwd 在行尾，固定前缀读不到会导致整份会话
   * 被当成空壳跳过（表现为雷达里只有 running 状态占位、0 条消息、无标题）。
   * 这里改为流式分块读：cwd 用跨块正则匹配，行按需 JSON.parse（超大行跳过解析只取文本块），
   * 拿到 cwd + 标题后再读少量开头行即停止。
   */
  private probeFile(full: string, stat: fs.Stats): ClaudeFileInfo {
    const info: ClaudeFileInfo = { cwd: '', label: '', labelSource: '' };
    const MAX_SCAN = Math.min(stat.size, 32 * 1024 * 1024);
    const CHUNK = 64 * 1024;
    const CWD_RE = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/;
    const decodeJsonStr = (raw: string): string => {
      try { return JSON.parse(`"${raw}"`) as string; } catch { return ''; }
    };
    const usableTitle = (t: string): string => {
      const s = String(t || '').replace(/\s+/g, ' ').trim();
      if (!s || s.startsWith('<') || s.startsWith('Caveat:') || s.startsWith('[Image:')) return '';
      return s.slice(0, 60);
    };

    let fd = -1;
    try {
      fd = fs.openSync(full, 'r');
      const buf = Buffer.alloc(CHUNK);
      const decoder = new StringDecoder('utf8');
      let pending = '';
      let tail = '';
      let scanned = 0;
      let lineCount = 0;
      let summaryLabel = '';
      let customTitle = '';
      let firstUser = '';
      let lastPrompt = '';

      const processLine = (line: string) => {
        lineCount++;
        if (!line) return;
        const isUser = line.includes('"type":"user"') && !line.includes('"isSidechain":true');
        const isSummary = !summaryLabel && line.includes('"type":"summary"');
        const isCustom = !customTitle && line.includes('"type":"custom-title"');
        const isLastPrompt = !lastPrompt && line.includes('"type":"last-prompt"');
        if (!isUser && !isSummary && !isCustom && !isLastPrompt) return;

        // 超大行（内嵌图片 base64）避免整行 JSON.parse，直接正则取第一个 text 块
        if (line.length > 1024 * 1024) {
          if (isUser && !firstUser) {
            const tm = line.match(/"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            if (tm) {
              const t = usableTitle(decodeJsonStr(tm[1]));
              if (t) firstUser = t;
            }
          }
          if (!info.cwd) {
            const cm = line.match(CWD_RE);
            if (cm) info.cwd = decodeJsonStr(cm[1]);
          }
          return;
        }

        let entry: any;
        try { entry = JSON.parse(line); } catch { return; }
        if (!info.cwd && typeof entry.cwd === 'string' && entry.cwd) info.cwd = entry.cwd;
        if (entry.type === 'summary' && !summaryLabel) summaryLabel = usableTitle(entry.summary);
        else if (entry.type === 'custom-title' && !customTitle) customTitle = usableTitle(entry.customTitle);
        else if (entry.type === 'last-prompt' && !lastPrompt) lastPrompt = usableTitle(entry.lastPrompt);
        else if (entry.type === 'user' && !entry.isSidechain && !entry.isMeta && !firstUser) {
          const c = entry.message?.content;
          let text = '';
          if (typeof c === 'string') text = c;
          else if (Array.isArray(c)) {
            const tb = c.find((b: any) => b?.type === 'text' && b.text);
            if (tb) text = tb.text;
          }
          const t = usableTitle(text);
          if (t) firstUser = t;
        }
      };

      while (scanned < MAX_SCAN) {
        const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, MAX_SCAN - scanned), null);
        if (n <= 0) break;
        scanned += n;
        const raw = decoder.write(buf.subarray(0, n));
        // cwd 可能在一条几百 KB 的 base64 行末尾，用带重叠的滑动窗口在原始文本上匹配
        const combined = tail + raw;
        if (!info.cwd) {
          const cm = combined.match(CWD_RE);
          if (cm) info.cwd = decodeJsonStr(cm[1]);
        }
        tail = combined.slice(-2048);

        pending += raw;
        let idx: number;
        while ((idx = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, idx).replace(/\r$/, '');
          pending = pending.slice(idx + 1);
          processLine(line);
        }

        // cwd 与标题都有了就提前结束（summary/custom-title 紧跟首条消息，新会话没有则看前 20 行）
        if (info.cwd && (summaryLabel || customTitle || firstUser)) {
          if ((summaryLabel || customTitle) && lineCount >= 2) break;
          if (lineCount >= 20) break;
        }
      }
      if (pending) processLine(pending.replace(/\r$/, ''));
      info.label = customTitle || summaryLabel || firstUser || lastPrompt || '';
      info.labelSource = customTitle ? 'custom'
        : summaryLabel ? 'tool'
        : (firstUser || lastPrompt) ? 'first_message'
        : '';
    } catch {
      return info;
    } finally {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
    return info;
  }

  async loadMessages(session: SessionInfo): Promise<SerializedMessage[]> {
    const file = this.bySession.get(session.id) || this.findFile(session.id);
    if (!file || !fs.existsSync(file)) return [];
    try {
      const raw = fs.readFileSync(file, 'utf-8');
      const out: SerializedMessage[] = [];
      for (const line of raw.split('\n')) {
        if (!line) continue;
        let entry: any;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.type !== 'user' && entry?.type !== 'assistant') continue;
        if (entry.isSidechain || entry.isMeta) continue; // 子代理转写 / 系统注入的 meta 行跳过
        const rawMsg = entry.message;
        if (!rawMsg) continue;
        const role = entry.type === 'assistant' ? 'assistant' : 'user';
        const timestamp = Date.parse(rawMsg.timestamp || entry.timestamp) || Date.now();
        const content = rawMsg.content;
        const textParts: string[] = [];
        let thinking = '';
        const tools: SerializedMessage['tools'] = [];
        if (typeof content === 'string') {
          textParts.push(content);
        } else if (Array.isArray(content)) {
          for (const block of content) {
            switch (block.type || '') {
              case 'text':
                if (block.text) textParts.push(block.text);
                break;
              case 'thinking':
                thinking = (thinking ? thinking + '\n' : '') + (block.thinking || '');
                break;
              case 'tool_use':
                tools.push({ name: block.name || '', args: JSON.stringify(block.input || {}), status: 'done' });
                break;
              // tool_result 不采集（结果挂在后续 user 行）
            }
          }
        }
        if (!textParts.length && !thinking && !tools.length) continue;
        out.push({
          role,
          content: textParts.join('\n'),
          thinking: thinking || undefined,
          tools: tools.length ? tools : undefined,
          timestamp,
        });
      }
      return out;
    } catch (e) {
      LOG('loadMessages error:', e);
      return [];
    }
  }

  /** 轻探针：mtime 在窗口内的 jsonl（文件名即 sessionId），stat 级成本 */
  async probe(): Promise<Map<string, ProbeSignal>> {
    const out = new Map<string, ProbeSignal>();
    const root = this.projectsRoot();
    if (!fs.existsSync(root)) return out;
    const cutoff = Date.now() - 10 * 60_000;
    try {
      for (const encoded of fs.readdirSync(root)) {
        const dirPath = path.join(root, encoded);
        let files: string[];
        try {
          files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
        } catch {
          continue;
        }
        for (const f of files) {
          const full = path.join(dirPath, f);
          let stat: fs.Stats;
          try {
            stat = fs.statSync(full);
          } catch {
            continue;
          }
          if (stat.mtimeMs > cutoff) {
            out.set(f.replace(/\.jsonl$/, ''), { ts: stat.mtimeMs });
          }
        }
      }
    } catch (e) {
      LOG('probe error:', e);
    }
    return out;
  }

  private findFile(sessionId: string): string | null {
    const root = this.projectsRoot();
    if (!fs.existsSync(root)) return null;
    try {
      for (const encoded of fs.readdirSync(root)) {
        const candidate = path.join(root, encoded, `${sessionId}.jsonl`);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch { /* ignore */ }
    return null;
  }

  async dispose(): Promise<void> {
    this.cache.clear();
    this.bySession.clear();
  }
}
