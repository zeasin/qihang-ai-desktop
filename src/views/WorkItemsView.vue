<!--
  WorkItemsView —— 工作项（/work、/work/:id）
  一件事的卷宗：目标、下一步，以及相关单据 / 资料 / 开发执行。工单、笔记和开发会话仍是各自的正本，
  这里只建立关系，并在开发结束时把结果带回来。
-->
<template>
  <div class="page wk-view" :class="{ 'wk-view-full': creating || !!currentId }">
    <header v-if="!creating && !currentId" class="wk-head">
      <div class="wk-head-main">
        <h1 class="wk-title"><span class="wk-title-ico"><AppIcon name="workflow" :size="18" /></span>工作项</h1>
        <p class="wk-sub">把同一件事的资料、工单和开发收在一起；对象还是原来的对象，工作项只承接上下文和下一步。</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" type="button" @click="router.push('/overview')">
          <AppIcon name="home" :size="13" />首页
        </button>
        <button class="btn btn-sm btn-primary" type="button" @click="startNew">
          <AppIcon name="plus" :size="13" />新建工作项
        </button>
        <button class="btn btn-sm btn-secondary" type="button" :disabled="loading" @click="reload">
          <AppIcon name="refresh-cw" :size="13" :class="{ spin: loading }" />刷新
        </button>
      </div>
    </header>

    <div v-if="error" class="wk-error"><AppIcon name="alert-triangle" :size="13" />{{ error }}</div>

    <!-- ========== 新建：整屏 Markdown 工作台（标题与选项收进顶部条，正文铺满剩余空间） ========== -->
    <section v-if="creating" class="wk-create-full">
      <div class="wk-cf-bar">
        <button class="wk-back wk-cf-back" type="button" :disabled="saving" @click="backToList"><AppIcon name="chevron-left" :size="13" />返回</button>
        <input v-model="newForm.title" class="wk-cf-title" type="text" maxlength="80" placeholder="这件事叫什么（必填）" @keyup.enter="createItem" />
        <select v-model="newForm.workspaceId" class="wk-cf-field" title="关联工作区（可选）">
          <option :value="null">暂不关联工作区</option>
          <option v-for="w in workspaces" :key="w.id" :value="w.id">{{ w.name }}</option>
        </select>
        <input v-model="newForm.nextAction" class="wk-cf-field" type="text" title="下一步（可选）" placeholder="下一步（可选），如：先确认影响范围" />
        <span v-if="draftSavedAt" class="wk-cf-draft" title="草稿自动保存在本机；创建成功后自动清除">
          草稿已自动保存 {{ draftSavedAt }}
          <button type="button" class="wk-cf-draft-clear" @click="discardNewDraft">清空</button>
        </span>
        <button class="btn btn-secondary btn-sm wk-cf-btn" type="button" :disabled="saving" @click="backToList">取消</button>
        <button class="btn btn-primary btn-sm wk-cf-btn" type="button" :disabled="saving || !newForm.title.trim()" @click="createItem">
          {{ saving ? '创建中…' : '创建工作项' }}
        </button>
      </div>
      <div class="wk-cf-editor">
        <MarkdownEditor
          :model-value="newForm.goal"
          :assets="goalAssets"
          :uploader="uploadWorkImage"
          :show-actions="false"
          placeholder="目标、范围、验收标准…（支持 Markdown，截图可直接 Ctrl+V 粘贴或拖入）"
          @update:model-value="newForm.goal = $event"
          @save="createItem"
        />
      </div>
    </section>

    <!-- ========== 列表 ========== -->
    <template v-else-if="!currentId">
      <div v-if="loading && !items.length" class="wk-empty">加载中…</div>
      <div v-else-if="!items.length" class="wk-empty">
        <div class="wk-empty-ico"><AppIcon name="workflow" :size="22" /></div>
        <b>还没有工作项</b>
        <p>从工单或需求「归入工作项」，或者在这里新建一件需要持续推进的事。</p>
        <button class="btn btn-primary btn-sm" type="button" @click="startNew"><AppIcon name="plus" :size="13" />新建工作项</button>
      </div>
      <div v-else class="wk-list">
        <button v-for="it in items" :key="it.id" class="wk-card" type="button" @click="open(it.id)">
          <div class="wk-card-top">
            <span class="wk-status" :class="'st-' + it.status">{{ statusLabel(it.status) }}</span>
            <span v-if="it.projectName" class="wk-project"><AppIcon name="folder" :size="11" />{{ it.projectName }}</span>
          </div>
          <b class="wk-card-title">{{ it.title }}</b>
          <p class="wk-card-goal">{{ it.goal || '还没有填写目标' }}</p>
          <div class="wk-card-next">
            <span>下一步</span>{{ it.nextAction || '还没定' }}
          </div>
        </button>
      </div>
    </template>

    <!-- ========== 详情：整屏 Markdown 工作台（字段收进顶部条，关联 / 智能体收进右侧抽屉） ========== -->
    <template v-else>
      <section v-if="current" class="wk-detail-full">
        <div class="wk-cf-bar wk-df-bar">
          <button class="wk-back wk-cf-back" type="button" @click="backToList"><AppIcon name="chevron-left" :size="13" />返回</button>
          <input v-model="draft.title" class="wk-cf-title" type="text" maxlength="80" placeholder="这件事叫什么" />
          <select v-model="draft.status" class="wk-cf-field wk-cf-status" title="状态">
            <option v-for="s in STATUS_OPTIONS" :key="s.value" :value="s.value">{{ s.label }}</option>
          </select>
          <select v-model="draft.workspaceId" class="wk-cf-field" title="工作区">
            <option :value="null">暂不关联</option>
            <option v-for="w in workspaces" :key="w.id" :value="w.id">{{ w.name }}</option>
          </select>
          <input v-model="draft.owner" class="wk-cf-field wk-cf-owner" type="text" title="负责人" placeholder="负责人（可选）" />
          <input v-model="draft.due" class="wk-cf-field wk-cf-due" type="text" title="时间要求" placeholder="时间要求，如 2026-12-31" />
          <input v-model="draft.nextAction" class="wk-cf-field wk-cf-next" type="text" title="下一步" placeholder="下一步：现在最需要推进什么" />
          <button class="btn btn-secondary btn-sm wk-cf-btn wk-cf-toggle" :class="{ on: sidePanel === 'links' }" type="button" title="这件事里的东西：关联的单据、资料、会话" @click="toggleSide('links')">
            <AppIcon name="link" :size="13" />关联 {{ current.links.length }}
          </button>
          <button class="btn btn-secondary btn-sm wk-cf-btn wk-cf-toggle" :class="{ on: sidePanel === 'runs' }" type="button" title="交给智能体：开发记录与派发" @click="toggleSide('runs')">
            <AppIcon name="terminal" :size="13" />智能体 {{ current.runs.length }}
          </button>
          <button class="btn btn-primary btn-sm wk-cf-btn" type="button" :disabled="saving || !draft.title.trim()" :title="'最近更新 ' + current.updatedAt + (current.noteRel ? ' · 卷宗 ' + current.noteRel : '')" @click="saveItem">
            {{ saving ? '保存中…' : '保存' }}
          </button>
        </div>

        <div class="wk-cf-editor">
          <MarkdownEditor
            :model-value="draft.goal"
            :assets="goalAssets"
            :uploader="uploadWorkImage"
            :show-actions="false"
            placeholder="目标、范围、验收标准…（支持 Markdown，截图可直接 Ctrl+V 粘贴或拖入）"
            @update:model-value="draft.goal = $event"
            @save="saveItem"
          />
        </div>

        <!-- 右侧抽屉：关联 / 智能体（不占正文空间） -->
        <aside v-if="sidePanel" class="wk-drawer">
          <div class="wk-drawer-head">
            <b>{{ sidePanel === 'links' ? '这件事里的东西' : '交给智能体' }}</b>
            <button class="wk-icon-btn" type="button" title="关闭" @click="sidePanel = ''"><AppIcon name="x" :size="14" /></button>
          </div>
          <div class="wk-drawer-body">
            <!-- 关联 -->
            <template v-if="sidePanel === 'links'">
              <div class="wk-add-link">
                <select v-model="linkType" class="wk-input" @change="linkRef = ''">
                  <option value="ticket">工单</option>
                  <option value="requirement">需求</option>
                  <option value="run">开发会话</option>
                  <option value="note">笔记</option>
                </select>
                <input v-if="linkType === 'note'" v-model="notePath" class="wk-input" type="text" placeholder="相对笔记库的路径，如 qihang-work/…md" />
                <select v-else v-model="linkRef" class="wk-input">
                  <option value="">选择一项…</option>
                  <option v-for="o in linkOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                </select>
                <button class="btn btn-secondary btn-sm" type="button" :disabled="linking || !canLink" @click="addLink">
                  {{ linking ? '关联中…' : '关联' }}
                </button>
              </div>
              <div v-if="!current.links.length" class="wk-hint">还没有关联。可以把这张工单、需求、笔记或已有开发会话挂进来。</div>
              <div v-else class="wk-link-list">
                <div v-for="l in current.links" :key="l.id" class="wk-link-row">
                  <span class="wk-kind">{{ kindLabel(l.entityType) }}</span>
                  <button class="wk-link-title" type="button" :title="l.entityRef" @click="openLink(l)">{{ l.title || l.entityRef }}</button>
                  <span class="wk-role">{{ roleLabel(l.role) }}</span>
                  <button class="wk-icon-btn" type="button" title="解除关联" @click="removeLink(l)"><AppIcon name="x" :size="12" /></button>
                </div>
              </div>
            </template>

            <!-- 开发 -->
            <template v-else>
              <button v-if="!dispatchOpen" class="wk-dispatch-open" type="button" @click="openDispatch">
                <span><b>把这件交出去做</b><i>带着目标、关联单据和上次结果，直接在工作区里开工</i></span>
                <AppIcon name="arrow-right" :size="14" />
              </button>

              <div v-else class="wk-dispatch">
                <div v-if="!workspaces.length" class="wk-warn">还没有登记代码工作区，请先到「Coding 工作区」登记。</div>
                <label class="wk-label">在哪个工作区做</label>
                <select v-model="dispatchWorkspaceId" class="wk-input" :disabled="dispatching">
                  <option :value="null">选择工作区…</option>
                  <option v-for="w in workspaces" :key="w.id" :value="w.id" :disabled="!(w.localDirs && w.localDirs.length)">{{ w.name }}{{ w.localDirs && w.localDirs.length ? '' : '（本机没有目录）' }}</option>
                </select>
                <label class="wk-label">任务标题</label>
                <input v-model="dispatchTitle" class="wk-input" type="text" maxlength="80" :disabled="dispatching" />
                <label class="wk-label">交给智能体的上下文 <span>可直接改；不会带上整段聊天记录</span></label>
                <textarea v-model="dispatchPrompt" class="wk-textarea wk-prompt" rows="10" :disabled="dispatching" spellcheck="false"></textarea>
                <div v-if="contextCounts" class="wk-context-meta">
                  已带入 {{ contextCounts.links }} 个关联、{{ contextCounts.notes }} 份资料、{{ contextCounts.runs }} 次开发结果
                </div>
                <div class="wk-dispatch-row">
                  <select v-model="dispatchAgent" class="wk-input" :disabled="dispatching">
                    <option value="claude">Claude Code</option>
                    <option value="dsh">DSH</option>
                  </select>
                  <select v-model="dispatchPermission" class="wk-input" :disabled="dispatching || dispatchAgent !== 'claude'">
                    <option v-for="m in CLAUDE_PERMISSION_MODES" :key="m.value" :value="m.value">{{ m.label }}</option>
                  </select>
                  <button class="btn btn-secondary btn-sm" type="button" :disabled="dispatching" @click="refreshContext">重新生成上下文</button>
                </div>
                <div v-if="dispatchError" class="wk-warn">{{ dispatchError }}</div>
                <div class="wk-form-foot">
                  <button class="btn btn-secondary btn-sm" type="button" :disabled="dispatching" @click="dispatchOpen = false">取消</button>
                  <button class="btn btn-primary btn-sm" type="button" :disabled="dispatching || !dispatchPrompt.trim() || !dispatchWorkspaceId" @click="startDispatch">
                    <AppIcon :name="dispatching ? 'loader' : 'terminal'" :size="13" :class="{ spin: dispatching }" />{{ dispatching ? '正在启动…' : '开始开发' }}
                  </button>
                </div>
              </div>

              <div v-if="!current.runs.length" class="wk-hint">还没有开发记录。开发结束后，摘要和下一步会自动回到这里。</div>
              <div v-else class="wk-run-list">
                <div v-for="run in current.runs" :key="run.id" class="wk-run">
                  <div class="wk-run-top">
                    <span class="wk-run-status" :class="'run-' + run.status">{{ runStatusLabel(run.status) }}</span>
                    <b>{{ run.title || '开发任务' }}</b>
                    <button class="wk-icon-btn" type="button" title="打开开发对话" @click="openRun(run)"><AppIcon name="external-link" :size="12" /></button>
                  </div>
                  <p v-if="run.error" class="wk-run-result err">{{ run.error }}</p>
                  <p v-else-if="run.resultSummary" class="wk-run-result">{{ run.resultSummary }}</p>
                  <div class="wk-run-meta">{{ run.createdAt }}<template v-if="run.endedAt"> · 结束 {{ run.endedAt }}</template></div>
                </div>
              </div>
            </template>
          </div>
        </aside>
      </section>
      <div v-else-if="loading" class="wk-empty">加载中…</div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import MarkdownEditor from '@/components/MarkdownEditor.vue';
