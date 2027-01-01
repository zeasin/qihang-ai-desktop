/**
 * 雷达本地正本库（radar.db，WAL）。
 * 从 qihangagenthub v2 hub-db 移植：指纹增量正本 + FTS5 trigram 全文检索。
 * 表结构与 hub-schema.sql 对齐（去 ENGINE/COMMENT/ngram，加 FTS5 虚表 + 触发器），
 * 表前缀 radar_。时间戳一律毫秒 epoch。tool 枚举：qoder/zcode/trae/dsh/claude-code/opencode/codex/pi/mcode/autoclaw/stepcode。
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { radarDataDir } from './radar-config';

export interface MessageRow {
  tool: string;
  sessionId: string;
  seq: number;
  role: string;
  content: string;
  thinking: string;
  toolsJson: string;
  ts: number;
}

export interface SessionRow {
  tool: string;
  sessionId: string;
  /** 应用内项目对话的智能体（pi / claude / dsh）；雷达采集行没有 */
  agent?: string;
  projectDir: string;
  title: string;
  /** 原标题（首次采集到的源标题/用户自命名；只写一次、永不改，AI 升级标题后仍保留） */
  originalTitle?: string;
  /** 标题来源：custom=用户自命名 / tool=源工具标题 / first_message=首条消息兜底 / ai=AI 升级 / manual=人工改名 */
  titleSource?: string;
  messageCount: number;
  sourceUpdatedAt: number;
  sourceCreatedAt: number;
  capturedAt: number;
  syncedAt: number;
  lastSyncedSeq: number;
  state: string;
  stateChangedAt: number;
  frozen: number;
  frozenReason: string;
  /** 存档时刻（宽限期 7 天从它起算；0 = 未存档/旧数据） */
  frozenAt?: number;
  /** 存档终稿：存档时点提炼的定稿；存档后新一轮工作的摘要写在 summary，互不覆盖 */
  archiveSummary?: string;
  /** 存档终稿对应的消息数（新一轮摘要只取它之后的新增对话） */
  archiveMsgCount?: number;
  missingSince: number;
  /** 规则价值分 0-5（worker 在会话收口时计算落库）：≥3 视为高价值，作为 AI 摘要门槛 */
  valueScore?: number;
  /** AI 会话摘要（存档后提炼：做了什么/关键决策/涉及文件/结果） */
  summary?: string;
  summaryMsgCount?: number;
  /** 摘要：AI 对话时间 = 摘要对应的原始 AI 会话时间（会话最近活动时刻），排序/展示主时间 */
  summaryAt?: number;
  /** 摘要创建时间（摘要记录首次生成） */
  summaryCreatedAt?: number;
  /** 摘要更新时间（摘要内容最近一次更新） */
  summaryUpdatedAt?: number;
  /** 产出当前摘要的模型（provider/modelId；空 = 旧流水线 / 未记录） */
  summaryModel?: string;
  /** 分块摘要指纹（提示词版本 / 模型 / 各块指纹 / 尾巴指纹）：一致 = 当前提示词下已是最新 */
  digestMark?: string;
  /** 会话类型（摘要卡片「会话类型」行解析落列：功能开发/Bug修复/部署运维/调研讨论/环境配置/其他） */
  category?: string;
  /** 人工标记无价值：退出摘要队列、检索与问雷达（列表仍可见，可随时取消标记） */
  muted?: number;
  /** 首条用户消息（未存档会话没有摘要，列表副标题用它占位） */
  firstUser?: string;
  /** 行来源：local=本机采集（生产面）；file=笔记库会话文件回填的影子行（只读参与消费面，
   *  不进蒸馏/周报/补摘——单写者规则） */
  origin?: string;
}

export function dbPath(root: string): string {
  return path.join(root, 'radar.db');
}

/** 笔记库会话文件回填条目（note-import.ts 扫描解析产出，worker 消费落库） */
export interface NoteImportEntry {
  tool: string;
  sessionId: string;
  projectDir: string;
  title: string;
  /** 原标题（frontmatter.originalTitle；没有时留空，回填时退回 title） */
  originalTitle?: string;
  createdTs: number;
  /** 会话最近活动时间（取自 会话更新 行 / created / updated；不是文件写入时间） */
  updatedTs: number;
  /** 摘要时间 = AI 对话时间（摘要对应的原始会话时间；不是导入/提炼时刻） */
  summaryAt: number;
  /** 摘要创建时间（来自 frontmatter.created；旧格式文件退回落盘时刻） */
  summaryCreatedAt: number;
  /** 摘要更新时间（来自 frontmatter.updated） */
  summaryUpdatedAt: number;
  /** 文件正文首段（最新轮摘要卡），人工编辑后的版本经它回流索引 */
  summary: string;
  category: string;
  /** 文件当前内容的 summaryNoteMark 指纹（影子行还原 / 本机行对齐） */
  mark: string;
  /** 文件被人工改过（frontmatter.humanEdited 标志 或 正文 hash 对不上）：
   *  文件是正本、轮次按文件回写；机器自写的文件只是 radar.db 的镜像，轮次以库为准不回写 */
  humanEdited?: boolean;
  /** 轮次时间线条目（closedTs/reason 从 label「2026-12-18 10:00 · 分段」解析）；
   *  questions = 块内「> 问：」原始问题行（分块摘要写入，旧轮次没有） */
  rounds: Array<{ no: number; label: string; text: string; closedTs: number; reason: string; questions?: string[] }>;
}

/** 僵尸 running 判定窗口：running 超过该时长无同步心跳，读路径一律按 idle 展示 */
const ZOMBIE_MS = 15 * 60_000;

/** 速查范围（项目 + 时间）：会话 / 消息 / 轮次定稿检索的过滤条件，缺省字段 = 不限 */
export interface QueryScope {
  /** radar_session.project_dir 精确值列表（同一项目的多平台路径由调用方用 projectIndex 算进来） */
  projectDirs?: string[];
  /** 时间窗 [since, until)，epoch ms */
  since?: number;
  until?: number;
}

/** 会话创建时间（早期会话没有创建时间 → 退回最近更新时间）。速查「按创建时间看」以它为准 */
const SESS_CREATED = "COALESCE(NULLIF(s.source_created_at,0), s.source_updated_at)";
/** 「有内容的会话」的判定（s 是 radar_session 的别名）：消息 ≥3 条或有摘要，人工标记无价值的除外。
 *  探针 / 空会话不算；浏览、项目页、项目候选三处共用，改口径只改这里 */
const CONTENT_SESS = "IFNULL(s.muted, 0) = 0 AND (s.message_count >= 3 OR s.summary <> '')";
/** 轮次定稿的真实对话时间：分块摘要直接存了块首 / 末条消息时刻（from_ts / to_ts）；
 *  存量轮次与笔记回导的影子轮次没有这两列的值，退回按消息范围 from_msg..to_msg 反查。
 *  closed_at 不能拿来做时间过滤——补录轮的 closed_at 是补录时刻
 *  （实测 2026-12-19：qihang-erp-pro 近一个月 111 轮里 45 轮与真实对话时间差一天以上，全部挤在补录当晚） */
const ROUND_START_TS = `COALESCE(NULLIF(r.from_ts, 0), (SELECT m.ts FROM radar_message m WHERE m.tool = r.tool AND m.session_id = r.session_id AND m.seq > r.from_msg ORDER BY m.seq ASC LIMIT 1))`;
const ROUND_END_TS = `COALESCE(NULLIF(r.to_ts, 0), (SELECT m.ts FROM radar_message m WHERE m.tool = r.tool AND m.session_id = r.session_id AND m.seq <= r.to_msg ORDER BY m.seq DESC LIMIT 1))`;
/** 轮次与窗口有交集（消息已按保留期裁剪 / 影子会话没有本地消息 → 退回闭合时间） */
const ROUND_IN_WINDOW = `COALESCE(${ROUND_START_TS}, ${ROUND_END_TS}, r.closed_at) < ? AND COALESCE(${ROUND_END_TS}, ${ROUND_START_TS}, r.closed_at) >= ?`;

export class RadarDb {
  private db: DatabaseSync;
  readonly root: string;

