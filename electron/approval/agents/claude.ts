import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type { AgentAdapter, AgentDeps, CreateSessionOpts } from "./base";
import type { AgentKind, AgentSession, Decision, ImageAttachment, TranscriptEntry } from "../types";
import logger from "../../services/logger";

/**
 * Claude Code 适配器：把 `claude` CLI 作为**常驻会话进程**托管（不依赖 @anthropic-ai/claude-agent-sdk）。
 *
 * 与旧版「每轮一个进程 + --resume」的区别（远程开发场景的关键）：
 * - 一个会话只 spawn 一次：`claude -p --input-format stream-json --output-format stream-json
 *   --verbose --include-partial-messages --permission-prompt-tool=stdio [--permission-mode x]
 *   [--model y] --settings <disableAllHooks 文件> [--resume <id>]`，stdin 保持打开；
 *   多轮追问写同一条 stdin，回合结束（收到 result）**不杀进程**——上下文、prompt cache 都在，
 *   回合里起的 dev server 等子进程也不会被清掉；
 * - 进程意外退出/应用重启后，下一条追问按 `--resume <session_id>` 重新拉起，历史不丢；
 * - 中断：stdin 写 `control_request {subtype:"interrupt"}`，超时未收口再 taskkill 进程树；
 * - 权限：CLI 经 stdout 发 `control_request(can_use_tool)` → 桥到审批中心（飞书审批卡）→ stdin 写
 *   `control_response`；AskUserQuestion / ExitPlanMode 走远程交互桥（deps.requestUserQuestion / approvePlan）；
 * - 看门狗：只在「无待审批、无等待用户回答、无未返回工具调用」且长时间无 stdout 时才判定卡死，
 *   默认 30 分钟，长构建/长测试不会像旧版 5 分钟那样被误杀。
 */

const IDLE_TIMEOUT_MS = 30 * 60_000;
const INTERRUPT_GRACE_MS = 8_000;

interface PendingPermission {
  resolve: (result: any) => void;
  input: any;
  suggestions?: any[];
  toolUseID: string;
}

interface TurnState {
  resolve: () => void;
  done: boolean;
  failed: boolean;
  errorText: string;
  sawStreamEvent: boolean;
  seenEndTurn: boolean;
  toolAccu: { id: string; name: string; argsRaw: string; args: string } | null;
  textAccu: string;
  thinkAccu: string;
  textEntryId: string;
  thinkEntryId: string;
  toolCalls: Map<string, { name: string; args?: string }>;
  resolvedTools: Set<string>;
  /** 已发起但还没返回 tool_result 的工具（看门狗据此判断「还在干活」） */
  outstanding: Set<string>;
  blockSeq: number;
  turnTag: string;
}

interface ClaudeSession {
  s: AgentSession;
  sdkSessionId: string | null;
  proc: ChildProcessWithoutNullStreams | null;
  busy: boolean;
  aborted: boolean;
  hardKilled: boolean;
  pending: Map<string, PendingPermission>;
  /** 正在等用户回答/批计划的数量（看门狗续期） */
  waitingUser: number;
  turn: TurnState | null;
  watchdog: NodeJS.Timeout | null;
  stderrText: string;
  stdoutBuf: string;
  queue: string[];
  pumping: boolean;
  permissionMode: string;
  model?: string;
  lastAssistantText: string;
}

function summarizeClaudeInput(toolName: string, input: any): { summary: string; detail: string } {
  let json = "";
  try { json = JSON.stringify(input) ?? ""; } catch { json = String(input); }
  let detail = json;
  if (toolName === "Bash" && typeof input?.command === "string") {
    detail = input.command;
  } else if (toolName === "Write" && typeof input?.file_path === "string") {
    detail = `${input.file_path}\n${String(input.content ?? "").slice(0, 1500)}`;
  } else if (toolName === "Edit" && typeof input?.file_path === "string") {
    detail = `${input.file_path}\n- ${String(input.old_string ?? "").slice(0, 600)}\n+ ${String(input.new_string ?? "").slice(0, 1200)}`;
  }
  return { summary: json.slice(0, 200), detail: detail.slice(0, 2000) };
}

