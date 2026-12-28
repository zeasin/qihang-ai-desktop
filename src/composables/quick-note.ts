import { ref } from 'vue';

/** 快速记笔记弹窗（全局单例，App.vue 挂载 QuickNoteModal） */
export const quickNoteOpen = ref(false);
export const quickNoteSeed = ref('');

/** 最近一次保存结果：NotesView 监听后刷新文件树，可选自动打开 */
export const quickNoteSaved = ref<{ relPath: string; at: number; source: string } | null>(null);

export function openQuickNote(seed = '') {
  quickNoteSeed.value = String(seed || '');
  quickNoteOpen.value = true;
}

export function closeQuickNote() {
  quickNoteOpen.value = false;
  quickNoteSeed.value = '';
}

export function notifyQuickNoteSaved(relPath: string, source = 'modal') {
  quickNoteSaved.value = { relPath, at: Date.now(), source };
}
