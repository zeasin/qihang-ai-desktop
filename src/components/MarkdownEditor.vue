<!--
  Markdown 编辑器（左写右看，支持粘贴/拖拽/选图）
  蓝本：mcp4j/qihang-work-desktop/ui/src/components/MarkdownEditor.vue
  差异：renderer 换成 marked（与笔记页预览同口径）、图片走主进程 IPC（渲染层无 Node）、
        图片路径按父组件传入的 assets 映射解析成 dataURL。
-->
<template>
  <div class="md-editor">
    <div v-if="!readonly" class="md-toolbar">
      <button v-if="allowImage" type="button" class="md-btn" title="插入图片（也可直接 Ctrl+V 粘贴 / 拖入）" @click="pickImage">插入图片</button>
      <button type="button" class="md-btn" title="加粗" @click="wrapSel('**')"><b>B</b></button>
      <button type="button" class="md-btn" title="行内代码" @click="wrapSel('`')">代码</button>
      <button type="button" class="md-btn" title="引用" @click="prefixLine('> ')">引用</button>
      <button type="button" class="md-btn" title="二级标题" @click="prefixLine('## ')">H2</button>
      <span class="md-hint">{{ uploading ? '图片上传中…' : 'Ctrl+Enter 保存 · Esc 取消 · 可粘贴/拖拽截图' }}</span>
      <span class="md-spacer"></span>
      <template v-if="showActions">
        <button type="button" class="md-btn primary" @click="emit('save')">保存</button>
        <button type="button" class="md-btn" @click="emit('cancel')">取消</button>
      </template>
    </div>

    <div v-if="readonly" class="md-pane readonly">
      <div class="md-body" v-html="previewHtml"></div>
    </div>

    <div v-else class="md-split">
      <textarea
        ref="editorEl"
        class="md-input"
        spellcheck="false"
        :value="modelValue"
        :placeholder="placeholder"
        @input="onInput"
        @paste="onPaste"
        @dragover.prevent
        @drop.prevent="onDrop"
        @keydown.ctrl.enter.prevent="emit('save')"
        @keydown.esc.prevent="emit('cancel')"
      ></textarea>
      <div class="md-pane">
        <div class="md-body" v-html="previewHtml"></div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { renderMarkdown } from '@/utils/md-render';

const API = window.electronAPI;

const props = withDefaults(defineProps<{
  /** md 文本 */
  modelValue: string;
  /** 笔记库根目录（IPC 越权防护用；传 uploader 时可不传） */
  filesDir?: string;
  /** 当前 md 相对路径（传 uploader 时可不传） */
  filePath?: string;
  /** 相对图片路径 → dataURL（磁盘上已有的图） */
  assets?: Record<string, string>;
  /** 自定义图片上传（工单内容用 ticket:image:upload；不传则走笔记库上传） */
  uploader?: (dataUrl: string) => Promise<{ ok: boolean; relPath?: string; dataUrl?: string; error?: string }>;
  readonly?: boolean;
  allowImage?: boolean;
  /** 是否显示工具条右侧的「保存 / 取消」（嵌在别的弹窗里时关掉，避免两套按钮） */
  showActions?: boolean;
  placeholder?: string;
  /** 打开编辑时定位到指定行（1-based；0 表示不定位） */
  focusLine?: number;
}>(), {
  filesDir: '',
  filePath: '',
  assets: () => ({}),
  readonly: false,
  allowImage: true,
  showActions: true,
  placeholder: '在这里写 Markdown；截图可直接粘贴',
  focusLine: 0,
});

const emit = defineEmits<{
  (e: 'update:modelValue', v: string): void;
  (e: 'save'): void;
  (e: 'cancel'): void;
}>();

const editorEl = ref<HTMLTextAreaElement | null>(null);
const uploading = ref(false);
/** 刚粘贴的图：上传后先用返回的 dataURL 占位，不必再读一次盘 */
const previewCache = ref<Record<string, string>>({});

