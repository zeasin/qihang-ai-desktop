/**
 * Markdown 渲染（笔记预览 / 编辑器预览共用）
 *
 * 两个必须处理的点：
 *   1. 图片：md 里存的是相对路径（./_附件/xxx.jpg），渲染层没有 Node、dev 模式 file:// 又被拦，
 *      所以由主进程随 notes:read 返回 assets（相对路径 → dataURL），这里按引用命中替换。
 *   2. 原始 HTML：marked v5+ 已移除内置 sanitize，v-html 会执行 md 里的 <script>，
 *      这里把原始 HTML 一律转义成文本显示。
 */
import { Marked } from 'marked';

function escapeHtml(s: string): string {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

/** 当前渲染用的 assets 映射（render 是同步的，调用前设置、结束后清空即可） */
let currentAssets: Record<string, string> = {};

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    image({ href, title, text }: any) {
      const key = String(href || '');
      const src = currentAssets[key] || currentAssets[key.replace(/^\.\//, '')] || key;
      const t = title ? ` title="${escapeAttr(title)}"` : '';
      return `<img src="${escapeAttr(src)}" alt="${escapeAttr(text || '')}"${t}>`;
    },
    // 原始 HTML 不当 HTML 用：转义后按文本显示
    html({ text }: any) {
      return escapeHtml(text);
    },
  },
});

/**
 * 把 markdown 渲染成 HTML 字符串。
 * @param text md 原文
 * @param assets 相对图片路径 → dataURL（主进程 notes:read 返回）
 */
export function renderMarkdown(text: string, assets?: Record<string, string>): string {
  const src = String(text || '');
  if (!src) return '';
  currentAssets = assets || {};
  try {
    return md.parse(src) as string;
  } catch {
    return '<pre>' + escapeHtml(src) + '</pre>';
  } finally {
    currentAssets = {};
  }
}
