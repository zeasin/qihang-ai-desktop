<!--
  QuickNoteModal —— 全局快速记笔记弹窗
  默认追加到今日收件箱 qihang-work/收件箱/YYYY-MM-DD.md（按时间小节）；
  也可以切换成「新建单独笔记」，保存到指定目录。
  入口：Ctrl+Shift+N、Ctrl+K 命令面板、笔记页按钮、首页「记笔记」模式。
-->
<template>
  <Teleport to="body">
    <div v-if="quickNoteOpen" class="qn-mask" @mousedown.self="tryClose">
      <div class="qn-panel" role="dialog" aria-modal="true" aria-label="快速记笔记">
        <div class="qn-head">
          <span class="qn-ic"><AppIcon name="square-pen" :size="16" /></span>
          <div class="qn-head-main">
            <b>快速记笔记</b>
            <small>不打断当前工作，随手记下想法；之后可在笔记页整理</small>
          </div>
          <button class="qn-close" type="button" title="关闭" @click="tryClose"><AppIcon name="x" :size="15" /></button>
        </div>

        <div class="qn-tabs" role="tablist">
          <button class="qn-tab" :class="{ on: mode === 'inbox' }" type="button" role="tab" @click="mode = 'inbox'">
            追加到今日收件箱
          </button>
          <button class="qn-tab" :class="{ on: mode === 'note' }" type="button" role="tab" @click="mode = 'note'">
            新建单独笔记
          </button>
        </div>

        <template v-if="mode === 'note'">
          <input v-model="title" class="qn-input" type="text" placeholder="笔记标题（必填）" @keydown.enter.prevent="focusBody">
          <input v-model="folder" class="qn-input" type="text" placeholder="保存目录，留空 = qihang-work/收件箱（如：工作/灵感）">
        </template>

        <textarea
          ref="bodyEl"
          v-model="content"
          class="qn-textarea"
          spellcheck="false"
          :placeholder="mode === 'inbox' ? '记点什么… 支持 Markdown，例如：- [ ] 明天跟进供应商报价（Ctrl+Enter 保存）' : '笔记正文… 支持 Markdown（Ctrl+Enter 保存）'"
          @keydown="onKeydown"
        ></textarea>

        <div v-if="savedMsg" class="qn-saved"><AppIcon name="circle-check" :size="14" /><span>{{ savedMsg }}</span></div>
        <div v-else-if="error" class="qn-error"><AppIcon name="alert-triangle" :size="14" /><span>{{ error }}</span></div>

        <div class="qn-foot">
          <span class="qn-hint">
            {{ mode === 'inbox' ? '保存到 qihang-work/收件箱/YYYY-MM-DD.md，按时间追加' : '保存为所选目录下的新 Markdown 文件' }}
            <template v-if="loadingDir"> · 读取笔记库…</template>
          </span>
          <div class="qn-actions">
            <button class="btn btn-secondary btn-sm" type="button" :disabled="saving" @click="tryClose">取消</button>
            <button class="btn btn-secondary btn-sm" type="button" :disabled="saving || !canSave" @click="save(true)">保存并打开</button>
            <button class="btn btn-primary btn-sm" type="button" :disabled="saving || !canSave" @click="save(false)">
              {{ saving ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import { closeQuickNote, notifyQuickNoteSaved, quickNoteOpen, quickNoteSeed } from '@/composables/quick-note';

const API: any = (window as any).electronAPI;
const router = useRouter();

const mode = ref<'inbox' | 'note'>('inbox');
const title = ref('');
const folder = ref('');
const content = ref('');
const error = ref('');
const savedMsg = ref('');
const saving = ref(false);
const loadingDir = ref(false);
const bodyEl = ref<HTMLTextAreaElement | null>(null);
let closeTimer: number | undefined;

const canSave = computed(() => {
  if (!content.value.trim()) return false;
  if (mode.value === 'note' && !title.value.trim()) return false;
  return true;
});

watch(quickNoteOpen, async (open) => {
  if (!open) return;
  if (closeTimer) { window.clearTimeout(closeTimer); closeTimer = undefined; }
  mode.value = 'inbox';
  title.value = '';
  folder.value = '';
  content.value = quickNoteSeed.value || '';
  error.value = '';
  savedMsg.value = '';
  saving.value = false;
  loadingDir.value = true;
  try {
    const libs: any[] = (await API?.kb?.list?.()) || [];
    if (!libs.length || !libs[0]?.dir) {
      error.value = '还没有配置笔记库，请先在设置里添加笔记库目录';
    }
  } catch {
    error.value = '读取笔记库失败';
  } finally {
    loadingDir.value = false;
  }
  await nextTick();
  bodyEl.value?.focus();
  if (content.value) {
    const len = content.value.length;
    bodyEl.value?.setSelectionRange(len, len);
  }
});

function focusBody() {
  bodyEl.value?.focus();
}

function tryClose() {
  if (saving.value) return;
  if (!savedMsg.value && content.value.trim()) {
    if (!window.confirm('还有未保存的笔记内容，确定关闭吗？')) return;
  }
  closeQuickNote();
}

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    if (canSave.value && !saving.value) void save(false);
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    tryClose();
  }
}

