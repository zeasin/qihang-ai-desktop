<!--
  CommandPalette —— 全局命令面板（Ctrl+K / 侧栏搜索入口）
  一个入口找页面、找笔记、找会话、找工作区，或直接发起 AI 速查。
  历史类页面不占主导航，需要时从这里跳。
-->
<template>
  <Teleport to="body">
    <div v-if="commandPaletteOpen" class="cp-mask" @mousedown.self="close">
      <div class="cp-panel" role="dialog" aria-label="全局入口">
        <div class="cp-input-row">
          <AppIcon name="search" :size="17" class="cp-input-ic" />
          <input
            ref="inputEl"
            v-model="query"
            class="cp-input"
            type="text"
            spellcheck="false"
            placeholder="搜索页面、笔记、会话、工作区，或直接问 AI…"
            @keydown="onKeydown"
          />
          <span v-if="searching" class="cp-spin"><AppIcon name="loader" :size="14" /></span>
          <button v-else-if="query" class="cp-clear" title="清空" @click="query = ''"><AppIcon name="x" :size="14" /></button>
          <kbd class="cp-kbd">Esc</kbd>
        </div>

        <div ref="listEl" class="cp-list">
          <!-- 页面 / 动作 -->
          <section v-if="navHits.length" class="cp-sec">
            <div class="cp-sec-title">{{ query ? '页面与动作' : '去哪里' }}</div>
            <button
              v-for="e in navHits"
              :key="e.key"
              class="cp-row"
              :class="{ on: activeKey === e.key }"
              type="button"
              @mousemove="activeKey = e.key"
              @click="go(e)"
            >
              <span class="cp-row-ic"><AppIcon :name="e.icon" :size="15" /></span>
              <span class="cp-row-main">
                <b>{{ e.label }}</b>
                <small v-if="e.sub">{{ e.sub }}</small>
              </span>
              <span v-if="e.hint" class="cp-row-hint">{{ e.hint }}</span>
              <AppIcon name="arrow-right" :size="13" class="cp-row-go" />
            </button>
          </section>

          <!-- 有查询词：搜工作区 / 笔记 / 会话 / 轮次 -->
          <template v-if="q">
            <div v-if="q && !searching && searched && !hasResults" class="cp-empty">
              <AppIcon name="circle-help" :size="16" />
              <span>本地没有直接匹配，试试用 AI 速查</span>
            </div>

            <section v-if="projectHits.length" class="cp-sec">
              <div class="cp-sec-title"><AppIcon name="folder" :size="12" />Coding 工作区</div>
              <button
                v-for="e in projectHits"
                :key="e.key"
                class="cp-row"
                :class="{ on: activeKey === e.key }"
                type="button"
                @mousemove="activeKey = e.key"
                @click="go(e)"
              >
                <span class="cp-row-ic proj"><AppIcon name="folder" :size="15" /></span>
                <span class="cp-row-main">
                  <b>{{ e.label }}</b>
                  <small>{{ e.sub }}</small>
                </span>
                <span v-if="e.hint" class="cp-row-hint">{{ e.hint }}</span>
                <AppIcon name="arrow-right" :size="13" class="cp-row-go" />
              </button>
            </section>

            <section v-if="noteHits.length" class="cp-sec">
              <div class="cp-sec-title"><AppIcon name="library" :size="12" />笔记 / 摘要 / 项目记录</div>
              <button
                v-for="e in noteHits"
                :key="e.key"
                class="cp-row tall"
                :class="{ on: activeKey === e.key }"
                type="button"
                @mousemove="activeKey = e.key"
                @click="go(e)"
              >
                <span class="cp-row-ic note"><AppIcon name="book-open" :size="15" /></span>
                <span class="cp-row-main">
                  <b>{{ e.label }}</b>
                  <small class="cp-snippet" v-html="e.snippet"></small>
                </span>
                <span v-if="e.hint" class="cp-row-hint">{{ e.hint }}</span>
              </button>
            </section>

            <section v-if="sessionHits.length" class="cp-sec">
              <div class="cp-sec-title"><AppIcon name="message-square" :size="12" />AI 会话</div>
              <button
                v-for="e in sessionHits"
                :key="e.key"
                class="cp-row tall"
                :class="{ on: activeKey === e.key }"
                type="button"
                @mousemove="activeKey = e.key"
                @click="go(e)"
              >
                <span class="cp-row-ic sess"><AppIcon name="message-square" :size="15" /></span>
                <span class="cp-row-main">
                  <b>{{ e.label }}</b>
                  <small class="cp-snippet" v-html="e.snippet"></small>
                </span>
                <span v-if="e.hint" class="cp-row-hint">{{ e.hint }}</span>
              </button>
            </section>

            <section v-if="roundHits.length" class="cp-sec">
              <div class="cp-sec-title"><AppIcon name="zap" :size="12" />轮次定稿</div>
              <button
                v-for="e in roundHits"
                :key="e.key"
                class="cp-row tall"
                :class="{ on: activeKey === e.key }"
                type="button"
                @mousemove="activeKey = e.key"
                @click="go(e)"
              >
                <span class="cp-row-ic round"><AppIcon name="zap" :size="15" /></span>
                <span class="cp-row-main">
                  <b>{{ e.label }}</b>
                  <small class="cp-snippet" v-html="e.snippet"></small>
                </span>
                <span v-if="e.hint" class="cp-row-hint">{{ e.hint }}</span>
              </button>
            </section>

            <!-- 直接把问题交给 AI 速查（没有本地结果时默认选中它） -->
            <button
              v-if="askEntry"
              class="cp-row cp-ask"
              :class="{ on: activeKey === askEntry.key }"
              type="button"
              @mousemove="activeKey = askEntry.key"
              @click="go(askEntry)"
            >
              <span class="cp-row-ic ask"><AppIcon name="sparkles" :size="15" /></span>
              <span class="cp-row-main">
                <b>{{ askEntry.label }}</b>
                <small>{{ askEntry.sub }}</small>
              </span>
              <AppIcon name="arrow-right" :size="13" class="cp-row-go" />
            </button>
          </template>
        </div>

        <div class="cp-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 打开</span>
          <span><kbd>Ctrl</kbd>+<kbd>K</kbd> 唤起</span>
          <span class="cp-foot-right">未找到？直接回车让 AI 速查</span>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import { closeCommandPalette, commandPaletteOpen, commandPaletteSeed } from '@/composables/command-palette';
