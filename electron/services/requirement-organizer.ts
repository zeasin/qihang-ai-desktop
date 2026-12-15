/**
 * 需求整理 / 拆工单（AI 两个阶段）
 *
 * 阶段 1 整理：原始需求原话 → 《需求整理》Markdown → requirements.analyze_md（DB 是权威）
 * 阶段 2 拆单：analyze_md → 工单草稿 Markdown → 解析成数组 → 自动建单 + 写关联表 + 自动分配
 *
 * 两条底线（与《工作流与笔记库编辑设计方案 v9》一致）：
 *   1. AI 失败 / 解析不出内容 → pipeline_state='paused' + last_error + next_action，绝不产空工单
 *   2. 建单走 tickets.create（钩子链照常盖时间戳、记流水、开节点账），需求↔工单只写关联表
 */
import logger from './logger';
import { q, qOne, run } from './database';
import { generateWithPi } from './ai-tools';
import * as ticketStore from './tickets';
import { addEvent, createRequirement, getRequirement, recompute } from './requirements';

/** 阶段 1 的 prompt（严格照抄原话，不猜、不拍板） */
function buildOrganizePrompt(row: any): string {
  const project = String(row.project || '').trim();
  const context = project ? `软件项目：${project}` : '（未指定项目）';
  return `你是「需求整理」助手。把客户提出的原始需求，整理成一份可指导开发的《需求整理》文档。

## 原始需求（客户原话，口语化、碎片化）
${String(row.original_md || '').trim() || '（空）'}

## 项目背景
${context}
提出人：${String(row.requester || '') || '未填'}；客户：${String(row.customer || '') || '未填'}；来源：${String(row.source || '') || '未填'}

## 输出要求
只输出 Markdown，不要解释性文字、不要开场白，结构固定：

# 需求整理：${String(row.title || '').trim()}

## 背景
## 目标
## 影响范围
## 待确认
1. …（编号化）
## 需求条目

### 需求1：{条目标题}
- **原话摘要**: …
- **要做的事**: …
- **规则 / 约束**: …
- **验收口径**: …
- **涉及模块**: …
- **待确认**: …（只填本条独有编号，没有就留空）

## 规则
1. 严格只覆盖原始需求里提到的内容，不增不减；信息不足写进「待确认」，不要猜。
2. 客户原话里的「研究一下」「看能不能」「尽量」「是不是」一律进「待确认」，不要自行拍板。
3. 原文里的文件名、模块名、字段名原样保留。
4. 一条「需求条目」= 客户原话里的一条（需求1/需求2/需求3），标签照抄，不要自己编号。
5. 不要写工单编号、不要写批次号、不要写技术选型定稿。`;
}

/** 阶段 2 的 prompt（一条工单 = 一个可独立开发验收的改动） */
function buildPlanPrompt(analyzeMd: string): string {
  return `你是「工单拆分」助手。把下面的《需求整理》拆成一条条可独立开发、独立验收的工单。

## 需求整理
${String(analyzeMd || '').trim()}

## 输出要求
只输出 Markdown，结构固定：

## 工单详情

### {工单标题}
- **来源条目**: {需求1/需求2…，照抄}
- **模块**: {所属模块}
- **内容**: {一句话说清要做什么}
- **功能**:
  - {具体行为/规则 1}
- **验收标准**:
  - {可验证的行为 1}
- **待确认**: {编号，没有就留空}

## 规则
1. 一条工单 = 一个可独立开发、独立验收的改动（通常一个页面或一个接口）。
2. 不要出现「继续完善」「优化一下」「看情况处理」这类没有交付物的工单。
3. 每条工单必须能写出验收标准；写不出，说明还没想清楚，不要拆成独立工单。
4. 严格只覆盖《需求整理》里的内容，不增不减。
5. 不要写工单编号、不要写批次号。`;
}

/** 去掉 ```markdown 围栏（模型经常包一层） */
function stripFence(text: string): string {
  const t = String(text || '').trim();
  const m = t.match(/^```[a-zA-Z]*\s*\n([\s\S]*?)\n```$/);
  return m ? m[1].trim() : t;
}

