<!--
  NewChatView —— 新建对话页（独立页面）
  只负责「发起一个新对话」：写内容、选上下文（笔记库 / 已登记项目）、选输出模式与模型。
  发送时才懒创建会话，然后把首条消息经 sessionStorage 交接给对话详情页
  （ChatView）去发送并接收流式回包——事件监听都挂在详情页，切页不丢流。
-->
<template>
  <div class="new-chat-view">
    <!-- 页面内对话列表（可折叠，全局侧栏已固定为图标栏） -->
    <ChatListPanel />

    <!-- 未添加项目：AI 功能门禁 -->
    <NotesGate v-if="kbLoaded && !kbLibraries.length" @ready="onGateReady" />

    <template v-else>
      <div class="nc-inner">
        <div class="nc-hero">
          <AppIcon name="sailboat" :size="140" :stroke-width="1" class="hero-mark" />
          <h1 class="hero-greet">{{ greetingText }}</h1>
        </div>

        <div class="nc-composer">
          <div class="nc-mode-bar">
            <div class="nc-mode-seg">
              <button type="button" :class="{ on: outputMode === 'chat' }" title="只在当前对话里回答，不生成笔记文件" @click="setOutputMode('chat')">💬 普通对话</button>
              <button type="button" :class="{ on: outputMode === 'notes' }" title="把这一轮 AI 的回答另外保存成笔记库里的 Markdown 笔记" @click="setOutputMode('notes')">📝 回答存为笔记</button>
            </div>
            <div ref="projPickRef" class="proj-pick" :class="{ open: projOpen, set: !!selectedWorkspaceId }">
              <button
                type="button"
                class="proj-trigger"
                title="对话上下文：默认笔记库；选项目则只读查询该项目历史与线索（项目在「项目」页认领 / 登记，这里只选不新增）"
                aria-haspopup="listbox"
                :aria-expanded="projOpen"
                @click.stop="projOpen = !projOpen"
              >
                <AppIcon :name="selectedWorkspace ? 'folder' : 'library'" :size="13" />
                <span class="proj-trigger-tx">{{ selectedWorkspace ? '项目 · ' + selectedWorkspace.name : '笔记库（默认）' }}</span>
                <AppIcon name="chevron-down" :size="12" class="proj-caret" />
              </button>
              <Transition name="proj-pop">
                <div v-if="projOpen" class="proj-menu" role="listbox" aria-label="对话上下文">
                  <button
                    type="button"
                    class="proj-item"
                    :class="{ on: !selectedWorkspaceId }"
                    role="option"
                    :aria-selected="!selectedWorkspaceId"
                    @click="pickWorkspace('')"
                  >
                    <span class="proj-ic notes"><AppIcon name="library" :size="14" /></span>
                    <span class="proj-info">
                      <span class="proj-name">笔记库</span>
                      <span class="proj-desc">默认 · 对所有笔记与资料提问</span>
                    </span>
                    <AppIcon v-if="!selectedWorkspaceId" name="check" :size="13" class="proj-ok" />
                  </button>
                  <template v-if="chatWorkspaces.length">
                    <div class="proj-sep"></div>
                    <div class="proj-cap">项目工作区<span>只读查项目历史与线索</span></div>
                    <div class="proj-list">
                      <button
                        v-for="w in chatWorkspaces"
                        :key="w.id"
                        type="button"
                        class="proj-item"
                        :class="{ on: selectedWorkspaceId === String(w.id) }"
                        role="option"
                        :aria-selected="selectedWorkspaceId === String(w.id)"
                        @click="pickWorkspace(String(w.id))"
                      >
                        <span class="proj-ic"><AppIcon name="folder" :size="14" /></span>
                        <span class="proj-info">
                          <span class="proj-name">{{ w.name }}</span>
                          <span class="proj-desc" :title="w.dir">{{ w.dir }}</span>
                        </span>
                        <AppIcon v-if="selectedWorkspaceId === String(w.id)" name="check" :size="13" class="proj-ok" />
                      </button>
                    </div>
                  </template>
                  <div v-else class="proj-none">还没有登记的项目，到「项目」页从雷达采集的会话里认领或手动登记</div>
                  <div class="proj-foot">项目只在「项目」页认领 / 登记，这里只做选择</div>
                </div>
              </Transition>
            </div>
            <input v-if="outputMode === 'notes'" v-model="outputTarget" class="nc-out-path" type="text" placeholder="保存到哪（相对笔记库，留空 → qihang-work/输出/）" title="可以留空自动生成；也可以填相对笔记库的路径，例如 qihang-work/输出/周报.md" />
          </div>
          <div v-if="outputMode === 'notes'" class="nc-out-tip">
            <AppIcon name="info" :size="13" />
            <span>开启后，本轮 AI 的回答会另存为笔记库里的 Markdown 笔记（默认 <code>qihang-work/输出/</code>）；对话本身照常保留。只想问问题、不生成文件就选「普通对话」。</span>
          </div>
          <div v-if="pendingImages.length" class="nc-images">
            <div v-for="(img, i) in pendingImages" :key="i" class="nc-img">
              <img :src="'data:' + img.mimeType + ';base64,' + img.data" alt="" />
              <button class="nc-img-del" @click="removeImage(i)">×</button>
            </div>
          </div>
          <textarea
            ref="ncInputRef"
            v-model="inputText"
            class="nc-input"
            rows="3"
            :placeholder="inputPlaceholder"
            @keydown.enter.exact.prevent="sendMessage()"
            @paste="handlePaste"
          ></textarea>
          <div class="nc-bar">
            <input ref="fileInputRef" type="file" accept="image/*" multiple style="display:none" @change="handleImageUpload" />
            <button class="nc-tool" title="添加图片" @click="handleImageClick()"><AppIcon name="paperclip" :size="15" /></button>
            <ModelPicker
              v-model="selectedModel"
              :models="piModels"
              :default-label="piDefaultLabel"
              :loading="modelsLoading"
              :disabled="sending"
              size="sm"
              class="nc-model-picker"
            />
            <span class="nc-sp"></span>
            <button class="nc-send" :disabled="(!inputText.trim() && !pendingImages.length) || sending" title="发送" @click="sendMessage()">
              <AppIcon name="arrow-up" :size="16" />
            </button>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import NotesGate from '@/components/NotesGate.vue';
