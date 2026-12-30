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

/** 会话来源：cli = 终端 / CLI 转录（~/.claude/projects）；desktop = Claude 桌面端 App（agent 模式）会话 */
type SourceKind = 'cli' | 'desktop';

interface SessionSource {
  file: string;
  kind: SourceKind;
}

/** Claude 桌面端 App（agent 模式）的一支会话（local_<uuid>.json → <uuid>/audit.jsonl） */
interface DesktopSessionInfo {
  id: string;
  metaFile: string;
  auditFile: string;
  label: string;
  projectDir: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  /** 桌面端会话对应的 CLI 会话 id（若它同时写了 ~/.claude/projects 的 jsonl，走桌面端这一份避免重复采集） */
  cliSessionId: string;
}

/**
 * claude-code 采集：
 *  1) 终端 / CLI：扫 ~/.claude/projects/<encoded-dir>/*.jsonl（cwd/标题从文件头部提取，消息自包含解析 JSONL）；
 *  2) Claude 桌面端 App（Claude-3p / Claude，agent 模式）：扫
 *       macOS   ~/Library/Application Support/Claude-3p/local-agent-mode-sessions/<thread>/<group>/local_<uuid>.json
 *       Windows %LOCALAPPDATA%\Claude-3p\local-agent-mode-sessions\...
 *     local_<uuid>.json 是会话元信息（title / userSelectedFolders / createdAt / lastActivityAt），
 *     对话正文在同级 <uuid>/audit.jsonl（type=user/assistant 的 message 与 CLI 转录同构）。
 *     macOS 桌面端 App 的 Claude Code 页会话索引（claude-code-sessions）里没有正文，不在此列。
 */
export class ClaudeCodeCollector implements HubCollector {
  readonly tool = 'claude-code';
  /** 手动指定的源目录（设置里 override，最优先候选） */
  private readonly overridePath?: string;
  private readonly cache = new Map<string, { mtimeMs: number; size: number; info: ClaudeFileInfo }>();
  /** sessionId → 源文件 + 来源类型（loadMessages 用） */
  private readonly bySession = new Map<string, SessionSource>();
  /** 桌面端 local_*.json 的元信息缓存（mtime+size 不变不重复 parse） */
  private readonly desktopCache = new Map<string, { mtimeMs: number; size: number; info: DesktopSessionInfo | null }>();

  constructor(sourcePath?: string) {
    this.overridePath = sourcePath?.trim() || undefined;
  }

  /** 源目录存在性检测（同步、廉价）：供采集/探针轮跳过未安装的工具 */
  sourceStatus(): { installed: boolean; path: string } {
    const root = this.projectsRoot();
    if (fs.existsSync(root)) return { installed: true, path: root };
    const droot = this.desktopRoots().find((p) => fs.existsSync(p));
    if (droot) return { installed: true, path: droot };
    return { installed: false, path: root };
  }

  private projectsRoot(): string {
    return this.overridePath || path.join(os.homedir(), '.claude', 'projects');
  }

  /** Claude 桌面端 App 的 agent 模式会话根目录候选（按平台；存在即用） */
  private desktopRoots(): string[] {
    const home = os.homedir();
    if (process.platform === 'darwin') {
      return [
        path.join(home, 'Library', 'Application Support', 'Claude-3p', 'local-agent-mode-sessions'),
        path.join(home, 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions'),
      ];
    }
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
      return [
        path.join(local, 'Claude-3p', 'local-agent-mode-sessions'),
        path.join(local, 'Claude', 'local-agent-mode-sessions'),
        path.join(roaming, 'Claude-3p', 'local-agent-mode-sessions'),
        path.join(roaming, 'Claude', 'local-agent-mode-sessions'),
      ];
    }
    return [
      path.join(home, '.config', 'Claude-3p', 'local-agent-mode-sessions'),
      path.join(home, '.config', 'Claude', 'local-agent-mode-sessions'),
    ];
  }

