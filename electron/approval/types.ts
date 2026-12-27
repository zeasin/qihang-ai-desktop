/**
 * 审批通道共享类型（从 qihang-code-approver 移植）。
 * 雷达保持只读观测原则；本模块是独立的「拦截通道」：
 * 托管/附加 Claude Code 与 DSH 会话，承接权限请求并转发飞书审批。
 */

/** claude/dsh 有托管 adapter；pi 只走外部 hook 审批（pi-approver-gate 扩展），无托管 adapter；
 *  opencode 走外部插件通道（qihang-gate 插件）：审批 + 回合上报 + 接着问，无托管 adapter */
export type AgentKind = 'claude' | 'dsh' | 'pi' | 'opencode';

/** 用户决策：允许一次 / 本会话放行 / 拒绝（按拍板：不设超时，无 timeout_allow） */
export type Decision = 'allow_once' | 'allow_session' | 'deny';

export const DECISIONS: Decision[] = ['allow_once', 'allow_session', 'deny'];

export type SessionStatus = 'starting' | 'running' | 'idle' | 'failed' | 'aborted';

export interface ApprovalRequest {
  id: string;
  agent: AgentKind;
  sessionId: string;
  cwd: string;
  tool: string;
  /** 一行摘要（≤200 字符） */
  inputSummary: string;
  /** 正文：命令 / 文件内容 / diff（≤2000 字符） */
  detail: string;
  createdAt: string;
  status: 'pending' | 'decided' | 'expired';
  decision?: Decision;
  decidedAt?: string;
  decidedBy?: string;
  feishuMessageId?: string;
  /** 审批卡发送目标（飞书 chat_id）；远程开发会话填来源聊天，留空用配置的 approverChatId */
  chatId?: string;
}

export interface AgentSession {
  id: string;
  agent: AgentKind;
  cwd: string;
  title: string;
  status: SessionStatus;
  createdAt: string;
  /** claude = SDK session_id；dsh = ACP sessionId */
  externalId?: string;
  model?: string;
  /** 托管会话的权限模式（claude：default / acceptEdits / plan / bypassPermissions） */
  permissionMode?: string;
  lastError?: string;
}

export interface ToolTranscriptInfo {
  /** 工具调用 id（claude tool_use_id / dsh toolCallId），同 id 的状态更新靠它合并 */
  id?: string;
  name: string;
  /** 入参（已格式化为字符串，截断到合理长度） */
  args?: string;
  /** 执行结果（截断到合理长度） */
  result?: string;
  status: 'running' | 'done' | 'error';
}

/** 用户附带图片：base64 数据（不含 data: 前缀）与 MIME 类型 */
export interface ImageAttachment {
  mimeType: string;
  data: string;
}

export interface TranscriptEntry {
  ts: string;
  kind: 'text' | 'thinking' | 'tool' | 'system';
  text: string;
  /** 稳定标识：同 id 的条目属于同一段输出（流式文本增量 / 工具状态更新） */
  id?: string;
  /** 结构化工具信息（kind=tool 时由适配器填充；渲染层据此画工具卡片） */
  tool?: ToolTranscriptInfo;
  /** 用户随消息附带的图片（系统消息承载，渲染层显示缩略图并支持复制） */
  images?: ImageAttachment[];
  /** 流式增量：text 是追加片段，渲染层拼到同 id 已有条目末尾 */
  delta?: boolean;
  /** 整体替换：同 id 的已有条目用本条覆盖（工具 running → done/error） */
  replace?: boolean;
}

export type BusEvent =
  | { type: 'approval.required'; request: ApprovalRequest }
  | { type: 'approval.decided'; request: ApprovalRequest }
  | { type: 'session.started'; session: AgentSession }
  | { type: 'session.updated'; session: AgentSession }
  | { type: 'output.delta'; sessionId: string; entry: TranscriptEntry };
