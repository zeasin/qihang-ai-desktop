/**
 * 昨日简报 · qihang-site 官网数据采集。
 *
 * 复用 MCP 数据源配置（mcpServers 中启用的 qihang-site），主进程直连调用，不经 AI：
 *   1) describe_metrics 取状态编码对照（中文标签）；
 *   2) count_index（按 create_time 与 updatedOnly 各一次）看昨日各业务域的新增 / 变更量；
 *   3) 对昨日有数据的业务域用 list_* 拉明细，按业务字段压缩成行，交给简报主汇总。
 * 约束沿用服务端说明：时间窗 ≤31 天（这里只查昨日一天）、单页 ≤500；失败只记录、不阻塞简报。
 */
import * as appConfig from '../services/app-config';
import { listServers, callServerTool } from '../services/mcp-manager';
import logger from '../services/logger';

export interface SiteDomainCount {
  domain: string;
  label: string;
  created: number;
  updated: number;
}

export interface SiteSide {
  available: boolean;
  error?: string;
  serverName?: string;
  totalCreated: number;
  totalUpdated: number;
  counts: SiteDomainCount[];
  /** 供主汇总使用的官网数据段（不含外层「## 昨日官网数据动态」标题） */
  lines: string[];
  detailCount: number;
}

type FieldSpec = string | string[];

interface DomainDef {
  domain: string;
  tool: string;
  label: string;
  fields: FieldSpec[];
  enumFields?: Record<string, string>;
  supportsUpdated?: boolean;
  maxRecords?: number;
}

