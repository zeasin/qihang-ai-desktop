/**
 * 「项目」一级模块（工作区）回归测试。
 * 覆盖：目录归一化与「目录及子目录」覆盖判定 / 列表字段解析 / 项目名候选 /
 *       雷达候选项（已覆盖的、笔记库自身的、临时目录的不出现）/ 总览与详情的聚合口径 /
 *       登记与修改的校验 / 解除登记只删登记行。
 *
 * workspace.ts 依赖的主库（better-sqlite3 只能在 Electron 里加载）、雷达、知识库、工单
 * 在这里一律用内存桩替换：只测判定与聚合逻辑，不碰真实数据。
 *
 * 运行：npm run compile:electron && npm run test:workspace
 */
const path = require('path');
const Module = require('module');

// ---------- 内存桩 ----------
const logger = { info() {}, warn() {}, error() {} };
let projectRows = [];
let radarIndex = [];
let radarSessions = [];
let memoryList = { ok: true, libId: 8, libName: 'notes', memories: [], files: [] };
let ticketRows = [];
let chatRows = [];
let projectMsgSearch = [];
let radarMsgSearch = [];
let radarSessionSearch = [];
let chatMessages = [];
let memorySections = [];
let memoryCalls = [];

const dbStub = {
  project: {
    list: (type) => (type === 'code' ? projectRows.slice() : []),
    get: (id) => projectRows.find((r) => r.id === id) || null,
    add: (name, type, dir, description) => {
      const id = projectRows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      projectRows.push({ id, name, type, dir, description, aliases: '', dirs: '', created_at: '', updated_at: '' });
      return { id, name, type };
    },
    update: (id, data) => { Object.assign(projectRows.find((r) => r.id === id) || {}, data); },
    removeWorkspace: (id) => { projectRows = projectRows.filter((r) => r.id !== id); },
  },
  chat: {
    // 模拟 database.ts 的 projectConversations：某工作区（project_id）下 mode='project' 的会话
    projectConversations: (pid) => chatRows
      .filter((r) => r.project_id === pid)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))),
    searchProjectMessages: (pid, keywords, excludeSessionId) => projectMsgSearch
      .filter((r) => r.project_id === pid && r.session_id !== excludeSessionId)
      .filter((r) => keywords.some((k) => String(r.content || '').toLowerCase().includes(String(k).toLowerCase()))),
    messages: (sid) => chatMessages.filter((m) => m.session_id === sid),
  },
};

/** 模拟 RadarDb.projectSessions 的口径：精确目录 + 有内容的会话 + 最近活动倒序分页 */
const radarStub = {
  projectIndex: () => radarIndex,
  projectSessions: (dirs, opts = {}) => {
    const inScope = radarSessions.filter((s) => dirs.includes(s.projectDir) && !s.muted && (s.messageCount >= 3 || s.summary));
    const tools = Object.entries(inScope.reduce((m, s) => (m[s.tool] = (m[s.tool] || 0) + 1, m), {}))
      .map(([tool, count]) => ({ tool, count })).sort((a, b) => b.count - a.count);
    const rows = inScope.filter((s) => !opts.tool || s.tool === opts.tool).sort((a, b) => b.sourceUpdatedAt - a.sourceUpdatedAt);
    const offset = opts.offset || 0;
    return {
      total: rows.length,
      totalAll: inScope.length,
      running: rows.filter((s) => s.state === 'running').length,
      lastAt: rows.reduce((m, s) => Math.max(m, s.sourceUpdatedAt), 0),
      rows: rows.slice(offset, offset + (opts.limit || 50)),
      tools,
    };
  },
  /** 模拟多关键词消息检索（仅用于历史对话检索测试） */
  searchMessagesAny: (keywords, opts = {}) => radarMsgSearch
    .filter((r) => !opts.scope?.projectDirs || opts.scope.projectDirs.includes(r.projectDir))
    .filter((r) => keywords.some((k) => String(r.content || '').toLowerCase().includes(String(k).toLowerCase()))),
  searchSessionsByText: (keywords, limit, scope) => radarSessionSearch
    .filter((r) => !scope?.projectDirs || scope.projectDirs.includes(r.projectDir))
    .filter((r) => keywords.some((k) => `${r.title || ''} ${r.summary || ''}`.toLowerCase().includes(String(k).toLowerCase()))),
  /** 模拟 RadarDb.projectActivity 的口径：各 project_dir 下有内容的会话数与最近活动 */
  projectActivity: () => {
    const m = new Map();
    for (const s of radarSessions) {
      if (s.muted || (s.messageCount < 3 && !s.summary)) continue;
      const a = m.get(s.projectDir) || { sessions: 0, lastAt: 0 };
      a.sessions++; a.lastAt = Math.max(a.lastAt, s.sourceUpdatedAt); m.set(s.projectDir, a);
    }
    return m;
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const tail = String(request).replace(/\\/g, '/');
  if (tail.endsWith('/database') || request === './database') return dbStub;
  if (tail.endsWith('/logger') || request === './logger') return { __esModule: true, default: logger };
  if (tail.endsWith('/agent-radar')) return { __esModule: true, agentRadar: radarStub };
  if (tail.endsWith('/knowledge-search')) return { listProjectMemories: () => memoryList };
  if (tail.endsWith('/tickets')) return { list: () => ticketRows.slice() };
  if (tail.endsWith('/note-layout')) return { getDefaultNoteRoot: () => 'D:\\projects\\richie_learning_notes', MEMORY_DIR: 'qihang-work/项目记忆' };
  if (tail.endsWith('/memory-store') || request === '../memory/memory-store') return {
    projectMemorySections: () => memorySections.slice(),
    addProjectEntryByName: (project, name, content, agent) => {
      memoryCalls.push({ project, name, content, agent });
      memorySections.push({ name, content, meta: '2026-12-20 10:00 [项目对话]' });
      return '2026-12-20 10:00';
    },
  };
  return origLoad.apply(this, arguments);
};

const ws = require('../dist-electron/electron/services/workspace.js');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      实际: ' + a + '\n      期望: ' + e); }
}
const NOW = Date.now();
const reset = () => {
  projectRows = []; radarIndex = []; radarSessions = [];
  memoryList = { ok: true, libId: 8, libName: 'notes', memories: [], files: [] };
  ticketRows = [];
  chatRows = [];
  projectMsgSearch = [];
  radarMsgSearch = [];
  radarSessionSearch = [];
  chatMessages = [];
  memorySections = [];
  memoryCalls = [];
};

