import type { AgentAdapter } from './agents/base';
import type { AgentKind, AgentSession, ImageAttachment, TranscriptEntry } from './types';
import type { Bus } from './bus';

const TRANSCRIPT_CAP = 500;

/** 托管会话管理（从 qihang-code-approver 移植）：会话表 + 转录环形缓冲 + 回合收口通知 */
export class SessionManager {
  private sessions = new Map<string, AgentSession>();
  private transcripts = new Map<string, TranscriptEntry[]>();

  constructor(
    private bus: Bus,
    /** pi 只走外部 hook 审批（无托管 adapter），故 Partial */
    private adapters: Partial<Record<AgentKind, AgentAdapter>>,
    /** 任务回合结束（prompt 收口）时回调；aborted 不回调。result 为本轮 AI 回复正文拼接，用于飞书完成卡片 */
    private onTaskDone?: (session: AgentSession, task: string, ok: boolean, durationMs: number, result?: string) => void,
  ) {}

  private adapterOf(kind: AgentKind): AgentAdapter {
    const adapter = this.adapters[kind];
    if (!adapter) throw new Error(`该 agent 类型不支持托管会话: ${kind}`);
    return adapter;
  }

  list(): AgentSession[] {
    return [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): AgentSession | undefined {
    return this.sessions.get(id);
  }

  transcript(id: string): TranscriptEntry[] {
    return this.transcripts.get(id) || [];
  }

  /** 回填历史转录（应用重启后恢复会话用）：不广播，避免把旧记录再推一遍给已加载的渲染层 */
  seedTranscript(sessionId: string, entries: TranscriptEntry[]): void {
    const list = (entries || []).map((e) => ({ ...e }));
    if (list.length > TRANSCRIPT_CAP) list.splice(0, list.length - TRANSCRIPT_CAP);
    this.transcripts.set(sessionId, list);
  }

  /**
   * 追加一条转录并向总线广播。
   * - delta=true（同 id 的流式文本/思考片段）：存储侧合并进同一条，避免刷爆环形缓冲；
   *   广播的仍是增量片段，渲染层自行拼接；
   * - 非 delta 且带 id 的条目（工具调用 started → completed/failed）：同 id 已有条目原地更新，
   *   广播 replace=true 让渲染层整体替换该条。
   */
  addTranscript(sessionId: string, entry: TranscriptEntry): void {
    let list = this.transcripts.get(sessionId);
    if (!list) {
      list = [];
      this.transcripts.set(sessionId, list);
    }

    if (entry.delta && entry.id) {
      const last = list[list.length - 1];
      if (last && last.id === entry.id && last.kind === entry.kind) {
        last.text += entry.text;
      } else {
        list.push({ ts: entry.ts, kind: entry.kind, text: entry.text, id: entry.id });
        if (list.length > TRANSCRIPT_CAP) list.splice(0, list.length - TRANSCRIPT_CAP);
      }
      this.bus.emit({ type: 'output.delta', sessionId, entry: { ...entry, delta: true } });
      return;
    }

    if (entry.id) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].id !== entry.id || list[i].kind !== entry.kind) continue;
        const merged: TranscriptEntry = {
          ...list[i],
          ...entry,
          tool: entry.tool ? { ...(list[i].tool || ({} as any)), ...entry.tool } : list[i].tool,
        };
        list[i] = merged;
        this.bus.emit({ type: 'output.delta', sessionId, entry: { ...merged, replace: true } });
        return;
      }
    }

    list.push(entry);
    if (list.length > TRANSCRIPT_CAP) list.splice(0, list.length - TRANSCRIPT_CAP);
    this.bus.emit({ type: 'output.delta', sessionId, entry });
  }

  /** adapter 直接持有 session 对象引用并原地改字段，改完回调这里同步总线 */
  updateSession(session: AgentSession): void {
    if (!this.sessions.has(session.id)) this.sessions.set(session.id, session);
    this.bus.emit({ type: 'session.updated', session });
  }

  async createSession(kind: AgentKind, cwd: string, title?: string, resume?: string, extra?: { id?: string; permissionMode?: string; model?: string }): Promise<AgentSession> {
    const session = await this.adapterOf(kind).createSession({ cwd, title, resume, ...(extra || {}) });
    this.sessions.set(session.id, session);
    this.transcripts.set(session.id, []);
    this.bus.emit({ type: 'session.started', session });
    return session;
  }

  async prompt(id: string, text: string, prefix = '任务', images?: ImageAttachment[]): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`会话不存在: ${id}`);
    const imgs = Array.isArray(images) ? images.filter((i) => i && i.data && i.mimeType) : [];
    if (!text.trim() && !imgs.length) throw new Error('任务内容为空');
    this.addTranscript(id, {
      ts: new Date().toISOString(), kind: 'system', text: `${prefix}：${text}`,
      ...(imgs.length ? { images: imgs } : {}),
    });
    // 本轮起点：之后新增的 text 转录就是这轮的 AI 回复正文
    const turnStart = this.transcripts.get(id)?.length ?? 0;
    const startedAt = Date.now();
    try {
      await this.adapterOf(session.agent).prompt(id, text, imgs.length ? imgs : undefined);
    } finally {
      // aborted 是用户主动中止，不通知；idle/failed 都通知
      if (session.status === 'idle' || session.status === 'failed') {
        const result = (this.transcripts.get(id) || [])
          .slice(turnStart)
          .filter((e) => e.kind === 'text')
          .map((e) => e.text)
          .join('\n')
          .trim();
        this.onTaskDone?.(session, text, session.status === 'idle', Date.now() - startedAt, result || undefined);
      }
    }
  }

  async abort(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`会话不存在: ${id}`);
    await this.adapterOf(session.agent).abort(id);
  }

  async disposeAll(): Promise<void> {
    for (const adapter of Object.values(this.adapters)) {
      if (adapter) await adapter.disposeAll();
    }
  }
}
