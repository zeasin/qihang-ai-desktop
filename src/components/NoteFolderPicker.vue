<!--
  NoteFolderPicker —— 笔记保存目录选择器（可折叠目录树）
  读取笔记库里的普通目录（不含 qihang-work），默认折叠、当前所选目录的祖先自动展开；
  搜索时平铺显示匹配的完整相对路径，也可直接输入不存在的相对路径作为新目录。
-->
<template>
  <div class="nfp">
    <div class="nfp-head">
      <span>{{ title }}</span>
      <button type="button" class="nfp-close" title="关闭" @click="emit('close')"><AppIcon name="x" :size="12" /></button>
    </div>
    <input
      v-model="query"
      class="nfp-search"
      type="text"
      placeholder="筛选目录，或直接输入相对路径，如 工作/灵感"
      spellcheck="false"
    >
    <div class="nfp-list">
      <div v-if="loading" class="nfp-empty">读取笔记库目录…</div>
      <template v-else>
        <button
          type="button"
          class="nfp-item"
          :class="{ on: !model }"
          title="笔记库根目录（默认）"
          @click="choose('')"
        >
          <span class="nfp-name"><AppIcon name="folder" :size="12" /> 笔记库根目录（默认）</span>
          <AppIcon v-if="!model" name="check" :size="13" />
        </button>
        <div
          v-for="r in rows"
          :key="r.key"
          class="nfp-row"
          :style="{ paddingLeft: (8 + Math.min(r.depth, 6) * 14) + 'px' }"
        >
          <button
            v-if="r.hasChildren"
            type="button"
            class="nfp-caret"
            :title="r.expanded ? '折叠子目录' : '展开子目录'"
            :aria-label="r.expanded ? '折叠子目录' : '展开子目录'"
            :aria-expanded="r.expanded"
            @click.stop="toggleExpand(r.rel)"
          >
            <AppIcon :name="r.expanded ? 'chevron-down' : 'chevron-right'" :size="12" />
          </button>
          <span v-else class="nfp-caret-gap"></span>
          <button
            type="button"
            class="nfp-item"
            :class="{ on: model === r.rel }"
            :title="r.rel"
            @click="choose(r.rel)"
          >
            <span class="nfp-name">
              <AppIcon :name="r.hasChildren && r.expanded ? 'folder-open' : 'folder'" :size="12" /> {{ r.name }}
            </span>
            <AppIcon v-if="model === r.rel" name="check" :size="13" />
          </button>
        </div>
        <button
          v-if="customFolder"
          type="button"
          class="nfp-item nfp-custom"
          @click="choose(customFolder)"
        >
          <span class="nfp-name">使用目录：{{ customFolder }}</span>
        </button>
        <div v-if="query.trim() && !filtered.length && !customFolder" class="nfp-empty">没有匹配的目录</div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import AppIcon from '@/components/AppIcon.vue';

const API = window.electronAPI;
const props = withDefaults(defineProps<{ dir: string; model?: string; title?: string }>(), {
  model: '',
  title: '选择笔记保存目录',
});
const emit = defineEmits<{ (e: 'select', folder: string): void; (e: 'close'): void }>();

const query = ref('');
const folders = ref<string[]>([]);
const loaded = ref(false);
const loading = ref(false);
const expanded = ref<Set<string>>(new Set());

function normFolder(raw: string): string {
  return String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/').trim();
}
function isValidFolder(f: string): boolean {
  return f.split('/').every((seg) => !!seg && seg !== '.' && seg !== '..');
}
const filtered = computed(() => {
  const q = normFolder(query.value).toLowerCase();
  const list = (folders.value || []).filter((f) => f !== 'qihang-work' && !f.startsWith('qihang-work/'));
  if (!q) return list;
  return list.filter((f) => f.toLowerCase().includes(q));
});
const customFolder = computed(() => {
  const norm = normFolder(query.value);
  if (!norm || !isValidFolder(norm)) return '';
  if (folders.value.includes(norm)) return '';
  if (norm === 'qihang-work' || norm.startsWith('qihang-work/')) return '';
  return norm;
});

async function loadFolders() {
  if (!props.dir || loading.value || loaded.value) return;
  loading.value = true;
  try {
    const out: string[] = [];
    async function walk(abs: string, rel: string, depth: number) {
      if (depth > 5 || out.length > 400) return;
      let children: any[] = [];
      try { children = (await API.notes.treeChildren(abs)) || []; } catch { children = []; }
      for (const c of children) {
        if (c && c.type === 'folder' && c.name && !String(c.name).startsWith('.')) {
          const r = rel ? `${rel}/${c.name}` : String(c.name);
          // qihang-work 是应用维护的系统目录（只读），不作为笔记保存目录
          if (r === 'qihang-work' || r.startsWith('qihang-work/')) continue;
          out.push(r);
          await walk(String(c.path || ''), r, depth + 1);
        }
      }
    }
    await walk(props.dir, '', 0);
    folders.value = out;
    loaded.value = true;
    expandAncestorsOf(props.model);
  } finally {
    loading.value = false;
  }
}

