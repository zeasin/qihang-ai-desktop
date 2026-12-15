/**
 * 偏好自动沉淀（拍板 2026-12-15）
 *
 * 流程：触发事件 → generateWithPi 后台判断是否含纠正/口径/规则 →
 * 有则落 pref_drafts 表 pending 草稿 → 设置页「Agent 偏好记忆」人工审阅
 * （接受 / 拒绝 / 编辑后接受），接受后追加进笔记库「Agent偏好.md」对应分类。
 *
 * 触发点（本期范围，雷达采集的外部 AI 会话二期再做）：
 *   1. 工作台 chat 回合收口（main.ts runChatTurn 的 onDone）；
 *   2. AI 建单被人工修改（tools.ts 建单时登记，tickets.onSave 钩子里比对前后差异）。
 *
 * 约束：
 *   - 全部待审，不自动入库（主动提议、人拍板）；
 *   - fail-open：判断失败 / 超时 / 解析不出一律静默跳过，绝不阻塞对话与工单保存；
 *   - 判断 prompt 带上现有偏好全文 + 最近被拒绝的草稿，避免重复提议（去重主机制）；
 *   - 每会话每天限频 + 置信度门槛，控制成本与噪音。
 */
import logger from './logger';
import { q, qOne, run } from './database';
import * as agentPrefs from './agent-prefs';
import { generateWithPi } from './ai-tools';

/** 置信度低于此值的判断结果直接丢弃 */
const CONF_MIN = 0.6;
/** 每个会话每天最多触发判断次数（成本护栏） */
const MAX_JUDGES_PER_SESSION_PER_DAY = 2;
/** 工单 AI 建单登记的有效期（毫秒），过期后人工修改不再触发判断 */
const AI_TICKET_TTL_MS = 7 * 24 * 3600 * 1000;

// ---- 限频与登记（进程内状态，重启即清零，fail-open 可接受） ----

/** 本地日期串（项目硬约束：禁 toISOString/UTC，用本地时间） */
function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const judgeCount = new Map<string, number>(); // `${sessionId}|${date}` -> 已触发次数
const aiCreatedTickets = new Map<number, number>(); // ticketId -> 建单时刻

/** AI 自己通过工具写工单时置位（钩子同步触发，期间不算「人工修改」） */
let aiWriteDepth = 0;
export function beginAiWrite(): void { aiWriteDepth++; }
export function endAiWrite(): void { aiWriteDepth = Math.max(0, aiWriteDepth - 1); }
export function isAiWrite(): boolean { return aiWriteDepth > 0; }

/** AI 建单成功后登记：之后该工单被人工修改时才触发偏好判断 */
export function markAiCreatedTicket(recordId: number): void {
  aiCreatedTickets.set(Number(recordId), Date.now());
  // 顺手清理过期登记
  const now = Date.now();
  for (const [id, t] of aiCreatedTickets) {
    if (now - t > AI_TICKET_TTL_MS) aiCreatedTickets.delete(id);
  }
}

// ---- 判断器 ----

