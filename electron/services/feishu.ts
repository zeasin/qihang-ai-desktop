import logger from './logger';

// 飞书 SDK 体积较大，延迟到真正启动 Bot 时再异步加载，避免同步 require 堵住启动主线程。
let larkModule: any = null;
let larkLoading: Promise<any> | null = null;
function loadLark(): Promise<any> {
  if (larkModule) return Promise.resolve(larkModule);
  if (!larkLoading) {
    larkLoading = new Function('spec', 'return import(spec)')('@larksuiteoapi/node-sdk')
      .then((mod: any) => {
        larkModule = mod?.default || mod;
        return larkModule;
      })
      .catch((err: any) => {
        larkLoading = null;
        throw err;
      });
  }
  return larkLoading!;
}

let webhookUrl: any = null;
let wsClient: any = null;
let client: any = null;
let running = false;
let messageHandler: any = null;
let cardActionHandler: any = null;
/** 最近一次 start() 的入参：长连接放弃重连后按它自动重建 */
let lastStartConfig: any = null;

/** 设置卡片按钮回调处理器（点击按钮时触发，入参见 card.action.trigger 事件结构） */
function setCardActionHandler(fn: ((action: any) => void) | null) {
  cardActionHandler = fn;
}

// ========== 长连接状态 ==========
// 「运行中」只说明 Bot 启动过，不代表长连接真的通着。SDK 默认不做存活探测：
// 睡眠唤醒 / Wi-Fi 切换后的半开连接不会报错，表现为「Bot 运行中，但消息收不到」。
// 这里把连接状态记下来（写日志 + 供设置页/托盘查询），并在 SDK 放弃重连时自动重建。

export type FeishuConnState = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'failed';

export interface FeishuConnInfo {
  running: boolean;
  state: FeishuConnState;
  /** 进入当前状态的时间戳 */
  since: number;
  /** 最近一次收到事件（消息 / 卡片回调）的时间戳，0 = 还没收到过 */
  lastEventAt: number;
}

let connState: FeishuConnState = 'stopped';
let connStateAt = Date.now();
let lastEventAt = 0;
let restartTimer: any = null;
let connListener: ((info: FeishuConnInfo) => void) | null = null;
/** SDK 放弃重连后隔多久重建长连接 */
const RESTART_DELAY_MS = 30 * 1000;
/** 每次 ping 后多少秒内没有任何入站帧就判定连接已死 */
const PING_TIMEOUT_SEC = 20;
/** 握手超时：DNS / 代理 / NAT 卡住时不让 connect 无限挂着 */
const HANDSHAKE_TIMEOUT_MS = 15 * 1000;

function setConnState(next: FeishuConnState, detail = '') {
  if (connState !== next) {
    connState = next;
    connStateAt = Date.now();
  }
  logger.info('[Feishu] 长连接状态 → %s%s', next, detail ? `（${detail}）` : '');
  if (connListener) {
    try { connListener(getConnectionInfo()); } catch { /* 监听方出错不影响连接 */ }
  }
}

/** 长连接状态快照（设置页 / 托盘用） */
function getConnectionInfo(): FeishuConnInfo {
  return { running, state: connState, since: connStateAt, lastEventAt };
}

/** 订阅连接状态变化（托盘用它刷新「运行中」字样） */
function setConnectionListener(fn: ((info: FeishuConnInfo) => void) | null) {
  connListener = fn;
}

/** SDK 自带日志只打控制台，打包后看不到：转进 app.log，断开 / 重连才有迹可循 */
const sdkLogger = {
  trace() {},
  debug() {},
  info: (msg: any[]) => logger.info('[LarkWS] %s', msg.join(' ')),
  warn: (msg: any[]) => logger.warn('[LarkWS] %s', msg.join(' ')),
  error: (msg: any[]) => logger.error('[LarkWS] %s', msg.join(' ')),
};

/**
 * SDK 放弃重连（重试次数耗尽 / 服务端繁忙被判为不可重试）后自动重建长连接。
 * 不重建的话 Bot 会一直显示「运行中」却永远收不到事件，只能靠人工重启。
 */
