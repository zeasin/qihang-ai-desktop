/**
 * 工作项笔记库正本回归测试（work-items.ts）。
 * 覆盖：新建写 md / 列表读取 / 编辑改名 / 人工改 md 即生效 / 关联增删 / 开发执行回写 /
 *       无笔记库降级提示 / 旧 SQLite 存量一次性导出 md。
 * work-items 依赖的 database / workspace / app-config / logger 用内存桩替换，
 * 笔记库用临时目录，不碰真实配置与数据库。
 * 运行：npm run compile:electron && node scripts/test-work-items.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const logger = { info() {}, warn() {}, error() {} };
let config = {};
const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-work-items-'));

// 旧 SQLite 存量（给 initWorkItemNotes 迁移用）
const legacy = {
  work_items: [{ id: 3, title: '旧事项', goal: '旧目标', status: 'active', next_action: '下一步', workspace_id: null, project_name: 'P', owner: '我', due: '', created_at: '2026-12-01 09:00:00', updated_at: '2026-12-02 09:00:00' }],
  work_item_links: [{ id: 1, work_item_id: 3, entity_type: 'note', entity_ref: 'a.md', role: 'source', title: '资料A', created_by: 'user', created_at: '2026-12-01 09:00:00' }],
  work_item_runs: [{ id: 1, work_item_id: 3, run_id: 'run-old', workspace_id: 1, title: '旧开发', goal: '', context_text: '', status: 'done', result_summary: '完成', result_text: '', error: '', created_at: '2026-12-01 10:00:00', updated_at: '2026-12-01 11:00:00', ended_at: '2026-12-01 11:00:00' }],
};
const migrations = new Map();
let legacyReady = false;

const dbStub = {
  q: (sql) => {
    if (/FROM work_items ORDER BY/i.test(sql)) return legacyReady ? legacy.work_items : [];
    if (/FROM work_item_links/i.test(sql)) return legacyReady ? legacy.work_item_links : [];
    if (/FROM work_item_runs/i.test(sql)) return legacyReady ? legacy.work_item_runs : [];
    return [];
  },
  qOne: (sql, ...params) => {
    if (/sqlite_master/i.test(sql)) {
      if (/work_items/.test(sql)) return legacyReady ? { name: 'work_items' } : undefined;
      const name = params[0] || (/work_items/.test(sql) ? 'work_items' : '');
      if (legacy.work_items.length) return { name: 'work_items' };
      if (name && new Set(['work_items', 'work_item_links', 'work_item_runs']).has(name)) return { name };
      return undefined;
    }
    if (/COALESCE\(MAX\(id\)/i.test(sql)) return { m: Math.max(0, ...legacy.work_items.map((r) => r.id)) };
    if (/FROM app_migrations/i.test(sql)) return migrations.get('work_items_to_notes_v1') ? { ok: 1 } : undefined;
    if (/FROM prj_sessions/i.test(sql)) return undefined;
    if (/FROM rules/i.test(sql)) return undefined;
    return undefined;
  },
  run: (sql, ...params) => {
    if (/INSERT OR REPLACE INTO app_migrations/i.test(sql)) { migrations.set('work_items_to_notes_v1', true); return 1; }
    return 0;
  },
};
const appConfigStub = {
  getConfig: (k) => (config[k] === undefined || config[k] === null ? '' : String(config[k])),
  getNotesDir: () => (typeof config.notesDir === 'string' ? config.notesDir : ''),
  saveConfig: (patch) => { config = { ...config, ...patch }; },
};
const workspaceStub = {
  listWorkspaces: () => [{ id: 5, name: '工作区五', aliases: [] }],
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const tail = String(request).replace(/\\/g, '/');
  if (tail.endsWith('/services/database') || tail === './database') return dbStub;
  if (tail.endsWith('/services/app-config') || tail === './app-config') return appConfigStub;
  if (tail.endsWith('/services/workspace') || tail === './workspace') return workspaceStub;
  if (tail.endsWith('/services/logger') || tail === './logger') return { __esModule: true, default: logger };
  return origLoad.apply(this, arguments);
};

const w = require('../dist-electron/electron/services/work-items.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '\n      ' + extra : '')); }
}
const workDir = path.join(notesDir, 'qihang-work', '工作项');

(async () => {
  // 没有笔记库
  config = {};
  check('无笔记库 list 返回空', w.list().length === 0);
  let threw = '';
  try { w.create({ title: 'x' }); } catch (e) { threw = e.message; }
  check('无笔记库 create 报错提示', /笔记库/.test(threw), threw);

  // 配置笔记库
  config = { notesDir };
  fs.writeFileSync(path.join(notesDir, 'note-a.md'), '# 资料A\n内容', 'utf-8');
  fs.writeFileSync(path.join(notesDir, 'note-b.md'), '# 资料B\n内容', 'utf-8');

  const item = w.create({ title: '修复登录', goal: '目标正文\n## 小节内容', nextAction: '先复现', workspaceId: 5 });
  check('create 返回编号与项目名', item.id === 1 && item.projectName === '工作区五', JSON.stringify(item));
  const file1 = path.join(workDir, '1-修复登录.md');
  check('create 写出 md 正本', fs.existsSync(file1));
  const raw1 = fs.readFileSync(file1, 'utf-8');
  check('md 含 frontmatter 与正文小节', /type: work-item/.test(raw1) && /## 目标/.test(raw1) && /目标正文/.test(raw1) && /## 下一步/.test(raw1));

  const upd = w.update(1, { title: '修复登录问题', status: 'review' });
  check('update 改名并更新状态', upd && upd.title === '修复登录问题' && upd.status === 'review');
  check('旧文件名已清理', !fs.existsSync(file1));
  const file2 = path.join(workDir, '1-修复登录问题.md');
  check('新文件名存在', fs.existsSync(file2));

  // 人工直接改 md → 读取立即生效
  let manual = fs.readFileSync(file2, 'utf-8').replace('status: review', 'status: waiting').replace('先复现', '人工改的下一步');
  fs.writeFileSync(file2, manual, 'utf-8');
  const afterManual = w.get(1);
  check('人工改 md 字段立即生效', afterManual.status === 'waiting' && afterManual.nextAction === '人工改的下一步', JSON.stringify(afterManual));

  // 关联
  const linked = w.link(1, { entityType: 'file', entityRef: 'note-b.md' });
  check('link 文件成功', linked.links.length === 1 && linked.links[0].title === 'note-b');
  const linked2 = w.link(1, { entityType: 'note', entityRef: 'note-a.md', role: 'source' });
  check('link 笔记成功', linked2.links.length === 2);
  const mdLinks = fs.readFileSync(file2, 'utf-8');
  check('md 关联小节写入两行', /- file #note-b\.md · related：note-b/.test(mdLinks) && /- note #note-a\.md · source：note-a/.test(mdLinks), mdLinks);
  check('byEntity 找到工作项', w.listByEntity('file', 'note-b.md').map((x) => x.id).join() === '1');
  const unlinked = w.unlink(1, 1);
  check('unlink 移除第一条', unlinked.links.length === 1 && unlinked.links[0].entityType === 'note', JSON.stringify(unlinked.links));

  // 开发执行回写
  w.update(1, { status: 'active' });
  const run = w.recordRunStart({ workItemId: 1, runId: 'sess-9', workspaceId: 5, title: '交给智能体' });
  check('recordRunStart 写入 run', run && run.runId === 'sess-9' && w.get(1).runs.length === 1);
  w.handleApproverEvent({ type: 'session.updated', session: { id: 'sess-9', status: 'running' } });
  check('session 事件更新 run 状态', w.get(1).runs[0].status === 'running');
  w.handleApproverEvent({ type: 'task-done', report: { sessionId: 'sess-9', ok: true, result: '已完成登录修复' } });
  const done = w.get(1);
  check('task-done 回写结果并转待验收', done.runs[0].status === 'done' && /已完成登录修复/.test(done.runs[0].resultSummary) && done.status === 'review', JSON.stringify(done));
  const mdRuns = fs.readFileSync(file2, 'utf-8');
  check('md 开发小节记录 runId 与结果', /run: sess-9/.test(mdRuns) && /result: 已完成登录修复/.test(mdRuns));

  // 上下文包
  const ctx = w.contextPack(1);
  check('contextPack 带出目标与关联', ctx.ok && /修复登录问题/.test(ctx.text) && /note-a\.md/.test(ctx.text));

  // 旧 SQLite 存量一次性导出
  legacyReady = true;
  const mig = w.initWorkItemNotes();
  check('旧 SQLite 数据导出 md', mig.migrated === 1 && fs.existsSync(path.join(workDir, '3-旧事项.md')), JSON.stringify(mig));
  const legacyItem = w.get(3);
  check('导出恢复关联与开发记录', legacyItem && legacyItem.links.length === 1 && legacyItem.runs.length === 1 && legacyItem.runs[0].runId === 'run-old', JSON.stringify(legacyItem));
  const mig2 = w.initWorkItemNotes();
  check('迁移幂等不重复写', mig2.migrated === 0);

  // 人工新建无编号 md 自动补号
  fs.writeFileSync(path.join(workDir, '手写事项.md'), '---\ntype: work-item\ntitle: "手写事项"\n---\n\n# 手写事项\n\n## 目标\n\n手写目标\n', 'utf-8');
  const listed = w.list();
  const hand = listed.find((x) => x.title === '手写事项');
  check('人工新建 md 自动补编号并归一', !!hand && hand.id > 3 && fs.existsSync(path.join(workDir, `${hand.id}-手写事项.md`)) && !fs.existsSync(path.join(workDir, '手写事项.md')), JSON.stringify(listed.map((x) => [x.id, x.title])));

  console.log(`\n通过 ${pass}，失败 ${fail}`);
  try { fs.rmSync(notesDir, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
