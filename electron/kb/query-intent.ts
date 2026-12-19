/**
 * 速查意图解析（query-intent.ts）—— 把一句自然语言问题拆成「项目 / 时间范围 / 关键词 / 查询模式」。
 *
 * 纯规则、零 AI、不依赖 electron / 数据库（项目清单与词频统计由调用方注入），毫秒级：
 *   - 时间范围：「最近一个月 / 近 7 天 / 昨天 / 本周 / 上个月 / 12月15日 / 12月1日到12月10日 …」→ [since, until)
 *   - 项目：问题里的名字命中已知项目（目录 basename）→ 项目过滤；同一项目的多平台路径由检索层合并
 *   - 关键词：剥掉项目名、时间词、虚词与「做了什么」类盘点用语后剩下的实质词
 *   - 模式：没有实质关键词 → browse（按项目+时间盘点工作内容）；有关键词 → search（范围内做关键词检索）
 *
 * 背景（2026-12-19）：此前「qihang-erp-pro最近一个月改了什么」被整串当关键词硬搜——拆词得到
 * 「最近/近一/一个/个月/月改」全是噪音，项目与时间都没生效，结果混入其他项目、AI 回答「没有记录」。
 */

export interface KnownProject {
  /** 项目名 = 目录 basename（保留库里最常见的写法） */
  name: string;
  sessions: number;
  /** 临时 / 探针目录里的伪项目：下拉里不列，模糊匹配不认（用户原样打出来仍然可以精确命中） */
  junk?: boolean;
}

export interface QueryRange {
  /** 起始（含），epoch ms */
  since: number;
  /** 结束（不含），epoch ms；开放区间（最近 N 天）为当前时刻 */
  until: number;
  /** 用户可读的说法：「最近一个月」「昨天」「12月15日」 */
  label: string;
  /** 命中的预设 id（与 RANGE_PRESETS 对应），筛选 chip 下拉用它回显 */
  preset?: string;
  /** 不是用户明说、按默认补的（如「最近做了什么」没给时长 → 默认 7 天） */
  inferred?: boolean;
}

export interface ProjectMatch {
  /** 规范项目名（精确命中 = 已知项目名；模糊命中 = 用户原话） */
  name: string;
  /** 是否精确等于某个已知项目名 */
  exact: boolean;
  /** 命中的全部项目名（精确命中 1 个；模糊命中可能多个） */
  matched: string[];
}

export interface QueryIntent {
  project: ProjectMatch | null;
  range: QueryRange | null;
  keywords: string[];
  mode: 'browse' | 'search';
  /** 问题带盘点用语（做了什么/改动/进展…），AI 汇总走「回顾归纳」口径 */
  review: boolean;
  /** 剥掉项目名、时间词、虚词后的剩余文本（排查解析结果用） */
  rest: string;
}

// ========== 时间范围 ==========

export const RANGE_PRESETS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'today', label: '今天' },
  { id: 'yesterday', label: '昨天' },
  { id: '7d', label: '最近 7 天' },
  { id: '30d', label: '最近 30 天' },
  { id: '1m', label: '最近一个月' },
  { id: '3m', label: '最近三个月' },
  { id: 'thisWeek', label: '本周' },
  { id: 'lastWeek', label: '上周' },
  { id: 'thisMonth', label: '本月' },
  { id: 'lastMonth', label: '上月' },
  { id: 'thisYear', label: '今年' },
];

function startOfDay(d: Date): Date { const x = new Date(d.getTime()); x.setHours(0, 0, 0, 0); return x; }
function addDays(d: Date, n: number): Date { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
function addMonths(d: Date, n: number): Date {
  const x = new Date(d.getTime());
  const day = x.getDate();
  x.setDate(1);
  x.setMonth(x.getMonth() + n);
  const lastDay = new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate();
  x.setDate(Math.min(day, lastDay));
  return x;
}
/** 周一为一周起点 */
function startOfWeek(d: Date): Date { return addDays(startOfDay(d), -((d.getDay() + 6) % 7)); }
function startOfMonth(d: Date): Date { return new Date(d.getFullYear(), d.getMonth(), 1); }
function startOfQuarter(d: Date): Date { return new Date(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1); }
function startOfYear(d: Date): Date { return new Date(d.getFullYear(), 0, 1); }

/** 预设 → 时间范围；不认识的 id 返回 null */
export function resolveRangePreset(id: string, now: Date = new Date()): QueryRange | null {
  const t = now.getTime();
  const open = (since: number, preset: string, label: string): QueryRange => ({ since, until: t, preset, label });
  switch (id) {
    case 'today': return open(startOfDay(now).getTime(), id, '今天');
    case 'yesterday': return { since: addDays(startOfDay(now), -1).getTime(), until: startOfDay(now).getTime(), preset: id, label: '昨天' };
    case '7d': return open(addDays(startOfDay(now), -6).getTime(), id, '最近 7 天');
    case '30d': return open(addDays(startOfDay(now), -29).getTime(), id, '最近 30 天');
    case '1m': return open(startOfDay(addMonths(now, -1)).getTime(), id, '最近一个月');
    case '3m': return open(startOfDay(addMonths(now, -3)).getTime(), id, '最近三个月');
    case '6m': return open(startOfDay(addMonths(now, -6)).getTime(), id, '最近半年');
    case 'thisWeek': return open(startOfWeek(now).getTime(), id, '本周');
    case 'lastWeek': return { since: startOfWeek(addDays(now, -7)).getTime(), until: startOfWeek(now).getTime(), preset: id, label: '上周' };
    case 'thisMonth': return open(startOfMonth(now).getTime(), id, '本月');
    case 'lastMonth': return { since: startOfMonth(addMonths(now, -1)).getTime(), until: startOfMonth(now).getTime(), preset: id, label: '上月' };
    case 'thisQuarter': return open(startOfQuarter(now).getTime(), id, '本季度');
    case 'thisYear': return open(startOfYear(now).getTime(), id, '今年');
    default: return null;
  }
}

/** 范围的可读跨度：「11-19 ~ 12-19」；跨年时带年份 */
export function rangeSpanLabel(r: { since: number; until: number }): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const a = new Date(r.since);
  // until 落在自然日 0 点（整天区间）→ 显示到前一天
  const end = new Date(r.until);
  if (r.until > r.since && end.getHours() === 0 && end.getMinutes() === 0 && end.getSeconds() === 0 && end.getMilliseconds() === 0) {
    end.setTime(r.until - 1);
  }
  const fmt = (d: Date) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return a.getFullYear() === end.getFullYear()
    ? `${fmt(a)} ~ ${fmt(end)}`
    : `${a.getFullYear()}-${fmt(a)} ~ ${end.getFullYear()}-${fmt(end)}`;
}

