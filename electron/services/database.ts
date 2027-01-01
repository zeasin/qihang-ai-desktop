/**
 * 数据库服务（database.ts）
 *
 * 本地 SQLite（better-sqlite3）单存储：会话、项目、提醒、任务、用户、
 * 工具历史、知识库索引全部保存在用户主目录 .qihang-ai-desktop 下。
 * （2026-12-28：工单 / 需求体系整体下线——内容正本已迁笔记库 md、功能由工作项替代，
 * 相关表在 initSchema 末尾直接 DROP）
 */
import * as path from 'path';
import * as fs from 'fs';
import Database from 'better-sqlite3';
import logger from './logger';

const DB_DIR = path.join(require('os').homedir(), '.qihang-ai-desktop');
const DB_PATH = path.join(DB_DIR, 'qihang-ai-desktop.db');

let db: Database.Database | null = null;

function getDb(): Database.Database {
  if (db) return db;
  if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  // 后台 worker 线程 / 后台重摘进程可能与主进程同时写主库（如摘要记录、待办状态）：
  // WAL 并发写时等待锁释放而不是立刻 SQLITE_BUSY
  try { db.pragma('busy_timeout = 10000'); } catch { /* 忽略 */ }
  initSchema();
  return db;
}

/** 本地 SQLite 表结构 */
function initSchema() {
  // 表改名迁移：统一任务域表名前缀为 plan_（与 prj_ / kb_ 对齐）。
  // 源名兼容历史版本：老库是 plan_tasks/plan_reminders（目标名相同，自然跳过），
  // 中间版本可能是 tasks/reminders，task_executions 则一直没有前缀。
  // 幂等：仅当旧表存在且新表不存在时执行；必须在下面 CREATE TABLE 之前跑，
  // 否则新表先被空建出来，改名会因名字冲突失败。
  for (const [oldName, newName] of [
    ['tasks', 'plan_tasks'],
    ['reminders', 'plan_reminders'],
    ['task_executions', 'plan_executions'],
  ] as const) {
    try {
      const hasOld = db!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(oldName);
      const hasNew = db!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(newName);
      if (hasOld && !hasNew) {
        db!.exec(`ALTER TABLE ${oldName} RENAME TO ${newName}`);
        logger.info(`[DB] 表改名: ${oldName} → ${newName}`);
      }
    } catch (e) {}
  }
  getDb().exec(`

    CREATE TABLE IF NOT EXISTS prj_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      source TEXT DEFAULT 'ui',
      title TEXT,
      chat_id TEXT,
      chat_type TEXT,
      mode TEXT DEFAULT 'general',
      project_id INTEGER,
      active_agent TEXT DEFAULT 'pi',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    CREATE TABLE IF NOT EXISTS prj_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      source TEXT DEFAULT 'ui',
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      mode TEXT DEFAULT 'general',
      images TEXT DEFAULT NULL,
      thinking TEXT DEFAULT '',
      duration_ms INTEGER DEFAULT 0,
      refs TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    CREATE TABLE IF NOT EXISTS prj_projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'note',
      dir TEXT,
      description TEXT DEFAULT '',
      default_branch TEXT DEFAULT '',
      labels TEXT,
      sort_order INTEGER DEFAULT 0,
      is_default INTEGER DEFAULT 0,
      auto_report INTEGER DEFAULT 0,
      feishu_push INTEGER DEFAULT 0,
      dir_settings TEXT,
      ignore_dirs TEXT,
      ignore_files TEXT,
      sync_key TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );



    CREATE TABLE IF NOT EXISTS plan_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      prompt TEXT DEFAULT '',
      description TEXT DEFAULT '',
      priority TEXT DEFAULT 'mid',
      status TEXT DEFAULT 'pending',
      task_type TEXT DEFAULT '',
      project_id INTEGER DEFAULT NULL,
      trigger_type TEXT DEFAULT '',
      scheduled_start TEXT DEFAULT '',
      cycle_type TEXT DEFAULT '',
      cycle_value TEXT DEFAULT '',
      cycle_time TEXT DEFAULT '',
      cycle_end TEXT DEFAULT '',
      last_cycle_run TEXT DEFAULT '',
      output_type TEXT DEFAULT '',
      output_target TEXT DEFAULT '',
      notify_feishu INTEGER DEFAULT 0,
      model TEXT DEFAULT '',
      session_id TEXT DEFAULT '',
      source TEXT DEFAULT '',
      dataset_id TEXT DEFAULT '',
      record_id TEXT DEFAULT '',
      last_result TEXT DEFAULT '',
      last_run_at TEXT DEFAULT '',
      last_status TEXT DEFAULT '',
      last_note TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    CREATE TABLE IF NOT EXISTS plan_executions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER,
      task_title TEXT DEFAULT '',
      status TEXT DEFAULT 'QUEUED',
      trigger_type TEXT DEFAULT '',
      start_time TEXT DEFAULT '',
      end_time TEXT DEFAULT '',
      log_text TEXT DEFAULT '',
      result_text TEXT DEFAULT '',
      error_message TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 飞书会话 → 项目 绑定（粘性上下文：绑定后该群/私聊的消息自动落到该项目）
    CREATE TABLE IF NOT EXISTS feishu_contexts (
      chat_id TEXT PRIMARY KEY,
      chat_type TEXT DEFAULT '',
      project_id INTEGER,
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 偏好自动沉淀草稿（判断器产出 pending，设置页人工审阅后转 accepted/rejected）
    CREATE TABLE IF NOT EXISTS pref_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_session TEXT DEFAULT '',
      source_kind TEXT DEFAULT 'chat',
      category TEXT DEFAULT '',
      draft TEXT DEFAULT '',
      confidence REAL DEFAULT 0,
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      decided_at TEXT DEFAULT ''
    );

    -- 知识库 MCP（electron/kb/）：笔记全文索引。
    -- 上次的向量索引路线已作废（kb_documents / kb_chunks 见下方 DROP），
    -- 这次只要全文检索：FTS5 trigram 对中文免分词，radar_message_fts 已验证该口径。
    -- 维护刻意极简：启动差量同步 + fs.watch 增量 + 手动重建（kb-index.ts），单文件更新=删+插。
    CREATE TABLE IF NOT EXISTS kb_note_docs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      rel_path   TEXT,
      abs_path   TEXT UNIQUE,
      size       INTEGER DEFAULT 0,
      mtime_ms   INTEGER DEFAULT 0,
      title      TEXT,
      indexed_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_kb_note_docs_project ON kb_note_docs(project_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS kb_note_fts USING fts5(
      content, abs_path UNINDEXED, tokenize='trigram'
    );
    -- 索引状态标记（chat 回填标记等，后续阶段使用）
    CREATE TABLE IF NOT EXISTS kb_index_meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    -- 应用内对话全文索引：external content + 触发器自动同步（仿 radar_message_fts 模式）
    CREATE VIRTUAL TABLE IF NOT EXISTS chat_message_fts USING fts5(
      content, content='prj_messages', content_rowid='rowid', tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS prj_messages_ai AFTER INSERT ON prj_messages WHEN new.content <> '' BEGIN
      INSERT INTO chat_message_fts(rowid, content) VALUES (new.rowid, new.content);
    END;
    CREATE TRIGGER IF NOT EXISTS prj_messages_ad AFTER DELETE ON prj_messages BEGIN
      INSERT INTO chat_message_fts(chat_message_fts, rowid, content)
      VALUES ('delete', old.rowid, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS prj_messages_au AFTER UPDATE ON prj_messages BEGIN
      INSERT INTO chat_message_fts(chat_message_fts, rowid, content)
      VALUES ('delete', old.rowid, old.content);
      INSERT INTO chat_message_fts(rowid, content)
      SELECT new.rowid, new.content WHERE new.content <> '';
    END;

    -- 智能体派发运行记录（Claude Code / DSH 托管会话）：内存中的 SessionManager 重启即失，
    -- 这里持久化会话状态与转录快照，供运行窗口回看历史、项目页继续列出派发记录
    CREATE TABLE IF NOT EXISTS agent_run_sessions (
      id TEXT PRIMARY KEY,
      agent TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      title TEXT DEFAULT '',
      status TEXT DEFAULT 'idle',
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      ended_at INTEGER DEFAULT 0,
      external_id TEXT DEFAULT '',
      model TEXT DEFAULT '',
      last_error TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_agent_run_sessions_cwd ON agent_run_sessions(cwd);
    CREATE TABLE IF NOT EXISTS agent_run_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      seq INTEGER DEFAULT 0,
      entry_key TEXT DEFAULT '',
      ts TEXT DEFAULT '',
      kind TEXT DEFAULT '',
      text TEXT DEFAULT '',
      tool_json TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_agent_run_entries_session ON agent_run_entries(session_id, seq);

    -- 工作项（一件事的上下文容器）：2026-12-28 起以笔记库 qihang-work/工作项/*.md 为唯一正本，
    -- 不再建 SQLite 表；旧库遗留的 work_items / work_item_links / work_item_runs 由
    -- work-items.ts initWorkItemNotes() 一次性导出为 md，运行期不再读写。
  `);
  // ai_analysis 表已废弃（2026-12-18）：写入方全部下线（综合日报 2026-11-24 下线、模块分析下线、
  // 周报改走 radar-weekly 落盘笔记库 qihang-work/周报/），死代码一并清除，存量表直接 DROP。
  try { getDb().exec('DROP TABLE IF EXISTS ai_analysis'); } catch (e) {}
  // 工单 / 需求 / 用户体系下线（2026-12-28）：相关表与 data_center 历史表一次性 DROP（笔记库里的 工单/*.md 文件不动）
  for (const t of [
    'tickets', 'ticket_settings', 'ticket_note_files', 'ticket_logs', 'ticket_todos',
    'ticket_flow_nodes', 'ticket_handlers', 'ticket_assign_rules',
    'requirements', 'requirement_tickets', 'requirement_events',
    'data_center_datasets', 'data_center_modules', 'data_center_records',
    'app_users', 'ai_tools_history', 'pm_activity',
  ]) {
    try { getDb().exec(`DROP TABLE IF EXISTS ${t}`); } catch (e) {}
  }
  // 托管会话权限模式持久化（应用重启后恢复历史会话按原权限模式 --resume）
  try { getDb().exec("ALTER TABLE agent_run_sessions ADD COLUMN permission_mode TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN task_type TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN output_type TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN dataset_id TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN record_id TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN project_id INTEGER DEFAULT NULL"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN scheduled_start TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN cycle_type TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN cycle_value TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN cycle_time TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN cycle_end TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN last_cycle_run TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN output_target TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN notify_feishu INTEGER DEFAULT 0"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN model TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN last_result TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN last_run_at TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN last_status TEXT DEFAULT ''"); } catch (e) {}
  // 最近一次成功运行落盘的笔记相对路径（空 = 还没成功产出过），任务页据此直接打开结果笔记
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN last_note TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN session_id TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN source TEXT DEFAULT ''"); } catch (e) {}
  // 移动端可逐会话指定模型；桌面 UI 仍用全局默认，空串即跟随全局
  try { getDb().exec("ALTER TABLE prj_sessions ADD COLUMN model_id TEXT DEFAULT ''"); } catch (e) {}
  // 飞书来源会话的锚点（chat_id）：供「继续」按群/私聊定位最近对话，也为回推飞书留映射
  try { getDb().exec("ALTER TABLE prj_sessions ADD COLUMN origin_chat_id TEXT DEFAULT ''"); } catch (e) {}
  // 工作区（「项目」一级模块，2026-12-19）：别名与目录列表，均为 JSON 数组。只增不删，幂等补列
  try { getDb().exec("ALTER TABLE prj_projects ADD COLUMN aliases TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE prj_projects ADD COLUMN dirs TEXT DEFAULT ''"); } catch (e) {}
  // 工作区跨设备同步锚点（2026-12-30）：对应笔记库 qihang-work/工作区/<名称>.md 的 frontmatter key，
  // 重命名后仍能按 key 找回本机登记行；空串 = 尚未导出到笔记库（同步时自动补写并回填）
  try { getDb().exec("ALTER TABLE prj_projects ADD COLUMN sync_key TEXT DEFAULT ''"); } catch (e) {}
  // 索引路线已整体下线：向量索引表（kb_documents / kb_chunks）连同 rag.ts、indexer.ts 一并删除。
  // 项目库的检索与读写改由 pi agent 用原生 read/bash/write 直接做；概览看板改为实时扫盘统计。
  try { getDb().exec('DROP TABLE IF EXISTS kb_chunks'); } catch (e) {}
  try { getDb().exec('DROP TABLE IF EXISTS kb_documents'); } catch (e) {}
  // prj_messages 旧库补列：thinking 存思考过程、duration_ms 存该条回答耗时。
  // 必须在主键迁移之前补，那套迁移会整表重建 prj_messages 并按列名逐列 SELECT，缺列会直接失败
  ensureMessageExtraColumns();
  // prj_sessions 旧版迁移：id TEXT → id INTEGER AUTOINCREMENT + session_id TEXT
  migrateSessionKeyTable();
}