import { CLAUDE_PERMISSION_MODES, loadDevPermissionMode } from '@/composables/dev-permission';
import type { ClaudePermissionMode } from '@/composables/dev-permission';

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();

const STATUS_OPTIONS = [
  { value: 'active', label: '推进中' },
  { value: 'waiting', label: '等待' },
  { value: 'review', label: '待验收' },
  { value: 'paused', label: '搁置' },
  { value: 'done', label: '已完成' },
];

const items = ref<any[]>([]);
const current = ref<any>(null);
const workspaces = ref<any[]>([]);
const loading = ref(false);
const saving = ref(false);
const linking = ref(false);
const error = ref('');

const creating = ref(false);
const sidePanel = ref<'' | 'links' | 'runs'>('');
function toggleSide(p: 'links' | 'runs') { sidePanel.value = sidePanel.value === p ? '' : p; }
const newForm = reactive({ title: '', goal: '', nextAction: '', workspaceId: null as number | null });
const draft = reactive({
  title: '', goal: '', status: 'active', nextAction: '', workspaceId: null as number | null,
  projectName: '', owner: '', due: '',
});

const currentId = computed(() => {
  const n = Number(route.params.id);
  return Number.isFinite(n) && n > 0 ? n : null;
});

/** 目标正文里引用的图片 → dataURL（预览用；新粘贴的图由编辑器自己缓存） */
const goalAssets = ref<Record<string, string>>({});
function uploadWorkImage(dataUrl: string) {
  return API.work.image.upload(dataUrl);
}
async function loadGoalAssets(text: string): Promise<void> {
  const md = String(text || '');
  if (!md.includes('_附件/') && !md.includes('assets/')) { goalAssets.value = {}; return; }
  try { goalAssets.value = await API.work.readAssets(md); } catch { goalAssets.value = {}; }
}

