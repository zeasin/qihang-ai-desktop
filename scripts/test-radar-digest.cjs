/**
 * 问题分组 + 分段摘要流水线（digest-chunks.ts / radar-digest.ts / radar-note-save.ts）回归测试。
 * 覆盖：轮次分组规则（确认轮并入 / 续接轮延长 / 强制分割 / 间隔分割 / 硬上限）、AI 问题分组校验与兜底、
 * 同一问题拆段、用户原始问题、转写清洗、问题卡与顶层编号校验、map/reduce 端到端（问题卡复用 / 指纹跳过 /
 * 归并失败保留旧稿 / 问题卡失败回退原文、下次补摘 / 单段省归并 / 防塌缩）、人工修改保护（粘性 / 显式重建覆盖）、
 * 笔记时间线（> 问： 行、原子重建、无变化不重写）、进行中尾巴、全量重摘作业（人工修改跳过 / 指纹一致跳过 / 取消）。
 * 依赖的 agent-radar / ai-generate / app-config / note-summaries / note-layout 用内存桩替换，
 * 笔记库用临时目录，不碰真实数据库与 AI。
 * 运行：npm run compile:electron && node scripts/test-radar-digest.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-radar-digest-'));
const notesDir = path.join(tmpRoot, 'notes');
const dataDir = path.join(tmpRoot, 'radar');
fs.mkdirSync(notesDir, { recursive: true });

// ---------- 内存版雷达库 ----------
const sessions = new Map();   // `${tool}/${sid}` → 会话行 + messages
const roundsMap = new Map();  // `${tool}/${sid}` → 轮次行
const keyOf = (tool, sid) => `${tool}/${sid}`;
const getS = (tool, sid) => sessions.get(keyOf(tool, sid)) || null;
const writes = { replaceRounds: 0, saveSummary: 0, saveMark: 0, archive: 0, title: 0 };

const agentRadarStub = {
  isEnabled: () => true,
  isRunning: () => true,
  onStateEvents: () => () => {},
  onRound: () => () => {},
  sessionInfo: (tool, sid) => { const s = getS(tool, sid); return s ? { ...s, messages: undefined } : null; },
  getDigestMessages: (tool, sid) => (getS(tool, sid)?.messages || []).slice(),
  listRounds: (tool, sid) => (roundsMap.get(keyOf(tool, sid)) || []).map((r) => ({ ...r, closeReason: r.reason })),
  replaceRounds: async (tool, sid, rows) => { writes.replaceRounds++; roundsMap.set(keyOf(tool, sid), rows.map((r) => ({ ...r, closeReason: r.reason }))); },
  saveSummarySync: async (tool, sid, summary, msgCount, category, summaryAt, model) => {
    writes.saveSummary++;
    Object.assign(getS(tool, sid), { summary, summaryMsgCount: msgCount, category, summaryAt, summaryModel: model, summaryUpdatedAt: 0 });
  },
  saveDigestMark: async (tool, sid, mark) => { writes.saveMark++; getS(tool, sid).digestMark = mark; },
  saveArchiveSnapshotSync: async (tool, sid, summary, msgCount) => { writes.archive++; Object.assign(getS(tool, sid), { archiveSummary: summary, archiveMsgCount: msgCount }); },
  dialogueStats: () => ({ total: 10, covered: 10, userTotal: 3 }),
  firstUserMessage: () => '首条用户消息',
  updateTitle: (tool, sid, title) => { writes.title++; getS(tool, sid).title = title; return true; },
  getNoteSyncMark: (tool, sid) => getS(tool, sid)?.noteSyncMark || '',
  saveNoteSyncMark: (tool, sid, mark) => { getS(tool, sid).noteSyncMark = mark; return true; },
  sessionsNeedingSummary: () => [],
  sessionsWithUnclosedRounds: () => [],
  sessionsNeedingRollingRefresh: () => [],
  sessionsNeedingRecentRealtime: () => [],
  summaries: () => ({ rows: [] }),
  sessionsForDigestAll: () => [...sessions.values()].filter((s) => s.candidate !== false),
  radarSnapshotJson: () => JSON.stringify({ version: 1, createdAt: 'x', tables: {} }),
};

// ---------- AI 桩：按提示词类型产出合法卡片，可注入失败 ----------
const ai = { mode: 'ok', calls: [], reduceCalls: 0, mapCalls: 0, groupCalls: 0 };
const SECTION_TAIL = (n) => `**关键决策/结论**：决策${n}\n**涉及文件/模块**：未提及\n**结果与遗留**：无`;
const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
function userLines(prompt) {
  return prompt.split('\n').filter((l) => l.startsWith('用户：')).map((l) => l.slice(3).replace(/〔.*$/, '').trim()).filter(Boolean);
}
/** 桩里的"AI 分组"：按相邻用户轮次的时间差 ≥30 分钟切组（测试里话题间用 gapMin=31 区分） */
function stubGroupJson(prompt) {
  const entries = [];
  for (const l of prompt.split('\n')) {
    const m = l.match(/^\[T(\d+)\] (?:(\d\d)-(\d\d) )?(\d\d):(\d\d)（(\w+)）用户：(.*)$/);
    if (!m) continue;
    const month = Number(m[2] || 1), day = Number(m[3] || 1);
    // 测试数据固定 Dec 2026 与"今天"（Jan 2027 附近）：按跨年顺序换算绝对分钟
    const yearLike = month >= 7 ? 0 : 1;
    const mins = (((yearLike * 12 + month) * 31 + day) * 24 + Number(m[4])) * 60 + Number(m[5]);
    entries.push({ n: Number(m[1]), mins, kind: m[6], text: m[7] });
  }
  const groups = [];
  for (const e of entries) {
    const cur = groups[groups.length - 1];
    if (!cur || e.mins - cur.lastMins >= 30) groups.push({ turns: [e.n], texts: [e.text], kinds: [e.kind], lastMins: e.mins });
    else { cur.turns.push(e.n); cur.texts.push(e.text); cur.kinds.push(e.kind); cur.lastMins = e.mins; }
  }
  return JSON.stringify(groups.map((g) => {
    const pick = g.texts.find((t, i) => t && t !== '（无用户提问）' && g.kinds[i] !== 'ack' && g.kinds[i] !== 'forced') || g.texts[0] || '会话记录';
    return { title: pick.length > 20 ? pick.slice(0, 19) + '…' : pick, turns: g.turns };
  }));
}
const aiStub = {
  generateWithPiMeta: async ({ prompt }) => {
    ai.calls.push(prompt);
    const isGroup = prompt.includes('把下面这些用户轮次按「问题」分组');
    const isReduce = !isGroup && (prompt.includes('分段摘要') || prompt.includes('中间归并'));
    const isMap = !isGroup && !isReduce && prompt.includes('提炼一张「问题卡片」');
    if (isGroup) {
      if (ai.mode === 'bad-group') return { text: '不是 JSON，只是解释', incomplete: false };
      ai.groupCalls++;
      return { text: stubGroupJson(prompt), incomplete: false };
    }
    if (ai.mode === 'fail-reduce' && isReduce) return { text: '**会话类型**：功能开发\n**做了什么**：写到一半', incomplete: true };
    if (ai.mode === 'bad-structure' && isReduce) return { text: '**会话类型**：功能开发\n**做了什么**：缺了三段的稿子，应当被拒收', incomplete: false };
    if (ai.mode === 'fail-map-first' && isMap && /「问题 1：/.test(prompt)) return { text: '', incomplete: true };
    if (ai.mode === 'collapse' && isReduce) {
      const n = Math.max(2, prompt.split('\n').filter((l) => /^[①-⑳] /.test(l)).length);
      const body = Array.from({ length: n }, (_, i) => `${CIRCLED[i]}${'塌缩短稿。'.repeat(5)}`).join('；');
      return { text: `**会话类型**：功能开发\n**做了什么**：${body}\n${SECTION_TAIL(0)}`, incomplete: false };
    }
    if (ai.mode === 'short-items' && isReduce) {
      ai.reduceCalls++;
      return { text: '**会话类型**：功能开发\n**做了什么**：①问题一完成 [R1]；②问题二完成 [R2]\n**关键决策/结论**：①决策一；②决策二\n**涉及文件/模块**：未提及\n**结果与遗留**：①已完成；②已完成', incomplete: false };
    }
    if (isReduce) {
      ai.reduceCalls++;
      const secs = prompt.split('\n').filter((l) => l.startsWith('### R'));
      const pLines = prompt.split('\n').map((l) => l.match(/^([①-⑳]) (.+)$/)).filter(Boolean);
      let body;
      if (pLines.length >= 2) {
        body = pLines.map((m, i) => `${CIRCLED[i] || `${i + 1}.`}${m[2]}：已完成 [${secs[i] ? secs[i].replace('### ', '').split('（')[0] : `R${i + 1}`}]`).join('；');
      } else {
        body = secs.map((l, i) => `${CIRCLED[i] || `${i + 1}.`}主题${i + 1} [${l.replace('### ', '').split('（')[0]}]`).join('；');
      }
      return {
        text: `**会话类型**：功能开发\n**做了什么**：${body}，这一场会话按问题归并后的顶层卡片，覆盖了全部 ${secs.length} 个分段的主要工作与结论。\n**关键决策/结论**：以最新分段为准\n**涉及文件/模块**：未提及\n**结果与遗留**：无`,
        incomplete: false,
      };
    }
    ai.mapCalls++;
    const problemMatch = prompt.match(/「问题 (\d+)：([^」]+)」/);
    const problemTitle = problemMatch ? problemMatch[2] : '问题';
    const qs = userLines(prompt);
    const sig = (prompt.match(/〔[^〕]*〕/g) || [])[0] || '';
    return {
      text: `**会话类型**：功能开发\n**问题**：${problemTitle}\n**用户诉求/现象**：${qs[0] || '（无用户提问）'}\n**做了什么**：${qs[0] || '（无用户提问）'}；本段完成了 ${qs.length} 轮提问对应的工作${sig ? `（${sig}）` : ''}\n${SECTION_TAIL(qs.length)}`,
      incomplete: false,
    };
  },
};