function ensureMessageExtraColumns(): void {
  const cols = getDb().prepare('PRAGMA table_info(prj_messages)').all() as any[];
  if (!cols.length) return;
  const has = (name: string) => cols.some((c: any) => c.name === name);
  if (!has('thinking')) {
    getDb().exec("ALTER TABLE prj_messages ADD COLUMN thinking TEXT DEFAULT ''");
    logger.info('[DB] prj_messages 已补 thinking 列（思考过程落库）');
  }
  if (!has('duration_ms')) {
    getDb().exec('ALTER TABLE prj_messages ADD COLUMN duration_ms INTEGER DEFAULT 0');
    logger.info('[DB] prj_messages 已补 duration_ms 列（回答耗时）');
  }
  if (!has('refs')) {
    getDb().exec("ALTER TABLE prj_messages ADD COLUMN refs TEXT DEFAULT ''");
    logger.info('[DB] prj_messages 已补 refs 列（项目对话参考过的历史记录）');
  }
}

/**
 * 上一版这段迁移是坏的：它先 ALTER 加出 session_id，再想 DROP 旧表重建，
 * 但线上 prj_messages 还挂着 `session_id REFERENCES prj_sessions(id)` 这条遗留外键，
 * DROP 被外键挡下，异常又被 catch 吞掉 —— 库就长期停在「有 session_id、id 仍是 TEXT 主键」的半迁移状态。
 * 后果：createSession 的 INSERT 不写 id（新表结构里 id 是自增主键），在这套旧结构上 id 落成 NULL，
 * 于是给新建会话插第一条消息时撞外键，报 FOREIGN KEY constraint failed。桌面新建对话和移动端都一样。
 * 这里把两张表一起重建（消息行 id 原样保留），遗留外键一并去掉。
 */
