# 贡献指南

欢迎为 启航AI工作台 贡献代码！本指南帮你快速上手。

## 开发环境

- Node.js **22.19 或更高**（pi agent SDK 的硬性要求；Electron 39 内置的 Node 也满足）
- Git
- 可选：Ollama（本地对话模型）

## 常用命令

```bash
npm install             # 安装依赖
npm run dev             # 编译主进程 + 前端 + 启动应用（开发模式）
npm run dev:web         # 仅启动 Vite 前端开发服务器（纯浏览器预览）
npm run compile:electron  # 编译 Electron 主进程（TS → dist-electron）
npm run test:router     # 飞书消息路由单元测试（要先 compile:electron）
npm run build           # 完整打包（前端 + 主进程 + electron-builder）
npm run build:web       # 仅构建前端产物
```

`npm run test:router` 跑的是 `scripts/test-feishu-router.cjs`，它直接读 `dist-electron/` 里的编译产物，所以改完代码要先用当前代码编译一遍；全部断言通过时退出码为 0。

## 代码约定

- **主进程**（`electron/`）：TypeScript，CommonJS 模块（`tsconfig.electron.json`）。注意不要引入 ESM-only 的依赖（或参考 `pi-agent.ts`/`tools.ts` 用动态 `import()` 的方式）。
- **渲染进程**（`src/`）：Vue 3 + Vite。
- 不添加与功能无关的注释；必要的注释用中文。
- 提交前运行 `npm run compile:electron` 和 `npm run build:web` 确认无编译错误。

## 提交 PR 前的检查清单

- [ ] 改动通过 `npm run compile:electron` 与 `npm run build:web`
- [ ] 改到 `electron/services/feishu-router.ts` 或飞书消息处理时，`npm run test:router` 全部通过
- [ ] 改到检索逻辑（`electron/kb/`、`electron/radar/radar-ask.ts`）时，`node eval/run-eval.cjs` 在改动前后各跑一次，确认没有退化。它可以指定编译目录，不必占用正在运行的开发版，用法见脚本头注释
- [ ] 未引入新的敏感信息（API Key、个人路径等）
- [ ] 影响用户可见行为的改动写进了 `docs/更新日志.md` 最上方的「未发布」区
- [ ] 新功能在 README 中有对应说明（如有需要）

## 新增依赖的注意点

- Electron 主进程是 CommonJS。添加依赖前先确认该包是否为 ESM-only；若是，参考现有 `pi-agent.ts` 中 `new Function('spec','return import(spec)')` 的写法。
- 本机 MCP server（`electron/kb/`）使用官方 `@modelcontextprotocol/sdk`：动态 import 的子路径**必须带 `.js`**（如 `@modelcontextprotocol/sdk/server/mcp.js`），SDK 的 `exports "./*"` 不做扩展名推断，漏写会报 `Cannot find module`。工具参数用 `zod`（已显式声明依赖）。
- 原生模块（如 better-sqlite3）需要 electron-rebuild，安装后请验证 `npm run dev` 能正常启动。

## 分支与提交

- 直接向 `master` 提 PR 即可。
- 提交信息建议用一句简明中文概括，如 `feat: 支持飞书任务指令`、`fix: 修复定时任务重复触发`。

## 协议

本项目以 MIT 协议开源，见 [LICENSE](../LICENSE)。
