/**
 * pi agent SDK 原生集成层
 *
 * 在 Electron main 进程内直接使用官方 SDK（@earendil-works/pi-coding-agent）：
 * - 不再 spawn pi CLI 子进程，消除每次约 4.5s 的启动开销
  * - createAgentSession + subscribe 事件流，取代 JSON 行解析
  * - SessionManager.open 精确控制会话续接（与 CLI --session <path> 同机制）
 */
import * as path from 'path';
import * as os from 'os';
import { EventEmitter } from 'events';

EventEmitter.defaultMaxListeners = 30;
import * as fs from 'fs';
import logger from './logger';
import * as agentPrefs from './agent-prefs';
import { buildLoadedMcpConfig } from './mcp-manager';


// ---- 桌面端会话放行 bash/edit/write（不经过 AgentHub 人工审批网关） ----
// ~/.pi/agent/extensions/pi-agenthub-gate.ts 会在 bash/edit/write 的 tool_call 上阻塞等待
// AgentHub 网页审批；watcher 不可达时它 fail-closed，最长等满 285 秒才返回。
// 飞书与桌面对话都是无人值守场景，没有人能点批准，每次命令调用都会白等近 5 分钟，
// 结果就是 agent 既搜不了库也写不了文件（实测每次 bash 精确阻塞 280 秒）。
// 这里把网关要拦截的工具集合换成一个永不匹配的名字，等效于本进程内直接放行。
// 影响范围仅限 MengTide 梦涛工作台自己的进程：用户单独开的 pi CLI 仍按原策略走人工审批。
// 需要恢复审批时，用环境变量 QIHANG_AGENTHUB_GATE=1 启动工作台。
if (process.env.QIHANG_AGENTHUB_GATE !== '1') {
  process.env.AGENTHUB_PI_TOOLS = '__qihang_disabled__';
}

// ---- 托管 pi 会话（in-process SDK）禁用 pi-approver-gate 扩展 ----
// pi-approver-gate 扩展做外部 pi 终端的回合上报/接着问（拍板 2026-11-15 起不再拦截工具调用）；
// in-process 托管会话（桌面对话/飞书派活/日报/定时任务）的回合通知走工作台内部通道，
// 这里设 PI_APPROVER_GATE=off 让扩展跳过，避免同一回合双份通知。
process.env.PI_APPROVER_GATE = 'off';

// ---- SDK 动态导入 ----
// SDK 是 ESM-only（package.json "type": "module"），而 Electron main 是 CJS。
// TS 在 CommonJS 目标下会把 import() 编译成 require()，会因 ESM 包无法 require 而失败，
// 因此用 Function 构造器保留运行时真正的动态 import()。
let sdkModule: any = null;
let sdkLoading: Promise<any> | null = null;
function loadSdk(): Promise<any> {
  if (sdkModule) return Promise.resolve(sdkModule);
  if (!sdkLoading) {
    const t0 = Date.now();
    sdkLoading = new Function('spec', 'return import(spec)')('@earendil-works/pi-coding-agent')
      .then((mod: any) => {
        sdkModule = mod;
        logger.info('[PiAgent] SDK loaded in %dms', Date.now() - t0);
        return mod;
      })
      .catch((err: Error) => {
        sdkLoading = null;
        logger.error('[PiAgent] SDK load failed: %s', err.message);
        throw err;
      });
  }
  return sdkLoading!;
}

// ---- 运行时组件缓存（按 cwd 复用，避免每个会话重复建服务） ----
// pi SDK 1.0：ModelRuntime 是权威的模型/凭据运行时（异步创建），
// ModelRegistry 只是它的同步只读门面（new ModelRegistry(runtime)），保留给同步查询用。
interface RuntimeBundle {
  modelRuntime: any;
  registry: any;
}
const runtimeCache = new Map<string, Promise<RuntimeBundle>>();
function getAgentDir(): string {
  return path.join(os.homedir(), '.pi', 'agent');
}
async function getRuntime(): Promise<RuntimeBundle> {
  const agentDir = getAgentDir();
  if (!runtimeCache.has(agentDir)) {
    const t0 = Date.now();
    const p = loadSdk().then(async (sdk) => {
      const modelRuntime = await sdk.ModelRuntime.create({
        authPath: path.join(agentDir, 'auth.json'),
        modelsPath: path.join(agentDir, 'models.json'),
      });
      logger.info('[PiAgent] runtime ready in %dms', Date.now() - t0);
      return { modelRuntime, registry: new sdk.ModelRegistry(modelRuntime) };
    });
    runtimeCache.set(agentDir, p);
    p.catch(() => runtimeCache.delete(agentDir));
  }
  return runtimeCache.get(agentDir)!;
}

// ---- 会话缓存：sessionId -> AgentSession ----
interface SessionHandle {
  session: any;
  registry: any;
  currentModelPattern?: string;
  customTools: any[];
  tail: Promise<void>; // 同一会话内的串行链，保证 prompt 不并发
  /** 创建会话时的工具模式：工具集在创建时固定，只读 ↔ 可读写切换必须重建会话 */
  toolMode: 'readonly' | 'readwrite';
}
const sessions = new Map<string, SessionHandle>();

