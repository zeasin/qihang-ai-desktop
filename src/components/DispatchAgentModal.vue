<!--
  DispatchAgentModal —— 把工作区问答里整理好的「任务上下文摘要」派发给其他智能体执行
  - 打开时后端根据当前回答 + 问题 + 参考历史记录 + 项目沉淀生成 Markdown 摘要，可在这里编辑
  - 两种执行方式（Claude Code / DSH 均支持）：
    托管执行——后台托管会话，启动后直接打开「智能体运行窗口」实时看转录、工具调用与审批，可中止；
    原生界面——Claude Code 新开终端窗口交互式运行；DSH 打开自己的原生界面（桌面端 / Web UI），
      任务摘要自动复制到剪贴板，粘贴即执行
  - 完成/失败通知与工具审批复用审批通道（飞书审批卡 / 桌面通知）；原生界面模式不产生受管会话
-->
<template>
  <div class="dp-mask" @click.self="close">
    <div class="dp-modal">
      <div class="dp-head">
        <div>
          <b>派发给其他智能体执行</b>
          <span v-if="cwd" class="dp-cwd" :title="cwd">工作目录：<code>{{ cwd }}</code></span>
        </div>
        <button class="dp-x" title="关闭" @click="close"><AppIcon name="x" :size="15" /></button>
      </div>

      <div v-if="loading" class="dp-loading"><AppIcon name="loader" :size="18" />正在整理任务上下文摘要…</div>
      <div v-else-if="prepareError" class="dp-error">❌ {{ prepareError }}</div>

      <template v-else>
        <!-- 第一步：预览 / 编辑上下文摘要，选择智能体与执行方式 -->
        <template v-if="!startedTerminal">
          <div class="dp-label">
            任务上下文摘要
            <span class="dp-hint">已根据当前回答、问题{{ refsCount ? '、' + refsCount + ' 条参考历史记录' : '' }}与项目沉淀生成；可直接修改后再派发</span>
          </div>
          <textarea v-model="summary" class="dp-textarea" spellcheck="false" rows="14"></textarea>
          <div class="dp-row">
            <div class="dp-field">
              <label class="dp-label">任务标题 <span class="dp-hint">用于审批通知 / 会话列表</span></label>
              <input v-model="title" class="dp-input" placeholder="工作区派发任务">
            </div>
          </div>

          <div class="dp-label">选择要启动的智能体</div>
          <div class="dp-agents">
            <label class="dp-agent" :class="{ on: agent === 'claude' }">
              <input v-model="agent" type="radio" value="claude">
              <div>
                <b>Claude Code</b>
                <span>在工作区代码目录里执行；工具权限走审批通道</span>
              </div>
            </label>
            <label class="dp-agent" :class="{ on: agent === 'dsh' }">
              <input v-model="agent" type="radio" value="dsh">
              <div>
                <b>DSH（ACP 协议）</b>
                <span>在工作区代码目录里执行；工具权限走审批通道</span>
              </div>
            </label>
          </div>

          <div class="dp-label">执行方式</div>
          <div class="dp-agents">
            <label class="dp-agent" :class="{ on: mode === 'managed' }">
              <input v-model="mode" type="radio" value="managed">
              <div>
                <b>托管执行 · 运行窗口实时查看</b>
                <span>后台执行，启动后打开智能体运行窗口：实时看输出、工具调用与耗时，审批可在窗口里直接处理，随时可中止</span>
              </div>
            </label>
            <label class="dp-agent" :class="{ on: mode === 'terminal' }">
              <input v-model="mode" type="radio" value="terminal">
              <div>
                <b>原生界面</b>
                <span>Claude Code 新开终端窗口交互式运行看原生界面；DSH 打开自己的原生界面（桌面端 / Web UI）。任务摘要自动复制到剪贴板，粘贴即执行</span>
              </div>
            </label>
          </div>

          <div class="dp-note">
            <template v-if="mode === 'terminal'">Claude Code 会弹出新的终端窗口；DSH 会打开它自己的原生界面（DSH 桌面端，未安装时起 DSH Web UI），任务摘要同时复制到剪贴板。执行中请求权限时会在飞书 / 桌面通知里征求你的同意。</template>
            <template v-else>启动后由审批通道托管并打开运行窗口：智能体请求执行命令或修改文件时，可在运行窗口 / 飞书审批卡 / 桌面通知里允许或拒绝。
            需要先在「设置 → 移动端」配置好对应的可执行文件路径（claude 留空自动找 PATH）。</template>
          </div>
          <div v-if="dispatchError" class="dp-error">❌ {{ dispatchError }}</div>

          <div class="dp-foot">
            <span v-if="copyTip" class="dp-tip">{{ copyTip }}</span>
            <button class="btn btn-secondary btn-sm" @click="copySummary">复制摘要</button>
            <button class="btn btn-secondary btn-sm" @click="close">取消</button>
            <button class="btn btn-primary btn-sm" :disabled="starting || !summary.trim()" @click="startDispatch">
              {{ starting ? '正在启动…' : '启动执行' }}
            </button>
          </div>
        </template>

        <!-- 终端 / 原生界面模式：已启动 -->
        <template v-else>
          <div class="dp-terminal-ok">
            <template v-if="agent === 'dsh'">
              <b>✅ {{ startedNative === 'dsh-web' ? '已在终端窗口启动 DSH Web 界面' : '已打开 DSH 原生界面' }}</b>
              <span v-if="startedNative === 'dsh-web'">DSH Web UI 已在本机启动并自动在浏览器打开（终端窗口保留运行日志，关闭窗口即停止服务）。任务摘要已复制到剪贴板：在 DSH 里选择工作目录、新建对话，粘贴（Ctrl+V）发送即可开始执行。</span>
              <span v-else>已启动 DSH 桌面端（若已在运行则切换到它的窗口）。任务摘要已复制到剪贴板：在 DSH 里打开工作目录、新建对话，粘贴（Ctrl+V）发送即可开始执行。</span>
              <span class="dp-dim">工作目录：<code>{{ cwd }}</code></span>
              <span v-if="taskFile" class="dp-dim">任务文件：<code>{{ taskFile }}</code>（也可以让 DSH 先阅读该文件再执行）</span>
              <span class="dp-dim">执行中的权限请求与完成/失败通知走审批通道（飞书审批卡 / 桌面通知）。</span>
            </template>
            <template v-else>
              <b>✅ 已在新终端窗口启动 Claude Code</b>
              <span>请切换到弹出的终端窗口查看运行过程。任务完成或失败后会发飞书结果卡片和桌面通知；执行中请求权限时会在飞书 / 桌面通知里征求你的同意。</span>
              <span class="dp-dim">工作目录：<code>{{ cwd }}</code></span>
            </template>
          </div>
          <div class="dp-foot">
            <span v-if="copyTip" class="dp-tip">{{ copyTip }}</span>
            <button v-if="agent === 'dsh'" class="btn btn-secondary btn-sm" @click="copySummary">再次复制任务摘要</button>
            <button class="btn btn-primary btn-sm" @click="close">关闭</button>
          </div>
        </template>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import AppIcon from '@/components/AppIcon.vue';
