<template>
  <div v-if="show" class="modal-overlay" @click="close">
    <div class="modal-box modal-box-ticket" :class="{ 'is-max': maximized }" @click.stop>
      <div class="modal-header">
        <h3>{{ editingId ? '编辑工单' : '新建工单' }}</h3>
        <div class="header-actions">
          <button class="icon-btn" :title="maximized ? '还原窗口' : '全屏编辑（用整个屏幕写 Markdown）'" @click="maximized = !maximized">
            <span class="max-glyph">{{ maximized ? '⤡' : '⤢' }}</span>
          </button>
          <button class="icon-btn" @click="close"><AppIcon name="x" :size="16" /></button>
        </div>
      </div>
      <div class="modal-body">
        <!-- 标题：一行说清 -->
        <div class="form-group title-group">
          <label>标题 <em class="req">*</em></label>
          <input v-model="form.标题" class="form-control" type="text" placeholder="一句话说清这件事" @keyup.enter="save">
        </div>

        <!-- 内容：Markdown 图文，主体区域（左写右看、截图可直接粘贴） -->
        <div class="form-group content-group">
          <label>内容 <em class="hint">Markdown 图文 · 截图可直接 Ctrl+V 粘贴或拖入</em></label>
          <div class="content-editor">
            <MarkdownEditor
              :model-value="form.内容"
              :assets="contentAssets"
              :uploader="uploadTicketImage"
              :show-actions="false"
              placeholder="描述、背景、诉求…（支持 Markdown，截图可直接粘贴）"
              @update:model-value="form.内容 = $event"
              @save="save"
            />
          </div>
        </div>

        <!-- 核心字段（固定） -->
        <div class="form-row">
          <div class="form-group">
            <label>类型</label>
            <select v-model="form.类型" class="form-control">
              <option value="">未指定</option>
              <option v-for="t in typeOptions" :key="t" :value="t">{{ t }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>来源</label>
            <select v-model="form.来源" class="form-control">
              <option value="">未指定</option>
              <option v-for="s in sourceOptions" :key="s" :value="s">{{ s }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>项目 <em class="hint" title="可选项在「工单设置」里维护">选项在设置维护</em></label>
            <select v-model="form.项目" class="form-control" title="可选项在「工单设置」里维护">
              <option value="">未指定</option>
              <option v-for="p in projectOptions" :key="p" :value="p">{{ p }}</option>
            </select>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>新建人</label>
            <input v-model="form.新建人" class="form-control" type="text" placeholder="谁提的">
          </div>
          <div class="form-group">
            <label>处理人 <em class="hint" title="来自「设置 → 移动端 → 用户管理」；该用户配了通知 Webhook 会触发指派通知">用户列表</em></label>
            <input v-model="form.处理人" class="form-control" type="text" list="handlerNames" placeholder="谁跟进" title="从用户中选择；配了 Webhook 的用户会收到指派通知">
            <datalist id="handlerNames">
              <option v-for="h in handlers" :key="h.id" :value="h.name">{{ h.webhook_url ? '已配通知' : '未配通知' }}</option>
            </datalist>
          </div>
        </div>
        <div class="form-row">
          <div class="form-group">
            <label>状态</label>
            <select v-model="form.状态" class="form-control">
              <option v-for="s in statusOptions" :key="s" :value="s">{{ s }}</option>
            </select>
          </div>
          <div class="form-group">
            <label>承诺时间 <em class="hint">截止日期，也用于一次性提醒</em></label>
            <input v-model="form.承诺时间" class="form-control" type="datetime-local">
          </div>
        </div>
        <!-- 提醒设置：提醒是工单的可选属性；到点系统通知 + 可选飞书 -->
        <div class="form-group reminder-setup">
          <label>提醒设置 <em class="hint">可不开；到点系统通知，勾飞书则同时推送飞书</em></label>
          <div class="reminder-enable-row">
            <label class="reminder-check"><input v-model="form.提醒" type="checkbox"> 到点提醒</label>
            <label class="reminder-check" v-if="form.提醒"><input v-model="form.飞书通知" type="checkbox"> 同时推送飞书</label>
          </div>
          <template v-if="form.提醒">
            <div class="form-row reminder-row">
              <div class="form-group">
                <label>重复规则</label>
                <select v-model="form.提醒周期" class="form-control">
                  <option v-for="r in REMINDER_TYPE_OPTIONS" :key="r.value" :value="r.value">{{ r.label }}</option>
                </select>
              </div>
              <div class="form-group" v-if="form.提醒周期 !== 'once'">
                <label>提醒时间</label>
                <input v-model="form.提醒时间" class="form-control" type="time">
              </div>
              <div class="form-group" v-if="form.提醒周期 === 'weekly'">
                <label>星期几</label>
                <select v-model.number="form.提醒星期" class="form-control">
                  <option v-for="(d, i) in ['一', '二', '三', '四', '五', '六', '日']" :key="i" :value="i + 1">周{{ d }}</option>
                </select>
              </div>
              <div class="form-group" v-if="form.提醒周期 === 'monthly' || form.提醒周期 === 'quarterly' || form.提醒周期 === 'yearly'">
                <label>{{ form.提醒周期 === 'yearly' ? '几号' : '每月几号' }}</label>
                <input v-model.number="form.提醒日期号" class="form-control" type="number" min="1" max="31">
              </div>
              <div class="form-group" v-if="form.提醒周期 === 'yearly'">
                <label>月份</label>
                <select v-model.number="yearlyMonthValue" class="form-control">
                  <option v-for="m in 12" :key="m" :value="m">{{ m }} 月</option>
                </select>
              </div>
            </div>
            <p class="reminder-hint" v-if="form.提醒周期 === 'once'">一次性提醒按上方「承诺时间」触发；未填写承诺时间则不会提醒。</p>
            <p class="reminder-hint" v-else-if="form.提醒周期 === 'weekly'">每周{{ ['一','二','三','四','五','六','日'][(Number(form.提醒星期) || 1) - 1] }} {{ form.提醒时间 || '09:00' }} 提醒</p>
            <p class="reminder-hint" v-else-if="form.提醒周期 === 'yearly'">每年 {{ yearlyMonthValue }} 月 {{ Number(form.提醒日期号) || 1 }} 日 {{ form.提醒时间 || '09:00' }} 提醒（该月没有这一天则跳过）</p>
            <p class="reminder-hint" v-if="form.飞书通知 && !feishuReady">尚未配置飞书机器人 Webhook：到点仍会发系统通知，但不会推送飞书；请先到「设置」里配置。</p>
          </template>
        </div>
        <div class="form-group">
          <label>备注</label>
          <textarea v-model="form.备注" class="form-control" rows="2" placeholder="处理进展、跟进记录（可追加）"></textarea>
        </div>
        <!-- 处理结果：编辑时改了状态，带上本次处理结果（写入流转节点账） -->
        <div class="form-group" v-if="editingId && statusChanged">
          <label>处理结果 <em class="hint">随状态变化记入流转账，会随通知一起发出</em></label>
          <input v-model="flowResult" class="form-control" type="text" placeholder="这一步做了什么、结论是什么（可留空）">
        </div>

        <!-- 处理记录（新建/状态变化/流转自动留痕；默认收起，点标题展开） -->
        <div class="form-group collapse-sec" v-if="editingId">
          <button class="collapse-head" type="button" @click="showLogs = !showLogs">
            <AppIcon name="chevron-right" :size="12" :class="{ open: showLogs }" />
            <span>处理记录</span>
            <em class="hint">新建、状态变化、流转自动留痕 · {{ ticketLogs.length }} 条</em>
          </button>
          <div class="collapse-body" v-show="showLogs">
            <div class="log-add">
              <input
                v-model="newLogNote"
                class="form-control"
                type="text"
                placeholder="补一条处理说明（回车记录）…"
                @keyup.enter="addLogNote"
              >
              <button class="btn btn-secondary btn-sm" :disabled="!newLogNote.trim()" @click="addLogNote">记录</button>
            </div>
            <div class="log-list" v-if="ticketLogs.length">
              <div class="log-item" v-for="lg in ticketLogs" :key="lg.id">
                <span class="log-dot" :class="'log-' + lg.action"></span>
                <div class="log-main">
                  <div class="log-title">{{ logText(lg) }}</div>
                  <div class="log-time">{{ lg.created_at }}</div>
                </div>
              </div>
            </div>
            <div class="log-empty" v-else>还没有处理记录</div>
          </div>
        </div>

        <!-- 流转历史（ticket_flow_nodes 时间轴：每个节点一行，可回放整个生命周期；默认收起） -->
        <div class="form-group collapse-sec" v-if="editingId">
          <button class="collapse-head" type="button" @click="showFlow = !showFlow">
            <AppIcon name="chevron-right" :size="12" :class="{ open: showFlow }" />
            <span>流转历史</span>
            <em class="hint">每个节点一行：状态 · 处理人 · 停留时长 · 处理结果 · {{ flowNodes.length }} 节点</em>
          </button>
          <div class="collapse-body" v-show="showFlow">
            <div class="flow-list" v-if="flowNodes.length">
              <div class="flow-item" v-for="(n, i) in flowNodes" :key="n.id">
                <div class="flow-rail" :class="{ last: i === flowNodes.length - 1 }"><span class="flow-dot" :class="{ open: !n.exited_at }"></span></div>
                <div class="flow-main">
                  <div class="flow-head">
                    <span class="flow-status">{{ n.status || '（空）' }}</span>
                    <span class="flow-handler" v-if="n.handler_name">· {{ n.handler_name }}</span>
                    <span class="flow-open" v-if="!n.exited_at">当前节点</span>
                    <span class="flow-time">{{ n.entered_at }}</span>
                  </div>
                  <div class="flow-meta">
                    <span v-if="n.exited_at && n.duration_minutes != null">停留 {{ durationText(n.duration_minutes) }}</span>
                    <span v-if="n.exited_at && n.result">结果：{{ n.result }}</span>
                    <span v-if="!n.exited_at">进入节点至今</span>
                  </div>
                  <div class="flow-notify" v-if="n.notified === 1">已通知 {{ n.handler_name || '' }}</div>
                  <div class="flow-notify fail" v-else-if="n.notified === -1" :title="n.notify_error">通知失败：{{ n.notify_error || '未知原因' }}</div>
                </div>
              </div>
            </div>
            <div class="log-empty" v-else>还没有流转记录</div>
          </div>
        </div>

        <!-- 需求闭环（类型=需求：工单本身就是原始需求 → AI 整理 → 拆工单建单 → 跟进） -->
        <div class="form-group collapse-sec" v-if="editingId && isRequirement">
          <button class="collapse-head" type="button" @click="toggleReq">
            <AppIcon name="chevron-right" :size="12" :class="{ open: reqOpen }" />
            <span>需求闭环</span>
            <em class="hint">{{ reqHint }}</em>
          </button>
          <div class="collapse-body" v-show="reqOpen">
            <div class="req-actions">
              <button class="btn btn-secondary btn-sm" :disabled="!!reqBusy" @click="doOrganize">
                {{ reqBusy === 'organize' ? 'AI 整理中…' : (reqState?.analyze_md ? '重新整理' : 'AI 整理') }}
              </button>
              <button class="btn btn-primary btn-sm" :disabled="!!reqBusy || !reqState?.analyze_md" @click="doPlanTickets">
                {{ reqBusy === 'plan' ? '拆单建单中…' : '拆工单并建单' }}
              </button>
              <button class="btn btn-danger btn-sm" v-if="reqState?.auto_created" :disabled="!!reqBusy" @click="doUndoTickets">撤销本批</button>
            </div>
            <p class="req-tip">原始需求就是这张工单的「内容」：先把客户原话填进内容，点「AI 整理」会先保存工单再整理；拆出来的子工单备注里带来源需求。</p>
            <div class="req-msg" v-if="reqMsg">{{ reqMsg }}</div>
            <div class="req-err" v-if="reqState?.last_error">上次失败：{{ reqState.last_error }}</div>
            <div class="req-analyze" v-if="reqState?.analyze_md">
              <div class="req-sub">分析后的需求</div>
              <pre class="req-md">{{ reqState.analyze_md }}</pre>
            </div>
            <div class="req-children" v-if="reqState?.tickets && reqState.tickets.length">
              <div class="req-sub">派生工单 {{ reqState.tickets.length }} 张</div>
              <div class="req-child" v-for="t in reqState.tickets" :key="t.link_id">
                <span class="req-child-title">{{ t.title || '（工单已删除）' }}</span>
                <span class="req-child-status">{{ t.status || '-' }}</span>
                <span class="req-child-status" v-if="t.handler">{{ t.handler }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 自定义字段（在「工单设置」里增删，这里只填写） -->
        <div class="custom-fields" v-if="customFields.length">
          <div class="cf-label">自定义字段 <em class="hint">在右上角「工单设置」里管理</em></div>
          <div class="form-row" v-for="cf in customFields" :key="cf.name">
            <div class="form-group">
              <label>{{ cf.displayName || cf.name }}</label>
              <input v-model="form[cf.name]" class="form-control" type="text" :placeholder="cf.placeholder || ''">
            </div>
          </div>
        </div>
      </div>
      <div class="modal-footer">
        <span class="draft-hint" v-if="draftSavedAt">草稿已自动保存 {{ draftSavedAt }} · 停止输入后约 1 秒落盘</span>
        <span class="note-file-hint" v-if="noteFilePath" :title="'笔记库内相对路径：' + noteFilePath">笔记库：{{ noteFilePath }}</span>
        <button v-if="editingId" class="btn btn-secondary" :disabled="workBusy" @click="openWorkItem"><AppIcon name="link" :size="13" />{{ workBusy ? '处理中…' : '归入工作项' }}</button>
        <button class="btn btn-secondary" @click="close">取消</button>
        <button class="btn btn-primary" :disabled="!form.标题?.trim()" @click="save">保存</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 工单表单弹窗（TicketFormModal）
 * 新建/编辑工单的统一入口。数据与 schema 逻辑在 useTickets 组合式函数里，
 * 这里只管表单状态与弹窗开关。
 */
import { ref, watch, computed } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '@/components/AppIcon.vue';
import MarkdownEditor from '@/components/MarkdownEditor.vue';
import { useTickets, ticketReminderOf, REMINDER_TYPE_OPTIONS } from '@/composables/useTickets';

const props = defineProps<{ show: boolean; editingId: number | null; initial?: Record<string, any> | null }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const router = useRouter();
const workBusy = ref(false);

const {
  customFields, statusOptions, typeOptions, sourceOptions, projectOptions,
  save: saveTicket, blankForm,
  ticketLogs, loadLogs,
  flowNodes, loadFlowNodes, handlers, loadHandlers,
  addLogNote: addLogNoteApi,
} = useTickets();

const form = ref<Record<string, any>>(blankForm());
const feishuReady = ref(false);
const REMINDER_FORM_KEYS = new Set(['提醒', '提醒周期', '提醒时间', '提醒星期', '提醒日期号', '提醒月日', '飞书通知']);
const yearlyMonthValue = computed({
  get: () => {
    const m = Number(String(form.value.提醒月日 || '1-1').split('-')[0]);
    return m >= 1 && m <= 12 ? m : 1;
  },
  set: (m: number) => {
    const d = Number(String(form.value.提醒日期号) || 1) || 1;
    form.value.提醒月日 = `${Number(m) || 1}-${d}`;
  },
});
watch(() => form.value.提醒日期号, (d) => {
  if (form.value.提醒周期 !== 'yearly') return;
  form.value.提醒月日 = `${yearlyMonthValue.value}-${Number(d) || 1}`;
});
async function loadFeishuReady(): Promise<void> {
  try { const cfg = await API.config.get(); feishuReady.value = !!cfg.feishuWebhookUrl; } catch { feishuReady.value = false; }
}
const newLogNote = ref('');
/** 追溯区折叠：处理记录 / 流转历史默认收起，点标题展开（弹窗太挤时先收掉这两块） */
const showLogs = ref(false);
const showFlow = ref(false);
/** 处理结果：随状态变化一起写入库 + 发通知 */
const flowResult = ref('');
/** 打开表单时记下原状态，用于检测「本次编辑改了状态」 */
const origStatus = ref('');

// ========== 草稿自动保存（localStorage，防闪退/误关丢内容） ==========
const DRAFT_PREFIX = 'ticket_draft_';
const draftKey = computed(() => DRAFT_PREFIX + (props.editingId ?? 'new'));
const draftSavedAt = ref('');
let draftTimer: ReturnType<typeof setTimeout> | null = null;

function fmtDraftTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function saveDraft(): void {
  try {
    localStorage.setItem(draftKey.value, JSON.stringify({ form: { ...form.value }, savedAt: Date.now() }));
    draftSavedAt.value = fmtDraftTime(Date.now());
  } catch { /* localStorage 满了等场景静默跳过，不打断编辑 */ }
}

function loadDraft(): { form: Record<string, any>; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(draftKey.value);
    if (!raw) return null;
    const d = JSON.parse(raw);
    return d && d.form ? d : null;
  } catch { return null; }
}

function clearDraft(): void {
  try { localStorage.removeItem(draftKey.value); } catch {}
  draftSavedAt.value = '';
}

/** 打开弹窗时装入的表单快照：没动过（与快照一致）不落草稿，避免「打开即存」把有内容的旧草稿顶掉 */
const loadedSnapshot = ref('');

watch(form, () => {
  // 两种情况不存草稿：① 与打开时装入的内容一致（打开赋值本身也会触发 watch）；② 内容为空
  let unchanged = false;
  try { unchanged = JSON.stringify(form.value) === loadedSnapshot.value; } catch {}
  if (unchanged || !String(form.value.内容 || '').trim()) return;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 600);   // 停止输入 600ms 后落盘
}, { deep: true });

// ========== 需求闭环（类型=需求的工单） ==========
const API = window.electronAPI;

/** 从已保存工单归入工作项：已有归属就打开原工作项，没有就新建一个并挂上本工单 */
async function openWorkItem() {
  if (!props.editingId || workBusy.value) return;
  workBusy.value = true;
  try {
    const existing = await API.work.byEntity('ticket', String(props.editingId));
    const item = Array.isArray(existing) && existing.length
      ? existing[0]
      : await API.work.fromTicket(props.editingId);
    emit('close');
    await router.push(`/work/${item.id}`);
  } catch (e: any) {
    window.alert(e?.message || String(e));
  } finally {
    workBusy.value = false;
  }
}

// ========== 内容里的图片（Markdown 图文） ==========
/** 内容里引用的图片 → dataURL（预览用；上传后由编辑器自己的预览缓存先顶上） */
const contentAssets = ref<Record<string, string>>({});
/** 全屏编辑（弹窗铺满屏幕，方便写 Markdown 大段内容） */
const maximized = ref(false);

async function loadContentAssets(text: string): Promise<void> {
  const md = String(text || '');
  // 新引用在笔记库（_附件/…），兼容旧版用户目录（assets/…）
  if (!md.includes('_附件/') && !md.includes('assets/')) { contentAssets.value = {}; return; }
  try { contentAssets.value = await API.ticket.readAssets(md); } catch { contentAssets.value = {}; }
}

/** 工单内容插图：落盘到笔记库 工单/_附件/，md 里存相对引用 */
function uploadTicketImage(dataUrl: string) {
  return API.ticket.image.upload(dataUrl);
}

/** 该工单在笔记库里的镜像文件（相对笔记库根，笔记库换位置也不失效） */
const noteFilePath = ref('');const isRequirement = computed(() => String(form.value.类型 || '').trim() === '需求');
const reqOpen = ref(false);
const reqState = ref<any>(null);
const reqBusy = ref<'' | 'organize' | 'plan'>('');
const reqMsg = ref('');
const reqHint = computed(() => {
  if (!reqState.value) return 'AI 整理 · 拆工单建单 · 跟进';
  const n = (reqState.value.tickets || []).length;
  const stage = reqState.value.pipeline_state === 'running' ? '整理中'
    : reqState.value.pipeline_state === 'paused' ? '卡点待处理'
    : reqState.value.analyze_md ? (n ? `已拆 ${n} 张工单` : '已整理待拆单') : '未整理';
  return stage;
});

async function loadReqState(): Promise<void> {
  reqMsg.value = '';
  if (!props.editingId || !isRequirement.value) { reqState.value = null; return; }
  try { reqState.value = await API.requirement.byTicket(props.editingId); } catch { reqState.value = null; }
}

function toggleReq(): void {
  reqOpen.value = !reqOpen.value;
  if (reqOpen.value) void loadReqState();
}

async function doOrganize(): Promise<void> {
  if (!props.editingId || reqBusy.value) return;
  if (!String(form.value.内容 || '').trim()) { alert('先把客户原话填进「内容」再整理'); return; }
  reqBusy.value = 'organize';
  reqMsg.value = '保存工单并 AI 整理中…（20～60 秒）';
  try {
    await saveTicket(form.value, props.editingId);   // 原话=工单内容，必须先落库
    reqState.value = await API.requirement.organizeByTicket(props.editingId);
    reqMsg.value = '整理完成：先看「分析后的需求」，再拆工单';
  } catch (e: any) {
    reqMsg.value = '';
    alert('AI 整理失败: ' + (e?.message || e));
    await loadReqState();
  } finally {
    reqBusy.value = '';
  }
}

async function doPlanTickets(): Promise<void> {
  if (!props.editingId || reqBusy.value) return;
  reqBusy.value = 'plan';
  reqMsg.value = 'AI 拆单并建单中…（20～60 秒）';
  try {
    const res = await API.requirement.planByTicket(props.editingId);
    reqState.value = res.requirement;
    reqMsg.value = `已建单 ${(res.created || []).length} 张：${(res.created || []).map(c => '#' + c.ticketId).join('、')}`;
  } catch (e: any) {
    reqMsg.value = '';
    alert('拆工单失败: ' + (e?.message || e));
    await loadReqState();
  } finally {
    reqBusy.value = '';
  }
}

async function doUndoTickets(): Promise<void> {
  if (!props.editingId || reqBusy.value) return;
  if (!confirm('撤销本批自动建的工单？关联工单会被删除，需求回到「已整理」。')) return;
  try {
    reqState.value = await API.requirement.undoByTicket(props.editingId);
    reqMsg.value = '已撤销本批工单';
  } catch (e: any) {
    alert('撤销失败: ' + (e?.message || e));
  }
}

/** 当前编辑的工单（处理记录挂在它身上） */
function currentTicket(): any {
  return props.initial ? { id: props.editingId, ...props.initial } : null;
}

/** 处理记录一行文案（与主进程 ticket-tracker 的 action 对齐） */
function logText(lg: any): string {
  const from = String(lg.from_value || '');
  const to = String(lg.to_value || '');
  switch (lg.action) {
    case 'create': return to ? `新建工单「${to}」` : '新建工单';
    case 'delete': return from ? `删除工单（原「${from}」）` : '删除工单';
    case 'status': return `状态变化：${from || '（空）'} → ${to}`;
    case 'note': return String(lg.note || '备注');
    default: return lg.field ? `${lg.field}变更：${from || '（空）'} → ${to}` : String(lg.note || '更新');
  }
}

/** 本次编辑是否改了状态（决定「处理结果」输入框是否出现） */
const statusChanged = computed(() => props.editingId != null && String(form.value.状态 || '').trim() !== origStatus.value);

/** 停留时长文案 */
function durationText(m: number): string {
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60);
  if (h < 48) return h + ' 小时';
  return Math.round(h / 24) + ' 天';
}

