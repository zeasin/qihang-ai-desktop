import { reactive } from 'vue';

/**
 * 应用内输入弹窗（替代被 Electron 禁用的 window.prompt）。
 *
 * Electron 渲染进程没有实现 window.prompt，调用会直接抛
 * “prompt() is not supported.”，所以凡是需要用户输入一行文本的地方
 * 统一走这里：await promptDialog({ title, defaultValue }) 得到 string | null。
 */

export interface PromptOptions {
  /** 弹窗标题 */
  title?: string;
  /** 输入框上方的说明文字 */
  label?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmText?: string;
  cancelText?: string;
  /** 允许留空（默认 false，留空按取消处理） */
  allowEmpty?: boolean;
}

export interface PromptState {
  open: boolean;
  title: string;
  label: string;
  value: string;
  placeholder: string;
  confirmText: string;
  cancelText: string;
  allowEmpty: boolean;
}

export const promptState = reactive<PromptState>({
  open: false,
  title: '',
  label: '',
  value: '',
  placeholder: '',
  confirmText: '确定',
  cancelText: '取消',
  allowEmpty: false,
});

let resolver: ((v: string | null) => void) | null = null;

export function promptDialog(opts: PromptOptions | string = {}): Promise<string | null> {
  const o: PromptOptions = typeof opts === 'string' ? { title: opts } : opts || {};
  // 已有弹窗未关闭时，先把上一个按取消收尾，避免 Promise 悬空
  if (resolver) {
    const prev = resolver;
    resolver = null;
    prev(null);
  }
  promptState.open = true;
  promptState.title = o.title || '';
  promptState.label = o.label || '';
  promptState.value = o.defaultValue ?? '';
  promptState.placeholder = o.placeholder || '';
  promptState.confirmText = o.confirmText || '确定';
  promptState.cancelText = o.cancelText || '取消';
  promptState.allowEmpty = !!o.allowEmpty;

  return new Promise<string | null>((resolve) => {
    resolver = resolve;
  });
}

/** 由 PromptDialog 组件调用：确认返回输入值，取消返回 null */
export function settlePrompt(value: string | null): void {
  promptState.open = false;
  const r = resolver;
  resolver = null;
  if (r) r(value);
}
