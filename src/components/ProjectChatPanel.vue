<!--
  ProjectChatPanel —— 工作区页统一的对话详情面板（所有工作区问答记录都在同一个页面里看）
  - mode='app'：应用内 / 飞书产生的工作区问答（含笔记库对话），可继续追问（chat:* 实时流式事件）
  - mode='radar'：其他智能体采集来的会话，只读展示（含摘要、思考与工具调用），不提供继续对话
  - notes=true：笔记库内置工作区的对话（projectId=0）：不显示需要代码工作区的「沉淀到项目记忆 / 派发给其他智能体」
-->
<template>
  <div class="pj-conv">
    <div class="pj-conv-head">
      <button class="btn btn-secondary btn-sm" @click="$emit('close')">
        <AppIcon name="chevron-right" :size="12" style="transform: rotate(180deg);" /> 返回
      </button>
      <div class="pj-conv-title">
        <b>{{ title || (isRadar ? '会话记录' : '对话') }}</b>
        <span v-if="!isRadar" class="pj-tag run">对话</span>
        <span v-else class="pj-tag">{{ toolLabel }}</span>
        <span v-if="isRadar" class="pj-tag" title="其他智能体采集的对话不支持继续回答">仅查看</span>
        <span v-if="notes" class="pj-tag" title="笔记库对话（不属于代码工作区）">笔记库</span>
        <span v-if="source === 'feishu'" class="pj-tag">飞书</span>
        <span v-if="source === 'mobile'" class="pj-tag">手机</span>
      </div>
      <button v-if="workItemId" class="btn btn-secondary btn-sm" type="button" title="打开工作项查看 / 确认计划" @click="openWorkItem">
        打开工作项
      </button>
      <template v-if="!isRadar">
        <button class="btn btn-secondary btn-sm" type="button" :disabled="digesting" title="把这段对话总结并保存到笔记库 qihang-work/会话/" @click="digestCurrentChat">
          {{ digesting ? '沉淀中…' : '📝 沉淀此对话' }}
        </button>
        <button class="btn btn-secondary btn-sm" type="button" title="把当前对话设为按周期运行的自动任务，每次结果自动存为笔记" @click="openTaskPage">
          ⏱ 自动任务
        </button>
      </template>
      <span class="pj-dim pj-conv-dir" :title="projectDir">工作目录：<code>{{ projectDir }}</code></span>
    </div>

    <div class="pj-conv-scroll" ref="scrollEl">
      <div v-if="savedNoteHint" class="pj-conv-hint">
        📄 回答已另存为笔记：<a href="javascript:void(0)" @click="openNoteRel(savedNoteHint)">{{ savedNoteHint }}</a>
      </div>
      <div v-if="digestHint" class="pj-conv-hint">📝 {{ digestHint }}</div>
      <div v-if="loading" class="pj-conv-empty pj-dim">加载中…</div>
      <template v-else>
        <div v-if="isRadar && summaryHtml" class="pj-conv-summary markdown-body">
          <div class="pj-conv-summary-title">会话摘要</div>
          <div v-html="summaryHtml"></div>
        </div>
        <div v-else-if="!displayMessages.length" class="pj-conv-empty pj-dim">
          {{ isRadar ? '该会话还没有采集到消息' : '还没有消息' }}
        </div>
        <div v-for="(msg, idx) in displayMessages" :key="idx" class="pj-msg" :class="msg.role">
          <div class="pj-msg-head">
            <b>{{ msg.role === 'user' ? '我' : 'AI 助理' }}</b>
            <span v-if="msg.time" class="pj-dim">{{ msg.time }}</span>
          </div>
          <details v-if="msg.thinking || (msg.tools && msg.tools.length)" class="pj-msg-thinking">
            <summary>
              💭
              <template v-if="msg.thinking">思考过程{{ msg.tools && msg.tools.length ? ' · ' : '' }}</template>
              <template v-if="msg.tools && msg.tools.length">{{ msg.tools.length }} 个工具调用</template>
            </summary>
            <pre v-if="msg.thinking">{{ msg.thinking }}</pre>
            <div v-for="(t, i) in (msg.tools || [])" :key="i" class="pj-tool-call">
              <div class="pj-tool-call-head">
                <span class="pj-tool-name">{{ t.name }}</span>
                <span class="pj-tool-status" :class="t.status">{{ t.status === 'error' ? '失败' : t.status === 'running' ? '运行中' : '完成' }}</span>
              </div>
              <pre v-if="t.args" class="pj-tool-block">{{ t.args }}</pre>
              <pre v-if="t.result" class="pj-tool-block">{{ t.result }}</pre>
            </div>
          </details>
          <div v-if="msg.content" class="pj-msg-text">
            <div class="pj-msg-body markdown-body"
                 v-html="msg.role === 'user' ? formatUser(msg.content) : renderMd(msg.content)"></div>
            <button
              v-if="String(msg.content || '').trim()"
              class="pj-msg-copy"
              :class="{ done: copiedTextAt === 'm' + idx }"
              type="button"
              :title="copiedTextAt === 'm' + idx ? '已复制' : '复制文字'"
              :aria-label="copiedTextAt === 'm' + idx ? '已复制' : '复制文字'"
              @click="copyText(msg.content, 'm' + idx)"
            >
              <AppIcon :name="copiedTextAt === 'm' + idx ? 'check' : 'copy'" :size="12" />
            </button>
          </div>
          <div v-if="msg.images && msg.images.length" class="pj-msg-images">
            <div v-for="(img, ii) in msg.images" :key="ii" class="pj-msg-image">
              <img :src="imgSrc(img)" class="pj-msg-img" title="图片" />
              <button
                class="pj-msg-img-copy"
                :class="{ done: copiedImageAt === 'm' + idx + '-' + ii }"
                type="button"
                :title="copiedImageAt === 'm' + idx + '-' + ii ? '已复制' : '复制这张图片到剪贴板'"
                :aria-label="copiedImageAt === 'm' + idx + '-' + ii ? '已复制' : '复制图片'"
                @click.stop="copyImage(img, 'm' + idx + '-' + ii)"
              >
                <AppIcon :name="copiedImageAt === 'm' + idx + '-' + ii ? 'check' : 'copy'" :size="12" />
              </button>
            </div>
          </div>
          <div v-if="msg.role !== 'user' && msg.refs && msg.refs.length" class="pj-msg-refs">
            <div class="pj-msg-refs-title">参考了这些历史记录（{{ msg.refs.length }}）</div>
            <button
              v-for="(r, ri) in msg.refs"
              :key="ri"
              class="pj-ref"
              :title="r.snippet || ''"
              @click="$emit('open-ref', r)"
            >
              <span class="pj-ref-source" :class="r.mode">{{ r.sourceLabel }}</span>
              <span class="pj-ref-title">{{ r.title }}</span>
              <span v-if="r.time" class="pj-ref-time">{{ r.time }}</span>
            </button>
          </div>
          <div v-if="!notes && msg.role !== 'user' && msg.id && String(msg.content || '').trim() && !msg.live" class="pj-msg-actions">
            <button
              class="pj-mem-btn"
              :class="{ done: memoryState[msg.id] === 'done' }"
              :disabled="memoryState[msg.id] === 'saving' || memoryState[msg.id] === 'done'"
              @click="saveMemory(msg)"
            >{{ memoryState[msg.id] === 'saving' ? '沉淀中…' : memoryState[msg.id] === 'done' ? '✓ 已沉淀到项目记忆' : '沉淀到项目记忆' }}</button>
            <button class="pj-mem-btn" title="把这条线索整理成任务上下文摘要，派发给 Claude Code / DSH 等智能体执行" @click="dispatchMsg = msg">
              <AppIcon name="send" :size="12" /> 派发给其他智能体
            </button>
            <span v-if="memoryNote[msg.id]" class="pj-mem-note" :class="memoryState[msg.id]">{{ memoryNote[msg.id] }}</span>
          </div>
        </div>
        <div v-if="!isRadar && running" class="pj-conv-status">
          <i class="pj-dot run"></i>{{ status || 'AI 正在处理，离开本页也不会中断…' }}
        </div>
        <div v-if="error" class="pj-conv-error">❌ {{ error }}</div>
      </template>
    </div>

    <!-- 应用内 / 飞书工作区问答：可继续聊 -->
    <div v-if="!isRadar" class="pj-conv-dock">
      <!-- 计划转派是输入框里的一个可选功能：不阻塞正常对话，弹层里选执行智能体 -->
      <div v-if="planPopOpen && showPlanApprove" class="pj-plan-pop" @click.stop>
        <div class="pj-plan-pop-head">交给其他智能体执行</div>
        <div class="pj-plan-pop-row">
          <select v-model="execAgent" class="pj-plan-select" :disabled="approving || running">
            <option value="claude">Claude Code 执行</option>
            <option value="dsh">DSH 执行</option>
          </select>
          <select v-if="execAgent === 'claude'" v-model="execPermission" class="pj-plan-select" :disabled="approving || running">
            <option v-for="m in CLAUDE_PERMISSION_MODES" :key="m.value" :value="m.value">{{ m.label }}</option>
          </select>
        </div>
        <div class="pj-plan-pop-row end">
          <button class="btn btn-secondary btn-sm" type="button" :disabled="approving" @click="planPopOpen = false">取消</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="approving || running || !workPlanText.trim()" @click="approvePlanDispatch">
            {{ approving ? '正在启动…' : '交给智能体执行' }}
          </button>
        </div>
        <div v-if="approveError" class="pj-conv-error">{{ approveError }}</div>
      </div>
      <!-- 输出模式：普通对话 / 回答另存为笔记库里的 Markdown 笔记（每轮可切） -->
      <div class="pj-out-mode">
        <div class="pj-out-seg">
          <button type="button" :class="{ on: outputMode === 'chat' }" title="只在当前对话里回答，不生成笔记文件" @click="setOutputMode('chat')">💬 普通对话</button>
          <button type="button" :class="{ on: outputMode === 'notes' }" title="把这一轮 AI 的回答另外保存成笔记库里的 Markdown 笔记" @click="setOutputMode('notes')">📝 回答存为笔记</button>
        </div>
        <input
          v-if="outputMode === 'notes'"
          v-model="outputTarget"
          class="pj-out-path"
          type="text"
          placeholder="保存到哪（相对笔记库，留空 → qihang-work/输出/）"
          title="可以留空自动生成；也可以填相对笔记库的路径，例如 qihang-work/输出/周报.md"
        />
      </div>
      <div class="pj-chat-bar">
        <div class="pj-chat-box" @dragover.prevent @drop.prevent="onDropFiles">
          <div v-if="pendingImages.length" class="pj-pending-images">
            <div v-for="(img, i) in pendingImages" :key="i" class="pj-pending-item">
              <img :src="imgSrc(img)" class="pj-pending-thumb" />
              <button class="pj-pending-remove" type="button" title="移除图片" @click="removePendingImage(i)">×</button>
            </div>
            <span class="pj-pending-count">{{ pendingImages.length }} 张图片待发送</span>
          </div>
          <textarea
            v-model="input"
            class="pj-chat-input"
            rows="2"
            :placeholder="execMode || !workItemId ? '和 MengTide 聊点什么？可 Ctrl+V 粘贴截图，Enter 发送…' : '继续追问这个会话：可 Ctrl+V 粘贴截图，Enter 发送…'"
            @paste="handlePaste"
            @keydown.enter.exact="onEnter"
          ></textarea>
          <div class="pj-chat-box-foot">
            <ModelPicker
              v-model="selectedModel"
              :models="models"
              :default-label="defaultLabel"
              :loading="modelsLoading"
              size="sm"
            />
            <button
              v-if="showPlanApprove"
              type="button"
              class="pj-plan-transfer-btn"
              title="让 MengTide 按当前计划直接开始改代码（切到执行模式，之后不再覆盖工作项计划）"
              @click="startMengTideExec"
            >
              <AppIcon name="check" :size="12" /><span>按计划执行</span>
            </button>
            <button
              v-if="showPlanApprove"
              type="button"
              class="pj-plan-transfer-btn"
              title="把当前计划转派给 Claude Code / DSH 执行（可选；不转派也可以直接在对话里说「按计划执行」）"
              @click="planPopOpen = !planPopOpen"
            >
              <AppIcon name="send" :size="12" /><span>转派计划</span>
            </button>
            <button
              type="button"
              class="pj-plan-transfer-btn"
              title="添加图片（也可以直接 Ctrl+V 粘贴截图 / 复制的图片）"
              @click="pickImageFile"
            >
              <AppIcon name="image" :size="12" /><span>添加图片</span>
            </button>
            <input ref="fileInputEl" type="file" accept="image/*" multiple style="display:none" @change="onFilePick" />
            <span class="pj-chat-box-tip">支持 Ctrl+V 粘贴截图或复制图片</span>
            <span class="pj-chat-sp"></span>
            <button
              v-if="running && !input.trim() && !pendingImages.length"
              type="button"
              class="pj-chat-go pj-chat-stop"
              :disabled="stopping"
              title="停止当前回复（停止后可换模型）"
              @click="stopTurn"
            >
              <AppIcon name="square" :size="13" />
            </button>
            <button
              v-else
              type="button"
              class="pj-chat-go"
              :disabled="!input.trim() && !pendingImages.length"
              :title="running ? '补充到当前执行中' : '发送'"
              @click="send()"
            >
              <AppIcon name="arrow-up" :size="16" />
            </button>
          </div>
        </div>
      </div>
    </div>
    <!-- 其他智能体采集的对话：只读，不提供继续对话 -->
    <div v-else class="pj-conv-readonly">
      <AppIcon name="message-square" :size="13" />
      该对话由 {{ toolLabel }} 采集，仅支持查看，不能在这里继续对话
    </div>

    <DispatchAgentModal
      v-if="!notes && dispatchMsg && dispatchMsg.id"
      :key="dispatchMsg.id"
      :project-id="projectId"
      :session-id="sessionId"
      :message-id="dispatchMsg.id"
      @close="dispatchMsg = null"
    />

    <div v-if="copyToast" class="pj-img-toast">{{ copyToast }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { marked } from 'marked';
import AppIcon from '@/components/AppIcon.vue';
import ModelPicker from '@/components/ModelPicker.vue';
import DispatchAgentModal from '@/components/DispatchAgentModal.vue';
import { CLAUDE_PERMISSION_MODES, loadDevPermissionMode, saveDevPermissionMode } from '@/composables/dev-permission';
import type { ClaudePermissionMode } from '@/composables/dev-permission';
import { buildPlanExecPrompt } from '@/utils/plan-exec';
import { cleanSummaryText } from '@/utils/summary-text';

marked.setOptions({ breaks: true, gfm: true });

const props = defineProps<{
  mode: 'app' | 'radar';
  sessionId: string;
  projectId: number;
  projectDir: string;
  /** radar 模式下为采集工具 id（claude-code / codex / pi …） */
  tool?: string;
  title?: string;
  source?: string;
  initialPrompt?: string;
  /** 首轮使用的模型 pattern（工作项出计划跳转过来时交接） */
  initialModel?: string;
  /** 首轮附带的图片（新建对话时交接） */
  initialImages?: Array<{ data: string; mimeType: string }>;
  /** 属于某个工作项的出计划对话：每轮回复自动保存为工作项的计划 */
  workItemId?: number | null;
  /** 笔记库内置工作区的对话：不显示需要代码工作区的动作（沉淀项目记忆 / 派发给其他智能体） */
  notes?: boolean;
}>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'changed'): void; (e: 'open-ref', ref: any): void }>();

