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

/** 设置卡片按钮回调处理器（点击按钮时触发，入参见 card.action.trigger 事件结构） */
function setCardActionHandler(fn: ((action: any) => void) | null) {
  cardActionHandler = fn;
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
  running = true;

  try {
    const baseConfig = {
      appId: configData.app_id || configData.appId,
      appSecret: configData.app_secret || configData.appSecret,
    };
    if (!baseConfig.appId || !baseConfig.appSecret) {
      logger.error('[Feishu] start: missing appId or appSecret');
      running = false;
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
      loggerLevel: lark.LoggerLevel.debug,
    });

    logger.info('[Feishu] Starting WSClient...');
    wsClient.start({
      eventDispatcher: new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          logger.info('[Feishu] WS event received: im.message.receive_v1');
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
    return true;
  } catch (e) {
    logger.error('[Feishu] SDK start error: %s', e.message);
    logger.error('[Feishu] SDK start error stack: %s', e.stack);
    running = false;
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
            : { template: 'blue', title: { tag: 'plain_text', content: '启航AI' } },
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
  if (wsClient) {
    try { wsClient.stop?.(); } catch (e) { logger.error('[Feishu] stop error: %s', e?.message); }
    wsClient = null;
  }
  client = null;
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

export { sendViaWebhook, setWebhook, getWebhook, start, stop, isRunning, sendMessage, replyMessage, replyCard, setCardActionHandler, sendCardToChat, patchCard, sendTextToChat, listChats };
