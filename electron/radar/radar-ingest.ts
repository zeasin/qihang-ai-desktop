/**
 * 雷达 ingest 引擎：源 → 本地 SQLite 正本。
 * 语义与 v2 HubSync 一致（指纹对比 + seq 增量 + delta/full 两态 + 冻结/排除成本开关）。
 * 本地库是唯一正本、唯一权威游标（同事务随数据前进，崩溃安全）。
 * 与实时监控通道完全独立（monitor loop 不依赖本引擎节奏）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { RadarDb } from './radar-db';
import { FingerprintStore } from './fingerprint-store';
import { isExcluded, radarDataDir, radarStatusFile, type RadarConfig } from './radar-config';
import type { HubCollector, SerializedMessage, SessionInfo } from './types';

const LOG = (msg: string, ...args: any[]) => console.log('[RADAR-INGEST]', msg, ...args);
/** 正文单条上限（200KB）：防个别超长消息把库撑爆 */
const MAX_CONTENT = 200 * 1024;
/** 单个工具字段（args / result）上限 */
const MAX_TOOL_FIELD = 2 * 1024;
/**
 * 思维链单条上限（默认 16KB）。实测（2026-12-14，全量 102,161 条消息）：
 * thinking 合计 160.0 MiB（49,816 条非空），超 8KB 的 3,429 条、超 16KB 的 1,445 条、超 64KB 的 269 条；
 * 单条最大 263 KB（>200KB 的 0 条，200KB 上限生效）——
 * 绝大多数思维链很短，超长的是少数（长推理 / 大段代码推演），截掉尾部对「AI 干了什么」的提炼无影响。
 */
const DEFAULT_MAX_THINKING = 16 * 1024;
/**
 * 一条消息里工具调用（args + result）的总量上限（默认 16KB）。
 * 只限单字段不够：一条消息可能挂十几个工具，累加后实测单条可达 2.37 MiB（qoder）。
 * 实测 tools_json 合计 196.5 MiB（69,116 条非空），超 16KB 的 1,319 条、超 200KB 的 47 条。
 */
const DEFAULT_MAX_TOOLS = 16 * 1024;
/** 消息数不变但源时间变化时，只重刷末尾 N 条（seq 按过滤空消息后的编号规则计算） */
const TAIL_REFRESH_MESSAGES = 6;
/**
 * 存档扫描宽限期（7 天）：手动存档后的会话仍继续扫描（resume 的新一轮工作可见、可生成新摘要），
 * 超过宽限期彻底停扫——连元数据同步都跳过，每轮只剩列表枚举 + 内存指纹比对的开销。
 */
const ARCHIVE_SCAN_GRACE_MS = 7 * 86_400_000;

export interface ToolStat {
  tool: string;
  listed: number;
  excluded: number;
  written: number;
  /** 本轮有新内容写库的会话 id（主进程摘要编排器据此即时触发实时滚动摘要） */
  writtenIds: string[];
  missing: number;
  autoFrozen: number;
  error: string;
  /** 源存储存在性：false 时本轮完全跳过该工具（工具未安装或路径配置无效） */
  installed: boolean;
  /** 实际使用的源路径（未安装时为首个候选路径，作 UI 提示） */
  sourcePath: string;
}

export interface RoundStat {
  startedAt: number;
  finishedAt: number;
  reason: string;
  tools: ToolStat[];
}

/**
 * ingest loop（默认 60s；monitor 探到 dirty 可提前触发）。
 * 每轮：全量列举 → 元数据 upsert → 指纹对比变更的会话按 seq 增量写本地
 * → 源库消失打标 → 自动老化冻结。指纹只在本地写入成功后前进。
 */
export class RadarIngestLoop {
  private running = false;
  private started = false;
  private roundTimer: NodeJS.Timeout | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private lastRound: RoundStat | null = null;
  private lastRoundEnd = 0;
  private dirtyTimer: NodeJS.Timeout | null = null;
  /** 每轮结束回调（工作线程上报用） */
  onRound: ((stat: RoundStat) => void) | null = null;
  /** 各工具上一轮的安装状态（未安装跳过的日志只在状态变化时打一条，防每轮刷屏） */
  private lastInstalled = new Map<string, boolean>();

