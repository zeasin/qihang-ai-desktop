<template>
  <div class="notes-view">
    <!-- 未配置笔记库：AI 功能门禁 -->
    <NotesGate v-if="notesLoaded && !libs.length" @ready="onGateReady" />

    <!-- ========== 文件浏览 ========== -->
    <div v-else class="notes-body">
      <div class="left-panel">
        <div class="panel-header">
          <div class="panel-title">笔记</div>
          <div class="panel-tools">
            <button class="btn-icon" type="button" title="快速记笔记（Ctrl+Shift+N）" @click="openQuickNote()">
              <AppIcon name="square-pen" :size="15" />
            </button>
            <button class="btn-icon" type="button" title="新建文件夹" @click="openCreate('folder')">
              <AppIcon name="folder-plus" :size="15" />
            </button>
            <button class="btn-icon" type="button" title="新建笔记" @click="openNewNoteDraft()">
              <AppIcon name="plus" :size="16" />
            </button>
          </div>
        </div>
        <div class="project-bar">
          <span v-if="notesDir" class="proj-name" :title="notesDir">📚 {{ currentLibName || '笔记库' }}</span>
          <span v-else class="proj-name text-muted">未配置笔记库</span>
        </div>
        <div class="quick-bar">
          <button class="quick-note-btn" type="button" @click="openQuickNote()">
            <AppIcon name="square-pen" :size="13" />
            <span>快速记笔记</span>
            <kbd>Ctrl Shift N</kbd>
          </button>
        </div>
        <div class="search-bar">
          <input v-model="searchQuery" class="search-input" placeholder="搜索笔记内容..." @keydown.enter="doSearch" />
          <button class="btn-icon" @click="doSearch" title="搜索">🔍</button>
          <button v-if="searchActive" class="btn-icon" @click="clearSearch" title="返回文件树">✕</button>
        </div>
        <div class="tree-container">
          <div v-if="searchActive" class="search-results">
            <div v-if="searchResults.length === 0 && searched" class="tree-placeholder"><span class="placeholder-text">未找到结果</span></div>
            <div v-for="(r,i) in searchResults" :key="i" class="search-result-item" @click="openSearchResult(r)">
              <div class="search-result-name">{{ r.name }}</div>
              <div class="search-result-path">{{ r.path.replace(notesDir||"","") }}</div>
              <div v-if="r.match" class="search-result-match">{{ r.match }}</div>
            </div>
          </div>

          <template v-if="!searchActive">
            <div v-if="treeData.length === 0" class="tree-placeholder">
              <div class="placeholder-text">暂无文件，点右上角 ＋ 新建笔记</div>
            </div>
            <TreeNode
              v-else
              v-for="node in treeData"
              :key="node.path + ':' + treeVersion"
              :node="node"
              :depth="0"
              :kb-id="notesDir"
              :active-path="activeTreePath"
              @select="onNodeSelect"
              @menu="openNodeMenu"
            />
          </template>
        </div>
      </div>

      <div class="right-panel">
        <!-- 新建笔记：直接进入编辑草稿（支持 Markdown 图片粘贴与实时预览），保存时再确认文件名 -->
        <template v-if="draftMode">
          <div class="preview-header">
            <div class="preview-info">
              <div class="preview-title">新建笔记（草稿）</div>
              <div class="preview-path">保存位置：{{ draftFolderRel || '笔记库根目录' }} · 保存时再填文件名</div>
            </div>
            <div class="preview-actions">
              <span class="draft-hint">支持 Ctrl+V 粘贴 / 拖入截图</span>
            </div>
          </div>
          <MarkdownEditor
            :model-value="draftContent"
            :files-dir="notesDir"
            :file-path="draftFilePath"
            :assets="draftAssets"
            :allow-image="true"
            :uploader="uploadDraftImage"
            placeholder="直接写正文，支持 Markdown；第一行写「# 标题」，保存时会自动读作文件名；截图可直接 Ctrl+V 粘贴或拖入"
            @update:model-value="draftContent = $event"
            @save="openSaveDraftDialog"
            @cancel="cancelDraft"
          />
        </template>
        <div v-else-if="!selectedFile" class="empty-state">
          <div class="empty-icon">📄</div>
          <div class="empty-title">选择或新建一篇笔记</div>
          <div class="empty-desc">在左侧文件树中选择 Markdown 文件查看，或点「＋」新建 / 用「快速记笔记」随手记下想法</div>
          <div class="empty-actions">
            <button class="btn-action primary" type="button" @click="openNewNoteDraft()">
              <AppIcon name="plus" :size="13" />新建笔记
            </button>
            <button class="btn-action" type="button" @click="openQuickNote()">
              <AppIcon name="square-pen" :size="13" />快速记笔记
            </button>
          </div>
        </div>
        <template v-else>
          <div class="preview-header">
            <div class="preview-info">
              <div class="preview-title">{{ selectedFile.name }}{{ editing ? '（编辑中）' : '' }}</div>
              <div class="preview-path">{{ selectedFile.path }}</div>
            </div>
            <div class="preview-actions">
              <span v-if="!editing && selectedReadOnly" class="nt-ro" title="qihang-work 由 MengTide 自动维护（工作项索引、会话摘要等），笔记库里只能查看不能编辑">只读</span>
              <button v-if="!editing && canEdit" class="btn-action" @click="startEdit">编辑</button>
              <button v-if="!editing && !draftMode && canEdit" class="btn-action" :title="linkedWorkItem ? '打开这篇笔记对应的工作项' : '把这篇笔记设为工作项（新建一份工作项索引指向它，不改动原笔记）'" :disabled="workBusy" @click="openAsWorkItem"><AppIcon name="link" :size="13" />{{ workBusy ? '处理中…' : (linkedWorkItem ? '打开工作项' : '设为工作项') }}</button>
              <button v-if="!editing && !draftMode && canEdit && linkedWorkItem" class="btn-action" title="取消设为工作项：只删除工作项索引，原笔记原样保留" :disabled="workBusy" @click="unsetWorkItem">取消工作项</button>
              <template v-if="!editing && !selectedReadOnly">
                <button v-if="selectedNodeForAction && selectedNodeForAction.type === 'file'" class="btn-action" title="把这篇笔记移动到另一个文件夹（附件一并搬走，工作项关联同步更新）" @click="openMove(selectedNodeForAction)">移动到…</button>
                <button v-if="selectedNodeForAction" class="btn-action" @click="openRename(selectedNodeForAction)">重命名</button>
                <button v-if="selectedNodeForAction" class="btn-action danger" @click="askDelete(selectedNodeForAction)">删除</button>
              </template>
            </div>
          </div>
          <MarkdownEditor
            v-if="editing"
            :model-value="editContent"
            :files-dir="notesDir"
            :file-path="selectedFile.path"
            :assets="fileAssets"
            :allow-image="isMarkdown"
            :focus-line="focusLine"
            @update:model-value="editContent = $event"
            @save="saveFile"
            @cancel="cancelEdit"
          />
          <div v-else class="preview-content" v-html="renderedContent"></div>
        </template>
      </div>
    </div>

    <!-- 文件树操作菜单（由 ⋯ 按钮触发） -->
    <div
      v-if="ctxMenu && ctxMenuEditable"
      class="notes-ctx"
      :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
      @mousedown.stop
    >
      <template v-if="ctxMenu.node.type === 'folder'">
        <button type="button" class="ctx-item" @click="menuCreate('note', ctxMenu.node)">在此新建笔记</button>
        <button type="button" class="ctx-item" @click="menuCreate('folder', ctxMenu.node)">新建文件夹</button>
        <div class="ctx-sep"></div>
      </template>
      <button v-if="ctxMenu.node.type === 'file'" type="button" class="ctx-item" @click="menuMove(ctxMenu.node)">移动到…</button>
      <button type="button" class="ctx-item" @click="menuRename(ctxMenu.node)">重命名</button>
      <button type="button" class="ctx-item danger" @click="menuDelete(ctxMenu.node)">删除</button>
    </div>

    <!-- 移动文件到文件夹弹窗 -->
    <div v-if="moveDialog" class="nt-mask" @mousedown.self="moveDialog = null">
      <div class="nt-dialog nt-move-dialog" role="dialog" aria-modal="true">
        <div class="nt-head">
          <b>移动「{{ moveDialog.name }}」</b>
          <button class="btn-icon" type="button" title="关闭" @click="moveDialog = null"><AppIcon name="x" :size="14" /></button>
        </div>
        <div class="nt-loc">当前位置：{{ parentOfRel(moveDialog.rel) || '笔记库根目录' }}（附件会一起搬到新目录 <code>_附件/</code>，关联的工作项索引同步更新）</div>
        <NoteFolderPicker :dir="notesDir" :model="parentOfRel(moveDialog.rel)" title="选择目标文件夹" @select="confirmMove" @close="moveDialog = null" />
        <div v-if="moveDialog.error" class="nt-error">{{ moveDialog.error }}</div>
      </div>
    </div>

    <!-- 新建笔记 / 文件夹弹窗 -->
    <div v-if="createDialog" class="nt-mask" @mousedown.self="createDialog = null">
      <div class="nt-dialog" role="dialog" aria-modal="true">
        <div class="nt-head">
          <b>{{ createDialog.type === 'note' ? '新建笔记' : '新建文件夹' }}</b>
          <button class="btn-icon" type="button" title="关闭" @click="createDialog = null"><AppIcon name="x" :size="14" /></button>
        </div>
        <div class="nt-loc">位置：{{ createDialog.parentRel || '笔记库根目录' }}</div>
        <input
          ref="dialogInput"
          v-model="createDialog.name"
          class="nt-input"
          type="text"
          :placeholder="createDialog.type === 'note' ? '笔记名称，例如：供应商报价' : '文件夹名称，例如：工作/灵感'"
          @keydown.enter.prevent="confirmCreate"
          @keydown.esc.prevent="createDialog = null"
        >
        <div class="nt-hint">{{ createDialog.type === 'note' ? '自动补 .md 后缀' : '支持用 / 一次建多级文件夹' }}</div>
        <div v-if="createDialog.error" class="nt-error">{{ createDialog.error }}</div>
        <div class="nt-actions">
          <button class="btn btn-secondary btn-sm" type="button" @click="createDialog = null">取消</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="creating" @click="confirmCreate">
            {{ creating ? '创建中...' : '创建' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 重命名弹窗 -->
    <div v-if="renameDialog" class="nt-mask" @mousedown.self="renameDialog = null">
      <div class="nt-dialog" role="dialog" aria-modal="true">
        <div class="nt-head">
          <b>重命名{{ renameDialog.node.type === 'folder' ? '文件夹' : '笔记' }}</b>
          <button class="btn-icon" type="button" title="关闭" @click="renameDialog = null"><AppIcon name="x" :size="14" /></button>
        </div>
        <div class="nt-loc">原路径：{{ renameDialog.rel }}</div>
        <input
          ref="dialogInput"
          v-model="renameDialog.name"
          class="nt-input"
          type="text"
          placeholder="新名称"
          @keydown.enter.prevent="confirmRename"
          @keydown.esc.prevent="renameDialog = null"
        >
        <div v-if="renameDialog.error" class="nt-error">{{ renameDialog.error }}</div>
        <div class="nt-actions">
          <button class="btn btn-secondary btn-sm" type="button" @click="renameDialog = null">取消</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="renaming" @click="confirmRename">
            {{ renaming ? '重命名中...' : '重命名' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 删除确认弹窗 -->
    <div v-if="deleteDialog" class="nt-mask" @mousedown.self="deleteDialog = null">
      <div class="nt-dialog" role="dialog" aria-modal="true">
        <div class="nt-head">
          <b>删除{{ deleteDialog.node.type === 'folder' ? '文件夹' : '笔记' }}</b>
          <button class="btn-icon" type="button" title="关闭" @click="deleteDialog = null"><AppIcon name="x" :size="14" /></button>
        </div>
        <div class="nt-confirm-text">
          确定删除「<b>{{ deleteDialog.name }}</b>」吗？<template v-if="deleteDialog.node.type === 'folder'">文件夹里的所有内容也会一起删除。</template>
          删除后会进入系统回收站，必要时可恢复。
        </div>
        <div v-if="deleteDialog.error" class="nt-error">{{ deleteDialog.error }}</div>
        <div class="nt-actions">
          <button class="btn btn-secondary btn-sm" type="button" @click="deleteDialog = null">取消</button>
          <button class="btn btn-danger btn-sm" type="button" :disabled="deleting" @click="confirmDelete">
            {{ deleting ? '删除中...' : '删除' }}
          </button>
        </div>
      </div>
    </div>
    <!-- 保存新建笔记：确认文件名（默认取正文标题） -->
    <div v-if="saveDraftDialog" class="nt-mask" @mousedown.self="saveDraftDialog = null">
      <div class="nt-dialog" role="dialog" aria-modal="true">
        <div class="nt-head">
          <b>保存笔记</b>
          <button class="btn-icon" type="button" title="关闭" @click="saveDraftDialog = null"><AppIcon name="x" :size="14" /></button>
        </div>
        <div class="nt-loc">保存位置：{{ draftFolderRel || '笔记库根目录' }}（自动补 .md 后缀）</div>
        <input
          ref="dialogInput"
          v-model="saveDraftDialog.name"
          class="nt-input"
          type="text"
          placeholder="文件名，默认读取正文标题"
          @keydown.enter.prevent="confirmSaveDraft"
          @keydown.esc.prevent="saveDraftDialog = null"
        >
        <div v-if="saveDraftDialog.error" class="nt-error">{{ saveDraftDialog.error }}</div>
        <div class="nt-actions">
          <button class="btn btn-secondary btn-sm" type="button" @click="saveDraftDialog = null">继续编辑</button>
          <button class="btn btn-primary btn-sm" type="button" :disabled="saveDraftDialog.saving" @click="confirmSaveDraft">
            {{ saveDraftDialog.saving ? '保存中...' : '保存' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import hljs from 'highlight.js';
import 'highlight.js/styles/github.css';
import AppIcon from '@/components/AppIcon.vue';
import TreeNode from '@/components/TreeNode.vue';
import NotesGate from '@/components/NotesGate.vue';
import MarkdownEditor from '@/components/MarkdownEditor.vue';
import NoteFolderPicker from '@/components/NoteFolderPicker.vue';
import { renderMarkdown } from '@/utils/md-render';
import { openQuickNote, quickNoteSaved } from '@/composables/quick-note';

const API = window.electronAPI;
const route = useRoute();
const router = useRouter();

// ========== 文件浏览 ==========
const libs = ref<any[]>([]);
const currentLibId = ref<number | null>(null);
const notesDir = ref('');
const currentLibName = computed(() => String(libs.value[0]?.name || ''));
const notesLoaded = ref(false);
const treeData = ref<TreeNode[]>([]);
const treeVersion = ref(0);
const selectedFile = ref<{ name: string; path: string; type: 'file' } | null>(null);
const selectedRel = ref('');
const activeNode = ref<TreeNode | null>(null);
const fileContent = ref('');
const searchQuery = ref('');
const searchActive = ref(false);
const searched = ref(false);
const searchResults = ref<any[]>([]);
/** 图片：相对路径 → dataURL（主进程随 notes:read 返回，开发/生产都能显示） */
const fileAssets = ref<Record<string, string>>({});
/** 文件最后修改时间（保存前比对，防覆盖 Obsidian 里的改动） */
const fileMtimeMs = ref(0);
/** 编辑态（复用同一套渲染做预览） */
const editing = ref(false);
const editContent = ref('');
const editInitial = ref('');
/** 进入编辑时定位的行号（1-based，0=不定位） */
const focusLine = ref(0);

/** 新建笔记草稿：直接进编辑态（支持图片粘贴 + 预览），保存时再确认文件名 */
const draftMode = ref(false);
const draftContent = ref('');
const draftInitial = ref('');
const draftFolderRel = ref('');
const draftAssets = ref<Record<string, string>>({});
const saveDraftDialog = ref<{ name: string; error: string; saving: boolean } | null>(null);
const draftFilePath = computed(() => draftFolderRel.value ? `${draftFolderRel.value}/__draft__.md` : '__draft__.md');
const hasUnsaved = computed(() => draftMode.value ? draftContent.value !== draftInitial.value : editDirty.value);

/** qihang-work/ 是 MengTide 自动维护的系统目录（工作项索引、会话摘要等）：笔记库里只读 */
function isQihangWorkRel(rel: string): boolean {
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return r === 'qihang-work' || r.startsWith('qihang-work/');
}
const selectedReadOnly = computed(() => isQihangWorkRel(selectedRel.value));
const ctxMenuEditable = computed(() => !!ctxMenu.value && !isQihangWorkRel(relOf(ctxMenu.value.node.path)));

const fileName = computed(() => String(selectedFile.value?.name || ''));
const isMarkdown = computed(() => /\.(md|markdown)$/i.test(fileName.value));
/** 可编辑：Markdown / 纯文本，且不在 qihang-work 只读目录里 */
const canEdit = computed(() => /\.(md|markdown|txt)$/i.test(fileName.value) && !selectedReadOnly.value);
const editDirty = computed(() => editing.value && editContent.value !== editInitial.value);

const workBusy = ref(false);
const linkedWorkItem = ref<any>(null);
async function loadLinkedWorkItem(rel: string) {
  linkedWorkItem.value = null;
  if (!rel || isQihangWorkRel(rel)) return;
  try {
    const rows = await API.work.byEntity('note', rel);
    if (selectedRel.value === rel) linkedWorkItem.value = Array.isArray(rows) && rows.length ? rows[0] : null;
  } catch { linkedWorkItem.value = null; }
}

/** 设为工作项：已有归属就打开原工作项，否则新建一份工作项索引（不改原笔记、不复制正文）。 */
async function openAsWorkItem() {
  if (!selectedRel.value || workBusy.value) return;
  workBusy.value = true;
  try {
    const existing = await API.work.byEntity('note', selectedRel.value);
    const title = String(selectedFile.value?.name || '').replace(/\.[^.]+$/, '');
    const item = Array.isArray(existing) && existing.length
      ? existing[0]
      : await API.work.fromNote(selectedRel.value, title);
    await router.push(`/work/${item.id}`);
  } catch (e: any) {
    window.alert(e?.message || String(e));
  } finally {
    workBusy.value = false;
  }
}

/** 取消设为工作项：只删工作项索引，原笔记原样保留 */
async function unsetWorkItem() {
  if (!linkedWorkItem.value || workBusy.value) return;
  const title = String(linkedWorkItem.value.title || selectedFile.value?.name || '').trim();
  if (!window.confirm(`取消「${title}」的工作项吗？\n\n只会删除工作项索引，原笔记原样保留。`)) return;
  workBusy.value = true;
  try {
    const r = await API.work.remove(Number(linkedWorkItem.value.id));
    if (!r?.ok) { window.alert(r?.error || '取消失败'); return; }
    linkedWorkItem.value = null;
  } catch (e: any) {
    window.alert(e?.message || String(e));
  } finally {
    workBusy.value = false;
  }
}

const selectedNodeForAction = computed<TreeNode | null>(() => {
  if (!selectedFile.value) return null;
  return { name: selectedFile.value.name, path: selectedFile.value.path, type: 'file' };
});

const activeTreePath = computed(() => {
  if (activeNode.value) return relOf(activeNode.value.path);
  return selectedRel.value;
});

const renderedContent = computed(() => {
  if (!fileContent.value) return '';
  const name = selectedFile.value?.name || '';
  if (name.endsWith('.md') || name.endsWith('.markdown')) {
    try { return renderMarkdown(fileContent.value, fileAssets.value); } catch { return '<pre>' + escapeHtml(fileContent.value) + '</pre>'; }
  }
  const ext = name.includes('.') ? name.split('.').pop() || '' : '';
  const lang = hljs.getLanguage(ext) ? ext : '';
  const highlighted = lang ? hljs.highlight(fileContent.value, { language: lang }).value : escapeHtml(fileContent.value);
  return '<pre><code class="hljs ' + (lang ? 'language-' + lang : '') + '">' + highlighted + '</code></pre>';
});

/** 把绝对/相对路径统一成相对笔记库根目录的 posix 路径 */
function relOf(absOrRel: string): string {
  const s = String(absOrRel || '').replace(/\\/g, '/');
  const root = String(notesDir.value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s) return '';
  if (root && s === root) return '';
  if (root && s.startsWith(root + '/')) return s.slice(root.length + 1);
  return s.replace(/^\/+/, '');
}

function parentOfRel(rel: string): string {
  const s = String(rel || '').replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i > 0 ? s.slice(0, i) : '';
}

async function loadLibraries() {
  try { libs.value = (await API.kb.list()) || []; } catch { libs.value = []; }
  currentLibId.value = libs.value[0]?.id ?? null;
  await applyCurrentLib();
  notesLoaded.value = true;
}

async function applyCurrentLib() {
  const lib = libs.value[0];
  notesDir.value = lib?.dir || '';
  searchResults.value = [];
  if (!searchActive.value) {
    clearSelection();
    resetDraft();
    activeNode.value = null;
  }
  if (notesDir.value) await loadFileTree();
  else treeData.value = [];
}

async function loadFileTree(force = false) {
  if (!notesDir.value) return;
  try {
    treeData.value = await API.notes.tree(notesDir.value);
    if (force) treeVersion.value += 1;
  } catch (e) {
    console.warn('加载文件树失败:', e);
    treeData.value = [];
  }
}

function clearSelection() {
  selectedFile.value = null;
  selectedRel.value = '';
  linkedWorkItem.value = null;
  fileContent.value = '';
  fileAssets.value = {};
  fileMtimeMs.value = 0;
  editing.value = false;
  editContent.value = '';
  editInitial.value = '';
  focusLine.value = 0;
}

function cancelEditSilent() {
  editing.value = false;
  editContent.value = '';
  editInitial.value = '';
  focusLine.value = 0;
}

function confirmDiscardIfDirty(): boolean {
  if (!hasUnsaved.value) return true;
  return window.confirm(draftMode.value ? '当前新建笔记还没有保存，确定放弃吗？' : '当前笔记有未保存的修改，确定放弃吗？');
}

function resetDraft() {
  draftMode.value = false;
  draftContent.value = '';
  draftInitial.value = '';
  draftFolderRel.value = '';
  draftAssets.value = {};
}

/** 从 Markdown 正文提取默认文件名：优先一级/任意标题，其次第一行非空文本 */
function defaultTitleFromContent(md: string): string {
  const lines = String(md || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    const text = (heading ? heading[1] : line)
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/[*_`~]/g, '')
      .trim();
    if (!text) continue;
    return text.slice(0, 60);
  }
  return '';
}

function openNewNoteDraft(node?: TreeNode | null) {
  if (!confirmDiscardIfDirty()) return;
  let folderRel = '';
  const anchor = node || activeNode.value;
  if (anchor) {
    const rel = relOf(anchor.path);
    folderRel = anchor.type === 'folder' ? rel : parentOfRel(rel);
  }
  // qihang-work 只读：不能让草稿落到这里，改存到笔记库根目录
  if (isQihangWorkRel(folderRel)) folderRel = '';
  cancelEditSilent();
  selectedFile.value = null;
  selectedRel.value = '';
  fileContent.value = '';
  fileAssets.value = {};
  fileMtimeMs.value = 0;
  if (node) activeNode.value = node;
  else if (activeNode.value && activeNode.value.type !== 'folder') activeNode.value = null;
  draftMode.value = true;
  draftFolderRel.value = folderRel;
  draftContent.value = '';
  draftInitial.value = '';
  draftAssets.value = {};
  saveDraftDialog.value = null;
}

function cancelDraft() {
  if (!confirmDiscardIfDirty()) return;
  resetDraft();
}

async function uploadDraftImage(dataUrl: string) {
  return API.notes.uploadImage(notesDir.value, draftFilePath.value, dataUrl);
}

function openSaveDraftDialog() {
  if (!draftMode.value) return;
  if (!draftContent.value.trim()) {
    alert('笔记内容为空，先写点内容再保存');
    return;
  }
  const rawTitle = defaultTitleFromContent(draftContent.value);
  const title = (rawTitle ? rawTitle.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() : '') || `未命名笔记-${Date.now()}`;
  saveDraftDialog.value = { name: title, error: '', saving: false };
  nextTick(() => {
    dialogInput.value?.focus();
    dialogInput.value?.select();
  });
}

async function confirmSaveDraft() {
  const d = saveDraftDialog.value;
  if (!d || d.saving) return;
  d.error = '';
  let name = d.name.trim();
  if (!name) { d.error = '请输入文件名'; return; }
  if (INVALID_NAME.test(name)) { d.error = '文件名不能包含 \\ / : * ? " < > |'; return; }
  if (!/\.(md|markdown|txt)$/i.test(name)) name += '.md';
  const rel = draftFolderRel.value ? `${draftFolderRel.value}/${name}` : name;
  d.saving = true;
  try {
    const r = await API.notes.create(notesDir.value, rel, 'file', draftContent.value);
    if (!r?.ok) { d.error = r?.error || '保存失败'; return; }
    const outRel = String(r.relPath || rel);
    saveDraftDialog.value = null;
    resetDraft();
    await loadFileTree(true);
    await selectFile({ name, path: outRel, type: 'file' });
  } catch (e: any) {
    d.error = e?.message || '保存失败';
  } finally {
    if (saveDraftDialog.value === d) d.saving = false;
  }
}

function onNodeSelect(item: TreeNode) {
  if (item.type === 'folder') {
    activeNode.value = item;
    return;
  }
  void selectFile(item);
}

async function selectFile(item: TreeNode): Promise<boolean> {
  if (item.type === 'folder') { activeNode.value = item; return false; }
  const rel = relOf(item.path);
  if (editing.value && selectedRel.value === rel) return true;
  if (!confirmDiscardIfDirty()) return false;
  cancelEditSilent();
  if (draftMode.value) resetDraft();
  selectedFile.value = { name: item.name, path: rel || item.path, type: 'file' };
  selectedRel.value = rel;
  activeNode.value = item;
  linkedWorkItem.value = null;
  void loadLinkedWorkItem(rel);
  try {
    const result = await API.notes.read(notesDir.value, rel || item.path);
    if (result.ok) {
      fileContent.value = result.content ?? '';
      fileAssets.value = result.assets || {};
      fileMtimeMs.value = Number(result.mtimeMs || 0);
    } else {
      fileContent.value = '⚠️ 读取失败: ' + (result.error || '未知错误');
      fileAssets.value = {};
      fileMtimeMs.value = 0;
    }
  } catch (e: any) {
    fileContent.value = '⚠️ 读取失败: ' + e.message;
    fileAssets.value = {};
    fileMtimeMs.value = 0;
  }
  return true;
}

// ========== 编辑 ==========
function startEdit() {
  if (!canEdit.value) return;
  editContent.value = fileContent.value;
  editInitial.value = fileContent.value;
  editing.value = true;
}

function cancelEdit() {
  if (!confirmDiscardIfDirty()) return;
  cancelEditSilent();
}

async function saveFile() {
  if (!selectedFile.value) return;
  try {
    const res = await API.notes.write(notesDir.value, selectedFile.value.path, editContent.value, fileMtimeMs.value);
    if (!res?.ok) {
      alert(res?.error || '保存失败');
      return;
    }
    fileMtimeMs.value = Number(res.mtimeMs || 0);
    fileContent.value = editContent.value;
    editInitial.value = editContent.value;
    editing.value = false;
    focusLine.value = 0;
    // 重新拉一次：补上刚插入图片的 assets，并拿到最新 mtime
    const latest = await API.notes.read(notesDir.value, selectedFile.value.path);
    if (latest?.ok) {
      fileContent.value = latest.content ?? fileContent.value;
      fileAssets.value = latest.assets || {};
      fileMtimeMs.value = Number(latest.mtimeMs || fileMtimeMs.value);
    }
    // 新增 _附件/ 目录后文件树要重建
    await loadFileTree();
  } catch (e: any) {
    alert('保存失败: ' + (e?.message || e));
  }
}

// ========== 文件管理（新建 / 重命名 / 删除） ==========
const ctxMenu = ref<{ node: TreeNode; x: number; y: number } | null>(null);
const dialogInput = ref<HTMLInputElement | null>(null);
const creating = ref(false);
const createDialog = ref<{ type: 'note' | 'folder'; parentRel: string; name: string; error: string } | null>(null);
const renameDialog = ref<{ node: TreeNode; rel: string; name: string; error: string } | null>(null);
const renaming = ref(false);
const deleteDialog = ref<{ node: TreeNode; rel: string; name: string; error: string } | null>(null);
const deleting = ref(false);

const INVALID_NAME = /[\\/:*?"<>|]/;
const INVALID_FOLDER_NAME = /[\\:*?"<>|]/;

function openNodeMenu(node: TreeNode, ev: MouseEvent) {
  const x = Math.max(8, Math.min(ev.clientX, window.innerWidth - 190));
  const y = Math.max(8, Math.min(ev.clientY, window.innerHeight - 180));
  ctxMenu.value = { node, x, y };
}

function onDocMousedown() {
  if (ctxMenu.value) ctxMenu.value = null;
}

function menuCreate(type: 'note' | 'folder', node: TreeNode) {
  ctxMenu.value = null;
  if (type === 'note') openNewNoteDraft(node);
  else openCreate('folder', node);
}

function menuRename(node: TreeNode) {
  ctxMenu.value = null;
  openRename(node);
}

function menuDelete(node: TreeNode) {
  ctxMenu.value = null;
  askDelete(node);
}

// 移动文件到另一个文件夹：附件同步搬到新目录 _附件，工作项关联（source_note + 笔记关联）由主进程同步更新
const moveDialog = ref<{ node: TreeNode; rel: string; name: string; error: string } | null>(null);
const moving = ref(false);
function openMove(node: TreeNode) {
  ctxMenu.value = null;
  const rel = relOf(node.path);
  if (isQihangWorkRel(rel)) { alert('qihang-work 由 MengTide 自动维护，笔记库里只能查看不能移动'); return; }
  if (node.type !== 'file') { alert('目前只支持把文件移动到文件夹；文件夹请逐个移动里面的文件'); return; }
  if (editDirty.value && (selectedRel.value === rel || selectedRel.value.startsWith(rel + '/'))) {
    if (!confirmDiscardIfDirty()) return;
    cancelEditSilent();
  }
  moveDialog.value = { node, rel, name: node.name, error: '' };
}
function menuMove(node: TreeNode) {
  openMove(node);
}
async function confirmMove(folder: string) {
  const d = moveDialog.value;
  if (!d || moving.value) return;
  d.error = '';
  moving.value = true;
  try {
    const r = await API.notes.move(notesDir.value, d.rel, String(folder || ''));
    if (!r?.ok) { d.error = r?.error || '移动失败'; return; }
    const outRel = String(r.relPath || '');
    const wasSelected = selectedRel.value === d.rel;
    moveDialog.value = null;
    activeNode.value = null;
    await loadFileTree(true);
    if (wasSelected && outRel) {
      await selectFile({ name: d.name, path: outRel, type: 'file' });
    }
  } catch (e: any) {
    d.error = e?.message || '移动失败';
  } finally {
    moving.value = false;
  }
}

function openCreate(type: 'note' | 'folder', node?: TreeNode | null) {
  if (type === 'note') { openNewNoteDraft(node); return; }
  let parentRel = '';
  const anchor = node || activeNode.value;
  if (anchor) {
    const rel = relOf(anchor.path);
    parentRel = anchor.type === 'folder' ? rel : parentOfRel(rel);
  }
  if (isQihangWorkRel(parentRel)) { alert('qihang-work 由 MengTide 自动维护，笔记库里只能查看不能新建 / 编辑'); return; }
  createDialog.value = { type, parentRel, name: '', error: '' };
  nextTick(() => dialogInput.value?.focus());
}

async function confirmCreate() {
  const d = createDialog.value;
  if (!d || creating.value) return;
  d.error = '';
  let name = d.name.trim();
  if (!name) { d.error = '请输入名称'; return; }
  if (d.type === 'note' && INVALID_NAME.test(name)) { d.error = '名称不能包含 \\ / : * ? " < > |'; return; }
  if (d.type === 'folder') {
    if (INVALID_FOLDER_NAME.test(name)) { d.error = '名称不能包含 \\ : * ? " < > |'; return; }
    if (name.split('/').some((seg) => !seg || seg === '.' || seg === '..')) { d.error = '文件夹路径格式不正确'; return; }
  }
  if (d.type === 'note' && !/\.(md|markdown|txt)$/i.test(name)) name += '.md';
  const rel = d.parentRel ? `${d.parentRel}/${name}` : name;
  creating.value = true;
  try {
    const content = d.type === 'note' ? `# ${name.replace(/\.(md|markdown|txt)$/i, '')}\n\n` : undefined;
    const r = await API.notes.create(notesDir.value, rel, d.type === 'note' ? 'file' : 'folder', content);
    if (!r?.ok) { d.error = r?.error || '创建失败'; return; }
    const outRel = String(r.relPath || rel);
    const isNote = d.type === 'note';
    createDialog.value = null;
    activeNode.value = null;
    await loadFileTree(true);
    if (isNote) {
      await selectFile({ name, path: outRel, type: 'file' });
    }
  } catch (e: any) {
    d.error = e?.message || '创建失败';
  } finally {
    creating.value = false;
  }
}

function openRename(node: TreeNode) {
  const rel = relOf(node.path);
  if (isQihangWorkRel(rel)) { alert('qihang-work 由 MengTide 自动维护，笔记库里只能查看不能重命名 / 编辑'); return; }
  if (editDirty.value && (selectedRel.value === rel || selectedRel.value.startsWith(rel + '/'))) {
    if (!confirmDiscardIfDirty()) return;
    cancelEditSilent();
  }
  renameDialog.value = { node, rel, name: node.name, error: '' };
  nextTick(() => {
    dialogInput.value?.focus();
    dialogInput.value?.select();
  });
}

async function confirmRename() {
  const d = renameDialog.value;
  if (!d || renaming.value) return;
  d.error = '';
  let name = d.name.trim();
  if (!name) { d.error = '请输入新名称'; return; }
  if (INVALID_NAME.test(name)) { d.error = '名称不能包含 \\ / : * ? " < > |'; return; }
  if (d.node.type === 'file') {
    const ext = (d.rel.match(/\.(md|markdown|txt)$/i) || [''])[0];
    if (ext && !new RegExp(ext.replace('.', '\\.') + '$', 'i').test(name)) name += ext;
  }
  const parent = parentOfRel(d.rel);
  const newRel = parent ? `${parent}/${name}` : name;
  if (newRel === d.rel) { renameDialog.value = null; return; }
  renaming.value = true;
  try {
    // 笔记改名后，指向它的工作项索引（source_note + 关联笔记）也跟着改成新路径
    let linkedItems: any[] = [];
    if (d.node.type === 'file') {
      try { linkedItems = (await API.work.byEntity('note', d.rel)) || []; } catch { linkedItems = []; }
    }
    const r = await API.notes.rename(notesDir.value, d.rel, newRel);
    if (!r?.ok) { d.error = r?.error || '重命名失败'; return; }
    const outRel = String(r.relPath || newRel);
    for (const it of linkedItems) {
      try {
        const full = await API.work.get(Number(it.id));
        const oldLink = (full?.links || []).find((l: any) => l.entityType === 'note' && l.entityRef === d.rel);
        if (oldLink) await API.work.unlink(Number(it.id), oldLink.id);
        await API.work.link({ workItemId: Number(it.id), entityType: 'note', entityRef: outRel, role: 'source', title: name.replace(/\.(md|markdown|txt)$/i, '') });
        await API.work.update(Number(it.id), { sourceNoteRel: outRel });
      } catch { /* 单个索引更新失败不影响改名 */ }
    }
    const wasSelected = selectedRel.value === d.rel || selectedRel.value.startsWith(d.rel + '/');
    renameDialog.value = null;
    activeNode.value = null;
    await loadFileTree(true);
    if (d.node.type === 'file' && selectedRel.value === d.rel) {
      await selectFile({ name, path: outRel, type: 'file' });
    } else if (wasSelected) {
      clearSelection();
    }
  } catch (e: any) {
    d.error = e?.message || '重命名失败';
  } finally {
    renaming.value = false;
  }
}

function askDelete(node: TreeNode) {
  const rel = relOf(node.path);
  if (isQihangWorkRel(rel)) { alert('qihang-work 由 MengTide 自动维护，笔记库里只能查看不能删除'); return; }
  if (editDirty.value && (selectedRel.value === rel || selectedRel.value.startsWith(rel + '/'))) {
    if (!confirmDiscardIfDirty()) return;
    cancelEditSilent();
  }
  deleteDialog.value = { node, rel, name: node.name, error: '' };
}

async function confirmDelete() {
  const d = deleteDialog.value;
  if (!d || deleting.value) return;
  d.error = '';
  deleting.value = true;
  try {
    const r = await API.notes.remove(notesDir.value, d.rel);
    if (!r?.ok) { d.error = r?.error || '删除失败'; return; }
    const wasSelected = selectedRel.value === d.rel || selectedRel.value.startsWith(d.rel + '/');
    deleteDialog.value = null;
    activeNode.value = null;
    if (wasSelected) clearSelection();
    await loadFileTree(true);
  } catch (e: any) {
    d.error = e?.message || '删除失败';
  } finally {
    deleting.value = false;
  }
}

function escapeHtml(text: string): string {
  if (!text) return '';
  const d = document.createElement('div');
  d.textContent = String(text);
  return d.innerHTML;
}

async function doSearch() {
  const q = searchQuery.value.trim();
  if (!q) { searchActive.value = false; return; }
  searchActive.value = true;
  searched.value = true;
  try {
    if (notesDir.value) {
      const results = await API.kb.search(notesDir.value, q);
      searchResults.value = results.map((r: any) => ({
        path: r.source, name: r.title, score: r.score, match: (r.text || '').slice(0, 200),
      }));
    } else {
      searchResults.value = [];
    }
  } catch { searchResults.value = []; }
}

function clearSearch() {
  searchActive.value = false;
  searchQuery.value = '';
  searchResults.value = [];
  searched.value = false;
}

function openSearchResult(r: any) {
  void selectFile({ name: r.name, path: r.path, type: 'file' });
}

// 概览页「跟进事项」/今天页待办跳转过来：定位到笔记库文件并打开，用完即清 query 防刷新重复跳；
// 带 edit=1（如今天页待办）时直接进入编辑态，并把光标定位到 line 指定的行（单笔记库：忽略旧 lib 参数）
async function consumeOpenQuery() {
  const qfile = String(route.query.file || '');
  const qline = Number(route.query.line) || 0;
  const qedit = String(route.query.edit || '') === '1';
  if (!qfile) return;
  const ok = await selectFile({ name: qfile.split('/').pop() || qfile, path: qfile, type: 'file' });
  if (!ok) return;
  if (qedit && canEdit.value) {
    focusLine.value = qline;
    startEdit();
  }
  router.replace({ path: '/notes' });
}

async function onGateReady() {
  await loadLibraries();
  await consumeOpenQuery();
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (!hasUnsaved.value) return;
  e.preventDefault();
  e.returnValue = '';
}

onBeforeRouteLeave(() => {
  if (!hasUnsaved.value) return true;
  return window.confirm(draftMode.value ? '新建笔记还没保存，确定离开吗？' : '当前笔记有未保存的修改，确定离开吗？');
});

watch(() => route.query.file, async (f, old) => {
  if (f && f !== old) await consumeOpenQuery();
});

watch(quickNoteSaved, async (ev) => {
  if (!ev || route.path !== '/notes') return;
  await loadFileTree(true);
});

onMounted(async () => {
  document.addEventListener('mousedown', onDocMousedown);
  window.addEventListener('beforeunload', onBeforeUnload);
  await loadLibraries();
  await consumeOpenQuery();
});

onUnmounted(() => {
  document.removeEventListener('mousedown', onDocMousedown);
  window.removeEventListener('beforeunload', onBeforeUnload);
});
</script>

<style scoped>
.notes-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-main);
}

/* ===== 文件浏览 ===== */
.notes-body {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.left-panel {
  width: 290px;
  min-width: 210px;
  max-width: 400px;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  transition: width 0.2s ease, min-width 0.2s ease;
  flex-shrink: 0;
  overflow: hidden;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 12px 12px 14px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.panel-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.panel-tools {
  display: flex;
  align-items: center;
  gap: 2px;
}

.project-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.project-bar .proj-select {
  flex: 1;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 13px;
  background: var(--surface);
  color: var(--text-primary);
  cursor: pointer;
  outline: none;
}
.project-bar .proj-select:focus {
  border-color: var(--primary);
}

.project-bar .proj-name {
  flex: 1;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.quick-bar {
  padding: 8px 10px 0;
  flex-shrink: 0;
}
.quick-note-btn {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text-secondary);
  font-size: 12.5px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.quick-note-btn:hover {
  border-color: var(--primary);
  color: var(--primary);
  background: var(--primary-soft);
}
.quick-note-btn kbd {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-muted);
  background: var(--hover);
  padding: 1px 5px;
  border-radius: 4px;
}

.btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 15px;
  cursor: pointer;
  transition: all 0.15s;
}
.btn-icon:hover {
  background: var(--hover);
  color: var(--text-primary);
}
.btn-icon:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.tree-container {
  flex: 1;
  overflow-y: auto;
  padding: 4px 0;
}

.tree-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 120px;
  padding: 0 16px;
  text-align: center;
}
.placeholder-text {
  font-size: 13px;
  color: var(--text-muted);
}

.right-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--surface);
}

.empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  padding: 24px;
  text-align: center;
}
.empty-icon {
  font-size: 48px;
  margin-bottom: 16px;
}
.empty-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 8px;
}
.empty-desc {
  font-size: 13px;
  max-width: 400px;
  line-height: 1.7;
}
.empty-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 18px;
}

.preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 28px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  flex-shrink: 0;
  gap: 12px;
}
.preview-info { min-width: 0; }
.preview-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.preview-path {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 2px;
  word-break: break-all;
}
.preview-actions { flex-shrink: 0; display: flex; align-items: center; gap: 6px; }
.draft-hint { font-size: 11.5px; color: var(--text-muted); }
.btn-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 14px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text-primary);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.15s;
}
.btn-action:hover { border-color: var(--primary); color: var(--primary); }
.btn-action.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
.btn-action.primary:hover { background: var(--primary-dark); color: #fff; }
.btn-action.danger:hover { border-color: #dc2626; color: #dc2626; }
.nt-ro {
  display: inline-flex; align-items: center; padding: 3px 8px; border-radius: 6px;
  background: var(--surface-2, var(--hover)); border: 1px solid var(--border);
  color: var(--text-muted); font-size: 11.5px; white-space: nowrap;
}

.preview-content {
  flex: 1;
  overflow-y: auto;
  padding: 36px 52px;
  font-size: 14px;
  line-height: 1.85;
  color: var(--text-primary);
}
.preview-content:deep(h1) {
  font-size: 28px;
  font-weight: 700;
  margin: 0 0 20px;
  padding-bottom: 12px;
  border-bottom: 2px solid var(--border);
}
.preview-content:deep(h2) {
  font-size: 22px;
  font-weight: 600;
  margin: 32px 0 16px;
  padding-left: 12px;
  border-left: 4px solid var(--primary);
}
.preview-content:deep(h3) {
  font-size: 18px;
  font-weight: 600;
  margin: 24px 0 12px;
}
.preview-content:deep(h4) {
  font-size: 16px;
  font-weight: 600;
  margin: 20px 0 10px;
}
.preview-content:deep(p) {
  margin-bottom: 16px;
}
.preview-content:deep(ul),
.preview-content:deep(ol) {
  margin-bottom: 16px;
  padding-left: 24px;
}
.preview-content:deep(li) {
  margin-bottom: 6px;
}
.preview-content:deep(blockquote) {
  margin: 16px 0;
  padding: 8px 16px;
  border-left: 4px solid var(--primary-light);
  background: var(--bg-main);
  color: var(--text-secondary);
  border-radius: 0 6px 6px 0;
}
.preview-content:deep(code) {
  background: var(--hover);
  padding: 2px 6px;
  border-radius: 4px;
  font-family: "SF Mono", "Fira Code", monospace;
  font-size: 13px;
  color: var(--primary-dark);
}
.preview-content:deep(pre) {
  background: var(--code-bg);
  color: var(--code-fg);
  padding: 16px 20px;
  border-radius: 8px;
  overflow-x: auto;
  margin: 16px 0;
  font-size: 13px;
  line-height: 1.6;
}
.preview-content:deep(pre code) {
  background: none;
  color: inherit;
  padding: 0;
  font-size: inherit;
}
.preview-content:deep(table) {
  width: 100%;
  border-collapse: collapse;
  margin: 16px 0;
}
.preview-content:deep(th),
.preview-content:deep(td) {
  padding: 8px 12px;
  border: 1px solid var(--border);
  text-align: left;
  font-size: 13px;
}
.preview-content:deep(th) {
  background: var(--hover);
  font-weight: 600;
}
.preview-content:deep(img) {
  max-width: 100%;
  border-radius: 8px;
  margin: 16px 0;
}
.preview-content:deep(a) {
  color: var(--primary);
  text-decoration: none;
}
.preview-content:deep(a:hover) {
  text-decoration: underline;
}
.preview-content:deep(hr) {
  border: none;
  border-top: 1px solid var(--border);
  margin: 24px 0;
}

.text-muted { color: var(--text-muted); font-size: 13px; }

.search-bar { display: flex; align-items: center; gap: 4px; padding: 8px 10px 6px; border-bottom: 1px solid var(--border); }
.search-bar .search-input { flex:1; padding:5px 8px; border:1px solid var(--border); border-radius:6px; font-size:13px; outline:none; background:var(--surface); }
.search-bar .search-input:focus { border-color:var(--primary); }
.search-result-item { padding: 8px 14px; border-bottom: 1px solid var(--border); cursor: pointer; }
.search-result-item:hover { background: var(--hover); }
.search-result-name { font-size:13px; font-weight:500; color:var(--text-primary); }
.search-result-path { font-size:11px; color:var(--text-muted); margin-top:2px; word-break:break-all; }
.search-result-match { font-size:12px; color:var(--text-secondary); margin-top:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

/* ===== 文件树操作菜单 ===== */
.notes-ctx {
  position: fixed;
  z-index: 330;
  min-width: 150px;
  padding: 5px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 9px;
  box-shadow: 0 12px 32px -10px rgba(15, 23, 42, 0.35);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.ctx-item {
  display: block;
  width: 100%;
  text-align: left;
  border: none;
  border-radius: 6px;
  background: transparent;
  padding: 7px 10px;
  font-size: 12.5px;
  color: var(--text-primary);
  cursor: pointer;
}
.ctx-item:hover { background: var(--hover); }
.ctx-item.danger { color: #dc2626; }
.ctx-item.danger:hover { background: rgba(239, 68, 68, 0.08); }
.ctx-sep { height: 1px; background: var(--border); margin: 4px 2px; }

/* ===== 新建 / 重命名 / 删除弹窗 ===== */
.nt-mask {
  position: fixed;
  inset: 0;
  z-index: 335;
  background: rgba(15, 23, 42, 0.32);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 18vh 20px 20px;
  backdrop-filter: blur(2px);
}
.nt-dialog {
  width: 420px;
  max-width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: 0 20px 48px -16px rgba(15, 23, 42, 0.4);
  padding: 14px 16px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.nt-head { display: flex; align-items: center; justify-content: space-between; }
.nt-head b { font-size: 14px; color: var(--text-primary); }
.nt-loc { font-size: 11.5px; color: var(--text-muted); word-break: break-all; }
.nt-input {
  width: 100%; height: 36px; padding: 0 11px; box-sizing: border-box;
  border: 1px solid var(--border); border-radius: 8px; background: var(--surface);
  color: var(--text-primary); font-size: 13px; outline: none;
}
.nt-input:focus { border-color: var(--primary); box-shadow: 0 0 0 3px rgba(var(--primary-rgb), 0.1); }
.nt-hint { font-size: 11.5px; color: var(--text-muted); }
.nt-error { font-size: 12px; color: #dc2626; }
.nt-confirm-text { font-size: 13px; color: var(--text-secondary); line-height: 1.7; }
.nt-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 2px; }
.nt-actions .btn { padding: 6px 12px; font-size: 12.5px; }

:deep(.btn) {
  padding: 8px 16px;
  border: none;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.2s;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
:deep(.btn-primary) { background: var(--primary); color: white; }
:deep(.btn-primary:hover) { background: var(--primary-dark); }
:deep(.btn-primary:disabled) { opacity: 0.5; cursor: not-allowed; }
:deep(.btn-secondary) { background: var(--surface); color: var(--text-secondary); border: 1px solid var(--border); }
:deep(.btn-secondary:hover) { background: var(--hover); }
:deep(.btn-danger) { background: #dc2626; color: #fff; }
:deep(.btn-danger:hover) { background: #b91c1c; }
:deep(.btn-danger:disabled) { opacity: 0.5; cursor: not-allowed; }
:deep(.form-control) {
  width: 100%;
  padding: 10px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 14px;
  outline: none;
  transition: all 0.2s;
  background: var(--surface);
}
:deep(.form-control:focus) {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(var(--primary-rgb), 0.1);
}
</style>
