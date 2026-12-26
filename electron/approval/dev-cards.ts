/**
 * 飞书远程开发会话（Claude Code）的卡片模板。
 * 全部返回整张卡片的 JSON 字符串，走 feishu.sendCardToChat / feishu.patchCard。
 */
import type { DevSessionRecord } from './dev-store';
import type { TranscriptEntry } from './types';

export interface DevProgressView {
  elapsedMs: number;
  /** 运行中 / 等待审批 / 等待回答 / 已完成（结果卡不用这个） */
  phase: 'running' | 'waiting_approval' | 'waiting_answer' | 'stopping';
  latestText: string;
  latestTool: { name: string; status: string; summary?: string } | null;
  toolCount: number;
  completedTools: number;
  sessionId: string;
}

function esc(s: any): string {
  return String(s ?? '').replace(/```/g, '〰〰〰');
}

function fmtDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m} 分 ${s} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

function toolSummary(tool?: { name?: string; args?: string }): string {
  if (!tool) return '';
  const name = String(tool.name || '');
  const args = String(tool.args || '');
  if (name === 'Bash') {
    try {
      const j = JSON.parse(args);
      if (j && typeof j.command === 'string') return j.command.slice(0, 160);
    } catch { /* ignore */ }
  }
  if ((name === 'Edit' || name === 'Write' || name === 'Read') && args) {
    try {
      const j = JSON.parse(args);
      if (j && typeof j.file_path === 'string') return j.file_path.slice(0, 160);
    } catch { /* ignore */ }
  }
  return args.slice(0, 120);
}

/** 从转录里提炼进度卡要看的信息：最近一段文字 + 最新工具 + 工具计数 */
export function progressViewOf(transcript: TranscriptEntry[], phase: DevProgressView['phase'], sessionId: string, elapsedMs: number): DevProgressView {
  let latestText = '';
  let latestTool: DevProgressView['latestTool'] = null;
  let toolCount = 0;
  let completedTools = 0;
  for (const e of transcript || []) {
    if (e.kind === 'text' && e.text && e.text.trim()) latestText = e.text.trim();
    if (e.kind === 'tool' && e.tool) {
      toolCount += 1;
      if (e.tool.status !== 'running') completedTools += 1;
      latestTool = { name: e.tool.name, status: e.tool.status, summary: toolSummary(e.tool as any) };
    }
  }
  return {
    elapsedMs,
    phase,
    latestText: latestText.slice(-600),
    latestTool,
    toolCount: Math.max(toolCount, completedTools),
    completedTools,
    sessionId,
  };
}

/** 进行中的进度卡（节流原位刷新；带「⏹ 停止」按钮） */
export function buildDevProgressCard(rec: DevSessionRecord, v: DevProgressView): string {
  const phaseLabel =
    v.phase === 'waiting_approval' ? '⏸ 等待审批' :
    v.phase === 'waiting_answer' ? '⏸ 等待你的选择' :
    v.phase === 'stopping' ? '⏹ 正在停止' : '⏳ Claude Code 开发中';
  const toolLine = v.latestTool
    ? `${v.latestTool.status === 'running' ? '▶' : v.latestTool.status === 'error' ? '✖' : '✔'} ${v.latestTool.name}${v.latestTool.summary ? ` \`${esc(v.latestTool.summary)}\`` : ''}`
    : '（还没调用工具，思考/阅读中…）';
  const textPart = v.latestText ? `\n**最近输出**：\n${esc(v.latestText)}` : '';
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: v.phase === 'running' ? 'blue' : 'orange',
      title: { tag: 'plain_text', content: `${phaseLabel} · ${rec.projectName || rec.cwd}` },
    },
    elements: [
      {
        tag: 'markdown',
        content: `**任务**：${esc(rec.title)}\n**已用**：${fmtDuration(v.elapsedMs)} · 工具 ${v.completedTools}/${v.toolCount}\n**当前步骤**：${toolLine}${textPart}`,
      },
      {
        tag: 'action',
        actions: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '⏹ 停止' },
          type: 'danger',
          value: { act: 'dev_stop', sid: rec.id },
        }],
      },
      { tag: 'note', elements: [{ tag: 'plain_text', content: `需要权限时会另发审批卡；完成后会另发一张结果卡（最新消息）` }] },
    ],
  });
}

/** 旧进度卡的收尾态：结果改为单独发一条新消息（避免被后续审批卡压到聊天上方找不到），旧卡保留最后执行进度只做收尾提示 */
export function buildDevDoneNoticeCard(rec: DevSessionRecord, o: { ok: boolean; durationMs: number; view?: DevProgressView }): string {
  const v = o.view;
  const toolLine = v?.latestTool
    ? `${v.latestTool.status === 'running' ? '▶' : v.latestTool.status === 'error' ? '✖' : '✔'} ${v.latestTool.name}${v.latestTool.summary ? ` \`${esc(v.latestTool.summary)}\`` : ''}`
    : '（无工具调用记录）';
  const progressPart = v
    ? `\n**最后步骤**：${toolLine}\n**工具**：${v.completedTools}/${v.toolCount}${v.latestText ? `\n**最近输出**：\n${esc(v.latestText.slice(-600))}` : ''}`
    : '';
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: o.ok ? 'green' : 'red',
      title: { tag: 'plain_text', content: `${o.ok ? '✅ 已完成' : '❌ 已失败'} · ${rec.projectName || rec.cwd}` },
    },
    elements: [
      {
        tag: 'markdown',
        content: `**任务**：${esc(rec.title)}\n**耗时**：${fmtDuration(o.durationMs)}${progressPart}\n\n结果与「接着聊 / 回滚」按钮见下方最新消息里的结果卡。`,
      },
      { tag: 'note', elements: [{ tag: 'plain_text', content: '本卡片保留本轮最后执行进度；结果卡单独发送，方便在聊天底部直接看到' }] },
    ],
  });
}

export interface DevResultOpts {
  ok: boolean;
  durationMs: number;
  result?: string;
  error?: string;
  changes?: { stat: string; files: string[]; untrackedNew: string[] } | null;
  hasCheckpoint: boolean;
  /** 是否是「接着聊/追问」回合（结果卡提示语不同） */
  followup?: boolean;
}

/** 结果卡：总结 + 改动概览 + 接着聊表单 + 新任务/回滚按钮 */
export function buildDevResultCard(rec: DevSessionRecord, o: DevResultOpts): string {
  const title = o.ok
    ? `✅ Claude Code 完成 · ${rec.projectName || rec.cwd}`
    : `❌ Claude Code 失败 · ${rec.projectName || rec.cwd}`;
  const lines: string[] = [];
  lines.push(o.ok ? '**任务完成**' : '**任务失败**');
  lines.push(`**任务**：${esc(rec.title)}`);
  lines.push(`**耗时**：${fmtDuration(o.durationMs)}`);
  if (!o.ok && o.error) lines.push(`**错误**：${esc(String(o.error).slice(0, 300))}`);
  if (o.result) {
    const body = String(o.result).slice(0, 6000);
    lines.push(`\n${esc(body)}${String(o.result).length > 6000 ? '\n…（正文过长已截断）' : ''}`);
  }
  if (o.changes) {
    const ch = o.changes;
    if (ch.files.length || ch.untrackedNew.length) {
      lines.push(`\n**本次改动（${ch.files.length + ch.untrackedNew.length} 个文件）**`);
      if (ch.stat) lines.push('```\n' + esc(ch.stat.slice(0, 1500)) + '\n```');
      if (ch.untrackedNew.length) lines.push(`新增未跟踪文件：${ch.untrackedNew.slice(0, 12).map(esc).join('、')}${ch.untrackedNew.length > 12 ? ' 等' : ''}`);
    } else {
      lines.push('\n**本次改动**：相对检查点没有文件变化');
    }
  }
  const actions: any[] = [
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '💬 接着聊' },
      type: 'primary',
      value: { act: 'dev_arm_followup', sid: rec.id },
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '🆕 新任务' },
      type: 'default',
      value: { act: 'dev_new', sid: rec.id },
    },
  ];
  if (o.hasCheckpoint) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '↩ 回滚本次改动' },
      type: 'danger',
      value: { act: 'dev_rollback', sid: rec.id },
    });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: o.ok ? 'green' : 'red', title: { tag: 'plain_text', content: title } },
    elements: [
      { tag: 'markdown', content: lines.join('\n') },
      { tag: 'action', actions },
      {
        tag: 'form',
        name: 'dev_followup_form',
        elements: [
          {
            tag: 'input',
            name: 'followup',
            placeholder: { tag: 'plain_text', content: '输入要接着聊/追问的内容…' },
            max_length: 1000,
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '💬 接着聊（续同一个 Claude 会话）' },
            type: 'primary',
            name: 'dev_followup_submit',
            action_type: 'form_submit',
            value: { act: 'dev_followup', sid: rec.id },
          },
        ],
      },
      { tag: 'note', elements: [{ tag: 'plain_text', content: '完成后 4 小时内直接在本会话发消息即可续聊同一个 Claude 会话（应用重启后也能续，无需发命令）；发「/新」或点「🆕 新任务」结束续聊；「回滚」会把项目恢复到任务开始前的 git 检查点' }] },
    ],
  });
}

/** 开发项目的选择卡（只列代码工作区） */
export function buildDevProjectPickerCard(projects: any[], hint = ''): string {
  const lines = projects.map((p, i) => `${i + 1}. ${p.name}`);
  const buttons = projects.flatMap((p, i) => ([{
    tag: 'button',
    text: { tag: 'plain_text', content: `${i + 1}. ${String(p.name).slice(0, 18)}` },
    type: i === 0 ? 'primary' : 'default',
    value: { act: 'pick_dev_project', pid: p.id },
  }]));
  // 飞书 action 最多 4 个按钮：项目多时分多行
  const rows: any[] = [];
  for (let i = 0; i < buttons.length; i += 4) {
    rows.push({ tag: 'action', actions: buttons.slice(i, i + 4) });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: '🛠 远程开发 · 请选择项目' } },
    elements: [
      { tag: 'markdown', content: `${hint ? hint + '\n\n' : ''}要交给 Claude Code 改代码的项目：\n${lines.map((l) => `- ${l}`).join('\n')}` },
      ...rows,
      { tag: 'note', elements: [{ tag: 'plain_text', content: '点按钮选定并开始执行；也可回复「/开发 项目名 任务内容」直接开工' }] },
    ],
  });
}

export interface DevQuestionItem {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
}

/** AskUserQuestion 的远程交互卡：每个问题一组选项按钮 */
export function buildDevQuestionCard(qid: string, questions: DevQuestionItem[], selected: Record<number, string[]>, finished = false): string {
  const blocks: string[] = [];
  const actionRows: any[] = [];
  let currentIdx = -1;
  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi];
    const picked = selected[qi] || [];
    const done = picked.length > 0;
    if (!done && currentIdx < 0) currentIdx = qi;
    blocks.push(`${qi + 1}. **${esc(q.question)}**${q.multiSelect ? '（可多选）' : ''}${done ? `\n   已选：${picked.map(esc).join('、')}` : ''}`);
    if (done && !q.multiSelect) continue;
    if (done && q.multiSelect) continue;
    if (currentIdx !== qi) continue;
    const opts = (q.options || []).slice(0, 4);
    const btns = opts.map((opt, oi) => ({
      tag: 'button',
      text: { tag: 'plain_text', content: `${picked.includes(opt.label) ? '✓ ' : ''}${String(opt.label).slice(0, 20)}` },
      type: picked.includes(opt.label) ? 'primary' : 'default',
      value: { act: 'dev_q_opt', qid, qi, oi },
    }));
    actionRows.push({ tag: 'action', actions: btns });
    const desc = opts.map((o, oi) => `- \`${oi + 1}. ${esc(o.label)}\`：${esc(o.description || '')}`).join('\n');
    blocks.push(desc);
    const extra: any[] = [];
    if (q.multiSelect) {
      extra.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '✅ 本题选好了' },
        type: 'primary',
        value: { act: 'dev_q_done', qid, qi },
      });
    }
    extra.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '跳过本题' },
      type: 'default',
      value: { act: 'dev_q_skip', qid, qi },
    });
    extra.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '⏹ 取消提问' },
      type: 'danger',
      value: { act: 'dev_q_cancel', qid },
    });
    actionRows.push({ tag: 'action', actions: extra });
  }
  const header = finished ? '✅ 已收到你的选择' : '❓ Claude Code 需要你拍板';
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: finished ? 'green' : 'orange', title: { tag: 'plain_text', content: header } },
    elements: [
      { tag: 'markdown', content: finished ? blocks.join('\n\n') || '已处理' : `Claude Code 在继续之前想确认：\n\n${blocks.join('\n\n')}` },
      ...(finished ? [] : actionRows),
      { tag: 'note', elements: [{ tag: 'plain_text', content: finished ? '已把选择回传给 Claude Code' : '点选项按钮作答（多选需再点「本题选好了」）；点「跳过」让 Claude 自行判断' }] },
    ],
  });
}