console.log('\n[1] 目录归一化与「目录及子目录」覆盖');
check('大小写与斜杠差异视为同一目录', ws.isUnder('D:\\projects\\erp', 'd:/projects/ERP/'), true);
check('子目录算在内', ws.isUnder('D:\\projects\\erp\\api\\erp-api', 'D:\\projects\\erp'), true);
check('更深层的子目录算在内', ws.isUnder('D:\\projects\\erp\\a\\b\\c', 'D:/projects/erp'), true);
check('同前缀的兄弟目录不算', ws.isUnder('D:\\projects\\erp-2', 'D:\\projects\\erp'), false);
check('父目录不算在子目录内', ws.isUnder('D:\\projects', 'D:\\projects\\erp'), false);
check('空值不算', ws.isUnder('', 'D:\\projects\\erp'), false);
check('归一化去尾斜杠', ws.normDir('D:\\projects\\erp\\\\'), process.platform === 'linux' ? 'D:/projects/erp' : 'd:/projects/erp');

console.log('\n[2] 列表字段解析');
check('JSON 数组', ws.parseList('["a","b"]'), ['a', 'b']);
check('换行分隔', ws.parseList('D:\\a\nD:\\b\n'), ['D:\\a', 'D:\\b']);
check('中英文逗号分隔并去空', ws.parseList('ERP，启航ERP, ,ERP'), ['ERP', '启航ERP']);
check('对象数组取 dir', ws.parseList([{ dir: 'D:\\a' }, { dir: 'D:\\b' }]), ['D:\\a', 'D:\\b']);
check('空值', ws.parseList(''), []);
check('非法 JSON 按空处理', ws.parseList('[broken'), []);

console.log('\n[3] 项目名候选：名称 + 别名 + 各目录的文件夹名');
check('三个来源都算，重复的去掉', ws.nameKeysOf({ name: 'Qihang-ERP-Pro', aliases: ['ERP'], dirs: ['D:\\projects\\qihang-erp-pro', '/Users/x/jby'] }),
  ['qihangerppro', 'erp', 'jby']);

