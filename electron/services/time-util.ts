/**
 * 本地时间工具（东八区口径，与 SQLite datetime('now','+8 hours') 一致）。
 * 原在 ticket-notes.ts，工单体系下线后抽出来给笔记待办 / 工作项等共用。
 */

function pad2(n: number): string { return String(n).padStart(2, '0'); }

/**
 * epoch 毫秒 → 「YYYY-MM-DD HH:mm:ss」（东八区）。
 * 用 UTC getter + 固定 +8h 换算：不依赖本机时区，也不像旧代码那样「Date.now()+8h 后再用本地 getter」
 * （本机在东八区时会把时间多加 8 小时）。
 */
export function formatLocal(ts: number, withSeconds = true): string {
  const d = new Date((Number(ts) || Date.now()) + 8 * 3600 * 1000);
  const base = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  return withSeconds ? `${base}:${pad2(d.getUTCSeconds())}` : base;
}

/** 当前东八区时间串（YYYY-MM-DD HH:mm:ss） */
export function nowLocal(withSeconds = true): string {
  return formatLocal(Date.now(), withSeconds);
}

/** 「YYYY-MM-DD HH:mm[:ss]」东八区时间串 → epoch 毫秒；解析失败返回 0 */
export function parseLocal(s: string): number {
  const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0) - 8, Number(m[5] || 0), Number(m[6] || 0));
}

/** 归一成完整的「YYYY-MM-DD HH:mm:ss」（纯日期/缺秒返回空串：视为旧格式，不覆盖已有时间戳） */
export function fullStamp(s: string): string {
  const v = String(s || '').trim().replace(/\s+/g, ' ');
  const m = v.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return '';
  return `${m[1]} ${m[2]}:${m[3]}:${m[4] || '00'}`;
}
