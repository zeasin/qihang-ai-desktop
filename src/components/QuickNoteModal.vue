<!--
  QuickNoteModal —— 全局「快速记录」弹窗（不切页面、不打断当前工作）
  只有一个大输入框：左写右看 Markdown，可 Ctrl+V 粘贴截图 / 拖入并实时预览。
  不单独设标题栏：首行自动当标题，其余当正文；底部「自动记录为」会按内容先给一个默认：
    一行 / 每行列表项 → 待办；多行 → 笔记；「工作项：」开头 → 工作项；
  点底部的笔记 / 待办 / 工作项可以一键改，不用先选。
    - 笔记：首行当标题，其余当 Markdown 正文，存到 qihang-work/收件箱 下的新笔记
    - 待办：每行一条待办（可写 @2026-12-31 / @09:00 到期时间），写入待办清单
    - 工作项：首行当工作项标题，其余当目标内容（图片引用自动改写，工作项里照常显示）
  入口：Ctrl+Shift+N、Ctrl+K 命令面板、笔记页按钮、首页「记笔记」模式。
-->
<template>
  <Teleport to="body">
    <div v-if="quickNoteOpen" class="qn-mask" @mousedown.self="tryClose">
      <div class="qn-panel" role="dialog" aria-modal="true" aria-label="快速记录" @keydown="onKeydown">
        <div class="qn-head">
          <span class="qn-ic"><AppIcon name="square-pen" :size="16" /></span>
          <div class="qn-head-main">
            <b>快速记录</b>
            <small>不切换页面、不打断当前工作；直接写：一行自动记待办、多行自动记笔记，需要时在底部改记工作项</small>
          </div>
          <button class="qn-close" type="button" title="关闭（Esc）" @click="tryClose"><AppIcon name="x" :size="15" /></button>
        </div>

        <div class="qn-editor">
          <MarkdownEditor
            :model-value="content"
            :uploader="quickUploader"
            :show-actions="false"
            placeholder="随手写点什么… 支持 Markdown，截图可直接 Ctrl+V 粘贴或拖入（Ctrl+Enter 保存，Esc 关闭）"
            @update:model-value="content = $event"
          />
        </div>

        <div v-if="savedMsg" class="qn-notice qn-saved"><AppIcon name="circle-check" :size="14" /><span>{{ savedMsg }}</span></div>
        <div v-else-if="error" class="qn-notice qn-error"><AppIcon name="alert-triangle" :size="14" /><span>{{ error }}</span></div>

        <div class="qn-foot">
          <div class="qn-foot-info">
            <span class="qn-hint">
              {{ hintText }}
              <template v-if="loadingDir"> · 读取笔记库…</template>
            </span>
            <span class="qn-target" :title="targetHint">{{ targetHint }}</span>
          </div>
          <div class="qn-foot-actions">
            <div class="qn-saveas" role="group" aria-label="保存为">
              <span class="qn-saveas-label" :title="manualKind ? '已手动指定类型' : '按输入内容自动判断，点一下可改'">{{ manualKind ? '记录为' : '自动记录为' }}</span>
              <button
                v-for="k in KINDS"
                :key="k.key"
                class="qn-kind-chip"
                :class="{ on: kind === k.key }"
                type="button"
                :title="k.title"
                @click="pickKind(k.key)"
              >
                <AppIcon :name="k.icon" :size="12" />
                <span>{{ k.label }}</span>
              </button>
            </div>
            <div class="qn-actions">
              <!-- 记笔记：另存为（选笔记目录） -->
              <template v-if="kind === 'note'">
                <button
                  class="btn btn-secondary btn-sm qn-folder-btn"
                  type="button"
                  :title="'当前保存目录：' + noteFolderEffective + '（点击选择笔记目录）'"
                  @click="toggleFolderPicker"
                >
                  <AppIcon name="folder" :size="12" />
                  <span>{{ noteFolder ? '另存为：' + noteFolder : '另存为…' }}</span>
                </button>
                <div v-if="folderPickerOpen" class="qn-folder-panel" @mousedown.stop>
                  <div class="qn-picker-head">
                    <span>选择笔记保存目录</span>
                    <button type="button" class="qn-picker-close" title="关闭" @click="folderPickerOpen = false"><AppIcon name="x" :size="12" /></button>
                  </div>
                  <input
                    v-model="folderQuery"
                    class="qn-folder-search"
                    type="text"
                    placeholder="筛选目录，或直接输入相对路径，如 工作/灵感"
                    spellcheck="false"
                  >
                  <div class="qn-folder-list">
                    <div v-if="foldersLoading" class="qn-folder-empty">读取笔记库目录…</div>
                    <template v-else>
                      <button
                        type="button"
                        class="qn-folder-item"
                        :class="{ on: !noteFolder }"
                        title="qihang-work/收件箱（默认）"
                        @click="chooseFolder('')"
                      >
                        <span class="qn-folder-name"><AppIcon name="folder" :size="12" /> qihang-work/收件箱（默认）</span>
                        <AppIcon v-if="!noteFolder" name="check" :size="13" />
                      </button>
                      <button
                        v-for="f in filteredFolders"
                        :key="f"
                        type="button"
                        class="qn-folder-item"
                        :class="{ on: noteFolder === f }"
                        :title="f"
                        :style="{ paddingLeft: folderIndent(f) + 'px' }"
                        @click="chooseFolder(f)"
                      >
                        <span class="qn-folder-name">{{ folderName(f) }}</span>
                        <AppIcon v-if="noteFolder === f" name="check" :size="13" />
                      </button>
                      <button
                        v-if="customFolder"
                        type="button"
                        class="qn-folder-item qn-folder-custom"
                        @click="chooseFolder(customFolder)"
                      >
                        <span class="qn-folder-name">使用目录：{{ customFolder }}</span>
                      </button>
                      <div v-if="folderQuery.trim() && !filteredFolders.length && !customFolder" class="qn-folder-empty">没有匹配的目录</div>
                    </template>
                  </div>
                </div>
              </template>
              <!-- 记工作项：关联项目 -->
              <template v-else-if="kind === 'work'">
                <span class="qn-inline-label">关联项目</span>
                <button
                  class="btn btn-secondary btn-sm qn-picker-btn"
                  type="button"
                  title="工作项关联的项目（可选）"
                  @click="toggleProjectPicker"
                >
                  <AppIcon name="folder" :size="12" />
                  <span>{{ selectedWorkspaceName || '暂不关联项目' }}</span>
                  <AppIcon name="chevron-down" :size="12" />
                </button>
                <div v-if="projectPickerOpen" class="qn-folder-panel qn-project-panel" @mousedown.stop>
                  <div class="qn-picker-head">
                    <span>关联项目</span>
                    <button type="button" class="qn-picker-close" title="关闭" @click="projectPickerOpen = false"><AppIcon name="x" :size="12" /></button>
                  </div>
                  <div class="qn-folder-list">
                    <button
                      type="button"
                      class="qn-folder-item"
                      :class="{ on: workWorkspaceId == null }"
                      @click="chooseWorkspace(null)"
                    >
                      <span class="qn-folder-name">暂不关联项目</span>
                      <AppIcon v-if="workWorkspaceId == null" name="check" :size="13" />
                    </button>
                    <button
                      v-for="w in workspaces"
                      :key="w.id"
                      type="button"
                      class="qn-folder-item"
                      :class="{ on: workWorkspaceId === w.id }"
                      :title="w.name"
                      @click="chooseWorkspace(w.id)"
                    >
                      <span class="qn-folder-text">
                        <span class="qn-folder-name">{{ w.name }}</span>
                        <small v-if="w.description || (w.dirs && w.dirs.length)" class="qn-folder-sub">{{ w.description || w.dirs[0] }}</small>
                      </span>
                      <AppIcon v-if="workWorkspaceId === w.id" name="check" :size="13" />
                    </button>
                    <div v-if="!workspaces.length" class="qn-folder-empty">还没有登记项目，可稍后在工作项里关联</div>
                  </div>
                </div>
              </template>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="saving" @click="tryClose">取消</button>
              <button class="btn btn-primary btn-sm" type="button" :disabled="saving || !canSave" @click="save()">
                {{ saving ? '保存中…' : '保存' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import AppIcon from '@/components/AppIcon.vue';
import MarkdownEditor from '@/components/MarkdownEditor.vue';
import { closeQuickNote, notifyQuickNoteSaved, quickNoteKind, quickNoteOpen, quickNoteSeed } from '@/composables/quick-note';

const API: any = (window as any).electronAPI;

type CreateKind = 'note' | 'todo' | 'work';
const KINDS: { key: CreateKind; label: string; icon: string; title: string }[] = [
  { key: 'note', label: '笔记', icon: 'square-pen', title: '首行当标题，存为 qihang-work/收件箱 下的新笔记' },
  { key: 'todo', label: '待办', icon: 'check-square', title: '每行一条待办，写入笔记库待办清单，可写 @到期日期 / @时间' },
  { key: 'work', label: '工作项', icon: 'workflow', title: '首行当工作项标题，其余当目标内容' },
];
const content = ref('');
const manualKind = ref<CreateKind | null>(null);
const error = ref('');
const savedMsg = ref('');
const saving = ref(false);
const loadingDir = ref(false);
const noteDir = ref('');
const todoFile = ref('');
// 笔记「另存为」：保存目录（相对笔记库；空 = 默认收件箱）
const DEFAULT_NOTE_FOLDER = 'qihang-work/收件箱';
const noteFolder = ref('');
const folderPickerOpen = ref(false);
const folderQuery = ref('');
const folders = ref<string[]>([]);
const foldersLoaded = ref(false);
const foldersLoading = ref(false);
// 工作项：关联项目（工作区）
const workspaces = ref<any[]>([]);
const workWorkspaceId = ref<number | null>(null);
const projectPickerOpen = ref(false);
let closeTimer: number | undefined;

const hasInput = computed(() => !!content.value.trim());

/**
 * 自动判断记成什么：
 *   - 首行以「工作项：」「事项：」开头 → 工作项
 *   - 首行以「待办：」「TODO：」开头 → 待办
 *   - 只有一行（且不是 Markdown 标题 / 图片）→ 待办
 *   - 每行都是列表 / 复选框（- [ ] / - / 1.）→ 待办
 *   - 其余多行内容 → 笔记
 * 用户点了底部类型按钮后以手动选择为准。
 */
const autoKind = computed<CreateKind>(() => {
  const text = content.value.trim();
  if (!text) return 'note';
  const first = firstNonEmptyLine(text);
  if (/^(?:工作项|事项)\s*[:：]/.test(first)) return 'work';
  if (/^(?:待办|todo|TODO)\s*[:：]/.test(first)) return 'todo';
  const lines = nonEmptyLines(text);
  if (lines.length === 1) {
    if (/^#/.test(first) || /^!\[/.test(first)) return 'note';
    return 'todo';
  }
  // 每行都是列表 / 复选框（如多行 - [ ] 或 - ）→ 待办清单
  if (lines.every((l) => /^(?:[-*+]\s+|[-*+]\s*\[[ xX]?\]\s*|\[[ xX]?\]\s*|\d+[.、)）]\s*)/.test(l))) return 'todo';
  return 'note';
});
const kind = computed<CreateKind>(() => manualKind.value || autoKind.value);

// ========== 文本工具 ==========
function pad2(n: number): string { return String(n).padStart(2, '0'); }
function stamp(): string {
  const d = new Date();
  return `${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

function nonEmptyLines(text: string): string[] {
  return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function firstNonEmptyLine(text: string): string {
  return nonEmptyLines(text)[0] || '';
}

/** 行首列表 / 复选框 / 标题 / 强调符号去掉，得到干净的标题行 */
function cleanTitleLine(raw: string, max = 60): string {
  let s = String(raw || '').trim();
  s = s.replace(/^[-*+]\s+/, '').replace(/^\[[ xX]?\]\s*/, '').replace(/^☐\s*/, '');
  s = s.replace(/^#+\s*/, '');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/[*_`~]/g, '');
  s = s.replace(/^["'“”‘’「」《》]+|["'“”‘’「」《》]+$/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max).trim() : s;
}

/** 去掉首行开头的类型前缀（手写「待办：」等也可以） */
function stripKindPrefix(text: string): string {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    lines[i] = lines[i].replace(/^\s*(待办|todo|TODO|工作项|事项|工作区|登记工作区)\s*[:：]\s*/, '');
    break;
  }
  return lines.join('\n').trim();
}

/** 正文去掉被拿来当标题的首个非空行；去掉后为空就保留全文 */
function bodyWithoutTitle(text: string): string {
  const lines = String(text || '').split(/\r?\n/);
  let removed = false;
  const out: string[] = [];
  for (const line of lines) {
    if (!removed && line.trim()) { removed = true; continue; }
    out.push(line);
  }
  const body = out.join('\n').trim();
  return body || String(text || '').trim();
}

// ========== 各类型解析 ==========
interface ParsedTodo { title: string; due: string; dueTime: string }

function parseTodos(text: string): ParsedTodo[] {
  const out: ParsedTodo[] = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    line = line.replace(/^(?:待办|todo|TODO)\s*[:：]\s*/, '');
    line = line.replace(/^[-*+]\s+/, '').replace(/^\[[ xX]?\]\s*/, '').replace(/^☐\s*/, '');
    let due = '';
    let dueTime = '';
    // 行内 @2026-12-31 [09:00] 或 @到期 2026-12-31 09:00
    line = line.replace(/@(?:到期[:：]?)?(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2}))?/g, (_m, y, mo, d, hh, mm) => {
      due = `${y}-${pad2(Number(mo))}-${pad2(Number(d))}`;
      if (hh !== undefined && mm !== undefined) dueTime = `${pad2(Number(hh))}:${mm}`;
      return '';
    });
    // 独立时间 @09:00（没跟日期时）
    if (!dueTime) {
      line = line.replace(/@(\d{1,2}):(\d{2})\b/g, (_m, hh, mm) => {
        dueTime = `${pad2(Number(hh))}:${mm}`;
        return '';
      });
    }
    const title = line.replace(/\s+/g, ' ').trim();
    if (title) out.push({ title, due, dueTime });
  }
  return out;
}

