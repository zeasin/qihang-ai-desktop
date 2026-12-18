/**
 * 记忆存储（memory-store.ts）
 *
 * 迁移自 mcp4j/ProjectMemory（Java, localhost:8090, 2026-12-15 一步退役），并入 8792 知识库 MCP 服务。
 * 存储分层（拍板 2026-12-15，权威=文件原则）：
 *   - 用户级记忆 → 笔记库「qihang-work/用户记忆.md」（2026-12-18 迁入 qihang-work），## 名称 分节，写=整节替换；
 *   - 项目级记忆（长期知识，同名追加）→ 笔记库「qihang-work/项目记忆/<项目名>.md」，一条记忆一节（时间戳+agent）；
 *   - 随手记（memory_note）/交接摘要（memory_handoff）→ 工作台 SQLite pm_entries（高频追加型过程数据）；
 *   - 全局活动时间线 → SQLite pm_activity（只追加）。
 *
 * 路径归一对齐 Java 版 RootPaths：Windows 盘符路径统一小写正斜杠，保证迁移数据路径无缝沿用。
 * md 写入全部在主进程内串行执行（node:http stateless 每请求处理完才返回），无并发窗口。
 */
import * as fs from 'fs';
import * as path from 'path';
import { q, qOne, run } from '../services/database';
import * as agentPrefs from '../services/agent-prefs';
import { MEMORY_DIR, USER_MEMORY_FILE } from '../radar/note-layout';
import logger from '../services/logger';

/** 笔记库里的记忆目录（qihang-work/项目记忆）与用户记忆文件（qihang-work/用户记忆.md），常量收口在 note-layout */
const PROJECT_MEMORY_DIR = MEMORY_DIR;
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

// ---- 项目级记忆（笔记库 项目记忆/<项目名>.md） ----

