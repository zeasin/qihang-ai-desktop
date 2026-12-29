/**
 * 待办状态落笔记库回归测试（note-todo.ts / recurring-todo.ts）。
 * 覆盖：忽略/稍后写入 qihang-work/待办状态.md、覆盖层匹配今天页待办、恢复、循环待办本轮完成/恢复、
 *       旧 SQLite 状态一次性迁入 md 并删旧表。
 * 运行：npm run compile:electron && node scripts/test-note-todo-state.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const logger = { info() {}, warn() {}, error() {} };
let config = {};
const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-todo-state-'));

let legacyOverlay = null;   // null = 旧表不存在
let legacyDone = null;
const migrations = new Set();

const dbStub = {
  q: (sql) => {
    if (/FROM note_todo_state/i.test(sql)) return legacyOverlay || [];
    if (/FROM recurring_todo_done/i.test(sql)) return legacyDone || [];
    return [];
  },
  qOne: (sql) => {
    if (/sqlite_master/i.test(sql)) {
      if (/note_todo_state/.test(sql)) return legacyOverlay ? { name: 'note_todo_state' } : undefined;
      if (/recurring_todo_done/.test(sql)) return legacyDone ? { name: 'recurring_todo_done' } : undefined;
      return undefined;
    }
    if (/FROM app_migrations/i.test(sql)) return migrations.has('todo_state_to_notes_v1') ? { ok: 1 } : undefined;
    return undefined;
  },
  run: (sql) => {
    if (/DROP TABLE IF EXISTS note_todo_state/i.test(sql)) { legacyOverlay = null; return 1; }
    if (/DROP TABLE IF EXISTS recurring_todo_done/i.test(sql)) { legacyDone = null; return 1; }
    if (/INSERT OR REPLACE INTO app_migrations/i.test(sql)) { migrations.add('todo_state_to_notes_v1'); return 1; }
    return 0;
  },
};
const appConfigStub = {
  getConfig: (k) => (config[k] === undefined || config[k] === null ? '' : String(config[k])),
  getNotesDir: () => (typeof config.notesDir === 'string' ? config.notesDir : ''),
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

const noteTodo = require('../dist-electron/electron/services/note-todo.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '\n      ' + extra : '')); }
}

(async () => {
  config = { notesDir };
  const stateFile = path.join(notesDir, 'qihang-work', '待办状态.md');

  // 稍后
  const until = new Date('2026-12-29T09:00:00+08:00').getTime();
  const r1 = noteTodo.setTodoState('snoozed', { file: 'qihang-work/待办.md', text: '给孟总回电话' }, until);
  check('稍后写入成功', r1.ok && r1.key);
  check('状态文件已生成', fs.existsSync(stateFile));
  const raw = fs.readFileSync(stateFile, 'utf-8');
  check('状态文件是 md 含 json 块', /type: todo-state/.test(raw) && /## 忽略 \/ 稍后/.test(raw) && /```json/.test(raw));
  let ov = noteTodo.loadOverlay();
  const key = noteTodo.todoKey(1, 'qihang-work/待办.md', '给孟总回电话');
  check('loadOverlay 读到稍后与截止时间', ov.get(key)?.state === 'snoozed' && Math.abs((ov.get(key)?.snooze_until || 0) - until) < 1000, JSON.stringify([...ov]));

  // 今天页过滤：稍后未到期进 hidden
  const digest = { todos: [{ text: '给孟总回电话', file: 'qihang-work/待办.md', line: 3, mtime: Date.now(), project_id: 1 }], doneItems: [] };
  const view = noteTodo.buildTodayView(digest, { now: until - 3600_000 });
  check('稍后未到期进 hidden', view.todayTodos.length === 0 && view.hiddenTodos.length === 1 && view.hiddenTodos[0].state === 'snoozed');
  const view2 = noteTodo.buildTodayView(digest, { now: until + 1000 });
  check('稍后到期自动恢复展示', view2.todayTodos.length === 1 && view2.hiddenTodos.length === 0);

  // 忽略覆盖 + 恢复
  noteTodo.setTodoState('ignored', { file: 'qihang-work/待办.md', text: '给孟总回电话' });
  ov = noteTodo.loadOverlay();
  check('忽略覆盖稍后', ov.get(key)?.state === 'ignored');
  check('同一待办只保留一条', (fs.readFileSync(stateFile, 'utf-8').match(/给孟总回电话/g) || []).length === 1);
  const restored = noteTodo.restoreTodo(key);
  check('恢复后覆盖层清空', restored.ok && noteTodo.loadOverlay().size === 0);

  // 循环待办本轮完成 + 恢复
  const mk = noteTodo.markRecurringOccurrenceDone({ text: '税务月报（启航数链）', occurrence: '2026-12-20' });
  check('循环待办本轮完成写入', mk.ok);
  const rKey = noteTodo.todoKey(1, '循环待办.md', '税务月报（启航数链）');
  check('loadRecurringDoneSet 命中', noteTodo.loadRecurringDoneSet().has(`${rKey}|2026-12-20`));
  const rr = noteTodo.restoreRecurringOccurrence(rKey, '2026-12-20');
  check('循环待办恢复', rr.ok && noteTodo.loadRecurringDoneSet().size === 0);

  // 旧 SQLite 状态迁移
  legacyOverlay = [
    { key: 'oldhash1', project_id: 9, file: 'qihang-work/待办.md', line: 1, text: '旧稍后事项', state: 'snoozed', snooze_until: new Date('2026-12-30T09:00:00+08:00').getTime(), updated_at: '' },
    { key: 'oldhash2', project_id: 9, file: '别的笔记.md', line: 2, text: '旧忽略事项', state: 'ignored', snooze_until: null, updated_at: '' },
  ];
  legacyDone = [{ key: 'oldhash3', occurrence: '2026-12-25', text: '社保（税务官网-启航数链）', done_at: '' }];
  const mig = noteTodo.initTodoStateNotes();
  check('迁移成功并删除旧表', mig.migrated === 3 && legacyOverlay === null && legacyDone === null, JSON.stringify(mig));
  ov = noteTodo.loadOverlay();
  const k1 = noteTodo.todoKey(0, 'qihang-work/待办.md', '旧稍后事项');
  const k2 = noteTodo.todoKey(0, '别的笔记.md', '旧忽略事项');
  check('迁移后稍后/忽略可读', ov.get(k1)?.state === 'snoozed' && ov.get(k2)?.state === 'ignored', JSON.stringify([...ov]));
  const dk = noteTodo.todoKey(0, '循环待办.md', '社保（税务官网-启航数链）');
  check('迁移后循环完成可读', noteTodo.loadRecurringDoneSet().has(`${dk}|2026-12-25`));
  const mig2 = noteTodo.initTodoStateNotes();
  check('迁移后再次调用跳过', mig2.migrated === 0 && /没有旧待办状态|已迁移过/.test(mig2.skipped || ''));

  console.log(`\n通过 ${pass}，失败 ${fail}`);
  try { fs.rmSync(notesDir, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