const parsedTodos = computed<ParsedTodo[]>(() => (kind.value === 'todo' ? parseTodos(content.value) : []));

const noteTitle = computed(() => {
  const first = firstNonEmptyLine(content.value);
  if (/^\s*!\[/.test(first)) return '';
  return cleanTitleLine(first);
});
const noteBody = computed(() => {
  const text = content.value;
  if (!noteTitle.value) return text;
  // 拿正文首行当标题，正文去掉那行，避免重复
  return bodyWithoutTitle(text) || text;
});

const workParsed = computed(() => {
  const stripped = stripKindPrefix(content.value);
  const first = firstNonEmptyLine(stripped);
  const titleText = cleanTitleLine(first) || `工作项-${stamp()}`;
  let goal = cleanTitleLine(first) ? (bodyWithoutTitle(stripped) || stripped) : stripped;
  // 粘贴的图片先落在收件箱 _附件/ 下：改写成相对 工作项/ 目录的路径，工作项里直接能看
  goal = goal.replace(/\.\/_附件\//g, `${attachmentPrefix('qihang-work/工作项')}/`);
  return { title: titleText, goal };
});

const targetHint = computed(() => {
  switch (kind.value) {
    case 'note':
      return `笔记 → ${noteFolderEffective.value}/${noteTitle.value || `笔记-${stamp()}`}.md`;
    case 'todo': {
      const n = parsedTodos.value.length;
      return n ? `${n} 条待办 → ${todoFile.value || '笔记库待办清单'}` : '每行写一条待办';
    }
    case 'work': {
      const ws = workspaces.value.find((w) => w.id === workWorkspaceId.value);
      return `工作项：${workParsed.value.title}${ws ? ' · 项目：' + ws.name : ''}`;
    }
  }
  return '';
});

const hintText = computed(() => {
  const autoNote = manualKind.value ? '' : '（自动判断）';
  switch (kind.value) {
    case 'note':
      return `笔记${autoNote}：多行内容默认记笔记，首行自动当标题，其余当 Markdown 正文，存到 qihang-work/收件箱；可粘贴截图并实时预览`;
    case 'todo':
      return `待办${autoNote}：只有一行（或每行都是 - / 复选框）默认记待办，可写 @2026-12-31 或 @09:00 带到期时间`;
    case 'work':
      return `工作项${autoNote}：首行自动当标题，其余当目标 / 范围 / 下一步（Markdown），创建后可继续补充`;
  }
  return 'Ctrl+Enter 保存 · Esc 关闭 · 可粘贴 / 拖拽截图';
});

const canSave = computed(() => {
  if (!hasInput.value) return false;
  if (kind.value === 'todo') return parsedTodos.value.length > 0;
  return true;
});

// ========== 笔记保存目录（另存为）/ 工作项关联项目 ==========
function normFolder(raw: string): string {
  return String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/').trim();
}
function isValidFolder(f: string): boolean {
  return f.split('/').every((seg) => !!seg && seg !== '.' && seg !== '..');
}
const noteFolderEffective = computed(() => noteFolder.value || DEFAULT_NOTE_FOLDER);
const filteredFolders = computed(() => {
  const q = normFolder(folderQuery.value).toLowerCase();
  // 默认收件箱已单独置顶展示，列表里不再重复
  const list = (folders.value || []).filter((f) => f !== DEFAULT_NOTE_FOLDER);
  if (!q) return list;
  return list.filter((f) => f.toLowerCase().includes(q));
});
const customFolder = computed(() => {
  const norm = normFolder(folderQuery.value);
  if (!norm || !isValidFolder(norm)) return '';
  if (norm === DEFAULT_NOTE_FOLDER || folders.value.includes(norm)) return '';
  return norm;
});

async function loadFolders() {
  if (!noteDir.value || foldersLoading.value || foldersLoaded.value) return;
  foldersLoading.value = true;
  try {
    const out: string[] = [];
    async function walk(abs: string, rel: string, depth: number) {
      if (depth > 5 || out.length > 400) return;
      let children: any[] = [];
      try { children = (await API.notes.treeChildren(abs)) || []; } catch { children = []; }
      for (const c of children) {
        if (c && c.type === 'folder' && c.name && !String(c.name).startsWith('.')) {
          const r = rel ? `${rel}/${c.name}` : String(c.name);
          out.push(r);
          await walk(String(c.path || ''), r, depth + 1);
        }
      }
    }
    await walk(noteDir.value, '', 0);
    if (!out.includes(DEFAULT_NOTE_FOLDER)) out.unshift(DEFAULT_NOTE_FOLDER);
    folders.value = out;
    foldersLoaded.value = true;
  } finally {
    foldersLoading.value = false;
  }
}

const selectedWorkspaceName = computed(() => {
  const ws = workspaces.value.find((w) => w.id === workWorkspaceId.value);
  return ws ? String(ws.name || '未命名项目') : '';
});

function folderDepth(f: string): number {
  return Math.max(0, String(f || '').split('/').length - 1);
}
function folderName(f: string): string {
  const parts = String(f || '').split('/');
  return parts[parts.length - 1] || f;
}
/** 目录树缩进：每层 14px，最多缩进 6 层，太深的目录保持可读宽度 */
function folderIndent(f: string): number {
  return 8 + Math.min(folderDepth(f), 6) * 14;
}

function toggleFolderPicker() {
  folderPickerOpen.value = !folderPickerOpen.value;
  projectPickerOpen.value = false;
  if (folderPickerOpen.value) {
    folderQuery.value = '';
    void loadFolders();
  }
}

function toggleProjectPicker() {
  projectPickerOpen.value = !projectPickerOpen.value;
  folderPickerOpen.value = false;
}

function chooseWorkspace(id: number | null) {
  workWorkspaceId.value = id;
  projectPickerOpen.value = false;
}

function chooseFolder(f: string) {
  const norm = normFolder(f);
  if (norm && !isValidFolder(norm)) { error.value = '保存目录无效'; return; }
  noteFolder.value = !norm || norm === DEFAULT_NOTE_FOLDER ? '' : norm;
  folderPickerOpen.value = false;
  folderQuery.value = '';
  error.value = '';
}

async function loadWorkspaces() {
  try {
    const res = await API.project.workspaces();
    workspaces.value = ((res && res.workspaces) || []).filter((w: any) => w && w.id);
  } catch { workspaces.value = []; }
}

/** 相对目录：从 fromDir 走到 toDir（均相对笔记库根目录的 posix 路径） */
function relDir(fromDir: string, toDir: string): string {
  const from = fromDir.split('/').filter(Boolean);
  const to = toDir.split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i++;
  const parts: string[] = [];
  for (let k = i; k < from.length; k++) parts.push('..');
  return [...parts, ...to.slice(i)].join('/');
}

/** 粘贴的图片都在收件箱 _附件/；返回正文在目标目录下引用它时应写的前缀 */
function attachmentPrefix(targetFolder: string): string {
  const rel = relDir(targetFolder, `${DEFAULT_NOTE_FOLDER}/_附件`);
  if (!rel || rel === '.') return './_附件';
  return rel.startsWith('..') ? rel : `./${rel}`;
}

// ========== 图片上传：统一定到收件箱 _附件/ ==========
function quickUploader(dataUrl: string) {
  if (!noteDir.value) return Promise.resolve({ ok: false, error: '还没有配置笔记库，请先在设置里添加笔记库目录' });
  return API.notes.uploadImage(noteDir.value, 'qihang-work/收件箱/_draft.md', dataUrl);
}

// ========== 打开 / 关闭 ==========
function pickKind(k: CreateKind) {
  // 点的是自动判断的类型 → 回到自动；否则记为手动指定
  manualKind.value = k === autoKind.value ? null : k;
  folderPickerOpen.value = false;
  projectPickerOpen.value = false;
  error.value = '';
  savedMsg.value = '';
}

async function loadTodoFile() {
  try {
    const info = await API.noteTodo.info();
    todoFile.value = String(info?.file || '');
  } catch { todoFile.value = ''; }
}

watch(quickNoteOpen, async (open) => {
  if (!open) return;
  if (closeTimer) { window.clearTimeout(closeTimer); closeTimer = undefined; }
  content.value = quickNoteSeed.value || '';
  manualKind.value = null;
  // 从首页「记笔记：…」「事项：…」等入口转进来时按指定类型记录
  const forcedKind = quickNoteKind.value;
  if (forcedKind && forcedKind !== autoKind.value) manualKind.value = forcedKind;
  error.value = '';
  savedMsg.value = '';
  saving.value = false;
  noteDir.value = '';
  todoFile.value = '';
  noteFolder.value = '';
  folderPickerOpen.value = false;
  projectPickerOpen.value = false;
  folderQuery.value = '';
  folders.value = [];
  foldersLoaded.value = false;
  foldersLoading.value = false;
  workspaces.value = [];
  workWorkspaceId.value = null;
  loadingDir.value = true;
  try {
    const libs: any[] = (await API?.kb?.list?.()) || [];
    noteDir.value = String(libs[0]?.dir || '');
    if (!libs.length || !noteDir.value) {
      error.value = '还没有配置笔记库，请先在设置里添加笔记库目录';
    }
  } catch {
    error.value = '读取笔记库失败';
  } finally {
    loadingDir.value = false;
  }
  void loadTodoFile();
  void loadWorkspaces();
  await nextTick();
  const ta = document.querySelector('.qn-editor textarea') as HTMLTextAreaElement | null;
  if (ta) {
    ta.focus();
    const len = content.value.length;
    if (len) ta.setSelectionRange(len, len);
  }
});

function tryClose() {
  if (saving.value) return;
  if (!savedMsg.value && content.value.trim()) {
    if (!window.confirm('还有未保存的内容，确定关闭吗？')) return;
  }
  closeQuickNote();
}

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing) return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    if (canSave.value && !saving.value) void save();
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    if (folderPickerOpen.value || projectPickerOpen.value) {
      folderPickerOpen.value = false;
      projectPickerOpen.value = false;
      return;
    }
    tryClose();
  }
}

