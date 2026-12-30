/**
 * 工作项 · 出计划（先生成一条 AI 对话来出计划 / 修改计划）
 *
 * 计划与执行分开：
 *   - 第一步出计划会新建一条 AI 对话并自动跳转过去，只读浏览代码、不改任何文件；出计划方可选：
 *       mengtide（默认）——新建一条「工作区问答」对话（会话挂在该工作区下，模型可选），
 *         只读仓库（read / grep / find / ls）按需输出完整计划，可在对话里继续追问修改；
 *       claude——新建一条受管 Claude Code「出计划」对话（permissionMode=plan），
 *         ExitPlanMode 提交 / 修改计划时把计划回调保存到工作项，可继续追问、可停止；
 *     DSH 不参与出计划。
 *   - 计划落到工作项正本 md 的「## 计划」小节，工作项状态置为 planning（计划中），等用户确认；
 *   - 用户确认后再把计划交给外部智能体（Claude Code / DSH）执行（走 work:dispatch:start）。
 */
import * as db from './database';
import * as workspace from './workspace';
import * as workItems from './work-items';
import { approver } from '../approval/approver';
import logger from './logger';

/** 出计划方：mengtide = 工作区问答（模型可选，只读读仓库）；claude = Claude Code 计划模式出计划对话 */
export type WorkPlanPlanner = 'mengtide' | 'claude';

export interface StartWorkPlanInput {
  workItemId: number;
  workspaceId?: number | null;
  /** 用户在「上下文」里编辑后的文本；缺省用工作项上下文包 */
  contextText?: string;
  /** 出计划方：mengtide（默认）| claude；DSH 不参与出计划 */
  planner?: WorkPlanPlanner;
  /** MengTide 出计划模型（provider/modelId 形如 openrouter/anthropic/claude-sonnet-4）；缺省用默认模型 */
  modelPattern?: string;
}

export interface StartWorkPlanResult {
  ok: boolean;
  planner?: WorkPlanPlanner;
  workspaceId?: number;
  sessionId?: string;
  /** MengTide：首轮发给对话的提示词（前端交接给对话页发送） */
  prompt?: string;
  title?: string;
  error?: string;
}

/** 清理模型输出：去掉整段包起来的 ```markdown 围栏 / 开头多余客套 */
export function cleanPlanOutput(raw: string): string {
  let text = String(raw || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\r\n/g, '\n').trim();
  const fence = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/i.exec(text);
  if (fence) text = fence[1].trim();
  // 第一行如果是「以下是……计划」之类的引导语，去掉
  const lines = text.split('\n');
  if (/^(以下是|下面是|这是|好的[，,]?\s*以下是)/.test(lines[0].trim()) && lines.length > 2) {
    lines.shift();
    while (lines.length && !lines[0].trim()) lines.shift();
  }
  return lines.join('\n').trim();
}

export function buildPlanPrompt(opts: { contextText: string; projectName: string; cwd: string; forClaude?: boolean }): string {
  const readonlyRule = opts.forClaude
    ? '1. 现在是出计划阶段（只读）：用 Read / Grep / Glob 等只读方式浏览工作区代码，禁止修改、创建、删除项目文件，也不要执行会改变项目或系统状态的命令。'
    : '1. 现在是出计划阶段（只读）：只用只读方式浏览工作区代码，禁止修改、创建、删除任何文件，也不要执行会改变项目或系统状态的命令。';
  const submitRule = opts.forClaude
    ? '4. 计划写完后调用 ExitPlanMode 提交计划，完整计划正文放进 plan 参数；计划里的一级主题用 `###` 标题，不要用 `##`，不要寒暄或加「以下是计划」之类的前缀。'
    : '4. 直接输出计划正文，不要寒暄、不要加「以下是计划」之类的前缀；计划里的一级主题用 `###` 标题，不要用 `##`。';
  const iterateRule = opts.forClaude
    ? '6. 这是一条可继续对话的出计划对话：用户后续要求修改计划时，按同样格式提交修改后的完整计划全文。'
    : '6. 这是一条可继续对话的出计划对话：用户后续要求修改计划时，请结合意见重新输出修改后的完整计划全文（不是只给差异）。';
  return [
    '请为下面这个工作项制定一份可直接执行的开发计划。',
    '',
    '硬性要求：',
    readonlyRule,
    '2. 计划必须基于真实代码现状：先读相关目录结构、入口文件、相关模块与仓库约定（AGENTS.md / CLAUDE.md / README 等），写清涉及的相对路径与关键位置，不要凭空推测。',
    '3. 输出 Markdown 计划正文，建议结构：',
    '   - 目标与范围（做什么 / 不做什么）',
    '   - 现状与关键代码位置（涉及哪些文件、现状如何）',
    '   - 改动方案与分步步骤（按执行顺序编号，写明每个文件怎么改）',
    '   - 验证方式（测试 / 构建 / 手动验证步骤）',
    '   - 风险与注意事项',
    submitRule,
    '5. 这份计划之后会原样交给外部智能体（Claude Code / DSH）执行，请写得自包含、可独立照做。',
    iterateRule,
    '',
    `项目：${opts.projectName}`,
    `工作目录：${opts.cwd}`,
    '',
    '# 工作项上下文（MengTide 整理，用户可能已编辑）',
    '',
    opts.contextText,
  ].join('\n');
}