import { useAgentRunsStore } from '@/stores/agent-runs';

const API: any = window.electronAPI;
const props = defineProps<{
  projectId: number;
  sessionId: string;
  messageId: number;
}>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'started', sessionId: string): void }>();
const runs = useAgentRunsStore();

const loading = ref(true);
const prepareError = ref('');
const summary = ref('');
const title = ref('');
const cwd = ref('');
const refsCount = ref(0);
const agent = ref<'claude' | 'dsh'>('claude');
const mode = ref<'managed' | 'terminal'>('managed');
const copyTip = ref('');
const starting = ref(false);
const dispatchError = ref('');
const startedTerminal = ref(false);
const startedNative = ref<'dsh-app' | 'dsh-web' | ''>('');
const taskFile = ref('');

onMounted(async () => {
  try {
    const res = await API.project.dispatchPrepare({
      workspaceId: props.projectId,
      sessionId: props.sessionId,
      messageId: props.messageId,
    });
    if (res?.ok) {
      summary.value = res.summary || '';
      title.value = res.title || '';
      cwd.value = res.cwd || '';
      refsCount.value = Number(res.refs) || 0;
    } else {
      prepareError.value = res?.error || '整理任务上下文摘要失败';
    }
  } catch (e: any) {
    prepareError.value = e?.message || '整理任务上下文摘要失败';
  } finally {
    loading.value = false;
  }
});

async function copySummary() {
  try {
    await navigator.clipboard.writeText(summary.value);
    copyTip.value = '已复制到剪贴板';
    setTimeout(() => { if (copyTip.value === '已复制到剪贴板') copyTip.value = ''; }, 2500);
  } catch {
    copyTip.value = '复制失败，请手动选中文本复制';
  }
}