  constructor(
    private readonly db: RadarDb,
    private readonly fingerprints: FingerprintStore,
    private readonly collectors: HubCollector[],
    private readonly cfg: RadarConfig,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.repairTraeAssistantMessages();
    this.firstTimer = setTimeout(() => { void this.syncNow('first'); }, 15_000);
    this.roundTimer = setInterval(() => { void this.syncNow('interval'); }, this.cfg.syncIntervalMs);
    LOG(`scheduler started (first round in 15s, then every ${this.cfg.syncIntervalMs / 1000}s)`);
  }

  /**
   * 一次性修复（2026-12-16）：Trae 更新后 history_v2 把 assistant 快照挂到 assistant 消息自身 ID 下
   * （旧版挂在触发它的用户消息 ID 下），旧解析只按 reply_to_message_id 取 → AI 回答全部为空被丢弃
   * （user 消息正常，表现为会话里"没有 AI 的回答"，日报"昨日结果"缺失）。
   * 解析端已双键兼容（trae-db-worker mergeHistoryRows）；这里把「本地只有 user 没有 assistant 消息」的
   * 未冻结 trae 会话指纹归零，下一轮按 full 重建（applyMessages full 分支会删掉旧消息行重插）。
   * 标记文件防重复执行，成功后写入 radar 数据目录。
   */
  private repairTraeAssistantMessages(): void {
    const marker = path.join(radarDataDir(), '.trae-assistant-repair-v1');
    if (fs.existsSync(marker)) return;
    try {
      const rows = this.db.conn.prepare(`
        SELECT s.tool, s.session_id FROM radar_session s
        WHERE s.tool = 'trae' AND s.frozen = 0
          AND EXISTS (SELECT 1 FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id AND m.role = 'user')
          AND NOT EXISTS (SELECT 1 FROM radar_message m WHERE m.tool = s.tool AND m.session_id = s.session_id AND m.role = 'assistant')
      `).all() as any[];
      for (const r of rows) {
        this.fingerprints.set(String(r.tool), String(r.session_id), { sourceUpdatedAt: 0, messageCount: 0, lastSyncedSeq: 0 });
      }
      fs.writeFileSync(marker, new Date().toISOString(), 'utf-8');
      LOG(`trae assistant repair: zeroed ${rows.length} fingerprint(s), full rebuild queued`);
    } catch (e: any) {
      LOG('trae assistant repair skipped:', String(e?.message || e));
    }
  }