// ========== 保存 ==========
async function save() {
  if (!canSave.value || saving.value) return;
  error.value = '';
  savedMsg.value = '';
  saving.value = true;
  try {
    if (kind.value === 'note') await saveNote();
    else if (kind.value === 'todo') await saveTodo();
    else await saveWork();
  } catch (e: any) {
    error.value = e?.message || '保存失败';
  } finally {
    saving.value = false;
  }
}

function scheduleCloseAfterSaved() {
  if (closeTimer) window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(() => { closeTimer = undefined; closeQuickNote(); }, 1000);
}

async function saveNote() {
  if (!noteDir.value) throw new Error('还没有配置笔记库，请先在设置里添加笔记库目录');
  const titleText = noteTitle.value;
  const folder = noteFolderEffective.value;
  let body = noteBody.value;
  // 图片落在收件箱 _附件/：存到别的目录时把 ./_附件/ 改写成能指回收件箱的相对路径
  const prefix = attachmentPrefix(folder);
  if (prefix !== './_附件') body = body.replace(/\.\/_附件\//g, `${prefix}/`);
  const r = await API.notes.quickCapture(noteDir.value, {
    mode: 'note',
    title: titleText,
    content: body,
    folder,
  });
  if (!r?.ok) throw new Error(r?.error || '保存失败');
  const relPath = String(r.relPath || '');
  notifyQuickNoteSaved(relPath, 'modal');
  savedMsg.value = `已保存到 ${relPath}`;
  content.value = '';
  manualKind.value = null;
  noteFolder.value = '';
  folderPickerOpen.value = false;
  scheduleCloseAfterSaved();
}

async function saveTodo() {
  const todos = parsedTodos.value;
  if (!todos.length) throw new Error('没有可保存的待办');
  let okCount = 0;
  for (const t of todos) {
    const r = await API.noteTodo.add({ title: t.title, due: t.due, dueTime: t.dueTime });
    if (!r?.ok) throw new Error(r?.error || `保存待办失败：${t.title}`);
    okCount++;
  }
  savedMsg.value = `已添加 ${okCount} 条待办${todos.length === 1 ? '：' + todos[0].title : ''}`;
  content.value = '';
  manualKind.value = null;
  scheduleCloseAfterSaved();
}

async function saveWork() {
  const { title, goal } = workParsed.value;
  const item = await API.work.create({ title, goal, workspaceId: workWorkspaceId.value ?? null });
  if (!item || !item.id) throw new Error('创建工作项失败');
  savedMsg.value = `已创建工作项 #${item.id}：${title}`;
  content.value = '';
  manualKind.value = null;
  workWorkspaceId.value = null;
  scheduleCloseAfterSaved();
}

</script>

<style scoped>
.qn-mask {
  position: fixed;
  inset: 0;
  z-index: 340;
  background: rgba(15, 23, 42, 0.42);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 3vh 20px;
  backdrop-filter: blur(3px);
}
.qn-panel {
  width: min(1180px, 95vw);
  height: min(800px, 92vh);
  max-width: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 24px 64px -18px rgba(15, 23, 42, 0.45);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.qn-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 18px 12px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.qn-ic {
  width: 32px; height: 32px; border-radius: 9px;
  background: var(--primary-soft); color: var(--primary);
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.qn-head-main { flex: 1; min-width: 0; }
.qn-head-main b { display: block; font-size: 14.5px; color: var(--text-primary); }
.qn-head-main small { display: block; font-size: 11.5px; color: var(--text-muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qn-close {
  width: 28px; height: 28px; border: none; border-radius: 7px; background: transparent;
  color: var(--text-muted); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
  flex-shrink: 0;
}
.qn-close:hover { background: var(--hover); color: var(--text-primary); }

.qn-editor {
  flex: 1; min-height: 0; display: flex;
  background: var(--surface);
}
.qn-editor :deep(.md-editor) { flex: 1; min-height: 0; }
.qn-editor :deep(.md-toolbar) { padding: 6px 14px; }
.qn-editor :deep(.md-input) { padding: 14px 16px; }
.qn-editor :deep(.md-pane) { padding: 14px 18px; }

.qn-inline-label { font-size: 12px; color: var(--text-muted); white-space: nowrap; }
.qn-folder-btn, .qn-picker-btn { display: inline-flex; align-items: center; gap: 4px; max-width: 240px; }
.qn-picker-btn { max-width: 200px; }
.qn-folder-btn span, .qn-picker-btn span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.qn-folder-panel {
  position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 20;
  width: 360px; max-width: calc(100vw - 60px);
  background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
  box-shadow: 0 16px 40px -12px rgba(15, 23, 42, 0.35);
  padding: 8px;
  display: flex; flex-direction: column; gap: 6px;
}
.qn-project-panel { width: 300px; }
.qn-picker-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 2px 4px 0; font-size: 12px; font-weight: 600; color: var(--text-secondary);
}
.qn-picker-close {
  width: 22px; height: 22px; border: none; border-radius: 5px; background: transparent;
  color: var(--text-muted); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
}
.qn-picker-close:hover { background: var(--hover); color: var(--text-primary); }
.qn-folder-search {
  width: 100%; height: 32px; padding: 0 9px; box-sizing: border-box;
  border: 1px solid var(--border); border-radius: 7px; background: var(--surface);
  color: var(--text-primary); font-size: 12.5px; outline: none;
}
.qn-folder-search:focus { border-color: var(--primary); box-shadow: 0 0 0 2px rgba(var(--primary-rgb), 0.12); }
.qn-folder-list {
  max-height: 240px; overflow-y: auto; display: flex; flex-direction: column; gap: 1px;
  padding-right: 2px;
}
.qn-folder-item {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0;
  width: 100%; min-height: 30px; box-sizing: border-box;
  text-align: left; padding: 6px 8px; border: none; border-radius: 7px;
  background: transparent; color: var(--text-secondary);
  font-size: 12.5px; line-height: 1.35; cursor: pointer;
}
.qn-folder-item:hover { background: var(--hover); color: var(--text-primary); }
.qn-folder-item.on { background: var(--primary-soft); color: var(--primary); font-weight: 600; }
.qn-folder-item > svg { flex-shrink: 0; }
.qn-folder-name {
  display: inline-flex; align-items: center; gap: 4px; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.qn-folder-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; text-align: left; }
.qn-folder-sub {
  font-size: 11px; font-weight: 400; color: var(--text-muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.qn-folder-item.qn-folder-custom { color: var(--primary); border-top: 1px dashed var(--border); border-radius: 0 0 7px 7px; }
.qn-folder-empty { padding: 10px 8px; font-size: 12px; color: var(--text-muted); text-align: center; }

.qn-notice {
  display: flex; align-items: center; gap: 6px; margin: 8px 16px 0; padding: 7px 10px;
  border-radius: 8px; font-size: 12.5px; flex-shrink: 0;
}
.qn-saved { background: rgba(16, 185, 129, 0.1); color: #059669; }
.qn-error { background: rgba(239, 68, 68, 0.08); color: #dc2626; }

.qn-foot {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 16px; border-top: 1px solid var(--border); flex-shrink: 0;
}
.qn-foot-info { display: flex; align-items: center; gap: 10px; min-width: 0; }
.qn-hint { font-size: 11.5px; color: var(--text-muted); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.qn-target {
  margin-left: auto; flex-shrink: 0; max-width: 46%;
  font-size: 11.5px; color: var(--text-secondary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.qn-foot-actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.qn-saveas {
  display: inline-flex; align-items: center; gap: 4px; padding: 3px;
  background: var(--bg-main); border-radius: 9px;
}
.qn-saveas-label { font-size: 11.5px; color: var(--text-muted); padding: 0 4px 0 6px; flex-shrink: 0; }
.qn-kind-chip {
  display: inline-flex; align-items: center; gap: 4px;
  height: 28px; padding: 0 10px; border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: var(--text-secondary); font-size: 12.5px; cursor: pointer;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}
.qn-kind-chip:hover { color: var(--text-primary); background: var(--hover); }
.qn-kind-chip.on {
  background: var(--surface); color: var(--primary); font-weight: 600;
  border-color: var(--border); box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
}
.qn-actions { position: relative; display: flex; align-items: center; gap: 6px; margin-left: auto; }
.qn-actions .btn { padding: 6px 12px; font-size: 12.5px; }
.qn-actions .qn-folder-btn, .qn-actions .qn-picker-btn { padding: 0 10px; height: 28px; }

@media (max-width: 760px) {
  .qn-mask { padding: 12px; }
  .qn-panel { width: 100%; height: 94vh; }
  .qn-target { display: none; }
  .qn-kind-chip span { display: none; }
  .qn-kind-chip { padding: 0 8px; }
}
</style>
