# MengTide 梦涛 · 个人 AI 工作台（MengTide AI Workbench）

> **MengTide 梦涛**是一个**本地优先、以笔记库为中心**的个人 AI 工作台：持续采集 Claude Code、Codex 等 AI 编码工具每天的工作过程，自动提炼为 Markdown 沉淀进笔记库；对话即查、任务即执行、数据即分析，需要改代码时交给 Claude Code / DSH 在真实项目目录里执行——有审批、有检查点、有回滚。一切记录留在本机。
>
> *Meng = 梦，Tide = 涛；梦有潮汐，事有着落。*

![License](https://img.shields.io/badge/license-MIT-blue.svg)

官网：[mengtide.com](https://mengtide.com) · 相关文档：[更新日志](docs/更新日志.md) · [知识库 MCP 接入](docs/知识库MCP.md) · [飞书连接指南](docs/飞书连接指南.md) · [贡献指南](docs/CONTRIBUTING.md)

## 定位

MengTide 梦涛不是又一个聊天窗口，而是**围绕笔记库运转的个人 AI 工作台**：让 AI 在后台持续沉淀，让查询有据可查，让真正改代码的动作有边界。

- **笔记库是数据正本。** 会话摘要、轮次定稿、项目档案、工作项卷宗、待办、记忆、偏好、简报、周报，都是笔记库 `qihang-work/` 下的 Markdown 文件——Obsidian 能直接打开，git 或同步盘就能带走。
- **采集只读、不出机器。** 「智能体雷达」只读各 AI 工具落在磁盘上的会话文件；采集默认关闭，需要显式开启，内容只增不删。
- **一次沉淀，处处可用。** 同一份沉淀服务首页、对话、工作项、项目、知识库、速查，以及通过本机 MCP 接入的外部智能体。
- **计划与执行分开。** 工作项先只读代码出计划、确认后再交给智能体执行；工作区对话可选 MengTide（可选模型、可读写代码）或 Claude Code，敏感操作走审批通道，远程开发启动前自动打 git 检查点、可回滚。
- **三个入口，一套能力。** 桌面端 + 飞书 Bot + 手机 H5（本机网关 + frp），同一工作区、同一批会话、同一条审批与开发管线。

## 核心能力

- 🎯 **统一输入**：首页一个输入框覆盖速查、新对话、coding、找资料、记待办，加「快速记录」弹窗（一个 Markdown 输入框直接记为笔记 / 待办 / 工作项），输入 `/` 弹出指令菜单。
- 🗂 **工作区**：内置笔记库工作区 + 已登记代码工作区；统一 AI 对话（MengTide / Claude Code，含受管 Claude Code / DSH 会话）、工作项、待办与对话时间线都在所属工作区里；自动任务独立成页。
- 🧾 **工作项**：目标、下一步、计划、相关笔记/会话/开发记录收在同一份卷宗里；「交给智能体」先只读代码出计划、确认后再交给 Claude Code / DSH 执行并自动回写结果。
- 🛰 **智能体雷达**：只读采集 Claude Code、ZCode、Codex、OpenCode、Qoder、Trae、DSH、pi、MiniMax Code、AutoClaw、StepCode 共 11 种工具的会话，自动提炼摘要、轮次定稿、项目档案、昨日简报与周报；工作台自己的 AI 对话摘要也统一沉淀到 `qihang-work/会话/`。
- ⚡ **一句话派发开发任务**：把任务直接派给 Claude Code / DSH 在项目目录执行，可实时查看转录、处理审批、追问、中止、回滚。
- 🧾 **待办与提醒**：待办就是笔记库 Markdown 里的 `- [ ]` 复选框，支持到期、提醒与周期提醒（可推飞书）。
- 🔗 **飞书与手机**：飞书 Bot 支持问答、项目路由、`/开发` 远程开发与审批卡；手机浏览器可完整使用首页、对话、待办、笔记、远程开发。
- 🧠 **记忆与偏好**：项目记忆、过程记忆、用户记忆都是笔记库里的 Markdown，可经本机 MCP 读写；`Agent偏好.md` 注入每一次后台 AI 调用。
- 🔌 **MCP 双向能力**：作为服务端开放笔记库与记忆，也作为客户端接入外部 MCP 服务。
- 🔒 **数据主权**：原始消息存在本机 SQLite，笔记库 Markdown 随时可拿走；模型可接 OpenAI 兼容接口或本地 Ollama，完全离线可用。

## 快速开始

1. **安装**：从 [Releases](https://github.com/zeasin/MengTide-AI-workbench/releases) 下载安装包（Windows），或 `npm run build` 自行打包 / `npm run dev` 跑开发版。
2. **指定笔记库**：「设置 → 📚 笔记库」，选一个 Markdown 文件夹，目录结构会自动初始化。
3. **配置模型**：「设置 → 💬 对话模型配置」，添加 OpenAI 兼容 Provider 或 Ollama 模型。
4. **开启雷达**（可选）：「设置 → 🛰 智能体雷达」，打开开关并勾选要采集的工具。
5. **开始用**：在首页输入「`<项目名>` 最近一个月改了什么」「记待办：给客户回电话」，点「快速记录」记笔记 / 工作项，或按 `Ctrl+K` 打开入口面板去「工作区」登记项目、发起 AI 对话与派发开发任务。
6. **接入智能体**（可选）：在「MCP 数据源」页查看 token，把下面的配置加到 Claude Code / Codex 等工具里。

## 本机知识库 MCP

工作台自带 MCP 服务 `qihang-kb`（`http://127.0.0.1:8792/mcp`，只监听本机），提供 6 个知识库工具与 11 个记忆工具，Token 鉴权（「MCP 数据源」页可查看或重置，不要把端口映射到公网）：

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

完整工具清单与各客户端配置见 [docs/知识库MCP.md](docs/知识库MCP.md)。

## 数据与隐私

| 数据 | 位置 | 说明 |
|---|---|---|
| 笔记库 | 你指定的目录 | 数据正本，AI 生成内容都在 `qihang-work/`：`会话/`（外部工具 + 工作台自有对话摘要） `项目/` `工作项/` `简报/` `周报/`、待办与记忆、Agent 偏好 |
| 本机数据 | `~/.qihang-ai-desktop/` | 应用数据库、雷达索引、日志、备份、审批记录、`config.json`、已配对设备 |

- 会离开本机的只有你主动配置的通道：模型服务商、飞书、外部 MCP；完全离线可将模型配成 Ollama。
- 应用内备份只包含 SQLite，笔记库请自行用 git 或同步盘备份。

## 飞书、审批与手机

飞书 Bot、审批通道、手机访问与 frp 内网穿透都是可选能力，默认关闭、按需开启，见 [docs/飞书连接指南.md](docs/飞书连接指南.md)。

## 开发

- 环境：Node.js 22.19+、Electron 39（版本已固定）
- 常用命令：`npm run dev`（开发）、`npm run build`（打包到 `release/`）、`npm run build:web`、`npm run compile:electron`；测试脚本为 `test:router`、`test:workspace`、`test:notelayout`、`test:workitems`、`test:notetodo`、`test:chatdigest`

## 参与贡献

欢迎提交 Issue 和 PR，开发约定见 [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)。

## License

[MIT](LICENSE)

## 公众号

扫码关注 **MengTide 梦涛** 公众号，获取版本更新与个人 AI 工作台的使用实践：

<img src="docs/wxmp.png" alt="MengTide 梦涛 公众号二维码" width="240" />