/** 把 spawn/退出错误翻译成给远程用户看的可操作提示 */
function friendlyProcessError(stderr: string, code: number | null, spawnErr: string): string {
  const text = `${stderr || ""} ${spawnErr || ""}`;
  if (/ENOENT|not recognized|不是内部或外部命令|command not found|no such file/i.test(text) && /claude|ENOENT/i.test(text)) {
    return "未找到 claude 命令：请在本机安装 Claude Code CLI（npm install -g @anthropic-ai/claude-code）并完成登录（终端运行 claude 按提示登录），或在设置中配置 claudePath 指向 claude 可执行文件";
  }
  if (/not logged in|please run \/login|invalid api key|authentication|unauthorized|401/i.test(text)) {
    return "Claude Code 未登录或凭据无效：请在本机终端运行 claude 完成登录（或配置 ANTHROPIC_API_KEY）后重试";
  }
  const tail = (stderr || spawnErr || "").trim().slice(-300);
  return `进程退出（code=${code ?? "?"}）${tail ? "：" + tail : ""}`;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly kind: AgentKind = "claude";
  private sessions = new Map<string, ClaudeSession>();
  /** disableAllHooks settings 文件（静态内容，首次用时落盘） */
  private settingsFile: string | null = null;

  constructor(private deps: AgentDeps, private opts?: { claudePath?: string }) {}

  async createSession(opts: CreateSessionOpts): Promise<AgentSession> {
    if (!fs.existsSync(opts.cwd)) throw new Error(`项目目录不存在: ${opts.cwd}`);
    const s: AgentSession = {
      id: opts.id || `claude-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      agent: this.kind,
      cwd: opts.cwd,
      title: opts.title || "Claude 会话",
      status: "idle",
      createdAt: new Date().toISOString(),
      externalId: opts.resume || undefined,
      model: opts.model || undefined,
      permissionMode: opts.permissionMode || "default",
    };
    const cs: ClaudeSession = {
      s,
      sdkSessionId: opts.resume || null,
      proc: null,
      busy: false,
      aborted: false,
      hardKilled: false,
      pending: new Map(),
      waitingUser: 0,
      turn: null,
      watchdog: null,
      stderrText: "",
      stdoutBuf: "",
      queue: [],
      pumping: false,
      permissionMode: opts.permissionMode || "default",
      model: opts.model || undefined,
      lastAssistantText: "",
    };
    this.sessions.set(s.id, cs);
    this.deps.onSessionUpdate(s);
    return s;
  }

  private entry(sessionId: string): ClaudeSession {
    const cs = this.sessions.get(sessionId);
    if (!cs) throw new Error(`claude 会话不存在: ${sessionId}`);
    return cs;
  }

  private transcribe(cs: ClaudeSession, kind: "text" | "thinking" | "tool" | "system", text: string): void {
    if (!text) return;
    this.deps.onTranscript(cs.s.id, { ts: new Date().toISOString(), kind, text });
  }

  /** 流式增量片段（同 id 由 SessionManager / 渲染层合并） */
  private transcribeDelta(cs: ClaudeSession, kind: "text" | "thinking", id: string, text: string): void {
    if (!text || !id) return;
    this.deps.onTranscript(cs.s.id, { ts: new Date().toISOString(), kind, text, id, delta: true });
  }

  /** 结构化工具转录：同 id 再次调用即原地更新（running → done/error，补参数与结果） */
  private transcribeTool(
    cs: ClaudeSession,
    info: { id: string; name: string; args?: string; result?: string; status: "running" | "done" | "error" },
  ): void {
    if (!info.id) return;
    const args = String(info.args || "").slice(0, 2000);
    const result = String(info.result || "").slice(0, 4000);
    const icon = info.status === "running" ? "▶" : info.status === "error" ? "✖" : "✔";
    const entry: TranscriptEntry = {
      ts: new Date().toISOString(),
      kind: "tool",
      id: info.id,
      text: `${icon} ${info.name}${args ? " " + args.slice(0, 300) : ""}`,
      tool: {
        id: info.id,
        name: info.name,
        args: args || undefined,
        result: result || undefined,
        status: info.status,
      },
    };
    this.deps.onTranscript(cs.s.id, entry);
  }

  /** disableAllHooks settings 文件（与 approver.ts 的 approvalDataDir 同目录） */
  private managedSettingsFile(): string {
    if (this.settingsFile && fs.existsSync(this.settingsFile)) return this.settingsFile;
    const dir = path.join(os.homedir(), ".qihang-ai-desktop", "approval");
    fs.mkdirSync(dir, { recursive: true });
    this.settingsFile = path.join(dir, "claude-managed-settings.json");
    fs.writeFileSync(this.settingsFile, JSON.stringify({ disableAllHooks: true }));
    return this.settingsFile;
  }

  private spawnArgs(cs: ClaudeSession): string[] {
    const args = [
      "-p",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool=stdio",
      "--settings", this.managedSettingsFile(),
    ];
    if (cs.permissionMode && cs.permissionMode !== "default") args.push("--permission-mode", cs.permissionMode);
    if (cs.model) args.push("--model", cs.model);
    if (cs.sdkSessionId) args.push("--resume", cs.sdkSessionId);
    return args;
  }

  /** 确保会话的常驻进程活着（没有就 spawn；已存在直接复用） */
  private ensureProcess(cs: ClaudeSession): ChildProcessWithoutNullStreams {
    if (cs.proc && !cs.proc.killed && cs.proc.exitCode === null) return cs.proc;
    const args = this.spawnArgs(cs);
    const cmd = this.opts?.claudePath || "claude";
    logger.info("[Approver][claude] %s spawn: %s %s", cs.s.id, cmd, JSON.stringify(args));
    const isWin = process.platform === "win32";
    const proc = spawn(cmd, args, {
      cwd: cs.s.cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: isWin,
    }) as ChildProcessWithoutNullStreams;
    cs.proc = proc;
    cs.stdoutBuf = "";
    cs.stderrText = "";

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      cs.stdoutBuf += chunk;
      let idx: number;
      while ((idx = cs.stdoutBuf.indexOf("\n")) >= 0) {
        const line = cs.stdoutBuf.slice(0, idx).trim();
        cs.stdoutBuf = cs.stdoutBuf.slice(idx + 1);
        if (line) cs.queue.push(line);
      }
      void this.pumpLines(cs);
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d: string) => {
      cs.stderrText = (cs.stderrText + d).slice(-8000);
    });

    proc.stdin.on("error", () => { /* EPIPE：进程已退，exit 事件收口 */ });

    const onDeath = (code: number | null, spawnErr: string): void => {
      if (cs.proc === proc) cs.proc = null;
      if (cs.proc) return; // 已经换了新进程：旧进程的退出事件忽略
      if (cs.turn && !cs.turn.done) {
        const turn = cs.turn;
        if (!turn.failed) {
          turn.failed = true;
          turn.errorText = cs.aborted ? "已中止" : friendlyProcessError(cs.stderrText, code, spawnErr);
        }
        this.finishTurn(cs, turn);
      }
    };
    proc.on("exit", (code) => onDeath(code, ""));
    proc.on("error", (err: any) => onDeath(null, String(err?.message || err)));
    return proc;
  }

  private writeLine(cs: ClaudeSession, obj: any): boolean {
    const proc = cs.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) return false;
    try {
      proc.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  private async pumpLines(cs: ClaudeSession): Promise<void> {
    if (cs.pumping) return;
    cs.pumping = true;
    try {
      while (cs.queue.length) {
        const line = cs.queue.shift() as string;
        if (!line) continue;
        try {
          await this.handleLine(cs, line);
        } catch (e: any) {
          logger.warn("[Approver][claude] %s line handle error: %s", cs.s.id, e?.message || e);
        }
      }
    } finally {
      cs.pumping = false;
      if (cs.queue.length) void this.pumpLines(cs);
    }
  }

  private newTurn(cs: ClaudeSession): TurnState & { promise: Promise<void> } {
    let resolveFn!: () => void;
    const promise = new Promise<void>((r) => { resolveFn = r; });
    const turn: TurnState = {
      resolve: resolveFn,
      done: false,
      failed: false,
      errorText: "",
      sawStreamEvent: false,
      seenEndTurn: false,
      toolAccu: null,
      textAccu: "",
      thinkAccu: "",
      textEntryId: "",
      thinkEntryId: "",
      toolCalls: new Map(),
      resolvedTools: new Set(),
      outstanding: new Set(),
      blockSeq: 0,
      turnTag: Date.now().toString(36),
    };
    return Object.assign(turn, { promise });
  }

  private finishTurn(cs: ClaudeSession, turn: TurnState): void {
    if (!turn || turn.done) return;
    turn.done = true;
    turn.resolve();
  }

  private armWatchdog(cs: ClaudeSession): void {
    if (cs.watchdog) clearTimeout(cs.watchdog);
    cs.watchdog = setTimeout(() => {
      cs.watchdog = null;
      const turn = cs.turn;
      if (!cs.busy || !turn || turn.done) return;
      // 等审批 / 等用户回答 / 有工具正在跑：都算正常长空窗，续期不杀
      if (cs.pending.size > 0 || cs.waitingUser > 0 || turn.outstanding.size > 0) {
        this.armWatchdog(cs);
        return;
      }
      logger.warn("[Approver][claude] %s 超过 %s 分钟无消息且无待处理事项，判定卡死并中断", cs.s.id, Math.round(IDLE_TIMEOUT_MS / 60000));
      cs.hardKilled = true;
      this.rejectPending(cs, "Claude 空闲超时");
      this.killProc(cs);
    }, IDLE_TIMEOUT_MS);
    cs.watchdog.unref?.();
  }

  private clearWatchdog(cs: ClaudeSession): void {
    if (cs.watchdog) {
      clearTimeout(cs.watchdog);
      cs.watchdog = null;
    }
  }

  /** 杀进程：Windows 用 taskkill /T /F 清整棵树（shell:true 下 pid 是 cmd 的，claude 是子进程） */
  private killProc(cs: ClaudeSession): void {
    const proc = cs.proc;
    if (!proc || proc.killed || proc.exitCode !== null) {
      cs.proc = null;
      return;
    }
    cs.proc = null;
    try {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        proc.kill("SIGKILL");
      }
    } catch { /* ignore */ }
  }

  private sendInterrupt(cs: ClaudeSession): void {
    const reqId = `int-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const ok = this.writeLine(cs, {
      type: "control_request",
      request_id: reqId,
      request: { subtype: "interrupt" },
    });
    if (!ok) {
      // stdin 不可写：进程可能已死，退出事件会收口；兜底直接杀
      this.killProc(cs);
      return;
    }
    const timer = setTimeout(() => {
      if (cs.busy && cs.turn && !cs.turn.done) {
        logger.warn("[Approver][claude] %s 中断后 %sms 未收口，强制结束进程", cs.s.id, INTERRUPT_GRACE_MS);
        cs.hardKilled = true;
        this.killProc(cs);
      }
    }, INTERRUPT_GRACE_MS);
    timer.unref?.();
  }

  private async handleLine(cs: ClaudeSession, line: string): Promise<void> {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    // 任何 stdout 行都算活跃，重置看门狗
    if (cs.busy) this.armWatchdog(cs);

    // session id 捕获（init/assistant/user/result 等消息带 session_id）
    if (msg.session_id && typeof msg.session_id === "string") {
      if (cs.sdkSessionId !== msg.session_id) {
        cs.sdkSessionId = msg.session_id;
        cs.s.externalId = msg.session_id;
        this.deps.onSessionUpdate(cs.s);
      }
    }

    if (msg.type === "control_request") {
      if (msg.request?.subtype === "can_use_tool") {
        const resp = await this.handleCanUseTool(cs, msg);
        this.writeLine(cs, {
          type: "control_response",
          response: { subtype: "success", request_id: msg.request_id, response: resp },
        });
      }
      return;
    }
    if (msg.type === "control_cancel_request") {
      // CLI 取消了权限请求：挂起的审批按拒绝收口，避免 promise 悬挂
      const p = cs.pending.get(msg.request_id);
      if (p) {
        cs.pending.delete(msg.request_id);
        p.resolve({ behavior: "deny", message: "请求已取消", interrupt: false, toolUseID: p.toolUseID });
      }
      return;
    }

    const turn = cs.turn;
    if (!turn || turn.done) return;

    switch (msg.type) {
      case "stream_event": {
        turn.sawStreamEvent = true;
        const ev = msg.event || {};
        switch (ev.type) {
          case "message_delta":
            if (ev.delta?.stop_reason === "end_turn") turn.seenEndTurn = true;
            break;
          case "content_block_start": {
            const block = ev.content_block || ev.contentBlock || {};
            const seq = turn.blockSeq++;
            if (block.type === "text") {
              turn.textAccu = "";
              turn.textEntryId = `claude-text-${turn.turnTag}-${seq}`;
              if (block.text) {
                turn.textAccu += String(block.text);
                this.transcribeDelta(cs, "text", turn.textEntryId, String(block.text));
              }
            } else if (block.type === "thinking") {
              turn.thinkAccu = block.thinking || "";
              turn.thinkEntryId = `claude-think-${turn.turnTag}-${seq}`;
              if (turn.thinkAccu) this.transcribeDelta(cs, "thinking", turn.thinkEntryId, turn.thinkAccu);
            }
            if (block.type === "tool_use") {
              const id = String(block.id || `claude-tool-${turn.turnTag}-${seq}`);
              const args = JSON.stringify(block.input ?? {});
              turn.toolAccu = { id, name: block.name || "", argsRaw: "", args };
              turn.toolCalls.set(id, { name: block.name || "tool", args });
              turn.outstanding.add(id);
              this.transcribeTool(cs, { id, name: block.name || "tool", args, status: "running" });
            }
            break;
          }
          case "content_block_delta": {
            const delta = ev.delta || {};
            if (delta.type === "text_delta" && delta.text) {
              turn.textAccu += delta.text;
              cs.lastAssistantText = (cs.lastAssistantText + delta.text).slice(-4000);
              this.transcribeDelta(cs, "text", turn.textEntryId, delta.text);
            } else if (delta.type === "thinking_delta" && delta.thinking) {
              turn.thinkAccu += delta.thinking;
              this.transcribeDelta(cs, "thinking", turn.thinkEntryId, delta.thinking);
            } else if (delta.type === "input_json_delta" && turn.toolAccu && delta.partial_json) {
              turn.toolAccu.argsRaw += delta.partial_json;
            }
            break;
          }
          case "content_block_stop":
            if (turn.textAccu) turn.textAccu = "";
            if (turn.thinkAccu) turn.thinkAccu = "";
            if (turn.toolAccu) {
              // 分片 JSON 拼完再解析；解析不了（不完整）就保留起始入参
              if (turn.toolAccu.argsRaw) {
                try { turn.toolAccu.args = JSON.stringify(JSON.parse(turn.toolAccu.argsRaw)); } catch { /* 保留原始入参 */ }
              }
              turn.toolCalls.set(turn.toolAccu.id, { name: turn.toolAccu.name, args: turn.toolAccu.args });
              this.transcribeTool(cs, { id: turn.toolAccu.id, name: turn.toolAccu.name, args: turn.toolAccu.args, status: "running" });
              turn.toolAccu = null;
            }
            break;
          case "message_stop":
            if (turn.seenEndTurn) { turn.seenEndTurn = false; cs.lastAssistantText = ""; }
            break;
        }
        break;
      }

      case "assistant": {
        if (!turn.sawStreamEvent) {
          // 有的 CLI 构建不吐流式事件，文本/工具只在完整消息里，补发防丢
          const content: any = msg.message?.content;
          const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
          for (const block of blocks) {
            if (block.type === "text" && block.text) {
              cs.lastAssistantText = (cs.lastAssistantText + block.text).slice(-4000);
              this.transcribe(cs, "text", block.text);
            } else if (block.type === "thinking" && block.thinking) this.transcribe(cs, "thinking", block.thinking);
            else if (block.type === "tool_use") {
              const id = String(block.id || `claude-tool-${turn.turnTag}-${turn.toolCalls.size}`);
              const args = JSON.stringify(block.input ?? {});
              turn.toolCalls.set(id, { name: block.name || "tool", args });
              turn.outstanding.add(id);
              this.transcribeTool(cs, { id, name: block.name || "tool", args, status: "running" });
            }
          }
        }
        break;
      }

      case "user": {
        // 工具结果（tool_result）回来：按 tool_use_id 把对应工具条目原地更新为完成/失败
        const content: any = msg.message?.content;
        const blocks = Array.isArray(content) ? content : [];
        for (const block of blocks) {
          if (block?.type !== "tool_result") continue;
          const id = String(block.tool_use_id || "");
          if (!id) continue;
          const info = turn.toolCalls.get(id) || { name: "tool" };
          const raw = typeof block.content === "string"
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map((c: any) => (c?.type === "text" ? c.text : "")).filter(Boolean).join("\n")
              : JSON.stringify(block.content ?? "");
          turn.resolvedTools.add(id);
          turn.outstanding.delete(id);
          this.transcribeTool(cs, {
            id,
            name: info.name,
            args: info.args,
            result: String(raw || ""),
            status: block.is_error ? "error" : "done",
          });
        }
        break;
      }

      case "result": {
        // CLI 一轮对话的权威结束信号；进程保持存活等待下一条 stdin 消息
        if (msg.is_error) {
          turn.failed = true;
          const errText = typeof msg.result === "string" && msg.result.trim()
            ? msg.result.trim()
            : (Array.isArray(msg.errors) && msg.errors.length ? String(msg.errors[0]) : "Claude Code 返回错误");
          turn.errorText = /not logged in|please run \/login/i.test(errText)
            ? "Claude Code 未登录或凭据无效：请在本机终端运行 claude 完成登录（或配置 ANTHROPIC_API_KEY）后重试"
            : errText.slice(0, 500);
        }
        this.finishTurn(cs, turn);
        break;
      }
    }
  }

  async prompt(sessionId: string, text: string, images?: ImageAttachment[]): Promise<void> {
    const cs = this.entry(sessionId);
    if (cs.busy) throw new Error("该会话已有任务在跑，先等完成或中止");

    cs.aborted = false;
    cs.hardKilled = false;
    cs.busy = true;
    cs.s.status = "running";
    cs.s.lastError = undefined;
    cs.lastAssistantText = "";
    this.deps.onSessionUpdate(cs.s);

    const turn = this.newTurn(cs);
    cs.turn = turn;
    this.armWatchdog(cs);

    try {
      this.ensureProcess(cs);
      // 文本 + 图片 content blocks（Claude Code stream-json 接受 Anthropic 格式：image base64 块）
      const content: any[] = [];
      for (const img of images || []) {
        if (!img?.mimeType || !img?.data) continue;
        content.push({ type: "image", source: { type: "base64", media_type: img.mimeType, data: img.data } });
      }
      if (text) content.push({ type: "text", text });
      if (!content.length) content.push({ type: "text", text: "" });
      // 发起本轮（进程尚未就绪时写入由管道缓冲，CLI 启动后即读）
      const ok = this.writeLine(cs, {
        type: "user",
        session_id: "",
        message: { role: "user", content },
        parent_tool_use_id: null,
      });
      if (!ok) {
        turn.failed = true;
        turn.errorText = friendlyProcessError(cs.stderrText, null, "");
        this.finishTurn(cs, turn);
      }

      await turn.promise;

      // 回合结束时仍未等到 tool_result 的工具（中止/进程退出）统一收口，避免渲染层一直转圈
      for (const [id, info] of turn.toolCalls) {
        if (turn.resolvedTools.has(id)) continue;
        this.transcribeTool(cs, {
          id,
          name: info.name,
          args: info.args,
          result: cs.aborted ? "已中止" : "未返回结果（回合结束）",
          status: cs.aborted || !turn.done || turn.failed ? "error" : "done",
        });
      }

      if (cs.aborted) {
        cs.s.status = "aborted";
      } else if (cs.hardKilled) {
        cs.s.status = "failed";
        cs.s.lastError = "超过 30 分钟无响应且无待处理事项，已自动中断";
      } else if (turn.failed) {
        cs.s.status = "failed";
        cs.s.lastError = turn.errorText || "执行失败";
        this.transcribe(cs, "system", `出错: ${cs.s.lastError}`);
      } else {
        cs.s.status = "idle";
      }
    } catch (err: any) {
      if (cs.aborted) {
        cs.s.status = "aborted";
      } else {
        logger.error("[Approver][claude] prompt error: %s", err?.message || err);
        cs.s.status = "failed";
        cs.s.lastError = String(err?.message || err).slice(0, 500);
        this.transcribe(cs, "system", `出错: ${cs.s.lastError}`);
      }
    } finally {
      cs.busy = false;
      cs.turn = null;
      this.clearWatchdog(cs);
      this.rejectPending(cs, "回合已结束");
      this.deps.cancelApprovals(cs.s.id);
      this.deps.onSessionUpdate(cs.s);
      // 注意：这里不杀进程——常驻会话等下一轮 stdin 消息（abort/dispose 才清）
      if (cs.hardKilled && cs.proc) this.killProc(cs);
    }
  }

  async abort(sessionId: string): Promise<void> {
    const cs = this.entry(sessionId);
    cs.aborted = true;
    this.rejectPending(cs, "任务被中止");
    if (cs.proc && cs.busy) {
      this.sendInterrupt(cs);
    } else if (!cs.busy) {
      cs.s.status = "aborted";
      this.deps.onSessionUpdate(cs.s);
    }
  }

  async disposeAll(): Promise<void> {
    for (const cs of this.sessions.values()) {
      cs.aborted = true;
      this.clearWatchdog(cs);
      this.rejectPending(cs, "应用退出，会话已关闭");
      this.killProc(cs);
    }
    this.sessions.clear();
  }

  private rejectPending(cs: ClaudeSession, message: string): void {
    for (const p of cs.pending.values()) {
      p.resolve({ behavior: "deny", message, interrupt: false, toolUseID: p.toolUseID });
    }
    cs.pending.clear();
  }

  private async handleCanUseTool(cs: ClaudeSession, msg: any): Promise<any> {
    const r = msg.request || {};
    const toolName = String(r.tool_name || "");
    const input = r.input ?? {};
    const toolUseID = String(r.tool_use_id || "");

    // AskUserQuestion：把问题送到远程交互桥（飞书选项卡），答案作为 updatedInput.answers 回注
    if (toolName === "AskUserQuestion" && this.deps.requestUserQuestion) {
      const questions = Array.isArray(input?.questions) ? input.questions : [];
      cs.waitingUser += 1;
      this.armWatchdog(cs);
      try {
        const answers = await this.deps.requestUserQuestion({
          agent: this.kind,
          sessionId: cs.s.id,
          cwd: cs.s.cwd,
          questions,
        });
        if (!answers) {
          return { behavior: "deny", message: "用户取消了提问，请按你的最佳判断继续，或稍后再问", interrupt: false, toolUseID };
        }
        return { behavior: "allow", updatedInput: { ...input, answers }, toolUseID };
      } catch (e: any) {
        logger.warn("[Approver][claude] AskUserQuestion 桥接失败: %s", e?.message || e);
        return { behavior: "deny", message: "提问通道异常，请按最佳判断继续", interrupt: false, toolUseID };
      } finally {
        cs.waitingUser = Math.max(0, cs.waitingUser - 1);
      }
    }

    // ExitPlanMode：计划模式请求批准，发计划卡由用户拍板
    if (toolName === "ExitPlanMode" && this.deps.approvePlan) {
      const plan = typeof input?.plan === "string" && input.plan.trim()
        ? input.plan.trim()
        : (cs.lastAssistantText.trim() || "（计划内容见上方输出）");
      cs.waitingUser += 1;
      this.armWatchdog(cs);
      try {
        const decision = await this.deps.approvePlan({
          agent: this.kind,
          sessionId: cs.s.id,
          cwd: cs.s.cwd,
          plan,
          toolUseID,
        });
        if (decision === "stop") {
          // 只出计划：计划已回调保存并转录到对话；拒绝但不中断（中断会让 CLI 报错并卡死会话，无法停止/追问）
          this.transcribe(cs, "text", plan);
          return {
            behavior: "deny",
            message: "计划已收到并保存到工作项。请结束本轮：不要再调用任何工具，简短回复一句「计划已提交」即可；用户确认前不要修改任何文件。",
            interrupt: false,
            toolUseID,
          };
        }
        if (decision === "deny") {
          return { behavior: "deny", message: "用户未批准该计划，请继续完善计划或询问用户具体想调整的地方", interrupt: false, toolUseID };
        }
        return { behavior: "allow", updatedInput: input, toolUseID };
      } catch (e: any) {
        logger.warn("[Approver][claude] 计划审批桥接失败: %s", e?.message || e);
        return { behavior: "deny", message: "计划审批通道异常，请继续完善计划", interrupt: false, toolUseID };
      } finally {
        cs.waitingUser = Math.max(0, cs.waitingUser - 1);
      }
    }

    const { summary, detail } = summarizeClaudeInput(toolName, input);
    return new Promise((resolve) => {
      // 注册挂起句柄：看门狗看 pending 续期；abort/超时由 rejectPending 统一 deny 收口
      cs.pending.set(toolUseID, { resolve, input, suggestions: r.permission_suggestions, toolUseID });
      this.deps.requestApproval({
        agent: "claude",
        sessionId: cs.s.id,
        cwd: cs.s.cwd,
        tool: toolName,
        inputSummary: summary,
        detail,
      }).then((decision: Decision) => {
        if (!cs.pending.has(toolUseID)) return; // 已被 rejectPending 收口
        cs.pending.delete(toolUseID);
        if (decision === "deny") {
          resolve({
            behavior: "deny",
            message: "已在 MengTide 梦涛（飞书）拒绝",
            interrupt: false,
            toolUseID,
          });
          return;
        }
        resolve({
          behavior: "allow",
          updatedInput: input,
          // allow_session 用 CLI 的 permission_suggestions 落成会话级规则
          updatedPermissions: decision === "allow_session" ? r.permission_suggestions : undefined,
          toolUseID,
        });
      }).catch(() => {
        // 审批通道异常：默认拒绝，别让 promise 悬挂拖死整轮
        if (!cs.pending.has(toolUseID)) return;
        cs.pending.delete(toolUseID);
        resolve({ behavior: "deny", message: "审批通道异常，默认拒绝", interrupt: false, toolUseID });
      });
    });
  }
}
