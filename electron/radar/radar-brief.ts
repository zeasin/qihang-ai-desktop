/**
 * 昨日简报：雷达 AI 简报（替代今天页原规则「引擎简报」）。
 * 内容四块：昨日 AI 工具动态（只取昨日时间窗内的消息，不用会话累计摘要）+ 昨日笔记库动态（日期命名的当日文档摘录，
 * 长期维护文档只记「有改动」不喂正文）+ 昨日工单动态（新建/流转/完结）+ 今日待办（实时）。
 * 笔记库内容由笔记库子助手读原文摘录提炼，不进会话分片；子助手失败时原文摘录直接降级给主汇总。
 * 策略：按「昨日日期」缓存（内存 + 重启后从落盘文件恢复）；当天首次生成后落盘笔记库
 * 「qihang-work/简报/<昨日日期>-<设备名>.md」并推送飞书一次（按设备分文件：两台设备各自生成的同日
 * 简报内容天然不同，分文件落盘互不覆盖，跨设备同步时不冲突）；
 * 手动刷新重新生成并覆盖落盘文件（不重推，防刷屏）。昨日无任何 AI 会话、文档更新与工单动态时不调 AI。
 * 所有时间取本机本地时间（禁止 UTC 转换）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as appConfig from '../services/app-config';
import * as db from '../services/database';
import * as ticketStore from '../services/tickets';
import * as feishu from '../services/feishu';
import * as pageData from '../services/page-data';
import { q } from '../services/database';
import { agentRadar } from '../services/agent-radar';
import { flushRoundClosures } from './radar-digest';
import { distillProjectMemories, radarFollowups } from './radar-project-memory';
import { generateWithPi } from '../services/ai-tools';
import { pickTodayTodos, renderTodoCandidates, type PickedTodo, type TodoContextDoc } from './todo-picker';
import { BRIEFS_DIR } from './note-layout';
import logger from '../services/logger';

const SHARD_THRESHOLD = 20;    // 昨日会话超过该数量后分片（文档走笔记库子助手，不计入分片）
const SHARD_SIZE = 10;
const MAX_PARALLEL = 3;
const NOTE_PER_FILE_CHARS = 1500;   // 笔记摘录单篇上限
const NOTE_TOTAL_CHARS = 16_000;    // 笔记摘录总预算（篇数极多时按篇均摊，下限 200）
const NOTE_SUMMARY_CHARS = 4000;    // 笔记库子助手输出并入主汇总的上限
const PER_MSG_CHARS = 200;     // 会话首条用户消息截断
const BRIEF_TIMEOUT_MS = 120_000;
const SAVE_DIR = BRIEFS_DIR;

/** 设备名（文件名清洗版）：简报按「日期-设备」分文件，多设备各自生成不冲突 */
function deviceTag(): string {
  try {
    return String(os.hostname() || '本机')
      .replace(/[\\/:*?"<>|\r\n\t\s]/g, '-')
      .replace(/^[.\-]+|[.\-]+$/g, '')
      .slice(0, 30) || '本机';
  } catch { return '本机'; }
}

let cacheDate = '';
let cacheBrief = '';
let cacheGeneratedAt = '';
let pushedDate = '';
let inflight: Promise<any> | null = null;
let inflightDate = '';

/** 本地日期键 YYYY-MM-DD（本机时区，不用 toISOString） */
function dateKey(d = new Date()): string {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function timeLabel(d = new Date()): string {
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function startOfDayTs(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
/** 昨日区间（本地时间 0 点 ~ 24 点）与日期键 */
function yesterdayRange(): { start: number; end: number; key: string } {
  const s = new Date();
  s.setDate(s.getDate() - 1);
  s.setHours(0, 0, 0, 0);
  const e = new Date(s);
  e.setDate(e.getDate() + 1);
  return { start: s.getTime(), end: e.getTime(), key: dateKey(s) };
}
function fmtTs(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 消息噪声前缀：压缩续接、斜杠命令、附件块等，不是真正的对话内容 */
const NOISE_HEAD = [
  '<local-command', '<command-name>', 'This session is being continued',
  '<user_uploaded_files>', '[Image:', 'Caveat:',
];

/** 清洗消息正文：去掉上传文件块、图片标记、空白折叠 */
function cleanMsg(text: unknown): string {
  return String(text || '')
    .replace(/<user_uploaded_files>[\s\S]*?<\/user_uploaded_files>/g, '')
    .replace(/\[Image:[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function isNoiseMsg(t: string): boolean {
  return !t || NOISE_HEAD.some((p) => t.startsWith(p));
}

/**
 * 昨日 AI 会话聚合：只取「昨天时间窗内的消息」，不用会话累计摘要。
 * 两个坑：①radar_session.source_updated_at 来自源文件 mtime，resume/压缩等触碰会让老会话落进昨日区间；
 * ②summary 是整段会话的滚动摘要，覆盖很早以前的历史，直接喂给简报会把很久以前完成的事写成昨日动态。
 * 因此以消息 ts 是否有昨日数据判定「昨天真的动过」，内容也只取昨日新增的请求与最后一条结论。
 */
function collectAiSide(range: { start: number; end: number }): { lines: string[]; count: number; docs: TodoContextDoc[]; touched: number } {
  // 单写者规则：简报是本机活动记录（按 日期-设备名 落盘），影子会话（他机回填）不进素材
  const result = agentRadar.sessionsByRange(range.start, range.end, null, { localOnly: true });
  const lines: string[] = [];
  const docs: TodoContextDoc[] = [];
  let active = 0;
  for (const s of result.rows) {
    const tool = String(s.tool);
    const sessionId = String(s.sessionId);
    let msgs: any[] = [];
    try { msgs = agentRadar.messagesByRange(tool, sessionId, range.start, range.end) || []; } catch { msgs = []; }
    if (!msgs.length) continue; // 昨天没有实际消息 → 不算昨日动态
    active++;
    const title = String(s.title || '（无标题）');
    const asks: string[] = [];
    for (const m of msgs) {
      if (String(m.role) !== 'user') continue;
      const t = cleanMsg(m.content);
      if (isNoiseMsg(t) || asks.includes(t)) continue;
      asks.push(t.slice(0, PER_MSG_CHARS));
      if (asks.length >= 4) break;
    }
    let conclusion = '';
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (String(msgs[i].role) !== 'assistant') continue;
      const t = cleanMsg(msgs[i].content);
      if (isNoiseMsg(t)) continue;
      conclusion = t.slice(0, PER_MSG_CHARS * 2);
      break;
    }
    if (!asks.length && !conclusion) continue;
    const lastTs = Number(msgs[msgs.length - 1].ts) || s.sourceUpdatedAt;
    const seg = [`- [${tool}] ${title}（昨日 ${msgs.length} 条消息，最后活动 ${fmtTs(lastTs)}）`];
    if (asks.length) seg.push(`  昨日请求：${asks.join(' / ')}`);
    if (conclusion) seg.push(`  昨日结果：${conclusion}`);
    lines.push(seg.join('\n'));
    // 主题索引用：只取昨日片段，判断待办是否与昨天在做的事相关
    docs.push({ title, text: [asks.join(' '), conclusion].filter(Boolean).join(' ') });
  }
  return { lines, count: active, docs, touched: result.total };
}

/** 文档正文摘录：只有「日期命名且日期正好是昨天」的当日文档才可信，长期维护文档正文是历史积累 */
const DATED_DOC_RE = /^(\d{4}-\d{2}-\d{2})(?:\D|$)/;

/** 昨日笔记库动态：当天更新的文档；待办/跟进为实时状态（归「今日待办」节） */
async function collectNoteSide(range: { start: number; end: number }, digest: any, dk: string): Promise<{
  lines: string[]; pendingTodos: number; followups: number; dayFiles: string[];
  excerpts: Array<{ label: string; content: string }>;
  dayDocs: TodoContextDoc[];
}> {
  const lines: string[] = [];
  let pendingTodos = 0;
  let followups = 0;
  try {
    const d: any = digest;
    pendingTodos = (d?.todos || []).filter((t: any) => !t.done).length;
    followups = (d?.followups || []).filter((f: any) => !f.done).length;
    if (followups) lines.push(`- 跟进事项 ${followups} 条`);
  } catch { /* 笔记库未配置时跳过 */ }
  const files = await pageData.getRecentFiles(null, range) || [];
  const docDate = (f: any) => (String(f.rel || '').split('/').pop() || '').match(DATED_DOC_RE)?.[1] || '';
  // 日期命名但不是昨天的文档（例如凌晨刚生成的昨天日报）一律不参与，避免把历史简报再喂回去
  const dated = files.filter((f: any) => docDate(f) === dk);
  const longTerm = files.filter((f: any) => !docDate(f));
  const dayFiles = [
    ...dated.map((f: any) => `${f.rel}（${f.projectName}，${fmtTs(f.mtime)}）`),
    ...longTerm.map((f: any) => `${f.rel}（${f.projectName}，${fmtTs(f.mtime)}，长期维护文档：仅表示昨日有改动，内容为历史积累）`),
  ];
  const allotment = Math.min(NOTE_PER_FILE_CHARS, Math.max(200, Math.floor(NOTE_TOTAL_CHARS / Math.max(dated.length, 1))));
  const excerpts = dated
    .map((f: any) => ({ label: `${f.rel}（${f.projectName}）`, content: readDocExcerpt(f.full, allotment) }))
    .filter((x: any) => x.content);
  // 主题索引：文档名 + 摘录正文（用于判断待办是否与昨天更新的文档相关）
  // 标题用「文件名（上级目录）」而不是整条路径：路径会自我命中（"商丘爱松桐"必然出现在自己的路径里）
  const excerptByLabel = new Map(excerpts.map((x: any) => [x.label, x.content]));
  const dayDocs: TodoContextDoc[] = dated.map((f: any) => {
    const segs = String(f.rel || '').split('/');
    const base = (segs.pop() || '').replace(/\.md$/i, '');
    const parent = segs[segs.length - 1] || '';
    const title = parent ? `${base}（${parent}）` : base;
    return { title, text: String(excerptByLabel.get(`${f.rel}（${f.projectName}）`) || '').slice(0, 800) };
  });
  return { lines, pendingTodos, followups, dayFiles, excerpts, dayDocs };
}

/** 单篇文档摘录：剥 frontmatter 后按 allotment 截断；读取失败返回空（该篇不进子助手） */
function readDocExcerpt(full: string, allotment: number): string {
  try {
    return fs.readFileSync(full, 'utf-8')
      .replace(/^---\r?\n[\s\S]*?\r?\n---/, '')
      .trim()
      .slice(0, allotment);
  } catch {
    return '';
  }
}

/**
 * 昨日工单动态：昨天新建 / 流转 / 完结的工单 + 当前未完结工单（实时）。
 * 排除「待办」类型（属今日待办口径），只汇总真正的工单。
 */
function collectTicketSide(range: { start: number; end: number }, dk: string): {
  lines: string[]; created: number; flowed: number; closed: number; open: number;
} {
  const lines: string[] = [];
  const startStr = dk + ' 00:00:00';
  const endStr = dateKey(new Date(range.end)) + ' 00:00:00';
  let created = 0;
  let flowed = 0;
  let closed = 0;
  let open = 0;

  try {
    // 工单内容直接读笔记库正本 md（不再读 SQLite tickets 表）
    const all = ticketStore.list().filter((t: any) => String(t['类型'] || '') !== '待办');
    const rows = all.filter((t: any) => {
      const c = String(t.created_at || '');
      return c >= startStr && c < endStr;
    }).sort((a: any, b: any) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    created = rows.length;
    for (const t of rows.slice(0, 8)) {
      const bits = [t['类型'], t['项目'], t['处理人'] ? '处理人 ' + t['处理人'] : '', t['状态']].filter(Boolean).join(' / ');
      lines.push(`- 新建工单《${t['标题'] || '（无标题）'}》${bits ? '（' + bits + '）' : ''}`);
    }
    if (rows.length > 8) lines.push(`- 其余新建工单 ${rows.length - 8} 条`);
  } catch { /* 正本目录不可用时跳过 */ }

  try {
    const all = ticketStore.list().filter((t: any) => String(t['类型'] || '') !== '待办');
    const done = all.filter((t: any) => {
      const c = String(t['完结时间'] || '');
      return c >= startStr && c < endStr;
    }).sort((a: any, b: any) => String(a['完结时间'] || '').localeCompare(String(b['完结时间'] || '')));
    closed = done.length;
    for (const t of done.slice(0, 8)) {
      const bits = [t['项目'], t['处理人'] ? '处理人 ' + t['处理人'] : ''].filter(Boolean).join(' / ');
      lines.push(`- 完结工单《${t['标题'] || '（无标题）'}》${bits ? '（' + bits + '）' : ''}`);
    }
    if (done.length > 8) lines.push(`- 其余完结工单 ${done.length - 8} 条`);
  } catch { /* 同上 */ }

  try {
    const nodes = q<any>(`SELECT record_id, status, handler_name, entered_at
      FROM ticket_flow_nodes
      WHERE entered_at >= ? AND entered_at < ?
      ORDER BY entered_at`, startStr, endStr);
    const visible = nodes.filter((n: any) => String(ticketStore.get(Number(n.record_id))?.['类型'] || '') !== '待办');
    flowed = visible.length;
    for (const n of visible.slice(0, 10)) {
      const title = String(ticketStore.get(Number(n.record_id))?.['标题'] || '');
      lines.push(`- 工单流转《${title || '（无标题）'}》→ ${n.status || ''}${n.handler_name ? '（' + n.handler_name + '）' : ''}`);
    }
    if (visible.length > 10) lines.push(`- 其余流转 ${visible.length - 10} 次`);
  } catch { /* 同上 */ }

  try {
    const opens = ticketStore.list({ openOnly: true }).filter((t: any) => String(t['类型'] || '') !== '待办');
    open = opens.length;
    const withPromise = opens.filter((t: any) => String(t['承诺时间'] || '').trim());
    for (const t of (withPromise.length ? withPromise : opens).slice(0, 8)) {
      const bits = [t['状态'], t['处理人'] ? '处理人 ' + t['处理人'] : '', t['承诺时间'] ? '承诺 ' + t['承诺时间'] : ''].filter(Boolean).join(' / ');
      lines.push(`- 未完结工单《${t['标题'] || '（无标题）'}》${bits ? '（' + bits + '）' : ''}`);
    }
    if (opens.length > 8) lines.push(`- 其余未完结工单 ${opens.length - 8} 条`);
  } catch { /* 同上 */ }

  return { lines, created, flowed, closed, open };
}

/**
 * 今日待办（实时）：笔记库待办/跟进 + 应用手动待办，过四道闸（已完结、已过时、归档、重复），
 * 再按「与昨日动态的相关度」排序，只把候选交给 AI，避免整条待办都是陈年旧账。
 */
function collectTodayTodos(digest: any, contextDocs: TodoContextDoc[], activeSince: number): { items: PickedTodo[]; dropped: number } {
  let localTasks: any[] = [];
  // 2026-11-21 待办并入工单：类型='待办' 的 tickets 行，映射回旧待办形状（title/status/created_at）
  try { localTasks = ticketStore.list({ type: '待办' }).map((t: any) => ({ id: t.id, title: t['标题'], status: ticketStore.isClosed(t['状态']) ? 'done' : 'pending', created_at: t.created_at })); } catch { localTasks = []; }
  // 时效窗口默认 14 天，可在 config.json 里用 briefTodoWindowDays 调整
  let windowDays = 0;
  try { windowDays = Number(appConfig.getConfig('briefTodoWindowDays') || 0); } catch { windowDays = 0; }
  // 雷达遗留：轮次定稿「结果与遗留」解析出的待跟进（前置闭合刚落的新定稿也在内）
  let followups: ReturnType<typeof radarFollowups> = [];
  try { followups = radarFollowups(Math.max(windowDays > 0 ? windowDays : 14, 7)); } catch { followups = []; }
  const picked = pickTodayTodos({
    digest: digest || { todos: [], followups: [], logs: [] },
    localTasks,
    contextDocs,
    radarFollowups: followups,
    activeSince,
    windowDays: windowDays > 0 ? windowDays : undefined,
  });
  const s = picked.stats;
  const dropped = s.droppedDone + s.droppedStale + s.droppedArchive + s.droppedDup;
  logger.info(
    '[RadarBrief] 今日待办筛选：扫描 %s 条未完成条目 → 保留 %s 条（剔除 已完结 %s / App生成 %s / 过时 %s / 归档 %s / 重复 %s），取前 %s 条给 AI',
    s.total, s.kept, s.droppedDone, s.droppedApp, s.droppedStale, s.droppedArchive, s.droppedDup, picked.items.length,
  );
  return { items: picked.items, dropped };
}

/** 落盘：默认笔记库「qihang-work/简报/YYYY-MM-DD-<设备名>.md」，路径收敛在项目目录内 */
function saveToNote(brief: string, dk: string): { ok: boolean; rel?: string; error?: string } {
  try {
    const proj = db.project.getDefault() || (db.project.list() as any[])[0] || null;
    if (!proj?.dir || !fs.existsSync(proj.dir)) return { ok: false, error: '没有可用的笔记库' };
    const abs = path.resolve(proj.dir, SAVE_DIR, `${dk}-${deviceTag()}.md`);
    if (!abs.startsWith(path.resolve(proj.dir))) return { ok: false, error: '非法路径' };
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `# 昨日简报 · ${dk}\n\n> 由 AI 汇总生成于 ${dateKey()} ${timeLabel()}（设备：${deviceTag()}）；刷新今天页会重新生成并覆盖本文件。\n\n${brief}\n`, 'utf-8');
    const rel = path.relative(proj.dir, abs).replace(/\\/g, '/');
    return { ok: true, rel };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 飞书推送（10 秒超时保护，进程内每 Natural 日只推一次） */
async function pushFeishu(brief: string, dk: string): Promise<{ ok: boolean; error?: string }> {
  if (pushedDate === dk) return { ok: true, skipped: true } as any;
  const url = String(appConfig.getConfig('feishuWebhookUrl') || '');
  if (!url) return { ok: false, error: 'Webhook URL 未配置' };
  feishu.setWebhook(url); // 重启后 feishu 模块内部 webhook 为空，推送前主动注入
  const plain = brief.replace(/[#*`>\-]{1,3}/g, '').replace(/\n{3,}/g, '\n\n').trim();
  const text = `📋 昨日简报 · ${dk}\n\n${plain.length > 1500 ? plain.slice(0, 1500) + '…' : plain}`;
  try {
    const r = await Promise.race([
      feishu.sendViaWebhook(url, text),
      new Promise((_, rej) => setTimeout(() => rej(new Error('推送超时')), 10_000)),
    ]) as any;
    if (r?.ok) pushedDate = dk;
    return { ok: !!r?.ok, error: r?.error };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * 从落盘文件恢复缓存（App 重启后内存缓存清空，避免重复调 AI）。
 * 优先读本设备文件「<日期>-<设备名>.md」；迁移/旧格式文件「<日期>.md」兜底。
 * 文件格式：首行 `# 标题`，引用行 `> ...生成于 <时间>...`，其后为简报正文。
 */
function loadBriefFromFile(dk: string): { brief: string; generatedAt: string } | null {
  try {
    const proj = db.project.getDefault() || (db.project.list() as any[])[0] || null;
    if (!proj?.dir || !fs.existsSync(proj.dir)) return null;
    const dir = path.resolve(proj.dir, SAVE_DIR);
    const candidates = [path.resolve(dir, `${dk}-${deviceTag()}.md`), path.resolve(dir, `${dk}.md`)];
    let abs: string | null = null;
    for (const c of candidates) {
      if (c.startsWith(path.resolve(proj.dir)) && fs.existsSync(c)) { abs = c; break; }
    }
    if (!abs || !fs.existsSync(abs)) return null;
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
    const brief = lines.slice(i).join('\n').trim();
    if (!brief) return null;
    return { brief, generatedAt: genAt };
  } catch {
    return null;
  }
}

/** 有界并发任务池：结果按提交顺序返回；任务自身负责兜底，不得 reject */
async function runPool<T>(tasks: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= tasks.length) return;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return results;
}

/**
 * 笔记库子助手：把昨天更新的文档内容摘录提炼成清单，供主汇总合并。
 * 摘录由代码确定性读取（完整性由枚举保证，子助手只负责提炼）；失败时原文摘录降级给主汇总，内容不丢。
 */
async function runNoteSubAgent(dk: string, excerpts: Array<{ label: string; content: string }>, runId: number, modelPattern?: string): Promise<string> {
  const source = excerpts.map((x) => `### ${x.label}\n${x.content}`).join('\n\n');
  try {
    const text = await generateWithPi({
      prompt: [
        '你是「昨日简报」笔记库子助手。昨天是 ' + dk + '，以下是笔记库中按日期命名的 ' + excerpts.length + ' 篇当日文档的内容摘录（超出预算的部分被截断）。',
        '逐篇提炼：更新了什么主题与内容，给出关键结论、决定或新增待办。保留每篇文档名；不同文档不得合并或漏掉；截断处不要推测补全；不要编造。只输出精炼清单。',
        '',
        source,
      ].join('\n'),
      sessionId: `brief_${dk}_${runId}_note`,
      modelPattern,
      timeoutMs: BRIEF_TIMEOUT_MS,
      releaseAfterRun: true,
    });
    return text.trim().slice(0, NOTE_SUMMARY_CHARS);
  } catch (e: any) {
    logger.warn('[RadarBrief] 笔记库子助手提炼失败，原始摘录直接并入主汇总: %s', e?.message || e);
    return '【笔记库子助手提炼失败，以下为原始摘录，主汇总必须覆盖】\n' + source;
  }
}

async function generateBrief(
  dk: string,
  ai: { lines: string[]; count: number; docs: TodoContextDoc[] },
  note: { lines: string[]; pendingTodos: number; followups: number; dayFiles: string[]; excerpts: Array<{ label: string; content: string }>; dayDocs: TodoContextDoc[] },
  ticket: { lines: string[]; created: number; flowed: number; closed: number; open: number },
  todoItems: PickedTodo[],
  todoDropped: number,
  modelPattern?: string,
): Promise<string> {
  const runId = Date.now();
  const noteList = [...note.lines, ...note.dayFiles.map((file) => `- ${file}`)];
  const noteHeading = '## 昨日笔记库动态（昨天更新文档 ' + note.dayFiles.length + ' 篇，其中 ' + note.excerpts.length + ' 篇为当日文档且有正文摘录；今日待办候选 ' + todoItems.length + ' 项，已剔除过时或已完成 ' + todoDropped + ' 项）';
  const ticketHeading = '## 昨日工单动态（新建 ' + ticket.created + ' / 流转 ' + ticket.flowed + ' / 完结 ' + ticket.closed + '；当前未完结 ' + ticket.open + '）';
  const requirements = [
    '## 要求',
    '1. 只依据提供的内容，不要编造；某方面没有信息就不要写；所有会话、文档与工单时间均为昨天（' + dk + '），标题和正文不得出现其他日期。',
    '2. 「昨日动态」只写昨天实际发生或完成的动作。会话片段、文档摘录或工单里提到更早的工作（历史方案、旧决策、旧故障处理）时，一律不得当成昨日成果；无法确认属于昨天的事项不要写。长期维护文档仅代表昨日有改动，内容不可当作昨日工作。',
    '3. 结构：先一段 2-3 句的总体概述，再用「### 昨日动态」「### 工单进展」「### 今日待办」三个小节分点陈述；若工单动态为空则省略「工单进展」小节。',
    '4. 「工单进展」写昨日工单的新建、流转与完结，以及当前仍未完结的工单（带处理人与承诺时间）；没有工单信息时不要编造。',
    '5. 「今日待办」只能取自下面的候选清单，最多 5 条，按「现在就需要处理」的程度排序；每条一行，写成 `- 事项 —— 为什么现在做：<一句话，25 字以内>`。',
    '6. 「为什么现在做」只能依据候选清单给出的来源、时效、昨日关联，或事项原文里已有的表述；没有依据就只写事项本身，不要编造理由。候选清单为空时写「（暂无需要立即处理的待办）」。',
    '7. 语言精炼（全文 600 字以内），突出做了什么、有什么值得注意的，不复述原始细节。',
  ].join('\n');
  const todoBlock = [
    '## 今日待办（候选清单，已剔除过时/已完成）',
    renderTodoCandidates(todoItems),
  ].join('\n');
  const ticketBlock = [
    ticketHeading,
    ticket.lines.join('\n') || '（昨日无工单动态）',
  ].join('\n');

  if (ai.lines.length <= SHARD_THRESHOLD) {
    const noteSummary = note.excerpts.length ? await runNoteSubAgent(dk, note.excerpts, runId, modelPattern) : '';
    const ctx = [
      '## 昨日 AI 工具动态（共 ' + ai.count + ' 个会话）',
      ai.lines.join('\n') || '（无）',
      '',
      noteHeading,
      noteSummary || noteList.join('\n') || '（无）',
      '',
      ticketBlock,
      '',
      todoBlock,
    ].join('\n');
    const prompt = [
      '你是「昨日简报」助手。今天是 ' + dateKey() + '，昨天是 ' + dk + '。以下是从本机采集的 AI 工具会话、笔记库提炼与工单动态，以及今日待办候选清单，请汇总成一份简洁的中文 markdown 简报。',
      '', ctx, '', requirements,
    ].join('\n');
    return generateWithPi({ prompt, sessionId: 'brief_' + dk, modelPattern, timeoutMs: BRIEF_TIMEOUT_MS, releaseAfterRun: true });
  }

  // 会话分片 + 笔记库子助手同池竞争，并发上限 MAX_PARALLEL
  const shards: string[][] = [];
  for (let i = 0; i < ai.lines.length; i += SHARD_SIZE) shards.push(ai.lines.slice(i, i + SHARD_SIZE));
  const tasks: Array<() => Promise<string>> = shards.map((lines, index) => async () => {
    const source = lines.join('\n');
    try {
      return await generateWithPi({
        prompt: [
          '你是「昨日简报」分片提炼助手。昨天是 ' + dk + '，这是第 ' + (index + 1) + '/' + shards.length + ' 个分片。',
          '逐条提炼每项的核心动作、结果、关键决策和待办，保留工具、项目或文档名称；不同事项不得合并或漏掉，不要编造。只输出本分片的精炼清单。',
          '', source,
        ].join('\n'),
        sessionId: `brief_${dk}_${runId}_shard_${index + 1}`,
        modelPattern,
        timeoutMs: BRIEF_TIMEOUT_MS,
        releaseAfterRun: true,
      });
    } catch (e: any) {
      logger.warn('[RadarBrief] 分片 %s 提炼失败，保留原文参与主汇总: %s', index + 1, e?.message || e);
      return '【本分片提炼失败，以下为原始内容，主汇总必须覆盖】\n' + source;
    }
  });
  if (note.excerpts.length) tasks.push(() => runNoteSubAgent(dk, note.excerpts, runId, modelPattern));

  const results = await runPool(tasks, MAX_PARALLEL);
  const shardResults = results.slice(0, shards.length);
  const noteSummary = note.excerpts.length ? results[shards.length] : '';
  const degraded = shardResults.filter((r) => r.startsWith('【本分片提炼失败')).length;

  const prompt = [
    '你是「昨日简报」主汇总助手。今天是 ' + dateKey() + '，昨天是 ' + dk + '。下面是覆盖昨日全部 ' + ai.count + ' 个会话的 ' + shards.length + ' 份分片结果，以及笔记库子助手对昨天更新文档的提炼和昨日工单动态。',
    '综合全部分片：重复事项去重，不同项目、工具或文档的独立事项不得错误合并；失败分片附带的原文也必须纳入。不要只关注前几个分片。',
    '输出中不要提及分片、并行、数据来源或统计口径等过程性说明。',
    '',
    '## 分片结果',
    ...shardResults.map((text, index) => `### 分片 ${index + 1}/${shards.length}\n${text}`),
    '',
    noteHeading,
    noteSummary || noteList.join('\n') || '（无）',
    '',
    ticketBlock,
    '',
    todoBlock,
    '', requirements,
  ].join('\n');
  logger.info('[RadarBrief] 自适应分片: %s 个会话 → %s 片 + 笔记库子助手 %s 篇摘录，最多 %s 路并行，失败降级 %s 片', ai.lines.length, shards.length, note.excerpts.length, MAX_PARALLEL, degraded);
  return generateWithPi({ prompt, sessionId: `brief_${dk}_${runId}`, modelPattern, timeoutMs: BRIEF_TIMEOUT_MS, releaseAfterRun: true });
}

/**
 * 简报使用的模型：显式指定 > 设置页「昨日简报模型」 > pi 默认模型。
 * 简报走专属简报模型，不再回落到「其他后台任务模型」。
 * 空字符串表示不指定（走 pi 默认）。
 */
function resolveBriefModel(override?: string): string | undefined {
  const explicit = String(override || '').trim();
  if (explicit) return explicit;
  const brief = String(appConfig.getConfig('briefModel') || '').trim();
  return brief || undefined;
}

/**
 * 昨日简报主入口。force=true 手动刷新（重新生成并覆盖落盘，不重推）。
 * model 可选：本次生成临时指定模型（优先于设置页「昨日简报模型」；未设置时走 pi 默认模型）。
 * 回顾昨日 AI/笔记动态，附今日待办（实时）。
 * 缓存两级：内存 → 落盘文件恢复（重启后）→ 生成。同一天生成中并发请求复用同一任务。
 * 返回 { ok, brief?, generatedAt?, fromCache?, empty?, error? }；brief 为空且 empty=true 表示昨日无活动。
 */
export async function getBrief(force = false, model?: string): Promise<any> {
  const range = yesterdayRange();
  const dk = range.key; // 缓存/落盘/推送都按「昨日」日期键
  if (!force && cacheDate === dk && cacheBrief) {
    return { ok: true, brief: cacheBrief, generatedAt: cacheGeneratedAt, fromCache: true };
  }
  if (!force && inflightDate === dk && inflight) {
    return inflight;
  }
  if (!force) {
    const fromFile = loadBriefFromFile(dk);
    if (fromFile) {
      cacheDate = dk;
      cacheBrief = fromFile.brief;
      cacheGeneratedAt = fromFile.generatedAt;
      logger.info('[RadarBrief] 从落盘文件恢复缓存: %s', dk);
      return { ok: true, brief: fromFile.brief, generatedAt: fromFile.generatedAt, fromCache: true };
    }
  }
  const job = (async () => {
    const modelPattern = resolveBriefModel(model);
    try {
      // 前置闭合：把昨天及更早结束、还没闭合的轮次先定稿并落盘笔记库，
      // 这样下面 collectNoteSide 的「昨日日期文档摘录」才能把昨日轮次定稿收进简报。
      // 失败/超时只记日志，不阻塞简报生成。
      try {
        const closed = await flushRoundClosures(90_000);
        if (closed) logger.info('[RadarBrief] 简报前置闭合 %s 个未闭合轮次', closed);
      } catch (e: any) {
        logger.warn('[RadarBrief] 前置闭合轮次失败（忽略，继续生成简报）: %s', e?.message || e);
      }
      // 项目记忆蒸馏：前置闭合落了新定稿，正好喂给项目档案（去重游标挡住无新定稿的项目）。
      // 逐项目串行可能较慢，超时不阻塞简报；未完成的蒸馏在后台继续，下次触发自然续上。
      try {
        const distilled = await Promise.race([
          distillProjectMemories(),
          new Promise<number>((r) => setTimeout(() => r(0), 90_000)),
        ]);
        if (distilled) logger.info('[RadarBrief] 简报前置蒸馏 %s 个项目档案', distilled);
      } catch (e: any) {
        logger.warn('[RadarBrief] 项目记忆蒸馏失败（忽略，继续生成简报）: %s', e?.message || e);
      }
      const ai = collectAiSide(range);
      logger.info('[RadarBrief] 昨日会话：mtime 命中 %s 个，实际昨日有消息 %s 个', ai.touched, ai.count);
      // digest 只采集一次：待办筛选与笔记动态共用同一份口径
      let digest: any = null;
      try { digest = await pageData.getDigest(); } catch { digest = null; }
      const note = await collectNoteSide(range, digest, dk);
      const tickets = collectTicketSide(range, dk);
      const todos = collectTodayTodos(digest, [...ai.docs, ...note.dayDocs], range.start);
      if (!ai.count && !note.dayFiles.length && !tickets.lines.length) {
        return { ok: true, empty: true, brief: '' };
      }

      const brief = await generateBrief(dk, ai, note, tickets, todos.items, todos.dropped, modelPattern);
      const generatedAt = dateKey() + ' ' + timeLabel();
      cacheDate = dk;
      cacheBrief = brief;
      cacheGeneratedAt = generatedAt;

      const saved = saveToNote(brief, dk);
      const pushed = await pushFeishu(brief, dk);
      if (saved.ok) logger.info('[RadarBrief] 落盘成功: %s（推送: %s）', saved.rel, pushed.ok ? '是' : '否(' + (pushed.error || '') + ')');
      else logger.warn('[RadarBrief] 落盘失败: ' + saved.error);
      return { ok: true, brief, generatedAt, fromCache: false, savedRel: saved.rel || '', savedError: saved.error || '', pushed: !!pushed.ok, model: modelPattern || '' };
    } catch (e: any) {
      logger.warn('[RadarBrief] 生成失败（模型 %s）: %s', modelPattern || '默认', e?.message || e);
      return { ok: false, error: e?.message || String(e), model: modelPattern || '' };
    }
  })();
  inflight = job;
  inflightDate = dk;
  // 手动刷新会顶掉 inflight，旧任务结束时不得清掉新任务的登记
  void job.then(() => {
    if (inflight === job) { inflight = null; inflightDate = ''; }
  });
  return job;
}