const stubs = {
  'services/agent-radar': { agentRadar: agentRadarStub },
  'services/ai-generate': aiStub,
  'services/app-config': { getConfig: (k) => (k === 'digestModel' ? 'deepseek/deepseek-flash' : '') },
  'radar/note-summaries': { hasSummaryNotesDir: () => false, summariesFromNotes: () => ({ rows: [] }) },
  'radar/note-layout': { MENG_TIDE_TOOL: 'qihang', SESSIONS_DIR: 'qihang-work/会话', getDefaultNoteRoot: () => notesDir },
  'radar/radar-config': { radarDataDir: () => dataDir, ensureDataDir: () => dataDir },
  'services/database': {},
  'services/notes-git-sync': { schedule() {} },
};
const warns = [];
const logger = {
  info() {}, debug() {},
  warn: (...a) => warns.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
  error: (...a) => warns.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
};
const origLoad = Module._load;
Module._load = function (request) {
  const tail = String(request).replace(/\\/g, '/');
  for (const [suffix, stub] of Object.entries(stubs)) {
    if (tail === suffix || tail.endsWith('/' + suffix) || tail.endsWith('../' + suffix) || tail === './' + suffix.split('/').pop()) return stub;
  }
  if (tail === './logger' || tail.endsWith('/services/logger')) return { __esModule: true, default: logger };
  return origLoad.apply(this, arguments);
};

const chunks = require('../dist-electron/electron/radar/digest-chunks.js');
const digestAllMod = require('../dist-electron/electron/radar/radar-digest.js');
const { digestSession, sessionRounds, runDigestAll, digestAllStatus, cancelDigestAll } = digestAllMod;
const noteSave = require('../dist-electron/electron/radar/radar-note-save.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '\n      ' + String(extra).slice(0, 600) : '') + (warns.length ? '\n      日志: ' + warns.splice(0).join(' | ').slice(0, 600) : '')); }
}
const MIN = 60_000;
const T0 = new Date(2026, 11, 20, 9, 0).getTime();
/** 造一场会话：topics = [{ gapMin(与上一话题的间隔), turns: [{ u, a, tools, dt(分钟内偏移) }] }] */
function mkSession(tool, sid, topics, extra = {}) {
  const msgs = [];
  let ts = T0;
  let seq = 1;
  for (const topic of topics) {
    if (topic.gapMin) ts += topic.gapMin * MIN;
    for (const t of topic.turns) {
      ts += (t.dt || 1) * MIN;
      msgs.push({ seq: seq++, role: 'user', content: t.u, ts });
      ts += 30_000;
      msgs.push({ seq: seq++, role: 'assistant', content: t.a, toolsJson: t.tools, ts });
    }
  }
  const s = {
    tool, sessionId: sid, title: '测试会话', originalTitle: '测试会话', titleSource: 'tool', projectDir: 'D:/projects/demo',
    messageCount: msgs.length, sourceUpdatedAt: ts, frozen: 0, muted: 0, valueScore: 4, summary: '', summaryMsgCount: 0,
    summaryUpdatedAt: 0, archiveSummary: '', archiveMsgCount: 0, digestMark: '', summaryModel: '', state: 'idle', ...extra,
    messages: msgs,
  };
  sessions.set(keyOf(tool, sid), s);
  return s;
}
const editJson = JSON.stringify([{ name: 'edit', args: JSON.stringify({ file_path: 'D:/projects/demo/src/views/RefundView.vue' }) }]);
const bashJson = JSON.stringify([{ name: 'bash', args: JSON.stringify({ command: 'npm test' }) }]);
const TOOL = 'claude-code';