import ChatListPanel from '@/components/ChatListPanel.vue';
import AppIcon from '@/components/AppIcon.vue';
import ModelPicker from '@/components/ModelPicker.vue';

const API = window.electronAPI;
const router = useRouter();
const route = useRoute();

// ========== 门禁与数据（默认笔记库上下文；可选「项目」页已登记的代码工作区） ==========
const kbLibraries = ref<any[]>([]);
const kbLoaded = ref(false);
// 可选的项目工作区：只列「项目」页已认领 / 登记且本机有代码目录的项目（对话页不新增项目）
const chatWorkspaces = ref<{ id: number; name: string; dir: string }[]>([]);
const selectedWorkspaceId = ref('');
const projOpen = ref(false);
const projPickRef = ref<HTMLElement | null>(null);
const selectedWorkspace = computed(() => chatWorkspaces.value.find((w) => String(w.id) === selectedWorkspaceId.value) || null);
const inputPlaceholder = computed(() => selectedWorkspace.value
  ? `在项目「${selectedWorkspace.value.name}」里查历史 / 理线索（只读，不改代码），Enter 发送…`
  : '向笔记库提问，或描述想查的内容，Enter 发送…');
function pickWorkspace(id: string) {
  selectedWorkspaceId.value = id;
  projOpen.value = false;
}
function onProjDocClick(e: MouseEvent) {
  if (!projOpen.value) return;
  const el = projPickRef.value;
  if (el && !el.contains(e.target as Node)) projOpen.value = false;
}
function onProjDocKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && projOpen.value) projOpen.value = false;
}
async function loadChatWorkspaces() {
  try {
    const res: any = await API.project.workspaces();
    const list = Array.isArray(res?.workspaces) ? res.workspaces : (Array.isArray(res) ? res : []);
    chatWorkspaces.value = list
      .filter((w: any) => w && Number.isFinite(Number(w.id)) && Array.isArray(w.localDirs) && w.localDirs.length > 0)
      .map((w: any) => ({ id: Number(w.id), name: String(w.name || ('项目 ' + w.id)), dir: String(w.localDirs[0] || '') }));
  } catch { chatWorkspaces.value = []; }
}
const piModels = ref<{ provider: string; providerLabel: string; id: string; name: string; pattern: string; configured: boolean }[]>([]);
const piDefaultLabel = ref('');
const selectedModel = ref('');
const modelsLoading = ref(false);
const CHAT_MODEL_KEY = 'chat_home_model_pi';