async function startDispatch() {
  if (starting.value || !summary.value.trim()) return;
  starting.value = true;
  dispatchError.value = '';
  try {
    const res = await API.project.dispatchStart({
      workspaceId: props.projectId,
      agent: agent.value,
      mode: mode.value,
      title: title.value.trim() || undefined,
      summary: summary.value,
    });
    if (res?.ok && res.terminal) {
      // 原生界面模式：不产生受管会话——claude 看新终端窗口；DSH 打开自己的原生界面（摘要已复制到剪贴板）
      startedTerminal.value = true;
      startedNative.value = res.native === 'dsh-web' ? 'dsh-web' : res.native === 'dsh-app' ? 'dsh-app' : '';
      taskFile.value = String(res.taskFile || '');
      dispatchError.value = '';
    } else if (res?.ok && res.sessionId) {
      // 托管模式：登记到全局运行状态并直接打开智能体运行窗口，实时看输出 / 工具调用 / 审批
      // （start 返回的 session 还是启动前的 idle 快照，先按执行中登记，随后 session.updated 会校正真实状态）
      runs.openSession(res.sessionId, res.session ? { ...res.session, status: 'running' } : undefined);
      emit('started', res.sessionId);
      emit('close');
    } else {
      dispatchError.value = res?.error || '启动失败';
    }
  } catch (e: any) {
    dispatchError.value = e?.message || '启动失败';
  } finally {
    starting.value = false;
  }
}

function close() {
  emit('close');
}
</script>

<style scoped>
.dp-mask {
  position: fixed; inset: 0; background: rgba(0, 0, 0, 0.38);
  display: flex; align-items: center; justify-content: center; z-index: 210;
}
.dp-modal {
  width: 760px; max-width: calc(100vw - 40px); max-height: calc(100vh - 60px);
  overflow-y: auto; background: var(--surface); border: 1px solid var(--border);
  border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 9px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
}
.dp-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; font-size: 14px; }
.dp-head > div { display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap; }
.dp-cwd { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 420px; }
.dp-cwd code { font-family: var(--font-mono); font-size: 11px; }
.dp-x { border: none; background: none; cursor: pointer; color: var(--text-muted); display: flex; padding: 2px; }
.dp-x:hover { color: var(--text-primary); }
.dp-loading { display: flex; align-items: center; gap: 8px; padding: 24px 4px; font-size: 13px; color: var(--text-secondary); }
.dp-label { font-size: 12px; color: var(--text-secondary); font-weight: 600; margin-top: 2px; }
.dp-hint { font-weight: 400; font-size: 11.5px; color: var(--text-muted); margin-left: 6px; }
.dp-textarea {
  width: 100%; box-sizing: border-box; border: 1px solid var(--border); border-radius: 8px;
  background: var(--bg-main); color: var(--text-primary); font-family: var(--font-mono);
  font-size: 12px; line-height: 1.6; padding: 9px 10px; resize: vertical; min-height: 220px;
}
.dp-textarea:focus, .dp-input:focus { outline: none; border-color: var(--primary); }
.dp-row { display: flex; gap: 10px; }
.dp-field { flex: 1; display: flex; flex-direction: column; gap: 4px; }
.dp-input {
  width: 100%; box-sizing: border-box; border: 1px solid var(--border); border-radius: 7px;
  background: var(--bg-main); color: var(--text-primary); font-size: 12.5px; padding: 7px 9px;
}
.dp-agents { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.dp-agent {
  display: flex; align-items: flex-start; gap: 8px; padding: 9px 10px; border: 1px solid var(--border);
  border-radius: 9px; cursor: pointer; background: var(--bg-main);
}
.dp-agent.on { border-color: var(--primary); background: var(--primary-soft); }
.dp-agent input { margin-top: 2px; }
.dp-agent div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dp-agent b { font-size: 12.5px; }
.dp-agent span { font-size: 11.5px; color: var(--text-muted); line-height: 1.45; }
.dp-note { font-size: 11.5px; color: var(--text-muted); line-height: 1.55; }
.dp-error { font-size: 12px; color: var(--danger); }
.dp-tip { font-size: 12px; color: var(--success, #1a7f37); margin-right: auto; }
.dp-foot { display: flex; align-items: center; gap: 8px; justify-content: flex-end; margin-top: 2px; }
.dp-dim { color: var(--text-muted); font-size: 12px; }
.dp-terminal-ok { display: flex; flex-direction: column; gap: 6px; padding: 6px 2px; font-size: 12.5px; }
.dp-terminal-ok b { font-size: 13px; }
.dp-terminal-ok span { font-size: 12px; color: var(--text-secondary); line-height: 1.6; }
@media (max-width: 700px) {
  .dp-agents { grid-template-columns: 1fr; }
}
</style>