/** 从模型输出里抠出 JSON 对象（容忍代码围栏与前后杂文） */
function parseJson(raw: string): any | null {
  try {
    const s = String(raw || '').replace(/```json|```/g, '');
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

function buildJudgePrompt(triggerText: string): string {
  const prefs = agentPrefs.getPrefsInjection() || '（暂无）';
  let rejected = '（暂无）';
  try {
    const rows = q(`SELECT draft FROM pref_drafts WHERE status = 'rejected' ORDER BY id DESC LIMIT 20`);
    rejected = rows.length ? rows.map((r: any) => '- ' + r.draft).join('\n') : '（暂无）';
  } catch {}
  return [
    '你在判断一次交互里是否出现了值得沉淀的「用户长期偏好」。用户的工作台会把确认后的偏好注入所有后台 AI 任务，所以只提取有复用价值的口径。',
    '',
    '## 现有偏好（已生效，不要重复提议）',
    prefs,
    '',
    '## 最近被用户拒绝的提议（不要再次提出）',
    rejected,
    '',
    '## 待判断的交互记录',
    triggerText,
    '',
    '判断标准：',
    '- 算：用户纠正了 AI 的说法/做法、明确了口径或规则（例：「以后摘要都用短句」「标题必须带模块名」「工单备注不要写英文」）',
    '- 不算：只对本次任务有效的一次性要求（例：「这次帮我查一下XX」）；闲聊、纯数据问答；与 AI 行为方式无关的内容；与现有偏好意思重复的内容',
    '',
    '只输出一个 JSON 对象，不要输出任何其它文字：',
    '{"isCorrection": true或false, "category": "分类名（2-6字，如 沟通文风/工单整理）", "draft": "一行偏好短句（30字内，可直接作为偏好条目）", "confidence": 0到1的小数}',
  ].join('\n');
}

async function judge(sourceSession: string, sourceKind: 'chat' | 'ticket', triggerText: string): Promise<void> {
  try {
    const raw = await generateWithPi({
      prompt: buildJudgePrompt(triggerText),
      sessionId: 'prefjudge_' + Date.now(),
      timeoutMs: 60000,
      releaseAfterRun: true,
    });
    const parsed = parseJson(raw);
    if (!parsed || !parsed.isCorrection) return;
    const confidence = Number(parsed.confidence) || 0;
    if (confidence < CONF_MIN) {
      logger.info('[PrefDrafts] 置信度不足，丢弃（%.2f）：%s', confidence, String(parsed.draft || '').slice(0, 50));
      return;
    }
    const draft = String(parsed.draft || '').trim().slice(0, 200);
    const category = String(parsed.category || '').trim().slice(0, 20) || '偏好';
    if (!draft) return;
    // 与待审草稿查重：完全相同文本不重复提议（语义层面的去重靠 prompt 里的偏好全文）
    const dup = qOne(`SELECT id FROM pref_drafts WHERE status = 'pending' AND draft = ?`, draft);
    if (dup) return;
    run(`INSERT INTO pref_drafts (source_session, source_kind, category, draft, confidence)
         VALUES (?, ?, ?, ?, ?)`,
      String(sourceSession || ''), sourceKind, category, draft, confidence);
    logger.info('[PrefDrafts] 新增偏好草稿（%s / %s，置信度 %.2f）：%s', sourceKind, category, confidence, draft.slice(0, 60));
  } catch (e: any) {
    // fail-open：判断失败静默跳过，绝不阻塞对话与工单保存
    logger.warn('[PrefDrafts] 判断失败（静默跳过）: ' + (e && e.message));
  }
}

// ---- 触发点 1：chat 回合收口 ----

export function maybeDraftFromChat(sessionId: string, question: string, reply: string): void {
  try {
    const q = String(question || '').trim();
    const r = String(reply || '').trim();
    // 太短 / 空回复提示 / 引导语不值得判断
    if (q.length < 8 || r.length < 30 || r.includes('⚠️ 模型这一轮没有输出正文') || r.includes('请先完成以下设置')) return;
    const key = `${sessionId}|${today()}`;
    const used = judgeCount.get(key) || 0;
    if (used >= MAX_JUDGES_PER_SESSION_PER_DAY) return;
    judgeCount.set(key, used + 1);
    const text = `【用户消息】\n${q.slice(0, 800)}\n\n【AI 回复】\n${r.slice(0, 1500)}`;
    void judge(String(sessionId || ''), 'chat', text);
  } catch (e: any) {
    logger.warn('[PrefDrafts] chat 触发失败（静默跳过）: ' + (e && e.message));
  }
}

// ---- 触发点 2：AI 建单被人工修改 ----

/** 只比对文本类字段（状态/时间/处理人变更不算口径纠正） */
const TICKET_TEXT_FIELDS = ['标题', '类型', '来源', '项目', '内容', '备注'];

export function maybeDraftFromTicketUpdate(recordId: number, prev: any, next: any): void {
  try {
    if (isAiWrite()) return;
    if (!aiCreatedTickets.has(Number(recordId))) return;
    if (!prev || !next) return;
    const changes = TICKET_TEXT_FIELDS
      .map((f) => ({ f, before: String(prev[f] ?? '').trim(), after: String(next[f] ?? '').trim() }))
      .filter((c) => c.before !== c.after);
    if (!changes.length) return;
    const text = [
      '场景：AI 之前建了一张工单，用户随后人工修改了以下内容（前 → 后）：',
      ...changes.map((c) => `- ${c.f}：「${c.before.slice(0, 200)}」→「${c.after.slice(0, 200)}」`),
      '',
      '【AI 原稿全文】',
      TICKET_TEXT_FIELDS.map((f) => `${f}: ${String(prev[f] ?? '').slice(0, 300)}`).join('\n'),
      '',
      '【用户修改后的全文】',
      TICKET_TEXT_FIELDS.map((f) => `${f}: ${String(next[f] ?? '').slice(0, 300)}`).join('\n'),
    ].join('\n');
    void judge(`ticket_${recordId}`, 'ticket', text);
  } catch (e: any) {
    logger.warn('[PrefDrafts] 工单触发失败（静默跳过）: ' + (e && e.message));
  }
}

// ---- 草稿审阅 ----

export function listDrafts(status?: string): any[] {
  if (status) return q(`SELECT * FROM pref_drafts WHERE status = ? ORDER BY id DESC LIMIT 100`, String(status));
  return q(`SELECT * FROM pref_drafts ORDER BY id DESC LIMIT 100`);
}

export function pendingCount(): number {
  const r = qOne(`SELECT COUNT(*) AS c FROM pref_drafts WHERE status = 'pending'`);
  return r ? Number((r as any).c) : 0;
}

/**
 * 审阅决定：accepted → 先追加偏好文件（写失败不更新状态，用户可重试）；
 * rejected → 记住，判断 prompt 会带上被拒列表避免重复提议。
 */
export function decideDraft(id: number, decision: 'accepted' | 'rejected', draft?: string): { ok: boolean; error?: string } {
  const row = qOne(`SELECT * FROM pref_drafts WHERE id = ?`, Number(id)) as any;
  if (!row || row.status !== 'pending') return { ok: false, error: '草稿不存在或已处理' };
  const finalDraft = String(draft ?? row.draft).trim().slice(0, 200);
  if (decision === 'accepted') {
    if (!finalDraft) return { ok: false, error: '偏好内容为空' };
    const w = agentPrefs.appendPref(String(row.category || '偏好'), finalDraft);
    if (!w.ok) return { ok: false, error: w.error };
  }
  run(`UPDATE pref_drafts SET status = ?, draft = ?, decided_at = datetime('now', '+8 hours') WHERE id = ?`,
    decision, finalDraft, Number(id));
  return { ok: true };
}
