# 启航AI工作台（Qihang AI Desktop）

> 一个**本地优先、以笔记库为中心**的个人 AI 工作台。你和 Claude Code、ZCode、Codex 等 AI 编码智能体每天的工作过程会被自动采集、提炼成 Markdown 沉淀进你的笔记库；首页速查用一句话（项目 + 时间 + 关键词）把这些沉淀查出来，并给出带来源的 AI 总结；「项目」页登记真实项目的代码目录，按项目归拢 AI 对话与记忆，可就地对话梳理线索，也能把整理好的活直接派发给 Claude Code / DSH 执行；今天页、任务、事项把每天要做的事管住。**数据留本地，笔记库永远是正本。**

![License](https://img.shields.io/badge/license-MIT-blue.svg)

> 相关文档：[更新日志](docs/更新日志.md) · [知识库 MCP 接入](docs/知识库MCP.md) · [飞书连接指南](docs/飞书连接指南.md) · [贡献指南](docs/CONTRIBUTING.md)

## 目录

- [定位](#定位)
- [它是怎么运转的](#它是怎么运转的)
- [功能地图](#功能地图)
- [首页速查](#首页速查)
- [笔记库布局](#笔记库布局)
- [本机知识库 MCP](#本机知识库-mcp)
- [快速开始](#快速开始)
- [配置项](#配置项)
- [飞书、审批与手机访问](#飞书审批与手机访问)
- [数据与隐私](#数据与隐私)
- [开发者指南](#开发者指南)
- [常见问题](#常见问题faq)

## 定位

大多数 AI 工作台以「对话」为中心，这个项目以「**知识库**」为中心：

- **笔记库是数据正本。** AI 会话的摘要与轮次定稿、项目档案、工单、记忆、昨日简报、周报，都是笔记库里的 Markdown 文件，集中在 `qihang-work/` 目录下。这些内容在 SQLite 里只保留可重建的索引和流转状态。用 Obsidian 能直接打开，用 git 或同步盘就能带走。对话记录、任务、提醒这类工作台数据仍只存在本机 SQLite 里。
- **采集只读、不出机器。** 「智能体雷达」只读各 AI 工具落在磁盘上的会话文件，写进自己的 `radar.db`。只有在提炼摘要、回答问题时，才会把必要的片段发给你配置的模型。
- **一次沉淀，处处可用。** 同一份沉淀同时服务首页速查、今天页、项目页、知识库页，以及你的外部智能体（通过本机 MCP）。
- **动手交给「项目」页。** 知识库负责「记得」，项目页负责「动手」：登记真实项目的代码目录，按项目归拢 AI 对话、项目记忆与工单；项目对话是只读的线索梳理，要把活真正跑起来，就整理一份任务上下文摘要派发给 Claude Code 或 DSH（ACP）在项目目录里执行，权限走审批通道。
- **AI 调用收口在一处。** 所有后台 AI 任务走同一个入口，统一带上「Agent 偏好」，各场景可以单独选模型。

## 它是怎么运转的

```text
Claude Code · ZCode · Codex · OpenCode · Qoder · Trae · DSH · pi · MiniMax Code · AutoClaw · StepCode
        │  只读采集（独立线程：collectors → ingest → monitor）
        ▼
~/.qihang-ai-desktop/radar/radar.db     会话 · 消息（全文索引）· 轮次定稿
        │  提炼（AI）：会话摘要与轮次定稿 · 项目档案 · 昨日简报 / 周报
        ▼
笔记库 <notesDir>/qihang-work/          数据正本（Markdown）
        │  笔记索引（kb_note_docs + FTS5 trigram，启动差量同步 + 文件监听）
        ▼
速查（意图解析 → 范围检索 → AI 汇总）· 统一检索 · 今天页 · 本机知识库 MCP（127.0.0.1:8792）
```

采集之后有四层提炼产出。项目档案和周报以定稿、摘要为素材；昨日简报不用摘要，只取昨天实际发生的消息、笔记改动和工单变动：

| 层 | 产出 | 落在哪 | 什么时候触发 |
|---|---|---|---|
| 会话摘要 | 四段卡片（做了什么 / 结果 / 涉及文件 / 遗留） | `radar_session.summary`，同步刷到 `qihang-work/会话/*.md` 顶部 | 会话收口时滚动修订；只对价值分达标的会话调模型 |
| 轮次定稿 | 不可变的一轮结论，追加到文件末尾的「轮次时间线」 | `radar_session_round` + `qihang-work/会话/*.md` | 手动存档立即闭合；跨天自动闭合；补摘扫描兜底（启动 90 秒后一次，之后每 6 小时） |
| 项目档案 | 项目现状 / 已完成 / 关键决策 / 遗留 | `qihang-work/项目/<项目名>.md` | 同一项目的定稿有更新时自动重新蒸馏 |
| 昨日简报 / 周报 | 昨日 AI 动态、笔记动态、工单动态、今日待办；本周开发动态 | `qihang-work/简报/<昨日日期>-<设备名>.md`、`qihang-work/周报/<周一日期>.md` | 按日期缓存，页面请求时生成，当天只生成一次；简报生成后推送飞书一次 |

## 功能地图

按左侧导航组织：

| 页面 | 路由 | 做什么 |
|---|---|---|
| **首页 · 速查** | `/query` | 一句话查你的工作记录，先出本地结果，再给带来源的 AI 总结。详见[首页速查](#首页速查) |
| **今天** | `/overview` | 昨日简报、等你处理（笔记待办 + 循环待办）、提醒日程、未处理工单、最近更新、AI 会话动态 |
| **任务** | `/chat` | 对话中心：纯对话或「输出到笔记库」（每轮可切）、流式输出、模型切换、会话列表；定时 / 循环任务也在这里管理。AI 能读笔记库、联网搜索、建工单、设提醒、建任务、查会话记录 |
| **项目** | `/project` | 登记真实项目的代码目录；左侧项目列表 + 右侧项目页：按项目归拢雷达采集的 AI 对话、知识库里的项目记忆 / 蒸馏档案、工单。项目对话是**只读查询 / 线索梳理**（不改代码）：提问时自动检索本项目相关历史对话（应用内 / 飞书 + 其他智能体采集）并带上项目记忆 / 档案 / 未完结工单，按时间线整理出完整线索；回答下方列出「参考了这些历史记录」，可点击在同一面板打开（应用内 / 飞书可继续聊，其他智能体采集的只读）；回答可「沉淀到项目记忆」，也可「派发给其他智能体」——整理任务上下文摘要后启动 Claude Code 或 DSH（ACP）在项目目录里执行，权限走审批通道 |
| **知识库** | `/knowledge` | 五个子页：概览（雷达仪表盘：工具状态、近 14 天活跃、断点续接、最近会话、审批通知）、统一检索、笔记、AI 会话（摘要为主、原始对话为辅）、记忆 |
| **事项** | `/items` | 待办、工单、提醒、工单设置；从工单可发起「需求 → 整理 → 拆工单」 |
| **MCP 数据源** | `/sources` | 服务端：管理本机知识库服务；客户端：接入外部 MCP 服务，按需读工具清单与数据，可开只调用单个服务的专属对话 |
| 运行日志 / 设置 / 帮助 | `/log` `/config` `/help` | 日志查看；全部配置；使用说明 |

不在导航里但仍然存在的后台能力：

- **智能体审批通道**：Claude Code、DSH 的敏感工具调用推到飞书审批卡，在飞书手机端点按钮或在桌面上都能处理；自动部署并自愈各工具的 hook / 插件。
- **飞书**：Bot 长连接对话（未指定项目默认走笔记库 / 知识库问答，点名项目才进工作区；写法见[飞书 Bot 用户管理与项目路由](#飞书-bot-用户管理与项目路由)）、Webhook 群通知、审批卡、昨日简报与提醒推送。
- **手机访问**：本机网关 + frp 内网穿透，手机浏览器直接用。
- **Agent 偏好记忆**：笔记库根目录的 `Agent偏好.md`，注入每一次 AI 调用；对话或建单过程中发现的偏好，会变成草稿等你审阅。
- **自动备份**：每日备份 SQLite，保留最近 N 份。

## 首页速查

速查只做一件事：**快速查知识库并得到总结**，不新建任务，查完即走。

输入一句话回车，主进程先把问题拆成「项目 / 时间范围 / 关键词 / 模式」，再两路并发、共用同一份候选：

- **本地检索**：纯 SQLite，通常一两百毫秒内出结果，全部限定在识别出的范围里。
- **AI 汇总**：按同一候选、同一排序取材（轮次定稿、会话摘要、项目档案、项目记忆），由模型汇总，答案里的 `S1`、`S2` 可以点开来源会话。总结里引用的会话和下方本地列表同源同序。

问题没有实质关键词时是**盘点模式**，有关键词时是**检索模式**：

| 你输入 | 识别结果 | 你看到的 |
|---|---|---|
| `qihang-erp-pro 最近一个月改了什么` | 项目 qihang-erp-pro + 最近一个月，无关键词 | 该范围内按创建日分组的会话、每篇摘要的「做了什么」、项目档案与记忆；AI 按时间线回顾工作 |
| `qihang-erp-pro 上周支付相关的会话` | 同上范围 + 关键词「支付」 | 范围内提到「支付」的会话、轮次定稿、笔记，命中处高亮 |
| `昨天做了什么` | 时间昨天，不限项目 | 昨天创建的全部会话 |

搜索框下方的**范围条**显示识别出的项目和时间，各是一个下拉，可以改也可以去掉，改完立即重查。识别错了，在那里纠正即可。

时间的口径是**会话创建时间**。更早创建、但在这段时间里有新定稿的会话，单独折叠在列表底部。

时间的写法支持「最近 N 天 / 最近一个月 / 近三个月 / 上周 / 本月 / 昨天 / 12月15日 / 12月1日到12月10日」等；项目名来自雷达采集到的目录名，以及项目记忆、过程记忆的文件名；其余被当作关键词。

## 笔记库布局

在「设置 → 📚 笔记库」指定一个 Markdown 文件夹，它就是唯一的数据主体。所有 AI 生成的内容都在它的 `qihang-work/` 目录下，这也是跨设备同步的边界：

```text
<notesDir>/
├── Agent偏好.md          你对 AI 的长期偏好，注入每一次 AI 调用
├── 循环待办.md            周期性事项：- [ ] 税务月报 @每月20日 提前3天
└── qihang-work/
    ├── README.md          目录说明与使用约定（首次自动生成，已有不覆盖）
    ├── AGENTS.md          给外部 AI 工具读的规则：库里有什么、怎么查
    ├── 会话/              会话摘要 + 轮次时间线   YYYY-MM-DD-<工具>-<标题>-<会话短id>.md
    ├── 项目/              项目档案（按项目蒸馏）   <项目名>.md
    ├── 项目记忆/          各 AI 工具经记忆 MCP 写入的长期记忆   <项目名>.md
    ├── 过程记忆/          随手记与会话交接摘要，按时间追加   <项目名>.md
    ├── 用户记忆.md        用户级全局记忆
    ├── 工单/              工单与待办的内容正本（图片在 _附件/）
    ├── 简报/              昨日简报   <昨日日期>-<设备名>.md
    ├── 周报/              本周开发动态   <周一日期>.md
    └── 输出/              对话或任务选择「输出到笔记库」时的结果
```

几条约定：

- **唯一性锚点在内容里**（frontmatter 里的 id 或确定性文件名），不在路径。挪动文件也能被找回。
- **工单和待办**：内容在 `工单/*.md`，流转节点和处理记录在本机 SQLite。`tickets` 表只是可重建的索引。
- **记忆只存文件**：项目记忆、过程记忆、用户记忆都以 md 为权威；SQLite 里只留一条全局活动时间线。
- 你自己写的笔记、工作日志放在库根目录，不进 `qihang-work/`。

## 本机知识库 MCP

工作台自带一个 MCP 服务（`qihang-kb`），把笔记库、已采集的 AI 会话、记忆开放给外部智能体。Claude Code、Codex、ZCode、OpenCode、Trae 等都能直接接入。

- 地址：`http://127.0.0.1:8792/mcp`，只监听本机，默认开启。
- 鉴权：`Authorization: Bearer <kbMcpToken>`。token 首次启动自动生成，在「MCP 数据源」页可查看或重置。
- 不要把 8792 端口映射到公网。

共 17 个工具，全部只读或只写记忆文件，不改动笔记正文：

| 类别 | 工具 |
|---|---|
| 知识库（6） | `search` 多源统一检索 · `get_note` 读笔记全文 · `list_notes` 浏览笔记库 · `get_session` 读会话详情 · `recent_sessions` 最近会话活动 · `search_rounds` 检索会话定稿 |
| 记忆（11） | `memory_overview` · `memory_read` · `memory_search` · `memory_write` · `memory_note` · `memory_notes_recent` · `memory_handoff` · `recent_activity` · `project_list` · `user_memory_write` · `user_memory_read` |

接入示例（各客户端的完整配置见 [docs/知识库MCP.md](docs/知识库MCP.md)）：

```json
{
  "mcpServers": {
    "qihang-kb": {
      "url": "http://127.0.0.1:8792/mcp",
      "headers": { "Authorization": "Bearer <kbMcpToken>" }
    }
  }
}
```

反方向，工作台也能作为客户端接入外部 MCP 服务（Streamable HTTP）：在「MCP 数据源」页填 URL 和 Token，工具清单和数据按需读取，也可以为单个服务开启专属对话。

## 快速开始

1. **安装**：用 `npm run build` 打出的安装包（输出在 `release/`），或直接 `npm run dev` 跑开发版。
2. **指定笔记库**：「设置 → 📚 笔记库」，选一个 Markdown 文件夹。它是数据主体，目录结构会自动初始化。
3. **配置模型**：「设置 → 💬 对话模型配置」，添加 Provider（OpenAI 兼容接口或 Ollama）和模型。会话摘要、昨日简报等后台任务，以及飞书对话和定时任务，都可以分别指定模型，不指定则跟随默认模型。
4. **开启雷达**：「设置 → 🛰 智能体雷达」打开开关并勾选要采集的工具。雷达默认关闭，需要你显式开启。
5. **开始用**：首页输入「`<项目名>` 最近一个月改了什么」；「今天」页看昨日简报和待办；「任务」页对话或建定时任务；「事项」页管待办、工单和提醒。
6. **接入你的智能体（可选）**：把上面的 MCP 配置加到 Claude Code、Codex 等工具里，它们就能查你的笔记库和会话记忆。

## 配置项

开发版的配置在项目根目录 `config.json`（已在 `.gitignore` 里），安装版在 `~/.qihang-ai-desktop/config.json`。完整字段见 [`config.json.template`](config.json.template)，常用的几组：

| 配置 | 默认 | 说明 |
|---|---|---|
| `notesDir` | 空 | 唯一笔记库目录；库身份（id / 名称 / 忽略规则 `notesLibraryId` `notesLibraryName` `notesLibraryIgnoreDirs` `notesLibraryIgnoreFiles`）在设置页维护，启动时从旧版项目表自动迁入 |
| `kbMcpEnabled` `kbMcpPort` `kbMcpToken` | `"1"` `"8792"` 自动生成 | 本机知识库 MCP |
| `agentRadarEnabled` | `"0"` | 雷达开关，默认关闭 |
| `agentRadarTools` | 空 = 全部 | 只采集勾选的工具 |
| `agentRadarExclude` | 空 | 不采集的项目目录 |
| `agentRadarAutoFreezeDays` | `30` | 会话多少天没有更新后自动存档，`0` 关闭 |
| `approverEnabled` `approverPort` | `"0"` `"8790"` | 审批通道 |
| `feishuWebhookUrl` `feishuAppId` `feishuAppSecret` | 空 | 飞书群通知与 Bot，二者互相独立 |
| 设置页「用户管理」`app_users` | — | 统一用户表：姓名、飞书 `open_id`、通知 Webhook、角色（管理员 / 成员）、启用状态；飞书 Bot 与工单「处理人」共用同一份名单。未登记或已停用的飞书用户会被拒绝 |
| `mobileEnabled` `mobilePort` | 关 `8791` | 手机网页访问的本机网关 |
| `frpcEnabled` `frpcPath` `frpcConfigPath` | 关 | frp 内网穿透 |
| `autoBackupEnabled` `backupRetention` | `"1"` `30` | 每日自动备份 SQLite；`backupRetention` 是设置页手动「清理旧备份」时保留的份数，备份不会被自动删除 |
| `launchAtStartup` | 关 | 开机自启 |

以上各项都能在「设置」页或「MCP 数据源」页修改，不必手动编辑文件。

## 飞书、审批与手机访问

### 飞书

- **Webhook**：粘贴群机器人地址，昨日简报和提醒推送到群。
- **Bot**：填 `App ID` 和 `App Secret`，在飞书里直接对话。卡片按钮需要在飞书开放平台订阅「卡片回调」事件。

#### 飞书 Bot 用户管理与项目路由

第一次使用 Bot 前，先到「设置 → 📱 移动端 → 👥 用户管理」添加用户：姓名、飞书 `open_id`（可点「从最近发消息的人里选」从最近发消息的人里一键填入，再点「添加用户」）、通知 Webhook（可选）、角色（管理员 / 成员）。**飞书 Bot 只允许用户表里已启用且匹配 `open_id` 的用户使用**；未登记或已停用的人会被拒绝，避免把知识库、项目与工单信息泄露给任意发消息的人。

- **统一用户体系**：一个用户同时是飞书对话身份与工单处理人——飞书消息按发送者 `open_id` 认出是谁，工单「处理人」从同一份用户名单里选，指派通知发到该用户配置的 Webhook。旧版「处理人节点」和旧版单主人身份配置（`feishuOwnerOpenId` / `feishuOwnerName`）启动时自动迁入用户表。
- **角色**：`管理员` 可管理用户；`成员` 可使用飞书对话、可被指派工单。更细的权限（项目 / 数据范围等）后续在角色字段上扩展。
- **停用 / 删除**：停用后该用户的飞书消息立即被拒绝、不再出现在可指派处理人里；删除用户不影响已有工单上的处理人名字与流转历史。系统要求至少保留一个启用中的管理员。

- **默认落点**：没有点明项目的普通消息默认走笔记库 / 知识库问答；只有明确指定项目时才进入对应工作区，在本机真实代码目录里执行。
- **指定项目工作区的 4 种写法**（按优先级）：
  1. **显式指令**：`/项目 项目名 正文`、`/p 项目名 正文`、`#项目 项目名 正文`，也可用选择卡片上的序号 `/项目 2`。项目名与正文之间用空格隔开，如 `/项目 qihang-erp-pro 检查一下接下来做什么`
  2. **行内标记**：`[项目：项目名] 正文` 或 `项目：项目名 正文`，只对当前这一条生效，不改变会话默认项目
  3. **开头项目名**：`qihang-erp-pro 检查一下接下来做什么`（项目名放在最前面，后面接正文）
  4. **会话绑定**：在某个群 / 私聊里明确选过项目后，后续消息自动沿用它，不再重复确认；想换项目再发一次显式指令或点卡片
- **认不出项目时**：不会静默落错项目，会弹「请选择项目」卡片，点按钮或回复序号 / `/项目 名称` 即可；如果目标项目根本不在列表里，先到「项目」页确认该工作区已登记且本机目录存在（列表只包含已登记的笔记库 / 工作区）。
- **接单回复**：会按称呼和当前时段问候（如「张三，早上好，今天是2026年12月20日（星期日），启航AI正在为您执行，请稍后…」），执行完成后另发结果卡片；点「💬 接着问」或回复 `继续 内容` 可在原对话上续聊。

两种接入方式的开通步骤、权限清单和排查方法见 [docs/飞书连接指南.md](docs/飞书连接指南.md)。

### 审批通道

雷达只负责观测，审批是另一条独立的「拦截通道」，在「设置 → 🛡️ 智能体审批与雷达通知」开启：

- **Claude Code**：PermissionRequest 和 Stop 两个 http hook，启动时自动写入 `~/.claude/settings.json`，被覆盖后会自动补回。
- **DSH**：ACP 反向请求加 `dsh-approver` 插件。
- **OpenCode**：`qihang-gate` 插件，启动时自动部署。
- **pi**：`pi-approver-gate` 扩展只做回合上报和「接着问」，不拦截审批。

审批请求推到飞书审批卡（允许一次 / 允许本会话 / 拒绝），在飞书手机端点按钮、或在桌面的知识库概览页都能处理；飞书不可用时退到 REST 接口。

### 手机访问

手机浏览器访问家里电脑上的工作台，公网入口靠 [frp](https://github.com/fatedier/frp) 打通：服务端装 frps，客户端 frpc 由工作台托管。

```text
手机浏览器 → frps（云服务器） → frpc（工作台托管） → 本机网关 127.0.0.1:8791
```

1. 到 [frp releases](https://github.com/fatedier/frp/releases) 下载对应平台的 `frps` 和 `frpc`。
2. 云服务器上的 `frps.toml`：

   ```toml
   bindPort = 7000
   auth.token = "YOUR_STRONG_TOKEN"
   ```

   放行 `7000` 和对外映射端口 `18791`。
3. 运行工作台的电脑上的 `frpc.toml`：

   ```toml
   serverAddr = "你的云服务器IP"
   serverPort = 7000
   auth.token = "YOUR_STRONG_TOKEN"

   [[proxies]]
   name = "qihang-mobile"
   type = "tcp"
   localIP = "127.0.0.1"
   localPort = 8791
   remotePort = 18791
   ```

4. 「设置 → 📱 移动端」打开「手机网页访问」，再填 frpc 程序和配置路径，勾选「随 App 启动 frpc」。
5. 点「生成配对码」，手机打开 `http://<公网IP>:18791/`，输入 6 位配对码绑定设备。

安全上要留意的：

- 网关只监听 `127.0.0.1`，不要直接暴露到公网；`frpc.toml` 含 token，不要提交到仓库。
- 长期使用建议域名 + HTTPS（nginx 反代到 18791），随后关闭公网端口。
- 手机丢失时清空 `~/.qihang-ai-desktop/mobile-devices.json`，即可撤销全部已配对设备。

## 数据与隐私

| 数据 | 位置 | 说明 |
|---|---|---|
| 笔记库 | 你指定的目录 | 数据正本。AI 摘要、档案、工单、记忆、简报都在 `qihang-work/` |
| 应用数据库 | `~/.qihang-ai-desktop/qihang-ai-desktop.db` | 对话记录、任务、提醒、工单流转、需求、笔记索引、偏好草稿 |
| 雷达数据库 | `~/.qihang-ai-desktop/radar/radar.db` | 采集到的会话、消息、轮次定稿。可由笔记库里的会话文件回填 |
| 其余 | `~/.qihang-ai-desktop/` 下的 `logs/` `backups/` `approval/` `config.json` `mobile-devices.json` | 日志、备份、审批记录、安装版配置、已配对设备 |

- **什么会离开这台机器**：只有你主动配置的通道——模型服务商（对话和各类 AI 提炼）、联网搜索、飞书，以及你接入的外部 MCP 服务。知识库 MCP 只监听本机并需要 token。
- **完全离线**：模型配成 Ollama 本地模型，不开飞书和联网搜索即可。
- **备份范围**：应用内的备份只包含 SQLite 数据库。笔记库请自行用 git 或同步盘备份。
- **库体积**：`radar.db` 会随采集增长。退出应用后运行 `node scripts/radar-compact.js` 可以重建索引、裁剪超期消息并回收空间，用法见脚本头注释。

## 开发者指南

### 环境要求

- Node.js **22.19 或更高**（pi agent SDK 的硬性要求；Electron 39 内置 Node 22.22）
- Electron 39（版本已固定，不要单独升降；升降后必须执行 `npx electron-rebuild -f -w better-sqlite3` 重编原生模块）
- 可选：Ollama（本地模型）

### 常用命令

```bash
npm install                # 安装依赖（含 Electron 原生模块编译）
npm run dev                # 编译主进程 + 启动 Vite + 启动 Electron
npm run dev:web            # 仅启动前端，纯浏览器预览（带示例数据垫片，不开 Electron）
npm run compile:electron   # 只编译主进程（TypeScript → dist-electron）
npm run build              # 前端 + 主进程 + electron-builder 完整打包，输出到 release/
npm run build:web          # 只构建前端
npm run test:router        # 飞书消息路由单元测试（106 条断言，要先 compile:electron）
npm run compile:electron && node eval/run-eval.cjs   # 检索层评测，见下
```

### 测试与评测

`eval/radar-retrieval.json` 是检索层的评测集：12 个问题，每个标注期望命中的会话。评测走真实链路（意图解析 → 统一候选集与排序），只读本机的 `radar.db`，不调 AI。评测集用 `createdBefore` 把语料冻结在出题时刻：之后新采集的会话（比如你自己讨论这几道题的会话）不参与排名，否则分数会被污染。

```bash
node eval/run-eval.cjs          # 对项目根的 dist-electron 跑
node eval/run-eval.cjs <目录>   # 对别处的编译产物跑
node eval/run-eval.cjs -v       # 打印每题前 10 名
```

输出 recall@5、recall@10 和 MRR。当前为 recall@5 84.7%、recall@10 87.5%、MRR 0.924；v0.25.0 的检索把问题拆成关键词后逐个整串匹配消息，不分项目和时间，同一份冻结语料下是 79.2% / 79.2% / 0.792。改动检索逻辑前后各跑一次，确认没有退化。

### 目录结构

```text
├── electron/                 主进程（TypeScript，CommonJS）
│   ├── main.ts               入口：窗口、托盘、IPC、启动序列、各服务编排
│   ├── preload.ts            contextBridge，渲染层通过 window.electronAPI 调用
│   ├── radar/                智能体雷达
│   │   ├── collectors/       11 个工具的采集器 + registry；trae-db-worker 负责解密 Trae 的 SQLCipher 库
│   │   ├── radar-ingest.ts   指纹增量入库（delta / full 两态）
│   │   ├── radar-worker.ts   采集内核所在的工作线程
│   │   ├── radar-monitor.ts  运行状态监控（running / idle）
│   │   ├── radar-db.ts       radar.db：表结构、全文索引、带范围的检索查询
│   │   ├── radar-digest.ts   提炼：会话摘要与轮次定稿
│   │   ├── radar-note-save.ts  摘要落盘到 qihang-work/会话/
│   │   ├── radar-project-memory.ts  项目档案蒸馏
│   │   ├── radar-brief.ts    昨日简报；radar-weekly.ts 周报；todo-picker.ts 今日待办挑选
│   │   ├── radar-ask.ts      速查的 AI 汇总：用 knowledge-search 的候选集取材、组装上下文、校验引用
│   │   ├── note-layout.ts    笔记库布局注册表（所有落盘路径的唯一来源）
│   │   ├── note-summaries.ts 直接读 md 的摘要列表；note-import.ts 文件 → radar.db 的索引回填
│   │   └── note-upgrade.ts   旧格式摘要文件的一次性升级
│   ├── kb/                   知识库
│   │   ├── query-intent.ts   意图解析：项目 / 时间 / 关键词 / 模式（纯规则）
│   │   ├── knowledge-search.ts  检索核心：统一候选集与排序，速查的本地结果、AI 取材和知识库检索页共用
│   │   ├── kb-index.ts       笔记索引：kb_note_docs + FTS5 trigram，启动差量同步 + 文件监听
│   │   └── kb-server.ts     知识库 MCP 服务端；kb-tools.ts 工具定义
│   ├── memory/               memory-store.ts（文件即权威）· memory-tools.ts（记忆 MCP 工具）· memory-distill.ts（蒸馏草稿）
│   ├── approval/             审批通道：approver.ts · server.ts · agents/ · card.ts · 各工具的自动部署
│   ├── mobile/               gateway.ts 本机网关 · frpc.ts 内网穿透托管
│   └── services/             通用服务
│       ├── pi-agent.ts       AI 引擎：pi agent SDK 进程内集成
│       ├── agent-radar.ts    雷达服务：启动和看护采集线程，向主进程提供 radar.db 的只读查询
│       ├── ai-tools.ts       generateWithPi：所有后台 AI 调用的统一入口，注入 Agent 偏好
│       ├── agent-prefs.ts    Agent偏好.md 读写；pref-drafts.ts 偏好草稿
│       ├── tools.ts          内置 agent 的本地工具（笔记、搜索、工单、提醒、任务、会话）
│       ├── database.ts       应用 SQLite 的表结构与迁移
│       ├── tickets.ts        工单：正本读写 + 索引 + 保存钩子链
│       ├── ticket-notes.ts   工单正本在笔记库；ticket-flow.ts 流转与节点账；ticket-tracker.ts 处理记录；ticket-link.ts 承诺时间 → 提醒
│       ├── requirements.ts   需求实体；requirement-organizer.ts 需求整理与拆工单
│       ├── scheduler.ts      提醒与定时 / 循环任务调度；task-runner.ts 追问的公共逻辑
│       ├── note-digest.ts    笔记提炼（待办 / 跟进 / 工作日志）；note-todo.ts 今天页待办过滤；recurring-todo.ts 循环待办
│       ├── page-data.ts      今天页数据，重活交给 page-data-worker.ts
│       ├── mcp-manager.ts    外部 MCP 服务的配置、连接与数据拉取
│       ├── feishu.ts         飞书长连接与 Webhook；feishu-router.ts 消息路由
│       ├── search.ts         联网搜索（百度 / Bing / DuckDuckGo 自动降级，可选博查、Serper）
│       └── 其余              backup.ts 备份 · app-config.ts 配置读写 · note-output.ts 输出落盘口径 · logger.ts 日志 · agent-versions.ts 引擎版本
├── src/                      渲染层（Vue 3 + Vite，hash 路由）
│   ├── router/index.ts       路由；旧入口一律重定向到新位置
│   ├── views/                页面，文件名与路由对应
│   ├── components/           AppSidebar 侧栏 · ChatListPanel · MarkdownEditor · McpChatPanel · TicketFormModal 等
│   ├── composables/          theme · useTickets · usePromptDialog · warmup（启动后预热各页数据）
│   ├── styles/               tokens.css 设计变量 · global.css（纸墨设计系统）
│   └── main.ts               入口，含纯浏览器预览的示例数据垫片
├── eval/                     检索评测集与跑分脚本
├── scripts/                  radar-compact.js 库压缩、test-feishu-router.cjs 等
├── docs/                     设计方案与使用文档
├── pi-approver-gate/         pi 扩展源文件，打包时作为额外资源分发
└── opencode-qihang-gate/     OpenCode 插件源文件，同上
```

### 架构要点

**进程与线程。** 渲染层没有 Node 能力，所有读写都经 `preload.ts` 暴露的 `window.electronAPI` 走 IPC。雷达的采集内核（解析、解压、解密、批量入库）整体跑在独立工作线程里；主进程对 `radar.db` 只持有只读连接，写入一律经 worker。今天页的 Markdown 扫描同理，交给另一个 worker。

**两个 SQLite 库的分工。** 应用库管「工作台自己的数据」：对话、任务、提醒、工单流转、需求、笔记索引。雷达库管「采集来的数据」：会话、消息、定稿。其中源自笔记库的部分（工单、会话摘要与定稿、笔记索引）可以由文件重建；对话记录、任务、提醒只存在应用库里，靠备份保全。

**启动顺序。** 主进程先打开应用库、注册工单的保存钩子链、建托盘和窗口；窗口就绪后再做重活——迁移、初始化 `qihang-work/` 目录、回填工单和会话索引、启动知识库 MCP 与笔记索引同步。雷达、飞书、手机网关、frpc 按配置决定是否自启。

**检索链路。** 速查的两个入口共用同一份意图解析和同一份候选：

```text
问题 ─► query-intent（项目 / 时间 / 关键词 / 模式，纯规则，毫秒级）
      ─► knowledge-search ─► radar-db 带范围的查询 + kb-index 笔记检索
                             ─► 统一候选集 + 排序（searchCandidates / browseCandidates）
                                   ├─► 本地结果
                                   └─► radar-ask ─► 按同一候选、同一排序取材（定稿 / 摘要 / 项目档案 / 记忆）─► 模型汇总 ─► 答案 + 来源
```

候选集和排序只在 `knowledge-search.ts` 里有一份（会话：命中关键词数 + 2 × 标题 / 摘要命中数，再依次比关键词数、命中消息数、价值分、更新时间；轮次：命中关键词数、结束时间），带 5 秒缓存，本地结果和 AI 取材只查一次库。要调检索与排序只改这里。

`radar-db.ts` 里带范围的检索方法（`searchRounds`、`browseSessions`、`browseRounds`、`searchSessionsByText`、`searchMessagesAny`）接受同一个范围参数 `QueryScope`（项目目录列表 + 时间窗）。新增检索入口时沿用这个参数和上面的候选集，不要另写一套过滤或排序。

**AI 调用。** 一次性生成的后台 AI 任务（摘要、简报、工单整理、速查汇总、偏好判断）都经 `generateWithPi`，它负责注入 Agent 偏好，也是这类任务换模型、加偏好的唯一改动点。对话走 `pi-agent.ts` 的流式会话。

## 常见问题（FAQ）

**Q：速查识别的项目或时间不对？**
A：搜索框下方的范围条可以直接改。项目名来自雷达采集到的目录名，没被采集过的项目认不出来，会被当作关键词。

**Q：知识库里看不到我的会话？**
A：雷达默认关闭，先在「设置 → 🛰 智能体雷达」开启并勾选工具。只读采集，不会修改各工具的会话文件。

**Q：会话的摘要什么时候出来？**
A：会话收口后先滚动生成暂存稿，只对价值分达标的会话调模型。手动存档、跨天或补摘扫描时才闭合出一轮不可变的定稿，写进笔记库文件的轮次时间线。

**Q：首次对话提示需要配置模型？**
A：「设置 → 💬 对话模型配置」添加 Provider 和模型，点「测试」验证。

**Q：可以完全离线吗？**
A：可以。模型配成 Ollama 本地模型，不开飞书和联网搜索，就没有任何外部依赖。

**Q：换一台电脑，数据怎么带过去？**
A：把整个笔记库目录拷过去或同步过去，在设置里指向它。`qihang-work/` 里的文件带着 id，启动时会自动回填成本机的索引。简报按设备名分文件，两台电脑各自生成，互不覆盖。

**Q：工单和待办有什么区别？**
A：待办是「要动手的事」，勾掉即完成；工单是「要跟进的事」，带状态流转、处理人、承诺时间和流转记录。两者内容都在 `qihang-work/工单/`，待办本质上是类型为「待办」的工单。

**Q：工单改了处理人，对方没收到通知？**
A：到「设置 → 📱 移动端 → 用户管理」确认用户姓名与工单「处理人」一致、用户已启用且配置了通知 Webhook；未配置时退到全局飞书 Webhook。

**Q：飞书卡片按钮点了没反应？**
A：在飞书开放平台为应用订阅「卡片回调」（`card.action.trigger`）事件并重新发布版本。完整排查见 [docs/飞书连接指南.md](docs/飞书连接指南.md)。

**Q：数据会丢失吗？**
A：数据在本机数据库和笔记库里，正常退出不丢失。「设置 → 💾 数据备份与恢复」可以一键备份、开启每日自动备份或恢复，但备份只包含 SQLite，笔记库需要你自己备份。

## 演进方向

- **派发上下文机制的完善（接下来的主线）**：项目派发的「结论 + 线索 + 沉淀指针」摘要形态已验证有效——一次性 3~6k tokens 的摘要，换掉智能体自己考古的几万 tokens，且不随项目历史增长膨胀。沿这个方向继续完善：摘要长短随任务自足性自适应，一句话能说清的小任务不套摘要；结论沉淀到项目记忆越全，派发摘要的结论层越短，细节靠智能体按需读文件而不是把上下文越堆越厚；防范摘要过时误导，蒸馏档案滞后于代码时坚持「先核对当前代码」再动手；结论截断上限与线索检索的噪音可以再收紧。
- 跨设备数据共享：以 `qihang-work/` 为同步单元。会话文件回填本机索引的管道已落地，完整方案见 [docs/跨设备数据共享设计方案.md](docs/跨设备数据共享设计方案.md)。
- 偏好自动沉淀扩展到雷达采集的外部 AI 会话。

## 参与贡献

欢迎提交 Issue 和 PR。开发流程和代码约定见 [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)。

## License

[MIT](LICENSE)