const merged = computed(() => ({ ...(props.assets || {}), ...previewCache.value }));
// 预览防抖：每敲一个字全量渲染 Markdown 长文很卡，停手 300ms 再渲染
const debouncedText = ref(String(props.modelValue || ''));
let previewTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => props.modelValue, (v) => {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => { debouncedText.value = String(v || ''); }, 300);
});
onBeforeUnmount(() => { if (previewTimer) clearTimeout(previewTimer); });
const previewHtml = computed(() => {
  const text = debouncedText.value;
  if (!text) return '<div class="md-placeholder">预览区：输入 Markdown 或粘贴图片后自动显示</div>';
  return renderMarkdown(text, merged.value);
});

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLTextAreaElement).value);
}

// ========== 粘贴 / 拖拽 / 选文件 ==========

async function onPaste(e: ClipboardEvent) {
  if (!props.allowImage) return;
  const dt = e.clipboardData;
  if (!dt) return;
  const files = Array.from(dt.items || [])
    .filter(it => it.kind === 'file' && it.type.indexOf('image/') === 0)
    .map(it => it.getAsFile())
    .filter(Boolean) as File[];
  if (!files.length) return;          // 纯文本粘贴，交给 textarea 默认行为
  e.preventDefault();                 // 阻止浏览器把图当文本塞进正文
  const text = dt.getData('text/plain');
  if (text) insertAtCursor(text);
  for (const f of files) await insertImageFile(f);
}

async function onDrop(e: DragEvent) {
  if (!props.allowImage) return;
  const files = Array.from(e.dataTransfer?.files || []).filter(f => f.type && f.type.indexOf('image/') === 0);
  for (const f of files) await insertImageFile(f);
}

function pickImage() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.onchange = async () => {
    for (const f of Array.from(input.files || [])) await insertImageFile(f);
  };
  input.click();
}

async function insertImageFile(file: File) {
  uploading.value = true;
  try {
    const raw = await fileToDataUrl(file);
    const dataUrl = await compress(raw);
    const res = props.uploader
      ? await props.uploader(dataUrl)
      : await API.notes.uploadImage(props.filesDir, props.filePath, dataUrl);
    if (!res?.ok || !res.relPath) {
      alert(res?.error || '图片保存失败');
      return;
    }
    insertAtCursor(`\n![图片](${res.relPath})\n`);
    previewCache.value[res.relPath] = res.dataUrl || dataUrl;
  } catch (e: any) {
    alert('图片保存失败: ' + (e?.message || e));
  } finally {
    uploading.value = false;
  }
}

// ========== 文本操作 ==========

/** 光标定位到指定行并滚动到可见区域（从待办等入口跳过来时用） */
function gotoLine(line: number) {
  const ta = editorEl.value;
  if (!ta || !line || line < 1) return;
  const lines = String(props.modelValue || '').split('\n');
  let pos = 0;
  for (let i = 0; i < Math.min(line - 1, lines.length); i++) pos += lines[i].length + 1;
  ta.focus();
  ta.setSelectionRange(pos, pos);
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
  ta.scrollTop = Math.max(0, (line - 1) * lh - ta.clientHeight / 3);
}

onMounted(() => {
  if (props.focusLine) nextTick(() => gotoLine(props.focusLine || 0));
});

function insertAtCursor(text: string) {
  const ta = editorEl.value;
  const cur = String(props.modelValue || '');
  if (!ta) { emit('update:modelValue', cur + text); return; }
  const start = ta.selectionStart == null ? cur.length : ta.selectionStart;
  const end = ta.selectionEnd == null ? cur.length : ta.selectionEnd;
  emit('update:modelValue', cur.slice(0, start) + text + cur.slice(end));
  const pos = start + text.length;
  nextTick(() => {
    if (!editorEl.value) return;
    editorEl.value.setSelectionRange(pos, pos);
    editorEl.value.focus();
  });
}

function wrapSel(marker: string) {
  const ta = editorEl.value;
  if (!ta) return;
  const cur = String(props.modelValue || '');
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const sel = cur.slice(start, end) || '文本';
  emit('update:modelValue', cur.slice(0, start) + marker + sel + marker + cur.slice(end));
  nextTick(() => {
    if (!editorEl.value) return;
    editorEl.value.setSelectionRange(start + marker.length, start + marker.length + sel.length);
    editorEl.value.focus();
  });
}

