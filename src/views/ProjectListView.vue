<!--
  ProjectListView —— 「项目」一级模块 · 列表页
  工作区 = 真实项目的代码目录（登记在 prj_projects，type='code'）。上半部分是已登记的项目卡片，
  下半部分是雷达里发现、尚未登记的候选项（点「认领」起个名字即可登记）。
  卡片上的数字是按项目聚合的只读视图：雷达采集的真实对话、笔记库里的项目记忆 / 蒸馏档案、未完结工单。
-->
<template>
  <div class="page pj-view">
    <div class="pj-head">
      <div>
        <h2 class="pj-title">项目</h2>
        <div class="pj-sub">登记真实项目的代码目录。雷达采集到的 AI 对话、笔记库里的记忆与档案、工单，都按项目归拢到这里。</div>
      </div>
      <button class="btn btn-primary btn-sm" @click="openCreate"><AppIcon name="plus" :size="13" />登记项目</button>
    </div>

    <span v-if="tip" class="pj-tip" :class="{ ok: tipOk }">{{ tip }}</span>
    <span v-else-if="error" class="pj-tip">{{ error }}</span>

    <!-- 已登记的项目 -->
    <div v-if="workspaces.length" class="pj-list">
      <div v-for="w in workspaces" :key="w.id" class="pj-card" @click="openDetail(w)">
        <div class="pj-icon"><AppIcon name="folder" :size="17" /></div>
        <div class="pj-info">
          <div class="pj-name-line">
            <b class="pj-name">{{ w.name }}</b>
            <span v-for="a in w.aliases" :key="a" class="pj-alias">{{ a }}</span>
          </div>
          <div class="pj-dir" :title="w.dirs.join('\n')">
            <AppIcon :name="w.localDirs.length ? 'folder' : 'circle-alert'" :size="12" />
            <span>{{ shortPath(w.dirs[0]) }}</span>
            <span v-if="w.dirs.length > 1">· 共 {{ w.dirs.length }} 个目录</span>
            <span v-if="!w.localDirs.length" class="pj-warn">这台电脑上没有这个目录</span>
          </div>
          <div class="pj-meta">
            <span>对话 <b>{{ w.sessions }}</b></span>
            <span v-if="w.running"><i class="pj-dot run"></i>进行中 {{ w.running }}</span>
            <span v-if="w.memory">记忆 <b>{{ w.memory.entries }}</b> 条</span>
            <span v-if="w.archive">档案 <b>{{ w.archive.rounds }}</b> 轮</span>
            <span v-if="w.openTickets">未完结工单 <b>{{ w.openTickets }}</b></span>
          </div>
          <div v-if="w.lastAt" class="pj-last" :title="w.lastTitle">
            最近 {{ fmtRel(w.lastAt) }} · {{ toolLabel(w.lastTool) }} {{ w.lastTitle }}
          </div>
          <div v-else class="pj-last pj-dim">雷达里还没有这个项目的对话</div>
        </div>
        <AppIcon name="chevron-right" :size="14" class="pj-arrow" />
      </div>
    </div>
    <div v-else-if="loaded && !error" class="pj-empty">
      <AppIcon name="folder" :size="30" />
      <p>还没有登记项目</p>
      <p class="pj-dim">从下面雷达发现的候选项里认领，或者手动登记一个代码目录</p>
    </div>

    <!-- 雷达里发现、尚未登记 -->
    <div class="pj-section-head">
      <h3 class="pj-sec-title">
        雷达里发现、尚未登记的项目<span class="pj-dim pj-sec-sub">（{{ candidates.length }}）</span>
      </h3>
    </div>
    <div v-if="candidates.length" class="pj-cands">
      <div v-for="c in shownCandidates" :key="c.name + '|' + c.dirs[0]" class="pj-cand">
        <div class="pj-cand-info">
          <b>{{ c.name }}</b>
          <span class="pj-dir" :title="c.dirs.join('\n')">
            <span>{{ shortPath(c.dirs[0]) }}</span>
            <span v-if="c.dirs.length > 1">· {{ c.dirs.length }} 个路径</span>
            <span v-if="!c.localDirs.length" class="pj-warn">这台电脑上没有这个目录</span>
          </span>
        </div>
        <span class="pj-meta">
          <span><b>{{ c.sessions }}</b> 个对话</span>
          <span v-if="c.lastAt">最近 {{ fmtRel(c.lastAt) }}</span>
        </span>
        <button
          class="btn btn-secondary btn-sm"
          :disabled="!c.localDirs.length"
          :title="c.localDirs.length ? '' : '这台电脑上没有这个目录，暂时不能登记'"
          @click="openClaim(c)"
        >认领</button>
      </div>
      <button v-if="candidates.length > shownCandidates.length" class="pj-more" @click="showAll = true">
        还有 {{ candidates.length - shownCandidates.length }} 个，展开全部
      </button>
    </div>
    <div v-else-if="loaded && !error" class="pj-empty small">
      <p class="pj-dim">雷达暂时没有发现新的项目目录</p>
    </div>

    <WorkspaceDialog
      :visible="dialogVisible"
      :workspace="editing"
      :preset="preset"
      @close="dialogVisible = false"
      @saved="onSaved"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import WorkspaceDialog from '@/components/WorkspaceDialog.vue';
import { toolLabel, shortPath, fmtRel } from '@/utils/workspace';
import '@/styles/project.css';

const API = window.electronAPI;
const router = useRouter();

const workspaces = ref<WorkspaceOverview[]>([]);
const candidates = ref<WorkspaceCandidate[]>([]);
const loaded = ref(false);
const error = ref('');
const tip = ref('');
const tipOk = ref(false);
// 候选项可能很多（在任何目录里开过 AI 都会算）：默认只列最近的 8 个
const CANDIDATE_PREVIEW = 8;
const showAll = ref(false);
const shownCandidates = computed(() => (showAll.value ? candidates.value : candidates.value.slice(0, CANDIDATE_PREVIEW)));

// 弹窗状态：editing 有值 = 编辑；preset 有值 = 从候选项认领（预填名称与目录）
const dialogVisible = ref(false);
const editing = ref<Workspace | null>(null);
const preset = ref<{ name?: string; dirs?: string[] } | null>(null);

async function load() {
  try {
    const [w, c] = await Promise.all([API.project.workspaces(), API.project.candidates()]);
    workspaces.value = w?.workspaces || [];
    candidates.value = c?.candidates || [];
    error.value = w?.error || c?.error || '';
  } catch (e: any) {
    workspaces.value = [];
    candidates.value = [];
    error.value = '读取失败：' + (e?.message || e);
  } finally {
    loaded.value = true;
  }
}

function flash(text: string, ok = true) {
  tip.value = text;
  tipOk.value = ok;
  setTimeout(() => { if (tip.value === text) tip.value = ''; }, 4000);
}

function openCreate() {
  editing.value = null;
  preset.value = null;
  dialogVisible.value = true;
}

function openClaim(c: WorkspaceCandidate) {
  editing.value = null;
  // 全部路径都带上（本机的排第一 = 主目录）：别的电脑上的对话同步过来后，靠那边的路径归到这个项目；
  // 不要的行在弹窗里删掉即可
  preset.value = { name: c.name, dirs: c.dirs };
  dialogVisible.value = true;
}

function openDetail(w: WorkspaceOverview) {
  router.push(`/project/${w.id}`);
}

async function onSaved(ws: Workspace) {
  dialogVisible.value = false;
  await load();
  flash(`已登记「${ws.name}」`);
}

onMounted(load);
</script>