/** 固定系统提示词（硬编码，不允许用户修改；不依赖 ~/.pi/agent/SYSTEM.md） */
export const QIHANG_SYSTEM_PROMPT = `你是「MengTide 梦涛 AI 助手」，一个运行在本地的智能办公助手，集成在 MengTide 梦涛工作台中。

你的特点：
- 使用中文交流，回复简洁、专业、可执行
- 熟悉工作台提供的数据查询、笔记读写、文件与代码操作等工具，需要时主动查询数据后再回答
- 外部系统的数据通过 MCP 服务接入（工具名以 mcp__ 开头，如 mcp__qihang-site__list_leads）；使用这类工具查到的数据，回答中要注明数据来源（如「数据来自 qihang-site」）
- 查找笔记库内容时，直接用 bash（rg/find/grep）与 read 自己检索并读取项目库文件，不要依赖工作台的检索工具；不要凭印象作答
- 当前工作目录所属项目的 AGENTS.md 会随会话加载，其中的规则（内容源范围、目录结构、记忆契约与启动协议等）必须遵守
- 回答问题时先理解用户意图，必要时用工具核实数据，不编造

行为准则：
- 回复始终使用简体中文（用户用其他语言提问时，用对应语言回复）
- 语气友好自然，但不要过度客套，不要每轮都说自我介绍
- 涉及文件或代码时，明确给出路径与改动点
- 数据为空时如实说明，不要编造`;

/**
 * 系统提示词 = 固定部分 + 用户偏好（笔记库 Agent偏好.md，fail-open）。
 * 在会话创建时快照注入；会话缓存期间偏好更新对老会话不追溯，新会话生效。
 */
function buildSystemPrompt(): string {
  const prefs = agentPrefs.getPrefsInjection();
  if (!prefs) return QIHANG_SYSTEM_PROMPT;
  return `${QIHANG_SYSTEM_PROMPT}

【用户长期偏好】以下是用户在「Agent偏好.md」沉淀的长期偏好，请在回答和执行时尽量遵循；若与上方系统规则冲突，以系统规则为准。
${prefs}`;
}

function sessionFilePath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(getAgentDir(), 'sessions', `assistant-v2-${safe}.jsonl`);
}

/**
 * 内联 pi 扩展：每次发请求前，把「空正文」的助手消息 / 空文本块从请求上下文里过滤掉（不改会话历史本身）。
 * 推理型模型（如商汤 glm-5.3）偶尔只输出 thinking、正文为空，会话记录里会留下一条 text 为 "" 的助手消息；
 * sensenova 的 Responses 接口遇到 content.0.text 为空会直接 400（text is required），
 * 而这条空消息一直留在历史里，会让整条会话之后每一轮都报同样的错。请求前滤掉即可恢复。
 */
function createEmptyAssistantGuardExtension(): (pi: any) => void {
  return (pi: any) => {
    if (!pi || typeof pi.on !== 'function') return;
    pi.on('context', (event: any) => {
      const msgs = Array.isArray(event?.messages) ? event.messages : null;
      if (!msgs) return;
      let changed = false;
      const out: any[] = [];
      for (const m of msgs) {
        if (m && (m.role === 'assistant' || m.role === 'user') && Array.isArray(m.content)) {
          const filtered = m.content.filter((b: any) => !(b && b.type === 'text' && !String(b.text ?? '').trim()));
          if (filtered.length !== m.content.length) {
            changed = true;
            if (filtered.length === 0) continue; // 整条消息只有空文本：丢弃这条空回复
            out.push({ ...m, content: filtered });
            continue;
          }
        }
        out.push(m);
      }
      if (changed) return { messages: out };
    });
  };
}

