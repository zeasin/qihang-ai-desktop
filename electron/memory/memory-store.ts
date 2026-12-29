/**
 * 记忆存储（memory-store.ts）—— 记忆的唯一数据层（MCP 工具 / 记忆蒸馏 / 知识库页 / 启动迁移都只调这里）
 *
 * 存储分层（2026-12-18 二次拍板：记忆只存文件一份权威，不再写 SQLite）：
 *   - 用户级记忆 → 笔记库「qihang-work/用户记忆.md」，## 名称 分节，写=整节替换；
 *   - 项目级长期记忆（memory_write）→ 笔记库「qihang-work/项目记忆/<项目名>.md」，一条记忆一节（时间戳+agent）；
 *   - 项目级过程记忆（memory_note 随手记 / memory_handoff 交接摘要）→ 笔记库「qihang-work/过程记忆/<项目名>.md」，
 *     同一套「## 名称（时间 [agent]）」分节追加，与长期记忆只是目录不同；
 *   - 全局活动时间线 / 项目盘点 → 直接扫描「过程记忆」md 文件（不再存 SQLite；
 *     旧 pm_entries / pm_activity 表已废弃并在启动时 DROP）。
 *
 * 路径归一对齐 Java 版 RootPaths：Windows 盘符路径统一小写正斜杠，保证迁移数据路径无缝沿用。
 * md 写入全部在主进程内串行执行（node:http stateless 每请求处理完才返回），无并发窗口。
 */
import * as fs from 'fs';
import * as path from 'path';
import { q, qOne, run } from '../services/database';
import * as agentPrefs from '../services/agent-prefs';
import { MEMORY_DIR, PROCESS_DIR, USER_MEMORY_FILE } from '../radar/note-layout';
import logger from '../services/logger';

/** 笔记库里的记忆目录与用户记忆文件，常量收口在 note-layout */
const PROJECT_MEMORY_DIR = MEMORY_DIR;
const PROCESS_MEMORY_DIR = PROCESS_DIR;
/** 工具内部写入用的固定名称（对齐 Java 版 MemoryStore） */
export const NOTE_NAME = '随手记';
export const HANDOFF_NAME = '交接摘要';

// ---- 路径归一（对齐 Java 版 RootPaths，迁移数据路径口径一致） ----

export function normalizeRoot(projectRoot: string): string {
  const s = String(projectRoot || '').trim();
  if (!s) throw new Error('projectRoot 不能为空：请传入当前项目的根目录绝对路径');
  if (/^[a-zA-Z]:[\\/]/.test(s)) return s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return path.resolve(s).replace(/\\/g, '/');
}

export function projectName(canonicalRoot: string): string {
  const s = canonicalRoot.replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.substring(i + 1) : s;
}

/** Windows 文件名非法字符替换（项目名可能含 : 等） */
function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_');
}

