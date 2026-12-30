/**
 * 摘要文件结构升级（一次性存量迁移，2026-12-18）：
 * 把「无 frontmatter、无轮次时间线」的旧格式会话文件升级为当前结构
 * （frontmatter 元数据 + 首段摘要卡 + 「## 轮次时间线」R1），旧格式的摘要正文即唯一一轮定稿。
 *
 * 边界约定：
 *  - 正文一字不改：只在正文末尾追加轮次时间线，现有摘要作为 R1 原文；
 *  - id 靠「工具 + 文件名末段短锚」反查本机 radar.db 补全——旧文件里没有完整会话 id，
 *    查不到就留空（该文件不参与影子索引回填，等会话再次重摘时自然补齐）；
 *  - 人工修改保护：能用 db 摘要核对时，正文与 db 摘要不一致说明被人工改过，
 *    frontmatter.hash 写哨兵值（永远对不上），后续重摘按「人工编辑保护」只追加轮次不重写正文；
 *  - 幂等：已有 frontmatter 的文件直接跳过，重复执行无副作用。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SESSIONS_DIR, resolveNoteDir } from './note-layout';
import { parseFrontmatter, parseLegacyHead, bodyHash, composeNoteFile, type NoteFrontmatter } from './radar-note-save';
import { agentRadar } from '../services/agent-radar';
import logger from '../services/logger';

const TIMELINE_HEADING = '## 轮次时间线';
/** 人工修改过的旧文件写这个哨兵 hash：与正文实际 hash 永远不一致，保证后续重摘只追加不重写 */
const LEGACY_KEEP_HASH = 'legacy-keep';

export interface UpgradeResult {
  scanned: number;    // 扫到的会话文件数
  upgraded: number;   // 本次升级的文件数
  skipped: number;    // 已是新格式或无从升级（无摘要正文/无工具）
  noId: number;       // 升级了但反查不到完整会话 id（id 留空）
  errors: number;
  idFilled: number;   // 已是新格式但 id 为空的历史产物，本轮反查补全了 id 的文件数
}

/** 文件 mtime → 「YYYY-MM-DD HH:mm」（本机时区，缺字段时的兜底时间） */
function fmtMtime(ms: number): string {
  const d = new Date(ms || Date.now());
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 归一化比较（去空白）：判定文件正文与 db 摘要是否为同一份机器内容 */
function norm(s: string): string {
  return String(s || '').replace(/\s+/g, '');
}

/** 升级单个旧格式文件；返回 'upgraded' | 'skipped' | 'no-id' | null（失败） */
function upgradeFile(abs: string, fileName: string): 'upgraded' | 'skipped' | 'no-id' | null {
  let raw = '';
  try { raw = fs.readFileSync(abs, 'utf-8'); } catch { return null; }
  if (parseFrontmatter(raw)) return 'skipped';   // 已是新格式
  const head = parseLegacyHead(raw);
  if (!head.summary || !head.tool) return 'skipped'; // 非摘要文件（无正文或无工具线索）

  const tag = fileName.replace(/\.md$/i, '').split('-').pop() || '';
  const hit = agentRadar.findSessionByTag(head.tool, tag);
  const sessionId = hit?.sessionId || '';
  const timeLabel = head.updated || fmtMtime(0);

  // 正文：原样保留 + 追加轮次时间线（旧正文即 R1）
  const body = [
    raw.trimEnd(),
    '',
    TIMELINE_HEADING,
    '',
    `### R1 · ${timeLabel} · 定稿`,
    '',
    head.summary,
    '',
  ].join('\n');

  // 人工修改判定：db 里有摘要且与文件正文不一致 → 写哨兵 hash，后续只追加不重写
  const edited = !!hit?.summary && norm(hit.summary) !== norm(head.summary);
  const fm: NoteFrontmatter = {
    app: 'qihang-work',
    type: 'session',
    id: sessionId,
    tool: head.tool,
    project: head.projectDir,
    title: head.title,
    created: head.updated || head.extracted || fmtMtime(0),
    updated: head.extracted || head.updated || fmtMtime(0),
    humanEdited: edited ? 'true' : 'false',
    hash: edited ? LEGACY_KEEP_HASH : bodyHash(body),
  };
  try {
    fs.writeFileSync(abs, composeNoteFile(fm, body), 'utf-8');
  } catch (e: any) {
    logger.warn('[NoteUpgrade] 升级 %s 失败: %s', fileName, e?.message || e);
    return null;
  }
  return sessionId ? 'upgraded' : 'no-id';
}

/**
 * 执行一轮存量结构升级（幂等，可随时重入）：只处理默认笔记库 qihang-work/会话/*.md。
 * 失败不阻断调用方（结构升级失败时列表仍走旧格式兜底解析）。
 */
export function upgradeLegacySummaryNotes(reason = ''): UpgradeResult {
  const res: UpgradeResult = { scanned: 0, upgraded: 0, skipped: 0, noId: 0, errors: 0, idFilled: 0 };
  let dir: string | null = null;
  try { dir = resolveNoteDir(SESSIONS_DIR); } catch { dir = null; }
  if (!dir || !fs.existsSync(dir)) return res;
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { return res; }
  for (const f of files) {
    const abs = path.join(dir, f);
    try { if (!fs.statSync(abs).isFile()) continue; } catch { continue; }
    res.scanned++;
    const r = upgradeFile(abs, f);
    if (r === 'upgraded') res.upgraded++;
    else if (r === 'no-id') { res.upgraded++; res.noId++; }
    else if (r === 'skipped') res.skipped++;
    else res.errors++;
  }

  // 第二轮：已是新格式但 id 为空的文件（早期升级版没有反查逻辑 / findSessionByTag 曾对
  // mvs_…/sess_… 等带分隔符 id 失效，留下大量空 id，影子索引回填永远跳过它们）。
  // 反查命中即重写 frontmatter 的 id 行——正文与正文 hash 都不动，幂等可随时重跑。
  for (const f of files) {
    const abs = path.join(dir, f);
    let raw = '';
    try { if (!fs.statSync(abs).isFile()) continue; raw = fs.readFileSync(abs, 'utf-8'); } catch { continue; }
    const parsed = parseFrontmatter(raw);
    if (!parsed) continue;
    const fm = parsed.fm;
    if (String(fm.type || '').trim() === 'chat-session') continue; // 工作台自有对话摘要不归结构升级管
    if (String(fm.id || '').trim()) continue;          // 已有 id
    const tool = String(fm.tool || '').trim();
    const tag = f.replace(/\.md$/i, '').split('-').pop() || '';
    if (!tool || !tag) continue;                        // 无反查线索
    const hit = agentRadar.findSessionByTag(tool, tag);
    if (!hit?.sessionId) continue;                      // 库里确实没有：交给影子锚兜底
    fm.id = hit.sessionId;
    try {
      fs.writeFileSync(abs, composeNoteFile(fm, raw.slice(parsed.bodyStart)), 'utf-8');
      res.idFilled++;
    } catch (e: any) {
      logger.warn('[NoteUpgrade] 补全 %s 会话 id 失败: %s', f, e?.message || e);
    }
  }

  if (res.upgraded || res.errors || res.idFilled) {
    logger.info('[NoteUpgrade] 摘要文件结构升级（%s）：扫描 %d，升级 %d（其中无会话 id %d），补全 id %d，跳过 %d，失败 %d',
      reason || '启动', res.scanned, res.upgraded, res.noId, res.idFilled, res.skipped, res.errors);
  }
  return res;
}