// 打开时同步表单：editingId 为空 → 空白新建；有 initial → 复制编辑 + 载入日志
watch(() => props.show, async (v) => {
  if (!v) return;
  showLogs.value = false;
  showFlow.value = false;
  const base = blankForm();
  if (props.initial) {
    for (const k of Object.keys(base)) {
      if (REMINDER_FORM_KEYS.has(k)) continue;
      if (props.initial[k] != null) base[k] = String(props.initial[k]);
    }
    const rem = ticketReminderOf(props.initial);
    base['提醒'] = rem.enabled;
    base['提醒周期'] = rem.type;
    base['提醒时间'] = rem.time;
    base['提醒星期'] = rem.day_of_week;
    base['提醒日期号'] = rem.day_of_month;
    base['提醒月日'] = rem.month_day;
    base['飞书通知'] = rem.notify_feishu;
  }
  form.value = base;
  void loadFeishuReady();
  // 草稿恢复：上次编辑没保存（闪退/误关）→ 询问是否找回
  draftSavedAt.value = '';
  const draft = loadDraft();
  if (draft && JSON.stringify(draft.form) !== JSON.stringify(base)) {
    if (window.confirm(`检测到上次未保存的编辑内容（${fmtDraftTime(draft.savedAt)} 存的草稿），是否恢复？\n点「取消」则丢弃草稿，从当前内容开始。`)) {
      for (const k of Object.keys(base)) {
        if (draft.form[k] != null) base[k] = REMINDER_FORM_KEYS.has(k) ? draft.form[k] : String(draft.form[k]);
      }
      form.value = { ...base };
      draftSavedAt.value = fmtDraftTime(draft.savedAt);
    } else {
      clearDraft();
    }
  }
  // 记下装载快照（含恢复的草稿）：之后只有用户真正改动过才存草稿
  try { loadedSnapshot.value = JSON.stringify(form.value); } catch { loadedSnapshot.value = ''; }
  newLogNote.value = '';
  flowResult.value = '';
  // 原状态取工单真实状态（不能取草稿的，否则草稿改过状态时「处理结果」检测失真）
  origStatus.value = String(props.initial?.['状态'] || '').trim();
  void loadHandlers();   // 处理人 datalist 需要
  reqOpen.value = false;
  reqState.value = null;
  reqMsg.value = '';
  contentAssets.value = {};
  void loadContentAssets(base['内容']);
  // 新建/编辑默认用大窗（内容区是主体），右上 ⤡ 可还原
  maximized.value = true;
  noteFilePath.value = '';
  if (props.editingId) {
    const t = currentTicket();
    void loadLogs(t);
    void loadFlowNodes(t);
    try { noteFilePath.value = await API.ticket.noteFile(props.editingId); } catch { noteFilePath.value = ''; }
  }
});