function scheduleRestart(reason: string) {
  if (!running || restartTimer) return;
  logger.error('[Feishu] 长连接已放弃重连：%s；%d 秒后自动重建', reason, RESTART_DELAY_MS / 1000);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (running && lastStartConfig) void start(lastStartConfig, messageHandler);
  }, RESTART_DELAY_MS);
}

// ========== 最近发送人 ==========
// 设置页「我的飞书 open_id」靠它一键填入：open_id 在飞书客户端里无处可查，只能从事件里拿。
// 姓名拿得到就记（卡片回调带 operator.name；群消息按群成员列表补），拿不到留空。
export interface FeishuSender {
  openId: string;
  name: string;
  /** 最近一次是从私聊还是群聊发来的；未知为空串 */
  chatType: string;
  at: number;
}

const RECENT_SENDER_MAX = 30;
const recentSenders = new Map<string, FeishuSender>();
/** 每个群的成员名单上次拉取时间（一小时拉一次就够） */
const chatMemberFetchedAt = new Map<string, number>();

function rememberSender(openId: string, patch: { name?: string; chatType?: string }): void {
  if (!openId) return;
  const prev = recentSenders.get(openId);
  recentSenders.delete(openId);
  recentSenders.set(openId, {
    openId,
    name: patch.name || (prev ? prev.name : ''),
    chatType: patch.chatType || (prev ? prev.chatType : ''),
    at: Date.now(),
  });
  while (recentSenders.size > RECENT_SENDER_MAX) {
    const oldest = recentSenders.keys().next().value;
    if (oldest === undefined) break;
    recentSenders.delete(oldest);
  }
}

/** 已知的发送人姓名（提示词里称呼提问人用）；没记录过返回空串 */
function getSenderName(openId: string): string {
  return recentSenders.get(openId)?.name || '';
}

/** 最近发过消息 / 点过卡片按钮的飞书用户，按最近活跃排序 */
function listRecentSenders(): FeishuSender[] {
  return [...recentSenders.values()].sort((a, b) => b.at - a.at);
}

/** 按群成员名单补全群内发送人的姓名；尽力而为，失败不影响消息处理 */
async function fillNamesFromChat(chatId: string): Promise<void> {
  if (!client || !chatId) return;
  if (Date.now() - (chatMemberFetchedAt.get(chatId) || 0) < 60 * 60 * 1000) return;
  chatMemberFetchedAt.set(chatId, Date.now());
  try {
    const res: any = await client.im.chatMembers.get({
      path: { chat_id: chatId },
      params: { member_id_type: 'open_id', page_size: 100 },
    });
    for (const m of res?.data?.items || []) rememberSender(m.member_id, { name: m.name });
  } catch (e: any) {
    logger.warn('[Feishu] 拉取群成员名单失败（仅影响提问人姓名显示）: %s', e?.message);
  }
}

// ========== 接收权限自检 ==========
// 「连接正常」不等于什么消息都收得到：飞书按应用已开通的具体权限决定推哪类消息——
// 群里 @ 机器人要 group_at_msg 类权限，私聊要 p2p_msg 类权限，老的 im:message 不算数。
// 这一点很隐蔽：连接通着、群里也正常，私聊却永远收不到。启动后查一次已授权权限，
// 缺哪类在日志和设置页里说清楚。
export interface FeishuScopeCheck {
  /** 工作台依赖的接收权限都已开通 */
  ok: boolean;
  /** 缺失的接收能力：scope 名 + 现象说明 */
  missing: Array<{ scope: string; label: string }>;
  /** 已授权的权限名 */
  granted: string[];
  /** 查询失败时的原因 */
  error?: string;
}

/** 工作台依赖的接收能力，任一 scope 命中即视为已开通 */
const RECEIVE_ABILITIES = [
  {
    scope: 'im:message.p2p_msg:readonly',
    anyOf: ['im:message.p2p_msg', 'im:message.p2p_msg:readonly'],
    label: '收不到私聊消息',
  },
  {
    scope: 'im:message.group_at_msg:readonly',
    anyOf: ['im:message.group_at_msg', 'im:message.group_at_msg:readonly', 'im:message.group_at_msg.include_bot:readonly'],
    label: '收不到群里 @ 机器人的消息',
  },
];

let lastScopeCheck: FeishuScopeCheck = { ok: false, missing: [], granted: [] };

