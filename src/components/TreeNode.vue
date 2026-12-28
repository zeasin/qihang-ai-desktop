<template>
  <div class="tree-node">
    <div
      class="tree-row"
      :class="{ active: isActive, 'is-folder': node.type === 'folder' }"
      :style="{ paddingLeft: 12 + depth * 16 + 'px' }"
      @click="handleClick"
    >
      <span v-if="node.type === 'folder'" class="toggle" @click.stop="toggle">
        {{ expanded ? '▼' : '▶' }}
      </span>
      <span v-else class="toggle-placeholder"></span>
      <span class="icon">{{ node.type === 'folder' ? (expanded ? '📂' : '📁') : '📄' }}</span>
      <span class="name" :title="node.name">{{ node.name }}</span>
      <button class="tree-more" type="button" title="更多操作" @click.stop="onMenuClick">⋯</button>
    </div>
    <div v-if="node.type === 'folder' && expanded" class="tree-children">
      <div v-if="loading" class="loading-row">
        <span class="loading-spinner"></span>
        <span>加载中...</span>
      </div>
      <div v-else-if="children.length === 0" class="loading-row empty-row">
        <span>空文件夹</span>
      </div>
      <TreeNode
        v-for="child in children"
        v-else
        :key="child.path"
        :node="child"
        :depth="depth + 1"
        :kb-id="kbId"
        :active-path="activePath"
        @select="(n: TreeNode) => emit('select', n)"
        @menu="(n: TreeNode, ev: MouseEvent) => emit('menu', n, ev)"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';

const props = defineProps<{
  node: TreeNode;
  depth: number;
  kbId?: string;
  /** 当前选中项的路径（相对或绝对均可，按结尾匹配） */
  activePath?: string;
}>();

const emit = defineEmits<{
  select: [node: TreeNode];
  menu: [node: TreeNode, ev: MouseEvent];
}>();

const expanded = ref(false);
const children = ref<TreeNode[]>([]);
const loaded = ref(false);
const loading = ref(false);

const isActive = computed(() => {
  const ap = String(props.activePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const np = String(props.node.path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!ap || !np) return false;
  return np === ap || np.endsWith('/' + ap);
});

function onMenuClick(ev: MouseEvent) {
  emit('menu', props.node, ev);
}

async function loadChildren() {
  if (loaded.value) return;
  if (props.node.type !== 'folder') return;
  loading.value = true;
  try {
    children.value = await (window as any).electronAPI?.notes?.treeChildren(props.node.path) || [];
    loaded.value = true;
  } catch (e) {
    console.warn('加载子目录失败:', e);
  }
  loading.value = false;
}

async function toggle() {
  if (!expanded.value) {
    await loadChildren();
  }
  expanded.value = !expanded.value;
}

function handleClick() {
  if (props.node.type === 'folder') {
    toggle();
  }
  emit('select', props.node);
}
</script>

<style scoped>
.tree-node {
  user-select: none;
}

.tree-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 8px;
  cursor: pointer;
  font-size: 13px;
  border-radius: 4px;
  margin: 0 4px;
  white-space: nowrap;
  overflow: hidden;
  transition: background 0.1s;
}
.tree-row:hover {
  background: var(--hover);
}
.tree-row.active {
  background: rgba(var(--primary-rgb), 0.08);
  color: var(--primary);
}

.toggle {
  font-size: 10px;
  width: 14px;
  text-align: center;
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform 0.15s;
}
.toggle-placeholder {
  width: 14px;
  flex-shrink: 0;
}

.icon {
  font-size: 14px;
  flex-shrink: 0;
}

.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tree-more {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.tree-row:hover .tree-more,
.tree-row:focus-within .tree-more,
.tree-more:focus {
  opacity: 1;
}
.tree-more:hover {
  background: var(--hover);
  color: var(--text-primary);
}
.tree-row.active .tree-more { opacity: 0.8; }

.tree-children {
  /* indent handled by paddingLeft on tree-row */
}

.loading-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px 6px 28px;
  font-size: 12px;
  color: var(--text-muted);
}
.loading-row.empty-row {
  padding-left: 28px;
}

.loading-spinner {
  display: inline-block;
  width: 12px;
  height: 12px;
  border: 2px solid var(--border);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>
