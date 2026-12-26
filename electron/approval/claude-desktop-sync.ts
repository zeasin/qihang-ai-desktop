/**
 * 把飞书远程开发会话登记到 Claude Code 桌面端（Claude app「Code」页）的本地会话索引里。
 *
 * 背景：桌面端只展示它自己落盘的会话索引
 * （`%LOCALAPPDATA%\Claude-3p\claude-code-sessions\<profile>\<org>\local_*.json`），
 * 每条记录用 `cliSessionId` 指向 `~/.claude/projects/.../<cliSessionId>.jsonl` 转录。
 * `claude -p`（sdk-cli）启动的会话只写了转录 jsonl，不会自动出现在桌面端列表里。
 * 这里按桌面端现有记录结构补一条 `local_<uuid>.json`，重启桌面端即可在项目下看到并打开这段对话。
 *
 * 原则：只在已有桌面端索引目录里增量写一条记录；找不到目录/写失败只记日志，不影响开发任务。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import type { DevSessionRecord } from './dev-store';
import logger from '../services/logger';

/** 从模板记录里清掉的「上一条会话专属」字段，避免把别人的对话状态带过来 */
const SESSION_SPECIFIC_KEYS = [
  'postTurnSummary', 'postTurnSummaryFor', 'lastAssistantUuid', 'lastAssistantCliSessionId',
  'writtenBranches', 'workedBranches', 'interruptedAwaitingPerson', 'latestUserFrameAt',
  'shellFolders', 'sessionPermissionUpdates', 'alwaysAllowedReasons', 'rewindEdges',
  'priorCliSessionIds', 'transcriptModelStates', 'waitingInput', 'heldAcrossLoss',
  'sendsHeldAfterError', 'gitAnchors', 'folderPlace', 'spawnedFrom', 'parentSessionId',
  'toolSurfaceSnapshot', 'promptAppendSnapshot',
];

/** UUIDv5（namespace=URL），和手工测试脚本用同一种算法，保证同一会话固定同一个 local_ id */
function uuidV5Url(name: string): string {
  const ns = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
  const h = crypto.createHash('sha1').update(ns).update(name, 'utf8').digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function localSessionIdFor(devSessionId: string): string {
  return `local_${uuidV5Url(`qihang-dev:${devSessionId}`)}`;
}

function findStoreDir(): string | null {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  // 新版桌面端用 Claude-3p；旧目录也兜一下
  for (const appDir of ['Claude-3p', 'Claude']) {
    const root = path.join(localAppData, appDir, 'claude-code-sessions');
    if (!fs.existsSync(root)) continue;
    try {
      for (const profile of fs.readdirSync(root)) {
        const pdir = path.join(root, profile);
        if (!fs.statSync(pdir).isDirectory()) continue;
        for (const org of fs.readdirSync(pdir)) {
          const odir = path.join(pdir, org);
          if (!fs.statSync(odir).isDirectory()) continue;
          if (!fs.existsSync(path.join(pdir, `${org}.profile-origin.json`))) continue;
          if (fs.readdirSync(odir).some((f) => /^local_.*\.json$/.test(f))) return odir;
        }
      }
    } catch { /* 继续尝试下一个目录 */ }
  }
  return null;
}

function findTemplate(dir: string, cwd: string): any | null {
  try {
    const files = fs.readdirSync(dir).filter((f) => /^local_.*\.json$/.test(f));
    // 优先同一 cwd 的最近记录，其次任意最近 ccd 记录
    const candidates = files
      .map((f) => path.join(dir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    let fallback: any = null;
    for (const file of candidates) {
      let j: any;
      try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      if (!j || typeof j !== 'object') continue;
      if (String(j.cwd || '').toLowerCase() === cwd.toLowerCase() && j.recordKind === 'ccd') return j;
      if (!fallback && j.recordKind === 'ccd') fallback = j;
    }
    return fallback;
  } catch {
    return null;
  }
}

function findGitRoot(cwd: string): string | null {
  let cur = path.resolve(cwd);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * 同步/登记一条远程开发会话到 Claude Code 桌面端。
 * 幂等：同一 dev session 固定落到同一个 local_*.json；已存在则只刷新元数据（保留桌面端侧写的字段）。
 */
export function syncDevSessionToClaudeDesktop(rec: DevSessionRecord, opts?: { turnDone?: boolean }): void {
  try {
    if (!rec || !rec.claudeSessionId || !rec.cwd) return;
    const dir = findStoreDir();
    if (!dir) return;
    const sid = localSessionIdFor(rec.id);
    const file = path.join(dir, `${sid}.json`);
    const now = Date.now();
    let cwd = path.resolve(rec.cwd);
    // 与桌面端记录一致：Windows 盘符大写（桌面端项目分组按 cwd 精确匹配）
    if (/^[a-z]:/.test(cwd)) cwd = cwd[0].toUpperCase() + cwd.slice(1);

    let existing: any = null;
    if (fs.existsSync(file)) {
      try { existing = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { existing = null; }
    }
    let recJson: any;
    if (existing && typeof existing === 'object') {
      recJson = existing;
    } else {
      const tpl = findTemplate(dir, cwd);
      recJson = tpl ? { ...tpl } : {};
      for (const k of SESSION_SPECIFIC_KEYS) delete recJson[k];
      recJson.recordKind = 'ccd';
      recJson.isArchived = false;
      recJson.titleSource = 'auto';
      recJson.autoChosenInApp = false;
      recJson.bypassChosenInApp = false;
      recJson.appSpokeLast = false;
      recJson.completedTurns = 0;
      recJson.usedBeforeMcpScan = true;
      recJson.spawnSeed = {};
      recJson.connectorKeyHolders = {};
    }

    const sameCli = existing?.cliSessionId === rec.claudeSessionId;
    if (!sameCli) {
      recJson.completedTurns = 0;
    }
    if (opts?.turnDone) {
      recJson.completedTurns = Math.max(0, Number(recJson.completedTurns) || 0) + 1;
    }

    recJson.sessionId = sid;
    recJson.cliSessionId = rec.claudeSessionId;
    recJson.cwd = cwd;
    recJson.originCwd = cwd;
    recJson.title = rec.title || path.basename(cwd);
    recJson.permissionMode = rec.permissionMode || 'acceptEdits';
    if (rec.model) recJson.model = rec.model;
    recJson.createdAt = sameCli && existing?.createdAt ? existing.createdAt : (rec.createdAt || now);
    recJson.lastActivityAt = now;
    recJson.lastFocusedAt = now;
    recJson.lastTurnEdgeAt = now;
    recJson.folderPlace = { cwd, realPath: cwd };
    const gitRoot = findGitRoot(cwd);
    recJson.gitAnchors = gitRoot
      ? [{ gitRoot, commonDir: path.join(gitRoot, '.git'), trustedAt: now }]
      : [];
    if (!recJson.cliBinaryPin) {
      recJson.cliBinaryPin = { version: '2.1.334', wrapper: '0.3.334', currentAsOfMs: now };
    }

    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(recJson, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e: any) {
    logger.warn('[ClaudeDesktopSync] 同步会话到 Claude Code 桌面端失败: %s', e?.message || e);
  }
}
