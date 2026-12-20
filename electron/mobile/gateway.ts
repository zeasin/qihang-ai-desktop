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
import { getBrief } from '../radar/radar-brief';
import { agentRadar } from '../services/agent-radar';
import { checkDigestTodo } from '../services/note-digest';
import * as pageData from '../services/page-data';
import { getNoteLibrary } from '../radar/note-layout';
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
  const projectId = Number.isFinite(projectNum) ? Math.trunc(projectNum) : null;
  const modelId = String(body?.modelId || '').trim();
  const sid = 'mobile_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  db.chat.createSession(sid, projectId, title, 'general', 'pi', 'mobile');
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
      });
    } catch (e: any) {
      broadcastMobileEvent('chat:error', { sessionId: sid, text: e?.message || String(e) });
    } finally {
      runningSessions.delete(sid);
    }
  })();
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

  // ---------- 待办勾选：本地待办改库，笔记提炼待办回写笔记复选框 ----------
  if (req.method === 'POST' && pathname === '/api/todos/toggle') {
    const body = await readBody(req);
    const done = !!body?.done;
    try {
      if (body?.kind === 'digest') {
        const r = checkDigestTodo(Number(body.projectId), String(body.file || ''), Number(body.line) || 0, String(body.text || ''), done);
        if (r?.ok) pageData.invalidateDigest();
        if (!r?.ok) return sendJson(res, 200, { ok: false, error: r?.error || '回写笔记失败' });
      } else {
        const id = Number(body?.id);
        if (!Number.isFinite(id)) return sendJson(res, 400, { ok: false, error: '缺少待办 id' });
        // 2026-11-21 待办并入工单：勾选 = 待办工单 状态流转（已完成/待处理）
        ticketStore.update(id, { '状态': done ? '已完成' : '待处理' });
      }
      return sendJson(res, 200, { ok: true });
    } catch (e: any) {
      return sendJson(res, 200, { ok: false, error: e?.message || String(e) });
    }
  }

  // ---------- 首页（今天页聚合）：待办 + 笔记提炼 + 雷达动态 + 最近会话 + 工作日志 ----------
  if (req.method === 'GET' && pathname === '/api/today') {
    const out: any = { ok: true };
    // 2026-11-21 待办并入工单：今天页待办 = 类型'待办'的未完结 tickets，映射回旧形状供移动端渲染
    try {
      out.todos = ticketStore.list({ type: '待办' })
        .map((t: any) => ({ id: t.id, title: t['标题'], description: t['内容'], status: ticketStore.isClosed(t['状态']) ? 'done' : 'pending', scheduled_start: t['承诺时间'] }))
        .filter((t: any) => t.status !== 'done').slice(0, 8);
    } catch { out.todos = []; }
    try {
      const d: any = await pageData.getDigest();
      // 与今天页同口径：过滤掉过时/已办/被忽略/稍后的条目
      const pending = Array.isArray(d?.todayTodos) ? d.todayTodos : (d?.todos || []).filter((t: any) => !t.done);
      // 移动端暂只展示普通笔记待办（循环待办需记录本轮完成，走桌面今天页勾选）
      out.digestTodos = pending.filter((t: any) => !t.recurring).slice(0, 20);
    } catch { out.digestTodos = []; }
    try { out.recentFiles = await pageData.getRecentFiles(10); } catch { out.recentFiles = []; }
    try {
      const d2 = agentRadar.dashboard();
      out.radar = {
        enabled: !!agentRadar.status()?.enabled,
        cards: agentRadar.toolStats(),
        sessions: (d2.sessions || []).slice(0, 8),
      };
    } catch { out.radar = { enabled: false, cards: [], sessions: [] }; }
    return sendJson(res, 200, out);
  }

  // ---------- 昨日简报：与桌面今天页共用同一生成/缓存链路（内存 → 落盘恢复 → 生成；?force=1 重新生成） ----------
  if (req.method === 'GET' && pathname === '/api/brief') {
    const force = url.searchParams.get('force') === '1';
    try {
      return sendJson(res, 200, await getBrief(force));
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
      const result = await askRadar(String(body?.question || ''), typeof body?.model === 'string' ? body.model : undefined);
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