const CN_DIGIT: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 中文/阿拉伯数字 → 数值；「半」= 0.5（最近半年） */
function parseNum(s: string): number | null {
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s === '半') return 0.5;
  if (s === '十') return 10;
  const tens = s.match(/^([一二两三四五六七八九])?十([一二三四五六七八九])?$/);
  if (tens) {
    const t = tens[1] ? CN_DIGIT[tens[1]] : 1;
    const o = tens[2] ? CN_DIGIT[tens[2]] : 0;
    return t * 10 + o;
  }
  if (s.length === 1 && CN_DIGIT[s]) return CN_DIGIT[s];
  return null;
}

type Unit = 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

function toUnit(u: string): Unit | null {
  if (u === '小时') return 'hour';
  if (u === '天' || u === '日') return 'day';
  if (u === '周' || u === '星期' || u === '礼拜') return 'week';
  if (u === '月' || u === '个月') return 'month';
  if (u === '季度') return 'quarter';
  if (u === '年') return 'year';
  return null;
}

/** 往前推 N 个单位（「N天前」= 那天） */
function shiftByUnit(d: Date, n: number, unit: Unit): Date {
  switch (unit) {
    case 'hour': return new Date(d.getTime() - n * 3_600_000);
    case 'day': return addDays(d, -Math.round(n));
    case 'week': return addDays(d, -Math.round(n * 7));
    case 'month': return addMonths(d, -Math.round(n));
    case 'quarter': return addMonths(d, -Math.round(n * 3));
    case 'year': return addMonths(d, -Math.round(n * 12));
  }
}

/** 「最近 N 天/周」含今天：往前数 N-1 个整天；月/季度/年按日历往前推 */
function lastN(now: Date, numStr: string, unitStr: string, label: string): QueryRange | null {
  const n = parseNum(numStr);
  const unit = toUnit(unitStr);
  if (!n || n <= 0 || !unit) return null;
  // 「最近一个月 / 三个月 / 半年 / 7 天 / 30 天」对上预设，chip 下拉能回显
  let preset: string | undefined;
  if (unit === 'day' && n === 7) preset = '7d';
  else if (unit === 'day' && n === 30) preset = '30d';
  else if (unit === 'month' && n === 1) preset = '1m';
  else if (unit === 'month' && n === 3) preset = '3m';
  else if (unit === 'month' && n === 6) preset = '6m';
  const base: QueryRange = { since: 0, until: now.getTime(), label, preset };
  if (unit === 'hour') return { ...base, since: now.getTime() - Math.round(n * 3_600_000) };
  if (unit === 'day') return { ...base, since: addDays(startOfDay(now), -(Math.round(n) - 1)).getTime() };
  if (unit === 'week') return { ...base, since: addDays(startOfDay(now), -(Math.round(n * 7) - 1)).getTime() };
  return { ...base, since: startOfDay(shiftByUnit(now, n, unit)).getTime() };
}

/** 某个自然日 [0点, 次日0点)，今天则截止到当前时刻；未来日期返回 null */
function wholeDay(d: Date, now: Date, label: string, preset?: string): QueryRange | null {
  const since = startOfDay(d).getTime();
  if (since > now.getTime()) return null;
  return { since, until: Math.min(addDays(startOfDay(d), 1).getTime(), now.getTime()), label, preset };
}

/** 某年某月某日（校验 2月30日 这类非法日期与未来日期） */
function calendarDay(y: number, mo: number, d: number, now: Date, label: string): QueryRange | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const t = new Date(y, mo - 1, d);
  if (t.getMonth() !== mo - 1 || t.getDate() !== d) return null;
  return wholeDay(t, now, label);
}

/** 某年某月整个月 */
function calendarMonth(y: number, mo: number, now: Date, label: string, preset?: string): QueryRange | null {
  if (mo < 1 || mo > 12) return null;
  const since = new Date(y, mo - 1, 1).getTime();
  if (since > now.getTime()) return null;
  return { since, until: Math.min(new Date(y, mo, 1).getTime(), now.getTime()), label, preset };
}

const WEEKDAY: Record<string, number> = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };

const NUM = '(\\d+(?:\\.\\d+)?|[一二两三四五六七八九十半]+)';
const UNIT_RE = '(小时|个月|季度|天|日|周|星期|礼拜|月|年)';
const SUFFIX_RE = '(?:\\s*以?[内来里]|之[内中])';

type Maker = (m: RegExpMatchArray, now: Date) => QueryRange | null;
interface TimeRule { re: RegExp; make: Maker }

const squash = (s: string) => (/[a-z]/i.test(s) ? s.trim() : s.replace(/\s+/g, ''));

/** 固定区间（起止都是日历边界）：[since, until) */
const fixed = (since: Date, until: Date, label: string, preset?: string): QueryRange | null =>
  until.getTime() > since.getTime() ? { since: since.getTime(), until: until.getTime(), label, preset } : null;

