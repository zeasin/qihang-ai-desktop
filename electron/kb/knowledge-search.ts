/**
 * 知识库 —— 统一全文检索 + 项目记忆档案列表（knowledge-search.ts）
 *
 * 知识库页（/knowledge）的后端聚合层：
 *   - knowledgeSearch(q)：三路并发聚合——笔记（kb FTS5）、外部 AI 会话（radar 库，消息级+会话级
 *     合并去重）、轮次定稿（radar_session_round）。全部同步 SQLite 查询，毫秒级，无 AI 调用。
 *   - listProjectMemories()：项目记忆页数据源（2026-12-18 起以 MCP 记忆为主）——
 *     memories 枚举「qihang-work/项目记忆/*.md」（各 AI 工具经记忆 MCP 沉淀的长期记忆，解析分节计数）；
 *     files 枚举「qihang-work/项目/*.md」蒸馏项目档案（雷达自动生成），从文件头解析覆盖轮数与更新时间。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as db from '../services/database';
import { searchNotes, searchSessions, radarAvailable } from './kb-index';
import { agentRadar } from '../services/agent-radar';
import { MEMORY_SAVE_DIR } from '../radar/radar-project-memory';
import { MEMORY_DIR, SESSIONS_DIR } from '../radar/note-layout';
import { parseFrontmatter, parseTimeline, parseLegacyHead, type LegacyHead } from '../radar/radar-note-save';
import { parseSections } from '../memory/memory-store';
import logger from '../services/logger';

export interface KnowledgeSearchResult {
  ok: boolean;
  error?: string;
  notes: Array<{ absPath: string; project: string; rel: string; title: string; snippet: string; mtimeMs: number; libId: number | null }>;
  sessions: Array<{ tool: string; sessionId: string; title: string; projectDir: string; snippet: string; state: string; updatedAt: number }>;
  rounds: Array<{ tool: string; sessionId: string; title: string; projectDir?: string; roundNo?: number; summary: string; closedAt: number }>;
}

/** 笔记命中 → 定位所属笔记库 id（统一检索点击后带 lib+file 跳笔记视图打开） */
function resolveLibId(absPath: string): number | null {
  try {
    const libs = db.project.list() as Array<{ id: number; dir: string }>;
    for (const l of libs) {
      if (l.dir && absPath.startsWith(path.resolve(l.dir))) return Number(l.id);
    }
  } catch { /* 无笔记库 */ }
  return null;
}

export function knowledgeSearch(q: string): KnowledgeSearchResult {
  const queryStr = String(q || '').trim();
  const empty: KnowledgeSearchResult = { ok: true, notes: [], sessions: [], rounds: [] };
  if (!queryStr) return empty;

  // ① 笔记（FTS5 trigram，短词降级标题 LIKE）
  let notes: KnowledgeSearchResult['notes'] = [];
  try {
    notes = searchNotes(queryStr, 12).hits.map((h) => ({
      absPath: h.absPath, project: h.project, rel: h.rel, title: h.title,
      snippet: h.snippet, mtimeMs: h.mtimeMs, libId: resolveLibId(h.absPath),
    }));
  } catch (e: any) {
    logger.warn('[KnowledgeSearch] 笔记检索失败: %s', e?.message || e);
  }

  // ② 外部 AI 会话（消息级 FTS 命中给片段 + 会话级标题/摘要兜底，同一会话只出一条）
  let sessions: KnowledgeSearchResult['sessions'] = [];
  try {
    if (radarAvailable()) {
      sessions = searchSessions(queryStr, 10).map((s) => ({
        tool: s.tool, sessionId: s.sessionId, title: s.title, projectDir: s.projectDir,
        snippet: s.snippet, state: s.state, updatedAt: s.updatedAt,
      }));
    }
  } catch (e: any) {
    logger.warn('[KnowledgeSearch] 会话检索失败: %s', e?.message || e);
  }

  // ③ 轮次定稿（比原始消息精炼的工作轮摘要卡）
  let rounds: KnowledgeSearchResult['rounds'] = [];
  try {
    if (radarAvailable()) {
      rounds = (agentRadar.searchRounds(queryStr, 8) || []).map((r) => ({
        tool: r.tool, sessionId: r.sessionId, title: r.title, projectDir: r.projectDir,
        roundNo: r.roundNo, summary: r.summary, closedAt: Number(r.closedAt) || 0,
      }));
    }
  } catch (e: any) {
    logger.warn('[KnowledgeSearch] 定稿检索失败: %s', e?.message || e);
  }

  return { ok: true, notes, sessions, rounds };
}

