/**
 * Claude Code 开发任务的权限模式（项目页 / 今天页 / 移动端共用）
 * acceptEdits：编辑自动通过，其它走审批
 * default：全部走审批
 * plan：只出计划不改文件
 * bypassPermissions：免审批（跳过全部权限检查，高风险，仅用于信任的项目）
 */
export type ClaudePermissionMode = 'acceptEdits' | 'default' | 'plan' | 'bypassPermissions';

export interface ClaudePermissionModeOption {
  value: ClaudePermissionMode;
  label: string;
  short: string;
  desc: string;
  danger?: boolean;
}

export const CLAUDE_PERMISSION_MODES: ClaudePermissionModeOption[] = [
  { value: 'acceptEdits', label: '自动接受编辑', short: '编辑自动通过，其它走审批（推荐）', desc: 'acceptEdits：文件编辑自动接受，其它敏感操作走审批' },
  { value: 'default', label: '全部审批', short: '每个敏感操作都先问一下', desc: 'default：所有需要权限的操作都走审批' },
  { value: 'plan', label: '只出计划', short: '只分析并给方案，不改文件', desc: 'plan：只输出执行计划，不修改代码' },
  { value: 'bypassPermissions', label: '免审批', short: '跳过全部权限询问（高风险）', desc: 'bypassPermissions：跳过所有工具权限审批，Claude Code 会直接执行命令与修改文件，仅用于信任的项目', danger: true },
];

const STORAGE_KEY = 'dev_permission_mode';

export function isClaudePermissionMode(v: unknown): v is ClaudePermissionMode {
  return CLAUDE_PERMISSION_MODES.some((m) => m.value === v);
}

export function loadDevPermissionMode(): ClaudePermissionMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (isClaudePermissionMode(saved)) return saved;
  } catch { /* localStorage 不可用时用默认 */ }
  return 'acceptEdits';
}

export function saveDevPermissionMode(mode: ClaudePermissionMode): void {
  try { localStorage.setItem(STORAGE_KEY, mode); } catch { /* ignore */ }
}
