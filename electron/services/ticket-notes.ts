/**
 * 工单 → 笔记库同步（工单镜像）
 *
 * 口径（用户 2026-12-15 要求）：工单的内容主体和图片附件都要落到笔记库，可单独建文件夹。
 *   - 数据库仍是权威（tickets 表），笔记库这边是**镜像**：打开 Obsidian 能看、能搜、能进 git/云备份；
 *   - 文件里明确写「自动同步，不要手改」——手改会在下次工单保存时被覆盖；
 *   - 目录：<默认笔记库>/qihang-work/工单/<工单号>-<标题>.md（2026-12-18 起纳入 qihang-work 布局规范，
 *     旧位置 <笔记库根>/工单/ 由 migrateToWorkDir 一次性迁入），图片在 qihang-work/工单/_附件/；
 *   - 图片引用用相对路径 `_附件/xxx.jpg`，Obsidian 里直接能显示。
 *
 * 增量同步（2026-12-18）：ticket_note_files.sync_mark 记上次写入时工单的 updated_at，
 * 工单没再变化且镜像文件还在默认位置 → 同步直接跳过，不读盘不比对。
 *
 * 三种入口都同步：页面保存、AI 建单、飞书/移动端建单——统一挂 tickets.onSave 钩子。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as db from './database';
import * as ticketStore from './tickets';
import { TICKETS_DIR } from '../radar/note-layout';
import logger from './logger';

/** 笔记库里的专属文件夹（qihang-work/工单 + 附件子目录）与旧版顶层目录 */
const TICKET_SUBDIR = TICKETS_DIR;
const LEGACY_TICKET_SUBDIR = '工单';
const ATTACH_SUBDIR = '_附件';
/** 旧版工单图片目录（工单图片最初落在用户目录，现已改为笔记库；保留读兼容 + 一次性迁移） */
const LEGACY_ASSET_DIR = path.join(os.homedir(), '.qihang-ai-desktop', 'ticket-assets');

/** 最新标题变化后旧文件名要能清掉：文件名带工单号前缀，按前缀扫 */
function ticketFilePattern(id: number): RegExp {
  return new RegExp(`^${id}-.*\\.md$`);
}

