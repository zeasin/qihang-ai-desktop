/**
 * 笔记库布局注册表（唯一事实源）+ 初始化契约。
 *
 * 所有 AI 生成内容统一放在默认笔记库的 qihang-work/ 目录下（跨设备同步单元的边界）：
 *   qihang-work/
 *     README.md    目录说明与使用约定（初始化写入，已有不覆盖）
 *     AGENTS.md    给外部 AI 工具读的规则文件（库里有什么、怎么查，初始化写入）
 *     会话/        会话摘要正本：外部工具会话定稿摘要 + 工作台 AI 对话摘要卡（均含轮次时间线，锚：会话短 id）
 *     （AI对话/ 为旧版自有对话摘要目录，仅作迁移源与兼容读，新内容统一写入 会话/）
 *     项目/        项目档案（锚：项目名）
 *     简报/        昨日简报（锚：日期 + 设备名，多设备各自生成不冲突）
 *     周报/        本周开发动态（锚：周一日期）
 *     工单/        工单/待办正本（内容数据源，锚：工单号；流转节点/处理记录在本机 SQLite）
 *     项目记忆/    各 AI 工具沉淀的项目长期记忆（锚：项目名）
 *     过程记忆/    随手记与会话交接摘要（锚：项目名，按时间追加）
 *     用户记忆.md  用户级全局记忆（分节存储）
 *
 * 规则：
 *   - 唯一性锚点在内容（frontmatter id / 确定性文件名），不在路径——用户挪动文件也能被找回；
 *     路径只是「默认摆放位置」。
 *   - ensureNoteLayout() 幂等：建目录树、写初始文件（已有不覆盖，同 ensureRecurringFile 模式）、
 *     把旧位置（AI活动/、日报/AI活动/）的存量文件一次性迁到新位置（同名不覆盖，搬完清空旧目录）。
 *   - 人工内容（日报工作日志、普通笔记）不进 qihang-work/，此目录是「AI 生成内容」的边界。
 *   - 所有落盘/读取方一律从本模块取路径，禁止再散落硬编码。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as db from '../services/database';
import * as appConfig from '../services/app-config';
import logger from '../services/logger';

/** 工作台自有 AI 对话（MengTide）在会话体系里的 tool 标识：摘要列表 / 速查 / 引用统一用它 */
export const MENG_TIDE_TOOL = 'qihang';

/** 在软件里派发运行的智能体会话（Claude Code / DSH / OpenCode）：对话会同步进 prj_sessions 用于回看，
 *  但它们属于各自工具（智能体雷达单独采集），不算 MengTide 自有对话——摘要列表 / 速查 / 简报 / 引用都排除 */
const MANAGED_AGENTS = new Set(['claude', 'dsh', 'opencode']);
export function isManagedAgent(agent: unknown): boolean {
  return MANAGED_AGENTS.has(String(agent || '').trim().toLowerCase());
}

export const WORK_ROOT = 'qihang-work';
export const SESSIONS_DIR = 'qihang-work/会话';
/** 旧版 MengTide 自有对话摘要目录（已并入 会话/；仅作存量迁移源与兼容读，新内容不再写入这里） */
export const CHAT_DIGEST_DIR = 'qihang-work/AI对话';
export const PROJECTS_DIR = 'qihang-work/项目';
export const BRIEFS_DIR = 'qihang-work/简报';
export const WEEKLIES_DIR = 'qihang-work/周报';
export const TICKETS_DIR = 'qihang-work/工单';
export const WORK_ITEMS_DIR = 'qihang-work/工作项';
export const WORKSPACES_DIR = 'qihang-work/工作区';
export const MEMORY_DIR = 'qihang-work/项目记忆';
export const PROCESS_DIR = 'qihang-work/过程记忆';
export const USER_MEMORY_FILE = 'qihang-work/用户记忆.md';
export const README_FILE = 'qihang-work/README.md';
export const AGENTS_FILE = 'qihang-work/AGENTS.md';

