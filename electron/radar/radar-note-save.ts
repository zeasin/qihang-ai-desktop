/**
 * 摘要落盘（提炼层②的导出正本）：高价值会话定稿写入默认笔记库
 * 「qihang-work/会话/YYYY-MM-DD-<工具>-<标题>-<会话短id>.md」。
 *
 * 文件正本化（2026-12-18，跨设备同步方案）：笔记库文件是跨设备的数据正本，
 * radar.db 里的 summary 是本机索引缓存。文件结构：
 *   - frontmatter：结构化元数据（id/tool/updated/humanEdited/hash），供索引重建与内容锚定位；
 *   - 正文首段：最新一轮定稿摘要卡；
 *   - 「## 轮次时间线」：按闭合顺序累积全部轮次定稿（不可变追加）——单文件自足，
 *     另一台设备拿到这一个文件就能重建该会话的全部轮次。
 *
 * 人工编辑保护：frontmatter.hash 记录 App 上次写入时正文以下内容的 sha1。
 * 写入前重算当前文件 hash，对不上说明被人工改过（humanEdited=true）→
 * 自动落盘从「整体重写」降级为「只追加新轮次」，人工修改的摘要正文永远不被机器覆盖；
 * 只有显式的「重建摘要」（用户主观发起）才允许整体重写。
 *
 * 幂等：按会话短 id 在目录里找已有文件，找到就更新（标题/日期漂移也不产生第二份），
 * 找不到才按当前信息新建。失败只记日志，绝不影响摘要主链路。
 * 文件名不与 note-digest 的日志锚点（严格 YYYY-MM-DD.md）相撞，不会刷今天页工作日志板块。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as db from '../services/database';
import { SESSIONS_DIR } from './note-layout';
import { agentRadar } from '../services/agent-radar';
import logger from '../services/logger';

const SAVE_DIR = SESSIONS_DIR;
const TITLE_CHARS = 40;   // 文件名里标题段的上限
const TIMELINE_HEADING = '## 轮次时间线';
const skipLogged = new Set<string>();   // 同一跳过原因只提示一次，避免补摘要刷屏

/** 本地日期键 YYYY-MM-DD（本机时区，不用 toISOString） */
function dateKey(ts: number): string {
  const d = new Date(ts || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function fmtTs(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return dateKey(ts) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 文件名清洗：非法字符替换、压空白、去首尾标点、限长 */
export function sanitizeName(s: string): string {
  return String(s || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\- ]+|[.\- ]+$/g, '')
    .slice(0, TITLE_CHARS)
    .replace(/[.\- ]+$/g, '');
}

/** 会话短 id：取字母数字前 8 位，作文件锚（重摘要覆盖同一文件的依据） */
export function sessionTag(sessionId: string): string {
  return String(sessionId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
}

/** 按会话短 id 找目录里已有的落盘文件（存在即更新，保证幂等）；目录不存在返回 null */
function findExisting(dir: string, tag: string): string | null {
  if (!tag) return null;
  try {
    const hit = fs.readdirSync(dir).find((f) => f.endsWith(`-${tag}.md`));
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

// ==================== frontmatter ====================

export interface NoteFrontmatter {
  [key: string]: string;
}

/** 解析极简 frontmatter（`key: value` 行，值内不带换行；无 frontmatter 返回 null） */
export function parseFrontmatter(raw: string): { fm: NoteFrontmatter; bodyStart: number } | null {
  const s = String(raw || '');
  if (!s.startsWith('---')) return null;
  const end = s.indexOf('\n---', 3);
  if (end < 0) return null;
  const fm: NoteFrontmatter = {};
  for (const line of s.slice(4, end).split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k) fm[k] = v;
  }
  return { fm, bodyStart: end + 4 };
}

/** 旧格式摘要文件头部信息（无 frontmatter 的存量文件；2026-12-18 c53d45e 之前落盘的） */
export interface LegacyHead {
  title: string;      // `# 标题` 行
  tool: string;       // 引用行「工具：xxx」
  projectDir: string; // 引用行「项目：xxx」
  updated: string;    // 「会话更新：YYYY-MM-DD HH:mm」
  extracted: string;  // 「摘要提炼：YYYY-MM-DD HH:mm」（旧格式的落盘时刻）
  summary: string;    // 头部之外的摘要正文（旧格式正文即唯一一轮定稿）
}

/**
 * 解析旧格式摘要文件头部：`# 标题` + 引用行「智能体雷达自动归档 · 工具：X · 项目：Y」+「会话更新：…」。
 * 新格式（有 frontmatter）不用本函数；旧文件没有完整会话 id，只能作展示用元数据与结构升级原料。
 */
export function parseLegacyHead(raw: string): LegacyHead {
  const s = String(raw || '');
  const title = (s.match(/^#\s+(.+)$/m)?.[1] || '').trim();
  const meta = s.match(/^>\s*智能体雷达自动归档\s*·\s*工具：(.+?)\s*·\s*项目：(.*)$/m);
  const updated = s.match(/会话更新：(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/)?.[1] || '';
  const extracted = s.match(/摘要提炼：(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/)?.[1] || '';
  const summary = s
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      return t && !/^#{1,6}\s/.test(t) && !t.startsWith('>');
    })
    .join('\n')
    .trim();
  return {
    title,
    tool: (meta?.[1] || '').trim(),
    projectDir: (meta?.[2] || '').trim(),
    updated,
    extracted,
    summary,
  };
}

/** 正文以下内容（不含 frontmatter）的 sha1：人工编辑检测的基准（结构升级迁移也复用） */
export function bodyHash(body: string): string {
  return crypto.createHash('sha1').update(String(body || ''), 'utf-8').digest('hex').slice(0, 16);
}

/** 组装完整文件：frontmatter（含正文 hash）+ 正文（结构升级迁移也复用） */
export function composeNoteFile(fm: NoteFrontmatter, body: string): string {
  const lines = Object.entries(fm).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, ' ')}`);
  return `---\n${lines.join('\n')}\n---\n\n${body}`;
}

export interface TimelineEntry {
  no: number;
  label: string;   // 「2026-12-18 10:00 · day」
  text: string;    // 该轮定稿全文
}

/** 解析「## 轮次时间线」小节为条目列表（旧格式无该小节返回空数组） */
export function parseTimeline(body: string): TimelineEntry[] {
  const s = String(body || '');
  const idx = s.indexOf(TIMELINE_HEADING);
  if (idx < 0) return [];
  const out: TimelineEntry[] = [];
  const chunks = s.slice(idx + TIMELINE_HEADING.length).split(/^### /m).slice(1);
  for (const c of chunks) {
    const nl = c.indexOf('\n');
    if (nl < 0) continue;
    const head = c.slice(0, nl).trim();
    const text = c.slice(nl + 1).trim();
    const m = head.match(/^R(\d+)\s*·\s*(.+)$/);
    if (m) out.push({ no: Number(m[1]) || 0, label: m[2].trim(), text });
    else out.push({ no: 0, label: head, text });
  }
  return out;
}

/** 渲染轮次时间线小节（按 no 升序） */
function renderTimeline(entries: TimelineEntry[]): string {
  if (!entries.length) return `${TIMELINE_HEADING}\n\n（暂无历史轮次）\n`;
  const sorted = [...entries].sort((a, b) => a.no - b.no);
  return TIMELINE_HEADING + '\n\n' + sorted.map((e) => `### R${e.no} · ${e.label}\n\n${e.text}\n`).join('\n');
}

export interface SummaryNoteInfo {
  tool: string;
  sessionId: string;
  title: string;
  projectDir: string;
  sourceUpdatedAt: number;
}

/**
 * 把一条会话定稿写入默认笔记库。返回 { ok, rel?, humanEdited?, skipped?, error? }：
 * ok=true 落盘成功（rel 为笔记库内相对路径，humanEdited=true 表示本次触发了人工编辑保护、只追加未重写）；
 * skipped 为环境性跳过原因（无笔记库等）；error 为写文件失败。
 * 调用方（radar-digest）只记日志，不重试——下次收口或补摘要自然重来。
 */
export function saveSummaryNote(
  info: SummaryNoteInfo,
  summary: string,
  opts?: { forceRewrite?: boolean },
): { ok: boolean; rel?: string; humanEdited?: boolean; skipped?: string; error?: string } {
  const s = String(summary || '').trim();
  if (!s) return { ok: false, skipped: '空摘要' };
  let proj: any = null;
  try {
    proj = db.project.getDefault() || (db.project.list() as any[])[0] || null;
  } catch { /* 数据库不可用时按无笔记库跳过 */ }
  if (!proj?.dir || !fs.existsSync(proj.dir)) return { ok: false, skipped: '没有可用的笔记库' };

  const root = path.resolve(proj.dir);
  const dir = path.resolve(root, SAVE_DIR);
  if (!dir.startsWith(root)) return { ok: false, error: '非法路径' };

  const tag = sessionTag(info.sessionId);
  const existing = findExisting(dir, tag);
  const file = existing || path.join(dir, [
    dateKey(info.sourceUpdatedAt),
    sanitizeName(info.tool),
    sanitizeName(info.title) || '会话',
    tag || 'nosid',
  ].filter(Boolean).join('-') + '.md');

  const now = Date.now();
  const roundLabel = `${fmtTs(now)} · 定稿`;
  let body: string;
  let humanEdited = false;

  if (existing) {
    // 已有文件：解析 frontmatter 与既有时间线，判定人工编辑
    const raw = (() => { try { return fs.readFileSync(existing, 'utf-8'); } catch { return ''; } })();
    const parsed = parseFrontmatter(raw);
    const fmOld = parsed?.fm || {};
    const bodyOld = parsed ? raw.slice(parsed.bodyStart) : raw;
    humanEdited = !!opts?.forceRewrite
      ? false
      : !!fmOld.hash && fmOld.hash !== bodyHash(bodyOld);

    const entries = parseTimeline(bodyOld);
    // 最后一轮内容与本次相同 → 同一轮重复落盘（补摘/重试），不追加
    const isDup = entries.length > 0 && entries[entries.length - 1].text === s;
    const nextNo = entries.length ? Math.max(...entries.map((e) => e.no)) + 1 : 1;

    if (humanEdited) {
      // 人工编辑保护：摘要正文与既有轮次原样保留，只追加新轮次
      if (isDup) {
        logger.info('[RadarDigest] 摘要落盘跳过（人工修改保留，无新轮次）: %s', path.relative(root, existing));
        return { ok: true, rel: path.relative(root, existing).replace(/\\/g, '/'), humanEdited: true };
      }
      entries.push({ no: nextNo, label: roundLabel, text: s });
      body = `${bodyOld.trimEnd()}\n\n${renderTimeline(entries)}`;
    } else if (isDup) {
      // 无人工修改且无新内容：只刷新头部元数据
      body = rebuildBody(bodyOld, info, s, entries, false);
    } else {
      // 正常更新：顶部摘要换成最新一轮，时间线追加本轮
      entries.push({ no: nextNo, label: roundLabel, text: s });
      body = rebuildBody(bodyOld, info, s, entries, true);
    }
  } else {
    // 新文件：正文 = 最新一轮摘要 + 单轮时间线
    body = rebuildBody('', info, s, [{ no: 1, label: roundLabel, text: s }], true);
  }

  const fm: NoteFrontmatter = {
    app: 'qihang-work',
    type: 'session',
    id: info.sessionId || '',
    tool: info.tool || '',
    project: info.projectDir || '',
    title: String(info.title || '').trim(),
    created: fmtTs(info.sourceUpdatedAt || now),
    updated: fmtTs(now),
    humanEdited: humanEdited ? 'true' : 'false',
    hash: bodyHash(body),
  };

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, composeNoteFile(fm, body), 'utf-8');
    const rel = path.relative(root, file).replace(/\\/g, '/');
    return { ok: true, rel, humanEdited };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * 组装正文：标题 + 引用行 + 最新摘要 + 轮次时间线。
 * rewriteTop=false 时保留旧正文头部（标题/引用行/摘要）原样（人工编辑保护），
 * 仅替换其后的轮次时间线段。
 */
function rebuildBody(
  bodyOld: string,
  info: SummaryNoteInfo,
  summary: string,
  entries: TimelineEntry[],
  rewriteTop: boolean,
): string {
  const head = [
    `# ${String(info.title || '（无标题）').trim()}`,
    '',
    `> 智能体雷达自动归档 · 工具：${info.tool} · 项目：${info.projectDir || '未知'}`,
    `> 会话更新：${fmtTs(info.sourceUpdatedAt)} · 摘要提炼：${fmtTs(Date.now())}`,
    `> 人工修改会被保留：会话有新内容时只追加轮次，不重写已修改的摘要；显式「重建摘要」才会整体刷新`,
    '',
    summary,
    '',
  ].join('\n');
  if (!rewriteTop && bodyOld.trim()) {
    const idx = bodyOld.indexOf(TIMELINE_HEADING);
    const keepHead = idx >= 0 ? bodyOld.slice(0, idx).trimEnd() : bodyOld.trimEnd();
    return `${keepHead}\n\n${renderTimeline(entries)}`;
  }
  return `${head}\n${renderTimeline(entries)}`;
}

/**
 * 摘要落盘指纹（增量同步去重，2026-12-18）：sha1(工具+会话id+标题+项目+摘要)。
 * radar_session.note_sync_mark 记上次落盘指纹，一致 → 跳过重写。
 * 补摘兜底（启动 90s + 每 6h）扫到老会话时不再反复重写文件刷 mtime / 触发 git 假 modified。
 * 指纹含标题与项目：标题升级、项目重判也会触发一次重写，之后重新稳定。
 */
export function summaryNoteMark(info: SummaryNoteInfo, summary: string): string {
  return crypto.createHash('sha1').update([
    info.tool || '',
    info.sessionId || '',
    String(info.title || '').trim(),
    info.projectDir || '',
    String(summary || '').trim(),
  ].join('\n'), 'utf-8').digest('hex').slice(0, 16);
}

/**
 * digest 收尾的落盘接线：指纹一致直接跳过（不再重写文件）；只做日志汇报，结果不影响摘要主链路。
 * 返回落盘结果（ok=true 表示已落盘或确认无需写入）。
 */
export function reportSummaryNote(
  info: SummaryNoteInfo,
  summary: string,
  forceRewrite = false,
): { ok: boolean; rel?: string; humanEdited?: boolean; skipped?: string; error?: string } {
  const mark = summaryNoteMark(info, summary);
  if (!forceRewrite && agentRadar.getNoteSyncMark(info.tool, info.sessionId) === mark) {
    // 摘要与元数据都没变化：不动文件（用户手动删掉落盘文件后，摘要不变也不会被重新生成——删了就是删了）
    return { ok: true, skipped: '摘要无变化，跳过落盘' };
  }
  const r = saveSummaryNote(info, summary, { forceRewrite });
  if (r.ok) agentRadar.saveNoteSyncMark(info.tool, info.sessionId, mark);
  if (r.ok) {
    logger.info('[RadarDigest] 摘要已落盘笔记库: %s%s', r.rel, r.humanEdited ? '（人工修改保护：仅追加轮次）' : '');
  } else if (r.error) {
    logger.warn('[RadarDigest] 摘要落盘失败: %s', r.error);
  } else if (r.skipped && !skipLogged.has(r.skipped)) {
    skipLogged.add(r.skipped);
    logger.info('[RadarDigest] 摘要落盘跳过（%s），本原因不再重复提示', r.skipped);
  }
  return r;
}
