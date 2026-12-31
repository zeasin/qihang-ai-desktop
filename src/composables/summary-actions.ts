/**
 * AI 会话摘要 → 待办 / 工作项（雷达会话详情、摘要详情、会话档案卡片共用）。
 * 归入工作项后可直接在工作项里一键让智能体调研出计划、再交智能体执行，形成完整闭环。
 */
export interface SummarySource {
  tool: string;
  sessionId: string;
  title?: string;
  summary?: string;
  firstUser?: string;
  originalQuestion?: string;
  projectDir?: string;
}

function api(): any {
  return (window as any).electronAPI;
}

/** 摘要标题：优先会话标题，其次摘要首行 / 原始问题 */
export function summaryTitleOf(src: SummarySource): string {
  const t = String(src.title || '').replace(/\s+/g, ' ').trim();
  if (t && t !== '（无标题）') return t.slice(0, 80);
  const line = String(src.summary || '')
    .split('\n')
    .map((l) => l.replace(/^[#>*\-\s`]+/, '').trim())
    .find(Boolean) || '';
  const fallback = line || String(src.firstUser || src.originalQuestion || '').replace(/\s+/g, ' ').trim() || 'AI 会话跟进';
  return fallback.slice(0, 80);
}

/** 记为待办：写入笔记库待办清单（qihang-work/待办.md） */
export async function summaryToTodo(src: SummarySource): Promise<{ ok: boolean; error?: string }> {
  const title = summaryTitleOf(src);
  if (!title) return { ok: false, error: '没有可用标题' };
  try {
    const r = await api().noteTodo.add({ title });
    return r?.ok ? { ok: true } : { ok: false, error: r?.error || '写入待办失败' };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 归入工作项：以摘要正文建工作项并关联会话与摘要正本；已归入过返回原工作项 */
export async function summaryToWorkItem(src: SummarySource): Promise<{ ok: boolean; id?: number; error?: string }> {
  let sourceNoteRel: string | undefined;
  try {
    const r = await api().radar.summaryNoteFile(src.tool, src.sessionId);
    if (r?.ok && r.rel) sourceNoteRel = String(r.rel);
  } catch { /* 没有摘要正本也能归入工作项 */ }
  try {
    const item = await api().work.fromSummary({
      tool: src.tool,
      sessionId: src.sessionId,
      title: summaryTitleOf(src),
      summary: String(src.summary || ''),
      firstUser: String(src.firstUser || src.originalQuestion || ''),
      projectDir: String(src.projectDir || ''),
      sourceNoteRel,
    });
    if (!item?.id) return { ok: false, error: '创建工作项失败' };
    return { ok: true, id: Number(item.id) };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}
