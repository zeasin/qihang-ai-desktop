/**
 * 速查检索层评测：走线上同一条链路（resolveQueryIntent → searchCandidates → 真库只读）。
 * searchCandidates 是首页本地结果列表和 AI 汇总取材共用的那份候选集，这里排出的顺序就是页面上看到的顺序。
 * 不调 AI、可反复跑。用法：node eval/run-eval.cjs [dist-electron 目录] [-v]
 *   先 `npm run compile:electron`；目录参数缺省为项目根的 dist-electron（可指向别处的编译产物，
 *   不占用正在运行的开发版）。库固定读本机 ~/.qihang-ai-desktop/radar/radar.db（只读）。
 * 指标：recall@5 / recall@10（前 K 个会话里期望会话的比例）、MRR（首个期望命中的位次倒数）。
 *   候选会话按「命中关键词数」排在前，只靠轮次定稿命中的会话排在它们之后（与页面上两组的先后一致）。
 * 输出：每题明细 + 宏平均。当前分数见 README「测试与评测」；改动检索逻辑前后各跑一次，确认没有退化。
 */
const path = require('node:path');
const os = require('node:os');

const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const dist = path.resolve(args[0] || path.join(__dirname, '..', 'dist-electron'));
const root = path.join(dist, 'electron');
const MOD = path.join(root, 'kb', 'knowledge-search.js');
const dbPath = path.join(os.homedir(), '.qihang-ai-desktop', 'radar', 'radar.db');

// knowledge-search 在加载时拉进整条 electron 服务链（笔记库布局 / 配置 / 数据库 / 记忆存储），
// 这里把依赖换成桩：检索走真实 RadarDb（只读连接），其余给空实现。
const { RadarDb } = require(path.join(root, 'radar', 'radar-db.js'));
const radarDb = new RadarDb(path.dirname(dbPath), { readonly: true });
const corpus = () => [
  "SELECT group_concat(title, '\n') AS t FROM radar_session WHERE muted = 0",
  "SELECT group_concat(summary, '\n') AS t FROM radar_session WHERE muted = 0",
  "SELECT group_concat(summary, '\n') AS t FROM radar_session_round",
].map((sql) => String(radarDb.conn.prepare(sql).get()?.t || '')).join('\n');
const stubs = {
  // 与 services/agent-radar.ts 的同名方法一一对应，全部落到真实 RadarDb
  [path.join(root, 'services', 'agent-radar.js')]: { agentRadar: {
    isEnabled: () => true,
    searchMessagesAny: (kws, opts) => radarDb.searchMessagesAny(kws, opts),
    searchSessionsByText: (kws, n, scope) => radarDb.searchSessionsByText(kws, n, scope),
    searchRounds: (q, n, scope) => radarDb.searchRounds(q, n, scope),
    browseSessions: (scope, opts) => radarDb.browseSessions(scope, opts),
    browseRounds: (scope, n) => radarDb.browseRounds(scope, n),
    projectIndex: () => radarDb.projectIndex(),
    keywordCorpus: corpus,
    projectRounds: () => new Map(),
  } },
  [path.join(root, 'services', 'ai-generate.js')]: { generateWithPi: async () => { throw new Error('评测不应调 AI'); } },
  [path.join(root, 'services', 'logger.js')]: { info() {}, warn() {}, error() {}, debug() {} },
  [path.join(root, 'services', 'app-config.js')]: { getConfig: () => '', getNotesDir: () => '', saveConfig() {} },
  [path.join(root, 'services', 'database.js')]: { q: () => [], qOne: () => null, run: () => {}, project: { list: () => [], getDefault: () => null } },
  [path.join(root, 'radar', 'note-layout.js')]: {
    WORK_ROOT: 'qihang-work', SESSIONS_DIR: 'qihang-work/会话', PROJECTS_DIR: 'qihang-work/项目',
    getDefaultNoteRoot: () => null, getNoteLibrary: () => null,
  },
  [path.join(root, 'radar', 'radar-note-save.js')]: { sanitizeName: (s) => String(s || ''), findSummaryNote: () => null },
};
for (const [p, exports] of Object.entries(stubs)) {
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}

const { resolveQueryIntent, scopeOf, searchCandidates } = require(MOD);
const suite = require(path.join(__dirname, 'radar-retrieval.json'));
// 语料冻结：评测集标注了 createdBefore，之后创建的会话 / 消息不参与（见评测集里的说明）
const until = suite.createdBefore ? Date.parse(suite.createdBefore) : NaN;
if (!Number.isFinite(until)) throw new Error('评测集缺少合法的 createdBefore（语料冻结时刻，如 2026-12-18T15:00:00+08:00）');

const verbose = process.argv.includes('-v');
let sumR5 = 0, sumR10 = 0, sumMRR = 0, full = 0;
const n = suite.cases.length;

console.log(`评测集 ${n} 题（build: ${dist}；库: ${dbPath}）`);
console.log(`语料冻结到 ${new Date(until).toLocaleString('zh-CN', { hour12: false })}，之后的会话 / 消息不参与\n`);
for (const c of suite.cases) {
  // 与线上一致：先解析意图（这批题都不带项目 / 时间，解析结果就是关键词），再按范围取候选集
  const intent = resolveQueryIntent(c.question);
  const { sessions, rounds } = searchCandidates(intent.keywords, { ...scopeOf(intent), until });
  const ranked = sessions.map((s) => ({ tool: s.tool, sessionId: s.sessionId, hits: s.score, via: s.textHits ? '摘要' : '消息' }));
  const seen = new Set(ranked.map((s) => `${s.tool}|${s.sessionId}`));
  for (const r of rounds) {
    const key = `${r.tool}|${r.sessionId}`;
    if (!seen.has(key)) { seen.add(key); ranked.push({ tool: r.tool, sessionId: r.sessionId, hits: r.hits, via: '定稿' }); }
  }
  let r5 = 0, r10 = 0, firstRank = 0;
  const missed = [];
  for (const [tool, sid] of c.expect) {
    const idx = ranked.findIndex((s) => s.tool === tool && s.sessionId === sid);
    if (idx < 0) { missed.push(`${tool}/${sid.slice(0, 10)}`); continue; }
    if (idx < 5) r5++;
    if (idx < 10) r10++;
    if (!firstRank || idx + 1 < firstRank) firstRank = idx + 1;
  }
  sumR5 += r5 / c.expect.length;
  sumR10 += r10 / c.expect.length;
  sumMRR += firstRank ? 1 / firstRank : 0;
  if (firstRank && r5 === c.expect.length) full++;
  console.log(`${c.id} 关键词[${intent.keywords.join(',')}] 候选会话${sessions.length}个 定稿${rounds.length}轮 @5=${r5}/${c.expect.length} @10=${r10}/${c.expect.length} MRR=${firstRank ? (1 / firstRank).toFixed(2) : '0'} ${missed.length ? `未中: ${missed.join(',')}` : '全中'}`);
  if (verbose) {
    for (let i = 0; i < Math.min(10, ranked.length); i++) {
      console.log(`   #${i + 1} [${ranked[i].via}] ${ranked[i].tool}/${ranked[i].sessionId.slice(0, 14)} (命中${ranked[i].hits}词)`);
    }
  }
}
console.log(`\n结果: recall@5=${(sumR5 / n * 100).toFixed(1)}% recall@10=${(sumR10 / n * 100).toFixed(1)}% MRR=${(sumMRR / n).toFixed(3)} 全中题=${full}/${n}`);