const tickets = ref<any[]>([]);
const requirements = ref<any[]>([]);
const sessions = ref<any[]>([]);
const linkType = ref<'ticket' | 'requirement' | 'run' | 'note'>('ticket');
const linkRef = ref('');
const notePath = ref('');

const linkOptions = computed(() => {
  if (linkType.value === 'ticket') {
    return tickets.value.map((t) => ({ value: String(t.id), label: `${t.标题 || '未命名工单'} · ${t.状态 || '未知'}` }));
  }
  if (linkType.value === 'requirement') {
    return requirements.value.map((r) => ({ value: String(r.id), label: `${r.title || '未命名需求'} · ${r.status || '新建'}` }));
  }
  if (linkType.value === 'run') {
    return sessions.value.map((s) => ({ value: String(s.id), label: `${s.title || s.id} · ${s.agent || ''} · ${s.status || ''}` }));
  }
  return [];
});

const canLink = computed(() => linkType.value === 'note' ? !!notePath.value.trim() : !!linkRef.value);

const dispatchOpen = ref(false);
const dispatching = ref(false);
const dispatchWorkspaceId = ref<number | null>(null);
const dispatchTitle = ref('');
const dispatchPrompt = ref('');
const dispatchAgent = ref<'claude' | 'dsh'>('claude');
const dispatchPermission = ref<ClaudePermissionMode>(loadDevPermissionMode());
const dispatchError = ref('');
const contextCounts = ref<{ links: number; notes: number; runs: number } | null>(null);