  async listAll(): Promise<SessionInfo[]> {
    const out: SessionInfo[] = [];
    const desktopSessions = this.listDesktopSessions();
    // 桌面端会话如果同时在 ~/.claude/projects 留了 CLI 转录（同 cliSessionId），只采桌面端那份
    const desktopCliIds = new Set(desktopSessions.map((d) => d.cliSessionId).filter(Boolean));
    const root = this.projectsRoot();
    if (fs.existsSync(root)) {
      let dirs: string[] = [];
      try {
        dirs = fs.readdirSync(root);
      } catch {
        dirs = [];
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
          if (desktopCliIds.has(sessionId)) continue; // 桌面端已采（同一会话）
          this.bySession.set(sessionId, { file: full, kind: 'cli' });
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
    }
    // Claude 桌面端 App（agent 模式）会话：与 CLI 会话共用 tool=claude-code，id 用 local_<uuid> 避免撞车
    for (const d of desktopSessions) {
      this.bySession.set(d.id, { file: d.auditFile, kind: 'desktop' });
      out.push({
        id: d.id,
        file: d.auditFile,
        label: d.label,
        labelSource: d.label ? 'tool' : '',
        messageCount: 0,
        createdAt: new Date(d.createdAt).toISOString(),
        updatedAt: new Date(d.updatedAt).toISOString(),
        projectDir: d.projectDir,
        archived: d.archived,
      });
    }
    return out;
  }

  // ========== Claude 桌面端 App（agent 模式）会话 ==========

  /** 枚举所有桌面端会话（<root>/<thread>/<group>/local_<uuid>.json） */
  private listDesktopSessions(): DesktopSessionInfo[] {
    const out: DesktopSessionInfo[] = [];
    const seen = new Set<string>();
    for (const root of this.desktopRoots()) {
      if (!fs.existsSync(root)) continue;
      this.walkDesktopSessions(root, 0, out, seen);
    }
    return out;
  }

  private walkDesktopSessions(dir: string, depth: number, out: DesktopSessionInfo[], seen: Set<string>): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 3) this.walkDesktopSessions(full, depth + 1, out, seen);
        continue;
      }
      if (!/^local_[0-9a-fA-F-]+\.json$/.test(e.name)) continue;
      const info = this.readDesktopInfo(full);
      if (!info || seen.has(info.id)) continue;
      seen.add(info.id);
      out.push(info);
    }
  }

  /** 读一条 local_<uuid>.json：标题 / 项目目录 / 时间；正文在 <uuid>/audit.jsonl（不存在则跳过） */
  private readDesktopInfo(metaFile: string): DesktopSessionInfo | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(metaFile);
    } catch {
      return null;
    }
    const cached = this.desktopCache.get(metaFile);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.info;

    let info: DesktopSessionInfo | null = null;
    try {
      const rec = JSON.parse(fs.readFileSync(metaFile, 'utf-8'));
      const uuid = String(rec?.sessionId || '').replace(/^local_/, '')
        || path.basename(metaFile).replace(/^local_/, '').replace(/\.json$/, '');
      if (uuid) {
        // 正文目录以 uuid 前 8 位命名（如 .../00000000/cda99274/audit.jsonl）；也兼容完整 uuid 目录名
        const auditCandidates = [
          path.join(path.dirname(metaFile), uuid.slice(0, 8), 'audit.jsonl'),
          path.join(path.dirname(metaFile), uuid, 'audit.jsonl'),
        ];
        const auditFile = auditCandidates.find((p) => fs.existsSync(p));
        if (auditFile) {
          const folders = Array.isArray(rec?.userSelectedFolders)
            ? rec.userSelectedFolders.filter((s: any) => typeof s === 'string' && s.trim())
            : [];
          let updatedAt = Number(rec?.lastActivityAt) || stat.mtimeMs;
          try {
            const astat = fs.statSync(auditFile);
            if (astat.mtimeMs > updatedAt) updatedAt = astat.mtimeMs;
          } catch { /* 用元信息里的时间 */ }
          info = {
            id: `local_${uuid}`,
            metaFile,
            auditFile,
            label: String(rec?.title || rec?.initialMessage || '').replace(/\s+/g, ' ').trim().slice(0, 60),
            projectDir: String(folders[0] || rec?.cwd || ''),
            createdAt: Number(rec?.createdAt) || stat.birthtimeMs || stat.mtimeMs,
            updatedAt,
            archived: !!rec?.isArchived,
            cliSessionId: String(rec?.cliSessionId || ''),
          };
        }
      }
    } catch {
      info = null;
    }
    this.desktopCache.set(metaFile, { mtimeMs: stat.mtimeMs, size: stat.size, info });
    return info;
  }

  /**
   * 解析桌面端 audit.jsonl（type=user/assistant 的 message 与 CLI 转录同构）。
   * 同一条 assistant 回复可能按流式拆成多行写入（同一 message.id、每行只带一个 content block）：
   * 按 message.id 合并成一条并去重，避免同一条回复被拆成多条、内容重复。
   */
  private loadDesktopMessages(file: string): SerializedMessage[] {
    try {
      const raw = fs.readFileSync(file, 'utf-8');
      const out: SerializedMessage[] = [];
      interface DesktopAcc {
        msg: SerializedMessage;
        texts: string[];
        thinking: string[];
        tools: { name: string; args: string }[];
        seen: Set<string>;
      }
      const accs = new Map<string, DesktopAcc>();

      const appendBlock = (acc: DesktopAcc, block: any) => {
        switch (block?.type || '') {
          case 'text': {
            const t = String(block.text || '');
            if (!t) break;
            const k = `t:${t}`;
            if (!acc.seen.has(k)) { acc.seen.add(k); acc.texts.push(t); }
            break;
          }
          case 'thinking': {
            const t = String(block.thinking || '');
            if (!t) break;
            const k = `k:${t}`;
            if (!acc.seen.has(k)) { acc.seen.add(k); acc.thinking.push(t); }
            break;
          }
          case 'tool_use': {
            const name = String(block.name || '');
            const args = JSON.stringify(block.input || {});
            const k = `u:${block.id || `${name}|${args}`}`;
            if (!acc.seen.has(k)) { acc.seen.add(k); acc.tools.push({ name, args }); }
            break;
          }
          // tool_result 不采集（结果挂在后续 user 行）
        }
      };

      for (const line of raw.split('\n')) {
        if (!line) continue;
        let entry: any;
        try { entry = JSON.parse(line); } catch { continue; }
        const type = entry?.type;
        if (type !== 'user' && type !== 'assistant') continue;
        const rawMsg = entry.message;
        if (!rawMsg) continue;
        const content = rawMsg.content;
        const timestamp = Date.parse(entry.timestamp || rawMsg.timestamp) || Date.now();

        if (type === 'user') {
          const textParts: string[] = [];
          if (typeof content === 'string') textParts.push(content);
          else if (Array.isArray(content)) {
            for (const b of content) if (b?.type === 'text' && b.text) textParts.push(String(b.text));
          }
          if (!textParts.length) continue;
          out.push({ role: 'user', content: textParts.join('\n'), timestamp });
          continue;
        }

        // assistant：同一条 message.id 的流式多行合并
        const key = String(rawMsg.id || entry.uuid || `line-${out.length}`);
        let acc = accs.get(key);
        if (!acc) {
          const msg: SerializedMessage = { role: 'assistant', content: '', timestamp };
          acc = { msg, texts: [], thinking: [], tools: [], seen: new Set<string>() };
          accs.set(key, acc);
          out.push(msg);
        } else if (timestamp < acc.msg.timestamp) {
          acc.msg.timestamp = timestamp;
        }
        if (typeof content === 'string') {
          appendBlock(acc, { type: 'text', text: content });
        } else if (Array.isArray(content)) {
          for (const block of content) appendBlock(acc, block);
        }
      }

      for (const acc of accs.values()) {
        acc.msg.content = acc.texts.join('\n');
        acc.msg.thinking = acc.thinking.length ? acc.thinking.join('\n') : undefined;
        if (acc.tools.length) {
          acc.msg.tools = acc.tools.map((t) => ({ name: t.name, args: t.args, status: 'done' }));
        }
      }
      return out.filter((m) => m.content || m.thinking || m.tools?.length);
    } catch (e) {
      LOG('loadDesktopMessages error:', e);
      return [];
    }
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
    const src = this.bySession.get(session.id) || this.findSessionSource(session.id);
    if (!src || !fs.existsSync(src.file)) return [];
    if (src.kind === 'desktop') return this.loadDesktopMessages(src.file);
    try {
      const raw = fs.readFileSync(src.file, 'utf-8');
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

  /** 轻探针：mtime 在窗口内的 jsonl / 桌面端 audit.jsonl（文件名即 sessionId），stat 级成本 */
  async probe(): Promise<Map<string, ProbeSignal>> {
    const out = new Map<string, ProbeSignal>();
    const root = this.projectsRoot();
    const cutoff = Date.now() - 10 * 60_000;
    if (fs.existsSync(root)) {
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
    }
    // 桌面端 agent 模式会话：audit.jsonl 的 mtime 即活动心跳
    for (const d of this.listDesktopSessions()) {
      try {
        const st = fs.statSync(d.auditFile);
        if (st.mtimeMs > cutoff) out.set(d.id, { ts: st.mtimeMs });
      } catch { /* 文件消失忽略 */ }
    }
    return out;
  }

  private findSessionSource(sessionId: string): SessionSource | null {
    const cli = this.findFile(sessionId);
    if (cli) return { file: cli, kind: 'cli' };
    const d = this.listDesktopSessions().find((x) => x.id === sessionId);
    return d ? { file: d.auditFile, kind: 'desktop' } : null;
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
    this.desktopCache.clear();
  }
}