/** 计划模式（ExitPlanMode）审批卡 */
export function buildDevPlanCard(pid: string, planText: string, decided?: 'allow' | 'deny'): string {
  const body = String(planText || '（计划内容为空）').slice(0, 6000);
  const elements: any[] = [
    { tag: 'markdown', content: `Claude Code 请求退出计划模式并按以下计划执行：\n\n${esc(body)}` },
  ];
  if (!decided) {
    elements.push({
      tag: 'action',
      actions: [
        { tag: 'button', text: { tag: 'plain_text', content: '✅ 批准计划，开始执行' }, type: 'primary', value: { act: 'dev_plan_ok', pid } },
        { tag: 'button', text: { tag: 'plain_text', content: '✏️ 不批准，继续完善计划' }, type: 'danger', value: { act: 'dev_plan_no', pid } },
      ],
    });
  } else {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: decided === 'allow' ? '已批准，按计划执行' : '未批准，已请 Claude Code 继续完善计划' }] });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: decided === 'allow' ? 'green' : decided === 'deny' ? 'grey' : 'orange', title: { tag: 'plain_text', content: decided ? (decided === 'allow' ? '✅ 计划已批准' : '✏️ 计划未批准') : '📋 Claude Code 计划待批准' } },
    elements,
  });
}

export const DEV_USAGE_TEXT = [
  '**远程开发（Claude Code）用法**',
  '• `/开发 项目名 任务内容` —— 在该项目目录新建 Claude Code 开发会话并执行',
  '• `/开发 任务内容` —— 用当前会话已绑定的代码项目',
  '• `/新` —— 结束当前续聊，下一条消息重新开始',
  '• `/停止` —— 中断正在执行的开发任务',
  '• `/状态` —— 查看当前开发会话状态',
  '• 任务完成后点「💬 接着聊」，或直接在本会话继续发消息（4 小时内有效）',
].join('\n');
