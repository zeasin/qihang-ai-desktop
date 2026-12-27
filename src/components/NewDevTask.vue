<!--
  NewDevTask —— Coding 工作区页右侧「新建开发对话」输入区
  固定为当前工作区，任务正文支持 Ctrl+V 粘贴截图 / 拖拽 / 选图，提交后走 project:dispatch:start
  启动 Claude Code 受管会话，并切换到右侧开发对话（/project?run=<会话 id>）。
-->
<template>
  <div class="new-dev">
    <div class="nd-head">
      <div class="nd-head-main">
        <button class="nd-back" type="button" title="返回工作区时间线" @click="$emit('cancel')">
          <AppIcon name="chevron-left" :size="14" />返回项目
        </button>
        <b class="nd-title">新建开发对话</b>
        <span class="nd-proj"><AppIcon name="folder" :size="12" />{{ workspaceName }}</span>
      </div>
      <span class="nd-cwd" :title="cwd">工作目录：<code>{{ cwd || '—' }}</code></span>
    </div>

    <div class="nd-body">
      <div class="nd-card">
        <div class="nd-lead">
          <h3>要在这个工作区里做什么？</h3>
          <p>直接用 Claude Code 在工作区代码目录里开工；启动后进入右侧开发对话，可实时看过程、审批、追问。</p>
        </div>

        <div
          class="nd-composer"
          :class="{ focus: focused, disabled: sending || !canStart }"
          @dragover.prevent
          @drop.prevent="onDropFiles"
        >
          <div v-if="pendingImages.length" class="nd-pending">
            <div v-for="(img, i) in pendingImages" :key="i" class="nd-pending-item">
              <img :src="imgSrc(img)" class="nd-pending-thumb" />
              <button class="nd-pending-remove" type="button" title="移除图片" :disabled="sending" @click="removePendingImage(i)">×</button>
            </div>
            <span class="nd-pending-count">{{ pendingImages.length }} 张图片待发送</span>
          </div>
          <textarea
            ref="inputEl"
            v-model="text"
            class="nd-input"
            rows="6"
            :disabled="sending || !canStart"
            :placeholder="canStart ? '描述任务内容，例如：修复分页越界 / 查看登录报错…（可 Ctrl+V 粘贴截图，Enter 开始开发，Shift+Enter 换行）' : '这台电脑上没有该项目的目录，无法直接开发'"
            @focus="focused = true"
            @blur="focused = false"
            @paste="handlePaste"
            @keydown.enter="onEnterKey"
          ></textarea>
          <div class="nd-bar">
            <button class="nd-tool-btn" type="button" :disabled="sending || !canStart" title="添加图片（也可以直接 Ctrl+V 粘贴截图）" @click="pickImageFile">
              <AppIcon name="image" :size="13" /><span>添加图片</span>
            </button>
            <input ref="fileInputEl" type="file" accept="image/*" multiple style="display:none" @change="onFilePick" />
            <span class="nd-tip">支持 Ctrl+V 粘贴截图，最多 {{ MAX_IMAGES }} 张</span>
            <button class="btn btn-primary btn-sm" type="button" :disabled="sending || !canStart || !text.trim()" @click="submit">
              <AppIcon :name="sending ? 'loader' : 'terminal'" :size="13" :class="{ spin: sending }" />
              {{ sending ? '启动中…' : '开始开发' }}
            </button>
          </div>
        </div>

        <div class="nd-modes">
          <span class="nd-modes-label">权限模式</span>
          <div class="nd-mode-list">
            <button
              v-for="m in CLAUDE_PERMISSION_MODES"
              :key="m.value"
              type="button"
              class="nd-mode"
              :class="{ on: mode === m.value, danger: m.danger }"
              :disabled="sending"
              :title="m.desc"
              @click="pickMode(m.value)"
            >
              <b>{{ m.label }}</b>
              <span>{{ m.short }}</span>
            </button>
          </div>
        </div>

        <div v-if="error" class="nd-error">❌ {{ error }}</div>
        <div v-if="!canStart" class="nd-error">这台电脑上没有「{{ workspaceName }}」的代码目录，无法新建开发对话。</div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue';
import AppIcon from '@/components/AppIcon.vue';
import type { AgentRunImage } from '@/stores/agent-runs';
import { CLAUDE_PERMISSION_MODES, loadDevPermissionMode, saveDevPermissionMode } from '@/composables/dev-permission';
import type { ClaudePermissionMode } from '@/composables/dev-permission';