function migrateSessionKeyTable(): void {
  const cols = getDb().prepare('PRAGMA table_info(prj_sessions)').all() as any[];
  if (!cols.length) return;
  const idType = String((cols.find((c: any) => c.name === 'id') || {}).type || '').toUpperCase();
  const msgDdl = getDb().prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='prj_messages'").get() as any;
  const hasStaleFk = !!msgDdl && /REFERENCES\s+prj_sessions\s*\(\s*id\s*\)/i.test(String(msgDdl.sql));
  if (idType === 'INTEGER' && !hasStaleFk) return;

  try {
    getDb().pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(DB_PATH, DB_PATH + '.pre-session-key');
  } catch (e: any) {
    logger.error('[DB] 迁移前备份失败，跳过主键迁移（库保持现状）: %s', e.message);
    return;
  }

  try {
    getDb().exec('PRAGMA foreign_keys=OFF');
    getDb().transaction(() => {
      // 当年那次失败的迁移是逐条 exec 的：CREATE prj_sessions_new 已经提交，DROP 旧表才报错，
      // 于是库里留着一张半成品 prj_sessions_new。先清掉它，否则下面的 CREATE 直接撞名。
      for (const leftover of ['prj_sessions_new', 'prj_messages_new']) {
        const n = (getDb().prepare(`SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name=?`).get(leftover) as any).c;
        if (!n) continue;
        const rows = (getDb().prepare(`SELECT COUNT(*) c FROM ${leftover}`).get() as any).c;
        logger.warn('[DB] 清理旧迁移残留表 %s（%d 行，内容已由 %s 承载）', leftover, rows, leftover === 'prj_sessions_new' ? 'prj_sessions' : 'prj_messages');
        getDb().exec(`DROP TABLE ${leftover}`);
      }
      getDb().exec(`
        CREATE TABLE prj_sessions_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          source TEXT DEFAULT 'ui',
          title TEXT,
          chat_id TEXT,
          chat_type TEXT,
          mode TEXT DEFAULT 'general',
          project_id INTEGER,
          active_agent TEXT DEFAULT 'pi',
          created_at TEXT DEFAULT (datetime('now', '+8 hours')),
          updated_at TEXT DEFAULT (datetime('now', '+8 hours')),
          model_id TEXT DEFAULT ''
        );
        INSERT INTO prj_sessions_new (session_id, source, title, chat_id, chat_type, mode, project_id, active_agent, created_at, updated_at, model_id)
          SELECT COALESCE(session_id, id), source, title, chat_id, chat_type, mode, project_id, active_agent, created_at, updated_at, model_id FROM prj_sessions;
        DROP TABLE prj_sessions;
        ALTER TABLE prj_sessions_new RENAME TO prj_sessions;

        CREATE TABLE prj_messages_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          source TEXT DEFAULT 'ui',
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          mode TEXT DEFAULT 'general',
          images TEXT DEFAULT NULL,
          thinking TEXT DEFAULT '',
          duration_ms INTEGER DEFAULT 0,
          refs TEXT DEFAULT '',
          created_at TEXT DEFAULT (datetime('now', '+8 hours'))
        );
        INSERT INTO prj_messages_new (id, session_id, source, role, content, mode, images, thinking, duration_ms, refs, created_at)
          SELECT id, session_id, source, role, content, mode, images, thinking, duration_ms, refs, created_at FROM prj_messages;
        DROP TABLE prj_messages;
        ALTER TABLE prj_messages_new RENAME TO prj_messages;
      `);
    })();
    getDb().exec('PRAGMA foreign_keys=ON');
    const broken = getDb().prepare('PRAGMA foreign_key_check').all() as any[];
    const orphans = (getDb().prepare('SELECT COUNT(*) c FROM prj_messages WHERE session_id NOT IN (SELECT session_id FROM prj_sessions)').get() as any).c;
    logger.info('[DB] prj_sessions 主键迁移完成：外键异常 %d 条，孤儿消息 %d 条（备份在 qihang-ai-desktop.db.pre-session-key）', broken.length, orphans);
  } catch (e: any) {
    try { getDb().exec('PRAGMA foreign_keys=ON'); } catch {}
    logger.error('[DB] prj_sessions 主键迁移失败，库保持原样（备份在 qihang-ai-desktop.db.pre-session-key）: %s', e.message);
  }
}