function statusLabel(s: string): string {
  return STATUS_OPTIONS.find((x) => x.value === s)?.label || '推进中';
}
function kindLabel(t: string): string {
  return ({ ticket: '工单', requirement: '需求', note: '笔记', file: '文件', memory: '资料', run: '开发', chat: '对话', session: '对话' } as Record<string, string>)[t] || '关联';
}
function roleLabel(r: string): string {
  return ({ source: '来源', discussion: '讨论', decision: '决策', ticket: '单据', execution: '执行', output: '产出', followup: '后续', related: '相关' } as Record<string, string>)[r] || '相关';
}
function runStatusLabel(s: string): string {
  if (s === 'done' || s === 'idle') return '已完成';
  if (s === 'failed' || s === 'aborted') return '失败';
  if (s === 'running' || s === 'starting') return '执行中';
  return s || '未知';
}

async function loadList() {
  loading.value = true;
  error.value = '';
  try {
    items.value = await API.work.list();
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    loading.value = false;
  }
}

async function loadCurrent(id: number) {
  loading.value = true;
  error.value = '';
  try {
    const item = await API.work.get(id);
    if (!item) {
      error.value = '工作项不存在';
      current.value = null;
      return;
    }
    current.value = item;
    applyDraft(item);
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    loading.value = false;
  }
}

function applyDraft(item: any) {
  draft.title = item.title || '';
  draft.goal = item.goal || '';
  draft.status = item.status || 'active';
  draft.nextAction = item.nextAction || '';
  draft.workspaceId = item.workspaceId ?? null;
  draft.projectName = item.projectName || '';
  draft.owner = item.owner || '';
  draft.due = item.due || '';
  void loadGoalAssets(draft.goal);
}

async function loadWorkspaces() {
  try {
    const res = await API.project.workspaces();
    workspaces.value = Array.isArray(res) ? res : (res?.workspaces || []);
  } catch { workspaces.value = []; }
}
async function loadLinkOptions() {
  try { tickets.value = await API.ticket.data.list(); } catch { tickets.value = []; }
  try { requirements.value = await API.requirement.list({ includeClosed: true }) as any[]; } catch { requirements.value = []; }
  try {
    const res = await API.approver.sessions();
    sessions.value = Array.isArray(res?.sessions) ? res.sessions : [];
  } catch { sessions.value = []; }
}

function open(id: number) {
  router.push(`/work/${id}`);
}

