#!/usr/bin/env node
/**
 * 雷达正本库离线压缩（radar-compact.js）
 *
 * 背景：~/.qihang-ai-desktop/radar/radar.db 只增不减。实测体积构成（2026-12-14）：
 *   radar.db 2756.9 MiB + WAL 110.5 MiB = 2867.4 MiB
 *   其中空闲页 1787.7 MiB（64.8%）—— 删除过却没还给文件系统的页，一次 VACUUM 即可全部收回
 *   活数据 969.1 MiB = FTS 索引本体 521.6 MiB + 正文表 435.2 MiB + 其余索引约 12 MiB
 * 根因是旧版把 thinking（模型思维链，160.0 MiB）也送进了 trigram 索引：
 *   trigram 索引本体约为原文的 2.4 倍，把 thinking 一并索引会让索引放大 6.6 倍
 *   （75.4 → 497.1 MiB），索引因此比正文表本身还大。
 *
 * 本脚本做四件事（顺序有讲究，不能调换）：
 *   1. 把 FTS 改成「只索引 content」并全量重建 → 索引本体 521.6 MiB → 约 101 MiB（实测）
 *   2. 裁剪超保留期的消息正文 + 截断超长 thinking / 工具调用（DELETE/UPDATE 触发器同步 FTS）
 *   3. WAL 归零（TRUNCATE）
 *   4. VACUUM 回收空闲页 —— 只有这一步能让文件真正变小
 *
 * 用法（先退出应用，本脚本需要独占写锁）：
 *   node scripts/radar-compact.js                    # 默认：保留 90 天 + VACUUM
 *   node scripts/radar-compact.js --retention 30     # 只保留 30 天正文
 *   node scripts/radar-compact.js --no-vacuum        # 跳过 VACUUM（快，但文件不缩小）
 *   node scripts/radar-compact.js --backup           # 先备份 radar.db
 *
 * 注意：VACUUM 在 WAL 模式下要把整个新库写穿 WAL，实际需要「旧库 + 新库」的临时磁盘空间
 *      （本次实测：2756.9 MiB 旧库 + 约 404 MiB 新库，峰值约 3.2 GB），不是「约等于库体积」。
 */
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const optValue = (f, dflt) => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const RETENTION_DAYS = Number(optValue('--retention', '90'));
const DO_VACUUM = !hasFlag('--no-vacuum');
const DO_BACKUP = hasFlag('--backup');
/** 与 radar-ingest 的 DEFAULT_MAX_THINKING / DEFAULT_MAX_TOOLS 对齐 */
const MAX_THINKING = 16 * 1024;
const MAX_TOOLS = 16 * 1024;

const MB = 1048576;
const dataDir = path.join(os.homedir(), '.qihang-ai-desktop', 'radar');
/** --db <path> 可指定别的库（测试副本用）；默认是本机雷达正本库 */
const dbPath = path.resolve(optValue('--db', path.join(dataDir, 'radar.db')));

function fmt(n) { return (n / MB).toFixed(1) + ' MB'; }
function fileSize(p) { try { return fs.statSync(p).size; } catch { return 0; } }
function diskUsage() {
  return { db: fileSize(dbPath), wal: fileSize(dbPath + '-wal'), total: fileSize(dbPath) + fileSize(dbPath + '-wal') };
}

if (!fs.existsSync(dbPath)) {
  console.error(`✗ 找不到雷达库：${dbPath}\n  请先在应用里开启一次「智能体雷达」让它建库。`);
  process.exit(1);
}

console.log('=== 雷达库离线压缩 ===');
console.log(`库路径：${dbPath}`);
console.log(`参数：保留 ${RETENTION_DAYS} 天 | VACUUM ${DO_VACUUM ? '开' : '关'} | 备份 ${DO_BACKUP ? '开' : '关'}`);

const before = diskUsage();
console.log(`\n压缩前：db=${fmt(before.db)} wal=${fmt(before.wal)} 合计=${fmt(before.total)}`);

const db = new DatabaseSync(dbPath);

// 0) 独占写锁校验：应用在跑时这里会 BUSY
try {
  db.exec('BEGIN EXCLUSIVE');
  db.exec('ROLLBACK');
  console.log('✓ 已获得独占写锁（应用未运行）');
} catch (e) {
  console.error(`\n✗ 拿不到写锁：${e.message}\n  请先完全退出「MengTide」（含托盘进程）再运行本脚本。`);
  process.exit(1);
}

if (DO_BACKUP) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = `${dbPath}.bak-${stamp}`;
  console.log(`\n备份中 → ${bak}`);
  fs.copyFileSync(dbPath, bak);
  if (fs.existsSync(dbPath + '-wal')) fs.copyFileSync(dbPath + '-wal', bak + '-wal');
  console.log(`✓ 备份完成（${fmt(fileSize(bak))}）`);
}

