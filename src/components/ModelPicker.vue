<!--
  ModelPicker —— 对话页模型选择自定义下拉
  替代原生 <select>（系统样式不统一、深色/主题下很丑）：
  · 触发按钮与输入栏一体化；菜单通过 Teleport 挂到 body，空间不足时自动向上展开
  · 默认模型置顶并显示实际默认接入点；列表超过 6 个时提供搜索
-->
<template>
  <div ref="wrapRef" class="mp" :class="{ open, disabled, compact: size === 'sm' }">
    <button
      type="button"
      class="mp-trigger"
      :disabled="disabled"
      :title="triggerTitle"
      aria-haspopup="listbox"
      :aria-expanded="open"
      @click.stop="toggle"
    >
      <AppIcon name="cpu" :size="13" class="mp-ic" />
      <span class="mp-label">{{ selectedLabel }}</span>
      <AppIcon name="chevron-down" :size="12" class="mp-caret" />
    </button>

    <Teleport to="body">
      <div v-if="open" ref="menuRef" class="mp-menu" role="listbox" aria-label="选择模型" :style="menuStyle" @mousedown.stop>
          <div class="mp-head">
            <span>选择模型</span>
            <span v-if="models.length" class="mp-head-cnt">{{ models.length }} 个</span>
          </div>
          <div v-if="models.length > 6" class="mp-search">
            <AppIcon name="search" :size="12" />
            <input ref="searchRef" v-model="keyword" type="text" placeholder="搜索模型 / 服务商…" />
          </div>
          <div class="mp-list">
            <button
              type="button"
              class="mp-item"
              :class="{ on: !modelValue }"
              role="option"
              :aria-selected="!modelValue"
              @click="pick('')"
            >
              <span class="mp-item-ic default"><AppIcon name="sparkles" :size="13" /></span>
              <span class="mp-item-info">
                <span class="mp-item-name">默认模型</span>
                <span class="mp-item-desc" :title="defaultLabel || '跟随设置里的默认模型'">{{ defaultLabel || '跟随设置里的默认模型' }}</span>
              </span>
              <AppIcon v-if="!modelValue" name="check" :size="13" class="mp-check" />
            </button>

            <div v-if="filtered.length" class="mp-sep"></div>
            <div v-if="filtered.length" class="mp-cap">已配置模型</div>
            <button
              v-for="m in filtered"
              :key="m.pattern"
              type="button"
              class="mp-item"
              :class="{ on: modelValue === m.pattern }"
              role="option"
              :aria-selected="modelValue === m.pattern"
              :title="m.providerLabel + ' · ' + m.name"
              @click="pick(m.pattern)"
            >
              <span class="mp-item-ic"><AppIcon name="cpu" :size="13" /></span>
              <span class="mp-item-info">
                <span class="mp-item-name">{{ m.name }}</span>
                <span class="mp-item-desc">{{ m.providerLabel || m.provider || m.pattern }}</span>
              </span>
              <AppIcon v-if="modelValue === m.pattern" name="check" :size="13" class="mp-check" />
            </button>
            <div v-if="!filtered.length" class="mp-none">{{ keyword.trim() ? '没有匹配的模型' : '还没有配置模型，请到「设置 → 对话模型配置」添加' }}</div>
          </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from './AppIcon.vue';

interface ModelOption {
  pattern: string;
  name: string;
  providerLabel?: string;
  provider?: string;
  configured?: boolean;
}

const props = withDefaults(defineProps<{
  modelValue: string;
  models: ModelOption[];
  defaultLabel?: string;
  loading?: boolean;
  disabled?: boolean;
  size?: 'sm' | 'md';
}>(), { defaultLabel: '', loading: false, disabled: false, size: 'md' });

const emit = defineEmits<{ (e: 'update:modelValue', v: string): void; (e: 'open'): void }>();

const wrapRef = ref<HTMLElement | null>(null);
const menuRef = ref<HTMLElement | null>(null);
const searchRef = ref<HTMLInputElement | null>(null);
const open = ref(false);
const keyword = ref('');
const menuStyle = ref<Record<string, string>>({});

const selected = computed(() => props.models.find((m) => m.pattern === props.modelValue) || null);
const selectedLabel = computed(() => {
  if (props.loading) return '模型加载中…';
  const m = selected.value;
  if (!m) return '默认模型';
  return `${m.providerLabel || m.provider || ''}${m.providerLabel || m.provider ? ' · ' : ''}${m.name}`;
});
const triggerTitle = computed(() => {
  if (selected.value) return '当前模型：' + selectedLabel.value + '（点击切换）';
  return '当前跟随默认模型' + (props.defaultLabel ? '：' + props.defaultLabel : '') + '（点击切换）';
});
const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  if (!kw) return props.models;
  return props.models.filter((m) =>
    `${m.name} ${m.providerLabel || ''} ${m.provider || ''} ${m.pattern}`.toLowerCase().includes(kw));
});