import { openQuickNote } from '@/composables/quick-note';
import { SHOW_TICKETS } from '@/composables/features';

const API: any = typeof window !== 'undefined' ? (window as any).electronAPI : null;
const router = useRouter();

interface Entry {
  key: string;
  kind: 'nav' | 'action' | 'project' | 'note' | 'session' | 'round' | 'ask';
  label: string;
  sub?: string;
  hint?: string;
  icon?: string;
  snippet?: string;
  path?: string;
  query?: Record<string, string>;
  run?: () => void;
}

const query = ref('');
const inputEl = ref<HTMLInputElement | null>(null);
const listEl = ref<HTMLElement | null>(null);
const activeKey = ref('');
const searching = ref(false);
const searched = ref(false);
const workspaces = ref<any[]>([]);
const results = ref<{ notes: any[]; sessions: any[]; rounds: any[] }>({ notes: [], sessions: [], rounds: [] });
let searchTimer: number | undefined;
let searchSeq = 0;

const NAV: Entry[] = [
  { key: 'nav:today', kind: 'nav', label: '首页', sub: '快速入口 · 昨日简报 · 统一输入', icon: 'calendar', path: '/overview' },
  { key: 'nav:brief', kind: 'nav', label: '昨日简报', sub: '首页弹层 · 昨天干了什么', icon: 'history', path: '/overview', query: { open: 'brief' } },
  { key: 'action:quick-note', kind: 'action', label: '快速记笔记', sub: '追加到今日收件箱，不打断当前工作', icon: 'square-pen', hint: 'Ctrl Shift N', run: () => openQuickNote() },
  { key: 'nav:chat', kind: 'nav', label: '对话', sub: '工作区问答 / 笔记库对话', icon: 'workflow', path: '/chat' },
  { key: 'nav:new', kind: 'nav', label: '新建对话', sub: '开一个新会话', icon: 'plus', path: '/new', hint: 'Ctrl N' },
  SHOW_TICKETS
    ? { key: 'nav:items', kind: 'nav', label: '工单与审批', sub: '工单 · 审批', icon: 'list-checks', path: '/items' }
    : { key: 'nav:items', kind: 'nav', label: '审批', sub: '智能体权限审批：待审批与最近已处理', icon: 'list-checks', path: '/items', query: { section: 'approvals' } },
  { key: 'nav:todos', kind: 'nav', label: '待办清单', sub: '笔记库待办 / 循环待办（Markdown 复选框）', icon: 'check-square', path: '/todos' },
  { key: 'nav:work', kind: 'nav', label: '工作项', sub: '一件事的卷宗：资料、单据与开发', icon: 'link', path: '/work' },
  { key: 'nav:project', kind: 'nav', label: 'Coding 工作区', sub: '本地代码目录 · 直接开发', icon: 'folder', path: '/project' },
  { key: 'nav:notes', kind: 'nav', label: '笔记', sub: '浏览、编辑与管理笔记 · 快速记笔记', icon: 'book-open', path: '/notes' },
  { key: 'nav:archive', kind: 'nav', label: '档案', sub: 'AI 会话 + 项目记录', icon: 'archive', path: '/knowledge/sessions' },
  { key: 'nav:radar', kind: 'nav', label: '雷达', sub: '本机 AI 工具动态与用量', icon: 'radar', path: '/radar' },
  { key: 'nav:query', kind: 'nav', label: '速查', sub: '完整检索与 AI 问答页', icon: 'search', path: '/query' },
  { key: 'nav:sources', kind: 'nav', label: 'MCP 数据源', sub: '数据源配置与域浏览', icon: 'network', path: '/sources' },
  { key: 'nav:config', kind: 'nav', label: '设置', sub: '模型 · 服务 · 移动端', icon: 'settings', path: '/config' },
  { key: 'nav:log', kind: 'nav', label: '运行日志', sub: '后台服务日志', icon: 'terminal', path: '/log' },
  { key: 'nav:help', kind: 'nav', label: '帮助', sub: '使用说明', icon: 'circle-help', path: '/help' },
];