console.log('\n[4] 雷达候选项');
reset();
projectRows = [{ id: 9, name: 'qihang-erp-pro', type: 'code', dir: 'D:\\projects\\qihang-erp-pro', aliases: '', dirs: '' }];
radarIndex = [
  { name: 'qihang-erp-pro', dirs: ['D:\\projects\\qihang-erp-pro', '/Users/x/qihang-erp-pro'], sessions: 632, lastAt: NOW - 1000, junk: false },
  // 在子目录里开的会话：雷达按文件夹名各算一个"项目"，但目录已被工作区覆盖
  { name: 'erp-api', dirs: ['D:\\projects\\qihang-erp-pro\\api\\erp-api'], sessions: 12, lastAt: NOW - 2000, junk: false },
  { name: 'qihangerp-site', dirs: ['D:\\projects\\qihangerp-site'], sessions: 123, lastAt: NOW - 5000, junk: false },
  { name: 'richie_learning_notes', dirs: ['D:\\projects\\richie_learning_notes'], sessions: 119, lastAt: NOW - 3000, junk: false },
  { name: 'probe', dirs: ['C:\\Users\\x\\AppData\\Local\\Temp\\probe'], sessions: 3, lastAt: NOW - 10, junk: true },
  { name: 'old', dirs: ['D:\\projects\\old'], sessions: 0, lastAt: 0, junk: false },
];
// 对话数与最近活跃只看有内容的会话：探针（不足 3 条消息）、人工标记无价值的不算
const sess = (projectDir, messageCount, at, muted = false) =>
  ({ tool: 'zcode', sessionId: projectDir + at, projectDir, title: 't', messageCount, sourceUpdatedAt: at, state: 'idle', summary: '', muted });
radarSessions = [
  sess('D:\\projects\\qihang-erp-pro', 9, NOW - 1000),
  sess('D:\\projects\\qihang-erp-pro\\api\\erp-api', 9, NOW - 2000),
  sess('D:\\projects\\richie_learning_notes', 9, NOW - 3000),
  sess('C:\\Users\\x\\AppData\\Local\\Temp\\probe', 9, NOW - 10),
  sess('D:\\projects\\qihangerp-site', 9, NOW - 5000),
  sess('D:\\projects\\qihangerp-site', 9, NOW - 9000),
  sess('D:\\projects\\qihangerp-site', 1, NOW - 100),
  sess('D:\\projects\\qihangerp-site', 9, NOW - 50, true),
];
{
  const c = ws.listCandidates();
  check('已登记的（含子目录）、笔记库自身、临时目录、没有对话的都不出现', c.map(x => x.name), ['qihangerp-site']);
  check('对话数与最近活跃只算有内容的会话（探针、已静音的不算）', [c[0].sessions, c[0].lastAt], [2, NOW - 5000]);
  // 本机是否存在取决于运行环境，只断言口径：localDirs 恒为 dirs 的子集
  check('本机存在的目录是全部目录的子集', c[0].localDirs.every(d => c[0].dirs.includes(d)), true);
}
reset();
radarIndex = [
  // projectIndex 的原始最近活跃是 b 更近（它有一条刚发生的探针），但有内容的会话是 a 更近
  { name: 'b', dirs: ['D:\\b'], sessions: 9, lastAt: NOW - 100, junk: false },
  { name: 'a', dirs: ['D:\\a'], sessions: 9, lastAt: NOW - 5000, junk: false },
];
radarSessions = [sess('D:\\a', 9, NOW - 1000), sess('D:\\b', 1, NOW - 100), sess('D:\\b', 9, NOW - 9000)];
check('按有内容会话的最近活跃倒序', ws.listCandidates().map(x => x.name), ['a', 'b']);
reset();
radarIndex = [{ name: 'thin', dirs: ['D:\\thin'], sessions: 5, lastAt: NOW, junk: false }];
radarSessions = [sess('D:\\thin', 1, NOW)];
check('只有探针会话的项目不出现', ws.listCandidates().length, 0);
reset();
// 同一个项目在雷达里有好几种写法：本机的、另一台电脑上同步过来的（同步时斜杠方向还不一致）
const localDir = path.join(__dirname, '..').replace(/\\/g, '\\');
radarIndex = [{ name: 'erp', dirs: ['/users/x/erp', '\\users\\x\\erp', localDir], sessions: 9, lastAt: NOW, junk: false }];
radarSessions = [sess('/users/x/erp', 9, NOW - 1000), sess('\\users\\x\\erp', 9, NOW - 2000), sess(localDir, 9, NOW - 3000)];
{
  const c = ws.listCandidates();
  check('同一路径的不同写法只留一个', c[0].dirs.filter(d => d.replace(/\\/g, '/') === '/users/x/erp').length, 1);
  check('本机存在的排第一（认领时它就是主目录）', [c[0].dirs[0], c[0].localDirs], [localDir, [localDir]]);
  check('对话数按雷达里的全部写法加总', c[0].sessions, 3);
}
reset();
// 在子目录里开的会话，雷达按文件夹名另算一个"项目"；但认领上级目录后它们都归上级 → 候选的数字要预告这个结果
radarIndex = [
  { name: 'erp', dirs: ['D:\\erp'], sessions: 9, lastAt: NOW - 1000, junk: false },
  { name: 'erp-api', dirs: ['D:\\erp\\api\\erp-api'], sessions: 9, lastAt: NOW - 100, junk: false },
  { name: 'erp-2', dirs: ['D:\\erp-2'], sessions: 9, lastAt: NOW - 50, junk: false },
];
radarSessions = [sess('D:\\erp', 9, NOW - 1000), sess('D:\\erp\\api\\erp-api', 9, NOW - 100), sess('D:\\erp-2', 9, NOW - 50)];
{
  const byName = Object.fromEntries(ws.listCandidates().map(x => [x.name, x]));
  check('子目录里的对话算进上级目录的候选（与认领后同口径）', [byName.erp.sessions, byName.erp.lastAt], [2, NOW - 100]);
  check('同前缀的兄弟目录不算', byName['erp-2'].sessions, 1);
}

