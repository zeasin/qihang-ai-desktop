import { ref } from 'vue';

export type QuickNoteKind = 'note' | 'todo' | 'work';

/** 快速记录弹窗（全局单例，App.vue 挂载 QuickNoteModal） */
export const quickNoteOpen = ref(false);
export const quickNoteSeed = ref('');
/** 打开时指定记录类型（如首页输入「记笔记：…」「事项：…」转入快速记录时用） */
export const quickNoteKind = ref<QuickNoteKind | ''>('');

/** 最近一次保存结果：NotesView 监听后刷新文件树，可选自动打开 */
export const quickNoteSaved = ref<{ relPath: string; at: number; source: string } | null>(null);

export function openQuickNote(seed = '', kind?: QuickNoteKind) {
  quickNoteSeed.value = String(seed || '');
  quickNoteKind.value = kind || '';
  quickNoteOpen.value = true;
}

export function closeQuickNote() {
  quickNoteOpen.value = false;
  quickNoteSeed.value = '';
  quickNoteKind.value = '';
}

export function notifyQuickNoteSaved(relPath: string, source = 'modal') {
  quickNoteSaved.value = { relPath, at: Date.now(), source };
}
