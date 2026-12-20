<!--
  DispatchAgentModal —— 把项目对话里整理好的「任务上下文摘要」派发给其他智能体执行
  - 打开时后端根据当前回答 + 问题 + 参考历史记录 + 项目沉淀生成 Markdown 摘要，可在这里编辑
  - 两种执行方式（Claude Code / DSH 均支持）：
    终端窗口——新开终端执行，看智能体原生界面（claude 交互式；dsh headless 跑一个任务打印结果退出）；
    托管执行——后台托管会话，弹窗内实时看转录，工具权限走审批通道
  - 终端模式：启动后不轮询转录，完成/失败通知与审批复用外部会话 hooks 链路（飞书卡 / 桌面通知）
  - 托管模式：轮询托管会话状态与转录，实时显示输出；工具权限仍走审批通道（飞书审批卡 / 桌面通知）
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
        <!-- 第一步：预览 / 编辑上下文摘要，选择智能体 -->
        <template v-if="!startedId && !startedTerminal">
          <div class="dp-label">
            任务上下文摘要
            <span class="dp-hint">已根据当前回答、问题{{ refsCount ? '、' + refsCount + ' 条参考历史记录' : '' }}与项目沉淀生成；可直接修改后再派发</span>
          </div>
          <textarea v-model="summary" class="dp-textarea" spellcheck="false" rows="14"></textarea>
          <div class="dp-row">
            <div class="dp-field">
              <label class="dp-label">任务标题 <span class="dp-hint">用于审批通知 / 会话列表</span></label>
              <input v-model="title" class="dp-input" placeholder="项目派发任务">
            </div>
          </div>

          <div class="dp-label">选择要启动的智能体</div>
          <div class="dp-agents">
            <label class="dp-agent" :class="{ on: agent === 'claude' }">
              <input v-model="agent" type="radio" value="claude">
              <div>
                <b>Claude Code</b>
                <span>在项目目录里执行；工具权限走审批通道</span>
              </div>
            </label>
            <label class="dp-agent" :class="{ on: agent === 'dsh' }">
              <input v-model="agent" type="radio" value="dsh">
              <div>
                <b>DSH（ACP 协议）</b>
                <span>在项目目录里执行；工具权限走审批通道</span>
              </div>
            </label>
          </div>

          <div class="dp-label">执行方式</div>
          <div class="dp-agents">
            <label class="dp-agent" :class="{ on: mode === 'terminal' }">
              <input v-model="mode" type="radio" value="terminal">
              <div>
                <b>终端窗口</b>
                <span>新开终端窗口：Claude Code 交互式运行看原生界面；DSH 跑 headless 任务、结果打印在窗口里。完成/失败后发飞书卡片和桌面通知</span>
              </div>
            </label>
            <label class="dp-agent" :class="{ on: mode === 'managed' }">
              <input v-model="mode" type="radio" value="managed">
              <div>
                <b>托管执行</b>
                <span>后台静默执行，在本弹窗里实时看输出；工具权限走审批通道</span>
              </div>
            </label>
          </div>

          <div class="dp-note">
            <template v-if="mode === 'terminal'">启动后会弹出一个新的终端窗口执行任务；执行中请求权限时会在飞书 / 桌面通知里征求你的同意。</template>
            <template v-else>启动后由审批通道托管：智能体请求执行命令或修改文件时，会在这里 / 飞书审批卡 / 「知识库 → 概览」的通知里等待允许或拒绝。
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

        <!-- 第二步：已启动，终端模式给提示页；托管模式显示状态与实时输出 -->
        <template v-else>
          <template v-if="startedTerminal">
            <div class="dp-terminal-ok">
              <b>✅ 已在新终端窗口启动 {{ agent === 'dsh' ? 'DSH' : 'Claude Code' }}</b>
              <span>请切换到弹出的终端窗口查看运行过程。任务完成或失败后会发飞书结果卡片和桌面通知；执行中请求权限时会在飞书 / 桌面通知里征求你的同意。</span>
              <span class="dp-dim">工作目录：<code>{{ cwd }}</code></span>
            </div>
            <div class="dp-foot">
              <button class="btn btn-primary btn-sm" @click="close">关闭</button>
            </div>
          </template>
          <template v-else>
          <div class="dp-run-head">
            <span class="dp-status" :class="statusKey">{{ statusText }}</span>
            <b>{{ title || '项目派发任务' }}</b>
            <span class="dp-agent-tag">{{ agent === 'dsh' ? 'DSH · ACP' : 'Claude Code' }}</span>
            <span class="dp-dim">会话 {{ startedId }}</span>
          </div>
          <div v-if="statusInfo?.lastError" class="dp-error">错误：{{ statusInfo.lastError }}</div>
          <div v-if="pendingApprovals.length" class="dp-approvals">
            <div v-for="a in pendingApprovals" :key="a.id" class="dp-approval">
              <div class="dp-approval-head">
                <b>等待审批：{{ a.tool }}</b>
                <span class="dp-dim">{{ a.inputSummary }}</span>
              </div>
              <pre v-if="a.detail">{{ a.detail }}</pre>
              <div class="dp-approval-actions">
                <button class="btn btn-primary btn-sm" :disabled="decidingId === a.id" @click="decideApproval(a.id, 'allow_once')">允许一次</button>
                <button class="btn btn-secondary btn-sm" :disabled="decidingId === a.id" @click="decideApproval(a.id, 'allow_session')">本会话放行该工具</button>
                <button class="btn btn-secondary btn-sm" :disabled="decidingId === a.id" @click="decideApproval(a.id, 'deny')">拒绝</button>
              </div>
            </div>
          </div>
          <div ref="transcriptEl" class="dp-transcript">
            <div v-if="!transcript.length" class="dp-dim">等待智能体输出…</div>
            <div v-for="(e, i) in transcript" :key="i" class="dp-tr" :class="e.kind">
              <span class="dp-tr-kind">{{ kindLabel(e.kind) }}</span>
              <details v-if="e.kind === 'system' && String(e.text || '').length > 200">
                <summary>{{ String(e.text || '').slice(0, 120) }}…（点击展开）</summary>
                <pre>{{ e.text }}</pre>
              </details>
              <pre v-else>{{ e.text }}</pre>
            </div>
          </div>
          <div class="dp-note">
            关闭弹窗不会中止智能体，它会在后台继续执行；完成或失败后会发飞书结果卡片和桌面通知。
          </div>
          <div v-if="dispatchError" class="dp-error">❌ {{ dispatchError }}</div>
          <div class="dp-foot">
            <span class="dp-dim dp-foot-hint">{{ running ? '任务执行中…' : '任务已结束' }}</span>
            <button v-if="running" class="btn btn-secondary btn-sm" :disabled="aborting" @click="abortTask">{{ aborting ? '停止中…' : '停止任务' }}</button>
            <button class="btn btn-primary btn-sm" @click="close">关闭</button>
          </div>
          </template>
        </template>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import AppIcon from '@/components/AppIcon.vue';