function hl(text: string, q: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const raw = esc(String(text || ''));
  if (!q) return raw;
  const words = q.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return raw;
  return raw.replace(new RegExp(`(${words.join('|')})`, 'gi'), '<mark>$1</mark>');
}

const q = computed(() => query.value.trim());
const qLower = computed(() => q.value.toLowerCase());

const toolLabel = (t: string) => ({
  'claude-code': 'Claude Code', codex: 'Codex', zcode: 'ZCode', qoder: 'Qoder', trae: 'Trae',
  opencode: 'OpenCode', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
} as Record<string, string>)[String(t || '').toLowerCase()] || String(t || '');

function shortDir(p: string): string {
  const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.slice(-2).join('/');
}

function noteWhere(rel: string): string {
  const r = String(rel || '').replace(/\\/g, '/');
  const i = r.lastIndexOf('/');
  return i > 0 ? r.slice(0, i) : '';
}

const navHits = computed<Entry[]>(() => {
  if (!qLower.value) return NAV;
  return NAV.filter((e) => `${e.label} ${e.sub || ''}`.toLowerCase().includes(qLower.value));
});

const projectHits = computed<Entry[]>(() => {
  if (!qLower.value) return [];
  return workspaces.value
    .filter((w) => {
      const hay = `${w.name || ''} ${(w.aliases || []).join(' ')} ${w.description || ''} ${(w.dirs || []).join(' ')}`.toLowerCase();
      return hay.includes(qLower.value);
    })
    .slice(0, 4)
    .map((w) => ({
      key: 'project:' + w.id,
      kind: 'project' as const,
      label: String(w.name || '工作区 ' + w.id),
      sub: (w.dirs || w.localDirs || [])[0] || '未绑定目录',
      hint: SHOW_TICKETS && w.openTickets ? `${w.openTickets} 个未结工单` : w.running ? '有运行中会话' : '',
      path: `/project/${w.id}`,
    }));
});

const noteHits = computed<Entry[]>(() =>
  results.value.notes.slice(0, 5).map((n) => ({
    key: 'note:' + n.rel,
    kind: 'note' as const,
    label: String(n.title || n.rel || '（无标题）'),
    snippet: hl(String(n.snippet || '').replace(/\s+/g, ' ').slice(0, 120), q.value),
    hint: noteWhere(n.rel),
    path: '/notes',
    query: { file: n.rel },
  }))
);

const sessionHits = computed<Entry[]>(() =>
  results.value.sessions.slice(0, 4).map((s) => ({
    key: 'session:' + s.tool + '/' + s.sessionId,
    kind: 'session' as const,
    label: String(s.title || '（无标题）'),
    snippet: hl(String(s.snippet || '').replace(/\s+/g, ' ').slice(0, 120), q.value),
    hint: toolLabel(s.tool) + (s.projectDir ? ' · ' + shortDir(s.projectDir) : ''),
    path: `/radar/session/${encodeURIComponent(s.tool)}/${encodeURIComponent(s.sessionId)}`,
  }))
);

