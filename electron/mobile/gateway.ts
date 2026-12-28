/**
 * 移动端本机网关
 *
 * 手机浏览器 → frps/nginx → 127.0.0.1:<port>（本模块）。
 * 只提供最小能力：健康检查、配对鉴权、会话列表/历史、发消息（复用主进程的 runChatTurn）、SSE 事件流。
 * 不监听 0.0.0.0：公网入口交给 frp + nginx，避免本机端口直接暴露。
 */
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { app } from 'electron';
import * as db from '../services/database';
import * as ticketStore from '../services/tickets';
import { listPiModels } from '../services/pi-agent';
import { askRadar } from '../radar/radar-ask';
import { requestBrief, getBriefStatus, getBriefCounts } from '../radar/radar-brief';
import { agentRadar } from '../services/agent-radar';
import { checkDigestTodo, syncCheckedDone } from '../services/note-digest';
import * as noteTodo from '../services/note-todo';
import * as recurringTodo from '../services/recurring-todo';
import * as pageData from '../services/page-data';
import { getNoteLibrary } from '../radar/note-layout';
import * as ticketTracker from '../services/ticket-tracker';
import * as ticketFlow from '../services/ticket-flow';
import * as ticketLink from '../services/ticket-link';
import * as todoFile from '../services/todo-file';
import { quickCaptureNote } from '../services/note-files';
import * as userStore from '../services/users';
import * as scheduler from '../services/scheduler';
import * as workspace from '../services/workspace';
import { knowledgeSearch, sanitizeQueryOverride } from '../kb/knowledge-search';
import * as kbIndex from '../kb/kb-index';
import { resumeCards } from '../radar/radar-project-memory';
import { approver } from '../approval/approver';
import { progressViewOf } from '../approval/dev-cards';
import { changeSummary } from '../approval/git-checkpoint';
import { DECISIONS } from '../approval/types';
import logger from '../services/logger';

const BIND_HOST = '127.0.0.1';
const DEVICE_FILE = path.join(os.homedir(), '.qihang-ai-desktop', 'mobile-devices.json');
// 图片走 base64 进请求体：多张压缩图 + 文本，给到 8MB 余量
const MAX_BODY = 8 * 1024 * 1024;
const MAX_IMAGES_PER_TURN = 6;
const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 15 * 1000;
const PAIR_FAIL_WINDOW_MS = 60 * 1000;
const PAIR_FAIL_LIMIT = 10;

export interface MobileChatTurnPayload {
  question: string;
  sessionId: string;
  projectDir?: string;
  images?: any[];
  agent?: string;
  modelName?: string;
  /** 输出到笔记库：传字符串（可为空串=自动路径）表示本轮结果落盘到笔记库 */
  outputTarget?: string;
}

export interface MobileGatewayDeps {
  /** 复用主进程的 runChatTurn；其 emit 固定走 emitChatEvent（桌面 + 手机双播） */
  runTurn: (payload: MobileChatTurnPayload) => Promise<void>;
  /** 桌面端即时提示：移动端发来一条消息 */
  notifyDesktop?: (sessionId: string, title: string, text: string) => void;
}

interface DeviceRecord {
  id: string;
  name: string;
  hash: string;
  createdAt: string;
}

let server: http.Server | null = null;
let listenPort = 0;
let deps: MobileGatewayDeps | null = null;
const sseClients = new Set<http.ServerResponse>();
const runningSessions = new Set<string>();

let pairCode: { code: string; expiresAt: number } | null = null;
let pairFailWindow = 0;
let pairFailCount = 0;

let devices: DeviceRecord[] | null = null;

function loadDevices(): DeviceRecord[] {
  if (devices) return devices;
  try {
    if (!fs.existsSync(DEVICE_FILE)) {
      devices = [];
      return devices;
    }
    const raw = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf-8'));
    devices = Array.isArray(raw?.devices) ? raw.devices : [];
  } catch (e: any) {
    logger.warn('[Mobile] 读取设备文件失败: %s', e?.message || e);
    devices = [];
  }
  return devices || [];
}