  stop(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.roundTimer) clearInterval(this.roundTimer);
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
    this.firstTimer = this.roundTimer = this.dirtyTimer = null;
    this.started = false;
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** monitor 探到源库变化时提前触发（防抖：15s 内不重复），不阻塞监控 */
  markDirty(tool: string): void {
    if (!this.started || this.running) return;
    if (Date.now() - this.lastRoundEnd < 15_000) return;
    if (this.dirtyTimer) return;
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = null;
      void this.syncNow(`dirty:${tool}`);
    }, 2_000);
  }

  /** 手动触发一轮 */
  async syncNow(reason = 'manual'): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      await this.runRound(reason);
    } catch (e: any) {
      LOG('round error:', String(e?.message || e));
    } finally {
      this.running = false;
      this.lastRoundEnd = Date.now();
    }
    return true;
  }

  get lastRoundStat(): RoundStat | null {
    return this.lastRound;
  }

  private async runRound(reason: string): Promise<void> {
    const startedAt = Date.now();
    const stats: ToolStat[] = [];
    this.lastRound = { startedAt, finishedAt: startedAt, reason, tools: stats };

    const frozenSet = this.db.frozenIds();
    // 存档宽限期：超期会话彻底停扫；宽限期内（含刚存档）照常扫描
    const staleFrozen = this.db.staleFrozenIds(ARCHIVE_SCAN_GRACE_MS);

    for (const collector of this.collectors) {
      const stat: ToolStat = {
        tool: collector.tool, listed: 0, excluded: 0, written: 0, writtenIds: [], missing: 0, autoFrozen: 0, error: '',
        installed: true, sourcePath: '',
      };
      stats.push(stat);
      // 未安装检测：sourceStatus 只做 existsSync 级检查。未安装时本轮完全跳过
      // （不 listAll / 不 loadMessages），且只在状态变化时打一条日志，避免每轮刷屏。
      const st = collector.sourceStatus?.();
      if (st) {
        stat.installed = st.installed;
        stat.sourcePath = st.path;
      }
      if (!stat.installed) {
        if (this.lastInstalled.get(collector.tool) !== false) {
          LOG(`${collector.tool} 未安装（源路径 ${stat.sourcePath || '未知'}），本轮起跳过采集`);
        }
        this.lastInstalled.set(collector.tool, false);
        continue;
      }
      if (this.lastInstalled.get(collector.tool) === false) {
        LOG(`${collector.tool} 源已就绪（${stat.sourcePath}），恢复采集`);
      }
      this.lastInstalled.set(collector.tool, true);
      try {
        const listed = await collector.listAll();
        const sessions = listed
          .filter((s) => !!s.id)
          .map((info) => ({
            info,
            updatedAtMs: Date.parse(info.updatedAt || info.createdAt) || 0,
            excluded: isExcluded(info.projectDir || '', this.cfg.excludeProjects),
          }));
        stat.listed = sessions.length;
        stat.excluded = sessions.filter((s) => s.excluded).length;

        // 1) 元数据 upsert（排除的目录不采集；存档超宽限期的不再维护）
        const metas = sessions
          .filter((s) => !s.excluded && !staleFrozen.has(`${collector.tool}/${s.info.id}`))
          .map((s) => ({
            tool: collector.tool,
            sessionId: s.info.id,
            projectDir: s.info.projectDir || '',
            title: s.info.label || '',
            titleSource: s.info.labelSource || '',
            messageCount: s.info.messageCount || 0,
            sourceUpdatedAt: s.updatedAtMs,
            sourceCreatedAt: Date.parse(s.info.createdAt) || 0,
          }));
        this.db.upsertSessionMeta(metas);

        // 2) 变更检测 → delta/full 写本地（排除的、存档超宽限期的跳过；
        //    宽限期内的存档会话照常扫描，resume 的新一轮工作可见）
        // 会话间让出事件循环，避免长同步解析饿死同线程的探针/消息
        let writeErrors = 0;
        let firstError = '';
        for (const s of sessions) {
          if (s.excluded || staleFrozen.has(`${collector.tool}/${s.info.id}`)) continue;
          try {
            const outcome = await this.syncSession(collector, s.info, s.updatedAtMs);
            if (outcome === 'written') {
              stat.written += 1;
              stat.writtenIds.push(s.info.id);
              // 写完立刻重算价值分：主进程摘要编排器收到本轮回报就按最新分过门槛，不用等 idle 才打分
              try { this.db.saveValueScore(collector.tool, s.info.id, this.db.computeValueScore(collector.tool, s.info.id)); } catch { /* 打分失败不影响采集 */ }
            }
          } catch (e: any) {
            writeErrors += 1;
            if (!firstError) firstError = `${s.info.id.slice(0, 24)}: ${String(e?.message || e).slice(0, 160)}`;
            LOG(`${collector.tool}/${s.info.id} ingest failed:`, String(e?.message || e).slice(0, 120));
          }
          await new Promise((r) => setImmediate(r));
        }
        if (writeErrors) stat.error = `${writeErrors} 个会话写库失败; 首个: ${firstError}`;

        // 3) 源库消失检测：采集过但本轮没列到的（排除的也参与消失判定）
        const listedIds = new Set(sessions.map((s) => s.info.id));
        const missing = [...this.fingerprints.ids(collector.tool)].filter((id) => !listedIds.has(id));
        if (missing.length) {
          this.db.markMissing(collector.tool, missing);
          stat.missing = missing.length;
        }

        // 4) 自动老化：已采集、非冻结、超过 N 天没动静 → 冻结（0 = 关闭）
        if (this.cfg.autoFreezeDays > 0) {
          const cutoff = Date.now() - this.cfg.autoFreezeDays * 86_400_000;
          const stale = sessions
            .filter((s) => !s.excluded
              && s.updatedAtMs > 0
              && s.updatedAtMs < cutoff
              && !frozenSet.has(`${collector.tool}/${s.info.id}`)
              && this.fingerprints.get(collector.tool, s.info.id))
            .map((s) => s.info.id);
          if (stale.length) {
            this.db.setFrozen(collector.tool, stale, true, 'auto-age');
            stat.autoFrozen = stale.length;
          }
        }
      } catch (e: any) {
        stat.error = String(e?.message || e).slice(0, 200);
        LOG(`${collector.tool} round error:`, stat.error);
      }
    }

    this.finishRound();
    LOG(`round(${reason}) done:`, JSON.stringify(stats));
  }

  private finishRound(): void {
    if (this.lastRound) {
      this.lastRound.finishedAt = Date.now();
      try {
        fs.writeFileSync(radarStatusFile(), JSON.stringify(this.lastRound, null, 2), 'utf-8');
      } catch { /* 状态文件写失败无所谓 */ }
      try { this.onRound?.(this.lastRound); } catch { /* 回调异常不影响采集 */ }
    }
  }

  /** 单会话增量决策与写库，返回写入结果 */
  private async syncSession(
    collector: HubCollector,
    info: SessionInfo,
    updatedAtMs: number,
  ): Promise<'written' | 'skipped'> {
    const tool = collector.tool;
    const sessionId = info.id;

    // 本地指纹优先；指纹丢失时凭本地权威游标续传
    let fp = this.fingerprints.get(tool, sessionId);
    if (!fp) {
      const local = this.db.sessionState(tool, sessionId);
      if (local && local.lastSyncedSeq > 0) {
        fp = { sourceUpdatedAt: local.sourceUpdatedAt, messageCount: local.messageCount, lastSyncedSeq: local.lastSyncedSeq };
      }
    }

    let messages: SerializedMessage[] | null = null;
    const load = async (): Promise<SerializedMessage[]> => {
      if (!messages) messages = await collector.loadMessages(info);
      return messages!;
    };

    const advance = (syncedSeq: number, totalCount: number) => {
      this.fingerprints.set(tool, sessionId, {
        sourceUpdatedAt: updatedAtMs, messageCount: totalCount, lastSyncedSeq: syncedSeq,
      });
    };

    // 源更新时间没变（且已有指纹）→ 跳过；例外：本地标题为空而源里有标题时，补写一次（标题提取规则升级后回填）
    if (fp && updatedAtMs === fp.sourceUpdatedAt) {
      const st = this.db.sessionState(tool, sessionId);
      if (!info.label || st?.title) return 'skipped';
    }

    let mode: 'delta' | 'full';
    let fromSeq = 0;
    if (!fp) {
      mode = 'full';
    } else if (fp.lastSyncedSeq > 0 && fp.messageCount > 0) {
      const localSeq = this.db.sessionState(tool, sessionId)?.lastSyncedSeq ?? fp.lastSyncedSeq;
      const loaded = await load();
      const totalCount = normalizedCount(loaded);
      if (totalCount < fp.messageCount) {
        // 源消息减少（重解析/撤回）→ 全量重写：按源头现状覆盖同序号的消息；
        // 本地多出的消息不删（2026-12-19 用户决策：只增不删）
        mode = 'full';
      } else if (totalCount > Math.max(fp.messageCount, localSeq)) {
        mode = 'delta';
        fromSeq = localSeq;
      } else {
        // 消息数没变（或新增有效消息数仍小于历史 seq 空洞）但源更新时间变了：
        // 流式输出更新同一条消息、标题/元信息写入等。旧逻辑这里走 full：
        // DELETE + 重插整会话全部消息并重建 FTS，长会话每次源写入都重写几百上千行，
        // 是采集轮次长达 20 分钟、WAL 暴涨的主要原因。
        // 这里只重刷末尾若干条；若存在 seq > localSeq 的新原始消息，则从 localSeq 起
        // 把新增部分一并纳入（seq 含被过滤的空消息，可能远大于有效消息数）。
        mode = 'delta';
        const tailSeq = tailRefreshFromSeq(loaded, TAIL_REFRESH_MESSAGES);
        fromSeq = Math.min(localSeq, tailSeq);
      }
    } else {
      mode = 'full';
    }

    const loaded = await load();
    const pack = buildPack(info, loaded, updatedAtMs, mode, fromSeq, {
      thinking: this.cfg.maxThinkingBytes,
      tools: this.cfg.maxToolsBytes,
    });
    this.db.applyMessages({
      tool,
      sessionId: pack.sessionId,
      projectDir: pack.projectDir,
      title: pack.title,
      titleSource: info.labelSource || '',
      mode: pack.mode,
      lastSyncedSeq: pack.lastSyncedSeq ?? 0,
      messageCount: pack.messageCount ?? 0,
      sourceUpdatedAt: pack.sourceUpdatedAt ?? 0,
      sourceCreatedAt: pack.sourceCreatedAt ?? 0,
      messages: pack.messages,
    });
    advance(pack.lastSyncedSeq ?? 0, pack.messageCount ?? 0);
    return 'written';
  }
}

