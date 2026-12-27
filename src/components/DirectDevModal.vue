<!--
  DirectDevModal —— Coding 工作区页「直接开发」：不经过工作区问答，直接把开发任务派给 Claude Code / DSH 执行
  走现有派发管线（project.dispatchStart 托管模式）：在工作区真实代码目录里干活，
  启动后进入 Coding 工作区页右侧的「开发对话」（/project?run=<会话 id>）看实时过程 / 工具调用 / 审批 / 追问；
  任务同时出现在该工作区的「派发任务」列表里。
-->
<template>
  <div class="dd-mask" @click.self="close">
    <div class="dd-modal" role="dialog" aria-label="直接开发">
      <div class="dd-head">
        <div class="dd-head-main">
          <b><AppIcon name="terminal" :size="15" /> 直接开发</b>
          <span class="dd-sub">在工作区代码目录里直接启动智能体干活，不需要先在工作区问答里提问</span>
        </div>
        <button class="dd-x" type="button" title="关闭" @click="close"><AppIcon name="x" :size="15" /></button>
      </div>

      <div class="dd-project">
        <AppIcon name="folder" :size="13" />
        <b>{{ workspaceName || '工作区' }}</b>
        <code class="dd-cwd" :title="cwd">{{ cwd }}</code>
      </div>

      <label class="dd-label">任务标题 <span class="dd-hint">选填，用于开发对话与派发任务列表</span></label>
      <input v-model="title" class="dd-input" type="text" maxlength="80" placeholder="如：修复供应商列表分页边界问题" :disabled="starting" />

      <label class="dd-label">要做什么 <span class="dd-hint">写清目标、范围与验收标准；智能体会先读工作区代码与仓库约定</span></label>
      <textarea
        v-model="prompt"
        class="dd-textarea"
        rows="9"
        spellcheck="false"
        placeholder="描述要开发 / 修改 / 排查的内容，例如：&#10;- 修复 xxx 页面的分页越界&#10;- 补上对应单测并跑通&#10;- 完成后说明改动了哪些文件"
        :disabled="starting"
      ></textarea>

      <label class="dd-label">执行智能体</label>
      <div class="dd-agents">
        <label class="dd-agent" :class="{ on: agent === 'claude' }">
          <input v-model="agent" type="radio" value="claude" :disabled="starting" />
          <div>
            <b>Claude Code</b>
            <span>直接开发首选；工具权限走审批通道</span>
          </div>
        </label>
        <label class="dd-agent" :class="{ on: agent === 'dsh' }">
          <input v-model="agent" type="radio" value="dsh" :disabled="starting" />
          <div>
            <b>DSH（ACP 协议）</b>
            <span>在工作区代码目录里执行；工具权限走审批通道</span>
          </div>
        </label>
      </div>

      <label class="dd-label">权限模式 <span class="dd-hint">与手机端「远程开发」一致：{{ agent === 'claude' ? '决定 Claude Code 哪些操作需要审批' : '仅对 Claude Code 生效，DSH 走自身 ACP 审批' }}</span></label>
      <div class="dd-perms" :class="{ off: agent !== 'claude' }">
        <label
          v-for="m in CLAUDE_PERMISSION_MODES"
          :key="m.value"
          class="dd-perm"
          :class="{ on: permissionMode === m.value, danger: m.danger }"
          :title="m.desc"
        >
          <input v-model="permissionMode" type="radio" :value="m.value" :disabled="starting || agent !== 'claude'" @change="saveDevPermissionMode(permissionMode)" />
          <div>
            <b>{{ m.label }} <i>{{ m.value }}</i><em v-if="m.danger" class="dd-danger">高风险</em></b>
            <span>{{ m.short }}</span>
          </div>
        </label>
      </div>

      <div class="dd-note">
        启动后由审批通道托管，自动进入 Coding 工作区页右侧的「开发对话」：可实时看输出、工具调用与耗时，审批可在对话里直接处理，随时可中止或继续追问。
        需要先在「设置 → 移动端」配置好对应可执行文件路径（claude 留空自动找 PATH）。
      </div>
      <div v-if="error" class="dd-error">❌ {{ error }}</div>

      <div class="dd-foot">
        <span class="dd-tip">任务会同时出现在本工作区的「派发任务」列表</span>
        <button class="btn btn-secondary btn-sm" type="button" :disabled="starting" @click="close">取消</button>
        <button class="btn btn-primary btn-sm" type="button" :disabled="starting || !prompt.trim()" @click="start">
          {{ starting ? '正在启动…' : '启动开发' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import AppIcon from '@/components/AppIcon.vue';
import { useAgentRunsStore } from '@/stores/agent-runs';
import { CLAUDE_PERMISSION_MODES, loadDevPermissionMode, saveDevPermissionMode } from '@/composables/dev-permission';
import type { ClaudePermissionMode } from '@/composables/dev-permission';

const API: any = window.electronAPI;
const runs = useAgentRunsStore();
const props = defineProps<{
  workspaceId: number;
  workspaceName?: string;
  cwd: string;
}>();
const emit = defineEmits<{ (e: 'close'): void }>();

const title = ref('');
const prompt = ref('');
const agent = ref<'claude' | 'dsh'>('claude');
const permissionMode = ref<ClaudePermissionMode>(loadDevPermissionMode());
const starting = ref(false);
const error = ref('');

async function start() {
  const text = prompt.value.trim();
  if (!text || starting.value) return;
  starting.value = true;
  error.value = '';
  try {
    const res = await API.project.dispatchStart({
      workspaceId: props.workspaceId,
      agent: agent.value,
      mode: 'managed',
      permissionMode: agent.value === 'claude' ? permissionMode.value : undefined,
      title: title.value.trim() || undefined,
      summary: text,
    });
    if (res?.ok && res.sessionId) {
      // 先按执行中登记，随后 session.updated 会校正真实状态（与工作区问答派发同一套）
      runs.openSession(res.sessionId, res.session ? { ...res.session, status: 'running' } : undefined);
      emit('close');
    } else {
      error.value = res?.error || '启动失败';
    }
  } catch (e: any) {
    error.value = e?.message || '启动失败';
  } finally {
    starting.value = false;
  }
}

function close() {
  if (starting.value) return;
  emit('close');
}
</script>

<style scoped>
.dd-mask {
  position: fixed;
  inset: 0;
  z-index: 230;
  background: rgba(15, 23, 42, 0.38);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.dd-modal {
  width: 680px;
  max-width: 100%;
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px 18px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 16px 48px rgba(15, 23, 42, 0.22);
}
.dd-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.dd-head-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dd-head-main b { display: inline-flex; align-items: center; gap: 6px; font-size: 15px; color: var(--text-primary); }
.dd-head-main b svg { color: var(--primary); }
.dd-sub { font-size: 12px; color: var(--text-muted); }
.dd-x { border: none; background: none; color: var(--text-muted); cursor: pointer; padding: 2px; display: flex; flex-shrink: 0; }
.dd-x:hover { color: var(--text-primary); }
.dd-project {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-main);
  font-size: 12px;
  color: var(--text-secondary);
  min-width: 0;
}
.dd-project svg { color: var(--text-muted); flex-shrink: 0; }
.dd-project b { color: var(--text-primary); flex-shrink: 0; }
.dd-cwd { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dd-label { margin-top: 4px; font-size: 12px; font-weight: 600; color: var(--text-secondary); }
.dd-hint { margin-left: 6px; font-weight: 400; font-size: 11.5px; color: var(--text-muted); }
.dd-input, .dd-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-main);
  color: var(--text-primary);
  font: inherit;
  font-size: 12.5px;
  outline: none;
  resize: vertical;
}
.dd-textarea { line-height: 1.65; font-family: var(--font-mono); font-size: 12px; }
.dd-input:focus, .dd-textarea:focus { border-color: var(--primary); }
.dd-agents { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.dd-perms { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; }
.dd-perms.off { opacity: 0.55; }
.dd-perm {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 8px 9px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-main);
  cursor: pointer;
}
.dd-perm.on { border-color: var(--primary); background: var(--primary-soft); }
.dd-perm.off, .dd-perms.off .dd-perm { cursor: not-allowed; }
.dd-perm input { margin-top: 2px; accent-color: var(--primary); flex-shrink: 0; }
.dd-perm > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dd-perm b { font-size: 12px; color: var(--text-primary); font-family: var(--font-mono); }
.dd-perm b i { font-style: normal; font-family: inherit; font-size: 10px; color: var(--primary); margin-left: 3px; }
.dd-perm span { font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.dd-perm.danger b { color: #b45309; }
.dd-perm.danger.on { border-color: #d97706; background: rgba(217, 119, 6, 0.08); }
.dd-danger { font-style: normal; font-family: inherit; font-size: 10px; color: #b45309; background: rgba(217, 119, 6, 0.12); padding: 1px 4px; border-radius: 4px; margin-left: 4px; }
.dd-agent {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bg-main);
  cursor: pointer;
}
.dd-agent.on { border-color: var(--primary); background: var(--primary-soft); }
.dd-agent input { margin-top: 2px; accent-color: var(--primary); }
.dd-agent > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dd-agent b { font-size: 12.5px; color: var(--text-primary); }
.dd-agent span { font-size: 11px; color: var(--text-muted); line-height: 1.5; }
.dd-note {
  margin-top: 2px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--hover);
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.65;
}
.dd-error { padding: 7px 10px; border-radius: 8px; background: rgba(239, 68, 68, 0.08); color: var(--danger); font-size: 12px; }
.dd-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.dd-tip { margin-right: auto; font-size: 11.5px; color: var(--text-muted); }
</style>