// ========== 新建工作项草稿自动缓存（仅新建；编辑不缓存） ==========
// 防止意外关闭窗口或跳转页面丢失正在写的内容；创建成功后清除，显式「取消 / 返回」保留草稿。
const NEW_DRAFT_KEY = 'work_item_new_draft_v1';
const draftSavedAt = ref('');
let draftTimer: ReturnType<typeof setTimeout> | null = null;
function fmtDraftTime(ts: number): string {
  const d = new Date(Number(ts) || Date.now());
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}
function newDraftEmpty(): boolean {
  // 只选了工作区不算有内容，避免出现「空草稿」
  return !newForm.title.trim() && !newForm.goal.trim() && !newForm.nextAction.trim();
}
function saveNewDraft(): void {
  if (!creating.value) return;
  try {
    if (newDraftEmpty()) { localStorage.removeItem(NEW_DRAFT_KEY); draftSavedAt.value = ''; return; }
    localStorage.setItem(NEW_DRAFT_KEY, JSON.stringify({
      form: { title: newForm.title, goal: newForm.goal, nextAction: newForm.nextAction, workspaceId: newForm.workspaceId },
      savedAt: Date.now(),
    }));
    draftSavedAt.value = fmtDraftTime(Date.now());
  } catch { /* localStorage 满等场景静默跳过，不打断编辑 */ }
}
function flushNewDraft(): void {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
  saveNewDraft();
}
function loadNewDraft(): { form: any; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(NEW_DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    return d && d.form ? d : null;
  } catch { return null; }
}
function clearNewDraft(): void {
  if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
  try { localStorage.removeItem(NEW_DRAFT_KEY); } catch {}
  draftSavedAt.value = '';
}
/** 清空当前新建草稿：回到空白表单 */
function discardNewDraft(): void {
  clearNewDraft();
  newForm.title = '';
  newForm.goal = '';
  newForm.nextAction = '';
  newForm.workspaceId = null;
  goalAssets.value = {};
}
watch(newForm, () => {
  if (!creating.value) return;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => { draftTimer = null; saveNewDraft(); }, 400);   // 停止输入 400ms 后落盘
}, { deep: true });

function startNew() {
  creating.value = true;
  newForm.title = '';
  newForm.goal = '';
  newForm.nextAction = '';
  newForm.workspaceId = null;
  goalAssets.value = {};
  draftSavedAt.value = '';
  // 有未提交的草稿就恢复（含正文里引用的图片预览）
  const d = loadNewDraft();
  if (d && d.form) {
    newForm.title = String(d.form.title || '');
    newForm.goal = String(d.form.goal || '');
    newForm.nextAction = String(d.form.nextAction || '');
    newForm.workspaceId = d.form.workspaceId ?? null;
    if (!newDraftEmpty()) {
      draftSavedAt.value = fmtDraftTime(d.savedAt);
      void loadGoalAssets(newForm.goal);
    }
  }
}
function backToList() {
  if (creating.value) { flushNewDraft(); creating.value = false; return; }
  router.push('/work');
}

async function createItem() {
  if (saving.value || !newForm.title.trim()) return;
  saving.value = true;
  error.value = '';
  try {
    const item = await API.work.create({
      title: newForm.title,
      goal: newForm.goal,
      nextAction: newForm.nextAction,
      workspaceId: newForm.workspaceId,
    });
    clearNewDraft();
    creating.value = false;
    router.push(`/work/${item.id}`);
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    saving.value = false;
  }
}

async function saveItem() {
  if (!current.value || saving.value) return;
  saving.value = true;
  error.value = '';
  try {
    const updated = await API.work.update(current.value.id, { ...draft });
    if (updated) {
      current.value = updated;
      applyDraft(updated);
    }
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    saving.value = false;
  }
}

async function addLink() {
  if (!current.value || !canLink.value || linking.value) return;
  linking.value = true;
  error.value = '';
  try {
    const type = linkType.value;
    const ref = type === 'note' ? notePath.value.trim() : linkRef.value;
    const role = type === 'ticket' ? 'ticket' : type === 'run' ? 'execution' : 'source';
    const selected = linkOptions.value.find((o) => o.value === ref);
    const updated = await API.work.link({
      workItemId: current.value.id,
      entityType: type,
      entityRef: ref,
      role,
      title: selected ? selected.label.split(' · ')[0] : undefined,
    });
    current.value = updated;
    linkRef.value = '';
    notePath.value = '';
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    linking.value = false;
  }
}

async function removeLink(link: any) {
  if (!current.value) return;
  try {
    current.value = await API.work.unlink(current.value.id, link.id);
  } catch (e: any) {
    error.value = e?.message || String(e);
  }
}

function openLink(link: any) {
  if (link.entityType === 'note' || link.entityType === 'file' || link.entityType === 'memory') {
    router.push({ path: '/notes', query: { file: link.entityRef } });
    return;
  }
  if (link.entityType === 'run') {
    router.push({ path: '/project', query: { run: link.entityRef } });
    return;
  }
  router.push('/items');
}

async function openDispatch() {
  if (!current.value) return;
  dispatchOpen.value = true;
  dispatchError.value = '';
  dispatchTitle.value = current.value.title;
  if (dispatchWorkspaceId.value == null) {
    const first = workspaces.value.find((w) => w.localDirs && w.localDirs.length);
    dispatchWorkspaceId.value = current.value.workspaceId || first?.id || null;
  }
  await refreshContext();
}

async function refreshContext() {
  if (!current.value) return;
  dispatchError.value = '';
  try {
    const res = await API.work.context(current.value.id);
    if (!res.ok) {
      dispatchError.value = res.error || '生成上下文失败';
      return;
    }
    dispatchPrompt.value = res.text;
    contextCounts.value = res.counts;
  } catch (e: any) {
    dispatchError.value = e?.message || String(e);
  }
}

