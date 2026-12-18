/**
 * 雷达「本周开发动态」周报（提炼层③）：把本周高价值会话的 AI 摘要聚合成一份周报。
 * 与昨日简报（radar-brief）的分工：
 *   - 简报按「昨日消息时间窗」取材，不依赖会话摘要，只报昨天实际发生的动作；
 *   - 周报以「会话摘要」为主体素材——摘要已按会话沉淀（跨天长会话也能覆盖），
 *     适合回答「这周都干了什么」；取不到摘要的高价值会话退回「本周请求 + 最后结论」。
 * 取材范围：本周（周一 0 点起）源更新过的会话，价值分 ≥3、未标无价值、有实际消息。
 * 策略：按「周一日期」缓存（内存 + 重启后从落盘文件恢复）；落盘笔记库「qihang-work/周报/<周一日期>.md」；
 * 手动刷新（force）重新生成并覆盖。本周无符合条件会话时不调 AI。
 * 所有时间取本机本地时间（禁止 UTC 转换）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as appConfig from '../services/app-config';
import * as db from '../services/database';
import { agentRadar } from '../services/agent-radar';
import { generateWithPi } from '../services/ai-tools';
import { WEEKLIES_DIR } from './note-layout';
import logger from '../services/logger';

const SAVE_DIR = WEEKLIES_DIR;
const MIN_SCORE = 3;          // 与会话摘要门槛一致：摘要本身只为高价值会话生成
const MAX_SESSIONS = 40;      // 进 AI 素材的会话上限（每会话摘要 ≤400 字，总预算 ~16k）
const SUM_CHARS = 400;        // 单条摘要截断
const SEG_CHARS = 220;        // 无摘要会话的单段素材截断
const TIMEOUT_MS = 120_000;

let cacheWeek = '';
let cacheReport = '';
let cacheGeneratedAt = '';

/** 本地日期键 YYYY-MM-DD（本机时区，不用 toISOString） */
function dateKey(d = new Date()): string {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function timeLabel(d = new Date()): string {
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 本周区间：周一 0 点 → 下周一 0 点（本地时间）；返回 { start, end, key(周一日期) } */
function weekRange(): { start: number; end: number; key: string } {
  const s = new Date();
  s.setHours(0, 0, 0, 0);
  const wd = s.getDay() === 0 ? 7 : s.getDay(); // 周日按 7 算
  s.setDate(s.getDate() - (wd - 1));
  const e = new Date(s);
  e.setDate(e.getDate() + 7);
  return { start: s.getTime(), end: e.getTime(), key: dateKey(s) };
}

/** 消息噪声前缀：压缩续接、斜杠命令、附件块等（与 radar-brief 同口径） */
const NOISE_HEAD = [
  '<local-command', '<command-name>', 'This session is being continued',
  '<user_uploaded_files>', '[Image:', 'Caveat:',
];
function cleanMsg(text: unknown): string {
  return String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<user_uploaded_files>[\s\S]*?<\/user_uploaded_files>/g, '')
    .replace(/\[Image:[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function isNoiseMsg(t: string): boolean {
  return !t || NOISE_HEAD.some((p) => t.startsWith(p));
}

/** 单会话素材：有摘要用摘要（凝练度最高）；没有退回「本周请求 + 最后结论」 */
function sessionMaterial(s: any, range: { start: number; end: number }): string {
  const summary = String(s.summary || '').replace(/\s+/g, ' ').trim();
  if (summary) return summary.slice(0, SUM_CHARS);
  let msgs: any[] = [];
  try { msgs = agentRadar.messagesByRange(s.tool, s.sessionId, range.start, range.end) || []; } catch { msgs = []; }
  const asks: string[] = [];
  for (const m of msgs) {
    if (String(m.role) !== 'user') continue;
    const t = cleanMsg(m.content);
    if (isNoiseMsg(t) || asks.includes(t)) continue;
    asks.push(t.slice(0, 160));
    if (asks.length >= 3) break;
  }
  let conclusion = '';
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (String(msgs[i].role) !== 'assistant') continue;
    const t = cleanMsg(msgs[i].content);
    if (isNoiseMsg(t)) continue;
    conclusion = t.slice(0, SEG_CHARS);
    break;
  }
  return [asks.length ? '请求：' + asks.join(' / ') : '', conclusion ? '结果：' + conclusion : ''].filter(Boolean).join('　') || '（无可提炼内容）';
}

/** 收集本周高价值会话素材行 */
function collectWeekly(range: { start: number; end: number }): { lines: string[]; count: number } {
  // 单写者规则：影子会话（他机回填）不进本周报素材——周报按设备拆分，各设备只写自己的活动
  const { rows } = agentRadar.sessionsByRange(range.start, range.end, null, { localOnly: true });
  const usable = rows
    .filter((s: any) => (Number(s.valueScore) || 0) >= MIN_SCORE && Number(s.muted) !== 1 && (Number(s.messageCount) || 0) > 0)
    .sort((a: any, b: any) => (b.sourceUpdatedAt || 0) - (a.sourceUpdatedAt || 0))
    .slice(0, MAX_SESSIONS);
  const lines = usable.map((s: any) => {
    const proj = String(s.projectDir || '').split(/[\\/]/).filter(Boolean).pop() || '未知项目';
    return `- [${s.tool}] ${s.title || '（无标题）'}（${proj}）：${sessionMaterial(s, range)}`;
  });
  return { lines, count: usable.length };
}

/** 落盘：笔记库「qihang-work/周报/<周一日期>.md」，路径收敛在项目目录内 */
function saveToNote(report: string, wk: string): { ok: boolean; rel?: string; error?: string } {
  try {
    const proj = db.project.getDefault() || (db.project.list() as any[])[0] || null;
    if (!proj?.dir || !fs.existsSync(proj.dir)) return { ok: false, error: '没有可用的笔记库' };
    const abs = path.resolve(proj.dir, SAVE_DIR, `${wk}.md`);
    if (!abs.startsWith(path.resolve(proj.dir))) return { ok: false, error: '非法路径' };
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `# 本周开发动态 · ${wk} 起\n\n> 由 AI 汇总生成于 ${dateKey()} ${timeLabel()}；重新生成会覆盖本文件。\n\n${report}\n`, 'utf-8');
    const rel = path.relative(proj.dir, abs).replace(/\\/g, '/');
    return { ok: true, rel };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 从落盘文件恢复缓存（App 重启后内存缓存清空，避免重复调 AI） */
function loadFromFile(wk: string): { report: string; generatedAt: string } | null {
  try {
    const proj = db.project.getDefault() || (db.project.list() as any[])[0] || null;
    if (!proj?.dir || !fs.existsSync(proj.dir)) return null;
    const abs = path.resolve(proj.dir, SAVE_DIR, `${wk}.md`);
    if (!abs.startsWith(path.resolve(proj.dir)) || !fs.existsSync(abs)) return null;
    const lines = fs.readFileSync(abs, 'utf-8').split('\n');
    let genAt = '';
    let i = 0;
    for (; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('# ')) continue;
      if (line.startsWith('>')) {
        const m = line.match(/生成于\s*([\d-]+ [\d:]+)/);
        if (m) genAt = m[1];
        continue;
      }
      if (!line.trim()) continue;
      break;
    }
    const report = lines.slice(i).join('\n').trim();
    if (!report) return null;
    return { report, generatedAt: genAt };
  } catch {
    return null;
  }
}

/** 周报模型：设置页「昨日简报模型」（同属简报类场景），未配置走 pi 默认模型 */
function resolveWeeklyModel(override?: string): string | undefined {
  const explicit = String(override || '').trim();
  if (explicit) return explicit;
  const brief = String(appConfig.getConfig('briefModel') || '').trim();
  return brief || undefined;
}

/**
 * 本周开发动态主入口。force=true 重新生成并覆盖落盘。
 * 返回 { ok, report?, weekKey, generatedAt?, fromCache?, empty?, savedRel?, savedError?, error? }
 */
export async function getWeekly(force = false, model?: string): Promise<any> {
  const range = weekRange();
  const wk = range.key;
  if (!force && cacheWeek === wk && cacheReport) {
    return { ok: true, report: cacheReport, weekKey: wk, generatedAt: cacheGeneratedAt, fromCache: true };
  }
  if (!force) {
    const fromFile = loadFromFile(wk);
    if (fromFile) {
      cacheWeek = wk;
      cacheReport = fromFile.report;
      cacheGeneratedAt = fromFile.generatedAt;
      logger.info('[RadarWeekly] 从落盘文件恢复缓存: %s', wk);
      return { ok: true, report: fromFile.report, weekKey: wk, generatedAt: fromFile.generatedAt, fromCache: true };
    }
  }
  const modelPattern = resolveWeeklyModel(model);
  try {
    const { lines, count } = collectWeekly(range);
    if (!count) {
      return { ok: true, empty: true, report: '', weekKey: wk };
    }
    const startD = wk;
    const endD = dateKey(new Date(range.end - 1));
    const report = (
      await generateWithPi({
        prompt: [
          `你是「本周开发动态」汇总助手。本周为 ${startD} ~ ${endD}。以下是从本机 AI 编码工具会话摘要中整理的本周工作素材（每行一个会话，方括号是工具名）。请汇总成一份简洁的中文 markdown 周报。`,
          '',
          '## 本周会话素材',
          lines.join('\n'),
          '',
          '## 要求',
          '1. 只依据素材内容，不要编造；素材不足以支撑的部分不要写。',
          '2. 结构：先一段 2-3 句的总体概述，再按项目/主题归类分点陈述本周完成的实事；最后加「### 关键决策与踩坑」小节，只列素材中明确出现的方案选择、根因、故障与处理结论（没有就写「无」）。',
          '3. 同一事项的多次会话合并为一条，不要逐会话罗列；不同项目/主题的事项不得错误合并。',
          '4. 语言精炼（全文 800 字以内），突出做了什么、有什么值得注意的，不复述原始细节。',
        ].join('\n'),
        sessionId: 'radar_weekly_' + wk,
        modelPattern,
        timeoutMs: TIMEOUT_MS,
        releaseAfterRun: true,
      })
    ).trim();
    if (!report) return { ok: false, error: 'AI 返回空结果', weekKey: wk };
    cacheWeek = wk;
    cacheReport = report;
    cacheGeneratedAt = dateKey() + ' ' + timeLabel();
    const saved = saveToNote(report, wk);
    if (saved.ok) logger.info('[RadarWeekly] 周报落盘成功: %s', saved.rel);
    else logger.warn('[RadarWeekly] 周报落盘失败: ' + saved.error);
    return { ok: true, report, weekKey: wk, generatedAt: cacheGeneratedAt, fromCache: false, savedRel: saved.rel || '', savedError: saved.error || '' };
  } catch (e: any) {
    logger.warn('[RadarWeekly] 周报生成失败: %s', e?.message || e);
    return { ok: false, error: e?.message || String(e), weekKey: wk };
  }
}
