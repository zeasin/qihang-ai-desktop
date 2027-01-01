/**
 * 会话摘要的纯函数层（2027-01-01；2027-01-01 改为「AI 问题分组 + 分问题卡片」）。
 *
 * 全部只依赖入参——不碰 IO、不看时钟（末段是否"静默闭合"由调用方传 now），
 * 因此同样的消息序列永远得到同样的分组 / 分段与指纹：续跑 / 重摘幂等，卡片可按指纹复用。
 *
 * 流水线分层：
 *  1. buildTurns：消息 → 用户轮次（用户消息起一轮，思考/工具记录归入当前轮；确认轮 / 续接轮打标）。
 *  2. 问题分组：groupTurnsPrompt 只喂用户轮次，让 AI 把同一问题的追问 / 确认 / 修复归一组、
 *     不同具体问题分开（即使都在售后 / 订单领域）；parseProblemGroups 严格校验覆盖全部轮次且每组连续；
 *     失败时 fallbackProblemGroups 沿用 planChunks 的分块规则兜底。
 *  3. planProblemRounds：分组 → 可执行的段（同一问题内部仍按强制边界 / ≥30 分钟间隔 / 预算拆段，
 *     共用问题号与标题；只有最后一段可能是"进行中的尾巴"）。
 *  4. map（problemCardPrompt）：每段 → 一张「问题卡片」（会话类型 / 问题 / 用户诉求 / 做了什么 /
 *     关键决策 / 涉及文件 / 结果与遗留），只依据本段；块指纹 = 问题号:标题|段号|边界+转写内容。
 *  5. reduce（reducePrompt）：把同一问题的多段合并，多问题时按问题编号逐条对齐（①②③…），
 *     输出与旧版兼容的五段顶层卡片；validateTopCard 校验「做了什么」条目数 ≥ 问题数。
 *  - 转写只留事实：思维链完全排除；工具调用只留一行动作签名（改哪些文件 / 跑了什么 / 看了几个），
 *    参数体与结果不进稿——避免模型看不到改动只能猜"涉及文件"。
 */
import * as crypto from 'node:crypto';

// ==================== 预算 ====================
export const USER_CHARS = 600;             // 单条用户消息截断
export const AI_CHARS_PER_MSG = 500;       // 单条 AI 叙述截断
export const AI_CHARS_PER_TURN = 1200;     // 一轮内 AI 叙述合计截断（头部保过程、尾部保结论）
export const TOOL_LINE_CHARS = 300;        // 动作签名一行上限
export const CHUNK_CHARS = 9000;           // 块软阈值：转写达到即准备闭合
export const CHUNK_TURNS = 10;             // 块软阈值：轮数
export const CHUNK_GAP_MS = 30 * 60_000;   // 相邻两轮间隔 ≥ 此值强制分段
export const HARD_CHARS = 18_000;          // 续接并入的硬上限
export const HARD_TURNS = 20;
export const TURN_WINDOW_CHARS = 12_000;   // 单块转写头尾窗口（极端超长块兜底）
/** 动作签名开关：关掉后退回"只靠 AI 叙述推断涉及文件"的老口径 */
export const TOOL_SIGNATURE_ENABLED = true;
/** 提示词版本：改动提示词 / 分块规则后递增，旧块摘要与 digest_mark 随之失效触发重摘 */
export const DIGEST_PROMPT_VERSION = 'problem-v1';

export interface DigestMessage {
  seq: number;
  role: string;
  content: string;
  toolsJson?: string;
  ts: number;
}

export interface Turn {
  index: number;
  /** 在消息数组里的 1-based 行位置区间（与 radar_session_round.from_msg/to_msg 同口径） */
  fromRow: number;
  toRow: number;
  fromSeq: number;
  toSeq: number;
  startTs: number;
  endTs: number;
  kind: 'normal' | 'ack' | 'continue' | 'forced';
  userText: string;
  /** 转写行（已截断）：用户 / AI / 动作签名 */
  lines: string[];
  chars: number;
}

export type ChunkReason = '' | 'forced' | 'gap' | 'size' | 'turns' | 'cap' | 'idle' | 'finalize';

export interface ChunkPlan {
  /** 1-based 块序号 = radar_session_round.round_no = 笔记里的 R{index} */
  index: number;
  fromRow: number;
  toRow: number;
  fromSeq: number;
  toSeq: number;
  fromTs: number;
  toTs: number;
  turns: number;
  chars: number;
  closed: boolean;
  reason: ChunkReason;
}

// ==================== 正文清洗 ====================
/** 剥离混进消息正文的结构性标记（工具调用标记碎片、/命令包装）；只剥标记，不动正文语义 */
const NOISE_TAG_RE = /<\/?(?:tool_call|tool_result|tool_use|arg_value|arg_key|function|function_results|invoke|parameter|command-name|command-message|command-args|command-contents|local-command-stdout|local-command-stderr|antml:[a-z_]+|le:[a-z_]+|system-reminder)\b[^>]*>/gi;
/** 注入的上下文提醒块（claude-code 的 system-reminder）：整块连内容剥掉——那是工具塞给模型的提醒，不是用户说的话 */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

export function cleanContent(s: string): string {
  return String(s || '').replace(SYSTEM_REMINDER_RE, '').replace(NOISE_TAG_RE, '');
}

const squash = (s: string) => String(s || '').replace(/\s+/g, ' ').trim();

// ==================== 工具调用 → 动作签名 ====================
interface ToolItem { name?: string; args?: string; result?: string; status?: string }

const EDIT_NAMES = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'notebook_edit', 'apply_patch', 'applypatch', 'edit_file', 'write_file', 'create_file', 'str_replace_editor', 'str_replace_based_edit_tool', 'update_file', 'replace', 'insert', 'create']);
const EXEC_NAMES = new Set(['bash', 'shell', 'run', 'run_command', 'execute_command', 'exec', 'terminal', 'powershell', 'cmd', 'run_terminal_cmd', 'execute', 'runshellcommand']);
const READ_NAMES = new Set(['read', 'read_file', 'readfile', 'view', 'view_file', 'cat', 'glob', 'grep', 'search', 'search_files', 'find', 'ls', 'list_dir', 'listdir', 'list_files', 'notebookread', 'directory_tree', 'file_search', 'codebase_search', 'listcodeusages']);
const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'filename', 'fileName', 'file', 'target_file', 'targetFile', 'target', 'uri'];
const CMD_KEYS = ['command', 'cmd', 'script', 'commands'];
const QUERY_KEYS = ['pattern', 'query', 'regex', 'q', 'search'];

