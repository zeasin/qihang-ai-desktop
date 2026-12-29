/**
 * 记忆 MCP —— 工具定义层（memory-tools.ts）
 *
 * 11 个记忆工具并入 8792 知识库 MCP 服务（迁移自 mcp4j/ProjectMemory，2026-12-15）。
 * 工具名与参数签名和 Java 版完全一致，各 agent 的 AGENTS.md 会话规则零改动。
 * 存储见 memory-store.ts 头注释：长期记忆与过程记忆都落笔记库 qihang-work/（文件即权威），
 * 不再写任何 SQLite 表（全局活动时间线由过程记忆 md 直接汇总）。
 */
import { z } from 'zod';
import {
  memoryWrite, memoryRead, memoryOverview, memorySearch,
  memoryNote, memoryNotesRecent, memoryHandoff,
  recentActivity, projectList, userMemoryWrite, userMemoryRead,
} from './memory-store';
import logger from '../services/logger';

/** 与 kb-tools.ts 一致的文本内容返回（MCP content block） */
function textResult(text: string, isError = false) {
  return { content: [{ type: 'text' as const, text }], isError };
}

function errorResult(e: unknown, tool: string) {
  const msg = e && typeof e === 'object' && 'message' in e ? String((e as any).message) : String(e);
  logger.error('[MemoryTools] %s 失败: %s', tool, msg);
  return textResult(`${tool} 失败: ${msg}`, true);
}