/** 旧位置 → 新位置（迁移映射，ensureNoteLayout 内一次性执行） */
const LEGACY_DIRS: Array<{ src: string; dst: string }> = [
  { src: 'AI活动/会话', dst: SESSIONS_DIR },
  { src: 'AI活动/项目', dst: PROJECTS_DIR },
  { src: 'AI活动/周报', dst: WEEKLIES_DIR },
  { src: '日报/AI活动', dst: BRIEFS_DIR },
  // 2026-12-30 自有对话摘要与外部会话摘要统一保存位置：AI对话/ 并入 会话/
  { src: CHAT_DIGEST_DIR, dst: SESSIONS_DIR },
];

/** 默认笔记库根目录（绝对路径；无笔记库返回 null）
 *  2026-12-18 单笔记库：唯一根目录是 config.notesDir；旧版多库数据仅在配置为空时回退兼容读取。 */
export function getDefaultNoteRoot(): string | null {
  let dir = '';
  try { dir = appConfig.getNotesDir(); } catch { /* 配置不可用 */ }
  if (!dir) {
    try {
      const proj: any = db.project.getDefault() || (db.project.list('note') as any[])[0] || null;
      dir = (proj && proj.dir) ? String(proj.dir) : '';
    } catch { /* 无笔记库 */ }
  }
  if (!dir || !fs.existsSync(dir)) return null;
  return path.resolve(dir);
}

/**
 * 单笔记库的「库」信息（兼容旧接口形状：id/name/dir/isDefault）。
 * 2026-12-20 起笔记库彻底脱离 prj_projects：身份（id / 名称 / ignore 规则）落在 config.json
 * （notesLibraryId / notesLibraryName / notesLibraryIgnoreDirs / notesLibraryIgnoreFiles），
 * 旧版安装里仍存在的 note 项目行只作为迁移前的兜底读取；都没有时 id 为 0、名称取目录名。
 * id 仅作历史索引行 / 会话行的 project_id 关联用（单库恒定不变）。
 */
export function getNoteLibrary(): { id: number; name: string; dir: string; isDefault: boolean; type: string; ignore_dirs: string; ignore_files: string } | null {
  const root = getDefaultNoteRoot();
  if (!root) return null;
  let legacy: any = null;
  try {
    legacy = (db.project.list('note') as any[]).find((p) => p && p.dir && path.resolve(String(p.dir)) === root) || null;
  } catch { /* 忽略 */ }
  const cfgId = Math.trunc(Number(appConfig.getConfig('notesLibraryId')) || 0);
  const cfgName = appConfig.getConfig('notesLibraryName');
  return {
    id: cfgId > 0 ? cfgId : (legacy ? Number(legacy.id) || 0 : 0),
    name: cfgName || (legacy?.name ? String(legacy.name) : (path.basename(root) || '笔记库')),
    dir: root,
    isDefault: true,
    type: 'note',
    ignore_dirs: appConfig.getConfig('notesLibraryIgnoreDirs') || legacy?.ignore_dirs || '',
    ignore_files: appConfig.getConfig('notesLibraryIgnoreFiles') || legacy?.ignore_files || '',
  };
}

/**
 * 笔记库脱离 prj_projects（2026-12-20，幂等）：
 *   - 旧版把「笔记库」当成 prj_projects 里 type='note' 的一行；单笔记库改造后它的正身是 config.notesDir，
 *     这里把那一行的身份（id / 名称 / ignore 规则）落到 config，再把全部 note 行从 prj_projects 删除；
 *     历史会话 / 任务的 project_id 仍指向这个 id，所以 id 要写进 notesLibraryId 保留下来。
 *   - kb_note_docs 的 project_id 统一指向当前库 id（单笔记库只有一份文档索引）。
 * 没有旧 note 行时什么都不删，返回 removed=0。
 */
