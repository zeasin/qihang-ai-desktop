/**
 * 笔记库 Git 自动同步：把 AI 摘要等 qihang-work/ 内容自动提交、拉取、推送到 git 远端，
 * 全程无需用户手动操作（2026-12-30）。
 *
 * 口径：
 *   - 只管理笔记库里的 qihang-work/（可配置 pathspec）：不 git add .，不碰用户自己写的其他笔记；
 *     提交用 `git commit -- <pathspec>`，不影响用户已暂存的其他改动。
 *   - 不 force push、不 reset --hard、不切分支、不删 index.lock；仓库在 rebase/merge 中或
 *     用户正在操作 git（index.lock）时整轮跳过，稍后重试。
 *   - 触发：文件监听（qihang-work 变更，防抖 20s）+ 摘要落盘钩子 schedule() + 启动后 15s +
 *     定时轮询（默认 5 分钟，即使本地无改动也拉取远端，让别台设备的摘要自动出现）。
 *   - 单飞：同一时刻只跑一个同步周期；失败按 1 → 5 → 15 分钟退避，成功清零。
 *   - 冲突：rebase 冲突时 abort 并保留本地提交，状态置 conflict，等待下次重试/人工处理。
 *   - 行尾：qihang-work/.gitattributes 固定 `* text eol=lf`，避免 CRLF 假 modified / 冲突。
 *   - 离线 / 认证：GIT_TERMINAL_PROMPT=0、GCM_INTERACTIVE=never 避免后台卡在交互式输密码；
 *     凭据沿用系统已配置的 Git Credential Manager / SSH key。
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as appConfig from './app-config';
import logger from './logger';
import { getDefaultNoteRoot } from '../radar/note-layout';

const DEFAULT_PATHSPEC = 'qihang-work';
const DEFAULT_INTERVAL_MIN = 5;
const DEBOUNCE_MS = 20_000;
const STARTUP_DELAY_MS = 15_000;
const LOCAL_TIMEOUT_MS = 20_000;
const NET_TIMEOUT_MS = 60_000;
const BACKOFF_MIN = [1, 5, 15];
const IN_PROGRESS_MARKERS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];

export type GitSyncState = 'idle' | 'disabled' | 'no-repo' | 'syncing' | 'ok' | 'skipped' | 'error' | 'conflict';

export interface GitSyncStatus {
  enabled: boolean;
  repo: boolean;
  repoRoot: string;
  branch: string;
  remotes: string[];
  pathspec: string;
  state: GitSyncState;
  running: boolean;
  lastAttemptAt: number;
  lastOkAt: number;
  lastResult: string;
  lastError: string;
  lastCommit: string;
  pendingFiles: number;
  conflictFiles: string[];
  nextAllowedAt: number;
  intervalMin: number;
  autoWatch: boolean;
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
  error: string;
}

const status: GitSyncStatus = {
  enabled: true,
  repo: false,
  repoRoot: '',
  branch: '',
  remotes: [],
  pathspec: DEFAULT_PATHSPEC,
  state: 'idle',
  running: false,
  lastAttemptAt: 0,
  lastOkAt: 0,
  lastResult: '',
  lastError: '',
  lastCommit: '',
  pendingFiles: 0,
  conflictFiles: [],
  nextAllowedAt: 0,
  intervalMin: DEFAULT_INTERVAL_MIN,
  autoWatch: false,
};

// ========== 配置 ==========

function cfgBool(key: string, def: boolean): boolean {
  const raw = appConfig.getConfig(key).trim();
  if (!raw) return def;
  return !/^(0|false|off|no)$/i.test(raw);
}

export function isEnabled(): boolean {
  return cfgBool('notesGitSyncEnabled', true);
}

function configuredRemotes(): string[] {
  return appConfig.getConfig('notesGitSyncRemotes').split(/[,\s，、]+/).map((s) => s.trim()).filter(Boolean);
}

function configuredPathspec(): string {
  const raw = appConfig.getConfig('notesGitSyncPathspec').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!raw || raw.split('/').includes('..')) return DEFAULT_PATHSPEC;
  return raw;
}

function intervalMin(): number {
  const n = Math.trunc(Number(appConfig.getConfig('notesGitSyncIntervalMin')) || DEFAULT_INTERVAL_MIN);
  return Math.min(120, Math.max(1, n || DEFAULT_INTERVAL_MIN));
}

// ========== 工具函数 ==========

function parseLines(s: string): string[] {
  return String(s || '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function shortErr(s: string): string {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

function fmtLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 相对 repoRoot 的 pathspec（posix 斜杠）；越界返回 '' */
function relativePathspec(repoRoot: string, notesRoot: string, pathspec: string): string {
  const abs = path.resolve(notesRoot, pathspec);
  const rel = toPosix(path.relative(repoRoot, abs));
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return rel;
}