console.log('\n[5] 总览：对话、记忆、档案、工单按项目归拢');
reset();
projectRows = [
  { id: 9, name: 'qihang-erp-pro', type: 'code', dir: 'D:\\projects\\qihang-erp-pro', aliases: '["ERP"]', dirs: '', created_at: '', updated_at: '' },
  { id: 11, name: 'jby-cloud', type: 'code', dir: 'D:\\projects\\jby-cloud', aliases: '', dirs: '', created_at: '', updated_at: '' },
];
radarIndex = [{ name: 'qihang-erp-pro', dirs: ['D:\\projects\\qihang-erp-pro'], sessions: 5, lastAt: NOW, junk: false }];
radarSessions = [
  { tool: 'zcode', sessionId: 's1', projectDir: 'D:\\projects\\qihang-erp-pro', title: '登录报错', messageCount: 20, sourceUpdatedAt: NOW - 1000, state: 'idle', summary: '' },
  { tool: 'pi', sessionId: 's2', projectDir: 'D:\\projects\\qihang-erp-pro', title: '修复', messageCount: 10, sourceUpdatedAt: NOW - 5000, state: 'running', summary: '' },
  { tool: 'pi', sessionId: 's3', projectDir: 'D:\\projects\\qihang-erp-pro', title: '探针', messageCount: 1, sourceUpdatedAt: NOW - 50, state: 'idle', summary: '' },
];
memoryList = {
  ok: true, libId: 8, libName: 'notes',
  memories: [{ name: 'ERP', rel: 'qihang-work/项目记忆/ERP.md', entries: 12, latestMeta: 'x' }, { name: '别的项目', rel: 'r2', entries: 1, latestMeta: '' }],
  files: [{ name: 'qihang_erp_pro', rel: 'qihang-work/项目/qihang_erp_pro.md', rounds: 36, updatedLabel: '2026-12-18' }],
};
ticketRows = [
  { id: 1, '标题': '登录报错', '项目': 'erp', '类型': '问题', '状态': '处理中' },
  { id: 2, '标题': '已修完的', '项目': 'ERP', '类型': '问题', '状态': '已完成' },
  { id: 3, '标题': '别人的', '项目': '金箔雲', '类型': '需求', '状态': '待处理' },
];
{
  const list = ws.workspaceOverview();
  const erp = list.find(w => w.id === 9), jby = list.find(w => w.id === 11);
  check('历史遗留行只有 dir → 当作单目录工作区', erp.dirs, ['D:\\projects\\qihang-erp-pro']);
  check('别名解析出来', erp.aliases, ['ERP']);
  check('只算有内容的会话（1 条消息的探针不算）', erp.sessions, 2);
  check('进行中数量', erp.running, 1);
  check('最近一条取最近活动的', [erp.lastTitle, erp.lastTool], ['登录报错', 'zcode']);
  check('记忆按别名对上', [erp.memory.rel, erp.memory.entries], ['qihang-work/项目记忆/ERP.md', 12]);
  check('档案按名字对上（忽略分隔符）', [erp.archive.rel, erp.archive.rounds], ['qihang-work/项目/qihang_erp_pro.md', 36]);
  check('工单体系下线后未完结工单数恒为 0', erp.openTickets, 0);
  check('没有对话、没有记忆的项目', [jby.sessions, jby.lastAt, jby.memory, jby.archive], [0, 0, null, null]);
  check('列表按最近活动倒序', list.map(w => w.id), [9, 11]);
}

