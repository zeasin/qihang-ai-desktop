import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, shell, session, clipboard } from 'electron';
import * as path from 'path';
import * as fs from 'fs';

// Suppress EPIPE errors from console (harmless when console pipe closes)
import { Console } from 'console';
(['log', 'warn', 'error', 'info', 'debug'] as Array<keyof Console>).forEach(method => {
  const orig = Console.prototype[method];
  (Console.prototype as any)[method] = function(...args: any[]) {
    try { return (orig as any).apply(this, args); } catch (e: any) { if (e && e.code !== 'EPIPE') throw e; }
  };
});
process.on('uncaughtException', (err: any) => {
  if (err && err.code === 'EPIPE') return;
  // 非 EPIPE 异常必须留痕（曾出现进程静默消失、日志无任何异常记录的情况）
  try { logger.error('[Main] uncaughtException: ' + (err && err.stack || err)); } catch {}
});
process.on('unhandledRejection', (err: any) => {
  if (err && err.code === 'EPIPE') return;
  try { logger.error('[Main] unhandledRejection: ' + (err && err.stack || err)); } catch {}
});
// 流层面的 EPIPE 不会被 uncaughtException 捕获，需要直接绑定 error listener
for (const s of [process.stdout, process.stderr]) {
  if (s && typeof (s as any).on === 'function') {
    (s as any).on('error', (err: any) => { if (err && err.code === 'EPIPE') {} });
  }
}

// Polyfill for Electron: some deps expect worker_threads.markAsUncloneable.
// Must patch the REAL module exports object — `import * as wt` compiles to
// __importStar(require(...)) which wraps the exports and would hide the patch.
const wt = require('worker_threads') as any;
try {
  if (typeof wt.markAsUncloneable !== 'function') {
    wt.markAsUncloneable = () => {};
  }
} catch {} // worker_threads not available
import * as db from './services/database';
import * as ticketStore from './services/tickets';
import * as requirementStore from './services/requirements';
import * as requirementOrganizer from './services/requirement-organizer';
import * as ticketNotes from './services/ticket-notes';
import * as agentPrefs from './services/agent-prefs';
import * as prefDrafts from './services/pref-drafts';
import * as appConfig from './services/app-config';
import { quickCaptureNote, safeNoteAbs, toNoteRel } from './services/note-files';
import { runPi, listPiModels, listBuiltinModelConfigs, saveBuiltinModelConfigs, testBuiltinModelConnection, syncDefaultModelSettings, abortSession, resetPiSession, resetAllPiSessions } from './services/pi-agent';
import * as mcpManager from './services/mcp-manager';
import { agentVersions } from './services/agent-versions';
import { buildDataToolDefs } from './services/tools';
import { followUpFeishuSession, buildKbPrompt } from './services/task-runner';
import * as aitool from './services/ai-tools';
import { getSearchConfig, saveSearchConfig, webSearch } from './services/search';
import * as backup from './services/backup';
import * as feishu from './services/feishu';
import { recordInboxMessage } from './services/inbox-store';
import * as emailImap from './services/email-imap';
import * as workspace from './services/workspace';
import * as workItems from './services/work-items';
import * as userStore from './services/users';
import { resolveFeishuTarget, listRoutingProjects, bindChatToProject, buildProjectChoiceText, stashPendingBody, takePendingBody, markAskedChoice, isAwaitingChoice, clearAskedChoice, buildProjectButtons, boundProjectId, needsProjectChoice, stashPendingFollowup, peekPendingFollowup, clearPendingFollowup, resolveFeishuAsker, buildAskerNote, describeFeishuAsker, buildFeishuAckText, isFeishuAccessAllowed } from './services/feishu-router';
import * as scheduler from './services/scheduler';
import * as ticketLink from './services/ticket-link';
import * as tracker from './services/ticket-tracker';
import * as ticketFlow from './services/ticket-flow';
import * as pageData from './services/page-data';
import * as noteTodo from './services/note-todo';
import * as todoFile from './services/todo-file';
import * as recurringTodo from './services/recurring-todo';
import { agentRadar } from './services/agent-radar';
import { askRadar } from './radar/radar-ask';
import { requestBrief, getBriefStatus, getBriefCounts, onBriefEvent } from './radar/radar-brief';
import { startRadarDigest, backfillSummaries, requestDigest, requestDigestForce, requestDigestForceBatch } from './radar/radar-digest';
import { getWeekly } from './radar/radar-weekly';
import { resumeCards, distillProjectsManual } from './radar/radar-project-memory';
import { saveResultToNote } from './services/note-output';
import { ensureNoteLayout, getDefaultNoteRoot, getNoteLibrary, migrateNoteLibraryFromProjects } from './radar/note-layout';
import { runNoteImport, ensureSessionWatch, startNoteImport, findSummaryNoteFile, reportSessionGap } from './radar/note-import';
import { hasSummaryNotesDir, summariesFromNotes, summaryDateCountsFromNotes, findSummaryNote } from './radar/note-summaries';
import { upgradeLegacySummaryNotes } from './radar/note-upgrade';
import { approver } from './approval/approver';
import * as runStore from './approval/run-store';
import { buildDevProjectPickerCard } from './approval/dev-cards';
import { stashFollowup } from './approval/task-notify';
import { startMobileGateway, stopMobileGateway, mobileGatewayStatus, requestMobilePairCode, broadcastMobileEvent } from './mobile/gateway';
import { startFrpc, stopFrpc, restartFrpc, frpcStatus, resolveFrpcPaths } from './mobile/frpc';
import { startKbMcpServer, stopKbMcpServer, kbServerStatus, regenKbToken, manualReindex, bootstrapKbIndex } from './kb/kb-server';
import * as kbIndex from './kb/kb-index';
import { knowledgeSearch, listProjectMemories, sanitizeQueryOverride } from './kb/knowledge-search';
import { migrateMemoryIntoWork, migrateProcessEntriesToFiles, addProjectEntryByName } from './memory/memory-store';
import { distillProjectMemoryDraft } from './memory/memory-distill';
import logger from './services/logger';
import { syncCheckedDone, checkDigestTodo, checkDigestFollowup } from './services/note-digest';
import { notify } from './services/notify';
import { createTrayIcon, getWindowIcon } from './icon';

// 统一用「进程启动以来的耗时」记启动日志：原先从模块加载完成后才开始计时，
// 顶层 require/import 的耗时会漏掉，导致日志看起来很快、用户实际启动很慢。
const START_UPTIME = process.uptime();
function startupElapsed(label: string) {
  logger.info('[Startup] ' + label + ': +' + Math.round(process.uptime() * 1000) + 'ms');
}
logger.info('[Startup] main module loaded: +%dms', Math.round(START_UPTIME * 1000));

let mainWindow: Electron.BrowserWindow | null = null;
let tray: Electron.Tray | null = null;
let backgroundReady = false;
let windowReadyPromise: Promise<void> | null = null;
let resolveWindowReady: (() => void) | null = null;

// ========== 单实例 ==========
// 同一时刻只允许一个实例运行：重复启动时第二个实例直接退出，由已有实例唤起窗口。
// dev 与打包版 userData 路径不同（qihang-ai-desktop / 启航AI工作台），二者互不抢锁，可并行。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  logger.info('[Startup] 已有实例在运行，第二个实例退出');
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

function convertMarkdownForFeishu(md: string): string {
  const lines = md.trim().split('\n');
  const out: string[] = [];
  let lastBlank = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 连续空行合并为一个
    if (line.trim() === '') {
      if (!lastBlank) { out.push(''); lastBlank = true; }
      i++;
      continue;
    }
    lastBlank = false;
    // 表格：转为 key: value 列表
    if (line.startsWith('|') && line.endsWith('|')) {
      const headerCells = line.split('|').slice(1, -1).map(c => c.trim());
      const isSeparator = headerCells.every(c => /^[-: ]+$/.test(c));
      if (isSeparator) {
        i++;
        continue;
      }
      const dataRows: string[][] = [];
      i++;
      while (i < lines.length && lines[i].startsWith('|') && lines[i].endsWith('|')) {
        const cells = lines[i].split('|').slice(1, -1).map(c => c.trim());
        if (!cells.every(c => /^[-: ]+$/.test(c))) {
          dataRows.push(cells);
        }
        i++;
      }
      if (dataRows.length > 0) {
        const maxCols = Math.max(headerCells.length, ...dataRows.map(r => r.length));
        for (const row of dataRows) {
          const parts: string[] = [];
          for (let c = 0; c < maxCols; c++) {
            const label = headerCells[c] || `字段${c + 1}`;
            const val = row[c] || '';
            parts.push(`**${label}**: ${val}`);
          }
          out.push('- ' + parts.join(' | '));
        }
      }
      continue;
    }
    // 标题：## xxx → **xxx**
    const headingMatch = line.match(/^#{1,6}\s+(.+)/);
    if (headingMatch) {
      out.push('**' + headingMatch[1].trim() + '**');
      i++;
      continue;
    }
    // 分割线：--- / *** → 空行
    if (/^[-*]{3,}\s*$/.test(line.trim())) {
      out.push('');
      i++;
      continue;
    }
    out.push(line);
    i++;
  }
  return out.join('\n');
}

// ========== System Tray ==========

function createTray() {
  const icon = createTrayIcon();
  tray = new Tray(icon);
  tray.setToolTip('启航AI工作台 - 运行中');
  updateTrayMenu();
  tray.on('double-click', () => showWindow());
}

function updateTrayMenu(_servicesStatus?) {
  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      click: () => showWindow(),
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        stopAllServices();
        app.quit();
      },
    },
  ]);
  tray?.setContextMenu(contextMenu);
}

function showWindow() {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

// ========== Window ==========

function createWindow() {
  windowReadyPromise = new Promise<void>((resolve) => { resolveWindowReady = resolve; });
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 700,
    title: '启航AI工作台',
    icon: getWindowIcon(),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    // macOS 用隐藏式标题栏（配合前端 mac-titlebar 拖拽条）；Windows/Linux 去掉原生标题栏，由前端顶栏 + 窗口按钮接管
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    autoHideMenuBar: true,
    backgroundColor: '#f8fafc',
    show: false,
  });
  mainWindow = win;
  const wc = win.webContents;
  const isDev = process.argv.includes('--dev');
  let shown = false;
  let painted = false;

  const showNow = (reason: string) => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    logger.info('[Startup] window shown (%s): +%dms', reason, Math.round(process.uptime() * 1000));
    win.show();
    resolveWindowReady?.();
    resolveWindowReady = null;
  };

  // 渲染层故障观测与自愈：白屏的根因几乎都在这里（渲染进程崩溃 / chunk 加载失败）。
  // 这些事件不进 console，必须显式监听，否则日志里永远看不到白屏原因。
  // 注意：所有监听器必须在 loadFile/loadURL 之前注册，避免首帧事件先于监听器到达。
  win.once('ready-to-show', () => {
    painted = true;
    startupElapsed('window ready-to-show');
    showNow('ready-to-show');
  });
  wc.once('dom-ready', () => startupElapsed('renderer dom-ready'));
  wc.once('did-finish-load', () => {
    painted = true;
    startupElapsed('renderer did-finish-load');
    // 极少数情况下 ready-to-show 不触发；页面加载完成即显示，避免窗口一直隐藏/白屏
    if (!shown) showNow('did-finish-load');
  });
  wc.once('did-start-loading', () => startupElapsed('renderer did-start-loading'));
  wc.on('render-process-gone', (_e, details) => {
    logger.error('[Renderer] render-process-gone: reason=%s exitCode=%s', details.reason, details.exitCode);
    // 崩溃后白屏不会自愈，自动重载恢复（killed/clean-exit 除外）
    if (details.reason !== 'killed' && details.reason !== 'clean-exit' && !win.isDestroyed()) {
      win.webContents.reload();
    }
  });
  wc.on('unresponsive', () => {
    logger.error('[Renderer] 页面无响应（可能卡死）');
  });
  wc.on('responsive', () => {
    logger.info('[Renderer] 页面恢复响应');
  });
  let failRetries = 0;
  wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
    logger.error('[Renderer] did-fail-load: %s %s (%s, mainFrame=%s)', errorCode, errorDescription, validatedURL, isMainFrame);
    // 主框架加载失败（资源短暂不可读/缓存问题）时自动重试，最多 2 次
    if (isMainFrame !== false && failRetries < 2 && !win.isDestroyed()) {
      failRetries++;
      setTimeout(() => {
        if (!win.isDestroyed()) win.webContents.reload();
      }, 800 * failRetries);
    }
  });
  wc.on('console-message', (details: any) => {
    // Electron 新版为单参数 details（level 为字符串）；只记 error 级（动态 import 失败、未捕获异常），避免刷屏
    const level = details?.level;
    if (level === 'error' || level === 3) logger.error('[Renderer console] %s', details?.message);
  });
  // 超时兜底：ready-to-show 偶发不触发时，窗口不能永远藏着；先显示出来，再给一次自愈重载。
  const fallbackMs = isDev ? 8000 : 3000;
  const showFallbackTimer = setTimeout(() => {
    if (shown || win.isDestroyed()) return;
    logger.warn('[Startup] ready-to-show 超时（%dms），强制显示窗口（loading=%s）', fallbackMs, wc.isLoading());
    showNow('fallback-timeout');
  }, fallbackMs);
  let reloadedSlow = false;
  const slowTimer = setTimeout(() => {
    if (painted || win.isDestroyed() || reloadedSlow) return;
    reloadedSlow = true;
    logger.error('[Startup] 窗口 %dms 仍未首帧（loading=%s），触发一次重载自愈', fallbackMs + 5000, wc.isLoading());
    try { wc.reload(); } catch { /* 忽略 */ }
  }, fallbackMs + 5000);

  // 无边框窗口：把最大化状态推给前端标题栏按钮（切换 □ / ❐ 图标）
  win.on('maximize', () => win.webContents.send('win:maximized', true));
  win.on('unmaximize', () => win.webContents.send('win:maximized', false));
  win.on('close', (event) => {
    if (!(app as any).isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    clearTimeout(showFallbackTimer);
    clearTimeout(slowTimer);
    mainWindow = null;
  });

  if (isDev) {
    // dev 资源来自 vite 预构建产物（带 immutable 强缓存），用户资料目录里的磁盘缓存
    // 条目一旦损坏就会 ERR_CACHE_READ_FAILURE → 动态 import 失败 → 路由起不来 → 整个窗口白屏。
    // 启动时先清一次 HTTP 缓存，避免脏缓存把开发环境卡死。
    session.defaultSession
      .clearCache()
      .catch((e) => logger.warn('[Startup] clearCache failed: %s', e?.message || e))
      .finally(() => {
        if (win.isDestroyed()) return;
        win.loadURL('http://localhost:15174');
        wc.once('did-finish-load', () => {
          if (!win.isDestroyed()) wc.openDevTools({ mode: 'detach' });
        });
      });
  } else {
    // dist-electron/electron -> 项目根目录 dist/，需要向上两级
    win.loadFile(path.join(__dirname, '../../dist/index.html'));
  }
}

/** 非关键后台服务等窗口可显示后再启动，避免 SDK 冷加载拖慢首屏。 */
function runAfterWindowReady(task: () => void, fallbackMs = 10_000): void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    task();
  };
  const ready = windowReadyPromise;
  if (!ready) {
    setTimeout(run, 0);
    return;
  }
  const fallback = setTimeout(run, fallbackMs);
  void ready.then(() => {
    clearTimeout(fallback);
    setTimeout(run, 0);
  });
}

function stopAllServices() {
  feishu.stop();
  void approver.stop();
  scheduler.stop();
  agentRadar.stop();
  void stopMobileGateway();
  void stopFrpc();
  void stopKbMcpServer();
  pageData.stop();
}

function getServicesStatus() {
  return {
    feishu: feishu.isRunning(),
    scheduler: scheduler.isRunning(),
    radar: agentRadar.isRunning(),
    feishuConn: feishu.getConnectionInfo(),
  };
}

function listDir(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const items: any[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    // 隐藏以 . 开头的目录/文件（.obsidian、.git、.DS_Store 等）：笔记浏览树与移动端保持一致
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      items.push({ name: entry.name, path: full, type: 'folder' });
    } else if (entry.isFile()) {
      items.push({ name: entry.name, path: full, type: 'file' });
    }
  }
  items.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return items;
}