const API: any = window.electronAPI;
const router = useRouter();
const isRadar = computed(() => props.mode === 'radar');

// ========== 模型选择（与首页对话共用同一个「模型」偏好） ==========
const MODEL_KEY = 'chat_home_model_pi';
const models = ref<{ provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[]>([]);
const defaultLabel = ref('');
const modelsLoading = ref(false);
const selectedModel = ref('');
async function loadModels() {
  modelsLoading.value = true;
  try {
    const res = await API.pi.models();
    models.value = (res?.models || []).filter((m: any) => m.pattern);
    const dp = String(res?.defaultPattern || '');
    const dm = models.value.find((m) => m.pattern === dp);
    defaultLabel.value = dp ? (dm ? `${dm.providerLabel} · ${dm.name}` : dp) : '';
    if (props.initialModel) {
      selectedModel.value = props.initialModel;
    } else {
      const saved = localStorage.getItem(MODEL_KEY) || '';
      if (saved && models.value.some((m) => m.pattern === saved)) selectedModel.value = saved;
      else if (models.value.some((m) => m.configured)) selectedModel.value = models.value.find((m) => m.configured)!.pattern;
    }
  } catch { models.value = []; }
  finally { modelsLoading.value = false; }
}
watch(selectedModel, (v, old) => {
  try { localStorage.setItem(MODEL_KEY, v || ''); } catch { /* ignore */ }
  // 运行中也能随时切换模型：当前回合仍用原模型，切换后下一条消息用新模型
  if (running.value && old !== undefined && old !== v) showCopyToast('已切换模型，下一条消息生效');
});
function openWorkItem() {
  if (props.workItemId) void router.push('/work/' + props.workItemId);
}

// ========== 出计划对话：每轮 AI 回复自动保存为工作项计划；计划满意后可让 MengTide 直接执行 ==========
const planSavedAt = ref('');
const workPlanText = ref('');
const execAgent = ref<'claude' | 'dsh'>('claude');
const execPermission = ref<ClaudePermissionMode>(loadDevPermissionMode());
const approving = ref(false);
const approveError = ref('');
/** 执行模式：用户在出计划对话里选择「让 MengTide 按计划执行」后，本会话切回普通对话（可读写代码），不再覆盖计划 */
const execMode = ref(false);
const planPhase = computed(() => !!props.workItemId && !execMode.value);
function execModeKey(): string {
  return 'plan_exec:' + String(props.sessionId || '');
}
function setExecMode(on: boolean): void {
  execMode.value = on;
  try {
    if (on) localStorage.setItem(execModeKey(), '1');
    else localStorage.removeItem(execModeKey());
  } catch { /* ignore */ }
}
watch(execPermission, (v) => saveDevPermissionMode(v));
async function loadWorkPlan() {
  const wi = Number(props.workItemId || 0);
  if (!wi || isRadar.value) { workPlanText.value = ''; return; }
  try {
    const item = await API.work.get(wi);
    workPlanText.value = String(item?.plan || '');
  } catch { /* ignore */ }
}
/** 计划已经由本对话产出（至少有一条已完成的 AI 回复）且当前不在生成中，才允许转派计划 */
const showPlanApprove = computed(() => {
  if (!props.workItemId || isRadar.value || execMode.value || running.value) return false;
  if (!String(workPlanText.value || '').trim()) return false;
  return messages.value.some((m: any) => m.role === 'assistant' && !m.live && String(m.content || '').trim());
});
const planPopOpen = ref(false);
/** 批准计划：按工作项里保存的当前计划交给外部智能体执行，然后跳到执行对话 */
async function approvePlanDispatch() {
  const wi = Number(props.workItemId || 0);
  if (!wi || approving.value || running.value) return;
  approving.value = true;
  approveError.value = '';
  try {
    const item = await API.work.get(wi);
    const plan = String(item?.plan || workPlanText.value || '').trim();
    if (!plan) { approveError.value = '计划内容为空，请先在对话里让 AI 生成计划'; return; }
    const res = await API.work.dispatchStart({
      workItemId: wi,
      workspaceId: Number(item?.workspaceId || props.projectId) || props.projectId,
      agent: execAgent.value,
      title: item?.title || props.title || '开发任务',
      prompt: buildPlanExecPrompt(plan),
      permissionMode: execAgent.value === 'claude' ? execPermission.value : undefined,
    });
    if (!res?.ok || !res?.sessionId) {
      approveError.value = res?.error || '启动执行失败';
      return;
    }
    planPopOpen.value = false;
    await router.push({ path: '/project', query: { id: String(props.projectId), run: res.sessionId } });
  } catch (e: any) {
    approveError.value = e?.message || String(e);
  } finally {
    approving.value = false;
  }
}
function cleanPlanText(raw: string): string {
  let t = String(raw || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\r\n/g, '\n').trim();
  const fence = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/i.exec(t);
  if (fence) t = fence[1].trim();
  return t;
}
async function savePlanFromSession() {
  const wi = Number(props.workItemId || 0);
  if (!wi || isRadar.value || execMode.value) return;
  try {
    const rows = await API.chat.getMessages(props.sessionId);
    const assistants = (rows || []).filter((m: any) => m.role === 'assistant' && String(m.content || '').trim());
    const last = assistants[assistants.length - 1];
    if (!last) return;
    const text = cleanPlanText(String(last.content || ''));
    if (!text) return;
    const updated = await API.work.update(wi, { plan: text, status: 'planning' });
    workPlanText.value = String(updated?.plan || text);
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    planSavedAt.value = `${p(d.getHours())}:${p(d.getMinutes())}`;
    emit('changed');
  } catch { /* 静默：计划保存失败不打断对话 */ }
}

const TOOL_LABELS: Record<string, string> = {
  qihang: 'MengTide',
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = computed(() => TOOL_LABELS[String(props.tool || '')] || String(props.tool || ''));

// ========== app 模式：应用内 / 飞书工作区问答 ==========
const messages = ref<any[]>([]);
const loading = ref(true);
const running = ref(false);
const streamText = ref('');
const streamThinking = ref('');
const status = ref('');
const error = ref('');
const input = ref('');
const scrollEl = ref<HTMLElement | null>(null);
let sendingInitial = false;
watch(running, (v) => { if (v) planPopOpen.value = false; });

// ========== 输出模式：普通对话 / 回答另存为笔记（与对话中心同款，每轮可切） ==========
const outputMode = ref<'chat' | 'notes'>('chat');
const outputTarget = ref('');
function setOutputMode(m: 'chat' | 'notes') { outputMode.value = m; }
const savedNoteHint = ref('');
function openNoteRel(rel: string) {
  if (rel) router.push({ path: '/notes', query: { file: rel } });
}

// ========== 沉淀此对话到笔记库（qihang-work/会话/，type: chat-session） ==========
const digesting = ref(false);
const digestHint = ref('');
async function digestCurrentChat() {
  if (digesting.value || isRadar.value) return;
  digesting.value = true;
  digestHint.value = '';
  try {
    const res = await API.chat.digest(props.sessionId);
    if (res?.ok) {
      const rel = String(res.rel || '').trim();
      if (res.skipped) digestHint.value = rel ? `已是最新 / ${res.skipped}：${rel}` : `未沉淀：${res.skipped}`;
      else digestHint.value = rel ? `对话已沉淀到笔记库：${rel}` : '对话已沉淀到笔记库';
    } else {
      digestHint.value = '沉淀失败：' + (res?.error || '未知错误');
    }
  } catch (e: any) {
    digestHint.value = '沉淀失败：' + (e?.message || e);
  } finally {
    digesting.value = false;
  }
}

/** 把当前对话设为自动任务：去独立页 /tasks 新建（带 session 绑定） */
function openTaskPage() {
  void router.push({ path: '/tasks', query: { new: '1', session: props.sessionId } });
}

// ========== radar 模式：其他智能体采集的会话（只读） ==========
const radarRows = ref<any[]>([]);
const radarInfo = ref<any>(null);

function parseTools(json: string): any[] {
  if (!json) return [];
  try { return JSON.parse(json) || []; } catch { return []; }
}

/** 雷达采集里一个助手回合会被切成多条（思考 / 工具 / 正文），阅读时合并成同一个块 */
const radarMessages = computed(() => {
  const out: any[] = [];
  for (const m of radarRows.value) {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'assistant' && m.role === 'assistant') {
      if (m.thinking) prev.thinking = prev.thinking ? `${prev.thinking}\n\n${m.thinking}` : m.thinking;
      if (m.content) prev.content = prev.content ? `${prev.content}\n\n${m.content}` : m.content;
      prev.tools = prev.tools.concat(parseTools(m.toolsJson));
    } else {
      out.push({
        role: m.role,
        time: fmtTs(m.ts),
        thinking: m.thinking || '',
        content: m.content || '',
        tools: parseTools(m.toolsJson),
      });
    }
  }
  return out;
});

const summaryHtml = computed(() => {
  const s = cleanSummaryText(radarInfo.value?.summary || '');
  if (!s) return '';
  try { return marked(s, { async: false }) as string; } catch { return escapeHtml(s); }
});

/** 统一渲染模型：app 模式用实时流；radar 模式用合并后的只读记录 */
const displayMessages = computed(() => {
  if (isRadar.value) return radarMessages.value;
  const list = messages.value.slice();
  if (streamText.value || streamThinking.value || error.value) {
    list.push({
      role: 'assistant',
      live: true,
      content: error.value ? '❌ ' + error.value : streamText.value,
      thinking: streamThinking.value,
      time: '',
      tools: [],
    });
  }
  return list;
});

function scrollToBottom() {
  nextTick(() => {
    if (scrollEl.value) scrollEl.value.scrollTop = scrollEl.value.scrollHeight;
  });
}

async function loadMessages() {
  try {
    const msgs = await API.chat.getMessages(props.sessionId);
    messages.value = (msgs || [])
      .filter((m: any) => m.role !== 'assistant' || String(m.content || '').trim() || (Array.isArray(m.images) && m.images.length))
      .map((m: any) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        thinking: m.thinking || '',
        time: fmtTime(m.created_at),
        tools: [],
        refs: Array.isArray(m.refs) ? m.refs : [],
        images: Array.isArray(m.images) ? m.images : [],
      }));
  } catch { messages.value = []; }
  loading.value = false;
  scrollToBottom();
}