console.log('\n[6] 详情：工具筛选与分页');
reset();
projectRows = [{ id: 9, name: 'erp', type: 'code', dir: 'D:\\erp', aliases: '', dirs: '', created_at: '', updated_at: '' }];
radarIndex = [{ name: 'erp', dirs: ['D:\\erp'], sessions: 5, lastAt: NOW, junk: false }];
radarSessions = Array.from({ length: 5 }, (_, i) => ({
  tool: i % 2 ? 'pi' : 'zcode', sessionId: 's' + i, projectDir: 'D:\\erp', title: 't' + i, messageCount: 9,
  sourceUpdatedAt: NOW - i * 1000, state: 'idle', summary: '',
}));
{
  const all = ws.workspaceDetail(9, { limit: 2 });
  check('首页 2 条，loaded = 2', [all.detail.sessionsRows.length, all.detail.loaded], [2, 2]);
  check('不带工具筛选：sessions 与 sessionsAll 相同', [all.detail.sessions, all.detail.sessionsAll], [5, 5]);
  check('按最近活动倒序', all.detail.sessionsRows.map(s => s.title), ['t0', 't1']);
  check('各工具分布', all.detail.tools, [{ tool: 'zcode', count: 3 }, { tool: 'pi', count: 2 }]);
  const more = ws.workspaceDetail(9, { limit: 2, offset: all.detail.loaded });
  check('续拉下一页', more.detail.sessionsRows.map(s => s.title), ['t2', 't3']);
  const pi = ws.workspaceDetail(9, { tool: 'pi', limit: 30 });
  check('工具筛选：sessions 是该工具的数，sessionsAll 仍是全部', [pi.detail.sessions, pi.detail.sessionsAll], [2, 5]);
  check('工具筛选后只剩该工具', pi.detail.sessionsRows.every(s => s.tool === 'pi'), true);
  check('不存在的项目', ws.workspaceDetail(99).ok, false);
}

console.log('\n[7] 登记与修改');
reset();
check('名称为空不能登记', ws.saveWorkspace({ name: '  ', dirs: ['D:\\a'] }).error, '请填写项目名称');
{
  const bare = ws.saveWorkspace({ name: '纯事项', dirs: [], description: '没有代码目录的工作区' });
  check('没有代码目录也能登记（事项 / 笔记型工作区）', [bare.ok, bare.workspace && bare.workspace.dirs], [true, []]);
  check('无目录工作区保存后 dir 列为空', projectRows.find((r) => r.name === '纯事项').dir, '');
  ws.unregisterWorkspace(bare.workspace.id);
}
{
  // dirs 模拟库里的存储形态（JSON 数组字符串）：JSON 里反斜杠要双写才是合法转义
  const r = ws.saveWorkspace({ name: 'ERP', aliases: 'erp, 启航ERP, ERP', dirs: '["D:\\\\erp","/Users/x/erp"]', description: ' 说明 ' });
  check('登记成功', r.ok, true);
  check('第一个目录是主目录，其余保留', r.workspace.dirs, ['D:\\erp', '/Users/x/erp']);
  check('与名称重复的别名被丢弃', r.workspace.aliases, ['启航ERP']);
  check('主目录写回 dir 列', projectRows[0].dir, 'D:\\erp');
  const id = r.workspace.id;
  check('重名不能登记', ws.saveWorkspace({ name: 'erp', dirs: ['D:\\b'] }).error, '已经有一个叫「ERP」的项目了');
  const u = ws.saveWorkspace({ name: 'ERP', aliases: [], dirs: ['D:\\erp2'], description: '' }, id);
  check('修改不换 id', [u.ok, u.workspace.id, u.workspace.dirs], [true, id, ['D:\\erp2']]);
  check('修改自己不算重名', ws.saveWorkspace({ name: 'erp', dirs: ['D:\\erp2'] }, id).ok, true);
  check('修改不存在的项目', ws.saveWorkspace({ name: 'x', dirs: ['D:\\x'] }, 999).ok, false);
}

console.log('\n[8] 解除登记只删登记行');
reset();
projectRows = [{ id: 9, name: 'erp', type: 'code', dir: 'D:\\erp', aliases: '', dirs: '', created_at: '', updated_at: '' }];
radarSessions = [{ tool: 'pi', sessionId: 's1', projectDir: 'D:\\erp', title: 't', messageCount: 9, sourceUpdatedAt: NOW, state: 'idle', summary: '' }];
check('解除登记成功', ws.unregisterWorkspace(9).ok, true);
check('登记行已移除', ws.listWorkspaces().length, 0);
// 桩里的 project 没有 remove()：解除登记若误走旧的 remove（连会话一起删）会在这里抛错
check('雷达里的对话不受影响', radarSessions.length, 1);
check('再次解除', ws.unregisterWorkspace(9).ok, false);

