/**
 * AI 生成（复用 pi agent 通道）
 *
 * 供摘要、简报、问雷达、偏好草稿等后台任务调用；独立 session（前缀 aitool_），
 * 默认不注入本地工具；可传 customTools（如周报查询工具）。
 */
import { runPi } from './pi-agent';
import * as agentPrefs from './agent-prefs';

export interface AiToolGenerateOptions {
  prompt: string;
  sessionId: string;
  onDelta?: (text: string) => void;
  /** 工具调用进度回调（出计划时用于展示正在读哪些代码） */
  onTool?: (event: { type: 'start' | 'end' | 'thinking'; name?: string; args?: any; error?: boolean; text?: string }) => void;
  customTools?: any[];
  /** 工作目录（只读读仓库代码时需要：内置 read/grep/find/ls 以此为根） */
  cwd?: string;
  /** 只读模式：只启用 read / grep / find / ls，禁用 bash / edit / write，保证不改任何文件 */
  readOnly?: boolean;
  /** 指定模型（provider/modelId 形如 openrouter/anthropic/claude-sonnet-4）；缺省用 pi 默认模型 */
  modelPattern?: string;
  /** 硬超时毫秒数（缺省 5 分钟；超时经由 runPi 中止会话并报「可能是限流」） */
  timeoutMs?: number;
  /** 附图（原始需求截图等）：data 为 base64（不含 data: 前缀），交给 pi 多模态识别 */
  images?: Array<{ data: string; mimeType: string }>;
  /**
   * 一次性后台任务：完成后立即释放 pi 会话。
   * 摘要、简报、问雷达等每次 ID 唯一、无需续聊的调用应传 true。
   */
  releaseAfterRun?: boolean;
}

/** 非流式生成结果：text 为完整文本；incomplete=true 表示是超时 / 中止前的部分输出，不是最终回答 */
export interface AiGenerateResult { text: string; incomplete: boolean }

/**
 * 用 pi agent 生成内容（非流式，带完整性标记）。
 * 超时时 runPi 会把中断前的部分输出连同 incomplete=true 一起交出，要求调用方明确标注——
 * 只有 generateWithPi 的旧签名会把这个标记吞掉，摘要这类"半截稿不能落库"的调用方应改用本函数。
 * 模型口径：显式传入的 modelPattern > pi 默认模型。
 */
export async function generateWithPiMeta(opts: AiToolGenerateOptions): Promise<AiGenerateResult> {
  const { prompt, sessionId, onDelta, onTool, customTools, cwd, readOnly, modelPattern, timeoutMs = 300000, releaseAfterRun = false, images } = opts;
  const effectiveModel = modelPattern || undefined;
  // Agent 偏好注入：用户在笔记库「Agent偏好.md」沉淀的长期偏好，统一在咽喉处带上
  // （fail-open：无偏好 / 读取失败时不加任何东西，绝不阻断调用）
  const prefsBlock = agentPrefs.getPrefsInjection();
  const fullPrompt = prefsBlock
    ? `【用户长期偏好】以下是用户沉淀的长期偏好，请在完成当前任务的前提下尽量遵循；若与当前任务的输出格式要求冲突，以当前任务的格式要求为准。\n${prefsBlock}\n\n${prompt}`
    : prompt;
  return new Promise((resolve, reject) => {
    let done = false;
    const timeout = setTimeout(() => {
      if (!done) { done = true; reject(new Error(`生成超时（${Math.round(timeoutMs / 60000)}分钟），请重试`)); }
    }, timeoutMs + 5000);

    runPi({
      prompt: fullPrompt,
      sessionId: 'aitool_' + sessionId,
      customTools,
      cwd,
      readOnly,
      modelPattern: effectiveModel,
      timeoutMs,
      releaseAfterRun,
      images,
      onDelta,
      onTool,
      onDone: (finalText, meta) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        resolve({ text: (finalText || '').trim(), incomplete: !!meta?.incomplete });
      },
      onError: (err) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        reject(new Error(err));
      },
    });
  });
}

/**
 * 用 pi agent 生成内容（非流式返回完整文本；旧签名，保持兼容）。
 * 注意：超时时的部分输出会被当作完整文本返回——需要拒绝半截稿的调用方请改用 generateWithPiMeta。
 * 使用独立 session（前缀 aitool_），默认不注入本地工具；可传 customTools。
 * 模型口径：显式传入的 modelPattern > pi 默认模型。
 */
export async function generateWithPi(opts: AiToolGenerateOptions): Promise<string> {
  return (await generateWithPiMeta(opts)).text;
}