export function migrateNoteLibraryFromProjects(): { removed: number; id: number; name: string } {
  let rows: any[] = [];
  try {
    rows = db.q("SELECT * FROM prj_projects WHERE IFNULL(type, 'note') <> 'code' ORDER BY is_default DESC, id ASC") as any[];
  } catch { rows = []; }
  if (!rows.length) {
    const lib = getNoteLibrary();
    return { removed: 0, id: Number(lib?.id) || 0, name: lib?.name || '' };
  }
  const notesDir = appConfig.getNotesDir();
  const byDir = notesDir ? rows.find((r) => r.dir && path.resolve(String(r.dir)) === path.resolve(notesDir)) : null;
  const pick = byDir || rows.find((r) => r.is_default) || rows[0];
  const patch: Record<string, unknown> = {};
  if (!appConfig.getConfig('notesLibraryId') && pick && pick.id) patch.notesLibraryId = String(pick.id);
  if (!appConfig.getConfig('notesLibraryName')) {
    const nm = String(pick?.name || '').trim() || (notesDir ? path.basename(notesDir) : '');
    if (nm) patch.notesLibraryName = nm;
  }
  if (!appConfig.getConfig('notesLibraryIgnoreDirs') && pick?.ignore_dirs) patch.notesLibraryIgnoreDirs = String(pick.ignore_dirs);
  if (!appConfig.getConfig('notesLibraryIgnoreFiles') && pick?.ignore_files) patch.notesLibraryIgnoreFiles = String(pick.ignore_files);
  if (!notesDir && pick?.dir) patch.notesDir = String(pick.dir);
  if (Object.keys(patch).length) appConfig.saveConfig(patch);
  const libId = Math.trunc(Number(appConfig.getConfig('notesLibraryId')) || 0);
  if (libId > 0) {
    try { db.run('UPDATE kb_note_docs SET project_id = ? WHERE project_id <> ?', libId, libId); } catch { /* 索引表可能尚未建 */ }
  }
  try {
    db.run("DELETE FROM prj_projects WHERE IFNULL(type, 'note') <> 'code'");
    logger.info('[NoteLayout] 笔记库已脱离 prj_projects：移除 %d 行旧项目，库 id=%s name=%s', rows.length, libId, appConfig.getConfig('notesLibraryName'));
  } catch (e: any) {
    logger.warn('[NoteLayout] 清理旧笔记库项目行失败: %s', e?.message || e);
  }
  return { removed: rows.length, id: libId, name: appConfig.getConfig('notesLibraryName') };
}

/** 布局相对路径 → 笔记库内绝对路径（带越界保护；无笔记库返回 null） */
export function resolveNoteDir(rel: string): string | null {
  const root = getDefaultNoteRoot();
  if (!root) return null;
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(root)) return null;
  return abs;
}

const README_TEMPLATE = `# qihang-work · MengTide 梦涛工作区

本目录由「MengTide 梦涛」创建和管理，存放全部 AI 生成内容：

| 子目录 | 内容 | 唯一锚点 |
| --- | --- | --- |
| 会话/ | 全部会话摘要：外部 AI 工具的会话定稿摘要 + 工作台 AI 对话摘要卡 + 轮次时间线（原始对话留在各自设备，不写入本目录） | 会话短 id（文件名末段） |
| 项目/ | 项目档案（多轮定稿蒸馏） | 项目名 |
| 简报/ | 昨日 AI 活动简报 | 日期 + 设备名 |
| 周报/ | 本周开发动态 | 周一日期 |
| 工单/ | 工单/待办正本（内容数据源，App 读取并索引；可手工编辑字段/状态/正文） | 工单号（frontmatter 与文件名前缀） |
| 工作项/ | 工作项正本（内容数据源，App 读取并索引；可手工编辑字段/状态/目标/关联） | 工作项号（frontmatter 与文件名前缀） |
| 工作区/ | 工作区登记（名称/别名/跨设备目录/说明，App 读写；多设备按 key 合并同步） | frontmatter key |
| 待办状态.md | 待办「忽略 / 稍后」与循环待办本轮完成状态（App 读写） | 文件内 JSON 块 |
| 项目记忆/ | 各 AI 工具与工作台沉淀的项目长期记忆（MCP memory_* 工具读写） | 项目名 |
| 过程记忆/ | 随手记与会话交接摘要（按时间追加，一条一节） | 项目名 |
| 用户记忆.md | 用户级全局记忆（跨项目跨工具共享） | 分节名称 |

使用约定：

- 本目录下的文件可自由阅读、检索、手工修改正文——人工修改会被保留（人工改过的会话摘要不再自动更新；在 App 里显式「重新生成摘要」才会整体刷新）。
- 请勿重命名/移动本目录或调整内部结构：App 按文件内容锚定位文件，结构变动会导致索引失效。
- 跨设备场景：本目录适合整体放进 git 仓库或同步盘，作为跨设备同步的正本。
`;