const API: any = (window as any).electronAPI;
const props = defineProps<{
  workspaceId: number;
  workspaceName: string;
  cwd: string;
  canStart: boolean;
}>();
const emit = defineEmits<{
  (e: 'cancel'): void;
  (e: 'started', payload: { sessionId: string; session?: any }): void;
}>();

const MAX_IMAGES = 8;

const text = ref('');
const mode = ref<ClaudePermissionMode>(loadDevPermissionMode());
function pickMode(m: ClaudePermissionMode) {
  mode.value = m;
  saveDevPermissionMode(m);
}
const focused = ref(false);
const sending = ref(false);
const error = ref('');
const pendingImages = ref<AgentRunImage[]>([]);
const fileInputEl = ref<HTMLInputElement | null>(null);
const inputEl = ref<HTMLTextAreaElement | null>(null);

function imgSrc(img: AgentRunImage): string {
  return `data:${img.mimeType};base64,${img.data}`;
}
function onEnterKey(e: KeyboardEvent) {
  if (e.isComposing) return;
  e.preventDefault();
  void submit();
}
function readImageFile(file: File): Promise<AgentRunImage | null> {
  return new Promise((resolve) => {
    if (!file.type.startsWith('image/')) { resolve(null); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const comma = dataUrl.indexOf(',');
      if (comma < 0) { resolve(null); return; }
      resolve({ mimeType: file.type || 'image/png', data: dataUrl.slice(comma + 1) });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}
async function addImageFiles(files: File[]) {
  const imgsIn = files.filter((f) => f.type.startsWith('image/'));
  if (!imgsIn.length) return;
  const room = MAX_IMAGES - pendingImages.value.length;
  if (room <= 0) { error.value = `一次最多附带 ${MAX_IMAGES} 张图片`; return; }
  const imgs = (await Promise.all(imgsIn.slice(0, room).map(readImageFile))).filter(Boolean) as AgentRunImage[];
  if (imgs.length) pendingImages.value.push(...imgs);
  if (imgsIn.length > room) error.value = `一次最多附带 ${MAX_IMAGES} 张图片，多余的已忽略`;
}
function handlePaste(event: ClipboardEvent) {
  if (sending.value || !props.canStart) return;
  const items = event.clipboardData?.items;
  if (!items) return;
  const files: File[] = [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    event.preventDefault();
    void addImageFiles(files);
  }
}
function onDropFiles(event: DragEvent) {
  if (sending.value || !props.canStart) return;
  const files = Array.from(event.dataTransfer?.files || []);
  if (files.some((f) => f.type.startsWith('image/'))) void addImageFiles(files);
}
function pickImageFile() {
  if (sending.value || !props.canStart) return;
  fileInputEl.value?.click();
}
function onFilePick(event: Event) {
  const input = event.target as HTMLInputElement;
  if (input.files?.length) void addImageFiles(Array.from(input.files));
  input.value = '';
}
function removePendingImage(index: number) {
  pendingImages.value.splice(index, 1);
}

async function submit() {
  if (sending.value) return;
  const body = text.value.trim();
  if (!props.canStart) { error.value = '这台电脑上没有该工作区的代码目录'; return; }
  if (!body) { error.value = '请先写一下任务内容'; return; }
  sending.value = true;
  error.value = '';
  try {
    const images = pendingImages.value.map((i) => ({ mimeType: String(i.mimeType), data: String(i.data) }));
    const res = await API.project.dispatchStart({
      workspaceId: props.workspaceId,
      agent: 'claude',
      mode: 'managed',
      permissionMode: mode.value,
      title: body.slice(0, 40),
      summary: body,
      images: images.length ? images : undefined,
    });
    if (!res?.ok) {
      error.value = res?.error || '启动失败';
      return;
    }
    const sessionId = String(res.sessionId || res.session?.id || '');
    if (!sessionId) {
      error.value = '启动成功但没有拿到会话 ID';
      return;
    }
    emit('started', { sessionId, session: res.session });
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    sending.value = false;
  }
}

onMounted(() => {
  nextTick(() => inputEl.value?.focus());
});
</script>

<style scoped>
.new-dev { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--bg-main); }
.nd-head {
  display: flex; flex-direction: column; gap: 4px;
  padding: 10px 20px 8px; border-bottom: 1px solid var(--border); background: var(--surface);
  flex-shrink: 0;
}
.nd-head-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.nd-back {
  display: inline-flex; align-items: center; gap: 2px; height: 26px; padding: 0 8px 0 4px;
  border: 1px solid var(--border); border-radius: 7px; background: var(--surface);
  color: var(--text-secondary); font: inherit; font-size: 12px; cursor: pointer;
}
.nd-back:hover { color: var(--primary); border-color: var(--primary); }
.nd-title { font-size: 14px; color: var(--text-primary); }
.nd-proj {
  display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px;
  border-radius: 999px; background: var(--primary-soft); color: var(--primary);
  font-size: 11.5px; font-weight: 600;
}
.nd-cwd { font-size: 11px; color: var(--text-muted); }
.nd-cwd code { font-size: 11px; color: var(--text-secondary); background: transparent; padding: 0; }

.nd-body { flex: 1; min-height: 0; overflow-y: auto; padding: 24px 20px 32px; display: flex; justify-content: center; align-items: flex-start; }
.nd-card {
  width: 100%; max-width: 780px; display: flex; flex-direction: column; gap: 14px;
  padding: 20px 22px 22px; border: 1px solid var(--border); border-radius: 14px; background: var(--surface);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
}
.nd-lead h3 { margin: 0 0 4px; font-size: 15px; color: var(--text-primary); }
.nd-lead p { margin: 0; font-size: 12px; color: var(--text-muted); line-height: 1.6; }

.nd-composer {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 12px 9px; border: 1px solid var(--border); border-radius: 12px;
  background: var(--surface); transition: border-color 0.15s, box-shadow 0.15s;
}
.nd-composer.focus { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.nd-composer.disabled { opacity: 0.75; }
.nd-input {
  width: 100%; box-sizing: border-box; resize: vertical; max-height: 260px; min-height: 110px;
  border: none; background: transparent; color: var(--text-primary);
  font: inherit; font-size: 13px; line-height: 1.65; padding: 2px; outline: none;
}
.nd-input::placeholder { color: var(--text-muted); }
.nd-input:disabled { cursor: not-allowed; }
.nd-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.nd-tool-btn {
  display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 9px;
  border: 1px solid var(--border); border-radius: 7px; background: var(--bg-main);
  color: var(--text-secondary); font: inherit; font-size: 12px; cursor: pointer; transition: all 0.15s;
}
.nd-tool-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.nd-tool-btn:disabled { opacity: 0.55; cursor: default; }
.nd-tip { margin-right: auto; font-size: 11px; color: var(--text-muted); }
.nd-pending { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.nd-pending-item {
  position: relative; width: 56px; height: 56px; border-radius: 8px; overflow: hidden;
  border: 1px solid var(--border); background: var(--bg-main); flex-shrink: 0;
}
.nd-pending-thumb { width: 100%; height: 100%; object-fit: cover; display: block; }
.nd-pending-remove {
  position: absolute; top: 2px; right: 2px; width: 16px; height: 16px; border: none; border-radius: 50%;
  background: rgba(15, 23, 42, 0.65); color: #fff; font-size: 11px; line-height: 1; cursor: pointer;
  display: flex; align-items: center; justify-content: center; padding: 0;
}
.nd-pending-count { font-size: 11px; color: var(--text-muted); }

.nd-modes { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
.nd-modes-label { font-size: 12px; color: var(--text-muted); padding-top: 8px; flex-shrink: 0; }
.nd-mode-list { display: flex; gap: 8px; flex-wrap: wrap; flex: 1; }
.nd-mode {
  display: flex; flex-direction: column; gap: 2px; align-items: flex-start;
  padding: 7px 10px; border: 1px solid var(--border); border-radius: 9px; background: var(--surface);
  color: var(--text-secondary); font: inherit; text-align: left; cursor: pointer; transition: all 0.15s;
}
.nd-mode b { font-size: 12px; color: var(--text-primary); }
.nd-mode span { font-size: 11px; color: var(--text-muted); }
.nd-mode:hover:not(:disabled) { border-color: var(--primary); }
.nd-mode.on { border-color: var(--primary); background: var(--primary-soft); }
.nd-mode.on b { color: var(--primary); }
.nd-mode.danger b { color: #d97706; }
.nd-mode.danger.on { border-color: #d97706; background: rgba(217, 119, 6, 0.08); }
.nd-mode.danger.on b { color: #b45309; }
.nd-mode:disabled { opacity: 0.6; cursor: default; }

.nd-error { font-size: 12px; color: #dc2626; line-height: 1.5; }
.spin { animation: nd-spin 1s linear infinite; }
@keyframes nd-spin { to { transform: rotate(360deg); } }
</style>