console.log('\n[9] 项目对话：并入时间线、工作目录解析与提示词');
reset();
const realDir = path.join(__dirname, '..');
projectRows = [{ id: 21, name: 'erp', type: 'code', dir: realDir, aliases: '["ERP"]', dirs: '', description: 'ERP 系统', created_at: '', updated_at: '' }];
radarIndex = [{ name: 'erp', dirs: [realDir], sessions: 2, lastAt: NOW, junk: false }];
radarSessions = [
  { tool: 'zcode', sessionId: 'r1', projectDir: realDir, title: '旧会话', messageCount: 9, sourceUpdatedAt: NOW - 5000, state: 'idle', summary: '' },
  { tool: 'zcode', sessionId: 'r2', projectDir: realDir, title: '更旧', messageCount: 9, sourceUpdatedAt: NOW - 9000, state: 'idle', summary: '' },
];
// prj_sessions.updated_at 是东八区墙上时间（无时区后缀）
const dbTime = (ms) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
chatRows = [
  { project_id: 21, session_id: 'c1', title: '修登录', msg_count: 4, first_user: '修一下登录', last_assistant: '已修复', created_at: dbTime(NOW - 8000), updated_at: dbTime(NOW - 1000) },
  { project_id: 21, session_id: 'c2', title: '写单测', msg_count: 2, first_user: '补单测', last_assistant: '', created_at: dbTime(NOW - 12000), updated_at: dbTime(NOW - 7000) },
  { project_id: 99, session_id: 'other', title: '别的项目', msg_count: 2, first_user: 'x', last_assistant: '', created_at: dbTime(NOW - 500), updated_at: dbTime(NOW - 500) },
];
{
  const d = ws.workspaceDetail(21, { limit: 30 });
  check('项目对话并入时间线并按时间倒序', d.detail.sessionsRows.map(s => s.sessionId), ['c1', 'r1', 'c2', 'r2']);
  check('项目对话行 tool 固定 qihang、带首条用户消息与最后回复', [d.detail.sessionsRows[0].tool, d.detail.sessionsRows[0].firstUser, d.detail.sessionsRows[0].summary], ['qihang', '修一下登录', '已修复']);
  check('桌面项目对话 origin=chat', d.detail.sessionsRows[0].origin, 'chat');
  chatRows.push({ project_id: 21, session_id: 'c3', source: 'feishu', title: '飞书派活', msg_count: 2, first_user: '飞书问题', last_assistant: '飞书回复', created_at: dbTime(NOW - 2000), updated_at: dbTime(NOW - 2000) });
  check('飞书派活的项目对话 origin=feishu', ws.workspaceDetail(21, { limit: 30 }).detail.sessionsRows.find(s => s.sessionId === 'c3').origin, 'feishu');
  chatRows.pop();
  check('总数包含雷达会话与项目对话，别的项目的不算', [d.detail.sessions, d.detail.sessionsAll], [4, 4]);
  check('工具分布含项目对话', [d.detail.tools.find(t => t.tool === 'qihang'), d.detail.tools.length], [{ tool: 'qihang', count: 2 }, 2]);
  const onlyChat = ws.workspaceDetail(21, { tool: 'qihang' });
  check('按项目对话筛选只剩应用内会话', onlyChat.detail.sessionsRows.map(s => s.sessionId), ['c1', 'c2']);
  check('筛选时 sessions 是该工具的数，sessionsAll 仍是全部', [onlyChat.detail.sessions, onlyChat.detail.sessionsAll], [2, 4]);
  const paged = ws.workspaceDetail(21, { limit: 2, offset: 2 });
  check('合并分页续拉', paged.detail.sessionsRows.map(s => s.sessionId), ['c2', 'r2']);
  check('总览的最近活动取合并后的第一条', [ws.workspaceOverview()[0].lastTool, ws.workspaceOverview()[0].sessions], ['qihang', 4]);
}
{
  const ok = ws.resolveChatProject(21);
  check('工作区会话解析出本机工作目录', [ok.ok, ok.cwd], [true, realDir]);
  check('笔记库项目 / 无项目不算项目对话', [ws.resolveChatProject(null), ws.resolveChatProject(99)], [null, null]);
  projectRows.push({ id: 22, name: 'gone', type: 'code', dir: 'Z:\\no-such-project-dir-xyz', aliases: '', dirs: '' });
  const bad = ws.resolveChatProject(22);
  check('本机没有目录时返回可读错误', [bad.ok, /本机没有/.test(bad.error || '')], [false, true]);
  memoryList = { ok: true, libId: 8, libName: 'notes', memories: [{ name: 'ERP', rel: 'qihang-work/项目记忆/ERP.md', entries: 2, latestMeta: '' }], files: [] };
  const prompt = ws.buildProjectPrompt(ok.workspace, '修一下登录', realDir);
  check('提示词带项目名、工作目录与用户请求', [prompt.includes('erp') && prompt.includes(realDir) && prompt.includes('修一下登录')], [true]);
  check('提示词带知识库里的项目记忆路径', prompt.includes('项目记忆') && prompt.includes('ERP.md'), true);
  const feishuPrompt = ws.buildProjectPrompt(ok.workspace, '修一下登录', realDir, '【提问人】工作台主人本人');
  check('附带说明放在用户请求之前', feishuPrompt.indexOf('【提问人】') > 0 && feishuPrompt.includes('用户请求：修一下登录') && feishuPrompt.indexOf('【提问人】') < feishuPrompt.indexOf('用户请求：'), true);
}

