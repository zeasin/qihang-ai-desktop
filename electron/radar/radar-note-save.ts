/**
 * 摘要落盘（提炼层②的导出正本）：高价值会话写入默认笔记库
 * 「qihang-work/会话/YYYY-MM-DD-<工具>-<标题>-<会话短id>.md」。
 *
 * 两种落盘形态（2026-12-18）：
 *  - final（闭合定稿）：顶部摘要卡 + 「## 轮次时间线」追加一个 R 轮，不可变累积；
 *  - draft（实时暂存稿）：只把文件顶部摘要卡刷成最新暂存稿，不追加轮次——时间线里的
 *    R 轮仍只来自闭合定稿。人工改过的文件 draft 完全不动；顶部已是本稿时不重写（不刷 mtime）。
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
import { SESSIONS_DIR, getDefaultNoteRoot } from './note-layout';
import { agentRadar } from '../services/agent-radar';
import * as notesGitSync from '../services/notes-git-sync';
import logger from '../services/logger';

const SAVE_DIR = SESSIONS_DIR;
const TITLE_CHARS = 40;   // 文件名里标题段的上限
const TIMELINE_HEADING = '## 轮次时间线';
const skipLogged = new Set<string>();   // 同一跳过原因只提示一次，避免补摘要刷屏

/** 「YYYY-MM-DD HH:mm」本机时区 → epoch 毫秒；解析失败返回 0 */
function parseFmtTs(s: string): number {
  const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/);
  if (!m) return 0;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime();
}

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

/** 统一会话目录里混放的工作台自有对话摘要（frontmatter type: chat-session）：外部工具的定位/迁移逻辑一律跳过 */
function isChatDigestNote(abs: string): boolean {
  try {
    const parsed = parseFrontmatter(fs.readFileSync(abs, 'utf-8'));
    return !!parsed && String(parsed.fm.type || '').trim() === 'chat-session';
  } catch {
    return false;
  }
}

