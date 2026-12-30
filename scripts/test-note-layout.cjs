/**
 * 笔记库脱离 prj_projects 迁移回归测试（note-layout.migrateNoteLibraryFromProjects）。
 * 覆盖：旧 note 行身份写入 config 并删除 / 工作区行保留 / kb_note_docs.project_id 归一 /
 *       幂等重复执行 / 全新安装（无 note 行）id=0 与库名回落目录名。
 *
 * note-layout 依赖的 database / app-config / logger 在这里用内存桩替换；
 * config.notesDir 用仓库根目录（真实存在，getDefaultNoteRoot 会检查目录存在）。
 * 运行：npm run compile:electron && npm run test:notelayout
 */
const path = require('path');
const Module = require('module');

const logger = { info() {}, warn() {}, error() {} };
let rows = [];
let config = {};
const updatedDocs = [];

const dbStub = {
  q: (sql, ...params) => {
    if (/FROM prj_projects/i.test(sql) && /SELECT \*/i.test(sql)) {
      return rows.filter((r) => (r.type == null ? 'note' : r.type) !== 'code').slice();
    }
    return [];
  },
  run: (sql, ...params) => {
    if (/UPDATE kb_note_docs/i.test(sql)) updatedDocs.push(params);
    if (/DELETE FROM prj_projects/i.test(sql)) rows = rows.filter((r) => r.type === 'code');
    return 0;
  },
  project: {
    list: (type) => rows.filter((r) => (type ? r.type === type : (r.type == null ? 'note' : r.type) !== 'code')),
    getDefault: () => rows.find((r) => r.is_default === 1) || null,
  },
};
const appConfigStub = {
  getConfig: (k) => (config[k] === undefined || config[k] === null ? '' : String(config[k])),
  getNotesDir: () => (typeof config.notesDir === 'string' ? config.notesDir : ''),
  setNotesDir: (d) => { config.notesDir = d || null; },
  saveConfig: (patch) => { config = { ...config, ...patch }; },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const tail = String(request).replace(/\\/g, '/');
  if (tail.endsWith('/services/database') || tail === './database') return dbStub;
  if (tail.endsWith('/services/app-config') || tail === './app-config') return appConfigStub;
  if (tail.endsWith('/services/logger') || tail === './logger') return { __esModule: true, default: logger };
  return origLoad.apply(this, arguments);
};

const layout = require('../dist-electron/electron/radar/note-layout.js');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '\n      实际: ' + a + '\n      期望: ' + e); }
}

const NOTES_DIR = path.join(__dirname, '..');
const NOTES_NAME = path.basename(NOTES_DIR);

console.log('\n[1] 旧版：note 行身份写入 config，再删 note 行、保留工作区');
rows = [
  { id: 8, name: '笔记库', type: 'note', dir: NOTES_DIR, is_default: 1, ignore_dirs: 'tmp', ignore_files: 'draft.md' },
  { id: 9, name: '旧笔记库', type: 'note', dir: 'D:\\old-notes', is_default: 0 },
  { id: 12, name: 'qihang-erp-pro', type: 'code', dir: 'D:\\projects\\erp', is_default: 0 },
];
config = { notesDir: NOTES_DIR };
{
  const r = layout.migrateNoteLibraryFromProjects();
  check('返回移除数与库身份', [r.removed, r.id, r.name], [2, 8, '笔记库']);
  check('note 行全部删除、工作区保留', rows.map((x) => x.id), [12]);
  check('库 id/名称/ignore 规则写入 config', [config.notesLibraryId, config.notesLibraryName, config.notesLibraryIgnoreDirs, config.notesLibraryIgnoreFiles], ['8', '笔记库', 'tmp', 'draft.md']);
  check('kb_note_docs.project_id 归一为库 id', updatedDocs, [[8, 8]]);
  const lib = layout.getNoteLibrary();
  check('getNoteLibrary 脱离表行后仍返回库身份', [lib.id, lib.name, lib.dir, lib.ignore_dirs], [8, '笔记库', path.resolve(NOTES_DIR), 'tmp']);
}

console.log('\n[2] 幂等：再跑一次不再删、不覆盖 config');
{
  config = { ...config, notesLibraryName: '我的笔记库' };
  const r = layout.migrateNoteLibraryFromProjects();
  check('没有 note 行 → removed=0，id/name 取自 config', [r.removed, r.id, r.name], [0, 8, '我的笔记库']);
  check('工作区仍在', rows.map((x) => x.id), [12]);
}

console.log('\n[3] 全新安装：没有 note 行、没有 notesLibraryId');
rows = [];
config = { notesDir: NOTES_DIR };
{
  const r = layout.migrateNoteLibraryFromProjects();
  check('不删任何行', r.removed, 0);
  const lib = layout.getNoteLibrary();
  check('id 回落 0，名称取目录名', [lib.id, lib.name, lib.dir], [0, NOTES_NAME, path.resolve(NOTES_DIR)]);
}

console.log('\n[4] ensureNoteLayout：AI对话/ 存量迁移进 会话/，全新安装不再创建 AI对话/');
{
  const os = require('os');
  const fs = require('fs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-layout-'));
  try {
    fs.mkdirSync(path.join(tmp, 'qihang-work', 'AI对话'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'qihang-work', 'AI对话', '2026-12-27-旧对话-abcd1234.md'), '---\ntype: chat-session\n---\n', 'utf-8');
    config = { notesDir: tmp };
    const r = layout.ensureNoteLayout();
    check('迁移成功且旧目录清空', [r.ok, fs.existsSync(path.join(tmp, 'qihang-work', '会话', '2026-12-27-旧对话-abcd1234.md')), fs.existsSync(path.join(tmp, 'qihang-work', 'AI对话'))], [true, true, false]);
    const r2 = layout.ensureNoteLayout();
    check('重复执行幂等', [r2.ok, r2.createdDirs.length, r2.movedFiles.length], [true, 0, 0]);
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-layout-'));
    config = { notesDir: tmp2 };
    layout.ensureNoteLayout();
    check('全新安装只建 会话/，不建 AI对话/', [fs.existsSync(path.join(tmp2, 'qihang-work', '会话')), fs.existsSync(path.join(tmp2, 'qihang-work', 'AI对话'))], [true, false]);
    try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch {}
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

Module._load = origLoad;
console.log(`\n————————————————\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