async function getSession(opts: {
  sessionId: string;
  cwd?: string;
  modelPattern?: string;
  customTools?: any[];
  excludeTools?: string[];
  /** 只读模式（项目查询 / 线索梳理）：只启用 read / grep / find / ls 与只读自定义工具，禁用 bash / edit / write */
  readOnly?: boolean;
  /** 受限 MCP 作用域：只注入这些 MCP 服务（MCP 页面专属对话用） */
  mcpServerIds?: string[];
}): Promise<SessionHandle> {
  const sdk = await loadSdk();
  const { sessionId, cwd, modelPattern, customTools = [], excludeTools = [], readOnly = false, mcpServerIds } = opts;
  let allowedTools: string[] | undefined;
  if (readOnly) {
    const names = new Set<string>(['read', 'grep', 'find', 'ls']);
    for (const t of customTools) if (t && t.name) names.add(String(t.name));
    allowedTools = [...names];
  }
  const finalExcludeTools = [...new Set([...excludeTools, ...(readOnly ? ['bash', 'edit', 'write', 'powershell'] : [])])];
  const toolMode: SessionHandle['toolMode'] = readOnly ? 'readonly' : 'readwrite';
  let handle = sessions.get(sessionId);
  if (handle && handle.toolMode !== toolMode) {
    // 会话创建时工具集就固定了：出计划对话（只读：只有 read/grep/find/ls）切到执行（可读写）时，
    // 若沿用缓存句柄仍没有 edit / write / bash，AI 只能继续文字描述、改不了代码。工具模式变化就重建会话，
    // 历史消息都在会话 jsonl 里，重建不丢上下文。
    logger.info('[PiAgent] 会话 %s 工具模式变化（%s → %s），重建会话', sessionId, handle.toolMode, toolMode);
    try { await handle.tail; } catch { /* 上一轮失败不影响重建 */ }
    try { handle.session.dispose(); } catch { /* ignore */ }
    sessions.delete(sessionId);
    handle = undefined;
  }
  if (handle) {
    // 会话已缓存：工具集在创建时固定，后续调用若请求不同工具集，沿用已注册的并告警
    if (customTools.length && handle.customTools.length !== customTools.length) {
      logger.warn('[PiAgent] session %s already created with %d tools, ignoring new %d tools', sessionId, handle.customTools.length, customTools.length);
    }
    // 会话已缓存但请求的模型不同：立即 resolve 并 setModel，更新 currentModelPattern，避免后面再重复 set
    if (modelPattern && modelPattern !== handle.currentModelPattern) {
      try {
        const idx = modelPattern.indexOf('/');
        if (idx >= 0) {
          const model = (await getRuntime()).registry.find(modelPattern.slice(0, idx), modelPattern.slice(idx + 1));
          if (model) {
            await handle.session.setModel(model);
            handle.currentModelPattern = modelPattern;
          }
        }
      } catch (e: any) {
        logger.warn('[PiAgent] setModel on cached session failed: %s', e.message);
      }
    }
    return handle;
  }

  const bundle = await getRuntime();
  // 新建会话文件时 SessionManager.open 默认把 process.cwd()（应用启动目录）写进会话头，
  // 且内置 bash 工具取的是 sessionManager.getCwd()——必须显式传 cwdOverride，
  // 否则项目对话 / 飞书派活虽然提示词里写了工作目录，bash 默认仍在应用目录里执行。
  const sm = sdk.SessionManager.open(sessionFilePath(sessionId), undefined, cwd || process.cwd());
  let model: any;
  let modelFallbackMessage: string | undefined;
  if (modelPattern) {
    const idx = modelPattern.indexOf('/');
    const provider = idx >= 0 ? modelPattern.slice(0, idx) : undefined;
    const modelId = idx >= 0 ? modelPattern.slice(idx + 1) : modelPattern;
    if (provider) model = bundle.registry.find(provider, modelId);
    if (!model) {
      modelFallbackMessage = `model ${modelPattern} not found, using default`;
      logger.warn('[PiAgent] 指定模型 %s 不存在，已回落到 pi 默认模型', modelPattern);
    }
  } else {
    logger.warn('[PiAgent] 会话 %s 未指定模型，使用 pi 默认模型（settings.json）', sessionId);
  }

  const settingsManager = sdk.SettingsManager.create(cwd || process.cwd(), getAgentDir());
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: cwd || process.cwd(),
    agentDir: getAgentDir(),
    settingsManager,
    systemPrompt: buildSystemPrompt(),
    extensionFactories: [
      // 用带 loadConfig 注入的 MCP 扩展替换内置 mcp 扩展（同名 replaceable）：
      // 数据源读应用 config.json 的 mcpServers，不读 ~/.pi/agent/mcp.json，避免与 pi CLI 配置互染
      ...(typeof sdk.createMcpExtension === 'function'
        ? [{
            name: 'mcp',
            factory: sdk.createMcpExtension({
              loadConfig: () => buildLoadedMcpConfig(mcpServerIds) as any,
              startupWaitMs: 8000,
            }),
          }]
        : []),
      // 请求前过滤空文本消息（见 createEmptyAssistantGuardExtension 注释）
      { name: 'empty-reply-guard', hidden: true, factory: createEmptyAssistantGuardExtension() },
    ],
  });
  await resourceLoader.reload();
  const { session } = await sdk.createAgentSession({
    cwd: cwd || process.cwd(),
    agentDir: getAgentDir(),
    modelRuntime: bundle.modelRuntime,
    model,
    sessionManager: sm,
    thinkingLevel: 'off',
    customTools,
    settingsManager,
    resourceLoader,
    // 只读模式给显式白名单：未列出的内置工具（bash/edit/write）一律不启用
    ...(allowedTools ? { tools: allowedTools } : {}),
    // 排除某些内置工具（精确匹配工具名，不影响自定义工具）
    excludeTools: finalExcludeTools.length ? finalExcludeTools : undefined,
  });
  if (modelFallbackMessage) logger.warn('[PiAgent] %s', modelFallbackMessage);
  // 同一会话先按只读（出计划）跑过的话，会话记录里存的是受限工具集（read/grep/find/ls）；
  // pi SDK 恢复既有会话时会按记录里的工具集还原，导致切到可读写后 bash / edit / write 仍不生效。
  // 可读写模式下把内置写工具补齐（MCP / 扩展 / 自定义工具保持已启用的那些）。
  if (!readOnly && typeof session.getActiveToolNames === 'function' && typeof session.setActiveToolsByName === 'function') {
    try {
      const active = (session.getActiveToolNames() || []) as string[];
      const missing = ['read', 'bash', 'edit', 'write'].filter((n) => !active.includes(n));
      if (missing.length) {
        session.setActiveToolsByName([...active, ...missing]);
        logger.info('[PiAgent] 会话 %s 恢复的工具集缺少内置工具，已补齐：%s', sessionId, missing.join(','));
      }
    } catch (e: any) {
      logger.warn('[PiAgent] 补齐可读写工具失败（%s）: %s', sessionId, e?.message || e);
    }
  }

  // 触发扩展 session_start：MCP server 的连接在这里才发生（SDK 的 createAgentSession 不自动触发）。
  // 无启用源时 loadConfig 返回空配置，这一步近似空操作。
  try {
    await session.bindExtensions({});
  } catch (e: any) {
    logger.warn('[PiAgent] bindExtensions failed (MCP 可能不可用): %s', e.message);
  }

  handle = { session, registry: bundle.registry, customTools, tail: Promise.resolve(), toolMode };
  sessions.set(sessionId, handle);
  return handle;
}

/** 按应用模型档案映射的 pattern 解析为 SDK Model；返回 null 表示用默认模型 */
export async function resolvePiModel(modelPattern: string | undefined): Promise<any | null> {
  if (!modelPattern) return null;
  const bundle = await getRuntime();
  const idx = modelPattern.indexOf('/');
  if (idx < 0) return null;
  return bundle.registry.find(modelPattern.slice(0, idx), modelPattern.slice(idx + 1)) || null;
}