  constructor(root: string, opts?: { readonly?: boolean }) {
    this.root = root;
    if (opts?.readonly) {
      // 只读查询连接（WAL 允许与写入端并发读）：不迁移、不设 journal_mode。
      // readOnly 打开失败（WAL 需恢复）退回普通打开让 SQLite 完成恢复。
      try {
        this.db = new DatabaseSync(dbPath(root), { readOnly: true });
      } catch {
        this.db = new DatabaseSync(dbPath(root));
      }
      this.db.exec('PRAGMA busy_timeout = 15000;');
      return;
    }
    fs.mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(dbPath(root));
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 15000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    // 显式限制页缓存（负数=KiB）：库已膨胀到 2.8GB（实测 2026-12-14：radar.db 2756.9 MiB + WAL 110.5 MiB），
    // SQLite 默认 cache_size=-2000 虽只有 2MB，
    // 但 FTS 大批量写入/事务期间的临时页与 WAL 会让内存和 WAL 文件持续增长。
    this.db.exec('PRAGMA cache_size = -16384;'); // 16MB
    this.db.exec('PRAGMA wal_autocheckpoint = 1000;'); // 约 4MB 触发一次 checkpoint，防止 WAL 涨到上百 MB
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS radar_session (
        tool            TEXT NOT NULL,
        session_id      TEXT NOT NULL,
        project_dir     TEXT NOT NULL DEFAULT '',
        title           TEXT NOT NULL DEFAULT '',
        message_count   INTEGER NOT NULL DEFAULT 0,
        source_updated_at INTEGER NOT NULL DEFAULT 0,
        source_created_at INTEGER NOT NULL DEFAULT 0,
        captured_at     INTEGER NOT NULL DEFAULT 0,
        synced_at       INTEGER NOT NULL DEFAULT 0,
        last_synced_seq INTEGER NOT NULL DEFAULT 0,
        state           TEXT NOT NULL DEFAULT 'idle',
        state_changed_at INTEGER NOT NULL DEFAULT 0,
        frozen          INTEGER NOT NULL DEFAULT 0,
        frozen_reason   TEXT NOT NULL DEFAULT '',
        frozen_at       INTEGER NOT NULL DEFAULT 0,
        archive_summary TEXT NOT NULL DEFAULT '',
        archive_msg_count INTEGER NOT NULL DEFAULT 0,
        note_sync_mark TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'local',
        shadow_missing_since INTEGER NOT NULL DEFAULT 0,
        missing_since   INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tool, session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_radar_session_updated ON radar_session(source_updated_at);
      CREATE INDEX IF NOT EXISTS idx_radar_session_state   ON radar_session(state);
      CREATE INDEX IF NOT EXISTS idx_radar_session_frozen  ON radar_session(frozen);
      CREATE INDEX IF NOT EXISTS idx_radar_session_project ON radar_session(project_dir);

      CREATE TABLE IF NOT EXISTS radar_message (
        tool        TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        seq         INTEGER NOT NULL,
        role        TEXT NOT NULL DEFAULT '',
        content     TEXT NOT NULL DEFAULT '',
        thinking    TEXT NOT NULL DEFAULT '',
        tools_json  TEXT NOT NULL DEFAULT '',
        ts          INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tool, session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_radar_message_ts ON radar_message(ts);
      -- 用量统计覆盖索引：只看 ts/tool/session_id，避免回表读 2.8GB 正文页（实测全表扫描 400ms+，覆盖索引 <15ms）
      CREATE INDEX IF NOT EXISTS idx_radar_message_usage ON radar_message(ts, tool, session_id);

      CREATE TABLE IF NOT EXISTS radar_state_event (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        tool       TEXT NOT NULL,
        session_id TEXT NOT NULL,
        state      TEXT NOT NULL,
        ts         INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_radar_state_event_ts ON radar_state_event(ts);
      CREATE INDEX IF NOT EXISTS idx_radar_state_event_ss ON radar_state_event(tool, session_id);

      -- 摘要轮次表（2026-12-17，轮次化）：轮次闭合（手动存档/日界/强制重摘）才写一行不可变定稿。
      -- 平时收口只滚动更新 radar_session.summary（暂存稿）；每轮定稿落一行，记录覆盖区间
      -- from_msg..to_msg 与闭合原因，MAX(to_msg) 即轮次游标——游标之后的消息属于未闭合的进行中轮次。
      CREATE TABLE IF NOT EXISTS radar_session_round (
        tool        TEXT NOT NULL,
        session_id  TEXT NOT NULL,
        round_no    INTEGER NOT NULL,
        summary     TEXT NOT NULL DEFAULT '',
        from_msg    INTEGER NOT NULL DEFAULT 0,
        to_msg      INTEGER NOT NULL DEFAULT 0,
        closed_at   INTEGER NOT NULL DEFAULT 0,
        close_reason TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (tool, session_id, round_no)
      );

      -- 项目记忆元数据（2026-12-17，提炼层④）：按项目蒸馏轮次定稿的去重游标——
      -- round_count 与 max_closed_at 都没变说明该项目没有新定稿，跳过重新蒸馏。
      CREATE TABLE IF NOT EXISTS radar_project_memory (
        project_key   TEXT PRIMARY KEY,
        project_dir   TEXT NOT NULL DEFAULT '',
        distilled_at  INTEGER NOT NULL DEFAULT 0,
        round_count   INTEGER NOT NULL DEFAULT 0,
        max_closed_at INTEGER NOT NULL DEFAULT 0
      );

      -- 库级一次性迁移标记（key 存在 = 已执行）
      CREATE TABLE IF NOT EXISTS radar_meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT ''
      );
    `);
    // FTS5 单独处理：旧库结构不同时必须整表重建，见 ensureFtsSchema
    this.ensureFtsSchema();
    // 增量迁移：提炼层字段（价值分 + AI 摘要）。node:sqlite 无 ALTER IF NOT EXISTS，按表结构判断
    const cols = (this.db.prepare("PRAGMA table_info(radar_session)").all() as any[]).map((c) => c.name);
    if (!cols.includes('value_score')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN value_score INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.includes('summary')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN summary TEXT NOT NULL DEFAULT ''");
      this.db.exec("ALTER TABLE radar_session ADD COLUMN summary_msg_count INTEGER NOT NULL DEFAULT 0");
      this.db.exec("ALTER TABLE radar_session ADD COLUMN summary_at INTEGER NOT NULL DEFAULT 0");
    }
    // 增量迁移：会话类型（摘要卡片首行解析落列，供档案页筛选）+ 无价值标记（人工标噪：退出摘要与检索）
    if (!cols.includes('category')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN category TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.includes('muted')) {
      this.db.exec('ALTER TABLE radar_session ADD COLUMN muted INTEGER NOT NULL DEFAULT 0');
    }
    // 增量迁移：存档新规则（2026-12-17）——frozen_at 存档时刻（宽限期 7 天从它起算）、
    // archive_summary 存档终稿（存档时点的定稿，之后新一轮摘要不覆盖它）、
    // archive_msg_count 终稿对应的消息数（新一轮摘要只取它之后的新增对话）。
    // 存量冻结行一次性回填：frozen_at 取状态变更时间（兜底源更新时间）；
    // 已有摘要的直接升格为终稿（旧规则下冻结会话不会再有新内容，现有摘要就是事实终稿）
    if (!cols.includes('frozen_at')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN frozen_at INTEGER NOT NULL DEFAULT 0");
      this.db.exec("ALTER TABLE radar_session ADD COLUMN archive_summary TEXT NOT NULL DEFAULT ''");
      this.db.exec("ALTER TABLE radar_session ADD COLUMN archive_msg_count INTEGER NOT NULL DEFAULT 0");
      this.db.exec(`UPDATE radar_session SET frozen_at = CASE WHEN state_changed_at > 0 THEN state_changed_at ELSE source_updated_at END WHERE frozen = 1 AND frozen_at = 0`);
      this.db.exec(`UPDATE radar_session SET archive_summary = summary, archive_msg_count = message_count WHERE frozen = 1 AND summary <> ''`);
    }
    // 增量迁移：摘要落盘笔记库指纹（2026-12-18）——记上次落盘时（摘要+标题+工具+项目）的 sha1，
    // 一致则补摘兜底不再重写笔记库文件（刷 mtime / git 假 modified 的根源）
    if (!cols.includes('note_sync_mark')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN note_sync_mark TEXT NOT NULL DEFAULT ''");
    }
    // 增量迁移：摘要三时间字段（2026-12-18）——summary_at 已定为 AI 对话时间；
    // summary_created_at / summary_updated_at 是摘要自身的创建/更新时间
    if (!cols.includes('summary_created_at')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN summary_created_at INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.includes('summary_updated_at')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN summary_updated_at INTEGER NOT NULL DEFAULT 0");
    }
    // 增量迁移：跨设备影子索引（2026-12-18）——
    // origin 标记行来源（file=笔记库会话文件回填的影子行）；shadow_missing_since 记影子文件
    // 消失时刻（只标记不删行：2026-12-19 起不再有宽限期清理）
    if (!cols.includes('origin')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN origin TEXT NOT NULL DEFAULT 'local'");
    }
    if (!cols.includes('shadow_missing_since')) {
      this.db.exec('ALTER TABLE radar_session ADD COLUMN shadow_missing_since INTEGER NOT NULL DEFAULT 0');
    }
    // 增量迁移：原标题保留（2026-12-30）——original_title 记首次采集的源标题/用户命名（只写一次、永不改），
    // title_source 记标题来源（custom=用户自命名 / tool=源工具标题 / first_message=首条消息兜底 /
    // ai=AI 升级 / manual=人工改名）。存量行把现有 title 回填为原标题。
    if (!cols.includes('original_title')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN original_title TEXT NOT NULL DEFAULT ''");
      this.db.exec("ALTER TABLE radar_session ADD COLUMN title_source TEXT NOT NULL DEFAULT ''");
      this.db.exec("UPDATE radar_session SET original_title = title WHERE title <> ''");
    }
    // 增量迁移：分块摘要（2027-01-01）——radar_session_round 即"块"表：
    //   fingerprint 「提示词版本:块转写哈希」（消息没变、提示词与模型没换就不重摘，续跑 / 全量重摘幂等）；model 产出模型；
    //   from_ts / to_ts 块首末条消息时刻（轮次真实对话时间直接取列，不再靠 seq 反查近似）；
    //   questions 块内用户原始问题（JSON 数组；"确认 / 继续"类短回复不算问题）——
    //   详情页按「用户原始问题 + 该段摘要」成对展示，其他设备靠笔记时间线的「> 问：」行回导
    const roundCols = (this.db.prepare("PRAGMA table_info(radar_session_round)").all() as any[]).map((c) => c.name);
    const roundAdds: Array<[string, string]> = [
      ['fingerprint', "TEXT NOT NULL DEFAULT ''"],
      ['model', "TEXT NOT NULL DEFAULT ''"],
      ['from_ts', 'INTEGER NOT NULL DEFAULT 0'],
      ['to_ts', 'INTEGER NOT NULL DEFAULT 0'],
      ['questions', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [col, type] of roundAdds) {
      if (!roundCols.includes(col)) this.db.exec(`ALTER TABLE radar_session_round ADD COLUMN ${col} ${type}`);
    }
    // 增量迁移：会话级摘要模型 + 分块摘要指纹（提示词版本 / 模型 / 各块指纹 / 尾巴指纹）：
    // 全量重摘据此跳过已完成的会话，中断后再跑不重复花 AI 调用
    if (!cols.includes('summary_model')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN summary_model TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.includes('digest_mark')) {
      this.db.exec("ALTER TABLE radar_session ADD COLUMN digest_mark TEXT NOT NULL DEFAULT ''");
    }
    this.runDataMigrations();
  }

  /**
   * 库级一次性数据迁移（radar_meta.key 存在即已执行）。
   *
   * 2026-12-18 摘要时间口径修正：
   *   summary_at 的语义定为「摘要对应的会话时间」（会话最近活动时刻）。此前补摘/重摘老会话时
   *   写成了提炼时刻（今天），跨设备影子导入也写成了导入时刻——导致很久以前的摘要显示
   *   「更新时间是今天」并挤在列表最前。归位到 source_updated_at 一次。
   *   补录轮次（close_reason = backfill / 补录）的 closed_at 同样是补录时刻，归位到会话时间，
   *   避免老会话全部出现在「近期轮次定稿」里。
   */
  private runDataMigrations(): void {
    const done = (key: string): boolean => {
      const r = this.db.prepare('SELECT 1 AS x FROM radar_meta WHERE key = ?').get(key) as any;
      return !!r;
    };
    if (!done('time_semantics_2026_12_18')) {
      try {
        this.db.exec(`
          UPDATE radar_session
             SET summary_at = source_updated_at
           WHERE summary <> '' AND source_updated_at > 0;
          UPDATE radar_session_round
             SET closed_at = COALESCE((
                   SELECT s.source_updated_at FROM radar_session s
                    WHERE s.tool = radar_session_round.tool AND s.session_id = radar_session_round.session_id
                 ), closed_at)
           WHERE close_reason IN ('backfill', '补录');
          INSERT OR REPLACE INTO radar_meta (key, value) VALUES ('time_semantics_2026_12_18', '1');
        `);
      } catch { /* 某个表还没建好时下次启动重试 */ }
    }
    if (!done('summary_time_fields_2026_12_18')) {
      try {
        this.db.exec(`
          UPDATE radar_session
             SET summary_created_at = CASE WHEN summary_created_at > 0 THEN summary_created_at ELSE COALESCE(NULLIF(summary_at, 0), source_updated_at, 0) END,
                 summary_updated_at = CASE WHEN summary_updated_at > 0 THEN summary_updated_at ELSE COALESCE(NULLIF(summary_at, 0), source_updated_at, 0) END
           WHERE summary <> '' AND (summary_created_at = 0 OR summary_updated_at = 0);
          INSERT OR REPLACE INTO radar_meta (key, value) VALUES ('summary_time_fields_2026_12_18', '1');
        `);
      } catch { /* 下次启动重试 */ }
    }
  }

  get conn(): DatabaseSync { return this.db; }

  /** 关闭连接（一次性读写连接用完即关；主进程只读连接与 worker 写入连接不调它） */
  close(): void {
    try { this.db.close(); } catch { /* 已关闭 */ }
  }

  /**
   * FTS5 结构自愈。
   *
   * 旧结构把 thinking（模型思维链）也送进了 trigram 索引，索引因此暴涨。
   * 实测（2026-12-14，全量 102,161 条消息，同一批文本重建对比）：
   *   trigram 索引本体约为原文的 2.4 倍（正文 31.1 MiB → 索引本体 75.4 MiB）；
   *   把 thinking 一并索引，索引本体从 75.4 MiB 涨到 497.1 MiB（6.6 倍）。
   * 库内现存旧结构索引本体 521.6 MiB，已超过正文表本身（435.2 MiB）——FTS 比正文还大。
   * 现在只索引 content（正文），thinking 仍完整存在 radar_message 里、会话详情页照常展示，
   * 会话级检索用 LIKE 兜底（见 findSessions）。
   *
   * 测量口径：只算 FTS5 的索引本体（_data），不含 standalone 模式下的原文副本（_content）——
   * 副本算进去会把膨胀比虚高近一倍。本库用 external content（content='radar_message'），
   * 本来就不存副本，所以库里 FTS 索引体积可与重建结果直接对比。
   *
   * 触发器定义也随之改变（少一列），而 CREATE ... IF NOT EXISTS 既不会替换已存在的虚表、
   * 也不会替换已存在的触发器，所以检测到旧结构必须先 DROP 再重建。
   * 全量回填用 external content 表的 'rebuild' 指令（比逐行 INSERT 快一个量级）。
   */
  private ensureFtsSchema(): { rebuilt: boolean; ms: number } {
    const t0 = Date.now();
    const cols = (this.db.prepare('PRAGMA table_info(radar_message_fts)').all() as any[]).map((c) => c.name);
    const isLegacy = cols.includes('thinking');
    if (isLegacy) {
      this.db.exec('DROP TRIGGER IF EXISTS radar_message_ai');
      this.db.exec('DROP TRIGGER IF EXISTS radar_message_ad');
      this.db.exec('DROP TRIGGER IF EXISTS radar_message_au');
      this.db.exec('DROP TABLE IF EXISTS radar_message_fts');
    }
    this.db.exec(`
      -- FTS5 外部内容表 + 触发器（trigram 分词：CJK 按三gram，中文可全文检索）
      -- 只索引 content：把 thinking 送进索引会让索引本体放大 6.6 倍（见 ensureFtsSchema 注释）
      CREATE VIRTUAL TABLE IF NOT EXISTS radar_message_fts USING fts5(
        content, content='radar_message', content_rowid='rowid', tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS radar_message_ai AFTER INSERT ON radar_message BEGIN
        INSERT INTO radar_message_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS radar_message_ad AFTER DELETE ON radar_message BEGIN
        INSERT INTO radar_message_fts(radar_message_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS radar_message_au AFTER UPDATE ON radar_message BEGIN
        INSERT INTO radar_message_fts(radar_message_fts, rowid, content)
        VALUES ('delete', old.rowid, old.content);
        INSERT INTO radar_message_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
    `);
    if (!isLegacy) return { rebuilt: false, ms: Date.now() - t0 };
    // 回填：external content 表的 'rebuild' 指令从 radar_message 全量重建索引
    this.db.exec("INSERT INTO radar_message_fts(radar_message_fts) VALUES('rebuild')");
    // 重建期间 WAL 会涨到索引体积量级，收尾把 WAL 截回 0（有只读连接占着时可能失败，下轮维护再补）
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* 忙时跳过 */ }
    const ms = Date.now() - t0;
    console.log(`[RADAR-DB] FTS 索引已重建（只索引 content），耗时 ${ms}ms`);
    return { rebuilt: true, ms };
  }

  /**
   * WAL 归零。普通 checkpoint 只把数据搬回主库、不回收 -wal 文件；
   * TRUNCATE 会把 -wal 截到 0 字节（库里数据越多、写入越频繁，WAL 涨得越快）。
   */
  checkpointWal(mode: 'PASSIVE' | 'FULL' | 'TRUNCATE' = 'TRUNCATE'): void {
    try { this.db.exec(`PRAGMA wal_checkpoint(${mode});`); } catch { /* 忙时跳过，下轮再来 */ }
  }

  /** 库文件当前字节数（含 -wal） */
  diskUsage(): { db: number; wal: number; total: number } {
    const p = dbPath(this.root);
    const size = (f: string) => { try { return fs.statSync(f).size; } catch { return 0; } };
    const db = size(p);
    const wal = size(p + '-wal');
    return { db, wal, total: db + wal };
  }

  /**
   * VACUUM 回收空闲页：删除行 / 重建索引留下的空闲页只有 VACUUM 能还给文件系统，
   * 否则库文件只增不减。需要独占写锁，耗时随库体积线性增长（会重写整个库）。
   */
  vacuum(): number {
    const before = this.diskUsage().total;
    this.db.exec('VACUUM;');
    return before - this.diskUsage().total;
  }

  /**
   * 项目路径归一化：Windows 路径不区分大小写，但 SQLite 默认区分，
   * 同一目录会被存成 `D:\x` 和 `d:\x` 两条，下拉框里显示完全一样却只能选中其中一条。
   * 统一小写入库，保证同一目录只有一个分组。
   */
  static normProject(p: string): string {
    return String(p || '').toLowerCase();
  }

  /** 会话 upsert（meta 批量；SQLite 版）。
   *  标题规则（2026-12-30）：original_title 只在首次写入时落源标题，之后永不改；
   *  title 一旦被 AI 升级（ai）或人工改名（manual），采集轮不再用源标题回写覆盖。 */
  upsertSessionMeta(rows: { tool: string; sessionId: string; projectDir: string; title: string; titleSource?: string; messageCount: number;
      sourceUpdatedAt: number; sourceCreatedAt: number }[]): number {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO radar_session
        (tool, session_id, project_dir, title, original_title, title_source, message_count, source_updated_at,
         source_created_at, captured_at, synced_at, missing_since)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(tool, session_id) DO UPDATE SET
        project_dir     = excluded.project_dir,
        title           = CASE WHEN radar_session.title_source IN ('ai', 'manual') THEN radar_session.title
                               WHEN excluded.title <> '' THEN excluded.title ELSE radar_session.title END,
        original_title  = CASE WHEN radar_session.original_title = '' THEN excluded.title ELSE radar_session.original_title END,
        title_source    = CASE WHEN radar_session.title_source IN ('ai', 'manual') THEN radar_session.title_source
                               WHEN excluded.title <> '' AND excluded.title_source <> '' THEN excluded.title_source
                               ELSE radar_session.title_source END,
        message_count   = MAX(message_count, excluded.message_count),
        source_updated_at = MAX(source_updated_at, excluded.source_updated_at),
        source_created_at = CASE WHEN source_created_at = 0 THEN excluded.source_created_at ELSE source_created_at END,
        synced_at       = excluded.synced_at,
        missing_since   = 0
      WHERE
        -- 无实际变化的行不写：SQLite 的 UPDATE 即使值相同也会产生脏页和 WAL，
        -- 旧逻辑每轮把上千个会话的 synced_at 全部刷新，造成持续写放大。
        radar_session.project_dir <> excluded.project_dir
        OR (radar_session.title = '' AND excluded.title <> '')
        OR (radar_session.original_title = '' AND excluded.title <> '')
        OR (radar_session.title_source NOT IN ('ai', 'manual') AND excluded.title <> ''
            AND excluded.title_source <> '' AND radar_session.title_source <> excluded.title_source)
        OR radar_session.message_count < excluded.message_count
        OR radar_session.source_updated_at < excluded.source_updated_at
        OR (radar_session.source_created_at = 0 AND excluded.source_created_at <> 0)
        OR radar_session.missing_since <> 0
        -- running 会话需要每轮刷新 synced_at 作为心跳（僵尸状态判定）
        OR radar_session.state = 'running'
    `);
    let n = 0;
    this.withTx(() => {
      for (const r of rows) {
        n += Number(stmt.run(r.tool, r.sessionId, RadarDb.normProject(r.projectDir), r.title || '',
          r.title || '', r.titleSource || '', r.messageCount || 0,
          r.sourceUpdatedAt || now, r.sourceCreatedAt || 0, now, now).changes);
      }
    });
    return n;
  }

  /**
   * 消息 upsert（delta/full 两态；事务内 update session 游标）。
   * 只增不删（2026-12-19 用户决策：不设任何自动清理）：full 态按源头现状覆盖同序号的消息，
   * 但不再先删整会话——源头自己压缩/撤回后少掉的消息，本地已有的（seq 超出 last_synced_seq 的尾部）一律保留。
   * 代价：源头重排序号后，尾部会留下一些源头已经没有的旧消息；源头继续增长、序号重新用到时会逐条被覆盖。
   */
  applyMessages(u: { tool: string; sessionId: string; projectDir: string; title: string; titleSource?: string; mode: 'delta'|'full';
      lastSyncedSeq: number; messageCount: number; sourceUpdatedAt: number; sourceCreatedAt: number;
      messages: { seq: number; role: string; content: string; thinking: string; toolsJson: string; ts: number }[] }): void {
    const now = Date.now();
    this.withTx(() => {
      const ups = this.db.prepare(`
        INSERT INTO radar_message (tool, session_id, seq, role, content, thinking, tools_json, ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool, session_id, seq) DO UPDATE SET
          role = excluded.role, content = excluded.content,
          thinking = excluded.thinking, tools_json = excluded.tools_json, ts = excluded.ts
      `);
      for (const m of u.messages) {
        ups.run(u.tool, u.sessionId, m.seq, m.role || '', m.content || '', m.thinking || '', m.toolsJson || '', m.ts || 0);
      }
      const total = u.messageCount > 0 ? u.messageCount : (u.lastSyncedSeq > 0 ? u.lastSyncedSeq : 0);
      this.db.prepare(`
        INSERT INTO radar_session
          (tool, session_id, project_dir, title, original_title, title_source, message_count, last_synced_seq,
           source_updated_at, source_created_at, captured_at, synced_at, missing_since)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(tool, session_id) DO UPDATE SET
          project_dir     = excluded.project_dir,
          title           = CASE WHEN radar_session.title_source IN ('ai', 'manual') THEN radar_session.title
                                 WHEN excluded.title <> '' THEN excluded.title ELSE radar_session.title END,
          original_title  = CASE WHEN radar_session.original_title = '' THEN excluded.title ELSE radar_session.original_title END,
          title_source    = CASE WHEN radar_session.title_source IN ('ai', 'manual') THEN radar_session.title_source
                                 WHEN excluded.title <> '' AND excluded.title_source <> '' THEN excluded.title_source
                                 ELSE radar_session.title_source END,
          message_count   = CASE WHEN ${u.mode === 'full' ? '1' : '0'} = 1
                             THEN excluded.message_count ELSE MAX(message_count, excluded.message_count) END,
          last_synced_seq = CASE WHEN ${u.mode === 'full' ? '1' : '0'} = 1
                             THEN excluded.last_synced_seq ELSE MAX(last_synced_seq, excluded.last_synced_seq) END,
          source_updated_at = MAX(source_updated_at, excluded.source_updated_at),
          source_created_at = CASE WHEN source_created_at = 0 THEN excluded.source_created_at ELSE source_created_at END,
          synced_at       = excluded.synced_at,
          missing_since   = 0
      `).run(u.tool, u.sessionId, RadarDb.normProject(u.projectDir), u.title || '', u.title || '', u.titleSource || '',
        total, u.lastSyncedSeq || 0, u.sourceUpdatedAt || now, u.sourceCreatedAt || 0, now, now);
    });
  }

  /** 本地权威游标（ingest 续传） */
  sessionState(tool: string, sessionId: string): { lastSyncedSeq: number; messageCount: number; sourceUpdatedAt: number; title: string } | null {
    const r = this.db.prepare(
      'SELECT last_synced_seq, message_count, source_updated_at, title FROM radar_session WHERE tool = ? AND session_id = ?',
    ).get(tool, sessionId) as any;
    return r ? { lastSyncedSeq: r.last_synced_seq, messageCount: r.message_count, sourceUpdatedAt: r.source_updated_at, title: r.title || '' } : null;
  }

  /** 本地冻结集合（ingest 跳过） */
  frozenIds(): Set<string> {
    const rows = this.db.prepare('SELECT tool, session_id FROM radar_session WHERE frozen = 1').all() as any[];
    return new Set(rows.map((r) => `${r.tool}/${r.session_id}`));
  }

  /** 源库消失：打标（防丢） */
  markMissing(tool: string, sessionIds: string[]): void {
    const now = Date.now();
    const stmt = this.db.prepare(
      'UPDATE radar_session SET missing_since = ? WHERE tool = ? AND session_id = ? AND missing_since = 0',
    );
    this.withTx(() => { for (const id of sessionIds) stmt.run(now, tool, id); });
  }

  /** 冻结/解冻。存档写 frozen_at（宽限期起点）；解冻清空终稿快照（回到普通会话重新采集提炼） */
  setFrozen(tool: string, sessionIds: string[], frozen: boolean, reason: string): void {
    const now = Date.now();
    const stmt = this.db.prepare(`
      UPDATE radar_session SET frozen = ?, frozen_reason = ?,
        frozen_at = CASE WHEN ? = 1 THEN ? ELSE 0 END,
        archive_summary = CASE WHEN ? = 1 THEN archive_summary ELSE '' END,
        archive_msg_count = CASE WHEN ? = 1 THEN archive_msg_count ELSE 0 END
      WHERE tool = ? AND session_id = ?
    `);
    this.withTx(() => {
      for (const id of sessionIds) {
        stmt.run(frozen ? 1 : 0, frozen ? reason : '', frozen ? 1 : 0, now, frozen ? 1 : 0, frozen ? 1 : 0, tool, id);
      }
    });
  }

  /** 存档超过宽限期的会话集合（ingest 彻底停扫；宽限期内继续扫描，resume 的新一轮工作可见） */
  staleFrozenIds(graceMs: number): Set<string> {
    const cutoff = Date.now() - graceMs;
    const rows = this.db.prepare(
      'SELECT tool, session_id FROM radar_session WHERE frozen = 1 AND frozen_at > 0 AND frozen_at < ?',
    ).all(cutoff) as any[];
    return new Set(rows.map((r) => `${r.tool}/${r.session_id}`));
  }

  /** 存档终稿写回（worker 写入端专用）：存档时点的定稿摘要与其消息游标，之后不被新一轮摘要覆盖 */
  saveArchiveSnapshot(tool: string, sessionId: string, summary: string, msgCount: number): void {
    this.db.prepare(`
      UPDATE radar_session SET archive_summary = ?, archive_msg_count = ?
      WHERE tool = ? AND session_id = ?
    `).run(summary || '', msgCount || 0, tool, sessionId);
  }

  /** 轮次游标：最后一轮闭合到的消息数。存档会话至少推进到终稿位置（archive_msg_count），
   *  存档后无新内容不会被判成未闭合。只读连接可能在轮次表迁移完成前打开，查不到表时回退 0。 */
  lastRoundPoint(tool: string, sessionId: string): number {
    try {
      const r = this.db.prepare(`
        SELECT
          (SELECT MAX(to_msg) FROM radar_session_round WHERE tool = ? AND session_id = ?) AS roundTo,
          archive_msg_count AS archiveTo
        FROM radar_session WHERE tool = ? AND session_id = ?
      `).get(tool, sessionId, tool, sessionId) as any;
      return Math.max(Number(r?.roundTo) || 0, Number(r?.archiveTo) || 0);
    } catch { return 0; }
  }

  /** 闭合一轮（worker 写入端专用）：定稿落库（不可变），round_no 顺序递增
   *  closedAt = 闭合时刻（0=当前时间；补录轮传会话自身时间，别把老会话算成今天闭合） */
  insertRound(tool: string, sessionId: string, fromMsg: number, toMsg: number, summary: string, reason: string, closedAt = 0,
    extra: { fingerprint?: string; model?: string; fromTs?: number; toTs?: number; questions?: string[] } = {}): void {
    const prev = this.db.prepare(
      'SELECT MAX(round_no) AS m FROM radar_session_round WHERE tool = ? AND session_id = ?',
    ).get(tool, sessionId) as any;
    this.db.prepare(`
      INSERT INTO radar_session_round
        (tool, session_id, round_no, summary, from_msg, to_msg, closed_at, close_reason, fingerprint, model, from_ts, to_ts, questions)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(tool, sessionId, (Number(prev?.m) || 0) + 1, summary || '',
      fromMsg || 0, toMsg || 0, closedAt > 0 ? closedAt : Date.now(), reason || '',
      extra.fingerprint || '', extra.model || '', extra.fromTs || 0, extra.toTs || 0, RadarDb.encodeQuestions(extra.questions));
  }

  /** 块内用户原始问题的存储编码（JSON 数组；空数组存空串，老行默认 ''） */
  static encodeQuestions(q: string[] | undefined): string {
    const list = (q || []).map((s) => String(s || '').trim()).filter(Boolean);
    return list.length ? JSON.stringify(list) : '';
  }

  static decodeQuestions(raw: unknown): string[] {
    const s = String(raw || '');
    if (!s) return [];
    try {
      const v = JSON.parse(s);
      return Array.isArray(v) ? v.map((x) => String(x || '')).filter(Boolean) : [];
    } catch { return []; }
  }

  /** 分块摘要整体替换（worker 写入端专用）：事务内清掉该会话全部轮次，再按 round_no 写入。
   *  块序号 = round_no，与笔记时间线 R{N} 一一对应；替换而非追加——重摘后文件时间线回导不会错位，
   *  也不再产生"每次强制重摘多追加一轮"的重复块。返回写入条数。 */
  replaceRounds(tool: string, sessionId: string, rounds: Array<{
    roundNo: number; fromMsg: number; toMsg: number; summary: string; reason: string; closedAt: number;
    fingerprint?: string; model?: string; fromTs?: number; toTs?: number; questions?: string[];
  }>): number {
    const del = this.db.prepare('DELETE FROM radar_session_round WHERE tool = ? AND session_id = ?');
    const ins = this.db.prepare(`
      INSERT INTO radar_session_round
        (tool, session_id, round_no, summary, from_msg, to_msg, closed_at, close_reason, fingerprint, model, from_ts, to_ts, questions)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.withTx(() => {
      del.run(tool, sessionId);
      for (const r of rounds) {
        ins.run(tool, sessionId, r.roundNo, r.summary || '', r.fromMsg || 0, r.toMsg || 0, r.closedAt || 0, r.reason || '',
          r.fingerprint || '', r.model || '', r.fromTs || 0, r.toTs || 0, RadarDb.encodeQuestions(r.questions));
      }
    });
    return rounds.length;
  }

  /** 最近一轮定稿（存档定稿补漏用：终稿缺快照时把最近一轮升格） */
  latestRound(tool: string, sessionId: string): { summary: string; toMsg: number } | null {
    try {
      const r = this.db.prepare(`
        SELECT summary, to_msg FROM radar_session_round
        WHERE tool = ? AND session_id = ? ORDER BY round_no DESC LIMIT 1
      `).get(tool, sessionId) as any;
      return r ? { summary: r.summary || '', toMsg: Number(r.to_msg) || 0 } : null;
    } catch { return null; }
  }

  /** 某会话的轮次定稿时间线（轮次升序，档案页展示用）；分块摘要带块首末时刻 / 用户原始问题 / 指纹 / 模型 */
  listRounds(tool: string, sessionId: string): any[] {
    try {
      const rows = this.db.prepare(`
        SELECT round_no AS roundNo, summary, from_msg AS fromMsg, to_msg AS toMsg,
               closed_at AS closedAt, close_reason AS closeReason,
               fingerprint, model, from_ts AS fromTs, to_ts AS toTs, questions
        FROM radar_session_round WHERE tool = ? AND session_id = ? ORDER BY round_no ASC
      `).all(tool, sessionId) as any[];
      return rows.map((r) => ({ ...r, questions: RadarDb.decodeQuestions(r.questions) }));
    } catch { return []; }
  }

  /** 轮次定稿检索（问雷达一等素材）：关键词 LIKE 匹配定稿摘要/会话标题，最新闭合优先。
   *  scope 限定项目，并按轮次真实对话时间与窗口取交集（见 ROUND_IN_WINDOW）。 */
  searchRounds(q: string, limit = 6, scope?: QueryScope): any[] {
    try {
      const p = `%${this.likeEscape(String(q || '').trim())}%`;
      if (String(q || '').trim().length < 2) return [];
      const pc = this.projectCond(scope);
      const win = this.roundWindow(scope);
      const conds = ["(r.summary LIKE ? ESCAPE '!' OR s.title LIKE ? ESCAPE '!')", "r.summary <> ''", 'IFNULL(s.muted, 0) = 0', pc.sql, win.sql];
      return this.db.prepare(`
        SELECT s.tool, s.session_id AS sessionId, s.title, s.project_dir AS projectDir,
               r.round_no AS round_no, r.summary, r.closed_at AS closedAt, s.category, s.value_score AS valueScore,
               ${ROUND_START_TS} AS startTs, ${ROUND_END_TS} AS endTs
        FROM radar_session_round r
        JOIN radar_session s ON s.tool = r.tool AND s.session_id = r.session_id
        WHERE ${conds.filter(Boolean).join(' AND ')}
        ORDER BY COALESCE(${ROUND_END_TS}, r.closed_at) DESC LIMIT ?
      `).all(p, p, ...pc.params, ...win.params, Math.min(Math.max(limit, 1), 50)) as any[];
    } catch { return []; }
  }

  /**
   * 「项目」一级模块：按目录精确值（调用方用 projectIndex 把子目录算进来）列一个项目的真实对话，
   * 按最近活动时间倒序、分页，并带回会话总数 / 运行中数 / 各工具分布。
   * 与 browseSessions 同口径（只留有内容的会话：消息 ≥3 条或有摘要；人工标记无价值的除外），
   * 区别在排序键——项目页的时间线按「最近在聊什么」排，不是按创建时间。tool 只过滤 rows，分布仍按全量算。
   */
  projectSessions(projectDirs: string[], opts: { limit?: number; offset?: number; tool?: string; excludeSessionIds?: string[] } = {}): {
    total: number; totalAll: number; running: number; lastAt: number; rows: SessionRow[];
    tools: Array<{ tool: string; count: number }>;
  } {
    const empty = { total: 0, totalAll: 0, running: 0, lastAt: 0, rows: [] as SessionRow[], tools: [] as Array<{ tool: string; count: number }> };
    const dirs = (projectDirs || []).filter(Boolean);
    if (!dirs.length) return empty;
    try {
      const ph = dirs.map(() => '?').join(',');
      // excludeSessionIds：排除已在应用内「开发对话」树里出现的受管会话（按 session_id 排除，计数走 SQL，不再拉全量行）
      const excl = [...new Set((opts.excludeSessionIds || []).map((s) => String(s || '')).filter(Boolean))];
      const exclSql = excl.length ? ` AND s.session_id NOT IN (${excl.map(() => '?').join(',')})` : '';
      const base = `FROM radar_session s WHERE s.project_dir IN (${ph}) AND ${CONTENT_SESS}${exclSql}`;
      const baseParams = [...dirs, ...excl];
      const state = this.stateExpr('s');
      const tool = String(opts.tool || '').trim();
      const cond = `${base}${tool ? ' AND s.tool = ?' : ''}`;
      const toolParams = tool ? [tool] : [];
      const agg = this.db.prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM((${state}) = 'running'), 0) AS running, COALESCE(MAX(s.source_updated_at), 0) AS lastAt ${cond}`,
      ).get(...baseParams, ...toolParams) as any;
      const tools = (this.db.prepare(`SELECT s.tool AS tool, COUNT(*) AS count ${base} GROUP BY s.tool ORDER BY count DESC`).all(...baseParams) as any[])
        .map(r => ({ tool: String(r.tool), count: Number(r.count) || 0 }));
      const rows = this.db.prepare(`
        SELECT s.*, ${state} AS effective_state, (
          SELECT content FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
            AND m.role = 'user' AND m.content <> '' ORDER BY m.seq ASC LIMIT 1
        ) AS first_user
        ${cond}
        ORDER BY s.source_updated_at DESC LIMIT ? OFFSET ?
      `).all(...baseParams, ...toolParams, Math.min(Math.max(opts.limit || 50, 1), 200), Math.max(opts.offset || 0, 0)) as any[];
      return {
        total: Number(agg?.total) || 0,
        totalAll: tools.reduce((n, t) => n + t.count, 0),
        running: Number(agg?.running) || 0,
        lastAt: Number(agg?.lastAt) || 0,
        rows: rows.map(rowToSession),
        tools,
      };
    } catch { return empty; }
  }

  /** 按范围取轮次定稿（速查盘点素材）：项目 + 真实对话时间与窗口有交集，按轮次结束时间倒序 */
  browseRounds(scope: QueryScope, limit = 400): any[] {
    try {
      const pc = this.projectCond(scope);
      const win = this.roundWindow(scope);
      const conds = ["r.summary <> ''", 'IFNULL(s.muted, 0) = 0', pc.sql, win.sql];
      return this.db.prepare(`
        SELECT s.tool, s.session_id AS sessionId, s.title, s.project_dir AS projectDir,
               r.round_no AS round_no, r.summary, r.closed_at AS closedAt, s.category, s.value_score AS valueScore,
               s.message_count AS messageCount, ${SESS_CREATED} AS createdAt,
               ${ROUND_START_TS} AS startTs, ${ROUND_END_TS} AS endTs
        FROM radar_session_round r
        JOIN radar_session s ON s.tool = r.tool AND s.session_id = r.session_id
        WHERE ${conds.filter(Boolean).join(' AND ')}
        ORDER BY COALESCE(${ROUND_END_TS}, r.closed_at) DESC LIMIT ?
      `).all(...pc.params, ...win.params, Math.min(Math.max(limit, 1), 1000)) as any[];
    } catch { return []; }
  }

  /**
   * 按范围浏览会话（速查盘点模式）：创建时间落在窗口内，按创建时间倒序。
   * 只留有内容的会话（消息 ≥3 条或有摘要），探针 / 空会话不进列表。
   * carried = 窗口之前创建、但窗口内有新定稿的会话（长会话跨窗口继续工作时，这部分工作不该漏）。
   */
  browseSessions(scope: QueryScope, opts: { limit?: number } = {}): { total: number; withSummary: number; rows: SessionRow[]; carried: SessionRow[] } {
    const empty = { total: 0, withSummary: 0, rows: [], carried: [] };
    try {
      const pc = this.projectCond(scope);
      const hasWin = !!(scope && (scope.since || scope.until));
      const base = [CONTENT_SESS, pc.sql].filter(Boolean);
      const createdIn = hasWin ? `${SESS_CREATED} >= ? AND ${SESS_CREATED} < ?` : '';
      const createdParams = hasWin ? [Number(scope.since) || 0, Number(scope.until) || Number.MAX_SAFE_INTEGER] : [];
      const count = this.db.prepare(`
        SELECT COUNT(*) AS total, SUM(CASE WHEN s.summary <> '' THEN 1 ELSE 0 END) AS withSummary
        FROM radar_session s WHERE ${[...base, createdIn].filter(Boolean).join(' AND ')}
      `).get(...pc.params, ...createdParams) as any;
      const limit = Math.min(Math.max(opts.limit || 200, 1), 1000);
      const rows = this.db.prepare(`
        SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
          SELECT content FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
            AND m.role = 'user' AND m.content <> '' ORDER BY m.seq ASC LIMIT 1
        ) AS first_user
        FROM radar_session s
        WHERE ${[...base, createdIn].filter(Boolean).join(' AND ')}
        ORDER BY ${SESS_CREATED} DESC LIMIT ?
      `).all(...pc.params, ...createdParams, limit) as any[];
      // 跨窗口的长会话：窗口之前创建、窗口内有新定稿（这部分工作不该因为「按创建时间筛」漏掉）
      let carried: SessionRow[] = [];
      if (hasWin && createdParams[0] > 0) {
        const win = this.roundWindow(scope);
        carried = (this.db.prepare(`
          SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
            SELECT content FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
              AND m.role = 'user' AND m.content <> '' ORDER BY m.seq ASC LIMIT 1
          ) AS first_user
          FROM radar_session s
          WHERE ${SESS_CREATED} < ? AND EXISTS (
            SELECT 1 FROM radar_session_round r
            WHERE r.tool = s.tool AND r.session_id = s.session_id AND r.summary <> '' AND ${ROUND_IN_WINDOW}
          ) AND ${base.join(' AND ')}
          ORDER BY ${SESS_CREATED} DESC LIMIT ?
        `).all(createdParams[0], ...win.params, ...pc.params, 200) as any[]).map(rowToSession);
      }
      return { total: Number(count?.total) || 0, withSummary: Number(count?.withSummary) || 0, rows: rows.map(rowToSession), carried };
    } catch { return empty; }
  }

  /** 近期轮次定稿（遗留闭环原料）：供解析「结果与遗留」进今日待办候选，新鲜度按闭合时间 */
  recentRounds(windowMs: number, limit = 100): any[] {
    try {
      return this.db.prepare(`
        SELECT s.tool, s.session_id AS sessionId, s.title, r.summary, r.closed_at AS closedAt
        FROM radar_session_round r
        JOIN radar_session s ON s.tool = r.tool AND s.session_id = r.session_id
        WHERE r.closed_at >= ? AND r.summary <> '' AND IFNULL(s.muted, 0) = 0 AND IFNULL(s.value_score, 0) >= 3
        ORDER BY r.closed_at DESC LIMIT ?
      `).all(Date.now() - windowMs, Math.min(Math.max(limit, 1), 300)) as any[];
    } catch { return []; }
  }

  /**
   * 用量统计（近 N 天，纯 SQL 零 AI）：每日消息数/会话数（按工具）、各工具分布、
   * 消息时段分布（本地时间 0-23 点，工作节奏画像）。以消息 ts 为准（源活动时间）。
   *
   * 性能：原实现跑 3 条聚合 SQL，其中「各工具分布」没有合适的 WHERE/索引可走，SQLite 会全表扫描
   * radar_message（112k 行 / 2.8GB，含大段正文与工具输出），在主进程同步执行 400ms+，
   * 叠加概览页其它查询，打开知识库首页时主进程事件循环被堵住明显卡 UI。
   * 现在只按 ts 索引做一次覆盖索引扫描（只读 ts/tool/session_id 三列，不回表），
   * 在 JS 里一次聚合出三组结果，24k 行约 10ms。
   */
  usageStats(days = 14): { since: number; daily: any[]; tools: any[]; hours: number[] } {
    const since = Date.now() - days * 86_400_000;
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const dailyMap = new Map<string, { date: string; tool: string; messages: number; sessions: Set<string> }>();
    const toolMap = new Map<string, { tool: string; messages: number; sessions: Set<string> }>();
    const hours = new Array(24).fill(0);
    let rows: any[];
    try {
      // 新库走覆盖索引；旧库索引还没建出来时退回 idx_radar_message_ts（同样是 ts 范围索引）
      rows = this.db.prepare(
        'SELECT ts, tool, session_id FROM radar_message INDEXED BY idx_radar_message_usage WHERE ts >= ?',
      ).all(since) as any[];
    } catch {
      rows = this.db.prepare(
        'SELECT ts, tool, session_id FROM radar_message INDEXED BY idx_radar_message_ts WHERE ts >= ?',
      ).all(since) as any[];
    }
    for (const r of rows) {
      const ts = Number(r.ts) || 0;
      if (!ts) continue;
      const d = new Date(ts);
      const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const tool = String(r.tool || '');
      const sid = String(r.session_id || '');
      const dk = date + '\u0000' + tool;
      let dAgg = dailyMap.get(dk);
      if (!dAgg) {
        dAgg = { date, tool, messages: 0, sessions: new Set() };
        dailyMap.set(dk, dAgg);
      }
      dAgg.messages += 1;
      dAgg.sessions.add(sid);
      let tAgg = toolMap.get(tool);
      if (!tAgg) {
        tAgg = { tool, messages: 0, sessions: new Set() };
        toolMap.set(tool, tAgg);
      }
      tAgg.messages += 1;
      tAgg.sessions.add(sid);
      hours[d.getHours()] += 1;
    }
    const daily = [...dailyMap.values()]
      .map((a) => ({ date: a.date, tool: a.tool, messages: a.messages, sessions: a.sessions.size }))
      .sort((a, b) => b.date.localeCompare(a.date) || a.tool.localeCompare(b.tool));
    const tools = [...toolMap.values()]
      .map((t) => ({ tool: t.tool, messages: t.messages, sessions: t.sessions.size }))
      .sort((a, b) => b.messages - a.messages);
    return { since, daily, tools, hours };
  }

  /**
   * 未闭合轮次的会话（补摘扫描用，最新优先）：轮次游标（存档会话含终稿位置）之后
   * 还有内容，且工作结束于今天之前（今天仍活跃的等明天闭合）。
   * source_updated_at 时间窗 windowMs（默认 7 天，与摘要补摘窗口一致）只约束非冻结会话，
   * 冻结会话不受该窗限制但受存档宽限期约束——超出 7 天宽限（ingest 已停采）的不扫。
   * 引导期（功能上线首次扫描）传超大 windowMs 全量回溯历史积压。
   */
  sessionsWithUnclosedRounds(minScore: number, limit = 200, windowMs = 7 * 86_400_000): SessionRow[] {
    const todayStart = new Date().setHours(0, 0, 0, 0);
    const GRACE_MS = 7 * 86_400_000; // 冻结存档宽限期
    const graceCutoff = Date.now() - GRACE_MS;
    const rows = this.db.prepare(`
      SELECT s.*, ${this.stateExpr('s')} AS effective_state
      FROM radar_session s
      WHERE s.message_count > MAX(
              COALESCE((SELECT MAX(r.to_msg) FROM radar_session_round r
                        WHERE r.tool = s.tool AND r.session_id = s.session_id), 0),
              CASE WHEN s.frozen = 1 THEN s.archive_msg_count ELSE 0 END
            )
        AND s.source_updated_at < ?
        AND (s.frozen = 1 OR s.source_updated_at >= ?)
        AND s.value_score >= ?
        AND s.muted = 0
        AND (s.frozen = 0 OR (s.frozen_at > 0 AND s.frozen_at >= ?))
      ORDER BY s.source_updated_at DESC LIMIT ?
    `).all(todayStart, Date.now() - windowMs, minScore, graceCutoff, Math.min(limit, 500)) as any[];
    return rows.map(rowToSession);
  }

  /**
   * 项目轮次定稿清单（跨工具聚合，按项目分组）：项目记忆蒸馏的原料。
   * project_dir 做归一化分组（与 upsertSessionMeta 同口径：Windows 大小写折叠），
   * 轮次按闭合时间升序——蒸馏 prompt 需要时间线顺序。
   * localOnly=true 只取本机采集会话的轮次（生产面：项目档案蒸馏/记忆蒸馏）；
   * 缺省含影子轮次（消费面：问雷达素材），见跨设备方案 §4.5。
   */
  projectRounds(minScore: number, opts: { localOnly?: boolean } = {}): Map<string, { projectDir: string; rounds: any[] }> {
    const originCond = opts.localOnly ? " AND s.origin = 'local'" : '';
    const rows = this.db.prepare(`
      SELECT s.project_dir, s.tool, s.session_id, s.title,
             r.round_no, r.summary, r.from_msg, r.to_msg, r.closed_at, r.close_reason
      FROM radar_session_round r
      JOIN radar_session s ON s.tool = r.tool AND s.session_id = r.session_id
      WHERE IFNULL(s.muted, 0) = 0 AND s.value_score >= ? AND r.summary <> ''${originCond}
      ORDER BY s.project_dir, r.closed_at ASC
    `).all(minScore) as any[];
    const groups = new Map<string, { projectDir: string; rounds: any[] }>();
    for (const r of rows) {
      const key = RadarDb.normProject(r.project_dir);
      if (!key) continue;
      let g = groups.get(key);
      if (!g) { g = { projectDir: r.project_dir, rounds: [] }; groups.set(key, g); }
      g.rounds.push({
        tool: r.tool, sessionId: r.session_id, title: r.title,
        roundNo: r.round_no, summary: r.summary, closedAt: r.closed_at, closeReason: r.close_reason,
      });
    }
    return groups;
  }

  /** 项目记忆蒸馏游标（去重判断用；无记录返回 null） */
  projectMemory(projectKey: string): { distilledAt: number; roundCount: number; maxClosedAt: number } | null {
    const r = this.db.prepare(
      'SELECT distilled_at, round_count, max_closed_at FROM radar_project_memory WHERE project_key = ?',
    ).get(projectKey) as any;
    return r ? { distilledAt: r.distilled_at, roundCount: r.round_count, maxClosedAt: r.max_closed_at } : null;
  }

  /** 项目记忆蒸馏游标写回（worker 写入端专用；记录本轮蒸馏覆盖到哪些定稿） */
  saveProjectMemory(projectKey: string, projectDir: string, roundCount: number, maxClosedAt: number): void {
    this.db.prepare(`
      INSERT INTO radar_project_memory (project_key, project_dir, distilled_at, round_count, max_closed_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_key) DO UPDATE SET
        project_dir = excluded.project_dir,
        distilled_at = excluded.distilled_at,
        round_count = excluded.round_count,
        max_closed_at = excluded.max_closed_at
    `).run(projectKey, projectDir || '', Date.now(), roundCount || 0, maxClosedAt || 0);
  }

  /**
   * 断点续接：每个项目最近一轮定稿（项目维度去重取最新，跨工具）。
   * normProject 在 SQL 里用 lower() 复刻（Windows 大小写折叠）。
   */
  latestRoundPerProject(minScore: number, limit = 8): any[] {
    // 用单次扫描 + JS 分组取每个项目最近闭合的一轮，替代原来的相关子查询（逐轮找 MAX + LOWER 比较无索引）。
    // 实测 667 轮时原 SQL 主进程同步执行约 1.7s，打开雷达页会明显卡顿；改为下面写法约 8ms。
    const rows = this.db.prepare(`
      SELECT s.project_dir, s.tool, s.session_id, s.title, s.value_score,
             r.summary, r.closed_at
      FROM radar_session_round r
      JOIN radar_session s ON s.tool = r.tool AND s.session_id = r.session_id
      WHERE IFNULL(s.muted, 0) = 0 AND s.value_score >= ? AND r.summary <> ''
      ORDER BY r.closed_at DESC
    `).all(minScore) as any[];
    const max = Math.min(Math.max(limit, 1), 50);
    const seen = new Set<string>();
    const out: any[] = [];
    for (const r of rows) {
      if (r.project_dir == null) continue;
      const key = String(r.project_dir).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        projectDir: r.project_dir,
        tool: r.tool,
        sessionId: r.session_id,
        title: r.title,
        summary: r.summary || '',
        closedAt: r.closed_at,
      });
      if (out.length >= max) break;
    }
    return out;
  }

  /** 所有已采集会话 id（缺失判定） */
  sessionIds(): Map<string, Set<string>> {
    const map = new Map<string, Set<string>>();
    const rows = this.db.prepare('SELECT tool, session_id FROM radar_session').all() as any[];
    for (const r of rows) {
      if (!map.has(r.tool)) map.set(r.tool, new Set());
      map.get(r.tool)!.add(r.session_id);
    }
    return map;
  }

  /** 会话行（检索/展示） */
  getSession(tool: string, sessionId: string): SessionRow | null {
    const r = this.db.prepare(`
      SELECT *, ${this.stateExpr()} AS effective_state
      FROM radar_session WHERE tool = ? AND session_id = ?
    `).get(tool, sessionId) as any;
    return r ? rowToSession(r) : null;
  }

  /** 会话首条用户消息（原始问题；摘要详情页展示用）。无消息返回空串 */
  firstUserMessage(tool: string, sessionId: string): string {
    try {
      const r = this.db.prepare(
        "SELECT content FROM radar_message WHERE tool = ? AND session_id = ? AND role = 'user' AND content <> '' ORDER BY seq ASC LIMIT 1",
      ).get(tool, sessionId) as any;
      return String((r && r.content) || '');
    } catch { return ''; }
  }

  /** 用户提问条数（用户实际发出的消息数）。message_count 是原始记录数（claude-code 的思考/工具调用
   *  各占一条），不等于对话轮数；界面用它标出「N 轮提问」 */
  userMessageCount(tool: string, sessionId: string): number {
    try {
      const r = this.db.prepare(
        "SELECT count(*) AS c FROM radar_message WHERE tool = ? AND session_id = ? AND role = 'user' AND content <> ''",
      ).get(tool, sessionId) as any;
      return Number(r && r.c) || 0;
    } catch { return 0; }
  }

  /**
   * 对话口径统计（2026-12-30）：只统计有正文的用户/AI 消息（content <> ''），
   * 不含 thinking / 工具调用这类采集记录——摘要取材按 content 走，界面计数也用同一口径。
   * coveredSeq = 摘要覆盖到的原始记录序号（summary_msg_count）：seq ≤ 它的对话算已并入摘要。
   */
  dialogueStats(tool: string, sessionId: string, coveredSeq: number): { total: number; covered: number; userTotal: number } {
    try {
      const seq = Number(coveredSeq) || 0;
      const r = this.db.prepare(`
        SELECT count(*) AS total,
               SUM(CASE WHEN seq <= ? THEN 1 ELSE 0 END) AS covered,
               SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS userTotal
        FROM radar_message WHERE tool = ? AND session_id = ? AND content <> ''
      `).get(seq, tool, sessionId) as any;
      const total = Number(r && r.total) || 0;
      return {
        total,
        covered: Math.min(Number(r && r.covered) || 0, total),
        userTotal: Number(r && r.userTotal) || 0,
      };
    } catch { return { total: 0, covered: 0, userTotal: 0 }; }
  }

  /** 按 sessionId 查会话（知识库 MCP 用：search 结果的 ref 只带 sid）。
   *  同 id 在不同 tool 下可能有行，取源里最近更新的一条。 */
  getSessionById(sessionId: string): SessionRow | null {
    const r = this.db.prepare(`
      SELECT *, ${this.stateExpr()} AS effective_state
      FROM radar_session WHERE session_id = ?
      ORDER BY source_updated_at DESC LIMIT 1
    `).get(sessionId) as any;
    return r ? rowToSession(r) : null;
  }

  /** 生效状态 SQL 片段：running 且超过 ZOMBIE_MS 无同步心跳 → 读路径视为 idle（只读投影，不落库）。
   *  worker 存活时 ingest 每轮都会刷新在源里仍存在的会话的 synced_at（约 60s 一次），
   *  worker 挂掉/崩溃循环时 synced_at 冻结，靠它保证 UI 不会永远显示「运行中」。 */
  private stateExpr(alias = ''): string {
    const p = alias ? `${alias}.` : '';
    return `CASE WHEN ${p}state = 'running' AND MAX(${p}state_changed_at, ${p}synced_at) < ${Date.now() - ZOMBIE_MS} THEN 'idle' ELSE ${p}state END`;
  }

  /** 当前标记为 running 的会话（worker 启动时预置监控表，防重启后重复发 running 事件） */
  runningSessionIds(): { tool: string; sessionId: string }[] {
    const rows = this.db.prepare(
      "SELECT tool, session_id FROM radar_session WHERE state = 'running'",
    ).all() as any[];
    return rows.map((r) => ({ tool: r.tool, sessionId: r.session_id }));
  }

  /**
   * 启动清扫：上次运行 worker 中途挂掉时来不及转 idle 的僵尸 running 会话，直接归位。
   * 心跳 = MAX(state_changed_at, synced_at)（ingest 每轮都会刷新在源里仍存在的会话的 synced_at），
   * 超过 idleTimeoutMs 没心跳说明 worker 已停摆至少一轮，不可能仍在运行。只改投影，不补发事件。
   */
  sweepStaleRunning(idleTimeoutMs: number): number {
    const info = this.db.prepare(`
      UPDATE radar_session SET state = 'idle', state_changed_at = ?
      WHERE state = 'running' AND MAX(state_changed_at, synced_at) < ?
    `).run(Date.now(), Date.now() - idleTimeoutMs);
    return Number(info.changes);
  }

  /** 状态跃迁写入 + 会话 state 投影（monitor 落点） */
  applyStateEvents(events: { tool: string; sessionId: string; state: string; ts: number }[]): void {
    const now = Date.now();
    this.withTx(() => {
      const ins = this.db.prepare(
        'INSERT INTO radar_state_event (tool, session_id, state, ts) VALUES (?, ?, ?, ?)');
      const upd = this.db.prepare(`
        INSERT INTO radar_session (tool, session_id, state, state_changed_at, synced_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(tool, session_id) DO UPDATE SET
          state = excluded.state, state_changed_at = excluded.state_changed_at, synced_at = excluded.synced_at
      `);
      for (const e of events) {
        ins.run(e.tool, e.sessionId, e.state, e.ts || now);
        upd.run(e.tool, e.sessionId, e.state, e.ts || now, now);
      }
    });
  }

  /**
   * 规则价值分（0-5，越高越重要）。只用库里现成的聚合信号，零 AI 成本：
   *   轮数（用户消息数）、用户输入字数、AI 输出字数、会话时长。
   * ≥3 视为高价值：列表打标 + 作为 AI 摘要的门槛（水会话不调模型）。
   */
  computeValueScore(tool: string, sessionId: string): number {
    const agg = this.db.prepare(`
      SELECT
        SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS rounds,
        SUM(CASE WHEN role = 'user' THEN length(content) ELSE 0 END) AS userChars,
        SUM(CASE WHEN role = 'assistant' THEN length(content) ELSE 0 END) AS aiChars
      FROM radar_message WHERE tool = ? AND session_id = ?
    `).get(tool, sessionId) as any;
    const s = this.db.prepare(
      'SELECT source_created_at, source_updated_at FROM radar_session WHERE tool = ? AND session_id = ?',
    ).get(tool, sessionId) as any;
    if (!s) return 0;
    const rounds = Number(agg?.rounds) || 0;
    const userChars = Number(agg?.userChars) || 0;
    const aiChars = Number(agg?.aiChars) || 0;
    const durationMs = Math.max(0, (s.source_updated_at || 0) - (s.source_created_at || 0));
    let score = 0;
    if (rounds >= 3) score += 1;
    if (rounds >= 10) score += 1;
    if (userChars >= 400) score += 1;
    if (aiChars >= 4000) score += 1;
    if (durationMs >= 10 * 60_000) score += 1;
    return score;
  }

  /** 收口时落价值分（只增不减：会话后续增长只会让分数上升，重复触发无副作用） */
  saveValueScore(tool: string, sessionId: string, score: number): void {
    this.db.prepare(`
      UPDATE radar_session SET value_score = MAX(value_score, ?)
      WHERE tool = ? AND session_id = ?
    `).run(score, tool, sessionId);
  }

  /**
   * 价值分滚动刷新：对全部有内容的会话重算分数，只写变化的行。
   * 价值分是动态的——会话被捡起来续聊后（轮数/字数/时长增长）分数应该跟着涨；
   * 收口时实时算 + 这里定期兜底（启动全量 + 运行中每 10 分钟），三路保证时效。
   * 纯 SQL 聚合，千级会话毫秒级；saveValueScore 用 MAX 保证只增不减。
   */
  refreshValueScores(): number {
    const rows = this.db.prepare(
      'SELECT tool, session_id, value_score, source_created_at, source_updated_at FROM radar_session WHERE message_count > 0',
    ).all() as any[];
    let changed = 0;
    for (const r of rows) {
      try {
        const score = this.computeValueScore(r.tool, r.session_id);
        if (score !== (r.value_score || 0)) { this.saveValueScore(r.tool, r.session_id, score); changed++; }
      } catch { /* 单个失败不影响整体 */ }
    }
    return changed;
  }

  /** AI 摘要写回（worker 写入端专用；summary_msg_count 用于判断会话又长出了多少新内容；
   *  category 从摘要卡「会话类型」行解析落列，供档案页筛选；
   *  summaryAt = AI 对话时间（摘要对应的原始会话时间，0 时兜底当前时间）；
   *  summaryUpdatedAt = 摘要更新时间（0 时取当前时间）；摘要创建时间首次写入时落定后不再改 */
  saveSummary(tool: string, sessionId: string, summary: string, msgCount: number, category = '', summaryAt = 0, summaryUpdatedAt = 0, model = ''): void {
    const now = Date.now();
    const updatedAt = summaryUpdatedAt > 0 ? summaryUpdatedAt : now;
    this.db.prepare(`
      UPDATE radar_session SET summary = ?, summary_msg_count = ?, summary_at = ?, category = ?,
        summary_updated_at = ?, summary_model = ?,
        summary_created_at = CASE WHEN summary_created_at > 0 THEN summary_created_at ELSE ? END
      WHERE tool = ? AND session_id = ?
    `).run(summary || '', msgCount || 0, summaryAt > 0 ? summaryAt : now, String(category || '').slice(0, 40),
      updatedAt, String(model || '').slice(0, 60), updatedAt, tool, sessionId);
  }

  /** 分块摘要指纹写回（worker 写入端专用）：提示词版本 / 模型 / 各块指纹 / 尾巴指纹的合并哈希，
   *  一致说明该会话在当前提示词与模型下已是最新——实时触发与全量重摘据此跳过，不花 AI 调用 */
  saveDigestMark(tool: string, sessionId: string, mark: string): void {
    this.db.prepare('UPDATE radar_session SET digest_mark = ? WHERE tool = ? AND session_id = ?')
      .run(String(mark || ''), tool, sessionId);
  }

  /** 上次摘要落盘笔记库的指纹（增量同步去重：与当前指纹一致则跳过落盘；无记录返回空串） */
  getNoteSyncMark(tool: string, sessionId: string): string {
    try {
      const r = this.db.prepare('SELECT note_sync_mark FROM radar_session WHERE tool = ? AND session_id = ?').get(tool, sessionId) as any;
      return String((r && r.note_sync_mark) || '');
    } catch { return ''; }
  }

  /** 摘要落盘指纹写回（worker 写入端专用；落盘成功或确认无需写入后调用） */
  saveNoteSyncMark(tool: string, sessionId: string, mark: string): void {
    this.db.prepare('UPDATE radar_session SET note_sync_mark = ? WHERE tool = ? AND session_id = ?')
      .run(String(mark || ''), tool, sessionId);
  }

  /** 无价值标记写回（worker 写入端专用）：muted=1 退出摘要队列与检索面，列表仍可见可取消 */
  setMuted(tool: string, sessionId: string, muted: boolean): void {
    this.db.prepare('UPDATE radar_session SET muted = ? WHERE tool = ? AND session_id = ?')
      .run(muted ? 1 : 0, tool, sessionId);
  }

  /** 会话标题写回（worker 写入端专用；AI 摘要驱动的低质标题升级，标题也参与会话级检索）。
   *  original_title 为空时先把旧标题存为原标题；title_source 默认记 ai（人工改名传 manual）。 */
  updateTitle(tool: string, sessionId: string, title: string, source = 'ai'): void {
    this.db.prepare(`
      UPDATE radar_session
         SET original_title = CASE WHEN original_title = '' THEN title ELSE original_title END,
             title = ?, title_source = ?
       WHERE tool = ? AND session_id = ?
    `).run(String(title || ''), String(source || 'ai'), tool, sessionId);
  }

  /**
   * 按「工具 + 会话短锚」反查完整会话 id（旧格式摘要文件结构升级用：文件名只有短锚，
   * 反查本机 radar.db 补 frontmatter.id；查不到返回 null，升级后 id 留空、不进影子索引）。
   */
  findSessionByTag(tool: string, tag: string): { sessionId: string; summary: string } | null {
    // 短锚口径 = session_id 去掉非字母数字后的前 8 位（与文件名锚 sessionTag 同款）。
    // 此前用 LIKE 'tag%' 前缀匹配：mvs_…/sess_… 等带分隔符的 id 永远匹配不上（锚已把
    // 分隔符剥掉），导致结构升级反查全部落空、frontmatter.id 留空。按工具取行后 JS 侧比对。
    const t = String(tag || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
    if (!tool || !t) return null;
    try {
      const rows = this.db.prepare(
        'SELECT session_id, summary FROM radar_session WHERE tool = ?',
      ).all(tool) as any[];
      for (const r of rows) {
        const sid = String(r.session_id || '');
        if (!sid) continue;
        const sidTag = sid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase();
        if ((sidTag && sidTag.startsWith(t)) || sid.toLowerCase().startsWith(t)) {
          return { sessionId: sid, summary: String(r.summary || '') };
        }
      }
      return null;
    } catch { return null; }
  }

  /**
   * 笔记库会话文件回填单条（note-import 管道，worker 写入端专用，扫描与解析在 note-import.ts）：
   *  - 无行 → 插影子会话（origin='file'：无正文无游标，仅元数据+摘要+轮次，供档案页/检索/问雷达消费）；
   *  - 本机行（origin='local'）→ 不碰来源与元数据，只做内容同步：摘要以文件为准（人工编辑的摘要
   *    经此回流索引），机器自写内容两边一致则零写入；
   *  - 影子行 → 文件是正本，元数据+摘要全量跟随；
   *  - 轮次按 round_no 覆盖式 upsert，文件是正本——但本机行 + 机器自写文件 + 库里已是分块摘要时以库为准（见函数内注释）。
   * 返回 'inserted' | 'updated' | 'unchanged'（供日志）。
   */
  upsertSessionFromNote(e: NoteImportEntry): 'inserted' | 'updated' | 'unchanged' {
    const now = Date.now();
    // 三个时间字段（正本 frontmatter 为准，绝不拿导入时刻冒充）：
    //   summaryAt = AI 对话时间；summaryCreatedAt = 摘要创建时间；summaryUpdatedAt = 摘要更新时间
    const summaryAt = Number(e.summaryAt) || Number(e.updatedTs) || now;
    const summaryCreatedAt = Number(e.summaryCreatedAt) || summaryAt;
    const summaryUpdatedAt = Number(e.summaryUpdatedAt) || summaryAt;
    const row = this.db.prepare(
      'SELECT origin, summary, summary_at, summary_created_at, summary_updated_at, note_sync_mark FROM radar_session WHERE tool = ? AND session_id = ?',
    ).get(e.tool, e.sessionId) as any;
    let result: 'inserted' | 'updated' | 'unchanged' = 'unchanged';
    this.withTx(() => {
      if (!row) {
        this.db.prepare(`
          INSERT INTO radar_session
            (tool, session_id, project_dir, title, original_title, title_source, message_count, source_updated_at, source_created_at,
             captured_at, synced_at, last_synced_seq, state, state_changed_at, summary, summary_msg_count,
             summary_at, summary_created_at, summary_updated_at, category, note_sync_mark, origin, missing_since)
          VALUES (?, ?, ?, ?, ?, 'tool', 0, ?, ?, ?, ?, 0, 'file', ?, ?, 0, ?, ?, ?, ?, ?, 'file', 0)
        `).run(e.tool, e.sessionId, RadarDb.normProject(e.projectDir), e.title || '',
          e.originalTitle || e.title || '',
          e.updatedTs || now, e.createdTs || e.updatedTs || now, now, now,
          e.updatedTs || now, e.summary || '', summaryAt, summaryCreatedAt, summaryUpdatedAt,
          e.category || '', e.mark || '');
        result = 'inserted';
      } else if (row.origin === 'local') {
        // 本机行：摘要/三时间字段以文件为准（人工编辑或补写落盘回流索引）；会话元数据与来源不碰
        const diff = String(row.summary || '') !== e.summary
          || Number(row.summary_at || 0) !== summaryAt
          || Number(row.summary_created_at || 0) !== summaryCreatedAt
          || Number(row.summary_updated_at || 0) !== summaryUpdatedAt;
        if (diff) {
          this.db.prepare(
            'UPDATE radar_session SET summary = ?, summary_at = ?, summary_created_at = ?, summary_updated_at = ?, category = ? WHERE tool = ? AND session_id = ?',
          ).run(e.summary || '', summaryAt, summaryCreatedAt, summaryUpdatedAt, e.category || '', e.tool, e.sessionId);
          result = 'updated';
        }
        // 落盘指纹对齐文件当前内容：人工编辑后旧指纹会诱导补摘兜底反复重写文件
        if (String(row.note_sync_mark || '') !== e.mark) {
          this.db.prepare('UPDATE radar_session SET note_sync_mark = ? WHERE tool = ? AND session_id = ?')
            .run(e.mark || '', e.tool, e.sessionId);
          if (result === 'unchanged') result = 'updated';
        }
      } else {
        this.db.prepare(`
          UPDATE radar_session SET
            project_dir = ?, title = ?,
            original_title = CASE WHEN original_title = '' THEN ? ELSE original_title END,
            source_updated_at = ?,
            source_created_at = CASE WHEN source_created_at = 0 THEN ? ELSE source_created_at END,
            summary = ?, summary_msg_count = 0, summary_at = ?, summary_created_at = ?, summary_updated_at = ?,
            category = ?, note_sync_mark = ?,
            state = 'file', state_changed_at = ?, shadow_missing_since = 0
          WHERE tool = ? AND session_id = ? AND origin = 'file'
        `).run(RadarDb.normProject(e.projectDir), e.title || '', e.originalTitle || e.title || '', e.updatedTs || now,
          e.createdTs || e.updatedTs || now, e.summary || '', summaryAt, summaryCreatedAt, summaryUpdatedAt,
          e.category || '', e.mark || '', e.updatedTs || now, e.tool, e.sessionId);
        result = 'updated';
      }
      // 轮次时间线回填——谁说了算：
      //   影子行 / 人工改过的文件 → 文件是正本，按 round_no 覆盖式 upsert（人工编辑经此回流索引）；
      //   本机行 + 机器自写文件（未人工修改）且库里已是分块摘要（带指纹）→ radar.db 是正本，
      //   笔记只是它的镜像，不回写（否则机器落盘失败 / 崩溃留下的旧文件会把刚写好的块摘要冲回旧稿）。
      //   「> 问：」原始问题只在文件里有时才回写，老文件没有这些行不抹掉库里的值。
      const dbOwnsRounds = !!row && row.origin === 'local' && !e.humanEdited
        && !!this.db.prepare(`SELECT 1 FROM radar_session_round WHERE tool = ? AND session_id = ? AND fingerprint <> '' LIMIT 1`)
          .get(e.tool, e.sessionId);
      if (!dbOwnsRounds) {
        const upsert = this.db.prepare(`
          INSERT INTO radar_session_round
            (tool, session_id, round_no, summary, from_msg, to_msg, closed_at, close_reason, questions)
          VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)
          ON CONFLICT(tool, session_id, round_no) DO UPDATE SET
            summary = excluded.summary, close_reason = excluded.close_reason,
            questions = CASE WHEN excluded.questions <> '' THEN excluded.questions ELSE radar_session_round.questions END
          WHERE summary <> excluded.summary OR close_reason <> excluded.close_reason
            OR (excluded.questions <> '' AND questions <> excluded.questions)
        `);
        for (const r of e.rounds || []) {
          if (!r.no || !r.text) continue;
          upsert.run(e.tool, e.sessionId, r.no, r.text, r.closedTs || 0, r.reason || '', RadarDb.encodeQuestions(r.questions));
        }
      }
    });
    return result;
  }

  /**
   * 影子会话缺失标记：本轮扫描没看到的影子行记下文件消失时刻（shadow_missing_since），重新出现则清标记。
   * 只标记、不删行（2026-12-19 用户决策：不设任何自动清理）——笔记文件删除、或被真实会话行取代之后，
   * 影子行连同摘要与轮次都留在库里。origin='local' 的行不参与。返回当前处于缺失状态的影子行数。
   */
  markShadowSessions(seenKeys: string[]): number {
    const seen = new Set(seenKeys);
    const now = Date.now();
    let rows: any[] = [];
    try {
      rows = this.db.prepare(
        "SELECT tool, session_id, shadow_missing_since FROM radar_session WHERE origin = 'file'",
      ).all() as any[];
    } catch { return 0; }
    let missing = 0;
    this.withTx(() => {
      const mark = this.db.prepare(
        'UPDATE radar_session SET shadow_missing_since = ? WHERE tool = ? AND session_id = ? AND shadow_missing_since = 0');
      const clear = this.db.prepare(
        'UPDATE radar_session SET shadow_missing_since = 0 WHERE tool = ? AND session_id = ? AND shadow_missing_since <> 0');
      for (const r of rows) {
        if (seen.has(`${r.tool}/${r.session_id}`)) {
          if (Number(r.shadow_missing_since) || 0) clear.run(r.tool, r.session_id);
          continue;
        }
        missing++;
        if (!Number(r.shadow_missing_since || 0)) mark.run(now, r.tool, r.session_id);
      }
    });
    return missing;
  }

  /**
   * 需要补/重摘的「已终结」会话（存量补摘要用，最新优先）：终结 = 手动存档（冻结）
   * 或搁置超过静默期（source_updated_at 距今 ≥2 天，一轮工作事实上结束）。
   * 门槛：没摘要的、摘要后新内容 ≥2 条的、或源被重采缩水的（摘要比消息还多，旧素材留底）。
   * 阈值 2 与 radar-digest 的 MIN_NEW_MSGS 对齐；精确过滤（含静默期）在 digestOne 再兜一道。
   * 无价值会话（muted）不参与补摘。
   */
  sessionsNeedingSummary(minScore: number, limit = 200): SessionRow[] {
    // 与 radar-digest 的 DIGEST_STALE_MS 对齐（不直接 import，避免 worker 读路径引入主进程依赖环）
    const DIGEST_STALE_MS = 2 * 86_400_000;
    // 补摘时间截止：非冻结会话只补最近 7 天。摘要跟随更新——没更新的会话不摘要，
    // 窗口只兜两个「有更新」场景：应用没开着时收口的会话补摘 + 生成失败后的重试。
    // 此前没有下限，按时间倒序逐轮把全部历史会话摘完，几个月前的老会话不断冒出
    // "新摘要"，污染雷达页与笔记库落盘副本。手动存档（frozen = 1）不受该窗口限制。
    const BACKFILL_WINDOW_MS = 7 * 86_400_000;
    const staleCutoff = Date.now() - DIGEST_STALE_MS;
    const recentCutoff = Date.now() - BACKFILL_WINDOW_MS;
    const rows = this.db.prepare(`
      SELECT *, ${this.stateExpr()} AS effective_state
      FROM radar_session
      WHERE (frozen = 1 OR (source_updated_at <= ? AND source_updated_at >= ?))
        AND value_score >= ?
        AND muted = 0
        AND (summary = ''
             OR message_count - summary_msg_count >= 2
             OR summary_msg_count > message_count)
      ORDER BY source_updated_at DESC LIMIT ?
    `).all(staleCutoff, recentCutoff, minScore, Math.min(limit, 500)) as any[];
    return rows.map(rowToSession);
  }

  /**
   * 活跃会话的暂存稿补刷新候选（定时巡检用，2026-12-30）：
   * 持续 running 的会话几乎不出现「静默 3 分钟」的 idle 事件，实时摘要因此长期不触发；
   * 巡检扫 state=running、有新增消息（message_count > summary_msg_count）、未冻结、未静音、
   * 价值分达标，且距上次摘要已过冷却期（无摘要或 summary_updated_at ≤ now - minAgeMs）的会话。
   */
  sessionsNeedingRollingRefresh(minScore: number, minAgeMs: number, limit = 200): SessionRow[] {
    const cutoff = Date.now() - minAgeMs;
    const rows = this.db.prepare(`
      SELECT *, ${this.stateExpr()} AS effective_state
      FROM radar_session
      WHERE state = 'running'
        AND message_count > summary_msg_count
        AND frozen = 0
        AND muted = 0
        AND value_score >= ?
        AND (summary = '' OR summary_updated_at = 0 OR summary_updated_at <= ?)
      ORDER BY source_updated_at DESC LIMIT ?
    `).all(minScore, cutoff, Math.min(limit, 500)) as any[];
    return rows.map(rowToSession);
  }

  /**
   * 近期有新增、但已经不在 running 的会话（实时摘要兜底，2026-12-30）：
   * 应用启动前就收口的会话（桌面端 / 终端都算）收口时没有 idle 事件、state 也不是 running，
   * 补摘扫描又只收「搁置 ≥2 天/冻结」的会话 → 这中间的会话一直等不到摘要。
   * 取最近 sinceMs 内更新过、message_count 有超过已摘条数的新增、未冻结未静音、价值分达标、
   * 且没有摘要或距上次摘要已过冷却期（minAgeMs）的会话；不含过老的历史积压（由补摘扫描负责）。
   */
  sessionsNeedingRecentRealtime(minScore: number, sinceMs: number, minAgeMs: number, limit = 200): SessionRow[] {
    const cutoff = Date.now() - minAgeMs;
    const since = Date.now() - sinceMs;
    const rows = this.db.prepare(`
      SELECT *, ${this.stateExpr()} AS effective_state
      FROM radar_session
      WHERE message_count > summary_msg_count
        AND frozen = 0
        AND muted = 0
        AND value_score >= ?
        AND source_updated_at >= ?
        AND (summary = '' OR summary_updated_at = 0 OR summary_updated_at <= ?)
      ORDER BY source_updated_at DESC LIMIT ?
    `).all(minScore, since, cutoff, Math.min(limit, 500)) as any[];
    return rows.map(rowToSession);
  }

  /** 全量重摘候选（分页枚举，最近更新优先）：本机采集、未静音、价值分达标、有内容的会话；
   *  含已存档会话（同步刷新 archive_summary），排除 MengTide 自有对话（走 chat-digest 自己的流水线） */
  sessionsForDigestAll(minScore: number, limit = 100, offset = 0, excludeTool = 'qihang'): SessionRow[] {
    return (this.db.prepare(`
      SELECT s.*, ${this.stateExpr('s')} AS effective_state
      FROM radar_session s
      WHERE s.origin = 'local' AND IFNULL(s.muted, 0) = 0 AND s.value_score >= ?
        AND s.message_count >= 3 AND s.tool <> ?
      ORDER BY s.source_updated_at DESC LIMIT ? OFFSET ?
    `).all(minScore, excludeTool, Math.min(Math.max(limit, 1), 500), Math.max(offset, 0)) as any[]).map(rowToSession);
  }

  /** 近期活跃会话的顶层卡片（待办候选原料）：块级「结果与遗留」已在归并时消解，
   *  以顶层卡片为准才不会把"第 3 段待验证、第 4 段已验证通过"的旧遗留当成待办捞出来 */
  recentSessionCards(windowMs: number, limit = 100): Array<{ tool: string; sessionId: string; title: string; summary: string; sourceUpdatedAt: number }> {
    try {
      return this.db.prepare(`
        SELECT tool, session_id AS sessionId, title, summary, source_updated_at AS sourceUpdatedAt
        FROM radar_session
        WHERE summary <> '' AND IFNULL(muted, 0) = 0 AND IFNULL(value_score, 0) >= 3 AND source_updated_at >= ?
        ORDER BY source_updated_at DESC LIMIT ?
      `).all(Date.now() - windowMs, Math.min(Math.max(limit, 1), 500)) as any[];
    } catch { return []; }
  }

  /** 每个项目最近 N 个会话的顶层卡片（项目记忆 / 记忆蒸馏素材）。
   *  返回形状与 projectRounds 一致（rounds 数组），消费方换一个方法名即可；
   *  顶层卡片是按主题归并过的会话级摘要，比"最近 20 个块"覆盖得更全 */
  projectSessionCards(minScore: number, opts: { localOnly?: boolean; limitPerProject?: number } = {}): Map<string, { projectDir: string; rounds: any[] }> {
    const originCond = opts.localOnly ? " AND origin = 'local'" : '';
    const per = Math.min(Math.max(opts.limitPerProject || 20, 1), 100);
    const rows = this.db.prepare(`
      SELECT project_dir, tool, session_id, title, summary, source_updated_at
      FROM radar_session
      WHERE IFNULL(muted, 0) = 0 AND value_score >= ? AND summary <> ''${originCond}
      ORDER BY project_dir, source_updated_at ASC
    `).all(minScore) as any[];
    const groups = new Map<string, { projectDir: string; rounds: any[] }>();
    for (const r of rows) {
      const key = RadarDb.normProject(r.project_dir);
      if (!key) continue;
      let g = groups.get(key);
      if (!g) { g = { projectDir: r.project_dir, rounds: [] }; groups.set(key, g); }
      g.rounds.push({
        tool: r.tool, sessionId: r.session_id, title: r.title, roundNo: 0,
        summary: r.summary || '', closedAt: r.source_updated_at, closeReason: 'card',
      });
      if (g.rounds.length > per) g.rounds.shift();
    }
    return groups;
  }

  /** 会话分页列表（按工具筛选 + 最近更新排序） */
  listSessions(opts: { tool?: string; limit?: number; offset?: number }): { total: number; rows: SessionRow[] } {
    const limit = Math.min(Math.max(opts.limit || 50, 1), 200);
    const offset = Math.max(opts.offset || 0, 0);
    const where = opts.tool ? 'WHERE tool = ?' : '';
    const params: any[] = opts.tool ? [opts.tool] : [];
    const total = (this.db.prepare(`SELECT count(*) c FROM radar_session ${where}`).get(...params) as any).c;
    const rows = this.db.prepare(`
      SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
        SELECT count(*) FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
      ) AS actual_count, (
        SELECT content FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
          AND m.role = 'user' AND m.content <> '' ORDER BY m.seq ASC LIMIT 1
      ) AS first_user
      FROM radar_session s ${where}
      ORDER BY ${this.stateExpr('s')} = 'running' DESC, s.source_updated_at DESC LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as any[];
    return { total, rows: rows.map(rowToSession) };
  }

  /**
   * 按源会话更新时间范围查询，先过滤再限量；limit=null 返回范围内全部会话。
   * localOnly=true 只取本机采集的会话（origin='local'）——简报/周报等「生产面」素材用
   * （影子会话 origin='file' 只参与展示与检索，不进生产，见跨设备方案 §4.5 单写者规则）。
   */
  sessionsByRange(start: number, end: number, limit: number | null = 20, opts: { localOnly?: boolean } = {}): { total: number; rows: SessionRow[] } {
    const originCond = opts.localOnly ? " AND s.origin = 'local'" : '';
    const total = (this.db.prepare(
      `SELECT count(*) c FROM radar_session s WHERE s.source_updated_at >= ? AND s.source_updated_at < ?${originCond}`,
    ).get(start, end) as any).c;
    const limitClause = limit === null ? '' : 'LIMIT ?';
    const params: any[] = [start, end];
    if (limit !== null) params.push(Math.min(Math.max(limit, 1), 200));
    const rows = this.db.prepare(`
      SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
        SELECT count(*) FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
      ) AS actual_count
      FROM radar_session s
      WHERE s.source_updated_at >= ? AND s.source_updated_at < ?${originCond}
      ORDER BY s.source_updated_at DESC ${limitClause}
    `).all(...params) as any[];
    return { total: Number(total) || 0, rows: rows.map(rowToSession) };
  }

  /**
   * 跨设备简报素材：他机同步的影子会话（origin='file'，由笔记库「会话/」回填）在时间窗内定稿的轮次。
   * 本机采集行（origin='local'）由昨日简报走 localOnly 的会话/消息口径，这里只补他机数据，避免重复。
   */
  syncedRoundsByRange(start: number, end: number): Array<{ projectDir: string; tool: string; sessionId: string; title: string; roundNo: number; summary: string; closedAt: number }> {
    const rows = this.db.prepare(`
      SELECT s.project_dir, s.tool, s.session_id, s.title, r.round_no, r.summary, r.closed_at
      FROM radar_session_round r
      JOIN radar_session s ON s.tool = r.tool AND s.session_id = r.session_id
      WHERE s.origin = 'file' AND IFNULL(s.muted, 0) = 0 AND r.summary <> ''
        AND r.closed_at >= ? AND r.closed_at < ?
      ORDER BY r.closed_at ASC
    `).all(start, end) as any[];
    return rows.map((r) => ({
      projectDir: String(r.project_dir || ''),
      tool: String(r.tool || ''),
      sessionId: String(r.session_id || ''),
      title: String(r.title || ''),
      roundNo: Number(r.round_no) || 0,
      summary: String(r.summary || ''),
      closedAt: Number(r.closed_at) || 0,
    }));
  }

  /** 跨设备简报素材：摘要时间落在时间窗内的他机影子会话（昨日没有定稿轮次时的顶部摘要兜底） */
  syncedSessionsBySummaryRange(start: number, end: number): Array<{ projectDir: string; tool: string; sessionId: string; title: string; summary: string; summaryAt: number }> {
    const rows = this.db.prepare(`
      SELECT project_dir, tool, session_id, title, summary, summary_at
      FROM radar_session
      WHERE origin = 'file' AND IFNULL(muted, 0) = 0 AND summary <> ''
        AND summary_at >= ? AND summary_at < ?
      ORDER BY summary_at ASC
    `).all(start, end) as any[];
    return rows.map((r) => ({
      projectDir: String(r.project_dir || ''),
      tool: String(r.tool || ''),
      sessionId: String(r.session_id || ''),
      title: String(r.title || ''),
      summary: String(r.summary || ''),
      summaryAt: Number(r.summary_at) || 0,
    }));
  }

  /** 某会话的消息（时间升序） */
  getMessages(tool: string, sessionId: string, limit = 2000): any[] {
    return this.db.prepare(`
      SELECT seq, role, content, thinking, tools_json AS toolsJson, ts
      FROM radar_message WHERE tool = ? AND session_id = ? ORDER BY seq ASC LIMIT ?
    `).all(tool, sessionId, limit) as any[];
  }

  /** 某会话在时间窗内的消息（ts 升序）：昨日简报按日切片，避免把整段历史当成昨日动态 */
  messagesByRange(tool: string, sessionId: string, start: number, end: number, limit = 2000): any[] {
    return this.db.prepare(`
      SELECT seq, role, content, ts
      FROM radar_message WHERE tool = ? AND session_id = ? AND ts >= ? AND ts < ?
      ORDER BY seq ASC LIMIT ?
    `).all(tool, sessionId, start, end, limit) as any[];
  }

  /** 分块摘要取材专用：某会话全部消息，不设条数上限（存量 getMessages 的 LIMIT 2000 会把超长会话
   *  的尾部整个截掉——3678 条的会话最后 3 小时任何摘要都看不到）。
   *  摘要只用得上正文开头与工具调用的名字 / 路径，SQL 内截断：不把 200KB 的单条正文和 16KB 的工具 JSON 拉进主进程 */
  getDigestMessages(tool: string, sessionId: string): any[] {
    return this.db.prepare(`
      SELECT seq, role, substr(content, 1, 4000) AS content, substr(tools_json, 1, 6000) AS toolsJson, ts
      FROM radar_message WHERE tool = ? AND session_id = ? ORDER BY seq ASC
    `).all(tool, sessionId) as any[];
  }

  /** 某会话的状态时间线 */
  stateEvents(tool: string, sessionId: string, limit = 200): any[] {
    return this.db.prepare(`
      SELECT state, ts FROM radar_state_event
      WHERE tool = ? AND session_id = ? ORDER BY ts DESC LIMIT ?
    `).all(tool, sessionId, limit) as any[];
  }

  /** 全文检索（消息级）。≥3 连续字符走 FTS5 trigram；更短的关键词回退 LIKE（中文 2 字词常见）。
   *  无价值会话（muted）不参与检索；行带 valueScore 供问雷达加权排序。 */
  searchMessages(q: string, limit = 50, offset = 0): any[] {
    const term = this.ftsTerm(q);
    const raw = String(q || '').trim();
    if (!term) {
      const rows = this.db.prepare(`
        SELECT m.tool, m.session_id AS sessionId, m.seq, m.role, m.content, m.thinking,
               m.ts, s.title, s.project_dir AS projectDir, ${this.stateExpr('s')} AS state,
               s.value_score AS valueScore
        FROM radar_message m
        LEFT JOIN radar_session s ON s.tool = m.tool AND s.session_id = m.session_id
        WHERE (m.content LIKE ? ESCAPE '!' OR m.thinking LIKE ? ESCAPE '!') AND m.content <> ''
          AND IFNULL(s.muted, 0) = 0
        ORDER BY m.ts DESC LIMIT ? OFFSET ?
      `).all(`%${this.likeEscape(raw)}%`, `%${this.likeEscape(raw)}%`, limit, offset) as any[];
      return rows;
    }
    const rows = this.db.prepare(`
      SELECT m.tool, m.session_id AS sessionId, m.seq, m.role, m.content, m.thinking,
             m.ts, s.title, s.project_dir AS projectDir, ${this.stateExpr('s')} AS state,
             s.value_score AS valueScore, bm25(radar_message_fts, 6.0) AS score
      FROM radar_message_fts f
      JOIN radar_message m ON m.rowid = f.rowid
      LEFT JOIN radar_session s ON s.tool = m.tool AND s.session_id = m.session_id
      WHERE radar_message_fts MATCH ? AND m.content <> '' AND IFNULL(s.muted, 0) = 0
      ORDER BY score ASC, m.ts DESC LIMIT ? OFFSET ?
    `).all(term, limit, offset);
    const out = rows as any[];
    // FTS 只索引 content，思维链里的关键词靠 LIKE 补一次；
    // 只在结果不满且是首页时才付这次全表扫描的代价。
    if (offset === 0 && out.length < limit && raw) {
      try {
        const seen = new Set(out.map((r) => `${r.tool}|${r.sessionId}|${r.seq}`));
        const extra = this.db.prepare(`
          SELECT m.tool, m.session_id AS sessionId, m.seq, m.role, m.content, m.thinking,
                 m.ts, s.title, s.project_dir AS projectDir, ${this.stateExpr('s')} AS state,
                 s.value_score AS valueScore
          FROM radar_message m
          LEFT JOIN radar_session s ON s.tool = m.tool AND s.session_id = m.session_id
          WHERE m.thinking LIKE ? ESCAPE '!' AND m.thinking <> '' AND IFNULL(s.muted, 0) = 0
          ORDER BY m.ts DESC LIMIT ?
        `).all(`%${this.likeEscape(raw)}%`, limit) as any[];
        for (const r of extra) {
          const key = `${r.tool}|${r.sessionId}|${r.seq}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(r);
          if (out.length >= limit) break;
        }
      } catch { /* 兜底失败不影响主查询 */ }
    }
    return out;
  }

  /**
   * 摘要分页列表（会话档案「摘要」视图）：summary 非空，按 **AI 对话时间** 倒序
   * （COALESCE(summary_at, source_updated_at)，不是摘要写入/导入时间）；
   * 支持工具筛选、会话类型筛选、关键词搜索与按日期筛选（date=YYYY-MM-DD，东八区自然日）。
   * 无价值会话（muted）不出现在摘要视图。
   */
  summariesPage(opts: { tool?: string; q?: string; category?: string; date?: string; page?: number; pageSize?: number }): { total: number; rows: SessionRow[] } {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(Math.max(Number(opts.pageSize) || 50, 1), 200);
    const conds: string[] = ["summary <> ''", 'muted = 0'];
    const params: any[] = [];
    if (opts.tool) { conds.push('tool = ?'); params.push(String(opts.tool)); }
    const range = this.dayRangeMs(String(opts.date || ''));
    if (range) {
      conds.push('COALESCE(NULLIF(summary_at, 0), source_updated_at) >= ? AND COALESCE(NULLIF(summary_at, 0), source_updated_at) < ?');
      params.push(range.start, range.end);
    }
    const cat = String(opts.category || '').trim();
    if (cat) { conds.push('category LIKE ?'); params.push(`%${this.likeEscape(cat)}%`); }
    const q = String(opts.q || '').trim();
    if (q) {
      conds.push('(summary LIKE ? OR title LIKE ? OR original_title LIKE ?)');
      const p = `%${this.likeEscape(q)}%`;
      params.push(p, p, p);
    }
    const where = `WHERE ${conds.join(' AND ')}`;
    const total = (this.db.prepare(`SELECT count(*) c FROM radar_session ${where}`).get(...params) as any).c;
    const rows = this.db.prepare(`
      SELECT *, ${this.stateExpr()} AS effective_state
      FROM radar_session ${where}
      ORDER BY COALESCE(NULLIF(summary_at, 0), source_updated_at) DESC, summary_created_at DESC, source_updated_at DESC LIMIT ? OFFSET ?
    `).all(...params, pageSize, (page - 1) * pageSize) as any[];
    return { total: Number(total) || 0, rows: rows.map(rowToSession) };
  }

  /** 某自然日（东八区）[start, end) 的 epoch 毫秒边界；格式非法返回 null */
  private dayRangeMs(dateStr: string): { start: number; end: number } | null {
    const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), -8, 0, 0);
    return { start, end: start + 86_400_000 };
  }

  /** 摘要按 AI 对话时间（东八区自然日）聚合计数：摘要日历标点/日期筛选用 */
  summaryDateCounts(opts: { tool?: string } = {}): { date: string; count: number }[] {
    try {
      const conds: string[] = ["summary <> ''", 'muted = 0'];
      const params: any[] = [];
      if (opts.tool) { conds.push('tool = ?'); params.push(String(opts.tool)); }
      const rows = this.db.prepare(`
        SELECT date((COALESCE(NULLIF(summary_at, 0), source_updated_at)) / 1000, 'unixepoch', '+8 hours') AS d,
               COUNT(*) AS c
        FROM radar_session WHERE ${conds.join(' AND ')}
        GROUP BY d ORDER BY d DESC
      `).all(...params) as any[];
      return rows
        .map((r) => ({ date: String(r.d || ''), count: Number(r.c) || 0 }))
        .filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date));
    } catch { return []; }
  }

  /** 会话级检索（摘要注入）：关键词 LIKE 匹配标题/摘要，按命中词数+价值分+更新时间排序。
   *  消息级检索的兜底：高频主题词的消息命中被少数会话刷满时，标题/摘要整串命中能直接点名会话。
   *  会话表行数小（千级），LIKE 全表扫描毫秒级，无需 FTS。
   *  含冻结会话：冻结只停采集，已沉淀的标题/摘要照常参与检索；无价值（muted）不参与。
   *  scope 限定项目，并要求会话创建时间落在窗口内。 */
  searchSessionsByText(keywords: string[], limit = 8, scope?: QueryScope): any[] {
    const kws = (keywords || []).filter((k) => k && k.length >= 2);
    if (!kws.length) return [];
    const pc = this.projectCond(scope);
    const created = this.createdInWindow(scope);
    const extra = [pc.sql, created.sql].filter(Boolean).join(' AND ');
    const seen = new Map<string, { row: any; hits: number }>();
    for (const kw of kws) {
      const p = `%${this.likeEscape(kw)}%`;
      let rows: any[] = [];
      try {
        rows = this.db.prepare(`
          SELECT tool, session_id AS sessionId, title, project_dir AS projectDir, summary, category,
                 message_count AS messageCount, source_updated_at AS sourceUpdatedAt, source_created_at AS sourceCreatedAt,
                 value_score AS valueScore
          FROM radar_session s WHERE (title LIKE ? ESCAPE '!' OR summary LIKE ? ESCAPE '!') AND muted = 0${extra ? ' AND ' + extra : ''}
          LIMIT 500
        `).all(p, p, ...pc.params, ...created.params) as any[];
      } catch { continue; }
      for (const r of rows) {
        const key = `${r.tool}|${r.sessionId}`;
        const prev = seen.get(key);
        if (prev) prev.hits += 1;
        else seen.set(key, { row: r, hits: 1 });
      }
    }
    return [...seen.values()]
      .sort((a, b) => (b.hits - a.hits) || ((b.row.valueScore || 0) - (a.row.valueScore || 0))
        || ((b.row.sourceUpdatedAt || 0) - (a.row.sourceUpdatedAt || 0)))
      .slice(0, limit)
      .map((x) => ({ ...x.row, _hits: x.hits }));
  }

  /** ≥3 连续字符 → 安全的 FTS5 trigram 查询；不足 → null（调用方走 LIKE）
   *  注意 trigram 分词器最短 3 字符，2 字中文词（折扣）必须走 LIKE，
   *  否则 MATCH 恒为 0 行，且 null 塞进 MATCH 会抛 fts5 语法错误。
   *  多词用 OR：用户搜「POS 折扣」时两个词不必相邻出现。 */
  private ftsTerm(q: string): string | null {
    const cleaned = String(q || '').replace(/["'():\\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    const toks = cleaned.split(' ').filter((t) => t.length >= 3);
    if (!toks.length) return null;
    if (toks.length === 1) return `"${toks[0]}"`;
    return toks.map((t) => `"${t}"`).join(' OR ');
  }

  private likeEscape(s: string): string {
    return s.replace(/[!%_]/g, (c) => '!' + c);
  }

  // ========== 速查范围（项目 + 时间）的 SQL 片段 ==========

  /** 范围里的项目条件（会话表别名默认 s）：`s.project_dir IN (?,…)`；不限项目时为空 */
  private projectCond(scope: QueryScope | undefined, alias = 's'): { sql: string; params: any[] } {
    const dirs = (scope?.projectDirs || []).filter((d) => !!d);
    return dirs.length ? { sql: `${alias}.project_dir IN (${dirs.map(() => '?').join(',')})`, params: [...dirs] } : { sql: '', params: [] };
  }

  /** 会话创建时间落在窗口内（不限时间时为空） */
  private createdInWindow(scope: QueryScope | undefined): { sql: string; params: any[] } {
    if (!scope || (!scope.since && !scope.until)) return { sql: '', params: [] };
    const since = Number(scope.since) || 0;
    const until = Number(scope.until) || Number.MAX_SAFE_INTEGER;
    return {
      sql: `${SESS_CREATED} >= ${since} AND ${SESS_CREATED} < ${until}`,
      params: [],
    };
  }

  /** 某列（消息时间 m.ts 等）落在窗口内（不限时间时为空） */
  private colInWindow(scope: QueryScope | undefined, col: string): { sql: string; params: any[] } {
    if (!scope || (!scope.since && !scope.until)) return { sql: '', params: [] };
    return { sql: `${col} >= ? AND ${col} < ?`, params: [Number(scope.since) || 0, Number(scope.until) || Number.MAX_SAFE_INTEGER] };
  }

  /** 轮次真实对话时间与窗口有交集（不限时间时为空） */
  private roundWindow(scope: QueryScope | undefined): { sql: string; params: any[] } {
    if (!scope || (!scope.since && !scope.until)) return { sql: '', params: [] };
    return { sql: ROUND_IN_WINDOW, params: [Number(scope.until) || Number.MAX_SAFE_INTEGER, Number(scope.since) || 0] };
  }

  /**
   * 项目清单：按目录 basename 聚合（不分大小写；同一项目的 Windows / macOS 路径算一个项目），
   * 带会话数与最近活跃时间。会话表千级行，聚合毫秒级，每次调用现算。
   * 速查意图解析用它把问题里的项目名解析成过滤条件，筛选 chip 的项目下拉也用它。
   */
  projectIndex(): Array<{ name: string; dirs: string[]; sessions: number; lastAt: number; junk: boolean }> {
    try {
      const rows = this.db.prepare(`
        SELECT project_dir AS dir, COUNT(*) AS sessions, MAX(source_updated_at) AS lastAt
        FROM radar_session WHERE project_dir <> '' GROUP BY project_dir
      `).all() as any[];
      const byName = new Map<string, { name: string; dirs: string[]; sessions: number; lastAt: number; nameSessions: number; junk: number }>();
      for (const r of rows) {
        const dir = String(r.dir || '');
        const base = dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir;
        const key = base.toLowerCase();
        // 临时目录 / 探针目录（temp、tmp、.tmp-xxx 段）里的「项目」不算正经项目：下拉里不列，模糊匹配不认
        const junk = /(?:^|[\\/])(?:temp|tmp|\.tmp-[^\\/]*)(?:[\\/]|$)/i.test(dir) ? 1 : 0;
        let g = byName.get(key);
        if (!g) { g = { name: base, dirs: [], sessions: 0, lastAt: 0, nameSessions: 0, junk: 0 }; byName.set(key, g); }
        g.dirs.push(dir);
        g.sessions += Number(r.sessions) || 0;
        g.lastAt = Math.max(g.lastAt, Number(r.lastAt) || 0);
        g.junk += junk;
        // 展示名取会话最多的那种写法（d:\X 与 /users/x/X 只差大小写时不重要）
        if ((Number(r.sessions) || 0) > g.nameSessions) { g.name = base; g.nameSessions = Number(r.sessions) || 0; }
      }
      return [...byName.values()]
        .map(({ name, dirs, sessions, lastAt, junk }) => ({ name, dirs, sessions, lastAt, junk: junk === dirs.length }))
        .sort((a, b) => b.lastAt - a.lastAt || b.sessions - a.sessions);
    } catch { return []; }
  }

  /** 各 project_dir 下「有内容的会话」数与最近活动（与 projectSessions 同口径），键是 project_dir 精确值。
   *  「项目」候选列表用：projectIndex 数的是全部会话（含探针 / 空会话），拿它展示会与认领之后卡片上的数字对不上 */
  projectActivity(): Map<string, { sessions: number; lastAt: number }> {
    try {
      const rows = this.db.prepare(`
        SELECT project_dir AS dir, COUNT(*) AS sessions, COALESCE(MAX(source_updated_at), 0) AS lastAt
        FROM radar_session s WHERE project_dir <> '' AND ${CONTENT_SESS}
        GROUP BY project_dir
      `).all() as any[];
      return new Map(rows.map(r => [String(r.dir), { sessions: Number(r.sessions) || 0, lastAt: Number(r.lastAt) || 0 }]));
    } catch { return new Map(); }
  }

  /**
   * 多关键词消息检索（速查关键词检索用）：≥3 字的词合并成一条 FTS 查询，2 字词合并成一条 LIKE 扫描——
   * 不再每个词各扫一遍表（10 个词从 ~10 次全表扫降到 1~2 次）。
   * 每行标出命中了哪些词（_hits），并把正文截到首个命中词附近（片段更有信息量，也给 AI 的上下文省字数）。
   * scope：项目 + 消息时间窗；带项目时 LIKE 走「范围内会话 → 主键前缀」定位，不做全表扫描。
   * 思维链兜底（FTS 只索引正文）只在不限范围且正文命中不足时补一次。
   */
  searchMessagesAny(keywords: string[], opts: { limit?: number; scope?: QueryScope } = {}): any[] {
    const kws = [...new Set((keywords || []).map((k) => String(k || '').trim()).filter((k) => k.length >= 2))];
    if (!kws.length) return [];
    // 默认取较多候选再由调用方按「命中词数」排序：常见词 newest-first 只留几十条会把老会话挤出去
    const limit = Math.min(Math.max(opts.limit || 300, 1), 600);
    const scope = opts.scope;
    const pc = this.projectCond(scope);
    const mw = this.colInWindow(scope, 'm.ts');
    const cols = `m.tool, m.session_id AS sessionId, m.seq, m.role, m.ts, s.title, s.project_dir AS projectDir, s.category,
                  s.source_created_at AS createdAt, ${this.stateExpr('s')} AS state, s.value_score AS valueScore,
                  m.content AS fullContent, m.thinking AS fullThinking`;
    const out = new Map<string, any>();
    const collect = (rows: any[]) => {
      for (const r of rows) {
        const key = `${r.tool}|${r.sessionId}|${r.seq}`;
        if (out.has(key)) continue;
        out.set(key, r);
      }
    };

    // ① ≥3 字：FTS5 trigram，一条查询
    const long = kws.filter((k) => [...k].length >= 3);
    let ftsHit = false;
    if (long.length) {
      try {
        const term = long.map((k) => `"${k.replace(/"/g, '""')}"`).join(' OR ');
        const conds = ['radar_message_fts MATCH ?', "m.content <> ''", 'IFNULL(s.muted, 0) = 0', pc.sql, mw.sql].filter(Boolean);
        collect(this.db.prepare(`
          SELECT ${cols}
          FROM radar_message_fts f
          JOIN radar_message m ON m.rowid = f.rowid
          LEFT JOIN radar_session s ON s.tool = m.tool AND s.session_id = m.session_id
          WHERE ${conds.join(' AND ')}
          ORDER BY rank, m.ts DESC LIMIT ?
        `).all(term, ...pc.params, ...mw.params, limit) as any[]);
        ftsHit = out.size > 0;
      } catch { /* FTS 不可用时退回 LIKE */ }
    }

    // ② 2 字词（trigram 最短 3 字，2 字中文词必须走 LIKE）一条 OR 链；FTS 没命中时长词也一并走 LIKE
    const short = kws.filter((k) => [...k].length < 3);
    const likeKws = ftsHit ? short : short.concat(long);
    if (likeKws.length) {
      try {
        const likes = likeKws.map(() => "(m.content LIKE ? ESCAPE '!' OR m.thinking LIKE ? ESCAPE '!')").join(' OR ');
        const params = likeKws.flatMap((k) => { const p = `%${this.likeEscape(k)}%`; return [p, p]; });
        let from = 'FROM radar_message m LEFT JOIN radar_session s ON s.tool = m.tool AND s.session_id = m.session_id';
        let orderBy = 'ORDER BY m.ts DESC';
        let timeSql = mw.sql;
        // 参数顺序要和 SQL 里 ? 的出现顺序一致
        let likeParams: any[] = [];
        if (pc.sql) {
          // 限定项目：从「范围内的会话」走主键前缀进消息表，只扫这个项目的消息。
          // 有时间窗时先按会话自己的起止时间收窄（消息只会落在 创建~更新 之间），一周的窗口不必扫全部 600 多个会话；
          // 不带 ORDER BY（否则规划器会改走时间索引、把窗口内所有项目的消息扫一遍），时间条件前加 + 禁用索引，结果由调用方排序
          const win = mw.sql
            ? { sql: ' AND s.source_updated_at >= ? AND COALESCE(NULLIF(s.source_created_at,0), s.source_updated_at) < ?', params: [...mw.params] }
            : { sql: '', params: [] as any[] };
          from = `FROM (SELECT tool, session_id FROM radar_session s WHERE ${pc.sql}${win.sql}) sc
                  JOIN radar_message m ON m.tool = sc.tool AND m.session_id = sc.session_id
                  LEFT JOIN radar_session s ON s.tool = m.tool AND s.session_id = m.session_id`;
          orderBy = '';
          timeSql = mw.sql.replace(/m\.ts (>=|<) /g, '+m.ts $1 ');
          likeParams = [...pc.params, ...win.params, ...params, ...mw.params];
        }
        else likeParams = [...params, ...mw.params];
        const conds = [`(${likes})`, "m.content <> ''", 'IFNULL(s.muted, 0) = 0', timeSql].filter(Boolean);
        collect(this.db.prepare(`
          SELECT ${cols} ${from}
          WHERE ${conds.join(' AND ')}
          ${orderBy} LIMIT ?
        `).all(...likeParams, limit) as any[]);
      } catch { /* 忽略 */ }
    }

    // ③ 思维链兜底：FTS 只索引正文；只在不限范围、长词没走 LIKE、且命中不足时补一次（带范围的 LIKE 已含 thinking）
    // 正文几乎没命中（<12 条）才补：这是一次全表扫描，正文命中已经不少时不值得
    if (!scope && ftsHit && out.size < 12) {
      try {
        const likes = long.map(() => "m.thinking LIKE ? ESCAPE '!'").join(' OR ');
        const params = long.map((k) => `%${this.likeEscape(k)}%`);
        collect(this.db.prepare(`
          SELECT ${cols} FROM radar_message m
          LEFT JOIN radar_session s ON s.tool = m.tool AND s.session_id = m.session_id
          WHERE (${likes}) AND m.thinking <> '' AND IFNULL(s.muted, 0) = 0
          ORDER BY m.ts DESC LIMIT ?
        `).all(...params, limit) as any[]);
      } catch { /* 忽略 */ }
    }

    // 标注命中词 + 正文截到首个命中附近
    const lower = kws.map((k) => k.toLowerCase());
    const rows: any[] = [];
    for (const r of out.values()) {
      const content = String(r.fullContent || '');
      const thinking = String(r.fullThinking || '');
      const lc = content.toLowerCase();
      const lt = thinking.toLowerCase();
      const hits: string[] = [];
      let first = -1;
      lower.forEach((k, i) => {
        let at = lc.indexOf(k);
        if (at < 0 && lt.includes(k)) at = -2;
        if (at >= 0) { hits.push(kws[i]); if (first < 0 || at < first) first = at; }
        else if (at === -2) hits.push(kws[i]);
      });
      const start = first > 60 ? first - 60 : 0;
      delete r.fullContent;
      delete r.fullThinking;
      rows.push({
        ...r,
        content: content.slice(start, start + 500).replace(/\s+/g, ' ').trim(),
        thinking: '',
        _hits: hits.length,
        _hitWords: hits,
      });
    }
    return rows;
  }

