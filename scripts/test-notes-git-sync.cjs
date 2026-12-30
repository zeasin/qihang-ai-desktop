/**
 * 笔记库 Git 自动同步回归测试（notes-git-sync.ts）。
 * 用临时 git 仓库（真实 git 命令）验证：
 *   1) 只提交 qihang-work/ 改动（不碰用户其他文件），自动建 .gitattributes，推送远端；
 *   2) 拉取别台设备推送的新摘要；
 *   3) 冲突时放弃本轮 rebase、保留本地提交且不残留 rebase 状态；
 *   4) 关闭开关后不自动同步；
 *   5) 状态探测（仓库 / 远端 / 分支）。
 *
 * 运行：npm run compile:electron && node scripts/test-notes-git-sync.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const Module = require('module');

const state = { notesDir: '', config: {} };
const appConfigStub = {
  getNotesDir: () => state.notesDir,
  getConfig: (k) => (state.config[k] === undefined || state.config[k] === null ? '' : String(state.config[k])),
  saveConfig: (patch) => { Object.assign(state.config, patch); },
};
const loggerStub = { info() {}, warn() {}, error() {}, debug() {} };
const noteLayoutStub = { getDefaultNoteRoot: () => state.notesDir || null };

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === './app-config') return appConfigStub;
  if (request === './logger') return loggerStub;
  if (request.endsWith('note-layout')) return noteLayoutStub;
  return origLoad.apply(this, arguments);
};

const gitSync = require(path.join(__dirname, '..', 'dist-electron', 'electron', 'services', 'notes-git-sync.js'));

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
}
let failed = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  ok  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-sync-test-'));
  try {
    const remote = path.join(root, 'remote.git');
    const remote2 = path.join(root, 'remote2.git');
    const seed = path.join(root, 'seed');
    const notes = path.join(root, 'notes');
    const dev2 = path.join(root, 'dev2');
    fs.mkdirSync(remote);
    fs.mkdirSync(remote2);
    git(remote, ['init', '--bare', '-b', 'master']);
    git(remote2, ['init', '--bare', '-b', 'master']);
    fs.mkdirSync(seed);
    git(seed, ['init', '-b', 'master']);
    git(seed, ['config', 'user.name', 'Test']);
    git(seed, ['config', 'user.email', 'test@local']);
    write(path.join(seed, 'README.md'), '# notes\n');
    write(path.join(seed, 'qihang-work', '会话', '2026-12-01-旧会话-old00001.md'), '旧内容\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-m', 'init']);
    git(seed, ['remote', 'add', 'origin', remote]);
    git(seed, ['remote', 'add', 'github', remote2]);
    git(seed, ['push', '-u', 'origin', 'master']);
    git(seed, ['push', 'github', 'master']);

    git(root, ['-c', 'core.autocrlf=false', 'clone', remote, notes]);
    git(root, ['-c', 'core.autocrlf=false', 'clone', remote, dev2]);
    for (const d of [notes, dev2]) {
      git(d, ['config', 'user.name', 'Test']);
      git(d, ['config', 'user.email', 'test@local']);
      git(d, ['remote', 'add', 'github', remote2]);
    }
    // 防止测试环境全局 autocrlf 干扰
    for (const d of [notes, dev2]) git(d, ['config', 'core.autocrlf', 'false']);

    state.notesDir = notes;
    state.config = {};

    // 1) 只提交 qihang-work/，不碰用户其他文件
    write(
      path.join(notes, 'qihang-work', '会话', '2026-12-30-新摘要-s1.md'),
      '---\ntitle: 新摘要\n---\n\n摘要一\n',
    );
    write(path.join(notes, '05-个人', '日记.md'), '用户自己的日记\n');
    let st = await gitSync.syncNow('test', true);
    check('首次同步成功', st.state === 'ok', JSON.stringify({ state: st.state, error: st.lastError }));
    check('结果含提交文件数', /提交 2 个文件/.test(st.lastResult), st.lastResult);
    const subject = git(notes, ['show', '-s', '--format=%s', 'HEAD']);
    const body = git(notes, ['show', '-s', '--format=%b', 'HEAD']);
    check('提交标题只说明做了什么（一句话，不带文件数）', subject === 'sync(ai): 新增会话摘要「新摘要」', subject);
    check('提交标题不超过 50 字', [...subject].length <= 50, String([...subject].length));
    check('提交正文不逐条列文件路径', !body.includes('qihang-work/') && !body.includes('2026-12-30-新摘要-s1.md') && body.includes('同步时间：'), body);
    const remoteFiles = git(remote, ['ls-tree', '-r', '--name-only', 'master']).split(/\r?\n/);
    check('远端有 AI 摘要文件', remoteFiles.includes('qihang-work/会话/2026-12-30-新摘要-s1.md'));
    check('远端自动带 .gitattributes', remoteFiles.includes('qihang-work/.gitattributes'));
    check('远端没有用户其他文件', !remoteFiles.includes('05-个人/日记.md'));
    const localStatus = git(notes, ['status', '--porcelain']);
    check('用户文件仍留在本地未提交', localStatus.includes('05-个人/'), localStatus);
    check('提交只含 qihang-work 路径', git(notes, ['show', '--name-only', '--format=', 'HEAD']).split(/\r?\n/).every((f) => f === '' || f.startsWith('qihang-work/')));
    check('两个远端都收到提交', git(remote2, ['rev-parse', 'master']) === git(notes, ['rev-parse', 'HEAD']));

    // 2) 无改动同步 → 已是最新（且不重复提交）
    st = await gitSync.syncNow('test', true);
    check('无改动时结果正常', st.state === 'ok' && st.lastResult === '已是最新', st.lastResult);

    // 3) 拉取别台设备只推到第二远端（github）的新摘要：拉取全部远端，不只拉 origin
    git(dev2, ['pull', '--rebase']);
    write(path.join(dev2, 'qihang-work', '会话', '2026-12-30-他机摘要-s2.md'), '---\ntitle: 他机摘要\n---\n\n来自设备二\n');
    git(dev2, ['add', '-A', '--', 'qihang-work']);
    git(dev2, ['commit', '-m', 'dev2 summary']);
    git(dev2, ['push', 'github', 'master']);
    st = await gitSync.syncNow('test', true);
    check('拉取他机摘要（github 远端）成功', st.state === 'ok' && /拉取 1 个提交/.test(st.lastResult), JSON.stringify({ state: st.state, result: st.lastResult, err: st.lastError }));
    check('他机摘要已出现在本地', fs.existsSync(path.join(notes, 'qihang-work', '会话', '2026-12-30-他机摘要-s2.md')));
    check('拉到后同步推到 origin', git(remote, ['rev-parse', 'master']) === git(notes, ['rev-parse', 'HEAD']));

    // 3b) 修改已有摘要 → 提交标题写「更新…」
    write(path.join(notes, 'qihang-work', '会话', '2026-12-30-新摘要-s1.md'), '---\ntitle: 新摘要\n---\n\n摘要一（更新）\n');
    st = await gitSync.syncNow('test', true);
    const subject2 = git(notes, ['show', '-s', '--format=%s', 'HEAD']);
    check('更新摘要的提交标题具体', st.state === 'ok' && subject2 === 'sync(ai): 更新会话摘要「新摘要」', JSON.stringify({ state: st.state, subject2, err: st.lastError }));

    // 4) 冲突：两台设备同时改同一文件
    git(dev2, ['pull', '--rebase', 'github', 'master']);
    const sameFile = path.join(dev2, 'qihang-work', '会话', '2026-12-30-新摘要-s1.md');
    write(sameFile, '---\ntitle: 新摘要\n---\n\n设备二改写\n');
    git(dev2, ['add', '-A', '--', 'qihang-work']);
    git(dev2, ['commit', '-m', 'dev2 conflict']);
    git(dev2, ['push']);
    write(path.join(notes, 'qihang-work', '会话', '2026-12-30-新摘要-s1.md'), '---\ntitle: 新摘要\n---\n\n本机改写\n');
    st = await gitSync.syncNow('test', true);
    check('冲突状态为 conflict', st.state === 'conflict', JSON.stringify({ state: st.state, err: st.lastError }));
    check('返回冲突文件列表', st.conflictFiles.some((f) => f.includes('2026-12-30-新摘要-s1.md')), JSON.stringify(st.conflictFiles));
    check('本地提交被保留', git(notes, ['log', '-1', '--format=%s']).startsWith('sync(ai): 更新会话摘要'));
    const notesStatus = git(notes, ['status', '--porcelain']);
    check('没有残留 rebase 状态', !notesStatus.includes('rebase') && !fs.existsSync(path.join(notes, '.git', 'rebase-merge')) && !fs.existsSync(path.join(notes, '.git', 'rebase-apply')), notesStatus);
    check('本地内容未被覆盖', fs.readFileSync(path.join(notes, 'qihang-work', '会话', '2026-12-30-新摘要-s1.md'), 'utf-8').includes('本机改写'));

    // 5) 关闭开关后不自动同步（manual=false 直接返回）
    state.config = { notesGitSyncEnabled: 'false' };
    write(path.join(notes, 'qihang-work', '会话', '2026-12-30-关闭后-s3.md'), '关闭期间\n');
    const beforeHead = git(notes, ['rev-parse', 'HEAD']);
    st = await gitSync.syncNow('test', false);
    check('关闭后不自动同步', git(notes, ['rev-parse', 'HEAD']) === beforeHead && st.enabled === false, JSON.stringify({ state: st.state, enabled: st.enabled }));
    state.config = {};

    // 6) 状态探测
    st = await gitSync.getStatusAsync();
    check('状态探测到 git 仓库', st.repo === true && st.repoRoot.toLowerCase() === path.resolve(notes).toLowerCase(), st.repoRoot);
    check('状态探测到远端与分支', st.remotes.includes('origin') && st.branch === 'master', JSON.stringify({ remotes: st.remotes, branch: st.branch }));
    check('状态探测到待提交文件', st.pendingFiles >= 1, String(st.pendingFiles));

    // 7) 非 git 目录
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    state.notesDir = plain;
    st = await gitSync.syncNow('test', true);
    check('非 git 目录标记 no-repo', st.state === 'no-repo' && st.repo === false, JSON.stringify({ state: st.state, err: st.lastError }));
  } catch (e) {
    failed++;
    console.error('ERROR', e);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