function filterRemotes(all: string[]): string[] {
  const cfg = configuredRemotes();
  return cfg.length ? all.filter((r) => cfg.includes(r)) : all;
}

// ========== git 调用 ==========

function runGit(cwd: string, args: string[], timeoutMs = LOCAL_TIMEOUT_MS): Promise<GitResult> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: GitResult) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    try {
      execFile('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          GIT_EDITOR: 'true',
          GIT_MERGE_AUTOEDIT: 'no',
        },
      }, (err: any, stdout, stderr) => {
        const out = String(stdout || '');
        const errText = String(stderr || '');
        if (!err) {
          finish({ ok: true, stdout: out, stderr: errText, code: 0, error: '' });
          return;
        }
        const code = typeof err.code === 'number' ? err.code : -1;
        const timedOut = err.killed === true || err.signal === 'SIGTERM';
        const message = timedOut
          ? `命令超时（${Math.round(timeoutMs / 1000)}s）`
          : (shortErr(errText) || shortErr(err.message) || String(err));
        finish({ ok: false, stdout: out, stderr: errText, code, error: message });
      });
    } catch (e: any) {
      finish({ ok: false, stdout: '', stderr: '', code: -1, error: shortErr(e?.message || e) });
    }
  });
}

async function identityArgs(repoRoot: string): Promise<string[]> {
  const name = await runGit(repoRoot, ['config', 'user.name'], LOCAL_TIMEOUT_MS);
  const email = await runGit(repoRoot, ['config', 'user.email'], LOCAL_TIMEOUT_MS);
  const args: string[] = [];
  if (!name.ok || !name.stdout.trim()) args.push('-c', 'user.name=MengTide 梦涛');
  if (!email.ok || !email.stdout.trim()) args.push('-c', 'user.email=noreply@mengtide.local');
  return args;
}

async function shortHead(repoRoot: string): Promise<string> {
  const r = await runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], LOCAL_TIMEOUT_MS);
  return r.ok ? r.stdout.trim() : '';
}

// ========== 同步主流程 ==========

interface RebaseResult {
  ok: boolean;
  pulled: number;
  error?: string;
  conflictFiles?: string[];
}

/** 把本地提交变基到远端引用之上；冲突时 abort 并返回冲突文件，绝不改写历史强推 */
async function rebaseOnto(repoRoot: string, remoteRef: string): Promise<RebaseResult> {
  const cnt = await runGit(repoRoot, ['rev-list', '--count', `HEAD..${remoteRef}`], LOCAL_TIMEOUT_MS);
  const behind = cnt.ok ? (parseInt(cnt.stdout.trim(), 10) || 0) : 0;
  if (behind <= 0) return { ok: true, pulled: 0 };
  const rb = await runGit(repoRoot, ['-c', 'rebase.autoStash=true', '-c', 'core.editor=true', 'rebase', remoteRef], NET_TIMEOUT_MS);
  if (rb.ok) return { ok: true, pulled: behind };
  const unmerged = await runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U'], LOCAL_TIMEOUT_MS);
  const conflictFiles = parseLines(unmerged.stdout);
  const ab = await runGit(repoRoot, ['rebase', '--abort'], LOCAL_TIMEOUT_MS);
  if (!ab.ok) await runGit(repoRoot, ['rebase', '--quit'], LOCAL_TIMEOUT_MS);
  if (conflictFiles.length) {
    const names = conflictFiles.slice(0, 5).join('、') + (conflictFiles.length > 5 ? ' 等' : '');
    return {
      ok: false,
      pulled: 0,
      error: `合并冲突（${conflictFiles.length} 个文件）：${names}；已放弃本轮自动合并并保留本地提交，待远端变化或人工处理后重试`,
      conflictFiles,
    };
  }
  return { ok: false, pulled: 0, error: `git rebase 失败：${shortErr(rb.error)}` };
}

interface PushResult {
  ok: boolean;
  error: string;
  output: string;
  ahead: number;
  known: boolean;
}