function close(): void { emit('close'); }

async function save(): Promise<void> {
  if (!form.value.标题?.trim()) return;
  // 提醒属性归一成稳定类型（复选框布尔 / 数字 / 每年月日）
  form.value.提醒 = !!form.value.提醒;
  form.value.飞书通知 = !!form.value.飞书通知;
  form.value.提醒星期 = Math.min(7, Math.max(1, Number(form.value.提醒星期) || 1));
  form.value.提醒日期号 = Math.min(31, Math.max(1, Number(form.value.提醒日期号) || 1));
  if (form.value.提醒周期 === 'yearly') form.value.提醒月日 = `${yearlyMonthValue.value}-${form.value.提醒日期号}`;
  // 状态变了 → 把「处理结果」并进备注尾部，供流转引擎写节点账 + 随通知发出
  if (props.editingId && statusChanged.value && flowResult.value.trim()) {
    const remark = String(form.value.备注 || '').trim();
    form.value.备注 = remark ? remark + '；结果：' + flowResult.value.trim() : '结果：' + flowResult.value.trim();
  }
  await saveTicket(form.value, props.editingId);
  clearDraft();   // 保存成功才清草稿；失败/闪退时草稿还在
  close();
}

async function addLogNote(): Promise<void> {
  const t = currentTicket();
  const note = newLogNote.value.trim();
  if (!t || !note) return;
  const ok = await addLogNoteApi(t, note);
  if (!ok) { alert('记录失败'); return; }
  newLogNote.value = '';
}
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  top: 0; left: 0; right: 0; bottom: 0;
  background: rgba(0,0,0,0.5);
  display: flex;
  justify-content: center;
  align-items: center;
  z-index: 1000;
}
.modal-box {
  background: var(--surface);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  max-width: 90%;
  max-height: 90vh;
  overflow-y: auto;
  width: 520px;
}
.modal-box-ticket {
  width: 1040px;
  max-width: 94vw;
  max-height: 92vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;           /* 表头/表尾固定，只让正文滚动 */
}
.modal-box-ticket .modal-header,
.modal-box-ticket .modal-footer { flex-shrink: 0; }
.modal-box-ticket .modal-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 20px; }

