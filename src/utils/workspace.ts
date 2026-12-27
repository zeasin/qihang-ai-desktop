/**
 * 「Coding 工作区」一级模块的展示辅助：工具名、路径缩写、时间换算、摘要首行。
 * 只做纯展示换算，不含数据逻辑。
 */

/** 雷达采集的各 AI 编码工具的显示名（与会话档案页的 TOOL_LABELS 同口径） */
const TOOL_LABELS: Record<string, string> = {
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
  // 应用内「工作区问答」（在工作区代码目录里只读查历史、理线索，存在 prj_sessions.mode='project'）
  qihang: '工作区问答',
};

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] || tool || '—';
}

/** 路径缩写：超过三级只留「盘符或根 + … + 最后两级」；完整路径放 title */
export function shortPath(p: string): string {
  const s = String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  if (!s) return '';
  const parts = s.split('/');
  return parts.length > 3 ? `${parts[0]}/…/${parts.slice(-2).join('/')}` : s;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 绝对时间：今天显示「今天 14:02」，否则「MM-DD HH:mm」，跨年带年份 */
export function fmtTime(ms: number, withToday = true): string {
  if (!ms) return '';
  const d = new Date(ms);
  const n = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (withToday && d.toDateString() === n.toDateString()) return `今天 ${hm}`;
  const year = d.getFullYear() !== n.getFullYear() ? `${d.getFullYear()}-` : '';
  return `${year}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

/** 相对时间：刚刚 / 42 分钟前 / 3 小时前 / 2 天前，再早退回绝对日期 */
export function fmtRel(ms: number): string {
  if (!ms) return '';
  const diff = Date.now() - ms;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)} 天前`;
  return fmtTime(ms, false);
}

/** 摘要的首行（去掉 Markdown 加粗与标题标记），用于列表副标题 */
export function firstLine(text: string | undefined, max = 90): string {
  const line = String(text || '').split('\n').map(s => s.trim()).find(Boolean) || '';
  const plain = line.replace(/\*\*/g, '').replace(/^#+\s*/, '');
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}
