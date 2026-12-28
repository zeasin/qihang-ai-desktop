/**
 * 全局命令面板（Ctrl+K / 侧栏搜索入口）
 * 一个入口解决「找页面、找笔记、找会话、找项目、直接问 AI」：
 *   - 空查询：展示常用页面/动作
 *   - 有查询：本地知识库检索（笔记 / AI 会话 / 项目）+ 项目名匹配 + 「用 AI 速查」
 * 历史类页面（速查、项目、笔记、档案、雷达等）不再占据主导航，需要时从这里或页面内上下文入口进入。
 */
import { ref } from 'vue';

export const commandPaletteOpen = ref(false);
/** 打开时预填的查询词（例如从今天页「搜索」带过来） */
export const commandPaletteSeed = ref('');

export function openCommandPalette(seed = '') {
  commandPaletteSeed.value = seed;
  commandPaletteOpen.value = true;
}

export function closeCommandPalette() {
  commandPaletteOpen.value = false;
  commandPaletteSeed.value = '';
}

export function toggleCommandPalette() {
  if (commandPaletteOpen.value) closeCommandPalette();
  else openCommandPalette();
}
