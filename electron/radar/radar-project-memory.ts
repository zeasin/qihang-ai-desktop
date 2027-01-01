/**
 * 雷达提炼层④：项目记忆蒸馏。
 * 把同一 project_dir 下全部「轮次定稿」（radar_session_round，跨工具聚合）蒸馏成一份
 * 可长期维护的「项目档案」：项目现状概述 / 已完成 / 关键决策 / 当前状态与遗留。
 * 与其他提炼层的分工：
 *   - 会话摘要/轮次定稿按「会话」沉淀；本项目按「项目」聚合——用户复用知识时是按项目提问的，
 *     项目档案是问雷达、断点续接、笔记检索的共同上游；
 *   - 只读 radar.db 的只读连接 + 写回走 worker 写入端（与摘要同模式），不出机器。
 * 去重：radar_project_memory 记录每个项目上次蒸馏覆盖的定稿数与最新闭合时间，
 * 两者都没变（该项目没有新定稿）就跳过，避免每天重复调 AI 重写同一份档案。
 * 落盘：默认笔记库「qihang-work/项目/<项目名>.md」，按项目名幂等覆盖。
 * 触发：昨日简报生成前的轮次闭合之后（此时昨日定稿刚落库，档案吃得到最新一轮）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as appConfig from '../services/app-config';
import * as db from '../services/database';
import { digestHost as agentRadar } from './digest-host';
import { generateWithPi } from '../services/ai-generate';
import { sanitizeName } from './radar-note-save';
import { PROJECTS_DIR, SESSIONS_DIR, getDefaultNoteRoot } from './note-layout';
import { listChatDigestNotes } from '../services/chat-digest';
import logger from '../services/logger';

/** 项目档案落盘目录（知识库「项目记忆」页枚举同一目录） */
export const MEMORY_SAVE_DIR = PROJECTS_DIR;
const SAVE_DIR = MEMORY_SAVE_DIR;
const MIN_SCORE = 3;            // 与会话摘要门槛一致
const MAX_ROUNDS = 40;          // 进 AI 的轮次上限（按闭合时间取最近）
const PER_ROUND_CHARS = 500;    // 单轮定稿截断（卡片 8 行内，500 字保主体）
const TIMEOUT_MS = 120_000;

/** 从定稿卡解析「结果与遗留」行（断点续接卡片用），解析不到返回空串 */
export function parseResume(summary: string): string {
  const m = String(summary || '').match(/\*\*结果与遗留\*\*[：:]?\s*([^\n]+)/);
  return (m ? m[1] : '').replace(/\*\*/g, '').trim();
}