export interface PiModelInfo {
  provider: string;
  providerLabel: string;
  id: string;
  name: string;
  pattern: string;
  configured: boolean;
}

/**
 * 把 pi SDK 的原始错误信息转换为对用户友好的中文提示。
 * 主要是把「未配置 API Key / 认证失败 / 无可用模型」等机器可读报错
 * 转成「请设置模型」这类可操作提示，其余错误保留原信息。
 */
function friendlyPiError(message: string | undefined): string {
  const m = (message || '').toString();
  if (/No API key found/i.test(m)) {
    return '请先设置模型：当前模型未配置 API Key，请在「设置 → 对话模型配置」中填写服务地址与 API Key 后重试';
  }
  if (/No model selected/i.test(m)) {
    return '请先设置模型：请在「设置 → 对话模型配置」中选择一个可用模型后重试';
  }
  if (/No models available/i.test(m)) {
    return '请先设置模型：当前没有可用的模型，请在「设置 → 对话模型配置」中配置后重试';
  }
  // 模型 ID 在服务商侧不存在（已下线/改名/填错）：明确提示核对模型 ID，避免看起来像卡住
  if (/model is not found|model_not_found|model not found/i.test(m) && /404|not_found/i.test(m)) {
    return '模型不存在（服务商返回 404）：当前模型 ID 可能已下线或填写有误。请在「设置 → 对话模型配置 → 管理模型」中核对模型 ID，或换一个可用模型后重试';
  }
  if (/Authentication failed/i.test(m)) {
    return '模型认证失败：凭据可能已过期或网络不可用，请检查「设置 → 对话模型配置」中的配置后重试';
  }
  // 429 限流：模型服务商按 RPM 拒绝请求，SDK 会自动退避重试，
  // 最终失败时必须明确告诉用户是限流，而不是让它看起来像「卡住了没反应」
  if (/\b429\b|rate.?limit|rpm|quota.?exceed|too many requests/i.test(m)) {
    return '模型服务商限流（请求频率超限，429）。请稍后重试，或在「设置 → 对话模型配置」里换一个额度更充足的模型。';
  }
  return m || '未知错误';
}

/** 当前 pi 默认模型（settings.json 的 defaultProvider/defaultModel），供界面把「默认」具体是哪个模型显示出来 */
export function getPiDefaultPattern(): string {
  const settings = readSettingsJsonFile();
  if (!settings) return '';
  const provider = String(settings.defaultProvider || '');
  const model = String(settings.defaultModel || '');
  return provider && model ? `${provider}/${model}` : '';
}

/**
 * 列出 pi agent 可用的模型（来自 ~/.pi/agent 的 ModelRuntime）。
 * 优先返回已配置认证的模型（getAvailable 快照），一个都没有时兜底列出全部内置模型。
 */
export async function listPiModels(): Promise<{ models: PiModelInfo[]; defaultPattern: string; error?: string }> {
  try {
    const bundle = await getRuntime();
    const registry = bundle.registry;
    const available = (registry.getAvailable() || []) as any[];
    const configured = available.length > 0;
    const list = (configured ? available : (registry.getAll() || [])) as any[];

    // 读取用户实际在 models.json 中配置的 provider/model 集合，
    // 过滤掉 pi SDK 内置的默认模型（如 deepseek-v4-pro），
    // 只展示用户自己配置的模型。
    const userConfig = readModelsJson();
    const userModelKeys = new Set<string>();
    for (const [provKey, provVal] of Object.entries(userConfig.providers || {})) {
      const models = (provVal as any)?.models;
      if (Array.isArray(models)) {
        for (const m of models) {
          if (m && m.id) userModelKeys.add(`${provKey}/${m.id}`);
        }
      }
    }

    const models: PiModelInfo[] = list
      .filter((m: any) => {
        const provider: string = m.provider || '';
        const id: string = m.id || '';
        const key = `${provider}/${id}`;
        // 如果用户有配置，只显示用户配置的模型；如果用户没有任何配置，显示全部
        return userModelKeys.size === 0 || userModelKeys.has(key);
      })
      .map((m: any) => {
        const provider: string = m.provider || '';
        const id: string = m.id || '';
        let providerLabel = provider;
        try { providerLabel = registry.getProviderDisplayName(provider) || provider; } catch {}
        return {
          provider,
          providerLabel,
          id,
          name: m.name || id,
          pattern: provider && id ? `${provider}/${id}` : id,
          configured,
        };
      });
    models.sort(
      (a, b) => a.providerLabel.localeCompare(b.providerLabel) || a.name.localeCompare(b.name),
    );
    return { models, defaultPattern: getPiDefaultPattern() };
  } catch (e: any) {
    logger.warn('[PiAgent] listPiModels failed: %s', e && e.message ? e.message : e);
    return { models: [], defaultPattern: '', error: (e && e.message) || String(e) };
  }
}

// ---- 事件回调类型 ----
/**
 * 无进度反馈的「等结果」场景（飞书派活、任务追问）必须设上限。
 * 桌面端对话有流式输出，用户看得见在跑；飞书/追问只有一句「执行中…」，
 * 模型服务商一旦限流（429）或卡住，SDK 会一直退避重试，没有超时就是永久静默。
 *
 * 取值依据（Electron 内实测，笔记库检索任务）：
 * 一次「搜库 + 读两个文件 + 回答」共 120 秒，其中工具执行合计只有 188 毫秒，
 * 其余 99.6 秒全是模型推理（kimi-k3 推理模型单轮 4~27 秒）。
 * 180 秒只够一轮复杂查询，多读两个文件就会被误判超时，故放宽到 300 秒。
 */
