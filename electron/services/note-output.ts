/**
 * 会话/任务结果输出到笔记库的统一落盘口径（2026-12-18 对话与任务合并）。
 * 笔记库为唯一根目录（getDefaultNoteRoot），默认输出到「qihang-work/输出/<标题>_<时间>.md」。
 */
import * as fs from 'fs';
import * as path from 'path';
import { getDefaultNoteRoot } from '../radar/note-layout';
import logger from './logger';

function pad2(n: number): string { return String(n).padStart(2, '0'); }

/** 计算输出相对路径：显式 outputTarget 优先（相对笔记库），否则按标题+时间生成默认路径 */
export function resolveNoteOutputRel(title: string, outputTarget?: string): string {
  const raw = String(outputTarget || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (raw) return /\.[a-zA-Z0-9]+$/.test(raw) ? raw : raw + '.md';
  const safe = String(title || '会话输出').replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 50) || '会话输出';
  const d = new Date();
  const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  const hm = `${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  return `qihang-work/输出/${safe}_${ymd}-${hm}.md`;
}

/**
 * 把结果写入笔记库（markdown 文件）。返回相对笔记库的路径；失败/无笔记库返回 ''。
 * header：写在正文前的头信息（如「> 执行时间：…」）。
 */
export function saveResultToNote(opts: {
  title: string;
  result: string;
  outputTarget?: string;
  header?: string;
}): string {
  try {
    const root = getDefaultNoteRoot();
    if (!root) return '';
    const result = String(opts.result || '').trim();
    if (!result) return '';
    const rel = resolveNoteOutputRel(opts.title, opts.outputTarget);
    const rootAbs = path.resolve(root);
    const full = path.resolve(rootAbs, rel);
    if (full !== rootAbs && !full.startsWith(rootAbs + path.sep)) return '';
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const body = (opts.header || '') + result + '\n';
    fs.writeFileSync(full, body, 'utf-8');
    return rel;
  } catch (e: any) {
    logger.warn('[NoteOutput] 保存输出失败: %s', e?.message || e);
    return '';
  }
}