async function loadRadarMessages() {
  try {
    const [res, infoRes] = await Promise.all([
      API.radar.messages(props.tool, props.sessionId),
      API.radar.sessionInfo(props.tool, props.sessionId),
    ]);
    radarRows.value = res?.rows || [];
    radarInfo.value = infoRes?.info || null;
  } catch { radarRows.value = []; }
  loading.value = false;
  scrollToBottom();
}

function renderMd(content: string): string {
  if (!content) return '';
  // 剥掉注入型 system-reminder 块（外部工具用户消息里常见），避免原文噪音与原始 HTML
  const cleaned = String(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!cleaned) return '';
  try { return marked(cleaned) as string; } catch { return escapeHtml(cleaned).replace(/\n/g, '<br>'); }
}
function escapeHtml(text: string): string {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}
function formatUser(text: string): string {
  const cleaned = String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return escapeHtml(cleaned || text).replace(/\n/g, '<br>');
}
function fmtTime(t: any): string {
  if (typeof t !== 'string' || t.length < 16) return '';
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return t.slice(0, 10) === today ? t.slice(11, 16) : `${t.slice(0, 10)} ${t.slice(11, 16)}`;
}
function fmtTs(ts: any): string {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 出计划对话里用户明确要求动手执行：切到普通对话（可改代码），不再覆盖工作项计划 */
const EXEC_PHRASE_RE = /(按计划|按这个计划|按这个方案|照计划|照着计划|开始执行|开始实现|开始改|开始动|开始做|继续执行|继续改|继续做|直接改|直接做|直接实现|去实现|去改|动手吧|开干|执行吧|改吧|做吧|落地吧|确认执行|同意执行|批准执行|可以开始|可以执行)/;
function looksLikeExecIntent(text: string): boolean {
  const t = String(text || '').trim().replace(/^[\s"'“”‘’(（]+/, '');
  if (!t) return false;
  // 否定 / 暂缓：不切执行
  if (/(不要|先别|别急|别忙|先不|暂不|暂时不|不用|取消|还没|先等等)/.test(t)) return false;
  // 提到「计划 / 方案」但没说直接执行的（继续讨论 / 修改计划）：仍留在出计划阶段
  if (/(计划|方案)/.test(t) && !EXEC_PHRASE_RE.test(t)) return false;
  // 问句（怎么改 / 有什么风险 / 是否可行）：只是在讨论，不切执行
  if (/(吗|么|\?|？)\s*$/.test(t) && /(怎么|如何|为什么|是否|能不能|可不可以|哪里|什么|注意|风险|问题)/.test(t)) return false;
  if (EXEC_PHRASE_RE.test(t)) return true;
  // 以执行类动词开头的短指令：「开始」「先实现A」「执行」「动手」「实现阶段A」
  if (t.length <= 20 && /^(好的?[，,。!！\s]*)?(那|就)?(先|直接|马上|现在|那就)?(开始|执行|动手|开干|实现|落地|做|改|干)(吧|了|啊|呢)?/.test(t)) return true;
  return false;
}

/** 确认计划：直接让 MengTide 按当前计划开始执行（切到执行模式，可读写代码） */
async function startMengTideExec() {
  if (!props.workItemId || running.value || execMode.value) return;
  planPopOpen.value = false;
  if (!String(workPlanText.value || '').trim()) {
    try { await savePlanFromSession(); } catch { /* ignore */ }
  }
  setExecMode(true);
  try { await API.work.update(Number(props.workItemId), { status: 'active' }); } catch { /* ignore */ }
  emit('changed');
  await send('按上面的计划开始执行，直接修改代码并说明改动与验证。');
}

/** 本对话最近一条已完成的 AI 回复正文（工作项计划未保存时的兜底） */
function latestAssistantPlain(): string {
  const arr = messages.value || [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (m.role === 'assistant' && !m.live && String(m.content || '').trim()) return cleanPlanText(String(m.content));
  }
  return '';
}

// ========== 图片：与 Claude Code 对话详情一致（添加图片 / Ctrl+V 粘贴 / 拖入，预览后随消息发送） ==========
type ChatImage = { data: string; mimeType: string };
const MAX_PENDING_IMAGES = 8;
const pendingImages = ref<ChatImage[]>([]);
const fileInputEl = ref<HTMLInputElement | null>(null);
function imgSrc(img: any): string {
  if (!img) return '';
  if (img.dataUrl) return String(img.dataUrl);
  return `data:${img.mimeType || 'image/png'};base64,${img.data || ''}`;
}
function readImageFile(file: File): Promise<ChatImage | null> {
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
  const room = MAX_PENDING_IMAGES - pendingImages.value.length;
  if (room <= 0) { error.value = `一次最多附带 ${MAX_PENDING_IMAGES} 张图片`; return; }
  const picked = files.filter((f) => f.type.startsWith('image/')).slice(0, room);
  if (!picked.length) return;
  const imgs = (await Promise.all(picked.map(readImageFile))).filter(Boolean) as ChatImage[];
  if (imgs.length) pendingImages.value.push(...imgs);
}
function handlePaste(event: ClipboardEvent) {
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
  const files = Array.from(event.dataTransfer?.files || []);
  if (files.some((f) => f.type.startsWith('image/'))) void addImageFiles(files);
}
function pickImageFile() {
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
// ========== 复制文字 / 复制图片 ==========
const copiedTextAt = ref('');
const copiedImageAt = ref('');
const copyToast = ref('');
function showCopyToast(text: string) {
  copyToast.value = text;
  window.setTimeout(() => { if (copyToast.value === text) copyToast.value = ''; }, 2500);
}
async function writeTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 回退到 execCommand */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}
async function copyText(text: string, key = '') {
  const content = String(text || '');
  if (!content.trim()) return;
  const ok = await writeTextToClipboard(content);
  if (!ok) {
    showCopyToast('复制文字失败：剪贴板不可用');
    return;
  }
  copyToast.value = '';
  copiedTextAt.value = key;
  window.setTimeout(() => { if (copiedTextAt.value === key) copiedTextAt.value = ''; }, 1800);
}
async function blobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return blob;
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b || blob), 'image/png'));
  } catch { return blob; }
}
/** 写图片到系统剪贴板：优先走主进程 Electron clipboard，失败回退浏览器 Clipboard API（统一转 PNG） */
async function writeImageToClipboard(img: any): Promise<boolean> {
  const mimeType = String(img?.mimeType || 'image/png');
  const data = img?.dataUrl ? String(img.dataUrl).split(',')[1] || '' : String(img?.data || '');
  if (!data) return false;
  try {
    if (API?.app?.copyImage) {
      const res = await API.app.copyImage({ mimeType, data });
      if (res?.ok) return true;
    }
  } catch { /* 回退到浏览器 Clipboard API */ }
  try {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return false;
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const png = await blobToPng(new Blob([bytes], { type: mimeType }));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return true;
  } catch { return false; }
}
async function copyImage(img: any, key = '') {
  const ok = await writeImageToClipboard(img);
  if (!ok) {
    showCopyToast('复制图片失败：系统剪贴板不可用，或图片数据为空');
    return;
  }
  copyToast.value = '';
  copiedImageAt.value = key;
  window.setTimeout(() => { if (copiedImageAt.value === key) copiedImageAt.value = ''; }, 1800);
}