// ========== Helpers ==========

function q<T = any>(sql: string, ...params: any[]): T[] {
  try {
    const stmt = getDb().prepare(sql);
    return (params.length ? stmt.all(...params) : stmt.all()) as T[];
  } catch (e: any) {
    logger.error('[DB] SQL error: %s | SQL: %s', e.message, sql.slice(0, 200));
    throw e;
  }
}

function qOne<T = any>(sql: string, ...params: any[]): T | null {
  const rows = q<T>(sql, ...params);
  return rows.length ? rows[0] : null;
}

function run(sql: string, ...params: any[]) {
  try { getDb().prepare(sql).run(...params); }
  catch (e: any) { logger.error('[DB] SQL error: %s | SQL: %s', e.message, sql.slice(0, 200)); throw e; }
}

/** 执行 INSERT 并返回自增主键（避免按名字回查撞重名） */
function runInsertId(sql: string, ...params: any[]): number {
  try { return Number(getDb().prepare(sql).run(...params).lastInsertRowid); }
  catch (e: any) { logger.error('[DB] SQL error: %s | SQL: %s', e.message, sql.slice(0, 200)); throw e; }
}

/**
 * 事务执行器：把一批写语句合并成一次提交。
 *
 * 为什么需要：run() 每调用一次都是独立事务（自动提交），每条语句都要单独 WAL fsync。
 * 批量写库时（几百个文件级 upsert）逐条提交会把主进程堵住数秒——窗口显示被推迟，
 * 渲染层 IPC 排队，用户看到的就是「打开就卡住」。
 * 实测（2026-12-18，476 个文件重索引）：逐条提交 6966ms → 单事务 86ms。
 * 注意：回调必须同步（better-sqlite3 不支持异步事务）。
 */
function transaction<T>(fn: () => T): T {
  // better-sqlite3 的 transaction() 有多个重载，泛型回调会匹配到返回 void 的那个，
  // 这里显式取 runner 再调用（类型层面只做一次断言，运行行为不变）。
  const runner = (getDb().transaction as any)(fn) as () => T;
  return runner();
}

function runRaw(sql: string, params: any[]) {
  run(sql, ...(params || []));
}

function save() {}

function close() {
  if (db) { try { db.close(); } catch {} db = null; }
}

// ========== Projects（项目：本地目录，笔记库也是项目） ==========
const project = {
  list: (type?) => {
    if (type) return q('SELECT * FROM prj_projects WHERE type = ? ORDER BY sort_order ASC, created_at DESC', type);
    // 不带 type = 旧语义的「项目」（笔记库类）。工作区（type='code'，「项目」一级模块登记的真实代码目录）
    // 不在内：存量调用方（飞书路由、移动端网关、概览扫描、AI 任务工具）都按「项目 = 笔记库」写，
    // 默认带上工作区会让它们在登记之后被动改变行为。要工作区请显式 list('code')。
    return q("SELECT * FROM prj_projects WHERE IFNULL(type, 'note') <> 'code' ORDER BY sort_order ASC, created_at DESC");
  },
  get: (id) => qOne('SELECT * FROM prj_projects WHERE id = ?', id),
  getDefault: () => qOne('SELECT * FROM prj_projects WHERE is_default = 1'),
  setDefault: (id) => {
    run('UPDATE prj_projects SET is_default = 0 WHERE is_default = 1');
    if (id) run('UPDATE prj_projects SET is_default = 1 WHERE id = ?', id);
  },
  add: (name, type, dir, description, defaultBranch) => {
    const t = type || 'note';
    const id = runInsertId('INSERT INTO prj_projects (name, type, dir, description, default_branch) VALUES (?, ?, ?, ?, ?)',
      name, t, dir || '', description || '', defaultBranch || '');
    return { id, name, type: t };
  },
  update: (id, data) => {
    const fields: any[] = []; const params: any[] = [];
    if (data.name !== undefined) { fields.push('name = ?'); params.push(data.name); }
    if (data.type !== undefined) { fields.push('type = ?'); params.push(data.type); }
    if (data.dir !== undefined) { fields.push('dir = ?'); params.push(data.dir); }
    if (data.description !== undefined) { fields.push('description = ?'); params.push(data.description); }
    if (data.default_branch !== undefined) { fields.push('default_branch = ?'); params.push(data.default_branch); }
    if (data.is_default !== undefined) { fields.push('is_default = ?'); params.push(data.is_default ? 1 : 0); }
    if (data.sort_order !== undefined) { fields.push('sort_order = ?'); params.push(data.sort_order); }
    if (data.auto_report !== undefined) { fields.push('auto_report = ?'); params.push(data.auto_report ? 1 : 0); }
    if (data.labels !== undefined) { fields.push('labels = ?'); params.push(data.labels); }
    if (data.dir_settings !== undefined) { fields.push('dir_settings = ?'); params.push(data.dir_settings); }
    if (data.ignore_dirs !== undefined) { fields.push('ignore_dirs = ?'); params.push(data.ignore_dirs); }
    if (data.ignore_files !== undefined) { fields.push('ignore_files = ?'); params.push(data.ignore_files); }
    // 工作区（type='code'）：别名 / 目录列表，均为 JSON 数组字符串（见 services/workspace.ts）
    if (data.aliases !== undefined) { fields.push('aliases = ?'); params.push(data.aliases); }
    if (data.dirs !== undefined) { fields.push('dirs = ?'); params.push(data.dirs); }
    if (data.sync_key !== undefined) { fields.push('sync_key = ?'); params.push(data.sync_key); }
    if (fields.length) {
      fields.push("updated_at = datetime('now', '+8 hours')");
      params.push(id);
      run(`UPDATE prj_projects SET ${fields.join(', ')} WHERE id = ?`, ...params);
    }
  },
  /**
   * 解除工作区登记：只删登记行（type='code'），不动任何会话——
   * 与 remove() 不同，那个是旧的多项目语义（连会话和消息一起删）；这里遵循「只增不删」。
   */
  removeWorkspace: (id) => {
    run("DELETE FROM prj_projects WHERE id = ? AND type = 'code'", id);
  },
  remove: (id) => {
    let sessions: any[] = [];
    try { sessions = q('SELECT session_id FROM prj_sessions WHERE project_id = ?', id); } catch {}
    for (const s of sessions) {
      run('DELETE FROM prj_messages WHERE session_id = ?', s.session_id);
    }
    run('DELETE FROM prj_sessions WHERE project_id = ?', id);
    run('DELETE FROM prj_projects WHERE id = ?', id);
  },
};