/** 取路径末两段：既短又能区分不同目录下的同名文件（index.vue 之类） */
function shortPath(p: string): string {
  const segs = String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
  const tail = segs.slice(-2).join('/');
  return tail.length > 48 ? tail.slice(-48) : tail;
}

function shortCmd(c: string): string {
  const s = squash(c);
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}

function parseArgs(raw: string | undefined): Record<string, any> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null;
  } catch { return null; }
}

/** 取材时 tools_json 在 SQL 里按 6000 字截断，大参数（整段 new_string）会把 JSON 截坏；
 *  解析失败就按正则从残片里抢救「工具名 + 文件路径 / 命令」（外层 JSON 里的内层引号带反斜杠转义）。
 *  值匹配停在闭合引号：\\[^"] 允许字符串里的转义字符（\n 之类），但不吃 \"——那是值的结尾 */
const FRAG_ITEM_RE = /\\?"name\\?"\s*:\s*\\?"([\w.:-]+)\\?"[\s\S]{0,400}?\\?"(?:file_path|filePath|path|notebook_path)\\?"\s*:\s*\\?"((?:[^"\\]|\\[^"]){1,200})/g;
const FRAG_CMD_RE = /\\?"name\\?"\s*:\s*\\?"([\w.:-]+)\\?"[\s\S]{0,400}?\\?"(?:command|cmd|script)\\?"\s*:\s*\\?"((?:[^"\\]|\\[^"]){1,80})/g;

function salvageItems(raw: string): ToolItem[] {
  const out: ToolItem[] = [];
  for (const re of [FRAG_ITEM_RE, FRAG_CMD_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
      if (out.length >= 30) break;
      let target = m[2].replace(/\\(.)/g, '$1');
      out.push({ name: m[1], args: JSON.stringify(re === FRAG_CMD_RE ? { command: target } : { file_path: target }) });
    }
  }
  return out;
}

function toolVerb(name: string): 'edit' | 'exec' | 'read' | '' {
  const n = String(name || '').toLowerCase().split(/[.:]/).pop() || '';
  if (EDIT_NAMES.has(n)) return 'edit';
  if (EXEC_NAMES.has(n)) return 'exec';
  if (READ_NAMES.has(n)) return 'read';
  return '';
}

/** 一条工具调用的"目标"：文件路径 / 命令 / 检索词；取不到返回空串 */
function toolTarget(verb: 'edit' | 'exec' | 'read', raw: string | undefined): string {
  const a = parseArgs(raw);
  if (!a) return squash(raw || '').slice(0, 40);
  for (const k of PATH_KEYS) if (typeof a[k] === 'string' && a[k]) return shortPath(a[k]);
  if (verb === 'exec') for (const k of CMD_KEYS) {
    const v = a[k];
    if (typeof v === 'string' && v) return shortCmd(v);
    if (Array.isArray(v) && v.length) return shortCmd(String(v[0]));
  }
  for (const k of QUERY_KEYS) if (typeof a[k] === 'string' && a[k]) return `“${squash(a[k]).slice(0, 24)}”`;
  for (const v of Object.values(a)) if (typeof v === 'string' && v && v.length <= 60) return squash(v);
  return '';
}

const EDIT_LABEL: Record<string, string> = { edit: 'Edit', write: 'Write', multiedit: 'Edit', notebookedit: 'Edit', notebook_edit: 'Edit', apply_patch: 'Patch', applypatch: 'Patch', edit_file: 'Edit', write_file: 'Write', create_file: 'Write', str_replace_editor: 'Edit', str_replace_based_edit_tool: 'Edit', update_file: 'Edit', replace: 'Replace', insert: 'Insert', create: 'Create' };

/** 一轮内全部工具调用压成一行动作签名：〔改动：Edit a.vue、Write b.ts · 执行：npm test · 查看：6 个文件〕 */
export function toolSignature(toolsJsonList: Array<string | undefined>): string {
  if (!TOOL_SIGNATURE_ENABLED) return '';
  const edits: string[] = [];
  const execs: string[] = [];
  let reads = 0;
  const seen = new Set<string>();
  for (const raw of toolsJsonList) {
    if (!raw) continue;
    let items: ToolItem[] = [];
    try {
      const v = JSON.parse(raw);
      if (Array.isArray(v)) items = v as ToolItem[];
    } catch { items = salvageItems(raw); }
    for (const it of items) {
      const name = String(it?.name || '');
      const verb = toolVerb(name);
      if (!verb) continue;
      if (verb === 'read') { reads++; continue; }
      const target = toolTarget(verb, it?.args);
      const n = name.toLowerCase();
      const label = verb === 'edit' ? `${EDIT_LABEL[n] || 'Edit'} ${target}`.trim() : target;
      if (!label) continue;
      const key = `${verb}|${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      (verb === 'edit' ? edits : execs).push(label);
    }
  }
  const parts: string[] = [];
  if (edits.length) parts.push(`改动：${edits.slice(0, 8).join('、')}${edits.length > 8 ? ` 等 ${edits.length} 项` : ''}`);
  if (execs.length) parts.push(`执行：${execs.slice(0, 8).join('、')}${execs.length > 8 ? ` 等 ${execs.length} 项` : ''}`);
  if (reads) parts.push(`查看：${reads} 个文件`);
  if (!parts.length) return '';
  const line = `〔${parts.join(' · ')}〕`;
  return line.length > TOOL_LINE_CHARS ? line.slice(0, TOOL_LINE_CHARS - 1) + '〕' : line;
}

// ==================== 轮次分组 ====================
/** 会话续接标记（上下文压缩 / 清空）：AI 在这之后真的丢了前文，是天然的段落边界。
 *  只认这几类——实测 claude-code 的 `/model`、`/config` 之类斜杠命令很常见，但换模型不丢上下文，不该切开 */
const FORCED_RE = /This session is being continued from a previous conversation|^\s*\/(?:compact|clear)\b|^\s*Compacted\b|Caveat: The messages below were generated by the user while running local commands/i;
/** 斜杠命令轮（/model、/config…）：不是提问，并入当前块、不进原始问题 */
const SLASH_CMD_RE = /^\/[a-z][\w-]*\b|^\s*Set model to\b/i;
/** 确认轮：短回复，永远并入前一轮所在块 */
const ACK_RE = /^(?:确认|好|好的|可以|行|嗯|继续|开始|执行|下一步|是的|对|对的|同意|重试|继续吧|可以了|就这样|都确认|全部确认|全部执行|全部同意|ok|okay|yes|y|no|n|go|try again|\d{1,2}|[a-d]|[①②③④⑤⑥⑦⑧⑨⑩])[。.!！~～\s]*$/i;
/** 续接轮：接着上一个问题往下说；块到了阈值也不切 */
const CONT_START_RE = /^(?:继续|接着|然后|还有|再|另外|同样|同理|不对|不是|错了|重做|补充|还是|仍然|基于此|在此基础上|接下来|下一步|继续执行|接着做|继续做|继续完成|按上面的|按这个|就用这个|就这样|还有个|还有一个|还要|也把|也需|把上面|把刚才|那|那么)/;
const CONT_HINT_RE = /(?:刚才|上面|之前|上述|这个方案|该问题|这里的|之前的)/;

export function classifyUserTurn(text: string): Turn['kind'] {
  if (FORCED_RE.test(text)) return 'forced';
  const t = squash(text);
  if (!t || t.length <= 8 && ACK_RE.test(t) || SLASH_CMD_RE.test(t)) return 'ack';
  if (CONT_START_RE.test(t) || (t.length <= 40 && CONT_HINT_RE.test(t))) return 'continue';
  return 'normal';
}

/** 多段 AI 叙述合计超预算：头部保 60%（过程）、尾部保 40%（结论几乎总在末尾） */
function clampParts(parts: string[], cap: number): string {
  const total = parts.reduce((a, p) => a + p.length + 1, 0);
  if (total <= cap) return parts.join('\n');
  const headCap = Math.floor(cap * 0.6);
  const head: string[] = [];
  let used = 0;
  for (const p of parts) {
    if (used + p.length + 1 > headCap) break;
    head.push(p);
    used += p.length + 1;
  }
  const tailCap = cap - used - 12;
  const tail: string[] = [];
  let tailUsed = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (used + tailUsed + p.length + 1 > cap || tailUsed + p.length + 1 > tailCap) break;
    tail.unshift(p);
    tailUsed += p.length + 1;
  }
  return [...head, '（……中间略……）', ...tail].join('\n');
}

/** 分组中的轮次累积器 */
interface TurnAccum {
  fromRow: number; toRow: number; fromSeq: number; toSeq: number; startTs: number; endTs: number;
  kind: Turn['kind']; userText: string; aiParts: string[]; tools: Array<string | undefined>;
}

/**
 * 消息 → 用户轮次。用户消息（正文非空）起新一轮，其余记录（AI 正文、纯思考 / 纯工具调用、工具结果）
 * 归入当前轮；开头没有用户消息的 AI 输出算一个无提问的前导轮。
 */
export function buildTurns(msgs: DigestMessage[]): Turn[] {
  const turns: Turn[] = [];
  let cur: TurnAccum | null = null;
  msgs.forEach((m, i) => {
    const row = i + 1;
    const isUser = m.role === 'user';
    const text = squash(cleanContent(m.content));
    if (isUser && text) {
      if (cur) turns.push(finishTurn(cur, turns.length));
      cur = { fromRow: row, toRow: row, fromSeq: m.seq, toSeq: m.seq, startTs: m.ts, endTs: m.ts, kind: classifyUserTurn(m.content), userText: text.slice(0, USER_CHARS), aiParts: [], tools: [] };
      return;
    }
    if (!cur) {
      cur = { fromRow: row, toRow: row, fromSeq: m.seq, toSeq: m.seq, startTs: m.ts, endTs: m.ts, kind: 'normal', userText: '', aiParts: [], tools: [] };
    }
    cur.toRow = row;
    cur.toSeq = m.seq;
    if (m.ts > cur.endTs) cur.endTs = m.ts;
    if (!isUser) {
      if (text) cur.aiParts.push(text.slice(0, AI_CHARS_PER_MSG));
      if (m.toolsJson) cur.tools.push(m.toolsJson);
    }
  });
  if (cur) turns.push(finishTurn(cur, turns.length));
  return turns;
}

function finishTurn(cur: TurnAccum, index: number): Turn {
  const lines: string[] = [];
  if (cur.userText) lines.push(`用户：${cur.userText}`);
  const ai = clampParts(cur.aiParts, AI_CHARS_PER_TURN);
  if (ai) lines.push(`AI：${ai}`);
  const sig = toolSignature(cur.tools);
  if (sig) lines.push(sig);
  const chars = lines.reduce((a, l) => a + l.length + 1, 0);
  return {
    index,
    fromRow: cur.fromRow, toRow: cur.toRow, fromSeq: cur.fromSeq, toSeq: cur.toSeq,
    startTs: cur.startTs, endTs: cur.endTs, kind: cur.kind, userText: cur.userText, lines, chars,
  };
}

// ==================== 分块 ====================
/**
 * 轮次 → 块。规则按优先级：
 *  1. 强制分割：续接标记轮（forced）起新块
 *  2. 时间分割：与上一轮间隔 ≥ CHUNK_GAP_MS 起新块
 *  3. 硬上限：并入会超过 HARD_CHARS / HARD_TURNS → 先闭合当前块
 *  4. 软阈值 + 续接延长：当前块已达 CHUNK_CHARS / CHUNK_TURNS 时，遇到「新话题」轮（normal）才闭合；
 *     确认轮 / 续接轮继续并入
 *  末块：final=true（日界 / 存档 / 手动）或距今静默 ≥ CHUNK_GAP_MS 时闭合。
 */
export function planChunks(turns: Turn[], opts: { final: boolean; now: number }): ChunkPlan[] {
  const out: ChunkPlan[] = [];
  let cur: { from: Turn; to: Turn; chars: number; count: number } | null = null;
  const close = (reason: ChunkReason) => {
    if (!cur) return;
    out.push({
      index: out.length + 1, fromRow: cur.from.fromRow, toRow: cur.to.toRow, fromSeq: cur.from.fromSeq, toSeq: cur.to.toSeq,
      fromTs: cur.from.startTs, toTs: cur.to.endTs, turns: cur.count, chars: cur.chars, closed: true, reason,
    });
    cur = null;
  };
  for (const t of turns) {
    if (!cur) { cur = { from: t, to: t, chars: t.chars, count: 1 }; continue; }
    if (t.kind === 'forced') { close('forced'); }
    else if (t.startTs - cur.to.endTs >= CHUNK_GAP_MS) { close('gap'); }
    else if (cur.chars + t.chars > HARD_CHARS || cur.count + 1 > HARD_TURNS) { close('cap'); }
    else if (t.kind === 'normal' && (cur.chars >= CHUNK_CHARS || cur.count >= CHUNK_TURNS)) {
      close(cur.chars >= CHUNK_CHARS ? 'size' : 'turns');
    }
    if (!cur) { cur = { from: t, to: t, chars: t.chars, count: 1 }; continue; }
    cur.to = t;
    cur.chars += t.chars;
    cur.count += 1;
  }
  if (cur) {
    const idle = !opts.final && opts.now - cur.to.endTs >= CHUNK_GAP_MS;
    out.push({
      index: out.length + 1, fromRow: cur.from.fromRow, toRow: cur.to.toRow, fromSeq: cur.from.fromSeq, toSeq: cur.to.toSeq,
      fromTs: cur.from.startTs, toTs: cur.to.endTs, turns: cur.count, chars: cur.chars,
      closed: opts.final || idle, reason: opts.final ? 'finalize' : (idle ? 'idle' : ''),
    });
  }
  return out;
}

/** 问题分组：同一问题的多轮追问 / 确认 / 修复算一组（turnIndexes 为 turns 的 0-based 下标） */
export interface ProblemGroup { title: string; turnIndexes: number[] }

/** 问题分段：一个问题可能因为过长/强制边界被拆成多段（partNo/parts），共用问题号与标题 */
export interface ProblemRound extends ChunkPlan {
  problemNo: number;
  problemTitle: string;
  partNo: number;
  parts: number;
}

export interface SessionBrief { projectDir: string; title: string }

/**
 * 轮次 → 问题分组（AI 分组提示词）。只喂用户侧信息（轮次类型 / 时间 / 用户原话），
 * 不喂 AI 叙述与工具行：分组只看用户在解决什么问题，输入小且稳定。
 * turns 是整场会话的切片；编号用切片内的 1-based 序号（批量分组时调用方传 offset 拼回全局）。
 */
export function groupTurnsPrompt(info: SessionBrief, turns: Turn[], batch?: { index: number; total: number }): string {
  const lines: string[] = [];
  turns.forEach((t, i) => {
    const d = new Date(t.startTs || 0);
    const p = (n: number) => String(n).padStart(2, '0');
    const when = t.startTs ? `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` : '--';
    const ask = t.userText ? t.userText.replace(/\s+/g, ' ').slice(0, 160) : '（无用户提问）';
    lines.push(`[T${i + 1}] ${when}（${t.kind}）用户：${ask}`);
  });
  const batchLine = batch && batch.total > 1 ? `这是整场会话的第 ${batch.index + 1}/${batch.total} 批用户轮次；只把本批轮次分组，编号用下面给出的 T 序号。` : '';
  return [
    '下面是一场 AI 编码工具会话里按时间顺序排列的用户轮次。请把下面这些用户轮次按「问题」分组：判断每一轮用户是在解决哪一个具体问题。',
    '',
    '分组规则：',
    '1. 同一个问题的多轮追问、补充现象、给出方案后的确认（好 / 确认 / 按方案修复 / 跳过第 2 步 / 提交等）、修复后的验证与再修复，都归为同一组；',
    '2. 不同的具体问题必须分开：换了页面 / 换了现象 / 换了报错 / 换了要改的字段或功能，即使同属一个业务领域（例如都是售后、都是订单），也是不同的问题；',
    '3. 用户的「继续」若是在接着上一个问题做，归入上一组；若明确开启一个新事项，单独成组；',
    '4. 每组必须由时间上连续的一段轮次组成（不能把中间的其他轮次跳过后再归入同组）；所有轮次都要被覆盖且只能出现一次；',
    '5. 组的标题用一句话概括该问题（不超过 20 字，独立可读，不要写「继续处理」之类相对指代）。',
    '',
    '只输出 JSON，不要任何解释或代码块标记，格式为数组：[{"title":"问题标题","turns":[1,2,3]},{"title":"另一个问题","turns":[4]}]',
    batchLine,
    '',
    '## 会话信息',
    `项目：${info.projectDir || '未知'}`,
    `标题：${info.title || '（无标题）'}`,
    '',
    '## 用户轮次',
    ...lines,
  ].filter(Boolean).join('\n');
}

/** 分组是否覆盖全部轮次、无重复、每组连续 */
export function isValidGrouping(groups: any, turnCount: number, offset = 0): groups is ProblemGroup[] {
  if (!Array.isArray(groups) || !groups.length || turnCount <= 0) return false;
  const seen = new Array<boolean>(turnCount).fill(false);
  for (const g of groups) {
    if (!g || typeof g.title !== 'string' || !g.title.trim() || !Array.isArray(g.turnIndexes) || !g.turnIndexes.length) return false;
    const idx = g.turnIndexes as number[];
    for (let i = 0; i < idx.length; i++) {
      const n = idx[i];
      const rel = n - offset;
      if (!Number.isInteger(n) || rel < 0 || rel >= turnCount || seen[rel]) return false;
      if (i > 0 && n !== idx[i - 1] + 1) return false;
      seen[rel] = true;
    }
  }
  return seen.every(Boolean);
}

/** 校验并规范化 AI 分组输出：turns 为切片内 1-based 序号；offset 加到下标上拼回全局 */
export function parseProblemGroups(raw: string, turnCount: number, offset = 0): { ok: true; groups: ProblemGroup[] } | { ok: false; reason: string } {
  const s = String(raw || '').replace(/```(?:json)?/gi, '').trim();
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a < 0 || b <= a) return { ok: false, reason: '分组输出非 JSON 数组' };
  let arr: any;
  try { arr = JSON.parse(s.slice(a, b + 1)); } catch { return { ok: false, reason: '分组 JSON 解析失败' }; }
  if (!Array.isArray(arr) || !arr.length) return { ok: false, reason: '分组为空' };
  const local: ProblemGroup[] = [];
  const seen = new Set<number>();
  for (const g of arr) {
    const title = String(g?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const list = Array.isArray(g?.turns) ? g.turns : [];
    if (!title || !list.length) return { ok: false, reason: '分组缺标题或轮次' };
    const idx: number[] = [];
    for (const n of list) {
      const i = Number(n);
      if (!Number.isInteger(i) || i < 1 || i > turnCount) return { ok: false, reason: `轮次编号越界:${n}` };
      if (seen.has(i)) return { ok: false, reason: `轮次重复归组:${n}` };
      seen.add(i);
      idx.push(i - 1);
    }
    idx.sort((x, y) => x - y);
    for (let k = 1; k < idx.length; k++) {
      if (idx[k] !== idx[k - 1] + 1) return { ok: false, reason: '同一组轮次不连续' };
    }
    local.push({ title, turnIndexes: idx });
  }
  if (seen.size !== turnCount) return { ok: false, reason: `未覆盖全部轮次(${seen.size}/${turnCount})` };
  local.sort((x, y) => x.turnIndexes[0] - y.turnIndexes[0]);
  const groups = local.map((g) => ({ title: g.title, turnIndexes: g.turnIndexes.map((i) => i + offset) }));
  if (!isValidGrouping(groups, turnCount, offset)) return { ok: false, reason: '分组校验失败' };
  return { ok: true, groups };
}

/** 标题兜底：取该组第一条非确认/非续接标记的用户原话，截断到 20 字 */
export function titleFromTurns(turns: Turn[]): string {
  const pick = turns.find((t) => t.userText && t.kind !== 'ack' && t.kind !== 'forced') || turns.find((t) => t.userText);
  const s = String(pick?.userText || '会话记录').replace(/\s+/g, ' ').trim();
  return s.length > 20 ? s.slice(0, 19) + '…' : s;
}

/** 启发式兜底分组：沿用分块规则（确认/续接并入、强制边界/间隔/预算切分），每块视为一个问题 */
export function fallbackProblemGroups(turns: Turn[]): ProblemGroup[] {
  if (!turns.length) return [];
  const plan = planChunks(turns, { final: true, now: Date.now() });
  return plan.map((c) => {
    const tt = turnsOfChunk(turns, c);
    return { title: titleFromTurns(tt), turnIndexes: tt.map((t) => t.index) };
  });
}

/**
 * 问题分组 + 预算约束 → 可执行的分段计划。
 * 同一问题内部仍按强制边界 / ≥30 分钟间隔 / 预算切段（共用 problemNo/title，partNo 标注第几段）；
 * 只有最后一段可能是"进行中的尾巴"（非 final 且距今静默不足 CHUNK_GAP_MS）。
 */
export function planProblemRounds(turns: Turn[], groups: ProblemGroup[], opts: { final: boolean; now: number }): ProblemRound[] {
  const out: ProblemRound[] = [];
  groups.forEach((g, gi) => {
    const gTurns = g.turnIndexes.map((i) => turns[i]).filter(Boolean);
    if (!gTurns.length) return;
    const parts: Array<{ from: Turn; to: Turn; chars: number; count: number; reason: ChunkReason }> = [];
    let cur: { from: Turn; to: Turn; chars: number; count: number } | null = null;
    const closePart = (reason: ChunkReason) => {
      if (!cur) return;
      parts.push({ ...cur, reason });
      cur = null;
    };
    for (const t of gTurns) {
      if (!cur) { cur = { from: t, to: t, chars: t.chars, count: 1 }; continue; }
      if (t.kind === 'forced') closePart('forced');
      else if (t.startTs - cur.to.endTs >= CHUNK_GAP_MS) closePart('gap');
      else if (cur.chars + t.chars > HARD_CHARS || cur.count + 1 > HARD_TURNS) closePart('cap');
      else if (cur.chars >= CHUNK_CHARS || cur.count >= CHUNK_TURNS) closePart(cur.chars >= CHUNK_CHARS ? 'size' : 'turns');
      if (!cur) { cur = { from: t, to: t, chars: t.chars, count: 1 }; continue; }
      cur.to = t;
      cur.chars += t.chars;
      cur.count += 1;
    }
    if (cur) parts.push({ ...cur, reason: 'finalize' });
    const totalParts = parts.length;
    parts.forEach((p, pi) => {
      out.push({
        index: out.length + 1,
        fromRow: p.from.fromRow, toRow: p.to.toRow, fromSeq: p.from.fromSeq, toSeq: p.to.toSeq,
        fromTs: p.from.startTs, toTs: p.to.endTs, turns: p.count, chars: p.chars,
        closed: true, reason: p.reason,
        problemNo: gi + 1, problemTitle: g.title, partNo: pi + 1, parts: totalParts,
      });
    });
  });
  const last = out[out.length - 1];
  if (last) {
    if (!opts.final && opts.now - last.toTs < CHUNK_GAP_MS) {
      last.closed = false;
      last.reason = '';
    } else if (!opts.final && last.reason === 'finalize') {
      last.reason = 'idle';
    }
  }
  return out;
}

/** 块的转写行（按轮次拼接）；超预算时头尾双窗口（头部保意图、尾部保结论），中间以省略标记代替 */
export function chunkTranscript(turns: Turn[], cap = TURN_WINDOW_CHARS): string[] {
  const lines = turns.flatMap((t) => t.lines);
  const total = lines.reduce((a, l) => a + l.length + 1, 0);
  if (total <= cap) return lines;
  const headCap = Math.floor(cap * 2 / 3);
  const out: string[] = [];
  let used = 0;
  let i = 0;
  for (; i < lines.length; i++) {
    if (used + lines[i].length + 1 > headCap) break;
    out.push(lines[i]);
    used += lines[i].length + 1;
  }
  const skipped = lines.length - i;
  const tail: string[] = [];
  let tailUsed = 0;
  for (let j = lines.length - 1; j >= i; j--) {
    if (tailUsed + lines[j].length + 1 > cap - used) break;
    tail.unshift(lines[j]);
    tailUsed += lines[j].length + 1;
  }
  return [...out, `（……本段中间省略 ${skipped - tail.length > 0 ? skipped - tail.length : 0} 行……）`, ...tail];
}

/** 块指纹：边界 + 转写内容的 sha1 前 16 位；同一块只要消息没变指纹就不变 */
export function fingerprint(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

export function chunkFingerprint(chunk: ChunkPlan, lines: string[]): string {
  return fingerprint(`${chunk.fromSeq}-${chunk.toSeq}\n${lines.join('\n')}`);
}

/** 取一个块内的轮次（块与轮次都按消息行区间切，边界对齐） */
export function turnsOfChunk(turns: Turn[], chunk: ChunkPlan): Turn[] {
  return turns.filter((t) => t.fromRow >= chunk.fromRow && t.toRow <= chunk.toRow);
}

export const QUESTION_MAX = 12;       // 一块最多记录的原始问题条数
export const QUESTION_CHARS = 200;    // 单条原始问题截断

/**
 * 块内用户原始问题：详情页按「用户原始问题 + 该段摘要」成对展示。
 * 确认轮（好 / 继续 / 1）与会话续接标记轮不是问题，跳过；同一句连着重复只记一次。
 */
export function chunkQuestions(turns: Turn[], max = QUESTION_MAX, maxChars = QUESTION_CHARS): string[] {
  const out: string[] = [];
  let last = '';
  for (const t of turns) {
    if (t.kind === 'ack' || t.kind === 'forced') continue;
    const q = String(t.userText || '').trim();
    if (!q || q === last) continue;
    last = q;
    out.push(q.length > maxChars ? q.slice(0, maxChars - 1) + '…' : q);
    if (out.length >= max) break;
  }
  return out;
}

// ==================== 卡片校验 ====================
export const CARD_SECTIONS = ['会话类型', '做了什么', '关键决策', '涉及文件', '结果与遗留'] as const;
export type CardSection = typeof CARD_SECTIONS[number];

/** 剥掉会破坏笔记时间线的内容：三级及以下标题行（时间线按 ### 切块）、代码围栏、多余空行 */
export function sanitizeCard(text: string): string {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
    .filter((l) => !/^#{1,3}\s/.test(l.trim()) && !/^\s*```/.test(l))
    .map((l) => (/^####\s/.test(l.trim()) ? l.replace(/^####\s*/, '**') + '**' : l));
  const out: string[] = [];
  for (const l of lines) {
    if (!l.trim() && out.length && !out[out.length - 1].trim()) continue;
    out.push(l);
  }
  return out.join('\n').trim();
}

/** 段名行判定（剥掉 ** 后）：以已知段名开头且后面紧跟冒号 / 斜杠别名 / 空白，避免把正文里以「问题」开头的句子误当段名 */
function isSectionHeader(plainLine: string): boolean {
  return ALL_SECTION_KEYS.some((k) => {
    if (!plainLine.startsWith(k)) return false;
    const next = plainLine.slice(k.length, k.length + 1);
    return !next || /[：:/\s]/.test(next);
  });
}

/** 取卡片某一段的值：可跨多行（列表项 / 子要点直到下一个段名为止）；缺失返回空串 */
export function sectionValue(text: string, key: string): string {
  const lines = String(text || '').split('\n');
  const plain = (l: string) => l.replace(/\*\*/g, '').trim();
  let idx = lines.findIndex((l) => plain(l).startsWith(key));
  if (idx < 0) idx = lines.findIndex((l) => l.includes(key));
  if (idx < 0) return '';
  const line = lines[idx];
  const pos = line.indexOf(key) + key.length;
  // 「**关键决策/结论**：」这类带别名的段名：剥掉 /别名 与 ** 后再取值
  const first = line.slice(pos).replace(/^\/[^：:*\n]{1,8}/, '').replace(/^\*\*\s*[：:]?\s*/, '').replace(/^[：:]\s*/, '').replace(/\*\*/g, '').trim();
  const rest: string[] = [];
  for (let j = idx + 1; j < lines.length; j++) {
    const t = plain(lines[j]);
    if (!t) { if (rest.length) break; continue; }
    if (isSectionHeader(t)) break;
    rest.push(t);
  }
  return [first, ...rest].filter(Boolean).join('\n').trim();
}

export interface CardCheck { ok: boolean; text: string; reason?: string }

/**
 * 卡片校验：五段齐全且非空、长度达标、非超时半截稿、不相对旧卡"塌缩"。
 * 拒收的稿不落库不落盘，旧稿原样保留等下次重试——一次坏输出不再污染后续版本。
 */
export function validateCard(raw: string, opts: { minLen: number; incomplete?: boolean; prevLen?: number } = { minLen: 80 }): CardCheck {
  if (opts.incomplete) return { ok: false, text: '', reason: '超时半截稿' };
  const text = sanitizeCard(raw);
  if (!text) return { ok: false, text: '', reason: '空稿' };
  for (const key of CARD_SECTIONS) {
    if (!sectionValue(text, key)) return { ok: false, text: '', reason: `缺段:${key}` };
  }
  if (text.length < opts.minLen) return { ok: false, text: '', reason: `过短(${text.length})` };
  if (opts.prevLen && opts.prevLen > 0 && text.length < opts.prevLen * 0.4) {
    return { ok: false, text: '', reason: `长度骤降(${text.length}<${Math.round(opts.prevLen * 0.4)})` };
  }
  return { ok: true, text };
}

// ==================== 提示词 ====================
export interface ReduceInputSection { label: string; text: string; raw?: boolean; problems?: number[] }

const hhmm = (ts: number) => {
  if (!ts) return '--:--';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export const fmtClockRange = (fromTs: number, toTs: number) => `${hhmm(fromTs)}–${hhmm(toTs)}`;

/** 问题卡片：单问题单段（map）用；前五段与顶层卡片同名（单段会话可直接当顶层卡片），另加「问题」「用户诉求」 */
export const PROBLEM_CARD_SECTIONS = ['会话类型', '问题', '用户诉求', '做了什么', '关键决策', '涉及文件', '结果与遗留'] as const;
const ALL_SECTION_KEYS: readonly string[] = [...CARD_SECTIONS, ...PROBLEM_CARD_SECTIONS];

/** map：一个问题的一段 → 一张问题卡片 */
export function problemCardPrompt(info: SessionBrief, round: ProblemRound, lines: string[], totalParts: number): string {
  const partNote = totalParts > 1 ? `（这个问题共 ${totalParts} 段，本段是第 ${round.partNo}/${totalParts} 段；只写本段发生的事，不要替其他段下结论）` : '';
  return [
    `下面是一场 AI 编码工具会话中「问题 ${round.problemNo}：${round.problemTitle}」的对话片段${partNote}（用户与 AI 交替；〔〕内是工具调用摘要，属于事实）。请只针对这一个问题、这一段提炼一张「问题卡片」，严格按以下格式输出（markdown，每项一行，总长不超过 14 行）：`,
    '',
    '**会话类型**：从「功能开发 / Bug修复 / 部署运维 / 调研讨论 / 环境配置 / 其他」中选一个，只输出该词本身',
    '**问题**：用一句话写清本段在解决的具体问题（不超过 30 字，独立可读）',
    '**用户诉求/现象**：用户提出的要求或要排查的现象（保留原意，不编造）',
    '**做了什么**：本段就该问题完成的改动 / 排查动作，按要点写',
    '**关键决策/结论**：只写属于这一个问题的方案选择、发现的根因、达成的结论（没有就写「无」）',
    '**涉及文件/模块**：本段明确出现的文件、模块或功能点；文件名只能照抄本段出现过的（没有就写「未提及」）',
    '**结果与遗留**：本段结束时该问题的完成 / 失败 / 进行中状态与待跟进（没有就写「无」）',
    '',
    '要求：只依据本段内容，不要编造；不要把其他问题的内容写进来；语言精炼，不要出现「继续之前」「如前所述」之类相对指代。',
    '',
    '## 会话信息',
    `项目：${info.projectDir || '未知'}`,
    `标题：${info.title || '（无标题）'}`,
    `本段时间：${fmtClockRange(round.fromTs, round.toTs)}`,
    '',
    '## 对话片段',
    ...lines,
  ].join('\n');
}

/** 问题卡片校验：七段齐全、长度达标、非半截稿、不相对旧稿塌缩 */
export function validateProblemCard(raw: string, opts: { minLen: number; incomplete?: boolean; prevLen?: number } = { minLen: 60 }): CardCheck {
  if (opts.incomplete) return { ok: false, text: '', reason: '超时半截稿' };
  const text = sanitizeCard(raw);
  if (!text) return { ok: false, text: '', reason: '空稿' };
  for (const key of PROBLEM_CARD_SECTIONS) {
    if (!sectionValue(text, key)) return { ok: false, text: '', reason: `缺段:${key}` };
  }
  if (text.length < opts.minLen) return { ok: false, text: '', reason: `过短(${text.length})` };
  if (opts.prevLen && opts.prevLen > 0 && text.length < opts.prevLen * 0.4) {
    return { ok: false, text: '', reason: `长度骤降(${text.length}<${Math.round(opts.prevLen * 0.4)})` };
  }
  return { ok: true, text };
}

/** 问题编号标记：①..⑳，超过 20 个用「21.」式数字编号 */
export function problemMarker(i: number): string {
  const circled = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
  return i < 20 ? circled[i] : `${i + 1}.`;
}

/** 数某一段里编号条目的个数（用于校验顶层卡片逐问题列出、不合并）：圈号任意位置都算，数字编号需有分隔符 */
export function countNumberedItems(text: string): number {
  const s = String(text || '');
  const circled = (s.match(/[①-⑳]/g) || []).length;
  const digits = (s.match(/(?:^|[；;，,\s、])\d{1,2}\s*[.、)）]/g) || []).length;
  return circled + digits;
}

/**
 * 顶层卡片校验：在 validateCard 基础上，多问题会话要求「做了什么」按问题逐条编号（≥ problemCount 条），
 * 防止归并时把多个问题揉成一条。
 */
export function validateTopCard(raw: string, opts: { minLen: number; incomplete?: boolean; prevLen?: number; problemCount?: number } = { minLen: 100 }): CardCheck {
  const base = validateCard(raw, opts);
  if (!base.ok) return base;
  const n = Number(opts.problemCount) || 0;
  if (n >= 2) {
    const items = countNumberedItems(sectionValue(base.text, '做了什么'));
    if (items < n) return { ok: false, text: '', reason: `问题条目不全(${items}/${n})` };
  }
  return base;
}

const REDUCE_TOP_RULES = '**会话类型**：从「功能开发 / Bug修复 / 部署运维 / 调研讨论 / 环境配置 / 其他」中选一个，只输出该词本身';

/** reduce：分段摘要 + 问题清单（+ 未结束的尾巴原文）→ 顶层卡片 */
export function reducePrompt(
  info: SessionBrief, sections: ReduceInputSection[], tailLines: string[] | null,
  problemTitles: string[] = [], tailProblem?: { no: number; title: string } | null,
): string {
  const n = sections.length;
  const pCount = problemTitles.length;
  const multi = pCount >= 2;
  const calc = Math.max(1, pCount || n);
  const lineBudget = Math.min(60, 8 + 4 * calc);
  const listLines = problemTitles.map((t, i) => `${problemMarker(i)} ${t}`);
  const bodyRules = multi ? [
    `**做了什么**：按问题逐条列出，必须输出且仅输出 ${pCount} 条，每条以对应编号开头并写清该问题的结果/状态，末尾标注涉及的段号，格式如「${problemMarker(0)}<问题标题>：<一句话结果/状态> [R1]」。${pCount >= 2 ? `编号必须与上面列出的 ${pCount} 个问题一一对应、顺序一致，不能错位` : ''}；不同问题绝不能合并成一条，同一问题绝不能拆成两条；同一个问题的多段合并成它那一条`,
    '**关键决策/结论**：同样按问题编号逐条写（①…；②…），每个编号只写属于该问题的方案选择、根因或结论；没有决策的问题写「①无」之类；不要把不同问题的决策合在一条里',
    '**涉及文件/模块**：按问题分别列出，可写「① a.vue、b.java；② c.java」，合并去重，最多 20 项（没有就写「未提及」）',
    '**结果与遗留**：按问题编号逐条写该问题的最新状态与待跟进（①…；②…）；前面段已完成的遗留不要再列；没有就写「①无」',
  ] : [
    '**做了什么**：用几句话概括完成了什么（一个事项就写一句话；有多个小事项可逐条写）',
    '**关键决策/结论**：重要方案选择、发现的根因、达成的结论（没有就写「无」）',
    '**涉及文件/模块**：各段并集，去重，最多 15 项（没有就写「未提及」）',
    '**结果与遗留**：以最新状态为准；已完成的不再列为遗留（没有就写「无」）',
  ];
  const head = [
    `下面是一场 AI 编码工具会话按「问题」分组后的分段摘要（每段一张问题卡片${tailLines ? '，以及最后一段尚未结束的对话原文' : ''}）。${multi ? `本次会话共识别出 ${pCount} 个不同的问题（按时间顺序编号如下），请把同一问题的多段合并、绝不跨问题合并，` : ''}输出一张完整覆盖整场会话的「会话卡片」，严格按以下格式输出（markdown，每项一行/一条，总长不超过 ${lineBudget} 行）：`,
    '',
    REDUCE_TOP_RULES,
    ...bodyRules,
    '',
    '要求：只依据给定材料，不要编造；卡片必须独立可读，不得出现「继续」「此前」「原摘要」「新增片段」等相对指代或来源说明；语言精炼。',
    '',
    '## 会话信息',
    `项目：${info.projectDir || '未知'}`,
    `标题：${info.title || '（无标题）'}`,
    `共 ${n} 段`,
    ...(multi ? ['', '## 问题清单（编号必须一致）', ...listLines] : []),
    '',
    '## 分段摘要',
  ];
  const body = sections.map((s) => [`### ${s.label}`, s.raw ? '（本段摘要生成失败，以下为原文摘录）' : '', s.text].filter(Boolean).join('\n'));
  const tailHead = tailLines
    ? ['', tailProblem ? `## 未结束的对话原文（问题${tailProblem.no}：${tailProblem.title}）` : '## 未结束的对话原文', ...tailLines]
    : [];
  return [...head, ...body, ...tailHead, ''].join('\n');
}

export function reduceInputChars(sections: ReduceInputSection[], tailLines: string[] | null): number {
  return sections.reduce((a, s) => a + s.text.length + 20, 0) + (tailLines ? tailLines.reduce((a, l) => a + l.length + 1, 0) : 0);
}

/**
 * 归并输出「逐问题编号条目不全」时的确定性兜底：直接用各问题卡片拼出按问题编号对齐的顶层卡片
 * （问题数很多、模型归并时偷懒合并或漏写条目时仍保证每个问题都有条目，字段来自各段问题卡片）。
 */
export function composeTopFromSections(sections: ReduceInputSection[], problemTitles: string[], tailProblem?: { no: number; title: string } | null): string {
  const flat = (v: string) => String(v || '').replace(/\s+/g, ' ').trim();
  const pCount = Math.max(problemTitles.length, 1);
  // 问题多时压缩每条的字段长度，保证整张卡片可控
  const per = Math.max(160, Math.floor(8000 / pCount));
  const maxDo = Math.min(160, Math.floor(per * 0.34));
  const maxDec = Math.min(120, Math.floor(per * 0.26));
  const maxFiles = Math.min(90, Math.floor(per * 0.16));
  const maxLeft = Math.min(120, Math.floor(per * 0.24));
  let sessionType = '其他';
  for (const s of sections) {
    if (s.raw) continue;
    const t = flat(sectionValue(s.text, '会话类型'));
    if (t) { sessionType = t; break; }
  }
  const cardsOf = (no: number) => sections.filter((s) => (s.problems || []).includes(no));
  const collect = (cards: ReduceInputSection[], key: string, max: number, emptyWord: string): string => {
    const vals: string[] = [];
    for (const c of cards) {
      let v = '';
      if (c.raw) {
        if (key === '做了什么') v = flat(c.text).slice(0, max);
      } else {
        v = flat(sectionValue(c.text, key));
      }
      if (!v || /^(?:无|未提及)$/.test(v)) continue;
      if (!vals.includes(v)) vals.push(v);
      if (vals.join('；').length >= max) break;
    }
    const joined = vals.join('；');
    return (joined.length > max ? joined.slice(0, max - 1) + '…' : joined) || emptyWord;
  };
  const line = (key: string, cap: number, emptyWord: string, withTitle: boolean) =>
    problemTitles.map((title, i) => {
      const no = i + 1;
      const cards = cardsOf(no);
      let v = collect(cards, key, cap, emptyWord);
      if (cards.length === 0 && tailProblem && tailProblem.no === no) {
        v = key === '做了什么' ? '进行中（尚未收口）' : (key === '涉及文件' ? '未提及' : '无');
      }
      return `${problemMarker(i)}${withTitle ? `${title}：` : ''}${v}`;
    });
  return [
    `**会话类型**：${sessionType}`,
    '**做了什么**：',
    ...line('做了什么', maxDo, '无', true),
    '**关键决策/结论**：',
    ...line('关键决策', maxDec, '无', false),
    '**涉及文件/模块**：',
    ...line('涉及文件', maxFiles, '未提及', false),
    '**结果与遗留**：',
    ...line('结果与遗留', maxLeft, '无', false),
  ].join('\n');
}

/** 归并输入过大时把相邻段分组先做中间归并：每组 ≤ maxChars（单项超限则独占一组） */
export function foldGroups(sizes: number[], maxChars: number): number[][] {
  const groups: number[][] = [];
  let cur: number[] = [];
  let sum = 0;
  sizes.forEach((size, i) => {
    if (cur.length && sum + size > maxChars) { groups.push(cur); cur = []; sum = 0; }
    cur.push(i);
    sum += size;
  });
  if (cur.length) groups.push(cur);
  return groups;
}

/** 顶层卡片长度上限（按问题逐条编号后长会话需要更长） */
export const CARD_MAX_CHARS = 12000;
/** 块卡片长度上限 */
export const CHUNK_CARD_MAX_CHARS = 1500;