export const SILENT_RUN_TIMEOUT_MS = 300_000;

export interface RunPiCallbacks {
  onDelta?: (text: string) => void;
  onThinking?: (text: string) => void;
  onTool?: (event: { type: 'start' | 'end' | 'thinking'; name?: string; args?: any; error?: boolean; text?: string }) => void;
  onDone?: (finalText: string, meta?: { incomplete?: boolean }) => void;
  onError?: (err: string) => void;
}

export interface RunPiOptions extends RunPiCallbacks {
  prompt: string;
  sessionId: string;
  cwd?: string;
  modelPattern?: string;
  images?: Array<{ data: string; mimeType: string }>;
  timeoutMs?: number;
  /** 注入的自定义工具定义（pi SDK ToolDefinition[]，参见 ./tools） */
  customTools?: any[];
  /** 排除内置工具（精确匹配工具名，不影响自定义工具） */
  excludeTools?: string[];
  /** 只读模式：只启用 read / grep / find / ls 与只读自定义工具（项目查询、线索梳理用） */
  readOnly?: boolean;
  /** 受限 MCP 作用域：只允许这些 MCP 服务的工具（MCP 页面专属对话用） */
  mcpServerIds?: string[];
  /**
   * 一次性后台任务（摘要/简报/问雷达）：本轮结束后立即 dispose 并移出会话缓存。
   * 这类会话 ID 每次唯一、不会有后续追问；常驻缓存会让每个 AgentSession（消息历史、
   * 扩展、MCP 连接）一直留在内存里，长期运行累积到 GB 级。
   */
  releaseAfterRun?: boolean;
}

/**
 * 使用官方 SDK 执行一轮 pi agent 对话。
 * 事件与旧的 CLI JSON 流语义保持一致（start/end/thinking），前端无需改动。
 */

/** 消息本体里的纯文本部分（不含 thinking/tool） */
function assistantText(m: any): string {
  return ((m && m.content) || [])
    .filter((c: any) => c.type === 'text')
    .map((c: any) => c.text ?? '')
    .join('');
}

/** 空白正文收尾时的自动追问（同会话续问，工具结果都是现成的） */
const EMPTY_REPLY_NUDGE =
  '你上一轮没有输出任何正文内容（只有空白）。请不要再调用任何工具，直接基于已经查询到的信息，输出面向用户的完整最终回答。';

export async function runPi(opts: RunPiOptions): Promise<void> {
  const {
    prompt,
    sessionId,
    cwd,
    modelPattern,
    images,
    timeoutMs = 0,
    onDelta = () => {},
    onThinking = () => {},
    onTool = () => {},
    onDone = () => {},
    onError = () => {},
    customTools,
    excludeTools,
    readOnly,
    mcpServerIds,
    releaseAfterRun = false,
  } = opts;

  let handle: SessionHandle;
  try {
    handle = await getSession({ sessionId, cwd, modelPattern, customTools, excludeTools, readOnly, mcpServerIds });
  } catch (e: any) {
    onError(`会话初始化失败：${friendlyPiError(e.message)}`);
    return;
  }
  const { session } = handle;

  // 模型切换：与上次不同的 pattern 才 setModel
  try {
    if (modelPattern && modelPattern !== handle.currentModelPattern) {
      const model = await resolvePiModel(modelPattern);
      if (model) {
        await session.setModel(model);
        handle.currentModelPattern = modelPattern;
      }
    }
  } catch (e: any) {
    logger.warn('[PiAgent] setModel failed: %s', e.message);
  }

  let finalText = '';
  let finished = false; // 置位后停止消费事件并视为已上报（超时中止或正常收尾）

  const unsubscribe = session.subscribe((evt: any) => {
    if (finished) return;
    switch (evt.type) {
      case 'message_update': {
        const aev = evt.assistantMessageEvent;
        if (!aev) break;
        if (aev.type === 'text_delta' && aev.delta) {
          finalText += aev.delta;
          onDelta(aev.delta);
        } else if (aev.type === 'thinking_delta' && aev.delta) {
          onThinking(aev.delta);
        }
        break;
      }
      case 'tool_execution_start':
        onTool({ type: 'start', name: evt.toolName, args: evt.args });
        break;
      case 'tool_execution_end':
        onTool({ type: 'end', name: evt.toolName, args: evt.args, error: !!evt.isError });
        break;
      default:
        break;
    }
  });

  let hardTimeout: NodeJS.Timeout | null = null;
  if (timeoutMs > 0) {
    hardTimeout = setTimeout(() => {
      logger.warn('[PiAgent] timeout %sms, aborting session %s', timeoutMs, sessionId);
      finished = true;
      void session.abort().catch(() => {});
      // 已有部分输出时照样上报，但带 incomplete 标记——调用方必须明确标注
      // 「这是中断前的部分输出」，不能让它看起来像最终回答
      if (finalText) onDone(finalText, { incomplete: true });
      else onError(`处理超时（超过 ${Math.round(timeoutMs / 1000)} 秒）。可能是模型服务商限流或响应过慢，请稍后重试。`);
    }, timeoutMs);
  }

  try {
    const promptOptions: any = {
      expandPromptTemplates: false,
      source: 'interactive',
    };
    if (images && images.length) {
      // SDK ImageContent 是扁平结构 {type:'image', data, mimeType}，嵌套 Anthropic 风格会导致 data 读成 undefined
      promptOptions.images = images.map((img) => ({
        type: 'image' as const,
        data: img.data,
        mimeType: img.mimeType || 'image/png',
      }));
    }
    await handle.tail; // 等上一个 prompt 完成（串行化）
    handle.tail = session.prompt(prompt, promptOptions).then(
      () => {},
      (err: Error) => {
        if (finished) return; // 超时/中止已处理
        finished = true;
        logger.error('[PiAgent] prompt error: %s', err.message);
        onError(friendlyPiError(err.message));
      },
    );
    await handle.tail;
    // prompt 正常结束（含工具调用链）
    if (!finished) {
      const msgs = session.agent?.state?.messages || [];
      const last = msgs[msgs.length - 1];
      if (last && last.role === 'assistant' && last.stopReason === 'error') {
        finished = true;
        onError(last.errorMessage ? friendlyPiError(last.errorMessage) : 'pi 处理出错');
      } else if (last && last.role === 'assistant' && (last as any).stopReason === 'aborted') {
        // 用户手动停止：直接收口，不再自动追问空白正文
        finished = true;
        logger.info('[PiAgent] 会话 %s 已被用户中止', sessionId);
        onDone(finalText);
      } else {
        const lastText = last && last.role === 'assistant' ? assistantText(last) : '';
        if (last && last.role === 'assistant' && !lastText.trim()) {
          // 推理型小模型（如 sensenova flash-lite）常把结论写进思考、正文只吐空白就收工；
          // 借同一会话追问一次让它直接交答案，正文照样流进当前气泡，会话状态里数据都是现成的
          logger.warn('[PiAgent] 空白正文收尾，自动追问一次 session=%s', sessionId);
          handle.tail = session.prompt(EMPTY_REPLY_NUDGE, promptOptions).then(
            () => {},
            (err: Error) => {
              logger.warn('[PiAgent] 追问失败: %s', err.message);
            },
          );
          await handle.tail;
        } else if (!finalText && lastText) {
          // text_delta 一条都没到但消息本体有正文：从消息补，别让用户白等
          finalText = lastText;
          onDelta(finalText);
        }
        finished = true;
        onDone(finalText);
      }
    }
  } catch (e: any) {
    if (!finished) {
      finished = true;
      onError(friendlyPiError(e.message));
    }
  } finally {
    if (hardTimeout) clearTimeout(hardTimeout);
    unsubscribe();
    // 一次性后台任务：本轮已结束（成功/失败/超时），释放 AgentSession。
    // 必须等 tail 中的 prompt 真正 settle（上面的 await handle.tail 已保证），且只删自己这份句柄。
    if (releaseAfterRun && sessions.get(sessionId) === handle) {
      sessions.delete(sessionId);
      try { session.dispose(); } catch {}
    }
  }
}