const DOMAIN_DEFS: DomainDef[] = [
  {
    domain: 'leads', tool: 'list_leads', label: '线索', supportsUpdated: true, maxRecords: 20,
    fields: ['createTime', 'updateTime', 'channel', 'source', 'productInterest', 'requirement', 'status', 'intentScore', 'contactName', 'contactCompany', 'contactPhone', 'email', 'sourceNote'],
    enumFields: { status: 'crm_lead.status' },
  },
  {
    domain: 'contactMessages', tool: 'list_contact_messages', label: '官网留言', supportsUpdated: true, maxRecords: 20,
    fields: ['createTime', 'updateTime', 'name', 'company', 'phone', 'email', 'product', 'message', 'refSource', 'status'],
    enumFields: { status: 'contact_message.status' },
  },
  {
    domain: 'followups', tool: 'list_followups', label: '跟进记录', maxRecords: 20,
    fields: ['createTime', 'content', 'way', 'nextFollowup', 'followerId', 'leadId', 'customerId'],
  },
  {
    domain: 'workOrders', tool: 'list_work_orders', label: '工单', supportsUpdated: true, maxRecords: 20,
    fields: ['createTime', 'updateTime', 'title', 'content', 'result', 'type', 'priority', 'source', 'status', 'assigneeId', 'finishTime'],
    enumFields: { status: 'svc_work_order.status', priority: 'svc_work_order.priority', type: 'svc_work_order.type', source: 'svc_work_order.source' },
  },
  {
    domain: 'workItems', tool: 'list_work_items', label: '需求/BUG工作项', supportsUpdated: true, maxRecords: 20,
    fields: ['createTime', 'updateTime', 'title', 'description', 'reqType', 'type', 'status', 'priority', 'severity', 'progress', 'moduleName', 'finishTime'],
    enumFields: { status: 'prj_workitem.status', type: 'prj_workitem.type' },
  },
  {
    domain: 'serviceOrders', tool: 'list_service_orders', label: '服务订单', supportsUpdated: true, maxRecords: 15,
    fields: ['createTime', 'orderNo', 'serviceName', 'price', 'amount', 'unit', 'payStatus', 'payTime', 'status', 'adminRemark', 'contactName', 'contactPhone'],
    enumFields: { payStatus: 'svc_order.pay_status' },
  },
  {
    domain: 'payments', tool: 'list_payments', label: '收款记录', maxRecords: 15,
    fields: ['createTime', 'paymentNo', 'period', 'amount', 'paymentDate', 'method'],
  },
  {
    domain: 'opportunities', tool: 'list_opportunities', label: '商机', supportsUpdated: true, maxRecords: 15,
    fields: ['createTime', ['updateTime', 'updatedAt'], ['stage', 'stageName'], 'probability', 'amount', 'expectedCloseDate', 'actualCloseDate', 'lossReason', 'lastActivityAt', ['name', 'title']],
  },
  {
    domain: 'stageHistories', tool: 'list_stage_histories', label: '商机阶段流转', maxRecords: 15,
    fields: [['createTime', 'createdAt'], 'oldStage', 'newStage', 'modifiedBy', 'transitionDate', 'comment'],
  },
  {
    domain: 'customers', tool: 'list_customers', label: '客户', supportsUpdated: true, maxRecords: 15,
    fields: ['createTime', 'updateTime', 'name', 'industry', 'scale', 'province', 'city', 'segment', 'intentScore', 'demandTags', 'ownerId', 'nextFollowup'],
  },
  {
    domain: 'projects', tool: 'list_projects', label: '项目', supportsUpdated: true, maxRecords: 15,
    fields: ['createTime', 'updateTime', 'projectNo', 'name', 'status', 'startDate', 'plannedEndDate', 'actualEndDate', 'ownerId', 'description'],
    enumFields: { status: 'prj_project.status' },
  },
  {
    domain: 'tasks', tool: 'list_tasks', label: '开发任务', supportsUpdated: true, maxRecords: 15,
    fields: ['createTime', 'updateTime', 'title', 'status', 'progress', 'dueDate', 'assigneeId'],
    enumFields: { status: 'prj_task.status' },
  },
  {
    domain: 'aiChats', tool: 'list_ai_chats', label: '官网AI/公众号对话', maxRecords: 20,
    fields: ['createTime', 'sessionUuid', 'role', 'source', 'content'],
  },
  {
    domain: 'assistMessages', tool: 'list_assist_messages', label: '在线客服对话', maxRecords: 20,
    fields: ['createTime', ['conversationNo', 'conversationId'], 'role', 'staffName', 'source', 'content'],
  },
  {
    domain: 'feishuMessages', tool: 'list_feishu_messages', label: '官网飞书机器人消息', maxRecords: 15,
    fields: ['createTime', 'chatType', 'intent', 'text', 'reply'],
  },
  {
    domain: 'touches', tool: 'list_touches', label: '触点事件', maxRecords: 15,
    fields: ['createTime', 'eventType', 'intentScore', 'demandTags', 'leadId', 'customerId', 'name', 'message', 'product', 'event'],
    enumFields: { eventType: 'crm_touch.event_type' },
  },
  {
    domain: 'contacts', tool: 'list_contacts', label: '联系人', maxRecords: 10,
    fields: ['createTime', 'updateTime', 'name', 'phone', 'email', 'position', 'isPrimary', 'customerId'],
  },
];

/** describe_metrics 不可用时的兜底状态标签（与官网后台枚举一致） */
const FALLBACK_ENUMS: Record<string, Record<string, string>> = {
  'crm_lead.status': { '0': '新询价', '1': '跟进中', '2': '已转化', '3': '无效', '4': '需求不符', '5': '失联', '6': '预算不足', '7': '开源服务意向' },
  'contact_message.status': { '0': '待处理', '1': '处理中', '2': '已处理', '-1': '无效/关闭' },
  'svc_work_order.status': { '0': '待处理', '1': '处理中', '2': '已完成', '3': '已关闭' },
  'svc_order.pay_status': { '0': '待收款', '1': '已收款' },
  'prj_workitem.status': { '0': '新建', '1': '已分配', '2': '开发中', '3': '开发完成', '4': '已发布', '5': '已完成', '6': '已关闭' },
  'prj_workitem.type': { feature: '需求', customize: '定制开发', optimize: '优化', bug: '缺陷' },
  'prj_project.status': { '0': '进行中', '1': '已交付', '2': '已关闭' },
  'prj_task.status': { '0': '待开发', '1': '开发中', '2': '已完成', '3': '已跳过' },
  'crm_touch.event_type': { ai_chat: 'AI 对话', wx_follow: '公众号关注', wx_message: '公众号消息', wx_scan_login: '扫码登录', wx_code_login: '验证码登录', download: '下载', contact_submit: '联系表单', demo_submit: '预约演示' },
};

