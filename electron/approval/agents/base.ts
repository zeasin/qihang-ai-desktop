import type { AgentKind, AgentSession, Decision, ImageAttachment, TranscriptEntry } from '../types';

/** adapter 与审批中心之间的接缝（从 qihang-code-approver 移植）：adapter 只负责「问要决策」，不认识飞书/HTTP */
export interface AgentDeps {
  requestApproval(input: {
    agent: AgentKind;
    sessionId: string;
    cwd: string;
    tool: string;
    inputSummary: string;
    detail: string;
    /** 审批卡目标飞书 chat_id（远程开发会话传来源聊天） */
    chatId?: string;
  }): Promise<Decision>;

  /** dsh allowlist 自动放行时用于审计落账 */
  autoAllowed(input: { sessionId: string; cwd: string; tool: string; inputSummary: string; detail: string }): void;

  onTranscript(sessionId: string, entry: TranscriptEntry): void;

  /** adapter 改了 session 状态/externalId/model 后调用 */
  onSessionUpdate(session: AgentSession): void;

  /** 进程死亡/会话中止时，把该会话挂起中的审批按拒绝收口（卡片也要原位更新） */
  cancelApprovals(sessionId: string): void;

  /**
   * AskUserQuestion 工具桥接（可选）：把问题发到手机/飞书等用户，返回 `question -> answer` 映射；
   * 用户取消/跳过返回 null（adapter 按拒绝收口）。未提供时退回 requestApproval。
   */
  requestUserQuestion?(input: {
    agent: AgentKind;
    sessionId: string;
    cwd: string;
    questions: any[];
  }): Promise<Record<string, string> | null>;

  /**
   * ExitPlanMode（计划模式请求批准）桥接（可选）：返回 allow_once（批准）/ deny（不批准，继续完善）/
   * 'stop'（计划已收集：拒绝并中断本轮，不继续执行工具——MengTide 出计划用 Claude Code 计划模式时）。
   * 未提供时退回 requestApproval。
   */
  approvePlan?(input: {
    agent: AgentKind;
    sessionId: string;
    cwd: string;
    plan: string;
    toolUseID: string;
  }): Promise<Decision | 'stop'>;
}

export interface CreateSessionOpts {
  cwd: string;
  title?: string;
  resume?: string;
  /** 指定受管会话 id（应用重启后恢复历史开发会话时沿用原 id） */
  id?: string;
  /** claude 权限模式：default / acceptEdits / plan / bypassPermissions */
  permissionMode?: string;
  /** 模型（--model，留空用 CLI 默认） */
  model?: string;
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  createSession(opts: CreateSessionOpts): Promise<AgentSession>;
  prompt(sessionId: string, text: string, images?: ImageAttachment[]): Promise<void>;
  abort(sessionId: string): Promise<void>;
  disposeAll(): Promise<void>;
}