/** 本地时间 'YYYY-MM-DD HH:mm'（禁 toISOString，项目硬约束） */
export function fmtLocal(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function notesRoot(): string {
  const r = agentPrefs.root();
  if (!r) throw new Error('还没有笔记库项目：先到「笔记库」添加一个项目，记忆文件会落在它的根目录');
  return r;
}

// ---- md 分节解析（## 名称（时间 [agent]） → 内容到下一个 ##） ----

export interface MdSection { name: string; meta: string; content: string; startLine: number; }

export function parseSections(raw: string): MdSection[] {
  const lines = raw.split(/\r?\n/);
  const sections: MdSection[] = [];
  let cur: MdSection | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (cur) {
      while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
      cur.content = buf.join('\n');
      sections.push(cur);
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const m = /^## (.+)$/.exec(lines[i].trim());
    if (m) {
      flush();
      // 「名称（2026-12-15 14:30 [agent]）」→ 名称 + 元信息
      const hm = /^(.*?)（([^（）]*)）$/.exec(m[1].trim());
      cur = hm ? { name: hm[1].trim(), meta: hm[2].trim(), content: '', startLine: i + 1 } : { name: m[1].trim(), meta: '', content: '', startLine: i + 1 };
      buf = [];
    } else if (cur) {
      buf.push(lines[i]);
    }
  }
  flush();
  return sections;
}

function preview(content: string, maxLines = 8): string {
  const lines = (content || '').split('\n');
  const end = lines.length;
  const take = Math.min(end, maxLines);
  if (!take) return '（空）';
  let out = lines.slice(0, take).map((l) => l.replace(/\s+$/, '')).join('\n');
  if (end > take) out += `\n…（共 ${end} 行）`;
  return out;
}

// ---- 记忆目录与分节文件（项目长期记忆 / 过程记忆同一套分节格式） ----

/** 笔记库内记忆目录（不存在则建） */
function memoryDirOf(dirRel: string): string {
  const root = notesRoot();
  const dir = path.join(root, dirRel);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 笔记库 qihang-work/项目记忆 目录（不存在则建） */
function projectMemoryDir(): string {
  return memoryDirOf(PROJECT_MEMORY_DIR);
}

/** 笔记库 qihang-work/过程记忆 目录（不存在则建） */
function processMemoryDir(): string {
  return memoryDirOf(PROCESS_MEMORY_DIR);
}

function projectMemoryFile(canonRoot: string): string {
  const dir = projectMemoryDir();
  const file = path.join(dir, safeFileName(projectName(canonRoot)) + '.md');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file,
      `# 项目记忆 — ${projectName(canonRoot)}\n\n`
      + `> 项目根：${canonRoot}\n`
      + `> 各 AI 工具经记忆 MCP 写入的长期项目记忆：一条记忆一节（同名不覆盖，按时间都保留），\n`
      + `> 可直接在 Obsidian / 笔记库里编辑，删除分节即删除该条记忆。\n`,
      'utf-8');
    logger.info('[MemoryStore] 已创建项目记忆文件: %s', file);
  }
  return file;
}

/** 追加一条记忆分节（同名不覆盖，文件追加序=旧→新）；ts 可指定（存量迁移保留原始时间） */
function appendEntryToFile(file: string, name: string, content: string, agent: string, ts = fmtLocal()): string {
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  const base = raw.replace(/\s*$/, '');
  const block = `## ${name}（${ts}${agent ? ` [${agent}]` : ''}）\n\n${content}\n`;
  fs.writeFileSync(file, (base ? base + '\n\n' : '') + block, 'utf-8');
  return ts;
}

function appendProjectEntry(canonRoot: string, name: string, content: string, agent: string): string {
  const file = projectMemoryFile(canonRoot);
  const ts = appendEntryToFile(file, name, content, agent);
  return `已记录「${name}」（${ts}，笔记库 ${PROJECT_MEMORY_DIR}/${path.basename(file)}）`;
}

/**
 * 按项目名直接追加一条记忆（知识库页「手动补充/蒸馏记忆」用，不走 projectRoot 归一）：
 * 文件名 = sanitize(项目名)，文件不存在时按 MCP 写入同款模板建头。返回成功提示文案。
 */
export function addProjectEntryByName(project: string, name: string, content: string, agent = ''): string {
  const p = safeFileName(String(project || '').trim());
  if (!p) throw new Error('项目名不能为空');
  const n = String(name || '').trim().slice(0, 100);
  if (!n) throw new Error('记忆名称不能为空');
  const file = path.join(projectMemoryDir(), p + '.md');
  return appendEntryToFile(file, n, String(content ?? '').trim() || '（无内容）', String(agent || '').trim());
}

/** 读指定项目（按项目名）的记忆分节（知识库展示与蒸馏去重用）；无文件返回 [] */
export function projectMemorySections(project: string): MdSection[] {
  const p = safeFileName(String(project || '').trim());
  if (!p) return [];
  try {
    const file = path.join(notesRoot(), PROJECT_MEMORY_DIR, p + '.md');
    if (!fs.existsSync(file)) return [];
    return parseSections(fs.readFileSync(file, 'utf-8'));
  } catch (e: any) { logger.warn('[MemoryStore] 读项目记忆失败: %s', e?.message || e); return []; }
}

function readProjectSections(canonRoot: string): MdSection[] {
  const file = projectMemoryFile(canonRoot);
  if (!fs.existsSync(file)) return [];
  try { return parseSections(fs.readFileSync(file, 'utf-8')); }
  catch (e: any) { logger.warn('[MemoryStore] 读项目记忆失败: %s', e.message); return []; }
}

