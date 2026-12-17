<!--
  ProjectMemoryView —— 知识库 · 项目记忆页
  展示雷达项目记忆蒸馏落盘的项目档案（默认笔记库「AI活动/项目/*.md」）：
  项目名 / 覆盖轮次 / 更新时间，点击在笔记视图中打开；支持手动触发全量重新蒸馏。
-->
<template>
  <div class="pm-view">
    <div class="pm-head">
      <div>
        <h2 class="pm-title">项目记忆</h2>
        <div class="text-muted pm-sub">
          雷达把每个项目的全部轮次定稿蒸馏成长期项目档案，自动落盘在笔记库{{ libName ? `「${libName}」` : '' }}的 AI活动/项目/ 目录
        </div>
      </div>
      <button class="btn btn-secondary btn-sm" :disabled="distilling" title="忽略去重游标，全部项目重新蒸馏并覆盖档案文件" @click="distill">
        <AppIcon :name="distilling ? 'loader' : 'refresh-cw'" :size="13" />{{ distilling ? '蒸馏中…' : '重新蒸馏' }}
      </button>
    </div>

    <div v-if="!libId && loaded" class="pm-empty">
      <AppIcon name="archive" :size="30" />
      <p>没有可用的笔记库，项目档案无处落盘</p>
      <p class="text-muted">先在设置中添加至少一个笔记库；雷达蒸馏在昨日简报生成前自动触发</p>
    </div>

    <div v-else-if="!files.length && loaded" class="pm-empty">
      <AppIcon name="archive" :size="30" />
      <p>还没有项目档案</p>
      <p class="text-muted">雷达开启且会话产生轮次定稿后自动蒸馏生成；也可以点右上角「重新蒸馏」立即生成</p>
    </div>

    <div v-else class="pm-list">
      <div
        v-for="f in files"
        :key="f.rel"
        class="pm-card"
        :title="'在笔记中打开：' + f.rel"
        @click="openFile(f)"
      >
        <div class="pm-icon"><AppIcon name="brain" :size="17" /></div>
        <div class="pm-info">
          <b class="pm-name">{{ f.name }}</b>
          <span class="pm-meta text-muted">
            覆盖 {{ f.rounds || '—' }} 轮定稿<template v-if="f.updatedLabel"> · 档案更新 {{ f.updatedLabel }}</template>
          </span>
        </div>
        <span class="pm-time text-muted">{{ fmtTime(f.mtimeMs) }}</span>
        <AppIcon name="chevron-right" :size="14" class="pm-arrow" />
      </div>
    </div>

    <div v-if="distillTip" class="pm-tip" :class="{ ok: distillOk }">{{ distillTip }}</div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';

const API = window.electronAPI;
const router = useRouter();

const loaded = ref(false);
const libId = ref<number | null>(null);
const libName = ref('');
const files = ref<any[]>([]);
const distilling = ref(false);
const distillTip = ref('');
const distillOk = ref(false);

function fmtTime(ms: number) {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function load() {
  try {
    const r: any = await API.knowledge.memoryList();
    libId.value = r?.libId ?? null;
    libName.value = r?.libName || '';
    files.value = r?.files || [];
  } catch { files.value = []; }
  loaded.value = true;
}

async function distill() {
  if (distilling.value) return;
  distilling.value = true;
  distillTip.value = '';
  try {
    const r: any = await API.radar.memoryDistill();
    if (r?.ok) {
      distillOk.value = true;
      distillTip.value = `✅ 蒸馏完成：本次更新 ${r.count} 个项目档案`;
    } else {
      distillOk.value = false;
      distillTip.value = `❌ 蒸馏失败：${r?.error || '未知错误'}`;
    }
  } catch (e: any) {
    distillOk.value = false;
    distillTip.value = `❌ 蒸馏失败：${e?.message || e}`;
  } finally {
    distilling.value = false;
    await load();
  }
}

function openFile(f: any) {
  if (!libId.value) return;
  router.push({ path: '/knowledge/notes', query: { lib: String(libId.value), file: f.rel } });
}

onMounted(load);
</script>

<style scoped>
.pm-view {
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow-y: auto;
}
.pm-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}
.pm-title { font-size: 16px; font-weight: 600; color: var(--text-primary); margin: 0; }
.pm-sub { font-size: 12px; margin-top: 3px; }

.pm-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--text-primary);
  font-size: 13px;
  padding: 50px 0;
}
.pm-empty p { margin: 0; }

.pm-list { display: flex; flex-direction: column; gap: 6px; }
.pm-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 14px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--bg-panel);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}
.pm-card:hover { border-color: var(--primary); background: var(--primary-soft); }
.pm-icon {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  background: var(--primary-soft);
  color: var(--primary);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.pm-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.pm-name { font-size: 13.5px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-meta { font-size: 11.5px; }
.pm-time { font-size: 11px; font-family: var(--font-mono); flex-shrink: 0; }
.pm-arrow { color: var(--text-muted); flex-shrink: 0; }

.pm-tip { font-size: 12.5px; color: var(--danger); flex-shrink: 0; }
.pm-tip.ok { color: var(--success); }
</style>