async function pushRemote(repoRoot: string, remote: string, branch: string): Promise<PushResult> {
  const remoteRef = `refs/remotes/${remote}/${branch}`;
  const rc = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', remoteRef], LOCAL_TIMEOUT_MS);
  let ahead = 0;
  let known = false;
  if (rc.ok && rc.stdout.trim()) {
    const c = await runGit(repoRoot, ['rev-list', '--count', `${remoteRef}..HEAD`], LOCAL_TIMEOUT_MS);
    ahead = c.ok ? (parseInt(c.stdout.trim(), 10) || 0) : 0;
    known = true;
  }
  // 已 fetch 过且不领先 → 没什么可推的，不发无谓的网络请求（避免远端抖动把干净轮次也标成失败）
  if (known && ahead === 0) return { ok: true, error: '', output: '', ahead: 0, known: true };
  const res = await runGit(repoRoot, ['push', '--porcelain', remote, `HEAD:refs/heads/${branch}`], NET_TIMEOUT_MS);
  return { ok: res.ok, error: res.error, output: `${res.stdout}\n${res.stderr}`, ahead, known };
}

// ========== 具体化的提交说明（不写笼统的「AI 摘要自动同步」） ==========

interface FileChange {
  code: string;      // A/M/D/R/C/...
  path: string;      // 仓库相对路径（posix）
  oldPath?: string;
}

/** 解析 `git diff --name-status -z` 输出 */
function parseNameStatusZ(out: string): FileChange[] {
  const parts = String(out || '').split('\0');
  const res: FileChange[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) continue;
    const c = code[0];
    if (c === 'R' || c === 'C') {
      const oldPath = parts[i++] || '';
      const newPath = parts[i++] || '';
      if (newPath) res.push({ code: c, path: newPath, oldPath });
    } else {
      const p = parts[i++] || '';
      if (p) res.push({ code: c, path: p });
    }
  }
  return res;
}

const DIR_CATEGORY_LABELS: Array<[string, string]> = [
  ['会话/', '会话摘要'],
  ['AI对话/', 'AI 对话摘要'],
  ['简报/', '简报'],
  ['周报/', '周报'],
  ['项目/', '项目档案'],
  ['项目记忆/', '项目记忆'],
  ['过程记忆/', '过程记忆'],
  ['工作项/', '工作项'],
  ['工单/', '工单'],
  ['工作区/', '工作区'],
];
const ROOT_FILE_LABELS: Record<string, string> = {
  '待办状态.md': '待办状态',
  '待办.md': '待办',
  '用户记忆.md': '用户记忆',
  'README.md': '目录说明',
  'AGENTS.md': '目录说明',
  '.gitattributes': '同步配置',
};