async function loadKbLibraries() {
  try { kbLibraries.value = await API.kb.list(); } catch { kbLibraries.value = []; }
  kbLoaded.value = true;
}
async function loadPiModels() {
  modelsLoading.value = true;
  try {
    const res = await API.pi.models();
    piModels.value = (res?.models || []).filter((m: any) => m.pattern);
    const dp = String(res?.defaultPattern || '');
    const dm = piModels.value.find((m: any) => m.pattern === dp);
    piDefaultLabel.value = dp ? (dm ? `${dm.providerLabel} · ${dm.name}` : dp) : '';
    const saved = localStorage.getItem(CHAT_MODEL_KEY);
    if (saved && piModels.value.some((m) => m.pattern === saved)) {
      selectedModel.value = saved;
    } else if (!selectedModel.value && piModels.value.some((m) => m.configured)) {
      const first = piModels.value.find((m) => m.configured);
      if (first) selectedModel.value = first.pattern;
    }
  } catch { piModels.value = []; }
  finally { modelsLoading.value = false; }
}

async function onGateReady() {
  await Promise.all([loadKbLibraries(), loadPiModels(), loadChatWorkspaces()]);
  nextTick(() => ncInputRef.value?.focus());
}

// ========== 问候语 ==========
const greetingText = computed(() => {
  const h = new Date().getHours();
  if (h < 6) return '夜深啦，别忘了照顾好自己哦';
  if (h < 12) return '早上好，准备好开始今天了吗';
  if (h < 14) return '中午好，劳逸结合更重要';
  if (h < 18) return '下午好，继续保持节奏';
  return '晚上好，今天辛苦了';
});

// ========== 图片 ==========
const pendingImages = ref<{ data: string; mimeType: string }[]>([]);
const fileInputRef = ref<HTMLInputElement | null>(null);

function handlePaste(event: ClipboardEvent) {
  const items = event.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      event.preventDefault();
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target?.result as string;
        pendingImages.value.push({ data: dataUrl.split(',')[1], mimeType: file.type });
      };
      reader.readAsDataURL(file);
    }
  }
}

function handleImageClick() {
  fileInputRef.value?.click();
}

function handleImageUpload(event: Event) {
  const input = event.target as HTMLInputElement;
  if (!input.files) return;
  for (const file of Array.from(input.files)) {
    if (!file.type.startsWith('image/')) continue;
    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = e.target?.result as string;
      pendingImages.value.push({ data: dataUrl.split(',')[1], mimeType: file.type });
    };
    reader.readAsDataURL(file);
  }
  input.value = '';
}

function removeImage(index: number) {
  pendingImages.value.splice(index, 1);
}

// ========== 输出模式：纯对话 / 输出到笔记库 ==========
const outputMode = ref<'chat' | 'notes'>(localStorage.getItem('chat_output_mode') === 'notes' ? 'notes' : 'chat');
const outputTarget = ref('');
function setOutputMode(m: 'chat' | 'notes') {
  outputMode.value = m;
  try { localStorage.setItem('chat_output_mode', m); } catch {}
}

// ========== 发送：懒创建会话，交接给详情页发首条消息 ==========
const inputText = ref('');
const sending = ref(false);
const ncInputRef = ref<HTMLTextAreaElement | null>(null);
const HANDOFF_KEY = 'new_chat_handoff';