function buildEnumMaps(metricsText: string): Record<string, Record<string, string>> {
  const maps: Record<string, Record<string, string>> = { ...FALLBACK_ENUMS };
  try {
    const parsed = JSON.parse(String(metricsText || '').trim());
    for (const e of (parsed?.enums || [])) {
      if (!e || !e.field) continue;
      const m: Record<string, string> = {};
      for (const v of (e.values || [])) m[String(v.code)] = String(v.label);
      if (Object.keys(m).length) maps[String(e.field)] = m;
    }
  } catch { /* 指标说明不是 JSON 时用兜底枚举 */ }
  return maps;
}

function pickServer() {
  const servers = listServers().filter((s) => s.enabled);
  let configured = '';
  try { configured = String(appConfig.getConfig('briefSiteServer') || '').trim(); } catch { /* 忽略 */ }
  if (configured) {
    const hit = servers.find((s) => s.id === configured || s.name === configured);
    if (hit) return hit;
  }
  return servers.find((s) => s.name === 'qihang-site')
    || servers.find((s) => /qihang[-_]?site/i.test(s.name) || /qihang[-_]?site/i.test(s.url))
    || null;
}

function countRowsToMap(rows: any[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of (rows || [])) {
    if (!r || typeof r !== 'object') continue;
    const d = String(r.domain || '').trim();
    if (!d) continue;
    out[d] = Number(r.rows ?? r.count ?? 0) || 0;
  }
  return out;
}

