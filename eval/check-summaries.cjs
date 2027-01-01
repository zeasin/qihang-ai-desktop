/**
 * 摘要质量规则检查：不调 AI、可反复跑。用法：node eval/check-summaries.cjs [-v]
 * 检查项：
 *  1. 结构完整度——四段卡片格式（做了什么/关键决策/涉及文件/结果与遗留）
 *  2. 忠实度——摘要里引用的文件名在该会话消息正文中是否出现（防 AI 编造）
 *  3. 空泛摘要——四段全是「无/未提及」（调 AI 白调，值得排查门槛或素材）
 *  4. 覆盖统计——高价值会话的摘要覆盖率与补摘进度
 * 摘要层评测（与人工/标准摘要对比）不在此脚本，等补摘完成后另行构建。
 */
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const dbPath = path.join(os.homedir(), '.qihang-ai-desktop', 'radar', 'radar.db');
const db = new DatabaseSync(dbPath, { readOnly: true });

const SECTIONS = ['做了什么', '关键决策', '涉及文件', '结果与遗留'];
// 段标记用子串匹配：模型实际输出「**关键决策/结论**」等变体，严格匹配 `**关键决策**` 会全量误报
const hasSection = (sum, k) => sum.includes(k);
const FILE_TOKEN_RE = /[A-Za-z0-9_.\-/\\]+\.(?:tsx?|jsx?|vue|json|md|sql|py|css|scss|html|yaml|yml|sh|cjs|mjs)/g;
const EMPTY_WORDS = /^(?:无|未提及|暂无|没有|（无）|\(无\))[\s。.]*$/;

const verbose = process.argv.includes('-v');
const sessions = db.prepare(`
  SELECT tool, session_id, substr(title, 1, 40) AS title, summary, message_count,
         (SELECT count(*) FROM radar_message m WHERE m.tool = radar_session.tool AND m.session_id = radar_session.session_id) AS msgs
  FROM radar_session WHERE value_score >= 3 AND frozen = 0 AND summary <> ''
  ORDER BY summary_at DESC
`).all();

let fmtOk = 0;
const suspicious = [];
const empties = [];
let withFiles = 0;

for (const s of sessions) {
  const sum = String(s.summary || '');
  const missing = SECTIONS.filter((k) => !hasSection(sum, k));
  if (!missing.length) fmtOk++;
  else { suspicious.push({ s, why: `缺段: ${missing.join('/')}` }); continue; }

  // 空泛：四个段的值全是「无/未提及」
  const vals = sum.split(/\*\*[^*]+\*\*/g).map((x) => x.replace(/^[：:\s]+/m, '').trim()).filter(Boolean);
  if (vals.length && vals.every((v) => EMPTY_WORDS.test(v))) { empties.push(s); continue; }

  // 忠实度：摘要中文件名 basename 在会话消息正文 / 工具调用参数中核对
  //（分块摘要的「涉及文件」主要来自动作签名行——即 tools_json 里的 Edit/Bash 目标，只查正文会大量误报）
  const tokens = [...new Set((sum.match(FILE_TOKEN_RE) || []).map((t) => {
    const base = t.split(/[\\/]/).pop();
    return base && base.length >= 4 ? base : null;
  }).filter(Boolean))];
  if (!tokens.length) continue;
  withFiles++;
  let content = '';
  try {
    const rows = db.prepare('SELECT content, tools_json FROM radar_message WHERE tool = ? AND session_id = ?').all(s.tool, s.session_id);
    content = rows.map((r) => `${r.content}\n${r.tools_json || ''}`).join('\n');
  } catch { /* 单会话失败跳过核对 */ }
  const fabricated = tokens.filter((t) => !content.includes(t));
  if (fabricated.length) suspicious.push({ s, why: `文件未在消息中出现: ${fabricated.join(', ')}` });
}

const total = db.prepare("SELECT count(*) c FROM radar_session WHERE value_score >= 3 AND frozen = 0").get().c;
const stale = db.prepare("SELECT count(*) c FROM radar_session WHERE value_score >= 3 AND frozen = 0 AND summary <> '' AND message_count - summary_msg_count >= 4").get().c;
console.log(`覆盖率: ${sessions.length}/${total} 高价值会话已摘（待摘 ${total - sessions.length}，其中过期需重摘 ${stale}）`);
console.log(`结构完整: ${fmtOk}/${sessions.length}（${(fmtOk / sessions.length * 100).toFixed(0)}%）`);
console.log(`含文件引用: ${withFiles} 条 | 编造嫌疑: ${suspicious.length} 条 | 空泛摘要: ${empties.length} 条\n`);
for (const x of suspicious) console.log(`  可疑 ${x.s.tool}/${String(x.s.session_id).slice(0, 12)} 「${x.s.title}」— ${x.why}`);
for (const e of empties) console.log(`  空泛 ${e.tool}/${String(e.session_id).slice(0, 12)} 「${e.title}」— 四段全无，AI 调用白调`);
if (verbose) {
  console.log('\n最近 5 条摘要样例:');
  for (const s of sessions.slice(0, 5)) console.log(`\n=== ${s.tool}/${String(s.session_id).slice(0, 12)} 「${s.title}」===\n${s.summary}`);
}