async function sendMessage() {
  const text = inputText.value.trim();
  if ((!text && !pendingImages.value.length) || sending.value) return;
  sending.value = true;
  const id = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  try {
    // 选了已登记的项目工作区 → 项目对话（只读查询 / 线索梳理，工作目录与提示词由主进程按 project_id 解析）；
    // 默认不选任何项目 → 笔记库上下文
    const wsId = Number(selectedWorkspaceId.value);
    const isProject = Number.isFinite(wsId) && wsId > 0;
    await API.chat.createSession(
      id,
      isProject ? wsId : null,
      '新对话',
      isProject ? 'project' : 'general',
      isProject ? 'pi' : 'general',
      'ui',
    );
    const images = pendingImages.value.map((img) => ({ data: img.data, mimeType: img.mimeType }));
    // 首条消息交给详情页发送：它的 chat 事件监听已就绪，流式回包不丢；一并交接输出模式
    try {
      sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({
        sessionId: id, text, images,
        outputMode: outputMode.value,
        outputTarget: outputMode.value === 'notes' ? outputTarget.value.trim() : '',
      }));
    } catch {}
    inputText.value = '';
    pendingImages.value = [];
    await router.replace({ path: '/chat', query: { session: id } });
  } catch (e: any) {
    alert('创建对话失败: ' + (e?.message || e));
  } finally {
    sending.value = false;
  }
}

// ========== 生命周期 ==========
onMounted(async () => {
  document.addEventListener('click', onProjDocClick);
  document.addEventListener('keydown', onProjDocKeydown);
  await Promise.all([loadKbLibraries(), loadPiModels(), loadChatWorkspaces()]);
  // 项目页「项目对话」带 ?project=ID 过来：预选该项目（仍可在下拉里切换）
  const qp = String(route.query.project || '');
  if (qp && chatWorkspaces.value.some((w) => String(w.id) === qp)) selectedWorkspaceId.value = qp;
  nextTick(() => ncInputRef.value?.focus());
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onProjDocClick);
  document.removeEventListener('keydown', onProjDocKeydown);
});
</script>

