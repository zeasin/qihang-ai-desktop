/**
 * 工作台 AI 对话沉淀（chat-digest.ts）回归测试。
 * 覆盖：空闲暂存稿、定稿追加轮次、增量新轮次、人工修改保护、内容过少跳过。
 * 依赖的 database / app-config / ai-generate / note-layout / logger 用内存桩替换，
 * 笔记库用临时目录，不碰真实数据库与 AI。
 * 运行：npm run compile:electron && node scripts/test-chat-digest.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qihang-chat-digest-'));
const sessionMap = new Map();
const msgsMap = new Map();
let summarySeq = 0;

const dbStub = {
  qOne: (sql, ...params) => {
    if (/FROM prj_projects/i.test(sql)) return { name: '项目A', dir: 'D:/projects/demo', type: 'code' };
    return undefined;
  },
  q: () => [],
  chat: {
    getSession: (id) => sessionMap.get(id) || null,
    messages: (id) => (msgsMap.get(id) || []).slice(),
  },
};
const appConfigStub = { getConfig: () => '' };
const aiStub = {
  generateWithPi: async () => {
    summarySeq++;
    return `**主题**：测试主题 ${summarySeq}\n**结论与产出**：完成了测试\n**决策与约定**：无\n**遗留与下一步**：无`;
  },
};
const noteLayoutStub = {
  SESSIONS_DIR: 'qihang-work/会话',
  CHAT_DIGEST_DIR: 'qihang-work/AI对话',
  getDefaultNoteRoot: () => notesDir,
  isManagedAgent: (a) => ['claude', 'dsh', 'opencode'].includes(String(a || '').toLowerCase()),
};
const logger = { info() {}, warn() {}, error() {}, debug() {} };

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const tail = String(request).replace(/\\/g, '/');
  if (tail === './database' || tail.endsWith('/services/database')) return dbStub;
  if (tail === './app-config' || tail.endsWith('/services/app-config')) return appConfigStub;
  if (tail === './ai-generate' || tail.endsWith('/services/ai-generate')) return aiStub;
  if (tail === '../radar/note-layout' || tail.endsWith('/radar/note-layout')) return noteLayoutStub;
  if (tail === './logger' || tail.endsWith('/services/logger')) return { __esModule: true, default: logger };
  return origLoad.apply(this, arguments);
};

const chatDigest = require('../dist-electron/electron/services/chat-digest.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '\n      ' + extra : '')); }
}
const dir = path.join(notesDir, 'qihang-work', '会话');
const legacyDir = path.join(notesDir, 'qihang-work', 'AI对话');
const readNote = () => {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  if (!files.length) return { file: '', raw: '' };
  const file = path.join(dir, files[0]);
  return { file, raw: fs.readFileSync(file, 'utf-8') };
};

(async () => {
  const sid = 'chat_1797841692587';
  sessionMap.set(sid, { session_id: sid, source: 'ui', title: '排查登录问题', project_id: 1 });
  msgsMap.set(sid, [
    { id: 1, role: 'user', content: '帮我排查登录接口为什么返回 500 错误，日志里有什么线索', created_at: '2026-12-28 10:00:00' },
    { id: 2, role: 'assistant', content: '排查结果：登录接口在 token 为空时抛了空引用异常，已给出修复建议并补充了校验。', created_at: '2026-12-28 10:01:00' },
  ]);

  // 1. 暂存稿：只刷顶部摘要卡，不产生轮次、不推进定稿游标
  const d1 = await chatDigest.digestChatSession(sid, 'draft');
  check('暂存稿返回成功并落盘到统一目录 会话/', d1.ok && /^qihang-work\/会话\/\d{4}-\d{2}-\d{2}-MengTide-.*\.md$/.test(d1.rel || ''), JSON.stringify(d1));
  let note = readNote();
  check('暂存稿写入摘要卡与 frontmatter', /## 摘要/.test(note.raw) && /\*\*主题\*\*/.test(note.raw) && /digested_up_to: 0/.test(note.raw) && /digest_mark: 2/.test(note.raw) && /project_dir: "D:\/projects\/demo"/.test(note.raw), note.raw.slice(0, 400));
  check('暂存稿不生成轮次时间线', !/## 轮次时间线/.test(note.raw));

  // 2. 定稿：追加第 1 轮并推进游标
  const f1 = await chatDigest.digestChatSession(sid, 'finalize');
  check('定稿成功', f1.ok && f1.updated === true, JSON.stringify(f1));
  note = readNote();
  check('定稿生成第 1 轮与游标', /## 轮次时间线/.test(note.raw) && /### 第 1 轮/.test(note.raw) && /digested_up_to: 2/.test(note.raw), note.raw.slice(0, 600));

  // 3. 无新消息：不会重复调用 AI
  const beforeSeq = summarySeq;
  const f2 = await chatDigest.digestChatSession(sid, 'finalize');
  check('无新消息跳过定稿', f2.ok && /已是最新/.test(f2.skipped || '') && summarySeq === beforeSeq, JSON.stringify(f2));

  // 4. 新增一轮：先暂存稿（滚动更新顶部），再定稿追加第 2 轮
  msgsMap.get(sid).push(
    { id: 3, role: 'user', content: '把修复方案同步到工作项，并补充单元测试覆盖 token 为空的情况', created_at: '2026-12-28 11:00:00' },
    { id: 4, role: 'assistant', content: '已更新工作项并补充 3 个单元测试，覆盖 token 为空、过期、格式错误三种场景。', created_at: '2026-12-28 11:02:00' },
  );
  const d2 = await chatDigest.digestChatSession(sid, 'draft');
  note = readNote();
  check('滚动暂存稿只推进 digest_mark', d2.ok && /digest_mark: 4/.test(note.raw) && /digested_up_to: 2/.test(note.raw), note.raw.slice(0, 300));
  const f3 = await chatDigest.digestChatSession(sid, 'finalize');
  note = readNote();
  check('定稿追加第 2 轮', f3.ok && /### 第 2 轮/.test(note.raw) && /### 第 1 轮/.test(note.raw) && /digested_up_to: 4/.test(note.raw), note.raw.slice(0, 800));

  // 4.1 供简报 / 项目记忆读取的列表接口
  const notes = chatDigest.listChatDigestNotes();
  check('listChatDigestNotes 解析项目目录与两轮摘要', notes.length === 1 && notes[0].projectDir === 'D:/projects/demo' && notes[0].rounds.length === 2 && /测试主题/.test(notes[0].rounds[1].summary), JSON.stringify(notes).slice(0, 300));

  // 5. 人工修改保护：手改正文后暂存稿跳过，定稿只追加轮次、保留人工内容
  const manualTip = '\n\n## 我的备注\n\n人工补充：这里需要关注登录审计日志。\n';
  fs.writeFileSync(note.file, note.raw.replace(/\s*$/, '') + manualTip, 'utf-8');
  msgsMap.get(sid).push(
    { id: 5, role: 'user', content: '顺便确认一下审计日志的保留周期配置在哪个文件里，需要修改默认配置', created_at: '2026-12-28 12:00:00' },
    { id: 6, role: 'assistant', content: '审计日志保留周期在 config/audit.json 的 retentionDays 字段，默认 30 天，已列出可修改位置。', created_at: '2026-12-28 12:01:00' },
  );
  const d3 = await chatDigest.digestChatSession(sid, 'draft');
  check('人工修改后暂存稿跳过', d3.ok && /人工修改保护/.test(d3.skipped || ''), JSON.stringify(d3));
  const f4 = await chatDigest.digestChatSession(sid, 'finalize');
  note = readNote();
  check('人工修改后定稿只追加第 3 轮并保留人工内容', f4.ok && /### 第 3 轮/.test(note.raw) && /人工补充/.test(note.raw) && /human_edited: true/.test(note.raw), note.raw.slice(-800));

  // 6. 内容过少：不调 AI
  const sid2 = 'chat_short';
  sessionMap.set(sid2, { session_id: sid2, source: 'ui', title: '寒暄', project_id: null });
  msgsMap.set(sid2, [
    { id: 1, role: 'user', content: '你好', created_at: '2026-12-28 10:00:00' },
    { id: 2, role: 'assistant', content: '你好！', created_at: '2026-12-28 10:00:05' },
  ]);
  const s1 = await chatDigest.digestChatSession(sid2, 'manual');
  check('内容过少不调用 AI', s1.ok === false && /内容太少/.test(s1.error || ''), JSON.stringify(s1));

  // 7. 派发给 Claude Code / DSH 的任务对话不沉淀（不算 MengTide 自有对话）
  const sid3 = 'chat_managed';
  sessionMap.set(sid3, { session_id: sid3, source: 'ui', title: '派发任务', project_id: 1, active_agent: 'claude' });
  msgsMap.set(sid3, [
    { id: 1, role: 'user', content: '帮我修复登录接口的空引用问题并补充校验逻辑', created_at: '2026-12-28 10:00:00' },
    { id: 2, role: 'assistant', content: '已修复 login.ts 并在 token 为空时提前返回 401，补充了单元测试。', created_at: '2026-12-28 10:01:00' },
  ]);
  const beforeManagedSeq = summarySeq;
  const m1 = await chatDigest.digestChatSession(sid3, 'draft');
  check('派发任务对话不沉淀', m1.ok === false && /不在 MengTide/.test(m1.error || '') && summarySeq === beforeManagedSeq, JSON.stringify(m1));

  // 8. 重新生成（regen）：全文重摘顶部摘要卡，保留轮次时间线
  const sid4 = 'chat_regen';
  sessionMap.set(sid4, { session_id: sid4, source: 'ui', title: '重摘测试', project_id: 1, active_agent: 'pi' });
  msgsMap.set(sid4, [
    { id: 1, role: 'user', content: '把订单导出改成异步任务并加进度提示，避免超时', created_at: '2026-12-28 10:00:00' },
    { id: 2, role: 'assistant', content: '已改为异步导出队列，导出页面增加进度条与完成通知。', created_at: '2026-12-28 10:01:00' },
  ]);
  await chatDigest.digestChatSession(sid4, 'draft');
  await chatDigest.digestChatSession(sid4, 'finalize');
  const beforeRegenSeq = summarySeq;
  const r1 = await chatDigest.digestChatSession(sid4, 'regen');
  const regenNote = chatDigest.readChatDigestNote(sid4);
  check('regen 重新生成摘要并保留轮次', r1.ok && summarySeq === beforeRegenSeq + 1 && !!regenNote && /第 1 轮/.test(regenNote.body) && /agent: "pi"/.test(fs.readFileSync(regenNote.abs, 'utf-8')), JSON.stringify(r1));

  // 9. 旧目录兼容：AI对话/ 存量笔记可读，写入时自动迁到统一目录 会话/
  const crypto = require('crypto');
  const legacySid = 'chat_legacy_migrate';
  const legacyTag = crypto.createHash('sha1').update(legacySid, 'utf-8').digest('hex').slice(0, 8);
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacyFile = path.join(legacyDir, `2026-12-27-旧对话-${legacyTag}.md`);
  fs.writeFileSync(legacyFile, [
    '---', 'type: chat-session', `id: "${legacySid}"`, 'title: "旧对话"', 'project: ""', 'project_dir: ""', 'agent: "pi"',
    'created: "2026-12-27 10:00"', 'updated: "2026-12-27 10:00"', 'chat_time: "2026-12-27 10:00"',
    'digested_up_to: 0', 'digest_mark: 0', 'hash: ""', 'human_edited: false', '---', '',
    `> 来源：工作台 AI 对话 · 会话 ${legacyTag}`, '', '## 摘要', '', '**主题**：旧摘要', '',
  ].join('\n'), 'utf-8');
  const beforeLegacy = chatDigest.readChatDigestNote(legacySid);
  const legacyListed = chatDigest.listChatDigestNotes().some((n) => n.sessionId === legacySid);
  check('旧目录 AI对话/ 存量笔记兼容可读', !!beforeLegacy && /^qihang-work\/AI对话\//.test(beforeLegacy.rel) && legacyListed, JSON.stringify(beforeLegacy && beforeLegacy.rel));
  sessionMap.set(legacySid, { session_id: legacySid, source: 'ui', title: '旧对话', project_id: null, active_agent: 'pi' });
  msgsMap.set(legacySid, [
    { id: 1, role: 'user', content: '确认一下旧目录里的对话摘要迁移到统一目录后还能继续滚动更新吗', created_at: '2026-12-27 10:00:00' },
    { id: 2, role: 'assistant', content: '可以：读取兼容旧目录，写入时先把旧文件迁到 会话/ 再更新。', created_at: '2026-12-27 10:01:00' },
  ]);
  const mig = await chatDigest.digestChatSession(legacySid, 'draft');
  const migrated = chatDigest.readChatDigestNote(legacySid);
  const migRaw = fs.existsSync(path.join(dir, path.basename(legacyFile))) ? fs.readFileSync(path.join(dir, path.basename(legacyFile)), 'utf-8') : '';
  check('写入时旧文件迁移到 会话/ 并更新', mig.ok && !fs.existsSync(legacyFile) && !!migrated && /^qihang-work\/会话\//.test(migrated.rel) && /digest_mark: 2/.test(migRaw) && /\*\*主题\*\*：测试主题/.test(migRaw), JSON.stringify(mig));

  console.log(`\n通过 ${pass}，失败 ${fail}`);
  try { fs.rmSync(notesDir, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
