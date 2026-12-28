/**
 * 数据库服务（database.ts）
 *
 * 本地 SQLite（better-sqlite3）单存储：会话、项目、提醒、任务、工单（tickets）、
 * 工具历史、知识库索引全部保存在用户主目录 .qihang-ai-desktop 下。
 * （2026-11-21：data_center 三层与 plan_todos 退役——工单迁入 tickets 专表、
 * 待办并入 tickets（类型='待办'），见 migrateDataCenterToTickets / migrateTodosIntoTickets；
 * 2026-12-18：ai_analysis 退役——写入方全部下线，直接 DROP，见 initSchema 注释）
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
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 工单（事项体系唯一实体表，2026-11-21 从 data_center_datasets/records 迁入）：
    -- 10 个核心字段用中文列名（SELECT * 出来即消费方熟悉的中文键对象，零映射层），
    -- 用户自定义字段统一进 extra_json（读路径合并、写路径拆分，见 services/tickets.ts）
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      "标题" TEXT DEFAULT '',
      "类型" TEXT DEFAULT '',
      "来源" TEXT DEFAULT '',
      "项目" TEXT DEFAULT '',
      "新建人" TEXT DEFAULT '',
      "处理人" TEXT DEFAULT '',
      "内容" TEXT DEFAULT '',
      "备注" TEXT DEFAULT '',
      "状态" TEXT DEFAULT '待处理',
      "承诺时间" TEXT DEFAULT '',
      "处理时间" TEXT DEFAULT '',
      "完结时间" TEXT DEFAULT '',
      extra_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 工单枚举/字段定义（单行）：schema_json 结构与迁移前的 datasets.schema_json 完全相同
    -- （fields/statusOptions/terminalStatuses/typeOptions/sourceOptions），事项页工单设置读写它
    CREATE TABLE IF NOT EXISTS ticket_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      schema_json TEXT DEFAULT '{}',
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 工单 → 笔记库正本文件的映射（相对笔记库根，笔记库换位置也不失效）
    -- 2026-12-18 起工单正本在笔记库 md（qihang-work/工单/），tickets 表是其本机索引；
    -- sync_mark 记上次写入/回填时文件内容的 sha1：指纹一致 → 文件没动过，扫描直接跳过
    CREATE TABLE IF NOT EXISTS ticket_note_files (
      ticket_id INTEGER PRIMARY KEY,
      rel_path TEXT DEFAULT '',
      sync_mark TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 原始需求（需求 → 工单 → 跟进 的上游实体）：
    -- original_md 是笔记库文件的快照（权威仍是文件），analyze_md 是 AI 整理后的需求（DB 是唯一权威）；
    -- status/progress 由派生工单聚合（只读），pipeline_stage/pipeline_state 是流水线跑到哪（机器视角）
    CREATE TABLE IF NOT EXISTS requirements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER DEFAULT 0,
      title TEXT DEFAULT '',
      project TEXT DEFAULT '',
      note_project TEXT DEFAULT '',
      note_file TEXT DEFAULT '',
      customer TEXT DEFAULT '',
      source TEXT DEFAULT '',
      requester TEXT DEFAULT '',
      original_md TEXT DEFAULT '',
      analyze_md TEXT DEFAULT '',
      status TEXT DEFAULT '新建',
      progress INTEGER DEFAULT 0,
      pipeline_stage TEXT DEFAULT 'registered',
      pipeline_state TEXT DEFAULT 'pending',
      next_action TEXT DEFAULT '',
      last_error TEXT DEFAULT '',
      auto_created INTEGER DEFAULT 0,
      batch TEXT DEFAULT '',
      analyze_at TEXT DEFAULT '',
      closed_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_requirements_status ON requirements(status);
    CREATE INDEX IF NOT EXISTS idx_requirements_project ON requirements(project);
    CREATE INDEX IF NOT EXISTS idx_requirements_pipeline ON requirements(pipeline_state, pipeline_stage);

    -- 需求 ↔ 工单（独立关联表：工单表单怎么改都不会丢；一张工单只能来自一条需求）
    CREATE TABLE IF NOT EXISTS requirement_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requirement_id INTEGER NOT NULL,
      ticket_id INTEGER NOT NULL,
      item TEXT DEFAULT '',
      snippet TEXT DEFAULT '',
      images_json TEXT DEFAULT '[]',
      progress INTEGER DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uk_req_ticket ON requirement_tickets(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_req_ticket_req ON requirement_tickets(requirement_id);

    -- 需求流转事件（登记/整理/建单/分配/状态变化/关闭），只追加不改
    CREATE TABLE IF NOT EXISTS requirement_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requirement_id INTEGER NOT NULL,
      event TEXT DEFAULT '',
      from_status TEXT DEFAULT '',
      to_status TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_req_events_req ON requirement_events(requirement_id);

    -- 自动分配规则（项目默认处理人放 ticket_settings.projectHandlers，这里放模块/关键词级）
    CREATE TABLE IF NOT EXISTS ticket_assign_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_type TEXT DEFAULT 'module',
      match_value TEXT DEFAULT '',
      handler_name TEXT DEFAULT '',
      priority INTEGER DEFAULT 100,
      enabled INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    CREATE TABLE IF NOT EXISTS plan_reminders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      message TEXT DEFAULT '',
      type TEXT NOT NULL,
      time TEXT DEFAULT '09:00',
      date TEXT DEFAULT '',
      day_of_week INTEGER DEFAULT 0,
      day_of_month INTEGER DEFAULT 1,
      month_day TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      last_triggered TEXT DEFAULT '',
      project_id INTEGER DEFAULT NULL,
      notify_feishu INTEGER DEFAULT 1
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
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 工单处理记录：新建/状态变化/流转的流水（工单的记录级日志）
    CREATE TABLE IF NOT EXISTS ticket_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER,
      action TEXT DEFAULT '',
      field TEXT DEFAULT '',
      from_value TEXT DEFAULT '',
      to_value TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_logs_record ON ticket_logs(record_id);

    -- 工单 ↔ 待办工单 关联（一单可拆多条待办；待办本身是 tickets 表里 类型='待办' 的行）
    CREATE TABLE IF NOT EXISTS ticket_todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER,
      todo_id INTEGER,
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_todos_record ON ticket_todos(record_id);
    CREATE INDEX IF NOT EXISTS idx_ticket_todos_todo ON ticket_todos(todo_id);

    -- 处理人节点：人=名字+webhook一体；流转/指派到该节点时触发通知到其 url
    -- （保留表名兼容旧库；新版本用户体系统一走 app_users，旧行由 users.migrateUsers 迁入）
    CREATE TABLE IF NOT EXISTS ticket_handlers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      webhook_url TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      remark TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );

    -- 统一用户表：飞书身份（open_id）、工单处理人/指派通知（webhook_url）、角色权限
    CREATE TABLE IF NOT EXISTS app_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      feishu_open_id TEXT DEFAULT '',
      webhook_url TEXT DEFAULT '',
      role TEXT DEFAULT 'member',
      enabled INTEGER DEFAULT 1,
      remark TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_app_users_open_id ON app_users(feishu_open_id);

    -- 流转节点实例：一次状态变更一行，工单的完整生命周期账本（可回放/审计）
    CREATE TABLE IF NOT EXISTS ticket_flow_nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_id INTEGER NOT NULL,
      node_index INTEGER NOT NULL DEFAULT 1,
      status TEXT DEFAULT '',
      handler_name TEXT DEFAULT '',
      handler_id INTEGER,
      entered_at TEXT DEFAULT (datetime('now', '+8 hours')),
      exited_at TEXT,
      duration_minutes INTEGER,
      result TEXT DEFAULT '',
      result_kind TEXT DEFAULT '',
      trigger TEXT DEFAULT '',
      notified INTEGER DEFAULT 0,
      notify_error TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_flow_nodes_record ON ticket_flow_nodes(record_id, node_index);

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

    CREATE TABLE IF NOT EXISTS ai_tools_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool TEXT NOT NULL,
      name TEXT DEFAULT '',
      params TEXT DEFAULT '',
      result TEXT DEFAULT '',
      result_type TEXT DEFAULT 'text',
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

    -- 记忆 MCP 全局活动时间线（迁移自 mcp4j/ProjectMemory）：
    -- 记忆正文全部落笔记库 md（项目记忆/过程记忆/用户记忆），SQLite 只留这张活动时间线；
    -- pm_entries（随手记/交接摘要）已废弃——2026-12-18 一次性导出到 qihang-work/过程记忆/ 后删表
    CREATE TABLE IF NOT EXISTS pm_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_path TEXT NOT NULL,
      project TEXT DEFAULT '',
      agent TEXT DEFAULT '',
      done TEXT DEFAULT '',
      next TEXT DEFAULT '',
      ts TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_pm_activity_root ON pm_activity(root_path, id);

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

    -- 工作项（一件事的上下文容器）：工单、笔记、对话、开发会话通过通用关联表挂在它下面。
    CREATE TABLE IF NOT EXISTS work_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      goal TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      next_action TEXT DEFAULT '',
      workspace_id INTEGER DEFAULT NULL,
      project_name TEXT DEFAULT '',
      owner TEXT DEFAULT '',
      due TEXT DEFAULT '',
      note_rel TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours'))
    );
    CREATE INDEX IF NOT EXISTS idx_work_items_status ON work_items(status, updated_at);

    -- 通用关联：对象本身仍是正本，这里只记「谁属于哪件事、扮演什么角色」。
    CREATE TABLE IF NOT EXISTS work_item_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_item_id INTEGER NOT NULL,
      entity_type TEXT NOT NULL DEFAULT '',
      entity_ref TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'related',
      title TEXT DEFAULT '',
      created_by TEXT DEFAULT 'user',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      UNIQUE(work_item_id, entity_type, entity_ref)
    );
    CREATE INDEX IF NOT EXISTS idx_work_item_links_entity ON work_item_links(entity_type, entity_ref);
    CREATE INDEX IF NOT EXISTS idx_work_item_links_item ON work_item_links(work_item_id);

    -- 开发执行关系：比普通关联多一份结构化上下文与结果；消息正文仍由 agent_run_sessions / entries 保存。
    CREATE TABLE IF NOT EXISTS work_item_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_item_id INTEGER NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      workspace_id INTEGER DEFAULT NULL,
      title TEXT DEFAULT '',
      goal TEXT DEFAULT '',
      context_text TEXT DEFAULT '',
      status TEXT DEFAULT 'starting',
      result_summary TEXT DEFAULT '',
      result_text TEXT DEFAULT '',
      error TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours')),
      ended_at TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_work_item_runs_item ON work_item_runs(work_item_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_work_item_runs_run ON work_item_runs(run_id);

  `);
  // ai_analysis 表已废弃（2026-12-18）：写入方全部下线（综合日报 2026-11-24 下线、模块分析下线、
  // 周报改走 radar-weekly 落盘笔记库 qihang-work/周报/），死代码一并清除，存量表直接 DROP。
  try { getDb().exec('DROP TABLE IF EXISTS ai_analysis'); } catch (e) {}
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
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN session_id TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_tasks ADD COLUMN source TEXT DEFAULT ''"); } catch (e) {}
  // 工单联动：一次性提醒可关联到来源工单（ticket_dataset_id 2026-11-21 起恒为 'tickets'）
  try { getDb().exec("ALTER TABLE plan_reminders ADD COLUMN ticket_dataset_id TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE plan_reminders ADD COLUMN source_record_id TEXT DEFAULT ''"); } catch (e) {}
  // 提醒是否推送飞书：老提醒默认开启，与加开关之前「配了 Webhook 就推」的行为一致
  try { getDb().exec("ALTER TABLE plan_reminders ADD COLUMN notify_feishu INTEGER DEFAULT 1"); } catch (e) {}
  // 工单镜像同步标记：记上次写入时工单的 updated_at，没变化不重写笔记库文件
  try { getDb().exec("ALTER TABLE ticket_note_files ADD COLUMN sync_mark TEXT DEFAULT ''"); } catch (e) {}
  // 文件上次解析出的字段快照（只用于人工改 md 时比对变化触发钩子；工单内容本身只存笔记库 md）
  try { getDb().exec("ALTER TABLE ticket_note_files ADD COLUMN state_json TEXT DEFAULT ''"); } catch (e) {}
  // 需求与工单同体：requirements 行挂在「类型=需求」的工单上（先有工单，再做 AI 整理/拆单）
  // 注意：索引必须放在补列之后建（老库 requirements 还没有 ticket_id 列时应先 ALTER）
  try {
    const rcols = getDb().prepare('PRAGMA table_info(requirements)').all() as any[];
    if (rcols.length && !rcols.some((c: any) => c.name === 'ticket_id')) {
      getDb().exec('ALTER TABLE requirements ADD COLUMN ticket_id INTEGER DEFAULT 0');
      logger.info('[DB] requirements 补列：ticket_id');
    }
    if (rcols.length) getDb().exec('CREATE INDEX IF NOT EXISTS idx_requirements_ticket ON requirements(ticket_id)');
  } catch (e) {}
  // 工单表补列：tickets 专表落地后又加的核心字段（缺哪补哪，已有列不动）
  // 「项目」固定字段（2026-11-21 用户要求）：枚举存 ticket_settings.projectOptions，与类型/来源同机制
  try {
    const tcols = getDb().prepare('PRAGMA table_info(tickets)').all() as any[];
    if (tcols.length && !tcols.some((c: any) => c.name === '项目')) {
      getDb().exec(`ALTER TABLE tickets ADD COLUMN "项目" TEXT DEFAULT ''`);
      logger.info('[DB] tickets 补列：项目');
    }
  } catch (e) { logger.warn('[DB] tickets 补列失败: ' + (e && e.message)); }
  // 工单存储迁移（2026-11-21 去 data_center 通用层，全部幂等，失败只告警不阻断启动）：
  //   ① side 表去 dataset_id；② 「工单」数据集记录迁入 tickets（保留原 id）；
  //   ③ plan_todos 待办并入 tickets（类型='待办'，迁完删旧表）；④ 无节点账的工单补初始节点
  try { rebuildTicketSideTables(); } catch (e) { logger.warn('[DB] 工单 side 表重建失败: ' + (e && e.message)); }
  try { migrateDataCenterToTickets(); } catch (e) { logger.warn('[DB] 工单迁移失败: ' + (e && e.message)); }
  try { migrateTodosIntoTickets(); } catch (e) { logger.warn('[DB] 待办并入工单迁移失败: ' + (e && e.message)); }
  try { backfillTicketNodes(); } catch (e) { logger.warn('[DB] 节点账回填失败: ' + (e && e.message)); }
  // 移动端可逐会话指定模型；桌面 UI 仍用全局默认，空串即跟随全局
  try { getDb().exec("ALTER TABLE prj_sessions ADD COLUMN model_id TEXT DEFAULT ''"); } catch (e) {}
  // 飞书来源会话的锚点（chat_id）：供「继续」按群/私聊定位最近对话，也为回推飞书留映射
  try { getDb().exec("ALTER TABLE prj_sessions ADD COLUMN origin_chat_id TEXT DEFAULT ''"); } catch (e) {}
  // 工作区（「项目」一级模块，2026-12-19）：别名与目录列表，均为 JSON 数组。只增不删，幂等补列
  try { getDb().exec("ALTER TABLE prj_projects ADD COLUMN aliases TEXT DEFAULT ''"); } catch (e) {}
  try { getDb().exec("ALTER TABLE prj_projects ADD COLUMN dirs TEXT DEFAULT ''"); } catch (e) {}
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

/**
 * 工单 side 表结构升级：去掉 dataset_id 列（2026-11-21 起 record_id 直接指 tickets.id）。
 * 旧结构（含 dataset_id）按 _new 重建拷贝；新结构或全新库自然跳过。
 * 记录 id 在工单迁移中保留原值，side 表按 record_id 的关联不受重建影响。
 */