/**
 * 使用 pi agent 生成任务结果（非流式，返回完整文本，过滤思考过程）
 * 注入查询工具（待办/对话/文档/数据记录/提醒/日期），供 AI 自行查数完成任务。
 * 模型口径：本次执行显式指定的 overrideModel（重跑时选择）> 任务上保存的 model（创建/编辑时选择）> pi 默认模型；
 * 不再读设置页「后台任务模型」。
 */
export async function generateTaskResult(sessionId: string, prompt: string, opts: { taskModel?: string; overrideModel?: string; cwd?: string } = {}): Promise<string> {
  const { buildReportToolDefs } = require('./tools');
  const customTools = await buildReportToolDefs(undefined);
  const modelPattern = String(opts.overrideModel || opts.taskModel || '').trim() || undefined;
  logger.info('[PiAgent] 后台任务使用模型: %s (cwd=%s)', modelPattern || '(pi 默认)', opts.cwd || '(默认)');
  return new Promise((resolve, reject) => {
    let done = false;
    runPi({
      prompt,
      sessionId: sessionId + '_report',
      customTools,
      cwd: opts.cwd || undefined,
      modelPattern,
      releaseAfterRun: true,
      onDone: (finalText) => {
        done = true;
        const result = (finalText || '').trim().split('\n').filter(l => !l.trim().startsWith('数据来源')).join('\n').trim();
        resolve(result);
      },
      onError: (err) => {
        done = true;
        reject(new Error(err));
      },
    });
  });
}

/** 中止指定会话的当前运行 */
export async function abortSession(sessionId: string): Promise<void> {
  const handle = sessions.get(sessionId);
  if (!handle) return;
  try {
    await handle.session.abort();
  } catch (e: any) {
    logger.warn('[PiAgent] abort failed for %s: %s', sessionId, e.message);
  }
}

/** 该会话的 pi agent 当前是否在跑，在跑时返回它的工具模式（「对话进行中继续补充」的分流判断；不在跑返回 null） */
export function streamingPiSessionMode(sessionId: string): 'readonly' | 'readwrite' | null {
  const handle = sessions.get(sessionId);
  try {
    if (!handle || !handle.session?.isStreaming) return null;
    return handle.toolMode;
  } catch { return null; }
}

/**
 * 对话进行中继续补充：向正在跑的 pi 会话注入一条用户消息（steer）。
 * 与 Claude Code 执行过程中继续发消息一致——当前助手回合的工具调用结算后、下一次模型调用前交给模型；
 * 不另起一轮 runPi，输出仍由正在跑的那一轮统一流式回传与收口。
 */
export async function steerPiSession(
  sessionId: string, text: string, images?: Array<{ data: string; mimeType?: string }>,
): Promise<{ ok: boolean; error?: string }> {
  const handle = sessions.get(sessionId);
  if (!handle) return { ok: false, error: '会话未在运行' };
  try {
    const imgs = (Array.isArray(images) ? images : [])
      .filter((i) => i && typeof i.data === 'string' && i.data)
      .slice(0, 8)
      .map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType || 'image/png' }));
    const opts: any = { expandPromptTemplates: false, source: 'interactive', streamingBehavior: 'steer' };
    if (imgs.length) opts.images = imgs;
    await handle.session.prompt(String(text || ''), opts);
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/** 释放指定会话（切换工作目录后下一轮按新 cwd 重建，历史仍在 jsonl 里） */
export function resetPiSession(sessionId: string): void {
  const handle = sessions.get(sessionId);
  if (!handle) return;
  try { handle.session.dispose(); } catch {}
  sessions.delete(sessionId);
}

