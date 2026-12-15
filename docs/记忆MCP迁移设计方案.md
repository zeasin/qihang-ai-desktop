# 记忆 MCP 迁移设计方案（ProjectMemory → 8792 服务）

> 拍板 2026-12-15：把 mcp4j/ProjectMemory（Java, localhost:8090）的记忆功能全部并入工作台内置
> 知识库 MCP 服务（qihang-kb, 127.0.0.1:8792），存储按「笔记库权威」分层，本机所有 agent 配置改指 8792，
> Java 服务一步退役。

## 1. 目标形态

- **端点不变**：`http://127.0.0.1:8792/mcp`，同一 `kbMcpToken`，工具从 5 个 → 16 个
- **工具签名不变**：11 个记忆工具名称、参数与 Java 版完全一致，agents 的 AGENTS.md 会话规则零改动
- **存储分层**（权威=文件原则）：

| 数据 | 新存储 | 理由 |
|---|---|---|
| 用户级记忆（identity/preferences/environment…） | 笔记库根 `用户记忆.md`，`## 名称` 分节，写=整节替换 | 长期知识，人可审可改 |
| 项目级记忆（长期知识，同名追加） | 笔记库 `项目记忆/<项目名>.md`，每条一节（时间戳+agent+内容） | 长期知识，随库同步/版本控制 |
| 随手记（memory_note）、交接摘要（memory_handoff） | 工作台 SQLite `pm_entries` 表 | 高频追加型过程数据，md 碎片化严重 |
| 全局活动时间线（pm_activity） | 工作台 SQLite `pm_activity` 表 | 只追加时间线，DB 天然适配 |

## 2. 工具映射（11 个）

| 工具 | 新实现 |
|---|---|
| `memory_write(root, name, content)` | 追加一节到 `项目记忆/<项目名>.md` |
| `memory_overview(root)` / `memory_read(root, name?)` / `memory_search(root, kw)` | 聚合两源：笔记库 md 分节 + SQLite 条目（read 同名新→旧，search 返回 名称:行号:内容） |
| `memory_note(root, content, agent?)` / `memory_notes_recent(root, limit?)` | SQLite `pm_entries`（name='随手记'） |
| `memory_handoff(root, done, next, agent?)` | SQLite 交接摘要条目 + `pm_activity` 登记 |
| `recent_activity(limit?)` | SQLite `pm_activity` |
| `project_list()` | `pm_activity` 聚合（最后活跃 + 最新交接摘要） |
| `user_memory_write(name, content)` / `user_memory_read(name?)` | `用户记忆.md` 分节读/替换 |

**撞名处理**（已拍板）：kb 现有 `recent_activity`（查雷达会话）改名 **`recent_sessions`**，
记忆侧保持 `recent_activity`；kbServerStatus.tools、MCP 页、docs/HelpView 同步更新。

## 3. 代码改动清单

| 文件 | 改动 |
|---|---|
| `electron/services/database.ts` | 新表 `pm_entries`（root_path,name,content,agent,ts）、`pm_activity`（root_path,project,agent,done,next,ts） |
| `electron/memory/memory-store.ts`（新） | md 读写（复用 agent-prefs 的笔记库定位/mtime 模式）+ SQLite 过程数据 + 11 工具实现；md 写走主进程串行，无并发窗口 |
| `electron/memory/memory-tools.ts`（新） | registerMemoryTools(server)：11 个工具的 zod schema + 注册，签名对齐 Java 版 |
| `electron/kb/kb-tools.ts` | `recent_activity` → `recent_sessions` |
| `electron/kb/kb-server.ts` | registerKbTools 旁挂 registerMemoryTools；kbServerStatus.tools 补全 |
| `src/views/HelpView.vue`、`docs/知识库MCP.md` | 工具清单、撞名说明、记忆工具使用说明 |
| `mcp4j/ProjectMemory/README.md` | 顶部加废弃注记（迁往 qihang-kb 8792） |

## 4. 存量迁移（一次性脚本，跑完即弃）

- 数据源：远程 MySQL（`pm_memory_entry` / `pm_user_memory` / `pm_activity`）
  - 长期条目（排除「随手记」「交接摘要」）→ 写入 `项目记忆/<项目名>.md`（保留原时间戳）
  - 随手记 / 交接摘要 → SQLite `pm_entries`
  - `pm_user_memory` → `用户记忆.md`；`pm_activity` → SQLite `pm_activity`
- 需要本机可连该 MySQL（要用户提供 `MCP_DB_PASSWORD`）；脚本用 mysql2 临时安装，验证后删除依赖与脚本
- 迁移幂等：按「条目数=0 才写入」防重复跑重

## 5. 本机 agent 配置改造

| 客户端 | 改法 |
|---|---|
| Codex（`~/.codex/config.toml`） | `qihang-memory` 条目 url → `http://127.0.0.1:8792/mcp`，token → kbMcpToken；approval_mode 保留（工具名一致） |
| Claude Code（`~/.claude.json`） | mcpServers.qihang-memory 同上 |
| 工作台（config.json mcpServers） | 新增 `qihang-memory` 条目 → 8792，应用内对话与 pi agent 即带记忆工具 |
| Trae | `~/.trae-cn/mcps/` 为 Trae 内部存储，改配置走 Trae 界面（协助核对一次） |
| opencode / Cursor / Qoder | 本机无全局配置，暂不动；docs 更新接入说明备用 |

## 6. Java 退役（一步）

1. 迁移 + curl 验证（tools/list 16 个工具、memory_write 落盘、旧记忆可读）通过后，停掉 8090 进程
2. mcp4j/ProjectMemory README 加废弃注记；agent 配置全部改指 8792

## 7. 验证清单

- `npm run compile:electron` 通过；重启 electron（保留 vite）
- curl：initialize / tools/list（16 工具）/ tools/call（memory_write → 笔记库出现分节；memory_note → SQLite 落行）
- 迁移后 `memory_read(旧项目)` 能读出存量记忆；`recent_activity` 有历史时间线
- 应用内对话自动注入的 `recent_sessions` 生效，旧 `recent_activity` 不再出现在 kb 工具列表

## 8. 风险与取舍

- **常驻性**：记忆服务随 App 启停（8792 既有取舍，FAQ 已注明）
- **Trae 配置**：内部存储格式不稳，走界面改最稳
- **MySQL 凭据**：迁移时需用户提供密码，脚本不落盘凭据
- **用户记忆与 Agent偏好 重叠**：`preferences` 条目原样迁入 `用户记忆.md`，不与 Agent偏好.md 去重（两者受众不同：前者给跨工具 agent，后者给工作台后台任务注入）