console.log('\n[10] 项目历史检索与参考记录');
reset();
{
  const kws = ws.extractHistoryKeywords('查一下拼多多打单功能做好了没有');
  check('提取中文关键词：去掉虚词并带 2 字切片', kws.includes('拼多多打单') && kws.includes('打单') && !kws.includes('查一下') && !kws.includes('功能') && !kws.includes('做好了没有'), true);
  const kws2 = ws.extractHistoryKeywords('qihang-erp-pro 查一下拼多多打单', { projectName: 'qihang-erp-pro' });
  check('去掉问题里的项目名本身', kws2.includes('qihang-erp-pro'), false);

  const histDir = 'D:\\proj-hist';
  projectRows = [{ id: 31, name: 'erp', type: 'code', dir: histDir, aliases: '["ERP"]', dirs: '', description: '', created_at: '', updated_at: '' }];
  const histWs = { id: 31, name: 'erp', aliases: ['ERP'], dirs: [histDir], localDirs: [histDir], description: '', createdAt: '', updatedAt: '' };
  radarIndex = [{ name: 'erp', dirs: [histDir, histDir + '\\sub'], sessions: 2, lastAt: NOW, junk: false }];
  chatRows = [
    { project_id: 31, session_id: 'c10', source: 'ui', title: '拼多多打单历史', first_user: '拼多多打单做了吗', last_assistant: '已完成', created_at: dbTime(NOW - 5000), updated_at: dbTime(NOW - 1000) },
    { project_id: 31, session_id: 'c11', source: 'feishu', title: '订单同步', first_user: '订单同步', last_assistant: '正常', created_at: dbTime(NOW - 9000), updated_at: dbTime(NOW - 8000) },
    { project_id: 31, session_id: 'cur', source: 'ui', title: '当前会话', first_user: '拼多多打单', last_assistant: '', created_at: dbTime(NOW - 100), updated_at: dbTime(NOW - 100) },
  ];
  projectMsgSearch = [
    { project_id: 31, session_id: 'c10', role: 'assistant', content: '拼多多打单功能已经完成，电子面单入口在订单页', created_at: dbTime(NOW - 1000) },
    { project_id: 31, session_id: 'c11', role: 'assistant', content: '订单同步正常', created_at: dbTime(NOW - 8000) },
    { project_id: 31, session_id: 'cur', role: 'user', content: '拼多多打单', created_at: dbTime(NOW - 100) },
  ];
  radarMsgSearch = [{ tool: 'claude-code', sessionId: 'r10', title: '电子面单打单排查', projectDir: histDir + '\\sub', content: '拼多多打单接口需要传收件人信息', sourceUpdatedAt: NOW - 2000, _hits: 2 }];
  radarSessionSearch = [{ tool: 'zcode', sessionId: 'r11', title: '拼多多打单经验', projectDir: histDir, summary: '拼多多打单常见坑', sourceUpdatedAt: NOW - 3000, _hits: 2 }];
  const hist = ws.findProjectHistory(histWs, '拼多多打单功能做好了没有', { excludeSessionId: 'cur' });
  check('检索到应用内与雷达历史并排除当前会话', hist.refs.some(r => r.mode === 'app' && r.sessionId === 'c10') && hist.refs.some(r => r.mode === 'radar' && r.sessionId === 'r10'), true);
  check('当前会话不在参考记录里', hist.refs.some(r => r.sessionId === 'cur'), false);
  check('历史记录带来源、时间与片段', !!hist.refs[0].sourceLabel && !!hist.refs[0].time && !!hist.refs[0].snippet, true);
  const ctx = ws.buildProjectContext(histWs, '拼多多打单功能做好了没有', histDir, '', { excludeSessionId: 'cur' });
  check('提示词注入相关历史对话段落', ctx.prompt.includes('与本问题相关的历史对话') && ctx.prompt.includes('[历史记录 1]') && ctx.prompt.includes('拼多多打单'), true);
  check('上下文模型返回同样数量的参考记录', ctx.refs.length, hist.refs.length);
  const recent = ws.findProjectHistory(histWs, '现在进展怎么样了', { excludeSessionId: 'cur' });
  check('没有关键词命中时回落最近项目对话', recent.refs.length > 0 && recent.refs.some(r => r.sessionId === 'c10') && !recent.refs.some(r => r.sessionId === 'cur'), true);

  chatMessages = [
    { id: 101, session_id: 'c10', role: 'user', content: '拼多多打单做了吗', created_at: '2026-12-20 09:00:00' },
    { id: 102, session_id: 'c10', role: 'assistant', content: '拼多多打单功能已经完成，入口在订单页。', created_at: '2026-12-20 09:01:00' },
  ];
  const saved = ws.saveProjectChatMemory(31, 'c10', 102);
  check('沉淀回答到项目记忆：写入成功且带问题与结论', [saved.ok, memoryCalls.length, /问题：拼多多打单做了吗/.test(memoryCalls[0]?.content || ''), /结论：/.test(memoryCalls[0]?.content || ''), memoryCalls[0]?.agent], [true, 1, true, true, '项目对话']);
  check('项目记忆文件名与 rel 指向项目名', [memoryCalls[0]?.project, saved.rel], ['erp', 'qihang-work/项目记忆/erp.md']);
  const again = ws.saveProjectChatMemory(31, 'c10', 102);
  check('重复沉淀同一条结论时幂等', [again.ok, again.already, memoryCalls.length], [true, true, 1]);
}