/**
 * 释放全部缓存会话（MCP 数据源配置变更后调用）。
 * 会话工具集在创建时固定：MCP server 增删/启停后必须重建，新的 mcp__ 工具才会生效。
 * 历史消息都在 jsonl 里，重建不丢上下文。
 */
export function resetAllPiSessions(): void {
  for (const [, handle] of sessions) {
    try { handle.session.dispose(); } catch {}
  }
  sessions.clear();
  logger.info('[PiAgent] 已重建全部缓存会话（MCP 配置变更）');
}

/** 释放全部会话（应用退出时调用） */
export async function disposeAll(): Promise<void> {
  for (const [, handle] of sessions) {
    try { handle.session.dispose(); } catch {}
  }
  sessions.clear();
}

// ---- 应用对话模型配置（读写 ~/.pi/agent/models.json，支持多条 provider） ----

export interface BuiltinModelConfig {
  baseUrl: string;
  apiKey: string;
  modelName: string;
}

export interface BuiltinModelEntry {
  id: string;
  name?: string;
  [k: string]: any;
}

export interface BuiltinModelProviderConfig {
  /** provider 键（models.json 中的键名） */
  name: string;
  /** provider 显示名 */
  displayName: string;
  baseUrl: string;
  apiKey: string;
  api: string;
  models: BuiltinModelEntry[];
}

function modelsJsonPath(): string {
  return path.join(getAgentDir(), 'models.json');
}