const AGENTS_TEMPLATE = `# qihang-work 使用规则（供 AI 工具阅读）

本目录是「MengTide 梦涛」管理的知识库，AI 助手（Claude Code / Trae / Codex 等）可按以下方式利用其中的沉淀：

## 目录结构

- \`会话/\`：全部会话摘要（外部 AI 工具会话 + 工作台 AI 对话）。
  外部工具会话文件名格式 \`YYYY-MM-DD-<工具>-<标题>-<会话短id>.md\`，正文首段是顶层摘要卡（按主题归并整场会话的「做了什么 / 关键决策 / 涉及文件 / 结果与遗留」，每个主题标注涉及的段号 [R#]）；
  「## 轮次时间线」小节按时间顺序每段一节 \`### R{n} · {时间} · 分段\`：先列该段的用户原始问题（每行一条 \`> 问：…\`），再是该段摘要卡——同一问题的多轮追问合为一段，想看"当初问了什么、做到哪"按段读。
  frontmatter 三个时间字段：\`chatTime\` = AI 对话时间（原始 AI 会话的时间，列表按它排序），\`created\` = 摘要创建时间，\`updated\` = 摘要最近更新时间。
  工作台 AI 对话摘要文件名格式 \`YYYY-MM-DD-MengTide-<标题>-<会话短锚>.md\`（frontmatter \`type: chat-session\`），正文是「主题 / 结论与产出 / 决策与约定 / 遗留与下一步」摘要卡 + \`## 轮次时间线\`；原始对话全文留在对应设备的本地数据库，不写入本目录。
- \`项目/\`：项目档案，按项目名命名。正文含「项目现状 / 已完成 / 关键决策 / 当前状态与遗留」。
- \`简报/\`：每日 AI 活动简报（按 日期-设备名 命名，本机生成）。
- \`周报/\`：每周开发动态汇总。
- \`工单/\`：工单/待办的内容正本，文件名格式 \`<工单号>-<标题>.md\`，frontmatter 是结构化字段（标题/状态/类型/处理人/承诺时间/created/modified 等），正文是「## 内容 / ## 备注」。可直接读写这里新建或修改工单（状态变更会记入流转节点）；流转节点/处理记录只在本机 SQLite。
- \`工作项/\`：工作项（一件事的卷宗）的唯一正本，文件名格式 \`<编号>-<标题>.md\`，frontmatter 是结构化字段（编号/标题/状态/项目/工作区/负责人/时间要求/created/modified），正文是「## 目标 / ## 下一步 / ## 关联 / ## 开发」，图片在 \`工作项/_附件/\`。工作台直接读写这些 md，可直接读写这里新建或更新工作项。
- \`工作区/\`：工作区登记，文件名 \`<工作区名>.md\`，frontmatter 是名称/别名/跨设备目录列表/说明，多设备随笔记库同步。
- \`项目记忆/\`：项目长期记忆，按项目名命名（\`<项目名>.md\`，一条记忆一节）。各 AI 工具经记忆 MCP（qihang-kb 的 memory_overview / memory_read / memory_search / memory_write）读写；新会话开始时建议先 memory_overview 了解项目沉淀。
- \`过程记忆/\`：随手记（memory_note）与会话交接摘要（memory_handoff），按项目名一个文件，按时间追加（\`## 名称（时间 [agent]）\`）。新会话开始时用 memory_notes_recent 恢复"刚才做到哪、下一步做什么"。
- \`用户记忆.md\`：用户级全局记忆（跨项目跨工具共享，分节存储），经 user_memory_read / user_memory_write 读写。

## 使用建议

1. 回答「某项目做到哪了」类问题时，优先读 \`项目/<项目名>.md\`（项目档案），再按需读 \`会话/\` 里的定稿摘要。
2. 摘要与档案由 AI 自动生成并持续更新；如发现内容过期或错误，指出即可，不建议直接大改（人工改过的会话摘要会被保留、不再自动更新，但项目档案会被自动蒸馏覆盖）。
3. 工作台 AI 对话只在 \`会话/\` 沉淀摘要卡（原文标记「> 来源：工作台 AI 对话」），原始对话全文留在采集设备的本地数据库，需要全文时请回对应设备查看。
`;