// ---- 用户级记忆（笔记库根 用户记忆.md） ----

function userMemoryFile(): string {
  const root = notesRoot();
  const file = path.join(root, USER_MEMORY_FILE);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file,
      `# 用户记忆\n\n`
      + `> 用户级全局记忆（跨所有项目、所有 agent 共享）：我是谁、偏好、常用环境等。\n`
      + `> 各 AI 工具经记忆 MCP 读写：同名写入=整节替换，可直接在 Obsidian / 笔记库里编辑。\n`,
      'utf-8');
    logger.info('[MemoryStore] 已创建用户记忆文件: %s', file);
  }
  return file;
}

// ---- 过程记忆（笔记库 过程记忆/<项目名>.md，与长期记忆同一套「## 名称（时间 [agent]）」分节） ----

/** 过程记忆文件（不存在则按模板建头）；返回绝对路径 */
function processMemoryFile(canonRoot: string): string {
  const dir = processMemoryDir();
  const file = path.join(dir, safeFileName(projectName(canonRoot)) + '.md');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file,
      `# 过程记忆 — ${projectName(canonRoot)}\n\n`
      + `> 项目根：${canonRoot}\n`
      + `> 随手记（memory_note）与会话交接摘要（memory_handoff）：一条一节，按时间追加（同名不覆盖），可直接在笔记库中编辑。\n`,
      'utf-8');
    logger.info('[MemoryStore] 已创建过程记忆文件: %s', file);
  }
  return file;
}

function readProcessSections(canonRoot: string): MdSection[] {
  const file = processMemoryFile(canonRoot);
  if (!fs.existsSync(file)) return [];
  try { return parseSections(fs.readFileSync(file, 'utf-8')); }
  catch (e: any) { logger.warn('[MemoryStore] 读过程记忆失败: %s', e.message); return []; }
}

/** 过程记忆小节筛选 + 时间倒序（meta 形如「2026-12-18 10:00 [agent]」，字符串倒序即时间倒序） */
function procSectionsNewestFirst(canonRoot: string, name?: string): MdSection[] {
  return readProcessSections(canonRoot)
    .filter((s) => !name || s.name === name)
    .sort((a, b) => (a.meta < b.meta ? 1 : a.meta > b.meta ? -1 : 0));
}

// ---- 11 个工具的实现（签名对齐 Java 版 MemoryStore / ActivityRegistry） ----

export function memoryWrite(projectRoot: string, name: string, content: string): string {
  const n = String(name || '').trim();
  if (!n) throw new Error('name 不能为空：给这条记忆起个名字，如 登录模块坑 / 接口约定 / 2026-10 架构决策');
  const canon = normalizeRoot(projectRoot);
  return appendProjectEntry(canon, n.slice(0, 100), String(content ?? '（无内容）').trim() || '（无内容）', '');
}

export function memoryRead(projectRoot: string, name?: string): string {
  const canon = normalizeRoot(projectRoot);
  const n = String(name || '').trim();
  if (!n) return memoryOverview(projectRoot);
  // 长期记忆 + 过程记忆都在笔记库：合并后按小节时间新→旧
  const hits = [
    ...readProjectSections(canon).filter((s) => s.name === n),
    ...procSectionsNewestFirst(canon, n),
  ].sort((a, b) => (a.meta < b.meta ? 1 : a.meta > b.meta ? -1 : 0));
  if (!hits.length) {
    return `（没有名为 "${n}" 的记忆，用 memory_overview 查看全部）`;
  }
  const parts: string[] = [`记忆「${n}」共 ${hits.length} 条（新→旧）：`];
  for (const s of hits) parts.push(`\n## ${s.meta || ''}\n\n${s.content}`);
  return parts.join('\n').replace(/\s+$/, '');
}