/** 按会话短 id 找目录里已有的落盘文件（存在即更新，保证幂等）；目录不存在返回 null */
function findExisting(dir: string, tag: string): string | null {
  if (!tag) return null;
  try {
    const hit = fs.readdirSync(dir).find((f) => f.endsWith(`-${tag}.md`) && !isChatDigestNote(path.join(dir, f)));
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

// ==================== frontmatter ====================

export interface NoteFrontmatter {
  [key: string]: string;
}

/** 解析极简 frontmatter（`key: value` 行，值内不带换行；无 frontmatter 返回 null）。
 *  bodyStart 跳过闭合 --- 与正文之间的空行：composeNoteFile 写入时在 --- 后垫了两个换行，
 *  bodyStart 若停在第一个换行，读回的正文会多出前导空行 → bodyHash 与写入时不一致，
 *  人工编辑保护会把自己的文件误判成「人工改过」（永远只追加不重写）。 */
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
  let bodyStart = end + 4;
  while (s[bodyStart] === '\r' || s[bodyStart] === '\n') bodyStart++;
  return { fm, bodyStart };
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

/** 正文首段（最新一轮摘要卡）：跳过开头的标题行与引用行（`#` / `>`）与空行，
 *  取到「## 轮次时间线」之前的内容。draft 落盘的重复判定与索引回填（note-import）共用此口径。 */
export function extractTopSummary(body: string): string {
  const s = String(body || '');
  const idx = s.indexOf(TIMELINE_HEADING);
  const top = (idx >= 0 ? s.slice(0, idx) : s).trim();
  const lines = top.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#') || t.startsWith('>')) { i++; continue; }
    break;
  }
  return lines.slice(i).join('\n').trim();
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
  /** 原标题（首次采集的源标题/用户自命名）：总是写进 frontmatter.originalTitle，与 title 不同时正文引用行也显示 */
  originalTitle?: string;
  /** 原始问题（首条用户消息）：写进 frontmatter.originalQuestion，跨设备读笔记文件的设备也能展示 */
  originalQuestion?: string;
  /** 对话口径统计（用户/AI 正文条数、已并入摘要的条数、用户提问数）：落 frontmatter 供他机展示；
   *  原始消息只留在采集设备本机 SQLite，他机读不到消息时用它兜底 */
  dialogueTotal?: number;
  dialogueCovered?: number;
  userTotal?: number;
  projectDir: string;
  sourceUpdatedAt: number;
}

/** frontmatter 里原样问题：剥掉注入的 system-reminder 块、压成单行、截断
 *  （frontmatter 一行一个字段，值内不能带换行） */
export function sanitizeQuestionForFm(s: string): string {
  return String(s || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * 把一条会话摘要写入默认笔记库（final=闭合定稿，draft=实时暂存稿）。返回 { ok, rel?, humanEdited?, skipped?, error? }：
 * ok=true 落盘成功（rel 为笔记库内相对路径，humanEdited=true 表示本次触发了人工编辑保护、只追加未重写）；
 * skipped 为环境性跳过原因（无笔记库等）；error 为写文件失败。
 * roundLabel：时间线轮次标签尾巴（默认「定稿」，存量补落盘传「补录」）；draft 模式不追加轮次。
 * 调用方（radar-digest）只记日志，不重试——下次收口或补摘要自然重来。
 */
export function saveSummaryNote(
  info: SummaryNoteInfo,
  summary: string,
  opts?: { forceRewrite?: boolean; draft?: boolean; roundLabel?: string },
): { ok: boolean; rel?: string; humanEdited?: boolean; skipped?: string; error?: string } {
  const s = String(summary || '').trim();
  if (!s) return { ok: false, skipped: '空摘要' };
  let proj: any = null;
  try {
    proj = { dir: getDefaultNoteRoot() || '' };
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
  let rawExisting = '';
  if (existing) { try { rawExisting = fs.readFileSync(existing, 'utf-8'); } catch { rawExisting = ''; } }
  const parsedExisting = rawExisting ? parseFrontmatter(rawExisting) : null;
  const fmOld: NoteFrontmatter = parsedExisting?.fm || {};
  const bodyOldExisting = parsedExisting ? rawExisting.slice(parsedExisting.bodyStart) : rawExisting;
  // 三个时间字段严格分离（2026-12-18）：
  //   chatTime   = AI 对话时间（原始 AI 会话最近活动时间）——列表排序与展示的主时间
  //   created    = 摘要创建时间（摘要文件/记录首次生成）
  //   updated    = 摘要更新时间（摘要内容最近一次写入）
  // 补录/重摘老会话时，对话时间仍是那个会话的历史时间，不能写成今天。
  const summaryTs = Number(info.sourceUpdatedAt)
    || parseFmtTs(fmOld.chatTime || fmOld.summaryTime || '')
    || now;
  const roundLabel = `${fmtTs(summaryTs)} · ${opts?.roundLabel || '定稿'}`;
  const draft = opts?.draft === true;
  let body: string;
  let humanEdited = false;

  if (existing) {
    // 已有文件：解析 frontmatter 与既有时间线，判定人工编辑
    const bodyOld = bodyOldExisting;
    humanEdited = !!opts?.forceRewrite
      ? false
      : !!fmOld.hash && fmOld.hash !== bodyHash(bodyOld);

    const entries = parseTimeline(bodyOld);

    if (draft) {
      // 暂存稿落盘：只把顶部摘要卡刷成最新暂存稿，轮次时间线原样保留（R 轮只来自闭合定稿）。
      // 人工改过 → 完全不动文件；顶部已是本稿 → 不写（避免无意义刷 mtime / git 假 modified）。
      if (humanEdited) {
        logger.info('[RadarDigest] 暂存稿落盘跳过（人工修改保留）: %s', path.relative(root, existing));
        return { ok: true, rel: path.relative(root, existing).replace(/\\/g, '/'), humanEdited: true };
      }
      if (extractTopSummary(bodyOld) === s) {
        return { ok: true, rel: path.relative(root, existing).replace(/\\/g, '/') };
      }
      body = rebuildBody('', info, s, entries, true, summaryTs);
    } else {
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
        body = rebuildBody(bodyOld, info, s, entries, false, summaryTs);
      } else {
        // 正常更新：顶部摘要换成最新一轮，时间线追加本轮
        entries.push({ no: nextNo, label: roundLabel, text: s });
        body = rebuildBody(bodyOld, info, s, entries, true, summaryTs);
      }
    }
  } else {
    // 新文件：final = 最新一轮摘要 + R1 时间线；draft = 仅顶部摘要（时间线留待闭合定稿追加）
    body = rebuildBody('', info, s, draft ? [] : [{ no: 1, label: roundLabel, text: s }], true, summaryTs);
  }

  // 摘要创建时间：新文件 = 现在；已有文件沿用已有 created（旧格式文件的 created 实际是对话时间，
  // 此时退回 old updated = 首次落盘/生成时间——存量文件另有 migrateSummaryNoteTimes 统一迁移）
  const createdTs = existing
    ? (fmOld.chatTime
        ? (parseFmtTs(fmOld.created) || now)
        : (parseFmtTs(fmOld.updated) || parseFmtTs(fmOld.created) || now))
    : now;
  const fm: NoteFrontmatter = {
    app: 'qihang-work',
    type: 'session',
    id: info.sessionId || '',
    tool: info.tool || '',
    project: info.projectDir || '',
    title: String(info.title || '').trim(),
    created: fmtTs(createdTs),
    updated: fmtTs(now),
    chatTime: fmtTs(summaryTs),
    humanEdited: humanEdited ? 'true' : 'false',
    hash: bodyHash(body),
  };
  // 原标题保留：总是写进 frontmatter（AI 升级标题后仍可追溯用户的原始命名；与当前标题相同时值一致）
  const origTitle = String(info.originalTitle || '').trim();
  if (origTitle) fm.originalTitle = origTitle;
  // 原始问题 + 对话口径统计：消息只存在采集设备的本地 SQLite，写进正本 frontmatter 供其他设备展示
  const origQuestion = sanitizeQuestionForFm(info.originalQuestion || '');
  if (origQuestion) fm.originalQuestion = origQuestion;
  if (Number(info.dialogueTotal) > 0) {
    fm.dialogueTotal = String(Number(info.dialogueTotal));
    fm.dialogueCovered = String(Math.min(Number(info.dialogueCovered) || 0, Number(info.dialogueTotal)));
    if (Number(info.userTotal) > 0) fm.userTotal = String(Number(info.userTotal));
  }

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, composeNoteFile(fm, body), 'utf-8');
    // 补录/重摘老会话时文件是今天才写出来的，但「最近更新」应按摘要对应的会话时间算：
    // 把 mtime 对齐到 summaryTs（偏差超过 5 分钟才调，活跃会话的实时写入不动）
    if (summaryTs > 0 && Math.abs(Date.now() - summaryTs) > 5 * 60_000) {
      try { fs.utimesSync(file, new Date(summaryTs), new Date(summaryTs)); } catch {}
    }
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
  summaryTs: number,
): string {
  const headline = String(info.title || '（无标题）').trim();
  const origTitle = String(info.originalTitle || '').trim();
  // 对话轮数：总共多少轮提问 / 多少条对话 / 摘要已并入多少条（写入引用行，方便直接阅读 md）
  const dlgTotal = Number(info.dialogueTotal) || 0;
  const dlgCovered = Math.min(Number(info.dialogueCovered) || 0, dlgTotal);
  const userTotal = Number(info.userTotal) || 0;
  const dialogueLine = dlgTotal > 0
    ? `> 对话轮数：${userTotal > 0 ? `共 ${userTotal} 轮提问 · ` : ''}${dlgTotal} 条对话（摘要已并入 ${dlgCovered} 条）`
    : '';
  const head = [
    `# ${headline}`,
    '',
    `> 智能体雷达自动归档 · 工具：${info.tool} · 项目：${info.projectDir || '未知'}`,
    ...(origTitle && origTitle !== headline ? [`> 原标题：${origTitle}`] : []),
    `> AI对话时间：${fmtTs(summaryTs)}`,
    ...(dialogueLine ? [dialogueLine] : []),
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
  // 原标题与当前标题相同时按空处理（frontmatter 只在与标题不同时才写 originalTitle；
  // 这里同样归一，保证落盘/采集两端口径一致，不会因指纹不一致反复重写文件）
  const t = String(info.title || '').trim();
  const o = String(info.originalTitle || '').trim();
  return crypto.createHash('sha1').update([
    info.tool || '',
    info.sessionId || '',
    t,
    o && o !== t ? o : '',
    info.projectDir || '',
    String(summary || '').trim(),
  ].join('\n'), 'utf-8').digest('hex').slice(0, 16);
}

/**
 * digest 收尾的落盘接线：指纹一致直接跳过（不再重写文件）；只做日志汇报，结果不影响摘要主链路。
 * draft=true 落实时暂存稿（只刷文件顶部摘要卡），false 落闭合定稿（顶部摘要 + 追加轮次）。
 * 返回落盘结果（ok=true 表示已落盘或确认无需写入）。
 */
export function reportSummaryNote(
  info: SummaryNoteInfo,
  summary: string,
  forceRewrite = false,
  draft = false,
): { ok: boolean; rel?: string; humanEdited?: boolean; skipped?: string; error?: string } {
  const mark = summaryNoteMark(info, summary);
  if (!forceRewrite && agentRadar.getNoteSyncMark(info.tool, info.sessionId) === mark) {
    // 摘要与元数据都没变化：不动文件（用户手动删掉落盘文件后，摘要不变也不会被重新生成——删了就是删了）
    return { ok: true, skipped: '摘要无变化，跳过落盘' };
  }
  const r = saveSummaryNote(info, summary, { forceRewrite, draft });
  if (r.ok) agentRadar.saveNoteSyncMark(info.tool, info.sessionId, mark);
  if (r.ok && !r.skipped) {
    // 摘要落盘后尽快进 Git 自动同步队列（防抖合并连续写入；服务未启动时 schedule 内部自动忽略）
    try { notesGitSync.schedule(); } catch { /* 同步调度失败不影响摘要落盘 */ }
  }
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

/**
 * 存量摘要正本元数据补写（2026-12-30）：给已有摘要 md 补上 originalTitle / originalQuestion /
 * dialogueTotal / dialogueCovered / userTotal 与引用行「对话轮数」；摘要正文与轮次时间线原样保留，
 * created / updated / chatTime 不动，hash 按新正文重算。
 * 人工改过的文件（humanEdited=true 或 hash 对不上）不碰。返回是否写入了文件。
 */
export function refreshSummaryNoteMeta(absPath: string, info: SummaryNoteInfo): boolean {
  try {
    const raw = fs.readFileSync(absPath, 'utf-8');
    const parsed = parseFrontmatter(raw);
    if (!parsed) return false;
    const fmOld = parsed.fm;
    if (fmOld.humanEdited === 'true') return false;
    const bodyOld = raw.slice(parsed.bodyStart);
    if (fmOld.hash && fmOld.hash !== bodyHash(bodyOld)) return false;
    const summary = extractTopSummary(bodyOld);
    if (!summary) return false;
    const entries = parseTimeline(bodyOld);
    const now = Date.now();
    const summaryTs = parseFmtTs(fmOld.chatTime || fmOld.summaryTime || '')
      || parseFmtTs(fmOld.updated || '')
      || Number(info.sourceUpdatedAt) || now;
    const newBody = rebuildBody(bodyOld, info, summary, entries, true, summaryTs);
    const createdTs = parseFmtTs(fmOld.created || '') || summaryTs;
    const updatedTs = parseFmtTs(fmOld.updated || '') || createdTs;
    const fm: NoteFrontmatter = {
      ...fmOld,
      title: String(info.title || fmOld.title || '').trim(),
      created: fmtTs(createdTs),
      updated: fmtTs(updatedTs),
      chatTime: fmtTs(summaryTs),
      humanEdited: 'false',
      hash: bodyHash(newBody),
    };
    const origTitle = String(info.originalTitle || '').trim();
    if (origTitle) fm.originalTitle = origTitle; else delete fm.originalTitle;
    const origQ = sanitizeQuestionForFm(info.originalQuestion || '');
    if (origQ) fm.originalQuestion = origQ; else delete fm.originalQuestion;
    const dlgTotal = Number(info.dialogueTotal) || 0;
    if (dlgTotal > 0) {
      fm.dialogueTotal = String(dlgTotal);
      fm.dialogueCovered = String(Math.min(Number(info.dialogueCovered) || 0, dlgTotal));
      if (Number(info.userTotal) > 0) fm.userTotal = String(Number(info.userTotal)); else delete fm.userTotal;
    }
    const next = composeNoteFile(fm, newBody);
    if (next === raw) return false;
    fs.writeFileSync(absPath, next, 'utf-8');
    return true;
  } catch { return false; }
}

// ==================== 三时间字段迁移（创建时间 / 更新时间 / AI对话时间） ====================

export interface SummaryTimeMigrateResult {
  scanned: number;
  migrated: number;
  failed: number;
  skipped?: string;
}

/**
 * 存量摘要文件补齐三个显式时间字段（幂等，可重入；启动时自动跑一遍）：
 *   - chatTime = AI 对话时间（原始 AI 会话时间）：优先 frontmatter.chatTime/summaryTime，
 *     其次正文「会话更新：…」，再退回旧 created（旧版 created 实际存的就是会话时间）/ updated；
 *   - created  = 摘要创建时间：旧文件用旧 updated（首次落盘/生成时刻）；已有 chatTime 的直接沿用 created；
 *   - updated  = 摘要更新时间：沿用旧 updated。
 * 只改 frontmatter，不动正文与 hash（人工修改保护/内容指纹不受影响）；文件 mtime 对齐到
 * AI 对话时间（偏差超过 5 分钟才调），避免补录的老会话在「最近更新」里显示成今天。
 */
export function migrateSummaryNoteTimes(reason = ''): SummaryTimeMigrateResult {
  const res: SummaryTimeMigrateResult = { scanned: 0, migrated: 0, failed: 0 };
  let dir = '';
  try {
    const root = getDefaultNoteRoot();
    if (!root) return { ...res, skipped: '没有可用的笔记库' };
    dir = path.resolve(root, SAVE_DIR);
  } catch { return { ...res, skipped: '没有可用的笔记库' }; }
  if (!fs.existsSync(dir)) return res;
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { return res; }
  for (const f of names) {
    const abs = path.join(dir, f);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      const raw = fs.readFileSync(abs, 'utf-8').replace(/\r\n/g, '\n');
      const parsed = parseFrontmatter(raw);
      if (!parsed) continue; // 无 frontmatter 的旧格式：交给 note-upgrade 先升级
      res.scanned++;
      const fm = parsed.fm;
      if (String(fm.type || '').trim() === 'chat-session') continue; // 工作台自有对话摘要不参与雷达时间字段迁移
      if (fm.chatTime && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(fm.created || '') && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(fm.updated || '')) {
        continue; // 已是三时间字段格式
      }
      const body = raw.slice(parsed.bodyStart);
      const bodyUpdated = body.match(/会话更新：(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/)?.[1]
        || body.match(/AI对话时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/)?.[1]
        || '';
      const oldCreatedTs = parseFmtTs(fm.created || '');
      const oldUpdatedTs = parseFmtTs(fm.updated || '');
      const chatTs = parseFmtTs(fm.chatTime || '') || parseFmtTs(fm.summaryTime || '') || parseFmtTs(bodyUpdated)
        || oldCreatedTs || oldUpdatedTs;
      if (!chatTs) continue;
      // 已有显式 chatTime 的文件：created 就是摘要创建时间；旧文件：旧 created 是会话时间，摘要创建取旧 updated
      const createdTs = fm.chatTime
        ? (oldCreatedTs || oldUpdatedTs || chatTs)
        : (oldUpdatedTs || chatTs);
      const updatedTs = oldUpdatedTs || createdTs || chatTs;

      const fmNew: NoteFrontmatter = {
        ...fm,
        created: fmtTs(createdTs),
        updated: fmtTs(updatedTs),
        chatTime: fmtTs(chatTs),
      };
      delete fmNew.summaryTime;
      const next = composeNoteFile(fmNew, body);
      if (next === raw) continue;
      fs.writeFileSync(abs, next, 'utf-8');
      // 文件 mtime 对齐 AI 对话时间，避免老会话出现在「最近更新」顶部
      if (Math.abs(Date.now() - chatTs) > 5 * 60_000) {
        try { fs.utimesSync(abs, new Date(chatTs), new Date(chatTs)); } catch {}
      }
      res.migrated++;
    } catch (e: any) {
      res.failed++;
      logger.warn('[RadarDigest] 摘要时间字段迁移失败 %s: %s', f, e?.message || e);
    }
  }
  if (res.migrated || res.failed) {
    logger.info('[RadarDigest] 摘要时间字段迁移（%s）：扫描 %d，迁移 %d，失败 %d', reason || '启动', res.scanned, res.migrated, res.failed);
  }
  return res;
}

// ==================== 存量摘要补落盘（2026-12-18 断链修复） ====================

export interface StockBackfillResult {
  checked: number;    // 扫描的有摘要会话数
  written: number;    // 本次新建落盘文件数
  marked: number;     // 只补落盘指纹的会话数（文件已在，不碰文件）
  snapshots: number;  // 补写存档终稿快照的会话数
  failed: number;
  skipped?: string;
}

/**
 * 存量摘要补落盘（断链修复，幂等可重入）：radar.db 里已有摘要、但笔记库没有正本文件的
 * 历史会话直接落盘——不调 AI（内容用库内现有 summary / archive_summary），零 token。
 *
 * 背景（2026-12-18 复盘）：轮次闭合引导曾把 roundsBootstrapDone 标记写在队列消化之前，
 * 内存队列被应用重启清空后，7 天窗口之外的历史会话（无轮次）与被补摘扫描 SQL 永久排除的
 * 旧冻结存档再也没机会进闭合链路，积压大量「有摘要无文件」。本函数只处理扫描永远够不到的两类：
 *   ① 冻结存档（两个补摘扫描查询的 WHERE 条件永久排除）；
 *   ② 非冻结且 source_updated_at 已出 7 天补摘窗口的老会话。
 * 近期/活跃会话不在此抢跑，仍走正常链路（实时暂存稿 draft 落盘 + 日界/手动闭合）。
 *
 * 语义：
 *  - 文件已在 → 不碰文件（正本以文件为准，避免刷 mtime / 覆盖人工修改），只补齐落盘指纹
 *    note_sync_mark；冻结缺终稿快照的补写 archive_summary；
 *  - 文件缺失 → 新建：时间线 R1 label 用「补录」与 AI 定稿区分；非冻结会话同时闭合一条
 *    backfill 轮推进游标（摘要文本入轮次，蒸馏/检索立即可见），冻结会话补写终稿快照——
 *    两者都让补摘扫描从此不再捞到（避免无意义的 AI 重摘循环）；
 *  - 库写入统一经 worker 消息（insertRound / saveArchiveSnapshot / saveNoteSyncMark），
 *    主进程只读连接约定不破坏。
 */
export function backfillSummaryNotes(): StockBackfillResult {
  const res: StockBackfillResult = { checked: 0, written: 0, marked: 0, snapshots: 0, failed: 0 };
  let dir = '';
  try {
    const root = getDefaultNoteRoot();
    if (!root) return { ...res, skipped: '没有可用的笔记库' };
    dir = path.resolve(root, SAVE_DIR);
  } catch { return { ...res, skipped: '没有可用的笔记库' }; }
  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return { ...res, skipped: '会话目录不可用' }; }
  }
  const windowEdge = Date.now() - 7 * 86_400_000;  // 与 sessionsNeedingSummary 的补摘窗口一致
  const pageSize = 200;
  try {
    for (let page = 1; page <= 50; page++) {  // 保险丝：最多 1 万条
      const { total, rows } = agentRadar.summaries({ page, pageSize });
      if (!rows?.length) break;
      for (const r of rows) {
        res.checked++;
        const text = (r.frozen && String(r.archiveSummary || '').trim())
          ? String(r.archiveSummary).trim()
          : String(r.summary || '').trim();
        if (!text) continue;
        const dlg = agentRadar.dialogueStats(r.tool, r.sessionId, Number(r.summaryMsgCount) || 0);
        const info: SummaryNoteInfo = {
          tool: r.tool,
          sessionId: r.sessionId,
          title: String(r.title || '').trim(),
          originalTitle: String((r as any).originalTitle || '').trim(),
          originalQuestion: agentRadar.firstUserMessage(r.tool, r.sessionId),
          dialogueTotal: dlg.total,
          dialogueCovered: dlg.covered,
          userTotal: dlg.userTotal,
          projectDir: r.projectDir || '',
          sourceUpdatedAt: r.sourceUpdatedAt || 0,
        };
        const mark = summaryNoteMark(info, text);
        const existing = findExisting(dir, sessionTag(info.sessionId));
        if (existing) {
          // 正本已在：只补指纹（不碰文件），冻结缺快照的顺手补
          if (agentRadar.getNoteSyncMark(info.tool, info.sessionId) !== mark) {
            agentRadar.saveNoteSyncMark(info.tool, info.sessionId, mark);
            res.marked++;
          }
          if (r.frozen && !String(r.archiveSummary || '').trim()) {
            agentRadar.saveArchiveSnapshot(info.tool, info.sessionId, text, Number(r.messageCount) || 0);
            res.snapshots++;
          }
          continue;
        }
        // 只补扫描永远够不到的会话：冻结存档 / 已出 7 天补摘窗口
        const stranded = !!r.frozen || (Number(r.sourceUpdatedAt) || 0) < windowEdge;
        if (!stranded) continue;
        // 已有轮次定稿 = 文件曾被正常落盘过，如今缺失视为用户手动删除（删了就是删了），不重建
        if (agentRadar.latestRound(info.tool, info.sessionId)) continue;
        try {
          if (r.frozen) {
            if (!String(r.archiveSummary || '').trim()) {
              agentRadar.saveArchiveSnapshot(info.tool, info.sessionId, text, Number(r.messageCount) || 0);
              res.snapshots++;
            }
          } else if (agentRadar.lastRoundPoint(info.tool, info.sessionId) < (Number(r.messageCount) || 0)) {
            // 闭合一条补录轮推进游标：补摘扫描不再捞它（不触发 AI 重摘），文本可检索/蒸馏；
            // 闭合时间用会话自身时间（不是今天），否则老会话的定稿会全部挤在「近期轮次」
            agentRadar.insertRound(info.tool, info.sessionId, 0, Number(r.messageCount) || 0, text, 'backfill', Number(r.sourceUpdatedAt) || 0);
          }
          const out = saveSummaryNote(info, text, { roundLabel: '补录' });
          if (out.ok) {
            agentRadar.saveNoteSyncMark(info.tool, info.sessionId, mark);
            res.written++;
          } else {
            res.failed++;
            logger.warn('[RadarDigest] 存量补落盘失败 %s/%s: %s', info.tool, info.sessionId.slice(0, 16), out.error || out.skipped || '');
          }
        } catch (e: any) {
          res.failed++;
          logger.warn('[RadarDigest] 存量补落盘异常 %s/%s: %s', info.tool, info.sessionId.slice(0, 16), String(e?.message || e).slice(0, 160));
        }
      }
      if (page * pageSize >= (Number(total) || 0)) break;
    }
  } catch (e: any) {
    logger.warn('[RadarDigest] 存量补落盘扫描失败: %s', String(e?.message || e).slice(0, 160));
  }
  return res;
}