/** 笔记库 qihang-work/项目记忆 目录（不存在则建） */
function projectMemoryDir(): string {
  const root = notesRoot();
  const dir = path.join(root, PROJECT_MEMORY_DIR);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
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

/** 追加一条记忆分节（同名不覆盖，文件追加序=旧→新）；返回成功提示文案 */
function appendEntryToFile(file: string, name: string, content: string, agent: string): string {
  const ts = fmtLocal();
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  const base = raw.replace(/\s*$/, '');
  const block = `## ${name}（${ts}${agent ? ` [${agent}]` : ''}）\n\n${content}\n`;
  fs.writeFileSync(file, (base ? base + '\n\n' : '') + block, 'utf-8');
  return `已记录「${name}」（${ts}，笔记库 ${PROJECT_MEMORY_DIR}/${path.basename(file)}）`;
}

function appendProjectEntry(canonRoot: string, name: string, content: string, agent: string): string {
  const file = projectMemoryFile(canonRoot);
  return appendEntryToFile(file, name, content, agent);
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

// ---- SQLite 过程数据（pm_entries / pm_activity，表见 database.ts） ----

function insertEntry(canonRoot: string, name: string, content: string, agent: string): void {
  run(`INSERT INTO pm_entries (root_path, name, content, agent) VALUES (?, ?, ?, ?)`,
    canonRoot, name, content, agent);
}

function entriesOf(canonRoot: string, name?: string, limit = 100): any[] {
  if (name) {
    return q(`SELECT * FROM pm_entries WHERE root_path = ? AND name = ? ORDER BY id DESC LIMIT ?`, canonRoot, name, limit);
  }
  return q(`SELECT * FROM pm_entries WHERE root_path = ? ORDER BY id DESC LIMIT ?`, canonRoot, limit);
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
  // 笔记库 md 分节（文件追加序=旧→新，读时倒序） + SQLite 条目（查询已新→旧）
  const mdHits = readProjectSections(canon).filter((s) => s.name === n).reverse();
  const dbHits = entriesOf(canon, n);
  if (!mdHits.length && !dbHits.length) {
    return `（没有名为 "${n}" 的记忆，用 memory_overview 查看全部）`;
  }
  const parts: string[] = [`记忆「${n}」共 ${mdHits.length + dbHits.length} 条（新→旧）：`];
  for (const row of dbHits) {
    parts.push(`\n## ${row.ts}${row.agent ? ` [${row.agent}]` : ''}\n\n${row.content}`);
  }
  for (const s of mdHits) {
    parts.push(`\n## ${s.meta || ''}\n\n${s.content}`);
  }
  return parts.join('\n').replace(/\s+$/, '');
}

export function memoryOverview(projectRoot: string): string {
  const canon = normalizeRoot(projectRoot);
  const sb: string[] = [`项目：${canon}（长期记忆存笔记库，过程记忆存本地库）`];
  // md 分组：同名多条只显示最新预览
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
  // SQLite 过程数据分组
  const procRows = q(
    `SELECT name, COUNT(*) AS c, MAX(ts) AS latest FROM pm_entries WHERE root_path = ? GROUP BY name ORDER BY MAX(id) DESC`,
    canon) as any[];
  for (const r of procRows) {
    sb.push(`\n===== ${r.name}（${Number(r.c)} 条过程记录，最新 ${r.latest}）=====`);
    const last = entriesOf(canon, r.name, 1)[0];
    if (last) sb.push(preview(last.content));
  }
  return sb.join('\n');
}

export function memorySearch(projectRoot: string, keyword: string): string[] {
  const canon = normalizeRoot(projectRoot);
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) return [];
  const hits: string[] = [];
  // md 全文
  for (const s of readProjectSections(canon)) {
    const lines = s.content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(kw)) {
        hits.push(`${s.name}:${i + 1}: ${lines[i].trim()}`);
        if (hits.length >= 50) return hits;
      }
    }
  }
  // SQLite 过程数据
  const like = `%${kw.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  const rows = q(
    `SELECT name, content FROM pm_entries WHERE root_path = ? AND LOWER(content) LIKE ? ESCAPE '\\' ORDER BY name, id`,
    canon, like) as any[];
  for (const row of rows) {
    const lines = String(row.content || '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(kw)) {
        hits.push(`${row.name}:${i + 1}: ${lines[i].trim()}`);
        if (hits.length >= 50) return hits;
      }
    }
  }
  return hits;
}

export function memoryNote(projectRoot: string, content: string, agent?: string): string {
  const canon = normalizeRoot(projectRoot);
  insertEntry(canon, NOTE_NAME, String(content ?? '（无内容）').trim() || '（无内容）', String(agent || '').trim());
  return `笔记已记录（${fmtLocal()} by ${String(agent || '').trim() || 'unknown'}）`;
}

export function memoryNotesRecent(projectRoot: string, limit?: number): string[] {
  const canon = normalizeRoot(projectRoot);
  const n = Math.max(1, Math.min(limit || 20, 100));
  const rows = q(
    `SELECT ts, agent, content FROM pm_entries WHERE root_path = ? AND name = ? ORDER BY id DESC LIMIT ${n}`,
    canon, NOTE_NAME) as any[];
  return rows.map((r) => `[${r.ts} ${r.agent || 'unknown'}] ${r.content}`);
}

export function memoryHandoff(projectRoot: string, done: string, next: string, agent?: string): string {
  const canon = normalizeRoot(projectRoot);
  const who = String(agent || '').trim() || 'unknown';
  const text = `# 交接摘要\n\n- 交接时间：${fmtLocal()}\n- 交接 Agent：${who}\n\n## 已完成\n\n${String(done ?? '').trim() || '（无内容）'}\n\n## 接下来\n\n${String(next ?? '').trim() || '（无内容）'}\n`;
  insertEntry(canon, HANDOFF_NAME, text, who);
  run(`INSERT INTO pm_activity (root_path, project, agent, done, next) VALUES (?, ?, ?, ?, ?)`,
    canon, projectName(canon), who, String(done ?? '').trim(), String(next ?? '').trim());
  return `交接完成：交接摘要已记录（${projectName(canon)}），并已登记全局活动。`;
}

export function recentActivity(limit?: number): any[] {
  const n = Math.max(1, Math.min(limit || 10, 50));
  return q(`SELECT * FROM pm_activity ORDER BY id DESC LIMIT ${n}`) as any[];
}

export function projectList(): any[] {
  // 每个项目：最后活跃时间 + 最新交接摘要（done/next）；无交接但有记忆条目的也列出
  const roots = q(`
    SELECT root_path, MAX(id) AS last_id FROM (
      SELECT root_path, id FROM pm_activity
      UNION ALL
      SELECT root_path, id FROM pm_entries
    ) GROUP BY root_path ORDER BY last_id DESC`) as any[];
  return roots.map((r) => {
    const act = qOne(`SELECT * FROM pm_activity WHERE root_path = ? ORDER BY id DESC LIMIT 1`, r.root_path) as any;
    return {
      root_path: r.root_path,
      project: projectName(r.root_path),
      last_activity: act ? act.ts : '',
      agent: act ? act.agent : '',
      done: act ? act.done : '',
      next: act ? act.next : '',
    };
  });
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
