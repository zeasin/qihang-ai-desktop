/**
 * 记忆蒸馏（知识库「项目记忆」页手动触发，2026-12-18）：
 * 把该项目的会话素材（雷达轮次定稿，跨工具聚合；其次 qihang-work/项目/ 蒸馏档案）喂给 AI，
 * 提炼「值得长期记住」的知识条目草稿（名称 + 内容），返回给前端人工审阅——
 * 确认后才经 memory-store.addProjectEntryByName 写入 qihang-work/项目记忆/<项目名>.md
 * （一条记忆一节，同名追加不覆盖，与 memory_write 同口径）。
 * 蒸馏只出草稿不直接落盘：与「Agent 偏好自动沉淀」同一原则，人工审阅把关。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as appConfig from '../services/app-config';
import * as db from '../services/database';
import { agentRadar } from '../services/agent-radar';
import { generateWithPi } from '../services/ai-generate';
import { PROJECTS_DIR, getDefaultNoteRoot } from '../radar/note-layout';
import { listChatDigestNotes } from '../services/chat-digest';
import { projectMemorySections } from './memory-store';
import logger from '../services/logger';

const MAX_ROUNDS = 20;        // 进 AI 的轮次上限（按闭合时间取最近）
const PER_ROUND_CHARS = 400;  // 单轮定稿截断
const MAX_ENTRIES = 6;        // 单次蒸馏条目上限
const TIMEOUT_MS = 120_000;

function projectName(dir: string): string {
  return String(dir || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir || '';
}
function dateLabel(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 从 AI 输出中解析条目 JSON（容错：剥 ``` 围栏、截取首个 JSON 数组） */
function parseEntries(out: string): Array<{ name: string; content: string }> {
  let s = String(out || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = s.indexOf('[');
  const end = s.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('AI 输出中没有条目数组');
  const arr = JSON.parse(s.slice(start, end + 1));
  if (!Array.isArray(arr)) throw new Error('AI 输出不是数组');
  const entries: Array<{ name: string; content: string }> = [];
  for (const it of arr.slice(0, MAX_ENTRIES)) {
    const name = String(it?.name || '').trim().slice(0, 60);
    const content = String(it?.content || '').trim().slice(0, 1500);
    if (name && content) entries.push({ name, content });
  }
  if (!entries.length) throw new Error('AI 未产出有效条目');
  return entries;
}

/**
 * 蒸馏单个项目的记忆草稿。返回候选条目数组（前端审阅、可编辑后逐条写入）。
 * 素材优先级：雷达轮次定稿（最新 MAX_ROUNDS 轮）→ qihang-work/项目/ 蒸馏档案；两者皆无则跳过。
 */
export async function distillProjectMemoryDraft(
  project: string,
): Promise<{ ok: boolean; entries?: Array<{ name: string; content: string }>; skipped?: string; error?: string }> {
  const name = String(project || '').trim();
  if (!name) return { ok: false, error: '项目名不能为空' };

  // 素材 1：雷达轮次定稿 + 工作台 AI 对话沉淀（按项目目录 basename / 项目名匹配，按时间合并取最近 MAX_ROUNDS 轮）
  const materialLines: Array<{ ts: number; line: string }> = [];
  try {
    if (agentRadar.isEnabled()) {
      // 单写者规则：记忆蒸馏只取本机会话的素材（影子会话只参与检索/问雷达）；素材 = 会话顶层卡片
      const groups = agentRadar.projectSessionCards(3, { localOnly: true, limitPerProject: MAX_ROUNDS });
      let hit: { projectDir: string; rounds: any[] } | undefined;
      for (const g of groups.values()) {
        if (projectName(g.projectDir).toLowerCase() === name.toLowerCase()) { hit = g; break; }
      }
      if (hit) {
        for (const r of hit.rounds) {
          const card = String(r.summary || '').replace(/\s+/g, ' ').trim().slice(0, PER_ROUND_CHARS);
          materialLines.push({ ts: Number(r.closedAt) || 0, line: `- ${dateLabel(r.closedAt || 0)} [${r.tool || ''}] ${card}` });
        }
      }
    }
  } catch (e: any) {
    logger.warn('[MemoryDistill] 轮次定稿查询失败（忽略，继续用档案素材）: %s', e?.message || e);
  }
  // 素材 1b：工作台 AI 对话沉淀（qihang-work/AI对话/*.md）
  try {
    for (const note of listChatDigestNotes()) {
      const dirName = projectName(note.projectDir || '');
      const byDir = !!dirName && dirName.toLowerCase() === name.toLowerCase();
      const byName = !!note.project && note.project.toLowerCase() === name.toLowerCase();
      if (!byDir && !byName) continue;
      for (const r of note.rounds) {
        const card = String(r.summary || '').replace(/\s+/g, ' ').trim().slice(0, PER_ROUND_CHARS);
        if (!card) continue;
        materialLines.push({ ts: Number(r.tsMs) || 0, line: `- ${dateLabel(r.tsMs || 0)} [工作台对话] ${card}` });
      }
    }
  } catch (e: any) {
    logger.warn('[MemoryDistill] 工作台 AI 对话读取失败（忽略）: %s', e?.message || e);
  }
  const material = materialLines
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_ROUNDS)
    .map((x) => x.line)
    .join('\n');

  // 素材 2：蒸馏项目档案（qihang-work/项目/<项目名>.md）
  let archive = '';
  try {
    const root = getDefaultNoteRoot();
    if (root) {
      const abs = path.join(root, PROJECTS_DIR, `${name}.md`);
      if (fs.existsSync(abs)) archive = fs.readFileSync(abs, 'utf-8').slice(0, 4000);
    }
  } catch { /* 无笔记库时忽略 */ }

  if (!material && !archive) {
    return { ok: false, skipped: '没有可用素材：该项目最近没有会话定稿，也没有蒸馏项目档案' };
  }

  // 已有条目名：避免重复沉淀
  const existing = projectMemorySections(name).map((s) => s.name);

  const digestModel = String(appConfig.getConfig('digestModel') || '').trim() || undefined;
  const out = (
    await generateWithPi({
      prompt: [
        `你是「项目记忆」蒸馏助手。下面是项目「${name}」的工作素材（AI 会话定稿、工作台 AI 对话与项目档案）。`,
        '请提炼出**值得长期记住的知识**，输出 JSON 数组，每条形如 {"name":"记忆名称","content":"记忆内容"}，最多 6 条：',
        '- 只挑长期有效的知识：架构不变量、踩坑雷区、关键决策与理由、环境/部署约定、接口协议等；',
        '- 不要记「某天做了什么」这类过程性内容（那属于会话摘要）；已有同名记忆的不要重复；',
        '- content 用 Markdown，简洁成文（3-8 行）；name 一眼能看出记的是什么（如「登录模块坑」「部署约定」）。',
        existing.length ? `- 项目已有这些记忆，不要重复：${existing.join('、')}` : '',
        '',
        material ? `## 会话定稿素材（每轮一行，方括号是工具名；工作台对话标为 [工作台对话]）\n${material}` : '',
        archive ? `## 项目档案\n${archive}` : '',
      ].filter(Boolean).join('\n\n'),
      sessionId: 'memory_distill_' + name.slice(-12) + '_' + Date.now(),
      modelPattern: digestModel,
      timeoutMs: TIMEOUT_MS,
      releaseAfterRun: true,
    })
  ).trim();
  if (!out) return { ok: false, error: 'AI 未返回内容' };

  try {
    return { ok: true, entries: parseEntries(out) };
  } catch (e: any) {
    logger.warn('[MemoryDistill] 条目解析失败: %s', e?.message || e);
    return { ok: false, error: 'AI 输出无法解析为条目（' + (e?.message || e) + '）' };
  }
}