const TIME_RULES: TimeRule[] = [
  // 显式日期：2026-12-15 / 2026/12/15 / 2026.12.15 / 2026年12月15日
  { re: /(\d{4})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?(?!\d)/, make: (m, now) => calendarDay(Number(m[1]), Number(m[2]), Number(m[3]), now, squash(m[0])) },
  // 月日：12月15日 / 12月15号（今年还没到 → 按去年算）
  { re: /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号](?!\d)/, make: (m, now) => calendarDay(now.getFullYear(), Number(m[1]), Number(m[2]), now, squash(m[0]))
    || calendarDay(now.getFullYear() - 1, Number(m[1]), Number(m[2]), now, squash(m[0])) },
  // 年月：2026年12月
  { re: /(\d{4})\s*年\s*(\d{1,2})\s*月(?!\s*[日号\d])/, make: (m, now) => calendarMonth(Number(m[1]), Number(m[2]), now, squash(m[0])) },
  // N 单位前 = 那一天/那一周（「三天前做了什么」问的是那天）
  { re: new RegExp(`${NUM}\\s*${UNIT_RE}\\s*(?:之?前|以前)`), make: (m, now) => {
    const unit = toUnit(m[2]);
    if (!unit) return null;
    return wholeDay(shiftByUnit(startOfDay(now), parseNum(m[1]) || 0, unit), now, squash(m[0]));
  } },
  // 最近 / 近 / 过去 / 前 / 这 + N 单位（「最近一个月」「近7天」「过去两周」）
  { re: new RegExp(`(?:最近|近|过去|前|这)\\s*${NUM}\\s*${UNIT_RE}${SUFFIX_RE}?`), make: (m, now) => lastN(now, m[1], m[2], squash(m[0])) },
  // N 单位 + 内 / 以内 / 以来（「3天内」「两周以来」；月必须带「个」，免得把「3月」读成三个月）
  { re: new RegExp(`${NUM}\\s*(个月|年)\\s*(?:以[内来]|之[内中]|[内里])`), make: (m, now) => lastN(now, m[1], m[2], squash(m[0])) },
  { re: new RegExp(`${NUM}\\s*(小时|天|日|周|星期|礼拜|季度)\\s*(?:以[内来]|之[内中]|[内里])`), make: (m, now) => lastN(now, m[1], m[2], squash(m[0])) },
  // 星期几（先于「本周/上周」：「本周三」「上周五」要读成具体某天）
  { re: /(上|这|本)?(?:周|星期|礼拜)([一二三四五六日天])/, make: (m, now) => {
    const idx = WEEKDAY[m[2]];
    if (idx == null) return null;
    let base = startOfWeek(now);
    if (m[1] === '上') base = addDays(base, -7);
    else if (!m[1] && idx > (now.getDay() + 6) % 7) base = addDays(base, -7); // 本周还没到那天 → 上周那天
    return wholeDay(addDays(base, idx), now, m[0]);
  } },
  { re: /大前天/, make: (m, now) => wholeDay(addDays(startOfDay(now), -3), now, m[0]) },
  { re: /前天/, make: (m, now) => wholeDay(addDays(startOfDay(now), -2), now, m[0]) },
  { re: /昨天|昨日/, make: (m, now) => fixed(addDays(startOfDay(now), -1), startOfDay(now), m[0], 'yesterday') },
  { re: /今天|今日/, make: (m, now) => wholeDay(startOfDay(now), now, m[0], 'today') },
  { re: /上上个?月|上上个月/, make: (m, now) => calendarMonth(addMonths(now, -2).getFullYear(), addMonths(now, -2).getMonth() + 1, now, m[0]) },
  { re: /上个?月|上一个月/, make: (m, now) => calendarMonth(addMonths(now, -1).getFullYear(), addMonths(now, -1).getMonth() + 1, now, m[0], 'lastMonth') },
  { re: /这个?月|本月/, make: (m, now) => calendarMonth(now.getFullYear(), now.getMonth() + 1, now, m[0], 'thisMonth') },
  { re: /上上(?:个)?(?:周|星期|礼拜)/, make: (m, now) => fixed(startOfWeek(addDays(now, -14)), startOfWeek(addDays(now, -7)), m[0]) },
  { re: /上(?:个)?(?:周|星期|礼拜)/, make: (m, now) => fixed(startOfWeek(addDays(now, -7)), startOfWeek(now), m[0], 'lastWeek') },
  { re: /(?:这个?|本)(?:周|星期|礼拜)/, make: (m, now) => fixed(startOfWeek(now), now, m[0], 'thisWeek') },
  { re: /上个季度|上季度/, make: (m, now) => fixed(startOfQuarter(addMonths(now, -3)), startOfQuarter(now), m[0]) },
  { re: /这个?季度|本季度/, make: (m, now) => fixed(startOfQuarter(now), now, m[0], 'thisQuarter') },
  { re: /前年/, make: (m, now) => fixed(startOfYear(addMonths(now, -24)), startOfYear(addMonths(now, -12)), m[0]) },
  { re: /去年/, make: (m, now) => fixed(startOfYear(addMonths(now, -12)), startOfYear(now), m[0]) },
  { re: /今年|本年/, make: (m, now) => fixed(startOfYear(now), now, m[0], 'thisYear') },
  // 只有月份：12月（今年还没到 → 去年）；排除「3个月」「12月15日」这类已被前面规则吃掉的写法
  { re: /(?<![\d一二两三四五六七八九十半.第])\d{1,2}\s*月(?!\s*[日号个份\d]|以[内来]|之[内中]|[内里])/, make: (m, now) => {
    const mo = Number(squash(m[0]).replace('月', ''));
    return calendarMonth(now.getFullYear(), mo, now, squash(m[0])) || calendarMonth(now.getFullYear() - 1, mo, now, squash(m[0]));
  } },
  // 英文写法
  { re: /\b(?:last|past)\s+(\d+)\s+(day|week|month|year)s?\b/i, make: (m, now) => lastN(now, m[1], ({ day: '天', week: '周', month: '个月', year: '年' } as Record<string, string>)[m[2].toLowerCase()] || '', squash(m[0])) },
  { re: /\blast\s+(week|month|year)\b/i, make: (m, now) => {
    const u = m[1].toLowerCase();
    if (u === 'week') return fixed(startOfWeek(addDays(now, -7)), startOfWeek(now), m[0], 'lastWeek');
    if (u === 'month') return fixed(startOfMonth(addMonths(now, -1)), startOfMonth(now), m[0], 'lastMonth');
    return fixed(startOfYear(addMonths(now, -12)), startOfYear(now), m[0]);
  } },
  { re: /\bthis\s+(week|month|year)\b/i, make: (m, now) => {
    const u = m[1].toLowerCase();
    if (u === 'week') return fixed(startOfWeek(now), now, m[0], 'thisWeek');
    if (u === 'month') return fixed(startOfMonth(now), now, m[0], 'thisMonth');
    return fixed(startOfYear(now), now, m[0], 'thisYear');
  } },
  { re: /\byesterday\b/i, make: (m, now) => fixed(addDays(startOfDay(now), -1), startOfDay(now), m[0], 'yesterday') },
  { re: /\btoday\b/i, make: (m, now) => wholeDay(startOfDay(now), now, m[0], 'today') },
];