// ========== Sessions & Messages ==========
const chat = {
  sessions: (projectId, limit?, offset?) => {
    try {
      const pid = (projectId !== null && projectId !== undefined && projectId !== '') ? Number(projectId) : NaN;
      const page = (limit !== undefined && Number(limit) > 0)
        ? ` LIMIT ${Math.trunc(Number(limit))} OFFSET ${Math.max(0, Math.trunc(Number(offset) || 0))}`
        : '';
      // 统一收件箱含项目对话（mode='project'）：新建对话选了项目 / 项目页发起的项目对话都在这里带「项目」徽标展示；
      // 项目页时间线仍由 projectConversations 单独查询，两者指向同一批会话。
      if (Number.isFinite(pid)) return q(`SELECT s.*, (SELECT content FROM prj_messages WHERE session_id = s.session_id ORDER BY id DESC LIMIT 1) as last_message FROM prj_sessions s WHERE s.project_id = ? ORDER BY s.updated_at DESC${page}`, Math.trunc(pid));
      return q(`SELECT s.*, (SELECT content FROM prj_messages WHERE session_id = s.session_id ORDER BY id DESC LIMIT 1) as last_message FROM prj_sessions s ORDER BY s.updated_at DESC${page}`);
    } catch { return []; }
  },
  sessionsBySource: (source, projectId) => {
    try {
      const pid = (projectId !== null && projectId !== undefined && projectId !== '') ? Number(projectId) : NaN;
      // 统一收件箱包含项目对话（mode='project'），见 sessions() 说明
      if (Number.isFinite(pid)) return q(`SELECT s.*, (SELECT COUNT(*) FROM prj_messages WHERE session_id = s.session_id) as msg_count, (SELECT content FROM prj_messages WHERE session_id = s.session_id ORDER BY id DESC LIMIT 1) as last_message FROM prj_sessions s WHERE s.source = ? AND s.project_id = ? ORDER BY updated_at DESC`, source, Math.trunc(pid));
      return q(`SELECT s.*, (SELECT COUNT(*) FROM prj_messages WHERE session_id = s.session_id) as msg_count, (SELECT content FROM prj_messages WHERE session_id = s.session_id ORDER BY id DESC LIMIT 1) as last_message FROM prj_sessions s WHERE s.source = ? ORDER BY updated_at DESC`, source);
    } catch { return []; }
  },
  createSession: (id, projectId, title, mode, agent, source, originChatId?) => {
    // project_id 可能传入 'notesdir' 等字符串哨兵值（飞书场景），INT 列只存合法数字
    const n = (projectId === null || projectId === undefined) ? NaN : Number(projectId);
    const pid = Number.isFinite(n) ? Math.trunc(n) : null;
    const existing = qOne('SELECT * FROM prj_sessions WHERE session_id = ?', id);
    if (existing) return existing;
    run("INSERT INTO prj_sessions (session_id, source, title, mode, project_id, active_agent, origin_chat_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, source || 'ui', title || '新对话', mode || 'general', pid, agent || 'pi', originChatId || '');
    return qOne('SELECT * FROM prj_sessions WHERE session_id = ?', id);
  },
  getSession: (id) => qOne('SELECT * FROM prj_sessions WHERE session_id = ?', id),
  deleteSession: (sessionId) => {
    run('DELETE FROM prj_messages WHERE session_id = ?', sessionId);
    run('DELETE FROM prj_sessions WHERE session_id = ?', sessionId);
  },
  updateSessionTitle: (id, title) => {
    run("UPDATE prj_sessions SET title = ?, updated_at = datetime('now', '+8 hours') WHERE session_id = ?", title, id);
  },
  updateSessionAgent: (id, agent) => {
    run("UPDATE prj_sessions SET active_agent = ?, updated_at = datetime('now', '+8 hours') WHERE session_id = ?", agent, id);
  },
  updateSessionProject: (id, projectId) => {
    const n = (projectId === null || projectId === undefined || projectId === '') ? NaN : Number(projectId);
    const pid = Number.isFinite(n) ? Math.trunc(n) : null;
    run("UPDATE prj_sessions SET project_id = ?, updated_at = datetime('now', '+8 hours') WHERE session_id = ?", pid, id);
  },
  updateSessionModel: (id, modelId) => {
    run("UPDATE prj_sessions SET model_id = ?, updated_at = datetime('now', '+8 hours') WHERE session_id = ?", modelId || '', id);
  },
  /** 某来源的最近一条会话；带 originChatId 时本会话（群/私聊）优先、无锚点的旧会话全局兜底 */
  latestBySource: (source, originChatId?) => {
    try {
      const chatId = String(originChatId || '');
      if (chatId) {
        return qOne(
          `SELECT * FROM prj_sessions
           WHERE source = ? AND (IFNULL(origin_chat_id, '') = '' OR origin_chat_id = ?)
           ORDER BY (CASE WHEN IFNULL(origin_chat_id, '') = ? THEN 0 ELSE 1 END), updated_at DESC
           LIMIT 1`,
          source, chatId, chatId
        );
      }
      return qOne('SELECT * FROM prj_sessions WHERE source = ? ORDER BY updated_at DESC LIMIT 1', source);
    } catch { return null; }
  },
  messages: (sessionId) => {
    const rows = q("SELECT * FROM prj_messages WHERE session_id = ? ORDER BY id", sessionId);
    return rows.map(r => {
      let refs: any[] = [];
      if (r.refs) { try { const v = JSON.parse(r.refs); if (Array.isArray(v)) refs = v; } catch { /* 旧数据 / 脏数据按空处理 */ } }
      return { ...r, images: r.images ? JSON.parse(r.images) : null, refs };
    });
  },
  /** 项目对话历史检索：在某个工作区的全部应用内 / 飞书项目对话消息里按关键词找相关片段（排除当前会话） */
  searchProjectMessages: (projectId, keywords, excludeSessionId, limit = 120) => {
    try {
      const pid = Math.trunc(Number(projectId));
      const kws = (keywords || []).map(k => String(k || '').trim()).filter(k => k.length >= 2);
      if (!Number.isFinite(pid) || pid <= 0 || !kws.length) return [];
      const like = (k: string) => `%${k.replace(/[!%_]/g, (c) => '!' + c)}%`;
      let sql = `SELECT m.id, m.session_id, m.role, m.content, m.created_at, s.title, s.source, s.updated_at
        FROM prj_messages m JOIN prj_sessions s ON s.session_id = m.session_id
        WHERE s.project_id = ? AND IFNULL(s.mode, '') = 'project' AND m.content <> ''`;
      const params: any[] = [pid];
      if (excludeSessionId) { sql += ' AND m.session_id <> ?'; params.push(String(excludeSessionId)); }
      sql += ` AND (${kws.map(() => "m.content LIKE ? ESCAPE '!'").join(' OR ')}) ORDER BY m.id DESC LIMIT ?`;
      params.push(...kws.map(like), Math.min(Math.max(Number(limit) || 120, 1), 300));
      return q(sql, ...params);
    } catch { return []; }
  },
  /** 「项目」一级模块的「项目对话」：挂在 type='code' 工作区（project_id）上、mode='project' 的会话。
   *  带回首条用户消息、最后一条助手回复（作时间线副标题）与消息数，供 workspace.ts 并进项目时间线 */
  projectConversations: (projectId) => {
    try {
      return q(`SELECT s.session_id, s.title, s.source, s.active_agent, s.created_at, s.updated_at,
        (SELECT COUNT(*) FROM prj_messages m WHERE m.session_id = s.session_id) AS msg_count,
        (SELECT content FROM prj_messages m WHERE m.session_id = s.session_id AND m.role = 'user' ORDER BY m.id ASC LIMIT 1) AS first_user,
        (SELECT content FROM prj_messages m WHERE m.session_id = s.session_id AND m.role = 'assistant' AND content <> '' ORDER BY m.id DESC LIMIT 1) AS last_assistant
        FROM prj_sessions s WHERE s.project_id = ? AND s.mode = 'project' ORDER BY s.updated_at DESC`, Math.trunc(Number(projectId)));
    } catch { return []; }
  },
  // ===== 受管智能体会话（Claude Code / DSH）统一入库：和普通对话同存 prj_sessions / prj_messages =====
  /** 按 cwd 匹配已登记工作区（prj_projects type='code'），取目录前缀最长匹配 */
  resolveWorkspaceIdByCwd: (cwd: string): number | null => {
    try {
      const norm = (p: any) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const c = norm(cwd);
      if (!c) return null;
      const rows = q("SELECT id, dir, dirs FROM prj_projects WHERE type = 'code'") as any[];
      let best = 0;
      let bestLen = -1;
      for (const r of rows || []) {
        const list: string[] = [];
        const raw = String(r.dirs || '').trim();
        if (raw) {
          let arr: any = raw;
          if (raw.startsWith('[')) { try { arr = JSON.parse(raw); } catch { arr = []; } }
          else arr = raw.split(/[\n,，;；]+/);
          if (Array.isArray(arr)) for (const x of arr) list.push(String(x || ''));
        }
        if (r.dir) list.push(String(r.dir));
        for (const d of list) {
          const nd = norm(d);
          if (nd && (c === nd || c.startsWith(nd + '/'))) {
            if (nd.length > bestLen) { bestLen = nd.length; best = Number(r.id) || 0; }
          }
        }
      }
      return best || null;
    } catch { return null; }
  },
  /** 受管会话写入 prj_sessions（已存在则更新标题 / 工作区 / 智能体），mode 固定 project 归入工作区对话 */
  upsertManagedSession: (input: { id: string; title?: string; cwd?: string; agent?: string; updatedAt?: string }) => {
    try {
      const id = String(input?.id || '');
      if (!id) return;
      const agent = String(input?.agent || 'claude');
      const title = String(input?.title || '').trim() || 'AI 对话';
      const pid = chat.resolveWorkspaceIdByCwd(String(input?.cwd || ''));
      const at = String(input?.updatedAt || '').trim();
      const existing = qOne<any>('SELECT session_id FROM prj_sessions WHERE session_id = ?', id);
      if (existing) {
        run(
          `UPDATE prj_sessions SET title = CASE WHEN IFNULL(title, '') IN ('', '新对话', '新任务') THEN ? ELSE title END,
             mode = 'project', active_agent = ?, project_id = COALESCE(?, project_id),
             updated_at = ${at ? '?' : "datetime('now', '+8 hours')"} WHERE session_id = ?`,
          ...(at ? [title, agent, pid, at, id] : [title, agent, pid, id]),
        );
      } else {
        run(
          at
            ? "INSERT INTO prj_sessions (session_id, source, title, mode, project_id, active_agent, updated_at) VALUES (?, 'ui', ?, 'project', ?, ?, ?)"
            : "INSERT INTO prj_sessions (session_id, source, title, mode, project_id, active_agent) VALUES (?, 'ui', ?, 'project', ?, ?)",
          ...(at ? [id, title, pid, agent, at] : [id, title, pid, agent]),
        );
      }
    } catch (e: any) {
      logger.warn('[DB] 写入受管会话失败: %s', e?.message || e);
    }
  },
  /** 受管会话转录 → prj_messages 整表替换（user / assistant 分组后的消息）；updatedAt 为空时按当前时间刷新活跃时间 */
  replaceManagedMessages: (sessionId: string, msgs: Array<{ role: string; content: string; thinking?: string; images?: any[] }>, updatedAt?: string) => {
    try {
      const id = String(sessionId || '');
      if (!id) return;
      const existing = qOne<any>('SELECT session_id FROM prj_sessions WHERE session_id = ?', id);
      if (!existing) return;
      run('DELETE FROM prj_messages WHERE session_id = ?', id);
      for (const m of msgs || []) {
        const role = m.role === 'user' ? 'user' : 'assistant';
        run(
          "INSERT INTO prj_messages (session_id, role, content, mode, images, thinking) VALUES (?, ?, ?, 'project', ?, ?)",
          id, role, String(m.content || ''), m.images && m.images.length ? JSON.stringify(m.images) : null, String(m.thinking || ''),
        );
      }
      const at = String(updatedAt || '').trim();
      if (at) run('UPDATE prj_sessions SET updated_at = ? WHERE session_id = ?', at, id);
      else run("UPDATE prj_sessions SET updated_at = datetime('now', '+8 hours') WHERE session_id = ?", id);
    } catch (e: any) {
      logger.warn('[DB] 写入受管会话消息失败: %s', e?.message || e);
    }
  },
  addMessage: (sessionId, role, content, mode?, images?, thinking?, durationMs?, refs?) => {
    const imagesJson = images?.length ? JSON.stringify(images) : null;
    // refs：项目对话里本轮 AI 参考过的历史记录（数组），随助手消息一起入库，刷新页面后仍能点开
    const refsJson = Array.isArray(refs) && refs.length ? JSON.stringify(refs) : '';
    run("INSERT INTO prj_messages (session_id, role, content, mode, images, thinking, duration_ms, refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", sessionId, role, content, mode || 'general', imagesJson, thinking || '', Math.max(0, Math.round(Number(durationMs) || 0)), refsJson);
    run("UPDATE prj_sessions SET updated_at = datetime('now', '+8 hours') WHERE session_id = ?", sessionId);
  },
};

// ========== AI 任务（挂在笔记库下） ==========
const task = {
  // 任务列表（仅定时/循环任务）。待办已独立到 plan_todos（见 todo 对象），不再存 plan_tasks；
  // 这里保留 trigger_type != 'manual' 过滤作为防御（历史库若仍有残留 manual 行则排除）。
  list: (status?: string) => {
    if (status) return q("SELECT * FROM plan_tasks WHERE status = ? AND IFNULL(task_type, '') != 'coding' AND IFNULL(trigger_type, '') != 'manual' ORDER BY created_at DESC", status);
    return q("SELECT * FROM plan_tasks WHERE IFNULL(task_type, '') != 'coding' AND IFNULL(trigger_type, '') != 'manual' ORDER BY created_at DESC");
  },
  get: (id: number) => qOne('SELECT * FROM plan_tasks WHERE id = ?', id),
  add: (data: any) => {
    const pid = (data.project_id !== null && data.project_id !== undefined && data.project_id !== '') ? (Number.isFinite(Number(data.project_id)) ? Math.trunc(Number(data.project_id)) : null) : null;
    run('INSERT INTO plan_tasks (title, prompt, description, priority, status, task_type, project_id, trigger_type, scheduled_start, cycle_type, cycle_value, cycle_time, cycle_end, output_type, output_target, notify_feishu, model, session_id, source, dataset_id, record_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      data.title, data.prompt || '', data.description || '', data.priority || 'mid', data.status || 'pending',
      data.task_type || '', pid,
      data.trigger_type || '', data.scheduled_start || '', data.cycle_type || '', data.cycle_value || '',
      data.cycle_time || '', data.cycle_end || '', data.output_type || '', data.output_target || '',
      data.notify_feishu ? 1 : 0, data.model || '', data.session_id || '', data.source || '', data.dataset_id || '', data.record_id || '');
    const r = qOne<{id: number}>('SELECT id FROM plan_tasks ORDER BY id DESC LIMIT 1');
    return { id: r!.id };
  },
  update: (id: number, data: any) => {
    const fields: any[] = []; const params: any[] = [];
    if (data.title !== undefined) { fields.push('title = ?'); params.push(data.title); }
    if (data.prompt !== undefined) { fields.push('prompt = ?'); params.push(data.prompt); }
    if (data.description !== undefined) { fields.push('description = ?'); params.push(data.description); }
    if (data.priority !== undefined) { fields.push('priority = ?'); params.push(data.priority); }
    if (data.status !== undefined) { fields.push('status = ?'); params.push(data.status); }
    if (data.task_type !== undefined) { fields.push('task_type = ?'); params.push(data.task_type); }
    if (data.project_id !== undefined) {
        const v = (data.project_id === null || data.project_id === undefined || data.project_id === '') ? null : (Number.isFinite(Number(data.project_id)) ? Math.trunc(Number(data.project_id)) : null);
        fields.push('project_id = ?'); params.push(v);
      }
    if (data.trigger_type !== undefined) { fields.push('trigger_type = ?'); params.push(data.trigger_type); }
    if (data.scheduled_start !== undefined) { fields.push('scheduled_start = ?'); params.push(data.scheduled_start); }
    if (data.cycle_type !== undefined) { fields.push('cycle_type = ?'); params.push(data.cycle_type); }
    if (data.cycle_value !== undefined) { fields.push('cycle_value = ?'); params.push(data.cycle_value); }
    if (data.cycle_time !== undefined) { fields.push('cycle_time = ?'); params.push(data.cycle_time); }
    if (data.cycle_end !== undefined) { fields.push('cycle_end = ?'); params.push(data.cycle_end); }
    if (data.output_type !== undefined) { fields.push('output_type = ?'); params.push(data.output_type); }
    if (data.output_target !== undefined) { fields.push('output_target = ?'); params.push(data.output_target); }
    if (data.notify_feishu !== undefined) { fields.push('notify_feishu = ?'); params.push(data.notify_feishu ? 1 : 0); }
    if (data.model !== undefined) { fields.push('model = ?'); params.push(data.model); }
    if (data.session_id !== undefined) { fields.push('session_id = ?'); params.push(data.session_id); }
    if (data.source !== undefined) { fields.push('source = ?'); params.push(data.source); }
    if (data.dataset_id !== undefined) { fields.push('dataset_id = ?'); params.push(data.dataset_id); }
    if (data.record_id !== undefined) { fields.push('record_id = ?'); params.push(data.record_id); }
    if (data.last_result !== undefined) { fields.push('last_result = ?'); params.push(data.last_result); }
    if (data.last_run_at !== undefined) { fields.push('last_run_at = ?'); params.push(data.last_run_at); }
    if (data.last_status !== undefined) { fields.push('last_status = ?'); params.push(data.last_status); }
    if (data.last_note !== undefined) { fields.push('last_note = ?'); params.push(data.last_note); }
    if (data.last_cycle_run !== undefined) { fields.push('last_cycle_run = ?'); params.push(data.last_cycle_run); }
    if (fields.length) { fields.push("updated_at = datetime('now', '+8 hours')"); params.push(id); run(`UPDATE plan_tasks SET ${fields.join(', ')} WHERE id = ?`, ...params); }
  },
  remove: (id: number, keepSession = false) => {
    const t = qOne<{session_id: string}>('SELECT session_id FROM plan_tasks WHERE id = ?', id);
    if (t && t.session_id && !keepSession) {
      run('DELETE FROM prj_messages WHERE session_id = ?', t.session_id);
      run('DELETE FROM prj_sessions WHERE session_id = ?', t.session_id);
    }
    run('DELETE FROM plan_executions WHERE task_id = ?', id);
    run('DELETE FROM plan_tasks WHERE id = ?', id);
  },
  // 可调度的任务（定时 + 循环），用于恢复调度
  schedulable: () => q("SELECT * FROM plan_tasks WHERE status IN ('pending', 'in_progress') AND IFNULL(task_type, '') != 'coding'"),
  listByProject: (projectId: number) => q('SELECT * FROM plan_tasks WHERE project_id = ? ORDER BY created_at DESC', projectId),
};

// ========== 飞书会话 → 项目 绑定 ==========
const feishuContext = {
  get: (chatId: string) => qOne('SELECT * FROM feishu_contexts WHERE chat_id = ?', chatId),
  set: (chatId: string, chatType: string, projectId: number) => {
    run(
      `INSERT INTO feishu_contexts (chat_id, chat_type, project_id, updated_at)
       VALUES (?, ?, ?, datetime('now', '+8 hours'))
       ON CONFLICT(chat_id) DO UPDATE SET
         chat_type = excluded.chat_type,
         project_id = excluded.project_id,
         updated_at = excluded.updated_at`,
      chatId, chatType || '', projectId
    );
  },
  remove: (chatId: string) => run('DELETE FROM feishu_contexts WHERE chat_id = ?', chatId),
  list: () => q('SELECT * FROM feishu_contexts ORDER BY updated_at DESC'),
};

// ========== 任务执行记录 ==========
const taskExecution = {
  add: (data: any) => {
    run('INSERT INTO plan_executions (task_id, task_title, status, trigger_type, start_time, end_time, log_text, result_text, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      data.task_id || null, data.task_title || '', data.status || 'QUEUED', data.trigger_type || '',
      data.start_time || '', data.end_time || '', data.log_text || '', data.result_text || '', data.error_message || '');
    const r = qOne<{id: number}>('SELECT id FROM plan_executions ORDER BY id DESC LIMIT 1');
    return r ? r.id : null;
  },
  update: (id: number, data: any) => {
    const fields: any[] = []; const params: any[] = [];
    if (data.status !== undefined) { fields.push('status = ?'); params.push(data.status); }
    if (data.start_time !== undefined) { fields.push('start_time = ?'); params.push(data.start_time); }
    if (data.end_time !== undefined) { fields.push('end_time = ?'); params.push(data.end_time); }
    if (data.log_text !== undefined) { fields.push('log_text = ?'); params.push(data.log_text); }
    if (data.result_text !== undefined) { fields.push('result_text = ?'); params.push(data.result_text); }
    if (data.error_message !== undefined) { fields.push('error_message = ?'); params.push(data.error_message); }
    if (fields.length) { params.push(id); run(`UPDATE plan_executions SET ${fields.join(', ')} WHERE id = ?`, ...params); }
  },
  list: (page = 1, pageSize = 20) => {
    const offset = Math.max(0, (page - 1) * pageSize);
    const total = (qOne<{c: number}>('SELECT COUNT(*) as c FROM plan_executions') || {}).c || 0;
    const rows = q('SELECT * FROM plan_executions ORDER BY id DESC LIMIT ? OFFSET ?', pageSize, offset);
    return { total, rows };
  },
  listByTask: (taskId: number, limit = 20) => q('SELECT * FROM plan_executions WHERE task_id = ? ORDER BY id DESC LIMIT ?', taskId, limit),
  get: (id: number) => qOne('SELECT * FROM plan_executions WHERE id = ?', id),
};

export { getDb, close, q, qOne, run, runInsertId, runRaw, transaction, save, project, chat, task, taskExecution, feishuContext };