/** 已授权权限 → 对照工作台依赖的接收能力，返回缺失项（纯函数，便于单测） */
export function missingReceiveAbilities(granted: string[]): Array<{ scope: string; label: string }> {
  return RECEIVE_ABILITIES
    .filter((a) => !a.anyOf.some((s) => granted.includes(s)))
    .map((a) => ({ scope: a.scope, label: a.label }));
}

/** 查应用在当前租户已授权的权限，对照工作台依赖的接收能力；结果同时留给设置页读取 */
async function checkReceiveScopes(): Promise<FeishuScopeCheck> {
  if (!client) return { ok: false, missing: [], granted: [], error: '飞书 Bot 未启动' };
  try {
    const res: any = await client.request({ method: 'GET', url: '/open-apis/application/v6/scopes' });
    if (!res || !res.data || (res.code !== undefined && res.code !== 0)) {
      return { ok: false, missing: [], granted: [], error: (res && res.msg) || '查询结果为空' };
    }
    const granted: string[] = (res.data.scopes || [])
      .filter((s: any) => s.grant_status === 1)
      .map((s: any) => String(s.scope_name));
    const missing = missingReceiveAbilities(granted);
    lastScopeCheck = { ok: missing.length === 0, missing, granted };
    return lastScopeCheck;
  } catch (e: any) {
    return { ok: false, missing: [], granted: [], error: e?.message || String(e) };
  }
}

// ========== Webhook (simple send-only, no SDK needed) ==========

async function sendViaWebhook(url, message) {
  if (!url) return { ok: false, error: 'Webhook URL 未配置' };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'text',
        content: JSON.stringify({ text: message }),
      }),
    });
    const data: any = await res.json();
    return { ok: data.code === 0 || data.StatusCode === 0 || res.ok, data };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function setWebhook(url) {
  webhookUrl = url;
}

function getWebhook() {
  return webhookUrl;
}

// ========== 图片消息解析 ==========

/** 按文件头识别图片 MIME（飞书图片资源不带类型信息，统一靠魔数嗅探，兜底 jpeg） */
function sniffImageMime(buf: Buffer): string {
  if (!buf || buf.length < 12) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return 'image/jpeg';
}

/**
 * 下载消息里的图片资源，转成桌面端/移动端同款 {data, mimeType}（data 为不带前缀 base64）。
 * 下载失败返回 null：上层按无图处理并保留文本，不让整条消息卡死。
 */
async function downloadMessageImage(messageId: string, fileKey: string): Promise<{ data: string; mimeType: string } | null> {
  if (!client || !messageId || !fileKey) return null;
  try {
    const res: any = await client.im.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type: 'image' },
    });
    const stream = res && typeof res.getReadableStream === 'function' ? res.getReadableStream() : null;
    if (!stream) {
      logger.warn('[Feishu] Image resource returned no stream: messageId=%s', messageId);
      return null;
    }
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    const buf = Buffer.concat(chunks);
    if (!buf.length) {
      logger.warn('[Feishu] Image resource empty: messageId=%s', messageId);
      return null;
    }
    const mimeType = sniffImageMime(buf);
    logger.info('[Feishu] Image downloaded: %s bytes, type=%s', buf.length, mimeType);
    return { data: buf.toString('base64'), mimeType };
  } catch (e: any) {
    logger.error('[Feishu] Download image failed: %s', e?.message || e);
    return null;
  }
}

// ========== Event Subscription via SDK (WebSocket long connection) ==========