/** 日期字面量（全写 / 月日），用于识别「A 到 B」区间 */
const DATE_LITERAL_RE = /(\d{4}\s*[年./-]\s*\d{1,2}\s*[月./-]\s*\d{1,2}\s*日?|\d{1,2}\s*月\s*\d{1,2}\s*[日号])/g;
const CONNECTOR_RE = /^\s*(?:到|至|~|～|－|-|—|——|和|与|,|，)\s*$/;

interface TimeHit { start: number; end: number; range: QueryRange }

/** 从文本里找时间说法；返回命中的位置区间与换算结果。没写时间 → null */
export function extractRange(text: string, now: Date = new Date()): TimeHit | null {
  // ① 「12月1日到12月10日」这种起止区间优先
  const days: Array<{ at: number; len: number; y: number; mo: number; d: number }> = [];
  for (const m of text.matchAll(DATE_LITERAL_RE)) {
    const parts = (m[0].match(/\d+/g) || []).map(Number);
    if (/^\d{4}/.test(m[0].trim())) {
      if (parts.length < 3) continue;
      days.push({ at: m.index ?? 0, len: m[0].length, y: parts[0], mo: parts[1], d: parts[2] });
    } else {
      days.push({ at: m.index ?? 0, len: m[0].length, y: now.getFullYear(), mo: parts[0], d: parts[1] });
    }
  }
  for (let i = 0; i + 1 < days.length; i++) {
    const a = days[i];
    const b = days[i + 1];
    if (!CONNECTOR_RE.test(text.slice(a.at + a.len, b.at))) continue;
    const ra = calendarDay(a.y, a.mo, a.d, now, '');
    if (!ra) continue;
    const endDay = new Date(b.y, b.mo - 1, b.d);
    if (endDay.getMonth() !== b.mo - 1 || endDay.getDate() !== b.d) continue;
    const until = Math.min(addDays(startOfDay(endDay), 1).getTime(), now.getTime());
    if (until <= ra.since) continue;
    return {
      start: a.at,
      end: b.at + b.len,
      range: { since: ra.since, until, label: `${squash(text.slice(a.at, a.at + a.len))} ~ ${squash(text.slice(b.at, b.at + b.len))}` },
    };
  }
  // ② 单个时间说法：按规则顺序取第一个能算出有效范围的
  for (const rule of TIME_RULES) {
    const m = text.match(rule.re);
    if (!m || m.index == null) continue;
    const range = rule.make(m, now);
    if (range) return { start: m.index, end: m.index + m[0].length, range };
  }
  return null;
}

// ========== 项目 ==========

/** 精确命中也要求项目像个正经项目：会话数达标；或只有项目记忆、本机没会话（会话数 0）且名字够长
 *  （滤掉 open / default / temp / project 这类只有一两次探针会话的目录名） */
const MIN_SESSIONS = 3;
const MIN_NAME_LEN = 4;
/** 模糊命中最多接受几个项目（「erp」会撞上七八个项目 → 不当项目名，留给关键词检索） */
const MAX_PARTIAL = 5;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 问题里的项目名 → 已知项目。精确（不分大小写）优先；其次项目名包含原词（erp-pro → qihang-erp-pro） */
export function matchProject(text: string, known: KnownProject[]): { match: ProjectMatch; rest: string } | null {
  const norm = known
    .filter((p) => p && p.name && p.name.length >= 2)
    .map((p) => ({ name: p.name, sessions: p.sessions || 0, low: p.name.toLowerCase(), junk: !!p.junk }));
  if (!norm.length) return null;
  const lower = text.toLowerCase();
  const plausible = (p: { low: string; sessions: number }) => p.sessions >= MIN_SESSIONS || (p.sessions === 0 && p.low.length >= MIN_NAME_LEN);

  // 候选：ASCII 原子（含 - _ .，如 qihang-erp-pro）+ 问题里直接出现的非 ASCII 项目名（中文 / 混合名字不会被原子正则切出来；
  // 纯 ASCII 名字不走这条路，否则「not-a-project」会被 project 这种目录名吃掉）
  const atoms = new Set<string>(text.match(/[A-Za-z0-9][A-Za-z0-9._-]+/g) || []);
  for (const p of norm) if (/[^\x00-\x7f]/.test(p.name) && lower.includes(p.low)) atoms.add(p.name);

  let best: { score: number; exact: boolean; atom: string; hit: typeof norm } | null = null;
  for (const atom of atoms) {
    const a = atom.toLowerCase();
    if (a.length < 2 || /^\d+$/.test(a)) continue;
    const exact = norm.filter((p) => p.low === a && plausible(p));
    let hit = exact;
    if (!hit.length) {
      // 模糊：项目名包含原词（erp-pro → qihang-erp-pro / qihangerp-erp-pro）。不做反向的「原词包含项目名」
      if (a.length >= 4) hit = norm.filter((p) => p.low.includes(a) && plausible(p) && !p.junk);
      if (!hit.length || hit.length > MAX_PARTIAL) continue;
    }
    const score = (exact.length ? 1000 : 0) + a.length;
    if (!best || score > best.score) best = { score, exact: !!exact.length, atom, hit };
  }
  if (!best) return null;
  const matched = best.hit.map((p) => p.name);
  // 问题里出现的项目名（原词 + 已知写法）全部抹掉，不留给关键词
  const names = [...new Set([best.atom, ...matched])].map(escapeRegExp);
  const rest = text.replace(new RegExp(names.join('|'), 'gi'), ' ');
  return { match: { name: best.exact ? matched[0] : best.atom, exact: best.exact, matched }, rest };
}