function rebuildTicketSideTables(): void {
  const dbi = getDb();
  const defs = [
    {
      table: 'ticket_logs',
      ddl: `CREATE TABLE ticket_logs_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id INTEGER,
        action TEXT DEFAULT '', field TEXT DEFAULT '', from_value TEXT DEFAULT '',
        to_value TEXT DEFAULT '', note TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', '+8 hours'))
      )`,
      copyCols: 'id, record_id, action, field, from_value, to_value, note, created_at',
      indexSql: ['CREATE INDEX IF NOT EXISTS idx_ticket_logs_record ON ticket_logs(record_id)'],
    },
    {
      table: 'ticket_todos',
      ddl: `CREATE TABLE ticket_todos_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id INTEGER,
        todo_id INTEGER,
        created_at TEXT DEFAULT (datetime('now', '+8 hours'))
      )`,
      copyCols: 'id, record_id, todo_id, created_at',
      indexSql: [
        'CREATE INDEX IF NOT EXISTS idx_ticket_todos_record ON ticket_todos(record_id)',
        'CREATE INDEX IF NOT EXISTS idx_ticket_todos_todo ON ticket_todos(todo_id)',
      ],
    },
    {
      table: 'ticket_flow_nodes',
      ddl: `CREATE TABLE ticket_flow_nodes_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id INTEGER NOT NULL,
        node_index INTEGER NOT NULL DEFAULT 1,
        status TEXT DEFAULT '', handler_name TEXT DEFAULT '', handler_id INTEGER,
        entered_at TEXT DEFAULT (datetime('now', '+8 hours')), exited_at TEXT,
        duration_minutes INTEGER, result TEXT DEFAULT '', result_kind TEXT DEFAULT '',
        trigger TEXT DEFAULT '', notified INTEGER DEFAULT 0, notify_error TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now', '+8 hours'))
      )`,
      copyCols: `id, record_id, node_index, status, handler_name, handler_id, entered_at,
        exited_at, duration_minutes, result, result_kind, trigger, notified, notify_error, created_at`,
      indexSql: ['CREATE INDEX IF NOT EXISTS idx_flow_nodes_record ON ticket_flow_nodes(record_id, node_index)'],
    },
  ];
  for (const d of defs) {
    const cols = dbi.prepare(`PRAGMA table_info(${d.table})`).all() as any[];
    if (!cols.length) continue;                                              // 全新库：initSchema 已建新结构
    if (!cols.some((c: any) => c.name === 'dataset_id')) continue;           // 已是新结构
    dbi.transaction(() => {
      dbi.exec(`DROP TABLE IF EXISTS ${d.table}_new`);
      dbi.exec(d.ddl);
      dbi.exec(`INSERT INTO ${d.table}_new (${d.copyCols}) SELECT ${d.copyCols} FROM ${d.table}`);
      dbi.exec(`DROP TABLE ${d.table}`);
      dbi.exec(`ALTER TABLE ${d.table}_new RENAME TO ${d.table}`);
      for (const idx of d.indexSql) dbi.exec(idx);
    })();
    logger.info('[DB] 工单 side 表重建（去 dataset_id）：' + d.table);
  }
}