<style scoped>
.new-chat-view {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  justify-content: flex-start;
  background: var(--bg-main);
}
.nc-inner {
  width: 100%;
  max-width: 640px;
  margin: 0 auto;
  padding: 13vh 24px 40px;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.nc-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  margin-bottom: 30px;
}
.hero-mark {
  color: var(--text-primary);
  opacity: 0.13;
}
.hero-greet {
  margin: 8px 0 0;
  font-size: 26px;
  font-weight: 500;
  color: var(--text-primary);
  letter-spacing: 0.01em;
  text-align: center;
}
.proj-pick {
  position: relative;
  display: inline-flex;
  flex-shrink: 0;
}
.proj-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 27px;
  padding: 0 8px 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-main);
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
  max-width: 260px;
}
.proj-trigger:hover,
.proj-pick.open .proj-trigger {
  background: var(--surface);
  border-color: var(--primary);
  color: var(--text-primary);
}
.proj-pick.set .proj-trigger {
  background: var(--primary-soft);
  border-color: rgba(var(--primary-rgb), 0.35);
  color: var(--primary-dark);
}
html[data-theme="dark"] .proj-pick.set .proj-trigger { color: var(--primary-light); }
.proj-trigger:hover .proj-caret,
.proj-pick.set .proj-trigger:hover { color: var(--text-primary); }
.proj-trigger svg { flex-shrink: 0; color: var(--text-muted); }
.proj-pick.set .proj-trigger svg:first-child { color: var(--primary); }
.proj-trigger-tx {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proj-caret { transition: transform 0.15s; }
.proj-pick.open .proj-caret { transform: rotate(180deg); }
.proj-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 40;
  width: 300px;
  max-width: min(340px, calc(100vw - 48px));
  padding: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow-lg);
  transform-origin: top left;
}
.proj-sep { height: 1px; background: var(--border); margin: 5px 6px; }
.proj-cap {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px 5px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.2px;
}
.proj-cap span { font-size: 10.5px; font-weight: 400; opacity: 0.85; white-space: nowrap; }
.proj-list { max-height: 240px; overflow-y: auto; }
.proj-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 7px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s;
}
.proj-item:hover { background: var(--hover); }
.proj-item.on { background: var(--primary-soft); }
.proj-ic {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--primary-soft);
  color: var(--primary);
}
.proj-ic.notes {
  background: var(--warning-soft);
  color: var(--warning);
}
.proj-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.proj-name {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proj-desc {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proj-ok { color: var(--primary); flex-shrink: 0; }
.proj-none {
  padding: 8px 9px 6px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}
.proj-foot {
  margin-top: 4px;
  padding: 6px 9px 2px;
  border-top: 1px dashed var(--border);
  font-size: 10.5px;
  color: var(--text-muted);
}
.proj-pop-enter-active,
.proj-pop-leave-active { transition: opacity 0.13s ease, transform 0.13s ease; }
.proj-pop-enter-from,
.proj-pop-leave-to { opacity: 0; transform: translateY(-4px) scale(0.98); }
.nc-composer {
  width: 100%;
  margin-top: 26px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: var(--shadow-md);
  display: flex;
  flex-direction: column;
  transition: border-color 0.15s;
}
.nc-composer:focus-within { border-color: var(--primary); }
.nc-mode-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px 0;
  flex-wrap: wrap;
}
.nc-mode-seg {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--bg-main);
  flex-shrink: 0;
}
.nc-mode-seg button {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  padding: 4px 10px;
  cursor: pointer;
  transition: all 0.15s;
}
.nc-mode-seg button:hover { color: var(--text-primary); }
.nc-mode-seg button.on { background: var(--primary); color: #fff; }
.nc-out-path {
  flex: 1;
  min-width: 160px;
  font: inherit;
  font-size: 12px;
  padding: 4px 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-main);
  color: var(--text-primary);
  outline: none;
}
.nc-out-path:focus { border-color: var(--primary); }
.nc-out-tip {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 7px 14px 0;
  padding: 6px 9px;
  border-radius: 8px;
  background: var(--primary-soft);
  color: var(--text-secondary);
  font-size: 11.5px;
  line-height: 1.55;
}
.nc-out-tip svg { color: var(--primary); flex-shrink: 0; margin-top: 1px; }
.nc-out-tip code {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--surface);
  color: var(--text-primary);
}
.nc-images {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  padding: 12px 14px 0;
}
.nc-img {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border);
}
.nc-img img { width: 100%; height: 100%; object-fit: cover; }
.nc-img-del {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}
.nc-input {
  width: 100%;
  border: none;
  outline: none;
  background: none;
  resize: none;
  font: inherit;
  font-size: 14px;
  line-height: 1.7;
  color: var(--text-primary);
  padding: 8px 16px 4px;
  min-height: 84px;
}
.nc-input::placeholder { color: var(--text-muted); }
.nc-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px 10px;
}
.nc-sp { flex: 1; }
.model-pick {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 7px;
  color: var(--text-secondary);
  transition: background 0.15s;
}
.model-pick:hover { background: var(--hover); }
.model-pick svg { color: var(--text-muted); flex-shrink: 0; }
.nc-model {
  appearance: none;
  -webkit-appearance: none;
  border: none;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--text-secondary);
  outline: none;
  cursor: pointer;
  max-width: 220px;
}
.nc-model:hover { color: var(--text-primary); }
.nc-model option { color: var(--text-primary); background: var(--surface); }
.nc-tool {
  width: 30px;
  height: 30px;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}
.nc-tool:hover { background: var(--hover); color: var(--text-primary); }
.nc-send {
  width: 36px;
  height: 36px;
  border: none;
  border-radius: 50%;
  background: var(--primary);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.15s;
}
.nc-send:hover:not(:disabled) { background: var(--primary-dark); }
.nc-send:disabled { opacity: 0.4; cursor: not-allowed; }
</style>