// ========== 关键词 ==========

/** 词频（标题+摘要语料里相邻 N 字的出现次数），由调用方注入；用于丢跨词碎片、判断段首虚字 */
export type GramDf = (gram: string) => number;

/** 检索关键词上限（FTS / LIKE 各合并成一条查询，多几个词不多扫表，只限制排序与上下文开销） */
const MAX_KEYWORDS = 12;

type LexClass = 'F' | 'G' | 'V';

/** 强虚字：基本不做词头词尾，出现即切 */
const F_STRONG = new Set('的了吗呢吧啊么呀嘛啦哦哈呗哒是和与或也就这那怎什我你他它她将让把被又很太更最才都谁'.split(''));
/** 弱虚字：常做词头词尾（上传 / 会员 / 对账 / 过期），两侧够长才切 */
const F_WEAK = new Set('有为在会能要想用上下里中内外前后到从对给跟等还过地得着不没别向请只'.split(''));

function lex(cls: LexClass, words: string): Array<[string, LexClass]> {
  return words.split(/\s+/).filter(Boolean).map((w) => [w, cls] as [string, LexClass]);
}

/**
 * 多字词表。F=虚词与问法（直接丢）；V=盘点用语（丢，并标记 review）；G=泛词（有实质词时丢，只剩它时兜底当关键词）。
 * 最长优先匹配，所以「更新了什么」不会被拆成「更新 / 了 / 什么」。
 */
const LEX: Array<[string, LexClass]> = [
  ...lex('F', '以及 关于 对于 根据 按照 通过 使用 时候 是否 可以 可能 应该 需要 必须 想要 一个 这个 那个 这些 那些 哪个 哪些 什么 怎么 怎样 如何 为什么 为何 有没有 能不能 能否 有无 '
    + '一下 一些 帮我 帮忙 看看 看下 查下 查一下 查查 说说 讲讲 告诉 列出 列一下 相关 有关 涉及 出现 发生 遇到 碰到 现在 目前 之前 之后 当时 这次 上次 已经 还是 或者 而且 但是 因为 所以 '
    + '如果 虽然 不过 然后 一般 通常 当前 正在 刚刚 的话 之间 之内 以内 以来 里面 方面 哪里 哪儿 何时 多少 几个 几次 每次 要不要 行不行 好不好 可不可以 对不对 是不是 '
    + '详细 简单 大概 大约 左右 而已 到底 究竟 竟然 居然 其实 确实 的确 果然 尽管 即便 哪怕 除非 只要 只有 无论 不管 除了 此外 另外 其他 其它 其余 让我 给我 跟我 问下 问一下 '
    + '了解 知道 明白 清楚 记得 忘了 忘记 找找 找下 找一下 找出 搜下 搜一下 搜索 检索 查询 翻一下 看一看 试一下 试下 当时 那时候 接着 最后 首先 其次 并且 甚至 尤其 直接 依然 仍然 '
    + '会话 对话 有哪些 都有哪些 哪一些 有什么 是怎样的 是怎么样'),
  ...lex('V', '做了什么 干了什么 搞了什么 弄了什么 写了什么 修了什么 改了什么 更新了什么 新增了什么 修复了什么 做了啥 干了啥 搞了啥 改了啥 做了哪些 改了哪些 写了哪些 更新了哪些 '
    + '做过什么 改过什么 干过什么 做了些什么 有哪些改动 有什么改动 都做了 都干了 都改了 做了 做过 干了 干过 搞了 搞过 弄了 弄过 写了 写过 修了 修过 改了 改过 更新了 更新过 新增了 '
    + '改动记录 变更记录 修改记录 更新记录 改动内容 修改内容 更新内容 改动 变更 变化 工作内容 工作记录 工作情况 工作 内容 进展 动态 情况 记录 回顾 盘点 总结 汇总 梳理 '
    + '事情 事务 成果 产出 做什么 干什么 改什么 写什么 修什么 做完 改完 写完 修完 完成了 完成没 做完没 了没 做没做 改没改 概况 概览 一览 做的事情 干的事情'),
  ...lex('G', '项目 功能 模块 接口 页面 文件 代码 数据 版本 计划 需求 任务 问题 报错 错误 异常 编译 部署 上线 发布 测试 调试 优化 重构 设计 方案 实现 逻辑 字段 配置 参数 '
    + '菜单 按钮 样式 布局 权限 用户 客户 商户 店铺 订单 商品 库存 仓库 发货 退款 支付 财务 报表 导出 导入 打印 模板 设置 系统 后台 前端 后端 服务 数据库 脚本 文档 流程 业务 '
    + '更新 新增 列表 清单 进度 状态 逻辑 开发 讨论'),
];
/** 泛词里的业务主体词（订单 / 库存 …）：盘点类问题只剩它们时仍按关键词检索，「订单改了什么」要盯着订单 */
const G_DOMAIN = new Set(('用户 客户 商户 店铺 订单 商品 库存 仓库 发货 退款 支付 财务 报表 导出 导入 打印 模板 后台 前端 后端 权限 '
  + '编译 部署 上线 发布 测试 调试 优化 重构 实现 数据库 脚本').split(' '));