async function send(textArg?: string, imagesArg?: ChatImage[]) {
  if (isRadar.value) return;
  const text = String(textArg !== undefined ? textArg : input.value).trim();
  // 图片转成纯对象再走 IPC：Vue 响应式 Proxy 无法被 Electron 结构化克隆（会报 An object could not be cloned）
  const rawImgs = imagesArg && imagesArg.length ? imagesArg : pendingImages.value;
  const imgs: ChatImage[] = rawImgs
    .map((i) => ({ data: String(i?.data || ''), mimeType: String(i?.mimeType || 'image/png') }))
    .filter((i) => i.data);
  if (!text && !imgs.length) return;
  // 计划阶段用户明确要求动手执行：切到普通对话（可改代码），不再覆盖工作项计划
  if (text && planPhase.value && props.workItemId && looksLikeExecIntent(text) && (String(workPlanText.value || '').trim() || latestAssistantPlain())) {
    if (!String(workPlanText.value || '').trim()) {
      try { await savePlanFromSession(); } catch { /* ignore */ }
    }
    setExecMode(true);
    try { await API.work.update(Number(props.workItemId), { status: 'active' }); } catch { /* ignore */ }
  }
  // 对话进行中也能继续补充（与 Claude Code 一致）：运行中发送不重置流式输出，主进程把消息作为 steer 注入当前回合
  const wasRunning = running.value;
  input.value = '';
  pendingImages.value = [];
  savedNoteHint.value = '';
  messages.value.push({ role: 'user', content: text, images: imgs, time: '', tools: [] });
  if (!wasRunning) {
    running.value = true;
    streamText.value = '';
    streamThinking.value = '';
    status.value = '准备中...';
  }
  error.value = '';
  scrollToBottom();
  try {
    const outTarget = outputMode.value === 'notes' ? String(outputTarget.value || '') : undefined;
    await API.chat.send(
      text,
      props.sessionId,
      props.projectDir,
      imgs.length ? imgs : undefined,
      'general',
      selectedModel.value || undefined,
      undefined,
      outTarget,
      planPhase.value ? 'plan' : 'chat',
    );
  } catch (e: any) {
    if (!wasRunning) running.value = false;
    error.value = e?.message || '发送失败';
    emit('changed');
  }
}