function saveDevices(list: DeviceRecord[]): void {
  devices = list;
  try {
    const dir = path.dirname(DEVICE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(DEVICE_FILE, JSON.stringify({ devices: list }, null, 2), 'utf-8');
  } catch (e: any) {
    logger.warn('[Mobile] 保存设备文件失败: %s', e?.message || e);
  }
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

function isAuthorized(req: http.IncomingMessage): boolean {
  const header = String(req.headers.authorization || '');
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const hash = sha256(m[1].trim());
  return loadDevices().some((d) => safeEqual(hash, String(d.hash || '')));
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 会话形状统一成移动端字段（旧中继三端约定的 sessionId） */
function toSession(row: any) {
  return {
    sessionId: row.session_id,
    title: row.title || '新对话',
    source: row.source || 'ui',
    mode: row.mode || 'general',
    projectId: row.project_id === null || row.project_id === undefined ? null : Number(row.project_id),
    agent: row.active_agent || 'pi',
    modelId: row.model_id || '',
    lastMessage: row.last_message || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

function toMessage(row: any) {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    thinking: row.thinking || '',
    images: row.images || null,
    refs: Array.isArray(row.refs) ? row.refs : [],
    durationMs: Number(row.duration_ms) || 0,
    createdAt: row.created_at || '',
  };
}

/** SSE 广播：所有在线手机 */
export function broadcastMobileEvent(channel: string, data: any): void {
  if (!sseClients.size) return;
  const payload = `event: ${channel}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function tooManyPairFailures(): boolean {
  return pairFailCount >= PAIR_FAIL_LIMIT && Date.now() - pairFailWindow < PAIR_FAIL_WINDOW_MS;
}

function notePairFailure(): void {
  if (Date.now() - pairFailWindow >= PAIR_FAIL_WINDOW_MS) {
    pairFailWindow = Date.now();
    pairFailCount = 0;
  }
  pairFailCount += 1;
}

function serveMobilePage(res: http.ServerResponse): void {
  const file = path.join(app.getAppPath(), 'resources', 'mobile', 'index.html');
  try {
    const html = fs.readFileSync(file, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  } catch (e: any) {
    logger.warn('[Mobile] 读取手机页面失败: %s', e?.message || e);
    sendJson(res, 500, { ok: false, error: '移动端页面缺失' });
  }
}

/** 移动端页面静态资源：文件名白名单，杜绝路径穿越 */
function serveMobileVendor(res: http.ServerResponse, fileName: string): void {
  if (!/^[\w.-]+\.js$/.test(fileName)) {
    return sendJson(res, 404, { ok: false, error: '资源不存在' });
  }
  const file = path.join(app.getAppPath(), 'resources', 'mobile', 'vendor', fileName);
  try {
    const js = fs.readFileSync(file, 'utf-8');
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'max-age=86400' });
    res.end(js);
  } catch (e: any) {
    logger.warn('[Mobile] 读取静态资源失败: %s', e?.message || e);
    sendJson(res, 404, { ok: false, error: '资源不存在' });
  }
}

/** 手机端发来的图片收敛成桌面端同款 {data, mimeType}，data 是不带前缀的 base64 */
function normalizeImages(raw: any): any[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw
    .slice(0, MAX_IMAGES_PER_TURN)
    .map((img: any) => ({
      data: String(img?.data || '').replace(/^data:image\/[\w+.-]+;base64,/, ''),
      mimeType: String(img?.mimeType || 'image/jpeg'),
    }))
    .filter((img: { data: string; mimeType: string }) => img.data.length > 0 && /^image\//.test(img.mimeType));
  return list.length ? list : undefined;
}

// ========== 首页 / 事项 / Coding 工作区 / 远程开发（对齐桌面端与飞书）的数据整形 ==========

/** 移动端 H5 发起的远程开发会话使用虚拟飞书 chatId（不往飞书发卡，交互改由 H5 直接回答） */
const MOBILE_DEV_CHAT_ID = 'mobile';

function authorizedDeviceName(req: http.IncomingMessage): string {
  try {
    const header = String(req.headers.authorization || '');
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return '';
    const hash = sha256(m[1].trim());
    const hit = loadDevices().find((d) => safeEqual(hash, String(d.hash || '')));
    return hit ? String(hit.name || '') : '';
  } catch {
    return '';
  }
}

function toTicket(row: any) {
  if (!row) return null;
  const status = String(row['状态'] || '待处理');
  const rem = ticketLink.readTicketReminder(row);
  return {
    id: Number(row.id),
    title: String(row['标题'] || '(无标题)'),
    type: String(row['类型'] || ''),
    source: String(row['来源'] || ''),
    project: String(row['项目'] || ''),
    creator: String(row['新建人'] || ''),
    owner: String(row['处理人'] || ''),
    content: String(row['内容'] || ''),
    remark: String(row['备注'] || ''),
    status,
    promiseTime: String(row['承诺时间'] || ''),
    handleTime: String(row['处理时间'] || ''),
    closeTime: String(row['完结时间'] || ''),
    reminder: { ...rem },
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
    closed: ticketStore.isClosed(status),
  };
}

function ticketSettingsView() {
  const s: any = ticketStore.getSettings() || {};
  const handlers = (ticketFlow.listHandlers() || [])
    .filter((h: any) => h && (h.enabled === undefined || h.enabled === 1 || h.enabled === true))
    .map((h: any) => String(h.name || ''))
    .filter(Boolean);
  return {
    typeOptions: Array.isArray(s.typeOptions) ? s.typeOptions : [],
    statusOptions: Array.isArray(s.statusOptions) ? s.statusOptions : [],
    sourceOptions: Array.isArray(s.sourceOptions) ? s.sourceOptions : [],
    projectOptions: Array.isArray(s.projectOptions) && s.projectOptions.length
      ? s.projectOptions.map((p: any) => String(p || '').trim()).filter(Boolean)
      : ['金箔雲'],
    terminalStatuses: Array.isArray(s.terminalStatuses) ? s.terminalStatuses : [],
    fields: Array.isArray(s.fields) ? s.fields : [],
    handlers,
  };
}

/** 下一次提醒触发时刻（与桌面今天页 nextReminderTime 同一口径） */
function nextReminderTime(r: any, now: Date): number | null {
  const [hh, mm] = String(r.time || '09:00').split(':').map((x: string) => Number(x) || 0);
  const at = (y: number, m: number, d: number) => new Date(y, m, d, hh, mm, 0, 0).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const candidates: number[] = [];
  const type = String(r.type || 'once');
  if (type === 'daily') {
    for (let k = 0; k <= 1; k++) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + k);
      candidates.push(at(d.getFullYear(), d.getMonth(), d.getDate()));
    }
  } else if (type === 'weekly') {
    const target = Number(r.day_of_week) || 1;
    const jsTarget = target === 7 ? 0 : target;
    let diff = jsTarget - now.getDay();
    if (diff < 0) diff += 7;
    for (let k = 0; k <= 7; k += 7) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + diff + k);
      candidates.push(at(d.getFullYear(), d.getMonth(), d.getDate()));
    }
  } else if (type === 'monthly') {
    const day = Math.max(1, Number(r.day_of_month) || 1);
    for (let k = 0; k <= 2; k++) {
      const first = new Date(today.getFullYear(), today.getMonth() + k, 1);
      const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
      candidates.push(at(first.getFullYear(), first.getMonth(), Math.min(day, lastDay)));
    }
  } else if (type === 'quarterly') {
    const day = Math.max(1, Number(r.day_of_month) || 1);
    for (const y of [today.getFullYear(), today.getFullYear() + 1]) {
      for (const m of [0, 3, 6, 9]) {
        const lastDay = new Date(y, m + 1, 0).getDate();
        if (day <= lastDay) candidates.push(at(y, m, day));
      }
    }
  } else if (type === 'yearly') {
    const parts = String(r.month_day || '1-1').split('-').map((x: string) => Number(x) || 1);
    const month = Math.min(12, Math.max(1, parts[0] || 1));
    const day = Math.max(1, parts[1] || 1);
    for (let k = 0; k <= 1; k++) {
      const y = today.getFullYear() + k;
      const lastDay = new Date(y, month, 0).getDate();
      candidates.push(at(y, month - 1, Math.min(day, lastDay)));
    }
  } else if (type === 'once') {
    const m = String(r.date || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!m) return null;
    candidates.push(at(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  }
  const future = candidates.filter((ts) => ts >= now.getTime()).sort((a, b) => a - b);
  return future.length ? future[0] : null;
}

function formatReminderWhen(ts: number, now: Date): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - dayStart) / 86_400_000);
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}`;
  if (diff > 1 && diff < 7) return `周${'日一二三四五六'[d.getDay()]} ${hm}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

function reminderEnabled(r: any): boolean {
  return !(r && (r.enabled === 0 || r.enabled === false || String(r.enabled) === '0'));
}

function toReminder(r: any) {
  const now = new Date();
  const ts = nextReminderTime(r, now);
  return {
    id: String(r.id || ''),
    name: String(r.name || r.message || '提醒'),
    message: String(r.message || ''),
    type: String(r.type || 'once'),
    time: String(r.time || '09:00'),
    date: String(r.date || ''),
    day_of_week: Number(r.day_of_week) || 0,
    day_of_month: Number(r.day_of_month) || 1,
    month_day: String(r.month_day || ''),
    enabled: reminderEnabled(r),
    notify_feishu: !!r.notify_feishu,
    last_triggered: String(r.last_triggered || ''),
    nextAt: ts,
    when: ts ? formatReminderWhen(ts, now) : '',
  };
}

const STAT_TOOL_ORDER = ['claude-code', 'codex', 'opencode', 'pi', 'dsh', 'trae', 'qoder', 'zcode'];
/** 雷达（对齐桌面「雷达」页）：雷达状态 / 工具卡片 / 近14天活跃 / 断点续接 / 最近会话 / 笔记库统计 */
function buildKnowledgeStats() {
  let status: any = { enabled: false, running: false, stats: null, collectors: [], allTools: [] };
  try { status = agentRadar.status(); } catch { /* ignore */ }
  let dash: any = { cards: [], sessions: [], toolStates: [] };
  try { dash = agentRadar.dashboard(); } catch { /* ignore */ }
  let usage: any = { daily: [], tools: [], hours: new Array(24).fill(0) };
  try { usage = agentRadar.usageStats(14); } catch { /* ignore */ }
  let resume: any[] = [];
  try { resume = resumeCards(8); } catch { resume = []; }
  let notes: { total: number; projects: any[] } = { total: 0, projects: [] };
  try { notes = { total: kbIndex.countNotes(), projects: kbIndex.listNoteProjects() }; } catch { /* ignore */ }
  const dbCards: any[] = Array.isArray(dash?.cards) ? dash.cards : [];
  const states: any[] = Array.isArray(dash?.toolStates) ? dash.toolStates : [];
  const byTool = new Map(states.map((s: any) => [s.tool, s]));
  const seen = new Set<string>();
  const cards: any[] = [];
  for (const c of dbCards) {
    const st = byTool.get(c.tool);
    cards.push(st ? { ...c, ...st } : c);
    seen.add(c.tool);
  }
  for (const st of states) {
    if (seen.has(st.tool) || (st.enabled && st.installed !== false)) continue;
    cards.push({
      tool: st.tool, sessions: 0, running: 0, lastActivity: 0,
      lastSessionTitle: '', lastSessionProject: '', lastSessionState: 'idle',
      ...st,
    });
  }
  const rank = (c: any) => {
    const i = STAT_TOOL_ORDER.indexOf(c.tool);
    return (c.installed === false ? 1000 : 0) + (i === -1 ? 100 : i);
  };
  cards.sort((a, b) => rank(a) - rank(b));
  return {
    ok: true,
    generatedAt: Date.now(),
    status: {
      enabled: !!status.enabled,
      running: !!status.running,
      stats: status.stats || null,
      lastRound: status.lastRound || null,
      collectors: status.collectors || [],
      allTools: status.allTools || [],
    },
    cards,
    sessions: Array.isArray(dash?.sessions) ? dash.sessions : [],
    usage,
    resume,
    notes,
  };
}

function approvalRow(req: any) {  return {
    id: String(req.id || ''),
    agent: String(req.agent || ''),
    sessionId: String(req.sessionId || ''),
    cwd: String(req.cwd || ''),
    tool: String(req.tool || ''),
    inputSummary: String(req.inputSummary || ''),
    detail: String(req.detail || ''),
    createdAt: String(req.createdAt || ''),
    status: String(req.status || ''),
    decision: req.decision ? String(req.decision) : '',
    decidedAt: req.decidedAt ? String(req.decidedAt) : '',
    decidedBy: req.decidedBy ? String(req.decidedBy) : '',
  };
}

function devStateOf(rec: any): { status: string; running: boolean; waitingApproval: number; waitingAnswer: boolean } {
  let live = '';
  try {
    const ts = approver.taskStatus(rec.id);
    if (ts.ok && ts.session) live = String((ts.session as any).status || '');
  } catch { /* 单条状态读取失败不影响列表 */ }
  const pendingApprovals = approver.listPending().filter((a: any) => a.sessionId === rec.id);
  const inter = approver.listDevInteractions(rec.id);
  const waitingAnswer = inter.questions.length > 0 || inter.plans.length > 0;
  const running = live === 'running' || live === 'starting' || (!live && (rec.status === 'running' || rec.status === 'starting'));
  let status = 'idle';
  if (running) status = 'running';
  else if (rec.status === 'failed' || live === 'failed' || live === 'aborted') status = 'failed';
  if (pendingApprovals.length) status = 'waiting_approval';
  else if (waitingAnswer) status = 'waiting_answer';
  return { status, running, waitingApproval: pendingApprovals.length, waitingAnswer };
}

function devSessionRow(rec: any) {
  const st = devStateOf(rec);
  return {
    id: rec.id,
    projectId: rec.projectId === null || rec.projectId === undefined ? null : Number(rec.projectId),
    projectName: rec.projectName || '',
    cwd: rec.cwd || '',
    title: rec.title || '开发任务',
    status: st.status,
    running: st.running,
    waitingApproval: st.waitingApproval,
    waitingAnswer: st.waitingAnswer,
    model: rec.model || '',
    permissionMode: rec.permissionMode || '',
    hasCheckpoint: !!(rec.checkpoint && rec.checkpoint.isGit),
    createdAt: Number(rec.createdAt) || 0,
    updatedAt: Number(rec.updatedAt) || 0,
  };
}

function devDetailOf(id: string) {
  const rec = approver.getDevSessionRecord(id);
  if (!rec) return null;
  const ts = approver.taskStatus(id);
  const transcript: any[] = ts.ok && Array.isArray(ts.transcript) ? ts.transcript : [];
  const interactions = approver.listDevInteractions(id);
  const pendingApprovals = approver.listPending().filter((a: any) => a.sessionId === id).map(approvalRow);
  const state = devStateOf(rec);
  const startedAt = approver.devTurnStartedAt(id);
  const elapsedMs = state.running && startedAt ? Math.max(0, Date.now() - startedAt) : 0;
  const phase = pendingApprovals.length
    ? 'waiting_approval'
    : (interactions.questions.length || interactions.plans.length ? 'waiting_answer' : (state.running ? 'running' : 'stopping'));
  const progress = progressViewOf(transcript, phase as any, id, elapsedMs);
  let changes: any = null;
  if (!state.running) {
    try { changes = changeSummary(rec.cwd, rec.checkpoint); } catch { changes = null; }
  }
  return {
    session: {
      id: rec.id,
      projectId: rec.projectId === null || rec.projectId === undefined ? null : Number(rec.projectId),
      projectName: rec.projectName || '',
      cwd: rec.cwd || '',
      title: rec.title || '开发任务',
      status: state.status,
      running: state.running,
      model: rec.model || '',
      permissionMode: rec.permissionMode || '',
      hasCheckpoint: !!(rec.checkpoint && rec.checkpoint.isGit),
      checkpointHead: rec.checkpoint && rec.checkpoint.isGit ? String(rec.checkpoint.head || '').slice(0, 8) : '',
      checkpointBranch: rec.checkpoint && rec.checkpoint.isGit ? String(rec.checkpoint.branch || '') : '',
      createdAt: Number(rec.createdAt) || 0,
      updatedAt: Number(rec.updatedAt) || 0,
    },
    liveStatus: ts.ok && ts.session ? String((ts.session as any).status || '') : '',
    running: state.running,
    status: state.status,
    startedAt: startedAt || 0,
    elapsedMs,
    transcript,
    progress,
    interactions,
    pendingApprovals,
    changes,
    canRollback: !state.running && !!(rec.checkpoint && rec.checkpoint.isGit),
    lastError: ts.ok && ts.session ? String((ts.session as any).lastError || '') : '',
  };
}

/**
 * 笔记库读取：手机与桌面读的是同一个目录，但把规则收紧一层——
 * 目录必须是已注册项目的根，或已注册项目下的子目录（子目录经 realpath
 * 判界，防链接逃逸、防盘符/越界），
 * 文件必须落在该目录内（realpath 再校验一次），二进制不收。
 */
const NOTES_SEARCH_EXTS = ['.md', '.txt', '.json', '.csv', '.js', '.ts', '.vue', '.css', '.py', '.sh', '.yml', '.yaml', '.toml'];
const NOTES_MAX_FILE_SIZE = 4 * 1024 * 1024;
const NOTES_MAX_SEARCH_RESULTS = 20;
const NOTES_MAX_SEARCH_FILE = 1 * 1024 * 1024;

function resolveProjectDir(dirParam: string): string | null {
  const raw = String(dirParam || '').trim();
  if (!raw) return null;
  const resolved = path.resolve(raw);
  // 笔记库已脱离 prj_projects：唯一允许的根是 config.notesDir（getNoteLibrary）
  const lib = getNoteLibrary();
  const registered = lib && lib.dir ? [path.resolve(lib.dir)] : [];
  if (!registered.length) return null;
  if (registered.includes(resolved)) return resolved;
  // 非项目根：realpath 兜住盘符大小写和链接差异后，必须落在某个项目根内才放行
  let realResolved: string;
  try {
    realResolved = fs.realpathSync(resolved);
  } catch {
    return null;
  }
  for (const root of registered) {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue; // 项目目录已失效
    }
    if (realResolved === realRoot || realResolved.startsWith(realRoot + path.sep)) return realResolved;
  }
  return null;
}

function isHiddenName(name: string): boolean {
  return name.startsWith('.') || name === 'node_modules' || name === '.git';
}

function listNoteDir(dir: string): { ok: true; entries: Array<{ name: string; path: string; type: string }> } | { ok: false; error: string } {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { ok: false, error: '目录不存在或不可访问' };
  }
  const entries: Array<{ name: string; path: string; type: string }> = [];
  for (const name of names) {
    if (isHiddenName(name)) continue;
    const full = path.join(dir, name);
    let stat: fs.Stats;
    try {
      // lstat：符号链接一律跳过（可能指向库外），与 realpath 校验共同收紧
      stat = fs.lstatSync(full);
    } catch {
      continue; // 扫描中途被删的文件，跳过
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) entries.push({ name, path: full, type: 'folder' });
    else if (stat.isFile()) entries.push({ name, path: full, type: 'file' });
  }
  // 目录在前、名称排序：与桌面笔记树一致
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'folder' ? -1 : 1));
  return { ok: true, entries };
}

function readNoteFile(dir: string, rawPath: string):
  | { ok: true; name: string; ext: string; size: number; content: string }
  | { ok: false; error: string; status: number } {
  const requested = String(rawPath || '').trim();
  if (!requested) return { ok: false, error: '缺少文件路径', status: 400 };
  // 去盘符/前导分隔符后拼到 dir 下，防盘符或绝对路径逃逸
  const fullPath = path.resolve(dir, requested.replace(/^[a-zA-Z]:/, '').replace(/^[\\/]+/, ''));
  if (!fullPath.startsWith(dir + path.sep)) return { ok: false, error: '路径越权', status: 403 };
  let realFile: string;
  let realDir: string;
  try {
    realFile = fs.realpathSync(fullPath);
    realDir = fs.realpathSync(dir);
  } catch {
    return { ok: false, error: '文件不存在', status: 404 };
  }
  if (!realFile.startsWith(realDir + path.sep)) return { ok: false, error: '路径越权', status: 403 };

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realFile);
  } catch {
    return { ok: false, error: '文件不存在', status: 404 };
  }
  if (!stat.isFile()) return { ok: false, error: '不是文件', status: 400 };
  if (stat.size > NOTES_MAX_FILE_SIZE) return { ok: false, error: '文件过大，请在桌面端查看', status: 400 };

  const buffer = fs.readFileSync(realFile);
  if (buffer.slice(0, 2048).includes(0)) return { ok: false, error: '二进制文件不支持预览', status: 400 };
  return { ok: true, name: realFile.split(path.sep).pop() || realFile, ext: path.extname(realFile).toLowerCase(), size: stat.size, content: buffer.toString('utf-8') };
}

interface NoteSearchHit {
  name: string;
  path: string;
  text: string;
}

function searchNotes(dir: string, query: string): { ok: true; results: NoteSearchHit[] } | { ok: false; error: string } {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: '请输入关键词' };
  const ql = q.toLowerCase();
  const results: NoteSearchHit[] = [];

  const walk = (abs: string): boolean => {
    if (results.length >= NOTES_MAX_SEARCH_RESULTS) return true;
    let names: string[];
    try {
      names = fs.readdirSync(abs);
    } catch {
      return false;
    }
    // .git 等隐藏目录整棵跳过，与桌面端一致
    const ordered = names.filter((n) => !isHiddenName(n));
    ordered.sort((a, b) => a.localeCompare(b));
    for (const name of ordered) {
      // 中途命中上限就停：外层 for 与内层递归前都检查，剪枝
      if (results.length >= NOTES_MAX_SEARCH_RESULTS) return true;
      const full = path.join(abs, name);
      let stat: fs.Stats;
      try {
        // lstat：符号链接跳过（可能指向库外），与读文件的 realpath 校验配套
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (walk(full)) return true;
        continue;
      }
      if (!stat.isFile()) continue;
      if (!NOTES_SEARCH_EXTS.includes(path.extname(name).toLowerCase())) continue;
      if (stat.size > NOTES_MAX_SEARCH_FILE) continue;
      try {
        const text = fs.readFileSync(full, 'utf-8');
        const lower = text.toLowerCase();
        const at = lower.indexOf(ql);
        if (at === -1) continue;
        // 命中行前后各带一行上下文
        const lines = text.split(/\r?\n/);
        let lineIdx = 0;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(ql)) { lineIdx = i; break; }
        }
        const around = lines.slice(Math.max(0, lineIdx - 1), lineIdx + 2).join('\n');
        results.push({ name, path: path.relative(dir, full), text: around.slice(0, 200) });
      } catch {
        // 编码异常的文件读不了就当作不在库内
      }
    }
    return results.length >= NOTES_MAX_SEARCH_RESULTS;
  };

  try {
    walk(dir);
  } catch {
    return { ok: false, error: '目录不存在或不可访问' };
  }
  return { ok: true, results };
}

async function handlePair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (tooManyPairFailures()) {
    return sendJson(res, 429, { ok: false, error: '尝试次数过多，请 1 分钟后再试' });
  }
  const body = await readBody(req);
  const code = String(body?.code || '').trim();
  const name = String(body?.name || '').trim().slice(0, 40) || '未命名手机';
  if (!pairCode || Date.now() > pairCode.expiresAt) {
    return sendJson(res, 410, { ok: false, error: '配对码已失效，请在桌面端重新生成' });
  }
  if (!code || !safeEqual(code, pairCode.code)) {
    notePairFailure();
    return sendJson(res, 400, { ok: false, error: '配对码不正确' });
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const record: DeviceRecord = {
    id: crypto.randomBytes(8).toString('hex'),
    name,
    hash: sha256(token),
    createdAt: new Date().toISOString(),
  };
  const list = loadDevices().concat(record);
  saveDevices(list);
  pairCode = null;
  pairFailCount = 0;
  logger.info('[Mobile] 新设备已配对: %s', name);
  sendJson(res, 200, { ok: true, token, deviceId: record.id, name });
}

async function handleCreateSession(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readBody(req);
  const title = String(body?.title || '').trim().slice(0, 60) || '新对话';
  // 移动端新建对话时选定项目与模型：项目决定 AI 的工作目录/可用工具，模型决定这一轮用哪个接入点
  const projectNum = Number(body?.projectId);
  let projectId = Number.isFinite(projectNum) ? Math.trunc(projectNum) : null;
  const lib = getNoteLibrary();
  if (projectId !== null) {
    const okProj = !!db.project.get(projectId) || (!!lib && Number(lib.id) === projectId);
    if (!okProj) projectId = null;
  }
  // 工作区问答（mode='project'）只允许挂在已登记的代码工作区上，与桌面 Coding 工作区页同口径
  let mode = String(body?.mode || '') === 'project' ? 'project' : 'general';
  if (mode === 'project' && (projectId === null || !workspace.resolveChatProject(projectId))) mode = 'general';
  const modelId = String(body?.modelId || '').trim();
  const sid = 'mobile_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  db.chat.createSession(sid, projectId, title, mode, 'pi', 'mobile');
  if (modelId) db.chat.updateSessionModel(sid, modelId);
  sendJson(res, 200, { ok: true, session: toSession(db.chat.getSession(sid)) });
}

async function handleSendMessage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawSessionId: string,
): Promise<void> {
  const sid = decodeURIComponent(rawSessionId);
  const body = await readBody(req);
  const text = String(body?.question ?? body?.text ?? '').trim();
  const images = normalizeImages(body?.images);
  const outputTarget = typeof body?.outputTarget === 'string' ? body.outputTarget : undefined;
  if (!text && !images) return sendJson(res, 400, { ok: false, error: '消息内容为空' });

  const row: any = db.chat.getSession(sid);
  if (!row) return sendJson(res, 404, { ok: false, error: '会话不存在，请在手机上重新创建' });
  if (runningSessions.has(sid)) return sendJson(res, 409, { ok: false, error: '这一轮还在回答中，请稍候' });

  runningSessions.add(sid);
  const projectId = row.project_id === null || row.project_id === undefined ? null : Number(row.project_id);
  const project: any = projectId === null || !Number.isFinite(projectId) ? null : db.project.get(projectId);
  // 工作区会话（type='code'）用项目目录；笔记库会话 / 旧笔记库 id（已不在 prj_projects）回落单笔记库目录
  let projectDir = project && project.dir ? String(project.dir) : '';
  if (!projectDir) {
    try { const lib = getNoteLibrary(); projectDir = (lib && lib.dir) || ''; } catch { projectDir = ''; }
  }

  try {
    deps?.notifyDesktop?.(sid, row.title || '新对话', text);
  } catch (e: any) {
    logger.warn('[Mobile] 桌面提示失败: %s', e?.message || e);
  }

  sendJson(res, 202, { ok: true, accepted: true });

  void (async () => {
    try {
      await deps?.runTurn({
        question: text,
        sessionId: sid,
        projectDir: projectDir || undefined,
        images,
        agent: row.active_agent || 'pi',
        modelName: row.model_id || undefined,
        outputTarget,
      });
    } catch (e: any) {
      broadcastMobileEvent('chat:error', { sessionId: sid, text: e?.message || String(e) });
    } finally {
      runningSessions.delete(sid);
    }
  })();
}

/** 2026-12 起待办只来自笔记库 md 复选框：不再有本地待办工单 */
function localTodoRows(): any[] {
  return [];
}

function refreshNoteTodoDigest(): void {
  try { pageData.invalidateDigest(); } catch { /* ignore */ }
  try { pageData.getDigest(true).then(() => {}).catch(() => {}); } catch { /* ignore */ }
}

/** 独立待办页聚合：笔记库提炼的待办 / 循环待办（与桌面 /todos 同口径） */
async function buildTodosPayload(force: boolean): Promise<any> {
  const digest: any = await pageData.getDigest(force);
  const todayTodos = Array.isArray(digest?.todayTodos)
    ? digest.todayTodos
    : (digest?.todos || []).filter((t: any) => !t.done);
  const hiddenTodos = Array.isArray(digest?.hiddenTodos) ? digest.hiddenTodos : [];
  return {
    ok: true,
    localTodos: [],
    digest: {
      todayTodos,
      hiddenTodos,
      scannedFiles: Number(digest?.scannedFiles) || 0,
      filteredTodos: Number(digest?.filteredTodos) || 0,
      generated_at: String(digest?.generated_at || ''),
    },
    counts: {
      local: 0,
      digest: todayTodos.length,
      total: todayTodos.length,
    },
  };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;

  // 公开端点：页面、静态资源、健康检查、配对
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    return serveMobilePage(res);
  }
  const vendorMatch = pathname.match(/^\/vendor\/([^/]+)$/);
  if (req.method === 'GET' && vendorMatch) {
    return serveMobileVendor(res, vendorMatch[1]);
  }
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      app: '启航AI工作台',
      version: app.getVersion(),
      time: new Date().toISOString(),
    });
  }
  if (req.method === 'POST' && pathname === '/api/pair') {
    return handlePair(req, res);
  }

  if (pathname.startsWith('/api/') && !isAuthorized(req)) {
    return sendJson(res, 401, { ok: false, error: '未配对或凭证已失效' });
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': hb\n\n');
      } catch {
        /* 断开由 close 处理 */
      }
    }, HEARTBEAT_MS);
    res.on('close', () => {
      sseClients.delete(res);
      clearInterval(heartbeat);
    });
    return;
  }

  // ---------- 雷达会话详情（只读消息流） ----------
  if (req.method === 'GET' && pathname === '/api/radar/messages') {
    const tool = String(url.searchParams.get('tool') || '');
    const sid = String(url.searchParams.get('sessionId') || '');
    if (!tool || !sid) return sendJson(res, 400, { ok: false, error: '缺少 tool 或 sessionId' });
    return sendJson(res, 200, { ok: true, messages: agentRadar.sessionMessages(tool, sid) });
  }

  // ---------- 待办勾选：回写笔记库 md 复选框 ----------
  if (req.method === 'POST' && pathname === '/api/todos/toggle') {
    const body = await readBody(req);
    const done = !!body?.done;
    try {
      const r = checkDigestTodo(
        Number(body?.projectId ?? body?.project_id),
        String(body?.file || ''),
        Number(body?.line) || 0,
        String(body?.text || ''),
        done,
      );
      if (r?.ok) refreshNoteTodoDigest();
      if (!r?.ok) return sendJson(res, 200, { ok: false, error: r?.error || '回写笔记失败' });
      return sendJson(res, 200, { ok: true, line: r.line });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }

  // ---------- 独立待办页（对齐桌面 /todos）：笔记库提炼待办 / 循环待办 ----------
  if (req.method === 'GET' && pathname === '/api/todos') {
    const force = url.searchParams.get('force') === '1';
    try {
      return sendJson(res, 200, await buildTodosPayload(force));
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  // 新增 / 编辑 / 删除 / 转为工单（写笔记库待办文件）
  if (req.method === 'POST' && pathname === '/api/todos/add') {
    const body = await readBody(req);
    try {
      const r = todoFile.appendNoteTodo(body || {});
      if (r.ok) refreshNoteTodoDigest();
      return sendJson(res, 200, r);
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/todos/update') {
    const body = await readBody(req);
    try {
      const r = todoFile.updateNoteTodo(body || {});
      if (r.ok) refreshNoteTodoDigest();
      return sendJson(res, 200, r);
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/todos/remove') {
    const body = await readBody(req);
    try {
      const r = todoFile.removeNoteTodo(body || {});
      if (r.ok) refreshNoteTodoDigest();
      return sendJson(res, 200, r);
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/todos/to-ticket') {
    const body = await readBody(req);
    try {
      const r = todoFile.noteTodoToTicket(body || {});
      if (r.ok) refreshNoteTodoDigest();
      return sendJson(res, 200, r);
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/todos/snooze') {
    const body = await readBody(req);
    const r = noteTodo.setTodoState('snoozed', {
      projectId: Number(body?.projectId),
      file: String(body?.file || ''),
      line: Number(body?.line) || 0,
      text: String(body?.text || ''),
    });
    return sendJson(res, 200, r);
  }
  if (req.method === 'POST' && pathname === '/api/todos/ignore') {
    const body = await readBody(req);
    const r = noteTodo.setTodoState('ignored', {
      projectId: Number(body?.projectId),
      file: String(body?.file || ''),
      line: Number(body?.line) || 0,
      text: String(body?.text || ''),
    });
    return sendJson(res, 200, r);
  }
  if (req.method === 'POST' && pathname === '/api/todos/restore') {
    const body = await readBody(req);
    const key = String(body?.key || '');
    if (!key) return sendJson(res, 400, { ok: false, error: '缺少待办 key' });
    const r = noteTodo.restoreTodo(key);
    if (body?.occurrence) recurringTodo.restoreOccurrence(key, String(body.occurrence));
    return sendJson(res, 200, r);
  }
  if (req.method === 'POST' && pathname === '/api/todos/recurring-done') {
    const body = await readBody(req);
    const r = recurringTodo.markOccurrenceDone({
      key: String(body?.key || ''),
      occurrence: String(body?.occurrence || ''),
      text: String(body?.text || ''),
    });
    return sendJson(res, 200, r);
  }
  if (req.method === 'POST' && pathname === '/api/todos/sync-done') {
    try {
      const digest = await pageData.getDigest();
      const touched = syncCheckedDone(digest);
      if (touched.length) {
        try { scheduler.reloadTasks(); } catch { /* 调度器未启动时忽略 */ }
      }
      return sendJson(res, 200, { ok: true, touched: touched.length });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }

  // ---------- 首页（今天页聚合）：笔记待办 + 审批 / 开发 / 工单 / 提醒 ----------
  if (req.method === 'GET' && pathname === '/api/today') {
    const out: any = { ok: true };
    out.todos = [];
    let digestPending: any[] = [];
    try {
      const d: any = await pageData.getDigest();
      // 与今天页同口径：过滤掉过时/已办/被忽略/稍后的条目
      digestPending = Array.isArray(d?.todayTodos) ? d.todayTodos : (d?.todos || []).filter((t: any) => !t.done);
      // 移动端首页只列普通笔记待办（循环待办在独立待办页处理）
      out.digestTodos = digestPending.filter((t: any) => !t.recurring).slice(0, 20);
      out.digestMeta = {
        scannedFiles: Number(d?.scannedFiles) || 0,
        filteredTodos: Number(d?.filteredTodos) || 0,
        generated_at: String(d?.generated_at || ''),
      };
    } catch {
      out.digestTodos = [];
      out.digestMeta = { scannedFiles: 0, filteredTodos: 0, generated_at: '' };
    }
    try { out.notesCount = kbIndex.countNotes(); } catch { out.notesCount = 0; }
    out.todoCounts = {
      local: 0,
      digest: digestPending.length,
      total: digestPending.length,
    };
    try { out.recentFiles = await pageData.getRecentFiles(10); } catch { out.recentFiles = []; }
    try {
      const st = agentRadar.status();
      const d2 = agentRadar.dashboard();
      out.radarSessions = Number(st?.stats?.sessions) || 0;
      out.radar = {
        enabled: !!st?.enabled,
        cards: agentRadar.toolStats(),
        sessions: (d2.sessions || []).slice(0, 8),
      };
    } catch { out.radarSessions = 0; out.radar = { enabled: false, cards: [], sessions: [] }; }
    // 未处理工单（非「待办」类型，与桌面今天页同一口径）
    try {
      const openRows = ticketStore.list({ openOnly: true })
        .filter((t: any) => String(t['类型'] || '') !== '待办');
      out.openTickets = openRows.length;
      out.tickets = openRows.map(toTicket).filter(Boolean).slice(0, 8);
    } catch { out.openTickets = 0; out.tickets = []; }
    // 即将到来的提醒（启用中，按最近触发时间排序）；remindersActive 为启用的提醒总数
    try {
      const activeReminders = db.reminder.list().map(toReminder).filter((r: any) => r.enabled);
      out.remindersActive = activeReminders.length;
      out.reminders = activeReminders
        .filter((r: any) => r.nextAt)
        .sort((a: any, b: any) => Number(a.nextAt) - Number(b.nextAt))
        .slice(0, 5);
    } catch { out.remindersActive = 0; out.reminders = []; }
    // 远程开发会话（最近 5 条，运行/等待中的优先）
    try {
      out.devSessions = approver.listDevSessions(10).map(devSessionRow).slice(0, 5);
    } catch { out.devSessions = []; }
    try {
      const pending = approver.listPending();
      out.approvalsPending = pending.length;
      out.approvals = pending.slice(0, 3).map(approvalRow);
    } catch {
      out.approvalsPending = 0;
      out.approvals = [];
    }
    return sendJson(res, 200, out);
  }

  // ---------- 昨日简报：与桌面今天页共用同一异步生成/缓存链路（有缓存即回；无缓存后台生成后事件推送 / 轮询） ----------
  if (req.method === 'GET' && pathname === '/api/brief') {
    const force = url.searchParams.get('force') === '1';
    const model = String(url.searchParams.get('model') || '').trim() || undefined;
    try {
      return sendJson(res, 200, requestBrief(force, model));
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'GET' && pathname === '/api/brief/status') {
    try {
      return sendJson(res, 200, getBriefStatus());
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'GET' && pathname === '/api/brief/counts') {
    try {
      return sendJson(res, 200, await getBriefCounts(url.searchParams.get('force') === '1'));
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }

  if (req.method === 'GET' && pathname === '/api/projects') {
    // 单笔记库（config.notesDir）：保持旧接口形状，让移动端仍有可选的默认项目
    let projects: any[] = [];
    try {
      const lib = getNoteLibrary();
      if (lib) projects = [{ id: Number(lib.id) || 0, name: lib.name || '', dir: lib.dir || '', isDefault: true }];
    } catch { projects = []; }
    return sendJson(res, 200, { ok: true, projects });
  }
  if (req.method === 'GET' && pathname === '/api/models') {
    const result = await listPiModels();
    const models = (result.models || []).map((m: any) => ({
      pattern: m.pattern,
      name: m.name,
      providerLabel: m.providerLabel || m.provider || '',
    }));
    return sendJson(res, 200, { ok: true, models, error: result.error });
  }
  // ---------- 问雷达：基于已采集会话的检索问答（复用桌面端 radar-ask，一次性 AI 调用） ----------
  if (req.method === 'POST' && pathname === '/api/radar/ask') {
    const body = await readBody(req);
    try {
      const result = await askRadar(
        String(body?.question || ''),
        typeof body?.model === 'string' && body.model ? body.model : undefined,
        sanitizeQueryOverride(body?.opts),
      );
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e), refs: [] });
    }
  }
  // ---------- 笔记库（与桌面端读同一个目录，规则收紧一层） ----------
  if (req.method === 'GET' && pathname === '/api/notes/tree') {
    const dir = resolveProjectDir(String(url.searchParams.get('dir') || ''));
    if (!dir) return sendJson(res, 400, { ok: false, error: '目录未注册，请在桌面端添加笔记项目' });
    const listed = listNoteDir(dir);
    if (!listed.ok) return sendJson(res, 400, { ok: false, error: listed.error });
    return sendJson(res, 200, { ok: true, dir, entries: listed.entries });
  }
  if (req.method === 'GET' && pathname === '/api/notes/file') {
    const dir = resolveProjectDir(String(url.searchParams.get('dir') || ''));
    if (!dir) return sendJson(res, 400, { ok: false, error: '目录未注册，请在桌面端添加笔记项目' });
    const result = readNoteFile(dir, String(url.searchParams.get('path') || ''));
    if (!result.ok) return sendJson(res, result.status, { ok: false, error: result.error });
    return sendJson(res, 200, { ok: true, name: result.name, ext: result.ext, size: result.size, content: result.content });
  }
  if (req.method === 'GET' && pathname === '/api/notes/search') {
    const dir = resolveProjectDir(String(url.searchParams.get('dir') || ''));
    if (!dir) return sendJson(res, 400, { ok: false, error: '目录未注册，请在桌面端添加笔记项目' });
    const result = searchNotes(dir, String(url.searchParams.get('q') || ''));
    if (!result.ok) return sendJson(res, 400, { ok: false, error: result.error });
    return sendJson(res, 200, { ok: true, results: result.results });
  }
  // ---------- 快速记笔记：追加到今日收件箱或新建单独笔记 ----------
  if (req.method === 'POST' && pathname === '/api/notes/quick-capture') {
    const body = await readBody(req);
    const dir = resolveProjectDir(String(body?.dir || ''));
    if (!dir) return sendJson(res, 400, { ok: false, error: '目录未注册，请在桌面端添加笔记项目' });
    const result = quickCaptureNote(dir, {
      mode: body?.mode === 'note' ? 'note' : 'inbox',
      title: String(body?.title || ''),
      content: String(body?.content || ''),
      folder: typeof body?.folder === 'string' ? body.folder : undefined,
    });
    return sendJson(res, result.ok ? 200 : 400, result);
  }
  // ---------- Coding 工作区（对齐桌面「Coding 工作区」页：登记工作区 / 对话时间线 / 派发 / 工作区问答） ----------
  if (req.method === 'GET' && pathname === '/api/workspaces') {
    try {
      return sendJson(res, 200, { ok: true, workspaces: workspace.workspaceOverview() });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e), workspaces: [] });
    }
  }
  if (req.method === 'GET' && pathname === '/api/workspace/detail') {
    const id = Number(url.searchParams.get('id'));
    if (!Number.isFinite(id)) return sendJson(res, 400, { ok: false, error: '缺少工作区 id' });
    try {
      const r = workspace.workspaceDetail(id, {
        scope: String(url.searchParams.get('scope') || ''),
        tool: String(url.searchParams.get('tool') || ''),
        limit: Number(url.searchParams.get('limit')) || 30,
        offset: Number(url.searchParams.get('offset')) || 0,
      });
      if (!r.ok || !r.detail) return sendJson(res, 200, r);
      const dirs = new Set<string>((r.detail as any).dirs || []);
      const devSessions = approver.listDevSessions(60)
        .filter((d: any) => Number(d.projectId) === id || dirs.has(String(d.cwd || '')))
        .map(devSessionRow);
      return sendJson(res, 200, { ...r, devSessions });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }

  // ---------- 审批中心（对齐桌面待审批 / 飞书审批卡：允许一次 / 本会话允许 / 拒绝） ----------
  if (req.method === 'GET' && pathname === '/api/approvals') {
    const includeHistory = url.searchParams.get('history') === '1';
    return sendJson(res, 200, {
      ok: true,
      running: approver.isRunning(),
      pending: approver.listPending().map(approvalRow),
      history: includeHistory ? approver.history(30).map(approvalRow) : [],
    });
  }
  if (req.method === 'POST' && pathname === '/api/approvals/decide') {
    const body = await readBody(req);
    const id = String(body?.id || '');
    const decision = String(body?.decision || '');
    if (!id || !DECISIONS.includes(decision as any)) {
      return sendJson(res, 400, { ok: false, error: '无效的审批参数' });
    }
    const by = 'mobile:' + (authorizedDeviceName(req) || 'h5').slice(0, 20);
    const r = approver.decide(id, decision, by);
    return sendJson(res, 200, r.ok ? { ok: true } : { ok: false, error: r.error || '决策失败' });
  }

  // ---------- 远程开发（Claude Code，对齐飞书 /开发：派任务 / 看进度 / 审批 / 回答 / 续聊 / 回滚） ----------
  if (req.method === 'GET' && pathname === '/api/dev/sessions') {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
    try {
      return sendJson(res, 200, { ok: true, sessions: approver.listDevSessions(limit).map(devSessionRow) });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e), sessions: [] });
    }
  }
  if (req.method === 'GET' && pathname === '/api/dev/session') {
    try {
      const detail = devDetailOf(String(url.searchParams.get('id') || ''));
      if (!detail) return sendJson(res, 404, { ok: false, error: '开发会话不存在' });
      return sendJson(res, 200, { ok: true, ...detail });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/dev/start') {
    const body = await readBody(req);
    try {
      const pid = Number(body?.projectId);
      const prompt = String(body?.prompt || '').trim();
      if (!Number.isFinite(pid)) return sendJson(res, 400, { ok: false, error: '请选择工作区' });
      if (!prompt) return sendJson(res, 400, { ok: false, error: '请填写任务内容' });
      const target = workspace.resolveChatProject(pid);
      if (!target || !target.ok || !target.cwd || !target.workspace) {
        return sendJson(res, 200, { ok: false, error: (target && target.error) || '该工作区没有本机可用的代码目录' });
      }
      const permRaw = String(body?.permissionMode || '').trim();
      const permissionMode = ['acceptEdits', 'default', 'plan', 'bypassPermissions'].includes(permRaw) ? permRaw : undefined;
      const model = String(body?.model || '').trim() || undefined;
      const title = String(body?.title || '').trim().slice(0, 80) || prompt.replace(/\s+/g, ' ').slice(0, 40);
      const r = await approver.startDevSession({
        chatId: MOBILE_DEV_CHAT_ID,
        chatType: 'mobile',
        projectId: pid,
        projectName: target.workspace.name,
        cwd: target.cwd,
        title,
        prompt,
        permissionMode,
        model,
      });
      return sendJson(res, 200, r.ok ? { ok: true, sessionId: r.sessionId } : { ok: false, error: r.error || '启动失败' });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/dev/continue') {
    const body = await readBody(req);
    const id = String(body?.id || '');
    const text = String(body?.text || body?.prompt || '').trim();
    if (!id || !text) return sendJson(res, 400, { ok: false, error: '缺少会话或内容' });
    const r = await approver.continueDevSession(id, text.slice(0, 6000));
    return sendJson(res, 200, r.ok ? { ok: true } : { ok: false, error: r.error || '续聊失败' });
  }
  if (req.method === 'POST' && pathname === '/api/dev/abort') {
    const body = await readBody(req);
    const id = String(body?.id || '');
    if (!id) return sendJson(res, 400, { ok: false, error: '缺少会话 id' });
    const r = await approver.abortDevSession(id);
    return sendJson(res, 200, r.ok ? { ok: true } : { ok: false, error: r.error || '停止失败' });
  }
  if (req.method === 'POST' && pathname === '/api/dev/rollback') {
    const body = await readBody(req);
    const id = String(body?.id || '');
    if (!id) return sendJson(res, 400, { ok: false, error: '缺少会话 id' });
    const r = await approver.rollbackDevSession(id);
    return sendJson(res, 200, { ok: r.ok, message: r.message || '', error: r.ok ? '' : (r.message || '回滚失败') });
  }
  if (req.method === 'GET' && pathname === '/api/dev/interactions') {
    const sid = String(url.searchParams.get('sessionId') || '');
    try {
      const r = approver.listDevInteractions(sid || undefined);
      return sendJson(res, 200, { ok: true, ...r });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e), questions: [], plans: [] });
    }
  }
  if (req.method === 'POST' && pathname === '/api/dev/action') {
    const body = await readBody(req);
    const value = body?.value && typeof body.value === 'object' ? body.value : null;
    const act = String(value?.act || '');
    const allowed = ['dev_q_opt', 'dev_q_done', 'dev_q_skip', 'dev_q_cancel', 'dev_plan_ok', 'dev_plan_no'];
    if (!value || !allowed.includes(act)) return sendJson(res, 400, { ok: false, error: '无效的操作' });
    const r = approver.handleDevAction(value, '', 'mobile', 'mobile:h5');
    const type = r?.toast?.type || 'info';
    return sendJson(res, 200, { ok: type !== 'error', type, message: r?.toast?.content || '' });
  }

  // ---------- 工单 / 待办（对齐桌面「事项」页；待办 = 类型「待办」的工单） ----------
  if (req.method === 'GET' && pathname === '/api/tickets') {
    const type = String(url.searchParams.get('type') || '').trim();
    const openOnly = url.searchParams.get('openOnly') === '1' || url.searchParams.get('openOnly') === 'true';
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    let rows: any[] = [];
    try { rows = ticketStore.list({ type: type || undefined, openOnly }); } catch { rows = []; }
    if (q) {
      rows = rows.filter((t: any) => ['标题', '内容', '备注', '处理人', '项目', '类型', '来源', '状态']
        .some((k) => String(t[k] || '').toLowerCase().includes(q)));
    }
    return sendJson(res, 200, { ok: true, tickets: rows.map(toTicket).filter(Boolean), meta: ticketSettingsView() });
  }
  if (req.method === 'GET' && pathname === '/api/ticket') {
    const id = Number(url.searchParams.get('id'));
    if (!Number.isFinite(id)) return sendJson(res, 400, { ok: false, error: '缺少工单 id' });
    const row = ticketStore.get(id);
    if (!row) return sendJson(res, 404, { ok: false, error: '工单不存在' });
    return sendJson(res, 200, {
      ok: true,
      ticket: toTicket(row),
      logs: ticketTracker.listLogs(id),
      flowNodes: ticketFlow.listFlowNodes(id),
      meta: ticketSettingsView(),
    });
  }
  if (req.method === 'POST' && pathname === '/api/tickets/create') {
    const body = await readBody(req);
    const form = body?.form && typeof body.form === 'object' ? body.form : {};
    const title = String(form['标题'] || '').trim().slice(0, 200);
    if (!title) return sendJson(res, 400, { ok: false, error: '标题不能为空' });
    const meta = ticketSettingsView();
    const payload: any = {};
    for (const k of ['标题', '类型', '来源', '项目', '新建人', '处理人', '内容', '备注', '状态', '承诺时间']) {
      if (form[k] !== undefined && form[k] !== null) payload[k] = String(form[k]);
    }
    // 提醒作为待办/工单属性（存 extra JSON）：布尔/数字保持原生类型，避免前端回读误判
    for (const k of ['提醒', '飞书通知']) {
      if (form[k] !== undefined && form[k] !== null) payload[k] = !!form[k];
    }
    for (const k of ['提醒星期', '提醒日期号']) {
      if (form[k] !== undefined && form[k] !== null && form[k] !== '') payload[k] = Number(form[k]);
    }
    for (const k of ['提醒周期', '提醒时间', '提醒月日', '提醒日期']) {
      if (form[k] !== undefined && form[k] !== null) payload[k] = String(form[k]);
    }
    payload['标题'] = title;
    if (!payload['类型'] || payload['类型'] === '待办') {
      payload['类型'] = meta.typeOptions.find((t: string) => t !== '待办') || meta.typeOptions[0] || '需求';
    }
    if (!payload['状态']) payload['状态'] = meta.statusOptions[0] || '待处理';
    if (!payload['来源']) payload['来源'] = '手机端';
    if (!payload['新建人']) payload['新建人'] = authorizedDeviceName(req) || '手机端';
    try {
      const id = ticketStore.create(payload);
      return sendJson(res, 200, { ok: true, id, ticket: toTicket(ticketStore.get(id)) });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/tickets/update') {
    const body = await readBody(req);
    const id = Number(body?.id);
    if (!Number.isFinite(id)) return sendJson(res, 400, { ok: false, error: '缺少工单 id' });
    if (!ticketStore.get(id)) return sendJson(res, 404, { ok: false, error: '工单不存在' });
    const form = body?.form && typeof body.form === 'object' ? body.form : {};
    const allowed = new Set(['标题', '类型', '来源', '项目', '新建人', '处理人', '内容', '备注', '状态', '承诺时间']);
    const patch: any = {};
    for (const [k, v] of Object.entries(form)) {
      if (allowed.has(k)) patch[k] = v === null || v === undefined ? '' : String(v);
    }
    for (const k of ['提醒', '飞书通知']) {
      if (form[k] !== undefined && form[k] !== null) patch[k] = !!form[k];
    }
    for (const k of ['提醒星期', '提醒日期号']) {
      if (form[k] !== undefined && form[k] !== null && form[k] !== '') patch[k] = Number(form[k]);
    }
    for (const k of ['提醒周期', '提醒时间', '提醒月日', '提醒日期']) {
      if (form[k] !== undefined && form[k] !== null) patch[k] = String(form[k]);
    }
    if (patch['标题'] !== undefined) {
      patch['标题'] = String(patch['标题']).trim().slice(0, 200);
      if (!patch['标题']) return sendJson(res, 400, { ok: false, error: '标题不能为空' });
    }
    try {
      const ok = ticketStore.update(id, patch);
      return sendJson(res, 200, ok ? { ok: true, ticket: toTicket(ticketStore.get(id)) } : { ok: false, error: '更新失败' });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/tickets/remove') {
    const body = await readBody(req);
    const id = Number(body?.id);
    if (!Number.isFinite(id)) return sendJson(res, 400, { ok: false, error: '缺少工单 id' });
    if (!ticketStore.get(id)) return sendJson(res, 404, { ok: false, error: '工单不存在' });
    const ok = ticketStore.remove(id);
    return sendJson(res, 200, ok ? { ok: true } : { ok: false, error: '删除失败' });
  }
  if (req.method === 'POST' && pathname === '/api/tickets/log') {
    const body = await readBody(req);
    const id = Number(body?.id ?? body?.recordId);
    const note = String(body?.note || '').trim().slice(0, 2000);
    if (!Number.isFinite(id) || !note) return sendJson(res, 400, { ok: false, error: '缺少工单或记录内容' });
    if (!ticketStore.get(id)) return sendJson(res, 404, { ok: false, error: '工单不存在' });
    const ok = ticketTracker.addManualLog(id, note);
    return sendJson(res, 200, ok ? { ok: true } : { ok: false, error: '添加失败' });
  }

  // ---------- 提醒（兼容旧接口：提醒已并入待办属性，统一翻译成「带提醒的待办」） ----------
  if (req.method === 'GET' && pathname === '/api/reminders') {
    try { return sendJson(res, 200, { ok: true, reminders: ticketLink.listLegacyReminders() }); }
    catch (e: any) { return sendJson(res, 200, { ok: false, error: e?.message || String(e), reminders: [] }); }
  }
  if (req.method === 'POST' && pathname === '/api/reminders/toggle') {
    const body = await readBody(req);
    const id = String(body?.id || '');
    if (!id || !ticketLink.setLegacyReminderEnabled(id, !!body?.enabled)) return sendJson(res, 404, { ok: false, error: '提醒不存在' });
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && pathname === '/api/reminders/save') {
    const body = await readBody(req);
    const res2 = ticketLink.saveLegacyReminder(body?.reminder && typeof body.reminder === 'object' ? body.reminder : {});
    if (!res2.ok) return sendJson(res, 400, { ok: false, error: res2.error || '保存失败' });
    refreshNoteTodoDigest();
    return sendJson(res, 200, { ok: true, reminder: res2.reminder });
  }
  if (req.method === 'POST' && pathname === '/api/reminders/remove') {
    const body = await readBody(req);
    const id = String(body?.id || '');
    if (!id) return sendJson(res, 400, { ok: false, error: '缺少提醒 id' });
    ticketLink.removeLegacyReminder(id);
    return sendJson(res, 200, { ok: true });
  }

  // ---------- 雷达（对齐桌面「雷达」页：雷达仪表盘 + 近14天活跃 + 断点续接 + 笔记库用量） ----------
  if (req.method === 'GET' && pathname === '/api/knowledge/stats') {
    try {
      return sendJson(res, 200, buildKnowledgeStats());
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }

  // ---------- 速查（对齐桌面首页速查：意图解析 → 范围检索 → 本地结果 + AI 总结） ----------
  if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/knowledge/search') {
    const body = req.method === 'POST' ? await readBody(req) : {};
    const q = req.method === 'GET' ? String(url.searchParams.get('q') || '') : String(body?.q || '');
    let opts: any = body?.opts;
    if (req.method === 'GET' && url.searchParams.get('opts')) {
      try { opts = JSON.parse(String(url.searchParams.get('opts'))); } catch { opts = undefined; }
    }
    try {
      const r = knowledgeSearch(q, sanitizeQueryOverride(opts));
      return sendJson(res, 200, {
        ...r,
        sessions: (r.sessions || []).slice(0, 40),
        rounds: (r.rounds || []).slice(0, 40),
        projects: (r.projects || []).slice(0, 60),
      });
    } catch (e: any) {
      return sendJson(res, 200, {
        ok: false, error: e?.message || String(e), intent: null, projects: [],
        total: { sessions: 0, withSummary: 0, rounds: 0 }, notes: [], sessions: [], rounds: [],
      });
    }
  }
  if (req.method === 'GET' && pathname === '/api/sessions') {
    // 移动端分页：?limit=&offset=；多取一条判断 hasMore，不带 limit 时保持旧行为返回全部
    const limit = Number(url.searchParams.get('limit'));
    const offset = Number(url.searchParams.get('offset'));
    const page = Number.isFinite(limit) && limit > 0
      ? { limit: Math.min(Math.trunc(limit), 100), offset: Math.max(0, Math.trunc(offset) || 0) }
      : null;
    const rows: any[] = db.chat.sessions(undefined, page ? page.limit + 1 : undefined, page ? page.offset : undefined);
    const hasMore = !!page && rows.length > page.limit;
    const sessions = (hasMore ? rows.slice(0, page.limit) : rows).map(toSession);
    return sendJson(res, 200, { ok: true, hasMore, sessions });
  }
  if (req.method === 'POST' && pathname === '/api/sessions') {
    return handleCreateSession(req, res);
  }

  const messagesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
  if (messagesMatch) {
    const sid = decodeURIComponent(messagesMatch[1]);
    if (req.method === 'GET') {
      if (!db.chat.getSession(sid)) return sendJson(res, 404, { ok: false, error: '会话不存在' });
      return sendJson(res, 200, { ok: true, messages: db.chat.messages(sid).map(toMessage) });
    }
    if (req.method === 'POST') return handleSendMessage(req, res, messagesMatch[1]);
  }

  // 会话重命名 / 删除
  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (sessionMatch) {
    const sid = decodeURIComponent(sessionMatch[1]);
    if (!db.chat.getSession(sid)) return sendJson(res, 404, { ok: false, error: '会话不存在' });
    if (req.method === 'PATCH' || req.method === 'POST') {
      const body = await readBody(req);
      const titleRaw = body?.title;
      const modelRaw = body?.modelId;
      if (titleRaw === undefined && modelRaw === undefined) {
        return sendJson(res, 400, { ok: false, error: '没有需要更新的字段' });
      }
      if (titleRaw !== undefined) {
        const title = String(titleRaw || '').trim().slice(0, 60);
        if (!title) return sendJson(res, 400, { ok: false, error: '标题不能为空' });
        db.chat.updateSessionTitle(sid, title);
      }
      if (modelRaw !== undefined) {
        // 空字符串表示回到默认模型
        db.chat.updateSessionModel(sid, String(modelRaw || '').trim());
      }
      return sendJson(res, 200, { ok: true, session: toSession(db.chat.getSession(sid)) });
    }
    if (req.method === 'DELETE') {
      if (runningSessions.has(sid)) return sendJson(res, 409, { ok: false, error: '这一轮还在回答中，稍后再删' });
      db.chat.deleteSession(sid);
      return sendJson(res, 200, { ok: true });
    }
  }

  sendJson(res, 404, { ok: false, error: '接口不存在' });
}

export async function startMobileGateway(
  port: number,
  gatewayDeps: MobileGatewayDeps,
): Promise<{ ok: boolean; port: number; error?: string }> {
  if (server) {
    if (port === listenPort) {
      deps = gatewayDeps;
      return { ok: true, port: listenPort };
    }
    await stopMobileGateway();
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, port: listenPort, error: '端口不合法' };
  }

  deps = gatewayDeps;
  const created = http.createServer((req, res) => {
    void handle(req, res).catch((e: any) => {
      logger.warn('[Mobile] 请求处理失败: %s', e?.message || e);
      try {
        if (!res.headersSent) sendJson(res, 400, { ok: false, error: e?.message || '请求失败' });
        else res.end();
      } catch {
        /* 连接可能已断开 */
      }
    });
  });

  const result = await new Promise<{ ok: boolean; port: number; error?: string }>((resolve) => {
    const onError = (err: any) => {
      created.removeListener('listening', onListening);
      deps = null;
      resolve({
        ok: false,
        port,
        error: err?.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : (err?.message || String(err)),
      });
    };
    const onListening = () => {
      created.removeListener('error', onError);
      server = created;
      listenPort = port;
      logger.info('[Mobile] 网关已启动 http://%s:%d', BIND_HOST, port);
      resolve({ ok: true, port });
    };
    created.once('error', onError);
    created.once('listening', onListening);
    created.listen(port, BIND_HOST);
  });

  return result;
}

export async function stopMobileGateway(): Promise<void> {
  for (const res of sseClients) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
  sseClients.clear();
  runningSessions.clear();
  const current = server;
  server = null;
  listenPort = 0;
  deps = null;
  if (!current) return;
  await new Promise<void>((resolve) => {
    current.close(() => resolve());
    try {
      (current as any).closeAllConnections?.();
    } catch {
      /* ignore */
    }
  });
  logger.info('[Mobile] 网关已停止');
}

export function mobileGatewayStatus() {
  return {
    running: !!server,
    port: listenPort,
    address: server ? `http://${BIND_HOST}:${listenPort}` : '',
    devices: loadDevices().length,
    clients: sseClients.size,
  };
}

/** 设置页生成 6 位一次性配对码；5 分钟内有效，配对成功即失效 */
export function requestMobilePairCode(): { code: string; expiresAt: number } {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  pairCode = { code, expiresAt: Date.now() + PAIR_CODE_TTL_MS };
  pairFailWindow = Date.now();
  pairFailCount = 0;
  return { code, expiresAt: pairCode.expiresAt };
}