type Entry = { text: string; cls: LexClass };
/** 按首字分桶、桶内长度降序：匹配时只看同首字的最长词 */
const LEX_BY_FIRST = new Map<string, Entry[]>();
for (const [text, cls] of LEX) {
  if (text.length < 2) continue;
  const k = text[0];
  if (!LEX_BY_FIRST.has(k)) LEX_BY_FIRST.set(k, []);
  LEX_BY_FIRST.get(k)!.push({ text, cls });
}
for (const bucket of LEX_BY_FIRST.values()) bucket.sort((a, b) => b.text.length - a.text.length);

function matchLex(run: string, i: number): Entry | null {
  const bucket = LEX_BY_FIRST.get(run[i]);
  if (!bucket) return null;
  for (const e of bucket) if (run.startsWith(e.text, i)) return e;
  return null;
}

interface Tok { cls: 'C' | LexClass; text: string; pos: number }

/** 中文串 → 实词段（C）与词表命中（F/G/V）。弱虚字只在不会切断词语的位置当分隔符 */
function tokenizeRun(run: string, df?: GramDf): Tok[] {
  const toks: Tok[] = [];
  let buf = '';
  const flush = () => { if (buf) { toks.push({ cls: 'C', text: buf, pos: bufPos }); buf = ''; } };
  const isSep = (j: number): boolean => !!matchLex(run, j) || F_STRONG.has(run[j]) || F_WEAK.has(run[j]);
  const rightLen = (j: number): number => { let k = j; while (k < run.length && !isSep(k)) k++; return k - j; };

  let i = 0;
  let bufPos = 0;
  while (i < run.length) {
    const w = matchLex(run, i);
    if (w) { flush(); toks.push({ cls: w.cls, text: w.text, pos: i }); i += w.text.length; continue; }
    const ch = run[i];
    if (F_STRONG.has(ch)) { flush(); i++; continue; }
    if (F_WEAK.has(ch)) {
      if (buf === '') {
        // 段首弱字：「上传文件」成词要留，「有退款流程」「在改支付」的「有 / 在」是虚字要丢——
        // 看语料里「弱字+下一个字」占「下一个字」出现次数的比例（「在改」多数是「现在改」的一部分）
        const next = run[i + 1] || '';
        if (next && df && df(ch + next) < Math.max(3, df(next) * 0.05)) { i++; continue; }
        bufPos = i;
        buf += ch; i++; continue;
      }
      // 段中弱字：
      //  - 段尾的方位尾巴（「雷达里」「订单上」）→ 丢掉这个字
      //  - 前面只有一个不成词的单字（「马上上传」）→ 丢掉那个单字，弱字留给后面的词
      //  - 其余要两侧都够长才切（「订单上线了」的「上」留在词里，「线上问题」的「上」也留在词里）
      const right = rightLen(i + 1);
      if (right === 0 && buf.length >= 2) { flush(); i++; continue; }
      // 前面只有一个单字：弱字归哪边看语料（「马上上传」归后面的词，「线上问题」归前面的词）；没词频时归前面
      if (buf.length === 1 && right >= 1) {
        const rightForms = df && right ? df(ch + run[i + 1]) : 0;
        const leftForms = df ? df(buf + ch) : 1;
        if (rightForms >= leftForms) { buf = ch; bufPos = i; i++; continue; }
        buf += ch; i++; continue;
      }
      if (buf.length >= 2 && right >= 2) { flush(); i++; continue; }
      buf += ch; i++; continue;
    }
    if (!buf) bufPos = i;
    buf += ch; i++;
  }
  flush();
  return toks;
}

/** 泛词/盘点词与紧邻的字并回实词：「工作 + 台」→「工作台」（长串要看语料证明确实成词）。虚词不并 */
function rejoinCompounds(toks: Tok[], df?: GramDf): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.cls === 'G' || t.cls === 'V') {
      const next = toks[i + 1];
      const adjacent = !!next && next.pos === t.pos + t.text.length;
      // 紧邻的单字是实词的一部分才并（「工作 + 台」）；虚字不并（「功能 + 有」）
      if (adjacent && next.cls === 'C' && next.text.length === 1 && !F_STRONG.has(next.text) && !F_WEAK.has(next.text)) {
        out.push({ cls: 'C', text: t.text + next.text, pos: t.pos }); i++; continue;
      }
      if (adjacent && next.cls === 'C' && next.text.length >= 2 && df) {
        // 「工作 + 台快递」→「工作台 + 快递」：并上的首字要确实成词，且比它原来所在的词头更像词（「用户 + 自己选择」不并）
        const joined = t.text + next.text[0];
        if (df(joined) >= 5 && df(joined) >= 3 * df(next.text.slice(0, 2))) {
          out.push({ cls: 'C', text: joined, pos: t.pos });
          out.push({ cls: 'C', text: next.text.slice(1), pos: next.pos + 1 });
          i++; continue;
        }
      }
    }
    out.push(t);
  }
  return out;
}

/** 停用字：二字碎片里含任一即弃（跨词碎片「的电」「存为」几乎必然混入虚字） */
const STOP_CHARS_RE = /[的了吗呢吧啊么是和与或也就在有我你他它这那怎什为]/;
const STOPWORD_RE = /^(?:最近|近期|相关|有关|会话|对话|笔记|摘要|内容|记录|情况|问题|一下|哪些|什么|怎么|如何|可以|应该|需要|告诉|说说|讲讲|帮忙|帮我|请|查|查下|看看|看下)$/;
/** 英文虚词（前后不能紧邻字母 / 连字符：「not-a-project」里的 a 不算虚词） */
const EN_STOP_RE = /(?<![\w-])(?:the|a|an|of|to|in|on|at|for|and|or|is|are|was|were|be|been|did|do|does|what|how|why|which|when|where|who|any|some|my|me|i|it|its|this|that|these|those|with|about|from|by)(?![\w-])/gi;

const usableGram = (g: string) => !STOPWORD_RE.test(g) && !STOP_CHARS_RE.test(g);