/** 本地时间串（用本机时区 getter：Date.now() 已是本地时间，不能再加 8 小时，否则 16 点后会跳到次日） */
function localStamp(withSeconds = false): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  return withSeconds ? `${base}${p(d.getSeconds())}` : base;
}
function localDate(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function localDateTime(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${localDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function rand6(): string {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}

/** 默认笔记库根目录（没有笔记库返回 null：工单照常落库，只是不写文件） */
export function notesRoot(): string | null {
  try {
    const p = (db.project.getDefault && db.project.getDefault()) || (db.project.list('note') || [])[0];
    const dir = p && p.dir ? String(p.dir) : '';
    if (dir && fs.existsSync(dir)) return dir;
  } catch (e: any) {
    logger.warn('[TicketNotes] 取笔记库失败: ' + (e && e.message));
  }
  return null;
}

function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function ticketDir(root: string): string {
  return ensureDir(path.join(root, TICKET_SUBDIR));
}
function attachDir(root: string): string {
  return ensureDir(path.join(root, TICKET_SUBDIR, ATTACH_SUBDIR));
}

/** 文件名安全的标题（去掉 Windows 非法字符，限长） */
function safeTitle(s: string): string {
  const t = String(s || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
  return (t || '未命名').slice(0, 40);
}

/** 工单 md 文件名（工单号前缀，标题变了也能按前缀找到旧文件） */
export function ticketFileName(t: any): string {
  return `${t.id}-${safeTitle(t['标题'])}.md`;
}

/** 图片上传：落笔记库 工单/_附件/，返回 md 里的相对引用 */
export function uploadImage(dataUrl: string): { ok: boolean; error?: string; relPath?: string; dataUrl?: string } {
  const root = notesRoot();
  if (!root) return { ok: false, error: '还没有笔记库项目：先到「笔记库」添加一个项目，工单的图片和正文会落到那里' };
  const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(String(dataUrl || ''));
  if (!m) return { ok: false, error: '图片格式不对' };
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return { ok: false, error: '图片内容为空' };
  if (buf.length > 10 * 1024 * 1024) return { ok: false, error: '图片超过 10MB' };
  const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as any)[m[1]];
  if (!ext) return { ok: false, error: '只支持 png / jpg / webp / gif' };
  try {
    const name = `${localStamp()}-${rand6()}.${ext}`;
    fs.writeFileSync(path.join(attachDir(root), name), buf);
    return { ok: true, relPath: `${ATTACH_SUBDIR}/${name}`, dataUrl: String(dataUrl) };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/**
 * 读工单内容里引用的图片 → dataURL（渲染层无 Node，只能主进程读）。
 * 新引用是 `_附件/xxx.jpg`（笔记库内），兼容旧的 `assets/...`（用户目录）。
 */
export function readAssets(content: string): Record<string, string> {
  const assets: Record<string, string> = {};
  const text = String(content || '');
  if (!text) return assets;
  const root = notesRoot();
  const re = /(?:^|[\s("'])((?:_附件\/|assets\/)[\w\-./]+\.(?:png|jpe?g|webp|gif))/gi;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const rel = m[1];
    if (seen.has(rel)) continue;
    seen.add(rel);
    let abs = '';
    if (rel.startsWith('_附件/')) {
      if (!root) continue;
      // 拼接基准是「运行时取到的笔记库根 + qihang-work/工单目录」，不是写死的绝对路径；
      // 解析后必须仍在 工单/ 内，防止 ../../ 越界读到笔记库外的文件
      const base = path.resolve(root, TICKET_SUBDIR);
      abs = path.resolve(base, rel);
      if (abs !== base && !abs.startsWith(base + path.sep)) continue;
    } else {
      const base = path.resolve(LEGACY_ASSET_DIR);
      abs = path.resolve(base, rel.replace(/^assets\//, ''));
      if (!abs.startsWith(base + path.sep)) continue;
    }
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      const ext = path.extname(abs).toLowerCase();
      const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' } as any)[ext];
      if (!mime) continue;
      assets[rel] = `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
    } catch {}
  }
  return assets;
}

/** frontmatter：只放查询/筛选用得上的，避免文件头太长 */
function buildMarkdown(t: any): string {
  const fm: string[] = ['---', 'tags: [工单]'];
  const put = (k: string, v: any) => { const s = String(v == null ? '' : v).trim(); if (s) fm.push(`${k}: ${s}`); };
  put('工单号', t.id);
  put('标题', t['标题']);
  put('状态', t['状态']);
  put('类型', t['类型']);
  put('项目', t['项目']);
  put('来源', t['来源']);
  put('新建人', t['新建人']);
  put('处理人', t['处理人']);
  put('承诺时间', t['承诺时间']);
  put('处理时间', t['处理时间']);
  put('完结时间', t['完结时间']);
  fm.push(`created: ${String(t.created_at || '').slice(0, 10) || localDate()}`);
  // 用工单自身的更新时间而不是「今天」：内容没变的工单每次启动生成完全相同的文本，
  // 否则每天都会因 modified 变化而重写文件，把笔记 mtime 顶到「最近更新」
  fm.push(`modified: ${String(t.updated_at || '').slice(0, 10) || localDate()}`);
  fm.push('---', '');

  const body: string[] = [];
  body.push('> 本文件由「启航AI工作台」按工单自动同步（数据库为准）。在这里手改会在下次工单保存时被覆盖。', '');
  body.push(`# ${String(t['标题'] || '(无标题)')}`, '');
  const content = String(t['内容'] || '').trim();
  body.push('## 内容', '', content || '（空）', '');
  const remark = String(t['备注'] || '').trim();
  if (remark) body.push('## 备注', '', remark, '');
  return fm.join('\n') + body.join('\n');
}

/** 记录/更新「工单 ↔ 笔记库文件」的相对路径与同步标记（相对笔记库根，笔记库换位置也不失效） */
function upsertNoteFile(ticketId: number, relPath: string, syncMark: string): void {
  try {
    db.run(
      `INSERT INTO ticket_note_files (ticket_id, rel_path, sync_mark, updated_at) VALUES (?, ?, ?, datetime('now', '+8 hours'))
       ON CONFLICT(ticket_id) DO UPDATE SET rel_path = excluded.rel_path, sync_mark = excluded.sync_mark, updated_at = excluded.updated_at`,
      ticketId, relPath, syncMark
    );
  } catch (e: any) {
    logger.warn('[TicketNotes] 记录文件路径失败 #%s: %s', ticketId, e && e.message);
  }
}

/** 读某工单对应的镜像记录（rel_path 相对笔记库根；sync_mark 为上次同步时工单的 updated_at） */
function noteFileRow(ticketId: number): { rel_path: string; sync_mark: string } {
  try {
    const r = db.qOne<any>('SELECT rel_path, sync_mark FROM ticket_note_files WHERE ticket_id = ?', ticketId);
    return { rel_path: String((r && r.rel_path) || ''), sync_mark: String((r && r.sync_mark) || '') };
  } catch { return { rel_path: '', sync_mark: '' }; }
}

/** 读某工单对应的笔记库文件相对路径（没有返回空串） */
export function noteFileOf(ticketId: number): string {
  return noteFileRow(ticketId).rel_path;
}

/** 同步一张工单到笔记库（kind='delete' 时只删文件）。未变化跳过、内容未变不写盘，避免刷新 mtime 污染「最近更新」 */
export function syncTicket(kind: 'insert' | 'update' | 'delete', id: number): boolean {
  const root = notesRoot();
  if (!root) return false;
  const dir = ticketDir(root);
  const staleFiles = (keep: string) => {
    // 清掉同工单号的旧文件（标题改过 → 文件名会变）
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f !== keep && ticketFilePattern(id).test(f)) {
          try { fs.unlinkSync(path.join(dir, f)); } catch {}
        }
      }
    } catch {}
  };
  if (kind === 'delete') {
    staleFiles('');
    try { db.run('DELETE FROM ticket_note_files WHERE ticket_id = ?', id); } catch {}
    return false;
  }
  const t = ticketStore.get(id);
  if (!t) return false;
  const abs = path.join(dir, ticketFileName(t));
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  // 快路径：sync_mark 与工单 updated_at 一致、且文件还在默认位置 → 工单没动过，跳过
  const prev = noteFileRow(id);
  const updated = String(t.updated_at || '');
  if (prev.sync_mark && prev.sync_mark === updated && prev.rel_path === rel && fs.existsSync(abs)) return false;
  const content = buildMarkdown(t);
  try {
    let same = false;
    // 行尾归一化后再比：git autocrlf 会把 checkout 出来的文件恢复成 CRLF，
    // 逐字节比对会把「只是行尾不同」当成内容变化，每次启动都整文件重写成 LF，
    // git 又把 LF 文件标成 modified（diff 为空）——假 modified 死循环
    try { same = fs.readFileSync(abs, 'utf-8').replace(/\r\n/g, '\n') === content; } catch {}
    staleFiles(path.basename(abs));
    if (!same) {
      fs.writeFileSync(abs, content, 'utf-8');
    }
    // 双保存：DB 里记一份「相对笔记库根」的文件路径 + 同步标记（工单 updated_at）
    if (!same || noteFileOf(id) !== rel || prev.sync_mark !== updated) upsertNoteFile(id, rel, updated);
    return !same;
  } catch (e: any) {
    logger.warn('[TicketNotes] 写工单文件失败 #%s: %s', id, e && e.message);
    return false;
  }
}

/**
 * 一次性迁移（幂等）：把旧位置 <笔记库根>/工单/（md + _附件/ 整目录）搬进 qihang-work/工单/。
 * 目标已有同名不覆盖；搬完旧目录为空则删除；rel_path 带 旧工单/ 前缀的记录同步改写。
 */
export function migrateToWorkDir(): { moved: number } {
  const root = notesRoot();
  if (!root) return { moved: 0 };
  const oldDir = path.join(root, LEGACY_TICKET_SUBDIR);
  if (!fs.existsSync(oldDir)) return { moved: 0 };
  const newDir = ticketDir(root);
  let moved = 0;
  try {
    for (const name of fs.readdirSync(oldDir)) {
      const from = path.join(oldDir, name);
      const to = path.join(newDir, name);
      if (fs.existsSync(to)) continue; // 目标已有同名：保留新位置，旧文件不删（不丢用户数据）
      try {
        fs.renameSync(from, to);
        moved++;
      } catch (e: any) {
        logger.warn('[TicketNotes] 迁移 工单/%s 失败: %s', name, e && e.message);
      }
    }
    // 旧目录已空 → 清理空壳；非空（有未迁成功的文件）→ 原样保留
    try {
      if (fs.existsSync(oldDir) && fs.readdirSync(oldDir).length === 0) fs.rmdirSync(oldDir);
    } catch {}
    if (moved) {
      try {
        db.run(`UPDATE ticket_note_files SET rel_path = '${TICKET_SUBDIR}/' || rel_path WHERE rel_path LIKE '${LEGACY_TICKET_SUBDIR}/%'`);
      } catch {}
      logger.info('[TicketNotes] 工单镜像已迁入 %s：%d 个文件', TICKET_SUBDIR, moved);
    }
  } catch (e: any) {
    logger.warn('[TicketNotes] 工单镜像迁移失败: ' + (e && e.message));
  }
  return { moved };
}

/** 全量同步（启动时跑一次，补齐历史工单；只写内容有变化的文件） */
export function syncAll(): { written: number } {
  const root = notesRoot();
  if (!root) return { written: 0 };
  let written = 0;
  let total = 0;
  try {
    const rows = ticketStore.list({ limit: 500 });
    for (const t of rows) {
      total++;
      try {
        if (syncTicket('update', Number(t.id))) written++;
      } catch {}
    }
    logger.info('[TicketNotes] 工单已同步到笔记库：%d 篇有更新，共 %d 篇（%s）', written, total, path.join(root, TICKET_SUBDIR));
  } catch (e: any) {
    logger.warn('[TicketNotes] 全量同步失败: ' + (e && e.message));
  }
  return { written };
}

/**
 * 一次性迁移：把旧版落在用户目录的 assets/xxx 图片搬进笔记库 工单/_附件/，
 * 并把工单内容里的引用改成 _附件/xxx（幂等：只处理含 assets/ 的工单）。
 */
export function migrateLegacyAssets(): { moved: number } {
  const root = notesRoot();
  if (!root) return { moved: 0 };
  let moved = 0;
  try {
    const rows = db.q<any>("SELECT id, \"内容\" AS content FROM tickets WHERE \"内容\" LIKE '%assets/%'");
    for (const r of rows) {
      let content = String(r.content || '');
      const re = /assets\/[\w\-./]+\.(?:png|jpe?g|webp|gif)/gi;
      let m: RegExpExecArray | null;
      const replaced = new Set<string>();
      while ((m = re.exec(content)) !== null) {
        const rel = m[0];
        if (replaced.has(rel)) continue;
        replaced.add(rel);
        const srcAbs = path.join(LEGACY_ASSET_DIR, rel.replace(/^assets\//, ''));
        try {
          if (!fs.existsSync(srcAbs)) continue;
          const base = path.basename(srcAbs);
          const destAbs = path.join(attachDir(root), base);
          if (!fs.existsSync(destAbs)) fs.copyFileSync(srcAbs, destAbs);
          content = content.split(rel).join(`${ATTACH_SUBDIR}/${base}`);
          moved++;
        } catch {}
      }
      if (content !== String(r.content || '')) {
        db.run("UPDATE tickets SET \"内容\" = ?, updated_at = datetime('now', '+8 hours') WHERE id = ?", content, Number(r.id));
        syncTicket('update', Number(r.id));
      }
    }
    if (moved) logger.info('[TicketNotes] 已把 %d 张旧图片迁入笔记库 工单/_附件/', moved);
  } catch (e: any) {
    logger.warn('[TicketNotes] 旧图片迁移失败: ' + (e && e.message));
  }
  return { moved };
}
