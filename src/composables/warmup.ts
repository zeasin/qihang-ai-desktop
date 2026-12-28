/**
 * 后台预热（2026-12-19）：应用启动后空闲时依次调用各页面的数据接口，
 * 让主进程缓存 / worker 扫描缓存 / SQLite 页缓存提前就绪，首次打开页面不再等待。
 * 只做只读预热、不保存结果；分步串行 + 间隔执行，避免与首屏竞争主进程。
 */
import { SHOW_TICKETS } from './features';

export function startBackgroundWarmup(API: any): void {
  if (!API) return;
  const tasks: Array<[string, () => Promise<any>]> = [];
  const seen = new Set<string>();
  const add = (key: string, fn: () => Promise<any>) => {
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push([key, fn]);
  };

  // 雷达页
  add('radar.status', () => API.radar.status());
  add('radar.dashboard', () => API.radar.dashboard());
  add('radar.resume', () => API.radar.resume());
  add('radar.usage', () => API.radar.usage(14));
  // 今天页
  add('kb.list', () => API.kb.list());
  add('insights.stats', () => API.insights.stats());
  add('insights.recentFiles', () => API.insights.recentFiles(12));
  add('noteDigest.extract', () => API.noteDigest.extract(false));
  // 事项 / 今天共用：工单列表、提醒、处理人（工单入口隐藏时不再预热）
  if (SHOW_TICKETS) {
    add('ticket.list', () => API.ticket.data.list());
    add('ticket.handlers', () => API.ticket.handler.list());
  }
  add('reminder.list', () => API.reminder.list());
  // 任务页
  add('task.list', () => API.task.list());
  add('chat.sessions.ui', () => API.chat.getSessionsBySource('ui'));
  add('chat.sessions.feishu', () => API.chat.getSessionsBySource('feishu'));
  add('chat.sessions.mobile', () => API.chat.getSessionsBySource('mobile'));

  let i = 0;
  const runNext = async () => {
    if (i >= tasks.length) return;
    const [, fn] = tasks[i++];
    try { await fn(); } catch { /* 预热失败静默忽略 */ }
    window.setTimeout(runNext, 90);
  };
  // 等首屏（今天页 + 模型列表）先完成，再开始后台预热
  window.setTimeout(runNext, 900);
}