async function startDispatch() {
  if (!current.value || dispatching.value || !dispatchWorkspaceId.value || !dispatchPrompt.value.trim()) return;
  dispatching.value = true;
  dispatchError.value = '';
  try {
    const res = await API.work.dispatchStart({
      workItemId: current.value.id,
      workspaceId: dispatchWorkspaceId.value,
      agent: dispatchAgent.value,
      title: dispatchTitle.value || current.value.title,
      prompt: dispatchPrompt.value,
      permissionMode: dispatchAgent.value === 'claude' ? dispatchPermission.value : undefined,
    });
    if (!res?.ok) {
      dispatchError.value = res?.error || '启动开发失败';
      return;
    }
    dispatchOpen.value = false;
    current.value = await API.work.get(current.value.id);
  } catch (e: any) {
    dispatchError.value = e?.message || String(e);
  } finally {
    dispatching.value = false;
  }
}

function openRun(run: any) {
  router.push({ path: '/project', query: { run: run.runId } });
}

let eventTimer: ReturnType<typeof setTimeout> | null = null;
let offEvent: (() => void) | null = null;
function scheduleRefresh() {
  if (eventTimer) return;
  eventTimer = setTimeout(() => {
    eventTimer = null;
    if (current.value) void loadCurrent(current.value.id);
  }, 500);
}
function onApproverEvent(e: any) {
  if (!current.value) return;
  const sid = e?.report?.sessionId || e?.session?.id || '';
  if (!sid || !current.value.runs?.some((r: any) => r.runId === sid)) return;
  scheduleRefresh();
}

async function reload() {
  if (currentId.value) await loadCurrent(currentId.value);
  else await loadList();
}

watch(currentId, async (id) => {
  if (creating.value) flushNewDraft();
  creating.value = false;
  sidePanel.value = '';
  if (id) await loadCurrent(id);
  else {
    current.value = null;
    await loadList();
  }
});

onMounted(async () => {
  await Promise.all([loadWorkspaces(), loadLinkOptions()]);
  if (String(route.query.new || '') === '1') {
    startNew();
    const wid = Number(route.query.workspaceId);
    if (Number.isFinite(wid) && wid > 0) newForm.workspaceId = wid;
    void router.replace({ path: '/work' });
  }
  if (currentId.value) await loadCurrent(currentId.value);
  else await loadList();
  offEvent = API.on('approver:event', onApproverEvent);
});

onUnmounted(() => {
  if (creating.value) flushNewDraft();
  if (draftTimer) clearTimeout(draftTimer);
  if (offEvent) offEvent();
  if (eventTimer) clearTimeout(eventTimer);
});
</script>