export interface EnsureResult {
  ok: boolean;
  root?: string;
  createdDirs: string[];
  createdFiles: string[];
  movedFiles: string[];
  error?: string;
}

/**
 * 初始化契约（幂等，随时可重入）：
 * 建目录树 → 写初始文件（已有不覆盖）→ 迁移旧位置存量文件。
 * 触发点：启动（runAfterWindowReady）、首次选择/变更笔记库目录。
 */
export function ensureNoteLayout(): EnsureResult {
  const res: EnsureResult = { ok: false, createdDirs: [], createdFiles: [], movedFiles: [] };
  try {
    const root = getDefaultNoteRoot();
    if (!root) return { ...res, error: '没有可用的笔记库' };
    res.root = root;

    for (const rel of [WORK_ROOT, SESSIONS_DIR, PROJECTS_DIR, BRIEFS_DIR, WEEKLIES_DIR, TICKETS_DIR, WORK_ITEMS_DIR, WORKSPACES_DIR, MEMORY_DIR, PROCESS_DIR]) {
      const abs = path.resolve(root, rel);
      if (!abs.startsWith(root)) continue;
      if (!fs.existsSync(abs)) {
        fs.mkdirSync(abs, { recursive: true });
        res.createdDirs.push(rel);
      }
    }

    for (const [rel, tpl] of [[README_FILE, README_TEMPLATE], [AGENTS_FILE, AGENTS_TEMPLATE]] as const) {
      const abs = path.resolve(root, rel);
      if (fs.existsSync(abs)) continue;
      fs.writeFileSync(abs, tpl, 'utf-8');
      res.createdFiles.push(rel);
    }

    res.movedFiles = migrateLegacyNoteFiles(root);
    res.ok = true;
    if (res.createdDirs.length || res.createdFiles.length || res.movedFiles.length) {
      logger.info('[NoteLayout] 初始化完成：新建目录 %s，写入文件 %s，迁移 %d 个旧文件',
        res.createdDirs.join(',') || '无', res.createdFiles.join(',') || '无', res.movedFiles.length);
    }
    return res;
  } catch (e: any) {
    res.error = e?.message || String(e);
    logger.warn('[NoteLayout] 初始化失败: %s', res.error);
    return res;
  }
}

/**
 * 旧位置迁移（幂等）：把 AI活动/{会话,项目,周报} 与 日报/AI活动 下的 .md 搬到 qihang-work/ 对应目录。
 * 同名不覆盖（迁移只在目标缺文件时 rename）；搬完旧目录若为空则删除（rmdir 只删空目录，绝不误删内容）。
 */
function migrateLegacyNoteFiles(root: string): string[] {
  const moved: string[] = [];
  for (const { src, dst } of LEGACY_DIRS) {
    const srcAbs = path.resolve(root, src);
    const dstAbs = path.resolve(root, dst);
    if (!fs.existsSync(srcAbs)) continue;
    let files: string[] = [];
    try { files = fs.readdirSync(srcAbs).filter((f) => f.toLowerCase().endsWith('.md')); } catch { continue; }
    if (!fs.existsSync(dstAbs)) fs.mkdirSync(dstAbs, { recursive: true });
    for (const f of files) {
      const from = path.join(srcAbs, f);
      const to = path.join(dstAbs, f);
      if (fs.existsSync(to)) continue; // 目标已有同名：保留新位置文件，旧文件原地不动（不删用户数据）
      try {
        fs.renameSync(from, to);
        moved.push(`${src}/${f}`);
      } catch (e: any) {
        logger.warn('[NoteLayout] 迁移 %s/%s 失败: %s', src, f, e?.message || e);
      }
    }
    // 旧目录已空（或只剩非 md 留存物）→ 尝试清理空壳；非空则原样保留
    tryCleanupEmptyDir(srcAbs);
  }
  // AI活动/ 父目录：子目录迁空后同样清理
  tryCleanupEmptyDir(path.resolve(root, 'AI活动'));
  return moved;
}

function tryCleanupEmptyDir(dir: string): void {
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
    }
  } catch { /* 非空或删除失败：保留现场 */ }
}