// 1) FTS 改成只索引 content 并全量重建
console.log('\n[1/4] 重建 FTS 索引（只索引 content）…');
const ftsCols = db.prepare('PRAGMA table_info(radar_message_fts)').all().map((c) => c.name);
if (ftsCols.includes('thinking')) {
  db.exec('DROP TRIGGER IF EXISTS radar_message_ai');
  db.exec('DROP TRIGGER IF EXISTS radar_message_ad');
  db.exec('DROP TRIGGER IF EXISTS radar_message_au');
  db.exec('DROP TABLE IF EXISTS radar_message_fts');
  db.exec(`CREATE VIRTUAL TABLE radar_message_fts USING fts5(
    content, content='radar_message', content_rowid='rowid', tokenize='trigram')`);
  db.exec(`CREATE TRIGGER radar_message_ai AFTER INSERT ON radar_message BEGIN
    INSERT INTO radar_message_fts(rowid, content) VALUES (new.rowid, new.content); END`);
  db.exec(`CREATE TRIGGER radar_message_ad AFTER DELETE ON radar_message BEGIN
    INSERT INTO radar_message_fts(radar_message_fts, rowid, content) VALUES ('delete', old.rowid, old.content); END`);
  db.exec(`CREATE TRIGGER radar_message_au AFTER UPDATE ON radar_message BEGIN
    INSERT INTO radar_message_fts(radar_message_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    INSERT INTO radar_message_fts(rowid, content) VALUES (new.rowid, new.content); END`);
  const t0 = Date.now();
  db.exec("INSERT INTO radar_message_fts(radar_message_fts) VALUES('rebuild')");
  console.log(`✓ FTS 重建完成（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
} else {
  console.log('· FTS 已是新结构（只索引 content），跳过');
}

// 2) 裁剪：超保留期的消息正文 + 超长 thinking / 工具调用
console.log('\n[2/4] 裁剪正文…');
const msgCount = db.prepare('SELECT count(*) c FROM radar_message').get().c;
let cutMsgs = 0;
if (RETENTION_DAYS > 0) {
  const cutoff = Date.now() - RETENTION_DAYS * 86400000;
  const info = db.prepare('DELETE FROM radar_message WHERE ts > 0 AND ts < ?').run(cutoff);
  cutMsgs = Number(info.changes);
  console.log(`  删除超 ${RETENTION_DAYS} 天的消息：${cutMsgs} 条`);
} else {
  console.log('  保留期 = 0，跳过删除');
}
const cutThinking = db.prepare(
  'UPDATE radar_message SET thinking = substr(thinking, 1, ?) WHERE length(thinking) > ?'
).run(MAX_THINKING, MAX_THINKING);
const cutTools = db.prepare(
  'UPDATE radar_message SET tools_json = substr(tools_json, 1, ?) WHERE length(tools_json) > ?'
).run(MAX_TOOLS, MAX_TOOLS);
console.log(`  截断超长 thinking：${Number(cutThinking.changes)} 条；截断超长工具调用：${Number(cutTools.changes)} 条`);

const evtInfo = db.prepare('DELETE FROM radar_state_event WHERE ts > 0 AND ts < ?')
  .run(Date.now() - 30 * 86400000);
console.log(`  清理 30 天前的状态事件：${Number(evtInfo.changes)} 条`);

// 3) WAL 归零
console.log('\n[3/4] WAL 归零…');
db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
const mid = diskUsage();
console.log(`✓ WAL 归零，当前 db=${fmt(mid.db)} wal=${fmt(mid.wal)}`);

// 4) VACUUM：把空闲页还给文件系统（只有这一步文件才会真正变小）
if (DO_VACUUM) {
  console.log('\n[4/4] VACUUM 回收空闲页（耗时随库体积线性增长，请勿中断）…');
  const t0 = Date.now();
  db.exec('VACUUM;');
  console.log(`✓ VACUUM 完成（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
} else {
  console.log('\n[4/4] 跳过 VACUUM（--no-vacuum）：文件不会变小，只是内容变少了');
}

const after = diskUsage();
db.close();

console.log('\n=== 完成 ===');
console.log(`压缩前：${fmt(before.total)}`);
console.log(`压缩后：${fmt(after.total)}`);
console.log(`节省  ：${fmt(before.total - after.total)}（${(100 - (after.total / before.total) * 100).toFixed(1)}%）`);
console.log(`消息数：${msgCount} → ${msgCount - cutMsgs}`);
console.log('\n提示：应用下次启动会自动校验 FTS 结构；已启用的保留期裁剪会每 6 小时自动跑一次。');
