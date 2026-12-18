<!--
  ProjectMemoryView —— 知识库 · AI 沉淀页（2026-12-18 二次改版：会话摘要分区并入）
  三个分区，全部落在默认笔记库 qihang-work/ 下、点击跳笔记视图打开：
  ① 会话摘要：雷达 AI 会话定稿正本（会话/*.md，可在笔记中查看与编辑，人工修改会被保留）；
  ② 项目记忆：各 AI 工具经记忆 MCP 沉淀的长期记忆（项目记忆/*.md，一条记忆一节，同名追加不覆盖），
     行内「蒸馏」AI 提炼候选条目；「手动补充记忆」弹窗直接写入记忆文件；
  ③ 蒸馏档案：雷达蒸馏项目档案（项目/*.md，自动生成、整文件覆盖）保留原展示与重新蒸馏。
-->
<template>
  <div class="pm-view">
    <div class="pm-head">
      <div>
        <h2 class="pm-title">AI 沉淀</h2>
        <div class="text-muted pm-sub">
          会话摘要、长期记忆与项目档案，全部落盘{{ libName ? `「${libName}」` : '笔记库' }}qihang-work/；点击卡片在笔记中查看全文，会话摘要与记忆的人工修改会被保留
        </div>
      </div>
      <button class="btn btn-secondary btn-sm" @click="openAdd">
        <AppIcon name="plus" :size="13" />手动补充记忆
      </button>
    </div>

    <div v-if="!libId && loaded" class="pm-empty">
      <AppIcon name="archive" :size="30" />
      <p>没有可用的笔记库，AI 沉淀无处落盘</p>
      <p class="text-muted">先在设置中添加至少一个笔记库</p>
    </div>

    <div v-else-if="!memories.length && !sessionFiles.length && loaded" class="pm-empty">
      <AppIcon name="brain" :size="30" />
      <p>还没有 AI 沉淀</p>
      <p class="text-muted">外部 AI 工具接上 qihang-kb 记忆 MCP 后用 memory_write 写入；也可以点右上角「手动补充记忆」</p>
    </div>

    <template v-else>
      <!-- ① 会话摘要（雷达 AI 会话定稿正本） -->
      <div v-if="sessionFiles.length" class="pm-archive">
        <div class="pm-sec-head">
          <h3 class="pm-sec-title">会话摘要 <span class="text-muted pm-sec-sub">雷达沉淀的 AI 会话定稿（qihang-work/会话/，笔记中可查看与编辑，人工修改会被保留）</span></h3>
        </div>
        <div class="pm-list">
          <div
            v-for="f in sessionFiles"
            :key="f.rel"
            class="pm-card"
            :title="'在笔记中打开：' + f.rel"
            @click="openFile(f)"
          >
            <div class="pm-icon"><AppIcon name="message-square" :size="16" /></div>
            <div class="pm-info">
              <b class="pm-name">{{ f.name }}</b>
              <span class="pm-meta text-muted">
                {{ toolLabel(f.tool) || '未知工具' }} · {{ f.rounds || '—' }} 轮定稿<template v-if="f.updatedLabel"> · 落盘 {{ f.updatedLabel }}</template>
              </span>
            </div>
            <span class="pm-time text-muted">{{ fmtTime(f.mtimeMs) }}</span>
            <AppIcon name="chevron-right" :size="14" class="pm-arrow" />
          </div>
        </div>
      </div>

      <!-- ② MCP 项目记忆 -->
      <div v-if="memories.length" class="pm-archive">
        <div class="pm-sec-head">
          <h3 class="pm-sec-title">项目记忆 <span class="text-muted pm-sec-sub">各 AI 工具经记忆 MCP 沉淀的长期知识（qihang-work/项目记忆/）</span></h3>
        </div>
        <div class="pm-list">
          <div
            v-for="m in memories"
            :key="m.rel"
            class="pm-card"
            :title="'在笔记中打开：' + m.rel"
            @click="openFile(m)"
          >
            <div class="pm-icon"><AppIcon name="brain" :size="17" /></div>
            <div class="pm-info">
              <b class="pm-name">{{ m.name }}</b>
              <span class="pm-meta text-muted">
                {{ m.entries || '—' }} 条记忆<template v-if="m.latestMeta"> · 最新 {{ m.latestMeta }}</template>
              </span>
            </div>
            <button class="btn btn-secondary btn-sm pm-distill" title="AI 从该项目的会话定稿/项目档案提炼候选记忆，审阅后写入" @click.stop="openDistill(m.name)">
              <AppIcon name="sparkles" :size="12" />蒸馏
            </button>
            <span class="pm-time text-muted">{{ fmtTime(m.mtimeMs) }}</span>
            <AppIcon name="chevron-right" :size="14" class="pm-arrow" />
          </div>
        </div>
      </div>

      <!-- ③ 蒸馏档案 -->
      <div v-if="loaded && files.length" class="pm-archive">
        <div class="pm-sec-head">
          <h3 class="pm-sec-title">蒸馏档案 <span class="text-muted pm-sec-sub">雷达自动蒸馏的会话总结（qihang-work/项目/，整文件覆盖更新）</span></h3>
          <button class="btn btn-secondary btn-sm" :disabled="distilling" title="忽略去重游标，全部项目重新蒸馏并覆盖档案文件" @click="distill">
            <AppIcon :name="distilling ? 'loader' : 'refresh-cw'" :size="13" />{{ distilling ? '蒸馏中…' : '重新蒸馏' }}
          </button>
        </div>
        <div class="pm-list">
          <div v-for="f in files" :key="f.rel" class="pm-card" :title="'在笔记中打开：' + f.rel" @click="openFile(f)">
            <div class="pm-icon dim"><AppIcon name="archive" :size="16" /></div>
            <div class="pm-info">
              <b class="pm-name">{{ f.name }}</b>
              <span class="pm-meta text-muted">覆盖 {{ f.rounds || '—' }} 轮定稿<template v-if="f.updatedLabel"> · 档案更新 {{ f.updatedLabel }}</template></span>
            </div>
            <span class="pm-time text-muted">{{ fmtTime(f.mtimeMs) }}</span>
            <AppIcon name="chevron-right" :size="14" class="pm-arrow" />
          </div>
        </div>
      </div>
    </template>

    <div v-if="tip" class="pm-tip" :class="{ ok: tipOk }">{{ tip }}</div>

    <!-- 手动补充记忆弹窗 -->
    <div v-if="showAdd" class="pm-mask" @click.self="showAdd = false">
      <div class="pm-modal">
        <div class="pm-modal-head">
          <b>手动补充记忆</b>
          <AppIcon name="x" :size="15" class="pm-modal-x" @click="showAdd = false" />
        </div>
        <div class="pm-form">
          <label class="pm-label">项目</label>
          <input v-model="addProject" class="pm-input" list="pm-project-options" placeholder="项目名，如 qihang-erp-pro" />
          <datalist id="pm-project-options">
            <option v-for="m in memories" :key="m.name" :value="m.name" />
          </datalist>
          <label class="pm-label">记忆名称</label>
          <input v-model="addName" class="pm-input" placeholder="一眼能看出记的是什么，如 登录模块坑 / 部署约定" />
          <label class="pm-label">内容（Markdown）</label>
          <textarea v-model="addContent" class="pm-input pm-area" rows="7" placeholder="长期有效的知识：不变量、雷区、决策与理由、约定…"></textarea>
        </div>
        <div class="pm-modal-foot">
          <span v-if="addTip" class="pm-tip" :class="{ ok: addTipOk }">{{ addTip }}</span>
          <button class="btn btn-primary btn-sm" :disabled="adding" @click="submitAdd">
            <AppIcon :name="adding ? 'loader' : 'plus'" :size="13" />{{ adding ? '写入中…' : '写入记忆' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 蒸馏记忆弹窗（AI 出草稿，人工审阅后写入） -->
    <div v-if="showDistill" class="pm-mask" @click.self="showDistill = false">
      <div class="pm-modal wide">
        <div class="pm-modal-head">
          <b>蒸馏记忆 · {{ distillProject }}</b>
          <AppIcon name="x" :size="15" class="pm-modal-x" @click="showDistill = false" />
        </div>
        <div v-if="distillLoading" class="pm-distill-loading">
          <AppIcon name="loader" :size="18" /> 正在检索该项目素材并提炼候选记忆…
        </div>
        <div v-else-if="!draftEntries.length" class="pm-distill-loading text-muted">
          {{ distillError || '没有提炼出候选记忆' }}
        </div>
        <div v-else class="pm-drafts">
          <div v-for="(d, i) in draftEntries" :key="i" class="pm-draft" :class="{ off: !d.checked }">
            <label class="pm-draft-check"><input v-model="d.checked" type="checkbox" />{{ d.checked ? '将写入' : '已跳过' }}</label>
            <input v-model="d.name" class="pm-input pm-draft-name" placeholder="记忆名称" />
            <textarea v-model="d.content" class="pm-input pm-area pm-draft-content" rows="4"></textarea>
          </div>
        </div>
        <div class="pm-modal-foot">
          <span v-if="distillTip" class="pm-tip" :class="{ ok: distillTipOk }">{{ distillTip }}</span>
          <button class="btn btn-primary btn-sm" :disabled="distillLoading || !draftEntries.some(d => d.checked)" @click="submitDrafts">
            <AppIcon name="plus" :size="13" />写入所选
          </button>
        </div>
      </div>
    </div>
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
const memories = ref<any[]>([]);   // MCP 记忆
const sessionFiles = ref<any[]>([]); // 会话摘要正本文件
const files = ref<any[]>([]);      // 蒸馏档案
const distilling = ref(false);
const tip = ref('');
const tipOk = ref(false);

const TOOL_LABELS: Record<string, string> = {
  zcode: 'ZCode', 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode',
  qoder: 'Qoder', trae: 'Trae', dsh: 'DSH', pi: 'Pi', mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
const toolLabel = (t: string) => TOOL_LABELS[t] || t;

// 手动补充
const showAdd = ref(false);
const addProject = ref('');
const addName = ref('');
const addContent = ref('');
const adding = ref(false);
const addTip = ref('');
const addTipOk = ref(false);

// 蒸馏记忆
const showDistill = ref(false);
const distillProject = ref('');
const distillLoading = ref(false);
const distillError = ref('');
const draftEntries = ref<Array<{ name: string; content: string; checked: boolean }>>([]);
const distillTip = ref('');
const distillTipOk = ref(false);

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
    sessionFiles.value = r?.sessionFiles || [];
    memories.value = r?.memories || [];
    files.value = r?.files || [];
  } catch { sessionFiles.value = []; memories.value = []; files.value = []; }
  loaded.value = true;
}

function openFile(f: any) {
  if (!libId.value) return;
  router.push({ path: '/knowledge/notes', query: { lib: String(libId.value), file: f.rel } });
}

// ---- 雷达蒸馏档案（保留原功能） ----
async function distill() {
  if (distilling.value) return;
  distilling.value = true;
  tip.value = '';
  try {
    const r: any = await API.radar.memoryDistill();
    if (r?.ok) { tipOk.value = true; tip.value = `✅ 蒸馏完成：本次更新 ${r.count} 个项目档案`; }
    else { tipOk.value = false; tip.value = `❌ 蒸馏失败：${r?.error || '未知错误'}`; }
  } catch (e: any) {
    tipOk.value = false; tip.value = `❌ 蒸馏失败：${e?.message || e}`;
  } finally {
    distilling.value = false;
    await load();
  }
}

// ---- 手动补充记忆 ----
function openAdd() {
  addProject.value = '';
  addName.value = '';
  addContent.value = '';
  addTip.value = '';
  showAdd.value = true;
}

async function submitAdd() {
  if (adding.value) return;
  if (!addProject.value.trim() || !addName.value.trim() || !addContent.value.trim()) {
    addTipOk.value = false; addTip.value = '项目、名称、内容都要填'; return;
  }
  adding.value = true;
  addTip.value = '';
  try {
    const r: any = await API.knowledge.memoryEntryAdd(addProject.value.trim(), addName.value.trim(), addContent.value, '工作台手动');
    if (r?.ok) {
      addTipOk.value = true;
      addTip.value = '✅ ' + (r.message || '已写入');
      await load();
    } else {
      addTipOk.value = false;
      addTip.value = '❌ ' + (r?.error || '写入失败');
    }
  } catch (e: any) {
    addTipOk.value = false; addTip.value = '❌ ' + (e?.message || e);
  } finally {
    adding.value = false;
  }
}

// ---- 蒸馏记忆（AI 草稿 → 人工审阅 → 写入） ----
async function openDistill(project: string) {
  distillProject.value = project;
  draftEntries.value = [];
  distillError.value = '';
  distillTip.value = '';
  showDistill.value = true;
  distillLoading.value = true;
  try {
    const r: any = await API.knowledge.memoryDistill(project);
    if (r?.ok && Array.isArray(r.entries)) {
      draftEntries.value = r.entries.map((d: any) => ({ name: d.name || '', content: d.content || '', checked: true }));
    } else if (r?.skipped) {
      distillError.value = r.skipped;
    } else {
      distillError.value = r?.error || '蒸馏失败';
    }
  } catch (e: any) {
    distillError.value = e?.message || String(e);
  } finally {
    distillLoading.value = false;
  }
}

async function submitDrafts() {
  const picked = draftEntries.value.filter((d) => d.checked && d.name.trim() && d.content.trim());
  if (!picked.length) return;
  distillTip.value = '';
  let okCount = 0;
  for (const d of picked) {
    try {
      const r: any = await API.knowledge.memoryEntryAdd(distillProject.value, d.name.trim(), d.content, '蒸馏');
      if (r?.ok) okCount++;
      else { distillTipOk.value = false; distillTip.value = '❌ ' + (r?.error || '写入失败'); await load(); return; }
    } catch (e: any) {
      distillTipOk.value = false; distillTip.value = '❌ ' + (e?.message || e); await load(); return;
    }
  }
  distillTipOk.value = true;
  distillTip.value = `✅ 已写入 ${okCount} 条记忆`;
  draftEntries.value = [];
  await load();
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
.pm-icon.dim { background: transparent; color: var(--text-muted); }
.pm-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.pm-name { font-size: 13.5px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-meta { font-size: 11.5px; }
.pm-time { font-size: 11px; font-family: var(--font-mono); flex-shrink: 0; }
.pm-arrow { color: var(--text-muted); flex-shrink: 0; }
.pm-distill { flex-shrink: 0; padding: 4px 10px; font-size: 12px; }

.pm-archive { flex-shrink: 0; margin-top: 6px; }
.pm-sec-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.pm-sec-title { font-size: 13px; font-weight: 600; color: var(--text-primary); margin: 0; }
.pm-sec-sub { font-size: 11.5px; font-weight: 400; }

.pm-tip { font-size: 12.5px; color: var(--danger); flex-shrink: 0; }
.pm-tip.ok { color: var(--success); }

.pm-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
}
.pm-modal {
  width: 480px;
  max-width: calc(100vw - 40px);
  max-height: calc(100vh - 80px);
  overflow-y: auto;
  background: var(--bg-panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18);
}
.pm-modal.wide { width: 640px; }
.pm-modal-head { display: flex; align-items: center; justify-content: space-between; font-size: 14px; }
.pm-modal-x { cursor: pointer; color: var(--text-muted); }
.pm-modal-x:hover { color: var(--text-primary); }
.pm-form { display: flex; flex-direction: column; gap: 5px; }
.pm-label { font-size: 12px; color: var(--text-muted); margin-top: 4px; }
.pm-input {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 7px 9px;
  font-size: 12.5px;
  background: var(--bg-panel);
  color: var(--text-primary);
  font-family: inherit;
}
.pm-area { resize: vertical; line-height: 1.5; }
.pm-modal-foot { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }

.pm-distill-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 30px 0;
  font-size: 12.5px;
}
.pm-drafts { display: flex; flex-direction: column; gap: 10px; }
.pm-draft {
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  opacity: 1;
}
.pm-draft.off { opacity: 0.55; }
.pm-draft-check { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-muted); cursor: pointer; }
.pm-draft-name { font-weight: 600; }
.pm-draft-content { font-size: 12px; }
</style>