function prefixLine(prefix: string) {
  const ta = editorEl.value;
  const cur = String(props.modelValue || '');
  const pos = ta && ta.selectionStart != null ? ta.selectionStart : cur.length;
  const lineStart = cur.lastIndexOf('\n', pos - 1) + 1;
  emit('update:modelValue', cur.slice(0, lineStart) + prefix + cur.slice(lineStart));
  nextTick(() => { if (editorEl.value) editorEl.value.focus(); });
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('图片读取失败'));
    r.readAsDataURL(file);
  });
}

/** 长边压到 1600px、JPEG 0.85：聊天截图通常能压到几百 KB */
function compress(src: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const max = 1600;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (!w || !h) { resolve(src); return; }
        if (w > max || h > max) {
          const r = Math.min(max / w, max / h);
          w = Math.round(w * r);
          h = Math.round(h * r);
        }
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (!ctx) { resolve(src); return; }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(c.toDataURL('image/jpeg', 0.85));
      } catch {
        resolve(src);
      }
    };
    img.onerror = () => reject(new Error('图片解析失败'));
    img.src = src;
  });
}
</script>

<style scoped>
.md-editor {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  height: 100%;
}

.md-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.md-btn {
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text-primary);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s;
}
.md-btn:hover { border-color: var(--primary); color: var(--primary); }
.md-btn.primary { background: var(--primary); border-color: var(--primary); color: #fff; }

.md-hint {
  font-size: 12px;
  color: var(--text-secondary);
  margin-left: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.md-spacer { flex: 1; }

.md-split {
  display: flex;
  flex: 1;
  min-height: 0;
}

.md-input {
  flex: 1;
  min-width: 0;
  padding: 14px 16px;
  border: none;
  border-right: 1px solid var(--border);
  outline: none;
  resize: none;
  background: var(--bg-main);
  color: var(--text-primary);
  font-family: "Cascadia Code", Consolas, "Courier New", monospace;
  font-size: 13px;
  line-height: 1.7;
}

.md-pane {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 14px 18px;
  background: var(--surface);
}
.md-pane.readonly { flex: 1; }

.md-body { font-size: 14px; line-height: 1.75; color: var(--text-primary); word-break: break-word; }
.md-body :deep(h1) { font-size: 22px; margin: 16px 0 10px; }
.md-body :deep(h2) { font-size: 19px; margin: 14px 0 8px; }
.md-body :deep(h3) { font-size: 16px; margin: 12px 0 6px; }
.md-body :deep(h4) { font-size: 15px; margin: 10px 0 5px; }
.md-body :deep(p) { margin: 8px 0; }
.md-body :deep(ul), .md-body :deep(ol) { padding-left: 22px; margin: 8px 0; }
.md-body :deep(li) { margin: 3px 0; }
.md-body :deep(blockquote) {
  margin: 8px 0;
  padding: 6px 12px;
  border-left: 3px solid var(--primary);
  background: var(--hover);
  color: var(--text-secondary);
}
.md-body :deep(code) {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--hover);
  font-family: Consolas, monospace;
  font-size: 12.5px;
}
.md-body :deep(pre) {
  margin: 10px 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--hover);
  overflow-x: auto;
}
.md-body :deep(pre code) { padding: 0; background: transparent; }
.md-body :deep(table) { border-collapse: collapse; margin: 10px 0; width: 100%; }
.md-body :deep(th), .md-body :deep(td) { border: 1px solid var(--border); padding: 6px 10px; text-align: left; }
.md-body :deep(th) { background: var(--hover); font-weight: 600; }
.md-body :deep(img) { max-width: 100%; border-radius: 6px; margin: 6px 0; }
.md-body :deep(a) { color: var(--primary); text-decoration: none; }
.md-body :deep(a:hover) { text-decoration: underline; }
.md-body :deep(hr) { border: none; border-top: 1px solid var(--border); margin: 14px 0; }

.md-placeholder { color: var(--text-secondary); font-size: 13px; }
</style>