export interface ProjectMemoryFile {
  name: string;        // 项目名（文件名去 .md）
  rel: string;         // 相对默认笔记库的路径（跳笔记打开用）
  mtimeMs: number;
  rounds: number;      // 档案头声明的覆盖轮数（解析不到为 0）
  updatedLabel: string; // 档案头声明的更新日期
}

/** MCP 项目记忆文件（qihang-work/项目记忆/，主列表） */
export interface MemoryFileInfo {
  name: string;        // 项目名（文件名去 .md）
  rel: string;         // 相对默认笔记库的路径（跳笔记打开用）
  mtimeMs: number;
  entries: number;     // 记忆条目数（## 分节数）
  latestMeta: string;  // 最新条目的「时间 [agent]」元信息
}

/** 会话摘要正本文件（qihang-work/会话/*.md，AI 沉淀页「会话摘要」分区） */
export interface SessionFileInfo {
  name: string;        // 会话标题（frontmatter title → 旧格式 `# 标题` → 文件名）
  rel: string;         // 相对默认笔记库的路径（跳笔记打开用）
  mtimeMs: number;
  tool: string;        // 采集工具（trae/codex/...）
  sessionId: string;   // frontmatter id（会话锚点；旧格式文件没有完整 id）
  rounds: number;      // 已定稿轮数（新格式=时间线条目数；旧格式正文即 1 轮）
  updatedLabel: string; // 最后落盘/会话更新时间
}

/**
 * 列会话摘要正本文件：新格式解析 frontmatter + 轮次时间线计数；
 * 旧格式（2026-12-18 结构升级前的存量文件，无 frontmatter/时间线）回退解析
 * 正文头部「工具/项目/会话更新」，正文即唯一一轮定稿——否则列表只能显示「未知工具 · 0 轮」。
 */
