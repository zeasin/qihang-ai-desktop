import * as http from 'node:http';
import type { BusEvent } from './types';
import logger from '../services/logger';

/**
 * 审批通道本地 HTTP 服务（从 qihang-code-approver web/server.ts 移植，去掉静态面板）。
 * 对外端点（127.0.0.1）：
 *   POST /api/hooks/permission-request  Claude Code PermissionRequest hook（外部会话审批）
 *   POST /api/hooks/dsh-approval        DSH dsh-approver 插件审批转发（外部会话审批）
 *   POST /api/hooks/task-done           外部 agent 回合结束上报（Claude Stop / DSH turn/end / pi agent_settled）
 *   POST /api/hooks/claude-stop         Claude Code Stop 快速通道：task-done 上报 + 挂起长轮询「继续」追问，
 *                                       取到返回 {"decision":"block","reason":...} 让终端原会话继续跑
 *   GET  /api/hooks/dsh-followup        DSH 插件长轮询「接着问」追问
 *   POST /api/hooks/dsh-followup        直接暂存一条追问（调试）
 *   GET  /api/hooks/pi-followup         pi 扩展长轮询「接着问」追问（与 dsh-followup 共用暂存 Map）
 *   POST /api/hooks/opencode-approval   OpenCode qihang-gate 插件审批镜像：opencode 真的发起权限请求
 *                                       （permission.asked）时才进来；登记飞书审批卡，立刻返回 { approvalId }
 *   GET  /api/hooks/opencode-decision   OpenCode 插件轮询取决策：等 waitMs 毫秒，有人拍板返回 { decision }
 *   POST /api/hooks/opencode-approval-cancel  opencode 终端先答复了 → 撤掉飞书那张镜像卡
 *   GET  /api/hooks/opencode-followup   OpenCode qihang-gate 插件长轮询「接着问」追问（与 dsh-followup 共用暂存 Map）
 *   GET  /api/hooks/opencode-policy     OpenCode 插件拉取送审策略（强制送审的动作名列表）
 *   POST /api/hooks/debug               插件侧诊断打点透传
 *   GET  /health                        健康检查
 *   GET/POST /api/sessions*、/api/approvals*、/api/local-sessions*  调试/面板用 REST
 */

export interface ApproverServerDeps {
  port: number;
  health(): Record<string, any>;
  listSessions(): any[];
  createSession(body: any): Promise<any>;
  prompt(id: string, text: string): Promise<void>;
  abortSession(id: string): Promise<void>;
  transcript(id: string): any[];
  approvals(): any[];
  decide(id: string, decision: string, by: string): 'ok' | 'not_pending';
  listChats(): Promise<any[]>;
  listLocalSessions(): any[];
  localTranscript(id: string): Promise<any[]>;
  hookPermissionRequest(body: any): Promise<any>;
  dshApprovalRequest(body: any): Promise<any>;
  /** 外部 agent 回合结束上报：内部发完通知即返回，不等飞书 */
  taskDone(body: any): Promise<void>;
  /** Claude Code Stop 快速通道：task-done 上报后挂起等追问，返回 Stop hook 决策（block=继续跑 / 空=正常收尾） */
  claudeStop(body: any): Promise<any>;
  /** Claude Code StopFailure（回合异常终止）：只上报失败通知，立即返回，不挂起不接管 */
  claudeStopFailure(body: any): Promise<any>;
  /** 长轮询「接着问」追问（pi / OpenCode / DSH 共用）：按调用方 agent 判断该智能体接入开关；无追问等 waitMs 后返回 {} */
  dshFollowupPoll(sessionId: string, agent?: 'dsh' | 'pi' | 'opencode'): Promise<{ text?: string }>;
  /** OpenCode qihang-gate 插件审批镜像：登记一张飞书审批卡，立刻返回 { approvalId } */
  opencodeApprovalRequest(body: any): Promise<any>;
  /** OpenCode 插件轮询取决策：等 waitMs 毫秒，有人拍板返回 { decision }，否则返回 {} */
  opencodeDecisionPoll(body: any): Promise<any>;
  /** OpenCode 终端先答复了：作废飞书那张镜像卡 */
  opencodeApprovalCancel(body: any): Promise<any>;
  /** OpenCode 插件拉取送审策略：强制送审的动作名列表 */
  opencodePolicy(): { escalate: string[] };
  /** 测试用：直接暂存一条追问（免飞书卡片回调） */
  stashDshFollowup(sessionId: string, text: string): void;
  subscribe(fn: (e: BusEvent) => void): () => void;
}