async function start(configData, onMessage) {
  if (running) stop();
  messageHandler = onMessage;
  lastStartConfig = configData;
  running = true;
  setConnState('connecting');

  try {
    const baseConfig = {
      appId: configData.app_id || configData.appId,
      appSecret: configData.app_secret || configData.appSecret,
    };
    if (!baseConfig.appId || !baseConfig.appSecret) {
      logger.error('[Feishu] start: missing appId or appSecret');
      running = false;
      lastStartConfig = null;
      setConnState('stopped');
      return false;
    }

    logger.info('[Feishu] Creating Lark.Client...');
    const sdkLoadStarted = Date.now();
    const lark = await loadLark();
    logger.info('[Feishu] Lark SDK loaded in %dms', Date.now() - sdkLoadStarted);
    client = new lark.Client(baseConfig);

    logger.info('[Feishu] Creating Lark.WSClient...');
    wsClient = new lark.WSClient({
      ...baseConfig,
      loggerLevel: lark.LoggerLevel.info,
      logger: sdkLogger,
      autoReconnect: true,
      // 存活探测：每次 ping 后 PING_TIMEOUT_SEC 秒内没有任何入站帧，就主动断开触发重连。
      // SDK 默认关闭——半开连接（睡眠唤醒、网络切换）不报错也不重连，发来的消息就这么丢了。
      wsConfig: { pingTimeout: PING_TIMEOUT_SEC },
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      onReady: () => setConnState('connected'),
      onReconnecting: () => setConnState('reconnecting'),
      onReconnected: () => setConnState('connected'),
      onError: (err: any) => {
        const reason = err?.message || String(err);
        setConnState('failed', reason);
        scheduleRestart(reason);
      },
    });

    logger.info('[Feishu] Starting WSClient...');
    wsClient.start({
      eventDispatcher: new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          logger.info('[Feishu] WS event received: im.message.receive_v1');
          lastEventAt = Date.now();
          try {
            logger.info('[Feishu] Raw event data: %s', JSON.stringify(data).slice(0, 1000));
            const event = (data as any).event || data;
            const message = event.message || data.message;
            const sender = event.sender || data.sender;
            logger.info('[Feishu] Parsed - message: %s, sender: %s', JSON.stringify(message).slice(0, 300), JSON.stringify(sender).slice(0, 300));
            if (!message || !sender) {
              logger.warn('[Feishu] Missing message or sender in event');
              return;
            }

            const contentRaw = message.content;
            logger.info('[Feishu] Message content raw: %s', contentRaw);
            const content = JSON.parse(contentRaw);
            const text = content.text || '';
            const openId = sender.sender_id?.open_id || sender.open_id || '';
            const chatId = message.chat_id || '';
            const chatType = message.chat_type || 'p2p';
            const messageId = message.message_id || '';
            logger.info('[Feishu] Parsed message - text: "%s", openId: %s, chatId: %s, chatType: %s, messageId: %s', text.slice(0, 200), openId, chatId, chatType, messageId);
            // 记下发送人（设置页选「我的 open_id」用）；群聊顺带按成员名单补姓名
            rememberSender(openId, { chatType });
            if (chatType === 'group') void fillNamesFromChat(chatId);

            // 图片消息：content 是 {"image_key":"..."}，没有 text；下载后随消息一起下发
            const msgType = message.msg_type || message.message_type || '';
            let images: Array<{ data: string; mimeType: string }> | undefined;
            if (msgType === 'image' && content.image_key) {
              logger.info('[Feishu] Image message received, downloading: messageId=%s', messageId);
              const img = await downloadMessageImage(messageId, content.image_key);
              if (img) images = [img];
              else logger.warn('[Feishu] Image download failed, message will be handled without image');
            }

            logger.info('[Feishu] Receive check: text=%s images=%s openId=%s chatType=%s hasHandler=%s', !!text, !!(images && images.length), !!openId, chatType, !!messageHandler);
            if ((text || (images && images.length)) && openId && messageHandler) {
              const cleaned = text.replace(/@_user_\d+/g, '').trim();
              logger.info('[Feishu] Dispatching to messageHandler: "%s" (images=%s)', cleaned, images ? images.length : 0);
              messageHandler({
                text: cleaned,
                images,
                sender: openId,
                chatId: chatId,
                chatType: chatType,
                messageId: messageId,
              });
            } else {
              logger.warn('[Feishu] Missing text/images/openId/handler: text=%s, images=%s, openId=%s, handler=%s', !!text, !!(images && images.length), !!openId, !!messageHandler);
            }
          } catch (e) {
            logger.error('[Feishu] Event handler error: %s', e.message);
            logger.error('[Feishu] Event handler error stack: %s', e.stack);
          }
        },
        // 卡片按钮回调：点击交互卡片上的按钮时触发。
        // 需要在飞书开放平台为该应用订阅「卡片回调」事件，否则收不到点击。
        // ⚠️ 飞书要求回调 3 秒内响应，超时客户端会弹「目标回调服务超时未响应」：
        // 这里只做事件解析，handler 只能做快速校验并返回响应体（如 { toast: {...} }），
        // 慢活（派 AI 任务）由 handler 自己丢到后台执行，绝不能在这里 await。
        'card.action.trigger': async (data: any) => {
          lastEventAt = Date.now();
          try {
            const event = (data as any).event || data;
            const action = event.action || {};
            const context = event.context || {};
            const operator = event.operator || {};
            const payload = {
              value: action.value,
              tag: action.tag,
              name: action.name,
              // 表单输入框内容（form_submit 按钮回传），没有透传就是空的 → 「接着问」拿不到文本
              formValue: action.form_value || action.formValue || {},
              messageId: context.open_message_id || event.open_message_id || '',
              chatId: context.open_chat_id || event.open_chat_id || '',
              operatorOpenId: operator.open_id || '',
              operatorName: operator.name || '',
              raw: event,
            };
            logger.info('[Feishu] Card action: value=%s chatId=%s operator=%s',
              JSON.stringify(payload.value), payload.chatId, payload.operatorOpenId);
            // 卡片回调自带点击人姓名，是发送人姓名最可靠的来源
            rememberSender(payload.operatorOpenId, { name: payload.operatorName });
            // 返回值（toast / card）作为回调响应回传，点击后立刻轻提示，不用等任务执行完
            if (cardActionHandler) return await cardActionHandler(payload);
            logger.warn('[Feishu] Card action received but no handler registered');
            return undefined;
          } catch (e) {
            logger.error('[Feishu] Card action handler error: %s', e.message);
            return undefined;   // 出错也回个空 OK，别让客户端一直等
          }
        },
      }),
    });

    logger.info('[Feishu] WSClient started successfully');
    // 连接通不代表消息都能收到：查一下应用开了哪些接收权限，缺的写进日志（设置页也会显示）
    void checkReceiveScopes().then((check) => {
      for (const m of check.missing) {
        logger.warn('[Feishu] %s：应用未开通 %s，请在飞书开放平台开通并创建版本发布后生效', m.label, m.scope);
      }
      if (check.error) logger.warn('[Feishu] 接收权限自检失败: %s', check.error);
    });
    return true;
  } catch (e) {
    logger.error('[Feishu] SDK start error: %s', e.message);
    logger.error('[Feishu] SDK start error stack: %s', e.stack);
    running = false;
    lastStartConfig = null;
    setConnState('stopped');
    return false;
  }
}