  /** 会话聚合检索（find：项目/标题/消息命中）。命中消息的按 BM25 相关度排在前面 */
  findSessions(q: string, limit = 50): any[] {
    const term = this.ftsTerm(q);
    const raw = String(q || '').trim();
    const like = `%${this.likeEscape(raw)}%`;
    // 中文整串往往被拆开使用（搜「打单发货」，正文里是「电子打单」「发货流程」），
    // trigram 短语要求四字连续必然漏检；把 ≥2 字的中文串切成 2 字词，对正文做 LIKE 兜底
    const cjkChars = raw.replace(/[^\u4e00-\u9fa5]/g, '').split('');
    const shingles = new Set<string>();
    if (cjkChars.length >= 2) {
      for (let i = 0; i + 1 < cjkChars.length; i += 2) shingles.add(cjkChars[i] + cjkChars[i + 1]);
      if (cjkChars.length % 2 === 1) shingles.add(cjkChars[cjkChars.length - 2] + cjkChars[cjkChars.length - 1]);
    }
    const likeConds = [like, ...[...shingles].map((s) => `%${this.likeEscape(s)}%`)];

    if (term) {
      const rows = this.db.prepare(`
      WITH hits AS (
        -- 注意：bm25() 在 CTE/子查询里会报 "unable to use function bm25"，
        -- 只能用等价的 rank 隐藏列（SQLite 辅助函数仅允许出现在最外层 MATCH 查询）
        SELECT m.tool AS tool, m.session_id AS sid, rank AS score
        FROM radar_message_fts f
        JOIN radar_message m ON m.rowid = f.rowid
        WHERE radar_message_fts MATCH ?
      ),
      ms AS (
        SELECT tool, sid, MIN(score) AS score FROM hits GROUP BY tool, sid
      ),
      ls AS (
        SELECT tool, session_id AS sid
        FROM radar_message
        WHERE ${likeConds.map(() => 'content LIKE ?').join(' OR ')}
        GROUP BY tool, session_id
      )
      SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
        SELECT count(*) FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
      ) AS actual_count
      FROM radar_session s
      LEFT JOIN ms ON ms.tool = s.tool AND ms.sid = s.session_id
      LEFT JOIN ls ON ls.tool = s.tool AND ls.sid = s.session_id
      WHERE (s.title LIKE ? OR LOWER(s.project_dir) = LOWER(?) OR s.session_id LIKE ?)
         OR ms.tool IS NOT NULL
         OR ls.tool IS NOT NULL
      ORDER BY CASE WHEN s.title LIKE ? THEN 0 WHEN ms.score IS NOT NULL THEN 1 WHEN ls.tool IS NOT NULL THEN 2 ELSE 3 END,
               ms.score, s.synced_at DESC LIMIT ? OFFSET 0
    `).all(term, ...likeConds, like, raw, like, like, limit);
      return this.mergeThinkingHits(rows.map(rowToSession), raw, limit);
    }
    // 不足 3 字（如 2 字中文词）trigram 无从匹配：标题/路径 LIKE + 正文 2 字词 LIKE
    const rows = this.db.prepare(`
      WITH ls AS (
        SELECT tool, session_id AS sid
        FROM radar_message
        WHERE ${likeConds.map(() => 'content LIKE ?').join(' OR ')}
        GROUP BY tool, session_id
      )
      SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
        SELECT count(*) FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
      ) AS actual_count
      FROM radar_session s
      LEFT JOIN ls ON ls.tool = s.tool AND ls.sid = s.session_id
      WHERE s.title LIKE ? OR LOWER(s.project_dir) = LOWER(?) OR s.session_id LIKE ?
         OR ls.tool IS NOT NULL
      ORDER BY CASE WHEN s.title LIKE ? THEN 0 WHEN ls.tool IS NOT NULL THEN 1 ELSE 2 END,
               s.synced_at DESC LIMIT ? OFFSET 0
    `).all(...likeConds, like, raw, like, like, limit);
    return this.mergeThinkingHits(rows.map(rowToSession), raw, limit);
  }