function fmtTimeValue(v: any): string {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return s;
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return s;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function compactRecord(def: DomainDef, rec: any, enums: Record<string, Record<string, string>>): string {
  const out: Record<string, any> = {};
  const take = (spec: FieldSpec): { key: string; val: any } | null => {
    const keys = Array.isArray(spec) ? spec : [spec];
    for (const k of keys) {
      if (rec && rec[k] !== undefined && rec[k] !== null && String(rec[k]).trim() !== '') return { key: k, val: rec[k] };
    }
    return null;
  };
  for (const spec of def.fields) {
    const hit = take(spec);
    if (!hit) continue;
    let val: any = hit.val;
    // 状态/类型枚举：补上中文标签，AI 无需猜编码
    const enumField = def.enumFields?.[hit.key];
    if (enumField && enums[enumField]) {
      const label = enums[enumField][String(val)];
      if (label) val = `${val}(${label})`;
    } else if (typeof val === 'string' && /(?:time|date|at)$/i.test(hit.key)) {
      val = fmtTimeValue(val);
    }
    if (typeof val === 'string') {
      val = val.replace(/\s+/g, ' ').trim();
      if (val.length > 180) val = val.slice(0, 180) + '…';
    } else if (typeof val === 'object') {
      const s = JSON.stringify(val);
      val = s.length > 180 ? s.slice(0, 180) + '…' : s;
    }
    out[hit.key] = val;
  }
  return JSON.stringify(out);
}

const MAX_DETAIL_CHARS = 12_000;
const TOOL_TIMEOUT_MS = 30_000;

/**
 * 拉取 qihang-site 昨日（dk = YYYY-MM-DD）数据并压成简报素材。
 * 未配置 / 未启用 / 连接失败时返回 available=false，不抛异常。
 */
export async function collectSiteSide(dk: string): Promise<SiteSide> {
  const empty = (error?: string, serverName?: string): SiteSide => ({
    available: false, error, serverName, totalCreated: 0, totalUpdated: 0, counts: [], lines: [], detailCount: 0,
  });
  const server = pickServer();
  if (!server) return empty('未配置或未启用 qihang-site 数据源');

  try {
    const [metricsRes, createdRes, updatedRes] = await Promise.all([
      callServerTool(server.id, 'describe_metrics', {}, TOOL_TIMEOUT_MS),
      callServerTool(server.id, 'count_index', { from: dk, to: dk }, TOOL_TIMEOUT_MS),
      callServerTool(server.id, 'count_index', { from: dk, to: dk, updatedOnly: true }, TOOL_TIMEOUT_MS),
    ]);
    if (!createdRes.ok && !updatedRes.ok) {
      return empty(createdRes.error || updatedRes.error || 'count_index 调用失败', server.name);
    }
    const enums = buildEnumMaps(metricsRes.ok ? metricsRes.text : '');
    const createdMap = countRowsToMap(createdRes.ok ? createdRes.rows : []);
    const updatedMap = countRowsToMap(updatedRes.ok ? updatedRes.rows : []);

    const counts: SiteDomainCount[] = [];
    let totalCreated = 0;
    let totalUpdated = 0;
    for (const def of DOMAIN_DEFS) {
      const created = createdMap[def.domain] || 0;
      const updated = updatedMap[def.domain] || 0;
      if (!created && !updated) continue;
      counts.push({ domain: def.domain, label: def.label, created, updated });
      totalCreated += created;
      totalUpdated += updated;
    }
    if (!counts.length) {
      return {
        available: true, serverName: server.name, totalCreated: 0, totalUpdated: 0, counts: [],
        lines: [`- 昨日（${dk}）官网后台无新增或更新的业务记录。`], detailCount: 0,
      };
    }

    const summaryParts = counts.map((c) => {
      const bits = [`新增 ${c.created}`];
      const extra = c.updated - c.created;
      if (extra > 0) bits.push(`存量更新 ${extra}`);
      return `${c.label} ${bits.join(' / ')}`;
    });
    const lines: string[] = [
      `- 昨日（${dk}）官网后台新增记录 ${totalCreated} 条，含存量更新共变更 ${totalUpdated} 条，涉及 ${counts.length} 个业务域：${summaryParts.join('；')}。`,
    ];
    let used = lines[0].length;
    let detailCount = 0;

    for (const c of counts) {
      const def = DOMAIN_DEFS.find((d) => d.domain === c.domain);
      if (!def) continue;
      const extraUpdated = Math.max(0, c.updated - c.created);
      const useUpdatedFilter = c.created === 0 && extraUpdated > 0 && !!def.supportsUpdated;
      if (c.created === 0 && !useUpdatedFilter) continue;
      const args: Record<string, any> = {
        from: dk, to: dk, page: 1,
        size: Math.min(200, Math.max(1, def.maxRecords || 15)),
      };
      if (useUpdatedFilter) args.updatedOnly = true;
      const res = await callServerTool(server.id, def.tool, args, TOOL_TIMEOUT_MS);
      if (!res.ok) {
        logger.warn('[SiteDigest] %s 明细拉取失败: %s', def.tool, res.error || '');
        continue;
      }
      const records = (res.rows || []).slice(0, def.maxRecords || 15);
      if (!records.length) continue;
      const labelBits = useUpdatedFilter
        ? `存量更新 ${extraUpdated} 条${extraUpdated > records.length ? `，列前 ${records.length} 条` : ''}`
        : `新增 ${c.created} 条${c.created > records.length ? `，列前 ${records.length} 条` : ''}`;
      const block: string[] = [`### ${def.label}（${labelBits}）`];
      for (const rec of records) {
        const line = `- ${compactRecord(def, rec, enums)}`;
        block.push(line);
      }
      const blockText = block.join('\n');
      if (used + blockText.length > MAX_DETAIL_CHARS) {
        lines.push(`- 其余业务域明细因篇幅省略（${counts.map((x) => x.label).join('、')} 等，统计数字见上）。`);
        break;
      }
      lines.push('', ...block);
      used += blockText.length;
      detailCount += records.length;
    }

    logger.info('[SiteDigest] qihang-site 昨日数据：新增 %s 条 / 变更 %s 条，%s 个业务域，明细 %s 条', totalCreated, totalUpdated, counts.length, detailCount);
    return { available: true, serverName: server.name, totalCreated, totalUpdated, counts, lines, detailCount };
  } catch (e: any) {
    logger.warn('[SiteDigest] qihang-site 数据读取失败: %s', e?.message || e);
    return empty(e?.message || String(e), server.name);
  }
}