<style scoped>
.wk-view { max-width: 1120px; margin: 0 auto; padding: 24px 24px 56px; }
/* 新建 / 编辑工作项：整屏铺开，去掉页边距与最大宽度，Markdown 编辑器占满剩余空间 */
.wk-view.wk-view-full { max-width: none; margin: 0; padding: 0; overflow: hidden; display: flex; flex-direction: column; }
.wk-create-full, .wk-detail-full { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
.wk-cf-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex-shrink: 0; padding: 10px 14px; border-bottom: 1px solid var(--border); background: var(--bg-card, var(--surface)); }
.wk-cf-back { flex-shrink: 0; }
.wk-cf-title { flex: 1 1 260px; min-width: 180px; height: 34px; padding: 0 10px; border: 1px solid var(--border); border-radius: 8px; outline: 0; background: var(--bg-input, var(--bg)); color: var(--text-primary); font: inherit; font-size: 15px; font-weight: 600; }
.wk-cf-field { flex: 0 1 150px; min-width: 100px; height: 34px; padding: 0 9px; border: 1px solid var(--border); border-radius: 8px; outline: 0; background: var(--bg-input, var(--bg)); color: var(--text-primary); font: inherit; font-size: 12.5px; }
.wk-cf-status { flex: 0 0 100px; min-width: 92px; }
.wk-cf-owner { flex: 0 0 112px; }
.wk-cf-due { flex: 0 0 140px; }
.wk-cf-next { flex: 1 1 180px; }
.wk-cf-title:focus, .wk-cf-field:focus { border-color: var(--primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 12%, transparent); }
.wk-cf-btn { flex-shrink: 0; }
.wk-cf-draft { flex-shrink: 0; color: var(--text-muted); font-size: 11px; white-space: nowrap; }
.wk-cf-draft-clear { margin-left: 3px; padding: 0; border: 0; background: none; color: var(--text-secondary); font-size: 11px; text-decoration: underline; cursor: pointer; }
.wk-cf-draft-clear:hover { color: var(--danger, #dc2626); }
.wk-cf-toggle.on { border-color: var(--primary); color: var(--primary); background: color-mix(in srgb, var(--primary) 8%, transparent); }
.wk-cf-editor { flex: 1; min-height: 0; display: flex; }
.wk-view-full > .wk-error { margin: 8px 14px 0; flex-shrink: 0; }
.wk-drawer { position: absolute; top: 0; right: 0; bottom: 0; z-index: 6; width: 420px; max-width: 92vw; display: flex; flex-direction: column; background: var(--bg-card, var(--surface)); border-left: 1px solid var(--border); box-shadow: -12px 0 32px rgba(0, 0, 0, .12); }
.wk-drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
.wk-drawer-head b { font-size: 13.5px; }
.wk-drawer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 14px 18px; display: flex; flex-direction: column; gap: 8px; }
.wk-drawer-body .wk-hint { padding: 4px 0; }
.wk-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; margin-bottom: 22px; }
.wk-head-main { min-width: 0; }
.wk-title { display: flex; align-items: center; gap: 10px; margin: 0; font-size: 24px; letter-spacing: -0.02em; }
.wk-title-ico { display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 10px; color: var(--primary); background: var(--primary-soft, rgba(37, 99, 235, 0.1)); }
.wk-sub { margin: 8px 0 0; color: var(--text-secondary); font-size: 12.5px; line-height: 1.65; }
.wk-head .page-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
.wk-error, .wk-warn { display: flex; align-items: flex-start; gap: 6px; padding: 9px 11px; margin: 10px 0; border-radius: 8px; font-size: 12px; line-height: 1.5; color: var(--danger, #b91c1c); background: color-mix(in srgb, var(--danger, #ef4444) 8%, transparent); }
.wk-warn { color: var(--warning, #b45309); background: color-mix(in srgb, var(--warning, #f59e0b) 10%, transparent); }
.wk-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 64px 20px; border: 1px dashed var(--border); border-radius: 14px; color: var(--text-secondary); text-align: center; font-size: 13px; }
.wk-empty b { color: var(--text-primary); font-size: 15px; }
.wk-empty p { margin: 0 0 8px; max-width: 380px; line-height: 1.65; }
.wk-empty-ico { display: grid; place-items: center; width: 46px; height: 46px; border-radius: 14px; color: var(--primary); background: var(--primary-soft, rgba(37, 99, 235, 0.1)); }

.wk-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.wk-card { display: flex; flex-direction: column; gap: 9px; padding: 16px; border: 1px solid var(--border); border-radius: 13px; background: var(--bg-card, var(--surface)); color: var(--text-primary); text-align: left; cursor: pointer; transition: border-color .15s, transform .15s, box-shadow .15s; }
.wk-card:hover { border-color: color-mix(in srgb, var(--primary) 45%, var(--border)); transform: translateY(-1px); box-shadow: 0 8px 24px rgba(0, 0, 0, .06); }
.wk-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.wk-project { display: inline-flex; align-items: center; gap: 4px; color: var(--text-muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wk-card-title { font-size: 14px; line-height: 1.45; }
.wk-card-goal { margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.55; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.wk-card-next { margin-top: auto; padding-top: 9px; border-top: 1px solid var(--border); color: var(--text-secondary); font-size: 11.5px; line-height: 1.5; }
.wk-card-next span { margin-right: 7px; color: var(--text-muted); }

.wk-crumb { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.wk-back { display: inline-flex; align-items: center; gap: 3px; padding: 4px 6px 4px 2px; border: 0; background: none; color: var(--text-secondary); font-size: 12px; cursor: pointer; }
.wk-back:hover { color: var(--primary); }

.wk-panel { padding: 18px; border: 1px solid var(--border); border-radius: 14px; background: var(--bg-card, var(--surface)); margin-bottom: 14px; }
.wk-hero { display: flex; flex-direction: column; gap: 10px; }
.wk-title-input { width: 100%; padding: 2px 0 8px; border: 0; border-bottom: 1px solid var(--border); outline: 0; background: transparent; color: var(--text-primary); font-size: 21px; font-weight: 650; letter-spacing: -0.02em; }
.wk-title-input:focus { border-color: var(--primary); }
.wk-fields { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.wk-fields label { display: flex; flex-direction: column; gap: 4px; color: var(--text-muted); font-size: 11px; }
.wk-label { display: block; margin: 4px 0 0; color: var(--text-secondary); font-size: 11.5px; font-weight: 600; }
.wk-label em { margin-left: 4px; color: var(--danger, #dc2626); font-style: normal; font-weight: 400; }
.wk-label span { margin-left: 5px; color: var(--text-muted); font-weight: 400; }
.wk-input, .wk-textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--border); border-radius: 8px; outline: 0; background: var(--bg-input, var(--bg)); color: var(--text-primary); font: inherit; font-size: 12.5px; }
.wk-input { height: 34px; padding: 0 9px; }
.wk-textarea { padding: 9px 10px; line-height: 1.6; resize: vertical; }
.wk-input:focus, .wk-textarea:focus { border-color: var(--primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 12%, transparent); }
.wk-form-foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.wk-updated { margin-right: auto; color: var(--text-muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wk-md-editor { display: flex; height: 360px; margin-top: 6px; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--surface); }
.wk-md-editor:focus-within { border-color: var(--primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 12%, transparent); }

.wk-grid { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(360px, 0.95fr); gap: 14px; align-items: start; }
.wk-sec-head { display: flex; align-items: center; gap: 7px; margin-bottom: 12px; }
.wk-sec-head h2 { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 13.5px; }
.wk-sec-head em { padding: 1px 7px; border-radius: 20px; background: var(--bg-soft, rgba(127, 127, 127, .1)); color: var(--text-muted); font-size: 11px; font-style: normal; }
.wk-add-link { display: grid; grid-template-columns: 96px minmax(0, 1fr) auto; gap: 6px; margin-bottom: 12px; }
.wk-hint { padding: 9px 0; color: var(--text-muted); font-size: 11.5px; line-height: 1.65; }
.wk-link-list { display: flex; flex-direction: column; gap: 5px; }
.wk-link-row { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 7px 8px; border-radius: 8px; background: var(--bg-soft, rgba(127, 127, 127, .06)); }
.wk-kind { flex-shrink: 0; color: var(--text-muted); font-size: 10.5px; }
.wk-link-title { min-width: 0; flex: 1; padding: 0; border: 0; background: none; color: var(--text-primary); font-size: 12px; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wk-link-title:hover { color: var(--primary); text-decoration: underline; }
.wk-role { flex-shrink: 0; color: var(--text-muted); font-size: 10.5px; }
.wk-icon-btn { display: inline-grid; flex-shrink: 0; place-items: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--text-muted); cursor: pointer; }
.wk-icon-btn:hover { background: var(--bg-soft, rgba(127, 127, 127, .12)); color: var(--text-primary); }

.wk-dispatch-open { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; padding: 12px 13px; border: 1px dashed color-mix(in srgb, var(--primary) 45%, var(--border)); border-radius: 10px; background: color-mix(in srgb, var(--primary) 4%, transparent); color: var(--text-primary); text-align: left; cursor: pointer; }
.wk-dispatch-open:hover { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 8%, transparent); }
.wk-dispatch-open span { display: flex; flex-direction: column; gap: 2px; }
.wk-dispatch-open b { font-size: 12.5px; }
.wk-dispatch-open i { color: var(--text-secondary); font-size: 11px; font-style: normal; line-height: 1.5; }
.wk-dispatch { display: flex; flex-direction: column; gap: 7px; margin-bottom: 12px; }
.wk-dispatch-row { display: grid; grid-template-columns: 1fr 1fr auto; gap: 6px; }
.wk-prompt { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11.5px; }
.wk-context-meta { color: var(--text-muted); font-size: 11px; line-height: 1.5; }
.wk-run-list { display: flex; flex-direction: column; gap: 7px; }
.wk-run { padding: 10px 11px; border: 1px solid var(--border); border-radius: 9px; }
.wk-run-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
.wk-run-top b { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.wk-run-status { flex-shrink: 0; padding: 1px 6px; border-radius: 5px; background: var(--bg-soft, rgba(127, 127, 127, .1)); color: var(--text-secondary); font-size: 10.5px; }
.wk-run-status.run-done, .wk-run-status.run-idle { color: var(--success, #15803d); background: color-mix(in srgb, var(--success, #22c55e) 10%, transparent); }
.wk-run-status.run-failed, .wk-run-status.run-aborted { color: var(--danger, #b91c1c); background: color-mix(in srgb, var(--danger, #ef4444) 9%, transparent); }
.wk-run-status.run-running, .wk-run-status.run-starting { color: var(--primary); background: color-mix(in srgb, var(--primary) 10%, transparent); }
.wk-run-result { margin: 7px 0 0; color: var(--text-secondary); font-size: 11.5px; line-height: 1.55; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.wk-run-result.err { color: var(--danger, #b91c1c); }
.wk-run-meta { margin-top: 6px; color: var(--text-muted); font-size: 10.5px; }

.wk-status { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 20px; background: var(--bg-soft, rgba(127, 127, 127, .1)); color: var(--text-secondary); font-size: 10.5px; white-space: nowrap; }
.wk-status.st-active { color: var(--primary); background: color-mix(in srgb, var(--primary) 10%, transparent); }
.wk-status.st-review { color: var(--warning, #b45309); background: color-mix(in srgb, var(--warning, #f59e0b) 12%, transparent); }
.wk-status.st-done { color: var(--success, #15803d); background: color-mix(in srgb, var(--success, #22c55e) 10%, transparent); }
.wk-status.st-waiting { color: var(--text-secondary); }
.wk-status.st-paused { color: var(--text-muted); }

@media (max-width: 900px) {
  .wk-grid { grid-template-columns: 1fr; }
  .wk-fields { grid-template-columns: 1fr 1fr; }
}
@media (max-width: 640px) {
  .wk-view { padding: 16px 14px 40px; }
  .wk-head { flex-direction: column; }
  .wk-head .page-actions { justify-content: flex-start; }
  .wk-fields, .wk-two { grid-template-columns: 1fr; }
  .wk-add-link, .wk-dispatch-row { grid-template-columns: 1fr; }
}
</style>