async function save(openAfter: boolean) {
  if (!canSave.value || saving.value) return;
  error.value = '';
  savedMsg.value = '';
  saving.value = true;
  try {
    const libs: any[] = (await API?.kb?.list?.()) || [];
    const dir = String(libs[0]?.dir || '');
    if (!dir) throw new Error('还没有配置笔记库');
    const r = await API.notes.quickCapture(dir, {
      mode: mode.value,
      title: title.value.trim(),
      content: content.value,
      folder: mode.value === 'note' ? (folder.value.trim() || undefined) : undefined,
    });
    if (!r?.ok) throw new Error(r?.error || '保存失败');
    const relPath = String(r.relPath || '');
    notifyQuickNoteSaved(relPath, 'modal');
    if (openAfter) {
      closeQuickNote();
      await router.push({ path: '/notes', query: { file: relPath } });
      return;
    }
    savedMsg.value = `已保存到 ${relPath}`;
    content.value = '';
    title.value = '';
    closeTimer = window.setTimeout(() => { closeTimer = undefined; closeQuickNote(); }, 900);
  } catch (e: any) {
    error.value = e?.message || '保存失败';
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
.qn-mask {
  position: fixed;
  inset: 0;
  z-index: 340;
  background: rgba(15, 23, 42, 0.36);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 12vh 20px 20px;
  backdrop-filter: blur(3px);
}
.qn-panel {
  width: 560px;
  max-width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 24px 64px -18px rgba(15, 23, 42, 0.45);
  padding: 16px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.qn-head { display: flex; align-items: center; gap: 10px; }
.qn-ic {
  width: 32px; height: 32px; border-radius: 9px;
  background: var(--primary-soft); color: var(--primary);
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.qn-head-main { flex: 1; min-width: 0; }
.qn-head-main b { display: block; font-size: 14.5px; color: var(--text-primary); }
.qn-head-main small { display: block; font-size: 11.5px; color: var(--text-muted); margin-top: 2px; }
.qn-close {
  width: 28px; height: 28px; border: none; border-radius: 7px; background: transparent;
  color: var(--text-muted); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
}
.qn-close:hover { background: var(--hover); color: var(--text-primary); }
.qn-tabs { display: flex; gap: 4px; padding: 3px; background: var(--bg-main); border-radius: 9px; }
.qn-tab {
  flex: 1; height: 30px; border: none; border-radius: 7px; background: transparent;
  color: var(--text-secondary); font-size: 12.5px; cursor: pointer;
}
.qn-tab:hover { color: var(--text-primary); }
.qn-tab.on { background: var(--surface); color: var(--primary); font-weight: 600; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08); }
.qn-input {
  width: 100%; height: 36px; padding: 0 11px; box-sizing: border-box;
  border: 1px solid var(--border); border-radius: 8px; background: var(--surface);
  color: var(--text-primary); font-size: 13px; outline: none;
}
.qn-input:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(var(--primary-rgb), 0.1); }
.qn-textarea {
  width: 100%; min-height: 150px; resize: vertical; box-sizing: border-box;
  padding: 10px 11px; border: 1px solid var(--border); border-radius: 9px;
  background: var(--surface); color: var(--text-primary); font-size: 13.5px; line-height: 1.65;
  font-family: inherit; outline: none;
}
.qn-textarea:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(var(--primary-rgb), 0.1); }
.qn-saved, .qn-error {
  display: flex; align-items: center; gap: 6px; padding: 7px 10px; border-radius: 8px; font-size: 12.5px;
}
.qn-saved { background: rgba(16, 185, 129, 0.1); color: #059669; }
.qn-error { background: rgba(239, 68, 68, 0.08); color: #dc2626; }
.qn-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.qn-hint { font-size: 11.5px; color: var(--text-muted); }
.qn-actions { display: flex; align-items: center; gap: 6px; margin-left: auto; }
.qn-actions .btn { padding: 6px 12px; font-size: 12.5px; }
</style>