async function sendMessage(receiveId, receiveIdType, content, msgType = 'text') {
  if (!client) {
    logger.warn('[Feishu] sendMessage: no client');
    return;
  }
  try {
    logger.info('[Feishu] Sending message to %s (type=%s): "%s"', receiveId, receiveIdType, (typeof content === 'string' ? content : JSON.stringify(content)).slice(0, 200));
    await client.im.message.create({
      params: { receive_id_type: receiveIdType },
      data: {
        receive_id: receiveId,
        msg_type: msgType,
        content: typeof content === 'string'
          ? JSON.stringify({ text: content })
          : JSON.stringify(content),
      },
    });
    logger.info('[Feishu] Message sent successfully');
  } catch (e) {
    logger.error('[Feishu] sendMessage error: %s', e.message);
    if (e.response) logger.error('[Feishu] sendMessage response: %s', JSON.stringify(e.response?.data ?? '').slice(0, 500));
  }
}

function replyMessage(msg, content, msgType?) {
  logger.info('[Feishu] replyMessage: chatId=%s chatType=%s sender=%s msgType=%s', msg.chatId, msg.chatType, msg.sender, msgType);
  if (msg.chatType === 'group' && msg.chatId) {
    return sendMessage(msg.chatId, 'chat_id', content, msgType);
  }
  if (msg.sender) {
    return sendMessage(msg.sender, 'open_id', content, msgType);
  }
  logger.error('[Feishu] replyMessage: no valid target (sender=%s chatId=%s)', msg.sender, msg.chatId);
}

/**
 * 构造交互卡片的 elements 数组（纯函数，便于单测）。
 * extra.note：卡片底部的一行小字说明（如「本条发到：笔记库」）。
 * extra.buttons：按钮组，每个按钮带 value（点击后通过 card.action.trigger 回传）。
 */
