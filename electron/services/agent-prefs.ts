/**
 * Agent 偏好记忆（笔记库根目录「Agent偏好.md」）
 *
 * 口径（用户 2026-12-15 拍板：偏好记忆先做）：
 *   - 权威就是笔记库根目录这一个 md 文件，不建数据库表、不做双写；
 *   - 人在设置页 / Obsidian / 笔记库里编辑，程序只在缺文件时生成模板，其余只读；
 *   - 注入点收敛在 generateWithPi 咽喉：工单整理、会话摘要、昨日简报、日报、
 *     问雷达、工具箱等所有后台 AI 任务统一带上偏好，一处注入全局生效；
 *   - fail-open：文件缺失 / 读取失败一律返回空串，绝不阻断任何 AI 调用。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as db from './database';
import logger from './logger';

const PREFS_FILE = 'Agent偏好.md';
/** 注入给 AI 的偏好正文上限（字符），防止偏好写太长撑爆每次调用的上下文 */
const MAX_INJECT_CHARS = 2000;

const TEMPLATE = `# Agent 偏好

> 这里是工作台 AI 的长期偏好记忆：下面写的每一条偏好，会自动注入工单整理、会话摘要、
> 昨日简报、日报、问雷达、工具箱等所有后台 AI 任务。改完即生效，无需重启。
> 用法：把每次纠正 AI 的口径沉淀成一行一条的短句，可用 ## 分类；本文件可直接在
> Obsidian / 笔记库里编辑，删除说明和示例不影响使用。

## 偏好

- （示例）摘要与简报用短句直说，少用套话
- （示例）工单标题格式：模块 + 动作，如「登录-修复验证码失效」
`;

/** 笔记库根目录（取法与工单镜像一致：默认笔记库 → 第一个笔记库项目）；记忆 MCP 也复用 */
export function root(): string | null {
  try {
    const p = (db.project.getDefault && db.project.getDefault()) || (db.project.list('note') || [])[0];
    const dir = p && p.dir ? String(p.dir) : '';
    if (dir && fs.existsSync(dir)) return dir;
  } catch (e: any) {
    logger.warn('[AgentPrefs] 取笔记库失败: ' + (e && e.message));
  }
  return null;
}

export function prefsFilePath(): string | null {
  const r = root();
  return r ? path.join(r, PREFS_FILE) : null;
}

/** 首次使用时创建模板文件；返回文件路径或 null（无笔记库 / 失败） */
export function ensurePrefsFile(): string | null {
  const r = root();
  if (!r) return null;
  const fp = path.join(r, PREFS_FILE);
  try {
    if (!fs.existsSync(fp)) {
      fs.writeFileSync(fp, TEMPLATE, 'utf-8');
      logger.info('[AgentPrefs] 已创建偏好文件: ' + fp);
    }
    return fp;
  } catch (e: any) {
    logger.warn('[AgentPrefs] 创建偏好文件失败: ' + (e && e.message));
    return null;
  }
}

/** mtime 缓存：文件没变就不重读 */
let cache: { mtimeMs: number; text: string } | null = null;

/**
 * 抽取注入正文：剥掉一级标题、引用形式的说明（> 开头）与 HTML 注释，其余原样注入。
 * 空文件 / 无笔记库 / 读取失败 → 返回空串（fail-open）。
 */
export function getPrefsInjection(): string {
  const fp = ensurePrefsFile();
  if (!fp) return '';
  try {
    const mtimeMs = fs.statSync(fp).mtimeMs;
    if (cache && Math.abs(cache.mtimeMs - mtimeMs) < 2) return cache.text;
    const raw = fs.readFileSync(fp, 'utf-8');
    const lines = raw.split(/\r?\n/).filter((line) => {
      const t = line.trim();
      if (!t) return false;                                  // 空行压掉
      if (t.startsWith('# ')) return false;                  // 一级标题（文件名本身）
      if (t.startsWith('>')) return false;                   // 引用形式的说明文字
      if (t.startsWith('<!--') && t.endsWith('-->')) return false; // HTML 注释
      return true;
    });
    let text = lines.join('\n').trim();
    if (text.length > MAX_INJECT_CHARS) text = text.slice(0, MAX_INJECT_CHARS) + '\n（偏好过长，已截断）';
    cache = { mtimeMs, text };
    return text;
  } catch (e: any) {
    logger.warn('[AgentPrefs] 读取偏好失败（本次调用不注入）: ' + (e && e.message));
    return '';
  }
}

/** 设置页编辑用：读文件（顺带确保存在），带 mtime 供并发保护 */
export function readForEdit(): { ok: boolean; error?: string; path?: string; content?: string; mtimeMs?: number } {
  const fp = ensurePrefsFile();
  if (!fp) return { ok: false, error: '还没有笔记库项目：先到「笔记库」添加一个项目，偏好文件会落在它的根目录' };
  try {
    return { ok: true, path: fp, content: fs.readFileSync(fp, 'utf-8'), mtimeMs: fs.statSync(fp).mtimeMs };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/** 设置页编辑用：mtime 并发保护（外部改过不覆盖），保存后失效注入缓存 */
export function saveForEdit(content: string, baseMtimeMs?: number): { ok: boolean; error?: string; mtimeMs?: number; currentMtimeMs?: number } {
  const fp = ensurePrefsFile();
  if (!fp) return { ok: false, error: '还没有笔记库项目，无法保存偏好文件' };
  try {
    if (fs.existsSync(fp)) {
      const st = fs.statSync(fp);
      // 并发保护：外部（Obsidian 等）改过就不覆盖
      if (baseMtimeMs && Math.abs(st.mtimeMs - Number(baseMtimeMs)) > 1) {
        return { ok: false, error: '文件已被外部修改（可能刚在 Obsidian 里改过），请关闭后重新打开编辑，避免覆盖外部改动', currentMtimeMs: st.mtimeMs };
      }
    }
    fs.writeFileSync(fp, String(content ?? ''), 'utf-8');
    cache = null;
    return { ok: true, mtimeMs: fs.statSync(fp).mtimeMs };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

/**
 * 偏好自动沉淀用：把一条偏好追加到对应 ## 分类末尾（无该分类则新建）。
 * 写前现读现改现写（单主进程内顺序执行，无并发窗口），写完失效注入缓存。
 */
export function appendPref(category: string, line: string): { ok: boolean; error?: string } {
  const fp = ensurePrefsFile();
  if (!fp) return { ok: false, error: '还没有笔记库项目，无法写入偏好文件' };
  try {
    const raw = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf-8') : TEMPLATE;
    const cat = String(category || '').trim() || '偏好';
    const entry = `- ${String(line || '').trim()}`;
    const lines = raw.replace(/\s+$/, '').split(/\r?\n/);
    // 找分类标题行，把条目插到该分类块末尾（下一个 ## 之前）
    let head = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === `## ${cat}`) { head = i; break; }
    }
    if (head >= 0) {
      let end = lines.length;
      for (let i = head + 1; i < lines.length; i++) {
        if (lines[i].trim().startsWith('## ')) { end = i; break; }
      }
      lines.splice(end, 0, entry);
    } else {
      lines.push('', `## ${cat}`, '', entry);
    }
    fs.writeFileSync(fp, lines.join('\n') + '\n', 'utf-8');
    cache = null;
    logger.info('[AgentPrefs] 已追加偏好到「%s」: %s', cat, entry);
    return { ok: true };
  } catch (e: any) {
    logger.warn('[AgentPrefs] 追加偏好失败: ' + (e && e.message));
    return { ok: false, error: e.message };
  }
}