function updatePosition() {
  const el = wrapRef.value;
  if (!el) return;
  const r = el.getBoundingClientRect();
  const width = Math.max(268, Math.min(340, Math.max(r.width, 268)));
  const maxH = 330;
  const spaceBelow = window.innerHeight - r.bottom - 12;
  const spaceAbove = r.top - 12;
  const openUp = spaceBelow < Math.min(maxH, 240) && spaceAbove > spaceBelow;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
  const style: Record<string, string> = { left: left + 'px', width: width + 'px' };
  if (openUp) {
    style.bottom = Math.max(8, window.innerHeight - r.top + 6) + 'px';
    style.maxHeight = Math.min(maxH, Math.max(180, spaceAbove - 6)) + 'px';
  } else {
    style.top = Math.max(8, r.bottom + 6) + 'px';
    style.maxHeight = Math.min(maxH, Math.max(180, spaceBelow - 6)) + 'px';
  }
  menuStyle.value = style;
}

function openMenu() {
  if (props.disabled || props.loading) return;
  emit('open');
  keyword.value = '';
  open.value = true;
  nextTick(() => {
    updatePosition();
    // 让当前选中项滚入可视区
    const menu = menuRef.value;
    if (!menu) return;
    const cur = menu.querySelector('.mp-item.on') as HTMLElement | null;
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  });
}
function closeMenu() {
  open.value = false;
}
function toggle() {
  if (open.value) closeMenu(); else openMenu();
}
function pick(pattern: string) {
  emit('update:modelValue', pattern);
  closeMenu();
}

function onDocDown(e: MouseEvent) {
  if (!open.value) return;
  const t = e.target as Node;
  if (wrapRef.value?.contains(t) || menuRef.value?.contains(t)) return;
  closeMenu();
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value) {
    closeMenu();
  }
}
function onViewportChange(e?: Event) {
  if (!open.value) return;
  if (e && e.type === 'scroll' && e.target instanceof Node && menuRef.value?.contains(e.target)) return;
  updatePosition();
}

watch(() => props.disabled, (v) => { if (v) closeMenu(); });

onMounted(() => {
  document.addEventListener('mousedown', onDocDown, true);
  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onViewportChange, true);
});
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocDown, true);
  document.removeEventListener('keydown', onKey);
  window.removeEventListener('resize', onViewportChange);
  window.removeEventListener('scroll', onViewportChange, true);
});
</script>

<style scoped>
.mp { display: inline-flex; min-width: 0; max-width: 100%; position: relative; }
.mp-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 230px;
  padding: 5px 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-main);
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1.35;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s, color 0.15s;
  min-width: 0;
}
.mp.compact .mp-trigger {
  max-width: 190px;
  padding: 4px 8px;
  background: transparent;
  border-color: transparent;
}
.mp-trigger:hover:not(:disabled),
.mp.open .mp-trigger {
  border-color: var(--primary);
  background: var(--surface);
  color: var(--text-primary);
}
.mp.open .mp-trigger { box-shadow: 0 0 0 2px rgba(var(--primary-rgb), 0.12); }
.mp-trigger:disabled { opacity: 0.55; cursor: not-allowed; }
.mp-ic { color: var(--text-muted); flex-shrink: 0; }
.mp-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-caret {
  color: var(--text-muted);
  flex-shrink: 0;
  transition: transform 0.15s;
}
.mp.open .mp-caret { transform: rotate(180deg); }

.mp-menu {
  position: fixed;
  z-index: 4000;
  display: flex;
  flex-direction: column;
  min-width: 268px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow-lg, 0 12px 32px rgba(15, 23, 42, 0.16));
  overflow: hidden;
  color: var(--text-primary);
}
.mp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 9px 12px 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.03em;
  flex-shrink: 0;
}
.mp-head-cnt { font-weight: 400; font-family: var(--font-mono); font-size: 10.5px; }
.mp-search {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 8px 6px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-main);
  color: var(--text-muted);
  flex-shrink: 0;
}
.mp-search:focus-within { border-color: var(--primary); }
.mp-search input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  outline: none;
  padding: 6px 0;
  font: inherit;
  font-size: 12px;
  color: var(--text-primary);
}
.mp-list {
  overflow-y: auto;
  padding: 2px 6px 6px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-height: 0;
}
.mp-sep { height: 1px; background: var(--border); margin: 5px 4px; flex-shrink: 0; }
.mp-cap {
  padding: 3px 8px 4px;
  font-size: 10.5px;
  color: var(--text-muted);
  letter-spacing: 0.03em;
  flex-shrink: 0;
}
.mp-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  flex-shrink: 0;
}
.mp-item:hover { background: var(--hover); color: var(--text-primary); }
.mp-item.on { background: var(--primary-soft); color: var(--primary); }
.mp-item-ic {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  background: var(--bg-main);
  border: 1px solid var(--border);
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.mp-item-ic.default { background: var(--primary-soft); border-color: transparent; color: var(--primary); }
.mp-item-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.mp-item-name {
  font-size: 12.5px;
  font-weight: 500;
  color: inherit;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-item-desc {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mp-item.on .mp-item-desc { color: var(--primary); opacity: 0.8; }
.mp-check { color: var(--primary); flex-shrink: 0; }
.mp-none {
  padding: 14px 10px;
  font-size: 12px;
  color: var(--text-muted);
  text-align: center;
  line-height: 1.6;
}

.mp-pop-enter-active, .mp-pop-leave-active { transition: opacity 0.12s ease, transform 0.12s ease; }
.mp-pop-enter-from, .mp-pop-leave-to { opacity: 0; transform: translateY(4px) scale(0.98); }
</style>