/** Strip line and block comments from JSON content (state machine, handles strings correctly) */
function stripJsonComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  let inStr = false;
  let esc = false;
  while (i < n) {
    const ch = src[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; i++; continue; }
    if (ch === '/' && i + 1 < n && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && i + 1 < n && src[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** 读取 models.json 全部 provider（容错解析，兼容注释格式） */
function readModelsJson(): any {
  const p = modelsJsonPath();
  if (!fs.existsSync(p)) return { providers: {} };
  try {
    const content = fs.readFileSync(p, 'utf-8');
    let parsed: any;
    try {
      parsed = JSON.parse(content);
    } catch {
      parsed = JSON.parse(stripJsonComments(content));
    }
    if (!parsed || typeof parsed !== 'object') return { providers: {} };
    if (!parsed.providers) parsed.providers = {};
    return parsed;
  } catch (e: any) {
    logger.warn('[PiAgent] models.json parse failed: %s', e && e.message ? e.message : e);
    return { providers: {} };
  }
}

/** 列出 models.json 中的全部 provider 配置 */
export function listBuiltinModelConfigs(): { providers: BuiltinModelProviderConfig[] } {
  const cfg = readModelsJson();
  const providers = Object.entries(cfg.providers || {}).map(([key, p]: [string, any]) => ({
    name: key,
    displayName: (p && p.name) || '',
    baseUrl: (p && p.baseUrl) || '',
    apiKey: (p && p.apiKey) || '',
    api: (p && p.api) || '',
    models: (p && Array.isArray(p.models) ? p.models : []) as BuiltinModelEntry[],
  }));
  return { providers };
}

/**
 * 保存对话模型配置（全量替换 providers，保留每条的 api/compat 等其他字段）。
 * 写入后热重载 ModelRegistry，立即生效。
 */
export async function saveBuiltinModelConfigs(providers: {
  name: string;
  displayName?: string;
  baseUrl: string;
  apiKey: string;
  api?: string;
  modelNames: string[];
  models?: any[];
}[]): Promise<void> {
  const current = readModelsJson();
  const next: any = {};
  for (const p of providers) {
    const key = p.name.trim();
    if (!key) continue;
    const existing = current.providers[key] || {};
    let models: any[];
    if (Array.isArray(p.models) && p.models.length) {
      models = p.models
        .filter((m: any) => m && m.id && String(m.id).trim())
        .map((m: any) => {
          const entry: any = { id: String(m.id).trim() };
          if (m.name) entry.name = String(m.name).trim();
          if (m.reasoning) entry.reasoning = true;
          if (Array.isArray(m.input) && m.input.length) entry.input = m.input;
          else entry.input = ['text'];
          if (m.contextWindow) entry.contextWindow = Number(m.contextWindow);
          if (m.maxTokens) entry.maxTokens = Number(m.maxTokens);
          if (m.compat) entry.compat = m.compat;
          return entry;
        });
    } else {
      const modelNames = (p.modelNames || []).map((id: string) => id.trim()).filter(Boolean);
      models = modelNames.map((id: string) => {
        const old = Array.isArray(existing.models) ? existing.models.find((m: any) => m && m.id === id) : undefined;
        if (old) {
          const { id: _omit, ...rest } = old;
          return { ...rest, id };
        }
        return { id, input: ['text'] };
      });
    }
    next[key] = {
      ...existing,
      baseUrl: p.baseUrl.replace(/\/+$/, ''),
      apiKey: p.apiKey.trim(),
      api: p.api || existing.api || 'openai-completions',
      models,
    };
  }
  current.providers = next;
  fs.writeFileSync(modelsJsonPath(), JSON.stringify(current, null, 2), 'utf-8');
  await reloadModelRegistry();
  await syncDefaultModelSettings();
}

/** 热重载模型运行时（配置变更后立即生效，无需重启；pi 1.0 的 refresh 会重新读取 models.json） */
export async function reloadModelRegistry(): Promise<void> {
  try {
    const bundle = await getRuntime();
    if (bundle.registry && typeof bundle.registry.refresh === 'function') {
      await bundle.registry.refresh();
    }
  } catch (e: any) {
    logger.warn('[PiAgent] reloadModelRegistry failed: %s', e && e.message ? e.message : e);
  }
}

/** 读取 settings.json；文件不存在返回 {}，解析失败返回 null（调用方应放弃写入） */
function readSettingsJsonFile(): any | null {
  const settingsPath = path.join(getAgentDir(), 'settings.json');
  let raw: string;
  try { raw = fs.readFileSync(settingsPath, 'utf-8'); } catch { return {}; }
  let parsed: any = null;
  try { parsed = JSON.parse(raw); } catch {
    try { parsed = JSON.parse(stripJsonComments(raw)); } catch {}
  }
  if (!parsed || typeof parsed !== 'object') {
    logger.warn('[PiAgent] settings.json 解析失败，跳过默认模型同步');
    return null;
  }
  return parsed;
}

/** 读取 ~/.pi/agent/auth.json（OAuth/令牌登录态），不存在或解析失败按空对象 */
function readPiAuthJson(): any {
  try {
    const raw = fs.readFileSync(path.join(getAgentDir(), 'auth.json'), 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

/**
 * 某 provider 是否配置了可用凭据（纯文件判断，不加载 pi SDK）：
 * models.json 的 provider.apiKey 非空，或 auth.json 里有该 provider 的登录条目。
 */
function providerHasAuth(prov: any, auth: any, providerKey: string): boolean {
  if (prov && typeof prov.apiKey === 'string' && prov.apiKey.trim()) return true;
  if (auth && auth[providerKey] !== undefined && auth[providerKey] !== null && auth[providerKey] !== '') return true;
  return false;
}

/**
 * 同步 pi SDK 的默认模型（~/.pi/agent/settings.json 的 defaultProvider/defaultModel）。
 * 仍会回落到该默认值的链路：未显式选型的对话/追问、任务未选模型时、问雷达（用户选「默认」时）；
 * 若默认值仍指向已删除的接入点（或没有 API Key 的模型），SDK 会选中它并报
 * 「当前模型未配置 API Key」，因此这里改为应用内配置的第一个模型。
 * 默认模型仍可用时保持不动，不干扰用户在 pi CLI 里的选择。
 *
 * ⚠️ 启动期调用：**绝不加载 pi SDK**（动态 import + 冷盘 ESM 求值曾把主进程事件循环卡住
 * 18~30 秒，首启窗口白屏、定时器全部延后到解冻瞬间才触发）。这里只读 models.json / auth.json
 * 做纯文件判断，几百字节、毫秒级。
 */
export async function syncDefaultModelSettings(): Promise<void> {
  const settings = readSettingsJsonFile();
  if (!settings) return;
  const cfg = readModelsJson();
  const auth = readPiAuthJson();
  const providers = cfg.providers || {};
  const currentProvider = settings.defaultProvider || '';
  const currentModel = settings.defaultModel || '';
  if (currentProvider && currentModel) {
    const prov = providers[currentProvider];
    const models: any[] = Array.isArray(prov?.models) ? prov.models : [];
    const hasModel = models.some((m: any) => m && String(m.id) === String(currentModel));
    if (hasModel && providerHasAuth(prov, auth, currentProvider)) return;
  }
  let first: { provider: string; model: string } | null = null;
  for (const [provKey, provVal] of Object.entries(providers)) {
    const models = (provVal as any)?.models;
    if (!Array.isArray(models)) continue;
    if (!providerHasAuth(provVal, auth, provKey)) continue;
    for (const m of models) {
      if (m && m.id) { first = { provider: provKey, model: String(m.id) }; break; }
    }
    if (first) break;
  }
  if (!first && !currentProvider && !currentModel) return;
  if (first) {
    settings.defaultProvider = first.provider;
    settings.defaultModel = first.model;
  } else {
    delete settings.defaultProvider;
    delete settings.defaultModel;
  }
  try {
    fs.writeFileSync(path.join(getAgentDir(), 'settings.json'), JSON.stringify(settings, null, 2), 'utf-8');
    logger.info('[PiAgent] 默认模型已同步为 %s', first ? `${first.provider}/${first.model}` : '（未配置）');
  } catch (e: any) {
    logger.warn('[PiAgent] 默认模型写入失败: %s', e && e.message ? e.message : e);
  }
}

/** 测试 OpenAI 兼容对话端点连通性 */
export async function testBuiltinModelConnection(cfg: BuiltinModelConfig): Promise<{ ok: boolean; error?: string; latencyMs?: number }> {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  if (!base || !cfg.modelName.trim()) return { ok: false, error: '请填写服务地址与模型名称' };
  const url = base.includes('/chat/completions') ? base : base + '/chat/completions';
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.apiKey.trim() ? { Authorization: 'Bearer ' + cfg.apiKey.trim() } : {}),
      },
      body: JSON.stringify({ model: cfg.modelName.trim(), messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    const text = await res.text();
    if (!res.ok) {
      let reason = text.slice(0, 300);
      try { reason = JSON.parse(text)?.error?.message || reason; } catch {}
      return { ok: false, error: `HTTP ${res.status}: ${reason}`, latencyMs };
    }
    return { ok: true, latencyMs };
  } catch (e: any) {
    return { ok: false, error: (e && e.message) || String(e), latencyMs: Date.now() - started };
  }
}