/** 项目名：目录 basename（与文件名一致化交给 sanitizeName） */
function projectName(dir: string): string {
  return String(dir || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir || '';
}
/** 项目目录归一化键：统一斜杠与大小写，用于把工作台对话并入雷达的同一项目分组（不改雷达原有游标键） */
function normDirKey(dir: string): string {
  return String(dir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
function dateLabel(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 落盘：默认笔记库「qihang-work/项目/<项目名>.md」，按文件名幂等覆盖 */
function saveMemoryNote(name: string, content: string): { ok: boolean; rel?: string; skipped?: string; error?: string } {
  const body = String(content || '').trim();
  if (!body) return { ok: false, skipped: '空档案' };
  const root = getDefaultNoteRoot();
  if (!root) return { ok: false, skipped: '没有可用的笔记库' };
  const abs = path.resolve(root, SAVE_DIR, `${sanitizeName(name) || '未命名项目'}.md`);
  if (!abs.startsWith(root)) return { ok: false, error: '非法路径' };
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body + '\n', 'utf-8');
    return { ok: true, rel: path.relative(root, abs).replace(/\\/g, '/') };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 档案文件当前是否存在（游标去重前的存在性校验：文件没了就该重蒸） */
function projectArchiveExists(name: string): boolean {
  try {
    const root = getDefaultNoteRoot();
    if (!root) return false;
    const abs = path.resolve(root, SAVE_DIR, `${sanitizeName(name) || '未命名项目'}.md`);
    if (!abs.startsWith(root)) return false;
    return fs.existsSync(abs);
  } catch { return false; }
}

/**
 * 项目记忆蒸馏主入口：扫描全部有轮次定稿的项目，跳过无新定稿的，其余逐个调 AI 蒸馏。
 * 串行执行（与摘要队列同模式，限流环境下失败静默、下次触发自然重试）。
 * 返回本次实际蒸馏的项目数。
 */
export async function distillProjectMemories(force = false): Promise<number> {
  let groups: Map<string, { projectDir: string; rounds: any[] }>;
  try {
    // 单写者规则：项目档案蒸馏只取本机会话的素材（影子会话只参与检索/问雷达）。
    // 素材 = 每个会话的顶层卡片（按主题归并过整场会话），不再是最近的块：块只是一个片段，
    // 顶层卡片才是一场会话的完整结论；形状与 projectRounds 一致（rounds 数组）
    groups = agentRadar.isEnabled()
      ? agentRadar.projectSessionCards(MIN_SCORE, { localOnly: true, limitPerProject: MAX_ROUNDS })
      : new Map();
  } catch (e: any) {
    logger.warn('[RadarProjectMemory] 项目轮次查询失败: %s', e?.message || e);
    groups = new Map();
  }
  // 合并工作台 AI 对话沉淀（笔记库 qihang-work/AI对话/*.md，按 project_dir 归属到对应项目）：
  // 与雷达轮次定稿同权参与项目档案蒸馏，让工作台问答的结论也进入项目记忆。
  try {
    const keyByNorm = new Map<string, string>();
    for (const [k, g] of groups) keyByNorm.set(normDirKey(g.projectDir), k);
    let added = 0;
    for (const note of listChatDigestNotes()) {
      const dirRaw = String(note.projectDir || '').trim();
      if (!dirRaw) continue; // 未绑定代码工作区的对话不归属到项目档案
      const norm = normDirKey(dirRaw);
      if (!norm) continue;
      let key = keyByNorm.get(norm);
      if (!key) {
        key = norm;
        keyByNorm.set(norm, key);
        groups.set(key, { projectDir: dirRaw, rounds: [] });
      }
      const g = groups.get(key)!;
      for (const r of note.rounds) {
        if (!r.summary) continue;
        g.rounds.push({
          tool: '工作台对话', sessionId: note.sessionId, title: note.title, roundNo: r.no,
          summary: r.summary, closedAt: r.tsMs || Date.now(), closeReason: 'chat_digest',
        });
        added++;
      }
    }
    if (added) {
      for (const g of groups.values()) {
        g.rounds.sort((a, b) => (Number(a.closedAt) || 0) - (Number(b.closedAt) || 0));
      }
      logger.info('[RadarProjectMemory] 工作台 AI 对话轮次并入 %d 条', added);
    }
  } catch (e: any) {
    logger.warn('[RadarProjectMemory] 读取工作台 AI 对话沉淀失败（忽略）: %s', e?.message || e);
  }
  if (!groups.size) return 0;

  let distilled = 0;
  for (const [key, g] of groups) {
    try {
      // 有定稿但被时间窗挡住的会话不出定稿 → 轮次本来就只来自已闭合内容，这里只做去重
      const roundCount = Math.min(g.rounds.length, MAX_ROUNDS);
      const maxClosedAt = Math.max(...g.rounds.map((r) => r.closedAt || 0));
      if (!force) {
        const prev = agentRadar.getProjectMemory(key);
        if (prev && prev.roundCount === roundCount && prev.maxClosedAt === maxClosedAt) {
          // 游标说「这个项目蒸馏过且没有新定稿」——但档案文件可能已经没了
          // （笔记库被清空/改名/目录迁移）。档案文件才是事实源：文件不在就重蒸补回，
          // 否则游标会一直把「文件缺失」的项目挡在去重之外，档案永远补不回来（2026-12-18 修）。
          if (projectArchiveExists(projectName(g.projectDir))) continue;
          logger.info('[RadarProjectMemory] 游标在但档案文件缺失，重新蒸馏补回: %s', projectName(g.projectDir));
        }
      }

      // 取材：最近的 MAX_ROUNDS 轮，每轮一行「日期 · 工具 · 定稿卡」
      const rounds = g.rounds.slice(-MAX_ROUNDS);
      const material = rounds.map((r) => {
        const card = String(r.summary || '').replace(/\s+/g, ' ').trim().slice(0, PER_ROUND_CHARS);
        return `- ${dateLabel(r.closedAt)} [${r.tool}] ${card}`;
      }).join('\n');

      const digestModel = String(appConfig.getConfig('digestModel') || '').trim() || undefined;
      const name = projectName(g.projectDir);
      const memory = (
        await generateWithPi({
          prompt: [
            `你是「项目档案」蒸馏助手。下面是项目「${name}」在本机多个 AI 工具与工作台 AI 对话中的全部会话定稿（每轮一行，方括号是工具名，工作台对话标为 [工作台对话]，按时间升序）。请把它们蒸馏成一份可长期维护的项目档案，严格按以下格式输出（markdown，不超过 20 行）：`,
            '',
            '**项目现状**：2-3 句概括项目当前进展到哪一步',
            '**已完成**：已落定的工作，按主题归并（不逐轮罗列），每条一行',
            '**关键决策/结论**：重要的方案选择、根因、约定（没有就写「无」）',
            '**当前状态与遗留**：进行中的事、待跟进事项、已知问题（没有就写「无」）',
            '',
            '要求：只依据定稿内容，不要编造；定稿之间冲突时以较新的为准；已被后续轮次完成或推翻的内容不要保留；语言精炼。',
            '',
            '## 轮次定稿素材',
            material,
          ].join('\n'),
          sessionId: 'radar_project_memory_' + key.slice(-12) + '_' + Date.now(),
          modelPattern: digestModel,
          timeoutMs: TIMEOUT_MS,
          releaseAfterRun: true,
        })
      ).trim();
      if (!memory) continue;

      const content = [
        `# 项目档案 · ${name}`,
        '',
        `> 自动蒸馏（智能体雷达 + 工作台 AI 对话） · 项目：${g.projectDir}`,
        `> 更新：${dateLabel(Date.now())} · 覆盖最近 ${roundCount} 轮会话定稿（有新定稿时自动重新蒸馏并覆盖本文件）`,
        '',
        memory,
        '',
      ].join('\n');
      const saved = saveMemoryNote(name, content);
      if (saved.ok) logger.info('[RadarProjectMemory] 项目档案已落盘: %s', saved.rel);
      else if (saved.error) logger.warn('[RadarProjectMemory] 项目档案落盘失败（%s）: %s', name, saved.error);
      else logger.info('[RadarProjectMemory] 项目档案落盘跳过（%s）: %s', saved.skipped, name);
      // 游标只在档案真的落盘时写回（2026-12-18 修）：
      // 游标是「这个项目蒸馏到哪了」的去重依据，档案文件才是事实源。
      // 以前两者解耦（落盘失败也写游标），结果：笔记库被清空/改名后，
      // 库里留着游标、档案文件却没了，下一轮又因「游标没变」被跳过 → 档案永远补不回来。
      // 现在落盘失败不写游标，下一轮自动重蒸补回；跳过的情形（没笔记库）同样不写。
      if (saved.ok) {
        agentRadar.saveProjectMemory(key, g.projectDir, roundCount, maxClosedAt);
      } else {
        logger.info('[RadarProjectMemory] 未写游标（档案未落盘），下轮自动重蒸: %s', name);
      }
      distilled++;
    } catch (e: any) {
      logger.warn('[RadarProjectMemory] 项目蒸馏失败（%s）: %s', projectName(g.projectDir), String(e?.message || e).slice(0, 120));
    }
  }
  return distilled;
}

/** 断点续接卡片：每个项目最近一轮定稿，解析「结果与遗留」行（无该行退回定稿首行） */
export function resumeCards(limit = 8): any[] {
  try {
    const rows = agentRadar.latestRoundPerProject(MIN_SCORE, limit) || [];
    return rows.map((r) => ({
      projectDir: r.projectDir,
      project: projectName(r.projectDir),
      tool: r.tool,
      sessionId: r.sessionId,
      title: r.title,
      closedAt: r.closedAt,
      resume: parseResume(r.summary) || String(r.summary || '').split('\n')[0].replace(/\*\*/g, '').trim(),
    }));
  } catch {
    return [];
  }
}

/** 手动蒸馏（IPC 用）：force=true 忽略去重游标全部重蒸 */
export async function distillProjectsManual(): Promise<{ ok: boolean; count: number; error?: string }> {
  try {
    const n = await distillProjectMemories(true);
    return { ok: true, count: n };
  } catch (e: any) {
    return { ok: false, count: 0, error: e?.message || String(e) };
  }
}

/** 段落自称已完成的直接剔除（遗留行常是「X 已完成；Y 进行中」的混合句，按分号拆开判） */
const SEG_DONE_RE = /^(?:已|均已|全部|基本|都)(?:完成|处理|上线|交付|解决|修复|关闭|归档)/;

/**
 * 雷达遗留清单（今日待办候选原料）：解析近 N 天各会话**顶层卡片**的「结果与遗留」行，
 * 按分号拆成条目、剔除自称已完成与「无」，每条带上会话时间（做时效闸的龄期锚）。
 * 读顶层卡片而不是块：块级遗留是"那一刻"的状态（第 3 段待验证、第 4 段已验证通过），
 * 顶层卡片在归并时已按最新状态消解，不会把早已完成的旧遗留当待办捞出来。
 */
export function radarFollowups(windowDays = 7, limit = 60): Array<{ text: string; date: number; file: string }> {
  const out: Array<{ text: string; date: number; file: string }> = [];
  try {
    const rows = agentRadar.recentSessionCards(windowDays * 86_400_000, limit) || [];
    for (const r of rows) {
      const resume = parseResume(r.summary);
      if (!resume || /^(?:无|暂无)$/.test(resume)) continue;
      for (const seg of resume.split(/[；;]/).map((s: string) => s.trim()).filter(Boolean)) {
        if (SEG_DONE_RE.test(seg) || /^(?:无|暂无)/.test(seg)) continue;
        out.push({
          text: seg.slice(0, 80),
          date: r.sourceUpdatedAt || 0,
          file: `${SESSIONS_DIR}/${String(r.title || r.sessionId || '').replace(/\s+/g, ' ').slice(0, 30)}`,
        });
      }
      if (out.length >= limit * 2) break;
    }
  } catch { /* 轮次表未就绪时返回空 */ }
  return out;
}