const API: any = window.electronAPI;
const props = defineProps<{
  projectId: number;
  sessionId: string;
  messageId: number;
}>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'started', sessionId: string): void }>();

const loading = ref(true);
const prepareError = ref('');
const summary = ref('');
const title = ref('');
const cwd = ref('');
const refsCount = ref(0);
const agent = ref<'claude' | 'dsh'>('claude');
const mode = ref<'managed' | 'terminal'>('terminal');
const copyTip = ref('');
const starting = ref(false);
const dispatchError = ref('');

const startedId = ref('');
const startedTerminal = ref(false);
const statusInfo = ref<any>(null);
const transcript = ref<any[]>([]);
const pendingApprovals = ref<any[]>([]);
const decidingId = ref('');
const transcriptEl = ref<HTMLElement | null>(null);
const aborting = ref(false);
let pollTimer: number | undefined;
let polling = false;

const running = computed(() => {
  const st = String(statusInfo.value?.status || '');
  return !!startedId.value && (st === 'running' || st === 'starting' || !st);
});
const statusKey = computed(() => {
  const st = String(statusInfo.value?.status || 'starting');
  return st === 'idle' ? 'ok' : st === 'failed' ? 'err' : st === 'aborted' ? 'warn' : 'run';
});
const statusText = computed(() => {
  const st = String(statusInfo.value?.status || 'starting');
  const map: Record<string, string> = { starting: '启动中', running: '执行中', idle: '已完成', failed: '失败', aborted: '已中止' };
  return map[st] || st;
});

function kindLabel(kind: string): string {
  return ({ text: '输出', thinking: '思考', tool: '工具', system: '系统' } as Record<string, string>)[kind] || kind;
}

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
onUnmounted(() => { stopPolling(); });

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined; }
}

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
      // 终端窗口模式：不产生受管会话，弹窗只给启动提示，运行过程看终端原生界面
      startedTerminal.value = true;
      dispatchError.value = '';
    } else if (res?.ok && res.sessionId) {
      startedId.value = res.sessionId;
      statusInfo.value = { ...(res.session || {}), status: 'starting' };
      transcript.value = [];
      pendingApprovals.value = [];
      emit('started', res.sessionId);
      startPolling();
    } else {
      dispatchError.value = res?.error || '启动失败';
    }
  } catch (e: any) {
    dispatchError.value = e?.message || '启动失败';
  } finally {
    starting.value = false;
  }
}

