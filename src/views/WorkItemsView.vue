<!--
  WorkItemsView —— 工作项（/work、/work/:id）
  一件事的卷宗：目标、下一步，以及相关资料 / 开发执行。笔记和开发会话仍是各自的正本，
  这里只建立关系，并在开发结束时把结果带回来。
-->
<template>
  <div class="page wk-view" :class="{ 'wk-view-full': !!currentId }">
    <header v-if="!currentId" class="wk-head">
      <div class="wk-head-main">
        <h1 class="wk-title"><span class="wk-title-ico"><AppIcon name="workflow" :size="18" /></span>工作项</h1>
        <p class="wk-sub">把同一件事的资料、笔记和开发收在一起；对象还是原来的对象，工作项只承接上下文和下一步。</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-sm btn-secondary" type="button" @click="router.push('/overview')">
          <AppIcon name="home" :size="13" />首页
        </button>
        <button class="btn btn-sm btn-primary" type="button" @click="composeNewWorkItem">
          <AppIcon name="plus" :size="13" />新建笔记并设为工作项
        </button>
        <button class="btn btn-sm btn-secondary" type="button" :disabled="loading" @click="reload">
          <AppIcon name="refresh-cw" :size="13" :class="{ spin: loading }" />刷新
        </button>
      </div>
    </header>

    <div v-if="error" class="wk-error"><AppIcon name="alert-triangle" :size="13" />{{ error }}</div>

    <!-- ========== 列表 ========== -->
    <template v-if="!currentId">
      <div v-if="loading && !items.length" class="wk-empty">加载中…</div>
      <div v-else-if="!items.length" class="wk-empty">
        <div class="wk-empty-ico"><AppIcon name="workflow" :size="22" /></div>
        <b>还没有工作项</b>
        <p>从笔记或开发会话「归入工作项」，或者在这里新建一件需要持续推进的事。</p>
        <button class="btn btn-primary btn-sm" type="button" @click="composeNewWorkItem"><AppIcon name="plus" :size="13" />新建笔记并设为工作项</button>
      </div>
      <div v-else class="wk-list">
        <button v-for="it in items" :key="it.id" class="wk-card" type="button" @click="open(it.id)">
          <div class="wk-card-top">
            <span class="wk-status" :class="'st-' + it.status">{{ statusLabel(it.status) }}</span>
            <span v-if="it.projectName" class="wk-project"><AppIcon name="folder" :size="11" />{{ it.projectName }}</span>
          </div>
          <b class="wk-card-title">{{ it.title }}</b>
          <p class="wk-card-goal">{{ it.goal || (it.sourceNoteRel ? '来源笔记：' + it.sourceNoteRel : '还没有填写目标') }}</p>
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
          <span class="wk-cf-next-wrap">
            <input v-model="draft.nextAction" class="wk-cf-field wk-cf-next" type="text" title="下一步" placeholder="下一步：现在最需要推进什么" />
            <button
              v-if="draft.nextAction.trim() && draft.status !== 'done'"
              class="wk-cf-mini"
              type="button"
              :disabled="todoBusy"
              :title="todoSaved ? '已写入笔记库待办清单（qihang-work/待办.md）' : '把「下一步」写进笔记库待办清单（qihang-work/待办.md），首页待办数和待办清单里就能看到'"
              @click="nextActionToTodo"
            >{{ todoSaved ? '已记入待办' : '记为待办' }}</button>
          </span>
          <button class="btn btn-secondary btn-sm wk-cf-btn wk-cf-toggle" :class="{ on: sidePanel === 'links' }" type="button" title="这件事里的东西：关联的单据、资料、会话" @click="toggleSide('links')">
            <AppIcon name="link" :size="13" />关联 {{ current.links.length }}
          </button>
          <button class="btn btn-secondary btn-sm wk-cf-btn wk-cf-toggle" :class="{ on: sidePanel === 'runs' }" type="button" title="交给智能体：开发记录与派发" @click="toggleSide('runs')">
            <AppIcon name="terminal" :size="13" />智能体 {{ current.runs.length }}
          </button>
          <button v-if="draft.status === 'review'" class="btn btn-primary btn-sm wk-cf-btn" type="button" :disabled="saving || !draft.title.trim()" title="验收通过：把工作项标记为已完成并保存（下一步「验收开发结果」会一并清掉）" @click="acceptItem">
            <AppIcon name="circle-check" :size="13" />验收通过
          </button>
          <button v-else-if="!String(current.plan || '').trim() && draft.status !== 'done'" class="btn btn-primary btn-sm wk-cf-btn" type="button" :disabled="saving || quickPlanning || !draft.title.trim()" title="一句话交给 MengTide：在工作区里只读调研代码并自动生成执行计划（不改代码），随后在对话里批准即可交给智能体执行" @click="quickResearch">
            <AppIcon :name="quickPlanning ? 'loader' : 'workflow'" :size="13" :class="{ spin: quickPlanning }" />{{ quickPlanning ? '正在打开调研…' : 'AI 调研出计划' }}
          </button>
          <button v-else-if="String(current.plan || '').trim() && draft.status !== 'done' && (planChatLink || planRunLink)" class="btn btn-secondary btn-sm wk-cf-btn" type="button" title="打开计划对话：继续修改计划，或在对话里批准并交给智能体执行" @click="openCurrentPlanChat">
            <AppIcon name="workflow" :size="13" />计划对话
          </button>
          <button class="btn btn-primary btn-sm wk-cf-btn" type="button" :disabled="saving || !draft.title.trim()" :title="'保存标题 / 状态 / 下一步 / 工作区等索引信息（正文在来源笔记里编辑）；最近更新 ' + current.updatedAt + (current.noteRel ? ' · 卷宗 ' + current.noteRel : '')" @click="saveItem">
            {{ saving ? '保存中…' : '保存' }}
          </button>
          <button class="btn btn-secondary btn-sm wk-cf-btn wk-cf-del" type="button" :disabled="saving || deleting" title="删除这个工作项（只把工作项卷宗文件移入回收站；关联的笔记和开发会话不会被删除）" @click="deleteItem">
            {{ deleting ? '删除中…' : '删除' }}
          </button>
        </div>

        <div class="wk-cf-editor">
          <!-- 工作项不编辑正文：正文永远在原笔记里，这里只读展示来源笔记或旧版残留正文 -->
          <div class="wk-src-note">
            <template v-if="current.sourceNoteRel">
              <div class="wk-src-head">
                <span class="wk-src-tag">来源笔记 · 只读</span>
                <span class="wk-src-path" :title="current.sourceNoteRel">{{ current.sourceNoteRel }}</span>
                <span class="wk-src-hint">工作项不提供正文编辑；要改内容请点「编辑原笔记」，这里实时同步</span>
                <span class="wk-migrate-wrap">
                  <button class="btn btn-secondary btn-sm" type="button" :disabled="relocating" title="把来源笔记移到笔记库里的另一个目录（图片一并复制到新目录 _附件），工作项索引跟着更新" @click="openRelocatePicker">
                    {{ relocating ? '移动中…' : '更改位置' }}
                  </button>
                  <div v-if="relocatePickerOpen" class="wk-folder-panel" @mousedown.stop>
                    <NoteFolderPicker :dir="noteDir" :model="sourceFolder" title="选择新的保存位置" @select="doRelocate" @close="relocatePickerOpen = false" />
                  </div>
                </span>
                <button class="btn btn-secondary btn-sm" type="button" title="在笔记页打开并编辑这篇原笔记；工作项只读展示，不复制正文" @click="openSourceNote">编辑原笔记</button>
              </div>
              <div v-if="sourceNoteLoading" class="wk-src-state">读取来源笔记…</div>
              <div v-else-if="sourceNoteError" class="wk-src-state err">{{ sourceNoteError }}</div>
              <div v-else class="markdown-body wk-src-body" v-html="sourceNoteHtml"></div>
            </template>
            <template v-else>
              <div class="wk-src-head">
                <span class="wk-src-tag">旧版正文 · 只读</span>
                <span class="wk-src-hint">工作项不再编辑正文：正文统一放在笔记里，工作项只做索引；旧正文可转成笔记（自选保存目录，图片一并搬过去）后再编辑</span>
                <span v-if="String(current.goal || '').trim()" class="wk-migrate-wrap">
                  <button class="btn btn-secondary btn-sm" type="button" :disabled="migrating" title="把这部分旧正文存成笔记库里的一篇笔记（先选择保存目录），图片一并搬到笔记的 _附件，并让工作项指向它；之后在笔记里编辑" @click="openMigratePicker">
                    {{ migrating ? '转换中…' : '转为笔记…' }}
                  </button>
                  <div v-if="migratePickerOpen" class="wk-folder-panel" @mousedown.stop>
                    <NoteFolderPicker :dir="noteDir" :model="''" title="选择笔记保存位置" @select="doMigrate" @close="migratePickerOpen = false" />
                  </div>
                </span>
              </div>
              <div v-if="String(current.goal || '').trim()" class="markdown-body wk-src-body" v-html="legacyGoalHtml"></div>
              <div v-else class="wk-src-state">这个工作项还没有来源笔记。请到笔记页把内容写成笔记再「设为工作项」，或在右侧「关联」里挂上相关笔记。</div>
            </template>
          </div>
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
                <select v-model="linkType" class="wk-input" @change="onLinkTypeChange">
                  <option value="run">开发会话</option>
                  <option value="note">笔记</option>
                </select>
                <div v-if="linkType === 'note'" class="wk-note-pick">
                  <input v-model="noteQuery" class="wk-input" type="text" placeholder="搜索笔记标题 / 路径…" spellcheck="false" />
                  <select v-model="notePath" class="wk-input" :disabled="notesLoading">
                    <option value="">{{ notesLoading ? '正在读取笔记库…' : (noteOptions.length ? '选择一篇笔记…' : '笔记库还没有 Markdown 笔记') }}</option>
                    <option v-for="n in filteredNoteOptions" :key="n.rel" :value="n.rel">{{ n.rel }}</option>
                  </select>
                </div>
                <select v-else v-model="linkRef" class="wk-input">
                  <option value="">选择一项…</option>
                  <option v-for="o in linkOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
                </select>
                <button class="btn btn-secondary btn-sm" type="button" :disabled="linking || !canLink" @click="addLink">
                  {{ linking ? '关联中…' : '关联' }}
                </button>
              </div>
              <div v-if="!current.links.length" class="wk-hint">还没有关联。可以把笔记或已有开发会话挂进来。</div>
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
                <span><b>交给智能体出计划</b><i>只读代码出计划、不改代码；计划在新建的 AI 对话里生成和确认</i></span>
                <AppIcon name="arrow-right" :size="14" />
              </button>

              <!-- 已生成的计划：只读展示；批准并交给智能体执行在计划对话里完成（打开计划对话） -->
              <div v-if="current.plan && !dispatchOpen" class="wk-plan-card">
                <div class="wk-plan-card-head">
                  <b><AppIcon name="workflow" :size="13" /> 当前计划</b>
                  <span class="wk-plan-state" :class="{ pending: current.status === 'planning' }">{{ current.status === 'planning' ? '待确认' : '已生成' }}</span>
                  <button v-if="planChatLink" class="btn btn-primary btn-sm" type="button" title="打开计划对话：继续修改计划，或在对话里批准并交给智能体执行" @click="openPlanChat(planChatLink)">打开计划对话</button>
                  <button v-else-if="planRunLink" class="btn btn-primary btn-sm" type="button" title="打开 Claude Code 出计划对话：继续追问修改，或在对话里批准并交给智能体执行" @click="openPlanRunLink(planRunLink)">打开计划对话</button>
                  <button class="btn btn-secondary btn-sm" type="button" @click="openDispatch">重新出计划</button>
                </div>
                <div class="markdown-body wk-plan-preview" v-html="renderPlanMd(current.plan)"></div>
                <div class="wk-context-meta">批准计划在 AI 对话里进行：打开计划对话和 AI 继续讨论修改，满意后在对话里点「批准计划并交给智能体执行」。</div>
              </div>

              <!-- 出计划（交给智能体只负责出计划 / 重新出计划；批准与执行在 AI 对话里） -->
              <div v-if="dispatchOpen" class="wk-dispatch">
                <div v-if="!workspaces.length" class="wk-warn">还没有登记代码工作区，请先到「工作区」登记。</div>

                <label class="wk-label">出计划方 <span>第一步只出计划、不改代码；会新建一条 AI 对话，可在对话里继续修改计划</span></label>
                <div class="wk-modes">
                  <label class="wk-mode" :class="{ on: planPlanner === 'mengtide' }">
                    <input v-model="planPlanner" type="radio" value="mengtide" :disabled="dispatching" />
                    <div>
                      <b>MengTide 自己 <em>默认</em></b>
                      <span>新建一条工作区问答对话（可选模型）只读浏览仓库代码出计划，不改任何文件</span>
                    </div>
                  </label>
                  <label class="wk-mode" :class="{ on: planPlanner === 'claude' }">
                    <input v-model="planPlanner" type="radio" value="claude" :disabled="dispatching" />
                    <div>
                      <b>Claude Code</b>
                      <span>新建一条 Claude Code 出计划对话（计划模式，只读不改代码），可继续追问 / 停止</span>
                    </div>
                  </label>
                </div>

                <template v-if="planPlanner === 'mengtide'">
                  <label class="wk-label">计划模型 <span>MengTide 出计划用哪个模型；可在对话里再切换</span></label>
                  <ModelPicker
                    v-model="planModel"
                    :models="piModels"
                    :default-label="piDefaultLabel"
                    :loading="modelsLoading"
                    :disabled="dispatching"
                    size="sm"
                  />
                </template>

                <label class="wk-label">在哪个工作区做</label>
                <select v-model="dispatchWorkspaceId" class="wk-input" :disabled="dispatching">
                  <option :value="null">选择工作区…</option>
                  <option v-for="w in workspaces" :key="w.id" :value="w.id" :disabled="!(w.localDirs && w.localDirs.length)">{{ w.name }}{{ w.localDirs && w.localDirs.length ? '' : '（本机没有目录）' }}</option>
                </select>
                <label class="wk-label">任务标题</label>
                <input v-model="dispatchTitle" class="wk-input" type="text" maxlength="80" :disabled="dispatching" />
                <label class="wk-label">
                  {{ planPlanner === 'claude' ? '交给 Claude Code 的上下文' : '交给 MengTide 的上下文' }}
                  <span>可直接改；出计划阶段只读，不会改代码</span>
                </label>
                <textarea v-model="dispatchPrompt" class="wk-textarea wk-prompt" :rows="10" :disabled="dispatching" spellcheck="false"></textarea>
                <div v-if="contextCounts" class="wk-context-meta">
                  已带入 {{ contextCounts.links }} 个关联、{{ contextCounts.notes }} 份资料、{{ contextCounts.runs }} 次开发结果
                </div>

                <div class="wk-dispatch-row wk-dispatch-row-single">
                  <button class="btn btn-secondary btn-sm" type="button" :disabled="dispatching" @click="refreshContext">重新生成上下文</button>
                </div>
                <div class="wk-context-meta">
                  点「生成计划」会新建一条 {{ planPlanner === 'claude' ? 'Claude Code 出计划对话（开发对话）' : 'MengTide 工作区问答对话' }} 并自动跳过去：
                  只读浏览代码、不改任何文件；你可以在对话里继续追问修改计划，AI 回复会随时保存为工作项计划，满意后在对话里批准并交给智能体执行。
                </div>

                <div v-if="dispatchError" class="wk-warn">{{ dispatchError }}</div>
                <div class="wk-form-foot">
                  <button class="btn btn-secondary btn-sm" type="button" :disabled="dispatching" @click="closeDispatch">取消</button>
                  <button class="btn btn-primary btn-sm" type="button" :disabled="dispatching || !dispatchPrompt.trim() || !dispatchWorkspaceId" @click="startPlan">
                    <AppIcon :name="dispatching ? 'loader' : 'workflow'" :size="13" :class="{ spin: dispatching }" />{{ dispatching ? '正在打开对话…' : '生成计划' }}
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
import ModelPicker from '@/components/ModelPicker.vue';
import NoteFolderPicker from '@/components/NoteFolderPicker.vue';
import { renderMarkdown } from '@/utils/md-render';
import { openQuickNote, quickNoteSaved } from '@/composables/quick-note';

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();