export function listSessionFiles(): SessionFileInfo[] {
  const files: SessionFileInfo[] = [];
  let root = '';
  try {
    const lib = db.project.getDefault() || (db.project.list() as any[])[0] || null;
    if (!lib?.dir || !fs.existsSync(lib.dir)) return files;
    root = path.resolve(lib.dir);
  } catch { return files; }
  const dir = path.resolve(root, SESSIONS_DIR);
  try {
    if (!fs.existsSync(dir)) return files;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const abs = path.join(dir, f);
      let st: fs.Stats;
      try { st = fs.statSync(abs); } catch { continue; }
      if (!st.isFile()) continue;
      let fm: Record<string, string> = {};
      let legacy: LegacyHead | null = null;
      let rounds = 0;
      try {
        const raw = fs.readFileSync(abs, 'utf-8');
        const parsed = parseFrontmatter(raw);
        if (parsed) {
          fm = parsed.fm;
          rounds = parseTimeline(raw.slice(parsed.bodyStart)).length;
        } else {
          legacy = parseLegacyHead(raw);
          rounds = legacy.summary ? 1 : 0;
        }
      } catch { /* 读失败仍列出 */ }
      files.push({
        name: String(fm.title || legacy?.title || '').trim() || f.replace(/\.md$/i, ''),
        rel: path.relative(root, abs).replace(/\\/g, '/'),
        mtimeMs: st.mtimeMs,
        tool: String(fm.tool || legacy?.tool || '').trim(),
        sessionId: String(fm.id || '').trim(),
        rounds,
        updatedLabel: String(fm.updated || legacy?.updated || '').trim(),
      });
    }
  } catch (e: any) {
    logger.warn('[KnowledgeSearch] 会话文件列表失败: %s', e?.message || e);
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 项目记忆档案列表：会话摘要（AI 沉淀页首分区）+ MCP 记忆（主）+ 蒸馏项目档案（次） */
export function listProjectMemories(): {
  ok: boolean; libId: number | null; libName: string;
  files: ProjectMemoryFile[]; memories: MemoryFileInfo[]; sessionFiles: SessionFileInfo[]; error?: string;
} {
  let lib: { id: number; name: string; dir: string } | null = null;
  try { lib = db.project.getDefault() || (db.project.list() as any[])[0] || null; } catch { /* 无笔记库 */ }
  if (!lib?.dir || !fs.existsSync(lib.dir)) return { ok: true, libId: null, libName: '', files: [], memories: [], sessionFiles: [] };
  const root = path.resolve(lib.dir);
  const files: ProjectMemoryFile[] = [];
  const memories: MemoryFileInfo[] = [];

  // 主列表：MCP 项目长期记忆（qihang-work/项目记忆/<项目名>.md，一条记忆一节）
  const memDir = path.resolve(root, MEMORY_DIR);
  try {
    if (fs.existsSync(memDir)) {
      for (const f of fs.readdirSync(memDir)) {
        if (!f.endsWith('.md')) continue;
        const abs = path.join(memDir, f);
        let st: fs.Stats;
        try { st = fs.statSync(abs); } catch { continue; }
        if (!st.isFile()) continue;
        let entries = 0;
        let latestMeta = '';
        try {
          const sections = parseSections(fs.readFileSync(abs, 'utf-8'));
          entries = sections.length;
          latestMeta = sections.length ? sections[sections.length - 1].meta : '';
        } catch { /* 解析失败仍列出，条目按 0 */ }
        memories.push({
          name: f.replace(/\.md$/i, ''),
          rel: path.relative(root, abs).replace(/\\/g, '/'),
          mtimeMs: st.mtimeMs,
          entries,
          latestMeta,
        });
      }
    }
  } catch (e: any) {
    return { ok: false, libId: Number(lib.id), libName: lib.name, files: [], memories: [], sessionFiles: [], error: e?.message || String(e) };
  }

  // 次列表：雷达蒸馏项目档案（qihang-work/项目/*.md）
  const dir = path.resolve(root, MEMORY_SAVE_DIR);
  try {
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.md')) continue;
        const abs = path.join(dir, f);
        let st: fs.Stats;
        try { st = fs.statSync(abs); } catch { continue; }
        if (!st.isFile()) continue;
        // 档案头：`> 更新：2026-12-17 · 覆盖最近 12 轮会话定稿…`（蒸馏产出格式，手工改坏就显示 0）
        let rounds = 0;
        let updatedLabel = '';
        try {
          const head = fs.readFileSync(abs, 'utf-8').slice(0, 600);
          const m = head.match(/^>\s*更新：(\d{4}-\d{2}-\d{2})(?:\s*·\s*覆盖最近\s*(\d+)\s*轮)?/m);
          if (m) { updatedLabel = m[1]; rounds = Number(m[2]) || 0; }
        } catch { /* 读失败不影响列表 */ }
        files.push({
          name: f.replace(/\.md$/i, ''),
          rel: path.relative(root, abs).replace(/\\/g, '/'),
          mtimeMs: st.mtimeMs,
          rounds,
          updatedLabel,
        });
      }
    }
  } catch (e: any) {
    return { ok: false, libId: Number(lib.id), libName: lib.name, files: [], memories: [], sessionFiles: [], error: e?.message || String(e) };
  }
  const sessionFiles = listSessionFiles();
  memories.sort((a, b) => b.mtimeMs - a.mtimeMs);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { ok: true, libId: Number(lib.id), libName: lib.name, files, memories, sessionFiles };
}