function startPolling() {
  stopPolling();
  void poll();
  pollTimer = window.setInterval(() => { void poll(); }, 1500);
}

async function poll() {
  if (!startedId.value || polling) return;
  polling = true;
  try {
    const res = await API.project.dispatchStatus(startedId.value);
    if (res?.ok) {
      statusInfo.value = res.session || statusInfo.value;
      transcript.value = Array.isArray(res.transcript) ? res.transcript : [];
      await nextTick();
      if (transcriptEl.value) transcriptEl.value.scrollTop = transcriptEl.value.scrollHeight;
      const st = String(res.session?.status || '');
      if (st && st !== 'running' && st !== 'starting') stopPolling();
    }
    // 同步该会话挂起的审批：没有飞书 / 不在知识库概览页时，也能在本弹窗里直接决策
    try {
      const list = await API.approver.pending();
      pendingApprovals.value = (Array.isArray(list) ? list : []).filter((p: any) =>
        String(p?.sessionId || '') === startedId.value && String(p?.status || 'pending') === 'pending');
    } catch { /* 忽略 */ }
  } catch { /* 轮询失败下次再试 */ } finally {
    polling = false;
  }
}

async function decideApproval(id: string, decision: 'allow_once' | 'allow_session' | 'deny') {
  if (!id || decidingId.value) return;
  decidingId.value = id;
  dispatchError.value = '';
  try {
    const res = await API.approver.decide(id, decision);
    if (!res?.ok) dispatchError.value = res?.error || '审批操作失败';
    else await poll();
  } catch (e: any) {
    dispatchError.value = e?.message || '审批操作失败';
  } finally {
    decidingId.value = '';
  }
}

async function abortTask() {
  if (!startedId.value || aborting.value) return;
  aborting.value = true;
  dispatchError.value = '';
  try {
    const res = await API.project.dispatchAbort(startedId.value);
    if (!res?.ok) dispatchError.value = res?.error || '停止失败';
    else void poll();
  } catch (e: any) {
    dispatchError.value = e?.message || '停止失败';
  } finally {
    aborting.value = false;
  }
}

function close() {
  stopPolling();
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
.dp-foot-hint { margin-right: auto; font-size: 11.5px; }
.dp-dim { color: var(--text-muted); font-size: 12px; }
.dp-run-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12.5px; }
.dp-terminal-ok { display: flex; flex-direction: column; gap: 6px; padding: 6px 2px; font-size: 12.5px; }
.dp-terminal-ok b { font-size: 13px; }
.dp-terminal-ok span { font-size: 12px; color: var(--text-secondary); line-height: 1.6; }
.dp-run-head b { font-size: 13px; }
.dp-agent-tag { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--bg-main); border: 1px solid var(--border); color: var(--text-secondary); }
.dp-status { font-size: 11px; padding: 2px 7px; border-radius: 999px; font-weight: 600; }
.dp-status.run { color: var(--primary); background: var(--primary-soft); }
.dp-status.ok { color: var(--success, #1a7f37); background: rgba(26, 127, 55, 0.1); }
.dp-status.err { color: var(--danger); background: rgba(220, 38, 38, 0.1); }
.dp-status.warn { color: #b45309; background: rgba(180, 83, 9, 0.12); }
.dp-approvals { display: flex; flex-direction: column; gap: 8px; }
.dp-approval {
  border: 1px solid #f0b429; border-radius: 9px; background: rgba(240, 180, 41, 0.08);
  padding: 8px 10px; display: flex; flex-direction: column; gap: 6px;
}
.dp-approval-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; min-width: 0; }
.dp-approval-head .dp-dim { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.dp-approval pre {
  margin: 0; white-space: pre-wrap; word-break: break-word; max-height: 140px; overflow: auto;
  background: var(--bg-main); border-radius: 6px; padding: 6px 8px;
  font-family: var(--font-mono); font-size: 11px; line-height: 1.5;
}
.dp-approval-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.dp-transcript {
  border: 1px solid var(--border); border-radius: 9px; background: var(--bg-main);
  padding: 8px 10px; min-height: 140px; max-height: 300px; overflow-y: auto;
  display: flex; flex-direction: column; gap: 6px;
}
.dp-tr { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.dp-tr-kind { font-size: 10.5px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.03em; }
.dp-tr.tool .dp-tr-kind { color: var(--primary); }
.dp-tr.system .dp-tr-kind { color: #b45309; }
.dp-tr pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--font-mono); font-size: 11.5px; line-height: 1.55; color: var(--text-primary); }
.dp-tr details summary { cursor: pointer; font-size: 11.5px; color: var(--text-secondary); }
.dp-tr details pre { margin-top: 4px; }
@media (max-width: 700px) {
  .dp-agents { grid-template-columns: 1fr; }
}
</style>