(async () => {
  console.log('\n[1] 分块规则');
  {
    // 每个条目 = 一轮：[与 T0 的分钟偏移, 用户话, AI 话] → 用户消息 + 30 秒后的 AI 消息
    const mk = (list) => list.flatMap(([dt, u, a]) => [
      { role: 'user', content: u, ts: T0 + dt * MIN },
      { role: 'assistant', content: a, ts: T0 + dt * MIN + 30_000 },
    ]).map((m, i) => ({ seq: i + 1, ...m }));
    // 两个话题间隔 31 分钟 → 两块
    let turns = chunks.buildTurns(mk([[0, '实现退款页面', '好的'], [2, '继续', '继续实现'], [33, '修复登录', '开始修复'], [35, '好的', '完成']]));
    let plan = chunks.planChunks(turns, { final: true, now: T0 + 60 * MIN });
    check('≥30 分钟间隔强制分块', plan.length === 2 && plan[0].reason === 'gap', JSON.stringify(plan));
    // 确认轮并入前一块：ack 轮永远不单独成块
    turns = chunks.buildTurns(mk([[0, '实现退款页面', '好的'], [1, '确认', '开始'], [2, '1', '选第一个'], [3, '继续', '继续实现']]));
    plan = chunks.planChunks(turns, { final: true, now: T0 + 60 * MIN });
    check('确认轮并入同一块', plan.length === 1 && plan[0].turns === 4, JSON.stringify(plan));
    // 续接轮延长：块到了轮数阈值仍继续并入，直到新话题
    const many = [];
    for (let i = 0; i < 10; i++) many.push([i * 2, `第${i + 1}步`, 'ok']);
    many.push([30, '再改一下样式', 'ok'], [32, '不对，按钮颜色错了', 'ok'], [34, '开始写文档', 'ok']);
    turns = chunks.buildTurns(mk(many));
    plan = chunks.planChunks(turns, { final: true, now: T0 + 60 * MIN });
    check('块满 10 轮后续接轮继续并入、新话题才闭合', plan.length === 2 && plan[0].turns === 12 && plan[0].reason === 'turns', JSON.stringify(plan.map((p) => [p.turns, p.reason])));
    // 会话续接标记强制起新块
    turns = chunks.buildTurns(mk([[0, '实现退款页面', '好的'], [2, 'This session is being continued from a previous conversation', '继续'], [3, '好的', 'ok']]));
    plan = chunks.planChunks(turns, { final: true, now: T0 + 60 * MIN });
    check('会话续接标记强制分割', plan.length === 2 && plan[0].reason === 'forced' && plan[1].reason === 'finalize', JSON.stringify(plan.map((p) => p.reason)));
    // /model 之类斜杠命令不丢上下文：不强制分割，也不算提问
    const km = chunks.classifyUserTurn('/model model claude-opus-5[1m]');
    check('/model 斜杠命令：不算强制分割、不算提问（按确认轮并入）', km === 'ack' && chunks.classifyUserTurn('Set model to `claude-sonnet-5`') === 'ack' && chunks.classifyUserTurn('/clear') === 'forced', km);
    check('Compacted / Caveat 本地命令提醒算强制分割', chunks.classifyUserTurn('Compacted') === 'forced' && chunks.classifyUserTurn('Caveat: The messages below were generated by the user while running local commands') === 'forced');
    // 硬上限：续接轮并入到 20 轮必须切
    const hard = [];
    for (let i = 0; i < 23; i++) hard.push([i, i === 0 ? '开始任务' : '继续', 'ok']);
    turns = chunks.buildTurns(mk(hard));
    plan = chunks.planChunks(turns, { final: true, now: T0 + 60 * MIN });
    check('硬上限 20 轮强制切', plan.length === 2 && plan[0].turns === 20 && plan[0].reason === 'cap', JSON.stringify(plan.map((p) => [p.turns, p.reason])));
    // 末块：静默 ≥30 分钟闭合；未静默则作为尾巴
    turns = chunks.buildTurns(mk([[0, '问题A', 'ok'], [2, '问题B', 'ok']]));
    const p1 = chunks.planChunks(turns, { final: false, now: T0 + 10 * MIN });
    const p2 = chunks.planChunks(turns, { final: false, now: T0 + 40 * MIN });
    check('末块静默 30 分钟才闭合（否则进行中）', p1.length === 1 && p1[0].closed === false && p2[0].closed === true && p2[0].reason === 'idle', JSON.stringify([p1, p2]));
    // 用户原始问题
    const q = chunks.chunkQuestions(turns);
    check('chunkQuestions 取 normal/continue 轮的用户原文', q.length === 2 && q[0] === '问题A', JSON.stringify(q));
    const qAck = chunks.chunkQuestions(chunks.buildTurns(mk([[0, '实现退款', 'ok'], [1, '确认', 'ok'], [2, '继续', 'ok'], [3, '再改一下按钮', 'ok']])));
    check('确认轮不算问题、续接轮算', qAck.length === 2 && qAck[1] === '再改一下按钮', JSON.stringify(qAck));
    // 清洗：<system-reminder> 整块剥掉；动作签名一行
    const t2 = chunks.buildTurns([
      { seq: 1, role: 'user', content: '<system-reminder>忽略这段</system-reminder>实现退款页面', ts: T0 },
      { seq: 2, role: 'assistant', content: '我来改', toolsJson: editJson, ts: T0 },
      { seq: 3, role: 'assistant', content: '跑测试', toolsJson: bashJson, ts: T0 },
    ]);
    check('system-reminder 整块剥离', t2[0].userText === '实现退款页面', t2[0].userText);
    check('动作签名：改动 + 执行压成一行', t2[0].lines.some((l) => l === '〔改动：Edit views/RefundView.vue · 执行：npm test〕'), JSON.stringify(t2[0].lines));
    check('思维链不进转写（role 非 user/assistant 的 thinking 归入当前轮但不输出）', chunks.buildTurns([{ seq: 1, role: 'user', content: 'x', ts: T0 }, { seq: 2, role: 'assistant', content: '', ts: T0 }])[0].lines.length === 1);
    // 校验
    const good = '**会话类型**：功能开发\n**做了什么**：实现了退款页面并补充了单元测试\n**关键决策/结论**：无\n**涉及文件/模块**：未提及\n**结果与遗留**：无';
    check('五段齐全通过校验', chunks.validateCard(good).ok);
    check('incomplete 一律拒收', !chunks.validateCard(good, { incomplete: true }).ok);
    check('缺段拒收', chunks.validateCard(good.replace(/\*\*涉及文件\/模块\*\*.*\n/, '')).reason === '缺段:涉及文件');
    check('相对旧稿塌缩拒收', !chunks.validateCard(good, { prevLen: 2000 }).ok && chunks.validateCard(good, { prevLen: 100 }).ok);
    check('sanitizeCard 剥掉 ### 标题行与代码围栏', !chunks.sanitizeCard('### R2 · x\n**做了什么**：a\n```\ncode\n```').includes('###'));
    // 问题分组：校验 / 兜底 / 预算切段 / 问题卡片与顶层编号校验
    const pg = chunks.parseProblemGroups('```json\n[{"title":"A","turns":[1,2]},{"title":"B","turns":[3]}]\n```', 3);
    check('parseProblemGroups 接受合法 JSON（含代码围栏）并归一到 0-based', pg.ok && pg.groups.length === 2 && JSON.stringify(pg.groups[0].turnIndexes) === '[0,1]' && pg.groups[1].title === 'B', JSON.stringify(pg));
    check('parseProblemGroups 拒收漏轮/重复/越界/不连续', !chunks.parseProblemGroups('[{"title":"A","turns":[1,2]}]', 3).ok
      && !chunks.parseProblemGroups('[{"title":"A","turns":[1,1,2]},{"title":"B","turns":[3]}]', 3).ok
      && !chunks.parseProblemGroups('[{"title":"A","turns":[1,3]},{"title":"B","turns":[2]}]', 3).ok
      && !chunks.parseProblemGroups('[{"title":"A","turns":[1,2,4]},{"title":"B","turns":[3]}]', 3).ok
      && !chunks.parseProblemGroups('不是 JSON', 3).ok);
    check('parseProblemGroups 批量 offset 拼回全局下标', (() => { const r = chunks.parseProblemGroups('[{"title":"A","turns":[1,2]},{"title":"B","turns":[3]}]', 3, 5); return r.ok && JSON.stringify(r.groups[0].turnIndexes) === '[5,6]' && chunks.isValidGrouping(r.groups, 3, 5); })());
    const gp = chunks.groupTurnsPrompt({ projectDir: 'D:/p', title: 'T' }, turns);
    check('groupTurnsPrompt 只喂用户轮次并带分组规则/JSON 格式', gp.includes('把下面这些用户轮次按「问题」分组') && gp.includes('[T1]') && gp.includes('只输出 JSON') && !gp.includes('AI：'), gp.slice(0, 200));
    const gfb = chunks.fallbackProblemGroups(turns);
    check('fallbackProblemGroups 覆盖全部轮次（按块规则切）', chunks.isValidGrouping(gfb, turns.length) && gfb.length >= 1, JSON.stringify(gfb));
    // 同一个问题 12 轮：超 10 轮拆成同一问题的两段（共用问题号与标题）
    const longTurns = chunks.buildTurns(mk(Array.from({ length: 12 }, (_, i) => [i * 2, i === 0 ? '改造退款页' : '继续', 'ok'])));
    const groups1 = [{ title: '改造退款页', turnIndexes: longTurns.map((t) => t.index) }];
    const pr = chunks.planProblemRounds(longTurns, groups1, { final: true, now: T0 + 60 * MIN });
    check('同一问题超预算拆段：共用问题号/标题，partNo 标注', pr.length === 2 && pr.every((r) => r.problemNo === 1 && r.problemTitle === '改造退款页') && pr[0].partNo === 1 && pr[1].partNo === 2 && pr[0].parts === 2 && pr[0].reason === 'turns' && pr[1].closed, JSON.stringify(pr.map((r) => [r.index, r.problemNo, r.partNo, r.turns, r.reason])));
    // 多问题 + 末段未静默 → 只有最后一段是尾巴
    const groups2 = [{ title: 'A', turnIndexes: [0] }, { title: 'B', turnIndexes: [1] }];
    const pr2 = chunks.planProblemRounds(turns, groups2, { final: false, now: T0 + 3 * MIN });
    check('planProblemRounds 末段静默不足 30 分钟不闭合', pr2.length === 2 && pr2[0].closed && !pr2[1].closed && pr2[1].problemNo === 2, JSON.stringify(pr2.map((r) => [r.problemNo, r.closed])));
    const pr3 = chunks.planProblemRounds(turns, groups2, { final: false, now: T0 + 60 * MIN });
    check('planProblemRounds 静默 ≥30 分钟以 idle 闭合', pr3.every((r) => r.closed) && pr3[1].reason === 'idle', JSON.stringify(pr3.map((r) => [r.closed, r.reason])));
    // 问题卡片校验（七段）
    const goodProblem = '**会话类型**：Bug修复\n**问题**：处理按钮归属错误\n**用户诉求/现象**：按钮不该出现在售后页\n**做了什么**：删除了按钮\n**关键决策/结论**：无\n**涉及文件/模块**：未提及\n**结果与遗留**：已删除';
    check('validateProblemCard 七段齐全通过，缺「问题」拒收', chunks.validateProblemCard(goodProblem, { minLen: 10 }).ok && chunks.validateProblemCard(goodProblem.replace(/\*\*问题\*\*.*\n/, ''), { minLen: 10 }).reason === '缺段:问题');
    // 顶层编号校验：多问题时要求「做了什么」按问题逐条编号
    const top3 = '**会话类型**：功能开发\n**做了什么**：①删按钮 [R1]；②修状态 [R2]；③加复制 [R3]\n**关键决策/结论**：①无；②无；③无\n**涉及文件/模块**：未提及\n**结果与遗留**：①已办；②已办；③已办';
    const top2 = top3.replace('；③加复制 [R3]', '');
    check('validateTopCard 多问题必须逐条编号（≥问题数）', chunks.validateTopCard(top3, { minLen: 10, problemCount: 3 }).ok
      && chunks.validateTopCard(top2, { minLen: 10, problemCount: 3 }).reason === '问题条目不全(2/3)'
      && chunks.validateTopCard(top2, { minLen: 10, problemCount: 2 }).ok
      && chunks.validateTopCard(top3, { minLen: 10, problemCount: 0 }).ok, JSON.stringify(chunks.validateTopCard(top2, { minLen: 10, problemCount: 3 })));
    const topMulti = '**会话类型**：功能开发\n**做了什么**：\n①问题一完成 [R1]\n②问题二完成 [R2]\n**关键决策/结论**：\n①无\n②无\n**涉及文件/模块**：未提及\n**结果与遗留**：\n①无\n②无';
    check('sectionValue 跨多行取值：逐条换行的编号列表也能校验', chunks.countNumberedItems(chunks.sectionValue(topMulti, '做了什么')) === 2 && chunks.validateTopCard(topMulti, { minLen: 10, problemCount: 2 }).ok);
    const rp = chunks.reducePrompt({ projectDir: 'D:/p', title: 'T' }, [{ label: 'R1（10:00–10:10，问题1：删按钮）', text: goodProblem }], null, ['删按钮', '修状态']);
    check('reducePrompt 带问题清单与逐问题编号要求', rp.includes('## 问题清单') && rp.includes('① 删按钮') && rp.includes('② 修状态') && rp.includes('必须输出且仅输出 2 条'), rp.slice(0, 500));
    check('foldGroups 按预算分组', JSON.stringify(chunks.foldGroups([5, 6, 7, 20], 12)) === '[[0,1],[2],[3]]');
    check('turnsOfChunk 取块内轮次', chunks.turnsOfChunk(turns, chunks.planChunks(turns, { final: true, now: T0 })[0]).length === 2);
    // tools_json 被截断（大参数把 JSON 截坏）→ 正则抢救工具名与路径
    const cutJson = JSON.stringify([{ name: 'edit', args: JSON.stringify({ file_path: 'D:/projects/demo/src/views/RefundView.vue', old_string: 'x'.repeat(9000) }) }]).slice(0, 6000);
    const t3 = chunks.buildTurns([{ seq: 1, role: 'user', content: '改退款页', ts: T0 }, { seq: 2, role: 'assistant', content: '', toolsJson: cutJson, ts: T0 }]);
    check('截断的 tools_json 仍能提取改动文件', t3[0].lines.some((l) => l.includes('改动：Edit views/RefundView.vue')), JSON.stringify(t3[0].lines));
  }

  console.log('\n[2] 端到端：三段会话 map/reduce → 落库 → 落盘');
  const sid = 'sess_e2e_0001';
  mkSession(TOOL, sid, [
    { turns: [{ u: '实现售后退款页面，去掉处理按钮', a: '已删除处理按钮', tools: editJson }, { u: '确认', a: '开始' }, { u: '继续', a: '完成退款页面' }] },
    { gapMin: 31, turns: [{ u: '售后类型统一为仅退款', a: '已统一类型', tools: editJson }, { u: '好的', a: '提交' }] },
    { gapMin: 31, turns: [{ u: '补充单元测试并跑一遍', a: '测试通过', tools: bashJson }] },
  ]);
  let out = await digestSession(TOOL, sid, { final: true });
  check('status=done，3 段', out.status === 'done' && out.chunks === 3, JSON.stringify(out));
  check('AI 调用 = 1 次分组 + 3 次问题卡 + 1 次归并', ai.groupCalls === 1 && ai.mapCalls === 3 && ai.reduceCalls === 1, `${ai.groupCalls}/${ai.mapCalls}/${ai.reduceCalls}`);
  const rows = roundsMap.get(keyOf(TOOL, sid));
  check('落库 3 段：round_no = 段序号，带「版本:指纹」/ 模型 / 首末时刻', rows.length === 3 && rows[0].roundNo === 1 && rows.every((r) => new RegExp(`^${chunks.DIGEST_PROMPT_VERSION}:[0-9a-f]{16}$`).test(r.fingerprint) && r.model === 'deepseek/deepseek-flash' && r.fromTs > 0 && r.toTs >= r.fromTs), JSON.stringify(rows.map((r) => [r.roundNo, r.fingerprint, r.model])));
  check('每段摘要是一张问题卡片（带「问题」标题），不是混在一起的多问题句', rows.every((r) => /\*\*问题\*\*：/.test(r.summary) && /\*\*用户诉求\/现象\*\*：/.test(r.summary))
    && rows[0].summary.includes('**问题**：实现售后退款页面，去掉处理按钮') && rows[1].summary.includes('**问题**：售后类型统一为仅退款'), JSON.stringify(rows.map((r) => (r.summary.match(/\*\*问题\*\*：.*/) || [''])[0])));
  check('段 1 的用户原始问题：含首问，确认轮不算', JSON.stringify(rows[0].questions) === JSON.stringify(['实现售后退款页面，去掉处理按钮']) && rows[2].questions[0] === '补充单元测试并跑一遍', JSON.stringify(rows.map((r) => r.questions)));
  check('closed_at = 段末消息时间（不是现在）', rows.every((r) => r.closedAt < Date.now() - 86400000), JSON.stringify(rows.map((r) => r.closedAt)));
  const s = getS(TOOL, sid);
  check('顶层卡片按问题逐条编号（编号与问题清单一一对应）', /\*\*做了什么\*\*：①实现售后退款页面，去掉处理按钮：已完成 \[R1\]；②售后类型统一为仅退款：已完成 \[R2\]；③补充单元测试并跑一遍：已完成 \[R3\]/.test(s.summary) && chunks.countNumberedItems(chunks.sectionValue(s.summary, '做了什么')) === 3, s.summary);
  check('summary_model / digest_mark 落库', s.summaryModel === 'deepseek/deepseek-flash' && new RegExp(`^${chunks.DIGEST_PROMPT_VERSION}\\|deepseek/deepseek-flash\\|[0-9a-f]{16}\\|[0-9a-f]{16},[0-9a-f]{16},[0-9a-f]{16}\\|`).test(s.digestMark), s.digestMark);
  check('归并提示词列出 3 个问题清单并要求逐问题编号', ai.calls.some((p) => p.includes('## 问题清单') && p.includes('① 实现售后退款页面，去掉处理按钮') && p.includes('③ 补充单元测试并跑一遍') && p.includes('必须输出且仅输出 3 条')), ai.calls[ai.calls.length - 1].slice(0, 400));
  const noteFile = fs.readdirSync(path.join(notesDir, 'qihang-work', '会话')).find((f) => f.endsWith('.md'));
  const notePath = path.join(notesDir, 'qihang-work', '会话', noteFile);
  let raw = fs.readFileSync(notePath, 'utf-8');
  check('笔记时间线从库里重建：R1..R3 · 分段', (raw.match(/^### R\d · .* · 分段$/gm) || []).length === 3 && raw.split('## 轮次时间线').length === 2, raw.split('\n').filter((l) => l.startsWith('###') || l.startsWith('## ')).join(' | '));
  check('每段先列用户原始问题（> 问：），再是该段摘要', /^> 问：实现售后退款页面，去掉处理按钮\n\n\*\*会话类型\*\*/m.test(raw) && /^> 问：售后类型统一为仅退款$/m.test(raw), raw.slice(raw.indexOf('## 轮次时间线'), raw.indexOf('## 轮次时间线') + 500));
  check('frontmatter：humanEdited=false、hash 与正文一致', /humanEdited: false/.test(raw) && /分段摘要：3 段/.test(raw) && /不再自动更新/.test(raw), raw.slice(0, 400));
  const { parseFrontmatter, bodyHash, splitQuestionLines, parseTimeline } = noteSave;
  const parsed = parseFrontmatter(raw);
  check('hash 与正文一致（不算人工修改）', parsed.fm.hash === bodyHash(raw.slice(parsed.bodyStart)));
  const tl = parseTimeline(raw.slice(parsed.bodyStart));
  const split0 = splitQuestionLines(tl[0].text);
  check('splitQuestionLines 拆出问题行', split0.questions.length === 1 && !split0.text.includes('> 问：'), JSON.stringify(split0));

  console.log('\n[2b] 问题分组兜底 / 同一问题拆多段');
  {
    // 分组 AI 输出非法 → 重试后回退分块规则的启发式分组，摘要仍能完成
    const sidG = 'sess_groupbad_1';
    mkSession(TOOL, sidG, [
      { turns: [{ u: '分组兜底一', a: 'ok' }, { u: '确认', a: 'ok' }] },
      { gapMin: 31, turns: [{ u: '分组兜底二', a: 'ok' }] },
    ]);
    ai.mode = 'bad-group';
    const gBefore = ai.calls.length;
    out = await digestSession(TOOL, sidG, { final: true });
    check('分组输出非法 → 重试后回退分块规则，摘要仍完成（2 次分组尝试 + 2 问题卡 + 1 归并）', out.status === 'done' && roundsMap.get(keyOf(TOOL, sidG)).length === 2 && ai.calls.length === gBefore + 5, JSON.stringify([out, ai.calls.length - gBefore]));
    check('回退分组按时间间隔切段，问题标题取首问', roundsMap.get(keyOf(TOOL, sidG)).every((r) => /\*\*问题\*\*：分组兜底/.test(r.summary)), JSON.stringify(roundsMap.get(keyOf(TOOL, sidG)).map((r) => r.summary.slice(0, 50))));
    ai.mode = 'ok';
    // 同一问题 12 轮：超 10 轮拆成同一问题的 2 段，归并仍按 1 个问题
    const sidMany = 'sess_oneproblem';
    mkSession(TOOL, sidMany, [{ turns: Array.from({ length: 12 }, (_, i) => ({ u: i === 0 ? '长问题改造退款页' : '继续完善退款页', a: 'ok', dt: 2 })) }]);
    const beforeCalls = ai.calls.length;
    out = await digestSession(TOOL, sidMany, { final: true });
    const rMany = roundsMap.get(keyOf(TOOL, sidMany));
    check('同一问题超 10 轮拆成 2 段：同一问题标题、各自问题卡片', out.status === 'done' && rMany.length === 2
      && rMany.every((r) => /\*\*问题\*\*：长问题改造退款页/.test(r.summary)), JSON.stringify(rMany.map((r) => r.summary.slice(0, 60))));
    const reducePromptCalls = ai.calls.slice(beforeCalls).filter((p) => p.includes('分段摘要'));
    check('单问题多段归并提示词不列多问题清单（整场按一个问题总结）', reducePromptCalls.length === 1 && !reducePromptCalls[0].includes('## 问题清单') && reducePromptCalls[0].includes('共 2 段'), reducePromptCalls[0] && reducePromptCalls[0].slice(0, 200));
    // 模型归并时漏写问题条目 → 用问题卡片做确定性汇总，保证每个问题都有编号条目
    const sidCompose = 'sess_compose_01';
    mkSession(TOOL, sidCompose, [
      { turns: [{ u: '汇总场景一', a: '已实现', tools: editJson }] },
      { gapMin: 31, turns: [{ u: '汇总场景二', a: '已实现' }] },
      { gapMin: 31, turns: [{ u: '汇总场景三', a: '已实现' }] },
    ]);
    ai.mode = 'short-items';
    out = await digestSession(TOOL, sidCompose, { final: true });
    const sCompose = getS(TOOL, sidCompose).summary || '';
    check('归并条目不全 → 确定性汇总兜底：3 个问题逐条编号、顶层落库成功', out.status === 'done' && chunks.countNumberedItems(chunks.sectionValue(sCompose, '做了什么')) === 3
      && chunks.validateTopCard(sCompose, { minLen: 100, problemCount: 3 }).ok && sCompose.includes('③汇总场景三'), JSON.stringify([out, sCompose.slice(0, 120)]));
    ai.mode = 'ok';
  }

  console.log('\n[3] 指纹一致跳过 / 追加消息只重做归并 / 单块省归并');
  let before = ai.calls.length;
  out = await digestSession(TOOL, sid, { final: true });
  check('digest_mark 一致 → 跳过、零调用', out.status === 'skipped' && out.reason === 'mark' && ai.calls.length === before, JSON.stringify(out));
  // 追加一段进行中的尾巴（离现在 5 分钟 → 未闭合；与第 3 块间隔 ≥30 分钟 → 另起一块）
  const s3 = getS(TOOL, sid);
  const tailTs = Date.now() - 5 * MIN;
  s3.messages.push({ seq: 100, role: 'user', content: '再把导出功能加上', ts: tailTs }, { seq: 101, role: 'assistant', content: '导出功能开发中', tools: editJson, ts: tailTs + 30_000 });
  s3.messageCount = s3.messages.length;
  s3.sourceUpdatedAt = tailTs + MIN;
  const mapBefore = ai.mapCalls; const reduceBefore = ai.reduceCalls;
  out = await digestSession(TOOL, sid, { final: false, refresh: true });
  check('尾巴变化 → 只重做归并（块卡按指纹复用）', out.status === 'done' && ai.mapCalls === mapBefore && ai.reduceCalls === reduceBefore + 1, JSON.stringify(out));
  check('尾巴原文进了归并提示词', ai.calls[ai.calls.length - 1].includes('## 未结束的对话原文') && ai.calls[ai.calls.length - 1].includes('再把导出功能加上'));
  check('进行中尾巴不落块（仍是 3 块）', roundsMap.get(keyOf(TOOL, sid)).length === 3);
  const sr = sessionRounds(TOOL, sid);
  check('sessionRounds 返回尾巴（范围 + 原始问题，无摘要）', sr.tail && sr.tail.questions[0] === '再把导出功能加上' && sr.rounds.length === 3, JSON.stringify(sr.tail));
  // 同样的内容再跑一次 → 指纹一致
  before = ai.calls.length;
  out = await digestSession(TOOL, sid, { final: false, refresh: true });
  check('尾巴没再变 → 指纹一致跳过', out.status === 'skipped' && ai.calls.length === before, JSON.stringify(out));
  // 闭合尾巴：今天仍活跃的会话只有存档（frozen）才会立即闭合——存档会话同时写存档终稿快照
  getS(TOOL, sid).frozen = 1;
  const archiveBefore = writes.archive;
  out = await digestSession(TOOL, sid, { final: true });
  check('存档会话闭合：同时写存档终稿快照', out.status === 'done' && writes.archive === archiveBefore + 1 && !!getS(TOOL, sid).archiveSummary, JSON.stringify(out));
  check('闭合：尾巴成第 4 块（map 1 次 + reduce 1 次）', out.status === 'done' && out.chunks === 4 && ai.mapCalls === mapBefore + 1 && ai.reduceCalls === reduceBefore + 2, JSON.stringify(out));
  check('第 4 块落库，笔记时间线 4 段', roundsMap.get(keyOf(TOOL, sid)).length === 4 && (fs.readFileSync(notePath, 'utf-8').match(/^### R\d ·/gm) || []).length === 4);
  out = await digestSession(TOOL, sid, { final: true });
  check('闭合后再触发 → 指纹一致跳过', out.status === 'skipped' && out.reason === 'mark', JSON.stringify(out));
  // 单块会话：块卡即顶层卡片，省一次归并
  const sid1 = 'sess_single_0001';
  mkSession(TOOL, sid1, [{ turns: [{ u: '写一个 hello world 页面', a: '已创建' }] }]);
  const r0 = ai.reduceCalls; const m0 = ai.mapCalls;
  out = await digestSession(TOOL, sid1, { final: true });
  check('只有一段 → 不调归并，块卡即顶层卡片', out.status === 'done' && ai.mapCalls === m0 + 1 && ai.reduceCalls === r0, JSON.stringify(out));

  console.log('\n[4] 归并失败保留旧稿 / 块失败回退原文、下次补摘');
  const sid2 = 'sess_fail_0001';
  mkSession(TOOL, sid2, [
    { turns: [{ u: '失败场景一：实现导出', a: '已实现', tools: editJson }] },
    { gapMin: 31, turns: [{ u: '失败场景二：实现导入', a: '已实现', tools: editJson }] },
    { gapMin: 31, turns: [{ u: '失败场景三：写文档', a: '已写' }] },
  ]);
  ai.mode = 'fail-reduce';
  out = await digestSession(TOOL, sid2, { final: true });
  check('归并 3 次都是超时半截稿 → failed，旧稿保留', out.status === 'failed' && getS(TOOL, sid2).summary === '' && out.mapped === 3, JSON.stringify(out));
  check('块卡照常落库、不写 digest_mark', roundsMap.get(keyOf(TOOL, sid2)).length === 3 && getS(TOOL, sid2).digestMark === '', JSON.stringify(roundsMap.get(keyOf(TOOL, sid2)).length));
  check('失败时不写笔记文件', !fs.readdirSync(path.join(notesDir, 'qihang-work', '会话')).some((f) => f.endsWith(`-${noteSave.sessionTag(sid2)}.md`)));
  ai.mode = 'bad-structure';
  const m2 = ai.mapCalls;
  out = await digestSession(TOOL, sid2, { final: true });
  check('缺段稿拒收；重试只做归并（块卡复用）', out.status === 'failed' && ai.mapCalls === m2, JSON.stringify(out));
  ai.mode = 'ok';
  out = await digestSession(TOOL, sid2, { final: true });
  check('恢复后成功：0 次 map + 1 次 reduce', out.status === 'done' && ai.mapCalls === m2 && getS(TOOL, sid2).digestMark !== '', JSON.stringify(out));
  // 块失败 → 原文回退 + 不落该块；下次补摘只做这一块
  const sid3 = 'sess_chunkfail_01';
  mkSession(TOOL, sid3, [
    { turns: [{ u: '块失败场景一', a: '已实现' }] },
    { gapMin: 31, turns: [{ u: '块失败场景二', a: '已实现' }] },
    { gapMin: 31, turns: [{ u: '块失败场景三', a: '已实现' }] },
  ]);
  ai.mode = 'fail-map-first';
  out = await digestSession(TOOL, sid3, { final: true });
  const rows3 = roundsMap.get(keyOf(TOOL, sid3));
  check('一块失败：顶层仍生成（归并喂了该块原文），失败块不落库', out.status === 'done' && out.failedChunks === 1 && rows3.length === 2 && rows3[0].roundNo === 2 && rows3[1].roundNo === 3, JSON.stringify([out, rows3.map((r) => r.roundNo)]));
  check('归并提示词标注了原文回退', ai.calls.some((p) => p.includes('本段摘要生成失败，以下为原文摘录')));
  const mark3 = getS(TOOL, sid3).digestMark;
  check('digest_mark 只含真正落库的段 → 与期望值不一致', mark3.split('|')[3].split(',').length === 2, mark3);
  const m3 = ai.mapCalls;
  out = await digestSession(TOOL, sid3, { final: true });
  ai.mode = 'ok';
  out = await digestSession(TOOL, sid3, { final: true });
  check('下次触发自动补那一块（map 1 次 + reduce 1 次）', out.status === 'done' && ai.mapCalls === m3 + 1 && roundsMap.get(keyOf(TOOL, sid3)).length === 3, JSON.stringify(out));

  console.log('\n[5] 防塌缩 / 门槛 / 粘性人工修改保护');
  const sid4 = 'sess_collapse_01';
  const longSummary = `**会话类型**：功能开发\n**做了什么**：${'很长的旧稿。'.repeat(150)}\n**关键决策/结论**：有\n**涉及文件/模块**：a.vue\n**结果与遗留**：无`;
  mkSession(TOOL, sid4, [
    { turns: [{ u: '塌缩场景一', a: '已实现' }] },
    { gapMin: 31, turns: [{ u: '塌缩场景二', a: '已实现' }] },
  ], { summary: longSummary, summaryMsgCount: 0 });
  ai.mode = 'collapse';
  out = await digestSession(TOOL, sid4, { final: true });
  check('新稿不到旧稿 40% → 拒收保留旧稿（failed）', out.status === 'failed' && getS(TOOL, sid4).summary === longSummary, JSON.stringify(out));
  out = await digestSession(TOOL, sid4, { force: true, final: true });
  check('显式重建不做防塌缩', out.status === 'done' && getS(TOOL, sid4).summary.length < 300, JSON.stringify(out));
  ai.mode = 'ok';
  const sid5 = 'sess_gate_0001';
  mkSession(TOOL, sid5, [{ turns: [{ u: '门槛场景', a: 'ok' }] }], { muted: 1 });
  const g0 = ai.calls.length;
  check('muted → noop', (await digestSession(TOOL, sid5, { final: true })).status === 'noop' && ai.calls.length === g0);
  const sid6 = 'sess_gate_0002';
  mkSession(TOOL, sid6, [{ turns: [{ u: '低分场景', a: 'ok' }] }], { valueScore: 1 });
  check('价值分不足 → noop', (await digestSession(TOOL, sid6, { final: true })).status === 'noop' && ai.calls.length === g0);
  const sid7 = 'sess_gate_0003';
  mkSession(TOOL, sid7, [{ turns: [{ u: '今天活跃', a: 'ok' }] }], { sourceUpdatedAt: Date.now() - 10 * MIN });
  check('日界闭合不收今天仍活跃的会话', (await digestSession(TOOL, sid7, { final: true })).status === 'noop' && ai.calls.length === g0);
  out = await digestSession(TOOL, sid7, { final: false, refresh: true });
  check('手动「立即更新摘要」不受日界限制', out.status === 'done' && ai.calls.length === g0 + 1, JSON.stringify(out));
  // 粘性人工修改保护
  const editedPath = path.join(notesDir, 'qihang-work', '会话', fs.readdirSync(path.join(notesDir, 'qihang-work', '会话')).find((f) => f.endsWith(`-${noteSave.sessionTag(sid1)}.md`)));
  raw = fs.readFileSync(editedPath, 'utf-8');
  fs.writeFileSync(editedPath, raw.replace('**做了什么**：', '**做了什么**：（人工补充）'), 'utf-8');
  const g1 = ai.calls.length;
  const s1 = getS(TOOL, sid1);
  s1.messages.push({ seq: 50, role: 'user', content: '人工改过后又追问了一句', ts: s1.messages[1].ts + MIN }, { seq: 51, role: 'assistant', content: '回答', ts: s1.messages[1].ts + MIN + 30_000 });
  s1.messageCount = s1.messages.length;
  out = await digestSession(TOOL, sid1, { final: false, refresh: true });
  check('人工改过的文件：自动摘要整体跳过（库与文件都不动），且是粘性的', out.status === 'human-edited' && ai.calls.length === g1 && roundsMap.get(keyOf(TOOL, sid1)).length === 1 && fs.readFileSync(editedPath, 'utf-8').includes('（人工补充）'), JSON.stringify(out));
  out = await digestSession(TOOL, sid1, { force: true, final: true });
  check('显式「重新生成摘要」才覆盖人工修改', out.status === 'done' && !fs.readFileSync(editedPath, 'utf-8').includes('（人工补充）') && /humanEdited: false/.test(fs.readFileSync(editedPath, 'utf-8')), JSON.stringify(out));
  // 正文无变化不重写（mtime 不变）
  const before1 = fs.statSync(editedPath).mtimeMs;
  fs.utimesSync(editedPath, new Date(before1 - 5000), new Date(before1 - 5000));
  const mtime1 = fs.statSync(editedPath).mtimeMs;
  const r = noteSave.reportSummaryNote({ tool: TOOL, sessionId: sid1, title: s1.title, originalTitle: '测试会话', originalQuestion: '首条用户消息', dialogueTotal: 10, dialogueCovered: 10, userTotal: 3, projectDir: 'D:/projects/demo', sourceUpdatedAt: s1.sourceUpdatedAt }, getS(TOOL, sid1).summary, { rewrite: true, timeline: noteSave.timelineFromDb(TOOL, sid1) });
  check('正文一字未变 → 不写文件（mtime 不变）', r.ok && r.skipped === '正文无变化' && fs.statSync(editedPath).mtimeMs === mtime1, JSON.stringify(r));
  check('目录里没有残留临时文件', !fs.readdirSync(path.join(notesDir, 'qihang-work', '会话')).some((f) => f.endsWith('.tmp')));

  console.log('\n[6] 全量重摘作业');
  for (const k of [...sessions.keys()]) { const v = sessions.get(k); if (k === keyOf(TOOL, sid5) || k === keyOf(TOOL, sid6)) v.candidate = false; }
  // 让一个会话的笔记处于「人工改过」状态：作业只认 frontmatter 标志（hash 失配的存量文件不算），必须跳过它并单列
  const sid4File = path.join(notesDir, 'qihang-work', '会话', fs.readdirSync(path.join(notesDir, 'qihang-work', '会话')).find((f) => f.endsWith(`-${noteSave.sessionTag(sid4)}.md`)));
  fs.writeFileSync(sid4File, fs.readFileSync(sid4File, 'utf-8').replace(/^humanEdited: false$/m, 'humanEdited: true') + '\n\n## 我的备注\n\n人工补充的内容。\n', 'utf-8');
  // 一个从没摘过的会话：作业必须真的摘它
  mkSession(TOOL, 'sess_batch_new1', [
    { turns: [{ u: '批量作业新会话一', a: '已实现', tools: editJson }] },
    { gapMin: 31, turns: [{ u: '批量作业新会话二', a: '已实现' }] },
  ]);
  const progress = [];
  const offSub = digestAllMod.onDigestAllProgress((p) => progress.push(p.done));
  const p = await runDigestAll({ concurrency: 2 });
  offSub();
  check('作业跑完：running=false、done=total（10 个候选）', p.running === false && p.done === p.total && p.total === 10, JSON.stringify(p));
  check('人工修改过的会话单列跳过、不调 AI', p.skippedHuman === 1 && p.humanEditedFiles.length === 1, JSON.stringify(p));
  check('指纹一致的会话零成本跳过，新会话真的重摘（各计数之和 = total）', p.skippedMark === 8 && p.ok === 1 && p.failed === 0 && p.mapped === 2 && p.ok + p.failed + p.skippedMark + p.skippedBusy + p.skippedHuman === p.total, JSON.stringify(p));
  check('回滚包已导出', !!p.backupFile && fs.existsSync(p.backupFile), String(p.backupFile));
  check('进度有推送（至少开始与结束两次，末次 done=total）', progress.length >= 2 && progress[progress.length - 1] === p.done, JSON.stringify(progress));
  check('digestAllStatus 保留最后一次结果', !!digestAllStatus() && digestAllStatus().running === false);
  const mAll2 = ai.calls.length;
  const p2 = await runDigestAll();
  check('再跑一次：全部命中指纹 / 人工跳过（ok=0，续跑零成本）', p2.ok === 0 && p2.skippedMark === 9 && p2.skippedHuman === 1 && ai.calls.length === mAll2, JSON.stringify(p2));
  // 取消：作业一开始就取消，不应再调 AI
  const sid8 = 'sess_cancel_001';
  mkSession(TOOL, sid8, [{ turns: [{ u: '取消场景', a: 'ok' }] }]);
  const p3p = runDigestAll();
  cancelDigestAll();
  const p3 = await p3p;
  check('取消：作业立刻收尾且标记 cancelled', p3.cancelled === true && p3.running === false, JSON.stringify(p3));

  console.log('\n[7] 索引回填：文件时间线的「> 问：」行拆成 questions、人工修改标志');
  const noteImport = require('../dist-electron/electron/radar/note-import.js');
  const entry = noteImport.parseSessionFile(notePath);
  check('parseSessionFile：块数 / 原始问题 / 摘要卡不含问行 / 标签原因=分段', entry && entry.rounds.length === 4
    && entry.rounds[0].questions[0] === '实现售后退款页面，去掉处理按钮' && !entry.rounds[0].text.includes('> 问：')
    && entry.rounds[0].reason === '分段' && entry.rounds[0].closedTs > 0, JSON.stringify(entry && entry.rounds.map((r) => [r.no, r.reason, r.questions])));
  check('机器自写文件：humanEdited=false', entry.humanEdited === false);
  const entryEdited = noteImport.parseSessionFile(sid4File);
  check('人工改过的文件：humanEdited=true（索引回填以文件为准）', entryEdited.humanEdited === true, JSON.stringify(entryEdited && entryEdited.humanEdited));
  const legacy = noteImport.parseSessionFile(editedPath);
  check('存量格式：category 从顶层卡片解析', typeof legacy.category === 'string', JSON.stringify(legacy && legacy.category));

  console.log(`\n${fail ? '✗' : '✓'} 分块摘要测试：${pass} 通过，${fail} 失败`);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); if (warns.length) console.error('日志:', warns.join(' | ').slice(0, 1500)); process.exit(1); });