function onEnter(e: KeyboardEvent) {
  if (e.isComposing) return;
  e.preventDefault();
  send();
}

const stopping = ref(false);
/** 停止当前正在跑的回复（停止后可换模型重新提问） */
async function stopTurn() {
  if (stopping.value) return;
  stopping.value = true;
  try {
    await API.chat.abort(props.sessionId);
    // 兜底：若主进程未及时回 chat:done/error，恢复停止按钮可点
    window.setTimeout(() => { if (running.value) stopping.value = false; }, 3000);
  } catch (e: any) {
    error.value = e?.message || '停止失败';
    stopping.value = false;
  }
}

// ========== 结论沉淀到项目记忆（写进笔记库 qihang-work/项目记忆/<项目名>.md，下次对话自动带上） ==========
const memoryState = ref<Record<number, 'saving' | 'done' | 'error'>>({});
const memoryNote = ref<Record<number, string>>({});
/** 派发给其他智能体的答案（打开上下文摘要 / 启动弹窗） */
const dispatchMsg = ref<any>(null);
async function saveMemory(msg: any) {
  const id = Number(msg?.id);
  if (!id || !props.projectId || isRadar.value) return;
  memoryState.value = { ...memoryState.value, [id]: 'saving' };
  memoryNote.value = { ...memoryNote.value, [id]: '' };
  try {
    const res = await API.project.saveMemory({ workspaceId: props.projectId, sessionId: props.sessionId, messageId: id });
    if (res?.ok) {
      memoryState.value = { ...memoryState.value, [id]: 'done' };
      memoryNote.value = { ...memoryNote.value, [id]: res.already ? '这条结论已经在项目记忆里了' : '' };
      emit('changed');
    } else {
      memoryState.value = { ...memoryState.value, [id]: 'error' };
      memoryNote.value = { ...memoryNote.value, [id]: res?.error || '沉淀失败' };
    }
  } catch (e: any) {
    memoryState.value = { ...memoryState.value, [id]: 'error' };
    memoryNote.value = { ...memoryNote.value, [id]: e?.message || '沉淀失败' };
  }
}