  /**
   * thinking 兜底：FTS 只索引 content（把 thinking 送进索引会让索引本体放大 6.6 倍），
   * 所以思维链里的关键词只能靠 LIKE 找。这里只在前面结果不足 limit 时补查，
   * 代价是一次 thinking 列的全表扫描，不进常态路径。
   */
  private mergeThinkingHits(base: SessionRow[], raw: string, limit: number): SessionRow[] {
    if (!raw || base.length >= limit) return base;
    const seen = new Set(base.map((r) => `${r.tool}/${r.sessionId}`));
    try {
      const extra = this.db.prepare(`
        SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
          SELECT count(*) FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
        ) AS actual_count
        FROM radar_session s
        JOIN radar_message m ON m.tool = s.tool AND m.session_id = s.session_id
        WHERE m.thinking LIKE ?
        GROUP BY s.tool, s.session_id
        ORDER BY s.synced_at DESC LIMIT ?
      `).all(`%${this.likeEscape(raw)}%`, limit) as any[];
      for (const r of extra) {
        const row = rowToSession(r);
        const key = `${row.tool}/${row.sessionId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        base.push(row);
        if (base.length >= limit) break;
      }
    } catch { /* 兜底失败不影响主查询 */ }
    return base;
  }

  /** 时间线（按天） */
  timeline(dayStart: number, dayEnd: number, limit = 500): any[] {
    return this.db.prepare(`
      SELECT tool, session_id AS sessionId, seq, role, content, ts
      FROM radar_message WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?
    `).all(dayStart, dayEnd, limit) as any[];
  }

  /** 统计总览 */
  stats(): { sessions: number; messages: number; running: number; activeToday: number } {
    const dayStart = new Date().setHours(0, 0, 0, 0);
    const s = this.db.prepare('SELECT count(*) c FROM radar_session').get() as any;
    const m = this.db.prepare('SELECT count(*) c FROM radar_message').get() as any;
    const r = this.db.prepare(`SELECT count(*) c FROM radar_session WHERE ${this.stateExpr()} = 'running'`).get() as any;
    // 今日活跃按会话在源工具里的最近活动时间算；synced_at 只代表雷达同步过，扫描即刷新，不能反映活跃
    const a = this.db.prepare('SELECT count(*) c FROM radar_session WHERE source_updated_at >= ?').get(dayStart) as any;
    return { sessions: s.c, messages: m.c, running: r.c, activeToday: a.c };
  }

  /** 各工具统计（雷达页工具卡片用） */
  toolStats(): { tool: string; sessions: number; running: number; lastActivity: number }[] {
    const rows = this.db.prepare(`
      SELECT tool,
             count(*) AS sessions,
             SUM(CASE WHEN ${this.stateExpr()} = 'running' THEN 1 ELSE 0 END) AS running,
             MAX(source_updated_at) AS lastActivity
      FROM radar_session GROUP BY tool
    `).all() as any[];
    return rows.map((r) => ({
      tool: r.tool, sessions: Number(r.sessions), running: Number(r.running) || 0,
      lastActivity: Number(r.lastActivity) || 0,
    }));
  }

  /** 工具卡片概览：每工具的运行数 + 最近一次活跃的会话（标题/项目/时间） */
  overviewCards(): { tool: string; sessions: number; running: number; lastActivity: number;
      lastSessionTitle: string; lastSessionProject: string; lastSessionState: string }[] {
    const stats = this.db.prepare(`
      SELECT tool, count(*) AS sessions,
             SUM(CASE WHEN ${this.stateExpr()} = 'running' THEN 1 ELSE 0 END) AS running,
             MAX(source_updated_at) AS lastActivity
      FROM radar_session GROUP BY tool
    `).all() as any[];
    // 原相关子查询（WHERE source_updated_at = (SELECT MAX... WHERE tool = 外层.tool)）会让
    // SQLite 对每行会话做一次按工具分区的相关扫描（1868 行实测 100ms+）；改为先 GROUP BY
    // 求每个工具的最大时间再 JOIN，实测 3ms 内。
    const lastRows = this.db.prepare(`
      SELECT s.tool, s.session_id, s.title, s.project_dir, s.source_updated_at, ${this.stateExpr('s')} AS state
      FROM radar_session s
      JOIN (
        SELECT tool, MAX(source_updated_at) AS max_updated FROM radar_session GROUP BY tool
      ) t ON t.tool = s.tool AND t.max_updated = s.source_updated_at
    `).all() as any[];
    const lastByTool = new Map(lastRows.map((r) => [r.tool, r]));
    return stats.map((r) => {
      const last = lastByTool.get(r.tool);
      return {
        tool: r.tool,
        sessions: Number(r.sessions),
        running: Number(r.running) || 0,
        lastActivity: Number(r.lastActivity) || 0,
        lastSessionTitle: last?.title || '',
        lastSessionProject: last?.project_dir || '',
        lastSessionState: last?.state || 'idle',
      };
    });
  }

  /** 最近状态跃迁（跨工具，带会话标题） */
  recentEvents(limit = 20): any[] {
    return this.db.prepare(`
      SELECT e.tool, e.session_id AS sessionId, e.state, e.ts,
             s.title, s.project_dir AS projectDir
      FROM radar_state_event e
      LEFT JOIN radar_session s ON s.tool = e.tool AND s.session_id = e.session_id
      ORDER BY e.ts DESC LIMIT ?
    `).all(Math.min(limit, 100)) as any[];
  }

  /** 最近活跃会话（运行中优先，按最近更新排序） */
  recentSessions(limit = 15): any[] {
    const rows = this.db.prepare(`
      SELECT s.*, ${this.stateExpr('s')} AS effective_state, (
        SELECT count(*) FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
      ) AS actual_count, (
        SELECT content FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id
          AND m.role = 'user' AND m.content <> '' ORDER BY m.seq ASC LIMIT 1
      ) AS first_user
      FROM radar_session s
      ORDER BY ${this.stateExpr('s')} = 'running' DESC, s.source_updated_at DESC LIMIT ?
    `).all(Math.min(limit, 100)) as any[];
    return rows.map((r) => ({ ...rowToSession(r), actual_count: r.actual_count }));
  }

  private withTx(fn: () => void): void {
    this.db.exec('BEGIN');
    try { fn(); this.db.exec('COMMIT'); }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
}

function rowToSession(r: any): SessionRow {
  return {
    tool: r.tool, sessionId: r.session_id, projectDir: r.project_dir, title: r.title,
    originalTitle: r.original_title || '', titleSource: r.title_source || '',
    messageCount: r.message_count, sourceUpdatedAt: r.source_updated_at, sourceCreatedAt: r.source_created_at,
    capturedAt: r.captured_at, syncedAt: r.synced_at, lastSyncedSeq: r.last_synced_seq,
    // 读路径带出防僵尸投影（effective_state）；worker 内部写入路径无该列，回退原始 state
    state: r.effective_state ?? r.state, stateChangedAt: r.state_changed_at, frozen: r.frozen,
    frozenReason: r.frozen_reason, frozenAt: r.frozen_at ?? 0,
    archiveSummary: r.archive_summary || '', archiveMsgCount: r.archive_msg_count ?? 0,
    missingSince: r.missing_since,
    valueScore: r.value_score ?? 0, summary: r.summary || '',
    summaryMsgCount: r.summary_msg_count ?? 0, summaryAt: r.summary_at ?? 0,
    summaryCreatedAt: r.summary_created_at ?? 0, summaryUpdatedAt: r.summary_updated_at ?? 0,
    summaryModel: r.summary_model || '', digestMark: r.digest_mark || '',
    category: r.category || '', muted: r.muted ?? 0,
    firstUser: String(r.first_user || '').replace(/\s+/g, ' ').trim(),
    origin: r.origin || 'local',
  };
}
