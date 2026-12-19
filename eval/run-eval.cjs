/**
 * 速查 / 问雷达 检索层评测：走真实链路（extractKeywords → searchHits → 真库只读），
 * 不调 AI、可反复跑。用法：node eval/run-eval.cjs [dist-electron 目录] [-v]
 *   先 `npm run compile:electron`；目录参数缺省为项目根的 dist-electron（可指向别处的编译产物，
 *   不占用正在运行的开发版）。库固定读本机 ~/.qihang-ai-desktop/radar/radar.db（只读）。
 * 指标：recall@5 / recall@10（去重会话前 K 含期望比例）、MRR（首个期望命中位次倒数）。
 * 输出：每题明细 + 宏平均。2026-12-19（意图解析 + 范围检索上线）为 recall@5=84.7% / MRR=0.837，
 * 上一版（v0.25.0：拆关键词后逐个整串匹配消息，不分项目和时间）为 79.2% / 0.792；这是后续检索优化的对照基线。
 */
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');

const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const dist = path.resolve(args[0] || path.join(__dirname, '..', 'dist-electron'));
const root = path.join(dist, 'electron');
const MOD = path.join(root, 'radar', 'radar-ask.js');
const req = Module.createRequire(MOD);
const dbPath = path.join(os.homedir(), '.qihang-ai-desktop', 'radar', 'radar.db');

// radar-ask 会在加载时拉进整条 electron 服务链（笔记库布局 / 配置 / 数据库 / 记忆存储），
// 这里把依赖换成桩：检索走真实 RadarDb（只读连接），其余给空实现。
const { RadarDb } = require(path.join(root, 'radar', 'radar-db.js'));
const radarDb = new RadarDb(path.dirname(dbPath), { readonly: true });
const stubs = {
  [path.join(root, 'services', 'agent-radar.js')]: { agentRadar: {
    isEnabled: () => true,
    searchMessages: (kw, n, o, scope) => radarDb.searchMessages(kw, n, o, scope),
    searchMessagesAny: (kws, opts) => radarDb.searchMessagesAny(kws, opts),
    searchSessionsByText: (kws, n, scope) => radarDb.searchSessionsByText(kws, n, scope),
    searchRounds: (q, n, scope) => radarDb.searchRounds(q, n, scope),
    projectRounds: () => new Map(),
  } },
  [path.join(root, 'services', 'ai-tools.js')]: { generateWithPi: async () => { throw new Error('评测不应调 AI'); } },
  [path.join(root, 'services', 'logger.js')]: { info() {}, warn() {}, error() {}, debug() {} },
  [path.join(root, 'services', 'app-config.js')]: { getConfig: () => '', getNotesDir: () => '', saveConfig: () => {} },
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

const { extractKeywords, searchHits } = require(MOD);
const suite = require(path.join(__dirname, 'radar-retrieval.json'));

const verbose = process.argv.includes('-v');
let sumR5 = 0, sumR10 = 0, sumMRR = 0, full = 0;
const n = suite.cases.length;

console.log(`评测集 ${n} 题（build: ${dist}；库: ${dbPath}）\n`);
for (const c of suite.cases) {
  const kws = extractKeywords(c.question);
  const hits = searchHits(kws);
  // 模拟 askRadar 真实 refs 顺序：摘要注入（标题/摘要命中）排前，消息级命中垫后（同会话去重）
  let sumHits = [];
  try { sumHits = radarDb.searchSessionsByText(kws, 5); } catch { /* 忽略 */ }
  const seen = new Map();
  for (const s of sumHits) seen.set(`${s.tool}|${s.sessionId}`, { tool: s.tool, sessionId: s.sessionId, hits: s._hits, via: '摘要' });
  for (const h of hits) {
    const key = `${h.tool}|${h.sessionId}`;
    if (seen.has(key)) continue;
    seen.set(key, { tool: h.tool, sessionId: h.sessionId, hits: h._hits, via: '消息' });
  }
  const ranked = [...seen.values()];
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
  console.log(`${c.id} 关键词[${kws.join(',')}] 去重会话${ranked.length}个 @5=${r5}/${c.expect.length} @10=${r10}/${c.expect.length} MRR=${firstRank ? (1 / firstRank).toFixed(2) : '0'} ${missed.length ? `未中: ${missed.join(',')}` : '全中'}`);
  if (verbose) {
    for (let i = 0; i < Math.min(10, ranked.length); i++) {
      console.log(`   #${i + 1} [${ranked[i].via}] ${ranked[i].tool}/${ranked[i].sessionId.slice(0, 14)} (命中${ranked[i].hits}词)`);
    }
  }
}
console.log(`\n结果: recall@5=${(sumR5 / n * 100).toFixed(1)}% recall@10=${(sumR10 / n * 100).toFixed(1)}% MRR=${(sumMRR / n).toFixed(3)} 全中题=${full}/${n}`);