const STATUS_OPTIONS = [
  { value: 'active', label: '推进中' },
  { value: 'planning', label: '计划中' },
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

const sidePanel = ref<'' | 'links' | 'runs'>('');
function toggleSide(p: 'links' | 'runs') {
  sidePanel.value = sidePanel.value === p ? '' : p;
  if (sidePanel.value === 'links') {
    if (linkType.value === 'note') void loadNoteOptions();
  }
}
const draft = reactive({
  title: '', goal: '', status: 'active', nextAction: '', workspaceId: null as number | null,
  projectName: '', owner: '', due: '',
});

const currentId = computed(() => {
  const n = Number(route.params.id);
  return Number.isFinite(n) && n > 0 ? n : null;
});

const goalAssets = ref<Record<string, string>>({});
async function loadGoalAssets(text: string): Promise<void> {
  const md = String(text || '');
  if (!md.includes('_附件/') && !md.includes('assets/')) { goalAssets.value = {}; return; }
  try { goalAssets.value = await API.work.readAssets(md); } catch { goalAssets.value = {}; }
}

// ========== 来源笔记：工作项只是索引，正文实时读原笔记（只读，不改原笔记） ==========
const sourceNoteLoading = ref(false);
const sourceNoteError = ref('');
const sourceNoteContent = ref('');
const sourceNoteAssets = ref<Record<string, string>>({});
const sourceNoteHtml = computed(() => {
  try { return renderMarkdown(sourceNoteContent.value || '', sourceNoteAssets.value); } catch { return ''; }
});
async function loadSourceNote(item: any) {
  sourceNoteError.value = '';
  sourceNoteContent.value = '';
  sourceNoteAssets.value = {};
  const rel = String(item?.sourceNoteRel || '').trim();
  if (!rel) return;
  sourceNoteLoading.value = true;
  try {
    let dir = '';
    try { dir = String(await API.kb.getDir() || ''); } catch { dir = ''; }
    if (!dir) { sourceNoteError.value = '还没有配置笔记库，无法读取来源笔记'; return; }
    const res = await API.notes.read(dir, rel);
    if (!res?.ok) { sourceNoteError.value = '来源笔记读取失败：' + (res?.error || '文件可能已被移动或删除'); return; }
    sourceNoteContent.value = String(res.content || '').replace(/^---[\s\S]*?---\s*/, '').trim();
    sourceNoteAssets.value = res.assets || {};
    if (!sourceNoteContent.value) sourceNoteError.value = '来源笔记是空的';
  } catch (e: any) {
    sourceNoteError.value = '来源笔记读取失败：' + (e?.message || String(e));
  } finally {
    sourceNoteLoading.value = false;
  }
}
function openSourceNote() {
  const rel = String(current.value?.sourceNoteRel || '').trim();
  if (!rel) return;
  router.push({ path: '/notes', query: { file: rel, edit: '1' } });
}

// 旧版工作项（正文存在索引里）：只读展示；可一次性转成笔记并把工作项指向它
const legacyGoalHtml = computed(() => {
  try { return renderMarkdown(String(current.value?.goal || ''), goalAssets.value); } catch { return ''; }
});
const migrating = ref(false);
const migratePickerOpen = ref(false);
const noteDir = ref('');
const sourceFolder = computed(() => {
  const rel = String(current.value?.sourceNoteRel || '');
  const i = rel.lastIndexOf('/');
  return i > 0 ? rel.slice(0, i) : '';
});
const relocating = ref(false);
const relocatePickerOpen = ref(false);
async function openRelocatePicker() {
  if (relocating.value) return;
  error.value = '';
  try { noteDir.value = String(await API.kb.getDir() || ''); } catch { noteDir.value = ''; }
  relocatePickerOpen.value = !relocatePickerOpen.value;
}
async function doRelocate(folder: string) {
  if (!current.value || relocating.value) return;
  relocatePickerOpen.value = false;
  relocating.value = true;
  error.value = '';
  try {
    const updated = await API.work.relocateNote({ id: current.value.id, folder: String(folder || '') });
    if (updated) {
      current.value = updated;
      applyDraft(updated);
      await loadSourceNote(updated);
    }
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    relocating.value = false;
  }
}
async function openMigratePicker() {
  if (migrating.value) return;
  error.value = '';
  try { noteDir.value = String(await API.kb.getDir() || ''); } catch { noteDir.value = ''; }
  relocatePickerOpen.value = false;
  migratePickerOpen.value = !migratePickerOpen.value;
}
async function doMigrate(folder: string) {
  if (!current.value || migrating.value) return;
  migratePickerOpen.value = false;
  migrating.value = true;
  error.value = '';
  try {
    const updated = await API.work.migrateToNote({ id: current.value.id, folder: String(folder || '') });
    if (updated) {
      current.value = updated;
      applyDraft(updated);
      await loadSourceNote(updated);
    }
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    migrating.value = false;
  }
}

const sessions = ref<any[]>([]);
const linkType = ref<'run' | 'note'>('run');
const linkRef = ref('');
const notePath = ref('');
const noteQuery = ref('');
const noteOptions = ref<Array<{ rel: string; name: string; mtime: number }>>([]);
const notesLoading = ref(false);
const filteredNoteOptions = computed(() => {
  const q = noteQuery.value.trim().toLowerCase();
  const list = noteOptions.value;
  const hit = q ? list.filter((n) => n.rel.toLowerCase().includes(q)) : list;
  return hit.slice(0, 200);
});
async function loadNoteOptions() {
  if (noteOptions.value.length || notesLoading.value) return;
  notesLoading.value = true;
  try {
    const rows = await API.notes.listMarkdown();
    noteOptions.value = Array.isArray(rows) ? rows : [];
  } catch { noteOptions.value = []; }
  finally { notesLoading.value = false; }
}
function onLinkTypeChange() {
  linkRef.value = '';
  notePath.value = '';
  noteQuery.value = '';
  if (linkType.value === 'note') void loadNoteOptions();
}

const linkOptions = computed(() => {
  if (linkType.value === 'run') {
    return sessions.value.map((s) => ({ value: String(s.id), label: `${s.title || s.id} · ${s.agent || ''} · ${s.status || ''}` }));
  }
  return [];
});

const canLink = computed(() => linkType.value === 'note' ? !!notePath.value.trim() : !!linkRef.value);

const dispatchOpen = ref(false);
const dispatching = ref(false);
/** 第一步·出计划方：mengtide（默认，内置 pi 只读读代码）| claude（Claude Code 计划模式只读出计划）；DSH 不参与出计划 */
const planPlanner = ref<'mengtide' | 'claude'>('mengtide');
const dispatchWorkspaceId = ref<number | null>(null);
const dispatchTitle = ref('');
const dispatchPrompt = ref('');
const dispatchError = ref('');
const contextCounts = ref<{ links: number; notes: number; runs: number } | null>(null);
// MengTide 出计划：模型选择（与首页对话共用同一个「模型」偏好）
const PLAN_MODEL_KEY = 'chat_home_model_pi';
const piModels = ref<{ provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[]>([]);
const piDefaultLabel = ref('');
const modelsLoading = ref(false);
const planModel = ref('');
const planChatLink = computed<any>(() => {
  const links = current.value?.links || [];
  for (let i = links.length - 1; i >= 0; i--) {
    const l = links[i];
    if (l.entityType === 'chat' && l.role === 'discussion') return l;
  }
  return null;
});
/** Claude Code 出计划对话（受管会话，关联类型 run + role=discussion） */
const planRunLink = computed<any>(() => {
  const links = current.value?.links || [];
  for (let i = links.length - 1; i >= 0; i--) {
    const l = links[i];
    if (l.entityType === 'run' && l.role === 'discussion') return l;
  }
  return null;
});
function openPlanRunLink(link: any) {
  if (!current.value || !link?.entityRef) return;
  const wsId = current.value.workspaceId || dispatchWorkspaceId.value || '';
  router.push({
    path: '/project',
    query: { id: String(wsId), run: String(link.entityRef), workItem: String(current.value.id) },
  });
}

function statusLabel(s: string): string {
  return STATUS_OPTIONS.find((x) => x.value === s)?.label || '推进中';
}
function kindLabel(t: string): string {
  return ({ note: '笔记', file: '文件', memory: '资料', run: '开发', chat: '对话', session: '对话' } as Record<string, string>)[t] || '关联';
}
function roleLabel(r: string): string {
  return ({ source: '来源', discussion: '讨论', decision: '决策', execution: '执行', output: '产出', followup: '后续', related: '相关' } as Record<string, string>)[r] || '相关';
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
    void loadSourceNote(item);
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
async function loadPiModels() {
  modelsLoading.value = true;
  try {
    const res = await API.pi.models();
    piModels.value = (res?.models || []).filter((m: any) => m.pattern);
    const dp = String(res?.defaultPattern || '');
    const dm = piModels.value.find((m) => m.pattern === dp);
    piDefaultLabel.value = dp ? (dm ? `${dm.providerLabel} · ${dm.name}` : dp) : '';
    const saved = localStorage.getItem(PLAN_MODEL_KEY);
    if (saved && piModels.value.some((m) => m.pattern === saved)) {
      planModel.value = saved;
    } else if (!planModel.value && piModels.value.some((m) => m.configured)) {
      const first = piModels.value.find((m) => m.configured);
      if (first) planModel.value = first.pattern;
    }
  } catch { piModels.value = []; }
  finally { modelsLoading.value = false; }
}
async function loadLinkOptions() {
  try {
    const res = await API.approver.sessions();
    sessions.value = Array.isArray(res?.sessions) ? res.sessions : [];
  } catch { sessions.value = []; }
}

function open(id: number) {
  router.push(`/work/${id}`);
}

/** 新建 = 先在笔记库里写一篇笔记，保存后再建工作项索引指向它（不改原笔记、不复制正文） */
function composeNewWorkItem() {
  openQuickNote('', 'work');
}

function backToList() {
  router.push('/work');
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

// ========== 删除工作项：只删工作项卷宗文件（进回收站），关联的笔记 / 会话保留 ==========
const deleting = ref(false);
async function deleteItem() {
  if (!current.value || deleting.value) return;
  const title = String(current.value.title || draft.title || '').trim();
  if (!window.confirm(`确定删除工作项「${title}」吗？\n\n只会把工作项卷宗文件移入回收站（可恢复），关联的笔记和开发会话不会被删除。`)) return;
  deleting.value = true;
  error.value = '';
  try {
    const r = await API.work.remove(current.value.id);
    if (!r?.ok) { error.value = r?.error || '删除工作项失败'; return; }
    current.value = null;
    await router.push('/work');
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    deleting.value = false;
  }
}

// ========== 验收通过：开发完成后（状态=待验收）一键标记已完成 ==========
async function acceptItem() {
  if (!current.value || saving.value) return;
  draft.status = 'done';
  // 开发结束时自动写入的下一步「验收开发结果」在验收通过后不再保留
  if (String(draft.nextAction || '').trim() === '验收开发结果') draft.nextAction = '';
  await saveItem();
}

// ========== 下一步 → 待办清单：写入笔记库 qihang-work/待办.md 的 - [ ] 行 ==========
const todoBusy = ref(false);
const todoSaved = ref(false);
let todoSavedTimer: ReturnType<typeof setTimeout> | null = null;
async function nextActionToTodo() {
  if (todoBusy.value) return;
  const next = String(draft.nextAction || '').trim();
  if (!next) return;
  const title = String(draft.title || '').trim();
  const text = title ? `${title}：${next}` : next;
  todoBusy.value = true;
  try {
    const r = await API.noteTodo.add({ title: text });
    if (!r?.ok) { alert(r?.error || '记为待办失败'); return; }
    todoSaved.value = true;
    if (todoSavedTimer) clearTimeout(todoSavedTimer);
    todoSavedTimer = setTimeout(() => { todoSaved.value = false; todoSavedTimer = null; }, 2600);
  } catch (e: any) {
    alert('记为待办失败: ' + (e?.message || e));
  } finally {
    todoBusy.value = false;
  }
}
watch(() => draft.nextAction, () => { if (todoSaved.value) todoSaved.value = false; });

async function addLink() {
  if (!current.value || !canLink.value || linking.value) return;
  linking.value = true;
  error.value = '';
  try {
    const type = linkType.value;
    const ref = type === 'note' ? notePath.value.trim() : linkRef.value;
    const role = type === 'run' ? 'execution' : 'source';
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
  if (link.entityType === 'session' && String(link.entityRef || '').startsWith('radar:')) {
    // 关联的 AI 会话（雷达 / 档案）：打开摘要详情
    const rest = String(link.entityRef).slice(6);
    const i = rest.indexOf(':');
    const tool = i > 0 ? rest.slice(0, i) : '';
    const sid = i > 0 ? rest.slice(i + 1) : '';
    if (tool && sid) router.push(`/radar/summary/${encodeURIComponent(tool)}/${encodeURIComponent(sid)}`);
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
  planPlanner.value = 'mengtide';
  if (dispatchWorkspaceId.value == null) {
    const first = workspaces.value.find((w) => w.localDirs && w.localDirs.length);
    dispatchWorkspaceId.value = current.value.workspaceId || first?.id || null;
  }
  await refreshContext();
}

function closeDispatch() {
  if (dispatching.value) return;
  dispatchOpen.value = false;
  dispatchError.value = '';
}

async function refreshContext() {
  if (!current.value) return;
  dispatchError.value = '';
  try {
    // 第一步永远只出计划：上下文带「只读只出计划」要求
    const res = await API.work.context(current.value.id, true);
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

function renderPlanMd(text: string): string {
  try { return renderMarkdown(String(text || '')); } catch { return ''; }
}

/** 第一步出计划：新建一条 AI 对话（MengTide 工作区问答 / Claude Code 出计划对话）并自动跳过去 */
async function startPlan() {
  if (!current.value || dispatching.value) return;
  if (!dispatchWorkspaceId.value) { dispatchError.value = '请先选择工作区'; return; }
  if (!dispatchPrompt.value.trim()) { dispatchError.value = '上下文不能为空'; return; }
  dispatching.value = true;
  dispatchError.value = '';
  try {
    const res = await API.work.planStart({
      workItemId: current.value.id,
      workspaceId: dispatchWorkspaceId.value,
      contextText: dispatchPrompt.value,
      planner: planPlanner.value,
      modelPattern: planPlanner.value === 'mengtide' ? (planModel.value || undefined) : undefined,
    });
    if (!res?.ok || !res.sessionId) {
      dispatchError.value = res?.error || '启动出计划对话失败';
      return;
    }
    const wsId = Number(res.workspaceId) || Number(dispatchWorkspaceId.value) || 0;
    const itemId = current.value.id;
    if (res.planner === 'mengtide') {
      // 交接首轮提示词 / 模型给工作区页的对话面板（它负责发送首条消息）
      try {
        sessionStorage.setItem('plan_chat_start:' + res.sessionId, JSON.stringify({
          prompt: res.prompt || '', modelPattern: planModel.value || '', workItemId: itemId, title: res.title || '',
        }));
      } catch { /* ignore */ }
      if (planModel.value) { try { localStorage.setItem(PLAN_MODEL_KEY, planModel.value); } catch { /* ignore */ } }
      dispatchOpen.value = false;
      await router.push({ path: '/project', query: { id: String(wsId), chat: res.sessionId, workItem: String(itemId) } });
    } else {
      dispatchOpen.value = false;
      await router.push({ path: '/project', query: { id: String(wsId), run: res.sessionId, workItem: String(itemId) } });
    }
  } catch (e: any) {
    dispatchError.value = e?.message || String(e);
  } finally {
    dispatching.value = false;
  }
}

/** 打开这条工作项的出计划对话，继续让 AI 修改计划 */
function openPlanChat(link: any) {
  if (!current.value || !link?.entityRef) return;
  const wsId = current.value.workspaceId || dispatchWorkspaceId.value || '';
  router.push({
    path: '/project',
    query: {
      id: String(wsId),
      chat: String(link.entityRef),
      workItem: String(current.value.id),
    },
  });
}

function openCurrentPlanChat() {
  if (!current.value) return;
  if (planChatLink.value) openPlanChat(planChatLink.value);
  else if (planRunLink.value) openPlanRunLink(planRunLink.value);
}

// ========== 一句话推进：让 MengTide 自动只读调研代码并生成计划 ==========
// 已关联工作区（或只有一个有代码的工作区）时一步直达调研对话，不用再打开抽屉逐项选择。
const quickPlanning = ref(false);
async function quickResearch() {
  if (!current.value || quickPlanning.value || saving.value) return;
  const title = String(draft.title || '').trim();
  if (!title) { error.value = '请先填写标题'; return; }
  // 先把当前编辑内容保存，保证出计划读到的是最新目标 / 下一步
  await saveItem();
  if (error.value) return;
  let wsId: number | null = draft.workspaceId ?? current.value.workspaceId ?? null;
  if (!wsId) {
    const candidates = workspaces.value.filter((w) => w.localDirs && w.localDirs.length);
    if (candidates.length === 1) wsId = Number(candidates[0].id) || null;
  }
  if (!wsId) {
    // 没关联工作区或有多个可选：打开出计划面板手动选
    openDispatch();
    return;
  }
  quickPlanning.value = true;
  error.value = '';
  try {
    const res = await API.work.planStart({
      workItemId: current.value.id,
      workspaceId: wsId,
      planner: 'mengtide',
      modelPattern: planModel.value || undefined,
    });
    if (!res?.ok || !res.sessionId) { error.value = res?.error || '启动调研对话失败'; return; }
    const realWs = Number(res.workspaceId) || Number(wsId) || 0;
    try {
      sessionStorage.setItem('plan_chat_start:' + res.sessionId, JSON.stringify({
        prompt: res.prompt || '', modelPattern: planModel.value || '', workItemId: current.value.id, title: res.title || '',
      }));
    } catch { /* ignore */ }
    if (planModel.value) { try { localStorage.setItem(PLAN_MODEL_KEY, planModel.value); } catch { /* ignore */ } }
    await router.push({ path: '/project', query: { id: String(realWs), chat: res.sessionId, workItem: String(current.value.id) } });
  } catch (e: any) {
    error.value = e?.message || String(e);
  } finally {
    quickPlanning.value = false;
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
  sidePanel.value = '';
  dispatchOpen.value = false;
  dispatchError.value = '';
  migratePickerOpen.value = false;
  relocatePickerOpen.value = false;
  if (id) await loadCurrent(id);
  else {
    current.value = null;
    await loadList();
  }
});

// 快速记录里「保存笔记并设为工作项」后：刷新列表并直接打开新工作项继续推进
watch(quickNoteSaved, async (v) => {
  if (!v?.relPath || currentId.value) return;
  try {
    const rows = await API.work.byEntity('note', v.relPath);
    const item = Array.isArray(rows) && rows.length ? rows[0] : null;
    if (item?.id) { await router.push(`/work/${item.id}`); return; }
  } catch { /* 忽略，退回刷新列表 */ }
  await loadList();
});

onMounted(async () => {
  await Promise.all([loadWorkspaces(), loadLinkOptions(), loadPiModels()]);
  if (String(route.query.new || '') === '1') {
    composeNewWorkItem();
    void router.replace({ path: '/work' });
  }
  if (currentId.value) await loadCurrent(currentId.value);
  else await loadList();
  offEvent = API.on('approver:event', onApproverEvent);
});

onUnmounted(() => {
  if (todoSavedTimer) clearTimeout(todoSavedTimer);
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
.wk-cf-next-wrap { display: flex; align-items: stretch; flex: 1 1 240px; min-width: 180px; }
.wk-cf-next-wrap .wk-cf-next { flex: 1 1 auto; min-width: 0; border-radius: 8px 0 0 8px; }
.wk-cf-next-wrap .wk-cf-next:last-child { border-radius: 8px; }
.wk-cf-mini {
  flex-shrink: 0; height: 34px; padding: 0 10px; margin-left: -1px; white-space: nowrap;
  border: 1px solid var(--border); border-radius: 0 8px 8px 0;
  background: var(--surface-2); color: var(--text-secondary); font: inherit; font-size: 12px; cursor: pointer;
  transition: color 0.15s, border-color 0.15s, background 0.15s;
}
.wk-cf-mini:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.wk-cf-mini:disabled { opacity: 0.6; cursor: default; }
.wk-cf-title:focus, .wk-cf-field:focus { border-color: var(--primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 12%, transparent); }
.wk-cf-btn { flex-shrink: 0; }
.wk-cf-draft { flex-shrink: 0; color: var(--text-muted); font-size: 11px; white-space: nowrap; }
.wk-cf-draft-clear { margin-left: 3px; padding: 0; border: 0; background: none; color: var(--text-secondary); font-size: 11px; text-decoration: underline; cursor: pointer; }
.wk-cf-draft-clear:hover { color: var(--danger, #dc2626); }
.wk-cf-toggle.on { border-color: var(--primary); color: var(--primary); background: color-mix(in srgb, var(--primary) 8%, transparent); }
.wk-cf-del:hover:not(:disabled) { color: var(--danger, #b91c1c); border-color: var(--danger, #b91c1c); }
.wk-cf-editor { flex: 1; min-height: 0; display: flex; }
/* 来源笔记只读视图（工作项只是索引，正文实时读原笔记） */
.wk-src-note { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--bg, var(--surface)); }
.wk-src-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 16px; border-bottom: 1px solid var(--border); background: var(--surface); flex-shrink: 0; }
.wk-src-tag { padding: 1px 7px; border-radius: 5px; background: color-mix(in srgb, var(--primary) 12%, transparent); color: var(--primary); font-size: 11px; font-weight: 600; white-space: nowrap; }
.wk-src-path { font-family: var(--font-mono, ui-monospace, monospace); font-size: 11.5px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 320px; }
.wk-src-hint { color: var(--text-muted); font-size: 11px; flex: 1; min-width: 160px; }
.wk-src-state { padding: 24px 20px; color: var(--text-muted); font-size: 12.5px; }
.wk-src-state.err { color: var(--danger, #b91c1c); }
.wk-src-body { flex: 1; min-height: 0; overflow-y: auto; padding: 20px 28px 40px; max-width: 900px; width: 100%; margin: 0 auto; box-sizing: border-box; font-size: 13.5px; line-height: 1.75; }
.wk-migrate-wrap { position: relative; display: inline-flex; }
.wk-folder-panel { position: absolute; top: calc(100% + 6px); right: 0; z-index: 30; width: 360px; max-width: calc(100vw - 60px); background: var(--surface); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 16px 40px -12px rgba(15, 23, 42, 0.35); padding: 8px; box-sizing: border-box; }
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
.wk-add-link { display: grid; grid-template-columns: 96px minmax(0, 1fr) auto; gap: 6px; margin-bottom: 12px; align-items: start; }
.wk-note-pick { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.wk-note-pick .wk-input { min-width: 0; }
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
.wk-dispatch-row-single { grid-template-columns: auto; justify-content: start; }
.wk-prompt { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11.5px; }
.wk-context-meta { color: var(--text-muted); font-size: 11px; line-height: 1.5; }
.wk-modes { display: flex; flex-direction: column; gap: 6px; }
.wk-mode { display: flex; align-items: flex-start; gap: 7px; padding: 8px 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-input, var(--bg)); cursor: pointer; transition: border-color .15s, background .15s; }
.wk-mode.on { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 6%, transparent); }
.wk-mode input { margin: 2px 0 0; flex-shrink: 0; }
.wk-mode div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.wk-mode b { font-size: 12px; color: var(--text-primary); }
.wk-mode b em { margin-left: 4px; padding: 0 5px; border-radius: 4px; background: color-mix(in srgb, var(--primary) 12%, transparent); color: var(--primary); font-size: 10px; font-style: normal; font-weight: 500; }
.wk-mode span { font-size: 11px; line-height: 1.5; color: var(--text-secondary); }
.wk-plan-loading { display: flex; align-items: flex-start; gap: 8px; padding: 10px; border: 1px dashed color-mix(in srgb, var(--primary) 40%, var(--border)); border-radius: 8px; background: color-mix(in srgb, var(--primary) 4%, transparent); color: var(--text-secondary); font-size: 11.5px; line-height: 1.5; }
.wk-plan-loading b { display: block; font-size: 12px; color: var(--text-primary); }
.wk-plan-loading span { display: block; margin-top: 3px; font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; word-break: break-all; }
.wk-plan-loading em { display: block; margin-top: 4px; font-style: normal; color: var(--text-muted); font-size: 10.5px; }
.wk-plan-text { min-height: 220px; }
.wk-plan-card { display: flex; flex-direction: column; gap: 6px; padding: 10px 11px; margin-bottom: 10px; border: 1px solid color-mix(in srgb, var(--primary) 40%, var(--border)); border-radius: 10px; background: color-mix(in srgb, var(--primary) 3%, transparent); }
.wk-plan-card-head { display: flex; align-items: center; gap: 7px; }
.wk-plan-card-head b { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; }
.wk-plan-card-head .btn { margin-left: auto; }
.wk-plan-state { padding: 1px 6px; border-radius: 5px; font-size: 10.5px; color: var(--text-secondary); background: var(--bg-soft, rgba(127, 127, 127, .1)); }
.wk-plan-state.pending { color: var(--warning, #b45309); background: color-mix(in srgb, var(--warning, #f59e0b) 12%, transparent); }
.wk-plan-preview { max-height: 220px; overflow-y: auto; padding: 8px 10px; border-radius: 7px; background: var(--surface); font-size: 11.5px; line-height: 1.6; }
.wk-plan-preview :deep(*:first-child) { margin-top: 0; }
.wk-plan-preview :deep(*:last-child) { margin-bottom: 0; }
.wk-plan-preview :deep(h1), .wk-plan-preview :deep(h2), .wk-plan-preview :deep(h3), .wk-plan-preview :deep(h4) { margin: 10px 0 5px; padding-bottom: 0; border-bottom: 0; font-size: 12.5px; }
.wk-plan-preview :deep(p) { margin-bottom: 6px; }
.wk-plan-preview :deep(ul), .wk-plan-preview :deep(ol) { padding-left: 18px; margin-bottom: 6px; }
.wk-plan-preview :deep(li) { margin-bottom: 2px; }
.wk-plan-preview :deep(pre) { padding: 8px 10px; margin-bottom: 6px; font-size: 11px; }
.wk-plan-preview :deep(table) { font-size: 11px; margin-bottom: 6px; }
.wk-plan-preview :deep(th), .wk-plan-preview :deep(td) { padding: 4px 7px; }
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
.wk-status.st-planning { color: var(--primary); background: color-mix(in srgb, var(--primary) 14%, transparent); border: 1px dashed color-mix(in srgb, var(--primary) 45%, transparent); }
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
