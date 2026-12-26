/**
 * 远程开发任务的 git 检查点与回滚。
 *
 * 远程场景人不在电脑前，Claude Code 可能改坏或改了一半。任务开始前记录：
 *   - 当前 HEAD 与分支；
 *   - 工作区里原本就有的未提交改动（`git stash create` 生成的快照对象，不改动工作区）；
 *   - 原本就存在的未跟踪文件列表。
 * 回滚：切回原分支 → `git reset --hard <HEAD>`（撤销任务期间对已跟踪文件的修改与 Claude 自己做的提交）
 * → 若原本有未提交改动，再从快照 checkout 回来；任务期间新建的未跟踪文件删除（原本就存在的保留）。
 * 非 git 目录：检查点为 null，不提供回滚。
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DevCheckpoint } from './dev-store';

function git(cwd: string, args: string[], opts: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (e: any) {
    if (opts.allowFail) return '';
    throw e;
  }
}

export function createCheckpoint(cwd: string): DevCheckpoint | null {
  try {
    if (!cwd || !fs.existsSync(cwd)) return null;
    const inside = git(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
    if (inside !== 'true') return null;
    const head = git(cwd, ['rev-parse', 'HEAD'], { allowFail: true });
    if (!head) return null; // 还没有任何提交的仓库，无检查点可回
    const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }) || 'HEAD';
    // git stash create：有未提交改动时返回一个快照 commit sha，不修改工作区；干净工作区输出为空
    const dirtyRef = git(cwd, ['stash', 'create'], { allowFail: true });
    const untrackedRaw = git(cwd, ['ls-files', '--others', '--exclude-standard'], { allowFail: true });
    const untrackedBefore = untrackedRaw ? untrackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    return { isGit: true, head, branch, dirtyRef: dirtyRef && /^[0-9a-f]{7,40}$/i.test(dirtyRef) ? dirtyRef : '', untrackedBefore };
  } catch {
    return null;
  }
}

export interface ChangeSummary {
  stat: string;
  files: string[];
  untrackedNew: string[];
}

/** 任务开始以来的改动概览（相对于检查点 HEAD 的工作区 diff，含 Claude 自己做的提交） */
export function changeSummary(cwd: string, cp: DevCheckpoint | null): ChangeSummary | null {
  if (!cp || !cp.isGit) return null;
  try {
    const stat = git(cwd, ['diff', '--stat', cp.head], { allowFail: true });
    const names = git(cwd, ['diff', '--name-only', cp.head], { allowFail: true });
    const files = names ? names.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    const untrackedRaw = git(cwd, ['ls-files', '--others', '--exclude-standard'], { allowFail: true });
    const before = new Set(cp.untrackedBefore || []);
    const untrackedNew = (untrackedRaw ? untrackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [])
      .filter((f) => !before.has(f));
    return { stat, files, untrackedNew };
  } catch {
    return null;
  }
}

export function rollbackToCheckpoint(cwd: string, cp: DevCheckpoint | null): { ok: boolean; message: string } {
  if (!cp || !cp.isGit) return { ok: false, message: '该任务开始前没有记录 git 检查点，无法回滚' };
  try {
    if (!cwd || !fs.existsSync(cwd)) return { ok: false, message: '项目目录不存在' };
    const currentBranch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true });
    if (cp.branch && cp.branch !== 'HEAD' && currentBranch !== cp.branch) {
      git(cwd, ['checkout', cp.branch]);
    }
    // 撤销任务期间对已跟踪文件的所有改动，并把分支拉回检查点 HEAD（一并撤销 Claude 的提交）
    git(cwd, ['reset', '--hard', cp.head]);
    // 任务开始前本来就有的未提交改动：从快照恢复（恢复后取消暂存，保持原来的未暂存状态）
    if (cp.dirtyRef) {
      git(cwd, ['checkout', cp.dirtyRef, '--', '.']);
      git(cwd, ['reset', '--quiet'], { allowFail: true });
    }
    // 任务期间新建的未跟踪文件：删除（原本就存在的未跟踪文件保留）
    let removed: string[] = [];
    const untrackedRaw = git(cwd, ['ls-files', '--others', '--exclude-standard'], { allowFail: true });
    const before = new Set(cp.untrackedBefore || []);
    const after = untrackedRaw ? untrackedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    for (const rel of after) {
      if (before.has(rel)) continue;
      const abs = path.resolve(cwd, rel);
      if (!abs.startsWith(path.resolve(cwd) + path.sep)) continue; // 防御：只删项目目录内
      try {
        fs.rmSync(abs, { force: true });
        removed.push(rel);
      } catch { /* 单个文件删不掉不影响整体 */ }
    }
    const tail = removed.length ? `\n已删除任务新建的未跟踪文件 ${removed.length} 个：${removed.slice(0, 10).join('、')}${removed.length > 10 ? ' 等' : ''}` : '';
    return { ok: true, message: `已回滚到任务开始前的检查点（${cp.head.slice(0, 8)}，分支 ${cp.branch}）${cp.dirtyRef ? '，并恢复了任务前未提交的改动' : ''}${tail}` };
  } catch (e: any) {
    return { ok: false, message: `回滚失败：${String(e?.message || e).slice(0, 300)}` };
  }
}