function sendToRenderer(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

// 昨日简报后台任务事件 → 渲染层 + 手机端（首页不再 await 生成长请求，完成即推送）
onBriefEvent((evt) => {
  try { sendToRenderer('radar:brief:event', evt); } catch { /* 窗口未就绪 */ }
  try { broadcastMobileEvent('brief:event', evt); } catch { /* 网关未启动 */ }
});

// ========== 飞书消息 → 项目路由 ==========
// 统一走 services/feishu-router.ts 的 resolveFeishuTarget：
// 显式指令 > 行内标记 > 开头项目名 > 会话绑定 > 单一项目 > 询问用户。
// 多项目且无线索时返回 needChoice，绝不静默落到默认项目。

/** 按 id 找项目：工作区 / 历史项目行优先；找不到时匹配单笔记库的合成 id（笔记库已脱离 prj_projects） */
function projectOrNoteLib(id: any): any {
  if (id === null || id === undefined || id === '') return null;
  const n = Number(id);
  if (!Number.isFinite(n)) return null;
  const row = db.project.get(n);
  if (row) return row;
  const lib = getNoteLibrary();
  return lib && Number(lib.id) === n ? { ...lib, is_default: 1 } : null;
}

/** 工单记录指令 → 确定性写入"项目工单"数据集（不经过 AI，保证落库） */
function parseWorkOrderRecord(text: string) {
  const m = text.match(/帮我记录\s*[：:]\s*([^\s，。；;]+?)(?:项目)?(工单|需求|BUG|bug)/)
    || text.match(/(?:帮我|请)记录\s*([^\s，。；;]+?)项目(工单|需求)/);
  if (!m) return null;
  const projectRaw = m[1].replace(/项目$/, '').trim();
  const content = text.slice((m.index || 0) + m[0].length).trim();
  if (!projectRaw || !content) return null;
  if (/^(这|那|一|该|把|给|一个|一条|一下)/.test(projectRaw)) return null;
  if (projectRaw === '项目' || projectRaw === m[2] || projectRaw === '无') return null;
  return { project: projectRaw, kind: m[2], content };
}

/** 按 "1、" "2、" 编号切分为多条工单；无编号则整段为一条 */
function splitWorkOrderItems(content: string): string[] {
  const segs = content.split(/(?=\d+\s*[、.．])/).map(s => s.trim()).filter(Boolean);
  return segs.length ? segs : [content];
}

/** 从工单文本中识别端（总部/商户/门店），未识别默认总部 */
function detectWorkOrderEnd(text: string): string {
  const found: string[] = [];
  for (const kw of ['总部', '商户', '门店']) {
    if (text.includes(kw) && !found.includes(kw)) found.push(kw);
  }
  return found.length ? found.join('、') : '总部';
}

// ========== 飞书卡片按钮回调 ==========
// 卡片回调事件里只有 chatId，没有 chatType；这里记住每个会话的类型，
// 供回调时构造伪消息走既有派活流程（/项目 N）。
const feishuChatTypes = new Map<string, string>();

// ========== 远程开发（/开发）待选项目的任务正文暂存 ==========
// 用户发 /开发 但没点名项目（或项目名认不出）→ 暂存正文 → 发代码项目选择卡 →
// 点「pick_dev_project」按钮后自动带出正文开工。30 分钟过期。
const DEV_PENDING_TTL = 30 * 60 * 1000;
const pendingDevBodies = new Map<string, { text: string; at: number }>();
function stashDevPending(chatId: string, text: string): void {
  if (!chatId) return;
  const body = String(text || '').trim();
  if (!body) return;
  const now = Date.now();
  for (const [k, v] of pendingDevBodies) if (now - v.at > DEV_PENDING_TTL) pendingDevBodies.delete(k);
  pendingDevBodies.set(chatId, { text: body, at: now });
}
function takeDevPending(chatId: string): string {
  if (!chatId) return '';
  const v = pendingDevBodies.get(chatId);
  pendingDevBodies.delete(chatId);
  if (!v || Date.now() - v.at > DEV_PENDING_TTL) return '';
  return v.text;
}
function clearDevPending(chatId: string): void {
  if (chatId) pendingDevBodies.delete(chatId);
}
/** 可派远程开发的代码项目：type='code' 且本机存在目录（目录解析走 workspace.resolveChatProject，兼容多目录/主目录不在本机的情况） */
function listDevProjects(): any[] {
  let rows: any[] = [];
  try { rows = (db.project.list('code') as any[]) || []; } catch { rows = []; }
  const out: any[] = [];
  for (const p of rows) {
    try {
      const r: any = workspace.resolveChatProject(p.id);
      if (!r || !r.ok || !r.cwd || !fs.existsSync(String(r.cwd))) continue;
      out.push({ ...p, name: (r.workspace && r.workspace.name) || p.name, dir: String(r.cwd) });
    } catch { /* 单个项目解析失败不影响其它项目 */ }
  }
  return out;
}

// 飞书侧正在执行的会话（内存防重入）：飞书消息会话化后（2026-10-31）没有任务行可挂
// status，改用进程内集合——「继续」命中执行中的会话时直接婉拒。
const feishuRunningSessions = new Set<string>();

/** 发送飞书结果卡片：底部标注归属项目 + 「💬 接着问」按钮（点后直接回复即可续聊这条对话） */
function sendFeishuResultCard(msg: any, text: string, opts: { incomplete?: boolean; sid?: string; projectName?: string } = {}) {
  const prefix = opts.incomplete ? '⚠️ 任务被中止，以下为中断前的部分输出\n\n' : '';
  feishu.replyCard(msg, prefix + convertMarkdownForFeishu(text || '（无输出）'), opts.incomplete ? '⏱ 已中止（部分输出）' : '🤖 启航AI', {
    note: opts.projectName ? `本条已发到「${opts.projectName}」；点「接着问」后直接回复，可继续这条对话` : '',
    buttons: opts.sid
      ? [{ text: '💬 接着问', type: 'primary', value: { act: 'continue_task', sid: opts.sid } }]
      : [],
  });
}

// 卡片按钮点击 → 两种动作：选择项目（转「/项目#<id>」伪消息走派活链路）、
// 「接着问」（本会话进入该对话的续聊模式）。
// ⚠️ 飞书要求卡片回调 3 秒内响应，超时客户端弹「目标回调服务超时未响应」：
// 所以这里只做快速校验并返回 toast（点击即刻有反馈），真正的派活用 void 丢到
// 后台执行，绝不 await —— AI 任务以分钟计，回调响应等不起。
// 按钮不可用时（飞书后台未订阅卡片回调事件）用户仍可回复「/项目 N」，功能不丢。
// 长连接状态变化 → 刷新托盘字样（「运行中」之外还要能看出重连 / 断开）
feishu.setConnectionListener(() => updateTrayMenu(getServicesStatus()));

feishu.setCardActionHandler(async (action: any) => {
  try {
    const v = action?.value;
    if (!v || typeof v !== 'object') return;
    const chatId = String(action.chatId || '');
    if (!chatId) return;

    // 审批通道卡片（electron/approval/）：审批三按钮 / 「接着问」表单提交。
    // 路由在派活链路之前：同步幂等判定 + toast，重活异步丢后台。
    if (v.act === 'approval') {
      return approver.handleApprovalAction(v, String(action.operatorOpenId || 'unknown')) || undefined;
    }
    if (v.act === 'task_followup') {
      const formText = String(action?.formValue?.followup || action?.form_value?.followup || '');
      return approver.handleTaskFollowup(v, formText, String(action.operatorOpenId || 'unknown')) || undefined;
    }
    // 「▶️ 继续」预设按钮：免输入的接着问，文本随按钮 value 带回，走同一条路由
    // （终端会话在快速通道窗口内就原会话执行，否则工作台接管续跑）
    if (v.act === 'task_followup_quick') {
      return approver.handleTaskFollowup({ ...v, act: 'task_followup' }, String(v.text || '继续'), String(action.operatorOpenId || 'unknown')) || undefined;
    }

    // 远程开发（Claude Code）卡片动作：接着聊/新任务/回滚/停止/提问选项/计划审批
    if (typeof v.act === 'string' && v.act.startsWith('dev_')) {
      if (v.act === 'dev_new' || v.act === 'dev_arm_followup') clearPendingFollowup(chatId);
      const formText = String(action?.formValue?.followup || action?.form_value?.followup || '');
      return approver.handleDevAction(v, formText, chatId, String(action.operatorOpenId || 'unknown')) || undefined;
    }

    // 开发项目选择卡：点按钮选定代码项目 → 取出暂存的任务正文开工
    if (v.act === 'pick_dev_project') {
      const pid = Number(v.pid);
      const proj = listDevProjects().find((p: any) => Number(p.id) === pid) || null;
      if (!proj) return { toast: { type: 'error', content: '该项目不存在、目录不在本机或已被删除' } };
      const chatType = feishuChatTypes.get(chatId) || 'p2p';
      clearPendingFollowup(chatId);
      approver.clearDevActive(chatId);
      clearAskedChoice(chatId);
      bindChatToProject(db, chatId, chatType, Number(proj.id));
      const body = takeDevPending(chatId);
      if (!body) {
        return { toast: { type: 'success', content: `已选定项目「${proj.name}」，请发送 /开发 ${proj.name} 任务内容` } };
      }
      void approver.startDevSession({
        chatId, chatType, projectId: Number(proj.id), projectName: String(proj.name),
        cwd: String(proj.dir), title: body.replace(/\s+/g, ' ').slice(0, 40), prompt: body,
      }).then((r) => {
        if (!r.ok) void feishu.sendTextToChat(chatId, `⚠️ 启动开发任务失败：${r.error || '未知错误'}`);
      }).catch((e: any) => logger.error('[Feishu] pick_dev_project start failed: %s', e?.message || e));
      return { toast: { type: 'success', content: `已开工：${proj.name}` } };
    }

    // 「1. 项目名」/「就用当前项目」按钮：按项目 id 派活
    if (v.act === 'pick_project') {
      const pid = Number(v.pid);
      const proj = Number.isFinite(pid) ? projectOrNoteLib(pid) : null;
      if (!proj) {
        logger.warn('[Feishu] Card action: unknown project id %s', v.pid);
        return { toast: { type: 'error', content: '该项目不存在或已删除，请重新选择' } };
      }
      // 显式选项目 = 开始新话题，退出「接着问」模式与远程开发续聊
      clearPendingFollowup(chatId);
      approver.clearDevActive(chatId);
      const chatType = feishuChatTypes.get(chatId) || 'p2p';
      logger.info('[Feishu] Card action → 派活到项目「%s」(id=%s), chatType=%s', proj.name, proj.id, chatType);
      // 用「/项目#<id>」而不是「/项目 <id>」：后者序号优先，项目数 ≥ id 时会落到别的项目
      void feishuMessageHandler({
        text: `/项目#${proj.id}`,
        sender: action.operatorOpenId || '',
        chatId,
        chatType,
        messageId: action.messageId || '',
      }).catch((e: any) => logger.error('[Feishu] Card dispatch failed: %s', e?.message));
      return { toast: { type: 'success', content: `已派活到「${proj.name}」，执行中…` } };
    }

    // 「💬 接着问」按钮：本会话进入该对话的续聊模式，下一条普通消息接在其会话后面
    if (v.act === 'continue_task') {
      const sid = String(v.sid || '');
      const session = sid ? db.chat.getSession(sid) : null;
      if (!session) return { toast: { type: 'error', content: '原对话不存在，请重新发送消息' } };
      // 续聊 pi 对话 → 退出远程开发续聊，避免两条续聊互相抢普通消息
      approver.clearDevActive(chatId);
      stashPendingFollowup(chatId, sid);
      return { toast: { type: 'info', content: '好的，直接回复你的追问，会接在这条对话后面（30 分钟内有效）' } };
    }
    return;
  } catch (e: any) {
    logger.error('[Feishu] Card action failed: %s', e?.message);
    return { toast: { type: 'error', content: '处理点击失败，请回复「/项目 名称」重试' } };
  }
});

const feishuMessageHandler = async (msg) => {
  logger.info('═══════════════════════════════════════');
  logger.info(' 飞书消息已接收');
  logger.info(' 发送者: %s', msg.sender);
  logger.info(' 内容: %s', msg.text);
  logger.info(' ChatId: %s', msg.chatId);
  logger.info('═══════════════════════════════════════');
  // 图片消息：feishu.ts 已下载好，随消息一起进入对话（落库 + 发给模型）
  const msgImages: any[] = Array.isArray(msg.images) && msg.images.length ? msg.images : [];
  if (msgImages.length) logger.info(' 图片: %s 张', msgImages.length);
  if (msg.chatId) feishuChatTypes.set(msg.chatId, msg.chatType || 'p2p');
  // 外部消息收件箱：飞书 Bot 收到的每条入站消息都落库，昨日简报按昨日时间窗汇总工作沟通内容
  try {
    recordInboxMessage({
      source: 'feishu',
      msgId: String(msg.messageId || ''),
      channelId: String(msg.chatId || ''),
      channelType: String(msg.chatType || ''),
      sender: String(msg.sender || ''),
      senderName: feishu.getSenderName(msg.sender) || '',
      text: String(msg.text || ''),
      ts: Date.now(),
    });
  } catch { /* 收件箱写入失败不影响消息处理 */ }

  // ===== 提问人识别：统一用户表按飞书 open_id 匹配已登记且启用的用户，提示词据此区分「我」指谁 =====
  const memberRow = userStore.findEnabledByOpenId(msg.sender);
  const asker = resolveFeishuAsker(msg.sender, {
    chatType: msg.chatType,
    name: feishu.getSenderName(msg.sender),
    member: memberRow ? { id: memberRow.id, name: memberRow.name, role: memberRow.role } : null,
  });
  const askerNote = buildAskerNote(asker);
  // 接单回复里的称呼：优先用用户表里的姓名，其次飞书昵称，未配置时回落「用户」
  const ackName = asker.name || '';
  logger.info('[Feishu] 提问人: %s', describeFeishuAsker(asker));

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('feishu:message', msg);
    // 新消息提醒：最小化则恢复聚焦 + 任务栏闪烁 + 系统通知（点通知聚焦窗口）
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.flashFrame(true);
    const preview = String(msg.text || '').trim();
    notify('飞书新消息', preview ? preview.slice(0, 50) + (preview.length > 50 ? '…' : '') : '收到一条消息', () => showWindow());
  }

  // 未登记 / 已停用的飞书用户 → 一律拒绝，避免泄露知识库、项目与工单信息
  if (!isFeishuAccessAllowed(asker)) {
    logger.warn('[Feishu] 未登记或已停用的用户，已拒绝消息（避免泄露知识库 / 项目信息）');
    feishu.replyCard(
      msg,
      `🔒 你还不是启航AI工作台的登记用户，暂时不能通过飞书使用对话或查询信息。

请联系管理员在电脑端「设置 → 移动端 → 用户管理」里添加你的飞书 open_id 并启用，然后再发消息。`,
      '🔒 请先联系管理员登记'
    );
    return;
  }

  // ===== 工作流指令：继续追问 =====
  const cmd = String(msg.text || '').trim();

  // ===== 远程开发（Claude Code）指令 =====
  // /开发 项目名 任务内容 —— 在项目目录里起 Claude Code 开发会话；结果/进度/审批都走飞书卡片
  const devCmd = cmd.match(/^\s*[/#]\s*(?:开发|dev|claude)(?=\s|[:：]|#|$)\s*[:：]?\s*([\s\S]*)$/i);
  if (devCmd) {
    try {
      const rest = String(devCmd[1] || '').trim();
      const chatType = msg.chatType || 'p2p';
      clearPendingFollowup(msg.chatId);
      approver.clearDevActive(msg.chatId); // /开发 = 新任务，退出旧开发会话的续聊
      if (!rest) {
        feishu.replyCard(msg, approver.devUsageText(), '🛠 远程开发（Claude Code）');
        return;
      }
      // 解析项目：**必须显式点名**（/开发 项目名 ...、[项目：X]、开头项目名）。
      // 会话绑定/唯一项目只是普通派活的默认上下文，不能替远程写代码做决定——
      // 没点名就一律弹代码项目选择卡让用户点选，绝不静默落到默认/上次绑定的项目。
      const target = resolveFeishuTarget({ text: rest, chatId: msg.chatId, chatType, db });
      const p: any = target.project;
      let proj: any = null;
      if (p && p.type === 'code' && target.explicit && !target.needChoice) {
        try {
          const resolved: any = workspace.resolveChatProject(p.id);
          if (resolved && resolved.ok && resolved.cwd && fs.existsSync(String(resolved.cwd))) {
            proj = { ...p, name: (resolved.workspace && resolved.workspace.name) || p.name, dir: String(resolved.cwd) };
          }
        } catch { proj = null; }
      }
      const bodyText = String(target.cleanText || '').trim();
      if (!proj) {
        const devProjects = listDevProjects();
        if (!devProjects.length) {
          feishu.replyCard(msg, '⚠️ 还没有可用的代码工作区。请先在电脑端左侧导航的「Coding 工作区」页点「登记工作区」添加代码目录，再通过飞书 /开发 派活。', '⚠️ 无代码工作区');
          return;
        }
        stashDevPending(msg.chatId, bodyText || rest);
        markAskedChoice(msg.chatId);
        if (msg.chatId) void feishu.sendCardToChat(msg.chatId, buildDevProjectPickerCard(devProjects, bodyText ? `任务：${bodyText.slice(0, 100)}` : ''));
        return;
      }
      if (!bodyText) {
        feishu.replyCard(msg, `项目「${proj.name}」已选定，请在「/开发」后写上任务内容，例如：/开发 ${proj.name} 修复登录超时`, '💡 请补充任务');
        return;
      }
      // 显式点名项目 → 写入会话绑定，后续 /开发 不带项目名也能落到它
      if (target.explicit && msg.chatId) bindChatToProject(db, msg.chatId, chatType, Number(proj.id));
      clearAskedChoice(msg.chatId);
      approver.clearDevActive(msg.chatId);
      const r = await approver.startDevSession({
        chatId: msg.chatId,
        chatType,
        projectId: Number(proj.id),
        projectName: String(proj.name),
        cwd: String(proj.dir),
        title: bodyText.replace(/\s+/g, ' ').slice(0, 40),
        prompt: bodyText,
      });
      if (!r.ok) {
        feishu.replyCard(msg, `❌ 启动开发任务失败：${r.error || '未知错误'}`, '⚠️ 开发任务失败');
      }
      return;
    } catch (e: any) {
      logger.error('[Feishu] /开发 command error: %s', e?.message || e);
      feishu.replyCard(msg, `处理出错: ${e?.message || e}`, '❌ 错误');
      return;
    }
  }

  // /新 /新会话：结束当前开发续聊（下一条消息重新路由）
  if (/^\s*\/\s*(?:新|新会话|新建|new|reset)\s*$/i.test(cmd)) {
    if (msg.chatId) {
      approver.clearDevActive(msg.chatId);
      clearPendingFollowup(msg.chatId);
      clearAskedChoice(msg.chatId);
      clearDevPending(msg.chatId);
    }
    feishu.replyCard(msg, '✅ 已结束当前续聊。下一条消息按普通路由处理；要写代码请发 /开发 项目名 任务内容', '🆕 已开新会话');
    return;
  }

  // /停止：中断当前活跃的开发任务
  if (/^\s*\/\s*(?:停止|停|stop|中断)\s*$/i.test(cmd)) {
    const active = msg.chatId ? approver.getActiveDevSession(msg.chatId) : null;
    if (!active) {
      feishu.replyCard(msg, '当前没有活跃的开发会话。', 'ℹ️ 无开发会话');
      return;
    }
    const r = await approver.abortDevSession(active.id);
    feishu.replyCard(msg, r.ok ? `⏹ 已请求停止开发会话「${active.title}」，中断结果会更新在进度卡上。` : `❌ 停止失败：${r.error || '未知错误'}`, r.ok ? '⏹ 正在停止' : '⚠️ 停止失败');
    return;
  }

  // /状态：查看当前开发会话
  if (/^\s*\/\s*(?:状态|status)\s*$/i.test(cmd)) {
    const active = msg.chatId ? approver.getActiveDevSession(msg.chatId) : null;
    if (!active) {
      feishu.replyCard(msg, '当前没有活跃的开发会话。发 /开发 项目名 任务内容 开始。', 'ℹ️ 无开发会话');
      return;
    }
    feishu.replyCard(
      msg,
      `**当前开发会话**\n项目：${active.projectName}\n任务：${active.title}\n状态：${active.status}\n工作目录：${active.cwd}\nClaude 会话：${active.claudeSessionId || '（尚未建立）'}\n续聊窗口：4 小时内直接发消息即可接着聊；发 /新 结束`,
      '🛠 开发会话状态',
    );
    return;
  }

  // 「继续 <内容>」：对最近的飞书对话追问（会话化后不再查任务表，
  // 按 source='feishu' 的最近会话定位；本飞书会话（群/私聊）优先、旧会话全局兜底）
  const cont = cmd.match(/^继续\s*[:：]?\s*([\s\S]*)$/);
  if (cont) {
    const question = (cont[1] || '').trim();
    // 活跃的远程开发会话优先：「继续」/「继续 xxx」续聊同一个 Claude 开发会话
    const contDev = msg.chatId ? approver.getActiveDevSession(msg.chatId) : null;
    if (contDev) {
      const devQ = question || '继续';
      const r = await approver.continueDevSession(contDev.id, devQ);
      if (r.ok) {
        feishu.replyMessage(msg, buildFeishuAckText({ name: ackName }));
      } else if (/正在执行/.test(String(r.error || ''))) {
        feishu.replyCard(msg, '⏳ 开发会话还在执行中，等这轮完成后再发（发 /停止 可中断）。', '⏳ 执行中');
      } else {
        feishu.replyCard(msg, `⚠️ 续聊开发会话失败：${r.error || '未知错误'}`, '⚠️ 续聊失败');
      }
      return;
    }
    if (!question) {
      feishu.replyCard(msg, '请在「继续」后写上你的要求，例如：继续 把刚才的报告补充一段风险说明', '💡 用法');
      return;
    }
    const lastSession: any = db.chat.latestBySource('feishu', msg.chatId);
    if (!lastSession) {
      feishu.replyCard(msg, '还没有可继续的飞书对话，请先发一条消息。', '⚠️ 无对话');
      return;
    }
    const sid = String(lastSession.session_id || '');
    if (feishuRunningSessions.has(sid)) {
      feishu.replyCard(msg, '该对话正在执行中，请稍候再试。', '⚠️ 执行中');
      return;
    }
    try {
      // 先入集合再发起：后台 IIFE 在微任务里启动，onDone/onError 都会移除；
      // 若会话不存在（返回 false）则立刻移除，保证集合状态与真实执行一致
      feishuRunningSessions.add(sid);
      // 飞书续聊的问题也要在桌面正在看的会话里即时出气泡（chat:done 会整段重拉兜底）
      sendToRenderer('chat:remote', { sessionId: sid, title: lastSession.title || '', text: question });
      const ok = await followUpFeishuSession(sid, question, db, {
        // 飞书 Bot 使用设置页指定的模型
        model: appConfig.getConfig('feishuModel') || undefined,
        askerNote,
        onDelta: (delta: string) => emitChatEvent('chat:delta', { sessionId: sid, text: delta }),
        onDone: (text, meta) => {
          feishuRunningSessions.delete(sid);
          emitChatEvent('chat:done', { sessionId: sid });
          sendFeishuResultCard(msg, text || '', { incomplete: meta?.incomplete, sid });
        },
        onError: (err) => {
          feishuRunningSessions.delete(sid);
          emitChatEvent('chat:error', { sessionId: sid, text: String(err) });
          feishu.replyCard(msg, `处理出错: ${err}`, '❌ 错误');
        },
      });
      if (ok) {
        feishu.replyCard(msg, buildFeishuAckText({ name: ackName }), '🤖 启航AI');
      } else {
        feishuRunningSessions.delete(sid);
        feishu.replyCard(msg, '找不到可继续的对话，请重新发一条消息。', '⚠️ 无对话');
      }
    } catch (e) {
      logger.error('[Feishu] Continue command error: %s', e.message);
      feishu.replyCard(msg, `处理出错: ${e.message}`, '❌ 错误');
    }
    return;
  }

  // 工单记录指令 → 确定性写入 tickets 表（不经过 AI，保证落库）
  // 2026-11-21 起不再有独立「项目工单」数据集：项目名进标题、端进备注、需求/BUG/优化映射到工单类型
  try {
    const wo = parseWorkOrderRecord(msg.text);
    if (wo) {
      const items = splitWorkOrderItems(wo.content);
      const kindType = /bug/i.test(wo.kind) ? '问题' : (wo.kind === '优化' ? '跟进' : '需求');
      const inserted: number[] = [];
      for (const it of items) {
        const endTag = detectWorkOrderEnd(it);
        inserted.push(ticketStore.create({
          '标题': it.slice(0, 24),
          '类型': kindType,
          '项目': wo.project,
          '内容': it,
          '备注': `端：${endTag}`,
          '新建人': '飞书',
        }));
      }
      const summary = `✅ 已记录 ${inserted.length} 条工单（项目：${wo.project}）\n\n${items.map((it, i) => `${i + 1}. ${it.slice(0, 60)}${it.length > 60 ? '…' : ''}`).join('\n')}\n\n可在「事项」页时间线查看与跟进，到承诺时间会自动提醒。`;
      // 工单本身点名了项目（「…金箔雲项目工单…」）→ 落到该项目；
      // 认不出来时退回默认项目，不阻断工单记录（工单里已单独存了标题）。
      const woTarget = resolveFeishuTarget({ text: `项目：${wo.project}`, chatId: msg.chatId, chatType: msg.chatType, db });
      const noteProj = woTarget.project || (() => { const l = getNoteLibrary(); return l ? { id: l.id } : null; })();
      // 会话化（2026-10-31）：工单记录也是纯会话，不落 plan_tasks
      const sessionId = 'feishu_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      try { db.chat.createSession(sessionId, noteProj ? noteProj.id : null, msg.text.slice(0, 30), 'kb', 'pi', 'feishu', msg.chatId || ''); } catch {}
      db.chat.addMessage(sessionId, 'user', msg.text, 'general');
      db.chat.addMessage(sessionId, 'assistant', summary, 'general');
      feishu.replyCard(msg, convertMarkdownForFeishu(summary), '📋 工单已记录');
      return;
    }
  } catch (e) {
    logger.error('[Feishu] Work order record error: %s', e.message);
    feishu.replyCard(msg, `❌ 工单记录失败：${e.message}`, '❌ 执行失败');
  }

  // 派活流程里已创建的会话 id：catch 里据它判断是否要把失败同步给对话页
  let activeSessionId: string | null = null;

  try {
    // ===== 远程开发续聊：本会话有活跃的开发会话（4 小时窗口内）时，非命令消息默认续聊它 =====
    if (msg.chatId && !cmd.startsWith('/')) {
      const activeDev = approver.getActiveDevSession(msg.chatId);
      if (activeDev) {
        const devText = cmd || (msgImages.length ? '请查看这张图片并结合项目上下文处理。' : '');
        if (!devText) {
          feishu.replyCard(msg, '请输入要继续的内容。', '💡 请输入');
          return;
        }
        const r = await approver.continueDevSession(activeDev.id, devText);
        if (r.ok) {
          feishu.replyMessage(msg, buildFeishuAckText({ name: ackName }));
          return;
        }
        if (/正在执行/.test(String(r.error || ''))) {
          feishu.replyCard(msg, '⏳ 开发会话还在执行中，等这轮完成后再发（发 /停止 可中断）。', '⏳ 执行中');
          return;
        }
        feishu.replyCard(msg, `⚠️ 续聊开发会话失败：${r.error || '未知错误'}\n如需新开任务请先发 /新，再发 /开发 项目名 任务内容。`, '⚠️ 续聊失败');
        return;
      }
    }

    // ===== 「接着问」续聊：点过结果卡片「💬 接着问」后，本会话的普通消息接在那条对话的
    // 会话后面继续，不再每条新开会话。命令（/ 开头）与工单指令不在此列，仍走正常路由。
    if (msg.chatId && !cmd.startsWith('/')) {
      const followupSid = peekPendingFollowup(msg.chatId);
      if (followupSid) {
        if (feishuRunningSessions.has(followupSid)) {
          feishu.replyCard(msg, '该对话正在执行中，请等这轮回答完再发。', '⚠️ 执行中');
          return;
        }
        const followSession: any = db.chat.getSession(followupSid);
        if (!followSession) {
          clearPendingFollowup(msg.chatId);
          feishu.replyCard(msg, '原对话已不存在，请重新发送你的问题。', '⚠️ 无法接着问');
          return;
        }
        feishuRunningSessions.add(followupSid);
        // 飞书续聊的问题也要在桌面正在看的会话里即时出气泡（chat:done 会整段重拉兜底）
        const followQuestion = cmd || (msgImages.length ? '请查看这张图片' : '');
        sendToRenderer('chat:remote', { sessionId: followupSid, title: followSession.title || '', text: followQuestion });
        emitChatEvent('chat:status', { sessionId: followupSid, text: '飞书追加追问' });
        const ok = await followUpFeishuSession(followupSid, followQuestion, db, {
          // 飞书 Bot 使用设置页指定的模型
          model: appConfig.getConfig('feishuModel') || undefined,
          askerNote,
          images: msgImages.length ? msgImages : undefined,
          onDelta: (delta: string) => emitChatEvent('chat:delta', { sessionId: followupSid, text: delta }),
          onTool: (toolEvent: any) => emitChatEvent('chat:tool', { sessionId: followupSid, ...toolEvent }),
          onDone: (text, meta) => {
            feishuRunningSessions.delete(followupSid);
            emitChatEvent('chat:done', { sessionId: followupSid });
            const followProj: any = followSession.project_id ? projectOrNoteLib(followSession.project_id) : null;
            sendFeishuResultCard(msg, text || '', { incomplete: meta?.incomplete, sid: followupSid, projectName: followProj ? followProj.name : '' });
          },
          onError: (err) => {
            feishuRunningSessions.delete(followupSid);
            emitChatEvent('chat:error', { sessionId: followupSid, text: String(err) });
            feishu.replyCard(msg, `处理出错: ${err}`, '❌ 错误');
          },
        });
        if (!ok) {
          feishuRunningSessions.delete(followupSid);
          clearPendingFollowup(msg.chatId);
          feishu.replyCard(msg, '原对话已不存在，请重新发送你的问题。', '⚠️ 无法接着问');
          return;
        }
        // 续聊成功 → 刷新滑动的 30 分钟窗口，接下来这条会话里可以继续直接追问
        stashPendingFollowup(msg.chatId, followupSid);
        feishu.replyCard(msg, buildFeishuAckText({ name: ackName }), '🤖 启航AI');
        return;
      }
    }

    // ===== 项目路由：统一走 feishu-router；多项目且无线索时先问，绝不静默落默认项目 =====
    // awaitingChoice：机器人刚问过「落哪个项目」→ 允许只回一个裸数字
    const awaitingChoice = isAwaitingChoice(msg.chatId);
    // 未指定项目时的默认目标 = 单笔记库（config.notesDir）→ 知识库 / 笔记库问答，不再弹项目选择卡片
    const noteLib = getNoteLibrary();
    const defaultProject = noteLib ? { id: noteLib.id, name: noteLib.name, dir: noteLib.dir, type: 'note', is_default: 1 } : null;
    const target = resolveFeishuTarget({ text: msg.text, chatId: msg.chatId, chatType: msg.chatType, db, awaitingChoice, defaultProject: defaultProject || undefined });
    // 候选 = 笔记库类项目 + 已登记的工作区（type='code'，真实代码目录）；只用于「/项目」显式选项目时的卡片
    const allProjects = listRoutingProjects(db);

    if (!allProjects.length && !defaultProject) {
      feishu.replyCard(msg, '⚠️ 请先在电脑端左侧导航的「Coding 工作区」页点「登记工作区」添加代码目录，配置完成后即可通过飞书派活。', '⚠️ 项目未配置');
      return;
    }

    if (needsProjectChoice(target, allProjects.length)) {
      // 只有 /项目 没写项目名（或项目名认不出来）才走到这里：正文暂存 → 用户点按钮或回序号 → 自动执行挂起的那条消息。
      // 普通提问（未点名项目）在路由层已默认落笔记库 / 知识库问答，不会弹卡片。
      // 会话绑定变成卡片上的默认选项「就用当前项目」；真正接着原会话聊的是结果卡片的「💬 接着问」按钮（continue_task）。
      if (!allProjects.length) {
        // 没有可选项目（只有默认笔记库）：直接按默认问答执行，不再问
        feishu.replyCard(msg, '当前没有可切换的工作区，普通提问会默认走笔记库 / 知识库问答；需要指定工作区请先在桌面端「Coding 工作区」页登记。', '📂 没有可选项目');
        return;
      }
      const pendingBody = String(target.cleanText || '').trim();
      // 图片消息（可能没有正文）也要挂起：用户选定项目后图片才能跟着执行
      if ((pendingBody || msgImages.length) && !/^\d{1,4}$/.test(pendingBody)) stashPendingBody(msg.chatId, pendingBody, msgImages);
      markAskedChoice(msg.chatId);
      const boundId = boundProjectId(db, msg.chatId);
      const boundProj = boundId ? projectOrNoteLib(boundId) : null;
      const hint = boundProj
        ? `继续用当前会话的项目「${boundProj.name}」，还是换一个？`
        : (target.isCommand ? '' : '这条消息里没有识别出项目，为避免落错地方，需要你指定一下：');
      feishu.replyCard(msg, buildProjectChoiceText(allProjects, hint), '📂 请选择项目', {
        buttons: buildProjectButtons(allProjects, {
          keepLabel: boundProj ? `就用当前项目「${boundProj.name}」` : '',
          keepId: boundProj ? boundProj.id : null,
        }),
        note: '点按钮直接选中；也可回复序号或「/项目 名称」',
      });
      return;
    }

    const feishuProject = target.project;
    const feishuProjectId = feishuProject.id;
    // 工作区（type='code'）：在真实代码目录里跑 pi——工作目录取本机存在的目录（跨设备路径以本机为准），
    // 提示词走项目口径（项目身份 + 项目记忆 / 蒸馏档案 / 未完结工单），与桌面「工作区问答」同一套
    const feishuWs = feishuProject.type === 'code' ? workspace.resolveChatProject(feishuProjectId) : null;
    if (feishuWs && (!feishuWs.ok || !feishuWs.cwd)) {
      feishu.replyCard(msg, `❌ ${feishuWs.error || '本机没有这个项目的目录，无法派活'}`, '⚠️ 项目目录不可用');
      return;
    }
    const projectDir = feishuWs && feishuWs.ok && feishuWs.cwd ? feishuWs.cwd : String(feishuProject.dir || '');
    clearAskedChoice(msg.chatId);   // 项目已确定，不再处于「等待选择」状态
    approver.clearDevActive(msg.chatId); // 显式切换/指定项目 = 退出远程开发续聊

    // 正文：命令里带了正文就用它；只给了「/项目 N」则执行上一条被挂起的消息（含随行图片）
    const stashed = msg.chatId ? takePendingBody(msg.chatId) : null;
    let bodyText = String(target.cleanText || '').trim();
    let turnImages: any[] = msgImages;
    if (!bodyText && stashed) {
      bodyText = String(stashed.text || '').trim();
      if (stashed.images && stashed.images.length) turnImages = stashed.images;
    }
    // 纯图片消息：给模型一个明确的指令行，图片本体随 runPi 的 images 传入
    if (!bodyText && turnImages.length) bodyText = '请查看这张图片，并结合项目上下文处理。';
    if (!bodyText) {
      // 纯项目切换命令且没有待执行正文 → 回一句确认绑定结果即可
      feishu.replyCard(
        msg,
        `✅ 当前会话的默认上下文已切换为项目「${feishuProject.name}」，后续消息会直接带着它执行，不用每次再选。`,
        '📂 项目已切换'
      );
      return;
    }

    // 显式选定项目 → 写入会话绑定，作为本会话的默认上下文（后续消息默认带出它，不再重复确认）
    if (target.explicit && target.isCommand && msg.chatId) {
      bindChatToProject(db, msg.chatId, msg.chatType, feishuProjectId);
      logger.info('[Feishu] session bound: chatId=%s project=%s', msg.chatId, feishuProject.name);
    }

    feishu.replyMessage(msg, buildFeishuAckText({ name: ackName }));

    // 会话化（2026-10-31）：飞书消息不再落 plan_tasks，直接落纯会话（source='feishu'），
    // 对话页合并展示并带「飞书」徽标；任务页从此只保留后台调度任务。
    const sessionId = 'feishu_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    // 工作区派活记成 mode='project'：会话挂在工作区上，并入 Coding 工作区页时间线，在对话页 / Coding 工作区页都能续聊
    db.chat.createSession(sessionId, feishuProjectId, bodyText.slice(0, 30), feishuWs ? 'project' : 'kb', 'pi', 'feishu', msg.chatId || '');
    db.chat.addMessage(sessionId, 'user', bodyText, 'general', turnImages.length ? turnImages : undefined);
    feishuRunningSessions.add(sessionId);
    activeSessionId = sessionId;
    logger.info(' SessionId: %s | project: %s (%s)', sessionId, feishuProject.name, feishuProjectId);

    const recordHint = /(记录|登记|新建).{0,16}(工单|需求|BUG)/.test(bodyText)
      ? '\n\n【记录要求】用户要求"记录/登记/新建 工单/需求/BUG"时，必须调用 insert_dataset_record 工具写入"项目工单"数据集（字段：项目、端、详细、优先级；一条工单一条记录），不要只写入笔记文件。'
      : '';
    // 检索由 agent 自己跑：用 bash（rg/find/grep）搜、用 read 读，直接对着项目目录操作。
    // 笔记库项目走 buildKbPrompt；工作区走项目口径 buildProjectPrompt（与桌面项目对话同一份）。
    // 工作区派活：与桌面工作区问答共用 buildProjectContext——自动检索本工作区相关历史对话片段注入提示词，
    // 参考记录随回答一起落库，Coding 工作区页点开这条回答时能看到并点开被参考的历史记录
    const projectCtx = feishuWs && feishuWs.workspace
      ? workspace.buildProjectContext(feishuWs.workspace, bodyText, projectDir, askerNote, { excludeSessionId: sessionId })
      : null;
    const projectRefs = projectCtx ? projectCtx.refs : [];
    const prompt = projectCtx
      ? projectCtx.prompt
      : buildKbPrompt(feishuProject.name, projectDir, bodyText, undefined, askerNote) + recordHint;
    const toolDefs: any[] = [];
    // 数据集工具按目标项目目录绑定、cwd 也用目标项目目录，两者必须与落库的 project_id 同源，
    // 否则会出现「会话记在项目 B、AI 却读写项目 A 目录」的跨项目错位。
    toolDefs.push(...(await buildDataToolDefs(projectDir)));
    if (feishuWs) {
      // 工作区派活 = 项目查询（只读梳理线索），只补只读的工单查询工具；建/改工单等写操作不在这里做
      const { buildTicketToolDefs } = require('./services/tools');
      const ticketDefs = await buildTicketToolDefs();
      toolDefs.push(...ticketDefs.filter((d: any) => d.name === 'query_tickets'));
    }
    // 同步广播 chat:* 事件：对话页按 sessionId 消费这组事件，
    // 飞书轮次在软件内实时流式可见（列表 ⏳、气泡滚动），无需任何 UI 专项代码。
    emitChatEvent('chat:status', { sessionId, text: `已接单（项目：${feishuProject.name}）` });
    await runPi({
      prompt,
      sessionId,
      cwd: projectDir || undefined,
      // 飞书 Bot 由设置页显式指定模型，避免飞书会话悄悄使用 pi 默认模型
      modelPattern: appConfig.getConfig('feishuModel') || undefined,
      customTools: toolDefs,
      images: turnImages.length ? turnImages : undefined,
      // 工作区派活是项目查询（查历史 / 梳理线索），只读模式禁掉 bash / edit / write；动手改代码走 «派发给其他智能体»
      readOnly: !!(feishuWs && feishuWs.workspace),
      // 不设超时（2026-10-31 用户决策）：300 秒硬超时会掐断活跃的长任务——
      // 曾把「查 4 个数据集 + 读笔记」任务干到一半的旁白当结果发出（[PiAgent] timeout 300000ms）。
      // 代价：模型限流(429)无限退避时会一直挂着，飞书端等不到回应；对话页列表会一直显示 ⏳。
      onDelta: (delta: string) => emitChatEvent('chat:delta', { sessionId, text: delta }),
      onTool: (toolEvent: any) => emitChatEvent('chat:tool', { sessionId, ...toolEvent }),
      onDone: (text, meta) => {
        logger.info('[Feishu] Sending card reply: "%s"', (text || '').slice(0, 200));
        feishuRunningSessions.delete(sessionId);
        if (text) {
          db.chat.addMessage(sessionId, 'assistant', text || '', 'general', undefined, undefined, undefined, projectRefs);
          // 底部标注归属项目 + 「💬 接着问」按钮：点后直接回复即可续聊这条对话，不再每条新开会话
          sendFeishuResultCard(msg, text || '', { incomplete: meta?.incomplete, sid: sessionId, projectName: feishuProject.name });
        }
        emitChatEvent('chat:done', { sessionId, refs: projectRefs });
      },
      onError: (e) => {
        logger.error('[Feishu] Chat error: %s', e);
        feishuRunningSessions.delete(sessionId);
        feishu.replyCard(msg, `处理出错: ${e}`, '❌ 错误');
        emitChatEvent('chat:error', { sessionId, text: String(e) });
      },
    });
  } catch (e) {
    logger.error('[Feishu] Handler exception: %s', e.message);
    feishu.replyCard(msg, `处理出错: ${e.message}`, '❌ 错误');
    // 会话创建之后才可能走到执行异常：把失败同步给对话页，别让气泡一直转
    if (activeSessionId) {
      feishuRunningSessions.delete(activeSessionId);
      emitChatEvent('chat:error', { sessionId: activeSessionId, text: String(e?.message || e) });
    }
  }
};

function startFeishu(configData) {
  appConfig.saveConfig({ feishuAppId: configData.app_id || '', feishuAppSecret: configData.app_secret || '' });
  feishu.start(configData, feishuMessageHandler);
  // 审批通道与雷达状态推送都以飞书为决策面/通知面：飞书起来了再挂
  if (approver.isEnabled()) {
    approver.start().catch((e: any) => logger.error('[Approver] 启动失败: %s', e?.message || e));
  }
  updateTrayMenu(getServicesStatus());
}

// ========== IPC Handlers ==========

// --- Knowledge Base（单笔记库：唯一根目录 config.notesDir） ---

/** 启动迁移（幂等）：
 *  ① 旧版多笔记库只保留默认笔记库目录，写入 config.notesDir 作为唯一根目录；
 *  ② 笔记库脱离 prj_projects：库身份落 config，删除旧 note 项目行（prj_projects 只留给工作区）。 */
function ensureNotesLibraryMigration() {
  if (!appConfig.getNotesDir()) {
    try {
      const legacy = (db.project.getDefault() || (db.project.list('note') as any[])[0]) as any;
      if (legacy && legacy.dir && fs.existsSync(legacy.dir)) {
        appConfig.setNotesDir(String(legacy.dir));
        logger.info('[Kb] 单笔记库迁移：沿用原默认笔记库目录 %s', legacy.dir);
      }
    } catch (e: any) { logger.warn('[Kb] 单笔记库迁移失败: %s', e?.message || e); }
  }
  try { migrateNoteLibraryFromProjects(); } catch (e: any) { logger.error('[Kb] 笔记库脱离 prj_projects 迁移失败: %s', e?.message || e); }
}

/** 切换单笔记库根目录：写入配置、铺布局、重建监听并回填 */
function applyNotesDir(dir: string): any {
  if (!dir) return { error: '请选择目录' };
  if (!fs.existsSync(dir)) return { error: '目录不存在' };
  const abs = path.resolve(dir);
  const prev = appConfig.getNotesDir();
  const same = !!prev && path.resolve(prev) === abs;
  if (same) return getNoteLibrary();
  appConfig.setNotesDir(abs);
  ensureNoteLayout();
  ensureSessionWatch();
  try { upgradeLegacySummaryNotes('换库'); } catch { /* 升级失败不阻断换库 */ }
  runNoteImport('换库');
  pageData.invalidateDigest();
  try { void kbIndex.syncNotes().catch(() => {}); } catch {}
  return getNoteLibrary();
}

ipcMain.handle('kb:getDir', () => getDefaultNoteRoot() || appConfig.getNotesDir() || '');

ipcMain.handle('kb:list', async () => {
  const lib = getNoteLibrary();
  if (!lib) return [];
  let docCount = 0;
  try {
    const stats = await pageData.getPerProject();
    docCount = Number(stats[0]?.docCount) || 0;
  } catch { /* 统计失败不影响列表 */ }
  return [{ ...lib, docCount, isDefault: true }];
});

ipcMain.handle('kb:add', () => ({ error: '单笔记库模式：请直接更换笔记库目录' }));

ipcMain.handle('kb:update', (_, { dir }) => {
  if (dir !== undefined && dir) return applyNotesDir(dir);
  return getNoteLibrary();
});

ipcMain.handle('kb:setDir', (_, { dir }) => applyNotesDir(String(dir || '')));

ipcMain.handle('kb:remove', () => ({ ok: false, error: '单笔记库模式不支持删除笔记库' }));

ipcMain.handle('kb:setDefault', () => ({ ok: true }));

ipcMain.handle('kb:getDefault', () => getNoteLibrary());
// 手动触发笔记库布局初始化（设置页入口）：建 qihang-work/ 目录树 + README/AGENTS + 旧位置迁移，幂等
ipcMain.handle('kb:ensureLayout', () => ensureNoteLayout());

// ========== 笔记库 → SQLite 记录补齐（2026-12-18）============
// 背景：笔记库里的 .md 文件与 SQLite 的索引/会话表可能对不上（文件在、记录没有）。
// 这里做两件事：① 先出缺口报告（只读，告诉用户差多少）；② 一键补齐：
//   - 笔记索引（kb_note_docs + kb_note_fts）：差量同步，只补磁盘有、索引表没有的；
//   - 会话正本（qihang-work/会话/*.md → radar.db 影子行）：走 note-import 管道回填。
// 会话回填由 worker 异步落库，因此补齐后再复查一次给出「补齐后」结果。
ipcMain.handle('kb:backfill', async () => {
  try {
    const notesBefore = kbIndex.reportIndexGap();
    const sessionsBefore = reportSessionGap();

    // 补齐：笔记索引差量同步（缺的文件会因无索引行而被写入）
    const index = await kbIndex.refreshIndex();
    // 补齐：会话文件 → radar.db 影子行（worker 异步）
    const imported = runNoteImport('手动补齐');
    await new Promise((r) => setTimeout(r, 1500));  // 等 worker 落库
    const notesAfter = kbIndex.reportIndexGap();
    const sessionsAfter = reportSessionGap();

    return {
      ok: true,
      before: {
        notes: notesBefore.missing.length,
        sessions: sessionsBefore.missing.length,
        noteFiles: notesBefore.missing.slice(0, 50).map((m) => `${m.project}/${m.rel}`),
        sessionFiles: sessionsBefore.missing.slice(0, 50).map((m) => m.file),
      },
      after: {
        notes: notesAfter.missing.length,
        sessions: sessionsAfter.missing.length,
      },
      index: { projects: index.projects, indexed: index.indexed, removed: index.removed, total: index.total },
      imported,
    };
  } catch (e: any) {
    logger.error('[KbBackfill] 补齐失败: %s', e?.message || e);
    return { ok: false, error: e?.message || String(e) };
  }
});
// 只看缺口不补齐（UI 打开时先探一下，避免用户盲点按钮）
ipcMain.handle('kb:gap', () => {
  try {
    const notes = kbIndex.reportIndexGap();
    const sessions = reportSessionGap();
    return {
      ok: true,
      notes: notes.missing.length,
      sessions: sessions.missing.length,
      total: notes.total,
      noteFiles: notes.missing.slice(0, 50).map((m) => `${m.project}/${m.rel}`),
      sessionFiles: sessions.missing.slice(0, 50).map((m) => m.file),
    };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});
ipcMain.handle('notes:tree', (_, { dir }) => {
  if (!dir || !fs.existsSync(dir)) return [];
  return listDir(dir);
});
ipcMain.handle('notes:treeChildren', (_, { dirPath }) => {
  return listDir(dirPath);
});
// ========== 笔记读写（编辑器用） ==========
/** 本地时间戳 yyyymmdd-HHmm（禁止 toISOString：会产生 UTC 日期） */
function noteLocalStamp(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}
function noteRand6(): string {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0');
}
/** 抓 markdown 里的本地图片引用（跳过外链/dataURL/越界路径） */
function extractImageRefs(md: string): string[] {
  const refs: string[] = [];
  const re = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    const rel = m[1];
    if (!rel) continue;
    if (/^(https?:|data:|mailto:)/i.test(rel)) continue;
    if (rel.includes('..')) continue;
    refs.push(rel);
  }
  return refs;
}
/** 把 md 里引用的本地图片读成 dataURL（渲染层无 Node 且 dev 下 file:// 被拦，只能这样预览） */
function readNoteAssets(rootDir: string, mdAbs: string, content: string): Record<string, string> {
  const assets: Record<string, string> = {};
  const mdDir = path.dirname(mdAbs);
  for (const rel of extractImageRefs(content)) {
    const clean = rel.replace(/^\.\//, '');
    const imgAbs = path.resolve(mdDir, clean);
    if (!imgAbs.startsWith(path.resolve(rootDir))) continue;
    try {
      const st = fs.statSync(imgAbs);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      const ext = path.extname(imgAbs).toLowerCase();
      const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' } as any)[ext];
      if (!mime) continue;
      assets[rel] = `data:${mime};base64,${fs.readFileSync(imgAbs).toString('base64')}`;
    } catch {}
  }
  return assets;
}

ipcMain.handle('notes:read', (_, { dir, filePath }) => {
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: '项目目录不存在' };
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(dir, filePath);
  if (!fullPath.startsWith(dir)) return { ok: false, error: '路径越权' };
  if (!fs.existsSync(fullPath)) return { ok: false, error: '文件不存在' };
  try {
    const buf = fs.readFileSync(fullPath);
    const header = buf.slice(0, 2048);
    if (header.includes(0)) return { ok: false, error: '二进制文件无法预览' };
    const content = buf.toString('utf-8');
    const isMd = /\.(md|markdown)$/i.test(fullPath);
    return {
      ok: true,
      content,
      filePath: fullPath,
      mtimeMs: fs.statSync(fullPath).mtimeMs,
      assets: isMd ? readNoteAssets(dir, fullPath, content) : {},
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('notes:write', (_, { dir, filePath, content, baseMtimeMs }) => {
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: '项目目录不存在' };
  if (!filePath) return { ok: false, error: '文件路径为空' };
  const abs = path.resolve(dir, filePath);
  if (!abs.startsWith(path.resolve(dir))) return { ok: false, error: '路径越权' };
  if (!/\.(md|markdown|txt)$/i.test(abs)) return { ok: false, error: '只能保存 Markdown / 文本文件' };
  try {
    if (fs.existsSync(abs)) {
      const st = fs.statSync(abs);
      // 并发保护：外部（Obsidian 等）改过就不覆盖
      if (baseMtimeMs && Math.abs(st.mtimeMs - Number(baseMtimeMs)) > 1) {
        return { ok: false, error: '文件已被外部修改，请刷新后再保存', currentMtimeMs: st.mtimeMs };
      }
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, String(content ?? ''), 'utf-8');
    // 笔记变了 → 待办提炼缓存作废
    pageData.invalidateDigest();
    // 保存即可搜：fs.watch 之外的双保险（异步分块同步，不挡保存响应）
    try { void kbIndex.syncNotes().catch(() => {}); } catch {}
    return { ok: true, mtimeMs: fs.statSync(abs).mtimeMs };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ========== 笔记文件管理：新建（笔记 / 文件夹）、重命名、删除（进回收站）、快速记笔记 ==========
ipcMain.handle('notes:create', (_, { dir, filePath, type, content }) => {
  const root = safeNoteAbs(dir, '');
  if (!root) return { ok: false, error: '笔记库目录不存在' };
  const abs = safeNoteAbs(dir, filePath);
  if (!abs || abs === root) return { ok: false, error: '路径无效或越权' };
  if (fs.existsSync(abs)) return { ok: false, error: '同名文件或文件夹已存在' };
  try {
    if (type === 'folder') {
      fs.mkdirSync(abs, { recursive: true });
    } else {
      if (!/\.(md|markdown|txt)$/i.test(abs)) return { ok: false, error: '笔记文件名需要 .md 后缀' };
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, String(content ?? ''), 'utf-8');
    }
    pageData.invalidateDigest();
    try { void kbIndex.syncNotes().catch(() => {}); } catch {}
    return { ok: true, relPath: toNoteRel(root, abs) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});

ipcMain.handle('notes:rename', (_, { dir, fromPath, toPath }) => {
  const root = safeNoteAbs(dir, '');
  if (!root) return { ok: false, error: '笔记库目录不存在' };
  const fromAbs = safeNoteAbs(dir, fromPath);
  const toAbs = safeNoteAbs(dir, toPath);
  if (!fromAbs || fromAbs === root) return { ok: false, error: '原路径无效或越权' };
  if (!toAbs || toAbs === root) return { ok: false, error: '新路径无效或越权' };
  if (!fs.existsSync(fromAbs)) return { ok: false, error: '原文件不存在' };
  if (fs.existsSync(toAbs) && toAbs !== fromAbs) return { ok: false, error: '目标位置已有同名文件或文件夹' };
  if (/\.(md|markdown)$/i.test(fromAbs) && !/\.(md|markdown|txt)$/i.test(toAbs)) {
    return { ok: false, error: '笔记文件名需要保留扩展名' };
  }
  try {
    fs.mkdirSync(path.dirname(toAbs), { recursive: true });
    fs.renameSync(fromAbs, toAbs);
    pageData.invalidateDigest();
    try { void kbIndex.syncNotes().catch(() => {}); } catch {}
    return { ok: true, relPath: toNoteRel(root, toAbs) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});

ipcMain.handle('notes:delete', async (_, { dir, filePath }) => {
  const root = safeNoteAbs(dir, '');
  if (!root) return { ok: false, error: '笔记库目录不存在' };
  const abs = safeNoteAbs(dir, filePath);
  if (!abs || abs === root) return { ok: false, error: '路径无效或越权' };
  if (!fs.existsSync(abs)) return { ok: false, error: '文件不存在' };
  try {
    try {
      await shell.trashItem(abs);
    } catch {
      fs.rmSync(abs, { recursive: true, force: true });
    }
    pageData.invalidateDigest();
    try { void kbIndex.syncNotes().catch(() => {}); } catch {}
    return { ok: true, relPath: toNoteRel(root, abs) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});

ipcMain.handle('notes:quickCapture', (_, { dir, mode, title, content, folder }) => {
  const result = quickCaptureNote(dir, { mode, title, content, folder });
  if (result.ok) {
    pageData.invalidateDigest();
    try { void kbIndex.syncNotes().catch(() => {}); } catch {}
  }
  return result;
});

// Agent 偏好记忆（笔记库根目录 Agent偏好.md，设置页编辑；注入在 generateWithPi 咽喉统一生效）
ipcMain.handle('prefs:get', () => {
  try { return agentPrefs.readForEdit(); } catch (e: any) { return { ok: false, error: e.message }; }
});
ipcMain.handle('prefs:save', (_, { content, baseMtimeMs }) => {
  try { return agentPrefs.saveForEdit(content, baseMtimeMs); } catch (e: any) { return { ok: false, error: e.message }; }
});

// 偏好自动沉淀草稿（设置页审阅：接受 → 追加进 Agent偏好.md；拒绝 → 记住不再重复提议）
ipcMain.handle('prefs:drafts:list', (_, { status } = {}) => {
  try { return { ok: true, drafts: prefDrafts.listDrafts(status) }; } catch (e: any) { return { ok: false, error: e.message }; }
});
ipcMain.handle('prefs:drafts:decide', (_, { id, decision, draft }) => {
  try { return prefDrafts.decideDraft(Number(id), decision === 'accepted' ? 'accepted' : 'rejected', draft); }
  catch (e: any) { return { ok: false, error: e.message }; }
});
ipcMain.handle('prefs:drafts:pendingCount', () => {
  try { return { ok: true, count: prefDrafts.pendingCount() }; } catch (e: any) { return { ok: false, error: e.message }; }
});

ipcMain.handle('notes:image:upload', (_, { dir, filePath, dataUrl }) => {
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: '项目目录不存在' };
  if (!filePath) return { ok: false, error: '文件路径为空' };
  const mdAbs = path.resolve(dir, filePath);
  if (!mdAbs.startsWith(path.resolve(dir))) return { ok: false, error: '路径越权' };
  const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(String(dataUrl || ''));
  if (!m) return { ok: false, error: '图片格式不对' };
  const mime = m[1];
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return { ok: false, error: '图片内容为空' };
  if (buf.length > 10 * 1024 * 1024) return { ok: false, error: '图片超过 10MB' };
  const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as any)[mime];
  if (!ext) return { ok: false, error: '只支持 png / jpg / webp / gif' };
  try {
    // 附件落在笔记同目录的 _附件/ 下（相对路径引用，换机器不断）
    const dirAtt = path.join(path.dirname(mdAbs), '_附件');
    fs.mkdirSync(dirAtt, { recursive: true });
    const name = `${noteLocalStamp()}-${noteRand6()}.${ext}`;
    fs.writeFileSync(path.join(dirAtt, name), buf);
    return { ok: true, relPath: `./_附件/${name}`, dataUrl: String(dataUrl) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});




ipcMain.handle('kb:search', async (_, { dir, query }) => {
  try {
    if (!query || !dir || !fs.existsSync(dir)) return [];

    const exts = new Set(['.md','.txt','.json','.csv','.js','.ts','.vue','.css','.py','.sh','.yml','.yaml','.toml']);
    const results: any[] = [];
    const maxResults = 10;

    function walk(dirPath) {
      if (results.length >= maxResults) return;
      try {
        for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
          if (results.length >= maxResults) return;
          if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== '.git') {
            walk(path.join(dirPath, entry.name));
          } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
            const fullPath = path.join(dirPath, entry.name);
            const relPath = path.relative(dir, fullPath);
            const content = fs.readFileSync(fullPath, 'utf-8');
            const lower = content.toLowerCase();
            const qLower = query.toLowerCase();
            if (lower.includes(qLower)) {
              const lines = content.split('\n');
              const matchLines: string[] = [];
              for (const line of lines) {
                if (matchLines.length >= 3) break;
                if (line.toLowerCase().includes(qLower)) {
                  matchLines.push(line);
                }
              }
              if (matchLines.length > 0) {
                results.push({
                  source: fullPath,
                  title: entry.name,
                  score: 1,
                  text: matchLines.join('\n'),
                  fullText: content,
                });
              }
            }
          }
        }
      } catch {}
    }
    walk(dir);
    return results.slice(0, maxResults);
  } catch {
    return [];
  }
});
// ---- 工单数据（tickets 专表，2026-11-21 起 datasetId 不再存在） ----
// 2026-12 起应用只保留工单（待办改由笔记库 md 复选框承担，见 todo-file.ts）
ipcMain.handle('ticket:data:list', () => ticketStore.list());
ipcMain.handle('ticket:data:create', (_, form) => ticketStore.create(form || {}));
ipcMain.handle('ticket:data:update', (_, { id, form }) => ticketStore.update(Number(id), form || {}));
ipcMain.handle('ticket:data:remove', (_, { id }) => ticketStore.remove(Number(id)));
ipcMain.handle('ticket:settings:get', () => ticketStore.getSettings());
ipcMain.handle('ticket:settings:save', (_, schema) => { ticketStore.saveSettings(schema); return true; });
// ---- 工单内容里的图片（Markdown 图文）：落笔记库 工单/_附件/，md 里存相对引用 ----
ipcMain.handle('ticket:image:upload', (_, { dataUrl }) => ticketNotes.uploadImage(dataUrl));
ipcMain.handle('ticket:readAssets', (_, { content }) => ticketNotes.readAssets(content));
ipcMain.handle('ticket:noteFile', (_, { id }) => ticketNotes.noteFileOf(Number(id)));
// ---- 原始需求（需求 → 工单 → 跟进；需求是 DB 实体，笔记库文件是原始素材） ----
ipcMain.handle('requirement:list', (_, opts) => requirementStore.listRequirements(opts || {}));
ipcMain.handle('requirement:get', (_, { id }) => requirementStore.getRequirement(Number(id)));
ipcMain.handle('requirement:create', (_, input) => requirementStore.createRequirement(input || {}));
ipcMain.handle('requirement:update', (_, { id, patch }) => requirementStore.updateRequirement(Number(id), patch || {}));
ipcMain.handle('requirement:remove', (_, { id }) => { requirementStore.removeRequirement(Number(id)); return true; });
// 闭环：AI 整理 → 拆工单（自动建单 + 自动分配）→ 撤销本批
ipcMain.handle('requirement:organize', (_, { id }) => requirementOrganizer.organizeRequirement(Number(id)));
ipcMain.handle('requirement:planTickets', (_, { id }) => requirementOrganizer.planAndCreateTickets(Number(id)));
ipcMain.handle('requirement:undoTickets', (_, { id }) => requirementOrganizer.undoTickets(Number(id)));
// 与工单同体：需求 = 「类型=需求」的工单，原始需求就是工单本身
ipcMain.handle('requirement:byTicket', (_, { ticketId }) => requirementOrganizer.stateByTicket(Number(ticketId)));
ipcMain.handle('requirement:organizeByTicket', (_, { ticketId }) => requirementOrganizer.organizeByTicket(Number(ticketId)));
ipcMain.handle('requirement:planByTicket', (_, { ticketId }) => requirementOrganizer.planByTicket(Number(ticketId)));
ipcMain.handle('requirement:undoByTicket', (_, { ticketId }) => requirementOrganizer.undoByTicket(Number(ticketId)));
// ---- 工单追踪：处理记录 + 工单↔待办联动（待办=类型'待办'的工单） ----
ipcMain.handle('ticket:log:list', (_, { recordId }) => tracker.listLogs(Number(recordId)));
ipcMain.handle('ticket:log:add', (_, { recordId, note }) => tracker.addManualLog(Number(recordId), String(note || '')));
ipcMain.handle('ticket:todo:list', (_, { recordId }) => tracker.listLinkedTodos(Number(recordId)));
ipcMain.handle('ticket:todo:counts', () => tracker.linkedCounts());
ipcMain.handle('ticket:todo:link', (_, { recordId, todoId }) => tracker.linkTodo(Number(recordId), Number(todoId)));
ipcMain.handle('ticket:todo:unlink', (_, { recordId, todoId }) => tracker.unlinkTodo(Number(recordId), Number(todoId)));
ipcMain.handle('ticket:todo:create', (_, { recordId, title, priority, scheduled_start }) =>
  tracker.createTodoForTicket(Number(recordId), { title, priority, scheduled_start }));
ipcMain.handle('ticket:todo:toggle', (_, { todoId, done }) => tracker.toggleLinkedTodo(Number(todoId), !!done));
// ---- 工单流转：处理人节点 + 节点时间轴 ----
ipcMain.handle('ticket:handler:list', () => ticketFlow.listHandlers());
ipcMain.handle('ticket:handler:add', (_, data) => ticketFlow.addHandler(data || {}));
ipcMain.handle('ticket:handler:update', (_, { id, data }) => ticketFlow.updateHandler(Number(id), data || {}));
ipcMain.handle('ticket:handler:remove', (_, { id }) => ticketFlow.removeHandler(Number(id)));

// ---- 用户管理（统一用户：飞书身份 + 工单处理人 + 角色） ----
ipcMain.handle('users:list', () => userStore.listUsers());
ipcMain.handle('users:add', (_, data) => userStore.addUser(data || {}));
ipcMain.handle('users:update', (_, { id, data }) => userStore.updateUser(Number(id), data || {}));
ipcMain.handle('users:remove', (_, { id }) => userStore.removeUser(Number(id)));
ipcMain.handle('ticket:flowNodes:list', (_, { recordId }) => ticketFlow.listFlowNodes(Number(recordId)));

// --- Backup / Restore ---
ipcMain.handle('backup:create', async (_, { dir }) => {
  try { return { ok: true, ...(await backup.createBackup(dir || undefined)) }; }
  catch (e: any) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});
ipcMain.handle('backup:list', () => backup.listBackups());
ipcMain.handle('backup:restore', async (_, { file }) => backup.restoreFromBackup(file || ''));
ipcMain.handle('backup:prune', async (_, { retention }) => {
  try { return { ok: true, removed: backup.pruneBackups(retention || 30) }; }
  catch (e: any) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});
ipcMain.handle('backup:auto:set', (_, { enabled }) => {
  appConfig.saveConfig({ autoBackupEnabled: enabled ? '1' : '0' });
  if (enabled) backup.startAutoBackup(); else backup.stopAutoBackup();
  return { ok: true, enabled: !!enabled };
});
ipcMain.handle('backup:auto:status', () => ({
  enabled: backup.isAutoBackupEnabled(),
  retention: backup.getAutoRetention(),
  dir: backup.getBackupDir(),
}));
ipcMain.handle('backup:setDir', (_, { dir }) => {
  try {
    backup.setBackupDir(dir || '');
    return { ok: true, dir: backup.getBackupDir() };
  } catch (e: any) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});
ipcMain.handle('backup:pickDir', async () => {
  const res = await dialog.showOpenDialog(mainWindow!, {
    title: '选择备份目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
});
ipcMain.handle('backup:pickFile', async () => {
  const res = await dialog.showOpenDialog(mainWindow!, {
    title: '选择备份文件',
    properties: ['openFile'],
    filters: [{ name: '备份文件', extensions: ['db'] }],
  });
  return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
});
ipcMain.handle('backup:deleteFile', async (_, { file }) => {
  try {
    const homeBackupDir = backup.getBackupDir();
    const normalized = path.resolve(file || '');
    if (!normalized.startsWith(homeBackupDir)) return { ok: false, error: '只允许删除备份目录内的文件' };
    if (fs.existsSync(normalized)) fs.unlinkSync(normalized);
    return { ok: true };
  } catch (e: any) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});
ipcMain.handle('backup:openDir', async (_, { dir }) => {
  try {
    const d = dir || backup.getBackupDir();
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    const { shell } = require('electron');
    shell.openPath(d);
    return { ok: true };
  } catch (e: any) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});


// --- Chat / Orchestrator ---
/**
 * 一轮对话的执行核心。
 * emit 决定这轮的增量事件播给谁（桌面窗口当场演出来）。
 */
async function runChatTurn(
  { question, sessionId, projectDir, images, agent, modelName, mcpServerId, outputTarget }:
    { question: string; sessionId?: string; projectDir?: string; images?: any[]; agent?: string; modelName?: string; mcpServerId?: string; outputTarget?: string },
  emit: (channel: string, data: any) => void,
) {
  const sid = sessionId || 'session_' + Date.now();
  const activeAgent = agent || 'general';
  // 输出到笔记库模式（2026-12-18 对话与任务合并）：传了 outputTarget（可为空串=自动路径）时，本轮结果落盘到笔记库
  const outputMode = typeof outputTarget === 'string';
  // MCP 专属对话：会话 id 约定 mcpchat_<serverId>，前端也可显式传 mcpServerId
  const scopedServerId = String(mcpServerId || (sid.startsWith('mcpchat_') ? sid.slice('mcpchat_'.length) : '')).trim();
  const scopedServer = scopedServerId ? mcpManager.listServers().find(s => s.id === scopedServerId) : undefined;
  try {
    db.chat.createSession(
      sid, null,
      scopedServer ? `${scopedServer.name || scopedServer.url} · MCP 对话` : null,
      'general', activeAgent, scopedServer ? 'mcp' : 'ui',
    );
    // 已存在会话幂等返回，这里补读一次拿到真实 mode / project（飞书会话为 kb）
    const sessionRow = db.chat.getSession(sid);

    const existing = db.chat.messages(sid);
    if (existing.length === 0 && !scopedServer) {
      const title = question.length > 30 ? question.slice(0, 30) + '...' : question;
      db.chat.updateSessionTitle(sid, title);
    }

    db.chat.addMessage(sid, 'user', question, activeAgent, images);

    // 「项目对话」：会话挂在 type='code' 工作区上（prj_sessions.mode='project'）。
    // 工作目录以落库的 project_id 为准，不信客户端传来的 projectDir——
    // 与飞书派活同一原则：会话记在哪个项目，AI 就在哪个项目的代码目录里干活。
    const wsChat = sessionRow ? workspace.resolveChatProject(sessionRow.project_id) : null;
    if (wsChat) {
      if (!wsChat.ok || !wsChat.cwd) {
        const tip = `❌ ${wsChat.error || '无法发起项目对话'}`;
        db.chat.addMessage(sid, 'assistant', tip, activeAgent);
        emit('chat:delta', { sessionId: sid, text: tip });
        emit('chat:done', { sessionId: sid });
        return;
      }
      projectDir = wsChat.cwd;
    }

    // ===== 项目前置检查 =====
    // 查询事务/笔记/记录等本地知识类问题，若未添加项目则先引导用户配置，不再调用 AI
    if (!scopedServer && !wsChat && isKBQuery(question) && !getDefaultNoteRoot()) {
      emit('chat:status', { sessionId: sid, text: '需要项目支持...' });
      const guide = [
        '🤖 我需要先添加一个本地项目目录，才能查询这类本地知识/事务类内容。',
        '',
        '当前尚未添加任何项目，请先完成以下设置：',
        '',
        '1️⃣ 点击左侧「⚙️ 设置」进入设置页',
        '2️⃣ 在「📁 项目」中添加目录并保存',
        '',
        '配置完成后，再问我一次相同的问题就能正常查询啦。',
      ].join('\n');
      emit('chat:delta', { sessionId: sid, text: guide });
      emit('chat:done', { sessionId: sid });
      db.chat.addMessage(sid, 'assistant', guide, activeAgent);
      return;
    }

    // ===== AI 引擎 =====
    emit('chat:status', { sessionId: sid, text: 'AI 正在分析问题...' });
    let reply = '';
    let thinking = '';
    let turnRefs: any[] = [];
    const turnStart = Date.now();

    // 收尾落库：思考过程与正文一起入库并随 chat:done 通告，移动端历史/实时才都有；
    // 推理型模型（如 sensenova flash-lite）偶尔把结论全写进思考、正文只吐换行，
    // 空白回复不落库，改成一条可操作的提示，桌面/移动端/库里三处看到的才一致
    const settleReply = (savedRel = '') => {
      if (reply.trim()) {
        if (savedRel) reply += `\n\n> 📄 已输出到笔记库：\`${savedRel}\``;
        db.chat.addMessage(sid, 'assistant', reply, activeAgent, undefined, thinking, Date.now() - turnStart, turnRefs);
        return;
      }
      reply = '⚠️ 模型这一轮没有输出正文（结论都留在了思考过程里）。请重试一次，或在输入框下方换一个模型。';
      db.chat.addMessage(sid, 'assistant', reply, activeAgent, undefined, thinking, Date.now() - turnStart, turnRefs);
      emit('chat:delta', { sessionId: sid, text: reply });
    };

    // pi agent 引擎
    // 注入本地工具：数据集查询/项目文件读取/外网搜索（按会话上下文）
    const isProjectQuery = !!(wsChat && wsChat.ok && wsChat.workspace);
    const toolDefs: any[] = [];
    if (projectDir) {
      toolDefs.push(...(await buildDataToolDefs(projectDir)));
    }
    // 工单工具：桌面对话也能建/查/改工单（与飞书通道同一套，写入都走钩子链）。
    // MCP 专属对话除外——那里只允许所选 MCP 服务暴露的工具。
    if (!scopedServer) {
      const { buildTicketToolDefs, buildReportToolDefs } = require('./services/tools');
      const ticketDefs = await buildTicketToolDefs();
      // 项目查询只允许查工单；建/改工单等写操作不下放
      toolDefs.push(...(isProjectQuery ? ticketDefs.filter((d: any) => d.name === 'query_tickets') : ticketDefs));
      // 输出到笔记库模式补齐报告/任务类工具（与定时任务同一套口径）
      if (outputMode) toolDefs.push(...(await buildReportToolDefs(undefined)));
    }

    // 项目库会话（mode='kb'，飞书来源）在软件内续聊时，与飞书侧同一份提示词骨架：
    // pi 会话文件每轮只带本轮 prompt，上一轮的项目路径/AGENTS.md 约束不会自动延续
    let turnPrompt = question;
    if (wsChat && wsChat.ok && wsChat.workspace) {
      // 项目对话：工作目录是真实代码目录，提示词带上项目身份、项目记忆 / 档案 / 工单，
      // 以及系统自动检索出的本项目相关历史对话片段（参考记录随回答落库并返回前端）
      const ctx = workspace.buildProjectContext(wsChat.workspace, question, projectDir, undefined, { excludeSessionId: sid, mode: 'query' });
      turnPrompt = ctx.prompt;
      turnRefs = ctx.refs || [];
    } else if (sessionRow && sessionRow.mode === 'kb' && projectDir) {
      const proj = Number.isFinite(Number(sessionRow.project_id)) ? projectOrNoteLib(sessionRow.project_id) : null;
      turnPrompt = buildKbPrompt((proj && proj.name) || '', projectDir, question);
    }
    // 输出到笔记库：要求直接输出可落盘的最终成果（系统负责写盘，模型不必再自己建文件）
    if (outputMode && !scopedServer) {
      turnPrompt += '\n\n【输出要求】本次回复的最终结果会自动保存到笔记库。请直接输出完整、可直接作为笔记阅读的 Markdown 成果，不要输出寒暄、过程说明或"数据来源"等前缀；如涉及查资料或笔记内容，可先用可用工具查询再作答。';
      if (String(outputTarget || '').trim()) turnPrompt += `\n目标笔记路径（相对笔记库）：${String(outputTarget).trim()}`;
    }
    // MCP 页面专属对话：只允许调用所选 MCP 服务的工具，其它工具一律不用
    if (scopedServer) {
      turnPrompt = [
        `你正在「MCP 服务对话」中，本会话只允许调用 MCP 服务「${scopedServer.name || scopedServer.url}」暴露的工具。`,
        '不要调用其它 MCP 服务、本机知识库、文件读写、命令执行等任何工具，也不要读取或修改本地文件。',
        '如果用户问题与该服务的数据查询无关，直接说明本对话仅用于该服务的数据查询，并给出一个可查询的示例。',
        '',
        `用户问题：${question}`,
      ].join('\n');
    }

    const modelPattern = piModelPattern(modelName);
    await runPi({
      prompt: turnPrompt,
      sessionId: sid,
      cwd: projectDir || undefined,
      modelPattern,
      images,
      customTools: toolDefs,
      // 项目对话 = 项目查询：只读梳理历史与线索，不直接改代码（动手改代码走派发给其他智能体）
      readOnly: isProjectQuery,
      mcpServerIds: scopedServer ? [scopedServer.id] : undefined,
      onDelta: (delta) => {
        reply += delta;
        emit('chat:delta', { sessionId: sid, text: delta });
      },
      onThinking: (t) => {
        thinking += t;
        emit('chat:thinking', { sessionId: sid, text: t });
      },
      onTool: (toolEvent) => emit('chat:tool', { sessionId: sid, ...toolEvent }),
      onDone: (finalText?: string) => {
        if (finalText && !reply.trim()) reply = String(finalText).trim();
        let savedRel = '';
        if (outputMode && reply.trim()) {
          let outTitle = String((sessionRow && sessionRow.title) || '').trim();
          if (!outTitle || outTitle === '新对话' || outTitle === '新任务') outTitle = question.slice(0, 30);
          const ts = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
          savedRel = saveResultToNote({
            title: outTitle,
            result: reply,
            outputTarget: outputTarget,
            header: `> 输出时间：${ts} · 来源：AI 对话\n\n`,
          });
        }
        settleReply(savedRel);
        emit('chat:done', { sessionId: sid, durationMs: Date.now() - turnStart, refs: turnRefs });
        if (savedRel) emit('chat:note-saved', { sessionId: sid, relPath: savedRel });
        // 偏好自动沉淀：回合收口后后台判断是否值得沉淀偏好（fire-and-forget，fail-open 绝不阻塞）
        if (!scopedServer) {
          try { prefDrafts.maybeDraftFromChat(sid, question, reply); } catch {}
        }
      },
      onError: (err) => emit('chat:error', { sessionId: sid, text: err }),
    });
  } catch (err: any) {
    emit('chat:error', { sessionId: sid, text: err.message });
  }
}
ipcMain.handle('chat:send', (_, payload) => runChatTurn(payload, emitChatEvent));
ipcMain.handle('chat:session:create', (_, { id, projectId, title, mode, source, agent }) => {
  const sid = id || 'chat_' + Date.now();
  const row = db.chat.createSession(sid, projectId, title, mode || 'general', agent, source || 'ui');
  return row;
});
ipcMain.handle('chat:session:list', (_, { projectId } = {}) => db.chat.sessions(projectId));
ipcMain.handle('chat:session:listByProject', (_, { projectId }) => db.chat.sessions(projectId));
ipcMain.handle('chat:session:listBySource', (_, { source, projectId }) => db.chat.sessionsBySource(source, projectId));
ipcMain.handle('chat:session:updateAgent', (_, { sessionId, agent }) => {
  db.chat.updateSessionAgent(sessionId, agent);
});
ipcMain.handle('chat:session:updateProject', (_, { sessionId, projectId }) => {
  const n = (projectId === null || projectId === undefined || projectId === '') ? NaN : Number(projectId);
  if (!Number.isFinite(n) && projectId !== null && projectId !== undefined && projectId !== '') {
    return { ok: false, error: '无效的项目 ID' };
  }
  db.chat.updateSessionProject(sessionId, Number.isFinite(n) ? Math.trunc(n) : null);
  // 工作目录换了：丢掉缓存的 pi 会话，下一轮按新目录重建（历史仍从 jsonl 续上）
  resetPiSession(sessionId);
  return { ok: true };
});
ipcMain.handle('chat:session:messages', (_, { sessionId }) => db.chat.messages(sessionId));
ipcMain.handle('chat:session:delete', (_, { sessionId }) => {
  db.chat.deleteSession(sessionId);
});
ipcMain.handle('chat:session:updateTitle', (_, { sessionId, title }) => {
  db.chat.updateSessionTitle(sessionId, title);
});

/** 一轮对话的广播：桌面窗口演一遍，同时推给在线手机 */
function emitChatEvent(channel: string, data: any): void {
  sendToRenderer(channel, data);
  broadcastMobileEvent(channel, data);
}

// ========== 移动端本机网关 ==========

/** 移动端发来消息：桌面即时补气泡 + 系统通知 */
function announceMobileMessage(sessionId: string, title: string, text: string): void {
  sendToRenderer('chat:remote', { sessionId, title, text });
  const preview = String(text || '').replace(/\s+/g, ' ').trim();
  notify(
    `📱 移动端消息 · ${title || '新对话'}`,
    preview.length > 60 ? preview.slice(0, 60) + '…' : preview,
    () => {
      showWindow();
      sendToRenderer('nav:open-session', { sessionId });
    },
  );
}

function startMobileGatewayFromConfig() {
  const port = Number(appConfig.getConfig('mobilePort')) || 8791;
  return startMobileGateway(port, {
    runTurn: (payload) => runChatTurn(payload, emitChatEvent),
    notifyDesktop: announceMobileMessage,
  });
}

ipcMain.handle('mobile:status', () => mobileGatewayStatus());
ipcMain.handle('mobile:pair-code', () => requestMobilePairCode());
ipcMain.handle('mobile:set-enabled', async (_, { enabled, port }) => {
  try {
    const on = enabled === true || String(enabled) === '1';
    const p = Math.trunc(Number(port)) || 8791;
    appConfig.saveConfig({ mobileEnabled: on ? '1' : '0', mobilePort: String(p) });
    if (on) {
      const r = await startMobileGatewayFromConfig();
      if (!r.ok) return { ok: false, error: r.error || '启动失败', status: mobileGatewayStatus() };
    } else {
      await stopMobileGateway();
    }
    return { ok: true, status: mobileGatewayStatus() };
  } catch (e: any) {
    return { ok: false, error: e?.message ? e.message : String(e), status: mobileGatewayStatus() };
  }
});

function frpcFullStatus() {
  return {
    ...frpcStatus(),
    enabled: appConfig.getConfig('frpcEnabled') === '1',
    ...resolveFrpcPaths(),
  };
}

async function applyFrpcSettings(enabled: boolean, binPath: string, configPath: string) {
  appConfig.saveConfig({
    frpcEnabled: enabled ? '1' : '0',
    frpcPath: binPath,
    frpcConfigPath: configPath,
  });
  if (!enabled) {
    await stopFrpc();
    return { ok: true, status: frpcFullStatus() };
  }
  const r = await restartFrpc(resolveFrpcPaths());
  return { ok: r.ok, error: r.error, status: frpcFullStatus() };
}

ipcMain.handle('frpc:status', () => frpcFullStatus());
ipcMain.handle('frpc:set', async (_, payload) => {
  try {
    return await applyFrpcSettings(
      payload?.enabled === true || String(payload?.enabled) === '1',
      String(payload?.binPath || '').trim(),
      String(payload?.configPath || '').trim(),
    );
  } catch (e: any) {
    return { ok: false, error: e?.message ? e.message : String(e), status: frpcFullStatus() };
  }
});

// --- Agent Radar（智能体雷达：监控本机其他 AI 工具 + 会话对话本地沉淀） ---
ipcMain.handle('radar:status', () => agentRadar.status());
ipcMain.handle('radar:set-enabled', async (_, { enabled }) => {
  try {
    const on = enabled === true || String(enabled) === '1';
    appConfig.saveConfig({ agentRadarEnabled: on ? '1' : '0' });
    if (on) await agentRadar.start();
    else await agentRadar.stop();
    updateTrayMenu(getServicesStatus());
    return { ok: true, status: agentRadar.status() };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), status: agentRadar.status() };
  }
});
ipcMain.handle('radar:scan-now', async () => {
  try {
    const started = agentRadar.isRunning() || agentRadar.isEnabled();
    if (!agentRadar.isRunning() && agentRadar.isEnabled()) await agentRadar.start();
    const ok = await agentRadar.scanNow();
    return { ok, skipped: !started, round: agentRadar.roundStat() };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('radar:tool-stats', () => agentRadar.toolStats());
ipcMain.handle('radar:brief', (_, force, model) => requestBrief(force === true, typeof model === 'string' && model ? model : undefined));
ipcMain.handle('radar:briefStatus', () => getBriefStatus());
ipcMain.handle('radar:briefCounts', (_, force) => getBriefCounts(force === true));
ipcMain.handle('radar:dashboard', () => agentRadar.dashboard());
// 断点续接卡片：每个项目最近一轮定稿，解析「结果与遗留」（今天页雷达区展示）
ipcMain.handle('radar:resume', () => resumeCards(8));
// 用量统计（近 N 天每日/工具/时段分布，纯 SQL 零 AI）
ipcMain.handle('radar:usage', (_, days) => agentRadar.usageStats(Number(days) || 14));
// 项目记忆蒸馏（手动触发）：忽略去重游标全部重蒸，落盘笔记库「AI活动/项目/」
ipcMain.handle('radar:memory-distill', async () => distillProjectsManual());
// 知识库页 / 首页速查：按意图检索（笔记 / 外部 AI 会话 / 轮次定稿三路聚合，全部限定在识别出的项目 + 时间范围内）
// opts = 筛选 chip 的覆盖（用户在界面上改过项目 / 时间以界面为准）
ipcMain.handle('knowledge:search', (_, payload: any) => {
  const q = typeof payload === 'string' ? payload : payload?.q;
  return knowledgeSearch(String(q || ''), sanitizeQueryOverride(payload?.opts));
});

ipcMain.handle('knowledge:memory-list', () => listProjectMemories());

// MCP 项目记忆（qihang-work/项目记忆/）：知识库页手动补充 / 蒸馏记忆（AI 出草稿，人工审阅后写入）
ipcMain.handle('memory:entry-add', (_, { project, name, content, agent }) => {
  try {
    return { ok: true, message: addProjectEntryByName(String(project || ''), String(name || ''), String(content || ''), String(agent || '工作台')) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});
ipcMain.handle('memory:distill', async (_, { project }) => {
  try { return await distillProjectMemoryDraft(String(project || '')); }
  catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
});
ipcMain.handle('radar:sessions', (_, { tool, q, page, pageSize }) => {
  try {
    if (q && String(q).trim()) {
      const rows = agentRadar.findSessions(String(q).trim());
      return { ok: true, rows, total: rows.length };
    }
    return { ok: true, ...agentRadar.listSessions({ tool, page, pageSize }) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rows: [], total: 0 };
  }
});
ipcMain.handle('radar:messages', (_, { tool, sessionId }) => {
  try {
    return { ok: true, rows: agentRadar.getMessages(String(tool || ''), String(sessionId || '')) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rows: [] };
  }
});
ipcMain.handle('radar:state-events', (_, { tool, sessionId }) => {
  try {
    return { ok: true, rows: agentRadar.stateEvents(String(tool || ''), String(sessionId || '')) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rows: [] };
  }
});
ipcMain.handle('radar:session-info', (_, { tool, sessionId }) => {
  try {
    const t = String(tool || ''), sid = String(sessionId || '');
    // 摘要内容直接读笔记库正本 md（有摘要正本时以 md 为准；会话消息数/存档终稿等元信息仍可取自本机 radar.db）
    const noteInfo = findSummaryNote(t, sid);
    const dbInfo = agentRadar.sessionInfo(t, sid);
    if (noteInfo) {
      const merged: any = {
        ...(dbInfo || {}),
        ...noteInfo,
        title: noteInfo.title || String((dbInfo && dbInfo.title) || ''),
        projectDir: noteInfo.projectDir || String((dbInfo && dbInfo.projectDir) || ''),
        messageCount: (dbInfo && dbInfo.messageCount != null) ? dbInfo.messageCount : 0,
        archiveSummary: (dbInfo && dbInfo.archiveSummary) || '',
        frozen: (dbInfo && dbInfo.frozen) || 0,
        muted: (dbInfo && dbInfo.muted) || 0,
        valueScore: (dbInfo && dbInfo.valueScore) || 0,
      };
      return { ok: true, info: merged };
    }
    return { ok: true, info: dbInfo };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), info: null };
  }
});
ipcMain.handle('radar:summaries', (_, opts) => {
  try {
    const q = {
      tool: opts?.tool ? String(opts.tool) : undefined,
      q: opts?.q ? String(opts.q) : undefined,
      category: opts?.category ? String(opts.category) : undefined,
      date: opts?.date ? String(opts.date) : undefined,
      page: Number(opts?.page) || 1,
      pageSize: Number(opts?.pageSize) || 50,
    };
    // 摘要列表直接加载笔记库正本 md（不查 SQLite）；没有笔记库时才退回 radar.db
    return { ok: true, ...(hasSummaryNotesDir() ? summariesFromNotes(q) : agentRadar.summaries(q)) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rows: [], total: 0 };
  }
});
ipcMain.handle('radar:summary-dates', (_, opts) => {
  try {
    const o = { tool: opts?.tool ? String(opts.tool) : undefined };
    return { ok: true, dates: hasSummaryNotesDir() ? summaryDateCountsFromNotes(o) : agentRadar.summaryDateCounts(o) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), dates: [] };
  }
});
ipcMain.handle('radar:unfreeze', (_, { tool, sessionId }) => {
  try {
    return { ok: agentRadar.unfreeze(String(tool || ''), String(sessionId || '')) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 手动存档（冻结）：写标记 + 即时入队 AI 摘要（存档才摘要）
ipcMain.handle('radar:freeze', (_, { tool, sessionId }) => {
  try {
    const ok = agentRadar.freeze(String(tool || ''), String(sessionId || ''));
    if (ok) requestDigest(String(tool || ''), String(sessionId || ''));
    return { ok };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('radar:search', (_, { q, limit }) => {
  try {
    return { ok: true, rows: agentRadar.searchMessages(String(q || ''), Math.min(Number(limit) || 50, 200)) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rows: [] };
  }
});
// 问雷达：检索已采集对话 → AI 汇总回答（一次性轻量调用，无命中不调 AI）；model 可选，缺省用 pi 默认模型
// opts = 筛选 chip 的覆盖，与 knowledge:search 同一口径（保证 AI 汇总与本地结果范围一致）
ipcMain.handle('radar:ask', async (_, { question, model, opts }) => {
  try {
    return { ok: true, ...(await askRadar(String(question || ''), typeof model === 'string' ? model : undefined, sanitizeQueryOverride(opts))) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), refs: [] };
  }
});
// 存量补摘要：把高价值但没摘要的历史会话全部排队提炼（雷达页手动触发）
ipcMain.handle('radar:digest-backfill', () => {
  try {
    return { ok: true, count: backfillSummaries() };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), count: 0 };
  }
});
// 手动强制重摘（详情页「重新生成摘要」）：免门槛直接全文重摘
ipcMain.handle('radar:summary-regen', (_, { tool, sessionId }) => {
  try {
    requestDigestForce(String(tool || ''), String(sessionId || ''));
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 批量强制重摘（摘要视图按筛选范围）：命中的摘要会话逐条免门槛全文重摘
ipcMain.handle('radar:summary-regen-batch', (_, opts) => {
  try {
    const count = requestDigestForceBatch({
      tool: opts?.tool ? String(opts.tool) : undefined,
      q: opts?.q ? String(opts.q) : undefined,
      category: opts?.category ? String(opts.category) : undefined,
      date: opts?.date ? String(opts.date) : undefined,
    });
    return { ok: true, count };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), count: 0 };
  }
});
// 摘要落盘文件定位（摘要详情/会话详情「打开摘要文件」）：按会话短 id 找正本文件，跳笔记打开
ipcMain.handle('radar:summary-note-file', (_, { sessionId }) => {
  try {
    const hit = findSummaryNoteFile(String(sessionId || ''));
    if (!hit) return { ok: false, error: '还没有生成摘要文件（会话收口定稿后自动生成；也可在摘要列表点「批量重摘」强制生成）' };
    const lib = getNoteLibrary();
    return { ok: true, rel: hit.rel, fileName: hit.fileName, libId: lib?.id ?? null };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 无价值标记写回（详情页「标记无价值」）：muted=1 退出摘要队列与检索面，可随时取消
ipcMain.handle('radar:set-muted', (_, { tool, sessionId, muted }) => {
  try {
    const ok = agentRadar.setMuted(String(tool || ''), String(sessionId || ''), muted === true);
    return { ok, error: ok ? undefined : '雷达服务未运行，稍后重试' };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 本周开发动态（周报）：聚合本周高价值会话摘要 → AI 汇总 → 落盘笔记库「AI活动/周报/」
ipcMain.handle('radar:weekly', (_, force, model) => {
  try {
    return getWeekly(force === true, typeof model === 'string' ? model : undefined);
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 雷达详情页/通知栈「插入对话」：把追问文本按 sessionId 暂存，由外部 agent 的扩展/插件取走注入原会话
// （pi → pi-approver-gate /api/hooks/pi-followup；dsh → dsh-approver 插件；claude → claude-stop 挂起快速通道；
//  opencode → qihang-gate 插件 /api/hooks/opencode-followup，取走后 session.prompt 注入原会话）
ipcMain.handle('radar:followup', (_, { tool, sessionId, text }) => {
  const sid = String(sessionId || '').trim();
  const body = String(text || '').trim();
  // 雷达工具枚举是 'claude-code'，审批通道用 'claude'：这里统一映射，别处新增入口也不用各自转换
  const rawTool = String(tool || '');
  const toolName = rawTool === 'claude-code' ? 'claude' : rawTool;
  if (!['pi', 'dsh', 'claude', 'opencode'].includes(toolName)) {
    return { ok: false, error: '该工具暂不支持插入对话（仅 pi / DSH / Claude Code / OpenCode 外部会话）' };
  }
  if (!sid || !body) return { ok: false, error: '需要 sessionId 和消息内容' };
  // claude 没有常驻长轮询：只有会话正挂在 claude-stop 上等追问（快速通道窗口内）时，
  // 暂存才会被取走、经 decision:block 注回原终端执行。窗口外不接管、不新建会话，
  // 直接提示回终端继续（工作台接管会产生第二份会话，与「在原窗口继续」的预期相反）。
  if (toolName === 'claude' && !approver.isQuickPoller(sid)) {
    return { ok: false, error: '终端会话已不在等待窗口，请回到原 Claude Code 窗口继续输入' };
  }
  try {
    // 受管会话（工作台托管，sessionId 是本进程 id）直接续跑，stash 没人会取走；
    // 外部会话按 agent 分流：暂存由扩展/插件长轮询取走注入原会话
    const managed = approver.managedSessionPrompt(sid, body);
    if (managed.managed) {
      if (!managed.ok) return { ok: false, error: managed.error };
      logger.info('[Radar] 追问已注入受管会话: session=%s %s字', sid.slice(0, 24), body.length);
      return { ok: true, managed: true };
    }
    stashFollowup(sid, body.slice(0, 4000));
    logger.info('[Radar] 追问已暂存: tool=%s session=%s %s字', toolName, sid.slice(0, 24), body.length);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// --- 审批通道（electron/approval/） ---
ipcMain.handle('approver:status', () => approver.status());
ipcMain.handle('approver:chats', async () => {
  if (!feishu.isRunning()) return { ok: false, error: '飞书 Bot 未启动', chats: [] };
  return { ok: true, chats: await feishu.listChats() };
});
// 配置保存后调用：按当前配置即时启停（雷达通知开关在 flush 时实时读，无需处理）
ipcMain.handle('approver:apply', async () => {
  try {
    if (approver.isEnabled() && feishu.isRunning()) {
      await approver.start();
    } else {
      await approver.stop();
    }
    // 开关变化即时同步磁盘上的 hooks/插件（关闭时即使审批通道没启动也移除旧部署）
    approver.applyExternalHooksSetting();
    return { ok: true, ...approver.status() };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e), ...approver.status() };
  }
});

// 审批与托管会话事件：审批挂起/决策、会话状态、转录增量实时推给桌面（运行窗口 / 审批面板）；
// 手机端只收审批与回合收口通知，转录增量不广播（避免高频刷 SSE）
ipcMain.handle('approver:pending', () => approver.listPending());
ipcMain.handle('approver:sessions', () => approver.listSessions());
ipcMain.handle('approver:session:prompt', (_, { sessionId, text, images }: { sessionId?: string; text?: string; images?: Array<{ mimeType: string; data: string }> }) =>
  approver.promptSession(String(sessionId || ''), String(text || ''), Array.isArray(images) ? images : undefined),
);
// 重启历史会话（应用重启前的 Claude 会话用 --resume 重新拉起，恢复可继续追问）
ipcMain.handle('approver:session:restart', (_, sessionId: string) =>
  approver.restartSession(String(sessionId || '')),
);
ipcMain.handle('approver:history', (_, limit: number) => approver.history(Number(limit) || 20));
ipcMain.handle('approver:decide', (_, id: string, decision: string) =>
  approver.decide(String(id || ''), String(decision || '')),
);
// 远程开发交互（AskUserQuestion / ExitPlanMode）：桌面开发对话里直接回答/批准，无需切去手机或飞书
ipcMain.handle('approver:devInteractions', (_, sessionId?: string) =>
  approver.listDevInteractions(sessionId ? String(sessionId) : undefined),
);
ipcMain.handle('approver:devAction', (_, value: any) => {
  const v = value && typeof value === 'object' ? value : {};
  const r = approver.handleDevAction(v, '', 'desktop', 'desktop');
  const type = r?.toast?.type || 'info';
  return { ok: type !== 'error', message: r?.toast?.content || '' };
});

// pi-approver-gate 扩展手动重新部署（UI「重新部署」按钮）；启动时已自动部署一次
ipcMain.handle('approver:deployGate', () => {
  const result = approver.deployGate();
  return { ok: result.ok, ...approver.status() };
});

// ========== MCP 数据源（新模块：mcp-manager.ts） ==========
ipcMain.handle('mcp:list', () => {
  try {
    return { ok: true, servers: mcpManager.listServers() };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), servers: [] };
  }
});
ipcMain.handle('mcp:save', async (_, { servers }) => {
  try {
    const res = await mcpManager.saveServers(Array.isArray(servers) ? servers : []);
    // 启用中的源变了：会话工具集在创建时固定，全部重建，新的 mcp__ 工具才生效
    if (res.fingerprintChanged) resetAllPiSessions();
    return { ok: true, servers: res.servers, fingerprintChanged: res.fingerprintChanged };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), servers: [] };
  }
});
ipcMain.handle('mcp:test', async (_, { url, token }) => {
  try {
    return await mcpManager.probeServer(String(url || ''), String(token || ''));
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 轻量工具清单（只握手 listTools，不拉业务数据）；页面按需调用
ipcMain.handle('mcp:tools', async (_, { serverId, refresh }) => {
  try {
    return await mcpManager.listServerTools(String(serverId || ''), refresh === true);
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('mcp:overview', async (_, { serverId, refresh }) => {
  try {
    return await mcpManager.sourceOverview(String(serverId || ''), refresh === true);
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('mcp:fetch', async (_, { serverId, tool, from, to, page }) => {
  try {
    return await mcpManager.fetchRecords(String(serverId || ''), String(tool || ''), {
      from: from ? String(from) : undefined,
      to: to ? String(to) : undefined,
      page: Number(page) || 1,
    });
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('mcp:classify', async (_, { serverId, tool, limit, force, model }) => {
  try {
    return await mcpManager.classifyRecords(String(serverId || ''), String(tool || ''), {
      limit: Number(limit) || 0,
      force: force === true,
      model: String(model || '').trim() || undefined,
    });
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('mcp:classifications', (_, { serverId, tool }) => {
  try {
    return { ok: true, items: mcpManager.listClassifications(String(serverId || ''), String(tool || '')) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), items: [] };
  }
});

// ========== 知识库 MCP（electron/kb/：本机 MCP server，对外提供笔记库检索） ==========
ipcMain.handle('kbmcp:status', () => kbServerStatus());
ipcMain.handle('kbmcp:set-enabled', async (_, { enabled }) => {
  try {
    const on = enabled === true || String(enabled) === '1';
    appConfig.saveConfig({ kbMcpEnabled: on ? '1' : '0' });
    if (on) {
      const r = await startKbMcpServer();
      if (!r.ok) return { ok: false, error: r.error || '启动失败', status: kbServerStatus() };
    } else {
      await stopKbMcpServer();
    }
    return { ok: true, status: kbServerStatus() };
  } catch (e: any) {
    return { ok: false, error: e?.message ? e.message : String(e), status: kbServerStatus() };
  }
});
ipcMain.handle('kbmcp:regen-token', () => {
  regenKbToken();
  return { ok: true, status: kbServerStatus() };
});
ipcMain.handle('kbmcp:reindex', async () => {
  try {
    const r = await manualReindex();
    return { ok: true, ...r, status: kbServerStatus() };
  } catch (e: any) {
    return { ok: false, error: e?.message ? e.message : String(e), status: kbServerStatus() };
  }
});

// 判断是否为「查询本地知识」类问题（如事务/笔记/待办/记录/知识检索）。
// 这类问题依赖笔记库，若未配置笔记库则先引导用户去设置。
function isKBQuery(text) {
  const t = String(text || '');
  if (t.length < 3) return false;
  // 含查询动作 且 主题与本地知识/事务相关
  const action = /(查|查询|查一下|查看|找|找找|看看|搜索|搜|回顾|找一下|查看|了解|翻翻|搜一搜|查一下)/;
  const subject = /(事务|笔记|记录|待办|日程|计划|资料|文档|文件|目录|安排|总结|周报|项目|会议|事项|知识|数据记录)/;
  return action.test(t) && subject.test(t);
}

// 模型映射：pi 原生 pattern 直传，其余用 pi 默认模型
function piModelPattern(modelName) {
  if (modelName && modelName.includes('/')) return modelName;
  return undefined;
}

// --- AI 引擎模型列表 ---
ipcMain.handle('pi:models', async () => listPiModels());

// --- AI 引擎版本检测 ---
ipcMain.handle('agent:versions', () => agentVersions());

// 对话模型配置（应用内配置，读写 ~/.pi/agent/models.json，支持多条 provider）
ipcMain.handle('pi:config:get', () => {
  return listBuiltinModelConfigs();
});
ipcMain.handle('pi:config:set', async (_, { providers }) => {
  if (!Array.isArray(providers)) {
    return { ok: false, error: '参数错误' };
  }
  await saveBuiltinModelConfigs(providers);
  return { ok: true };
});
ipcMain.handle('pi:config:test', async (_, { baseUrl, apiKey, modelName }) => {
  return testBuiltinModelConnection({ baseUrl: String(baseUrl || ''), apiKey: String(apiKey || ''), modelName: String(modelName || '') });
});

// --- 网络搜索配置（免费多引擎默认可用，可选配博查/Serper API Key 增强） ---
ipcMain.handle('search:config:get', () => getSearchConfig());
ipcMain.handle('search:config:set', async (_, { provider, apiKey }) => {
  try {
    saveSearchConfig({ provider: String(provider || 'auto'), apiKey: String(apiKey || '') });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('search:test', async () => {
  try {
    const cfg = getSearchConfig();
    const text = await webSearch('启航 AI 工作台', 3);
    return { ok: !text.startsWith('搜索失败') && !text.includes('未找到'), source: cfg.apiKey ? cfg.provider : '免费引擎', text: text.slice(0, 200) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// --- Projects ---
// 笔记库已脱离 prj_projects（单笔记库的唯一正身是 config.notesDir）；prj_projects 只登记工作区（type='code'）。
// 旧前端按「项目 = 笔记库」取列表/详情时，返回合成的单笔记库对象以保持兼容。
ipcMain.handle('project:list', (_, { type } = {}) => {
  if (type) return db.project.list(type);
  const lib = getNoteLibrary();
  return lib ? [{ ...lib, is_default: 1, isDefault: true }] : [];
});
ipcMain.handle('project:get', (_, { id }) => {
  const row = db.project.get(id);
  if (row) return row;
  const lib = getNoteLibrary();
  return lib && Number(lib.id) === Number(id) ? { ...lib, is_default: 1 } : null;
});
ipcMain.handle('project:add', (_, { name, type, dir, description, defaultBranch }) => {
  const t = type || 'note';
  // 笔记库不再写入 prj_projects：单笔记库请在「设置 → 笔记库」更换目录
  if (t !== 'code') return { ok: false, error: '笔记库请在设置页更换目录；项目表只登记项目工作区' };
  const result = db.project.add(name, t, dir, description, defaultBranch);
  return result;
});
ipcMain.handle('project:update', (_, { id, data }) => {
  db.project.update(id, data);
});
ipcMain.handle('project:delete', (_, { id }) => {
  // 只允许解除工作区登记（走 removeWorkspace 语义）；旧的 delete-all 会连会话和消息一起删，
  // 若按合成笔记库 id 传入会误删历史笔记会话，这里直接拦住
  const row = db.project.get(Number(id));
  if (row && row.type === 'code') db.project.removeWorkspace(Number(id));
});

// --- 项目（工作区）：「项目」一级模块的登记簿与只读聚合（services/workspace.ts） ---
ipcMain.handle('project:workspaces', () => {
  try { return { ok: true, workspaces: workspace.workspaceOverview() }; }
  catch (e: any) { return { ok: false, error: e && e.message ? e.message : String(e), workspaces: [] }; }
});
ipcMain.handle('project:candidates', () => {
  try { return { ok: true, candidates: workspace.listCandidates() }; }
  catch (e: any) { return { ok: false, error: e && e.message ? e.message : String(e), candidates: [] }; }
});
ipcMain.handle('project:workspace:detail', (_, { id, tool, limit, offset, scope }) =>
  workspace.workspaceDetail(Number(id), { tool, limit, offset, scope }));
ipcMain.handle('project:workspace:save', (_, { id, name, aliases, dirs, description }) =>
  workspace.saveWorkspace({ name, aliases, dirs, description }, id ? Number(id) : undefined));
ipcMain.handle('project:workspace:unregister', (_, { id }) => workspace.unregisterWorkspace(Number(id)));
// 项目对话回答 → 沉淀为一条项目记忆（qihang-work/项目记忆/<项目名>.md）
ipcMain.handle('project:memory:save', (_, { workspaceId, sessionId, messageId }) =>
  workspace.saveProjectChatMemory(workspaceId, sessionId, messageId));
// 项目对话回答 → 整理任务上下文摘要 → 派发给其他智能体（Claude Code / DSH ACP）执行
ipcMain.handle('project:dispatch:prepare', (_, { workspaceId, sessionId, messageId }) =>
  workspace.buildDispatchSummary(workspaceId, sessionId, messageId));
ipcMain.handle('project:dispatch:start', async (_, { workspaceId, agent, title, summary, mode, permissionMode, images }) => {
  const target = workspace.resolveChatProject(workspaceId);
  if (!target || !target.ok || !target.cwd || !target.workspace) {
    return { ok: false, error: (target && target.error) || '本机没有这个项目的目录，无法派发任务' };
  }
  const text = String(summary || '').trim();
  if (!text) return { ok: false, error: '任务上下文摘要不能为空' };
  const taskTitle = String(title || '').trim() || `项目派发：${target.workspace.name}`;
  const res = await approver.dispatchTask({
    agent: agent === 'dsh' ? 'dsh' : 'claude',
    cwd: target.cwd,
    title: taskTitle,
    prompt: text,
    mode,
    permissionMode,
    images: Array.isArray(images) ? images : undefined,
  });
  // Coding 是工作项下的执行：工作区直接开发也自动建一个最小工作项，避免出现无归属的受管开发。
  if (!res || !res.ok || !res.sessionId) return res;
  try {
    const wsId = Number(target.workspace.id) || Number(workspaceId) || null;
    const item = workItems.createItem({
      title: taskTitle,
      goal: text.slice(0, 6000),
      workspaceId: wsId,
    });
    workItems.recordRunStart({
      workItemId: item.id,
      runId: res.sessionId,
      workspaceId: wsId,
      title: taskTitle,
      goal: item.goal,
      contextText: text,
    });
    return { ...res, workItemId: item.id };
  } catch (e: any) {
    logger.warn('[WorkItems] 直接开发自动建工作项失败: %s', e?.message || e);
    return res;
  }
});
ipcMain.handle('project:dispatch:status', (_, { sessionId }) => approver.taskStatus(sessionId));
ipcMain.handle('project:dispatch:abort', (_, { sessionId }) => approver.abortTask(sessionId));

// --- 工作项（一件事的上下文容器）---
ipcMain.handle('work:list', (_, opts) => workItems.listItems(opts || {}));
ipcMain.handle('work:get', (_, { id }) => workItems.getItem(Number(id)));
ipcMain.handle('work:create', (_, input) => workItems.createItem(input || {}));
ipcMain.handle('work:update', (_, { id, patch }) => workItems.updateItem(Number(id), patch || {}));
ipcMain.handle('work:link', (_, { workItemId, entityType, entityRef, role, title }) =>
  workItems.linkEntity(Number(workItemId), entityType, entityRef, role, title));
ipcMain.handle('work:unlink', (_, { workItemId, linkId }) => workItems.unlinkEntity(Number(workItemId), Number(linkId)));
ipcMain.handle('work:byEntity', (_, { entityType, entityRef }) => workItems.byEntity(entityType, entityRef));
ipcMain.handle('work:fromTicket', (_, { ticketId }) => workItems.fromTicket(Number(ticketId)));
ipcMain.handle('work:fromNote', (_, { entityRef, title }) => workItems.fromNote({ entityRef: String(entityRef || ''), title: title ? String(title) : '' }));
ipcMain.handle('work:context', (_, { id }) => workItems.contextFor(Number(id)));
ipcMain.handle('work:image:upload', (_, { dataUrl }) => workItems.uploadImage(String(dataUrl || '')));
ipcMain.handle('work:readAssets', (_, { content }) => workItems.readAssets(String(content || '')));
ipcMain.handle('work:dispatch:start', async (_, payload) => {
  const workItemId = Number(payload?.workItemId);
  const workspaceId = Number(payload?.workspaceId);
  const item = workItems.getItem(workItemId);
  if (!item) return { ok: false, error: '工作项不存在' };
  const target = workspace.resolveChatProject(workspaceId);
  if (!target || !target.ok || !target.cwd || !target.workspace) {
    return { ok: false, error: (target && target.error) || '本机没有这个项目的目录，无法派发任务' };
  }
  const text = String(payload?.prompt || '').trim();
  if (!text) return { ok: false, error: '任务上下文摘要不能为空' };
  const title = String(payload?.title || '').trim() || item.title;
  const res = await approver.dispatchTask({
    agent: payload?.agent === 'dsh' ? 'dsh' : 'claude',
    cwd: target.cwd,
    title,
    prompt: text,
    mode: 'managed',
    permissionMode: payload?.permissionMode,
  });
  if (!res || !res.ok || !res.sessionId) return res;
  try {
    workItems.recordRunStart({
      workItemId,
      runId: res.sessionId,
      workspaceId,
      title,
      goal: item.goal,
      contextText: text,
    });
    if (item.workspaceId == null) workItems.updateItem(workItemId, { workspaceId });
  } catch (e: any) {
    logger.warn('[WorkItems] 记录开发执行失败: %s', e?.message || e);
  }
  return res;
});

// --- Agent Status ---
ipcMain.handle('agent:status', async () => {
  const models = await listPiModels();
  return { pi: { configured: models.models && models.models.length > 0, models: models.models } };
});

// --- Service Management ---
ipcMain.handle('service:status', () => getServicesStatus());
ipcMain.handle('service:startFeishu', async (_, configData) => {
  startFeishu(configData);
  return true;
});
ipcMain.handle('service:stopFeishu', () => {
  feishu.stop();
  void approver.stop();
  updateTrayMenu(getServicesStatus());
  return true;
});
ipcMain.handle('service:startScheduler', () => {
  scheduler.start();
  updateTrayMenu(getServicesStatus());
  return true;
});
ipcMain.handle('service:stopScheduler', () => {
  scheduler.stop();
  updateTrayMenu(getServicesStatus());
  return true;
});
ipcMain.handle('service:reloadScheduler', () => {
  scheduler.reload();
  return true;
});

// 提醒已并入待办/工单属性（2026-12）：旧 reminder:* IPC 作为兼容层，读笔记待办提醒投影 / 新建写进行内 @提醒
ipcMain.handle('reminder:list', () => ticketLink.listLegacyReminders());
ipcMain.handle('reminder:add', (_, data) => {
  const r = ticketLink.saveLegacyReminder(data);
  if (!r.ok) throw new Error(r.error || '创建提醒失败');
  refreshNoteTodoDigest();
  return { id: r.reminder?.id, ticket_id: r.reminder?.ticket_id };
});
ipcMain.handle('reminder:update', (_, id, data) => {
  const r = ticketLink.saveLegacyReminder({ ...(data || {}), id });
  if (!r.ok) throw new Error(r.error || '更新提醒失败');
  return true;
});
ipcMain.handle('reminder:remove', (_, id) => {
  ticketLink.removeLegacyReminder(id);
  return true;
});
ipcMain.handle('reminder:setEnabled', (_, id, enabled) => {
  ticketLink.setLegacyReminderEnabled(id, !!enabled);
  return true;
});
ipcMain.handle('noteDigest:syncDone', async () => {
  const digest = await pageData.getDigest();
  const touched = syncCheckedDone(digest);
  if (touched.length) {
    scheduler.reloadTasks();
  }
  return { touched: touched.length };
});
ipcMain.handle('noteDigest:extract', (_, force?: boolean) => pageData.getDigest(!!force));
// 笔记待办勾选回写：直接改笔记文件里的复选框
ipcMain.handle('noteDigest:checkTodo', (_, { projectId, file, line, text, done }) => {
  const result = checkDigestTodo(projectId, file, line, text, done);
  if (result.ok) pageData.invalidateDigest();
  return result;
});
// 跟进清单条目结清：回写 [x]，今天页即不再展示
ipcMain.handle('noteDigest:checkFollowup', (_, { projectId, file, line, text }) => {
  const result = checkDigestFollowup(projectId, file, line, text);
  if (result.ok) pageData.invalidateDigest();
  return result;
});
// 笔记待办的「稍后 / 忽略 / 恢复」：只存应用侧状态表，不改笔记文件
ipcMain.handle('noteDigest:snooze', (_, item) => noteTodo.setTodoState('snoozed', item || {}));
ipcMain.handle('noteDigest:ignore', (_, item) => noteTodo.setTodoState('ignored', item || {}));
ipcMain.handle('noteDigest:restore', (_, key, occurrence) => {
  const r = noteTodo.restoreTodo(String(key || ''));
  if (occurrence) recurringTodo.restoreOccurrence(String(key || ''), String(occurrence));
  return r;
});
// 循环待办：勾选 = 记录本轮（到期日）已完成，下个周期自动重新出现
ipcMain.handle('noteDigest:recurringDone', (_, item) => recurringTodo.markOccurrenceDone(item || {}));
// ---- 笔记库待办（qihang-work/待办.md 的 - [ ] 行）：增 / 改 / 删 / 转为工单 ----
function refreshNoteTodoDigest(): void {
  try { pageData.invalidateDigest(); } catch { /* ignore */ }
  try { pageData.getDigest(true).then(() => {}).catch(() => {}); } catch { /* ignore */ }
}
ipcMain.handle('noteTodo:info', () => ({ file: todoFile.getTodoFileRel() }));
ipcMain.handle('noteTodo:add', (_, input) => {
  const r = todoFile.appendNoteTodo(input || {});
  if (r.ok) refreshNoteTodoDigest();
  return r;
});
ipcMain.handle('noteTodo:update', (_, input) => {
  const r = todoFile.updateNoteTodo(input || {});
  if (r.ok) refreshNoteTodoDigest();
  return r;
});
ipcMain.handle('noteTodo:remove', (_, input) => {
  const r = todoFile.removeNoteTodo(input || {});
  if (r.ok) refreshNoteTodoDigest();
  return r;
});
ipcMain.handle('noteTodo:toTicket', (_, input) => {
  const r = todoFile.noteTodoToTicket(input || {});
  if (r.ok) refreshNoteTodoDigest();
  return r;
});

// --- AI 自执行任务 ---
ipcMain.handle('task:list', () => db.task.list());
ipcMain.handle('task:add', (_, data) => {
  const r = db.task.add({ ...data, source: data.source || 'ui' });
  scheduler.reloadTasks();
  return r;
});
ipcMain.handle('task:update', (_, id, data) => {
  db.task.update(id, data);
  scheduler.reloadTasks();
  return true;
});
ipcMain.handle('task:remove', (_, id, keepSession) => {
  db.task.remove(id, keepSession === true);
  scheduler.removeTask(id);
  return true;
});
ipcMain.handle('task:execute', (_, id, model) => scheduler.executeTaskNow(id, String(model || '').trim() || undefined));
ipcMain.handle('task:executions', (_, taskId) => db.taskExecution.listByTask(taskId));
ipcMain.handle('task:execution:list', (_, page, pageSize) => db.taskExecution.list(page, pageSize));
ipcMain.handle('task:execution:get', (_, id) => db.taskExecution.get(id));
ipcMain.handle('reminder:test', (_, id) => {
  // 兼容旧 id：T_<ticketId> 或内部投影 id 都可用；只触发一次通知，不改提醒属性
  const raw = String(id || '');
  const m = raw.match(/^T_(\d+)$/);
  const tid = m ? Number(m[1]) : 0;
  const pid = tid ? `TR_${tid}` : raw;
  return scheduler.triggerReminderNow(pid);
});

// --- 综合日报已下线（2026-11-24）---
/** 清理旧版本遗留的「生成综合日报」任务与已生成的日报数据 */
function purgeLegacyDailyReport() {
  try {
    const tasks = db.q("SELECT id FROM plan_tasks WHERE task_type = 'daily_report'") as any[];
    for (const t of tasks) db.task.remove(t.id);
    if (tasks.length) logger.info('[Startup] 已清理综合日报遗留任务 %d 个', tasks.length);
  } catch (e: any) {
    logger.warn('[Startup] 清理综合日报遗留数据失败: ' + (e.message || e));
  }
}

ipcMain.handle('insights:stats', async () => {
  // 文件相关数字改为实时扫盘（索引路线已下线，kb_documents / kb_chunks 不再是数据源）
  const scan = await pageData.getStats();
  const totalChats = (db.qOne("SELECT COUNT(*) as c FROM prj_messages") || {}).c || 0;
  const projectCount = getNoteLibrary() ? 1 : 0;
  const todoPending = (db.qOne("SELECT COUNT(*) as c FROM plan_tasks WHERE status IN ('pending','in_progress') AND IFNULL(task_type, '') != 'coding'") || {}).c || 0;
  const todoOverdue = (db.qOne("SELECT COUNT(*) as c FROM plan_tasks WHERE scheduled_start != '' AND scheduled_start < datetime('now', '+8 hours') AND status IN ('pending','in_progress') AND IFNULL(task_type, '') != 'coding'") || {}).c || 0;
  const remindersActive = (db.qOne("SELECT COUNT(*) as c FROM plan_reminders WHERE enabled = 1") || {}).c || 0;
  let radarSessions = 0;
  try { radarSessions = Number(agentRadar.status()?.stats?.sessions) || 0; } catch { /* 雷达未启用 / 未初始化 */ }
  // 2026-11-21 数据中心退役：今日新增记录改为统计今日新增工单（tickets）
  const todayDataRecords = ticketStore.list().filter((t: any) => String(t.created_at || '').startsWith(ticketStore.nowLocal().slice(0, 10))).length;
  return {
    fileCount: scan.fileCount,
    notesFileCount: scan.fileCount,
    todayModified: scan.todayModified,
    totalChats, projectCount, todoPending, todoOverdue, remindersActive, radarSessions, todayDataRecords,
  };
});
ipcMain.handle('insights:recentFiles', (_, limit?: number) =>
  pageData.getRecentFiles(Math.min(Math.max(Number(limit) || 6, 1), 100)));
ipcMain.handle('insights:tags', () => {
  // 实时扫盘：frontmatter tags + 正文 #话题（原先读索引表内容副本）
  return pageData.getTags();
});
ipcMain.handle('insights:heatmap', () => {
  // 实时扫盘：按文件修改时间统计（原先读索引表 file_mtime）
  return pageData.getHeatmap();
});

// 索引服务已整体下线：kb:scan / service:indexAll / insights:clearIndex / insights:indexerInfo
// 连同 kb_documents / kb_chunks 表、rag.ts、indexer.ts、index-worker.ts 一并删除。
// 概览看板的文件数字改由 project-scan.ts 实时扫盘提供。
ipcMain.handle('insights:libraryStats', () => {
  // 实时扫盘：每个项目的 .md 文件数与今日修改数
  return pageData.getPerProject();
});

// --- Dialog ---
ipcMain.handle('dialog:openDirectory', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('dialog:openFile', async (_, filters?: { name: string; extensions: string[] }[]) => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: filters && filters.length ? filters : undefined,
  });
  return result.canceled ? null : result.filePaths[0];
});

// --- App ---
ipcMain.handle('app:version', () => app.getVersion());
/** 用系统默认浏览器打开外部链接；只放行 http(s)，防止渲染层借道打开任意协议 */
ipcMain.handle('app:openExternal', (_, url: string) => {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return { error: '仅支持 http(s) 链接' };
  return shell.openExternal(u).then(() => ({ ok: true }), (e: any) => ({ error: e?.message || String(e) }));
});
ipcMain.handle('app:copyImage', (_, { data, mimeType }: { data?: string; mimeType?: string }) => {
  try {
    const b64 = String(data || '');
    if (!b64) return { ok: false, error: '图片为空' };
    const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'));
    if (img.isEmpty()) return { ok: false, error: '无法解析图片' };
    clipboard.writeImage(img);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});
ipcMain.handle('app:firstRun', () => {
  return { firstRun: !appConfig.hasConfigKey('firstRunWelcomeSeen') };
});
ipcMain.handle('app:firstRun:done', () => {
  appConfig.saveConfig({ firstRunWelcomeSeen: true });
  return true;
});

// --- 开机自启 ---
// 偏好保存在 config.json（launchAtStartup）；打包版额外写入系统登录项
// （Windows 注册表 Run 键 / macOS 登录项）。开发模式不写系统登录项
// （electron.exe 无法映射到本应用），仅记录偏好，打包后生效。
const LAUNCH_AT_STARTUP_KEY = 'launchAtStartup';

function isLaunchAtStartup(): boolean {
  if (app.isPackaged) {
    try { return app.getLoginItemSettings().openAtLogin; } catch {}
  }
  return appConfig.getConfig(LAUNCH_AT_STARTUP_KEY) === '1';
}

function setLaunchAtStartup(enabled: boolean): void {
  appConfig.saveConfig({ [LAUNCH_AT_STARTUP_KEY]: enabled ? '1' : '0' });
  if (app.isPackaged) {
    try { app.setLoginItemSettings({ openAtLogin: enabled }); } catch (e: any) {
      logger.warn('[Startup] 设置登录项失败: %s', e?.message || e);
    }
  }
}

ipcMain.handle('app:startup:get', () => ({ enabled: isLaunchAtStartup() }));
ipcMain.handle('app:startup:set', (_, { enabled }: { enabled: boolean }) => {
  setLaunchAtStartup(!!enabled);
  return { ok: true, enabled: isLaunchAtStartup() };
});

// --- Window controls（Windows/Linux 无边框标题栏按钮） ---
ipcMain.handle('win:minimize', () => mainWindow?.minimize());
ipcMain.handle('win:toggleMaximize', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
  return mainWindow.isMaximized();
});
ipcMain.handle('win:close', () => mainWindow?.close());
ipcMain.handle('win:isMaximized', () => !!mainWindow?.isMaximized());

// --- Feishu ---
ipcMain.handle('feishu:testBot', async (_, { app_id, app_secret }) => {
  try {
    const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id, app_secret }),
    });
    const data: any = await res.json();
    if (data.code === 0 && data.tenant_access_token) {
      return { ok: true, botName: '' };
    }
    return { ok: false, error: data.msg || '获取 token 失败' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});
ipcMain.handle('feishu:webhook:set', (_, { url }) => {
  feishu.setWebhook(url);
  appConfig.saveConfig({ feishuWebhookUrl: url || '' });
  logger.info('[Feishu] Webhook saved: %s', url);
  return { ok: true };
});
ipcMain.handle('feishu:webhook:test', async (_, { url }) => {
  const result = await feishu.sendViaWebhook(url, '🔔 启航AI工作台 桌面端连接测试成功！');
  return result;
});
ipcMain.handle('feishu:bot:save', (_, { app_id, app_secret, model, owner_open_id }) => {
  // owner_open_id 没传时保留原配置：只存凭据的调用不该把主人身份清掉
  appConfig.saveConfig({
    feishuAppId: app_id || '', feishuAppSecret: app_secret || '', feishuModel: model || '',
    ...(owner_open_id === undefined ? {} : { feishuOwnerOpenId: owner_open_id || '' }),
  });
  logger.info('[Feishu] Bot credentials saved');
  return { ok: true };
});
// 最近发过消息 / 点过卡片按钮的飞书用户：设置页选「我的 open_id」用
ipcMain.handle('feishu:recentSenders', () => feishu.listRecentSenders());
ipcMain.handle('feishu:connection', () => feishu.getConnectionInfo());
// 接收权限自检：连接通不代表私聊 / 群 @ 消息都能收到，缺权限在这里直接说明
ipcMain.handle('feishu:scopeCheck', () => feishu.checkReceiveScopes());
ipcMain.handle('feishu:send', async (_, { message }) => {
  const url = appConfig.getConfig('feishuWebhookUrl');
  if (!url) return { ok: false, error: 'Webhook URL 未配置' };
  return await feishu.sendViaWebhook(url, message);
});

// --- Logs ---
ipcMain.handle('log:lines', (_, options) => {
  return logger.readLines(options || {});
});
ipcMain.handle('log:files', () => {
  return logger.listFiles();
});
ipcMain.handle('log:readFile', (_, { fileName, options }) => {
  return logger.readFile(fileName, options || {});
});
ipcMain.handle('log:clear', () => {
  logger.clearLog();
  return true;
});
ipcMain.handle('log:dir', () => {
  return logger.getLogDir();
});

// --- Config ---
// 配置统一保存在 config.json（config:get 读取，config:set 写入）。
ipcMain.handle('config:get', () => {
  return {
    llmProvider: appConfig.getConfig('llmProvider') || 'deepseek',
    llmModel: appConfig.getConfig('llmModel') || '',
    llmApiKey: appConfig.getConfig('llmApiKey') || '',
    llmBaseUrl: appConfig.getConfig('llmBaseUrl') || '',
    feishuWebhookUrl: appConfig.getConfig('feishuWebhookUrl') || '',
    feishuAppId: appConfig.getConfig('feishuAppId') || '',
    feishuAppSecret: appConfig.getConfig('feishuAppSecret') || '',
    feishuModel: appConfig.getConfig('feishuModel') || '',
    feishuOwnerOpenId: appConfig.getConfig('feishuOwnerOpenId') || '',
    feishuOwnerName: appConfig.getConfig('feishuOwnerName') || '',
    agentRadarEnabled: appConfig.getConfig('agentRadarEnabled') || '0',
    agentRadarIntervalMs: appConfig.getConfig('agentRadarIntervalMs') || '60000',
    agentRadarMonitorMs: appConfig.getConfig('agentRadarMonitorMs') || '3000',
    agentRadarExclude: appConfig.getConfig('agentRadarExclude') || '',
    // 雷达工具清单与可调参数（agentRadarTools 空 = 全部；agentRadarToolPaths 为各工具手动源路径 JSON）
    agentRadarTools: appConfig.getConfig('agentRadarTools') || '',
    agentRadarToolPaths: appConfig.getConfig('agentRadarToolPaths') || '{}',
    agentRadarAutoFreezeDays: appConfig.getConfig('agentRadarAutoFreezeDays') || '30',
    agentRadarActiveWindowMs: appConfig.getConfig('agentRadarActiveWindowMs') || '180000',
    agentRadarIdleTimeoutMs: appConfig.getConfig('agentRadarIdleTimeoutMs') || '180000',
    feishuChatId: appConfig.getConfig('feishuChatId') || '',
    // 后台任务默认模型（provider/modelId；空 = 跟随 pi 默认模型）
    briefModel: appConfig.getConfig('briefModel') || '',
    backgroundModel: appConfig.getConfig('backgroundModel') || '',
    digestModel: appConfig.getConfig('digestModel') || '',
    // 昨日简报 · 邮箱（IMAP）数据源
    emailImapEnabled: appConfig.getConfig('emailImapEnabled') || '1',
    emailImapHost: appConfig.getConfig('emailImapHost') || '',
    emailImapPort: appConfig.getConfig('emailImapPort') || '993',
    emailImapSecure: appConfig.getConfig('emailImapSecure') || '1',
    emailImapUser: appConfig.getConfig('emailImapUser') || '',
    emailImapPass: appConfig.getConfig('emailImapPass') || '',
    emailImapFolder: appConfig.getConfig('emailImapFolder') || 'INBOX',
    emailImapMaxMessages: appConfig.getConfig('emailImapMaxMessages') || '20',

    approverEnabled: appConfig.getConfig('approverEnabled') || '0',
    externalSessionHooksEnabled: appConfig.getConfig('externalSessionHooksEnabled') || '0',
    approverPort: appConfig.getConfig('approverPort') || '8790',
    dshPath: appConfig.getConfig('dshPath') || '',
    claudePath: appConfig.getConfig('claudePath') || '',
    opencodeEscalateActions: appConfig.getConfig('opencodeEscalateActions') || '',
    // 笔记库待办文件（相对笔记库根目录）
    todoFilePath: appConfig.getConfig('todoFilePath') || todoFile.DEFAULT_TODO_REL,
  };
});
ipcMain.handle('config:set', (_, cfg) => {
  appConfig.saveConfig(cfg || {});
  return true;
});

// 昨日简报 · 邮箱（IMAP）连接测试（使用表单当前值，不要求先保存）
ipcMain.handle('email:test', async (_, cfg) => {
  try {
    return await emailImap.testEmailImap(cfg || {});
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});

// ========== AI 工具箱（aitool:*） ==========

ipcMain.handle('aitool:generate', async (event, { tool, prompt, sessionId, name, params, model }) => {
  try {
    const { buildReportToolDefs, buildDataToolDefs } = require('./services/tools');
    let customTools: any[] | undefined;

    // 笔记库工具：PPT / 周报日报 基于所有项目内容（后端直接读取笔记内容注入 prompt，AI 有真实素材）
    let kbPrompt = prompt;
    if (tool === 'ppt' || tool === 'report') {
      const notesRoot = getDefaultNoteRoot();
      if (notesRoot) {
        const notesText = aitool.collectNotesTextAll([notesRoot], 25000);
        const fileCount = notesText ? (notesText.match(/【/g) || []).length : 0;
        const notesBlock = notesText
          ? `以下是笔记库中的文件内容（共 ${fileCount} 个文件，内容来自你的真实笔记，创作时请引用其中具体的项目、数据、名称）：\n\n${notesText}\n\n`
          : '';
        const kbTools: any[] = [];
        kbTools.push(...(await buildDataToolDefs(notesRoot, { noWeb: true })));
        if (tool === 'report') kbTools.unshift(...(await buildReportToolDefs(undefined)));
        customTools = kbTools;
        kbPrompt = `${notesBlock}${prompt}`;
      } else if (tool === 'report') {
        customTools = await buildReportToolDefs(undefined);
      }
    }

    const text = await aitool.generateWithPi({
      prompt: kbPrompt,
      // generateWithPi 内部会加 aitool_ 前缀；这里不再重复拼 tool，保证与 aitool:cancel 传来的 sessionId 对得上
      sessionId: sessionId || String(Date.now()),
      // 工具箱由用户显式选模型，未选时走 pi 默认模型
      modelPattern: model || undefined,
      customTools,
      onDelta: (delta) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('aitool:delta', { sessionId, text: delta });
        }
      },
    });
    try { db.aitoolHistory.add(tool, name || '', params || '', text, 'text'); } catch {}
    return { ok: true, text };
  } catch (e: any) {
    return { ok: false, error: e.message || String(e) };
  }
});

async function saveWithDialog(defaultName: string, filters: Electron.FileFilter[], writeFn: (path: string) => void | Promise<void>) {
  if (!mainWindow) return { ok: false, error: '窗口未就绪' };
  const result = await dialog.showSaveDialog(mainWindow, {
    title: '导出文件',
    defaultPath: path.join(aitool.defaultExportDir(), defaultName),
    filters,
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  try {
    await writeFn(result.filePath);
    return { ok: true, path: result.filePath };
  } catch (e: any) {
    return { ok: false, error: e.message || String(e) };
  }
}

ipcMain.handle('aitool:cancel', async (_, { sessionId }) => {
  // 生成会话在 pi-agent 侧的 id 为 aitool_<tool>_<seq>，与渲染端传来的 sessionId 对应
  try { await abortSession('aitool_' + (sessionId || '')); } catch {}
  return { ok: true };
});

ipcMain.handle('aitool:exportPptx', async (_, { md, defaultName }) => {
  const name = aitool.safeFileName(defaultName || '演示文稿') + '.pptx';
  return saveWithDialog(name, [{ name: 'PPT', extensions: ['pptx'] }], (p) => aitool.exportPptx(md, p));
});

ipcMain.handle('aitool:exportHtml', async (_, { md, defaultName }) => {
  const name = aitool.safeFileName(defaultName || '演示文稿') + '.html';
  return saveWithDialog(name, [{ name: 'HTML 演示', extensions: ['html'] }], (p) => aitool.exportHtml(md, p));
});

ipcMain.handle('aitool:exportMindmap', async (_, { md, defaultName }) => {
  const name = aitool.safeFileName(defaultName || '思维导图') + '.mm';
  return saveWithDialog(name, [{ name: 'FreeMind', extensions: ['mm'] }], (p) => aitool.exportMindmap(md, p));
});

ipcMain.handle('aitool:exportText', async (_, { text, defaultName, ext }) => {
  const e = ext || '.md';
  const name = aitool.safeFileName(defaultName || '文档') + e;
  return saveWithDialog(name, [{ name: '文档', extensions: [e.replace('.', '')] }], (p) => aitool.exportText(text, p, e));
});

ipcMain.handle('aitool:fetch', async (_, { url }) => {
  return await aitool.fetchUrl(url);
});

ipcMain.handle('aitool:image:generate', async (_, { prompt, width, height, name }) => {
  const res = await aitool.generateImage(prompt, { width, height });
  if (res.ok) {
    try {
      const imgDir = path.join(aitool.defaultExportDir(), '历史图片');
      fs.mkdirSync(imgDir, { recursive: true });
      const fileName = aitool.safeFileName(name || prompt.slice(0, 20)) + '_' + Date.now() + '.png';
      const filePath = path.join(imgDir, fileName);
      fs.writeFileSync(filePath, Buffer.from(res.b64!, 'base64'));
      db.aitoolHistory.add('image', name || prompt.slice(0, 30), prompt, filePath, 'image');
    } catch (e) {
      logger.warn('[AI-Tool] image history save failed: %s', (e as any).message);
    }
  }
  return res;
});

ipcMain.handle('aitool:image:save', async (_, { b64, mimeType, defaultName }) => {
  if (!mainWindow) return { ok: false, error: '窗口未就绪' };
  const name = aitool.safeFileName(defaultName || '图片') + '.png';
  return saveWithDialog(name, [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }], (p) => { aitool.saveBase64Image(b64, p, mimeType); });
});

ipcMain.handle('aitool:history:list', (_, { tool } = {}) => {
  return db.aitoolHistory.list(tool || undefined, 100);
});
ipcMain.handle('aitool:history:get', (_, { id }) => {
  return db.aitoolHistory.get(id);
});
ipcMain.handle('aitool:history:remove', (_, { id }) => {
  db.aitoolHistory.remove(id);
  return { ok: true };
});
ipcMain.handle('aitool:history:clear', (_, { tool } = {}) => {
  db.aitoolHistory.clear(tool || undefined);
  return { ok: true };
});

ipcMain.handle('aitool:history:image', (_, { filePath }) => {
  try {
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: '图片文件不存在' };
    const buf = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
  } catch (e) {
    return { ok: false, error: (e as any).message };
  }
});

ipcMain.handle('aitool:image:config', () => {
  const cfg = aitool.getImageGenConfig();
  return {
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    model: cfg.model,
  };
});

ipcMain.handle('aitool:image:setConfig', (_, { baseUrl, apiKey, model }) => {
  appConfig.saveConfig({
    imageGenBaseUrl: (baseUrl || '').trim(),
    imageGenApiKey: (apiKey || '').trim(),
    imageGenModel: (model || '').trim(),
  });
  return { ok: true };
});

// ========== App Lifecycle ==========

(app as any).isQuitting = false;

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return; // 双保险：极端时序下避免第二实例完成初始化
  startupElapsed('whenReady fired');
  // 子进程崩溃留痕：GPU / utility 进程挂掉时主进程可能连带受影响，必须留下证据
  app.on('child-process-gone', (_e, details) => {
    logger.error('[Main] child-process-gone: type=%s reason=%s exitCode=%s serviceName=%s',
      details.type, details.reason, details.exitCode, (details as any).serviceName || '');
  });
  if (process.platform === 'darwin') {
    app.setName('启航AI工作台');
    try { app.dock?.setIcon(getWindowIcon()); } catch {}
  } else {
    Menu.setApplicationMenu(null);
  }
  // Windows 的系统通知按 AppUserModelID 归属，不设时 toast 可能整条不弹（dev 模式尤其明显）
  if (process.platform === 'win32') app.setAppUserModelId('com.qihang.qihang-ai-desktop');
  try {
    await db.getDb();
    logger.info('Database mode: local (SQLite)');
  } catch (e) {
    logger.error('DB init error: %s', e);
  }
  startupElapsed('db loaded');
  // 外部会话接入开关（默认关闭）：启动即同步磁盘上的 hooks/插件，关闭时移除之前自动部署的条目
  try { approver.applyExternalHooksSetting(); } catch (e: any) { logger.warn('[Approver] 同步外部会话接入开关失败: %s', e?.message || e); }
  // Agent 偏好记忆：确保笔记库根目录有 Agent偏好.md（首次自动建模板；无笔记库则跳过）
  try { agentPrefs.ensurePrefsFile(); } catch (e: any) { logger.warn('[AgentPrefs] 初始化失败: %s', e?.message || e); }
  // 工单联动：工单承诺时间 → 一次性提醒（挂在 tickets.onSave 上，覆盖所有写入路径）
  try { ticketLink.registerTicketLink(); } catch (e: any) { logger.warn('[TicketLink] 注册失败: %s', e?.message || e); }
  // 工单追踪：处理记录流水 + 工单↔待办终态联动（同样挂在保存回调上）
  try { tracker.registerTicketTracker(); } catch (e: any) { logger.warn('[TicketTracker] 注册失败: %s', e?.message || e); }
  // 工单流转：节点账 + 处理人变更通知（挂在同一钩子链）
  try { ticketFlow.registerTicketFlow(); } catch (e: any) { logger.warn('[TicketFlow] 注册失败: %s', e?.message || e); }
  // 提醒合并到待办：清理存量待办工单、旧独立提醒迁入笔记库待办文件，并同步工单提醒投影
  try { ticketLink.migrateLegacyReminders(); } catch (e: any) { logger.warn('[TicketLink] 旧提醒迁移失败: %s', e?.message || e); }
  // 笔记库待办行内 @提醒 同步成调度投影（不阻塞启动，扫描完成后自动补上）
  setTimeout(() => { pageData.getDigest().catch(() => {}); }, 1200);
  // 工单内容正本在笔记库（qihang-work/工单/*.md），写 md 由 tickets 服务内置完成；
  // 流转节点/处理记录仍在本机 SQLite。这里只保留数据变更广播。
  // 工单数据变更广播：任何写入路径（页面 / AI / 飞书 / 移动端 / 笔记库正本回填）落库后通知渲染层实时刷新
  ticketStore.onSave(() => {
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tickets:changed', Date.now()); } catch {}
  });
  // 偏好自动沉淀：AI 建单被人工修改 → 后台判断是否值得沉淀偏好（fail-open，不影响落库）
  ticketStore.onSave((kind, recordId, data, prev) => {
    if (kind !== 'update' || recordId == null) return;
    try { prefDrafts.maybeDraftFromTicketUpdate(Number(recordId), prev, data); } catch {}
  });
  createTray();

  // 旧版飞书写入暂存区（~/.qihang-ai-desktop/pending）已随笔记工具下线而废弃：
  // 写入不再需要「确认后落盘」，残留目录直接清掉，避免留下永远无法落地的产物。
  try {
    const legacyPending = path.join(require('os').homedir(), '.qihang-ai-desktop', 'pending');
    if (fs.existsSync(legacyPending)) {
      fs.rmSync(legacyPending, { recursive: true, force: true });
      logger.info('[Pending] 已清理废弃的飞书暂存区目录');
    }
  } catch (e) {
    logger.error('cleanup legacy pending dir error: %s', e);
  }

  // 开机自启自愈：配置为开启但系统登录项缺失（升级换路径/被安全软件清理）时补回
  try {
    if (app.isPackaged && appConfig.getConfig(LAUNCH_AT_STARTUP_KEY) === '1' && !app.getLoginItemSettings().openAtLogin) {
      app.setLoginItemSettings({ openAtLogin: true });
      logger.info('[Startup] 已补回开机自启登录项');
    }
  } catch (e: any) {
    logger.warn('[Startup] 开机自启自愈失败: %s', e?.message || e);
  }

  // 默认模型自愈（syncDefaultModelSettings）会加载 pi SDK，首次冷启动可能要数秒；
  // 放到窗口创建后后台执行，绝不阻塞启动。见下方 setTimeout。

  // 多笔记库迁移：旧版单库（config.notesDir）转正为默认笔记库，并维持指针不变量（幂等）
  try {
    ensureNotesLibraryMigration();
  } catch (e) {
    logger.error('ensureNotesLibraryMigration error: %s', e);
  }

  // 统一用户迁移：旧处理人节点 + 旧单主人身份配置 → app_users（幂等）
  try {
    userStore.migrateUsers();
  } catch (e: any) {
    logger.error('migrateUsers error: %s', e?.message || e);
  }

  // 飞书一次性消息不再算任务（2026-10-31 会话化）：任务页只保留后台调度任务，
  // 存量 source='feishu' 且 trigger_type='now' 的任务行转为纯会话——
  // 只删任务/执行记录，会话与消息保留（source='feishu' 的会话会在对话页合并展示）。
  // ⚠️ 不能走 db.task.remove()，它会连会话一起删。
  try {
    const feishuOneShotIds: number[] = db.q("SELECT id FROM plan_tasks WHERE source = 'feishu' AND trigger_type = 'now'").map((r: any) => Number(r.id));
    if (feishuOneShotIds.length) {
      for (const id of feishuOneShotIds) db.run('DELETE FROM plan_executions WHERE task_id = ?', id);
      db.run("DELETE FROM plan_tasks WHERE source = 'feishu' AND trigger_type = 'now'");
      logger.info('[Migrate] 已将 %d 条飞书一次性任务转为纯会话（任务行已删，会话保留）', feishuOneShotIds.length);
    }
  } catch (e) {
    logger.error('migrate feishu one-shot plan_tasks error: %s', e);
  }

  // 注：嵌入模型配置（embeddingModel / embeddingBaseUrl / embeddingApiKey）原先只服务于向量索引，
  // 索引路线已整体下线，这些配置项不再被读取，留在 config.json 里也不生效。

  // 托管会话持久化恢复：上次退出时仍在 running/starting 的派发会话不可能复活，收口为失败
  try { runStore.recoverInterruptedRuns(); } catch { /* 落库是增强，失败不影响启动 */ }

  createWindow();
  startupElapsed('window created');

  // 工单落笔记库：先把旧版落在用户目录的图片迁进笔记库 <工单/_附件>，
  // 再把旧顶层 工单/ 目录迁进 qihang-work/工单/，最后全量补一遍历史工单镜像
  runAfterWindowReady(() => {
    try {
      const mig = ticketNotes.migrateLegacyAssets();
      if (mig.moved) logger.info('[TicketNotes] 旧图片迁移完成：%d 张', mig.moved);
    } catch (e: any) { logger.warn('[TicketNotes] 旧图片迁移失败: %s', e?.message || e); }
    try { ticketNotes.migrateToWorkDir(); } catch (e: any) { logger.warn('[TicketNotes] 工单目录迁移失败: %s', e?.message || e); }
    // MCP 记忆迁入 qihang-work：旧顶层「项目记忆/」「用户记忆.md」一次性迁入（幂等）
    try { migrateMemoryIntoWork(); } catch (e: any) { logger.warn('[MemoryStore] 记忆迁移失败: %s', e?.message || e); }
    // 工单正本在笔记库：启动回填（md → 索引，升级旧格式镜像）→ 存量补写正本 → 目录 watcher
    try {
      const r = ticketStore.initTicketNotes();
      logger.info('[TicketNotes] 工单正本初始化：回填扫描 %d（新增 %d / 更新 %d），存量补写 %d',
        r.imported.scanned, r.imported.inserted, r.imported.updated, r.exported);
    } catch (e: any) { logger.warn('[TicketNotes] 正本初始化失败: %s', e?.message || e); }
    // 循环待办定义文件：默认笔记库没有「循环待办.md」时创建模板（已有则不覆盖）
    try { recurringTodo.ensureRecurringFile(); } catch (e: any) { logger.warn('[RecurringTodo] 初始化失败: %s', e?.message || e); }
    // 笔记库布局初始化契约：建 qihang-work/ 目录树 + README/AGENTS 初始文件（已有不覆盖）
    // + 旧位置（AI活动/、日报/AI活动/）存量 .md 一次性幂等迁入
    try { ensureNoteLayout(); } catch (e: any) { logger.warn('[NoteLayout] 初始化失败: %s', e?.message || e); }
    // 记忆存储收口：pm_entries（随手记/交接摘要）一次性导出到 qihang-work/过程记忆/ 后删表
    // （依赖 qihang-work 目录已就绪；无笔记库时保留旧表，下次启动重试）
    try {
      const mr = migrateProcessEntriesToFiles();
      if (mr.entries || mr.error) logger.info('[MemoryStore] 过程记忆迁移：%d 条 / %d 个文件%s', mr.entries, mr.files, mr.error ? `（${mr.error}）` : '');
    } catch (e: any) { logger.warn('[MemoryStore] 过程记忆迁移失败: %s', e?.message || e); }
    // 索引回填管道：会话正本文件 → radar.db 影子索引（延迟后台跑首轮 + fs.watch 增量）
    try { startNoteImport(); } catch (e: any) { logger.warn('[NoteImport] 启动失败: %s', e?.message || e); }
    // 知识库 MCP + 笔记索引：MCP SDK 冷加载（实测 0.9~7.2s）与索引同步（曾达 3.5s）都是主线程重活，
    // 放在窗口显示之后做，绝不占启动关键路径——否则窗口迟迟不显示、渲染层 IPC 排队，
    // 用户看到的就是「打开就卡住」（2026-12-18 实测启动耗时 1.7s~13s）。
    void (async () => {
      try {
        if (appConfig.getConfig('kbMcpEnabled') !== '0') {
          const r = await startKbMcpServer();
          if (!r.ok) logger.error('[KbMcp] 自动启动失败: %s', r.error);
        }
      } catch (e: any) { logger.error('[KbMcp] 自动启动异常: %s', e?.message || e); }
      try { await bootstrapKbIndex('启动'); } catch (e: any) { logger.error('[KbIndex] 启动同步失败: %s', e?.message || e); }
    })();
  });

  // 默认模型自愈：settings.json 的默认模型若指向已删除的接入点（或缺失），
  // 同步为应用内配置的第一个模型，避免日报/定时任务/飞书选中无 API Key 的旧模型。
  // 会动态加载 pi SDK（冷启动可达数秒），窗口创建后立即后台执行，绝不占用启动关键路径；
  // 必须早于日报补跑，避免补跑用到已失效的旧默认模型。
  void syncDefaultModelSettings().catch((e: any) => logger.error('syncDefaultModelSettings error: %s', e));

  const savedAppId = appConfig.getConfig('feishuAppId');
  const savedAppSecret = appConfig.getConfig('feishuAppSecret');
  if (savedAppId && savedAppSecret) {
    runAfterWindowReady(() => {
      logger.info('Auto-starting Feishu bot from saved config...');
      startFeishu({ app_id: savedAppId, app_secret: savedAppSecret });
    });
  }

  purgeLegacyDailyReport();
  scheduler.start();
  backup.startAutoBackup();
  // 智能体雷达：默认关，用户在设置页显式开启
  agentRadar.onStateEvents((events) => sendToRenderer('radar:event', { type: 'state', events }));
  // 采集轮上报（各工具 installed/sourcePath）推给渲染层，雷达页卡片显示「未安装/已停用」三态
  agentRadar.onRound((stat) => sendToRenderer('radar:event', { type: 'round', stat }));
  // 提炼层②：AI 会话摘要（订阅 idle 收口事件；价值分门槛挡住水会话，达标才调模型）
  startRadarDigest();
  // 雷达采集线程（重 IO/CPU：整文件解析、SQLCipher 解密、批量入库）等窗口显示后再启动：
  // 之前随服务启动与渲染进程同时竞争 CPU/磁盘，启动日志显示曾把首帧从 ~1s 拖到 3s+（白屏几秒）。
  if (agentRadar.isEnabled()) {
    runAfterWindowReady(() => {
      agentRadar.start()
        .then(() => updateTrayMenu(getServicesStatus()))
        .catch((e) => logger.error('[Radar] auto start failed: %s', e?.message || e));
    });
  }
  // 审批与托管会话事件：桌面待审批面板 / 智能体运行窗口实时刷新
  approver.onEvent((e) => {
    if (e?.type === 'session.started' || e?.type === 'session.updated' || e?.type === 'task-done') {
      try { workItems.handleApproverEvent(e); } catch (err: any) { logger.warn('[WorkItems] 事件回写失败: %s', err?.message || err); }
    }
    if (e?.type === 'open-session') {
      // 点击桌面完成通知：唤醒主窗口并让运行窗口聚焦到该会话
      sendToRenderer('approver:event', e);
      try { showWindow(); } catch { /* ignore */ }
      return;
    }
    sendToRenderer('approver:event', e);
    if (
      e?.type === 'approval.required' || e?.type === 'approval.decided' || e?.type === 'task-done' ||
      e?.type === 'dev.question' || e?.type === 'dev.plan' || e?.type === 'dev.interaction.done'
    ) {
      broadcastMobileEvent('approver:event', e);
    }
  });
  startupElapsed('services started');

  // 移动端本机网关：默认关，设置页开启后随启动自启
  if (appConfig.getConfig('mobileEnabled') === '1') {
    void startMobileGatewayFromConfig().then((r) => {
      if (!r.ok) logger.error('[Mobile] 自动启动失败: %s', r.error);
    });
  }
  // frpc 内网穿透：随 App 托管，异常退出自动重连
  if (appConfig.getConfig('frpcEnabled') === '1') {
    void startFrpc(resolveFrpcPaths()).then((r) => {
      if (!r.ok) logger.error('[Frpc] 自动启动失败: %s', r.error);
    });
  }
  // 知识库 MCP：默认开（仅 127.0.0.1 + token 鉴权），对外提供笔记库检索。
  // 已挪到 runAfterWindowReady（窗口显示后）启动——SDK 冷加载会占住主线程，见上方注释。

  updateTrayMenu(getServicesStatus());

  backgroundReady = true;
});

app.on('before-quit', () => {
  (app as any).isQuitting = true;
  backup.stopAutoBackup();
  stopAllServices();
  db.close();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // Don't quit - keep running in tray
  }
});

app.on('activate', () => {
  if (mainWindow === null) createWindow();
  else showWindow();
});