/**
 * 把中文串切成语料里最像词的二元组（互不重叠）：「电子面单账户拉取」→ 电子/面单/账户/拉取，
 * 而不是滑窗出来的「子面/单账/户拉」——它们和真词词频一样高，只有错位切分能区分。
 * 动态规划取总词频最大的不重叠切法；没有词频时退回「全部二元组去停用」。
 * 返回 [{ text, strong }]：strong = 语料里常见（当完整词用），否则只是兜底碎片。
 */
export function bestBigrams(seg: string, df?: GramDf): Array<{ text: string; strong: boolean }> {
  const n = seg.length;
  if (n < 2) return [];
  const grams: string[] = [];
  for (let k = 0; k + 1 < n; k++) grams.push(seg.slice(k, k + 2));
  if (!df) return grams.filter(usableGram).map((text) => ({ text, strong: false }));
  // 词频取对数：一个超高频词不能压过两个常见词之和
  const freq = grams.map((g) => (usableGram(g) ? df(g) : 0));
  const score = freq.map((f) => (f >= 2 ? Math.log2(f + 1) : 0));
  const best = new Array<number>(n + 1).fill(0);
  const take = new Array<boolean>(n + 1).fill(false);
  for (let j = 2; j <= n; j++) {
    const skip = best[j - 1];
    const use = best[j - 2] + score[j - 2];
    if (use > skip) { best[j] = use; take[j] = true; } else best[j] = skip;
  }
  const out: Array<{ text: string; strong: boolean }> = [];
  for (let j = n; j >= 2;) {
    if (take[j]) {
      const g = grams[j - 2];
      if (g && usableGram(g)) out.push({ text: g, strong: freq[j - 2] >= 5 });
      j -= 2;
    } else j -= 1;
  }
  // 整串在语料里一个词都对不上（用户问的是新东西）→ 不丢线索，按滑窗碎片全给
  if (!out.length) return grams.filter(usableGram).map((text) => ({ text, strong: false }));
  return out.reverse();
}

export interface KeywordAnalysis {
  keywords: string[];
  /** 带盘点用语（做了什么 / 改动 / 进展 …） */
  review: boolean;
  /** 泛指最近但没给时长：days=「最近几天」，bare=「最近 / 近期」 */
  recent: 'days' | 'bare' | null;
  /** 关键词全部来自泛词兜底（「接口怎么改的」只剩「接口」） */
  genericOnly: boolean;
  /** 兜底的泛词（盘点类问题据此判断是否该退回按范围盘点） */
  generic: string[];
  /** 剥掉时间词、虚词、盘点词后的剩余文本（排查解析结果用） */
  rest: string;
}

const RECENT_DAYS_RE = /(?:最近|近|这几)\s*几\s*[天日]/;
const RECENT_BARE_RE = /最近(?:一?段)?(?:时间|日子|期间|几天)|近期|近来|最近|这段时间|这阵子/;

