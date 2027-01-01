/**
 * 会话摘要读取层「目录条目缓存」回归测试（note-summaries.ts）。
 * 覆盖：外部工具摘要 + 自有对话摘要同目录分派 / 按工具+会话去重取最新 / 快路径不碰磁盘 /
 *       没变的文件不重读、变了的文件重读 / 新增与删除 / invalidateSummaryNotes 立即生效 /
 *       快路径窗口过后靠 stat 校验发现外部修改 / findSummaryNote 走索引 / 笔记库切换后重建。
 * 依赖的 database / note-layout / agent-radar / notes-git-sync / logger 用内存桩替换，
 * 笔记库用临时目录，不碰真实笔记库与数据库。
 * 运行：npm run compile:electron && npm run test:notecache
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

let notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-notes-cache-'));
const firstDir = notesDir;
const dbStub = { qOne: () => undefined };
const agentRadarStub = { agentRadar: { findSessionByTag: () => null } };
const notesGitSyncStub = { schedule() {} };
const noteLayoutStub = {
  SESSIONS_DIR: 'qihang-work/会话',
  CHAT_DIGEST_DIR: 'qihang-work/AI对话',
  MENG_TIDE_TOOL: 'qihang',
  getDefaultNoteRoot: () => notesDir,
  resolveNoteDir: (rel) => (notesDir ? path.join(notesDir, rel) : null),
  isManagedAgent: (a) => ['claude', 'dsh', 'opencode'].includes(String(a || '').toLowerCase()),
};
const logger = { info() {}, warn() {}, error() {}, debug() {} };

const origLoad = Module._load;
Module._load = function (request) {
  const tail = String(request).replace(/\\/g, '/');
  if (tail === './database' || tail.endsWith('/services/database')) return dbStub;
  if (tail === './note-layout' || tail.endsWith('/radar/note-layout')) return noteLayoutStub;
  if (tail.endsWith('/services/agent-radar')) return agentRadarStub;
  if (tail.endsWith('/services/notes-git-sync')) return notesGitSyncStub;
  if (tail === './logger' || tail.endsWith('/services/logger')) return { __esModule: true, default: logger };
  return origLoad.apply(this, arguments);
};

// 统计读取层对 会话/ 目录下文件的 readFileSync 次数（缓存是否生效的直接证据）
const sessDir = () => (notesDir ? path.join(notesDir, 'qihang-work', '会话') : '');
let reads = 0;
const realReadFileSync = fs.readFileSync;
fs.readFileSync = function (p, ...rest) {
  const dir = sessDir();
  if (dir && typeof p === 'string' && p.startsWith(dir)) reads++;
  return realReadFileSync.call(fs, p, ...rest);
};
// 时间偏移：快路径窗口（5s）内不走 stat 校验，测试里拨快时钟越过窗口
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;

const notes = require('../dist-electron/electron/radar/note-summaries.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '\n      实际: ' + extra : '')); }
}

function extNote(id, tool, title, updated, summary) {
  return [
    '---', 'app: qihang-work', 'type: session', `id: ${id}`, `tool: ${tool}`, 'project: D:\\demo',
    `title: ${title}`, `created: 2026-12-30 09:00`, `updated: ${updated}`, `chatTime: 2026-12-30 09:00`,
    '---', '', `# ${title}`, '', `> 智能体雷达自动归档 · 工具：${tool} · 项目：D:\\demo`, '',
    '**会话类型**：功能开发', `**做了什么**：${summary}`, '', '## 轮次时间线', '', '（暂无历史轮次）', '',
  ].join('\n');
}
function chatNote(id, title, updated, summary) {
  return [
    '---', 'app: qihang-work', 'type: "chat-session"', `id: "${id}"`, `title: "${title}"`,
    `created: "2026-12-30 09:00"`, `updated: "${updated}"`, 'chat_time: "2026-12-30 09:00"', 'project_dir: "D:\\demo"',
    '---', '', `# ${title}`, '', `> 来源：工作台 AI 对话 · 会话 ${id.slice(-8)}`, '', '## 摘要', '', summary, '',
  ].join('\n');
}
const write = (name, content) => fs.writeFileSync(path.join(sessDir(), name), content, 'utf-8');
// 让 mtime 明确不同于上一次：写到未来 1 秒，避免同一 tick 内改动被当成没变
const bump = (name) => fs.utimesSync(path.join(sessDir(), name), new Date(realNow() + 1000), new Date(realNow() + 1000));
const titles = () => notes.loadSummaryNotes().map((r) => `${r.tool}/${r.sessionId}`).sort();

try {
  fs.mkdirSync(sessDir(), { recursive: true });
  write('2026-12-30-claude-code-aaa-aaaaaaa1.md', extNote('aaaaaaa1', 'claude-code', 'A', '2026-12-30 09:05', 'A 的摘要 v1'));
  write('2026-12-30-claude-code-bbb-bbbbbbb2.md', extNote('bbbbbbb2', 'claude-code', 'B', '2026-12-30 10:00', 'B 的摘要 v1'));
  // 同一工具+会话的两份正本（新旧文件并存）：取 updated 最新的一份
  write('2026-12-30-zcode-old-ccccccc3.md', extNote('ccccccc3', 'zcode', 'C', '2026-12-30 08:00', 'C 的旧摘要'));
  write('2026-12-30-zcode-new-ccccccc3.md', extNote('ccccccc3', 'zcode', 'C', '2026-12-30 11:00', 'C 的新摘要'));
  write('2026-12-30-qihang-chat_1000.md', chatNote('chat_1000', '自有对话', '2026-12-30 12:00', '**主题**：自有对话摘要'));
  write('README.md', '# 不是摘要，没有 frontmatter\n');
  write('assets.txt', 'ignored');

  console.log('\n[1] 首次加载：全部 .md 各读一次，分派 + 去重');
  reads = 0;
  let rows = notes.loadSummaryNotes();
  check('外部工具摘要与自有对话摘要都进结果', rows.length === 4, `${rows.length} 行: ${JSON.stringify(titles())}`);
  check('同一工具+会话的多份正本取 updated 最新', notes.findSummaryNote('zcode', 'ccccccc3')?.summary.includes('C 的新摘要'));
  check('没有 frontmatter 的 md / 非 md 文件不进结果', !titles().some((t) => /README|assets/.test(t)));
  check('首载读完 6 个 .md（5 份摘要 + 1 个无 frontmatter）', reads === 6, reads);
  check('loadChatSummaryNotes 只返回自有对话', notes.loadChatSummaryNotes().every((r) => r.tool === 'qihang') && notes.loadChatSummaryNotes().length === 1);

  console.log('\n[2] 快路径：窗口内再次加载不碰磁盘');
  reads = 0;
  notes.loadSummaryNotes(); notes.findSummaryNote('claude-code', 'aaaaaaa1'); notes.summariesFromNotes({ page: 1, pageSize: 10 }); notes.summaryDateCountsFromNotes({});
  check('连续 4 次读取 0 次文件读取', reads === 0, reads);
  check('findSummaryNote 命中走索引', notes.findSummaryNote('claude-code', 'bbbbbbb2')?.title === 'B');
  check('findSummaryNote 未命中返回 null', notes.findSummaryNote('claude-code', 'nope') === null);
  const sorted = notes.summariesFromNotes({ page: 1, pageSize: 10 }).rows;
  check('调用方对返回数组排序不影响缓存（返回的是副本）', Array.isArray(sorted) && notes.loadSummaryNotes().length === 4);

  console.log('\n[3] 修改一个文件：只重读它，别的复用');
  write('2026-12-30-claude-code-bbb-bbbbbbb2.md', extNote('bbbbbbb2', 'claude-code', 'B', '2026-12-30 13:00', 'B 的摘要 v2'));
  bump('2026-12-30-claude-code-bbb-bbbbbbb2.md');
  notes.invalidateSummaryNotes();
  reads = 0;
  rows = notes.loadSummaryNotes();
  check('改动后的内容被读到', notes.findSummaryNote('claude-code', 'bbbbbbb2')?.summary.includes('B 的摘要 v2'));
  check('只重读了 1 个文件', reads === 1, reads);

  console.log('\n[4] 新增 / 删除文件');
  write('2026-12-30-dsh-ddddddd4.md', extNote('ddddddd4', 'dsh', 'D', '2026-12-30 14:00', 'D 的摘要'));
  notes.invalidateSummaryNotes();
  reads = 0;
  rows = notes.loadSummaryNotes();
  check('新增文件进结果', rows.length === 5 && !!notes.findSummaryNote('dsh', 'ddddddd4'), JSON.stringify(titles()));
  check('只读了新增的 1 个文件', reads === 1, reads);
  fs.unlinkSync(path.join(sessDir(), '2026-12-30-claude-code-aaa-aaaaaaa1.md'));
  notes.invalidateSummaryNotes();
  reads = 0;
  rows = notes.loadSummaryNotes();
  check('删除的文件从结果消失、索引同步', rows.length === 4 && notes.findSummaryNote('claude-code', 'aaaaaaa1') === null, JSON.stringify(titles()));
  check('删除不触发读取', reads === 0, reads);

  console.log('\n[5] 没有失效信号（watcher 挂掉 / 旧目录无监听）：窗口过后靠 stat 校验发现外部修改');
  write('2026-12-30-dsh-ddddddd4.md', extNote('ddddddd4', 'dsh', 'D', '2026-12-30 15:00', 'D 的摘要 v2'));
  bump('2026-12-30-dsh-ddddddd4.md');
  reads = 0;
  notes.loadSummaryNotes();
  check('窗口内仍是旧内容（预期内的 5s 延迟）', !notes.findSummaryNote('dsh', 'ddddddd4')?.summary.includes('v2') && reads === 0);
  clockOffset = 6000;
  reads = 0;
  notes.loadSummaryNotes();
  check('越过窗口后 stat 校验发现改动并只重读 1 个文件', notes.findSummaryNote('dsh', 'ddddddd4')?.summary.includes('v2') && reads === 1, `reads=${reads}`);
  clockOffset = 0;

  console.log('\n[6] 切换笔记库：目录集合变了立即重建，不受快路径限制');
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-notes-cache-b-'));
  fs.mkdirSync(path.join(dirB, 'qihang-work', '会话'), { recursive: true });
  fs.writeFileSync(path.join(dirB, 'qihang-work', '会话', '2026-12-31-codex-eeeeeee5.md'), extNote('eeeeeee5', 'codex', 'E', '2026-12-31 09:00', 'E 的摘要'), 'utf-8');
  notesDir = dirB;
  reads = 0;
  rows = notes.loadSummaryNotes();
  check('新笔记库的数据', rows.length === 1 && rows[0].sessionId === 'eeeeeee5', JSON.stringify(titles()));
  check('旧库的条目不再出现', notes.findSummaryNote('claude-code', 'bbbbbbb2') === null);
  notesDir = null;
  check('没有笔记库时返回空', notes.loadSummaryNotes().length === 0 && notes.findSummaryNote('x', 'y') === null);
  fs.rmSync(dirB, { recursive: true, force: true });
} finally {
  Date.now = realNow;
  fs.readFileSync = realReadFileSync;
  fs.rmSync(firstDir, { recursive: true, force: true });
}

console.log(`\n${fail ? '✗' : '✓'} note-summaries 缓存：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