export function memoryOverview(projectRoot: string): string {
  const canon = normalizeRoot(projectRoot);
  const sb: string[] = [`项目：${canon}（长期记忆/过程记忆都在笔记库 qihang-work/，文件即权威）`];
  // 长期记忆分组：同名多条只显示最新预览
  const byName = new Map<string, MdSection[]>();
  for (const s of readProjectSections(canon)) {
    if (!byName.has(s.name)) byName.set(s.name, []);
    byName.get(s.name)!.push(s);
  }
  if (!byName.size) sb.push('\n（该项目还没有任何长期记忆。首次 memory_write 时自动建立。）');
  for (const [name, list] of byName) {
    const latest = list[list.length - 1];
    sb.push(`\n===== ${name}（${list.length} 条，最新 ${latest.meta || ''}）=====\n${preview(latest.content)}`);
    if (list.length > 1) sb.push(`…（另有 ${list.length - 1} 条更早记录，用 memory_read("${name}") 查看）`);
  }
  // 过程记忆分组（随手记/交接摘要）：同名多条只显示最新一条
  const procByName = new Map<string, MdSection[]>();
  for (const s of readProcessSections(canon)) {
    if (!procByName.has(s.name)) procByName.set(s.name, []);
    procByName.get(s.name)!.push(s);
  }
  for (const [name, list] of procByName) {
    const latest = procByNameNewest(list);
    sb.push(`\n===== ${name}（${list.length} 条过程记录，最新 ${latest.meta || ''}）=====\n${preview(latest.content)}`);
    if (list.length > 1) sb.push(`…（另有 ${list.length - 1} 条更早记录，用 memory_read("${name}") 查看）`);
  }
  return sb.join('\n');
}

/** 取一组小节里时间最新的一条（meta 字符串比较即可，格式固定） */
function procByNameNewest(list: MdSection[]): MdSection {
  return [...list].sort((a, b) => (a.meta < b.meta ? 1 : a.meta > b.meta ? -1 : 0))[0];
}

export function memorySearch(projectRoot: string, keyword: string): string[] {
  const canon = normalizeRoot(projectRoot);
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) return [];
  const hits: string[] = [];
  // 长期记忆 + 过程记忆全文（都在笔记库 md 里）
  for (const s of [...readProjectSections(canon), ...readProcessSections(canon)]) {
    const lines = s.content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(kw)) {
        hits.push(`${s.name}:${i + 1}: ${lines[i].trim()}`);
        if (hits.length >= 50) return hits;
      }
    }
  }
  return hits;
}

export function memoryNote(projectRoot: string, content: string, agent?: string): string {
  const canon = normalizeRoot(projectRoot);
  const who = String(agent || '').trim();
  const ts = appendEntryToFile(processMemoryFile(canon), NOTE_NAME,
    String(content ?? '（无内容）').trim() || '（无内容）', who);
  return `笔记已记录（${ts} by ${who || 'unknown'}，笔记库 ${PROCESS_MEMORY_DIR}/${projectName(canon)}.md）`;
}

export function memoryNotesRecent(projectRoot: string, limit?: number): string[] {
  const canon = normalizeRoot(projectRoot);
  const n = Math.max(1, Math.min(limit || 20, 100));
  return procSectionsNewestFirst(canon, NOTE_NAME)
    .slice(0, n)
    .map((s) => `[${s.meta}] ${s.content}`);
}

export function memoryHandoff(projectRoot: string, done: string, next: string, agent?: string): string {
  const canon = normalizeRoot(projectRoot);
  const who = String(agent || '').trim() || 'unknown';
  // 小节内部用 ### 标题：## 是分节边界，不能被交接内容打断
  const text = `### 已完成\n\n${String(done ?? '').trim() || '（无内容）'}\n\n### 接下来\n\n${String(next ?? '').trim() || '（无内容）'}`;
  const ts = appendEntryToFile(processMemoryFile(canon), HANDOFF_NAME, text, who);
  return `交接完成：交接摘要已记录（${projectName(canon)}，过程记忆 ${ts}）。`;
}

/** 解析分节 meta（形如「2026-12-18 10:00 [agent]」）为时间与 agent */
function parseMeta(meta: string): { ts: string; agent: string } {
  const m = /^(.*?)(?:\s*\[([^\]]*)\])?$/.exec(String(meta || '').trim());
  return { ts: (m?.[1] || '').trim(), agent: (m?.[2] || '').trim() };
}