function normalizedCount(messages: SerializedMessage[]): number {
  return messages.filter((m) => m.content || m.thinking || m.tools?.length).length;
}

/** 末尾刷新起点（seq 为原始消息的 1-based 序号，空消息也占号，与 buildPack 一致） */
function tailRefreshFromSeq(messages: SerializedMessage[], tail: number): number {
  const validSeqs: number[] = [];
  messages.forEach((m, i) => {
    if (m.content || m.thinking || m.tools?.length) validSeqs.push(i + 1);
  });
  if (validSeqs.length <= tail) return 0;
  // 返回倒数第 tail+1 条有效消息的 seq，buildPack 取 seq > fromSeq，正好重刷末尾 tail 条
  return validSeqs[validSeqs.length - tail - 1];
}

/** 截断后组装写库包；seq 先按解析序号编号、再过滤空消息（空消息占号被滤掉，seq 存在空位；delta/full 编号规则一致，delta 靠 seq 对齐） */
function buildPack(
  s: SessionInfo,
  messages: SerializedMessage[],
  updatedAtMs: number,
  mode: 'delta' | 'full',
  fromSeq: number,
  limits: { thinking: number; tools: number },
) {
  const all = messages
    .map((m, i) => ({
      seq: i + 1,
      role: m.role,
      content: truncate(m.content, MAX_CONTENT),
      thinking: truncate(m.thinking, limits.thinking),
      toolsJson: m.tools?.length
        ? truncate(JSON.stringify(m.tools.map((t) => ({
            name: t.name || '',
            args: truncate(t.args, MAX_TOOL_FIELD),
            result: truncate(t.result, MAX_TOOL_FIELD),
            status: t.status || '',
          }))), limits.tools)
        : '',
      ts: m.timestamp,
    }))
    .filter((m) => m.content || m.thinking || m.toolsJson);
  const selected = mode === 'delta' ? all.filter((m) => m.seq > fromSeq) : all;
  const maxSeq = all.length ? all[all.length - 1].seq : 0;
  return {
    sessionId: s.id,
    projectDir: s.projectDir || '',
    title: s.label || '',
    messageCount: all.length,
    sourceUpdatedAt: updatedAtMs,
    sourceCreatedAt: Date.parse(s.createdAt) || 0,
    mode,
    lastSyncedSeq: maxSeq,
    messages: selected,
  };
}

function truncate(s: string | undefined, max: number): string {
  if (!s) return '';
  return s.length <= max ? s : s.slice(0, max);
}