// ===== 5. 分块摘要（2027-01-01）：分段覆盖率 + 段内请求回声 =====
// 只看已经按分块流水线重摘过的会话（轮次带「版本:指纹」）。
//  覆盖率：每个用户轮次都落在有摘要的块里；存档会话的尾巴必须闭合（max(to_msg) = 消息数）
//  请求回声：块内用户原始问题里的文件名 / 标识符，在该块摘要里应出现（用户点名改的东西摘要不该漏）
const ID_TOKEN_RE = /[A-Za-z_][A-Za-z0-9_\-]{3,}/g;
const chunkSessions = db.prepare(`
  SELECT DISTINCT s.tool, s.session_id, substr(s.title, 1, 40) AS title, s.frozen, s.summary,
         (SELECT count(*) FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id) AS actual_count
  FROM radar_session s JOIN radar_session_round r ON r.tool = s.tool AND r.session_id = s.session_id
  WHERE r.fingerprint LIKE '%:%'
`).all();
let segSessions = 0, segRounds = 0, segWithQuestions = 0, echoTotal = 0, echoHit = 0, tailOpenFrozen = 0, emptyRound = 0;
let multiRoundSessions = 0, alignedTop = 0, problemCards = 0;
const echoMiss = [];
const unaligned = [];
for (const s of chunkSessions) {
  const rounds = db.prepare(`SELECT round_no, summary, from_msg, to_msg, questions, fingerprint FROM radar_session_round
    WHERE tool = ? AND session_id = ? ORDER BY round_no`).all(s.tool, s.session_id);
  segSessions++; segRounds += rounds.length;
  const isProblemV1 = rounds.some((r) => String(r.fingerprint || '').startsWith('problem-v1:'));
  for (const r of rounds) {
    if (!String(r.summary || '').trim()) { emptyRound++; continue; }
    if (/^\*\*问题\*\*[：:]/m.test(String(r.summary))) problemCards++;
    let qs = [];
    try { qs = JSON.parse(r.questions || '[]'); } catch { qs = []; }
    if (qs.length) segWithQuestions++;
    const ids = [...new Set(qs.flatMap((q) => String(q).match(ID_TOKEN_RE) || []))]
      .filter((t) => !/^(?:true|false|null|undefined|this|that|with|from|http|https|www|com|org)$/.test(t.toLowerCase()));
    for (const id of ids) {
      echoTotal++;
      if (String(r.summary).includes(id)) echoHit++;
      else if (echoMiss.length < 12) echoMiss.push(`${s.tool}/${String(s.session_id).slice(0, 8)} R${r.round_no}: ${id}`);
    }
  }
  // 问题对齐（仅问题分组流水线 problem-v1 的会话）：多段会话的顶层卡片「做了什么」应按问题逐条编号（跨行取值，至少 2 条）
  if (isProblemV1 && rounds.length >= 2) {
    multiRoundSessions++;
    const sum = String(s.summary || '');
    const dm = sum.match(/^\*\*做了什么\*\*[：:]?[ \t]*(.*)$/m);
    let block = '';
    if (dm) {
      const rest = sum.slice(sum.indexOf(dm[0]) + dm[0].length);
      const stop = rest.search(/\n\*\*[^*\n]+\*\*[：:]/);
      block = dm[1] + '\n' + (stop >= 0 ? rest.slice(0, stop) : rest);
    }
    const items = (block.match(/[①-⑳]/g) || []).length + (block.match(/(?:^|[；;，,\s、])\d{1,2}\s*[.、)）]/g) || []).length;
    if (items >= 2) alignedTop++;
    else if (unaligned.length < 12) unaligned.push(`${s.tool}/${String(s.session_id).slice(0, 8)} ${rounds.length} 段 / 顶层编号 ${items} 条`);
  }
  const maxTo = Math.max(...rounds.map((r) => Number(r.to_msg) || 0));
  // 尾巴是否闭合对照「实际消息数」——session 行的 message_count 有漂移（大于实际存量），按它会误报
  if (s.frozen && maxTo < Number(s.actual_count || 0)) tailOpenFrozen++;
}
console.log(`\n分块摘要: ${segSessions} 个会话 / ${segRounds} 段（带原始问题 ${segWithQuestions} 段，空块 ${emptyRound}，问题卡片 ${problemCards} 段）`);
console.log(`存档会话尾巴未闭合: ${tailOpenFrozen} 个`);
console.log(`问题对齐: ${multiRoundSessions ? `${alignedTop}/${multiRoundSessions}` : '0/0'} 个多段会话的顶层卡片逐问题编号`);
console.log(`段内请求回声: ${echoTotal ? (echoHit / echoTotal * 100).toFixed(0) : 100}%（${echoHit}/${echoTotal} 个用户点名的标识符出现在该段摘要里）`);
for (const m of echoMiss) console.log(`  未回声 ${m}`);
for (const u of unaligned) console.log(`  未对齐 ${u}`);
