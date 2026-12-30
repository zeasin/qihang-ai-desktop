import * as fs from 'fs';
import * as path from 'path';

/** 规范化为相对笔记库的 posix 路径（空串表示根目录） */
export function toNoteRel(rootDir: string, absOrRel: string): string {
  const root = path.resolve(rootDir);
  const abs = path.isAbsolute(absOrRel) ? path.resolve(absOrRel) : path.resolve(root, absOrRel);
  const rel = path.relative(root, abs);
  if (!rel) return '';
  if (rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return rel.split(path.sep).join('/');
}

/** 把相对/绝对路径解析到笔记库根目录内；越界或根目录不存在返回 null */
export function safeNoteAbs(rootDir: string, absOrRel: string): string | null {
  if (!rootDir) return null;
  const root = path.resolve(rootDir);
  let st: fs.Stats;
  try { st = fs.statSync(root); } catch { return null; }
  if (!st.isDirectory()) return null;
  const abs = path.isAbsolute(absOrRel) ? path.resolve(absOrRel) : path.resolve(root, absOrRel || '');
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

function localParts(d = new Date()): { date: string; time: string; compact: string } {
  const p = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return { date, time, compact: time.replace(':', '') };
}

function sanitizeFileName(raw: string): string {
  return String(raw || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 80)
    .trim();
}

function sanitizeFolder(raw: string): string {
  const s = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  if (!s) return 'qihang-work/收件箱';
  if (s.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return 'qihang-work/收件箱';
  return s;
}

export interface QuickCaptureOptions {
  /** inbox = 追加到 qihang-work/收件箱/YYYY-MM-DD.md；note = 新建单独笔记 */
  mode?: 'inbox' | 'note';
  title?: string;
  content?: string;
  folder?: string;
}

export interface QuickCaptureResult {
  ok: boolean;
  error?: string;
  relPath?: string;
  mode?: 'inbox' | 'note';
}

/**
 * 快速记笔记：默认追加到今日收件箱（带时间小节），也可以单独建一篇笔记。
 * 返回相对笔记库根目录的路径，供界面打开或提示。
 */
export function quickCaptureNote(rootDir: string, opts: QuickCaptureOptions): QuickCaptureResult {
  const root = safeNoteAbs(rootDir, '');
  if (!root) return { ok: false, error: '笔记库目录不存在' };
  const body = String(opts?.content ?? '').trim();
  const title = String(opts?.title ?? '').trim();
  if (!body && !title) return { ok: false, error: '笔记内容为空' };
  const mode: 'inbox' | 'note' = opts?.mode === 'note' ? 'note' : 'inbox';
  const { date, time, compact } = localParts();
  try {
    if (mode === 'inbox') {
      const relPath = `qihang-work/收件箱/${date}.md`;
      const abs = safeNoteAbs(root, relPath);
      if (!abs) return { ok: false, error: '路径越权' };
      let content = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : `# ${date} 收件箱\n`;
      if (content && !content.endsWith('\n')) content += '\n';
      if (content && !content.endsWith('\n\n')) content += '\n';
      const heading = `## ${time}${title ? ` ${title}` : ''}`;
      content += body ? `${heading}\n\n${body}\n` : `${heading}\n`;
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf-8');
      return { ok: true, relPath, mode };
    }
    const folder = sanitizeFolder(opts?.folder || 'qihang-work/收件箱');
    const baseName = sanitizeFileName(title) || `笔记-${compact}`;
    const folderAbs = safeNoteAbs(root, folder);
    if (!folderAbs) return { ok: false, error: '保存目录无效' };
    let relPath = path.posix.join(folder, `${baseName}.md`);
    let abs = safeNoteAbs(root, relPath);
    if (!abs) return { ok: false, error: '路径越权' };
    if (fs.existsSync(abs)) {
      relPath = path.posix.join(folder, `${baseName}-${compact}.md`);
      abs = safeNoteAbs(root, relPath);
      if (!abs) return { ok: false, error: '路径越权' };
    }
    for (let i = 2; abs && fs.existsSync(abs) && i < 50; i++) {
      relPath = path.posix.join(folder, `${baseName}-${compact}-${i}.md`);
      abs = safeNoteAbs(root, relPath);
    }
    if (!abs) return { ok: false, error: '路径越权' };
    const heading = title || baseName;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body ? `# ${heading}\n\n${body}\n` : `# ${heading}\n`, 'utf-8');
    return { ok: true, relPath, mode };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}
