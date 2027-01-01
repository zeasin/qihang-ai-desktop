/**
 * 摘要流水线的雷达宿主抽象（digest-host）。
 *
 * radar-digest / radar-note-save / radar-project-memory 原先直接 import 主进程的 agentRadar 单例；
 * 为了让这些重活能搬进后台 worker 线程执行，这里把对雷达数据层的依赖收敛成一个可替换的宿主接口：
 *   - 主进程 / 测试环境：默认委托给本进程的 agentRadar（测试里 agent-radar 被内存桩替换，行为不变）；
 *   - digest worker：worker 入口在启动时 setDigestHost(自己实现的宿主)——
 *     读操作直接走只读 RadarDb 连接（WAL 并发读安全），写操作经 RPC 回主进程交给 radar worker 串行写库。
 */
import { agentRadar } from '../services/agent-radar';

export interface DigestHost {
  isEnabled(): boolean;
  isRunning(): boolean;
  onStateEvents(fn: (events: any[]) => void): () => void;
  onRound(fn: (stat: any) => void): () => void;
  sessionInfo(tool: string, sessionId: string): any;
  getDigestMessages(tool: string, sessionId: string): any[];
  listRounds(tool: string, sessionId: string): any[];
  replaceRounds(tool: string, sessionId: string, rounds: any[]): Promise<void>;
  saveSummarySync(tool: string, sessionId: string, summary: string, msgCount: number, category?: string, summaryAt?: number, model?: string): Promise<void>;
  saveDigestMark(tool: string, sessionId: string, mark: string): Promise<void>;
  saveArchiveSnapshotSync(tool: string, sessionId: string, summary: string, msgCount: number): Promise<void>;
  saveArchiveSnapshot(tool: string, sessionId: string, summary: string, msgCount: number): any;
  insertRound(tool: string, sessionId: string, fromMsg: number, toMsg: number, summary: string, reason: string, closedAt?: number): any;
  latestRound(tool: string, sessionId: string): { summary: string; toMsg: number } | null;
  lastRoundPoint(tool: string, sessionId: string): number;
  dialogueStats(tool: string, sessionId: string, coveredSeq: number): { total: number; covered: number; userTotal: number };
  firstUserMessage(tool: string, sessionId: string): string;
  updateTitle(tool: string, sessionId: string, title: string, source?: string): any;
  getNoteSyncMark(tool: string, sessionId: string): string;
  saveNoteSyncMark(tool: string, sessionId: string, mark: string): any;
  sessionsNeedingSummary(minScore?: number, limit?: number): any[];
  sessionsWithUnclosedRounds(minScore?: number, limit?: number, windowMs?: number): any[];
  sessionsNeedingRollingRefresh(minScore?: number, minAgeMs?: number, limit?: number): any[];
  sessionsNeedingRecentRealtime(minScore?: number, sinceMs?: number, minAgeMs?: number, limit?: number): any[];
  summaries(opts: any): any;
  sessionsForDigestAll(minScore?: number, limit?: number, offset?: number): any[];
  radarSnapshotJson(): string | null | Promise<string | null>;
  projectSessionCards(minScore?: number, opts?: any): Map<string, { projectDir: string; rounds: any[] }>;
  getProjectMemory(projectKey: string): any;
  saveProjectMemory(projectKey: string, projectDir: string, roundCount: number, maxClosedAt: number): any;
  latestRoundPerProject(minScore?: number, limit?: number): any[];
  recentSessionCards(windowMs: number, limit?: number): any[];
  findSessionByTag(tool: string, tag: string): { sessionId: string; summary: string } | null;
  importSessionNotes(entries: any[], seenKeys?: string[]): any;
}

let override: DigestHost | null = null;

/** worker 入口调用：替换宿主实现；传 null 恢复默认（主进程 agentRadar） */
export function setDigestHost(host: DigestHost | null): void {
  override = host;
}

const d = agentRadar as any;

/** 默认宿主：委托给主进程 agentRadar（保持测试桩与主进程旧行为不变） */
const defaultHost: DigestHost = {
  isEnabled: () => d.isEnabled(),
  isRunning: () => d.isRunning(),
  onStateEvents: (fn) => d.onStateEvents(fn),
  onRound: (fn) => d.onRound(fn),
  sessionInfo: (t, s) => d.sessionInfo(t, s),
  getDigestMessages: (t, s) => d.getDigestMessages(t, s),
  listRounds: (t, s) => d.listRounds(t, s),
  replaceRounds: (t, s, r) => d.replaceRounds(t, s, r),
  saveSummarySync: (t, s, sum, n, cat, at, model) => d.saveSummarySync(t, s, sum, n, cat, at, model),
  saveDigestMark: (t, s, m) => d.saveDigestMark(t, s, m),
  saveArchiveSnapshotSync: (t, s, sum, n) => d.saveArchiveSnapshotSync(t, s, sum, n),
  saveArchiveSnapshot: (t, s, sum, n) => d.saveArchiveSnapshot(t, s, sum, n),
  insertRound: (t, s, f, to, sum, r, c) => d.insertRound(t, s, f, to, sum, r, c),
  latestRound: (t, s) => d.latestRound(t, s),
  lastRoundPoint: (t, s) => d.lastRoundPoint(t, s),
  dialogueStats: (t, s, c) => d.dialogueStats(t, s, c),
  firstUserMessage: (t, s) => d.firstUserMessage(t, s),
  updateTitle: (t, s, title, src) => d.updateTitle(t, s, title, src),
  getNoteSyncMark: (t, s) => d.getNoteSyncMark(t, s),
  saveNoteSyncMark: (t, s, m) => d.saveNoteSyncMark(t, s, m),
  sessionsNeedingSummary: (m, l) => d.sessionsNeedingSummary(m, l),
  sessionsWithUnclosedRounds: (m, l, w) => d.sessionsWithUnclosedRounds(m, l, w),
  sessionsNeedingRollingRefresh: (m, a, l) => d.sessionsNeedingRollingRefresh(m, a, l),
  sessionsNeedingRecentRealtime: (m, since, a, l) => d.sessionsNeedingRecentRealtime(m, since, a, l),
  summaries: (o) => d.summaries(o),
  sessionsForDigestAll: (m, l, o) => d.sessionsForDigestAll(m, l, o),
  radarSnapshotJson: () => d.radarSnapshotJson(),
  projectSessionCards: (m, o) => d.projectSessionCards(m, o),
  getProjectMemory: (k) => d.getProjectMemory(k),
  saveProjectMemory: (k, dir, rc, max) => d.saveProjectMemory(k, dir, rc, max),
  latestRoundPerProject: (m, l) => d.latestRoundPerProject(m, l),
  recentSessionCards: (w, l) => d.recentSessionCards(w, l),
  findSessionByTag: (t, tag) => d.findSessionByTag(t, tag),
  importSessionNotes: (entries, seen) => d.importSessionNotes(entries, seen),
};

/** 代理对象：优先走 worker 注入的宿主，否则用默认宿主 */
export const digestHost: DigestHost = new Proxy({} as DigestHost, {
  get(_t, prop: keyof DigestHost) {
    const h = override || defaultHost;
    const v = (h as any)[prop];
    return typeof v === 'function' ? v.bind(h) : v;
  },
});