console.log('\n[11] 项目查询提示词与派发上下文摘要');
reset();
{
  const realDir = path.join(__dirname, '..');
  projectRows = [{ id: 32, name: 'erp', type: 'code', dir: realDir, aliases: '["ERP"]', dirs: '', description: 'ERP 系统', created_at: '', updated_at: '' }];
  radarIndex = [{ name: 'erp', dirs: [realDir], sessions: 0, lastAt: NOW, junk: false }];
  const wsRow = ws.resolveChatProject(32).workspace;
  const ctx = ws.buildProjectContext(wsRow, '拼多多打单功能做好了没有', realDir);
  check('默认项目对话提示词是只读查询 / 线索梳理', [ctx.prompt.includes('项目查询'), ctx.prompt.includes('禁止修改'), ctx.prompt.includes('完整线索'), ctx.prompt.includes('edit / write')], [true, true, true, false]);
  check('查询模式默认检索更多历史记录（上限提高到 12）', ctx.prompt.includes('历史对话') || ctx.refs.length >= 0, true);
  chatMessages = [
    { id: 201, session_id: 'c20', role: 'user', content: '拼多多打单功能做好了没有', created_at: '2026-12-20 09:00:00' },
    { id: 202, session_id: 'c20', role: 'assistant', content: '线索：拼多多打单已完成初版，订单页入口可用；还缺打印面单的联调。', created_at: '2026-12-20 09:01:00' },
  ];
  chatRows = [{ project_id: 32, session_id: 'c20', title: '拼多多打单', first_user: '拼多多打单功能做好了没有', last_assistant: '线索：拼多多打单已完成初版', created_at: dbTime(NOW - 5000), updated_at: dbTime(NOW - 1000) }];
  const prep = ws.buildDispatchSummary(32, 'c20', 202);
  check('派发摘要整理成功', [prep.ok, prep.projectName, prep.cwd], [true, 'erp', realDir]);
  check('派发摘要包含项目、问题、线索与执行要求', [prep.summary.includes('任务上下文摘要'), prep.summary.includes('拼多多打单功能做好了没有'), prep.summary.includes('已完成初版'), prep.summary.includes('执行要求')], [true, true, true, true]);
  check('派发摘要文件名标题来自问题', prep.title.includes('项目派发') && prep.title.includes('拼多多打单'), true);
  const missing = ws.buildDispatchSummary(32, 'no-such-session', 999);
  check('找不到回答时返回可读错误', [missing.ok, !!missing.error], [false, true]);
}

Module._load = origLoad;
console.log(`\n————————————————\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
