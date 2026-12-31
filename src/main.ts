import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import './styles/global.css';

// 纯浏览器 dev 预览垫片：npm run dev:web（不开 Electron）时提供示例数据，
// 便于 UI 开发调试；打包与 Electron 运行完全不受影响。
if (import.meta.env.DEV && !(window as any).electronAPI) {
  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const isoH = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  const fixtureEvents: Record<string, Function[]> = {};
  const fixture = {
    platform: 'win32',
    app: { firstRun: async () => ({ firstRun: false }), version: async () => '0.9.0', copyImage: async () => ({ ok: true }) },
    kb: {
      list: async () => [
        { id: 1, name: '旗舰店运营', dir: 'C:/demo/notes', is_default: 1 },
        { id: 2, name: '供应链', dir: 'C:/demo/supply', is_default: 0 },
      ],
      getDefault: async () => ({ id: 1, name: '旗舰店运营', dir: 'C:/demo/notes' }),
      getDir: async () => 'C:/demo/notes',
      setDefault: async () => ({}),
      gap: async () => ({ ok: true, notes: 0, sessions: 0, total: 324 }),
      backfill: async () => ({
        ok: true, before: { notes: 0, sessions: 0 }, after: { notes: 0, sessions: 0 },
        index: { projects: 2, indexed: 324, removed: 0, total: 324 }, imported: { sessions: 0, rounds: 0 },
      }),
    },
    notes: {
      read: async (_dir: string, rel: string) => ({
        ok: true,
        content: String(rel).includes('合并订单')
          ? '# 合并订单的功能\n\n## 目标\n\n把同一店铺、同一收货人的待审核订单合并成一条新订单，减少重复发货。\n\n## 规则\n\n- **手动合并**：勾选主订单后，自动列出相同收货人信息的未发货订单\n- **按规则合并**：全选待审核订单 → 按规则合并（同店铺 + 同收货人，可再加商品编码、件数限制）\n- 合并后生成一条新订单，发货后快递单号同步回传平台，原订单标记「已合并」\n\n## 验收\n\n- [ ] 合并后库存与优惠按新订单重新计算\n- [ ] 原订单不可再操作，列表可筛选「已合并」\n'
          : `# ${String(rel || '').split('/').pop()?.replace(/\.md$/i, '') || '笔记'}\n\n（浏览器预览模式）示例笔记正文。\n`,
        assets: {},
      }),
      move: async (_dir: string, filePath: string, folder: string) => {
        const name = String(filePath || '').split('/').pop() || '';
        return { ok: true, relPath: (folder ? String(folder).replace(/^\/+|\/+$/g, '') + '/' : '') + name, fromRel: filePath };
      },
      listMarkdown: async () => [
        { rel: 'qihang-work/收件箱/2026-12-31.md', name: '2026-12-31.md', mtime: Date.now() },
        { rel: '笔记/合并订单与拆分方案.md', name: '合并订单与拆分方案.md', mtime: Date.now() - 86400000 },
      ],
    },
    service: { status: async () => ({ feishu: true, scheduler: true, radar: true }) },
    radar: (() => {
      const tools = [
        { tool: 'zcode', label: 'ZCode' }, { tool: 'claude-code', label: 'Claude Code' },
        { tool: 'codex', label: 'Codex' }, { tool: 'opencode', label: 'OpenCode' },
        { tool: 'qoder', label: 'Qoder' }, { tool: 'trae', label: 'Trae' },
        { tool: 'dsh', label: 'DSH' }, { tool: 'pi', label: 'Pi' },
        { tool: 'mcode', label: 'MiniMax Code' },
        { tool: 'autoclaw', label: 'AutoClaw' },
        { tool: 'stepcode', label: 'StepCode' },
      ];
      const demoTitles: Record<string, string[]> = {
        zcode: ['订单列表导出优化', '供应商后台登录报错诊断', '库存同步任务排查'],
        'claude-code': ['合并订单：规则引擎设计', '工作区对话接入 Claude Code 引擎', '订单导出超时修复'],
        codex: ['库存同步任务重构', '订单导出脚本修正', '周报模板调整'],
        opencode: ['清理 fish-ai 与 git 历史', '依赖升级兼容性检查', '日志格式统一'],
        qoder: ['录制企业版演示视频', 'POS 提成与电子票据需求梳理', '移动端页面检查'],
        trae: ['排查工单内容加载失败问题', '移动端 H5 页面过时问题', '表单校验补齐'],
        dsh: ['新建对话创建项目样式调整', '双 11 预热文案定稿', '物流时效跟进页改版'],
        pi: ['新建对话 - 创建新项目', '知识库页面加载慢排查', '摘要模板调整'],
        mcode: ['排查打开卡住问题并补全 sqlite 记录', '工具调用超时排查', '模型切换失败定位'],
        autoclaw: ['完成采购单商户归属开放', '自动巡检脚本调整', '导出任务排查'],
        stepcode: ['修复 CRM 邮件菜单链接硬编码', '登录态过期排查', '菜单权限校验'],
      };
      const sessions = tools.flatMap((t, i) => Array.from({ length: 3 }, (_, j) => ({
        tool: t.tool, sessionId: `${t.tool}-s${j}`, title: demoTitles[t.tool]?.[j] || `${t.label} 示例会话 ${j + 1}`,
        projectDir: 'D:/demo/project', messageCount: 6 + i + j, actual_count: 6 + i + j,
        sourceUpdatedAt: Date.now() - (i * 3 + j) * 3600_000,
        state: i === 0 && j === 0 ? 'running' : 'idle', frozen: 0, missingSince: 0,
      })));
      // 「档案 → AI 会话摘要」示例数据：外部工具会话摘要 + MengTide 自有对话摘要
      const summarySeeds: Array<[string, string, string, string]> = [
        ['claude-code', '合并订单：规则引擎与手动合并入口', '会话类型：功能开发\n做了什么：梳理手动合并与按规则合并的入口和校验，确定合并后新订单的字段口径。\n关键决策/结论：同店铺 + 同收货人是硬条件，商品编码、件数作为可选规则条件。\n结果与遗留：计划已确认并写入工作项，待联调发货回传。', '42 轮'],
        ['qihang', '本周运营数据速查与下周重点', '会话类型：数据查询\n做了什么：汇总近 7 天订单、退款与竞品价格变化，找出销量下滑的两个 SKU。\n关键决策/结论：下周优先复核竞品 A 定价，再安排补货。\n结果与遗留：结论已记为待办。', '6 轮'],
        ['claude-code', '工作区对话接入 Claude Code 引擎', '会话类型：功能开发\n做了什么：工作区底部输入框加入 MengTide / Claude Code 引擎切换，统一对话列表按时间倒序混排。\n关键决策/结论：受管会话点开进入开发对话面板，可继续追问、停止。\n结果与遗留：历史受管会话启动时自动回填。', '58 轮'],
        ['zcode', '供应商后台登录报错诊断', '会话类型：Bug 修复\n做了什么：定位供应商端登录 token 校验失败，原因是网关时间不同步。\n关键决策/结论：网关开启 NTP 同步并在校验侧放宽 60 秒时钟偏差。\n结果与遗留：修复方案已确认，待发布验证。', '23 轮'],
        ['claude-code', '订单导出超时修复', '会话类型：Bug 修复\n做了什么：把导出改为分批查询 + 流式写出，避免一次性加载十万条订单。\n关键决策/结论：每批 2000 条，超过 5 万条时转异步导出并通知。\n结果与遗留：已通过压测，待灰度。', '36 轮'],
        ['codex', '库存同步任务重构', '会话类型：重构\n做了什么：拆分库存同步任务，按仓库并发拉取并加失败重试。\n关键决策/结论：同步失败只重试当前仓库，不再整批回滚。\n结果与遗留：单测已补齐。', '19 轮'],
        ['qoder', 'POS 提成与电子票据打印需求梳理', '会话类型：需求分析\n做了什么：整理门店 POS 提成规则与电子票据打印字段对照。\n关键决策/结论：提成按实收金额计算，退货单冲减当月提成。\n结果与遗留：待确认票据模板样式。', '14 轮'],
        ['qihang', '双 11 预热文案对比与定稿', '会话类型：内容整理\n做了什么：对比三版预热文案，提炼卖点与活动节奏。\n关键决策/结论：采用短句 + 利益点的版本，主推满减与赠品。\n结果与遗留：终稿已确认，等待排期上线。', '4 轮'],
        ['dsh', '物流时效跟进页改版', '会话类型：功能开发\n做了什么：重做物流时效跟进页的筛选与时效概览，华东线路恢复 48 小时达。\n关键决策/结论：超时线路用醒目徽标提示。\n结果与遗留：已上线。', '27 轮'],
        ['trae', '排查工单内容加载失败问题', '会话类型：Bug 修复\n做了什么：定位工单详情富文本加载失败是图片地址未带签名导致。\n关键决策/结论：统一走附件签名接口并缓存 10 分钟。\n结果与遗留：已修复。', '11 轮'],
        ['claude-code', '竞品价格巡检与预警', '会话类型：数据分析\n做了什么：抓取三个竞品近一周到手价，生成降价预警清单。\n关键决策/结论：竞品 A 降价 6.2%，已低于我们的到手价，建议跟进。\n结果与遗留：已记为待办。', '16 轮'],
        ['pi', '知识库页面加载慢排查', '会话类型：性能优化\n做了什么：给笔记列表加索引缓存，首屏加载从 2.4 秒降到 0.6 秒。\n关键决策/结论：列表按目录懒加载。\n结果与遗留：待观察内存占用。', '9 轮'],
        ['qihang', '给孟总回电话确认合同回签', '会话类型：待办记录\n做了什么：把「给孟总回电话确认合同回签」记为待办并设置到期提醒。\n关键决策/结论：到期当天 09:00 提醒。\n结果与遗留：无。', '2 轮'],
        ['claude-code', '审批页改版：三种审批选择的含义', '会话类型：功能开发\n做了什么：重做审批页头部与状态条，补充允许一次 / 本会话放行 / 拒绝的行内解释。\n关键决策/结论：待你确认与最近已处理分块展示。\n结果与遗留：已提交。', '21 轮'],
      ];
      const summarySessions = summarySeeds.map(([tool, title, summary, rounds], i) => {
        const d = new Date(Date.now() - Math.floor(i * 0.85) * 86400000);
        d.setHours(20 - (i % 6) * 2, (i * 17) % 60, 0, 0);
        if (d.getTime() > Date.now()) d.setDate(d.getDate() - 1);
        return {
          tool, sessionId: `demo-sum-${i + 1}`, title, originalTitle: tool === 'claude-code' && i === 13 ? '审批页改版与说明文案' : '',
          summaryAt: d.getTime(), summary, category: '', rounds, origin: 'local', projectDir: 'D:/projects/qihang-erp-pro',
        };
      });
      return {
        status: async () => ({ enabled: true, running: true, dataDir: 'C:/demo/radar', collectors: tools.map((t) => t.tool), allTools: tools.map((t) => t.tool), lastRound: null, stats: { sessions: sessions.length, messages: 128, running: 1, activeToday: 5 } }),
        dashboard: async () => ({
          cards: tools.map((t, i) => ({
            tool: t.tool, sessions: 3, running: i === 0 ? 1 : 0,
            lastActivity: Date.now() - i * 1800_000,
            lastSessionTitle: sessions[i * 3]?.title || '',
            lastSessionProject: 'D:/projects/qihang-erp-pro',
            lastSessionState: i === 0 ? 'running' : 'idle',
          })),
          events: [0, 1, 2, 3, 4].flatMap((i) => [
            { tool: 'claude-code', sessionId: 'claude-code-s0', state: 'running', ts: Date.now() - i * 600_000 - 60_000, title: '合并订单：规则引擎设计' },
            { tool: 'claude-code', sessionId: 'claude-code-s0', state: 'idle', ts: Date.now() - i * 600_000, title: '合并订单：规则引擎设计' },
          ]),
          sessions: sessions.slice(0, 10),
          stats: { sessions: sessions.length, messages: 128, running: 1, activeToday: 5 },
          lastRound: null,
        }),
        setEnabled: async () => ({ ok: true }),
        resume: async () => [
          { project: 'qihang-erp-pro', closedAt: Date.now() - 50 * 60000, resume: '合并订单计划待确认：联调阶段 B 的发货回传接口，并补原订单标记「已合并」的回归测试。', title: '合并订单：规则引擎设计', tool: 'claude-code', sessionId: 'claude-code-s0' },
          { project: 'qihang-ai-desktop', closedAt: Date.now() - 26 * 3600000, resume: '工作区统一对话已上线；待跟进：移动端 H5 页面改版对齐桌面端。', title: '工作区对话接入 Claude Code 引擎', tool: 'claude-code', sessionId: 'claude-code-s1' },
          { project: 'mcp4j', closedAt: Date.now() - 3 * 86400000, resume: '代码交付安全扫描已通过，待接入 CI 做每日巡检。', title: '代码交付安全扫描', tool: 'codex', sessionId: 'codex-s0' },
        ],
        digestBackfill: async () => ({ ok: true, count: 0 }),
        scanNow: async () => ({ ok: true }),
        toolStats: async () => tools.map((t, i) => ({ tool: t.tool, sessions: 3, running: i === 0 ? 1 : 0, lastActivity: Date.now() - i * 3600_000 })),
        sessions: async (opts: any = {}) => {
          const rows = opts.tool ? sessions.filter((s) => s.tool === opts.tool) : sessions;
          return { total: rows.length, rows };
        },
        messages: async (_tool: string, sessionId: string) => ({
          ok: true,
          rows: sessionId === 'zcode-s0' ? [
            { seq: 1, role: 'user', content: '## 任务\n\n帮我看一下这个模块的报错栈：\n\n- 优先看 `a.ts:42`\n- 关注空指针', thinking: '', toolsJson: '', ts: Date.now() - 3600_000 },
            { seq: 2, role: 'assistant', content: '## 已定位\n\n是空指针，第 42 行没判空。修复建议：\n\n```ts\nif (user == null) throw new Error("用户不存在");\n```\n\n- 加参数校验\n- 补单元测试', thinking: '先读文件，再定位报错行。', toolsJson: JSON.stringify([{ name: 'read', args: '{"file":"a.ts"}', result: 'ok', status: 'done' }]), ts: Date.now() - 3500_000 },
          ] : [],
        }),
        stateEvents: async () => ({ ok: true, rows: [{ state: 'running', ts: Date.now() - 3600_000 }, { state: 'idle', ts: Date.now() - 600_000 }] }),
        sessionInfo: async (_tool: string, sessionId: string) => ({
          ok: true,
          info: sessions.find((s) => s.sessionId === sessionId)
            ? { tool: _tool, sessionId, title: 'ZCode 示例会话 1', projectDir: 'D:/projects/qihang-ai-desktop', state: 'running', messageCount: 2, frozen: 0 }
            : null,
        }),
        search: async () => sessions.slice(0, 5),
        followup: async (_tool: string, _sessionId: string, _text: string) => ({ ok: true }),
        ask: async (question: string) => ({
          ok: true,
          answer: `昨天主要做了三件事：

1. **竞品价格巡检**：竞品 A 到手价下调 6.2%，已低于我们的价格，建议今天跟进定价。
2. **供应商后台登录报错**：已定位为网关时间不同步，修复方案待确认 [S1]。
3. **双 11 预热文案**：终稿已确认，等待排期上线。

今天可以先处理临期待办，再看一眼待审批的权限请求。`,
          refs: [{ tool: 'zcode', sessionId: 'zcode-s0', title: 'AgentHub监控智能体对话存入数据库研究' }],
          hits: [],
          intent: { keywords: [question], range: 'all' },
        }),
        brief: async () => ({
          ok: true,
          brief: `## 昨天做了什么

- **竞品价格巡检**：竞品 A 降价 6.2%，已低于我们的到手价（329 → 309）。
- **供应商后台登录报错**：定位到网关时间不同步，修复方案待确认。
- **双 11 预热文案**：终稿确认，等待排期。

## 今天可以接着做

1. 复核竞品 A 定价，决定是否跟进。
2. 处理供应商登录修复的验收。
3. 确认双 11 预热排期。`,
          generatedAt: '08:05',
        }),
        // 近 N 天雷达用量（雷达页「近 14 天活跃」）：按天 × 工具聚合的示例数据
        usage: async (days = 14) => {
          const pad2 = (n: number) => String(n).padStart(2, '0');
          const toolMix: Array<[string, number]> = [
            ['claude-code', 0.54], ['zcode', 0.16], ['dsh', 0.11], ['codex', 0.06],
            ['trae', 0.05], ['opencode', 0.04], ['qoder', 0.03], ['pi', 0.01],
          ];
          const daily: any[] = [];
          const dayTotal = new Map<string, number>();
          for (let i = 0; i < days; i++) {
            const d = new Date(Date.now() - i * 86400000);
            const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
            const base = Math.round(3600 + Math.sin(i * 1.7) * 800 + (i % 3) * 260);
            const total = i === 0 ? Math.round(base * 0.45) : base;
            dayTotal.set(date, total);
            for (const [tool, share] of toolMix) {
              const messages = Math.round(total * share);
              if (!messages) continue;
              daily.push({ date, tool, messages, sessions: Math.max(1, Math.round(messages / 46)) });
            }
          }
          const tools = toolMix.map(([tool]) => {
            const mine = daily.filter((r) => r.tool === tool);
            return {
              tool,
              messages: mine.reduce((s, r) => s + r.messages, 0),
              sessions: mine.reduce((s, r) => s + r.sessions, 0),
            };
          }).sort((a, b) => b.messages - a.messages);
          const shape = [0, 0, 0, 0, 0, 0, 1, 2, 4, 6, 7, 6, 5, 6, 8, 9, 8, 7, 6, 8, 9, 7, 4, 2];
          const sum = shape.reduce((s, v) => s + v, 0);
          const allMessages = [...dayTotal.values()].reduce((s, v) => s + v, 0);
          const hours = shape.map((v) => Math.round((v / sum) * allMessages));
          daily.sort((a, b) => b.date.localeCompare(a.date) || a.tool.localeCompare(b.tool));
          return { since: Date.now() - days * 86400000, daily, tools, hours };
        },
        // AI 会话摘要（「档案 → AI 会话摘要」）：含 MengTide 自有对话
        summaries: async (opts: any = {}) => {
          const dateKey = (ts: number) => {
            const d = new Date(ts);
            const p = (x: number) => String(x).padStart(2, '0');
            return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
          };
          let rows = [...summarySessions];
          if (opts.tool) rows = rows.filter((s) => s.tool === opts.tool);
          if (opts.date) rows = rows.filter((s) => dateKey(s.summaryAt) === opts.date);
          if (opts.q) {
            const q = String(opts.q).toLowerCase();
            rows = rows.filter((s) => (s.title + ' ' + s.summary).toLowerCase().includes(q));
          }
          rows.sort((a, b) => b.summaryAt - a.summaryAt);
          const page = Number(opts.page) || 1;
          const pageSize = Number(opts.pageSize) || 20;
          return { ok: true, total: rows.length, rows: rows.slice((page - 1) * pageSize, page * pageSize) };
        },
        summaryDates: async (opts: any = {}) => {
          const map: Record<string, number> = {};
          for (const s of summarySessions) {
            if (opts?.tool && s.tool !== opts.tool) continue;
            const d = new Date(s.summaryAt);
            const p = (x: number) => String(x).padStart(2, '0');
            const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
            map[key] = (map[key] || 0) + 1;
          }
          return { ok: true, dates: Object.entries(map).map(([date, count]) => ({ date, count })) };
        },
      };
    })(),
    todo: {
      list: async () => [
        { id: 1, title: '核对昨日订单与库存差异', status: 'pending', priority: 'high', due_date: '' },
        { id: 2, title: '回复供应商的报价邮件', status: 'pending', priority: 'mid', due_date: '' },
        { id: 3, title: '确认双 11 预热文案终稿', status: 'pending', priority: 'mid', due_date: '' },
        { id: 4, title: '核对竞品降价清单', status: 'done', priority: 'mid', due_date: '' },
      ],
      add: async () => ({ id: 9 }), update: async () => ({}), remove: async () => ({}),
    },
    task: (() => {
      // 本地时间字符串（YYYY-MM-DD HH:mm），dev 预览的「下次运行」示例用
      const localAt = (hoursFromNow: number) => {
        const d = new Date(Date.now() + hoursFromNow * 3600000);
        const p = (x: number) => String(x).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
      };
      const tasks: any[] = [
        {
          id: 2, title: '每周工作回顾', status: 'pending', priority: 'mid', trigger_type: 'cycle', cycle_type: 'weekly', cycle_value: '5', cycle_time: '17:30', project_id: 1, source: 'ui',
          last_run_at: iso(30), last_status: 'SUCCESS', last_note: 'qihang-work/输出/每周工作回顾_20261127-1730.md', next_run_at: localAt(3),
          last_result: '# 本周工作回顾\n\n- 做完：审批页改版、速查页定位\n- 没收尾：自动任务页', created_at: iso(35), notify_feishu: 1, output_target: '', scheduled_start: '', description: '', model: '', session_id: '',
          prompt: '汇总本周的 AI 工作会话和对话，列出做完的事、没收尾的事和下周建议推进的 3 件事。', task_type: 'note',
        },
        {
          id: 3, title: '每日笔记摘要', status: 'paused', priority: 'mid', trigger_type: 'cycle', cycle_type: 'daily', cycle_value: '', cycle_time: '08:30', project_id: 1, source: 'ui',
          last_run_at: iso(12), last_status: 'FAILED', last_note: '', next_run_at: '', last_result: '', created_at: iso(20), notify_feishu: 0, output_target: '', scheduled_start: '', description: '', model: '', session_id: '',
          prompt: '读取笔记库中昨天有修改的笔记，提炼成一份昨日笔记摘要。', task_type: 'note',
        },
      ];
      const execs: any[] = [
        { id: 1, task_id: 2, start_time: iso(30), status: 'SUCCESS', trigger_type: 'scheduled', result_text: '# 本周工作回顾 三条要点…', error_message: '', log_text: '已保存笔记：qihang-work/输出/每周工作回顾_20261127-1730.md' },
        { id: 2, task_id: 2, start_time: iso(54), status: 'FAILED', trigger_type: 'manual', result_text: '', error_message: '模型请求超时', log_text: '' },
      ];
      return {
        list: async () => tasks,
        add: async (data: any) => {
          const id = Math.max(0, ...tasks.map((t) => t.id)) + 1;
          tasks.unshift({ ...data, id, last_run_at: '', last_status: '', last_note: '', last_result: '', next_run_at: localAt(2), created_at: iso(0), source: 'ui' });
          return { id };
        },
        update: async (id: number, data: any) => {
          const t = tasks.find((x) => x.id === id);
          if (t) Object.assign(t, data, { next_run_at: (data.status === 'paused' || data.status === 'done') ? '' : (t.next_run_at || localAt(2)) });
        },
        remove: async (id: number) => {
          const i = tasks.findIndex((x) => x.id === id);
          if (i >= 0) tasks.splice(i, 1);
        },
        execute: async (id: number) => {
          const t = tasks.find((x) => x.id === id);
          if (t) { t.last_run_at = iso(0); t.last_status = 'SUCCESS'; t.last_result = '（浏览器预览模式）立即执行示例输出'; t.last_note = 'qihang-work/输出/示例输出.md'; }
          return true;
        },
        nextRun: async (cfg: any) => {
          if (!cfg) return '';
          if (cfg.cycle_type === 'cron') return String(cfg.cycle_value || '').trim() === '0 9 * * 1' ? localAt(24) : '';
          if (cfg.cycle_type === 'weekly' && !String(cfg.cycle_value || '').trim()) return '';
          if (cfg.cycle_type === 'monthly') {
            const days = String(cfg.cycle_value || '').split(',').map((s) => s.trim()).filter(Boolean);
            if (!days.length || days.some((s) => !/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 31)) return '';
          }
          if (cfg.cycle_type !== 'cron' && !cfg.cycle_time) return '';
          return localAt(2);
        },
        followup: async () => { throw new Error('任务不支持追问'); },
        executions: async (id: number) => execs.filter((e) => e.task_id === id),
        executionList: async () => ({ total: 0, rows: [] }),
      };
    })(),
    chat: (() => {
      const sessions: any[] = [
        { session_id: 's1', id: 's1', title: '竞品价格调研', source: 'ui', mode: 'general', project_id: 1, last_message: '一周内三个竞品都有动作…', created_at: iso(2), updated_at: isoH(5) },
        { session_id: 's2', id: 's2', title: '「帮我看看这周销量」', source: 'feishu', mode: 'general', project_id: 1, last_message: '已读取销售数据…', created_at: iso(1), updated_at: isoH(1) },
        { session_id: 's3', id: 's3', title: '物流时效跟进', source: 'ui', mode: 'general', project_id: 2, last_message: '华东线路恢复 48 小时达', created_at: iso(4), updated_at: iso(2) },
      ];
      const messages: Record<string, any[]> = {
        s1: [
          { role: 'user', content: '拉一下三个竞品最近一周的价格变化，重点看降幅。', created_at: iso(0) },
          { role: 'assistant', content: '一周内三个竞品都有动作，核心结论：**竞品 A 降价 6.2%，已低于我们的到手价**。\n\n- 竞品 A：329 → 309，降幅 6.2%，10-28 生效\n- 竞品 B：价格持平 359，新增赠品\n- 竞品 C：价格持平 349，满减门槛降低', created_at: iso(0) },
        ],
      };
      return {
        getSessions: async () => sessions,
        getSessionsBySource: async (source: string) => sessions.filter((s) => s.source === source),
        getMessages: async (sid: string) => messages[sid] || [],
        createSession: async (id: string, projectId: number | null) => {
          sessions.unshift({ session_id: id, id, title: '新对话', source: 'ui', mode: 'general', project_id: projectId, last_message: '', created_at: iso(0), updated_at: iso(0) });
          return { session_id: id, id, title: '新对话', source: 'ui', mode: 'general', project_id: projectId };
        },
        deleteSession: async (sid: string) => {
          const i = sessions.findIndex((s) => s.session_id === sid);
          if (i >= 0) sessions.splice(i, 1);
          delete messages[sid];
        },
        send: async (text: string, sid: string) => {
          (messages[sid] ||= []).push({ role: 'user', content: text, created_at: iso(0) });
          const s = sessions.find((x) => x.session_id === sid);
          if (s) { s.last_message = text.slice(0, 30); s.updated_at = iso(0); }
          setTimeout(() => {
            const fire = (ch: string, d: any) => ((fixtureEvents[ch] || []) as Function[]).forEach((cb) => cb(d));
            fire('chat:status', { sessionId: sid, text: '思考中…' });
            fire('chat:delta', { sessionId: sid, text: '（浏览器预览模式）这是一条示例回复；在 Electron 里运行会连接本地引擎真实执行。\n\n你说的是：**' + text.slice(0, 40) + '**' });
            (messages[sid] ||= []).push({ role: 'assistant', content: '（浏览器预览模式）这是一条示例回复；在 Electron 里运行会连接本地引擎真实执行。\n\n你说的是：**' + text.slice(0, 40) + '**', created_at: iso(0) });
            fire('chat:done', { sessionId: sid });
          }, 400);
        },
      };
    })(),
    project: (() => {
      // 「项目」一级模块（工作区 = 真实项目的代码目录）的示例数据
      const now = Date.now();
      const knowledge = { libId: 8, libName: 'richie_learning_notes' };
      const workspaces: WorkspaceOverview[] = [
        {
          id: 9, name: 'qihang-erp-pro', aliases: ['ERP'], dirs: ['D:/projects/qihang-erp-pro'], localDirs: ['D:/projects/qihang-erp-pro'],
          description: '', createdAt: '', updatedAt: '', ...knowledge,
          memory: { rel: 'qihang-work/项目记忆/qihang-erp-pro.md', entries: 12, latestMeta: '2026-12-18 [pi]' },
          archive: { rel: 'qihang-work/项目/qihang-erp-pro.md', rounds: 36, updatedLabel: '2026-12-18' },
          sessions: 48, running: 1, lastAt: now - 42 * 60000, lastTitle: '供应商后台登录报错 · 诊断', lastTool: 'zcode', openTickets: 0,
        },
        {
          id: 11, name: 'jby-cloud', aliases: ['金箔雲'], dirs: ['D:/projects/jby-cloud'], localDirs: [],
          description: '', createdAt: '', updatedAt: '', ...knowledge,
          memory: { rel: 'qihang-work/项目记忆/金箔雲.md', entries: 4, latestMeta: '2026-12-01 [claude-code]' }, archive: null,
          sessions: 0, running: 0, lastAt: 0, lastTitle: '', lastTool: '', openTickets: 0,
        },
      ];
      const titles = ['供应商后台登录报错 · 诊断', '订单导出超时修复', '重构库存同步任务', 'POS 提成与电子票据打印需求'];
      const sessions = Array.from({ length: 48 }, (_, i) => ({
        tool: i % 4 === 1 ? 'claude-code' : 'zcode', sessionId: 'demo-' + i, projectDir: 'D:/projects/qihang-erp-pro',
        title: titles[i % 4], messageCount: 48 - i, sourceUpdatedAt: now - i * 3 * 3600000, state: i === 0 ? 'running' : 'idle', frozen: 0,
        summary: i % 3 === 0 ? '**做了什么**：定位到供应商端登录 token 校验失败，原因是网关时间不同步。' : '',
        firstUser: '帮我看下供应商后台登录报错', category: i % 3 === 0 ? 'Bug修复' : '', valueScore: i % 5 === 0 ? 4 : 1, origin: 'local',
      }));
      return {
        list: async () => [{ id: 1, name: '旗舰店运营', dir: 'C:/demo/notes', is_default: 1 }],
        workspaces: async () => ({ ok: true, workspaces }),
        candidates: async () => ({
          ok: true,
          candidates: [
            // localDirs 为空 = 这台电脑上没有这个目录（「认领」置灰）
            { name: 'qihangerp-site', dirs: ['D:/projects/qihangerp-site'], localDirs: ['D:/projects/qihangerp-site'], sessions: 123, lastAt: now - 3 * 3600000 },
            { name: 'mcp4j', dirs: ['D:/projects/mcp4j'], localDirs: [], sessions: 72, lastAt: now - 2 * 86400000 },
            { name: 'qihang-build-studio', dirs: ['D:/projects/qihang-build-studio'], localDirs: [], sessions: 32, lastAt: now - 5 * 86400000 },
          ],
        }),
        workspaceDetail: async (id: number, opts?: { tool?: string; limit?: number; offset?: number }) => {
          const w = workspaces.find((x) => x.id === id) || workspaces[0];
          const all = w.id === 9 ? sessions.filter((s) => !opts?.tool || s.tool === opts.tool) : [];
          const offset = opts?.offset || 0;
          const page = all.slice(offset, offset + (opts?.limit || 30));
          return {
            ok: true,
            detail: {
              ...w, sessionsAll: w.sessions, sessions: all.length, loaded: offset + page.length, sessionsRows: page,
              tools: w.id === 9 ? [{ tool: 'zcode', count: 36 }, { tool: 'claude-code', count: 12 }] : [],
            },
          };
        },
        saveWorkspace: async (data: any) => {
          const idx = workspaces.findIndex((w) => w.id === data.id);
          const workspace = {
            id: data.id || 99, name: data.name, aliases: data.aliases || [], dirs: data.dirs, localDirs: data.dirs, description: data.description || '',
            createdAt: '', updatedAt: '', ...knowledge, memory: null, archive: null,
            sessions: 0, running: 0, lastAt: 0, lastTitle: '', lastTool: '', openTickets: 0,
          };
          if (idx >= 0) workspaces[idx] = workspace; else workspaces.push(workspace);
          return { ok: true, workspace };
        },
        unregisterWorkspace: async (id: number) => {
          const idx = workspaces.findIndex((w) => w.id === id);
          if (idx >= 0) workspaces.splice(idx, 1);
          return { ok: true };
        },
        // dev 预览：一条受管 Claude Code 开发对话（带图片转录），方便查看项目页记忆对话树与运行面板
        dispatchStatus: async () => ({
          ok: true,
          session: {
            id: 'demo-run-1', agent: 'claude', cwd: 'D:/projects/qihang-erp-pro',
            title: '现在要进行代码交付，帮我优化一下代码交互的样式', status: 'running',
            createdAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(), resumable: true,
          },
          transcript: [
            { ts: new Date(Date.now() - 120000).toISOString(), kind: 'system', text: '追问：看看这张截图里的交互样式', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' }] },
            { ts: new Date(Date.now() - 110000).toISOString(), kind: 'thinking', text: '先看截图，再定位对应组件与样式文件，确认交互态与现有设计 token 的差异。' },
            { ts: new Date(Date.now() - 100000).toISOString(), kind: 'tool', text: '', tool: { id: 't1', name: 'Read', args: '{"file_path":"src/views/SupplierList.vue"}', result: '已读取 180 行', status: 'done' } },
            { ts: new Date(Date.now() - 80000).toISOString(), kind: 'text', text: '已定位到供应商列表的分页组件，接下来会补齐边界处理并运行相关测试。' },
          ],
        }),
        dispatchStart: async () => ({
          ok: true,
          sessionId: 'demo-run-1',
          session: {
            id: 'demo-run-1', agent: 'claude', cwd: 'D:/projects/qihang-erp-pro',
            title: '现在要进行代码交付，帮我优化一下代码交互的样式', status: 'running',
            createdAt: new Date().toISOString(), resumable: true,
          },
        }),
      };
    })(),
    noteTodo: {
      info: async () => ({ file: 'qihang-work/待办.md' }),
      add: async () => ({ ok: true, rel: 'qihang-work/待办.md' }),
      update: async () => ({ ok: true }),
      remove: async () => ({ ok: true }),
    },
    reminder: {
      list: async () => [
        { id: 'r1', name: '核对今日销量', message: '', type: 'daily', time: '21:45', date: '', day_of_week: 1, day_of_month: 1, month_day: '', enabled: 1, created_at: '' },
        { id: 'r2', name: '竞品价格巡检', message: '', type: 'daily', time: '09:30', date: '', day_of_week: 1, day_of_month: 1, month_day: '', enabled: 1, created_at: '' },
      ],
    },
    insights: {
      stats: async () => ({ fileCount: 0, notesFileCount: 324, todayModified: 4, projectCount: 2, totalChats: 21, todoPending: 5, todoOverdue: 1, remindersActive: 1, todayDataRecords: 12 }),
      recentFiles: async () => [
        { projectId: 1, projectName: '旗舰店运营', rel: '1025 运营记录.md', mtime: Date.now() - 2 * 3600000 },
        { projectId: 1, projectName: '旗舰店运营', rel: '竞品价格/竞品价格周报.md', mtime: Date.now() - 26 * 3600000 },
        { projectId: 2, projectName: '供应链', rel: '供应商跟进/供应商后台登录报错.md', mtime: Date.now() - 28 * 3600000 },
        { projectId: 1, projectName: '旗舰店运营', rel: '1015 运营记录.md', mtime: Date.now() - 50 * 3600000 },
      ],
    },
    noteDigest: {
      extract: async () => {
        const todos = [
          { project_id: 1, project: '旗舰店运营', file: 'qihang-work/待办.md', line: 5, text: '给孟总回电话确认合同回签', done: false, due: '2026-12-28', dueTime: '', reminder: { type: 'once', time: '09:00', date: '2026-12-28', day_of_week: 1, day_of_month: 1, month_day: '1-1' }, key: 'demo-key-1', source: 'list' },
          { project_id: 1, project: '旗舰店运营', file: 'qihang-work/待办.md', line: 6, text: '核对本周竞品价格表', done: false, due: '', dueTime: '', reminder: null, key: 'demo-key-2', source: 'list' },
        ];
        return {
          todos,
          todayTodos: todos,
          hiddenTodos: [],
          filteredTodos: 0,
          followups: [
            { file: '跟进.md', line: 8, text: '等供应商回传报价单', resolvable: true },
            { file: '跟进.md', line: 9, text: '确认物流时效', resolvable: true },
          ],
          logs: [
            { file: '2026-10-30.md', line: 1, date: '2026-10-30', preview: '今日完成 6 项待办，补货单已提交。' },
          ],
          scannedFiles: 324,
          generated_at: new Date().toISOString(),
        };
      },
      syncDone: async () => ({ touched: 0 }),
      checkTodo: async () => ({ ok: true }),
      checkFollowup: async () => ({ ok: true }),
      snooze: async () => ({ ok: true }),
      ignore: async () => ({ ok: true }),
      restore: async () => ({ ok: true }),
      recurringDone: async () => ({ ok: true }),
    },
    knowledge: {
      search: async (q: string) => ({
        ok: true,
        intent: { keywords: [q], range: 'all' },
        total: { sessions: 2, withSummary: 1, rounds: 1 },
        notes: [
          { rel: '竞品价格/竞品价格周报.md', absPath: 'C:/demo/notes/竞品价格/竞品价格周报.md', title: '竞品价格周报', snippet: '竞品 A 到手价 309，低于我们 329...', mtimeMs: Date.now() - 26 * 3600000 },
          { rel: '1025 运营记录.md', absPath: 'C:/demo/notes/1025 运营记录.md', title: '1025 运营记录', snippet: '待办：给孟总回电话确认合同回签', mtimeMs: Date.now() - 2 * 3600000 },
        ],
        sessions: [
          { tool: 'claude-code', sessionId: 'claude-code-s0', title: '供应商后台登录报错诊断', snippet: '定位到网关时间不同步，token 校验失败...', projectDir: 'D:/projects/qihang-erp-pro', state: 'idle', updatedAt: Date.now() - 26 * 3600000 },
          { tool: 'zcode', sessionId: 'zcode-s1', title: '竞品价格巡检', snippet: '竞品 A 降价 6.2%...', projectDir: 'D:/projects/qihang-erp-pro', state: 'idle', updatedAt: Date.now() - 30 * 3600000 },
        ],
        rounds: [
          { tool: 'claude-code', sessionId: 'claude-code-s0', roundNo: 2, title: '供应商登录问题定位', summary: '网关时间不同步，导致 token 校验失败。', closedAt: Date.now() - 26 * 3600000 },
        ],
      }),
    },
    pi: {
      models: async () => ({
        models: [
          { pattern: 'openai/gpt-4o', name: 'GPT-4o', providerLabel: 'OpenAI', provider: 'openai', configured: true },
          { pattern: 'anthropic/claude-sonnet', name: 'Claude Sonnet', providerLabel: 'Anthropic', provider: 'anthropic', configured: true },
        ],
        defaultPattern: 'openai/gpt-4o',
      }),
    },
    // 工作项示例数据（dev:web 浏览器预览用）：一件事的卷宗（目标 / 下一步 / 计划 / 关联 / 开发）
    work: (() => {
      const items: any[] = [
        {
          id: 2, title: '工单系统测试反馈跟进', sourceNoteRel: '10-经营/项目/需求/工单系统测试反馈.md', goal: '', status: 'review', nextAction: '验收开发结果', plan: '', workspaceId: 9, projectName: 'qihang-erp-pro',
          owner: '', due: '', noteRel: 'qihang-work/工作项/2-工单系统测试反馈跟进.md', createdAt: iso(1), updatedAt: isoH(2),
          links: [
            { id: 21, workItemId: 2, entityType: 'note', entityRef: '10-经营/项目/需求/工单系统测试反馈.md', role: 'source', title: '工单系统测试反馈跟进', createdAt: iso(1) },
            { id: 22, workItemId: 2, entityType: 'run', entityRef: 'demo-run-1', role: 'execution', title: '修复工单内容加载失败', createdAt: isoH(3) },
          ],
          runs: [
            { id: 'demo-run-1', title: '修复工单内容加载失败', status: 'done', createdAt: isoH(4), endedAt: isoH(3), resultSummary: '已修复富文本图片签名过期问题并补充回归用例，等待验收。' },
          ],
        },
        {
          id: 1, title: '合并订单的功能', sourceNoteRel: '10-经营/项目/需求/合并订单的功能.md', goal: '', status: 'active', nextAction: '联调合并后的发货回传',
          plan: '### 目标与范围\n\n- 阶段 A：手动合并入口与规则合并弹窗（纯前端，不改接口）\n- 阶段 B：合并单生成、发货回传与库存重算（后端接口）\n- 阶段 C：原订单标记「已合并」并补回归测试\n\n### 涉及文件\n\n- `src/views/OrderList.vue`\n- `src/components/MergeOrderDialog.vue`\n- `server/order/merge.go`\n\n### 验收标准\n\n- 同店铺、同收货人的待审核订单可按规则一键合并\n- 合并后新订单发货，快递单号同步回传平台',
          workspaceId: 9, projectName: 'qihang-erp-pro',
          owner: '', due: '', noteRel: 'qihang-work/工作项/1-合并订单的功能.md', createdAt: iso(2), updatedAt: isoH(5),
          links: [
            { id: 11, workItemId: 1, entityType: 'note', entityRef: '10-经营/项目/需求/合并订单的功能.md', role: 'source', title: '合并订单的功能', createdAt: iso(2) },
            { id: 12, workItemId: 1, entityType: 'chat', entityRef: 's1', role: 'discussion', title: '合并订单：计划讨论', createdAt: isoH(6) },
            { id: 13, workItemId: 1, entityType: 'note', entityRef: '10-经营/项目/需求/发货回传方案.md', role: 'related', title: '发货回传方案', createdAt: isoH(8) },
          ],
          runs: [
            { id: 'demo-plan-1', title: '出计划：合并订单的功能', status: 'done', createdAt: isoH(7), endedAt: isoH(6), resultSummary: '只读浏览订单列表与合并弹窗相关代码，生成三阶段实施计划，等待确认后执行。' },
          ],
        },
        {
          id: 3, title: '拆分订单还原', sourceNoteRel: '10-经营/项目/需求/拆分订单还原.md', goal: '', status: 'active', nextAction: '交给智能体调研并出计划', plan: '', workspaceId: 9, projectName: 'qihang-erp-pro',
          owner: '', due: '', noteRel: 'qihang-work/工作项/3-拆分订单还原.md', createdAt: iso(3), updatedAt: iso(30),
          links: [
            { id: 31, workItemId: 3, entityType: 'note', entityRef: '10-经营/项目/需求/拆分订单还原.md', role: 'source', title: '拆分订单还原', createdAt: iso(3) },
          ],
          runs: [],
        },
      ];
      return {
        list: async (opts: any = {}) => items.filter((it) => (opts.status ? it.status === opts.status : true) && (opts.workspaceId == null ? true : it.workspaceId === Number(opts.workspaceId))),
        get: async (id: number) => items.find((it) => it.id === Number(id)) || null,
        create: async (input: any) => {
          const id = Math.max(0, ...items.map((it) => it.id)) + 1;
          const item = {
            id, title: input.title || '', goal: input.goal || '', status: input.status || 'active', nextAction: input.nextAction || '', plan: input.plan || '',
            workspaceId: input.workspaceId ?? null, projectName: input.projectName || '', owner: input.owner || '', due: input.due || '', noteRel: '',
            createdAt: iso(0), updatedAt: iso(0), links: [], runs: [],
          };
          items.unshift(item);
          return item;
        },
        update: async (id: number, patch: any) => {
          const it = items.find((x) => x.id === Number(id));
          if (!it) return null;
          Object.assign(it, patch, { updatedAt: iso(0) });
          return it;
        },
        link: async (payload: any) => {
          const it = items.find((x) => x.id === Number(payload.workItemId));
          if (it) it.links.push({ id: it.links.length + 1, workItemId: it.id, entityType: payload.entityType, entityRef: String(payload.entityRef), role: payload.role || 'related', title: payload.title || '', createdAt: iso(0) });
          return it || null;
        },
        unlink: async (id: number, linkId: number) => {
          const it = items.find((x) => x.id === Number(id));
          if (it) it.links = it.links.filter((l: any) => l.id !== Number(linkId));
          return it || null;
        },
        byEntity: async (entityType: string, entityRef: string) => items.filter((it) => it.links.some((l: any) => l.entityType === entityType && l.entityRef === String(entityRef))),
        fromNote: async (entityRef: string, title?: string) => {
          const t = title || String(entityRef || '').split('/').pop()?.replace(/\.md$/i, '') || '未命名工作项';
          const id = Math.max(0, ...items.map((it) => it.id)) + 1;
          const item = { id, title: t, goal: '', status: 'active', nextAction: '交给智能体调研并出计划', plan: '', workspaceId: null, projectName: '', owner: '', due: '', noteRel: '', sourceNoteRel: entityRef, createdAt: iso(0), updatedAt: iso(0), links: [{ id: 1, workItemId: id, entityType: 'note', entityRef, role: 'source', title: t, createdAt: iso(0) }], runs: [] };
          items.unshift(item);
          return item;
        },
        fromSummary: async (payload: any) => {
          const sessionRef = `radar:${payload?.tool || ''}:${payload?.sessionId || ''}`;
          const existing = items.find((it) => it.links.some((l: any) => l.entityType === 'session' && l.entityRef === sessionRef));
          if (existing) return existing;
          const t = String(payload?.title || 'AI 会话摘要').slice(0, 60);
          const id = Math.max(0, ...items.map((it) => it.id)) + 1;
          const item = {
            id, title: t, goal: `## 会话摘要\n\n${payload?.summary || ''}`, status: 'active', nextAction: payload?.nextAction || '交给智能体调研并出计划', plan: '',
            workspaceId: null, projectName: '', owner: '', due: '', noteRel: '', createdAt: iso(0), updatedAt: iso(0),
            links: [{ id: 1, workItemId: id, entityType: 'session', entityRef: sessionRef, role: 'source', title: t, createdAt: iso(0) }], runs: [],
          };
          items.unshift(item);
          return item;
        },
        migrateToNote: async (payload: any) => {
          const it = items.find((x) => x.id === Number(payload?.id));
          if (!it) throw new Error('工作项不存在');
          const folder = String(payload?.folder || '').replace(/^\/+|\/+$/g, '');
          const rel = (folder ? folder + '/' : '') + String(it.title || '工作项').replace(/[\\/:*?"<>|]/g, ' ').trim() + '.md';
          const updated = { ...it, goal: '', sourceNoteRel: rel };
          Object.assign(it, updated);
          return it;
        },
        relocateNote: async (payload: any) => {
          const it = items.find((x) => x.id === Number(payload?.id));
          if (!it) throw new Error('工作项不存在');
          if (!it.sourceNoteRel) throw new Error('这个工作项还没有来源笔记，无法更改位置');
          const folder = String(payload?.folder || '').replace(/^\/+|\/+$/g, '');
          const name = String(it.sourceNoteRel || '').split('/').pop() || '笔记.md';
          it.sourceNoteRel = folder ? folder + '/' + name : name;
          return it;
        },
        context: async () => ({ ok: true, text: '（浏览器预览模式）工作项上下文', counts: { links: 0, notes: 0, runs: 0 } }),
        remove: async (id: number) => {
          const i = items.findIndex((it) => it.id === Number(id));
          if (i < 0) return { ok: false, error: '工作项不存在' };
          items.splice(i, 1);
          return { ok: true };
        },
        planStart: async () => ({ ok: false, error: '（浏览器预览模式）不启动真实的出计划对话' }),
        dispatchStart: async () => ({ ok: false, error: '（浏览器预览模式）不启动真实开发' }),
        readAssets: async () => ({}),
      };
    })(),
    // 审批示例数据（dev:web 浏览器预览用）
    approver: {
      status: async () => ({ enabled: false, running: false, port: 8790, pending: 0, sessions: 0, lastError: '', piGate: { targetDir: '', file: '', installed: false, action: 'none', target: '' } }),
      chats: async () => ({ ok: true, chats: [] }),
      apply: async () => ({ ok: true }),
      pending: async () => [
        { id: 'demo-approval-1', agent: 'claude', sessionId: 'demo-run-1', cwd: 'D:/projects/qihang-erp-pro', tool: 'Bash', inputSummary: 'npm run test:workspace', detail: 'npm run test:workspace', createdAt: new Date().toISOString(), status: 'pending' },
      ],
      history: async () => [],
      decide: async () => ({ ok: true }),
      prompt: async () => ({ ok: true }),
      restart: async () => ({ ok: true }),
      deployGate: async () => ({ ok: true }),
      sessions: async () => ({
        sessions: [{
          id: 'demo-run-1', agent: 'claude', cwd: 'D:/projects/qihang-erp-pro',
          title: '现在要进行代码交付，帮我优化一下代码交互的样式', status: 'running',
          createdAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(), resumable: true,
        }],
      }),
    },
  };
  (window as any).electronAPI = new Proxy(fixture, {
    get(target, prop) {
      if (prop in target) return (target as any)[prop];
      if (prop === 'on') return (ch: string, cb: Function) => {
        (fixtureEvents[ch] ||= []).push(cb);
        return () => {
          const list = fixtureEvents[ch] || [];
          const i = list.indexOf(cb);
          if (i >= 0) list.splice(i, 1);
        };
      };
      if (prop === 'removeAllListeners') return (ch: string) => { delete fixtureEvents[ch]; };
      return () => Promise.resolve([]);
    },
  });
}

const app = createApp(App);
app.use(createPinia());
app.use(router);
app.mount('#app');
// Vue 已挂载：移除 index.html 里的启动占位（避免遮挡应用）
document.getElementById('app-splash')?.remove();