export function buildCardElements(content: string, extra?: { note?: string; buttons?: Array<{ text: string; value: any; type?: string; url?: string }> }) {
  const elements: any[] = [{ tag: 'markdown', content }];
  if (extra?.note) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: extra.note }] });
  }
  if (extra?.buttons && extra.buttons.length) {
    elements.push({
      tag: 'action',
      actions: extra.buttons.map((b) => ({
        tag: 'button',
        text: { tag: 'plain_text', content: b.text },
        type: b.type || 'default',
        value: b.value,
        ...(b.url ? { url: b.url } : {}),
      })),
    });
  }
  return elements;
}

/**
 * 发送交互卡片。
 * extra.note：卡片底部的一行小字说明（如「本条发到：笔记库」）。
 * extra.buttons：按钮组，每个按钮带 value（点击后通过 card.action.trigger 回传）。
 */
async function replyCard(msg, content, headerText?, extra?: { note?: string; buttons?: Array<{ text: string; value: any; type?: string; url?: string }> }) {
  logger.info('[Feishu] replyCard: chatId=%s chatType=%s sender=%s', msg.chatId, msg.chatType, msg.sender);
  const target = msg.chatType === 'group' ? msg.chatId : msg.sender;
  const targetType = msg.chatType === 'group' ? 'chat_id' : 'open_id';
  if (!target) {
    logger.error('[Feishu] replyCard: no valid target');
    return;
  }
  if (!client) {
    logger.warn('[Feishu] replyCard: no client');
    return;
  }
  try {
    await client.im.message.create({
      params: { receive_id_type: targetType },
      data: {
        receive_id: target,
        msg_type: 'interactive',
        content: JSON.stringify({
          config: { wide_screen_mode: true },
          elements: buildCardElements(content, extra),
          header: headerText
            ? { template: 'blue', title: { tag: 'plain_text', content: headerText } }
            : { template: 'blue', title: { tag: 'plain_text', content: 'MengTide' } },
        }),
      },
    });
    logger.info('[Feishu] Card sent successfully');
  } catch (e) {
    logger.error('[Feishu] replyCard error: %s', e.message);
  }
}

function stop() {
  logger.info('[Feishu] Stopping...');
  running = false;
  lastStartConfig = null;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (wsClient) {
    try {
      // SDK 的关闭方法是 close()，并没有 stop()。原先写 wsClient.stop?.() 会被可选链静默吞掉：
      // 连接其实一直没断——「停止」后仍在收事件，「重启」则累积出多条长连接，
      // 飞书把事件随机分给其中一条，表现出来就是消息时灵时不灵。
      wsClient.close({ force: true });
    } catch (e) { logger.error('[Feishu] stop error: %s', e?.message); }
    wsClient = null;
  }
  client = null;
  setConnState('stopped');
  lastScopeCheck = { ok: false, missing: [], granted: [] };
  logger.info('[Feishu] Stopped');
}

function isRunning() {
  return running;
}

// ========== 主动推送（审批通道 / 雷达状态通知：不依赖入站消息上下文） ==========

/**
 * 主动发送交互卡片到指定会话（chat_id）。
 * cardJson 为整张卡片的 JSON 字符串（buildApprovalCard / buildTaskCard 等产物）。
 * 返回 message_id（供后续原位更新）；未启动或发送失败返回 undefined。
 */
async function sendCardToChat(chatId: string, cardJson: string): Promise<string | undefined> {
  if (!client) {
    logger.warn('[Feishu] sendCardToChat: no client');
    return undefined;
  }
  if (!chatId) {
    logger.warn('[Feishu] sendCardToChat: no chatId');
    return undefined;
  }
  try {
    const res: any = await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: cardJson,
      },
    });
    return res?.data?.message_id;
  } catch (e) {
    logger.error('[Feishu] sendCardToChat error: %s', e.message);
    if (e.response) logger.error('[Feishu] sendCardToChat response: %s', JSON.stringify(e.response?.data ?? '').slice(0, 500));
    return undefined;
  }
}

/**
 * 原位更新一张已发送的卡片（im.message.patch）。
 * ⚠️ message_id 是 URL 路径参数，SDK 从 path 取（放 params 会报 "request miss message_id path argument"）。
 */