/** 把 11 个记忆工具注册到 McpServer 实例上（server 层每请求新建实例后调用） */
export function registerMemoryTools(server: any): void {
  server.registerTool(
    'memory_overview',
    {
      title: '项目记忆总览',
      description:
        '列出当前项目的全部记忆（每条记忆 = 名称 + 内容，自由命名）。按名称分组显示条数与最新内容预览。' +
        '每次会话开始时先调用本工具，快速了解这个项目发生过什么、有什么结论和进度。',
      inputSchema: {
        projectRoot: z.string().min(1).describe('当前项目的根目录绝对路径，例如 D:/projects/your-project'),
      },
    },
    async (args: { projectRoot: string }) => {
      try { return textResult(memoryOverview(args.projectRoot)); }
      catch (e) { return errorResult(e, 'memory_overview'); }
    },
  );

  server.registerTool(
    'memory_read',
    {
      title: '读项目记忆全文',
      description:
        '读取当前项目的记忆全文。不传 name：列出全部记忆；传 name：返回该名称的全部记录（同名不覆盖，按时间新→旧）。',
      inputSchema: {
        projectRoot: z.string().min(1).describe('当前项目的根目录绝对路径'),
        name: z.string().optional().describe('记忆名称，不传则列出全部'),
      },
    },
    async (args: { projectRoot: string; name?: string }) => {
      try { return textResult(memoryRead(args.projectRoot, args.name)); }
      catch (e) { return errorResult(e, 'memory_read'); }
    },
  );

  server.registerTool(
    'memory_search',
    {
      title: '搜索项目记忆',
      description:
        '在当前项目全部记忆中按关键词全文搜索（不区分大小写），返回 名称:行号:内容 格式的匹配列表。' +
        '适合确认某个结论、决策或坑是否已记录过。',
      inputSchema: {
        projectRoot: z.string().min(1).describe('当前项目的根目录绝对路径'),
        keyword: z.string().min(1).describe('搜索关键词'),
      },
    },
    async (args: { projectRoot: string; keyword: string }) => {
      try {
        const hits = memorySearch(args.projectRoot, args.keyword);
        if (!hits.length) return textResult(`未找到包含 "${args.keyword}" 的记忆条目。`);
        const note = hits.length >= 50 ? '（最多显示 50 条）' : '';
        return textResult(`共 ${hits.length} 条匹配${note}：\n${hits.join('\n')}`);
      } catch (e) { return errorResult(e, 'memory_search'); }
    },
  );

  server.registerTool(
    'memory_write',
    {
      title: '写项目记忆',
      description:
        '写入一条当前项目的记忆（长期知识，存笔记库「qihang-work/项目记忆/」目录，全局共享、随库版本控制）。' +
        '每条记忆 = 名称 + 内容，名称自由命名（如 登录模块坑 / 接口约定 / 2026-10 架构决策），' +
        '写入一律新增一节，同名记忆不覆盖、按时间都保留，读取时新→旧列出。',
      inputSchema: {
        projectRoot: z.string().min(1).describe('当前项目的根目录绝对路径'),
        name: z.string().min(1).describe('记忆名称，自由命名，一眼能看出这条记的是什么'),
        content: z.string().min(1).describe('要写入的内容（Markdown）'),
      },
    },
    async (args: { projectRoot: string; name: string; content: string }) => {
      try { return textResult(memoryWrite(args.projectRoot, args.name, args.content)); }
      catch (e) { return errorResult(e, 'memory_write'); }
    },
  );

  server.registerTool(
    'memory_note',
    {
      title: '随手记工作上下文',
      description:
        '随手记一条工作上下文笔记（只追加，带时间戳）：过程中每完成一个有意义的动作时调用，' +
        '如"刚改完 X 文件""调试到第几步""换了思路""下一步打算做什么"。' +
        '与 memory_write 不同：本工具面向高频过程记录，不用整理成文，一句白话即可。' +
        '落盘笔记库「qihang-work/过程记忆/<项目名>.md」，随笔记库跨设备同步。',
      inputSchema: {
        projectRoot: z.string().min(1).describe('当前项目的根目录绝对路径，例如 D:/projects/your-project'),
        content: z.string().min(1).describe('笔记内容，一句白话，如：正在修 LoginController 的空指针，怀疑是 token 未判空'),
        agent: z.string().optional().describe('你的 agent 名字，如 opencode / Claude Code'),
      },
    },
    async (args: { projectRoot: string; content: string; agent?: string }) => {
      try { return textResult(memoryNote(args.projectRoot, args.content, args.agent)); }
      catch (e) { return errorResult(e, 'memory_note'); }
    },
  );

  server.registerTool(
    'memory_notes_recent',
    {
      title: '读最近工作笔记',
      description:
        '读取当前项目最近的工作上下文笔记（默认 20 条，按时间倒序）。' +
        '新会话开始时与 recent_activity、memory_overview 配合调用，恢复"此刻正在做什么、进行到哪一步"。',
      inputSchema: {
        projectRoot: z.string().min(1).describe('当前项目的根目录绝对路径'),
        limit: z.number().int().min(1).max(100).optional().describe('条数，默认 20，最大 100'),
      },
    },
    async (args: { projectRoot: string; limit?: number }) => {
      try {
        const notes = memoryNotesRecent(args.projectRoot, args.limit);
        if (!notes.length) return textResult('暂无工作笔记。过程中用 memory_note 随手记录即可。');
        return textResult(`最近 ${notes.length} 条工作笔记（新→旧）：\n${notes.join('\n')}`);
      } catch (e) { return errorResult(e, 'memory_notes_recent'); }
    },
  );

  server.registerTool(
    'memory_handoff',
    {
      title: '会话交接',
      description:
        '会话结束或完成一个阶段任务时调用：记录交接摘要（本次完成了什么、接下来做什么），' +
        '落盘笔记库「qihang-work/过程记忆/<项目名>.md」，' +
        '其他 AI 工具可通过 recent_activity / project_list 跨项目查询"上次做了什么项目、进行到哪里"。',
      inputSchema: {
        projectRoot: z.string().min(1).describe('当前项目的根目录绝对路径'),
        done: z.string().min(1).describe('本次完成了什么（可多条，Markdown）'),
        next: z.string().min(1).describe('接下来要做什么、有什么注意事项'),
        agent: z.string().optional().describe('当前 agent 名称，如 Claude Code / Codex / opencode'),
      },
    },
    async (args: { projectRoot: string; done: string; next: string; agent?: string }) => {
      try { return textResult(memoryHandoff(args.projectRoot, args.done, args.next, args.agent)); }
      catch (e) { return errorResult(e, 'memory_handoff'); }
    },
  );

  server.registerTool(
    'recent_activity',
    {
      title: '跨项目最近活动',
      description:
        '跨项目查询最近活动时间线（新→旧）：最近做了哪些项目、每个项目进行到哪里、接下来做什么。' +
        '想知道"上次我在忙什么 / 上次那个项目做到哪了"时调用本工具。',
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe('返回条数，默认 10，最大 50'),
      },
    },
    async (args: { limit?: number }) => {
      try {
        const events = recentActivity(args.limit);
        if (!events.length) return textResult('暂无活动记录。完成阶段性工作时调用 memory_handoff 即自动登记。');
        const sb: string[] = [`共 ${events.length} 条最近活动（新→旧）：`];
        for (const e of events) {
          sb.push(`\n[${e.ts}] ${e.project} — ${e.root_path} [${e.agent}]`);
          sb.push(`  已完成：${e.done}`);
          sb.push(`  接下来：${e.next}`);
        }
        return textResult(sb.join('\n'));
      } catch (e) { return errorResult(e, 'recent_activity'); }
    },
  );

  server.registerTool(
    'project_list',
    {
      title: '项目盘点',
      description:
        '列出所有登记过的项目（按最后活跃时间倒序）：项目名、路径、最后活跃时间与最新交接摘要（已完成/接下来）。' +
        '想盘点"我有哪些项目在维护、各自进展"时调用本工具。',
      inputSchema: {},
    },
    async () => {
      try {
        const projects = projectList();
        if (!projects.length) return textResult('尚未登记任何项目。完成阶段性工作时调用 memory_handoff 即自动登记。');
        const sb: string[] = [`共 ${projects.length} 个项目（按最后活跃时间倒序）：`];
        projects.forEach((p, i) => {
          sb.push(`\n${i + 1}. ${p.project} — ${p.root_path}`);
          if (p.last_activity) sb.push(`   最后活跃：${p.last_activity} [${p.agent}]`);
          if (p.done) sb.push(`   已完成：${p.done}`);
          if (p.next) sb.push(`   接下来：${p.next}`);
        });
        return textResult(sb.join('\n'));
      } catch (e) { return errorResult(e, 'project_list'); }
    },
  );

  server.registerTool(
    'user_memory_write',
    {
      title: '写用户级记忆',
      description:
        '写入用户级全局记忆（跨所有项目、所有 agent 与模型共享）：如"我是谁"（身份、称呼、技术背景）、偏好、常用环境等。' +
        '存笔记库「qihang-work/用户记忆.md」，同名记忆整体替换。',
      inputSchema: {
        name: z.string().min(1).describe('记忆名称，自由命名，如 identity(我是谁)/preferences(偏好)/environment(环境)'),
        content: z.string().min(1).describe('记忆内容（Markdown）'),
      },
    },
    async (args: { name: string; content: string }) => {
      try { return textResult(userMemoryWrite(args.name, args.content)); }
      catch (e) { return errorResult(e, 'user_memory_write'); }
    },
  );

  server.registerTool(
    'user_memory_read',
    {
      title: '读用户级记忆',
      description:
        '读取用户级全局记忆。不传 name：列出全部记忆及预览；传 name：返回该条全文。' +
        '会话开始、想知道"用户是谁、有什么偏好"时调用本工具。',
      inputSchema: {
        name: z.string().optional().describe('记忆名称，不传则列出全部'),
      },
    },
    async (args: { name?: string }) => {
      try { return textResult(userMemoryRead(args.name)); }
      catch (e) { return errorResult(e, 'user_memory_read'); }
    },
  );
}