const offEvents: Array<() => void> = [];
onMounted(async () => {
  if (isRadar.value) {
    await loadRadarMessages();
    return;
  }
  await loadModels();
  await loadMessages();
  if (props.workItemId) {
    try { execMode.value = localStorage.getItem(execModeKey()) === '1'; } catch { /* ignore */ }
    void loadWorkPlan();
  }
  for (const ch of ['chat:status', 'chat:delta', 'chat:thinking', 'chat:tool', 'chat:done', 'chat:error'] as const) {
    offEvents.push(API.on(ch, (data: any) => {
      if (String(data?.sessionId || '') !== props.sessionId) return;
      if (ch === 'chat:status') {
        running.value = true;
        error.value = '';
        status.value = data.text || '';
      } else if (ch === 'chat:delta') {
        if (!running.value) { running.value = true; streamText.value = ''; streamThinking.value = ''; }
        streamText.value += data.text || '';
        status.value = '';
        scrollToBottom();
      } else if (ch === 'chat:thinking') {
        if (!running.value) { running.value = true; streamText.value = ''; streamThinking.value = ''; }
        streamThinking.value += data.text || '';
        scrollToBottom();
      } else if (ch === 'chat:tool') {
        const label = String(data.name || '').startsWith('mcp__')
          ? '🔌 ' + String(data.name).replace(/^mcp__/, '').replace(/__/g, ' · ')
          : '🔧 ' + String(data.name || '');
        if (data.type === 'start') status.value = `${label} 正在执行`;
        else if (data.type === 'end') status.value = `${data.error ? '❌' : '✅'} ${label} ${data.error ? '失败' : '完成'}`;
        scrollToBottom();
      } else if (ch === 'chat:done') {
        running.value = false;
        stopping.value = false;
        streamText.value = '';
        streamThinking.value = '';
        status.value = '';
        void loadMessages();
        if (props.workItemId && !execMode.value) void savePlanFromSession();
        emit('changed');
      } else if (ch === 'chat:error') {
        running.value = false;
        stopping.value = false;
        error.value = String(data.text || '未知错误');
        emit('changed');
      }
    }));
  }
  // 回答另存为笔记成功：在对话顶部给出可点击的笔记路径
  offEvents.push(API.on('chat:note-saved', (data: any) => {
    if (String(data?.sessionId || '') !== props.sessionId) return;
    if (data?.relPath) savedNoteHint.value = String(data.relPath);
  }));
  // 首页 / 新建对话交接的首条消息（sessionStorage 的 new_chat_handoff，只消费属于本会话的那一条）
  const consumedHandoff = consumeNewChatHandoff();
  if (!consumedHandoff && (props.initialPrompt || (props.initialImages && props.initialImages.length))) {
    sendingInitial = true;
    send(props.initialPrompt || '', props.initialImages && props.initialImages.length ? props.initialImages : undefined);
  }
});
onUnmounted(() => { offEvents.forEach(fn => fn()); });