/** 读 md 的标题：frontmatter title/name/标题 → 首个 `# 标题` */
function readMdTitle(abs: string): string {
  try {
    const raw = fs.readFileSync(abs, 'utf-8').slice(0, 4096);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fm) {
      const line = fm[1].split(/\r?\n/).find((l) => /^(title|name|标题)\s*:/.test(l.trim()));
      if (line) {
        const v = line.trim().replace(/^[^:]+:\s*/, '').replace(/^["']|["']$/g, '').trim();
        if (v) return v;
      }
    }
    const h = raw.match(/^#\s+(.+)$/m);
    if (h) return h[1].trim();
  } catch { /* 读不到就用文件名 */ }
  return '';
}

function titleFromFilename(relPath: string): string {
  const base = path.basename(relPath).replace(/\.md$/i, '');
  return base
    .replace(/^\d{4}-\d{2}-\d{2}-/, '')
    .replace(/-[0-9a-fA-F]{8}$/, '')
    .replace(/-/g, ' ')
    .trim() || base;
}

function actionLabel(code: string): string {
  switch (code) {
    case 'A': return '新增';
    case 'M': return '更新';
    case 'D': return '删除';
    case 'R': return '重命名';
    case 'C': return '复制';
    default: return '修改';
  }
}

interface ChangeDesc {
  item: string;      // 例：新增会话摘要「AI摘要自动同步到git方案」（只写动作+分类+标题，不带路径）
  action: string;
  category: string;
  path: string;
  noisy: boolean;    // .gitattributes 等配置类改动：有别的改动时不放进提交标题
}

function describeChange(repoRoot: string, relPathspec: string, ch: FileChange): ChangeDesc {
  const posixPath = toPosix(ch.path);
  const sub = posixPath.startsWith(relPathspec + '/') ? posixPath.slice(relPathspec.length + 1) : posixPath;
  let category = '';
  for (const [prefix, label] of DIR_CATEGORY_LABELS) {
    if (sub.startsWith(prefix)) { category = label; break; }
  }
  if (!category) category = ROOT_FILE_LABELS[sub] || (sub.includes('/') ? sub.split('/')[0] : sub.replace(/\.md$/i, ''));
  const abs = path.join(repoRoot, ...posixPath.split('/'));
  let title = ch.code === 'D' ? '' : readMdTitle(abs);
  if (!title && /\.md$/i.test(posixPath)) title = titleFromFilename(posixPath);
  // 标题本身和分类同名时（如 项目记忆 下的「项目记忆」）不重复写引号标题
  if (title && title === category) title = '';
  const action = actionLabel(ch.code);
  const item = title ? `${action}${category}「${title}」` : `${action}${category}`;
  return { item, action, category, path: posixPath, noisy: sub === '.gitattributes' };
}

const SUBJECT_PREFIX = 'sync(ai): ';
const SUBJECT_MAX = 50;

function clip(s: string, max: number): string {
  const t = String(s || '').trim();
  return t.length <= max ? t : t.slice(0, Math.max(0, max - 1)) + '…';
}

/** 概括一组改动（不带文件路径）：单条 → 具体那一项；同类多文件 → 合并计数；其余按分类计数取前几项 */
function draftSubject(list: ChangeDesc[]): string {
  if (!list.length) return '更新笔记';
  if (list.length === 1) return list[0].item;
  const same = list.every((d) => d.action === list[0].action && d.category === list[0].category);
  if (same) return `${list[0].action} ${list.length} 个${list[0].category}`;
  if (list.length <= 3) return list.map((d) => d.item).join('、');
  const byCat = new Map<string, number>();
  for (const d of list) byCat.set(d.category, (byCat.get(d.category) || 0) + 1);
  const parts = Array.from(byCat.entries()).sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n} 个`);
  return parts.length <= 2 ? `更新 ${parts.join('、')}` : `更新${parts[0]}等 ${list.length} 项`;
}

/** 生成提交说明（2026-12-30 简化）：只说「这次 commit 干了什么」——一句话标题（整体 ≤ 50 字），
 *  不逐条列出文件/路径；正文只放分类计数与同步时间。 */
function buildCommitMessage(repoRoot: string, relPathspec: string, changes: FileChange[]): string {
  const descs = changes.map((ch) => describeChange(repoRoot, relPathspec, ch));
  const notable = descs.filter((d) => !d.noisy);
  const list = notable.length ? notable : descs;
  const coreMax = Math.max(8, SUBJECT_MAX - SUBJECT_PREFIX.length);
  const subject = SUBJECT_PREFIX + clip(draftSubject(list), coreMax);
  let catLine = '';
  if (list.length > 1) {
    const byCat = new Map<string, number>();
    for (const d of list) byCat.set(d.category, (byCat.get(d.category) || 0) + 1);
    catLine = Array.from(byCat.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([c, n]) => `${c} ${n} 个`).join('、');
  }
  const body = [catLine, `同步时间：${fmtLocal(new Date())}`].filter(Boolean).join('\n');
  return `${subject}\n\n${body}`;
}

/** 提交说明写临时文件，用 `git commit -F <file>` 传入（命令行 -m 在 Windows 有 32K 长度上限） */
function writeCommitMessageFile(msg: string): string {
  const p = path.join(os.tmpdir(), `qihang-git-sync-msg-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(p, msg, 'utf-8');
  return p;
}

function isNonFastForward(text: string): boolean {
  return /\[rejected\]|non-fast-forward|fetch first|Updates were rejected|tip of your current branch is behind|behind its remote/i.test(text || '');
}

function fail(state: GitSyncState, message: string, extra?: Partial<GitSyncStatus>): void {
  status.state = state;
  status.lastError = message;
  if (extra) Object.assign(status, extra);
}

/** 执行一轮完整同步（单飞由 syncNow 保证） */
async function performSync(reason: string): Promise<GitSyncStatus> {
  const startedAt = Date.now();
  status.lastAttemptAt = startedAt;
  status.lastError = '';
  status.conflictFiles = [];
  status.pathspec = configuredPathspec();
  status.intervalMin = intervalMin();
  status.autoWatch = !!watchHandle;
  let failed = false;

  try {
    const root = getDefaultNoteRoot() || appConfig.getNotesDir();
    if (!root || !fs.existsSync(root)) {
      fail('no-repo', '没有可用的笔记库目录', { repo: false, repoRoot: '' });
      failed = true;
      return snapshot();
    }
    const rootAbs = path.resolve(root);

    // 1) 笔记库目录本身必须是 git 仓库根（不往外层无关仓库提交）
    const top = await runGit(rootAbs, ['rev-parse', '--show-toplevel'], LOCAL_TIMEOUT_MS);
    const repoRoot = top.ok ? path.resolve(top.stdout.trim()) : '';
    if (!repoRoot || !samePath(repoRoot, rootAbs)) {
      fail('no-repo', '笔记库目录不是 git 仓库根目录（可先在该目录 git init / git clone 并配置远端）', { repo: false, repoRoot: '', remotes: [] });
      failed = true;
      return snapshot();
    }
    status.repo = true;
    status.repoRoot = repoRoot;

    // 2) 仓库状态守卫：rebase/merge 中、游离 HEAD、index.lock 一律跳过
    const gitDirRes = await runGit(repoRoot, ['rev-parse', '--absolute-git-dir'], LOCAL_TIMEOUT_MS);
    const gitDir = gitDirRes.ok ? path.resolve(gitDirRes.stdout.trim()) : path.join(repoRoot, '.git');
    for (const marker of IN_PROGRESS_MARKERS) {
      if (fs.existsSync(path.join(gitDir, marker))) {
        fail('skipped', `仓库正在进行 ${marker.replace(/-/g, ' ')}，稍后重试`, { intervalMin: intervalMin() });
        failed = true;
        return snapshot();
      }
    }
    if (fs.existsSync(path.join(gitDir, 'index.lock'))) {
      fail('skipped', '检测到 index.lock（其他 git 操作进行中），稍后重试');
      failed = true;
      return snapshot();
    }

    const br = await runGit(repoRoot, ['symbolic-ref', '-q', '--short', 'HEAD'], LOCAL_TIMEOUT_MS);
    const branch = br.ok ? br.stdout.trim() : '';
    status.branch = branch;
    if (!branch) {
      fail('skipped', '当前处于游离 HEAD（未在分支上），跳过自动同步');
      failed = true;
      return snapshot();
    }

    const relPathspec = relativePathspec(repoRoot, rootAbs, status.pathspec);
    if (!relPathspec) {
      fail('skipped', `同步路径不在仓库内：${status.pathspec}`);
      failed = true;
      return snapshot();
    }
    status.pathspec = relPathspec;

    const rm = await runGit(repoRoot, ['remote'], LOCAL_TIMEOUT_MS);
    const allRemotes = parseLines(rm.stdout);
    const remotes = filterRemotes(allRemotes);
    status.remotes = remotes;
    if (!remotes.length) {
      const cfg = configuredRemotes();
      fail('skipped', cfg.length ? `配置的远端不存在：${cfg.join('、')}` : '仓库没有配置远端（git remote add origin <url>）');
      failed = true;
      return snapshot();
    }

    // 3) 行尾固定 LF（随仓库同步，避免 CRLF 假 modified / 冲突）
    try {
      const attrDir = path.resolve(repoRoot, relPathspec);
      if (fs.existsSync(attrDir)) {
        const attrFile = path.join(attrDir, '.gitattributes');
        if (!fs.existsSync(attrFile)) fs.writeFileSync(attrFile, '* text eol=lf\n', 'utf-8');
      }
    } catch { /* 写不了不影响同步 */ }

    // 4) 提交本地改动（只限 pathspec）
    const st = await runGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--', relPathspec], LOCAL_TIMEOUT_MS);
    if (!st.ok) throw new Error(`git status 失败：${st.error}`);
    const changedLines = parseLines(st.stdout);
    status.pendingFiles = changedLines.length;
    let committedFiles = 0;
    let commitHint = '';
    if (changedLines.length) {
      const add = await runGit(repoRoot, ['add', '-A', '--', relPathspec], LOCAL_TIMEOUT_MS);
      if (!add.ok) throw new Error(`git add 失败：${add.error}`);
      const diff = await runGit(repoRoot, ['diff', '--cached', '--quiet', '--', relPathspec], LOCAL_TIMEOUT_MS);
      const hasStaged = !diff.ok && diff.code === 1;
      if (hasStaged) {
        const idArgs = await identityArgs(repoRoot);
        const ns = await runGit(repoRoot, ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-status', '-z', '--', relPathspec], LOCAL_TIMEOUT_MS);
        const changes = ns.ok ? parseNameStatusZ(ns.stdout) : [];
        const msg = changes.length
          ? buildCommitMessage(repoRoot, relPathspec, changes)
          : `sync(ai): 更新 ${relPathspec}（${changedLines.length} 个文件）\n\n同步时间：${fmtLocal(new Date())}`;
        const msgFile = writeCommitMessageFile(msg);
        let commit: GitResult;
        try {
          commit = await runGit(
            repoRoot,
            [...idArgs, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-F', msgFile, '--', relPathspec],
            LOCAL_TIMEOUT_MS,
          );
        } finally {
          try { fs.unlinkSync(msgFile); } catch { /* 临时文件清理失败无所谓 */ }
        }
        if (!commit.ok) throw new Error(`git commit 失败：${commit.error}`);
        committedFiles = changedLines.length;
        commitHint = (await shortHead(repoRoot)) || '';
        status.lastCommit = commitHint;
        logger.info('[GitSync] 已提交 %s：%s', commitHint, msg.split('\n')[0]);
      }
      status.pendingFiles = 0;
    }

    // 5) 拉取全部远端（任意一台设备推到任一远端都能拉到）→ 以领先本地的远端为源变基
    const primary = remotes.includes('origin') ? 'origin' : remotes[0];
    const orderedRemotes = [primary, ...remotes.filter((r) => r !== primary)];
    const fetchedRemotes: string[] = [];
    const fetchErrors: string[] = [];
    for (const remote of orderedRemotes) {
      const f = await runGit(repoRoot, ['fetch', '--prune', '--no-tags', remote], NET_TIMEOUT_MS);
      if (f.ok) fetchedRemotes.push(remote);
      else fetchErrors.push(`${remote}：${shortErr(f.error)}`);
    }
    if (!fetchedRemotes.length) throw new Error(`git fetch 失败：${fetchErrors.join('；')}`);

    let pulled = 0;
    for (const remote of fetchedRemotes) {
      const remoteRef = `refs/remotes/${remote}/${branch}`;
      const refCheck = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', remoteRef], LOCAL_TIMEOUT_MS);
      if (!refCheck.ok || !refCheck.stdout.trim()) continue;
      const cnt = await runGit(repoRoot, ['rev-list', '--count', `HEAD..${remoteRef}`], LOCAL_TIMEOUT_MS);
      const behind = cnt.ok ? (parseInt(cnt.stdout.trim(), 10) || 0) : 0;
      if (behind <= 0) continue;
      const rb = await rebaseOnto(repoRoot, remoteRef);
      if (!rb.ok) {
        fail(rb.conflictFiles?.length ? 'conflict' : 'error', rb.error || 'git rebase 失败', { conflictFiles: rb.conflictFiles || [] });
        failed = true;
        return snapshot();
      }
      pulled += rb.pulled;
    }

    // 6) 只推有领先提交的远端；若某个远端在 fetch 后又前进（推送被拒），单独拉取该远端变基后再推一次
    let pushedCommits = 0;
    let pushedUnknown = false;
    const pushedTo: string[] = [];
    const pushErrors: string[] = [];
    for (const remote of orderedRemotes) {
      if (fetchErrors.some((e) => e.startsWith(remote + '：'))) continue; // 该远端本轮不可达，不尝试推送
      let p = await pushRemote(repoRoot, remote, branch);
      if (!p.ok && isNonFastForward(p.output + ' ' + p.error)) {
        const f2 = await runGit(repoRoot, ['fetch', '--prune', '--no-tags', remote], NET_TIMEOUT_MS);
        const remoteRef = `refs/remotes/${remote}/${branch}`;
        const rc2 = f2.ok ? await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', remoteRef], LOCAL_TIMEOUT_MS) : null;
        if (f2.ok && rc2 && rc2.ok && rc2.stdout.trim()) {
          const rb2 = await rebaseOnto(repoRoot, remoteRef);
          if (!rb2.ok) {
            fail(rb2.conflictFiles?.length ? 'conflict' : 'error', rb2.error || 'git rebase 失败', { conflictFiles: rb2.conflictFiles || [] });
            failed = true;
            return snapshot();
          }
          pulled += rb2.pulled;
          p = await pushRemote(repoRoot, remote, branch);
        }
      }
      if (p.ok) {
        if (!p.known || p.ahead > 0) {
          pushedTo.push(remote);
          if (p.known) pushedCommits += Math.max(0, p.ahead);
          else pushedUnknown = true;
        }
      } else {
        pushErrors.push(`${remote}：${shortErr(p.error || p.output)}`);
      }
    }
    if (pushErrors.length) {
      throw new Error(`git push 失败：${pushErrors.join('；')}`);
    }

    // 7) 收尾：状态与摘要文案
    const parts: string[] = [];
    if (committedFiles > 0) parts.push(`提交 ${committedFiles} 个文件${commitHint ? `（${commitHint}）` : ''}`);
    if (pulled > 0) parts.push(`拉取 ${pulled} 个提交`);
    if (pushedCommits > 0) parts.push(`推送 ${pushedCommits} 个提交 → ${pushedTo.join('、')}`);
    else if (pushedUnknown) parts.push(`推送 → ${pushedTo.join('、')}`);
    if (!parts.length) parts.push('已是最新');

    status.state = 'ok';
    status.lastOkAt = Date.now();
    status.lastResult = parts.join('，');
    status.lastError = '';
    status.pendingFiles = 0;
    // 节流日志：无变化时不逐轮刷屏（只每 30 分钟记一次心跳；启动首轮始终记一条，方便确认启动拉取）
    if (parts.length > 1 || parts[0] !== '已是最新' || reason === 'startup' || Date.now() - lastIdleLogAt > 30 * 60_000) {
      if (parts[0] === '已是最新') lastIdleLogAt = Date.now();
      logger.info('[GitSync] 同步完成（%s）：%s', reason, status.lastResult);
    }
    return snapshot();
  } catch (e: any) {
    failed = true;
    fail('error', shortErr(e?.message || e) || '同步失败');
    logger.warn('[GitSync] 同步失败（%s）：%s', reason, status.lastError);
    return snapshot();
  } finally {
    status.running = false;
    if (failed) {
      failStreak += 1;
      const mins = BACKOFF_MIN[Math.min(failStreak - 1, BACKOFF_MIN.length - 1)];
      status.nextAllowedAt = Date.now() + mins * 60_000;
    } else {
      failStreak = 0;
      status.nextAllowedAt = 0;
    }
  }
}

let lastIdleLogAt = 0;
let failStreak = 0;

// ========== 单飞调度 ==========

let running = false;
let inflight: Promise<GitSyncStatus> | null = null;
let pending: { reason: string; manual: boolean } | null = null;

function snapshot(): GitSyncStatus {
  return { ...status, running, remotes: [...status.remotes], conflictFiles: [...status.conflictFiles] };
}

/**
 * 触发一轮同步。manual=true（设置页「立即同步」）无视开关与退避；
 * 否则仅在启用时执行。同步进行中再触发会排队，本轮结束后补跑一次。
 */
export function syncNow(reason = 'manual', manual = true): Promise<GitSyncStatus> {
  status.enabled = isEnabled();
  if (!manual && !status.enabled) return Promise.resolve(snapshot());
  if (running) {
    pending = { reason, manual };
    return inflight || Promise.resolve(snapshot());
  }
  running = true;
  status.running = true;
  inflight = performSync(reason)
    .catch((e: any) => {
      status.running = false;
      running = false;
      fail('error', shortErr(e?.message || e) || '同步失败');
      return snapshot();
    })
    .finally(() => {
      status.running = false;
      running = false;
      inflight = null;
      if (pending) {
        const p = pending;
        pending = null;
        if (p.manual || isEnabled()) {
          setTimeout(() => { void syncNow(p.reason, p.manual); }, 500);
        }
      }
    });
  return inflight;
}

// ========== 状态探测（不执行同步） ==========

let lastInspectAt = 0;
let inspecting: Promise<void> | null = null;

async function inspect(): Promise<void> {
  lastInspectAt = Date.now();
  status.enabled = isEnabled();
  status.pathspec = configuredPathspec();
  status.intervalMin = intervalMin();
  status.autoWatch = !!watchHandle;
  const root = getDefaultNoteRoot();
  if (!root) {
    status.repo = false;
    status.repoRoot = '';
    status.branch = '';
    status.remotes = [];
    status.pendingFiles = 0;
    if (status.state !== 'syncing') status.state = 'no-repo';
    return;
  }
  const rootAbs = path.resolve(root);
  const top = await runGit(rootAbs, ['rev-parse', '--show-toplevel'], 8_000);
  const repoRoot = top.ok ? path.resolve(top.stdout.trim()) : '';
  if (!repoRoot || !samePath(repoRoot, rootAbs)) {
    status.repo = false;
    status.repoRoot = '';
    status.branch = '';
    status.remotes = [];
    status.pendingFiles = 0;
    if (status.state === 'idle' || status.state === 'ok') status.state = 'no-repo';
    return;
  }
  status.repo = true;
  status.repoRoot = repoRoot;
  const br = await runGit(repoRoot, ['symbolic-ref', '-q', '--short', 'HEAD'], 8_000);
  status.branch = br.ok ? br.stdout.trim() : '';
  const rm = await runGit(repoRoot, ['remote'], 8_000);
  status.remotes = filterRemotes(parseLines(rm.stdout));
  const rel = relativePathspec(repoRoot, rootAbs, status.pathspec);
  if (rel) {
    status.pathspec = rel;
    const st = await runGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--', rel], 8_000);
    if (st.ok) status.pendingFiles = parseLines(st.stdout).length;
  }
  if (status.state === 'no-repo') status.state = isEnabled() ? 'idle' : 'disabled';
  if (!isEnabled()) status.state = 'disabled';
  else if (status.state === 'disabled') status.state = 'idle';
}

/** 打开设置页时取状态：顺手探测仓库/远端/待提交文件数（10 秒内缓存） */
export async function getStatusAsync(): Promise<GitSyncStatus> {
  if (!running && !inspecting && Date.now() - lastInspectAt > 10_000) {
    inspecting = inspect().catch(() => {}).finally(() => { inspecting = null; });
  }
  if (inspecting) { try { await inspecting; } catch { /* ignore */ } }
  return snapshot();
}

export function getStatus(): GitSyncStatus {
  return snapshot();
}

export async function setEnabled(enabled: boolean): Promise<GitSyncStatus> {
  appConfig.saveConfig({ notesGitSyncEnabled: Boolean(enabled) });
  status.enabled = Boolean(enabled);
  if (enabled) {
    failStreak = 0;
    status.nextAllowedAt = 0;
    schedule(1_000);
  } else {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    status.state = status.repo ? 'disabled' : 'no-repo';
    status.lastError = '';
  }
  return getStatusAsync();
}

// ========== 监听与定时 ==========

let started = false;
let watchHandle: fs.FSWatcher | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
let tickTimer: NodeJS.Timeout | null = null;
let scheduledReason = 'change';

export function schedule(delayMs = DEBOUNCE_MS, reason = 'change'): void {
  if (!started || !isEnabled()) return;
  scheduledReason = reason;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(fireDebounced, Math.max(0, delayMs));
}

function fireDebounced(): void {
  debounceTimer = null;
  if (!started || !isEnabled()) return;
  const wait = status.nextAllowedAt - Date.now();
  if (wait > 0) {
    debounceTimer = setTimeout(fireDebounced, wait);
    return;
  }
  const reason = scheduledReason;
  scheduledReason = 'change';
  void syncNow(reason, false);
}

function onTick(): void {
  if (!started || running || !isEnabled()) return;
  const now = Date.now();
  if (now < status.nextAllowedAt) return;
  // 成功后按间隔周期轮询（拉取别台设备的新摘要）；失败后按退避时间重试
  if (failStreak === 0 && now - status.lastAttemptAt < intervalMin() * 60_000) return;
  void syncNow('timer', false);
}

function restartWatcher(): void {
  if (watchHandle) {
    try { watchHandle.close(); } catch { /* ignore */ }
    watchHandle = null;
  }
  const root = getDefaultNoteRoot() || appConfig.getNotesDir();
  if (!root) return;
  const dir = path.resolve(root, configuredPathspec());
  if (!fs.existsSync(dir)) return;
  try {
    watchHandle = fs.watch(dir, { recursive: true }, () => {
      // 自身写入 .gitattributes / 暂存稿连续刷新都会被防抖合并成一次
      schedule(DEBOUNCE_MS);
    });
    watchHandle.on('error', (e: any) => {
      logger.warn('[GitSync] 文件监听错误，后续靠定时轮询: %s', e?.message || e);
      try { watchHandle?.close(); } catch { /* ignore */ }
      watchHandle = null;
    });
    status.autoWatch = true;
  } catch (e: any) {
    logger.warn('[GitSync] 无法监听笔记库目录（%s），改用定时轮询: %s', dir, e?.message || e);
    status.autoWatch = false;
  }
}

/** 启动后台同步：探测一次状态 + 监听 qihang-work + 每分钟检查定时/退避 + 启动后 15s 首轮 */
export function start(): void {
  stop();
  started = true;
  status.enabled = isEnabled();
  tickTimer = setInterval(onTick, 60_000);
  try { (tickTimer as any).unref?.(); } catch { /* ignore */ }
  lastInspectAt = 0;
  restartWatcher();
  void getStatusAsync();
  // 启动首轮：不只是推本地，也拉取他机推到远端的新笔记（哪怕本地没有改动）
  schedule(STARTUP_DELAY_MS, 'startup');
}

export function stop(): void {
  started = false;
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  if (watchHandle) {
    try { watchHandle.close(); } catch { /* ignore */ }
    watchHandle = null;
  }
  status.autoWatch = false;
}

/** 更换笔记库目录后重启监听 */
export function restart(): void {
  if (started) start();
}
