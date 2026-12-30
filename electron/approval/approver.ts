/**
 * 审批通道服务（qihang-code-approver 能力移植进雷达生态的装配层）。
 *
 * 分工：
 *   - 雷达（electron/radar/）保持只读观测，一个字不改；
 *   - 本模块是独立的「拦截通道」：托管 Claude Code（SDK canUseTool）与 DSH（ACP 反向请求）会话，
 *     同时接收外部会话的 hook 审批（Claude Code PermissionRequest hook / DSH dsh-approver 插件；
 *     pi 已于 2026-11-15 拍板删除审批拦截，外部 pi 终端只走回合上报/接着问，不经本通道审批）；
 *   - 决策面走飞书（审批卡 + 原位更新 + 接着问表单），飞书不可用时 REST 兜底。
 * 按拍板：不设审批超时——挂起一直等，直到有人决策或会话死亡按拒绝收口。
 */
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { clipboard, powerSaveBlocker } from 'electron';
import { Bus } from './bus';
import { History } from './history';
import { ApprovalCenter } from './approval-center';
import { SessionManager } from './session-manager';
import * as runStore from './run-store';
import { buildTaskBody, buildTaskNotify, normalizeTaskDone, stashFollowup, takeFollowup } from './task-notify';
import type { TaskReport } from './task-notify';
import type { AgentDeps } from './agents/base';
import { ClaudeAdapter } from './agents/claude';
import { DshAdapter } from './agents/dsh';
import { buildApprovalCard, buildDecidedCard, buildTaskCard, DECISION_LABEL } from './card';
import type { TaskFollowupRef } from './card';
import * as devStore from './dev-store';
import type { DevSessionRecord } from './dev-store';
import {
  buildDevProgressCard,
  progressViewOf,
  buildDevResultCard,
  buildDevDoneNoticeCard,
  buildDevQuestionCard,
  buildDevPlanCard,
  DEV_USAGE_TEXT,
} from './dev-cards';
import type { DevProgressView, DevQuestionItem } from './dev-cards';
import { createCheckpoint, changeSummary, rollbackToCheckpoint } from './git-checkpoint';
import { syncDevSessionToClaudeDesktop } from './claude-desktop-sync';
import { startApproverServer } from './server';
import { scanLocalSessions, readLocalTranscript } from './local-sessions';
import { DECISIONS } from './types';
import type { Decision, AgentSession, ImageAttachment, TranscriptEntry, ApprovalRequest } from './types';
import { deployPiGate, removePiGate, piGateTargetDir, PI_GATE_FILENAME } from './pi-gate-deploy';
import type { PiGateDeployResult } from './pi-gate-deploy';
import { deployOpenCodeGate, removeOpenCodeGate, openCodeGateTargetDir, OPENCODE_GATE_FILENAME } from './opencode-gate-deploy';
import type { OpenCodeGateDeployResult } from './opencode-gate-deploy';
import { deployClaudeHooks, removeClaudeHooks, claudeSettingsPath } from './claude-hook-deploy';
import type { ClaudeHookDeployResult } from './claude-hook-deploy';
import * as feishu from '../services/feishu';
import * as appConfig from '../services/app-config';
import { notify } from '../services/notify';
import { isDesktopForeground, onDesktopBackground } from '../services/desktop-presence';
import logger from '../services/logger';

/** 外部会话 hook 等待上限：hook 客户端默认超时 600s，必须在它超时前给出响应；超限返回空决策回落正常权限提示 */
const HOOK_WAIT_MS = 540_000;

/**
 * 「继续」快速通道窗口（秒，config: approverQuickWindowSec）：Claude Code Stop hook 挂起等追问的时长。
 * 窗口内点卡片「▶️ 继续」/「接着问」→ 追问注回终端原会话执行（decision:block），不接管不 fork；
 * 超窗无人取走 → 「接着问」自动降级 SDK resume 接管续跑。窗口期间终端提示符不返回，别配太大；
 * 需同步把 ~/.claude/settings.json 的 Stop hook 指向 /api/hooks/claude-stop 且 timeout（秒）大于本值。
 * 0 = 关闭快速通道，claude-stop 退化为纯 task-done。
 */
const DEFAULT_QUICK_WINDOW_SEC = 30;

/**
 * 「继续」快速通道窗口（秒）：claudeStop 每轮调用读一次，启动时的 hook 自愈部署也用它
 * 生成 Stop hook timeout。注意：getConfig 对缺失键返回 ''，Number('') = 0 会被 isFinite
 * 判为合法值，把「未配置」误当成「显式 0=关闭」。必须用 raw 非空判断区分两者。
 */
function quickWindowSec(): number {
  const raw = String(appConfig.getConfig('approverQuickWindowSec') || '').trim();
  const cfg = Number(raw);
  return raw !== '' && Number.isFinite(cfg) && cfg >= 0 ? cfg : DEFAULT_QUICK_WINDOW_SEC;
}

/** DSH 桌面端默认安装路径（可被 config.dshPath 覆盖） */
const DEFAULT_DSH_PATH = 'C:/Users/ASUS/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd';

/**
 * 本机虚拟渠道（移动端 H5）发起的远程开发会话使用虚拟 chatId：
 * mobile / mobile:*，不是真实飞书聊天——
 * 不往飞书发进度卡/结果卡，提问与计划审批改由手机 H5 界面直接回答。
 */