/** 首页「新对话」/ 旧新建对话页把首条消息经 sessionStorage 交给对话详情发送：本面板监听已就绪，流式回包不丢 */
const NEW_CHAT_HANDOFF_KEY = 'new_chat_handoff';
function consumeNewChatHandoff(): boolean {
  try {
    const raw = sessionStorage.getItem(NEW_CHAT_HANDOFF_KEY);
    if (!raw) return false;
    const obj = JSON.parse(raw);
    if (!obj || String(obj.sessionId || '') !== props.sessionId) return false;
    sessionStorage.removeItem(NEW_CHAT_HANDOFF_KEY);
    const text = String(obj.text || '').trim();
    const images: ChatImage[] = Array.isArray(obj.images) ? obj.images : [];
    if (!text && !images.length) return false;
    if (obj.outputMode === 'notes') { outputMode.value = 'notes'; outputTarget.value = String(obj.outputTarget || ''); }
    else if (obj.outputMode === 'chat') { outputMode.value = 'chat'; }
    sendingInitial = true;
    void send(text, images);
    return true;
  } catch { return false; }
}
</script>

<style scoped>
.pj-conv-hint {
  font-size: 12px; color: var(--text-secondary); background: var(--primary-soft, var(--hover));
  border-radius: 6px; padding: 6px 9px; line-height: 1.5;
}
.pj-conv-hint a { color: var(--primary); text-decoration: none; }
.pj-conv-hint a:hover { text-decoration: underline; }
.pj-out-mode { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
.pj-out-seg { display: inline-flex; border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
.pj-out-seg button {
  border: none; background: transparent; color: var(--text-muted); font-size: 11.5px; padding: 4px 8px;
  cursor: pointer; font-family: inherit;
}
.pj-out-seg button.on { background: var(--primary-soft); color: var(--primary); font-weight: 600; }
.pj-out-path {
  flex: 1; min-width: 160px; border: 1px solid var(--border); border-radius: 7px; padding: 4px 8px;
  font-size: 11.5px; background: var(--surface); color: var(--text-primary); font-family: var(--font-mono);
}
/* 消息复制：文字复制按钮在气泡右上角，鼠标移到气泡（文字）上才出现；图片复制按钮悬停在图片上才出现 */
.pj-msg-text { position: relative; max-width: 100%; }
.pj-msg-text .pj-msg-body { padding-right: 34px; }
.pj-msg-copy {
  position: absolute; top: 7px; right: 7px; z-index: 1;
  display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0; border-radius: 6px;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary);
  cursor: pointer;
  opacity: 0; transition: opacity .15s;
}
.pj-msg-text:hover .pj-msg-copy,
.pj-msg-copy:focus-visible,
.pj-msg-copy.done { opacity: 1; }
.pj-msg-copy:hover { color: var(--primary); border-color: var(--primary); }
.pj-msg-copy.done, .pj-msg-img-copy.done { color: var(--primary); border-color: var(--primary); }
.pj-msg-image { position: relative; display: inline-flex; }
.pj-msg-img-copy {
  position: absolute; top: 6px; right: 6px;
  display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, .35); background: rgba(15, 23, 42, .72); color: #fff;
  cursor: pointer;
  opacity: 0; transition: opacity .15s;
}
.pj-msg-image:hover .pj-msg-img-copy,
.pj-msg-img-copy:focus-visible,
.pj-msg-img-copy.done { opacity: 1; }
.pj-msg-img-copy:hover { background: rgba(15, 23, 42, .95); border-color: #fff; }
.pj-img-toast {
  position: fixed; left: 50%; bottom: 90px; transform: translateX(-50%); z-index: 4000;
  padding: 7px 14px; border-radius: 8px; font-size: 12px; color: #fff; background: rgba(15, 23, 42, .85);
}
</style>
