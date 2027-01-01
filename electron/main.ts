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
import * as agentPrefs from './services/agent-prefs';
import * as prefDrafts from './services/pref-drafts';
import * as chatDigest from './services/chat-digest';
import * as appConfig from './services/app-config';
import { moveNoteFile, quickCaptureNote, safeNoteAbs, toNoteRel } from './services/note-files';
import { runPi, listPiModels, listBuiltinModelConfigs, saveBuiltinModelConfigs, testBuiltinModelConnection, syncDefaultModelSettings, resetPiSession, resetAllPiSessions, streamingPiSessionMode, steerPiSession, abortSession } from './services/pi-agent';
import * as mcpManager from './services/mcp-manager';
import { agentVersions } from './services/agent-versions';
import { buildDataToolDefs } from './services/tools';
import { followUpFeishuSession, buildKbPrompt } from './services/task-runner';
import * as backup from './services/backup';
import * as feishu from './services/feishu';
import { recordInboxMessage } from './services/inbox-store';
import * as emailImap from './services/email-imap';
import * as workspace from './services/workspace';
import * as workItems from './services/work-items';
import * as workPlan from './services/work-plan';
import { resolveFeishuTarget, listRoutingProjects, bindChatToProject, buildProjectChoiceText, stashPendingBody, takePendingBody, markAskedChoice, isAwaitingChoice, clearAskedChoice, buildProjectButtons, boundProjectId, needsProjectChoice, stashPendingFollowup, peekPendingFollowup, clearPendingFollowup, resolveFeishuAsker, buildAskerNote, describeFeishuAsker, buildFeishuAckText, isFeishuAccessAllowed } from './services/feishu-router';
import * as scheduler from './services/scheduler';
import * as pageData from './services/page-data';
import * as noteTodo from './services/note-todo';
import * as todoFile from './services/todo-file';
import * as noteReminder from './services/note-reminder';
import { nowLocal } from './services/time-util';
import * as recurringTodo from './services/recurring-todo';
import * as notesGitSync from './services/notes-git-sync';
import { agentRadar } from './services/agent-radar';
import { startRadarDigest, setRadarDigestEnabled, backfillSummaries, requestDigest, requestDigestForce, requestDigestForceBatch, requestDigestRefresh, notifyAgentTurnDone, runDigestAll, digestAllStatus, cancelDigestAll, onDigestAllProgress, sessionRounds, distillProjectsManual, digestChatSession, digestAfterTurn, startChatDigest, requestBrief, getBriefStatus, getBriefCounts, onBriefEvent, askRadar, getWeekly, distillProjectMemoryDraft } from './radar/digest-client';
import { resumeCards } from './radar/radar-project-memory';
import { saveResultToNote } from './services/note-output';
import { ensureNoteLayout, getDefaultNoteRoot, getNoteLibrary, migrateNoteLibraryFromProjects, MENG_TIDE_TOOL, SESSIONS_DIR, WORK_ITEMS_DIR, WORK_ROOT } from './radar/note-layout';
import { findSummaryNoteFile } from './radar/note-import';
import { hasSummaryNotesDir, summariesFromNotes, summaryDateCountsFromNotes, findSummaryNote, summaryNoteRelPath, invalidateSummaryNotes } from './radar/note-summaries';
import { upgradeLegacySummaryNotes } from './radar/note-upgrade';
import { approver } from './approval/approver';
import * as runStore from './approval/run-store';
import { buildDevProjectPickerCard } from './approval/dev-cards';
import { stashFollowup } from './approval/task-notify';
import { startMobileGateway, stopMobileGateway, mobileGatewayStatus, requestMobilePairCode, broadcastMobileEvent } from './mobile/gateway';
import { startFrpc, stopFrpc, restartFrpc, frpcStatus, resolveFrpcPaths } from './mobile/frpc';
import { startKbMcpServer, stopKbMcpServer, kbServerStatus, regenKbToken, manualReindex, bootstrapKbIndex, kbSyncNotes, kbReportIndexGap, kbRefreshIndex, startNoteImport, runNoteImport, ensureSessionWatch, reportSessionGap, onSummariesChanged } from './radar/kb-client';
import { knowledgeSearch, listProjectMemories, sanitizeQueryOverride } from './kb/knowledge-search';
import { migrateMemoryIntoWork, migrateProcessEntriesToFiles, addProjectEntryByName } from './memory/memory-store';
import logger from './services/logger';
import { syncCheckedDone, checkDigestTodo, checkDigestFollowup } from './services/note-digest';
import { notify } from './services/notify';
import { isDesktopForeground } from './services/desktop-presence';
import * as devStore from './approval/dev-store';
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
// dev 与打包版 userData 路径不同（mengtide-desktop / MengTide），二者互不抢锁，可并行。
// 命令行后台作业（全量重摘 / 回滚）：无窗口、无 GPU 渲染、不抢日常实例的单实例锁——
// 作为纯后台轻量进程运行，可由日常 App 并行打开（写库通过 digest 锁文件协调，见 digest-client）。
const CLI_HEADLESS_JOB = process.argv.includes('--regen-digest') || process.argv.includes('--restore-digest-backup');
if (CLI_HEADLESS_JOB) {
  try { app.disableHardwareAcceleration(); } catch { /* ignore */ }
  try { app.commandLine.appendSwitch('disable-gpu'); } catch { /* ignore */ }
}
const gotSingleInstanceLock = CLI_HEADLESS_JOB ? true : app.requestSingleInstanceLock();
if (!CLI_HEADLESS_JOB && !gotSingleInstanceLock) {
  logger.info('[Startup] 已有实例在运行，第二个实例退出');
  app.quit();
} else if (!CLI_HEADLESS_JOB) {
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
  tray.setToolTip('MengTide - 运行中');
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

/**
 * 工作项「待验收」提醒：开发执行成功、工作项状态自动转为待验收时触发。
 *   - 应用内：推 work-review 事件，任意页面右下角弹出「去验收」通知，点开直达工作项；
 *   - 桌面系统通知：应用在后台时弹出，点击唤醒窗口并跳到工作项；
 *   - 飞书：已启用且有目标会话时推一条文字提醒（优先发回该开发会话来源聊天）。
 */
function notifyWorkItemReview(review: { workItemId: number; runId?: string; title: string; projectName?: string }): void {
  try {
    sendToRenderer('approver:event', {
      type: 'work-review',
      workItemId: review.workItemId,
      title: review.title,
      projectName: review.projectName || '',
    });
  } catch { /* 渲染层事件失败不影响通知 */ }
  if (!isDesktopForeground()) {
    notify(
      `📋 待验收 · ${review.projectName || '工作项'}`,
      review.title || `工作项 #${review.workItemId}`,
      () => {
        showWindow();
        sendToRenderer('approver:event', { type: 'open-work-item', workItemId: review.workItemId });
      },
    );
  }
  try {
    if (!feishu.isRunning()) return;
    let chatId = '';
    try {
      const rec = review.runId ? devStore.getDevSession(review.runId) : null;
      const recChat = String(rec?.chatId || '').trim();
      if (recChat && !/^mobile(?:[:#_-]|$)/i.test(recChat)) chatId = recChat;
    } catch { /* 来源会话查不到时回落默认会话 */ }
    if (!chatId) chatId = String(appConfig.getConfig('feishuChatId') || '').trim();
    if (!chatId) return;
    void feishu.sendTextToChat(
      chatId,
      `📋 待验收：${review.title || '工作项 #' + review.workItemId}\n开发任务已完成，工作项已自动转为「待验收」。打开 MengTide 工作项 #${review.workItemId} 验收通过即可关闭。`,
    ).catch((err: any) => logger.warn('[WorkItems] 飞书待验收提醒发送失败: %s', err?.message || err));
  } catch (err: any) {
    logger.warn('[WorkItems] 飞书待验收提醒失败: %s', err?.message || err);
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
    title: 'MengTide 梦涛 · 个人 AI 工作台',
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
  feishu.replyCard(msg, prefix + convertMarkdownForFeishu(text || '（无输出）'), opts.incomplete ? '⏱ 已中止（部分输出）' : '🤖 MengTide', {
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

  // ===== 提问人识别：按旧版单主人配置（feishuOwnerOpenId）判断是否主人，提示词据此区分「我」指谁 =====
  const ownerOpenId = String(appConfig.getConfig('feishuOwnerOpenId') || '').trim();
  const asker = resolveFeishuAsker(msg.sender, {
    chatType: msg.chatType,
    name: feishu.getSenderName(msg.sender),
    ownerOpenId,
  });
  const askerNote = buildAskerNote(asker);
  // 接单回复里的称呼：飞书昵称，未配置时回落「用户」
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

  // 配置了主人 open_id 时只允许主人本人使用；未配置则不限制发送者
  if (ownerOpenId && !isFeishuAccessAllowed(asker)) {
    logger.warn('[Feishu] 非工作台主人的飞书用户，已拒绝消息（避免泄露知识库 / 项目信息）');
    feishu.replyCard(
      msg,
      `🔒 你不是这台工作台的主人（open_id 不匹配），暂时不能通过飞书使用对话或查询信息。

如需调整，请在电脑端设置里修改主人 open_id 配置。`,
      '🔒 仅工作台主人可用'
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
          feishu.replyCard(msg, '⚠️ 还没有可用的代码工作区。请先在电脑端左侧导航的「工作区」页点「登记工作区」添加代码目录，再通过飞书 /开发 派活。', '⚠️ 无代码工作区');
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
        feishu.replyCard(msg, buildFeishuAckText({ name: ackName }), '🤖 MengTide');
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
        feishu.replyCard(msg, buildFeishuAckText({ name: ackName }), '🤖 MengTide');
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
      feishu.replyCard(msg, '⚠️ 请先在电脑端左侧导航的「工作区」页点「登记工作区」添加代码目录，配置完成后即可通过飞书派活。', '⚠️ 项目未配置');
      return;
    }

    if (needsProjectChoice(target, allProjects.length)) {
      // 只有 /项目 没写项目名（或项目名认不出来）才走到这里：正文暂存 → 用户点按钮或回序号 → 自动执行挂起的那条消息。
      // 普通提问（未点名项目）在路由层已默认落笔记库 / 知识库问答，不会弹卡片。
      // 会话绑定变成卡片上的默认选项「就用当前项目」；真正接着原会话聊的是结果卡片的「💬 接着问」按钮（continue_task）。
      if (!allProjects.length) {
        // 没有可选项目（只有默认笔记库）：直接按默认问答执行，不再问
        feishu.replyCard(msg, '当前没有可切换的工作区，普通提问会默认走笔记库 / 知识库问答；需要指定工作区请先在桌面端「工作区」页登记。', '📂 没有可选项目');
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
    // 提示词走项目口径（项目身份 + 项目记忆 / 蒸馏档案），与桌面「工作区问答」同一套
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
    // 工作区派活记成 mode='project'：会话挂在工作区上，并入 工作区页时间线，在对话页 / 工作区页都能续聊
    db.chat.createSession(sessionId, feishuProjectId, bodyText.slice(0, 30), feishuWs ? 'project' : 'kb', 'pi', 'feishu', msg.chatId || '');
    db.chat.addMessage(sessionId, 'user', bodyText, 'general', turnImages.length ? turnImages : undefined);
    feishuRunningSessions.add(sessionId);
    activeSessionId = sessionId;
    logger.info(' SessionId: %s | project: %s (%s)', sessionId, feishuProject.name, feishuProjectId);

    // 检索由 agent 自己跑：用 bash（rg/find/grep）搜、用 read 读，直接对着项目目录操作。
    // 笔记库项目走 buildKbPrompt；工作区走项目口径 buildProjectPrompt（与桌面项目对话同一份）。
    // 工作区派活：与桌面工作区问答共用 buildProjectContext——自动检索本工作区相关历史对话片段注入提示词，
    // 参考记录随回答一起落库，工作区页点开这条回答时能看到并点开被参考的历史记录
    const projectCtx = feishuWs && feishuWs.workspace
      ? workspace.buildProjectContext(feishuWs.workspace, bodyText, projectDir, askerNote, { excludeSessionId: sessionId })
      : null;
    const projectRefs = projectCtx ? projectCtx.refs : [];
    const prompt = projectCtx
      ? projectCtx.prompt
      : buildKbPrompt(feishuProject.name, projectDir, bodyText, undefined, askerNote);
    const toolDefs: any[] = [];
    // 数据集工具按目标项目目录绑定、cwd 也用目标项目目录，两者必须与落库的 project_id 同源，
    // 否则会出现「会话记在项目 B、AI 却读写项目 A 目录」的跨项目错位。
    toolDefs.push(...(await buildDataToolDefs(projectDir)));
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
  try { notesGitSync.restart(); } catch { /* 同步服务重启失败不影响换库 */ }
  try { upgradeLegacySummaryNotes('换库'); } catch { /* 升级失败不阻断换库 */ }
  void runNoteImport('换库').catch(() => {});
  pageData.invalidateDigest();
  try { void kbSyncNotes().catch(() => {}); } catch {}
  return getNoteLibrary();
}

ipcMain.handle('kb:getDir', () => getDefaultNoteRoot() || appConfig.getNotesDir() || '');

ipcMain.handle('kb:list', () => {
  const lib = getNoteLibrary();
  if (!lib) return [];
  // 笔记文件数直接读本地索引表计数（毫秒级）；不再借道 page-data worker 扫盘——
  // 那个 worker 是单线程队列，正在跑 digest 全量扫描时会把 kb:list 一起堵住，工作区页首屏就卡在它后面。
  let docCount = 0;
  try { docCount = Number((db.qOne('SELECT COUNT(*) AS c FROM kb_note_docs') || {}).c) || 0; } catch { /* 索引表尚未建好时按 0 */ }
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

// ========== 笔记库 Git 自动同步（AI 摘要等 qihang-work/ 自动提交 / 拉取 / 推送） ==========
ipcMain.handle('git-sync:status', () => notesGitSync.getStatusAsync());
ipcMain.handle('git-sync:runNow', () => notesGitSync.syncNow('manual', true));
ipcMain.handle('git-sync:setEnabled', (_, { enabled }: any) => notesGitSync.setEnabled(Boolean(enabled)));

// ========== 笔记库 → SQLite 记录补齐（2026-12-18）============
// 背景：笔记库里的 .md 文件与 SQLite 的索引/会话表可能对不上（文件在、记录没有）。
// 这里做两件事：① 先出缺口报告（只读，告诉用户差多少）；② 一键补齐：
//   - 笔记索引（kb_note_docs + kb_note_fts）：差量同步，只补磁盘有、索引表没有的；
//   - 会话正本（qihang-work/会话/*.md → radar.db 影子行）：走 note-import 管道回填。
// 会话回填由 worker 异步落库，因此补齐后再复查一次给出「补齐后」结果。
ipcMain.handle('kb:backfill', async () => {
  try {
    const notesBefore = await kbReportIndexGap();
    const sessionsBefore = await reportSessionGap();

    // 补齐：笔记索引差量同步（缺的文件会因无索引行而被写入）
    const index = await kbRefreshIndex();
    // 补齐：会话文件 → radar.db 影子行（worker 异步）
    const imported = await runNoteImport('手动补齐');
    await new Promise((r) => setTimeout(r, 1500));  // 等 worker 落库
    const notesAfter = await kbReportIndexGap();
    const sessionsAfter = await reportSessionGap();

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
ipcMain.handle('kb:gap', async () => {
  try {
    const notes = await kbReportIndexGap();
    const sessions = await reportSessionGap();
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
// 笔记选择器：默认笔记库里全部 Markdown 笔记的相对路径（跳过隐藏目录 / 附件 / 工作项正本）
ipcMain.handle('notes:listMarkdown', () => {
  const root = getDefaultNoteRoot();
  if (!root || !fs.existsSync(root)) return [];
  const out: Array<{ rel: string; name: string; mtime: number }> = [];
  const skipDirs = new Set(['.obsidian', '.git', 'node_modules', '_附件']);
  const walk = (dir: string, depth: number): void => {
    if (out.length >= 800 || depth > 8) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        const relDir = path.relative(root, full).replace(/\\/g, '/');
        if (relDir === WORK_ITEMS_DIR || relDir.startsWith(`${WORK_ITEMS_DIR}/`)) continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
        try {
          const st = fs.statSync(full);
          out.push({ rel: path.relative(root, full).replace(/\\/g, '/'), name: entry.name, mtime: st.mtimeMs });
        } catch { /* 读取失败跳过 */ }
      }
      if (out.length >= 800) return;
    }
  };
  walk(root, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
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
    // 允许 ../ 引用（如笔记另存到别的目录后指回收件箱 _附件/）；越出笔记库根目录的会被 readNoteAssets 拦掉
    if (path.isAbsolute(rel)) continue;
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
  if (isQihangWorkAbs(dir, abs)) return { ok: false, error: QIHANG_WORK_READONLY_ERROR };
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
    try { void kbSyncNotes().catch(() => {}); } catch {}
    return { ok: true, mtimeMs: fs.statSync(abs).mtimeMs };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ========== 笔记文件管理：新建（笔记 / 文件夹）、重命名、删除（进回收站）、快速记笔记 ==========
/** qihang-work/ 是 MengTide 自己维护的目录（工作项索引、会话摘要等）：笔记库界面只读，不允许在这里新建 / 改 / 删 */
function isQihangWorkAbs(dir: string, abs: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(abs)).replace(/\\/g, '/');
  return rel === WORK_ROOT || rel.startsWith(WORK_ROOT + '/');
}
const QIHANG_WORK_READONLY_ERROR = 'qihang-work 由 MengTide 自动维护，笔记库里只能查看不能编辑';

ipcMain.handle('notes:create', (_, { dir, filePath, type, content }) => {
  const root = safeNoteAbs(dir, '');
  if (!root) return { ok: false, error: '笔记库目录不存在' };
  const abs = safeNoteAbs(dir, filePath);
  if (!abs || abs === root) return { ok: false, error: '路径无效或越权' };
  if (isQihangWorkAbs(dir, abs)) return { ok: false, error: QIHANG_WORK_READONLY_ERROR };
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
    try { void kbSyncNotes().catch(() => {}); } catch {}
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
  if (isQihangWorkAbs(dir, fromAbs) || isQihangWorkAbs(dir, toAbs)) return { ok: false, error: QIHANG_WORK_READONLY_ERROR };
  if (!fs.existsSync(fromAbs)) return { ok: false, error: '原文件不存在' };
  if (fs.existsSync(toAbs) && toAbs !== fromAbs) return { ok: false, error: '目标位置已有同名文件或文件夹' };
  if (/\.(md|markdown)$/i.test(fromAbs) && !/\.(md|markdown|txt)$/i.test(toAbs)) {
    return { ok: false, error: '笔记文件名需要保留扩展名' };
  }
  try {
    fs.mkdirSync(path.dirname(toAbs), { recursive: true });
    fs.renameSync(fromAbs, toAbs);
    pageData.invalidateDigest();
    try { void kbSyncNotes().catch(() => {}); } catch {}
    return { ok: true, relPath: toNoteRel(root, toAbs) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});

ipcMain.handle('notes:move', (_, { dir, filePath, folder }) => {
  const r = moveNoteFile(dir, String(filePath || ''), String(folder || ''));
  if (r.ok && r.fromRel && r.relPath && r.fromRel !== r.relPath) {
    try { workItems.syncNoteMoved(r.fromRel, r.relPath); } catch (e: any) { console.warn('[notes:move] 同步工作项关联失败', e?.message || e); }
    pageData.invalidateDigest();
    try { void kbSyncNotes().catch(() => {}); } catch {}
  }
  return r;
});
ipcMain.handle('notes:delete', async (_, { dir, filePath }) => {
  const root = safeNoteAbs(dir, '');
  if (!root) return { ok: false, error: '笔记库目录不存在' };
  const abs = safeNoteAbs(dir, filePath);
  if (!abs || abs === root) return { ok: false, error: '路径无效或越权' };
  if (isQihangWorkAbs(dir, abs)) return { ok: false, error: QIHANG_WORK_READONLY_ERROR };
  if (!fs.existsSync(abs)) return { ok: false, error: '文件不存在' };
  try {
    try {
      await shell.trashItem(abs);
    } catch {
      fs.rmSync(abs, { recursive: true, force: true });
    }
    pageData.invalidateDigest();
    try { void kbSyncNotes().catch(() => {}); } catch {}
    return { ok: true, relPath: toNoteRel(root, abs) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});

ipcMain.handle('notes:quickCapture', (_, { dir, mode, title, content, folder }) => {
  const result = quickCaptureNote(dir, { mode, title, content, folder });
  if (result.ok) {
    pageData.invalidateDigest();
    try { void kbSyncNotes().catch(() => {}); } catch {}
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
  if (isQihangWorkAbs(dir, mdAbs)) return { ok: false, error: QIHANG_WORK_READONLY_ERROR };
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
  { question, sessionId, projectDir, images, agent, modelName, mcpServerId, outputTarget, purpose }:
    { question: string; sessionId?: string; projectDir?: string; images?: any[]; agent?: string; modelName?: string; mcpServerId?: string; outputTarget?: string; purpose?: string },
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
      // 只给「新对话」这类占位标题的会话用首条问题命名；已有正式标题（如出计划对话 / 工作项关联标题）保留
      const curTitle = String(sessionRow?.title || '').trim();
      const placeholderTitle = !curTitle || curTitle === '新对话' || curTitle === '新任务' || curTitle === '（无标题）';
      if (placeholderTitle && purpose !== 'plan') {
        const title = question.length > 30 ? question.slice(0, 30) + '...' : question;
        db.chat.updateSessionTitle(sid, title);
      }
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

    // 对话进行中继续补充：同一会话的 pi agent 还在跑时，不另起一轮，直接把这条消息作为 steer
    // 注入当前回合（当前助手回合的工具结算后、下一次模型调用前被模型看到，与 Claude Code 执行中继续发消息一致）。
    // 只在工具模式一致时注入：出计划（只读）还在跑时发来的执行消息不注入只读回合，等本轮结束按新工具模式另起一轮。
    const streamingMode = streamingPiSessionMode(sid);
    if (streamingMode) {
      const wantReadOnly = !!(wsChat && wsChat.ok && wsChat.workspace) && (purpose === 'plan' || purpose === 'query');
      if ((streamingMode === 'readonly') === wantReadOnly) {
        const steerRes = await steerPiSession(sid, question, images);
        if (steerRes.ok) {
          logger.info('[Chat] 会话 %s 运行中继续补充: %d字%s', sid, question.length, images?.length ? ` +${images.length}张图` : '');
          emit('chat:status', { sessionId: sid, text: '已补充到当前执行中…' });
          return;
        }
        logger.warn('[Chat] 补充消息注入失败，按新一轮处理: %s', steerRes.error || '');
      }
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
    // MCP 专属对话只允许所选 MCP 服务暴露的工具。
    if (!scopedServer) {
      // 输出到笔记库模式补齐报告/任务类工具（与定时任务同一套口径）
      if (outputMode) {
        const { buildReportToolDefs } = require('./services/tools');
        toolDefs.push(...(await buildReportToolDefs(undefined)));
      }
    }

    // 项目库会话（mode='kb'，飞书来源）在软件内续聊时，与飞书侧同一份提示词骨架：
    // pi 会话文件每轮只带本轮 prompt，上一轮的项目路径/AGENTS.md 约束不会自动延续
    let turnPrompt = question;
    if (wsChat && wsChat.ok && wsChat.workspace) {
      // 项目对话：工作目录是真实代码目录，提示词带上项目身份、项目记忆 / 档案，
      // 以及系统自动检索出的本项目相关历史对话片段（参考记录随回答落库并返回前端）
      // 出计划对话（purpose=plan）：只读出计划口径；purpose=query：只读查询；其余（chat）：项目内正常对话，不限制只读
      const wsMode = purpose === 'plan' ? 'plan' : purpose === 'query' ? 'query' : 'chat';
      const ctx = workspace.buildProjectContext(wsChat.workspace, question, projectDir, undefined, { excludeSessionId: sid, mode: wsMode });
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
    // 项目对话里只有「出计划 / 只读查询」限制只读；普通 AI 对话（purpose=chat）正常可用全部工具
    const projectReadOnly = !!(wsChat && wsChat.ok && wsChat.workspace) && (purpose === 'plan' || purpose === 'query');
    await runPi({
      prompt: turnPrompt,
      sessionId: sid,
      cwd: projectDir || undefined,
      modelPattern,
      images,
      customTools: toolDefs,
      readOnly: projectReadOnly,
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
          // 工作台对话沉淀：回合结束立即把本轮对话并入摘要（qihang-work/会话/，与外部会话摘要同目录），落盘后通知摘要列表刷新
          if (String(sessionRow?.source || 'ui') === 'ui') {
            void digestAfterTurn(sid).then((r) => {
              if (r && r.ok && r.updated) sendToRenderer('chat:digest-updated', { sessionId: sid, rel: r.rel || '' });
            });
          }
        }
      },
      onError: (err) => emit('chat:error', { sessionId: sid, text: err }),
    });
  } catch (err: any) {
    emit('chat:error', { sessionId: sid, text: err.message });
  }
}
ipcMain.handle('chat:send', (_, payload) => runChatTurn(payload, emitChatEvent));
// 停止当前正在跑的对话回合（停止后可换模型重新提问）
ipcMain.handle('chat:abort', async (_, { sessionId } = {}) => {
  if (!sessionId) return { ok: false, error: '缺少 sessionId' };
  await abortSession(String(sessionId));
  return { ok: true };
});
// 统一 AI 对话的 Claude Code 形式：在工作区代码目录启动受管 Claude Code 会话（用默认配置：默认模型 / 默认权限）
ipcMain.handle('chat:claude:start', async (_, { workspaceId, prompt, title, images } = {}) => {
  const target = workspace.resolveChatProject(Number(workspaceId));
  if (!target || !target.ok || !target.cwd || !target.workspace) {
    return { ok: false, error: (target && target.error) || '本机没有这个项目的目录，无法发起 Claude Code 对话' };
  }
  const text = String(prompt || '').trim();
  const imgs = Array.isArray(images) ? images : [];
  if (!text && !imgs.length) return { ok: false, error: '对话内容不能为空' };
  const t = String(title || '').trim() || ((text || '图片对话').length > 30 ? (text || '图片对话').slice(0, 30) + '...' : (text || '图片对话'));
  const res = await approver.dispatchTask({
    agent: 'claude', cwd: target.cwd, title: t, prompt: text || '请查看这张图片', mode: 'managed',
    ...(imgs.length ? { images: imgs } : {}),
  });
  return res;
});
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
ipcMain.handle('chat:digest', async (_, { sessionId } = {}) => {
  try {
    const sid = String(sessionId || '');
    const r = await digestChatSession(sid, 'manual');
    if (r.ok && r.updated) sendToRenderer('chat:digest-updated', { sessionId: sid, rel: r.rel || '' });
    return r;
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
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
    setRadarDigestEnabled(on);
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
ipcMain.handle('radar:messages', (_, { tool, sessionId, limit }) => {
  try {
    if (String(tool || '') === MENG_TIDE_TOOL) return { ok: true, rows: chatDigest.getChatSessionMessages(String(sessionId || '')) };
    // limit 缺省 2000；分段摘要按块定位消息时传更大的值（超长会话的尾部）
    return { ok: true, rows: agentRadar.getMessages(String(tool || ''), String(sessionId || ''), limit ? Number(limit) : undefined) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rows: [] };
  }
});
// 分段摘要（详情页 / 摘要页）：库里的块（用户原始问题 + 该段摘要）+ 进行中的尾巴
ipcMain.handle('radar:rounds', async (_, { tool, sessionId }) => {
  try {
    const t = String(tool || ''), sid = String(sessionId || '');
    if (t === MENG_TIDE_TOOL) return { ok: true, rounds: [], tail: null };
    return { ok: true, ...(await sessionRounds(t, sid)) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rounds: [], tail: null };
  }
});
// 全量重摘（分块摘要）：启动后立即返回当前进度，后续进度走 radar:digest:event 事件 / status 轮询
ipcMain.handle('radar:digest-all', (_, { concurrency }) => {
  try {
    if (!agentRadar.isEnabled()) return { ok: false, error: '智能体雷达未开启' };
    runDigestAll({ concurrency: Number(concurrency) || undefined }).catch((e: any) => logger.warn('[RadarDigest] 全量重摘作业异常: %s', e?.message || e));
    return { ok: true, progress: digestAllStatus() };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
ipcMain.handle('radar:digest-all-status', () => ({ ok: true, progress: digestAllStatus() }));
ipcMain.handle('radar:digest-all-cancel', () => ({ ok: true, cancelled: cancelDigestAll() }));
ipcMain.handle('radar:state-events', (_, { tool, sessionId }) => {
  try {
    if (String(tool || '') === MENG_TIDE_TOOL) return { ok: true, rows: [] };
    return { ok: true, rows: agentRadar.stateEvents(String(tool || ''), String(sessionId || '')) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), rows: [] };
  }
});
// ========== MengTide 自有对话摘要（统一目录 qihang-work/会话/，type: chat-session）接入会话摘要详情 / 原文回看 ==========
/** 工作台自有对话的会话信息（与雷达会话详情页同形，供摘要详情 / 会话详情复用） */
function mengTideSessionInfo(sid: string): any | null {
  if (!sid) return null;
  const row = findSummaryNote(MENG_TIDE_TOOL, sid);
  const note = chatDigest.readChatDigestNote(sid);
  let session: any = null;
  try { session = db.chat.getSession(sid); } catch { session = null; }
  if (!row && !note && !session) return null;
  const meta = note?.meta;
  const mark = Number(meta?.digest_mark || 0) || Number(meta?.digested_up_to || 0);
  const stats = chatDigest.chatDialogueStats(sid, mark);
  return {
    tool: MENG_TIDE_TOOL,
    sessionId: sid,
    title: row?.title || String(meta?.title || '') || String(session?.title || '') || '（无标题）',
    originalTitle: '',
    summary: row?.summary || note?.summary || '',
    category: '',
    projectDir: row?.projectDir || String(meta?.project_dir || ''),
    summaryAt: row?.summaryAt || 0,
    summaryCreatedAt: row?.summaryCreatedAt || 0,
    summaryUpdatedAt: row?.summaryUpdatedAt || 0,
    summaryMsgCount: mark,
    firstUser: stats.firstUser,
    userMsgCount: stats.userTotal,
    dialogueStats: { total: stats.total, covered: stats.covered, userTotal: stats.userTotal },
    messageCount: stats.total,
    state: 'idle',
    frozen: 0,
    muted: 0,
    valueScore: 0,
    archiveSummary: '',
  };
}

/** 批量重摘 MengTide 自有对话摘要（按筛选命中的会话摘要笔记逐条全文重摘，后台串行） */
function regenMengTideBatch(opts: { q?: string; date?: string }): number {
  const rows = summariesFromNotes({ tool: MENG_TIDE_TOOL, q: opts.q, date: opts.date, page: 1, pageSize: 200 }).rows;
  if (!rows.length) return 0;
  void (async () => {
    for (const r of rows) {
      try { await digestChatSession(r.sessionId, 'regen'); } catch { /* 单条失败继续下一条 */ }
    }
  })();
  return rows.length;
}

ipcMain.handle('radar:session-info', (_, { tool, sessionId }) => {
  try {
    const t = String(tool || ''), sid = String(sessionId || '');
    if (t === MENG_TIDE_TOOL) return { ok: true, info: mengTideSessionInfo(sid) };
    // 摘要内容直接读笔记库正本 md（有摘要正本时以 md 为准；会话消息数/存档终稿等元信息仍可取自本机 radar.db）
    const noteInfo = findSummaryNote(t, sid);
    const dbInfo = agentRadar.sessionInfo(t, sid);
    // 原始问题（首条用户消息）+ 对话口径统计：界面计数用「对话」（用户/AI 正文，不含思考/工具调用记录），
    // 摘要覆盖范围也按对话口径算（summaryMsgCount 是原始记录游标，经 dialogueStats 折算成对话条数）。
    // 其他设备（本机没有该会话的消息，只在笔记库里有同步来的正本 md）读不到 radar_message →
    // 退回正本 frontmatter 里落盘时写入的 originalQuestion / dialogueTotal / dialogueCovered / userTotal。
    const liveDialogue = agentRadar.dialogueStats(t, sid, Number((dbInfo && dbInfo.summaryMsgCount) || 0));
    const dialogueStats = liveDialogue.total > 0 ? liveDialogue : {
      total: Number(noteInfo?.dialogueTotal) || 0,
      covered: Number(noteInfo?.dialogueCovered) || 0,
      userTotal: Number(noteInfo?.userTotal) || 0,
    };
    const firstUser = agentRadar.firstUserMessage(t, sid) || String(noteInfo?.originalQuestion || '');
    const userMsgCount = Number(liveDialogue.userTotal) || dialogueStats.userTotal;
    if (noteInfo) {
      const merged: any = {
        ...(dbInfo || {}),
        ...noteInfo,
        title: noteInfo.title || String((dbInfo && dbInfo.title) || ''),
        originalTitle: noteInfo.originalTitle || String((dbInfo && dbInfo.originalTitle) || ''),
        projectDir: noteInfo.projectDir || String((dbInfo && dbInfo.projectDir) || ''),
        messageCount: (dbInfo && dbInfo.messageCount != null) ? dbInfo.messageCount : 0,
        archiveSummary: (dbInfo && dbInfo.archiveSummary) || '',
        frozen: (dbInfo && dbInfo.frozen) || 0,
        muted: (dbInfo && dbInfo.muted) || 0,
        valueScore: (dbInfo && dbInfo.valueScore) || 0,
        firstUser,
        userMsgCount,
        dialogueStats,
      };
      return { ok: true, info: merged };
    }
    return { ok: true, info: dbInfo ? { ...dbInfo, firstUser, userMsgCount, dialogueStats } : dbInfo };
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
    if (String(tool || '') === MENG_TIDE_TOOL) return { ok: false, error: 'MengTide 对话摘要不支持冻结/解冻' };
    return { ok: agentRadar.unfreeze(String(tool || ''), String(sessionId || '')) };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 手动存档（冻结）：写标记 + 即时入队 AI 摘要（存档才摘要）
ipcMain.handle('radar:freeze', (_, { tool, sessionId }) => {
  try {
    if (String(tool || '') === MENG_TIDE_TOOL) return { ok: false, error: 'MengTide 对话摘要不支持存档' };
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
ipcMain.handle('radar:digest-backfill', async () => {
  try {
    return { ok: true, count: await backfillSummaries() };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), count: 0 };
  }
});
// 手动强制重摘（详情页「重新生成摘要」）：免门槛直接全文重摘
ipcMain.handle('radar:summary-regen', async (_, { tool, sessionId }) => {
  try {
    const t = String(tool || ''), sid = String(sessionId || '');
    if (t === MENG_TIDE_TOOL) {
      const r = await digestChatSession(sid, 'regen');
      return { ok: !!r.ok, error: r.ok ? undefined : (r.error || '重新生成失败') };
    }
    requestDigestForce(t, sid);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 手动「立即更新摘要」（摘要页/会话页）：实时滚动修订，只绕过冷却与价值分门槛，不闭合轮次
ipcMain.handle('radar:summary-refresh', async (_, { tool, sessionId }) => {
  try {
    const t = String(tool || ''), sid = String(sessionId || '');
    if (t === MENG_TIDE_TOOL) {
      const r = await digestChatSession(sid, 'draft');
      return { ok: !!r.ok, error: r.ok ? undefined : (r.error || r.skipped || '更新失败') };
    }
    if (!agentRadar.isEnabled()) return { ok: false, error: '智能体雷达未开启' };
    if (!t || !sid) return { ok: false, error: '缺少会话标识' };
    requestDigestRefresh(t, sid);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});
// 批量强制重摘（摘要视图按筛选范围）：命中的摘要会话逐条免门槛全文重摘
ipcMain.handle('radar:summary-regen-batch', async (_, opts) => {
  try {
    const tool = opts?.tool ? String(opts.tool) : undefined;
    const q = opts?.q ? String(opts.q) : undefined;
    const date = opts?.date ? String(opts.date) : undefined;
    if (tool === MENG_TIDE_TOOL) {
      return { ok: true, count: regenMengTideBatch({ q, date }) };
    }
    let chatCount = 0;
    if (!tool) chatCount = regenMengTideBatch({ q, date });
    const radarCount = await requestDigestForceBatch({
      tool,
      q,
      category: opts?.category ? String(opts.category) : undefined,
      date,
    });
    return { ok: true, count: radarCount + chatCount };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e), count: 0 };
  }
});
// 摘要落盘文件定位（摘要详情/会话详情「打开摘要文件」）：按会话短 id 找正本文件，跳笔记打开
ipcMain.handle('radar:summary-note-file', (_, { tool, sessionId }) => {
  try {
    const t = String(tool || ''), sid = String(sessionId || '');
    if (t === MENG_TIDE_TOOL) {
      const row = findSummaryNote(MENG_TIDE_TOOL, sid);
      if (!row) return { ok: false, error: '还没有生成摘要文件（对话结束后会自动生成）' };
      const lib = getNoteLibrary();
      const rel = summaryNoteRelPath(row.file) || `${SESSIONS_DIR}/${row.file}`;
      return { ok: true, rel, fileName: row.file, libId: lib?.id ?? null };
    }
    const hit = findSummaryNoteFile(sid);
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
    if (String(tool || '') === MENG_TIDE_TOOL) return { ok: false, error: 'MengTide 对话摘要不支持无价值标记' };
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
ipcMain.handle('kbmcp:status', async () => await kbServerStatus());
ipcMain.handle('kbmcp:set-enabled', async (_, { enabled }) => {
  try {
    const on = enabled === true || String(enabled) === '1';
    appConfig.saveConfig({ kbMcpEnabled: on ? '1' : '0' });
    if (on) {
      const r = await startKbMcpServer();
      if (!r.ok) return { ok: false, error: r.error || '启动失败', status: await kbServerStatus() };
    } else {
      await stopKbMcpServer();
    }
    return { ok: true, status: await kbServerStatus() };
  } catch (e: any) {
    return { ok: false, error: e?.message ? e.message : String(e), status: await kbServerStatus().catch(() => null) };
  }
});
ipcMain.handle('kbmcp:regen-token', async () => {
  try { await regenKbToken(); } catch { /* ignore */ }
  return { ok: true, status: await kbServerStatus().catch(() => null) };
});
ipcMain.handle('kbmcp:reindex', async () => {
  try {
    const r = await manualReindex();
    return { ok: true, ...r, status: await kbServerStatus() };
  } catch (e: any) {
    return { ok: false, error: e?.message ? e.message : String(e), status: await kbServerStatus().catch(() => null) };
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

// --- Projects ---
// 笔记库已脱离 prj_projects（单笔记库的唯一正身是 config.notesDir）；prj_projects 只登记工作区（type='code'）。
// 旧前端按「项目 = 笔记库」取列表/详情时，返回合成的单笔记库对象以保持兼容。
ipcMain.handle('project:list', (_, { type } = {}) => {
  if (type === 'code') { try { workspace.syncWorkspacesFromNotes(); } catch { /* 忽略 */ } }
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
ipcMain.handle('work:fromNote', (_, { entityRef, title }) => workItems.fromNote({ entityRef: String(entityRef || ''), title: title ? String(title) : '' }));
ipcMain.handle('work:fromSummary', (_, payload) => workItems.fromSummary(payload || {}));
// 旧版工作项正文 → 笔记库笔记（可选保存目录；图片一并搬到笔记的 _附件/ 并改写引用）
ipcMain.handle('work:migrateToNote', (_, payload) => workItems.migrateLegacyToNote(payload || {}));
// 更改工作项来源笔记的位置（移动笔记 + 图片复制到新目录 _附件 并改写引用）
ipcMain.handle('work:relocateNote', (_, payload) => workItems.relocateSourceNote(payload || {}));
// 删除工作项：只把工作项卷宗 md 移入回收站（可恢复），关联的笔记 / 开发会话本身不受影响
ipcMain.handle('work:delete', async (_, { id }) => {
  try {
    const item = workItems.getItem(Number(id));
    if (!item) return { ok: false, error: '工作项不存在' };
    const root = getDefaultNoteRoot();
    if (!root) return { ok: false, error: '尚未配置笔记库' };
    const rootAbs = path.resolve(root);
    const abs = path.resolve(root, item.noteRel);
    if (!abs.startsWith(rootAbs + path.sep)) return { ok: false, error: '路径越权' };
    if (fs.existsSync(abs)) {
      try { await shell.trashItem(abs); } catch { fs.unlinkSync(abs); }
    }
    pageData.invalidateDigest();
    try { void kbSyncNotes().catch(() => {}); } catch {}
    logger.info('[WorkItems] 已删除工作项 #%s（%s）', item.id, item.noteRel);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
});
ipcMain.handle('work:context', (_, { id, forPlan } = {}) => workItems.contextFor(Number(id), { forPlan: !!forPlan }));
// 出计划：新建一条 AI 对话（MengTide 工作区问答 / Claude Code 出计划对话），前端拿到 sessionId 后自动跳转
ipcMain.handle('work:plan:start', (_, payload) => workPlan.startPlanConversation(payload || {}));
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
    const patch: Record<string, any> = {};
    if (item.workspaceId == null) patch.workspaceId = workspaceId;
    // 计划已确认、开始执行：工作项从「计划中」回到「推进中」
    if (item.status === 'planning') patch.status = 'active';
    if (Object.keys(patch).length) workItems.updateItem(workItemId, patch);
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

// 提醒是笔记待办的行内 @提醒 标记：旧 reminder:* IPC 作为兼容层，读笔记待办提醒投影 / 新建写进行内 @提醒
ipcMain.handle('reminder:list', () => noteReminder.listLegacyReminders());
ipcMain.handle('reminder:add', (_, data) => {
  const r = noteReminder.saveLegacyReminder(data);
  if (!r.ok) throw new Error(r.error || '创建提醒失败');
  refreshNoteTodoDigest();
  return { id: r.reminder?.id, ticket_id: r.reminder?.ticket_id };
});
ipcMain.handle('reminder:update', (_, id, data) => {
  const r = noteReminder.saveLegacyReminder({ ...(data || {}), id });
  if (!r.ok) throw new Error(r.error || '更新提醒失败');
  return true;
});
ipcMain.handle('reminder:remove', (_, id) => {
  noteReminder.removeLegacyReminder(id);
  return true;
});
ipcMain.handle('reminder:setEnabled', (_, id, enabled) => {
  noteReminder.setLegacyReminderEnabled(id, !!enabled);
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
// 笔记待办的「稍后 / 忽略 / 恢复」：状态存笔记库 qihang-work/待办状态.md，不改原笔记文件
ipcMain.handle('noteDigest:snooze', (_, item) => noteTodo.setTodoState('snoozed', item || {}));
ipcMain.handle('noteDigest:ignore', (_, item) => noteTodo.setTodoState('ignored', item || {}));
ipcMain.handle('noteDigest:restore', (_, key, occurrence) => {
  const r = noteTodo.restoreTodo(String(key || ''));
  if (occurrence) recurringTodo.restoreOccurrence(String(key || ''), String(occurrence));
  return r;
});
// 循环待办：勾选 = 记录本轮（到期日）已完成，下个周期自动重新出现
ipcMain.handle('noteDigest:recurringDone', (_, item) => recurringTodo.markOccurrenceDone(item || {}));
// ---- 笔记库待办（qihang-work/待办.md 的 - [ ] 行）：增 / 改 / 删 ----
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

// --- AI 自执行任务 ---
ipcMain.handle('task:list', () => db.task.list().map((t: any) => ({ ...t, next_run_at: scheduler.nextRunOf(t) })));
ipcMain.handle('task:next-run', (_, cfg) => scheduler.previewNextRun(cfg));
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
  // 内部投影 id（NT_xxx）；只触发一次通知，不改提醒属性
  return scheduler.triggerReminderNow(String(id || ''));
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
  const remindersActive = noteReminder.listLegacyReminders().length;
  let radarSessions = 0;
  try { radarSessions = Number(agentRadar.status()?.stats?.sessions) || 0; } catch { /* 雷达未启用 / 未初始化 */ }
  // 今日新增记录 = 今日新建的工作项（工单体系已下线）
  let todayDataRecords = 0;
  try {
    const today = nowLocal().slice(0, 10);
    todayDataRecords = workItems.list().filter((it: any) => String(it.createdAt || '').startsWith(today)).length;
  } catch { todayDataRecords = 0; }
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
  const result = await feishu.sendViaWebhook(url, '🔔 MengTide 梦涛 桌面端连接测试成功！');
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
    // 外部智能体接入：各智能体独立开关（未写过自己的键时沿用旧总开关 / 默认开启）
    ...(() => {
      const a = approver.externalAgentsEnabled();
      return {
        externalSessionHooksEnabled: a.claude || a.dsh || a.pi || a.opencode ? '1' : '0',
        externalHooksClaudeEnabled: a.claude ? '1' : '0',
        externalHooksDshEnabled: a.dsh ? '1' : '0',
        externalHooksPiEnabled: a.pi ? '1' : '0',
        externalHooksOpenCodeEnabled: a.opencode ? '1' : '0',
      };
    })(),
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

// ========== App Lifecycle ==========

(app as any).isQuitting = false;

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return; // 双保险：极端时序下避免第二实例完成初始化
  startupElapsed('whenReady fired');
  // 命令行作业模式（全量重摘 / 回滚）：只跑雷达与摘要，不启动机器人 / 定时任务 / Git 自动同步 /
  // 自动摘要编排 / 笔记索引回填——避免和日常实例抢 AI 额度，也避免把重摘中的半成品提交进笔记库
  const argv = process.argv;
  const cliJob = CLI_HEADLESS_JOB;
  // 子进程崩溃留痕：GPU / utility 进程挂掉时主进程可能连带受影响，必须留下证据
  app.on('child-process-gone', (_e, details) => {
    logger.error('[Main] child-process-gone: type=%s reason=%s exitCode=%s serviceName=%s',
      details.type, details.reason, details.exitCode, (details as any).serviceName || '');
  });
  if (process.platform === 'darwin') {
    app.setName('MengTide');
    try { app.dock?.setIcon(getWindowIcon()); } catch {}
  } else {
    Menu.setApplicationMenu(null);
  }
  // Windows 的系统通知按 AppUserModelID 归属，不设时 toast 可能整条不弹（dev 模式尤其明显）
  if (process.platform === 'win32') app.setAppUserModelId('com.mengtide.app');
  try {
    await db.getDb();
    logger.info('Database mode: local (SQLite)');
  } catch (e) {
    logger.error('DB init error: %s', e);
  }
  startupElapsed('db loaded');
  if (!cliJob) {
    // 外部会话接入开关（默认开启，显式配 '0' 才关闭）：启动即同步磁盘上的 hooks/插件，关闭时移除之前自动部署的条目
    try { approver.applyExternalHooksSetting(); } catch (e: any) { logger.warn('[Approver] 同步外部会话接入开关失败: %s', e?.message || e); }
    // Agent 偏好记忆：确保笔记库根目录有 Agent偏好.md（首次自动建模板；无笔记库则跳过）
    try { agentPrefs.ensurePrefsFile(); } catch (e: any) { logger.warn('[AgentPrefs] 初始化失败: %s', e?.message || e); }
    // 旧版独立提醒迁入笔记库待办文件（幂等）
    try { noteReminder.migrateLegacyReminders(); } catch (e: any) { logger.warn('[NoteReminder] 旧提醒迁移失败: %s', e?.message || e); }
    // 笔记库待办行内 @提醒 同步成调度投影（不阻塞启动，扫描完成后自动补上）
    setTimeout(() => { pageData.getDigest().catch(() => {}); }, 1200);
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
  } else {
    logger.info('[Startup] 命令行后台作业模式（无窗口/无托盘/无 GPU 渲染）');
  }

  // 默认模型自愈（syncDefaultModelSettings）会加载 pi SDK，首次冷启动可能要数秒；
  // 放到窗口创建后后台执行，绝不阻塞启动。见下方 setTimeout。

  // 多笔记库迁移：旧版单库（config.notesDir）转正为默认笔记库，并维持指针不变量（幂等）
  if (!cliJob) {
    try {
      ensureNotesLibraryMigration();
    } catch (e) {
      logger.error('ensureNotesLibraryMigration error: %s', e);
    }
  }

  // 飞书一次性消息不再算任务（2026-10-31 会话化）：任务页只保留后台调度任务，
  // 存量 source='feishu' 且 trigger_type='now' 的任务行转为纯会话——
  // 只删任务/执行记录，会话与消息保留（source='feishu' 的会话会在对话页合并展示）。
  // ⚠️ 不能走 db.task.remove()，它会连会话一起删。
  if (!cliJob) {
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
  }

  // 注：嵌入模型配置（embeddingModel / embeddingBaseUrl / embeddingApiKey）原先只服务于向量索引，
  // 索引路线已整体下线，这些配置项不再被读取，留在 config.json 里也不生效。

  // 托管会话持久化恢复：上次退出时仍在 running/starting 的派发会话不可能复活，收口为失败
  if (!cliJob) {
    try { runStore.recoverInterruptedRuns(); } catch { /* 落库是增强，失败不影响启动 */ }
  }

  if (!cliJob) {
    createWindow();
    startupElapsed('window created');
  } else {
    startupElapsed('headless job (no window)');
  }

  runAfterWindowReady(() => {
   if (!cliJob) {
    // MCP 记忆迁入 qihang-work：旧顶层「项目记忆/」「用户记忆.md」一次性迁入（幂等）
    try { migrateMemoryIntoWork(); } catch (e: any) { logger.warn('[MemoryStore] 记忆迁移失败: %s', e?.message || e); }
    // 循环待办定义文件：默认笔记库没有「循环待办.md」时创建模板（已有则不覆盖）
    try { recurringTodo.ensureRecurringFile(); } catch (e: any) { logger.warn('[RecurringTodo] 初始化失败: %s', e?.message || e); }
    // 笔记库布局初始化契约：建 qihang-work/ 目录树 + README/AGENTS 初始文件（已有不覆盖）
    // + 旧位置（AI活动/、日报/AI活动/）存量 .md 一次性幂等迁入
    try { ensureNoteLayout(); } catch (e: any) { logger.warn('[NoteLayout] 初始化失败: %s', e?.message || e); }
    // 工作区跨设备同步：笔记库「工作区/」正本 ↔ 本机登记表（本地旧登记自动导出为 md）
    try { workspace.syncWorkspacesFromNotes(true); } catch (e: any) { logger.warn('[Workspace] 同步工作区正本失败: %s', e?.message || e); }
    // 统一存储回填：历史受管 Claude Code / DSH 会话镜像进 prj_sessions / prj_messages（幂等）
    try {
      const bf = runStore.backfillChatMirror();
      if (bf.sessions) logger.info('[RunStore] 统一对话表回填：%d 个受管会话', bf.sessions);
    } catch (e: any) { logger.warn('[RunStore] 统一对话表回填失败: %s', e?.message || e); }
    // 工作项正本在笔记库：把旧版 SQLite 里的工作项一次性导出为 md（幂等；旧表保留作备份）
    try {
      const wr = workItems.initWorkItemNotes();
      if (wr.migrated || (wr.skipped && !['没有旧工作项数据', '已迁移过', '没有可用的笔记库'].includes(wr.skipped))) {
        logger.info('[WorkItems] 旧工作项导出 md：%d 条%s', wr.migrated, wr.skipped ? `（${wr.skipped}）` : '');
      }
    } catch (e: any) { logger.warn('[WorkItems] 工作项正本初始化失败: %s', e?.message || e); }
    // 待办状态（忽略/稍后/循环本轮完成）一次性从旧 SQLite 迁入笔记库 qihang-work/待办状态.md（成功后删旧表）
    try {
      const tr = noteTodo.initTodoStateNotes();
      if (tr.migrated || (tr.skipped && !['没有旧待办状态', '已迁移过', '没有可用的笔记库'].includes(tr.skipped))) {
        logger.info('[NoteTodo] 旧待办状态迁入 md：%d 条%s', tr.migrated, tr.skipped ? `（${tr.skipped}）` : '');
      }
    } catch (e: any) { logger.warn('[NoteTodo] 待办状态初始化失败: %s', e?.message || e); }
    // 记忆存储收口：pm_entries（随手记/交接摘要）一次性导出到 qihang-work/过程记忆/ 后删表
    // （依赖 qihang-work 目录已就绪；无笔记库时保留旧表，下次启动重试）
    try {
      const mr = migrateProcessEntriesToFiles();
      if (mr.entries || mr.error) logger.info('[MemoryStore] 过程记忆迁移：%d 条 / %d 个文件%s', mr.entries, mr.files, mr.error ? `（${mr.error}）` : '');
    } catch (e: any) { logger.warn('[MemoryStore] 过程记忆迁移失败: %s', e?.message || e); }
   }
    // 索引回填管道：会话正本文件 → radar.db 影子索引（延迟后台跑首轮 + fs.watch 增量）
    if (!cliJob) { try { startNoteImport(); } catch (e: any) { logger.warn('[NoteImport] 启动失败: %s', e?.message || e); } }
    // 笔记库 Git 自动同步：监听 qihang-work/ 变更 + 定时轮询，自动提交/拉取/推送（AI 摘要跨设备无需手动）
    // 命令行重摘作业不启动：全量重摘期间不产生任何 git 提交，等用户在界面确认效果后再由日常实例同步
    if (!cliJob) {
      try { notesGitSync.start(); } catch (e: any) { logger.warn('[GitSync] 启动失败: %s', e?.message || e); }
      // 窗口重新获得焦点时尽快拉取他机推送的新摘要（防抖 2s；不打断用户，后台静默跑）
      app.on('browser-window-focus', () => { try { notesGitSync.schedule(2_000, 'focus'); } catch { /* ignore */ } });
    }
    // 知识库 MCP + 笔记索引：MCP SDK 冷加载（实测 0.9~7.2s）与索引同步（曾达 3.5s）都是主线程重活，
    // 放在窗口显示之后做，绝不占启动关键路径——否则窗口迟迟不显示、渲染层 IPC 排队，
    // 用户看到的就是「打开就卡住」（2026-12-18 实测启动耗时 1.7s~13s）。
    if (!cliJob) void (async () => {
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
  if (!cliJob) void syncDefaultModelSettings().catch((e: any) => logger.error('syncDefaultModelSettings error: %s', e));

  const savedAppId = appConfig.getConfig('feishuAppId');
  const savedAppSecret = appConfig.getConfig('feishuAppSecret');
  if (savedAppId && savedAppSecret && !cliJob) {
    runAfterWindowReady(() => {
      logger.info('Auto-starting Feishu bot from saved config...');
      startFeishu({ app_id: savedAppId, app_secret: savedAppSecret });
    });
  }

  purgeLegacyDailyReport();
  if (!cliJob) scheduler.start();
  if (!cliJob) backup.startAutoBackup();
  // 智能体雷达：默认关，用户在设置页显式开启
  agentRadar.onStateEvents((events) => sendToRenderer('radar:event', { type: 'state', events }));
  // 采集轮上报（各工具 installed/sourcePath）推给渲染层，雷达页卡片显示「未安装/已停用」三态
  agentRadar.onRound((stat) => sendToRenderer('radar:event', { type: 'round', stat }));
  // 提炼层②：AI 会话摘要（订阅 idle 收口事件；价值分门槛挡住水会话，达标才调模型）
  // 命令行作业不走实时编排（避免巡检/补摘在重摘期间并发触发其它会话摘要）
  if (!cliJob) startRadarDigest();
  // 全量重摘进度推给渲染层（节流 1s；摘要页「全量重摘」进度条）
  onDigestAllProgress((p) => sendToRenderer('radar:digest:event', p));
  // 后台 kb-worker 的会话目录文件变更 → 作废主进程摘要读取缓存
  try { onSummariesChanged(() => { try { invalidateSummaryNotes(); } catch { /* ignore */ } }); } catch { /* ignore */ }
  // 命令行：全量重摘 / 回滚（关闭打包版应用后运行）
  //   npx electron . --regen-digest [--exit]                      全部高价值会话按问题分组+分段摘要重摘，进度写 app.log
  //   npx electron . --regen-digest --regen-only=<id前缀,…> [--regen-limit=N] [--regen-concurrency=N] [--exit]   试跑 / 定向重摘
  //   npx electron . --restore-digest-backup <回滚包.json> [--exit]  把摘要与轮次恢复到重摘前（笔记文件在 git 里回退）
  const argvValue = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
    const inline = argv.find((a) => a.startsWith(`${flag}=`));
    return inline ? inline.slice(flag.length + 1) : '';
  };
  const restoreIdx = argv.indexOf('--restore-digest-backup');
  if (restoreIdx >= 0 && argv[restoreIdx + 1]) {
    const backupPath = path.resolve(argv[restoreIdx + 1]);
    runAfterWindowReady(() => {
      try {
        const r = agentRadar.restoreRadarSnapshot(fs.readFileSync(backupPath, 'utf-8'), { replaceRounds: true });
        logger.info('[RadarDigest] 回滚包恢复 %s: %s', backupPath, JSON.stringify(r));
      } catch (e: any) {
        logger.warn('[RadarDigest] 回滚包恢复失败 %s: %s', backupPath, e?.message || e);
      }
      if (argv.includes('--exit')) setTimeout(() => app.quit(), 1500);
    });
  } else if (argv.includes('--regen-digest')) {
    runAfterWindowReady(() => {
      if (!agentRadar.isEnabled()) {
        logger.warn('[RadarDigest] --regen-digest：智能体雷达未开启，退出');
        if (argv.includes('--exit')) setTimeout(() => app.quit(), 500);
        return;
      }
      const only = argvValue('--regen-only').split(',').map((s) => s.trim()).filter(Boolean);
      const limit = Number(argvValue('--regen-limit')) || 0;
      const concurrency = Number(argvValue('--regen-concurrency')) || 0;
      logger.info('[RadarDigest] --regen-digest：全量重摘（分块摘要）开始，模型 %s%s%s%s',
        appConfig.getConfig('digestModel') || '(pi默认)', only.length ? `，定向 ${only.join(',')}` : '', limit ? `，最多 ${limit} 个` : '',
        concurrency ? `，并发 ${Math.min(Math.max(concurrency, 1), 6)}` : '');
      void runDigestAll({ only, limit, ...(concurrency ? { concurrency } : {}) }).then((p) => {
        logger.info('[RadarDigest] --regen-digest 结束: %s', JSON.stringify({
          total: p.total, ok: p.ok, failed: p.failed, skippedMark: p.skippedMark, skippedHuman: p.skippedHuman,
          skippedBusy: p.skippedBusy, mapped: p.mapped, calls: p.calls, cancelled: !!p.cancelled, error: p.error, backupFile: p.backupFile,
        }));
        if (argv.includes('--exit')) setTimeout(() => app.quit(), 2000);
      }).catch((e: any) => {
        logger.warn('[RadarDigest] --regen-digest 异常: %s', e?.message || e);
        if (argv.includes('--exit')) setTimeout(() => app.quit(), 500);
      });
    });
  }
  // 工作台 AI 对话沉淀：回合结束即时暂存稿 + 日界/启动补定稿落盘笔记库 qihang-work/会话/
  if (!cliJob) startChatDigest();
  // 雷达采集线程（重 IO/CPU：整文件解析、SQLCipher 解密、批量入库）等窗口显示后再启动：
  // 之前随服务启动与渲染进程同时竞争 CPU/磁盘，启动日志显示曾把首帧从 ~1s 拖到 3s+（白屏几秒）。
  if (agentRadar.isEnabled()) {
    // 命令行重摘：worker 只做库读写，不跑采集/监听/定时任务（防止采集轮阻塞写回回执）
    if (cliJob) process.env.QIHANG_RADAR_DIGEST_ONLY = '1';
    runAfterWindowReady(() => {
      agentRadar.start()
        .then(() => updateTrayMenu(getServicesStatus()))
        .catch((e) => logger.error('[Radar] auto start failed: %s', e?.message || e));
    });
  }
  // 审批与托管会话事件：桌面待审批面板 / 智能体运行窗口实时刷新
  approver.onEvent((e) => {
    if (e?.type === 'session.started' || e?.type === 'session.updated' || e?.type === 'task-done') {
      try {
        const review = workItems.handleApproverEvent(e);
        if (review) notifyWorkItemReview(review);
      } catch (err: any) { logger.warn('[WorkItems] 事件回写失败: %s', err?.message || err); }
    }
    // 回合收口精确信号 → 雷达实时摘要入队（claude-code 等不必等 3 分钟静默）
    if (e?.type === 'task-done' && e?.report?.sessionId) {
      try { notifyAgentTurnDone(String(e.report.agent || ''), String(e.report.sessionId || '')); } catch { /* 摘要入队失败不影响事件总线 */ }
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
  if (!cliJob && appConfig.getConfig('mobileEnabled') === '1') {
    void startMobileGatewayFromConfig().then((r) => {
      if (!r.ok) logger.error('[Mobile] 自动启动失败: %s', r.error);
    });
  }
  // frpc 内网穿透：随 App 托管，异常退出自动重连
  if (!cliJob && appConfig.getConfig('frpcEnabled') === '1') {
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
  try { notesGitSync.stop(); } catch { /* ignore */ }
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