/* 内容区（主体）：Markdown 图文编辑器 */
.title-group { margin-bottom: 8px; }
.content-group { margin-bottom: 10px; }
.content-editor {
  display: flex;
  height: clamp(300px, 46vh, 560px);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--surface);
}

/* 全屏编辑：弹窗铺满屏幕，内容区吃掉剩余高度（只留标题、表头与表尾） */
.modal-box-ticket.is-max {
  width: 98vw;
  max-width: 98vw;
  height: 96vh;
  max-height: 96vh;
}
.modal-box-ticket.is-max .content-editor { height: calc(96vh - 210px); }

.header-actions { display: flex; align-items: center; gap: 4px; }
.max-glyph { font-size: 15px; line-height: 1; }
.note-file-hint {
  margin-right: auto;
  font-size: 11.5px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.draft-hint {
  margin-right: auto;
  font-size: 11px;
  color: var(--text-muted);
}
.draft-hint + .note-file-hint { margin-right: 0; margin-left: 12px; }
.modal-body .form-row { gap: 10px; }
.modal-body .form-row .form-group { margin-bottom: 8px; }
.modal-body .form-group { margin-bottom: 10px; }

/* 追溯区折叠头（处理记录 / 流转历史） */
.collapse-sec { margin-bottom: 10px; }
.collapse-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 6px 2px;
  background: none;
  border: none;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
  text-align: left;
}
.collapse-head:hover { color: var(--text-primary); }
.collapse-head svg { transition: transform 0.15s ease; flex-shrink: 0; }
.collapse-head svg.open { transform: rotate(90deg); }
.collapse-head .hint { margin-left: auto; font-weight: 400; }
.collapse-body { padding-top: 4px; }
.modal-header {
  padding: 16px 20px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.modal-header h3 { font-size: 16px; font-weight: 600; }
.modal-body { padding: 20px; }
.modal-footer {
  padding: 16px 20px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.icon-btn { background: none; border: none; color: var(--text-secondary); cursor: pointer; padding: 4px; }
.cf-label .hint { font-size: 11px; color: var(--text-muted); font-style: normal; margin-left: 6px; }

.form-group { margin-bottom: 12px; }
.form-group label { display: block; font-size: 13px; font-weight: 500; color: var(--text-secondary); margin-bottom: 4px; }
.form-group .req { color: #dc2626; }
.form-group .hint { color: var(--text-tertiary); font-style: normal; margin-left: 6px; font-weight: 400; }
.form-row { display: flex; gap: 12px; }
.form-row .form-group { flex: 1; }
textarea.form-control { resize: vertical; }

.custom-fields { border-top: 1px dashed var(--border); padding-top: 10px; margin-top: 6px; }
.cf-label { font-size: 12px; color: var(--text-tertiary); margin-bottom: 8px; }

/* ========== 处理记录（日志流） ========== */
.log-add { display: flex; gap: 8px; margin-bottom: 8px; }
.log-add .form-control { flex: 1; }
.log-list {
  display: flex; flex-direction: column;
  max-height: 220px; overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}
.log-item { display: flex; align-items: flex-start; gap: 8px; padding: 7px 10px; border-bottom: 1px solid var(--border); }
.log-item:last-child { border-bottom: none; }
.log-dot {
  width: 7px; height: 7px; border-radius: 50%;
  margin-top: 5px; flex-shrink: 0;
  background: var(--text-muted);
}
.log-dot.log-create { background: var(--primary); }
.log-dot.log-status { background: var(--warning); }
.log-dot.log-note { background: var(--success, #16a34a); }
.log-dot.log-delete { background: var(--danger); }
.log-main { flex: 1; min-width: 0; }
.log-title { font-size: 12px; color: var(--text-primary); line-height: 1.45; word-break: break-all; }
.log-time { font-size: 10.5px; color: var(--text-muted); font-family: var(--font-mono); margin-top: 2px; }
.log-empty { font-size: 12px; color: var(--text-muted); padding: 10px; text-align: center; border: 1px dashed var(--border); border-radius: var(--radius-sm); }

/* ========== 流转历史（节点时间轴） ========== */
.flow-list {
  display: flex; flex-direction: column;
  max-height: 260px; overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  padding: 8px 10px;
}
.flow-item { display: flex; gap: 8px; }
.flow-rail { display: flex; flex-direction: column; align-items: center; width: 12px; flex-shrink: 0; }
.flow-dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: var(--text-muted); flex-shrink: 0; margin-top: 5px;
}
.flow-dot.open { background: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.flow-rail::after { content: ''; flex: 1; width: 1px; background: var(--border); margin-top: 2px; }
.flow-rail.last::after { display: none; }
.flow-main { flex: 1; min-width: 0; padding-bottom: 10px; }
.flow-head { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; }
.flow-status { font-size: 12.5px; font-weight: 600; color: var(--text-primary); }
.flow-handler { font-size: 11.5px; color: var(--text-secondary); }
.flow-open { font-size: 10px; color: var(--primary); border: 1px solid var(--primary); border-radius: 8px; padding: 0 6px; }
.flow-time { font-size: 10.5px; color: var(--text-muted); font-family: var(--font-mono); margin-left: auto; }
.flow-meta { display: flex; gap: 10px; flex-wrap: wrap; font-size: 11.5px; color: var(--text-tertiary); margin-top: 2px; }
.flow-notify { font-size: 10.5px; color: var(--success, #16a34a); margin-top: 1px; }
.flow-notify.fail { color: var(--danger); word-break: break-all; }

/* ========== 需求闭环 ========== */
.req-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.req-tip { font-size: 11.5px; color: var(--text-tertiary); line-height: 1.6; margin: 0 0 8px; }
.req-msg { font-size: 12px; color: var(--primary); margin-bottom: 8px; }
.req-err {
  font-size: 12px; color: var(--danger); background: var(--danger-soft);
  border-radius: var(--radius-sm); padding: 6px 10px; margin-bottom: 8px;
  word-break: break-all;
}
.req-sub { font-size: 11.5px; font-weight: 600; color: var(--text-secondary); margin: 8px 0 4px; }
.req-md {
  margin: 0;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-primary);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  font-family: inherit;
}
.req-child {
  display: flex; align-items: center; gap: 8px;
  padding: 5px 0; border-bottom: 1px dashed var(--border);
  font-size: 12.5px;
}
.req-child:last-child { border-bottom: none; }
.req-child-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.req-child-status { font-size: 10.5px; color: var(--text-muted); background: var(--surface-2); border-radius: 8px; padding: 0 6px; }
.reminder-enable-row { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; margin-top: 2px; }
.reminder-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text-secondary); cursor: pointer; font-weight: 400; }
.reminder-check input { width: 15px; height: 15px; margin: 0; accent-color: var(--primary); }
.reminder-row { margin-top: 8px; }
.reminder-hint { margin: 6px 0 0; font-size: 12px; line-height: 1.6; color: var(--text-muted); }
</style>
