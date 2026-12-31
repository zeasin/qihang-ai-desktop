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
  listWorkspaces: () => [{ id: 5, name: '工作区五', aliases: [], dirs: ['D:/proj/app'], localDirs: ['D:/proj/app'] }],
};
const radarStubRows = { 'zcode:s1': { title: '会话一标题' } };
const noteSummariesStub = {
  findSummaryNote: (tool, sid) => radarStubRows[`${tool}:${sid}`] || null,
};
const agentRadarStub = {
  agentRadar: { sessionInfo: (tool, sid) => radarStubRows[`${tool}:${sid}`] || null },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const tail = String(request).replace(/\\/g, '/');
  if (tail.endsWith('/services/database') || tail === './database') return dbStub;
  if (tail.endsWith('/services/app-config') || tail === './app-config') return appConfigStub;
  if (tail.endsWith('/services/workspace') || tail === './workspace') return workspaceStub;
  if (tail.endsWith('/services/logger') || tail === './logger') return { __esModule: true, default: logger };
  if (tail.endsWith('/radar/note-summaries')) return noteSummariesStub;
  if (tail.endsWith('/services/agent-radar') || tail === './agent-radar') return agentRadarStub;
  return origLoad.apply(this, arguments);
};

const w = require('../dist-electron/electron/services/work-items.js');
const nf = require('../dist-electron/electron/services/note-files.js');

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
  const reviewNotice = w.handleApproverEvent({ type: 'task-done', report: { sessionId: 'sess-9', ok: true, result: '已完成登录修复' } });
  const done = w.get(1);
  check('task-done 回写结果并转待验收', done.runs[0].status === 'done' && /已完成登录修复/.test(done.runs[0].resultSummary) && done.status === 'review', JSON.stringify(done));
  check('task-done 返回待验收提醒', reviewNotice && reviewNotice.workItemId === 1 && reviewNotice.runId === 'sess-9' && reviewNotice.title === '修复登录问题', JSON.stringify(reviewNotice));
  check('执行成功下一步统一为验收开发结果', done.nextAction === '验收开发结果', done.nextAction);
  const mdRuns = fs.readFileSync(file2, 'utf-8');
  check('md 开发小节记录 runId 与结果', /run: sess-9/.test(mdRuns) && /result: 已完成登录修复/.test(mdRuns));

  // AI 会话摘要 → 工作项（带会话关联 / 摘要正本 / 自动匹配工作区 / 查重）
  fs.mkdirSync(path.join(notesDir, 'qihang-work', '会话'), { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'qihang-work', '会话', 's1.md'), '# 会话摘要\n', 'utf-8');
  const fromSummary = w.fromSummary({
    tool: 'zcode', sessionId: 's1', title: '优化导出速度',
    summary: '## 结论\n\n导出慢在 N+1 查询', firstUser: '为什么导出慢',
    projectDir: 'D:/proj/app/sub', sourceNoteRel: 'qihang-work/会话/s1.md',
  });
  check('fromSummary 建工作项并匹配工作区', fromSummary.id > 0 && fromSummary.workspaceId === 5 && fromSummary.nextAction === '交给智能体调研并出计划', JSON.stringify(fromSummary));
  check('fromSummary 不复制摘要正文，只存来源笔记相对路径', fromSummary.goal === '' && fromSummary.sourceNoteRel === 'qihang-work/会话/s1.md', JSON.stringify(fromSummary));
  check('fromSummary 索引 frontmatter 写 source_note', /source_note: "qihang-work\/会话\/s1\.md"/.test(fs.readFileSync(path.join(workDir, `${fromSummary.id}-${fromSummary.title}.md`), 'utf-8')));
  check('fromSummary 关联会话与摘要正本', fromSummary.links.some((l) => l.entityType === 'session' && l.entityRef === 'radar:zcode:s1') && fromSummary.links.some((l) => l.entityType === 'note' && l.entityRef === 'qihang-work/会话/s1.md'), JSON.stringify(fromSummary.links));
  check('fromSummary 按会话引用查重', w.fromSummary({ tool: 'zcode', sessionId: 's1', title: '重复' }).id === fromSummary.id);
  check('radar 会话关联可按实体反查', w.listByEntity('session', 'radar:zcode:s1').some((x) => x.id === fromSummary.id));
  check('不存在的 radar 会话拒绝关联', (() => { try { w.link(1, { entityType: 'session', entityRef: 'radar:zcode:nope' }); return false; } catch { return true; } })());
  const sumCtx = w.contextPack(fromSummary.id);
  check('工作项上下文读来源笔记正文（不重复）', sumCtx.ok && /来源笔记/.test(sumCtx.text) && /qihang-work\/会话\/s1\.md/.test(sumCtx.text) && /# 会话摘要/.test(sumCtx.text), sumCtx.text);

  // 笔记 → 设为工作项：只建索引，不复制正文、不改原笔记
  const srcNoteRel = '普通笔记/合并订单功能.md';
  fs.mkdirSync(path.join(notesDir, '普通笔记'), { recursive: true });
  const srcNoteAbs = path.join(notesDir, '普通笔记', '合并订单功能.md');
  const srcNoteRaw = '# 合并订单功能\n\n支持手动合并与按规则合并，正文只有一个正本。\n';
  fs.writeFileSync(srcNoteAbs, srcNoteRaw, 'utf-8');
  const fromNote = w.fromNote({ entityRef: srcNoteRel });
  check('fromNote 只建索引不复制正文', fromNote.goal === '' && fromNote.sourceNoteRel === srcNoteRel && fromNote.nextAction === '交给智能体调研并出计划', JSON.stringify(fromNote));
  check('fromNote 不改原笔记', fs.readFileSync(srcNoteAbs, 'utf-8') === srcNoteRaw);
  check('fromNote 重复调用返回同一工作项', w.fromNote({ entityRef: srcNoteAbs }).id === fromNote.id);
  const noteCtx = w.contextPack(fromNote.id);
  check('fromNote 上下文读原笔记正文', noteCtx.ok && /正文只有一个正本/.test(noteCtx.text) && /普通笔记\/合并订单功能\.md/.test(noteCtx.text), noteCtx.text);

  // 旧版工作项：正文在索引里；转为笔记并设为来源后 goal 清空、索引指向新笔记
  const legacyGoal = w.create({ title: '旧版正文事项', goal: '旧版正文内容' });
  const migrated = w.update(legacyGoal.id, { sourceNoteRel: '旧版正文事项.md', goal: '' });
  check('旧版正文转来源笔记后清空 goal 并写 source_note', migrated.goal === '' && migrated.sourceNoteRel === '旧版正文事项.md' && /source_note: "旧版正文事项\.md"/.test(fs.readFileSync(path.join(workDir, `${legacyGoal.id}-旧版正文事项.md`), 'utf-8')), JSON.stringify(migrated));

  // 旧版工作项正文转笔记：可选保存目录、图片搬到笔记目录 _附件 并改写引用、原索引指向新笔记
  const wiAtt = path.join(workDir, '_附件');
  fs.mkdirSync(wiAtt, { recursive: true });
  const picBuf = Buffer.from('fake-png-bytes');
  fs.writeFileSync(path.join(wiAtt, 'pic1.png'), picBuf);
  const legacyImg = w.create({ title: '带图片的旧事项', goal: '# 带图片的旧事项\n\n![图片](_附件/pic1.png)\n\n正文说明\n' });
  let badFolder = '';
  try { w.migrateLegacyToNote({ id: legacyImg.id, folder: 'qihang-work/输出' }); } catch (e) { badFolder = e.message; }
  check('转为笔记拒绝存到 qihang-work', /qihang-work/.test(badFolder), badFolder);
  const migNote = w.migrateLegacyToNote({ id: legacyImg.id, folder: '普通笔记' });
  const migRel = migNote.sourceNoteRel;
  const migAbs = path.join(notesDir, ...migRel.split('/'));
  const migText = fs.existsSync(migAbs) ? fs.readFileSync(migAbs, 'utf-8') : '';
  check('旧版正文按所选目录转成笔记并指向它', migRel === '普通笔记/带图片的旧事项.md' && migNote.goal === '' && migNote.id === legacyImg.id, JSON.stringify(migNote));
  check('转笔记后的内容保留且不重复加标题', /^# 带图片的旧事项\n\n!\[图片\]\(\.\/_附件\/pic1\.png\)/.test(migText) && /正文说明/.test(migText) && !/^# 带图片的旧事项\n\n# 带图片的旧事项/m.test(migText), migText);
  const migAtt = path.join(notesDir, '普通笔记', '_附件', 'pic1.png');
  check('图片搬到笔记目录 _附件 并改写引用', fs.existsSync(migAtt) && fs.readFileSync(migAtt).equals(picBuf) && !fs.existsSync(path.join(wiAtt, 'pic1.png')));
  check('转笔记后工作项索引关联来源笔记', migNote.links.some((l) => l.entityType === 'note' && l.entityRef === migRel && l.role === 'source'), JSON.stringify(migNote.links));
  check('转笔记后索引 md 清空旧正文并写 source_note', (() => { const f = fs.readdirSync(workDir).find((n) => n.startsWith(`${legacyImg.id}-`)); const t = f ? fs.readFileSync(path.join(workDir, f), 'utf-8') : ''; return /source_note: "普通笔记\/带图片的旧事项\.md"/.test(t) && !/正文说明/.test(t); })());

  // 旧工单/共享附件：引用仍写 _附件/…，但文件在 qihang-work/工单/_附件 或 笔记库根 _附件
  fs.mkdirSync(path.join(notesDir, '_附件', '20261213'), { recursive: true });
  const oldPic = Buffer.from('old-ticket-pic');
  fs.writeFileSync(path.join(notesDir, '_附件', '20261213', 'old1.jpg'), oldPic);
  const legacyPicItem = w.create({ title: '旧工单图片事项', goal: '看图\n\n![图片](_附件/20261213/old1.jpg)\n' });
  const legacyAssets = w.readAssets(w.get(legacyPicItem.id).goal);
  check('旧版工作项图片能从根目录 _附件 找回', !!legacyAssets['_附件/20261213/old1.jpg'] && legacyAssets['_附件/20261213/old1.jpg'].startsWith('data:image/jpeg;base64,'), Object.keys(legacyAssets).join());
  const migLegacyPic = w.migrateLegacyToNote({ id: legacyPicItem.id, folder: '' });
  const migLegacyNote = fs.readFileSync(path.join(notesDir, migLegacyPic.sourceNoteRel), 'utf-8');
  const copiedRootAtt = path.join(notesDir, '_附件', '20261213', 'old1.jpg');
  check('旧工单图片转笔记时复制到笔记目录并改写引用', /!\[图片\]\(\.\/_附件\/old1\.jpg\)/.test(migLegacyNote) && fs.existsSync(path.join(notesDir, '_附件', 'old1.jpg')) && fs.readFileSync(path.join(notesDir, '_附件', 'old1.jpg')).equals(oldPic) && fs.existsSync(copiedRootAtt), migLegacyNote);

  // 更改来源笔记位置：移动笔记 + 图片复制到新目录 _附件 并改写引用 + 更新工作项 source_note 与关联
  fs.mkdirSync(path.join(notesDir, '位置A', '_附件'), { recursive: true });
  const locBuf = Buffer.from('relocate-pic');
  fs.writeFileSync(path.join(notesDir, '位置A', '_附件', 'p1.png'), locBuf);
  fs.writeFileSync(path.join(notesDir, '位置A', '待移动笔记.md'), '# 待移动笔记\n\n![图片](./_附件/p1.png)\n\n内容\n', 'utf-8');
  const locItem = w.fromNote({ entityRef: '位置A/待移动笔记.md' });
  let locBad = '';
  try { w.relocateSourceNote({ id: locItem.id, folder: 'qihang-work/输出' }); } catch (e) { locBad = e.message; }
  check('更改位置拒绝 qihang-work', /qihang-work/.test(locBad), locBad);
  const moved = w.relocateSourceNote({ id: locItem.id, folder: '位置B/子目录' });
  const movedAbs = path.join(notesDir, '位置B', '子目录', '待移动笔记.md');
  const movedText = fs.existsSync(movedAbs) ? fs.readFileSync(movedAbs, 'utf-8') : '';
  check('更改位置后笔记移到新目录并更新 source_note', moved.sourceNoteRel === '位置B/子目录/待移动笔记.md' && fs.existsSync(movedAbs) && !fs.existsSync(path.join(notesDir, '位置A', '待移动笔记.md')), JSON.stringify(moved));
  check('更改位置后图片复制到新目录 _附件 且引用不变', fs.existsSync(path.join(notesDir, '位置B', '子目录', '_附件', 'p1.png')) && /!\[图片\]\(\.\/_附件\/p1\.png\)/.test(movedText), movedText);
  check('更改位置后关联笔记也指向新路径', moved.links.some((l) => l.entityType === 'note' && l.entityRef === '位置B/子目录/待移动笔记.md' && l.role === 'source') && !moved.links.some((l) => l.entityRef === '位置A/待移动笔记.md'), JSON.stringify(moved.links));
  let locDup = '';
  fs.writeFileSync(path.join(notesDir, '位置C.md'), 'x', 'utf-8');
  try { fs.mkdirSync(path.join(notesDir, '位置C'), { recursive: true }); fs.writeFileSync(path.join(notesDir, '位置C', '待移动笔记.md'), 'x', 'utf-8'); w.relocateSourceNote({ id: locItem.id, folder: '位置C' }); } catch (e) { locDup = e.message; }
  check('更改位置目标已有同名笔记时报错', /同名/.test(locDup), locDup);

  // 笔记页移动文件到文件夹：附件搬到新目录 _附件 并改写引用；工作项关联同步更新
  fs.mkdirSync(path.join(notesDir, '移动源', '_附件'), { recursive: true });
  const mvBuf = Buffer.from('move-pic');
  fs.writeFileSync(path.join(notesDir, '移动源', '_附件', 'mv1.png'), mvBuf);
  fs.writeFileSync(path.join(notesDir, '移动源', '移动笔记.md'), '# 移动笔记\n\n![图片](./_附件/mv1.png)\n\n正文\n', 'utf-8');
  const mvItem = w.fromNote({ entityRef: '移动源/移动笔记.md' });
  let mvBad = '';
  try { nf.moveNoteFile(notesDir, '移动源/移动笔记.md', 'qihang-work/输出'); } catch (e) { mvBad = e.message; }
  check('移动文件拒绝移到 qihang-work', /qihang-work/.test(mvBad) || !nf.moveNoteFile(notesDir, '移动源/移动笔记.md', 'qihang-work/输出').ok, mvBad);
  const mvRes = nf.moveNoteFile(notesDir, '移动源/移动笔记.md', '移动目标/子');
  const mvAbs = path.join(notesDir, '移动目标', '子', '移动笔记.md');
  const mvText = fs.existsSync(mvAbs) ? fs.readFileSync(mvAbs, 'utf-8') : '';
  check('移动笔记到目标文件夹并保留正文', mvRes.ok && mvRes.relPath === '移动目标/子/移动笔记.md' && fs.existsSync(mvAbs) && !fs.existsSync(path.join(notesDir, '移动源', '移动笔记.md')) && /正文/.test(mvText), JSON.stringify(mvRes));
  check('移动笔记时附件搬到新目录 _附件 并改写引用', fs.existsSync(path.join(notesDir, '移动目标', '子', '_附件', 'mv1.png')) && !fs.existsSync(path.join(notesDir, '移动源', '_附件', 'mv1.png')) && /!\[图片\]\(\.\/_附件\/mv1\.png\)/.test(mvText), mvText);
  const mvSync = w.syncNoteMoved(mvRes.fromRel, mvRes.relPath);
  const mvAfter = w.get(mvItem.id);
  check('移动笔记后工作项关联同步到新路径', mvSync >= 1 && mvAfter.sourceNoteRel === '移动目标/子/移动笔记.md' && mvAfter.links.some((l) => l.entityType === 'note' && l.entityRef === '移动目标/子/移动笔记.md') && !mvAfter.links.some((l) => l.entityRef === '移动源/移动笔记.md'), JSON.stringify(mvAfter));
  // 同目录另一篇笔记也引用同一张图 → 只复制、不删除原图
  fs.mkdirSync(path.join(notesDir, '共享源', '_附件'), { recursive: true });
  fs.writeFileSync(path.join(notesDir, '共享源', '_附件', 'sh1.png'), Buffer.from('share-pic'));
  fs.writeFileSync(path.join(notesDir, '共享源', '甲.md'), '# 甲\n\n![图片](./_附件/sh1.png)\n', 'utf-8');
  fs.writeFileSync(path.join(notesDir, '共享源', '乙.md'), '# 乙\n\n![图片](./_附件/sh1.png)\n', 'utf-8');
  const shRes = nf.moveNoteFile(notesDir, '共享源/甲.md', '共享目标');
  check('共享附件被其它笔记引用时只复制不删原图', shRes.ok && fs.existsSync(path.join(notesDir, '共享目标', '_附件', 'sh1.png')) && fs.existsSync(path.join(notesDir, '共享源', '_附件', 'sh1.png')), JSON.stringify(shRes));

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