/** 关键词分析主入口：中文按词表切分，英文/数字整词 */
export function analyzeKeywords(text: string, opts: { df?: GramDf; now?: Date } = {}): KeywordAnalysis {
  const df = opts.df;
  let t = String(text || '');
  // 时间词由 parseQueryIntent 先行剥离；单独调用（评测脚本）时也剥一次，免得「最近一个月」变成关键词
  const hit = extractRange(t, opts.now || new Date());
  if (hit) t = t.slice(0, hit.start) + ' ' + t.slice(hit.end);
  let recent: KeywordAnalysis['recent'] = null;
  if (RECENT_DAYS_RE.test(t)) recent = 'days';
  else if (RECENT_BARE_RE.test(t)) recent = 'bare';
  t = t.replace(RECENT_DAYS_RE, ' ').replace(RECENT_BARE_RE, ' ').replace(EN_STOP_RE, ' ');
  const cleaned = t.replace(/[，。！？、；：“”‘’（）【】《》,!?;:'"()\[\]{}<>|/\\~`@#$%^&*+=]/g, ' ');

  const runs: string[] = [];
  for (const tok of cleaned.split(/\s+/).filter(Boolean)) {
    runs.push(...(tok.match(/[A-Za-z0-9][A-Za-z0-9._-]*|[\u4e00-\u9fff]+/g) || []));
  }

  const toks: Tok[] = [];
  for (const run of runs) {
    // ASCII 整词不参与中文相邻短语的拼接（pos 取负值，永远不会与相邻 token 连续）
    if (/^[A-Za-z0-9._-]+$/.test(run)) { if (run.length >= 2) toks.push({ cls: 'C', text: run, pos: -100 }); continue; }
    toks.push(...tokenizeRun(run, df));
  }
  const merged = rejoinCompounds(toks, df);

  // 相邻的实词 / 泛词拼成短语（「订单审核功能」「改回老接口」）：整串连续出现是强信号，单个词命不出这种相邻关系。
  // 整条链先给，再给两两相邻的；最多 4 条，免得挤占关键词名额
  const compounds: string[] = [];
  let chain: Tok[] = [];
  const flushChain = () => {
    if (chain.length >= 2) {
      // 两两相邻的先给（更常见），整条链最后给
      for (let a = 0; a + 1 < chain.length; a++) {
        const pair = chain[a].text + chain[a + 1].text;
        if (pair.length >= 3 && pair.length <= 10 && !compounds.includes(pair)) compounds.push(pair);
      }
      const whole = chain.map((t) => t.text).join('');
      if (chain.length > 2 && whole.length >= 3 && whole.length <= 14 && !compounds.includes(whole)) compounds.push(whole);
    }
    chain = [];
  };
  for (const tk of merged) {
    const prev = chain[chain.length - 1];
    // 虚词 / 盘点词是断点；单字残片（「有」「算」）不成词，也不参与拼接：只把紧挨着的实词、泛词拼起来
    if ((tk.cls !== 'C' && tk.cls !== 'G') || tk.text.length < 2) { flushChain(); continue; }
    if (prev && tk.pos === prev.pos + prev.text.length) chain.push(tk);
    else { flushChain(); chain.push(tk); }
  }
  flushChain();
  compounds.splice(3);

  const words: Array<{ text: string; df: number }> = [];   // 完整词（LIKE 可命中，最稳）
  const phrases: string[] = [];   // 长串整词（trigram 精确命中，命中即强信号）
  const generic: string[] = [];   // 泛词
  const frags: string[] = [];     // 二元碎片（兜底）
  let review = false;
  const rest: string[] = [];
  const pushGrams = (seg: string) => {
    for (const g of bestBigrams(seg, df)) {
      if (g.strong) words.push({ text: g.text, df: df ? df(g.text) : Infinity });
      else frags.push(g.text);
    }
  };
  for (const tk of merged) {
    const n = tk.text.length;
    if (tk.cls === 'C') {
      rest.push(tk.text);
      if (/^[A-Za-z0-9._-]+$/.test(tk.text)) words.push({ text: tk.text, df: Infinity });
      else if (n === 2) words.push({ text: tk.text, df: df ? df(tk.text) : Infinity });
      else if (n >= 3 && n <= 4) {
        // 「电子面单」语料里有 → 整词用；「缓存恢复」没有 → 拆成常见词（原词也留着，可能就是新叫法）
        const f = df ? df(tk.text) : Infinity;
        if (f > 0 || !df) words.push({ text: tk.text, df: f });
        else {
          if (n === 4) pushGrams(tk.text);
          else for (const g of [tk.text.slice(0, 2), tk.text.slice(1, 3)]) if (df(g) >= 5) words.push({ text: g, df: df(g) });
          words.push({ text: tk.text, df: 0 });
        }
      } else if (n > 4) {
        if (n <= 16) phrases.push(tk.text);
        pushGrams(tk.text);
      }
    } else if (tk.cls === 'G') { generic.push(tk.text); rest.push(tk.text); }
    else if (tk.cls === 'V') review = true;
  }
  // 标题/摘要语料里从没出现过的短词（「改回老」这类跨词残片）降级垫底；全是新词时保持原样（用户问的可能就是新东西）
  const seenInCorpus = words.some((w) => w.df > 0);
  const primary = words.filter((w) => !seenInCorpus || w.df > 0).map((w) => w.text);
  const unknown = seenInCorpus ? words.filter((w) => w.df === 0).map((w) => w.text) : [];
  const content = [...primary, ...phrases, ...unknown, ...frags];
  // 只剩泛词 → 兜底当关键词（「接口怎么改的」仍要检索「接口」）
  const genericOnly = !content.length && generic.length > 0;
  const kws = genericOnly ? [...compounds, ...generic] : [...primary, ...compounds, ...phrases, ...unknown, ...frags, ...generic];
  const solids = [...primary, ...generic].map((g) => g.toLowerCase());
  const compoundSet = new Set(compounds.map((c) => c.toLowerCase()));
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const k of kws) {
    const key = k.toLowerCase();
    // 已有更短的实词/泛词落在长串里 → 长串不再单列（「电子面单」在，「电子面单账户拉取」多余）；
    // 反过来不吞：长串整词在时仍保留它的二元碎片（整串常常并不连续出现，碎片才是真正命中的）。
    // 相邻短语不受此限——它表达的正是「这两个词挨着出现」
    if (seen.has(key)) continue;
    if (!compoundSet.has(key) && solids.some((s) => s.length < key.length && key.includes(s))) continue;
    seen.add(key);
    keywords.push(k);
    if (keywords.length >= MAX_KEYWORDS) break;
  }
  return { keywords, review, recent, genericOnly, generic, rest: rest.join(' ') };
}

/** 拆检索关键词（兼容旧调用点与评测脚本）：不含项目/时间解析，只做关键词本身 */
export function extractKeywords(text: string, df?: GramDf): string[] {
  return analyzeKeywords(text, { df }).keywords;
}

/** 速查意图解析主入口 */
export function parseQueryIntent(q: string, known: KnownProject[], opts: { now?: Date; df?: GramDf } = {}): QueryIntent {
  const now = opts.now || new Date();
  let text = String(q || '').trim();
  let range: QueryRange | null = null;
  const hit = extractRange(text, now);
  if (hit) { range = hit.range; text = text.slice(0, hit.start) + ' ' + text.slice(hit.end); }

  let project: ProjectMatch | null = null;
  const pm = matchProject(text, known);
  if (pm) { project = pm.match; text = pm.rest; }

  const kw = analyzeKeywords(text, { df: opts.df, now });
  if (!range && kw.recent === 'days') {
    range = { ...(resolveRangePreset('7d', now) as QueryRange), label: '最近几天', inferred: true };
  }
  // 盘点类问题没给时长（「做了什么」「最近做了什么」）→ 默认看最近 7 天，chip 上标明是默认值
  const browse = (review: boolean): QueryIntent => {
    if (!range && kw.recent === 'bare') range = { ...(resolveRangePreset('7d', now) as QueryRange), inferred: true };
    return { project, range, keywords: [], mode: 'browse', review, rest: kw.rest };
  };
  if (!kw.keywords.length) return browse(kw.review || !!kw.recent);
  // 「本月新增了哪些功能」只剩「功能」这种空泛词 → 等于按范围盘点；「订单改了什么」盯着订单，仍走关键词检索
  if (kw.genericOnly && kw.review && !kw.generic.some((g) => G_DOMAIN.has(g))) return browse(true);
  return { project, range, keywords: kw.keywords, mode: 'search', review: kw.review, rest: kw.rest };
}

/** 日志用的一行摘要 */
export function describeIntent(i: QueryIntent): string {
  const parts: string[] = [i.mode];
  if (i.project) parts.push(`项目=${i.project.name}${i.project.exact ? '' : '(模糊→' + i.project.matched.join(',') + ')'}`);
  if (i.range) parts.push(`时间=${i.range.label}[${new Date(i.range.since).toISOString().slice(0, 10)}~${new Date(i.range.until).toISOString().slice(0, 10)}${i.range.inferred ? ',默认' : ''}]`);
  parts.push(`关键词=[${i.keywords.join(',')}]`);
  return parts.join(' ');
}