interface FolderNode { rel: string; name: string; children: FolderNode[] }
interface FolderRow { key: string; rel: string; name: string; depth: number; hasChildren: boolean; expanded: boolean }
const folderTree = computed<FolderNode[]>(() => {
  const roots: FolderNode[] = [];
  const map = new Map<string, FolderNode>();
  for (const f of folders.value || []) {
    const parts = f.split('/').filter(Boolean);
    let siblings = roots;
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      let node = map.get(acc);
      if (!node) {
        node = { rel: acc, name: part, children: [] };
        map.set(acc, node);
        siblings.push(node);
      }
      siblings = node.children;
    }
  }
  return roots;
});

function toggleExpand(rel: string) {
  const next = new Set(expanded.value);
  if (next.has(rel)) next.delete(rel); else next.add(rel);
  expanded.value = next;
}
function expandAncestorsOf(rel: string) {
  const parts = normFolder(rel).split('/').filter(Boolean);
  if (parts.length <= 1) return;
  const next = new Set(expanded.value);
  for (let i = 1; i < parts.length; i++) next.add(parts.slice(0, i).join('/'));
  expanded.value = next;
}

/** 树展平为可见行；搜索时平铺显示匹配的完整路径 */
const rows = computed<FolderRow[]>(() => {
  const q = normFolder(query.value);
  if (q) {
    return filtered.value.map((f) => ({ key: f, rel: f, name: f, depth: 0, hasChildren: false, expanded: false }));
  }
  const out: FolderRow[] = [];
  const walk = (nodes: FolderNode[], depth: number) => {
    for (const n of nodes) {
      const hasChildren = n.children.length > 0;
      const isOpen = hasChildren && expanded.value.has(n.rel);
      out.push({ key: n.rel, rel: n.rel, name: n.name, depth, hasChildren, expanded: isOpen });
      if (isOpen) walk(n.children, depth + 1);
    }
  };
  walk(folderTree.value, 0);
  return out;
});

function choose(raw: string) {
  const norm = normFolder(raw);
  if (norm && !isValidFolder(norm)) return;
  emit('select', norm === 'qihang-work' || norm.startsWith('qihang-work/') ? '' : norm);
}

watch(() => props.dir, (dir) => {
  folders.value = [];
  loaded.value = false;
  loading.value = false;
  expanded.value = new Set();
  query.value = '';
  if (dir) void loadFolders();
}, { immediate: true });

watch(() => props.model, (m) => { if (m) expandAncestorsOf(m); });
</script>

<style scoped>
.nfp { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.nfp-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 2px 4px 0; font-size: 12px; font-weight: 600; color: var(--text-secondary);
}
.nfp-close {
  width: 22px; height: 22px; border: none; border-radius: 5px; background: transparent;
  color: var(--text-muted); cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
}
.nfp-close:hover { background: var(--hover); color: var(--text-primary); }
.nfp-search {
  width: 100%; height: 32px; padding: 0 9px; box-sizing: border-box;
  border: 1px solid var(--border); border-radius: 7px; background: var(--surface);
  color: var(--text-primary); font-size: 12.5px; outline: none;
}
.nfp-search:focus { border-color: var(--primary); box-shadow: 0 0 0 2px rgba(var(--primary-rgb), 0.12); }
.nfp-list {
  max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 1px;
  padding-right: 2px;
}
.nfp-row { display: flex; align-items: center; gap: 2px; flex-shrink: 0; padding-right: 2px; box-sizing: border-box; }
.nfp-caret {
  flex-shrink: 0; width: 20px; height: 26px; padding: 0; border: none; border-radius: 5px;
  background: transparent; color: var(--text-muted); cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
}
.nfp-caret:hover { background: var(--hover); color: var(--text-primary); }
.nfp-caret-gap { flex-shrink: 0; width: 20px; height: 26px; }
.nfp-row .nfp-item { flex: 1; min-width: 0; padding-left: 4px; }
.nfp-item {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0;
  width: 100%; min-height: 30px; box-sizing: border-box;
  text-align: left; padding: 6px 8px; border: none; border-radius: 7px;
  background: transparent; color: var(--text-secondary);
  font-size: 12.5px; line-height: 1.35; cursor: pointer;
}
.nfp-item:hover { background: var(--hover); color: var(--text-primary); }
.nfp-item.on { background: var(--primary-soft); color: var(--primary); font-weight: 600; }
.nfp-item > svg { flex-shrink: 0; }
.nfp-name {
  display: inline-flex; align-items: center; gap: 4px; min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.nfp-item.nfp-custom { color: var(--primary); border-top: 1px dashed var(--border); border-radius: 0 0 7px 7px; }
.nfp-empty { padding: 10px 8px; font-size: 12px; color: var(--text-muted); text-align: center; }
</style>