function sendJson(res: http.ServerResponse, code: number, data: any): void {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

/**
 * 长挂起响应：立即 flush 响应头，挂起期间每 30s 写一个空格保活。
 * 客户端 fetch（Node 内置 undici）默认 headersTimeout/bodyTimeout 都是 300s，
 * 挂起超过 5 分钟会被客户端侧掐断（pi-approver-gate 表现为「审批服务不可用」，DSH 插件同理）。
 * 先发头再定期发空白：JSON 允许前导空白，客户端 res.json() 不受影响，两个超时都不会触发。
 */
async function sendJsonLongPoll(res: http.ServerResponse, promise: Promise<any>): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.write(' ');
  const keepalive = setInterval(() => {
    try { res.write(' '); } catch { /* 客户端已断开：等 promise 收口后 finally 清理 */ }
  }, 30_000);
  try {
    const out = await promise;
    res.end(JSON.stringify(out ?? {}));
  } catch (e: any) {
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  } finally {
    clearInterval(keepalive);
  }
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

export function startApproverServer(deps: ApproverServerDeps): Promise<http.Server> {
  const sseClients = new Set<http.ServerResponse>();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    try {
      // SSE 事件流
      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(':ok\n\n');
        sseClients.add(res);
        const unsubscribe = deps.subscribe((e) => {
          try { res.write(`data: ${JSON.stringify(e)}\n\n`); } catch { /* 客户端断开由 close 处理 */ }
        });
        const heartbeat = setInterval(() => {
          try { res.write(':hb\n\n'); } catch { /* ignore */ }
        }, 15000);
        res.on('close', () => {
          sseClients.delete(res);
          clearInterval(heartbeat);
          unsubscribe();
        });
        return;
      }

      if (pathname === '/health' && req.method === 'GET') return sendJson(res, 200, deps.health());

      // 会话（调试/REST）
      if (pathname === '/api/sessions' && req.method === 'GET') return sendJson(res, 200, deps.listSessions());
      if (pathname === '/api/sessions' && req.method === 'POST') {
        const body = await readBody(req);
        const session = await deps.createSession(body);
        return sendJson(res, 200, session);
      }
      let m = pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
      if (m && req.method === 'POST') {
        const body = await readBody(req);
        await deps.prompt(decodeURIComponent(m[1]), String(body?.text || ''));
        return sendJson(res, 200, { ok: true });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/abort$/);
      if (m && req.method === 'POST') {
        await deps.abortSession(decodeURIComponent(m[1]));
        return sendJson(res, 200, { ok: true });
      }
      m = pathname.match(/^\/api\/sessions\/([^/]+)\/transcript$/);
      if (m && req.method === 'GET') return sendJson(res, 200, deps.transcript(decodeURIComponent(m[1])));

      // 审批（REST 决策通道，飞书不可用时的兜底）
      if (pathname === '/api/approvals' && req.method === 'GET') return sendJson(res, 200, deps.approvals());
      m = pathname.match(/^\/api\/approvals\/([^/]+)\/decision$/);
      if (m && req.method === 'POST') {
        const body = await readBody(req);
        const result = deps.decide(decodeURIComponent(m[1]), String(body?.decision || ''), String(body?.by || 'web'));
        return sendJson(res, result === 'ok' ? 200 : 409, { result });
      }

      // 本机真实 Claude Code / DSH 会话（只读镜像）
      if (pathname === '/api/local-sessions' && req.method === 'GET') return sendJson(res, 200, deps.listLocalSessions());
      m = pathname.match(/^\/api\/local-sessions\/([^/]+)\/transcript$/);
      if (m && req.method === 'GET') return sendJson(res, 200, await deps.localTranscript(decodeURIComponent(m[1])));

      // Claude Code PermissionRequest hook 入口：挂起等决策，返回 hookSpecificOutput JSON
      if (pathname === '/api/hooks/permission-request' && req.method === 'POST') {
        const body = await readBody(req);
        return sendJsonLongPoll(res, deps.hookPermissionRequest(body));
      }

      // DSH 审批转发入口：挂起等决策，返回 { decision }
      if (pathname === '/api/hooks/dsh-approval' && req.method === 'POST') {
        const body = await readBody(req);
        // 兼容老 dsh-approver 插件：它把 turn/end 回合收口也 POST 到本端点
        // （body 带 source=dsh + reason、无 toolName/callId），转交 task-done 处理
        if (body?.source === 'dsh' && body?.reason && !body?.toolName && !body?.callId) {
          logger.info('[Approver] task-done 到达(dsh-approval 兼容): session=%s reason=%s',
            String(body?.sessionId || '?').slice(0, 24), body?.reason);
          void deps.taskDone(body);
          return sendJson(res, 200, {});
        }
        return sendJsonLongPoll(res, deps.dshApprovalRequest(body));
      }

      // 任务回合结束通知入口：立即 200，通知异步发（钩子侧不能等）
      if (pathname === '/api/hooks/task-done' && req.method === 'POST') {
        const body = await readBody(req);
        logger.info('[Approver] task-done 到达: source=%s session=%s reason=%s',
          body?.source || body?.hook_event_name || '?',
          String(body?.sessionId || body?.session_id || '?').slice(0, 24),
          body?.reason || '?');
        void deps.taskDone(body);
        return sendJson(res, 200, {});
      }

      // Claude Code Stop 快速通道：task-done 上报 + 挂起等「继续」追问（窗口内不返回提示符属预期）
      if (pathname === '/api/hooks/claude-stop' && req.method === 'POST') {
        const body = await readBody(req);
        return sendJsonLongPoll(res, deps.claudeStop(body));
      }

      // Claude Code StopFailure：回合**异常终止**（429/模型不可用等）才触发的事件，只用于通知。
      // 与 claude-stop 的关键差别：CLI 不等这个 hook 返回，所以这里立刻回、不挂起、不接管，
      // 否则只会拖住一个没人等的请求。
      if (pathname === '/api/hooks/claude-stop-failure' && req.method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await deps.claudeStopFailure(body));
      }

      // pi 扩展长轮询「接着问」追问：与 dsh-followup 共用同一暂存 Map（takeFollowup），语义一致
      if (pathname === '/api/hooks/pi-followup' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || '';
        const out = await deps.dshFollowupPoll(sessionId, 'pi');
        return sendJson(res, 200, out);
      }

      // OpenCode qihang-gate 插件审批镜像：登记飞书审批卡，立刻返回 { approvalId }（不挂起）
      if (pathname === '/api/hooks/opencode-approval' && req.method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await deps.opencodeApprovalRequest(body));
      }

      // OpenCode 插件轮询取决策：等 waitMs 毫秒，有人拍板就返回 { decision }
      if (pathname === '/api/hooks/opencode-decision' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || '';
        const requestId = url.searchParams.get('requestId') || '';
        const waitMs = Number(url.searchParams.get('waitMs')) || 25_000;
        return sendJson(res, 200, await deps.opencodeDecisionPoll({ sessionId, requestId, waitMs }));
      }

      // OpenCode 终端先答复 → 撤掉飞书镜像卡
      if (pathname === '/api/hooks/opencode-approval-cancel' && req.method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, await deps.opencodeApprovalCancel(body));
      }

      // OpenCode qihang-gate 插件长轮询「接着问」追问：与 dsh-followup 共用暂存 Map
      if (pathname === '/api/hooks/opencode-followup' && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') || '';
        const out = await deps.dshFollowupPoll(sessionId, 'opencode');
        return sendJson(res, 200, out);
      }

      // OpenCode 插件拉取送审策略（opencode 默认全放行，这里告诉它哪些动作要强制送审）
      if (pathname === '/api/hooks/opencode-policy' && req.method === 'GET') {
        return sendJson(res, 200, deps.opencodePolicy());
      }

      // DSH 插件长轮询「接着问」追问
      if (pathname === '/api/hooks/dsh-followup') {
        if (req.method === 'GET') {
          const sessionId = url.searchParams.get('sessionId') || '';
          const out = await deps.dshFollowupPoll(sessionId, 'dsh');
          return sendJson(res, 200, out);
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const sessionId = String(body?.sessionId || '');
          const text = String(body?.text || '');
          if (!sessionId || !text) return sendJson(res, 400, { error: '需要 sessionId 和 text' });
          deps.stashDshFollowup(sessionId, text);
          return sendJson(res, 200, { ok: true });
        }
      }

      // 调试透传：插件侧诊断打点，原样落日志
      if (pathname === '/api/hooks/debug' && req.method === 'POST') {
        const body = await readBody(req);
        logger.info('[Approver][debug] %s', JSON.stringify(body).slice(0, 300));
        return sendJson(res, 200, {});
      }

      // 飞书会话列表（选择卡片接收群用）
      if (pathname === '/api/feishu/chats' && req.method === 'GET') {
        return sendJson(res, 200, await deps.listChats());
      }

      sendJson(res, 404, { error: `no route: ${req.method} ${pathname}` });
    } catch (e: any) {
      sendJson(res, 500, { error: String(e?.message || e) });
    }
  });

  // 挂起等决策最长 HOOK_WAIT_MS(540s)：放开 Node 默认请求超时（requestTimeout 默认 300s 会掐断挂起响应）
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port, '127.0.0.1', () => {
      logger.info('[Approver] http://127.0.0.1:%s 已就绪', deps.port);
      resolve(server);
    });
  });
}