/**
 * 启动出计划对话：新建 AI 对话（MengTide 工作区问答 / Claude Code 出计划对话），
 * 并把工作项置为「计划中」。前端拿到 sessionId 后自动跳转到该对话。
 */
export async function startPlanConversation(input: StartWorkPlanInput): Promise<StartWorkPlanResult> {
  const item = workItems.getItem(Number(input?.workItemId));
  if (!item) return { ok: false, error: '工作项不存在' };

  const wsId = input.workspaceId != null && Number(input.workspaceId) > 0 ? Number(input.workspaceId) : item.workspaceId;
  const target = wsId ? workspace.resolveChatProject(wsId) : null;
  if (!target || !target.ok || !target.cwd || !target.workspace) {
    return { ok: false, error: (target && target.error) || '本机没有这个项目的目录，无法读取仓库代码出计划' };
  }
  const cwd = target.cwd;
  const realWsId = Number(target.workspace.id) || Number(wsId) || 0;
  const projectName = target.workspace.name || item.projectName || '';

  const edited = String(input.contextText || '').trim();
  const contextText = edited || workItems.planContext(item.id).text;
  if (!contextText) return { ok: false, error: '工作项上下文为空，无法生成计划' };

  const planner: WorkPlanPlanner = input.planner === 'claude' ? 'claude' : 'mengtide';
  const prompt = buildPlanPrompt({ contextText, projectName, cwd, forClaude: planner === 'claude' });
  const prevStatus = item.status;
  const title = `出计划 · ${item.title}`.slice(0, 40);

  // 计划对话启动：工作项进入「计划中」；启动失败恢复原状态
  const markPlanning = (): void => {
    try {
      const patch: Record<string, any> = { status: 'planning' };
      if (item.workspaceId == null) patch.workspaceId = realWsId;
      workItems.update(item.id, patch);
    } catch (e: any) {
      logger.warn('[WorkPlan] 置为计划中失败 #%s: %s', item.id, e?.message || e);
    }
  };
  const restoreStatus = (): void => {
    try { workItems.update(item.id, { status: prevStatus }); } catch { /* ignore */ }
  };

  if (planner === 'claude') {
    markPlanning();
    const res = await approver.startPlanConversation({
      cwd,
      title: item.title,
      prompt,
      onPlan: (plan) => {
        try {
          const cleaned = cleanPlanOutput(plan) || plan;
          workItems.update(item.id, { plan: cleaned, status: 'planning' });
          logger.info('[WorkPlan] Claude Code 出计划已保存到工作项 #%s（%d 字）', item.id, cleaned.length);
        } catch (e: any) {
          logger.warn('[WorkPlan] 保存 Claude Code 计划失败 #%s: %s', item.id, e?.message || e);
        }
      },
    });
    if (!res.ok || !res.sessionId) {
      restoreStatus();
      return { ok: false, error: res.error || '启动 Claude Code 出计划对话失败' };
    }
    // 关联到工作项（role=discussion）：左侧「对话」列表 / 工作项计划卡片都能找回这条出计划对话并继续追问
    try {
      workItems.link(item.id, { entityType: 'run', entityRef: res.sessionId, role: 'discussion', title: '出计划对话（Claude Code）' });
    } catch (e: any) {
      logger.warn('[WorkPlan] 关联 Claude 出计划对话失败 #%s: %s', item.id, e?.message || e);
    }
    return { ok: true, planner: 'claude', workspaceId: realWsId, sessionId: res.sessionId, title };
  }

  // MengTide：新建一条工作区问答会话（mode=project，挂在该工作区下，只读读仓库 + 可继续追问改计划）
  const sid = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  try {
    db.chat.createSession(sid, realWsId, title, 'project', 'pi', 'ui');
  } catch (e: any) {
    logger.warn('[WorkPlan] 创建出计划对话失败 #%s: %s', item.id, e?.message || e);
    return { ok: false, error: e?.message || '创建出计划对话失败' };
  }
  markPlanning();
  try {
    workItems.link(item.id, { entityType: 'chat', entityRef: sid, role: 'discussion', title: '出计划对话' });
  } catch (e: any) {
    logger.warn('[WorkPlan] 关联出计划对话失败 #%s: %s', item.id, e?.message || e);
  }
  return { ok: true, planner: 'mengtide', workspaceId: realWsId, sessionId: sid, prompt, title };
}