/** 从交接摘要内容（### 已完成 / ### 接下来）拆出 done 与 next */
function splitHandoff(content: string): { done: string; next: string } {
  const text = String(content || '');
  const iDone = text.search(/^###\s*已完成\s*$/m);
  const iNext = text.search(/^###\s*接下来\s*$/m);
  const cut = (from: number, to: number) => text.slice(from, to).replace(/^###[^\n]*\n?/, '').trim();
  if (iDone >= 0 && iNext > iDone) return { done: cut(iDone, iNext), next: cut(iNext, text.length) };
  if (iDone >= 0) return { done: cut(iDone, text.length), next: '' };
  if (iNext >= 0) return { done: '', next: cut(iNext, text.length) };
  return { done: text.trim(), next: '' };
}

/** 扫描笔记库「过程记忆」目录的全部文件与分节（只读，不创建文件） */
function scanProcessMemory(): Array<{ file: string; root: string; sections: MdSection[] }> {
  const out: Array<{ file: string; root: string; sections: MdSection[] }> = [];
  try {
    const rootDir = agentPrefs.root();
    if (!rootDir) return out;
    const dir = path.join(rootDir, PROCESS_MEMORY_DIR);
    if (!fs.existsSync(dir)) return out;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      let raw = '';
      try { raw = fs.readFileSync(path.join(dir, f), 'utf-8'); } catch { continue; }
      const root = (raw.match(/^>\s*项目根：(.+)$/m)?.[1] || '').trim();
      out.push({ file: f, root, sections: parseSections(raw) });
    }
  } catch { /* 无笔记库：返回空 */ }
  return out;
}

/** 跨项目交接活动时间线（直接读过程记忆 md 里的「交接摘要」分节，新→旧） */
export function recentActivity(limit?: number): any[] {
  const n = Math.max(1, Math.min(limit || 10, 50));
  const events: any[] = [];
  for (const { root, sections } of scanProcessMemory()) {
    for (const sec of sections) {
      if (sec.name !== HANDOFF_NAME) continue;
      const { ts, agent } = parseMeta(sec.meta);
      const { done, next } = splitHandoff(sec.content);
      events.push({ root_path: root, project: root ? projectName(root) : '', agent, done, next, ts });
    }
  }
  events.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return events.slice(0, n);
}

export function projectList(): any[] {
  // 每个项目：最后活跃时间 + 最新交接摘要（done/next）——直接从过程记忆 md 汇总
  const map = new Map<string, any>();
  for (const { file, root, sections } of scanProcessMemory()) {
    if (!sections.length) continue;
    const latest = procByNameNewest(sections);
    const { ts, agent } = parseMeta(latest.meta);
    const handoffs = sections.filter((s) => s.name === HANDOFF_NAME);
    const latestHandoff = handoffs.length ? procByNameNewest(handoffs) : null;
    const { done, next } = latestHandoff ? splitHandoff(latestHandoff.content) : { done: '', next: '' };
    const key = root || file;
    map.set(key, {
      root_path: root,
      project: root ? projectName(root) : '',
      last_activity: ts,
      agent,
      done,
      next,
    });
  }
  return [...map.values()].sort((a, b) => String(b.last_activity).localeCompare(String(a.last_activity)));
}

/** 记忆文件列表（知识库「记忆」页数据源）：解析条目数与最新小节时间 */
export interface MemoryFileInfo {
  name: string;
  rel: string;
  mtimeMs: number;
  entries: number;
  latestMeta: string;
}

/** 列出笔记库某记忆目录（qihang-work/项目记忆 或 过程记忆）下的全部记忆文件 */
export function listMemoryFiles(dirRel: string): MemoryFileInfo[] {
  const out: MemoryFileInfo[] = [];
  const root = agentPrefs.root();
  if (!root || !fs.existsSync(root)) return out;
  const dir = path.join(root, dirRel);
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.md')) continue;
    const abs = path.join(dir, f);
    let st: fs.Stats;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    let entries = 0;
    let latestMeta = '';
    try {
      const sections = parseSections(fs.readFileSync(abs, 'utf-8'));
      entries = sections.length;
      latestMeta = entries ? procByNameNewest(sections).meta : '';
    } catch { /* 解析失败仍列出，条目按 0 */ }
    out.push({
      name: f.replace(/\.md$/i, ''),
      rel: path.relative(root, abs).replace(/\\/g, '/'),
      mtimeMs: st.mtimeMs,
      entries,
      latestMeta,
    });
  }
  return out;
}

// ---- 一次性迁移（幂等）：旧位置 → qihang-work（2026-12-18 拍板「MCP 记忆统一迁入 qihang-work」） ----

/**
 * 把旧顶层的「项目记忆/」与「用户记忆.md」迁入 qihang-work/：
 * rename 幂等（目标同名不覆盖，不丢数据），旧目录搬空即删。
 * 启动时调用一次；agent 每次读写的路径都已指向 qihang-work 新位置。
 */
export function migrateMemoryIntoWork(): { moved: number } {
  let moved = 0;
  try {
    const root = agentPrefs.root();
    if (!root || !fs.existsSync(root)) return { moved: 0 };
    // 项目记忆目录
    const legacyDir = path.join(root, '项目记忆');
    const newDir = path.join(root, PROJECT_MEMORY_DIR);
    if (fs.existsSync(legacyDir) && legacyDir !== newDir) {
      fs.mkdirSync(newDir, { recursive: true });
      for (const f of fs.readdirSync(legacyDir)) {
        const from = path.join(legacyDir, f);
        const to = path.join(newDir, f);
        if (fs.existsSync(to)) continue; // 目标已有同名：保留新位置，旧文件不删
        try { fs.renameSync(from, to); moved++; }
        catch (e: any) { logger.warn('[MemoryStore] 迁移 项目记忆/%s 失败: %s', f, e?.message || e); }
      }
      try { if (fs.readdirSync(legacyDir).length === 0) fs.rmdirSync(legacyDir); } catch { /* 非空保留 */ }
    }
    // 用户记忆文件
    const legacyUser = path.join(root, '用户记忆.md');
    const newUser = path.join(root, USER_MEMORY_FILE);
    if (fs.existsSync(legacyUser) && legacyUser !== newUser && !fs.existsSync(newUser)) {
      fs.mkdirSync(path.dirname(newUser), { recursive: true });
      try { fs.renameSync(legacyUser, newUser); moved++; }
      catch (e: any) { logger.warn('[MemoryStore] 迁移 用户记忆.md 失败: %s', e?.message || e); }
    }
    if (moved) logger.info('[MemoryStore] MCP 记忆文件已迁入 qihang-work：%d 个', moved);
  } catch (e: any) {
    logger.warn('[MemoryStore] 记忆迁移失败: ' + (e?.message || e));
  }
  return { moved };
}

// ---- 一次性迁移（幂等）：SQLite pm_entries → 笔记库过程记忆文件（2026-12-18 二次拍板「记忆只存文件一份」） ----

/** 旧交接摘要正文里的小节降级为 ###：## 是分节边界，留在正文里会把一条交接拆成多个小节 */
function normalizeHandoffContent(text: string): string {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => {
      const t = l.trim();
      if (/^#{1,2}\s*交接摘要\s*$/.test(t)) return '';
      if (/^-\s*(交接时间|交接 Agent)[:：]/.test(t)) return '';
      if (/^##\s*(已完成|接下来)\s*$/.test(t)) return `### ${t.replace(/^##\s*/, '')}`;
      return l;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ProcessMigrateResult {
  ok: boolean;
  entries: number;   // 本次导出到文件的条目数
  files: number;     // 涉及的过程记忆文件数
  skipped?: string;  // 无需迁移/暂不迁移的原因
  error?: string;
}

/**
 * 存量 pm_entries 一次性导出到「qihang-work/过程记忆/<项目名>.md」，导完删表（只留文件一份权威）。
 * 幂等：按「名称 + 小节 meta」去重，即使中途失败重跑也不会重复；没有旧表直接跳过。
 * 没有可用笔记库时不导出也不删表（避免丢数据），下次启动重试。
 */
export function migrateProcessEntriesToFiles(): ProcessMigrateResult {
  const res: ProcessMigrateResult = { ok: false, entries: 0, files: 0 };
  let tableExists = false;
  try {
    tableExists = !!qOne(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pm_entries'`);
  } catch (e: any) {
    return { ...res, error: e?.message || String(e) };
  }
  if (!tableExists) return { ...res, ok: true, skipped: '没有旧表' };

  let rows: any[] = [];
  try { rows = q(`SELECT * FROM pm_entries ORDER BY id ASC`) as any[]; }
  catch (e: any) { return { ...res, error: e?.message || String(e) }; }
  if (!rows.length) {
    try { run('DROP TABLE pm_entries'); } catch { /* 空表删不掉也不影响 */ }
    return { ...res, ok: true, skipped: '旧表为空' };
  }
  if (!agentPrefs.root()) return { ...res, skipped: '没有可用笔记库，暂不迁移（保留旧表）' };

  try {
    const byRoot = new Map<string, any[]>();
    for (const r of rows) {
      const root = normalizeRoot(String(r.root_path || ''));
      if (!byRoot.has(root)) byRoot.set(root, []);
      byRoot.get(root)!.push(r);
    }
    for (const [root, list] of byRoot) {
      const file = processMemoryFile(root);
      const seen = new Set(parseSections(fs.readFileSync(file, 'utf-8')).map((s) => `${s.name}\u0000${s.meta}`));
      for (const r of list) {
        const name = String(r.name || '').trim();
        const ts = String(r.ts || '').trim();
        if (!name || !ts) continue;
        const agent = String(r.agent || '').trim();
        const meta = `${ts}${agent ? ` [${agent}]` : ''}`;
        const key = `${name}\u0000${meta}`;
        if (seen.has(key)) continue;
        const content = name === HANDOFF_NAME
          ? normalizeHandoffContent(String(r.content || ''))
          : String(r.content || '');
        appendEntryToFile(file, name, content, agent, ts);
        seen.add(key);
        res.entries++;
      }
      res.files++;
    }
  } catch (e: any) {
    return { ...res, error: `导出失败（旧表保留）: ${e?.message || e}` };
  }

  try {
    run('DROP TABLE pm_entries');
  } catch (e: any) {
    return { ...res, ok: true, error: `已导出但删表失败: ${e?.message || e}` };
  }
  logger.info('[MemoryStore] pm_entries 已导出到过程记忆文件：%d 条 / %d 个文件，旧表已删除', res.entries, res.files);
  return { ...res, ok: true };
}

// ---- 用户级记忆（用户记忆.md，同名=整节替换） ----

export function userMemoryWrite(name: string, content: string): string {
  const n = String(name || '').trim();
  if (!n) throw new Error('name 不能为空：如 identity(我是谁)/preferences(偏好)/environment(环境)');
  const file = userMemoryFile();
  const text = String(content ?? '').trim() || '（无内容）';
  const raw = fs.readFileSync(file, 'utf-8');
  const lines = raw.split(/\r?\n/);
  // 找同名节：## 名称
  let head = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === `## ${n}`) { head = i; break; }
  }
  const block = [`## ${n}`, '', text];
  let out: string[];
  if (head >= 0) {
    let end = lines.length;
    for (let i = head + 1; i < lines.length; i++) {
      if (lines[i].trim().startsWith('## ')) { end = i; break; }
    }
    out = [...lines.slice(0, head), ...block, ...lines.slice(end)];
  } else {
    out = [...lines, ...block];
  }
  fs.writeFileSync(file, out.join('\n').replace(/\s*$/, '') + '\n', 'utf-8');
  return `用户级记忆已写入：${n}（笔记库 ${USER_MEMORY_FILE}，全局共享）`;
}

export function userMemoryRead(name?: string): string {
  const n = String(name || '').trim();
  const file = userMemoryFile();
  const sections = parseSections(fs.readFileSync(file, 'utf-8'));
  if (!n) {
    if (!sections.length) return '暂无用户级记忆。用 user_memory_write 写入，如：user_memory_write(identity, "我是谁……")。';
    const sb: string[] = [`共 ${sections.length} 条用户级记忆：`];
    for (const s of sections) sb.push(`\n===== ${s.name}${s.meta ? `（${s.meta}）` : ''} =====\n${preview(s.content, 5)}`);
    return sb.join('\n');
  }
  const hit = sections.filter((s) => s.name === n).pop();
  if (!hit) return `用户级记忆不存在: ${n}，可用 user_memory_read() 列出全部`;
  return hit.content;
}
