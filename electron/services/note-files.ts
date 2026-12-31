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
  if (!s) return ''; // 默认存到笔记库根目录
  if (s.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return '';
  return s;
}

function isWorkRootFolder(folder: string): boolean {
  const s = String(folder || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return s === 'qihang-work' || s.startsWith('qihang-work/');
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
      const relPath = `收件箱/${date}.md`;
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
    const folder = sanitizeFolder(opts?.folder || '');
    if (isWorkRootFolder(folder)) {
      return { ok: false, error: 'qihang-work 由 MengTide 自动维护，笔记请保存到普通目录' };
    }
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

export interface MoveNoteResult {
  ok: boolean;
  error?: string;
  relPath?: string;
  fromRel?: string;
  movedAttachments?: number;
  copiedAttachments?: number;
}

function sameBytes(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch { return false; }
}

/**
 * 把单个文件移动到笔记库里的目标文件夹（同名保留）：
 *   - Markdown 笔记：正文里引用的本地图片会同步复制到目标目录的 _附件/，引用改写成 ./_附件/xxx；
 *     若原图在旧目录 _附件/ 且没有同目录其它笔记引用它，则旧图删掉（真正「搬走」），否则只复制。
 *   - 非 Markdown 文件：直接移动。
 * 工作项关联（source_note / 笔记关联）由调用方（main.ts 的 notes:move）通过 workItems.syncNoteMoved 同步。
 */
export function moveNoteFile(rootDir: string, fromPath: string, targetFolder: string): MoveNoteResult {
  const root = safeNoteAbs(rootDir, '');
  if (!root) return { ok: false, error: '笔记库目录不存在' };
  const fromAbs = safeNoteAbs(rootDir, fromPath);
  if (!fromAbs || fromAbs === root) return { ok: false, error: '原文件路径无效或越权' };
  const relOf = (abs: string) => path.relative(root, abs).split(path.sep).join('/');
  const fromRel = relOf(fromAbs);
  if (fromRel === 'qihang-work' || fromRel.startsWith('qihang-work/')) {
    return { ok: false, error: 'qihang-work 由 MengTide 自动维护，笔记库里只能查看不能移动' };
  }
  let st: fs.Stats;
  try { st = fs.statSync(fromAbs); } catch { return { ok: false, error: '文件不存在' }; }
  if (!st.isFile()) return { ok: false, error: '目前只支持移动文件到文件夹，文件夹里的文件请逐个移动' };
  const rawFolder = String(targetFolder || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  const folder = sanitizeFolder(rawFolder);
  if (rawFolder && !folder) return { ok: false, error: '目标文件夹路径无效' };
  if (isWorkRootFolder(folder)) return { ok: false, error: 'qihang-work 由 MengTide 自动维护，笔记请保存到普通目录' };
  const destDir = safeNoteAbs(root, folder);
  if (!destDir) return { ok: false, error: '目标文件夹无效或越权' };
  const destAbs = path.join(destDir, path.basename(fromAbs));
  const toRel = relOf(destAbs);
  if (destAbs === fromAbs) return { ok: true, relPath: fromRel, fromRel, movedAttachments: 0, copiedAttachments: 0 };
  if (fs.existsSync(destAbs)) return { ok: false, error: '目标文件夹已有同名文件：' + toRel };
  try {
    fs.mkdirSync(destDir, { recursive: true });
    if (!/\.(md|markdown)$/i.test(fromAbs)) {
      try { fs.renameSync(fromAbs, destAbs); }
      catch { fs.copyFileSync(fromAbs, destAbs); fs.unlinkSync(fromAbs); }
      return { ok: true, relPath: toRel, fromRel, movedAttachments: 0, copiedAttachments: 0 };
    }
    const oldDir = path.dirname(fromAbs);
    const destAtt = path.join(destDir, '_附件');
    let content = fs.readFileSync(fromAbs, 'utf-8');
    const otherNotes = (() => {
      try {
        return fs.readdirSync(oldDir)
          .filter((n) => n !== path.basename(fromAbs) && /\.(md|markdown)$/i.test(n))
          .map((n) => { try { return fs.readFileSync(path.join(oldDir, n), 'utf-8'); } catch { return ''; } });
      } catch { return []; }
    })();
    const map = new Map<string, { newRef: string; moved: boolean }>();
    let movedAttachments = 0;
    let copiedAttachments = 0;
    const re = /!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const ref = m[2];
      if (!ref || /^(https?:|data:|mailto:)/i.test(ref) || path.isAbsolute(ref)) continue;
      if (map.has(ref)) continue;
      const clean = ref.replace(/^\.\//, '');
      const srcAbs = path.resolve(oldDir, clean);
      if (srcAbs !== root && !srcAbs.startsWith(root + path.sep)) continue;
      try { if (!fs.statSync(srcAbs).isFile()) continue; } catch { continue; }
      const srcName = path.basename(srcAbs);
      const ext = path.extname(srcName);
      const base = srcName.slice(0, srcName.length - ext.length);
      fs.mkdirSync(destAtt, { recursive: true });
      let name = srcName;
      let dstAbs = path.join(destAtt, name);
      for (let i = 2; i < 50 && fs.existsSync(dstAbs) && !sameBytes(srcAbs, dstAbs); i++) {
        name = `${base}-${i}${ext}`;
        dstAbs = path.join(destAtt, name);
      }
      let moved = false;
      if (!fs.existsSync(dstAbs)) {
        const srcInOldAtt = srcAbs.startsWith(path.join(oldDir, '_附件') + path.sep);
        const referencedByOther = srcInOldAtt && otherNotes.some((t) => t.includes(ref) || t.includes(`(${clean})`) || t.includes(`(/${clean})`));
        if (srcInOldAtt && !referencedByOther) {
          try { fs.renameSync(srcAbs, dstAbs); moved = true; movedAttachments++; }
          catch {
            fs.copyFileSync(srcAbs, dstAbs);
            try { fs.unlinkSync(srcAbs); moved = true; movedAttachments++; } catch { copiedAttachments++; }
          }
        } else {
          fs.copyFileSync(srcAbs, dstAbs);
          copiedAttachments++;
        }
      }
      map.set(ref, { newRef: `./_附件/${name}`, moved });
    }
    if (map.size) {
      content = content.replace(re, (whole, alt: string, ref: string, title: string) => {
        const hit = map.get(ref);
        return hit ? `![${alt}](${hit.newRef}${title || ''})` : whole;
      });
    }
    fs.writeFileSync(destAbs, content, 'utf-8');
    try { fs.unlinkSync(fromAbs); } catch { /* 删除旧文件失败不影响新位置使用 */ }
    return { ok: true, relPath: toRel, fromRel, movedAttachments, copiedAttachments };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}