const roundHits = computed<Entry[]>(() =>
  results.value.rounds.slice(0, 3).map((r) => ({
    key: 'round:' + r.tool + '/' + r.sessionId + '/' + r.roundNo,
    kind: 'round' as const,
    label: String(r.title || '（无标题）'),
    snippet: hl(String(r.summary || r.snippet || '').replace(/\s+/g, ' ').slice(0, 120), q.value),
    hint: `${toolLabel(r.tool)} · 第 ${r.roundNo} 轮`,
    path: `/radar/session/${encodeURIComponent(r.tool)}/${encodeURIComponent(r.sessionId)}`,
  }))
);

const askEntry = computed<Entry | null>(() => {
  if (!q.value) return null;
  return { key: 'ask', kind: 'ask', label: `用 AI 速查：${q.value}`, sub: '检索笔记与 AI 会话并汇总回答', icon: 'sparkles' };
});

/** 扁平化的可回车列表，顺序与渲染一致 */
const flat = computed<Entry[]>(() => {
  const out: Entry[] = [...navHits.value];
  if (q.value) out.push(...projectHits.value, ...noteHits.value, ...sessionHits.value, ...roundHits.value);
  if (askEntry.value) out.push(askEntry.value);
  return out;
});

const hasResults = computed(() =>
  projectHits.value.length + noteHits.value.length + sessionHits.value.length + roundHits.value.length > 0
);

watch(flat, (list) => {
  if (!list.some((e) => e.key === activeKey.value)) {
    activeKey.value = list[0]?.key || '';
  }
});

watch(commandPaletteOpen, async (open) => {
  if (open) {
    query.value = commandPaletteSeed.value || '';
    await nextTick();
    inputEl.value?.focus();
    inputEl.value?.select();
    loadWorkspaces();
    if (q.value) scheduleSearch(true);
  } else {
    results.value = { notes: [], sessions: [], rounds: [] };
    searched.value = false;
    searching.value = false;
  }
});

watch(query, () => {
  if (!commandPaletteOpen.value) return;
  scheduleSearch(false);
});

function scheduleSearch(immediate: boolean) {
  if (searchTimer) window.clearTimeout(searchTimer);
  const text = q.value;
  if (!text) {
    results.value = { notes: [], sessions: [], rounds: [] };
    searched.value = false;
    searching.value = false;
    return;
  }
  searching.value = true;
  const run = () => doSearch(text);
  if (immediate) run();
  else searchTimer = window.setTimeout(run, 220);
}

async function doSearch(text: string) {
  const seq = ++searchSeq;
  try {
    const r: any = await API?.knowledge?.search?.(text);
    if (seq !== searchSeq) return;
    results.value = {
      notes: Array.isArray(r?.notes) ? r.notes : [],
      sessions: Array.isArray(r?.sessions) ? r.sessions : [],
      rounds: Array.isArray(r?.rounds) ? r.rounds : [],
    };
  } catch {
    if (seq !== searchSeq) return;
    results.value = { notes: [], sessions: [], rounds: [] };
  } finally {
    if (seq === searchSeq) {
      searching.value = false;
      searched.value = true;
      // 搜索中默认选中「用 AI 速查」；结果回来后改选第一条本地结果，回车优先打开命中项
      await nextTick();
      if (activeKey.value === 'ask' && flat.value.length > 1) {
        activeKey.value = flat.value[0].key;
      }
    }
  }
}

async function loadWorkspaces() {
  try {
    const res = await API?.project?.workspaces?.();
    const list = Array.isArray(res?.workspaces) ? res.workspaces : (Array.isArray(res) ? res : []);
    workspaces.value = list;
  } catch {
    workspaces.value = [];
  }
}

function go(e: Entry) {
  closeCommandPalette();
  if (e.kind === 'ask') {
    router.push({ path: '/query', query: { q: q.value } });
    return;
  }
  if (e.run) {
    e.run();
    return;
  }
  if (e.path) {
    router.push(e.query ? { path: e.path, query: e.query } : { path: e.path });
  }
}