export interface TicketDraft {
  title: string;
  item: string;
  module: string;
  content: string;
  features: string[];
  acceptance: string[];
  pending: string[];
}

/**
 * 解析「## 工单详情」草稿：按 `### ` 切小节，`- **字段**: 值` 取字段，缩进列表项归到上一个字段。
 * 解析不出任何小节 → 返回空数组（调用方按失败处理，不产空工单）。
 */
export function parseTicketDrafts(md: string): TicketDraft[] {
  const text = stripFence(md);
  if (!text) return [];
  const sections = text.split(/\n(?=###\s)/);
  const drafts: TicketDraft[] = [];
  for (const sec of sections) {
    const head = sec.match(/^###\s+(.+)$/m);
    if (!head) continue;
    const title = head[1].trim().replace(/^工单[:：]\s*/, '');
    if (!title) continue;
    const draft: TicketDraft = { title, item: '', module: '', content: '', features: [], acceptance: [], pending: [] };
    let current: 'features' | 'acceptance' | 'pending' | '' = '';
    for (const raw of sec.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const field = line.match(/^-\s*\*\*(.+?)\*\*\s*[:：]\s*(.*)$/);
      if (field) {
        const key = field[1].trim();
        const val = field[2].trim();
        if (key === '来源条目') { draft.item = val; current = ''; }
        else if (key === '模块') { draft.module = val; current = ''; }
        else if (key === '内容') { draft.content = val; current = ''; }
        else if (key === '功能') { current = 'features'; if (val) draft.features.push(val); }
        else if (key === '验收标准') { current = 'acceptance'; if (val) draft.acceptance.push(val); }
        else if (key === '待确认') { current = 'pending'; if (val) draft.pending.push(val); }
        else { current = ''; }
        continue;
      }
      const bullet = line.match(/^[-*]\s+(.*)$/);
      if (bullet && current) draft[current].push(bullet[1].trim());
    }
    drafts.push(draft);
  }
  return drafts;
}

/** 阶段失败统一收口：卡点写回需求，人在事项页看得到原因与下一步 */
function markPaused(id: number, err: string): void {
  const msg = String(err || '未知错误').slice(0, 500);
  run(
    `UPDATE requirements SET pipeline_state = 'paused', last_error = ?, next_action = '检查分析文档/重试', updated_at = datetime('now', '+8 hours') WHERE id = ?`,
    msg, id
  );
  addEvent(id, 'status', '', '', '流水线卡点：' + msg);
}

/**
 * 阶段 1：AI 整理原始需求 → analyze_md。
 * 返回最新需求详情；失败返回 null（卡点已写回）。
 */
export async function organizeRequirement(id: number): Promise<any> {
  const row = qOne<any>('SELECT * FROM requirements WHERE id = ?', id);
  if (!row) throw new Error('需求不存在');
  const original = String(row.original_md || '').trim();
  if (!original) throw new Error('还没填原始需求内容，先补原话再整理');
  run(`UPDATE requirements SET pipeline_stage = 'organizing', pipeline_state = 'running', next_action = '', updated_at = datetime('now', '+8 hours') WHERE id = ?`, id);
  try {
    const out = await generateWithPi({
      prompt: buildOrganizePrompt(row),
      sessionId: 'req_organize_' + id + '_' + Date.now(),
      timeoutMs: 180000,
      releaseAfterRun: true,
    });
    const analyzeMd = stripFence(out);
    if (!analyzeMd || analyzeMd.length < 20) throw new Error('AI 返回内容为空，请重试');
    run(
      `UPDATE requirements SET analyze_md = ?, analyze_at = datetime('now', '+8 hours'), pipeline_stage = 'organized', pipeline_state = 'done', next_action = '', last_error = '', updated_at = datetime('now', '+8 hours') WHERE id = ?`,
      analyzeMd, id
    );
    addEvent(id, 'organize', row.status || '', '', 'AI 整理完成（' + analyzeMd.length + ' 字）');
    return recompute(id);
  } catch (e: any) {
    logger.warn('[RequirementOrganizer] 整理失败 %d: %s', id, e?.message || e);
    markPaused(id, e?.message || String(e));
    throw e;
  }
}

/** 项目默认处理人（ticket_settings.projectHandlers = { '金箔雲': '张三' }） */
function projectHandlerOf(project: string): string {
  try {
    const s = ticketStore.getSettings();
    const map = s && s.projectHandlers;
    if (map && typeof map === 'object') return String(map[project] || '').trim();
  } catch {}
  return '';
}

/** 模块 / 关键词规则（ticket_assign_rules，数字小的优先） */
function ruleHandlerOf(module: string, content: string): string {
  try {
    const rows = q<any>('SELECT * FROM ticket_assign_rules WHERE enabled = 1 ORDER BY priority ASC, id ASC');
    const hay = (module + ' ' + content).toLowerCase();
    for (const r of rows) {
      const v = String(r.match_value || '').trim();
      if (!v) continue;
      if (hay.includes(v.toLowerCase())) return String(r.handler_name || '').trim();
    }
  } catch {}
  return '';
}

/**
 * 阶段 2：analyze_md → 工单草稿 → 自动建单 + 写关联表 + 自动分配。
 * 返回 { created: [{ticketId,title}], requirement }。
 */
export async function planAndCreateTickets(id: number): Promise<{ created: Array<{ ticketId: number; title: string }>; requirement: any }> {
  const row = qOne<any>('SELECT * FROM requirements WHERE id = ?', id);
  if (!row) throw new Error('需求不存在');
  const analyzeMd = String(row.analyze_md || '').trim();
  if (!analyzeMd) throw new Error('还没有分析后的需求，先做 AI 整理');
  run(`UPDATE requirements SET pipeline_stage = 'splitting', pipeline_state = 'running', next_action = '', updated_at = datetime('now', '+8 hours') WHERE id = ?`, id);
  let drafts: TicketDraft[] = [];
  try {
    const out = await generateWithPi({
      prompt: buildPlanPrompt(analyzeMd),
      sessionId: 'req_plan_' + id + '_' + Date.now(),
      timeoutMs: 180000,
      releaseAfterRun: true,
    });
    drafts = parseTicketDrafts(out);
    if (!drafts.length) throw new Error('AI 没拆出工单（格式解析失败），请重试或先修订分析文档');
  } catch (e: any) {
    logger.warn('[RequirementOrganizer] 拆单失败 %d: %s', id, e?.message || e);
    markPaused(id, e?.message || String(e));
    throw e;
  }

  const created: Array<{ ticketId: number; title: string }> = [];
  let emptyHandler = false;
  for (const d of drafts) {
    const handler = projectHandlerOf(String(row.project || '')) || ruleHandlerOf(d.module, d.content);
    if (!handler) emptyHandler = true;
    const remark = [
      d.features.length ? '功能：\n- ' + d.features.join('\n- ') : '',
      d.acceptance.length ? '验收标准：\n- ' + d.acceptance.join('\n- ') : '',
      d.pending.length ? '待确认：' + [].concat(d.pending as any).join('；') : '',
    ].filter(Boolean).join('\n\n');
    const ticketId = ticketStore.create({
      '标题': d.title,
      '类型': '需求',
      '来源': String(row.source || ''),
      '项目': String(row.project || ''),
      '新建人': String(row.requester || ''),
      '处理人': handler,
      '状态': '待处理',
      '内容': [d.module ? `模块：${d.module}` : '', d.content].filter(Boolean).join('\n'),
      '备注': [remark, `来源需求：${row.batch || ('#' + row.id)} ${row.title}${d.item ? '（' + d.item + '）' : ''}`].filter(Boolean).join('\n\n'),
    });
    run(
      'INSERT INTO requirement_tickets (requirement_id, ticket_id, item, snippet, images_json, progress) VALUES (?, ?, ?, ?, ?, NULL)',
      id, ticketId, d.item || '', d.content || d.title, '[]'
    );
    created.push({ ticketId, title: d.title });
  }

  run(
    `UPDATE requirements SET pipeline_stage = 'assigned', pipeline_state = '${emptyHandler ? 'paused' : 'done'}',
       auto_created = 1, next_action = ?, last_error = '', updated_at = datetime('now', '+8 hours') WHERE id = ?`,
    emptyHandler ? '部分工单未命中处理人，请手动指定' : '', id
  );
  addEvent(id, 'tickets', row.status || '', '', `自动建单 ${created.length} 张：${created.map(c => '#' + c.ticketId).join('、')}`);
  const requirement = recompute(id);
  return { created, requirement };
}

/** 撤销本批自动建的工单（关联行 + 工单本体一起删，需求回到已整理） */export function undoTickets(id: number): any {
  const row = qOne<any>('SELECT * FROM requirements WHERE id = ?', id);
  if (!row) throw new Error('需求不存在');
  if (!Number(row.auto_created)) throw new Error('这批工单不是自动建的，请到工单里手动删');
  const links = q<any>('SELECT * FROM requirement_tickets WHERE requirement_id = ?', id);
  for (const l of links) {
    try { ticketStore.remove(Number(l.ticket_id)); } catch (e: any) { logger.warn('[RequirementOrganizer] 删除工单失败 %s: %s', l.ticket_id, e?.message || e); }
    run('DELETE FROM requirement_tickets WHERE id = ?', l.id);
  }
  run(
    `UPDATE requirements SET pipeline_stage = ?, pipeline_state = 'pending', auto_created = 0, next_action = '', updated_at = datetime('now', '+8 hours') WHERE id = ?`,
    String(row.analyze_md || '').trim() ? 'organized' : 'registered', id
  );
  addEvent(id, 'tickets', '', '', `撤销本批工单 ${links.length} 张`);
  return recompute(id);
}

// ========== 与工单同体：需求 = 「类型=需求」的工单 ==========
// 原始需求不再单独登记，工单本身就是原始需求（标题 + 内容=客户原话）。
// requirements 行只是这条工单的流水线记录（analyze_md / 阶段 / 卡点），通过 ticket_id 挂回去。

/** 取该「需求工单」对应的流水线记录；没有就按工单内容建一条（原话 = 工单内容） */
export function ensureForTicket(ticketId: number): any {
  const t = ticketStore.get(ticketId);
  if (!t) throw new Error('工单不存在');
  if (String(t['类型'] || '').trim() !== '需求') throw new Error('只有「类型=需求」的工单才能做需求整理');
  const originalMd = String(t['内容'] || '').trim();
  const exist = qOne<any>('SELECT * FROM requirements WHERE ticket_id = ?', ticketId);
  if (exist) {
    // 工单是可编辑的活文档：每次整理都同步一次标题/项目/来源/提出人/原话
    run(
      `UPDATE requirements SET title = ?, project = ?, source = ?, requester = ?, original_md = ?, updated_at = datetime('now', '+8 hours') WHERE id = ?`,
      String(t['标题'] || ''), String(t['项目'] || ''), String(t['来源'] || ''), String(t['新建人'] || ''), originalMd, exist.id
    );
    return getRequirement(exist.id);
  }
  const created = createRequirement({
    title: String(t['标题'] || ''),
    project: String(t['项目'] || ''),
    source: String(t['来源'] || ''),
    requester: String(t['新建人'] || ''),
    originalMd,
  });
  run('UPDATE requirements SET ticket_id = ? WHERE id = ?', ticketId, created.id);
  addEvent(created.id, 'create', '', '新建', '由工单 #' + ticketId + ' 登记原始需求');
  return getRequirement(created.id);
}

/** 该需求工单的流水线状态（没有记录返回 null，前端据此显示「还没整理」） */
export function stateByTicket(ticketId: number): any {
  const row = qOne<any>('SELECT * FROM requirements WHERE ticket_id = ?', ticketId);
  return row ? getRequirement(row.id) : null;
}

export async function organizeByTicket(ticketId: number): Promise<any> {
  const req = ensureForTicket(ticketId);
  return organizeRequirement(req.id);
}

export async function planByTicket(ticketId: number): Promise<{ created: Array<{ ticketId: number; title: string }>; requirement: any }> {
  const req = ensureForTicket(ticketId);
  return planAndCreateTickets(req.id);
}

export function undoByTicket(ticketId: number): any {
  const row = qOne<any>('SELECT * FROM requirements WHERE ticket_id = ?', ticketId);
  if (!row) throw new Error('这条需求还没有建过工单');
  return undoTickets(row.id);
}