async function patchCard(messageId: string, cardJson: string): Promise<void> {
  if (!client || !messageId) return;
  try {
    await client.im.message.patch({
      path: { message_id: messageId },
      data: { content: cardJson },
    });
  } catch (e) {
    logger.error('[Feishu] patchCard error: %s', e.message);
  }
}

/** 主动发送纯文本到指定会话（chat_id）；发送失败只记日志 */
async function sendTextToChat(chatId: string, text: string): Promise<void> {
  if (!client || !chatId) {
    logger.warn('[Feishu] sendTextToChat: no client or chatId');
    return;
  }
  try {
    await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
  } catch (e) {
    logger.error('[Feishu] sendTextToChat error: %s', e.message);
  }
}

/** 机器人所在的会话列表（选择审批卡片接收群用） */
async function listChats(): Promise<Array<{ chatId: string; name: string }>> {
  if (!client) return [];
  try {
    const res: any = await client.im.chat.list({ params: { page_size: 50 } });
    return (res?.data?.items || []).map((i: any) => ({ chatId: i.chat_id, name: i.name || '' }));
  } catch (e) {
    logger.error('[Feishu] listChats error: %s', e.message);
    return [];
  }
}

/**
 * 拉取指定飞书会话在时间窗内的消息（im/v1/messages，只读）。
 * 需要应用已开通 im:message:readonly / im:message.group_msg 等历史消息读取权限；
 * 权限不足或 Bot 未启动时返回空数组并记录日志（不影响其它来源）。
 */
async function listChatMessages(
  chatId: string,
  startMs: number,
  endMs: number,
  limit = 80,
): Promise<Array<{ chatId: string; messageId: string; sender: string; senderName: string; text: string; ts: number; chatType: string }>> {
  if (!client || !chatId) return [];
  const out: Array<{ chatId: string; messageId: string; sender: string; senderName: string; text: string; ts: number; chatType: string }> = [];
  // 先用群成员名单补发送人姓名（失败不影响拉取）
  try { await fillNamesFromChat(chatId); } catch { /* 尽力而为 */ }
  try {
    const res: any = await client.im.message.list({
      params: {
        container_id_type: 'chat',
        container_id: chatId,
        start_time: String(Math.floor(startMs / 1000)),
        end_time: String(Math.floor(endMs / 1000)),
        sort_type: 'ByCreateTimeAsc',
        page_size: Math.min(50, Math.max(1, limit)),
      },
    });
    for (const it of (res?.data?.items || [])) {
      const msgType = String(it.msg_type || '');
      if (msgType !== 'text' && msgType !== 'post') continue;
      let text = '';
      try {
        const body = JSON.parse(String(it.body?.content || '{}'));
        if (msgType === 'text') {
          text = String(body.text || '');
        } else {
          // 富文本 post：{ title, content: [[{ tag:'text', text:'...' }, ...], ...] }
          const segs: string[] = [];
          if (body.title) segs.push(String(body.title));
          for (const row of (Array.isArray(body.content) ? body.content : [])) {
            for (const cell of (Array.isArray(row) ? row : [])) {
              if (cell && typeof cell === 'object' && cell.text) segs.push(String(cell.text));
            }
          }
          text = segs.join(' ');
        }
      } catch { text = ''; }
      text = text.replace(/@_user_\d+/g, '').trim();
      if (!text) continue;
      const sender = String(it.sender?.id || '');
      out.push({
        chatId,
        messageId: String(it.message_id || ''),
        sender,
        senderName: recentSenders.get(sender)?.name || '',
        text,
        ts: Number(it.create_time) || 0,
        chatType: String(it.chat_type || 'group'),
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch (e: any) {
    logger.warn('[Feishu] 拉取会话历史失败（chat=%s，需开通 im:message 读取权限）: %s', chatId, e?.message || e);
    return out;
  }
}

export { sendViaWebhook, setWebhook, getWebhook, start, stop, isRunning, sendMessage, replyMessage, replyCard, setCardActionHandler, sendCardToChat, patchCard, sendTextToChat, listChats, listChatMessages, getConnectionInfo, setConnectionListener, getSenderName, listRecentSenders, checkReceiveScopes };
