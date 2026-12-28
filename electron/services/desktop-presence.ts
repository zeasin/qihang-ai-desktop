/**
 * 桌面窗口前台状态检测。
 *
 * 用户正看着桌面端（主窗口可见、未最小化、获得焦点）时，应用内已有全局通知，
 * 不需要再弹系统通知 / 推飞书卡片；等窗口切到后台（blur / hide / minimize）时，
 * 再把期间暂缓的飞书卡片补发出去，避免用户离开电脑后收不到待处理提醒。
 */
import { app, BrowserWindow } from 'electron';

/** 桌面端是否处于前台（有可见、未最小化的窗口获得焦点） */
export function isDesktopForeground(): boolean {
  try {
    const win = BrowserWindow.getFocusedWindow();
    if (!win || win.isDestroyed()) return false;
    return win.isVisible() && !win.isMinimized() && win.isFocused();
  } catch {
    return false;
  }
}

type Listener = () => void;
const subs = new Set<Listener>();
const hooked = new WeakSet<BrowserWindow>();
let wired = false;

function fire(): void {
  for (const fn of [...subs]) {
    try { fn(); } catch { /* 单个订阅者异常不影响其它订阅者 */ }
  }
}

function hookWin(win: BrowserWindow): void {
  if (!win || win.isDestroyed() || hooked.has(win)) return;
  hooked.add(win);
  win.on('blur', fire);
  win.on('hide', fire);
  win.on('minimize', fire);
}

function wire(): void {
  if (wired) return;
  wired = true;
  app.on('browser-window-blur', fire);
  app.on('browser-window-created', (_e, win) => hookWin(win));
  for (const win of BrowserWindow.getAllWindows()) hookWin(win);
}

/** 订阅「桌面端切到后台」事件（窗口失焦 / 隐藏到托盘 / 最小化），返回取消订阅函数 */
export function onDesktopBackground(fn: Listener): () => void {
  wire();
  subs.add(fn);
  return () => { subs.delete(fn); };
}
