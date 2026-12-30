<!--
  WorkspaceDialog —— 登记 / 编辑工作区的弹窗，「工作区」列表页与详情页共用。
  - workspace：传了 = 编辑这个工作区；不传 = 新登记
  - preset：从雷达候选项「认领」时带入的名称与目录（只在新登记时生效）
  保存只走 API.project.saveWorkspace（不带 id = 登记，带 id = 修改）。目录每行一个，第一行是主目录。
-->
<template>
  <div v-if="visible" class="ws-mask" @click.self="close">
    <div class="ws-modal">
      <div class="ws-head">
        <b>{{ workspace ? '编辑工作区' : '登记工作区' }}</b>
        <AppIcon name="x" :size="15" class="ws-x" @click="close" />
      </div>
      <div class="ws-form">
        <label class="ws-label">工作区名称</label>
        <input
          v-model="name"
          class="ws-input"
          placeholder="大家平时怎么叫这个工作区，如 qihang-erp-pro"
          spellcheck="false"
          @keydown.enter="submit"
        >
        <label class="ws-label">别名<span class="ws-hint">可选，用逗号分开；笔记库里的记忆按名字匹配这个工作区</span></label>
        <input v-model="aliases" class="ws-input" placeholder="ERP, 启航ERP" @keydown.enter="submit">
        <label class="ws-label">代码目录<span class="ws-hint">可选；每行一个，工作区随笔记库跨电脑同步，各电脑上的路径都可以写进来</span></label>
        <textarea v-model="dirs" class="ws-input ws-area" rows="3" placeholder="D:\projects\xxx（没有代码目录可以留空）" spellcheck="false"></textarea>
        <div class="ws-row">
          <button class="btn btn-secondary btn-sm" :disabled="busy" @click="pickDir">
            <AppIcon name="folder-open" :size="13" />选择目录…
          </button>
          <span class="ws-hint">目录及其子目录里的 AI 对话都算这个工作区；留空 = 事项 / 笔记型工作区（只挂工作项与笔记，不能发起代码开发对话）</span>
        </div>
        <label class="ws-label">说明<span class="ws-hint">可选</span></label>
        <input v-model="description" class="ws-input" placeholder="一句话说明这个工作区是做什么的" @keydown.enter="submit">
      </div>
      <div class="ws-foot">
        <span v-if="tip" class="ws-tip" :class="{ ok: tipOk }">{{ tip }}</span>
        <button class="btn btn-secondary btn-sm" :disabled="busy" @click="close">取消</button>
        <button class="btn btn-primary btn-sm" :disabled="busy" @click="submit">{{ workspace ? '保存' : '登记' }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';

const API = window.electronAPI;

const props = defineProps<{
  visible: boolean;
  /** 传了 = 编辑这个工作区；不传 = 新登记 */
  workspace?: Workspace | null;
  /** 新登记时的预填（从雷达候选项认领） */
  preset?: { name?: string; dirs?: string[] } | null;
}>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'saved', ws: Workspace): void }>();

const name = ref('');
const aliases = ref('');
const dirs = ref('');
const description = ref('');
const busy = ref(false);
const tip = ref('');
const tipOk = ref(false);

// 每次打开按当前入参回填：同一个弹窗实例在「新登记」和「编辑」之间复用
watch(() => props.visible, (v) => {
  if (!v) return;
  const w = props.workspace;
  name.value = w ? w.name : (props.preset?.name || '');
  aliases.value = w ? w.aliases.join(', ') : '';
  dirs.value = (w ? w.dirs : (props.preset?.dirs || [])).join('\n');
  description.value = w ? w.description : '';
  tip.value = '';
  busy.value = false;
});

function close() {
  if (!busy.value) emit('close');
}

async function pickDir() {
  try {
    const dir = await API.dialog.openDirectory();
    if (!dir) return;
    // 名称还空着就用文件夹名兜底，认领 / 手动登记都省一步
    if (!name.value.trim()) name.value = dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    const list = parseDirs();
    if (!list.includes(dir)) list.push(dir);
    dirs.value = list.join('\n');
  } catch { /* 选目录被取消或对话框不可用 */ }
}

function parseDirs(): string[] {
  return [...new Set(dirs.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
}

async function submit() {
  if (busy.value) return;
  busy.value = true;
  tip.value = '';
  try {
    const res = await API.project.saveWorkspace({
      id: props.workspace?.id,
      name: name.value.trim(),
      aliases: aliases.value.split(/[,，;]/).map(s => s.trim()).filter(Boolean),
      dirs: parseDirs(),
      description: description.value.trim(),
    });
    if (res?.ok && res.workspace) {
      emit('saved', res.workspace);
    } else {
      tip.value = res?.error || '保存失败';
      tipOk.value = false;
    }
  } catch (e: any) {
    tip.value = '保存失败：' + (e?.message || e);
    tipOk.value = false;
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.ws-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
}
.ws-modal {
  width: 520px;
  max-width: calc(100vw - 40px);
  max-height: calc(100vh - 80px);
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
}
.ws-head { display: flex; align-items: center; justify-content: space-between; font-size: 14px; }
.ws-x { cursor: pointer; color: var(--text-muted); }
.ws-x:hover { color: var(--text-primary); }
.ws-form { display: flex; flex-direction: column; gap: 5px; }
.ws-label { font-size: 12px; color: var(--text-muted); margin-top: 4px; }
.ws-hint { font-weight: 400; margin-left: 4px; font-size: 11.5px; opacity: 0.85; }
.ws-input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 7px 9px;
  font-size: 12.5px;
  background: var(--surface);
  color: var(--text-primary);
  font-family: inherit;
}
.ws-area { resize: vertical; line-height: 1.5; font-family: var(--font-mono); font-size: 12px; }
.ws-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ws-foot { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.ws-tip { font-size: 12.5px; margin-right: auto; }
.ws-tip.ok { color: var(--success); }
.ws-tip:not(.ok) { color: var(--danger); }
</style>