function onKeydown(ev: KeyboardEvent) {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    close();
    return;
  }
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    ev.preventDefault();
    const list = flat.value;
    if (!list.length) return;
    const idx = list.findIndex((e) => e.key === activeKey.value);
    const next = ev.key === 'ArrowDown'
      ? (idx + 1 + list.length) % list.length
      : (idx - 1 + list.length) % list.length;
    activeKey.value = list[next].key;
    nextTick(() => {
      const el = listEl.value?.querySelector('.cp-row.on') as HTMLElement | null;
      el?.scrollIntoView({ block: 'nearest' });
    });
    return;
  }
  if (ev.key === 'Enter') {
    ev.preventDefault();
    const target = flat.value.find((e) => e.key === activeKey.value) || flat.value[0];
    if (target) go(target);
  }
}

function close() {
  closeCommandPalette();
}

function onGlobalKeydown(ev: KeyboardEvent) {
  if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && (ev.key === 'k' || ev.key === 'K')) {
    ev.preventDefault();
    if (commandPaletteOpen.value) closeCommandPalette();
    else {
      commandPaletteSeed.value = '';
      commandPaletteOpen.value = true;
    }
  }
}

onMounted(() => {
  document.addEventListener('keydown', onGlobalKeydown);
  loadWorkspaces();
});

onUnmounted(() => {
  document.removeEventListener('keydown', onGlobalKeydown);
  if (searchTimer) window.clearTimeout(searchTimer);
});
</script>

<style scoped>
.cp-mask {
  position: fixed;
  inset: 0;
  z-index: 320;
  background: rgba(15, 23, 42, 0.32);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 11vh 20px 20px;
  backdrop-filter: blur(3px);
}
.cp-panel {
  width: 640px;
  max-width: 100%;
  max-height: min(620px, 76vh);
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16px;
  box-shadow: 0 24px 64px rgba(15, 23, 42, 0.28);
  overflow: hidden;
}
.cp-input-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 13px 15px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.cp-input-ic { color: var(--primary); flex-shrink: 0; }
.cp-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: 15px;
}
.cp-input::placeholder { color: var(--text-muted); }
.cp-clear {
  border: none;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
  display: flex;
  padding: 2px;
}
.cp-clear:hover { color: var(--text-primary); }
.cp-spin { display: inline-flex; color: var(--text-muted); animation: cp-spin 0.9s linear infinite; }
@keyframes cp-spin { to { transform: rotate(360deg); } }
.cp-kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-muted);
  background: var(--bg-main);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 1px 5px;
}
.cp-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px;
}
.cp-sec { margin-bottom: 6px; }
.cp-sec-title {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 7px 9px 4px;
  font-size: 11px;
  color: var(--text-muted);
  letter-spacing: 0.02em;
}
.cp-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 9px;
  border: none;
  border-radius: 9px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.cp-row.on { background: var(--primary-soft); }
.cp-row-ic {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: var(--bg-main);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.cp-row.on .cp-row-ic { color: var(--primary); border-color: transparent; background: rgba(255, 255, 255, 0.55); }
.cp-row-ic.proj { color: var(--primary); }
.cp-row-ic.note { color: var(--warning); }
.cp-row-ic.sess { color: #4f7cff; }
.cp-row-ic.round { color: #a855f7; }
.cp-row-ic.ask { color: var(--primary); }
.cp-ask {
  margin-top: 6px;
  background: var(--primary-soft);
  border: 1px solid rgba(var(--primary-rgb), 0.18);
}
.cp-ask .cp-row-main b { color: var(--primary); font-weight: 600; }
.cp-ask.on { background: rgba(var(--primary-rgb), 0.18); }
.cp-ask .cp-row-go { color: var(--primary); }
.cp-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.cp-row-main b {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-row.on .cp-row-main b { color: var(--primary); font-weight: 600; }
.cp-row-main small {
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-snippet { display: block; line-height: 1.45; }
.cp-snippet :deep(mark), .cp-row-main :deep(mark) {
  background: rgba(47, 140, 116, 0.16);
  color: inherit;
  border-radius: 3px;
  padding: 0 1px;
}
.cp-row-hint {
  flex-shrink: 0;
  max-width: 150px;
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-row-go { color: transparent; flex-shrink: 0; }
.cp-row.on .cp-row-go { color: var(--primary); }
.cp-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  padding: 16px 10px;
  font-size: 12.5px;
  color: var(--text-muted);
}
.cp-foot {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg-main);
  font-size: 11px;
  color: var(--text-muted);
  flex-shrink: 0;
}
.cp-foot kbd {
  font-family: var(--font-mono);
  font-size: 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 0 4px;
  margin-right: 2px;
  background: var(--surface);
}
.cp-foot-right { margin-left: auto; }
</style>