/**
 * 「工单」数据集 → tickets 表迁移（2026-11-21）。
 * 幂等：tickets 已有行即跳过。原记录 id 原样保留（AUTOINCREMENT 序列自动抬到 max），
 * side 表（logs/todos/flow_nodes）与提醒绑定按 record_id 的关联因此无需重映射。
 * 同名「工单」数据集可能不止一个（套件模板 builtin_ticket_tickets 同名）→ 取记录数最多者。
 * 枚举/字段定义（schema_json）携带进 ticket_settings；核心字段进列，其余键进 extra_json；
 * 英文镜像键（type/status/source）不入 extra_json（列里已有中文正名）。
 * 旧 data_center_* 表与数据原地保留（隐藏不删，休眠无入口）。
 */
function migrateDataCenterToTickets(): void {
  const dbi = getDb();
  dbi.exec(`CREATE TABLE IF NOT EXISTS app_migrations (id TEXT PRIMARY KEY, applied_at TEXT DEFAULT (datetime('now','+8 hours')))`);
  const hasLegacy = dbi.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='data_center_records'").get();
  if (!hasLegacy) return;
  // 一次性迁移：tickets 表会由 ticket-notes 清理成只存笔记库正本的索引（启动时可能为空），
  // 不能再用「tickets 是否有行」判断是否迁移过，否则每次启动都会重跑并覆盖用户的 ticket_settings
  const done = dbi.prepare("SELECT 1 AS ok FROM app_migrations WHERE id = 'data_center_to_tickets'").get();
  if (done) return;
  const markDone = () => dbi.prepare("INSERT OR REPLACE INTO app_migrations (id) VALUES ('data_center_to_tickets')").run();
  const cnt = (dbi.prepare('SELECT COUNT(*) AS c FROM tickets').get() as any).c;
  if (cnt > 0) { markDone(); return; }
  const dsRows = dbi.prepare("SELECT id, schema_json FROM data_center_datasets WHERE name = '工单'").all() as any[];
  if (!dsRows.length) { markDone(); return; }
  // 提醒绑定改写：旧 dataset key → 'tickets'（record id 在迁移中保留，source_record_id 不动）
  for (const ds of dsRows) {
    const upd = dbi.prepare("UPDATE plan_reminders SET ticket_dataset_id = 'tickets' WHERE ticket_dataset_id = ?").run(String(ds.id));
    if (upd.changes) logger.info(`[DB] 提醒绑定改写：${upd.changes} 条（dataset=${ds.id} → tickets）`);
  }
  let best: any = null; let bestCount = -1;
  for (const ds of dsRows) {
    const c = (dbi.prepare('SELECT COUNT(*) AS c FROM data_center_records WHERE dataset_id = ?').get(String(ds.id)) as any).c;
    if (c > bestCount) { bestCount = c; best = ds; }
  }
  if (best && best.schema_json) {
    // 只在从未写过工单设置时带入旧枚举；已有 ticket_settings 说明用户改过设置，绝不覆盖
    const hasSettings = dbi.prepare('SELECT 1 AS ok FROM ticket_settings WHERE id = 1').get();
    if (!hasSettings) dbi.prepare('INSERT OR REPLACE INTO ticket_settings (id, schema_json) VALUES (1, ?)').run(String(best.schema_json));
  }
  if (!best || bestCount === 0) { logger.info('[DB] 工单迁移：无存量工单记录，跳过'); markDone(); return; }
  const CORE = ['标题', '类型', '来源', '新建人', '处理人', '内容', '备注', '状态', '承诺时间', '处理时间', '完结时间'];
  const rows = dbi.prepare('SELECT id, data_json, created_at FROM data_center_records WHERE dataset_id = ? ORDER BY id ASC').all(String(best.id)) as any[];
  const ins = dbi.prepare(`INSERT INTO tickets (id, "标题", "类型", "来源", "新建人", "处理人", "内容", "备注", "状态", "承诺时间", "处理时间", "完结时间", extra_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const tx = dbi.transaction((rs: any[]) => {
    for (const r of rs) {
      let d: any = {};
      try { d = JSON.parse(r.data_json || '{}'); } catch {}
      const extra: any = {};
      for (const [k, v] of Object.entries(d)) {
        if (CORE.includes(k) || k === 'type' || k === 'status' || k === 'source') continue;
        extra[k] = v;
      }
      ins.run(r.id,
        String(d['标题'] || ''), String(d['类型'] || ''), String(d['来源'] || ''),
        String(d['新建人'] || ''), String(d['处理人'] || ''), String(d['内容'] || ''), String(d['备注'] || ''),
        String(d['状态'] || '待处理'), String(d['承诺时间'] || ''), String(d['处理时间'] || ''), String(d['完结时间'] || ''),
        JSON.stringify(extra), r.created_at || null);
    }
  });
  tx(rows);
  markDone();
  logger.info(`[DB] 工单迁移：${rows.length} 条从 data_center_records 迁入 tickets（id 保留，源数据集=${best.id}）`);
}

/**
 * plan_todos 待办并入 tickets（2026-11-21「所有事项都放进工单」）。
 * 类型='待办'；status done→已完成、pending→待处理；scheduled_start 纯日期补 18:00。
 * 待办拿到新 id（旧 plan_todos.id 与工单 id 是两个序列，保留会撞），ticket_todos.todo_id 重映射。
 * 迁移成功后删除旧表（数据已全部搬走）；失败保持原样下次再试。
 */
function migrateTodosIntoTickets(): void {
  const dbi = getDb();
  const hasOld = dbi.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='plan_todos'").get();
  if (!hasOld) return;
  const rows = dbi.prepare('SELECT * FROM plan_todos ORDER BY id ASC').all() as any[];
  if (!rows.length) {
    dbi.exec('DROP TABLE plan_todos');
    logger.info('[DB] 待办并入：plan_todos 为空，旧表已删');
    return;
  }
  const idMap = new Map<number, number>();
  const ins = dbi.prepare(`INSERT INTO tickets ("标题", "内容", "类型", "状态", "承诺时间", created_at) VALUES (?, ?, '待办', ?, ?, ?)`);
  dbi.transaction(() => {
    for (const t of rows) {
      const st = String(t.status || 'pending') === 'done' ? '已完成' : '待处理';
      const sched = String(t.scheduled_start || '').trim();
      const promise = /^\d{4}-\d{2}-\d{2}$/.test(sched) ? sched + ' 18:00' : sched;
      const info = ins.run(String(t.title || ''), String(t.description || ''), st, promise, t.created_at || null);
      idMap.set(Number(t.id), Number(info.lastInsertRowid));
    }
    const upd = dbi.prepare('UPDATE ticket_todos SET todo_id = ? WHERE todo_id = ?');
    for (const [oldId, newId] of idMap) upd.run(newId, oldId);
    dbi.exec('DROP TABLE plan_todos');
  })();
  logger.info(`[DB] 待办并入工单：${rows.length} 条迁入 tickets（类型='待办'），ticket_todos 关联已重映射，旧表已删`);
}

/** 节点账回填：给没有节点行的工单补「当前状态」初始节点，账本从启用那天起完整（幂等） */
function backfillTicketNodes(): void {
  const dbi = getDb();
  const rows = dbi.prepare(`
    SELECT t.id, t."状态" AS st, t."处理人" AS hd, t.updated_at
      FROM tickets t
     WHERE NOT EXISTS (SELECT 1 FROM ticket_flow_nodes n WHERE n.record_id = t.id)
  `).all() as any[];
  if (!rows.length) return;
  const ins = dbi.prepare(`INSERT INTO ticket_flow_nodes (record_id, node_index, status, handler_name, handler_id, entered_at, result, result_kind, trigger, notified)
    VALUES (?, 1, ?, ?, NULL, ?, '', 'auto', 'backfill', 0)`);
  dbi.transaction((rs: any[]) => {
    for (const r of rs) ins.run(r.id, String(r.st || '待处理'), String(r.hd || ''), r.updated_at || null);
  })(rows);
  logger.info('[DB] 节点账回填：' + rows.length + ' 单');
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
      return q(`SELECT s.session_id, s.title, s.source, s.created_at, s.updated_at,
        (SELECT COUNT(*) FROM prj_messages m WHERE m.session_id = s.session_id) AS msg_count,
        (SELECT content FROM prj_messages m WHERE m.session_id = s.session_id AND m.role = 'user' ORDER BY m.id ASC LIMIT 1) AS first_user,
        (SELECT content FROM prj_messages m WHERE m.session_id = s.session_id AND m.role = 'assistant' AND content <> '' ORDER BY m.id DESC LIMIT 1) AS last_assistant
        FROM prj_sessions s WHERE s.project_id = ? AND s.mode = 'project' ORDER BY s.updated_at DESC`, Math.trunc(Number(projectId)));
    } catch { return []; }
  },
  addMessage: (sessionId, role, content, mode?, images?, thinking?, durationMs?, refs?) => {
    const imagesJson = images?.length ? JSON.stringify(images) : null;
    // refs：项目对话里本轮 AI 参考过的历史记录（数组），随助手消息一起入库，刷新页面后仍能点开
    const refsJson = Array.isArray(refs) && refs.length ? JSON.stringify(refs) : '';
    run("INSERT INTO prj_messages (session_id, role, content, mode, images, thinking, duration_ms, refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", sessionId, role, content, mode || 'general', imagesJson, thinking || '', Math.max(0, Math.round(Number(durationMs) || 0)), refsJson);
    run("UPDATE prj_sessions SET updated_at = datetime('now', '+8 hours') WHERE session_id = ?", sessionId);
  },
};

// ========== Reminders ==========
const reminder = {
  list: () => q('SELECT * FROM plan_reminders ORDER BY created_at DESC'),
  get: (id) => qOne('SELECT * FROM plan_reminders WHERE id = ?', id),
  add: (data) => {
    const id = data.id || 'R' + Date.now();
    run('INSERT OR IGNORE INTO plan_reminders (id, name, message, type, time, date, day_of_week, day_of_month, month_day, enabled, created_at, last_triggered, project_id, ticket_dataset_id, source_record_id, notify_feishu) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, data.name, data.message || '', data.type, data.time || '09:00', data.date || '',
      data.day_of_week || 0, data.day_of_month || 1, data.month_day || '',
      data.enabled !== undefined ? (data.enabled ? 1 : 0) : 1,
      data.created_at || new Date().toISOString().slice(0, 19).replace('T', ' '),
      data.last_triggered || '', data.project_id || null,
      data.ticket_dataset_id || '', data.source_record_id != null ? String(data.source_record_id) : '',
      data.notify_feishu !== undefined ? (data.notify_feishu ? 1 : 0) : 1);
    return { id };
  },
  update: (id, data) => {
    const fields: any[] = []; const params: any[] = [];
    if (data.name !== undefined) { fields.push('name = ?'); params.push(data.name); }
    if (data.message !== undefined) { fields.push('message = ?'); params.push(data.message); }
    if (data.type !== undefined) { fields.push('type = ?'); params.push(data.type); }
    if (data.time !== undefined) { fields.push('time = ?'); params.push(data.time); }
    if (data.date !== undefined) { fields.push('date = ?'); params.push(data.date); }
    if (data.day_of_week !== undefined) { fields.push('day_of_week = ?'); params.push(data.day_of_week || 0); }
    if (data.day_of_month !== undefined) { fields.push('day_of_month = ?'); params.push(data.day_of_month || 1); }
    if (data.month_day !== undefined) { fields.push('month_day = ?'); params.push(data.month_day || ''); }
    if (data.notify_feishu !== undefined) { fields.push('notify_feishu = ?'); params.push(data.notify_feishu ? 1 : 0); }
    if (data.enabled !== undefined) { fields.push('enabled = ?'); params.push(data.enabled ? 1 : 0); }
    if (data.ticket_dataset_id !== undefined) { fields.push('ticket_dataset_id = ?'); params.push(data.ticket_dataset_id || ''); }
    if (data.source_record_id !== undefined) { fields.push('source_record_id = ?'); params.push(data.source_record_id != null ? String(data.source_record_id) : ''); }
    if (fields.length) { params.push(id); run(`UPDATE plan_reminders SET ${fields.join(', ')} WHERE id = ?`, ...params); }
  },
  remove: (id) => run('DELETE FROM plan_reminders WHERE id = ?', id),
  setEnabled: (id, enabled) => run('UPDATE plan_reminders SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id),
  getActive: () => q("SELECT * FROM plan_reminders WHERE enabled = 1"),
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

// ========== AI 工具箱历史 ==========
const aitoolHistory = {
  add: (tool, name, params, result, resultType = 'text') => {
    run("INSERT INTO ai_tools_history (tool, name, params, result, result_type, created_at) VALUES (?, ?, ?, ?, ?, datetime('now', '+8 hours'))",
      tool, name || '', params || '', result || '', resultType);
    const r = qOne<{id: number}>('SELECT id FROM ai_tools_history ORDER BY id DESC LIMIT 1');
    return r ? r.id : null;
  },
  list: (tool?: string, limit = 100) => {
    const sql = tool ? 'SELECT id, tool, name, result_type, created_at FROM ai_tools_history WHERE tool = ? ORDER BY id DESC LIMIT ?'
      : 'SELECT id, tool, name, result_type, created_at FROM ai_tools_history ORDER BY id DESC LIMIT ?';
    return tool ? q(sql, tool, limit) : q(sql, limit);
  },
  get: (id) => qOne('SELECT * FROM ai_tools_history WHERE id = ?', id),
  remove: (id) => run('DELETE FROM ai_tools_history WHERE id = ?', id),
  clear: (tool?: string) => {
    if (tool) run('DELETE FROM ai_tools_history WHERE tool = ?', tool);
    else run('DELETE FROM ai_tools_history');
  },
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

export { getDb, close, q, qOne, run, runInsertId, runRaw, transaction, save, project, chat, reminder, task, taskExecution, aitoolHistory, feishuContext };