function isMobileChannel(chatId: string): boolean {
  return /^mobile(?:[:#_-]|$)/i.test(String(chatId || '').trim());
}

/**
 * 开发交互卡（提问 / 计划审批）的飞书目标会话：
 * 真实来源聊天优先；手机端虚拟渠道（mobile*）或空 chatId 回落配置的默认飞书会话。
 * 这样手机发起、在桌面续聊的会话，人不在 H5 时也能在飞书收到并处理。
 */
function feishuTargetChat(chatId: string): string {
  const cid = String(chatId || '').trim();
  if (cid && !isMobileChannel(cid)) return cid;
  return String(appConfig.getConfig('feishuChatId') || '').trim();
}

function approvalDataDir(): string {
  return path.join(os.homedir(), '.qihang-ai-desktop', 'approval');
}

/**
 * 等一次审批决策，最多 waitMs 毫秒。
 * 超时返回 null（调用方返回空结果，客户端下一轮再来）——
 * 不能一直挂住：插件侧的 HTTP 客户端有响应体超时（5 分钟），
 * 人若在飞书上隔几分钟才点「允许」，长连接会被掐断，决策就送不回终端。
 */
function waitForDecision(promise: Promise<Decision>, waitMs: number): Promise<Decision | null> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<Decision | null>;
}

function hookDetail(toolName: string, input: any): string {  if (toolName === 'Bash' && typeof input?.command === 'string') return String(input.command).slice(0, 2000);
  if ((toolName === 'Write' || toolName === 'Edit') && typeof input?.file_path === 'string') {
    const body = toolName === 'Write' ? String(input.content ?? '').slice(0, 1500)
      : `- ${String(input.old_string ?? '').slice(0, 600)}\n+ ${String(input.new_string ?? '').slice(0, 1200)}`;
    return `${input.file_path}\n${body}`;
  }
  let json = '';
  try { json = JSON.stringify(input) ?? ''; } catch { json = String(input); }
  return json.slice(0, 2000);
}

class ApproverService {
  private bus: Bus | null = null;
  private center: ApprovalCenter | null = null;
  private manager: SessionManager | null = null;
  private server: http.Server | null = null;
  private runningFlag = false;
  private lastError = '';
  /** 最近一次 pi-approver-gate 扩展部署结果（status() 暴露给 UI） */
  private lastPiGateDeploy: PiGateDeployResult | null = null;
  /** 最近一次 qihang-gate（OpenCode 插件）部署结果 */
  private lastOpenCodeGateDeploy: OpenCodeGateDeployResult | null = null;
  /** 渲染层事件订阅（桌面审批面板 / 智能体运行窗口）：审批挂起与决策、托管会话开始/状态更新、转录增量 */
  private readonly eventSubs = new Set<(e: any) => void>();
  /**
   * opencode 权限镜像卡登记：key = `${sessionId}::${requestId}` → 工作台侧审批 id + 决策 promise。
   * opencode 终端先答复时据此找到卡片并作废（避免飞书上重复决策）。
   */
  private readonly opencodeMirrors = new Map<
    string,
    { approvalId: string; promise: Promise<Decision>; createdAt: number }
  >();
  /** 已被终端作废的镜像 key：用于区分「用户点了拒绝」和「终端先答了」 */
  private readonly opencodeCancelled = new Set<string>();
  /** 最近一次 Claude Code hooks 自动部署结果 */
  private lastClaudeHookDeploy: ClaudeHookDeployResult | null = null;
  /** 首启互斥：多处同时触发 start（飞书启动 / 项目派发）时避免重复起服务抢端口 */
  private startPromise: Promise<void> | null = null;
  /**
   * 正挂在 /api/hooks/claude-stop 上等追问的外部 claude 会话 id。
   * 「接着问」据此分流：在册 → stash 交给终端原会话（快速通道）；
   * 不在册 → SDK resume 接管。单线程事件循环下 stash 与轮询原子交接：
   * stash 落在轮询循环睡眠期会被下一轮检查取走（取数先于超时判断），不存在孤儿。
   */
  private readonly quickPollers = new Set<string>();

  // ---- 飞书远程开发会话（Claude Code）运行时状态 ----
  /** dev 会话当前回合开始时间（sessionId → ms）；有记录 = 该会话正在跑/刚结束未收口 */
  private readonly devTurnStart = new Map<string, number>();
  /** dev 会话进度阶段 */
  private readonly devPhase = new Map<string, DevProgressView['phase']>();
  /** 进度卡节流定时器（sessionId → timer） */
  private readonly devProgressTimers = new Map<string, NodeJS.Timeout>();
  /** 进度卡最近一次刷新时间（节流） */
  private readonly devProgressAt = new Map<string, number>();
  /** AskUserQuestion 交互状态：qid → 问题/已选/卡片/挂起 promise */
  private readonly devQuestions = new Map<string, {
    sessionId: string;
    chatId: string;
    questions: DevQuestionItem[];
    selected: Record<number, string[]>;
    cardId: string;
    resolve: (answers: Record<string, string> | null) => void;
  }>();
  /** ExitPlanMode 计划审批：pid → 挂起 promise 信息 */
  private readonly devPlans = new Map<string, {
    sessionId: string;
    chatId: string;
    cardId: string;
    plan: string;
    resolve: (d: Decision) => void;
  }>();
  /** 「出计划」对话会话（Claude Code 计划模式）：sessionId → 计划回调（每次 ExitPlanMode 提交/修改计划时调用） */
  private readonly planOnlySessions = new Map<string, { onPlan?: (plan: string) => void }>();
  private powerBlockId: number | null = null;
  /** 桌面端在前台时暂缓的飞书卡片发送：窗口切到后台时补发（已处理的不再发） */
  private readonly deferredFeishu: Array<() => void> = [];
  /** 同一远程开发会话最近一轮结果的序号：兜底判断暂缓补发的结果卡是否已过时 */
  private readonly devResultSeq = new Map<string, number>();

  private deferFeishu(fn: () => void): void {
    this.deferredFeishu.push(fn);
  }

  /** 桌面窗口失焦 / 隐藏 / 最小化：把此前因前台暂缓的飞书卡片补发出去 */
  private flushDeferredFeishu(): void {
    if (!this.deferredFeishu.length) return;
    const queue = this.deferredFeishu.splice(0, this.deferredFeishu.length);
    for (const fn of queue) {
      try { fn(); } catch (e: any) { logger.warn('[Approver] 补发暂缓飞书卡片失败: %s', e?.message || e); }
    }
  }

  isRunning(): boolean {
    return this.runningFlag;
  }

  /** 外部 claude 会话是否正挂在 claude-stop 上等追问（快速通道窗口内）——雷达端继续对话的准入校验 */
  isQuickPoller(sessionId: string): boolean {
    return this.quickPollers.has(String(sessionId || ''));
  }

  /**
   * 受管会话直接续跑（雷达通知详情弹层用）：命中受管会话返回 true 并触发 prompt；
   * 外部会话返回 { managed: false }，由调用方走 stash 由扩展/插件长轮询取走。
   */
  managedSessionPrompt(sessionId: string, text: string): { managed: boolean; ok?: boolean; error?: string } {
    const s = this.manager?.get(String(sessionId || ''));
    if (!s) return { managed: false };
    if (s.status === 'running') return { managed: true, ok: false, error: '该会话正在执行，等完成后再追问' };
    void this.manager!.prompt(s.id, text).catch((e: any) => {
      logger.error('[Approver] 受管会话续跑失败: %s', e?.message || e);
    });
    return { managed: true, ok: true };
  }

  /**
   * 订阅审批与服务事件（桌面审批面板 / 智能体运行窗口用）：审批请求与决策
   * （approval.required / approval.decided）、托管会话状态（session.started / session.updated）、
   * 转录增量（output.delta）；回合收口的 task-done 由 notifyTask 经同一批订阅者扇出。
   * @returns 取消订阅函数
   */
  onEvent(fn: (e: any) => void): () => void {
    this.eventSubs.add(fn);
    return () => { this.eventSubs.delete(fn); };
  }

  /**
   * 从项目页把「任务上下文摘要」派发给其他智能体执行（Claude Code / DSH ACP）。
   * mode=managed（默认）：复用审批通道的托管会话，弹窗里看转录，工具权限走飞书审批卡 / 桌面通知；
   * mode=terminal：原生界面执行——claude 新开终端窗口交互式运行看原生界面；dsh 打开自己的
   *   原生界面（优先 DSH 桌面端，找不到就用 `dsh --profile web` 起 Web UI），任务摘要同步复制到
   *   剪贴板，粘贴即可执行。完成通知与审批复用外部会话链路（claude hooks / dsh-approver 插件），
   *   dispatch 前先 ensureStarted 保证通知与审批服务已就绪。
   * 审批通道尚未启动时按需启动（即使设置里没开审批通道，也能派发并走通知审批）。
   */
  async dispatchTask(input: {
    agent?: string; cwd?: string; title?: string; prompt?: string; mode?: string; permissionMode?: string; images?: ImageAttachment[];
  }): Promise<{ ok: boolean; sessionId?: string; session?: AgentSession; terminal?: boolean; native?: 'dsh-app' | 'dsh-web'; taskFile?: string; error?: string }> {
    try {
      const agent = input?.agent === 'dsh' ? 'dsh' : 'claude';
      const cwd = String(input?.cwd || '').trim();
      const prompt = String(input?.prompt || '').trim();
      const imgs: ImageAttachment[] = (Array.isArray(input?.images) ? input.images : [])
        .filter((i: any) => i && typeof i.data === 'string' && i.data && typeof i.mimeType === 'string' && /^image\//.test(i.mimeType))
        .slice(0, 8)
        .map((i: ImageAttachment) => ({ mimeType: i.mimeType, data: i.data }));
      if (!cwd) return { ok: false, error: '缺少项目工作目录' };
      if (!fs.existsSync(cwd)) return { ok: false, error: `项目目录不存在: ${cwd}` };
      if (!prompt) return { ok: false, error: '缺少任务上下文摘要' };
      if (input?.mode === 'terminal') {
        await this.ensureStarted();
        const r = this.dispatchTerminalTask({ agent, cwd, title: input.title, prompt });
        return r.ok ? { ok: true, terminal: true, native: r.native, taskFile: r.taskFile } : { ok: false, error: r.error };
      }
      await this.ensureStarted();
      if (!this.manager) return { ok: false, error: '智能体会话运行时未就绪' };
      const permRaw = String(input?.permissionMode || '').trim();
      // 与手机端「远程开发」一致的 Claude Code 权限模式；bypassPermissions 跳过全部权限检查（免审批，高风险）
      const permissionMode = agent === 'claude' && ['acceptEdits', 'default', 'plan', 'bypassPermissions'].includes(permRaw) ? permRaw : undefined;
      const session = await this.manager.createSession(
        agent,
        cwd,
        input.title ? String(input.title).slice(0, 80) : '项目派发任务',
        undefined,
        permissionMode ? { permissionMode } : undefined,
      );
      logger.info('[Approver] 派发任务: agent=%s session=%s cwd=%s%s', agent, session.id, cwd, imgs.length ? ` + ${imgs.length}张图` : '');
      // 非 Claude（DSH）无法直接吃 base64 图片块：落临时文件并在正文附路径；Claude 走图片内容块
      let promptBody = prompt;
      if (imgs.length && agent !== 'claude') {
        try {
          const dir = path.join(os.tmpdir(), 'qihang-ai-desktop', 'prompt-images');
          fs.mkdirSync(dir, { recursive: true });
          const paths = imgs.map((img, idx) => {
            const ext = img.mimeType === 'image/jpeg' ? 'jpg' : img.mimeType === 'image/webp' ? 'webp' : img.mimeType === 'image/gif' ? 'gif' : 'png';
            const file = path.join(dir, `img-${Date.now()}-${idx}.${ext}`);
            fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
            return file;
          });
          promptBody = [prompt, ...paths.map((p) => `[附带图片：${p}]`)].filter(Boolean).join('\n');
        } catch (e: any) {
          logger.warn('[Approver] 保存派发任务图片失败: %s', e?.message || e);
        }
      }
      // 异步执行，不阻塞 IPC；完成后由既有 task-done 通知链路回飞书卡 / 桌面通知
      void this.manager.prompt(session.id, promptBody, '任务', (agent === 'claude' && imgs.length) ? imgs : undefined).catch((e: any) => {
        logger.error('[Approver] 派发任务执行失败: %s', e?.message || e);
      });
      return { ok: true, sessionId: session.id, session: { ...session } };
    } catch (e: any) {
      logger.error('[Approver] 派发任务失败: %s', e?.message || e);
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /**
   * 开一条「出计划」Claude Code 对话（计划模式，只读不改代码）：
   * - 托管会话以 permissionMode=plan 启动；本会话期间不弹审批 / 提问卡，非只读工具请求直接拒绝；
   * - Claude 每次调 ExitPlanMode 提交（或修改后重新提交）计划：计划文本回调给调用方（写入工作项），
   *   并把计划转录进对话；本轮以「拒绝但不中断」收尾（正常结束，可继续追问修改计划）；
   * - 不弹计划审批卡、不发任务完成通知；会话可在「开发对话」里继续追问 / 停止。
   */
  async startPlanConversation(input: {
    cwd: string;
    title?: string;
    prompt: string;
    onPlan?: (plan: string) => void;
  }): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
    try {
      const cwd = String(input?.cwd || '').trim();
      const prompt = String(input?.prompt || '').trim();
      if (!cwd) return { ok: false, error: '缺少项目工作目录' };
      if (!fs.existsSync(cwd)) return { ok: false, error: `项目目录不存在: ${cwd}` };
      if (!prompt) return { ok: false, error: '缺少出计划的任务内容' };
      await this.ensureStarted();
      if (!this.manager) return { ok: false, error: '智能体会话运行时未就绪' };
      const title = `出计划 · ${String(input.title || '').trim() || '工作项'}`.slice(0, 80);
      const session = await this.manager.createSession('claude', cwd, title, undefined, { permissionMode: 'plan' });
      this.planOnlySessions.set(session.id, { onPlan: input.onPlan });
      logger.info('[Approver] 出计划对话启动: session=%s cwd=%s', session.id, cwd);
      void this.manager.prompt(session.id, prompt, '出计划').catch((e: any) => {
        logger.error('[Approver] 出计划对话执行失败: %s', e?.message || e);
      });
      return { ok: true, sessionId: session.id };
    } catch (e: any) {
      logger.error('[Approver] 启动出计划对话失败: %s', e?.message || e);
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /**
   * 原生界面派发（仅 Windows）：任务摘要落盘为 Markdown 并复制到剪贴板，
   *   - claude：生成启动脚本，`start` 新开终端窗口交互式运行 `claude "<短指令指向任务文件>"`，
   *     运行过程直接看 Claude Code 原生界面；命令行只带短指令，绕开 Windows 命令行 8191 字符限制与引号转义。
   *   - dsh：打开 DSH 自己的原生界面——优先直接拉起 DSH 桌面端（DeepSeek Harness.exe，已在运行则聚焦）；
   *     找不到桌面端时退回新开终端窗口运行 `dsh --profile web`（DSH Web UI，自动打开默认浏览器）。
   *     DSH 原生界面不支持从外部传入任务，任务摘要已复制到剪贴板：在 DSH 里打开项目工作目录、
   *     新建对话粘贴发送即可开始执行；task-*.md 也保留可让智能体先阅读文件。
   * 完成/失败通知与工具审批复用外部会话链路（claude hooks / dsh-approver 插件），
   * 本进程不托管这个会话——不产生受管会话记录。
   */
  private dispatchTerminalTask(input: { agent: 'claude' | 'dsh'; cwd: string; title?: string; prompt: string }): {
    ok: boolean; error?: string; native?: 'dsh-app' | 'dsh-web'; taskFile?: string;
  } {
    if (process.platform !== 'win32') return { ok: false, error: '原生界面派发目前只支持 Windows' };
    const agent = input.agent === 'dsh' ? 'dsh' : 'claude';
    const cwd = String(input.cwd || '').trim();
    const prompt = String(input.prompt || '').trim();
    const title = String(input.title || '').trim() || '项目派发任务';

    /** 命令含空格时整体引起来（batch 里双引号调用 .cmd 是安全的） */
    const q = (c: string): string => (c.includes(' ') ? `"${c}"` : c);

    const dir = path.join(os.homedir(), '.qihang-ai-desktop', 'dispatch');
    fs.mkdirSync(dir, { recursive: true });
    // 清掉 7 天前的旧任务文件与启动脚本，避免长期堆积
    try {
      const cutoff = Date.now() - 7 * 86_400_000;
      for (const f of fs.readdirSync(dir)) {
        if (!/^task-|^run-/.test(f)) continue;
        const p = path.join(dir, f);
        try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }

    const taskFile = path.join(dir, `task-${Date.now()}.md`);
    fs.writeFileSync(taskFile, `# ${title}\n\n${prompt}\n`, 'utf8');

    /** 复制任务摘要到剪贴板：原生界面里粘贴即发（失败不致命，弹窗里还有任务文件路径） */
    const copyPrompt = (): void => {
      try { clipboard.writeText(prompt); } catch (e: any) { logger.warn('[Approver] 复制任务摘要到剪贴板失败: %s', e?.message); }
    };

    if (agent === 'dsh') {
      const dshCmd = String(appConfig.getConfig('dshPath') || '').trim() || DEFAULT_DSH_PATH;
      // DSH 桌面端可执行文件：配置 dshAppPath 优先，其次按默认安装位置 / dshPath 相对路径推导
      const appCandidates = [
        String(appConfig.getConfig('dshAppPath') || '').trim(),
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe') : '',
        dshCmd ? path.resolve(path.dirname(dshCmd), '..', '..', '..', '..', 'DeepSeek Harness.exe') : '',
      ].filter(Boolean);
      const appExe = appCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } });

      if (appExe) {
        // 直接拉起 DSH 桌面端（单实例：已在运行则前沿窗口）；cwd 设为项目目录
        try {
          const child = spawn(appExe, [], { cwd, detached: true, stdio: 'ignore' });
          child.on('error', (e: any) => logger.warn('[Approver] DSH 桌面端启动异常: %s', e?.message || e));
          child.unref?.();
        } catch (e: any) {
          return { ok: false, error: `启动 DSH 桌面端失败: ${e?.message || e}` };
        }
        copyPrompt();
        logger.info('[Approver] 已打开 DSH 桌面端: exe=%s cwd=%s task=%s', appExe, cwd, taskFile);
        return { ok: true, native: 'dsh-app', taskFile };
      }

      // 没装桌面端：退回 dsh Web UI（`dsh --profile web` 起本地服务并自动打开默认浏览器）
      if (!fs.existsSync(dshCmd)) {
        return { ok: false, error: `未找到 DSH 桌面端，也未找到 dsh 命令: ${dshCmd}（请在「设置 → 移动端」配置 dshPath，或配置 dshAppPath 指向 DSH 桌面端）` };
      }
      copyPrompt();
      const batLines = [
        '@echo off',
        'chcp 65001 >nul',
        'title ' + 'DSH Web - ' + title.replace(/[&|<>^"%!]/g, '').slice(0, 60),
        `cd /d "${cwd}"`,
        `${q(dshCmd)} --profile web`,
        '',
        'echo.',
        'echo [qihang-ai] dsh web has exited. You can close this window.',
        'pause',
      ].join('\r\n');
      const batFile = path.join(dir, `run-${Date.now()}.bat`);
      fs.writeFileSync(batFile, batLines + '\r\n', 'utf8');
      spawn('cmd.exe', ['/c', 'start', '', batFile], {
        cwd,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref?.();
      logger.info('[Approver] 派发任务到 DSH Web 界面: cwd=%s task=%s bat=%s', cwd, taskFile, batFile);
      return { ok: true, native: 'dsh-web', taskFile };
    }

    // claude：新开终端窗口交互式运行，直接看 Claude Code 原生界面
    const claudeCmd = String(appConfig.getConfig('claudePath') || '').trim() || 'claude';
    const exeLine = `${q(claudeCmd)} "请先完整阅读文件 ${taskFile} 的内容，然后严格按照其中的任务要求执行"`;

    // UTF-8 无 BOM + chcp 65001：中文路径 / 提示词在 batch 里才能正确解析
    const batLines = [
      '@echo off',
      'chcp 65001 >nul',
      'title ' + 'Claude Code - ' + title.replace(/[&|<>^"%!]/g, '').slice(0, 60),
      `cd /d "${cwd}"`,
      exeLine,
      '',
      'echo.',
      'echo [qihang-ai] claude has exited. You can close this window.',
      'pause',
    ].join('\r\n');
    const batFile = path.join(dir, `run-${Date.now()}.bat`);
    fs.writeFileSync(batFile, batLines + '\r\n', 'utf8');

    // detached + stdio ignore：启动器 cmd 立即退出；windowsHide 隐藏启动器自身的黑框闪烁
    spawn('cmd.exe', ['/c', 'start', '', batFile], {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref?.();
    logger.info('[Approver] 派发任务到终端窗口: agent=%s cwd=%s task=%s bat=%s', agent, cwd, taskFile, batFile);
    return { ok: true, taskFile };
  }

  private async ensureStarted(): Promise<void> {
    if (this.runningFlag && this.manager) return;
    if (!this.startPromise) {
      this.startPromise = this.start().finally(() => { this.startPromise = null; });
    }
    await this.startPromise;
  }

  /** 托管会话列表（智能体运行窗口的会话切换 / 启动补单用）：内存实时会话 + SQLite 历史会话 */
  listSessions(): { ok: boolean; sessions: Array<AgentSession & { resumable?: boolean; endedAt?: number }> } {
    const live = (this.manager ? this.manager.list() : []).map((s) => ({ ...s, resumable: true }));
    const seen = new Set(live.map((s) => s.id));
    let stored: any[] = [];
    try {
      // 飞书远程开发会话落盘了 claude_session_id，重启后仍可用 --resume 恢复，允许继续追问
      stored = runStore.listStoredSessions()
        .filter((s) => !seen.has(s.id))
        .map((s) => {
          const dev = devStore.getDevSession(s.id);
          return dev && dev.claudeSessionId ? { ...s, resumable: true } : s;
        });
    } catch { /* 忽略 */ }
    const all = [...live, ...stored].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { ok: true, sessions: all };
  }

  /** 用 --resume 把 DB 里的历史 Claude 会话重新拉起到当前进程（应用重启后恢复可追问） */
  private async reviveStoredSession(id: string): Promise<{ ok: boolean; session?: any; error?: string }> {
    if (!this.manager) return { ok: false, error: '智能体会话运行时未就绪' };
    const dev = devStore.getDevSession(id);
    const stored = runStore.getStoredSession(id);
    if (!dev && !stored) return { ok: false, error: '会话不存在' };
    const agent = dev ? 'claude' : stored!.agent;
    if (agent !== 'claude') return { ok: false, error: '目前只支持重启 Claude Code 历史会话' };
    const resumeId = dev?.claudeSessionId || stored?.externalId || '';
    const cwd = dev?.cwd || stored?.cwd || '';
    const title = dev?.title || stored?.title || '项目派发任务';
    if (!resumeId) return { ok: false, error: '该会话没有保存可续接的 Claude 会话 ID（可能上次还没真正启动）' };
    if (!cwd || !fs.existsSync(cwd)) return { ok: false, error: `项目目录不存在: ${cwd || '(空)'}` };
    const s = await this.manager.createSession('claude', cwd, title, resumeId, {
      id,
      permissionMode: dev?.permissionMode || stored?.permissionMode || undefined,
      model: dev?.model || stored?.model || undefined,
    });
    // 回填历史转录：继续追问后新转录落盘时不会把重启前的记录覆盖掉
    const seed = runStore.getStoredTranscript(id);
    if (seed.length) this.manager.seedTranscript(id, seed);
    // session.started 时不带 resumable，这里补发一次让渲染层切回可追问
    this.manager.updateSession({ ...s, resumable: true } as any);
    logger.info('[Approver] 历史会话重启: session=%s resume=%s', id, resumeId.slice(0, 12));
    return { ok: true, session: { ...s, resumable: true } };
  }

  /** 重启历史会话：重新拉起 Claude 进程（--resume 原会话），成功后可在运行窗口继续追问 */
  async restartSession(sessionId: string): Promise<{ ok: boolean; session?: any; error?: string }> {
    try {
      const id = String(sessionId || '').trim();
      if (!id) return { ok: false, error: '缺少会话 ID' };
      await this.ensureStarted();
      if (!this.manager) return { ok: false, error: '智能体会话运行时未就绪' };
      const live = this.manager.get(id);
      if (live) {
        if (live.status === 'running' || live.status === 'starting') {
          return { ok: false, error: '会话正在执行中，请先停止再重启' };
        }
        return { ok: true, session: { ...live, resumable: true } };
      }
      return await this.reviveStoredSession(id);
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /**
   * 在受管会话里继续追问（应用内运行窗口）：仅对当前进程内存里的托管会话可用；
   * 执行中拒绝（等本轮结束），完成后复用同一会话上下文再跑一轮，完成通知照常发送。
   */
  async promptSession(sessionId: string, text: string, images?: ImageAttachment[]): Promise<{ ok: boolean; error?: string }> {
    try {
      const id = String(sessionId || '').trim();
      const body = String(text || '').trim();
      const imgs: ImageAttachment[] = (Array.isArray(images) ? images : [])
        .filter((i: any) => i && typeof i.data === 'string' && i.data && typeof i.mimeType === 'string' && /^image\//.test(i.mimeType))
        .slice(0, 8)
        .map((i: ImageAttachment) => ({ mimeType: i.mimeType, data: i.data }));
      if (!id) return { ok: false, error: '缺少会话 ID' };
      if (!body && !imgs.length) return { ok: false, error: '追问内容为空' };
      // 非 Claude 路径（飞书远程开发续聊 / DSH）：把图片落到临时文件，在正文后附上路径
      const bodyWithImagePaths = (): string => {
        if (!imgs.length) return body;
        try {
          const dir = path.join(os.tmpdir(), 'qihang-ai-desktop', 'prompt-images');
          fs.mkdirSync(dir, { recursive: true });
          const paths = imgs.map((img, idx) => {
            const ext = img.mimeType === 'image/jpeg' ? 'jpg' : img.mimeType === 'image/webp' ? 'webp' : img.mimeType === 'image/gif' ? 'gif' : 'png';
            const file = path.join(dir, `img-${Date.now()}-${idx}.${ext}`);
            fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
            return file;
          });
          return [body, ...paths.map((p) => `[附带图片：${p}]`)].filter(Boolean).join('\n');
        } catch (e: any) {
          logger.warn('[Approver] 保存追问图片失败: %s', e?.message || e);
          return [body, '（用户附带了图片，但保存失败）'].filter(Boolean).join('\n');
        }
      };
      // 飞书远程开发会话：走续聊管线（置回合状态/刷新进度卡/审批卡发回来源私聊/完成发结果卡）
      const devRec = devStore.getDevSession(id);
      if (devRec) return this.continueDevSession(id, imgs.length ? bodyWithImagePaths() : body);
      if (!this.manager) return { ok: false, error: '智能体会话运行时未启动' };
      let s = this.manager.get(id);
      if (!s) {
        // 应用重启前的历史会话：先按原 Claude 会话 ID --resume 拉起，再继续追问
        const rv = await this.reviveStoredSession(id);
        if (!rv.ok) return { ok: false, error: rv.error || '该会话已不在当前运行中（应用重启前的历史会话只能回看，不能继续追问）' };
        s = this.manager.get(id);
      }
      if (!s) return { ok: false, error: '该会话已不在当前运行中（应用重启前的历史会话只能回看，不能继续追问）' };
      if (s.status === 'running' || s.status === 'starting') {
        return { ok: false, error: '当前任务还在执行，请等它结束后再追问' };
      }
      if (imgs.length && s.agent !== 'claude') {
        const withPaths = bodyWithImagePaths();
        logger.info('[Approver] 受管会话追问: session=%s %s字 + %s张图（转临时文件）', id, body.length, imgs.length);
        void this.manager.prompt(id, withPaths, '追问').catch((e: any) => {
          logger.error('[Approver] 追问执行失败: %s', e?.message || e);
        });
        return { ok: true };
      }
      logger.info('[Approver] 受管会话追问: session=%s %s字%s', id, body.length, imgs.length ? ` + ${imgs.length}张图` : '');
      void this.manager.prompt(id, body, '追问', imgs.length ? imgs : undefined).catch((e: any) => {
        logger.error('[Approver] 追问执行失败: %s', e?.message || e);
      });
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /** 派发任务运行状态与实时转录（运行窗口打开/切换会话时拉完整转录；历史会话回落到 SQLite） */
  taskStatus(sessionId: string): { ok: boolean; session?: any; transcript?: TranscriptEntry[]; error?: string } {
    const id = String(sessionId || '').trim();
    if (!id) return { ok: false, error: '缺少会话 ID' };
    const s = this.manager?.get(id);
    if (s) return { ok: true, session: { ...s, resumable: true }, transcript: this.manager?.transcript(id) || [] };
    const stored = runStore.getStoredSession(id);
    if (stored) {
      const dev = devStore.getDevSession(id);
      const resumable = !!(dev && dev.claudeSessionId);
      return { ok: true, session: { ...stored, resumable }, transcript: runStore.getStoredTranscript(id) };
    }
    return { ok: false, error: '会话不存在或尚未启动' };
  }

  /** 中止派发的智能体任务 */
  async abortTask(sessionId: string): Promise<{ ok: boolean; error?: string }> {
    try {
      if (!this.manager) return { ok: false, error: '智能体会话运行时未启动' };
      await this.manager.abort(String(sessionId || '').trim());
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /** 当前挂起的审批（桌面面板列表；飞书不可用时的兜底决策口径） */
  listPending(): any[] {
    return this.center ? this.center.listPending() : [];
  }

  /** 最近已决审批（新→旧，默认 20 条；审计追溯用） */
  history(limit = 20): any[] {
    if (!this.center) return [];
    return this.center.list({ status: 'decided' }).slice(0, limit);
  }

  /** 桌面端决策入口：by 固定 desktop:local，与飞书的 feishu:<openId> 在审计里可区分 */
  decide(id: string, decision: string, by = 'desktop:local'): { ok: boolean; error?: string } {
    if (!this.center) return { ok: false, error: '审批通道未启动' };
    const d = decision as Decision;
    if (!DECISIONS.includes(d)) return { ok: false, error: `无效的决策值：${decision}` };
    const result = this.center.resolve(String(id || ''), d, by);
    if (result === 'not_pending') return { ok: false, error: '该审批已处理或已过期' };
    return { ok: true };
  }

  isEnabled(): boolean {
    return String(appConfig.getConfig('approverEnabled') || '') === '1';
  }

  /**
   * 外部智能体独立开关的配置键。各智能体分开开关（默认都开启）：
   * - claude   → Claude Code hooks（~/.claude/settings.json）
   * - dsh      → DSH 外部会话审批/追问/上报端点（插件由 DSH 自带，无部署文件）
   * - pi       → pi 终端扩展（~/.pi/agent/extensions/pi-approver-gate.ts）
   * - opencode → OpenCode 插件（~/.config/opencode/plugins/qihang-gate.ts）
   */
  private static readonly EXTERNAL_AGENT_KEYS = {
    claude: 'externalHooksClaudeEnabled',
    dsh: 'externalHooksDshEnabled',
    pi: 'externalHooksPiEnabled',
    opencode: 'externalHooksOpenCodeEnabled',
  } as const;

  /**
   * 单个外部智能体是否接入；默认开启。
   * 兼容旧的总开关 externalSessionHooksEnabled：没写过该智能体自己的键时沿用它（再缺省按开启）。
   */
  externalAgentEnabled(agent: 'claude' | 'dsh' | 'pi' | 'opencode'): boolean {
    const key = ApproverService.EXTERNAL_AGENT_KEYS[agent];
    if (appConfig.hasConfigKey(key)) return String(appConfig.getConfig(key) || '') !== '0';
    if (appConfig.hasConfigKey('externalSessionHooksEnabled')) {
      return String(appConfig.getConfig('externalSessionHooksEnabled') || '') !== '0';
    }
    return true;
  }

  /** 各外部智能体接入开关快照 */
  externalAgentsEnabled(): { claude: boolean; dsh: boolean; pi: boolean; opencode: boolean } {
    return {
      claude: this.externalAgentEnabled('claude'),
      dsh: this.externalAgentEnabled('dsh'),
      pi: this.externalAgentEnabled('pi'),
      opencode: this.externalAgentEnabled('opencode'),
    };
  }

  /** 是否开启了至少一个外部智能体接入（兼容旧总开关语义） */
  externalHooksEnabled(): boolean {
    const a = this.externalAgentsEnabled();
    return a.claude || a.dsh || a.pi || a.opencode;
  }

  /**
   * 按各智能体的独立开关同步已部署的 hooks/插件：
   * 关闭 → 立即移除（不依赖审批通道是否启动）；开启且审批通道运行中 → 立即部署。
   * 应用启动与保存配置时都会调用，保证开关与实际磁盘状态一致。
   */
  applyExternalHooksSetting(): void {
    const port = Number(appConfig.getConfig('approverPort')) || 8790;
    if (this.externalAgentEnabled('claude')) {
      if (this.runningFlag) this.lastClaudeHookDeploy = deployClaudeHooks(port, quickWindowSec());
    } else {
      this.lastClaudeHookDeploy = removeClaudeHooks();
    }
    if (this.externalAgentEnabled('pi')) {
      if (this.runningFlag) this.lastPiGateDeploy = deployPiGate(port);
    } else {
      this.lastPiGateDeploy = removePiGate();
    }
    if (this.externalAgentEnabled('opencode')) {
      if (this.runningFlag) this.lastOpenCodeGateDeploy = deployOpenCodeGate(port);
    } else {
      this.lastOpenCodeGateDeploy = removeOpenCodeGate();
    }
  }

  status(): any {
    const port = Number(appConfig.getConfig('approverPort')) || 8790;
    const agents = this.externalAgentsEnabled();
    return {
      enabled: this.isEnabled(),
      externalHooksEnabled: this.externalHooksEnabled(),
      externalAgents: agents,
      running: this.runningFlag,
      port,
      pending: this.center ? this.center.pendingCount() : 0,
      sessions: this.manager ? this.manager.list().length : 0,
      lastError: this.lastError,
      piGate: {
        targetDir: piGateTargetDir(),
        file: PI_GATE_FILENAME,
        // 未启动时 lastPiGateDeploy 为 null：UI 据此提示"未检测"
        installed: !!this.lastPiGateDeploy && this.lastPiGateDeploy.ok,
        action: this.lastPiGateDeploy?.action || 'none',
        target: this.lastPiGateDeploy?.target || path.join(piGateTargetDir(), PI_GATE_FILENAME),
        error: this.lastPiGateDeploy?.error,
      },
      opencodeGate: {
        targetDir: openCodeGateTargetDir(),
        file: OPENCODE_GATE_FILENAME,
        installed: !!this.lastOpenCodeGateDeploy && this.lastOpenCodeGateDeploy.ok,
        action: this.lastOpenCodeGateDeploy?.action || 'none',
        target: this.lastOpenCodeGateDeploy?.target || path.join(openCodeGateTargetDir(), OPENCODE_GATE_FILENAME),
        error: this.lastOpenCodeGateDeploy?.error,
      },
      claudeGate: {
        // 未启动时 lastClaudeHookDeploy 为 null：UI 据此提示"未检测"
        installed: !!this.lastClaudeHookDeploy && this.lastClaudeHookDeploy.ok,
        action: this.lastClaudeHookDeploy?.action || 'none',
        target: this.lastClaudeHookDeploy?.target || claudeSettingsPath(),
        error: this.lastClaudeHookDeploy?.error,
      },
    };
  }

  /** 手动重新部署：按各智能体独立开关执行——开启的部署，关闭的移除 */
  deployGate(): PiGateDeployResult & { opencode: OpenCodeGateDeployResult; claude: ClaudeHookDeployResult } {
    const port = Number(appConfig.getConfig('approverPort')) || 8790;
    this.lastPiGateDeploy = this.externalAgentEnabled('pi') ? deployPiGate(port) : removePiGate();
    this.lastOpenCodeGateDeploy = this.externalAgentEnabled('opencode') ? deployOpenCodeGate(port) : removeOpenCodeGate();
    this.lastClaudeHookDeploy = this.externalAgentEnabled('claude') ? deployClaudeHooks(port, quickWindowSec()) : removeClaudeHooks();
    return { ...this.lastPiGateDeploy, opencode: this.lastOpenCodeGateDeploy, claude: this.lastClaudeHookDeploy };
  }

  async start(): Promise<void> {
    if (this.runningFlag) return;
    // 上次进程退出时还在跑的远程开发会话：内存里已不可能有结果，DB 状态收口为失败
    try { devStore.recoverInterruptedDevSessions(); } catch { /* ignore */ }
    const dir = approvalDataDir();
    const bus = new Bus();
    const history = new History(path.join(dir, 'history.jsonl'));
    this.bus = bus;

    // 审批事件 + 托管会话事件全部转发给渲染层订阅者（桌面审批面板只认审批类，运行窗口认全部）
    bus.subscribe((e) => {
      for (const fn of this.eventSubs) {
        try { fn(e); } catch { /* 订阅者异常不影响总线 */ }
      }
    });

    const chatId = appConfig.getConfig('feishuChatId') || '';
    // 桌面端切到后台（失焦 / 隐藏到托盘 / 最小化）时，把前台期间暂缓的飞书卡片补发出去
    onDesktopBackground(() => this.flushDeferredFeishu());
    const deliverApprovalCard = async (req: ApprovalRequest): Promise<string | undefined> => {
      if (!feishu.isRunning()) return undefined;
      // 远程开发会话：审批卡发到发起任务的飞书聊天（来源 chatId），找不到再回落配置的默认聊天
      const target = req.chatId || chatId;
      if (!target) return undefined;
      const mid = await feishu.sendCardToChat(target, buildApprovalCard(req));
      if (mid) return mid;
      if (req.chatId && chatId && req.chatId !== chatId) {
        return feishu.sendCardToChat(chatId, buildApprovalCard(req));
      }
      return undefined;
    };
    const center: ApprovalCenter = new ApprovalCenter({
      bus,
      history,
      sendCard: async (req) => {
        if (!feishu.isRunning()) return undefined;
        // 用户正看着桌面端：应用内全局通知已够，不重复推飞书；等窗口切后台时若仍挂起再补发
        if (isDesktopForeground()) {
          this.deferFeishu(() => {
            if (req.status !== 'pending') return;
            void deliverApprovalCard(req)
              .then((mid) => {
                if (!mid) return;
                req.feishuMessageId = mid;
                // 补发期间若已被决策，顺手把卡片更新成已处理态
                if (req.status !== 'pending') void feishu.patchCard(mid, buildDecidedCard(req)).catch(() => {});
              })
              .catch((e: any) => logger.error('[Approver] 发卡失败: %s', e?.message || e));
          });
          return undefined;
        }
        return deliverApprovalCard(req);
      },
      patchCard: async (req) => {
        if (!req.feishuMessageId) return;
        await feishu.patchCard(req.feishuMessageId, buildDecidedCard(req));
      },
    });
    this.center = center;

    let manager!: SessionManager;
    /** managed 会话直接接着聊；外部会话按原生 id resume */
    const followupRefOf = (r: TaskReport): TaskFollowupRef => {
      const managed = r.sessionId ? manager.get(r.sessionId) : undefined;
      return managed
        ? { agent: managed.agent, cwd: managed.cwd, sessionId: managed.id, resume: false }
        : { agent: r.agent, cwd: r.cwd, sessionId: r.sessionId, resume: true };
    };
    /** 落一行日志再发：飞书未启用/发送失败时日志是唯一线索 */
    const notifyTask = (report: TaskReport | null): void => {
      if (!report) return;
      // 卡片正文带 AI 回复全文：卡片 JSON 总限 30KB，中文按 3 字节算，8000 字兜底；纯文本降级只留摘要
      const body = buildTaskBody(report, 8000);
      const text = buildTaskNotify(report);
      logger.info('[Approver] %s 回合收口（%s）：%s | 会话 %s',
        report.agent, report.ok ? '完成' : '失败', report.cwd, report.sessionId || '(无)');
      // 桌面面板推送：回合收口也扇出给渲染层（雷达页通知用），与审批事件共用 approver:event 通道
      for (const fn of this.eventSubs) {
        try { fn({ type: 'task-done', report }); } catch { /* 订阅者异常不影响总线 */ }
      }
      // 桌面系统通知：回合完成/失败本机也同步提醒（飞书之外的兜底，人在电脑前也能第一时间知道）
      const dir = (report.cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || report.cwd || '?';
      const brief = String(report.ok ? report.task : report.error || report.task || '')
        .replace(/\s+/g, ' ').trim().slice(0, 120);
      // 受管会话（项目页派发）点击通知直达智能体运行窗口；外部终端会话没有可打开的运行窗口，不挂点击
      const managedSid = report.sessionId && manager?.get(report.sessionId) ? report.sessionId : '';
      // 桌面端在前台：应用内全局通知已展示完成提醒，不再弹系统通知
      if (!isDesktopForeground()) {
        notify(
          `${report.ok ? '✅ 任务完成' : '❌ 任务失败'} · ${dir}`,
          brief || `${report.label || report.agent} 回合${report.ok ? '完成' : '失败'}`,
          managedSid
            ? () => {
                for (const fn of this.eventSubs) {
                  try { fn({ type: 'open-session', sessionId: managedSid }); } catch { /* 订阅者异常不影响 */ }
                }
              }
            : undefined,
        );
      }
      if (!feishu.isRunning() || !chatId) {
        logger.warn('[Approver] 飞书未启用或未配 feishuChatId，通知未发送');
        return;
      }
      const sendTaskCard = (): void => {
        void feishu.sendCardToChat(chatId, buildTaskCard(body, report, followupRefOf(report)))
          .catch(async (e: any) => {
            logger.error('[Approver] 任务卡片发送失败，降级纯文本: %s', e?.message || e);
            await feishu.sendTextToChat(chatId, text);
          });
      };
      // 桌面端在前台先不推飞书卡片，窗口切到后台再补发
      if (isDesktopForeground()) this.deferFeishu(sendTaskCard);
      else sendTaskCard();
    };
    /**
     * Claude Code 回合收口处理（Stop 事件）：
     * 1) 按 task-done 上报（完成/失败都出卡，失败带 error 正文），不等飞书；
     * 2) 挂起快速通道等「继续」追问：decision:block + reason → 终端把 reason 当新指令在**原会话**续跑。
     *
     * 这是把追问注回 Claude Code 终端的唯一通道：CLI 只在 Stop 时会等 hook 返回。
     * 回合因 API 错误结束时 Claude Code 只发 StopFailure、不发 Stop（且不等 hook），
     * 那种情况注入不了，用户回终端自己输入即可——所以这里不做任何后台接管。
     * @param tag 日志标签（排查时区分来源）
     */
    const claudeTurnEnded = async (body: any, tag: string): Promise<any> => {
      try {
        notifyTask(await normalizeTaskDone(body));
      } catch (e: any) {
        logger.error('[Approver] 外部回合上报处理失败: %s', e?.message || e);
      }
      const sessionId = String(body?.session_id || '');
      const windowSec = quickWindowSec();
      if (!sessionId || windowSec <= 0) return {};
      logger.info('[Approver] %s 快速通道挂起: session=%s window=%ss', tag, sessionId.slice(0, 24), windowSec);
      this.quickPollers.add(sessionId);
      try {
        const text = await takeFollowup(sessionId, windowSec * 1000);
        // decision:block + reason → Claude Code 拿 reason 当指令在终端继续跑；
        // 跑完再次 Stop 会重新进来，多轮追问天然成环，每轮都要人拍板不会失控
        return text ? { decision: 'block', reason: text } : {};
      } finally {
        this.quickPollers.delete(sessionId);
      }
    };
    // autoAllowed 目前只有 dsh 会用（claude 的会话级放行走 SDK suggestions）
    /**
     * Claude Code StopFailure（回合异常终止：429/模型不可用/网络错误等）：
     * 只上报失败通知，立即返回。**不挂起、不接管、不返回 block**。
     *
     * 原因（实测 + 日志实证）：StopFailure 在 CLI / app 里都**不等待 hook 返回、不读取 stdout**，
     * decision:block 对它完全无效；若照 Stop 那样挂起等「继续」，追问暂存后 CLI 根本不会来取，
     * 反而会**阻塞同一会话后续的正常 Stop**（失败回合的挂起没超时，堵住下一次完成事件的收口）。
     * 所以这里只发卡，用户回终端自己输入即可。
     */
    const claudeStopFailureNotifyOnly = async (body: any): Promise<any> => {
      try {
        notifyTask(await normalizeTaskDone(body));
      } catch (e: any) {
        logger.error('[Approver] StopFailure 失败通知上报处理失败: %s', e?.message || e);
      }
      return {};
    };
    const deps: AgentDeps = {
      requestApproval: async (input) => {
        // 只出计划对话：不弹审批卡，非只读工具请求直接拒绝（计划阶段不允许改代码 / 执行命令）
        if (this.planOnlySessions.has(input.sessionId)) return 'deny';
        const devRec = devStore.getDevSession(input.sessionId);
        const isDev = !!devRec || this.devTurnStart.has(input.sessionId);
        if (isDev) this.setDevPhase(input.sessionId, 'waiting_approval');
        // 远程开发会话的审批卡发到来源飞书聊天（私聊窗口），而不是配置里的默认群；
        // 手机端虚拟渠道（mobile*）不是真实聊天，直接回落配置的默认飞书聊天，避免对无效 chatId 发卡
        const devChatId = devRec?.chatId && !isMobileChannel(devRec.chatId) ? devRec.chatId : undefined;
        try {
          return await center.request({ ...input, chatId: devChatId });
        } finally {
          if (isDev && this.devPhase.get(input.sessionId) === 'waiting_approval') this.setDevPhase(input.sessionId, 'running');
        }
      },
      autoAllowed: (input) => center.recordAutoAllowed({ agent: 'dsh', ...input }),
      onTranscript: (sessionId, entry) => manager.addTranscript(sessionId, entry),
      onSessionUpdate: (session) => manager.updateSession(session),
      cancelApprovals: (sessionId) => center.cancelBySession(sessionId),
      requestUserQuestion: (input) => this.requestDevUserQuestion(input),
      approvePlan: (input) => this.requestDevPlanApproval(input),
    };

    const claudeAdapter = new ClaudeAdapter(deps, {
      claudePath: appConfig.getConfig('claudePath') || undefined,
    });
    const dshAdapter = new DshAdapter(deps, {
      dshPath: appConfig.getConfig('dshPath') || DEFAULT_DSH_PATH,
      dshArgs: ['--profile', 'acp'],
    });
    manager = new SessionManager(bus, { claude: claudeAdapter, dsh: dshAdapter }, (session, task, ok, durationMs, result) => {
      // 只出计划对话：不触发任务完成通知/飞书卡（会话保留，可继续追问修改计划）
      if (this.planOnlySessions.has(session.id)) return;
      // 飞书远程开发会话：结果卡发到来源会话（带改动概览/续聊/回滚），不走通用 task-done 卡片
      const devRec = session.agent === 'claude' ? devStore.getDevSession(session.id) : null;
      if (devRec) {
        void this.finishDevTurn(devRec, session, task, ok, durationMs, result);
        return;
      }
      notifyTask({
        agent: session.agent,
        sessionId: session.id,
        label: session.title,
        cwd: session.cwd,
        task,
        ok,
        durationMs,
        error: session.lastError,
        result,
      });
    });
    this.manager = manager;

    // 持久化：会话状态与转录快照落 SQLite（重启后运行窗口/项目页仍可回看历史派发记录）
    const dirtyTranscripts = new Set<string>();
    let transcriptFlushTimer: NodeJS.Timeout | null = null;
    const flushTranscript = (sessionId: string): void => {
      try { runStore.saveTranscript(sessionId, manager.transcript(sessionId)); } catch { /* runStore 内部已记日志 */ }
    };
    const markTranscriptDirty = (sessionId: string): void => {
      dirtyTranscripts.add(sessionId);
      if (transcriptFlushTimer) return;
      transcriptFlushTimer = setTimeout(() => {
        transcriptFlushTimer = null;
        const ids = [...dirtyTranscripts];
        dirtyTranscripts.clear();
        ids.forEach(flushTranscript);
      }, 1500);
      transcriptFlushTimer.unref?.();
    };
    bus.subscribe((e) => {
      if (e.type === 'session.started' || e.type === 'session.updated') {
        runStore.upsertSession(e.session);
        const terminal = e.session.status === 'idle' || e.session.status === 'failed' || e.session.status === 'aborted';
        if (terminal) {
          dirtyTranscripts.delete(e.session.id);
          flushTranscript(e.session.id);
        }
        // 远程开发会话：同步 claude_session_id（重启后 --resume 用）与状态到 dev 表
        if (e.session.agent === 'claude' && devStore.getDevSession(e.session.id)) {
          devStore.updateDevSession(e.session.id, {
            claudeSessionId: e.session.externalId || '',
            status: e.session.status,
          });
        }
      } else if (e.type === 'output.delta') {
        markTranscriptDirty(e.sessionId);
        if (this.devTurnStart.has(e.sessionId)) this.scheduleDevProgress(e.sessionId);
      }
    });

    const port = Number(appConfig.getConfig('approverPort')) || 8790;
    // 按各智能体独立开关部署/清理 hooks 与插件（开启→部署，关闭→移除之前自动装进用户配置里的条目）
    this.lastPiGateDeploy = this.externalAgentEnabled('pi') ? deployPiGate(port) : removePiGate();
    this.lastOpenCodeGateDeploy = this.externalAgentEnabled('opencode') ? deployOpenCodeGate(port) : removeOpenCodeGate();
    this.lastClaudeHookDeploy = this.externalAgentEnabled('claude') ? deployClaudeHooks(port, quickWindowSec()) : removeClaudeHooks();
    this.server = await startApproverServer({
      port,
      health: () => ({
        ok: true,
        app: 'qihang-ai-desktop',
        port,
        feishu: { running: feishu.isRunning(), chatId: chatId || null },
        sessions: manager.list().length,
        pendingApprovals: center.pendingCount(),
      }),
      listSessions: () => manager.list(),
      createSession: async (body) => {
        const agent = body?.agent === 'dsh' ? 'dsh' : 'claude';
        if (!body?.cwd || typeof body.cwd !== 'string') throw new Error('缺少 cwd');
        return manager.createSession(
          agent,
          body.cwd,
          body.title ? String(body.title) : undefined,
          body.resume ? String(body.resume) : undefined,
        );
      },
      prompt: (id, text) => manager.prompt(id, text),
      abortSession: (id) => manager.abort(id),
      transcript: (id) => manager.transcript(id),
      approvals: () => center.list(),
      decide: (id, decision, by) => center.resolve(id, decision as Decision, by),
      listChats: () => feishu.listChats(),
      listLocalSessions: () => scanLocalSessions(),
      localTranscript: (id) => readLocalTranscript(id),
      hookPermissionRequest: async (body) => {
        if (!this.externalAgentEnabled('claude')) return {};
        // 非法/不完整输入：返回空对象（2xx 无决策），Claude Code 回落正常权限提示
        const toolName = body?.tool_name;
        if (!body || typeof toolName !== 'string' || !toolName) return {};
        const extSessionId = `ext-${String(body.session_id || 'unknown').slice(0, 40)}`;
        const cwd = String(body.cwd || '');
        // AskUserQuestion 不是权限审批：它是向用户提问的选择题，走统一提问交互
        // （桌面/手机/飞书渲染选项，用户选完把 answers 回注 updatedInput）；超时或无有效问题返回空决策回落原生提问
        if (toolName === 'AskUserQuestion') {
          const questions = Array.isArray(body.tool_input?.questions) ? body.tool_input.questions : [];
          const hasValid = questions.some((q: any) => q?.question && Array.isArray(q?.options) && q.options.length);
          if (!hasValid) return {};
          let timedOut = false;
          const answers = await Promise.race([
            this.requestDevUserQuestion({ sessionId: extSessionId, cwd, questions }),
            new Promise<null>((r) => setTimeout(() => { timedOut = true; r(null); }, HOOK_WAIT_MS).unref?.()),
          ]);
          if (timedOut) {
            // 超时：撤回挂起的提问卡，回落 Claude Code 原生提问
            this.cancelDevInteractions(extSessionId);
            return {};
          }
          if (!answers) {
            return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: '用户取消了提问，请按你的最佳判断继续，或稍后再问', interrupt: false } } };
          }
          return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { ...(body.tool_input ?? {}), answers } } } };
        }
        // ExitPlanMode 不是权限审批：计划确认走统一计划交互（桌面/手机/飞书渲染计划卡，用户批准后再执行）
        if (toolName === 'ExitPlanMode') {
          const plan = typeof body.tool_input?.plan === 'string' ? body.tool_input.plan.trim() : '';
          if (!plan) return {};
          let timedOut = false;
          const decision = await Promise.race([
            this.requestDevPlanApproval({ sessionId: extSessionId, cwd, plan, toolUseID: String(body.tool_use_id || '') }),
            new Promise<null>((r) => setTimeout(() => { timedOut = true; r(null); }, HOOK_WAIT_MS).unref?.()),
          ]);
          if (timedOut) {
            // 超时：撤回挂起的计划卡，回落 Claude Code 原生计划确认
            this.cancelDevInteractions(extSessionId);
            return {};
          }
          if (!decision) return {};
          if (decision === 'deny' || decision === 'stop') {
            return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: '用户未批准该计划，请继续完善计划或询问用户具体想调整的地方', interrupt: false } } };
          }
          return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: body.tool_input ?? {} } } };
        }
        const decisionPromise = center.request({
          agent: 'claude',
          sessionId: extSessionId,
          cwd,
          tool: toolName,
          inputSummary: (() => { try { return (JSON.stringify(body.tool_input ?? {}) ?? '').slice(0, 200); } catch { return String(body.tool_input).slice(0, 200); } })(),
          detail: hookDetail(toolName, body.tool_input),
        });
        const decision = await Promise.race([
          decisionPromise,
          new Promise<null>((r) => setTimeout(() => r(null), HOOK_WAIT_MS).unref?.()),
        ]);
        if (decision === null) return {};
        if (decision === 'deny') {
          return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: '已在 MengTide 梦涛（飞书）拒绝', interrupt: false } } };
        }
        const out: any = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: body.tool_input ?? {} } } };
        if (decision === 'allow_session' && Array.isArray(body.permission_suggestions) && body.permission_suggestions.length) {
          out.hookSpecificOutput.decision.updatedPermissions = body.permission_suggestions;
        }
        return out;
      },
      dshApprovalRequest: async (body) => {
        if (!this.externalAgentEnabled('dsh')) return {};
        // 非法/不完整输入：返回空对象（2xx 无决策），DSH 插件回落原生 terminal 审批
        const toolName = body?.toolName;
        if (!body || typeof toolName !== 'string' || !toolName) return {};
        const detail = [
          String(body.reason || ''),
          body.displayReason?.zh || '',
          body.displayReason?.en || '',
        ].filter(Boolean).join('\n').slice(0, 2000);
        const decision: Decision = await center.request({
          agent: 'dsh',
          sessionId: `dsh-ext-${String(body.sessionId || 'unknown').slice(0, 40)}`,
          cwd: String(body.cwd || ''),
          tool: toolName,
          inputSummary: String(body.reason || '').slice(0, 200) || toolName,
          detail,
        });
        return { decision };
      },
      opencodePolicy: () => {
        if (!this.externalAgentEnabled('opencode')) return { escalate: [] };
        // 额外加严的动作名（逗号分隔，如 shell,edit）。
        // 默认空 = 不加严：只有 opencode 自己判为 ask 的动作才进飞书审批。
        return {
          escalate: String(appConfig.getConfig('opencodeEscalateActions') || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        };
      },
      opencodeApprovalRequest: async (body) => {
        if (!this.externalAgentEnabled('opencode')) return {};
        // 只处理 opencode 真的发起权限请求（permission.asked）的镜像。
        // 非法/不完整输入：返回空对象（无决策），opencode 终端照常弹原生提示。
        const tool = String(body?.tool || '');
        if (!body || !tool) return {};
        const sessionId = String(body?.sessionId || '');
        const requestId = String(body?.requestId || '');
        const resources: string[] = Array.isArray(body?.resources)
          ? body.resources.map((r: any) => String(r))
          : [];
        const save: string[] = Array.isArray(body?.save) ? body.save.map((r: any) => String(r)) : [];
        const key = `${sessionId}::${requestId}`;
        const detail = [
          `动作：${tool}`,
          `资源：${resources.join(', ') || '-'}`,
          save.length ? `「允许并记住」将保存：${save.join(', ')}` : '',
          body?.summary ? `摘要：${String(body.summary)}` : '',
        ].filter(Boolean).join('\n').slice(0, 2000);
        let approvalId = '';
        // 注意：不 await —— 审批卡先发出去，决策由 /api/hooks/opencode-decision 端点等。
        // 这里如果一直挂住不返回，插件侧长连接会被 Node 的响应体超时（5 分钟）掐断，
        // 人在飞书上想几分钟再点「允许」就送不回终端了。
        const promise = center.request({
          agent: 'opencode',
          sessionId: `oc-ext-${sessionId.slice(0, 40) || 'unknown'}`,
          cwd: String(body?.cwd || ''),
          tool,
          inputSummary: String(body?.summary || tool).slice(0, 200),
          detail,
        }, (id) => {
          approvalId = id;
        });
        if (requestId && approvalId) {
          // 清扫过期镜像登记（插件放弃等待后不会再轮询，这里兜底防泄漏）
          const stale = Date.now() - 65 * 60_000;
          for (const [k, v] of this.opencodeMirrors) {
            if (v.createdAt < stale) this.opencodeMirrors.delete(k);
          }
          this.opencodeMirrors.set(key, { approvalId, promise, createdAt: Date.now() });
        }
        return { approvalId };
      },
      opencodeDecisionPoll: async (body) => {
        if (!this.externalAgentEnabled('opencode')) return {};
        // 插件轮询取决策：最多等 waitMs（超过就返回空，插件下一轮再来）
        const sessionId = String(body?.sessionId || '');
        const requestId = String(body?.requestId || '');
        const key = `${sessionId}::${requestId}`;
        const entry = this.opencodeMirrors.get(key);
        if (!entry) return {};
        const waitMs = Math.min(Math.max(Number(body?.waitMs) || 25_000, 1000), 60_000);
        const decision = await waitForDecision(entry.promise, waitMs);
        if (!decision) return {}; // 还没人拍板：插件继续轮询
        this.opencodeMirrors.delete(key);
        // 终端先答了 → 这张卡已被作废，不能当成「拒绝」回灌给 opencode
        if (this.opencodeCancelled.has(key)) {
          this.opencodeCancelled.delete(key);
          return { cancelled: true };
        }
        return { decision };
      },
      opencodeApprovalCancel: async (body) => {
        if (!this.externalAgentEnabled('opencode')) return { ok: true };
        // opencode 终端自己答复了 → 把飞书那张镜像卡撤掉（避免重复决策）
        const sessionId = String(body?.sessionId || '');
        const requestId = String(body?.requestId || '');
        const key = `${sessionId}::${requestId}`;
        const entry = this.opencodeMirrors.get(key);
        if (!entry) return { ok: true };
        this.opencodeMirrors.delete(key);
        this.opencodeCancelled.add(key);
        this.center?.cancelExternal(entry.approvalId, 'terminal-answered');
        logger.info('[Approver] opencode 终端已答复，飞书镜像卡作废：session=%s request=%s',
          sessionId.slice(0, 24), requestId.slice(0, 12));
        return { ok: true };
      },
      taskDone: async (body) => {
        // 按上报来源归属到对应智能体，再按它的独立开关决定是否受理
        const src = String(body?.source || '').toLowerCase();
        const hookEvent = String(body?.hook_event_name || '');
        const srcAgent: 'claude' | 'dsh' | 'pi' | 'opencode' | '' =
          src === 'dsh' ? 'dsh'
            : src === 'pi' ? 'pi'
              : src === 'opencode' ? 'opencode'
                : (hookEvent === 'Stop' || hookEvent === 'StopFailure') ? 'claude' : '';
        if (srcAgent && !this.externalAgentEnabled(srcAgent)) return;
        try {
          notifyTask(await normalizeTaskDone(body));
        } catch (e: any) {
          logger.error('[Approver] 外部回合上报处理失败: %s', e?.message || e);
        }
      },
      claudeStop: async (body) => {
        if (!this.externalAgentEnabled('claude')) return {};
        return claudeTurnEnded(body, 'claude-stop');
      },
      claudeStopFailure: async (body) => {
        if (!this.externalAgentEnabled('claude')) return {};
        // 回合异常终止：只通知，立即返回。详见 claudeStopFailureNotifyOnly 的注释。
        return claudeStopFailureNotifyOnly(body);
      },
      dshFollowupPoll: async (sessionId, agent = 'dsh') => {
        if (!this.externalAgentEnabled(agent)) return {};
        const text = await takeFollowup(sessionId, 25_000);
        // 取走留痕：排查「追问提交了但终端没收到」时的关键证据（扩展侧是否还在轮询）
        if (text) logger.info('[Approver] 追问已取走: session=%s %s字', String(sessionId || '').slice(0, 24), text.length);
        return text ? { text } : {};
      },
      stashDshFollowup: (sessionId, text) => {
        if (this.externalAgentEnabled('dsh')) stashFollowup(sessionId, text);
      },
      subscribe: (fn) => bus.subscribe(fn),
    });
    this.runningFlag = true;
    this.lastError = '';
    logger.info('[Approver] 审批通道已启动（port=%s，feishuChatId=%s）', port, chatId || '(未配置)');
  }

  async stop(): Promise<void> {
    if (!this.runningFlag) return;
    this.runningFlag = false;
    // 清掉远程开发的挂起交互与进度定时器
    for (const timer of this.devProgressTimers.values()) { try { clearTimeout(timer); } catch { /* ignore */ } }
    this.devProgressTimers.clear();
    for (const st of this.devQuestions.values()) { try { st.resolve(null); } catch { /* ignore */ } }
    this.devQuestions.clear();
    for (const st of this.devPlans.values()) { try { st.resolve('deny'); } catch { /* ignore */ } }
    this.devPlans.clear();
    this.planOnlySessions.clear();
    this.devTurnStart.clear();
    this.devPhase.clear();
    this.releasePowerBlockerIfIdle();
    try { await this.manager?.disposeAll(); } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      const s = this.server;
      if (!s) return resolve();
      s.close(() => resolve());
      setTimeout(() => { try { s.closeAllConnections?.(); } catch { /* ignore */ } resolve(); }, 2000).unref?.();
    });
    this.server = null;
    this.manager = null;
    this.center = null;
    this.bus = null;
    logger.info('[Approver] 审批通道已停止');
  }

  // ================= 飞书远程开发会话（Claude Code） =================
  // 一条开发会话 = 一个常驻 claude 受管会话 + devStore 里的飞书来源信息。
  // 流程：/开发 → startDevSession（打 git 检查点、发进度卡、异步跑）→ 进度卡节流刷新 →
  // 权限请求走审批卡 / AskUserQuestion 走选项卡 / ExitPlanMode 走计划卡 →
  // 回合结束 finishDevTurn（结果卡：改动概览 + 接着聊/新任务/回滚）→ 续聊 / 新会话。

  private devActiveTtlMs(): number {
    const raw = String(appConfig.getConfig('devActiveWindowMin') || '').trim();
    const n = Number(raw);
    return (raw !== '' && Number.isFinite(n) && n > 0 ? n : 240) * 60_000;
  }

  /** 某飞书会话当前活跃的开发会话（续聊窗口内，默认 4 小时） */
  getActiveDevSession(chatId: string): DevSessionRecord | null {
    return devStore.getActiveDevSession(String(chatId || ''), this.devActiveTtlMs());
  }

  listDevSessions(limit = 20): DevSessionRecord[] {
    return devStore.listDevSessions(limit);
  }

  getDevSessionRecord(sessionId: string): DevSessionRecord | null {
    return devStore.getDevSession(String(sessionId || ''));
  }

  /** 当前回合开始时间（毫秒）；不在执行中返回 null（手机端显示已用时间用） */
  devTurnStartedAt(sessionId: string): number | null {
    return this.devTurnStart.get(String(sessionId || '')) || null;
  }

  /** 待用户回答的交互（AskUserQuestion 选项 / ExitPlanMode 计划审批）：手机端 H5 直接渲染 */
  listDevInteractions(sessionId?: string): {
    questions: Array<{ qid: string; sessionId: string; questions: DevQuestionItem[]; selected: Record<number, string[]> }>;
    plans: Array<{ pid: string; sessionId: string; plan: string }>;
  } {
    const sid = String(sessionId || '');
    const questions: Array<{ qid: string; sessionId: string; questions: DevQuestionItem[]; selected: Record<number, string[]> }> = [];
    for (const [qid, st] of this.devQuestions) {
      if (sid && st.sessionId !== sid) continue;
      questions.push({ qid, sessionId: st.sessionId, questions: st.questions, selected: st.selected });
    }
    const plans: Array<{ pid: string; sessionId: string; plan: string }> = [];
    for (const [pid, st] of this.devPlans) {
      if (sid && st.sessionId !== sid) continue;
      plans.push({ pid, sessionId: st.sessionId, plan: st.plan || '' });
    }
    return { questions, plans };
  }

  private emitEvent(e: any): void {
    for (const fn of this.eventSubs) {
      try { fn(e); } catch { /* 单个订阅者失败不影响其它订阅者 */ }
    }
  }

  clearDevActive(chatId: string): void {
    devStore.clearActiveDevSession(String(chatId || ''));
  }

  /** 把某开发会话设为该飞书会话的当前续聊目标（点「接着聊」/自动续聊时刷新窗口） */
  armDevActive(chatId: string, sessionId: string): DevSessionRecord | null {
    const rec = devStore.getDevSession(String(sessionId || ''));
    if (!rec) return null;
    devStore.setActiveDevSession(String(chatId || ''), rec.id);
    return rec;
  }

  devUsageText(): string {
    return DEV_USAGE_TEXT;
  }

  private setDevPhase(sessionId: string, phase: DevProgressView['phase']): void {
    this.devPhase.set(sessionId, phase);
    this.scheduleDevProgress(sessionId, 200);
  }

  private armPowerBlocker(): void {
    if (this.powerBlockId !== null) return;
    try { this.powerBlockId = powerSaveBlocker.start('prevent-app-suspension'); } catch { this.powerBlockId = null; }
  }

  private releasePowerBlockerIfIdle(): void {
    if (this.devTurnStart.size > 0 || this.powerBlockId === null) return;
    try { powerSaveBlocker.stop(this.powerBlockId); } catch { /* ignore */ }
    this.powerBlockId = null;
  }

  /** 进度卡节流刷新：同一会话至少间隔 2.5 秒；期间多次事件只保留一个定时器 */
  private scheduleDevProgress(sessionId: string, minDelayMs = 2500): void {
    if (!this.devTurnStart.has(sessionId)) return;
    if (this.devProgressTimers.has(sessionId)) return;
    const last = this.devProgressAt.get(sessionId) || 0;
    const wait = Math.max(minDelayMs, 2500 - (Date.now() - last), 50);
    const timer = setTimeout(() => {
      this.devProgressTimers.delete(sessionId);
      void this.patchDevProgress(sessionId);
    }, wait);
    timer.unref?.();
    this.devProgressTimers.set(sessionId, timer);
  }

  private async patchDevProgress(sessionId: string): Promise<void> {
    if (!this.manager || !this.devTurnStart.has(sessionId)) return;
    const rec = devStore.getDevSession(sessionId);
    const s = this.manager.get(sessionId);
    if (!rec || !s || !rec.progressCardId) return;
    this.devProgressAt.set(sessionId, Date.now());
    const phase = this.devPhase.get(sessionId) || (s.status === 'running' ? 'running' : 'stopping');
    const started = this.devTurnStart.get(sessionId) || Date.now();
    const view = progressViewOf(this.manager.transcript(sessionId), phase, sessionId, Date.now() - started);
    try {
      await feishu.patchCard(rec.progressCardId, buildDevProgressCard(rec, view));
    } catch (e: any) {
      logger.warn('[Approver] 刷新开发进度卡失败: %s', e?.message || e);
    }
    // 仍在跑：持续刷新已用时间
    if (this.devTurnStart.has(sessionId) && s.status === 'running' && !this.devProgressTimers.has(sessionId)) {
      this.scheduleDevProgress(sessionId, 2500);
    }
  }

  /** 新建一个远程开发会话并开始执行（feishu 入口调用） */
  async startDevSession(opts: {
    chatId: string;
    chatType?: string;
    projectId?: number | null;
    projectName?: string;
    cwd: string;
    title?: string;
    prompt: string;
    permissionMode?: string;
    model?: string;
  }): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
    try {
      const chatId = String(opts.chatId || '').trim();
      const cwd = String(opts.cwd || '').trim();
      const prompt = String(opts.prompt || '').trim();
      if (!chatId) return { ok: false, error: '缺少飞书会话 ID' };
      if (!cwd || !fs.existsSync(cwd)) return { ok: false, error: `项目目录不存在: ${cwd}` };
      if (!prompt) return { ok: false, error: '任务内容为空' };
      await this.ensureStarted();
      if (!this.manager) return { ok: false, error: '智能体会话运行时未就绪' };
      const permRaw = String(opts.permissionMode || appConfig.getConfig('claudeDevPermissionMode') || '').trim();
      const permissionMode = ['acceptEdits', 'default', 'plan', 'bypassPermissions'].includes(permRaw) ? permRaw : 'acceptEdits';
      const model = String(opts.model || appConfig.getConfig('claudeDevModel') || '').trim() || undefined;
      const title = String(opts.title || prompt.replace(/\s+/g, ' ').slice(0, 40) || '远程开发任务').slice(0, 80);
      const checkpoint = createCheckpoint(cwd);
      const session = await this.manager.createSession('claude', cwd, title, undefined, { permissionMode, model });
      const rec: DevSessionRecord = {
        id: session.id,
        chatId,
        chatType: opts.chatType || '',
        projectId: opts.projectId === undefined ? null : opts.projectId,
        projectName: opts.projectName || '',
        cwd,
        title,
        claudeSessionId: '',
        status: 'running',
        permissionMode,
        model: model || '',
        checkpoint,
        progressCardId: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      devStore.saveDevSession(rec);
      devStore.setActiveDevSession(chatId, rec.id);
      this.devTurnStart.set(rec.id, Date.now());
      this.devPhase.set(rec.id, 'running');
      this.armPowerBlocker();
      try {
        // 手机端 H5 会话没有飞书聊天：进度由手机端轮询/事件查看，不发飞书进度卡
        if (!isMobileChannel(chatId) && feishu.isRunning()) {
          const sendProgressCard = async (): Promise<void> => {
            const msgId = await feishu.sendCardToChat(chatId, buildDevProgressCard(rec, progressViewOf([], 'running', rec.id, 0)));
            if (msgId) {
              rec.progressCardId = msgId;
              devStore.updateDevSession(rec.id, { progressCardId: msgId });
            }
          };
          // 桌面端在前台：应用内能看到执行过程，先不发飞书进度卡；切到后台时若任务仍在跑再补发
          if (isDesktopForeground()) {
            this.deferFeishu(() => {
              if (!this.devTurnStart.has(rec.id)) return;
              const latest = devStore.getDevSession(rec.id);
              if (latest?.progressCardId) return;
              void sendProgressCard()
                .then(() => { if (this.devTurnStart.has(rec.id)) this.scheduleDevProgress(rec.id, 2500); })
                .catch((e: any) => logger.warn('[Approver] 发送开发进度卡失败: %s', e?.message || e));
            });
          } else {
            await sendProgressCard();
          }
        }
      } catch (e: any) {
        logger.warn('[Approver] 发送开发进度卡失败: %s', e?.message || e);
      }
      this.scheduleDevProgress(rec.id, 2500);
      logger.info('[Approver] 远程开发会话启动: session=%s project=%s cwd=%s mode=%s checkpoint=%s',
        rec.id, rec.projectName, cwd, permissionMode, checkpoint ? checkpoint.head.slice(0, 8) : 'none');
      // 异步执行不阻塞飞书回调
      void this.manager.prompt(rec.id, prompt).catch((e: any) => logger.error('[Approver] 开发任务执行失败: %s', e?.message || e));
      return { ok: true, sessionId: rec.id };
    } catch (e: any) {
      logger.error('[Approver] 启动开发会话失败: %s', e?.message || e);
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /** 续聊同一个 Claude 开发会话（内存里有进程直接写 stdin；应用重启后用 --resume 拉起） */
  async continueDevSession(sessionId: string, text: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const id = String(sessionId || '').trim();
      const body = String(text || '').trim();
      if (!id || !body) return { ok: false, error: '会话或内容为空' };
      await this.ensureStarted();
      if (!this.manager) return { ok: false, error: '智能体会话运行时未就绪' };
      const rec = devStore.getDevSession(id);
      if (!rec) return { ok: false, error: '开发会话不存在' };
      const chatId = rec.chatId || appConfig.getConfig('feishuChatId') || '';
      let s = this.manager.get(id);
      if (!s) {
        if (!rec.claudeSessionId) return { ok: false, error: '该会话没有可续接的 Claude 会话 ID（可能上次没跑起来）' };
        s = await this.manager.createSession('claude', rec.cwd, rec.title, rec.claudeSessionId, {
          id: rec.id,
          permissionMode: rec.permissionMode || 'acceptEdits',
          model: rec.model || undefined,
        });
        logger.info('[Approver] 开发会话从历史恢复: session=%s resume=%s', rec.id, rec.claudeSessionId.slice(0, 12));
      }
      if (s.status === 'running' || s.status === 'starting') return { ok: false, error: '该会话正在执行，等这轮完成后再发' };
      devStore.updateDevSession(id, { status: 'running' });
      if (chatId) devStore.setActiveDevSession(chatId, id);
      this.devTurnStart.set(id, Date.now());
      this.devPhase.set(id, 'running');
      this.armPowerBlocker();
      if (rec.progressCardId && !isMobileChannel(chatId)) {
        // 同一张进度卡从结果态切回进行中
        void feishu.patchCard(rec.progressCardId, buildDevProgressCard(rec, progressViewOf(this.manager.transcript(id), 'running', id, 0))).catch(() => {});
      }
      this.scheduleDevProgress(id, 2500);
      logger.info('[Approver] 远程开发续聊: session=%s %s字', id, body.length);
      void this.manager.prompt(id, body, '追问').catch((e: any) => logger.error('[Approver] 开发续聊失败: %s', e?.message || e));
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /** 回合结束：把进度卡原位更新为结果卡（总结 + 改动概览 + 接着聊/新任务/回滚） */
  private async finishDevTurn(rec: DevSessionRecord, session: AgentSession, task: string, ok: boolean, durationMs: number, result?: string): Promise<void> {
    // 收尾前抓一份最后进度，用于旧进度卡收尾态（保留任务执行过程）
    const lastView = this.manager ? progressViewOf(this.manager.transcript(session.id), 'stopping', session.id, durationMs) : undefined;
    const seq = (this.devResultSeq.get(session.id) || 0) + 1;
    this.devResultSeq.set(session.id, seq);
    this.devTurnStart.delete(session.id);
    this.devPhase.delete(session.id);
    const timer = this.devProgressTimers.get(session.id);
    if (timer) { clearTimeout(timer); this.devProgressTimers.delete(session.id); }
    this.cancelDevInteractions(session.id);
    const cur = devStore.getDevSession(session.id) || rec;
    const changes = changeSummary(cur.cwd, cur.checkpoint);
    devStore.updateDevSession(session.id, {
      status: ok ? 'idle' : 'failed',
      claudeSessionId: session.externalId || cur.claudeSessionId,
    });
    // 登记到 Claude Code 桌面端本地会话索引（重启桌面端后可在项目下看到并继续这段对话）
    syncDevSessionToClaudeDesktop({ ...cur, claudeSessionId: session.externalId || cur.claudeSessionId }, { turnDone: true });
    // 完成后刷新续聊窗口：仅当该聊天当前没有指向更新会话时才抢占活跃目标，
    // 避免旧任务晚收口把用户刚开的新任务顶掉
    if (cur.chatId) {
      const curActive = devStore.peekActiveDevSessionId(cur.chatId);
      if (!curActive || curActive === session.id) devStore.setActiveDevSession(cur.chatId, session.id);
    }
    const card = buildDevResultCard(cur, {
      ok,
      durationMs,
      result,
      error: session.lastError,
      changes,
      hasCheckpoint: !!cur.checkpoint && cur.checkpoint.isGit,
      followup: task.startsWith('追问'),
    });
    // 手机端 H5 会话没有飞书聊天：结果由手机端会话详情页展示
    const sendResultCard = async (): Promise<void> => {
      try {
        // 结果一律作为新消息发到聊天底部：进度卡后面往往堆了多张审批卡，
        // 原位 patch 进度卡用户翻不到，也不会产生新消息提醒。
        let sentNewId: string | undefined;
        if (cur.chatId) {
          sentNewId = await feishu.sendCardToChat(cur.chatId, card);
        }
        if (sentNewId) {
          if (cur.progressCardId && cur.progressCardId !== sentNewId) {
            await feishu.patchCard(cur.progressCardId, buildDevDoneNoticeCard(cur, { ok, durationMs, view: lastView }));
          }
          // 后续续聊时把这张结果卡切回进度态
          devStore.updateDevSession(session.id, { progressCardId: sentNewId });
        } else if (cur.progressCardId) {
          // 兜底：新卡发不出去（例如没配 chatId）时才退回原位更新进度卡
          await feishu.patchCard(cur.progressCardId, card);
        }
      } catch (e: any) {
        logger.warn('[Approver] 发送开发结果卡失败: %s', e?.message || e);
      }
    };
    if (!isMobileChannel(cur.chatId)) {
      if (isDesktopForeground()) {
        // 桌面端在前台：完成提醒由应用内全局通知承担，结果卡先暂存；切到后台时若这仍是该会话最新结果再补发
        this.deferFeishu(() => {
          if (this.devResultSeq.get(session.id) !== seq) return;
          if (this.devTurnStart.has(session.id)) return;
          void sendResultCard();
        });
      } else {
        await sendResultCard();
      }
    }
    const dirName = (cur.cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cur.cwd || '?';
    // 桌面端在前台：应用内全局通知已展示完成提醒，不再弹系统通知
    if (!isDesktopForeground()) {
      notify(`${ok ? '✅ 开发任务完成' : '❌ 开发任务失败'} · ${dirName}`, cur.title || 'Claude Code 开发任务');
    }
    for (const fn of this.eventSubs) {
      try { fn({ type: 'task-done', report: { agent: 'claude', sessionId: session.id, label: cur.title, cwd: cur.cwd, task, ok, durationMs, error: session.lastError, result, dev: true } }); } catch { /* ignore */ }
    }
    this.releasePowerBlockerIfIdle();
  }

  /** 中止开发会话（先让 CLI 自己 interrupt，超时才强杀） */
  async abortDevSession(sessionId: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const id = String(sessionId || '').trim();
      if (!this.manager) return { ok: false, error: '智能体会话运行时未启动' };
      if (devStore.getDevSession(id)) this.setDevPhase(id, 'stopping');
      this.cancelDevInteractions(id);
      await this.manager.abort(id);
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  /** 回滚到任务开始前的 git 检查点 */
  async rollbackDevSession(sessionId: string): Promise<{ ok: boolean; message: string }> {
    const rec = devStore.getDevSession(String(sessionId || ''));
    if (!rec) return { ok: false, message: '开发会话不存在' };
    const s = this.manager?.get(rec.id);
    if (s && (s.status === 'running' || s.status === 'starting')) return { ok: false, message: '任务还在执行，先点「⏹ 停止」再回滚' };
    return rollbackToCheckpoint(rec.cwd, rec.checkpoint);
  }

  // ---- AskUserQuestion / ExitPlanMode 远程桥接 ----

  private async requestDevUserQuestion(input: { sessionId: string; cwd: string; questions: any[] }): Promise<Record<string, string> | null> {
    // 只出计划的会话不向用户提问（直接按取消收口，Claude 自行判断继续）
    if (this.planOnlySessions.has(input.sessionId)) return null;
    const rec = devStore.getDevSession(input.sessionId);
    const chatId = rec?.chatId || appConfig.getConfig('feishuChatId') || '';
    const questions: DevQuestionItem[] = (input.questions || []).slice(0, 4).map((q: any) => ({
      question: String(q?.question || ''),
      header: String(q?.header || ''),
      multiSelect: !!q?.multiSelect,
      options: (Array.isArray(q?.options) ? q.options : []).slice(0, 4).map((o: any) => ({
        label: String(o?.label || ''),
        description: String(o?.description || ''),
      })),
    })).filter((q) => q.question && q.options.length);
    // 手机端 H5 / 桌面开发对话都能直接回答；不在桌面端前台时同步推一张选项卡到飞书，方便离开电脑后处理
    if (!questions.length) return null;
    const targetChat = feishuTargetChat(chatId);
    const useFeishu = feishu.isRunning() && !!targetChat;
    const qid = `dq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let resolveFn!: (answers: Record<string, string> | null) => void;
    const promise = new Promise<Record<string, string> | null>((resolve) => { resolveFn = resolve; });
    const state = {
      sessionId: input.sessionId,
      chatId,
      questions,
      selected: {} as Record<number, string[]>,
      cardId: '',
      resolve: resolveFn,
    };
    this.devQuestions.set(qid, state);
    this.setDevPhase(input.sessionId, 'waiting_answer');
    this.emitEvent({ type: 'dev.question', qid, sessionId: input.sessionId, questions });
    if (useFeishu) {
      const sendQuestionCard = (): void => {
        if (!this.devQuestions.has(qid) || state.cardId) return;
        void feishu.sendCardToChat(targetChat, buildDevQuestionCard(qid, questions, {}))
          .then((mid) => {
            if (!mid) return;
            if (this.devQuestions.has(qid)) state.cardId = mid;
            else void feishu.patchCard(mid, buildDevQuestionCard(qid, questions, state.selected, true)).catch(() => {});
          })
          .catch((e: any) => logger.warn('[Approver] 发送提问卡失败: %s', e?.message || e));
      };
      // 桌面端在前台：应用内已有全局通知，先不推飞书；窗口切到后台且问题仍挂起时再补发
      if (isDesktopForeground()) {
        this.deferFeishu(sendQuestionCard);
      } else {
        try {
          state.cardId = (await feishu.sendCardToChat(targetChat, buildDevQuestionCard(qid, questions, {}))) || '';
        } catch (e: any) {
          logger.warn('[Approver] 发送提问卡失败: %s', e?.message || e);
        }
      }
    }
    return promise;
  }

  private async requestDevPlanApproval(input: { sessionId: string; cwd: string; plan: string; toolUseID: string }): Promise<Decision | 'stop'> {
    // 只出计划对话（Claude Code 出计划）：回调保存计划并让 adapter 拒绝本轮继续执行，不弹审批卡
    const planOnly = this.planOnlySessions.get(input.sessionId);
    if (planOnly) {
      const plan = String(input.plan || '').trim();
      if (plan) {
        try { planOnly.onPlan?.(plan); } catch (e: any) { logger.warn('[Approver] 保存出计划结果失败: %s', e?.message || e); }
      }
      return 'stop';
    }
    const rec = devStore.getDevSession(input.sessionId);
    const chatId = rec?.chatId || appConfig.getConfig('feishuChatId') || '';
    // 手机端 H5 / 桌面开发对话都能直接批准或拒绝；不在桌面端前台时同步推一张计划卡（mobile 渠道回落默认飞书会话）
    const targetChat = feishuTargetChat(chatId);
    const useFeishu = feishu.isRunning() && !!targetChat;
    const pid = `dp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let resolveFn!: (d: Decision) => void;
    const promise = new Promise<Decision>((resolve) => { resolveFn = resolve; });
    const state = { sessionId: input.sessionId, chatId, cardId: '', plan: input.plan || '', resolve: resolveFn };
    this.devPlans.set(pid, state);
    this.setDevPhase(input.sessionId, 'waiting_answer');
    this.emitEvent({ type: 'dev.plan', pid, sessionId: input.sessionId, plan: input.plan || '' });
    if (useFeishu) {
      const sendPlanCard = (): void => {
        if (!this.devPlans.has(pid) || state.cardId) return;
        void feishu.sendCardToChat(targetChat, buildDevPlanCard(pid, input.plan))
          .then((mid) => {
            if (!mid) return;
            if (this.devPlans.has(pid)) state.cardId = mid;
            else void feishu.patchCard(mid, buildDevPlanCard(pid, '', 'deny')).catch(() => {});
          })
          .catch((e: any) => logger.warn('[Approver] 发送计划卡失败: %s', e?.message || e));
      };
      // 桌面端在前台：应用内已有全局通知，先不推飞书；窗口切到后台且计划仍待确认时再补发
      if (isDesktopForeground()) {
        this.deferFeishu(sendPlanCard);
      } else {
        try {
          state.cardId = (await feishu.sendCardToChat(targetChat, buildDevPlanCard(pid, input.plan))) || '';
        } catch (e: any) {
          logger.warn('[Approver] 发送计划卡失败: %s', e?.message || e);
        }
      }
    }
    return promise;
  }

  /** 中止/结束回合时：挂起的提问与计划审批按取消收口，避免 promise 永久悬挂 */
  private cancelDevInteractions(sessionId: string): void {
    for (const [qid, st] of [...this.devQuestions]) {
      if (st.sessionId !== sessionId) continue;
      st.resolve(null);
      this.devQuestions.delete(qid);
      if (st.cardId) void feishu.patchCard(st.cardId, buildDevQuestionCard(qid, st.questions, st.selected, true)).catch(() => {});
      this.emitEvent({ type: 'dev.interaction.done', kind: 'question', id: qid, sessionId });
    }
    for (const [pid, st] of [...this.devPlans]) {
      if (st.sessionId !== sessionId) continue;
      st.resolve('deny');
      this.devPlans.delete(pid);
      if (st.cardId) void feishu.patchCard(st.cardId, buildDevPlanCard(pid, '', 'deny')).catch(() => {});
      this.emitEvent({ type: 'dev.interaction.done', kind: 'plan', id: pid, sessionId });
    }
  }

  private async patchQuestionCard(qid: string, finished = false): Promise<void> {
    const st = this.devQuestions.get(qid);
    if (!st || !st.cardId) return;
    try {
      await feishu.patchCard(st.cardId, buildDevQuestionCard(qid, st.questions, st.selected, finished));
    } catch { /* 卡片刷新失败不影响答案回传 */ }
  }

  /** 所有问题都有答案（或跳过）时收口并回传；返回是否已收口 */
  private finishQuestionIfDone(qid: string): boolean {
    const st = this.devQuestions.get(qid);
    if (!st) return true;
    for (let i = 0; i < st.questions.length; i++) {
      if (!(st.selected[i] && st.selected[i].length)) return false;
    }
    const answers: Record<string, string> = {};
    st.questions.forEach((q, i) => {
      const picked = st.selected[i] || [];
      answers[q.question] = picked.join(', ') || '（用户跳过本题，请按最佳判断继续）';
    });
    const sessionId = st.sessionId;
    st.resolve(answers);
    void this.patchQuestionCard(qid, true);
    this.devQuestions.delete(qid);
    if (this.devTurnStart.has(sessionId)) this.setDevPhase(sessionId, 'running');
    this.emitEvent({ type: 'dev.interaction.done', kind: 'question', id: qid, sessionId });
    return true;
  }

  /** 开发会话相关卡片按钮/表单提交（main.ts 的 card.action.trigger 路由到这里） */
  handleDevAction(value: any, formText: string, chatId: string, operator: string): { toast: { type: string; content: string } } | null {
    const act = String(value?.act || '');
    if (!act.startsWith('dev_')) return null;
    const sid = String(value?.sid || '');
    const chat = String(chatId || '');
    const toast = (type: string, content: string) => ({ toast: { type, content } });
    try {
      switch (act) {
        case 'dev_arm_followup': {
          const rec = this.armDevActive(chat, sid);
          if (!rec) return toast('error', '原开发会话不存在，请重新发起');
          return toast('info', '好的，直接发消息就会续聊这条开发会话（4 小时内有效）');
        }
        case 'dev_new': {
          devStore.clearActiveDevSession(chat);
          return toast('info', '已结束当前续聊，发下一条消息或 /开发 开始新任务');
        }
        case 'dev_followup': {
          const text = String(formText || '').trim();
          if (!text) return toast('error', '请先输入要接着聊的内容');
          const rec = devStore.getDevSession(sid);
          if (!rec) return toast('error', '原开发会话不存在，请重新发起');
          if (rec.status === 'running' && this.manager?.get(sid)) return toast('info', '该会话正在执行，等这轮完成后再发');
          if (chat) devStore.setActiveDevSession(chat, sid);
          void this.continueDevSession(sid, text.slice(0, 6000)).then((r) => {
            if (!r.ok && chat && feishu.isRunning()) void feishu.sendTextToChat(chat, `⚠️ ${r.error || '续聊失败'}`);
          }).catch((e: any) => logger.error('[Approver] dev_followup error: %s', e?.message || e));
          return toast('success', '已提交，续聊同一个 Claude 会话执行中…');
        }
        case 'dev_rollback': {
          const rec = devStore.getDevSession(sid);
          if (!rec) return toast('error', '开发会话不存在');
          if (this.manager?.get(sid)?.status === 'running') return toast('info', '任务还在执行，先点「⏹ 停止」再回滚');
          void this.rollbackDevSession(sid).then((r) => {
            if (chat && feishu.isRunning()) void feishu.sendTextToChat(chat, `${r.ok ? '↩ 回滚完成' : '⚠️ 回滚失败'}：${r.message}`);
          }).catch((e: any) => logger.error('[Approver] 回滚失败: %s', e?.message || e));
          return toast('success', '正在回滚到任务开始前的检查点…');
        }
        case 'dev_stop': {
          void this.abortDevSession(sid).then((r) => {
            if (!r.ok && chat && feishu.isRunning()) void feishu.sendTextToChat(chat, `⚠️ 停止失败：${r.error || '未知错误'}`);
          }).catch(() => {});
          return toast('info', '正在停止任务…');
        }
        case 'dev_q_opt': {
          const qid = String(value.qid || '');
          const qi = Number(value.qi);
          const oi = Number(value.oi);
          const st = this.devQuestions.get(qid);
          if (!st) return toast('info', '该问题已处理或已过期');
          const q = st.questions[qi];
          const opt = q?.options?.[oi];
          if (!q || !opt) return toast('error', '无效的选项');
          if (q.multiSelect) {
            const cur = new Set(st.selected[qi] || []);
            if (cur.has(opt.label)) cur.delete(opt.label); else cur.add(opt.label);
            st.selected[qi] = [...cur];
            void this.patchQuestionCard(qid, false);
            return toast('success', `已${cur.has(opt.label) ? '勾选' : '取消'}：${opt.label}`);
          }
          st.selected[qi] = [opt.label];
          const done = this.finishQuestionIfDone(qid);
          if (!done) void this.patchQuestionCard(qid, false);
          return toast('success', `已选择：${opt.label}`);
        }
        case 'dev_q_done': {
          const qid = String(value.qid || '');
          const qi = Number(value.qi);
          const st = this.devQuestions.get(qid);
          if (!st) return toast('info', '该问题已处理或已过期');
          if (!(st.selected[qi] && st.selected[qi].length)) return toast('error', '请先至少选一个选项');
          const done = this.finishQuestionIfDone(qid);
          if (!done) void this.patchQuestionCard(qid, false);
          return toast('success', '已记录本题选择');
        }
        case 'dev_q_skip': {
          const qid = String(value.qid || '');
          const qi = Number(value.qi);
          const st = this.devQuestions.get(qid);
          if (!st) return toast('info', '该问题已处理或已过期');
          st.selected[qi] = ['（用户跳过本题，请按你的最佳判断继续）'];
          const done = this.finishQuestionIfDone(qid);
          if (!done) void this.patchQuestionCard(qid, false);
          return toast('success', '已跳过本题');
        }
        case 'dev_q_cancel': {
          const qid = String(value.qid || '');
          const st = this.devQuestions.get(qid);
          if (!st) return toast('info', '该问题已处理或已过期');
          st.resolve(null);
          if (st.cardId) void feishu.patchCard(st.cardId, buildDevQuestionCard(qid, st.questions, st.selected, true)).catch(() => {});
          this.devQuestions.delete(qid);
          if (this.devTurnStart.has(st.sessionId)) this.setDevPhase(st.sessionId, 'running');
          this.emitEvent({ type: 'dev.interaction.done', kind: 'question', id: qid, sessionId: st.sessionId });
          return toast('info', '已取消提问，Claude 会按自己的判断继续');
        }
        case 'dev_plan_ok':
        case 'dev_plan_no': {
          const pid = String(value.pid || '');
          const st = this.devPlans.get(pid);
          if (!st) return toast('info', '该计划已处理或已过期');
          const allow = act === 'dev_plan_ok';
          st.resolve(allow ? 'allow_once' : 'deny');
          this.devPlans.delete(pid);
          if (st.cardId) void feishu.patchCard(st.cardId, buildDevPlanCard(pid, '', allow ? 'allow' : 'deny')).catch(() => {});
          if (this.devTurnStart.has(st.sessionId)) this.setDevPhase(st.sessionId, 'running');
          this.emitEvent({ type: 'dev.interaction.done', kind: 'plan', id: pid, sessionId: st.sessionId });
          return toast(allow ? 'success' : 'info', allow ? '已批准计划，开始执行' : '未批准，Claude 会继续完善计划');
        }
      }
    } catch (e: any) {
      logger.error('[Approver] dev action error: %s', e?.message || e);
      return toast('error', '处理失败，请重试');
    }
    return null;
  }

  // ---- 飞书卡片回调入口（main.ts 的 card.action.trigger 路由到这里） ----

  /** 审批按钮：同步幂等判定（3 秒回调窗口内安全），返回 toast 文案；卡片更新在 resolve 内部异步做 */
  handleApprovalAction(value: any, operator: string): { toast: { type: string; content: string } } | null {
    if (!this.center || !value || value.act !== 'approval') return null;
    const approvalId = String(value.approvalId || '');
    const decision = String(value.decision || '') as Decision;
    if (!approvalId || !['allow_once', 'allow_session', 'deny'].includes(decision)) {
      return { toast: { type: 'error', content: '无效的审批按钮' } };
    }
    const result = this.center.resolve(approvalId, decision, `feishu:${operator.slice(0, 20)}`);
    if (result === 'not_pending') {
      return { toast: { type: 'info', content: '该审批已处理或已过期' } };
    }
    return { toast: { type: 'success', content: `已受理：${DECISION_LABEL[decision]}` } };
  }

  /** 「接着问」表单提交：同步快速判定，实际续跑异步启动（不 await） */
  handleTaskFollowup(value: any, formText: string, operator: string): { toast: { type: string; content: string } } | null {
    if (!this.manager || !value || value.act !== 'task_followup') return null;
    const text = String(formText || '').trim();
    if (!text) {
      return { toast: { type: 'error', content: '请先在输入框填写追问内容' } };
    }
    const ref: TaskFollowupRef = {
      agent: value.agent === 'dsh' ? 'dsh' : value.agent === 'pi' ? 'pi' : value.agent === 'opencode' ? 'opencode' : 'claude',
      cwd: String(value.cwd || ''),
      sessionId: value.sessionId ? String(value.sessionId) : undefined,
      resume: value.resume === '1',
    };
    logger.info('[Approver] 追问提交: agent=%s session=%s resume=%s %s字',
      ref.agent, ref.sessionId || '(无)', ref.resume, text.length);
    const fail = (e: any): void => {
      logger.error('[Approver] 接着问执行失败: %s', e?.message || e);
      const chatId = appConfig.getConfig('feishuChatId') || '';
      if (chatId && feishu.isRunning()) {
        void feishu.sendTextToChat(chatId, `⚠️ 接着问执行失败：${String(e?.message || e).slice(0, 200)}`);
      }
    };
    // pi 外部会话：追问暂存，由 pi-approver-gate 扩展在终端原会话长轮询取走注入执行（与 DSH 同模式）。
    // 不接管不 fork：用户拍板不要工作台续跑（新建会话会丢原终端上下文）；终端已关时追问按 TTL 过期
    if (ref.resume && ref.agent === 'pi') {
      stashFollowup(ref.sessionId || '', text.slice(0, 4000));
      logger.info('[Approver] pi 追问已暂存(终端原会话取走): session=%s', ref.sessionId || '(无)');
      return { toast: { type: 'success', content: '已提交追问，pi 终端原会话将取走执行（终端需保持打开）' } };
    }
    // OpenCode 外部会话：追问暂存，由 qihang-gate 插件长轮询取走后 ctx.session.prompt() 注入原会话，
    // 回答回到用户开着的那扇 opencode 窗口（不接管不 fork）
    if (ref.resume && ref.agent === 'opencode') {
      stashFollowup(ref.sessionId || '', text.slice(0, 4000));
      logger.info('[Approver] opencode 追问已暂存(插件注入原会话): session=%s', ref.sessionId || '(无)');
      return { toast: { type: 'success', content: '已提交追问，opencode 原会话将取走执行（窗口需保持打开）' } };
    }
    // 外部 DSH 会话：本进程无法 resume 被桌面端占用的会话，追问暂存由插件长轮询取走
    if (ref.resume && ref.agent === 'dsh') {
      stashFollowup(ref.sessionId || '', text.slice(0, 4000));
      return { toast: { type: 'success', content: '已提交追问，DSH 插件会取走并在原会话执行' } };
    }
    if (ref.resume) {
      // 快速通道：终端会话正挂在 claude-stop 上等追问 → stash 交给原会话取走执行，不接管不 fork
      if (ref.agent === 'claude' && ref.sessionId && this.quickPollers.has(ref.sessionId)) {
        stashFollowup(ref.sessionId, text.slice(0, 4000));
        logger.info('[Approver] 追问走快速通道(终端原会话): session=%s', ref.sessionId.slice(0, 24));
        return { toast: { type: 'success', content: '已提交，终端会话正在等待，将取走继续执行' } };
      }
      // 外部 claude 会话兜底：不在快速通道窗口内（超窗/终端已关）→ **不接管、不新建会话**。
      // 工作台接管会在后台另起一份会话，与「在原 Claude Code 窗口继续」的预期相反，
      // 所以这里只提示回终端；真正的注入只走上面的快速通道（decision:block 注回原会话）。
      return { toast: { type: 'info', content: '终端会话已不在等待窗口，请回到原 Claude Code 窗口继续输入' } };
    }
    const s = ref.sessionId ? this.manager.get(ref.sessionId) : undefined;
    if (!s) return { toast: { type: 'error', content: '原会话已不存在，请重新发起' } };
    if (s.status === 'running') return { toast: { type: 'info', content: '该会话正在执行，等完成后再追问' } };
    void this.manager.prompt(s.id, text.slice(0, 4000)).catch(fail);
    return { toast: { type: 'success', content: '已提交追问，完成后回新卡片' } };
  }
}

export const approver = new ApproverService();
