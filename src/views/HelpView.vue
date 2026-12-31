<template>
  <div class="help-view">
    <div class="content-header">
      <h1 class="content-title">帮助中心</h1>
    </div>

    <div class="content-body">
      <div style="margin-bottom:24px;">
        <h2 style="font-size:22px;font-weight:600;margin-bottom:4px;">帮助中心</h2>
        <p class="text-muted">MengTide 梦涛 — 功能指南与常见问题</p>
        <span class="version-badge" v-if="appVersion">v{{ appVersion }}</span>
      </div>

      <div class="card card-index">
        <h2 style="font-size:17px;">📑 快速索引</h2>
        <p class="text-muted mb-2">点击跳转到对应章节：</p>
        <div class="index-grid">
          <button v-for="s in sections" :key="s.id" class="index-item" @click="scrollToSection(s.id)">
            <span class="index-icon">{{ s.icon }}</span>
            <span>{{ s.label }}</span>
          </button>
        </div>
      </div>

      <div class="card" id="sec-core">
        <h2 style="font-size:17px;">✨ 定位：以笔记库为中心</h2>
        <p class="text-muted mb-2">大多数 AI 工作台以「对话」为中心，这个项目以<b>笔记库</b>为中心：你和 AI 编码智能体每天的工作过程被自动采集、提炼成 Markdown，沉淀进你的笔记库。打开应用就是<b>「首页」</b>——先看昨天干了什么、今天要重点关注什么；需要查的时候，在统一输入框里用一句话（项目 + 时间 + 关键词）把它们查出来，并给出带来源的 AI 总结。</p>
        <div style="text-align:center;padding:12px 0;font-size:13px;font-weight:600;color:var(--primary);line-height:1.8;">
          采集（只读）→ 提炼（AI）→ 笔记库 qihang-work/（Markdown 正本）→ 首页（统一入口）· 对话 · 审批 · 本机 MCP
        </div>
        <ul>
          <li><strong>笔记库是数据正本</strong>：AI 会话的摘要与轮次定稿、项目档案、记忆、昨日简报、周报，都是 <code>qihang-work/</code> 下的 Markdown 文件；用 Obsidian 能直接打开，用 git 或同步盘就能带走。</li>
          <li><strong>采集只读、不出机器</strong>：雷达只读各 AI 工具落在磁盘上的会话文件，写进自己的 <code>radar.db</code>；只有提炼摘要、回答问题时，才把必要片段发给你配置的模型。</li>
          <li><strong>一次沉淀，处处可用</strong>：同一份沉淀同时服务首页、对话、工作区、笔记与档案、雷达、速查，以及通过本机 MCP 接入的外部智能体。</li>
          <li><strong>AI 调用收口在一处</strong>：所有后台 AI 任务走同一个入口，统一带上「Agent 偏好」，各场景可以单独选模型。</li>
        </ul>
        <div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:8px;">
          <div style="flex:1;min-width:140px;padding:10px;background:var(--success-soft);border-radius:8px;border:1px solid var(--success-soft);font-size:12px;line-height:1.5;">
            <strong style="color:var(--success);">🔒 数据安全</strong><br>
            <span class="text-muted">笔记库与会话数据全部留在本机，不上传云端</span>
          </div>
          <div style="flex:1;min-width:140px;padding:10px;background:var(--surface-2);border-radius:8px;border:1px solid #b3d4f7;font-size:12px;line-height:1.5;">
            <strong style="color:#2563eb;">🧠 模型自由</strong><br>
            <span class="text-muted">DeepSeek、OpenAI 兼容、Ollama 本地模型，配置多个随时切换</span>
          </div>
          <div style="flex:1;min-width:140px;padding:10px;background:#fefce8;border-radius:8px;border:1px solid #fde68a;font-size:12px;line-height:1.5;">
            <strong style="color:var(--warning);">📱 随身可用</strong><br>
            <span class="text-muted">frp 内网穿透 + 手机浏览器，出差在外照样用家里电脑的工作台</span>
          </div>
        </div>
      </div>

      <div class="card card-prereq" id="sec-prereq">
        <h2 style="font-size:17px;">📋 使用前必读：三项基础配置</h2>
        <p class="text-muted mb-2">应用启动后，按下面的顺序完成配置即可使用。笔记库是数据主体，对话模型驱动所有 AI 功能；雷达默认关闭，需要你显式开启。</p>

        <div class="prereq-item">
          <div class="prereq-number">1</div>
          <div class="prereq-content">
            <strong>指定笔记库（唯一的数据主体）</strong>
            <p class="text-muted">进入「设置 → 📚 笔记库」，选一个 Markdown 文件夹。首次启动会自动初始化 <code>qihang-work/</code> 目录（写入 README.md 和 AGENTS.md 规则文件，并把旧版位置的文件迁入）。所有 AI 生成的内容都落在这个目录下。</p>
          </div>
        </div>

        <div class="prereq-item">
          <div class="prereq-number">2</div>
          <div class="prereq-content">
            <strong>配置对话模型</strong>
            <p class="text-muted">进入「设置 → 💬 对话模型配置」，添加 Provider（OpenAI 兼容接口或 Ollama）和模型，点「测试」验证连接。会话摘要、昨日简报等后台任务，以及飞书对话和定时任务，都可以分别指定模型，不指定则跟随默认模型。</p>
          </div>
        </div>

        <div class="prereq-item">
          <div class="prereq-number">3</div>
          <div class="prereq-content">
            <strong>开启智能体雷达（可选，默认关闭）</strong>
            <p class="text-muted">进入「设置 → 🛰 智能体雷达」打开开关并勾选要采集的工具（Claude Code、ZCode、Codex、OpenCode、Qoder、Trae、DSH、pi、MiniMax Code、AutoClaw、StepCode 共 11 种）。也可以为每个工具手动指定会话源路径。</p>
          </div>
        </div>
      </div>

      <div class="card" id="sec-quickstart">
        <h2>🚀 快速开始</h2>
        <ol style="margin:8px 0;padding-left:20px;font-size:13px;line-height:1.8;">
          <li>指定笔记库（「设置 → 📚 笔记库」），目录结构会自动初始化</li>
          <li>配置模型（「设置 → 💬 对话模型配置」），添加 Provider 和模型</li>
          <li>开启雷达（「设置 → 🛰 智能体雷达」），勾选要采集的工具</li>
          <li>打开应用进入「首页」，在统一输入框输入一句话，例如「昨天做了什么」「<code>项目名</code> 最近一个月改了什么」，也可以输入「记待办：给孟总回电话」「找：报销流程」「coding：修复分页越界」直接落到对应动作</li>
          <li>在「首页」看统一输入框下方图标 + 角标数字的快速入口（待办 / 审批 / 笔记 / 会话 / 昨日）：分别进入对应页面或弹层，点「昨日」以弹层查看昨日简报；首页布局与速查页一致，输入区居中</li>
          <li>在「工作区」页开始对话，在「自动任务」页设置到点让 AI 替你写笔记的任务；在「审批」页处理智能体权限审批（待办直接读写笔记库 md 复选框，在独立「待办清单」页；提醒在待办编辑弹窗里设置）；工作区 / 笔记 / 档案 / 雷达 / 速查等页面随时按 <code>Ctrl+K</code> 从全局入口打开</li>
          <li>（可选）把本机知识库 MCP 配置加到 Claude Code、Codex 等外部智能体里，它们就能查你的笔记库和会话记忆</li>
        </ol>
      </div>

      <div class="card" id="sec-nav">
        <h2>🧭 页面导航</h2>
        <p class="text-muted mb-2">桌面端不设左侧菜单，打开应用默认进入「首页」，一页满足日常所需：页头提供<b>全部入口</b>（全局命令面板，快捷键 <code>Ctrl+K</code>）、刷新、主题切换与设置；首页内容列居中（最大 900px），未提交查询时统一输入区与速查页一样在页面中垂直居中；输入框下方是图标 + 角标数字的快速入口（待办 / 审批 / 笔记 / 会话 / 昨日），再往下是「需要时再打开」上下文入口，提供对话中心、工单与审批、待办清单、笔记、档案（AI 会话 + 项目记录）、雷达、工作区与完整速查等。离开「首页」后，其他页面顶部保留一条极简返回条（<b>首页</b> / <b>全部入口</b>（靠右）/ 主题 / 设置），随时回到首页或唤起全局入口；「帮助」入口在窗口标题栏右侧。需要进入某个页面或找笔记 / 会话 / 项目时按 <code>Ctrl+K</code> 搜索直达；不设独立的远程开发 / 审批 / 派发任务菜单：工作区页保留「直接开发」入口与左侧「开发对话」列表，审批并入「工单与审批」页。旧地址一律自动跳转到新位置：</p>
        <table class="help-table">
          <thead><tr><th>入口</th><th>路由</th><th>说明</th></tr></thead>
          <tbody>
          <tr><td>🔍 入口（Ctrl+K）</td><td>全局命令面板</td><td>空查询列出常用页面与动作；输入关键词实时检索笔记、AI 会话、轮次定稿与工作区，回车直达；也可直接「用 AI 速查」当前问题</td></tr>
          <tr><td>📅 首页</td><td><code>/overview</code></td><td>首页：统一输入（速查 / 新对话 / coding / 找资料 / 记待办；另有「快速记录」按钮打开快速记录弹窗——笔记 / 待办 / 工作项统一入口；支持「记待办：…」「找：…」「coding：…」轻量命令，「记笔记：…」「事项：…」会转到快速记录弹窗并预填内容；页面内容居中，未提交结果时输入区垂直居中，与速查页一致）→ 图标 + 角标数字快速入口（待办 → <code>/todos</code>、审批 → 审批页审批区、工作项 → <code>/work</code>、笔记 → 笔记、会话 → 档案、昨日 → 昨日简报弹层）→「在推进的工作项」（待验收优先列出，点开直达工作项）→「需要时再打开」按需入口</td></tr>
          <tr><td>🧩 工作项（按需）</td><td><code>/work</code></td><td>工作项是笔记库里一件事的<b>索引</b>，正本是 <code>qihang-work/工作项/</code> 的 Markdown（frontmatter 里 <code>source_note</code> 记录来源笔记相对笔记库的路径，跨设备可用），<b>不复制笔记正文</b>——详情页的「来源笔记」只读展示、实时读取原笔记，要改内容点「编辑原笔记」到笔记页改（工作项本身没有正文编辑器；旧版留在索引里的正文只读展示，可点「转为笔记…」选择保存目录转成笔记：旧正文原样写入，引用的图片一并搬到该目录 <code>_附件/</code> 并改写引用，之后在笔记里编辑），智能体执行时的上下文也直接读原笔记：不再单独「新建工作项」，而是「新建笔记并设为工作项」——笔记按所选目录保存（默认笔记库根目录，可选普通目录），同时在 <code>qihang-work/工作项/</code> 建一份索引，原笔记原样不动；笔记页选中任意笔记也可「设为工作项 / 打开工作项 / 取消工作项」（取消只删索引，不动原笔记），待办「记为工作项」、AI 会话摘要「归入工作项」同样是存成笔记/指向摘要正本再建索引（按会话去重、按目录匹配工作区，重复归入直接打开原工作项）；笔记库里 <code>qihang-work/</code> 一律只读，不能编辑、重命名、删除；详情页展示目标 / 下一步 / 计划 / 关联 / 开发首页快速入口「工作项」和「在推进的工作项」区块集中列出待验收 / 计划中 / 推进中的事</td></tr>
          <tr><td>✅ 待办清单（按需）</td><td><code>/todos</code></td><td>独立待办页：笔记库里的未勾 <code>- [ ]</code> 待办与循环待办（默认 <code>qihang-work/待办.md</code>，勾选回写、编辑 / 设置行内提醒、删除、稍后、忽略、恢复、同步完成项、重新扫描）；每条待办可「记为工作项」：先存成笔记库根目录的笔记再建工作项索引（待办保留，已有同名工作项则直接打开）；首页不再等待笔记库扫描</td></tr>
          <tr><td>⏱ 自动任务</td><td><code>/tasks</code></td><td>到点让 AI 按你写的指令办一件事（每天 / 每周 / 每月 / Cron）：结果写成 Markdown 笔记存进笔记库（默认 <code>qihang-work/输出/</code> 每次新建一篇，或填具体文件名每次覆盖），可同时推飞书、追加到绑定的对话；列表显示下次运行时间、上次结果与结果笔记（可点开）、运行记录；支持立即执行、暂停 / 开启、编辑、移除。只在应用开着时执行，错过不补跑。和内置自动化的分工：昨日简报、周报是固定口径，待办 @提醒是到点叫你，自动任务是你自己定口径让 AI 直接做完</td></tr>
          <tr><td>🧾 审批</td><td><code>/items</code></td><td>审批（智能体权限请求的待审批与历史；审批通道默认关闭时给出开启引导）；待办在独立「待办清单」页 <code>/todos</code></td></tr>
          <tr><td>📁 工作区（按需）</td><td><code>/project</code></td><td>笔记库（内置工作区，置顶，不需要登记）：工作项（未关联代码工作区的）/ 待办 / AI 对话，底部可直接用 MengTide 开新对话；已登记工作区 = 代码目录（可选，留空为事项型工作区）：左侧是工作区记忆树（项目记忆 / 蒸馏档案 / 开发对话），右侧是工作区详情或内嵌的开发对话窗口；右上角「直接开发」把任务直接派给 Claude Code / DSH（可选权限模式）；详情页两个快速筛选页签：工作区问答 / 其他智能体采集。所有对话都在所属工作区里打开（<code>/project?id=&lt;工作区&gt;|notes&amp;chat=&lt;会话&gt;</code>）</td></tr>
          <tr><td>📖 笔记（按需）</td><td><code>/notes</code></td><td>独立顶层页：目录树浏览笔记库（隐藏 <code>.</code> 开头文件/目录）+ Markdown 渲染预览与编辑 + 搜索；新建笔记直接进入编辑草稿（左写右看、支持 Ctrl+V 粘贴 / 拖入截图，保存时再弹窗确认文件名并自动读取正文标题作为默认）；支持新建文件夹、重命名、删除（进回收站）、「移动到…」把文件移到其它文件夹（笔记里引用的图片一并搬到新目录 <code>_附件/</code> 并改写引用，关联的工作项索引同步更新）；「快速记笔记 / 快速记录」按钮 / <code>Ctrl+Shift+N</code> / 首页「快速记录」按钮 / <code>Ctrl+K</code> / 手机端入口可把内容按时间追加到 <code>收件箱/YYYY-MM-DD.md</code>；桌面端弹窗只有一个 Markdown 输入框（支持粘贴截图与实时预览，首行自动当标题），底部「自动记录为」按内容给默认：只有一行（或每行都是列表 / 复选框）记待办，多行记笔记，「工作项：」开头记工作项，也可点底部一键改成 笔记 / 待办 / 工作项；记笔记时可点「另存为…」选择笔记库里的保存目录（默认笔记库根目录；<code>qihang-work/</code> 只读不可选），记工作项时先按所选目录保存笔记、再建工作项索引，并可选择关联项目（工作区）</td></tr>
          <tr><td>🗄️ 档案（按需）</td><td><code>/knowledge</code></td><td>AI 自动沉淀的两类资料：<b>AI 会话</b>（<code>/knowledge/sessions</code>，摘要为主、原始对话为辅：工具筛选、全文搜索、分页、重摘要、标为无价值）与<b>项目记录</b>（<code>/knowledge/memory</code>，项目记忆与蒸馏档案、手动补充、AI 蒸馏）；原「记忆」改名「项目记录」</td></tr>
          <tr><td>📡 雷达（按需）</td><td><code>/radar</code></td><td>独立监控页：工具状态卡片（已停用 / 未安装 / 运行中 / 刚完成 / 空闲）、近 14 天活跃、断点续接、最近活跃会话、用量统计、审批通知栈，以及速查 / 补摘要 / 立即扫描入口</td></tr>
          <tr><td>🔎 速查（按需）</td><td><code>/query</code></td><td>完整检索页：识别项目 / 时间 / 关键词，筛选范围、切换模型、查看全部本地结果与 AI 来源总结；可切「仅本地」模式（只做本地 SQLite 检索、不调 AI）。原独立「检索」页已并入此处与全局 <code>Ctrl+K</code>，旧 <code>/knowledge/search</code> 重定向到 <code>/query</code></td></tr>
          <tr><td>🔌 MCP 数据源</td><td><code>/sources</code></td><td>服务端：管理本机知识库服务；客户端：接入外部 MCP 服务</td></tr>
          <tr><td>🖥️ 运行日志</td><td><code>/log</code></td><td>日志查看，支持级别过滤、文件切换、自动刷新</td></tr>
          <tr><td>❓ 帮助</td><td><code>/help</code></td><td>使用指南（当前页面）</td></tr>
          <tr><td>⚙️ 设置</td><td><code>/config</code></td><td>笔记库、对话模型、移动端、审批与雷达通知、智能体雷达、数据备份</td></tr>
          </tbody>
        </table>
        <p class="text-muted" style="font-size:12px;margin-top:8px;">工作区页（<code>/project</code>）是「左侧工作区记忆树 + 右侧对话详情 / 窗口」：左树按工作区展开，可直接打开该工作区的<strong>项目记忆</strong>、<strong>蒸馏档案</strong>与<strong>开发对话</strong>（本工作区下的 Claude Code / DSH 受管会话，运行中带状态点），点开发对话即在右侧打开内嵌的开发对话窗口（<code>/project?run=&lt;会话 id&gt;</code>，顶栏有状态 / 标题 / Agent / 耗时 / 工作目录、多会话标签、转录 / 工具调用 / 思考过程、挂起审批、继续追问与停止任务，离开不中止智能体；不再有独立的运行页或运行弹窗）。右上角<strong>「直接开发」</strong>不经过工作区问答，直接把任务派给 Claude Code / DSH 在工作区代码目录里执行，权限模式与手机端一致（acceptEdits 自动接受编辑其它走审批 / default 全部审批 / plan 只出计划 / bypassPermissions 免审批：跳过全部权限询问，高风险，仅用于信任的项目，选择会记住），启动后自动落到该工作区右侧的开发对话窗口。开发对话窗口右上角「新建开发对话」、左侧对话树「＋ 新建开发对话」或时间线右上角「直接开发」都可以新建任务（支持写正文时 Ctrl+V 粘贴截图、选权限模式，启动后自动进入新会话）。开发对话里可<strong>粘贴截图</strong>（输入框内 Ctrl+V 粘贴剪贴板图片，或拖拽图片、点「添加图片」选文件，最多 8 张，可逐张移除；图片会随追问直接发给 Claude Code 识别）与<strong>复制图片</strong>（点对话里的图片或「复制图片」按钮写入系统剪贴板）。工作区详情保留两个快速筛选页签：<strong>工作区问答</strong>（应用内 / 飞书工作区问答）、<strong>其他智能体采集</strong>（雷达采集的只读会话），底部「工作区问答」输入框可直接发起工作区问答。工作区问答是<strong>只读查询 / 线索梳理</strong>（不改代码）：提问时系统自动带上项目记忆、蒸馏档案、未完结工单，并检索本工作区相关的历史对话（应用内 / 飞书对话与其他 AI 工具采集的会话），按时间线整理成完整线索；回答下方的「参考了这些历史记录」可点击，在当前面板里打开对应会话（应用内 / 飞书可接着聊，其他智能体采集的只读）。回答可点「沉淀到项目记忆」写入笔记库，下次对话自动带上；也可点「派发给其他智能体」——系统整理问题上下文摘要（可编辑），选择 Claude Code 或 DSH（ACP）启动执行，在工作区代码目录里动手改代码，工具权限请求走审批通道（工作区页开发对话 / 飞书审批卡 / 工单与审批 → 审批处理）。派发出去的受管会话在左侧「开发对话」列表跟进，其他工具里的派发记录并入「其他智能体采集」只读会话。工作区登记（名称 / 别名 / 跨设备目录 / 说明）随笔记库同步，正本在 <code>qihang-work/工作区/&lt;工作区名&gt;.md</code>：在一台电脑登记后另一台自动出现（本机没有对应目录的目录标「本机无目录」，仍可看时间线 / 问答），改名、别名、目录、说明改动同步生效，解除登记也会同步删除；工作项（工作区的项目）按工作区名称在每台电脑上各自对应到本机工作区。</p>
      </div>

      <div class="card" id="sec-query">
        <h2>🔍 速查（完整检索页）</h2>
        <p class="text-muted mb-2">日常回顾和提问可以直接在「首页」的统一输入框完成（内联展示 AI 回答、来源与命中结果，可一键「在对话中继续」）；「速查」页（<code>/query</code>，从首页「完整速查」或 <code>Ctrl+K</code> 进入）提供完整能力：<strong>快速查知识库并得到总结</strong>，不新建任务，查完即走。输入一句话回车，主进程先把问题拆成「项目 / 时间范围 / 关键词 / 模式」，再两路并发、共用同一份候选：本地检索（纯 SQLite，通常一两百毫秒出结果，全部限定在识别出的范围内）；AI 汇总按同一候选、同一排序取材（轮次定稿、会话摘要、项目档案、项目记忆），和下方本地结果同源同序。</p>
        <table class="help-table">
          <thead><tr><th>模式</th><th>什么时候</th><th>你看到的</th></tr></thead>
          <tbody>
          <tr><td>盘点模式</td><td>问题没有实质关键词（如「qihang-erp-pro 最近一个月改了什么」）</td><td>该范围内按创建日分组的会话、每篇摘要的「做了什么」、项目档案与记忆；AI 按时间线回顾工作</td></tr>
          <tr><td>检索模式</td><td>范围 + 关键词（如「qihang-erp-pro 上周支付相关的会话」）</td><td>范围内提到关键词的会话、轮次定稿、笔记，命中处高亮</td></tr>
          <tr><td>只按时间</td><td>如「昨天做了什么」</td><td>昨天创建的全部会话，不限项目</td></tr>
          </tbody>
        </table>
        <ul>
          <li><strong>范围条</strong>：搜索框下方显示识别出的项目和时间，各是一个下拉，可改可删，改完立即重查；识别错了在那里纠正即可。</li>
          <li><strong>时间口径</strong>：按会话创建时间计算。更早创建、但在这段时间里有新定稿的会话，单独折叠在列表底部。</li>
          <li><strong>时间写法</strong>：最近 N 天 / 最近一个月 / 近三个月 / 上周 / 本月 / 昨天 / 12月15日 / 12月1日到12月10日 等。</li>
          <li><strong>项目名</strong>：来自雷达采集到的目录名，以及项目记忆、过程记忆的文件名；认不出来的会当关键词处理。</li>
          <li><strong>答案里的来源</strong>：AI 总结里的 <code>S1</code>、<code>S2</code> 是可点的引用标记，点击打开来源会话；来源列表每页 30 条，可展开。改了范围或清空后，晚到的旧结果不会闪回来。</li>
        </ul>
      </div>

      <div class="card" id="sec-today">
        <h2>📅 首页</h2>
        <p class="text-muted mb-2">首页作为每日工作台，精简到只回答「昨天干了什么、今天从哪开始」。自上而下：</p>
        <table class="help-table">
          <thead><tr><th>板块</th><th>说明</th></tr></thead>
          <tbody>
          <tr><td>🔍 统一输入</td><td>一个输入框解决「速查 / 新对话 / coding / 找资料 / 记待办」，笔记 / 工作项点「快速记录」走快速记录弹窗：输入问题（如「昨天做了什么」）后并发本地检索与 AI 汇总，内联展示带来源的答案、可点的参考会话与命中笔记 / 会话 / 轮次（<code>S1</code> 引用可点）；输入框内可自绘下拉切换 AI 汇总模型（记住上次选择，默认跟随 pi 默认模型）；可「在对话中继续」带进对话页，或「完整速查」打开 <code>/query?q=</code> 做范围 / 模型筛选。轻量命令：<code>新对话：xxx</code> 或切到「新对话」模式（不跳页，在输入框内选择上下文：笔记库或已登记的工作区，以及模型，输入内容回车创建会话并进入对话页发送首条消息），<code>记笔记：xxx</code> 转为打开快速记录弹窗（预填内容、默认记为笔记），<code>事项：xxx</code> 同理默认记为工作项，<code>记待办：xxx</code> 直接创建待办（提醒可在待办编辑弹窗里设置），<code>工单：xxx</code> 快速建工单（类型默认需求；切到「建工单」模式可选项目），<code>找：xxx</code> 只做本地检索（笔记文件 / 资料文件 / AI 会话 / 轮次定稿 / 工单，不调用 AI，结果带摘要），<code>coding：任务</code> 进入 coding 模式。快捷入口全部是输入框内动作：记笔记 / 记待办 / 建工单 / 新对话 / <b>coding</b>（原「直接开发」，借鉴飞书 <code>/开发</code>：点击后输入框内出现工作区下拉 + 权限模式 + 任务正文，工作区下拉只列本机有代码目录的工作区，默认最近使用的并记住上次选择；写正文按 Enter 即用 Claude Code 开工，并直接进入该工作区页右侧的开发对话窗口（<code>/project?run=&lt;会话 id&gt;</code>））/ 找资料；不放跳转页面的快捷入口（页面入口在页头「全部入口」与下方「需要时再打开」）。输入框下方紧跟「需要时再打开」按需入口（对话中心、工单与审批、待办清单、笔记库、雷达、AI 会话档案、项目记忆、工作区、完整速查），其上方是图标 + 角标数字快速入口</td></tr>
          <tr><td>🔢 快速入口（图标 + 角标）</td><td>位于统一输入框正下方，六个简洁入口直接显示数量：<b>待办</b>（打开独立待办页 <code>/todos</code>）、<b>审批</b>（进入审批页）、<b>笔记</b>（打开笔记库，数量为笔记库文件数，悬停可看今日更新数）、<b>会话</b>（打开 AI 会话档案，数量为雷达采集的会话总数）、<b>昨日</b>（打开昨天干了什么弹层，角标为昨日动态总数：AI 会话 + 笔记更新 + 工单动态 + 外部消息，轻量统计不调用 AI、不生成简报）。提醒不再是独立入口，并入待办 / 工单属性。</td></tr>
          <tr><td>📜 昨天干了什么（弹层）</td><td>点击「昨日」打开弹层，首次打开才按需加载 / 生成 AI 昨日简报（汇总昨日 AI 动态、笔记动态和今日待办；按日期缓存当天只生成一次，可重新生成、查看历史简报、失败时切换模型重试）；昨日 AI 动态素材含本机会话与笔记库同步来的他机会话摘要 / 工作台对话沉淀（跨设备也能看到昨天的 AI 动态）；本机还没生成过时直接复用笔记库同步来的其他设备同日简报（标注来源设备，点刷新才在本机重新生成并落盘）；简报在后台异步生成，生成期间页面照常可操作，完成后自动回填。原来的「最近更新 / AI 会话动态 / 昨天还有这些」已移除</td></tr>
          <tr><td>✅ 待办清单（独立页）</td><td><code>/todos</code>：笔记库里的未勾 <code>- [ ]</code> 待办与循环待办（默认 <code>qihang-work/待办.md</code>，按项目 + 文件分组，勾选回写笔记、编辑 / 设置行内提醒、删除、稍后、忽略、折叠区恢复、同步完成项、重新扫描）。首页不再扫描笔记库、不再等待扫描结果，待办统计先读轻量缓存并后台刷新</td></tr>
          </tbody>
        </table>
      </div>

      <div class="card" id="sec-chat">
        <h2>💬 工作区与对话</h2>
        <p class="text-muted mb-2">原「对话」页已收编进「工作区」（<code>/project</code>）：笔记库作为内置工作区放在左侧列表最上方，里面直接看工作项、待办和笔记库对话；代码工作区保留原有的工作项 / AI 对话 / 其他智能体采集分区。所有对话都在所属工作区里打开（从首页「新对话」、飞书 / 手机消息、全局通知点进来也一样）。自动任务独立到「自动任务」页（<code>/tasks</code>）。</p>
        <table class="help-table">
          <thead><tr><th>能力</th><th>说明</th></tr></thead>
          <tbody>
          <tr><td>💬 普通对话</td><td>普通问答，流式输出、图片粘贴/上传、模型切换（自定义下拉，不显示系统原生样式）、会话列表</td></tr>
          <tr><td>📝 回答存为笔记</td><td>输入框旁可切换「普通对话 / 回答存为笔记」，每轮可切；<b>默认是「普通对话」</b>，不记忆上次选择、切换会话也会回到普通对话；只有手动切到「回答存为笔记」后，这一轮 AI 的回答才会另存为笔记库里的 Markdown 笔记（默认 <code>qihang-work/输出/</code>，也可填相对笔记库的保存路径），对话本身照常保留</td></tr>
          <tr><td>⏱ 自动任务</td><td>工作区对话里点「⏱ 自动任务」会跳到「自动任务」页并预绑当前对话：每天 / 每周 / 每月 / Cron，结果存成笔记并追加到该对话；也可以不绑对话在「自动任务」页直接新建</td></tr>
          <tr><td>📥 统一会话列表</td><td>本机、飞书、手机发起的会话都在同一张列表里，<strong>按工作区 / 笔记库分组</strong>（笔记库为默认组，工作区问答归入对应工作区组），组内按最近活跃排序，可折叠；任务会话可以接着聊</td></tr>
          <tr><td>🚀 派发给其他智能体（不再有独立页面）</td><td>把查询结果派给智能体执行：在工作区问答的 AI 回答下方点「派发给其他智能体」整理上下文摘要后派给 Claude Code / DSH；受管会话点开在 工作区页右侧的开发对话看过程 / 审批 / 追问、粘贴截图，左侧「开发对话」列表可回看；在原生界面 / 终端运行的派发记录并入该工作区的「其他智能体采集」，点开看只读会话</td></tr>
          <tr><td>🛠️ 内置工具</td><td>AI 能读笔记库、联网搜索、设提醒、建任务、查会话记录</td></tr>
          <tr><td>🗂️ 对话上下文</td><td>默认笔记库；也可选「工作区」页已登记的工作区做<strong>只读查询</strong>（强制不改代码，只能读与查）；需要改代码到「工作区 → 直接开发」或在回答下方「派发给其他智能体」</td></tr>
          </tbody>
        </table>
        <p class="text-muted" style="margin-top:8px;">对话模型在「设置 → 💬 对话模型配置」中增减，在输入框上方切换。新建对话走独立页面（<code>/new</code>）。</p>
      </div>

      <div class="card" id="sec-kb">
        <h2>📖 笔记 · 🗄️ 档案 · 🛰 雷达</h2>
        <p class="text-muted mb-2">按内容来源与用途拆开：手写内容在独立的<strong>笔记</strong>页（<code>/notes</code>），AI 自动沉淀的资料在<strong>档案</strong>页（<code>/knowledge</code>：AI 会话 + 项目记录），本机 AI 工具监控在独立的<strong>雷达</strong>页（<code>/radar</code>）。跨模块查找用「速查」（<code>/query</code>）与全局 <code>Ctrl+K</code>，不再单独占一个「检索」页。</p>
        <table class="help-table">
          <thead><tr><th>页面</th><th>路由</th><th>说明</th></tr></thead>
          <tbody>
          <tr><td>📖 笔记</td><td><code>/notes</code></td><td>文件树（目录树 + 每项 <code>⋯</code> 操作菜单）、预览 / 编辑、搜索；新建笔记直接进入草稿编辑（Markdown 左写右看，支持 Ctrl+V 粘贴 / 拖拽截图），保存时再确认文件名（默认取正文标题）；支持新建文件夹、重命名、删除（进回收站）；快速记笔记 / 快速记录弹窗只有一个 Markdown 输入框，底部「记录为」可选笔记（默认存到笔记库根目录，可选普通目录）、待办或工作项（先存笔记再建索引；<code>qihang-work/</code> 在笔记库里只读）</td></tr>
          <tr><td>💬 AI 会话</td><td><code>/knowledge/sessions</code></td><td>档案页子页：摘要为主、原始对话为辅：按工具筛选、全文搜索、分页浏览；单条会话可看完整消息流、强制重新生成摘要，或标为无价值（不再提炼）</td></tr>
          <tr><td>🧠 项目记录</td><td><code>/knowledge/memory</code></td><td>档案页子页（原「记忆」）：项目记忆与过程记忆（MCP 记忆文件）列表、手动补充记忆、AI「蒸馏记忆」（从会话定稿提炼草稿，人工审阅后才写入）；项目档案作为次级分区保留</td></tr>
          <tr><td>📡 雷达</td><td><code>/radar</code></td><td>独立监控页：工具卡片、近 14 天活跃、断点续接、最近活跃会话、用量统计、审批通知栈（回合完成/失败、待审批实时推送，可就地允许/拒绝或追问）；头部保留速查 / 补摘要 / 立即扫描</td></tr>
          <tr><td>🔎 检索 / 速查</td><td><code>/query</code> · <code>Ctrl+K</code></td><td>原独立「检索」页已并入：全局 <code>Ctrl+K</code> 输入关键词实时检索笔记 / AI 会话 / 轮次定稿 / 工作区；速查页输入问题并带 AI 汇总，也可切「仅本地」只做本地 SQLite 检索；旧 <code>/knowledge/search</code> 带 q 重定向到速查「仅本地」模式</td></tr>
          </tbody>
        </table>
        <p class="text-muted" style="margin-top:8px;">雷达采集到的会话经过四层提炼：<b>会话摘要</b>（四段卡片，实时暂存稿，同步刷到 <code>qihang-work/会话/</code> 顶部）、<b>轮次定稿</b>（不可变的一轮结论，手动存档立即闭合、跨天自动闭合、补摘扫描兜底）、<b>项目档案</b>（<code>qihang-work/项目/</code>）、<b>昨日简报 / 周报</b>（<code>qihang-work/简报/</code>、<code>qihang-work/周报/</code>）。</p>
      </div>

      <div class="card" id="sec-layout">
        <h2>🗂️ 笔记库布局（qihang-work/）</h2>
        <p class="text-muted mb-2">在「设置 → 📚 笔记库」指定一个 Markdown 文件夹，它就是唯一的数据主体。所有 AI 生成的内容都在它的 <code>qihang-work/</code> 目录下，这也是跨设备同步的边界：</p>
        <pre class="help-pre">&lt;notesDir&gt;/
├── Agent偏好.md          你对 AI 的长期偏好，注入每一次 AI 调用
├── 循环待办.md            周期性事项：- [ ] 税务月报 @每月20日 提前3天
└── qihang-work/
    ├── README.md          目录说明与使用约定（首次自动生成，已有不覆盖）
    ├── AGENTS.md          给外部 AI 工具读的规则：库里有什么、怎么查
    ├── 待办.md            待办清单（唯一数据源）：- [ ] 标题 @2026-12-31 @提醒 2026-12-31 09:00 / @每天09:00
    ├── 会话/              会话摘要 + 轮次时间线
    ├── 项目/              项目档案（按项目蒸馏）   &lt;项目名&gt;.md
    ├── 项目记忆/          各 AI 工具经记忆 MCP 写入的长期记忆   &lt;项目名&gt;.md
    ├── 过程记忆/          随手记与会话交接摘要，按时间追加   &lt;项目名&gt;.md
    ├── 用户记忆.md        用户级全局记忆
    ├── 简报/              昨日简报   &lt;昨日日期&gt;-&lt;设备名&gt;.md
    ├── 周报/              本周开发动态   &lt;周一日期&gt;.md
    └── 输出/              对话或任务选择「回答存为笔记」时的结果</pre>
        <ul>
          <li><strong>唯一性锚点在内容里</strong>（frontmatter 里的 id 或确定性文件名），不在路径。挪动文件也能被找回。</li>
          <li><strong>待办</strong>：直接写在笔记库的 Markdown 复选框（<code>- [ ] …</code>）里，默认 <code>qihang-work/待办.md</code>（可在「设置 → 📚 笔记库」改相对路径），行内可带 <code>@YYYY-MM-DD [HH:MM]</code> 到期、<code>@提醒 YYYY-MM-DD HH:MM</code> 一次性提醒、<code>@每天HH:MM</code> / <code>@每周一HH:MM</code> / <code>@每月20日HH:MM</code> / <code>@每3个月自12月起6日HH:MM</code>（自定义间隔：每 N 个月几号，N 取 1/2/3/4/6/12）/ <code>@每年7月31日HH:MM</code> 周期提醒（默认推飞书）；应用不保存本地待办表或待办工单。</li>
          <li><strong>记忆只存文件</strong>：项目记忆、过程记忆、用户记忆都以 md 为权威；SQLite 里只留一条全局活动时间线。</li>
          <li>你自己写的笔记、工作日志放在库根目录，不进 <code>qihang-work/</code>。</li>
          <li><strong>Git 自动同步</strong>：笔记库本身就是 git 仓库时，「设置 → 📚 笔记库」里的「Git 自动同步」（默认开启）会在 AI 摘要等 <code>qihang-work/</code> 内容变化后自动提交并推送到已配置的远端，同时定时（及窗口重新获得焦点时）拉取所有远端上其他设备推的新内容——只管理 <code>qihang-work/</code>，不会提交你自己写的其他笔记；提交说明写具体内容（如「新增会话摘要『xxx』」，正文列出每个文件）；冲突时保留本地提交并标记冲突，下一轮自动重试。远端、轮询间隔、管理路径可用配置键 <code>notesGitSyncEnabled</code> / <code>notesGitSyncRemotes</code> / <code>notesGitSyncIntervalMin</code> / <code>notesGitSyncPathspec</code> 调整；另一台电脑也需要运行包含此功能的版本并保持应用打开才能自动拉取。</li>
        </ul>
      </div>

      <div class="card" id="sec-items">
        <h2>🧾 审批</h2>
        <p class="text-muted mb-2">「审批」页（路由 <code>/items</code>，从首页快速入口「审批」或 <code>Ctrl+K</code> 进入）只包含<b>智能体审批</b>：Claude Code / DSH / OpenCode 执行敏感操作时，请求会出现在这里，可「允许一次 / 本会话放行 / 拒绝」；审批通道默认关闭，可按页面引导到设置开启。待办与提醒在独立「待办清单」页（<code>/todos</code>）。原工单 / 需求体系已下线，由「工作项」（<code>/work</code>）承接持续跟进的事项。</p>
        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">提醒（待办行内）</p>
        <ul>
          <li>笔记待办（在独立「待办清单」页管理）：在待办编辑弹窗里开启提醒并选重复规则（一次性按到期日期 / 每天 / 每周 / 每月 / 自定义间隔（每 N 个月几号）/ 每年），保存为行内标记——<code>@提醒 2026-12-31 09:00</code>、<code>@每天09:00</code>、<code>@每周一09:00</code>、<code>@每月20日09:00</code>、<code>@每3个月自12月起6日09:00</code>、<code>@每年7月31日09:00</code>；也可以直接在笔记里手写这些标记。行内提醒默认推飞书（需先配置 Webhook），勾掉待办 / 删除该行 / 一次性提醒过点后自动不再调度</li>
          <li>触发时发系统通知；提醒只挂在待办上设置（待办编辑弹窗），不提供独立的「新建提醒」入口；旧版独立提醒启动时自动迁入待办文件</li>
        </ul>
      </div>

      <div class="card" id="sec-mcp">
        <h2>🔌 MCP（服务端与客户端）</h2>
        <p class="text-muted mb-2">「MCP 数据源」页按「服务端 / 客户端」两段组织：上半区是本机知识库对外提供的服务，下半区是外部 MCP 服务的接入与管理。</p>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">服务端：本机知识库 qihang-kb</p>
        <p class="text-muted" style="margin:0 0 8px;">把笔记库、已采集的 AI 会话（含摘要与轮次定稿）、应用内对话、记忆开放给外部智能体，共 17 个工具（6 个只读检索 + 11 个记忆工具），供 Claude Code / Codex / opencode / Trae / ZCode 等接入；工作台自带对话自动注入。详见下方 <a href="#" @click.prevent="scrollToSection('sec-kbmcp')">🔗 本机 MCP 服务（qihang-kb）与智能体接入</a>。</p>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">客户端：接入外部 MCP 服务</p>
        <ul>
          <li><strong>服务列表</strong> — 左侧列出已接入服务与状态点，右侧为选中服务详情；进入页面不会主动请求远端</li>
          <li><strong>按需读取</strong> — 打开服务时才读取工具清单（可搜索），选择业务域后才拉取对应记录</li>
          <li><strong>配置与测试</strong> — 填 URL + Token 即可接入，支持启停、编辑、删除与「测试连接」</li>
          <li><strong>💬 专属对话</strong> — 为单个 MCP 服务开启独立对话面板：只调用该服务的工具，不使用其他 MCP、本机知识库或本地文件；专属对话按服务单独落库</li>
          <li><strong>对话直查</strong> — 已启用的服务工具进入普通对话工具面，回答注明数据来源</li>
        </ul>
      </div>

      <div class="card" id="sec-kbmcp">
        <h2>🔗 本机 MCP 服务（qihang-kb）与智能体接入</h2>
        <p class="text-muted mb-2">
          工作台会把本机知识资产以标准 MCP 工具对外提供：<b>笔记库</b>、<b>已采集的外部 AI 会话（含摘要与轮次定稿）</b>、<b>应用内对话</b>、<b>记忆</b>。
          Claude Code、Codex、opencode、Trae、ZCode 等外部智能体接上后，就能直接检索「我之前写过/做过什么」；工作台自带对话会自动注入，无需配置。
        </p>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">一、服务状态与开关（MCP 数据源页顶部卡片）</p>
        <ul>
          <li><b>状态</b>：显示「运行中 · 端口」，默认 <code>127.0.0.1:8792</code>，随 App 自启（配置键 <code>kbMcpEnabled</code>，<code>"0"</code> 关闭）</li>
          <li><b>MCP 地址</b>：<code>http://127.0.0.1:8792/mcp</code>（配置键 <code>kbMcpPort</code>，改端口后要重启服务）</li>
          <li><b>Token</b>：首次启动自动生成，卡片上可「显示 / 复制」；「重置 Token」会让旧 Token 立即失效，已接入的客户端都要改</li>
          <li><b>重建索引</b>：强制全量重建笔记索引；平时无需手动，启动差量同步 + 文件变更监听已自动维护</li>
          <li><b>已索引 N 篇笔记</b>：统计笔记库下的 <code>.md</code> 文件</li>
        </ul>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">二、知识检索工具（6 个，全部只读）</p>
        <table class="help-table">
          <thead><tr><th>工具</th><th>用途</th><th>主要参数</th></tr></thead>
          <tbody>
            <tr><td><code>search</code></td><td>统一检索三类数据来源：笔记、外部 AI 会话、应用内对话；命中后可用 get_note / get_session 看详情</td><td><code>query</code>（必填）、<code>scope</code>=all/notes/sessions/chat、<code>agent</code>、<code>days</code>、<code>limit</code></td></tr>
            <tr><td><code>get_note</code></td><td>读一篇笔记的 Markdown 全文（超长截断并标注）</td><td><code>path</code>：绝对路径，或「笔记库名/相对路径」</td></tr>
            <tr><td><code>list_notes</code></td><td>列出笔记库及篇数；传 <code>project</code>（笔记库名）列出库内 <code>.md</code> 文件清单</td><td><code>project</code>、<code>limit</code></td></tr>
            <tr><td><code>get_session</code></td><td>读外部 AI 会话的元信息、AI 摘要、最近消息</td><td><code>session_id</code>、<code>messages</code>（0-200）</td></tr>
            <tr><td><code>recent_sessions</code></td><td>最近 N 天活跃的外部 AI 会话（原 recent_activity，记忆工具并入后改名让位）</td><td><code>days</code>（默认 7）、<code>limit</code></td></tr>
            <tr><td><code>search_rounds</code></td><td>在「轮次定稿」（已闭合工作轮次的 AI 摘要卡）中检索关键词；问「之前怎么做的 X / 某件事的结论 / 上次遗留了什么」优先用它，命中后可用 get_session 读全会话</td><td><code>query</code>（必填，至少 2 字符）、<code>limit</code>（默认 6，最大 20）</td></tr>
          </tbody>
        </table>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">二之一、记忆工具（11 个，迁移自 ProjectMemory，签名一致）</p>
        <table class="help-table">
          <thead><tr><th>工具</th><th>用途</th><th>存储</th></tr></thead>
          <tbody>
            <tr><td><code>memory_overview / memory_read / memory_search</code></td><td>项目记忆总览 / 读全文 / 关键词搜索（长期记忆 + 过程记忆）</td><td>笔记库 <code>qihang-work/项目记忆/</code>、<code>过程记忆/</code></td></tr>
            <tr><td><code>memory_write</code></td><td>写一条项目记忆（名称+内容，同名追加不覆盖）</td><td>笔记库 <code>qihang-work/项目记忆/&lt;项目名&gt;.md</code></td></tr>
            <tr><td><code>memory_note / memory_notes_recent</code></td><td>随手记工作上下文 / 读最近过程笔记（只追加）</td><td>笔记库 <code>qihang-work/过程记忆/&lt;项目名&gt;.md</code></td></tr>
            <tr><td><code>memory_handoff</code></td><td>会话交接：记录交接摘要</td><td>笔记库 <code>qihang-work/过程记忆/</code></td></tr>
            <tr><td><code>recent_activity / project_list</code></td><td>跨项目活动时间线 / 项目盘点</td><td>笔记库 <code>qihang-work/过程记忆/</code>（交接摘要分节）</td></tr>
            <tr><td><code>user_memory_write / user_memory_read</code></td><td>用户级全局记忆（我是谁、偏好、环境），同名整节替换</td><td>笔记库 <code>qihang-work/用户记忆.md</code></td></tr>
          </tbody>
        </table>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">三、鉴权方式</p>
        <ul>
          <li>服务只监听 <code>127.0.0.1</code>，公网访问不到；<b>不要做端口映射</b></li>
          <li>每个请求必须带请求头 <code>Authorization: Bearer &lt;kbMcpToken&gt;</code>，缺失或错误返回 <code>401</code></li>
          <li>Token 存在 <code>config.json</code> 的 <code>kbMcpToken</code>，服务端用 <code>sha256 + timingSafeEqual</code> 恒时比较</li>
          <li>客户端配置里的 Token 就是卡片上那串，直接复制粘贴，不要加引号空格</li>
        </ul>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">四、各智能体接入配置</p>
        <p class="text-muted" style="margin:0 0 4px;">地址统一为 <code>http://127.0.0.1:8792/mcp</code>（端口以卡片为准），Token 从卡片复制。完整说明见仓库 <code>docs/知识库MCP.md</code>。</p>

        <p style="font-weight:600;margin:10px 0 4px;font-size:13px;">1. Claude Code（项目根 <code>.mcp.json</code>）</p>
        <pre class="help-pre">{
  "mcpServers": {
    "qihang-kb": {
      "type": "http",
      "url": "http://127.0.0.1:8792/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}</pre>
        <p class="text-muted" style="margin:0 0 4px;">也可用 CLI：<code>claude mcp add --transport http qihang-kb http://127.0.0.1:8792/mcp</code>，再在 Claude Code 内补 Token。</p>

        <p style="font-weight:600;margin:10px 0 4px;font-size:13px;">2. Codex（<code>~/.codex/config.toml</code>）</p>
        <pre class="help-pre">[mcp_servers.qihang-kb]
url = "http://127.0.0.1:8792/mcp"
http_headers = { "Authorization" = "Bearer YOUR_TOKEN" }</pre>

        <p style="font-weight:600;margin:10px 0 4px;font-size:13px;">3. opencode（项目根 <code>opencode.json</code>）</p>
        <pre class="help-pre">{
  "mcp": {
    "qihang-kb": {
      "type": "remote",
      "url": "http://127.0.0.1:8792/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" },
      "enabled": true
    }
  }
}</pre>

        <p style="font-weight:600;margin:10px 0 4px;font-size:13px;">4. Trae（项目根 <code>.trae/mcp.json</code>）</p>
        <pre class="help-pre">{
  "mcpServers": {
    "qihang-kb": {
      "url": "http://127.0.0.1:8792/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}</pre>
        <p class="text-muted" style="margin:0 0 4px;">若当前 Trae 版本不支持 headers，需在其 MCP 配置界面里单独填 Token。</p>

        <p style="font-weight:600;margin:10px 0 4px;font-size:13px;">5. ZCode / 其他 Streamable HTTP 客户端</p>
        <pre class="help-pre">{
  "mcpServers": {
    "qihang-kb": {
      "type": "http",
      "url": "http://127.0.0.1:8792/mcp",
      "headers": { "Authorization": "Bearer YOUR_TOKEN" }
    }
  }
}</pre>

        <p style="font-weight:600;margin:10px 0 4px;font-size:13px;">6. 工作台自带对话</p>
        <ul>
          <li>服务运行时自动注入，工具以 <code>mcp__qihang_kb__search</code> 等形式出现在工具面，直接提问即可</li>
          <li>opencode 引擎不经过自动注入，按上面第 3 节给 opencode 单独配置</li>
          <li>重置 Token 后不用改应用内配置：之后新开的对话自动使用新 Token；已经打开的对话沿用旧 Token，重启应用后才换用新 Token</li>
        </ul>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">五、验证与常见问题</p>
        <table class="help-table">
          <thead><tr><th>现象</th><th>原因</th><th>处理</th></tr></thead>
          <tbody>
            <tr><td>返回 401 unauthorized</td><td>Token 缺失或不一致</td><td>重新复制卡片上的 Token；重置过 Token 的客户端要同步更新</td></tr>
            <tr><td>连接被拒绝</td><td>服务未启动 / App 已退出</td><td>看卡片是否「运行中」；服务随 App 启停，App 关闭即不可用</td></tr>
            <tr><td>启动报「端口 8792 已被占用」</td><td>端口被其他进程占用</td><td>改 <code>kbMcpPort</code> 或停掉占用进程，重启应用</td></tr>
            <tr><td>客户端提示 Not Acceptable</td><td>手工 curl 时 Accept 头不完整</td><td>同时带 <code>Accept: application/json, text/event-stream</code></td></tr>
            <tr><td>搜不到刚写的笔记</td><td>文件不在笔记库 / 非 .md / 防抖未完成</td><td>确认文件在笔记库目录，等 1.5 秒或点「重建索引」</td></tr>
            <tr><td>会话类结果为空</td><td>雷达尚未采集过外部会话</td><td>先确认「设置 → 🛰 智能体雷达」已开启且有采集数据；笔记类工具不受影响</td></tr>
          </tbody>
        </table>
        <p class="tip">安全提醒：知识库语料可能包含密钥、内网路径等敏感内容。保持仅本机监听，不要把 8792 映射到公网；不需要时直接在卡片上关闭服务。</p>
      </div>

      <div class="card" id="sec-approval">
        <h2>🛡️ 飞书审批通道</h2>
        <p class="text-muted mb-2">雷达只负责观测，审批是另一条独立的「拦截通道」，在「设置 → 🛡️ 智能体审批与雷达通知」开启：</p>
        <table class="help-table">
          <thead><tr><th>通道</th><th>说明</th></tr></thead>
          <tbody>
          <tr><td>Claude Code</td><td>PermissionRequest 和 Stop 两个 http hook，启动时自动写入 <code>~/.claude/settings.json</code>，被覆盖后会自动补回</td></tr>
          <tr><td>DSH</td><td>ACP 反向请求加 <code>dsh-approver</code> 插件</td></tr>
          <tr><td>OpenCode</td><td><code>qihang-gate</code> 插件，启动时自动部署</td></tr>
          <tr><td>pi</td><td><code>pi-approver-gate</code> 扩展只做回合上报和「接着问」，不拦截审批</td></tr>
          </tbody>
        </table>
        <ul>
          <li>审批请求推到飞书审批卡（允许一次 / 允许本会话 / 拒绝），在飞书手机端点按钮、或在桌面「审批」页/ 工作区页开发对话（<code>/project?run=&lt;会话 id&gt;</code>）/ 雷达页的通知栈里都能处理；飞书不可用时退到 REST 接口</li>
          <li>审计日志落 <code>~/.qihang-ai-desktop/approval/history.jsonl</code></li>
        </ul>
      </div>

      <div class="card" id="sec-feishu-card">
        <h2>📩 飞书卡片交互（Bot 派活）</h2>
        <p class="text-muted mb-2">在「设置 → 📱 移动端」配置飞书 Bot（App ID 和 App Secret）后，机器人通过长连接接收消息。配置了主人 <code>open_id</code> 时只允许主人本人使用，未配置时不限制发送者；提问人身份用于提示词里区分「我」指谁。</p>
        <p class="text-muted mb-2">路由策略：<strong>没有点明项目的普通消息默认走笔记库 / 知识库问答</strong>；只有明确指定项目时才进入对应工作区（默认按项目查询处理：只读查项目历史、整理线索，不直接改代码；动手改代码请在 工作区页点「直接开发」，或把工作区问答的回答「派发给其他智能体」）。项目名认不出来时不会静默落错项目，而是弹「请选择项目」卡片让你选。</p>

        <p style="font-weight:600;margin:10px 0 6px;font-size:13px;">指定工作区的 4 种写法（按优先级）</p>
        <ul>
          <li><strong>显式指令</strong>：<code>/项目 项目名 正文</code>、<code>/p 项目名 正文</code>、<code>#项目 项目名 正文</code>；也可用卡片列表序号 <code>/项目 2</code>。项目名与正文之间请用空格隔开</li>
          <li><strong>行内标记</strong>：<code>[项目：项目名] 正文</code> 或 <code>项目：项目名 正文</code>——只对当前这一条消息生效，不改变会话默认项目</li>
          <li><strong>开头项目名</strong>：<code>qihang-erp-pro 检查一下接下来做什么</code>（项目名放在最前面，后面接正文）</li>
          <li><strong>会话绑定</strong>：在某个群 / 私聊里明确选过项目后，后续消息自动沿用它，不用每次再写；想换项目再发一次显式指令或点卡片即可</li>
        </ul>
        <p class="text-muted" style="font-size:12px;margin-top:4px;">示例：<code>/项目 qihang-erp-pro 检查一下接下来做什么</code>（注意项目名后的空格）。如果 <code>qihang-erp-pro</code> 不在可选列表里，先到「工作区」页确认该工作区已登记且本机目录存在。</p>
        <p class="text-muted" style="font-size:12px;margin-top:4px;">接单回复会按设置页的称呼与当前时段问候，例如「张三，早上好，今天是2026年12月20日（星期日），MengTide 正在为您执行，请稍后…」，执行完成后另发结果卡片。</p>

        <p style="font-weight:600;margin:10px 0 6px;font-size:13px;">三种卡片</p>
        <table class="help-table">
          <thead><tr><th>卡片</th><th>何时出现</th><th>怎么用</th></tr></thead>
          <tbody>
          <tr><td>📂 请选择项目</td><td>显式写了 <code>/项目</code> 但没带项目名，或点名的项目认不出来</td><td>点项目按钮直接派活；之前选过项目时，第一个按钮是「就用当前项目「X」」；也可回复序号或 <code>/项目 名称</code></td></tr>
          <tr><td>🤖 AI 结果卡片</td><td>任务执行完成</td><td>底部标注「本条已发到「X」」；点「💬 接着问」后直接回复，可接在那条对话后面继续问（30 分钟内有效）</td></tr>
          <tr><td>状态卡片</td><td>全程反馈</td><td>❌ 出错、📂 项目已切换等</td></tr>
          </tbody>
        </table>

        <p style="font-weight:600;margin:10px 0 6px;font-size:13px;">选择项目后的回复方式（按钮点不了时照样能用）</p>
        <ul>
          <li>点卡片按钮（推荐）：点击即派活，立刻看到「已派活到「X」」轻提示</li>
          <li>回复序号：<code>2</code> 或 <code>/项目 2</code>（序号即卡片列表里的编号）</li>
          <li>回复项目名：<code>/项目 笔记库</code>；行内标记 <code>[笔记库：项目名]</code> 只对这一条生效</li>
          <li>追问最近一条对话：<code>继续 把刚才的报告补充一段风险说明</code>；续聊期间发 <code>/</code> 开头的命令即开始新话题</li>
        </ul>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">飞书应用权限配置（一次性开通，收发消息必需）</p>
        <p class="text-muted" style="margin-bottom:6px;">登录 <a href="#" @click.prevent="openExternal('https://open.feishu.cn/')">飞书开放平台</a> → 你的自建应用 → 「开发配置」→「权限管理」，搜索并开通以下权限。<strong>每改一次权限 / 事件 / 回调，都要到「应用发布 → 版本管理与发布」创建版本并发布，管理员审核通过后才生效。</strong></p>
        <table class="help-table">
          <thead><tr><th>权限 ID</th><th>显示名</th><th>用途</th></tr></thead>
          <tbody>
          <tr><td><code>im:message.p2p_msg:readonly</code></td><td>读取用户发给机器人的单聊消息</td><td>接收私聊消息（<strong>必需</strong>）。群里正常、私聊没反应，通常就是缺这一条</td></tr>
          <tr><td><code>im:message.group_at_msg:readonly</code></td><td>接收群聊中@机器人消息事件</td><td>接收群里 @机器人的消息（<strong>必需</strong>）</td></tr>
          <tr><td><code>im:message:send_as_bot</code></td><td>以应用的身份发消息</td><td>发送回复文本与交互卡片（<strong>必需</strong>）</td></tr>
          <tr><td><code>im:resource</code></td><td>获取与上传图片或文件资源</td><td>接收图片消息：下载图片内容交给 AI（可选，要用图片消息时开通）</td></tr>
          <tr><td><code>im:chat:readonly</code></td><td>获取群组信息</td><td>「列出机器人所在会话」，用于选择审批通知群 chat_id（可选）</td></tr>
          <tr><td><code>im:chat.members:read</code></td><td>获取群成员信息</td><td>群聊里补全提问人姓名，仅显示用，缺少不影响对话（可选）</td></tr>
          <tr><td><code>im:message:readonly</code></td><td>获取单聊、群组消息</td><td>读取消息资源的兜底权限（可选）</td></tr>
          </tbody>
        </table>
        <p class="text-muted" style="margin-top:6px;">⚠️ 大权限 <code>im:message</code> <strong>不能代替</strong>前两条接收权限：飞书只按具体权限决定推不推 <code>im.message.receive_v1</code> 事件，只开 <code>im:message</code> 时连接正常、群里 @ 也能用，但私聊消息永远不会推送过来。工作台启动时会自检已授权限，缺哪类会写进运行日志（搜 <code>[Feishu] 收不到私聊消息</code>）并在「设置 → 📱 移动端 → 飞书 Bot」里提示。</p>
        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">飞书事件订阅配置（一次性开通，接收消息必需）</p>
        <ol style="margin:0;padding-left:20px;font-size:13px;line-height:2;">
          <li>进入自建应用 → 「开发配置」→「事件与回调」→「事件配置」</li>
          <li>订阅方式选择「<strong>长连接</strong>」（推荐，无需公网域名；选「将事件发送至开发者服务器」会收不到任何消息）</li>
          <li>在「已订阅的事件」中添加「<strong>接收消息（im.message.receive_v1）</strong>」</li>
          <li>创建版本并发布生效，然后重启本应用</li>
        </ol>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">飞书卡片回调配置（一次性开通，按钮功能必需）</p>
        <ol style="margin:0;padding-left:20px;font-size:13px;line-height:2;">
          <li>登录 <a href="#" @click.prevent="openExternal('https://open.feishu.cn/')">飞书开放平台</a>，进入你的自建应用 → 「开发配置」→「事件与回调」</li>
          <li>切到「回调配置」Tab，订阅方式选择「<strong>长连接</strong>」（推荐，无需公网域名）</li>
          <li>在「已订阅的回调」中添加「<strong>卡片回传交互（card.action.trigger）</strong>」</li>
          <li>创建版本并发布生效，然后重启本应用，使长连接生效</li>
          <li>验证：在飞书里给机器人发一条消息 → 点弹出的项目选择卡片按钮，应立即看到「已派活」提示</li>
        </ol>
        <p class="text-muted" style="margin-top:8px;">未订阅回调时按钮点击无响应，但回复序号 /「/项目 名称」不受影响，功能不丢。完整开通步骤见仓库 <code>docs/飞书连接指南.md</code>。</p>
      </div>

      <div class="card" id="sec-mobile">
        <h2>📱 手机访问与内网穿透（frp）</h2>
        <p class="text-muted mb-2">
          用手机浏览器直接访问本机工作台：手机 → 公网入口（云服务器 frps）→ 家里电脑 frpc（<b>由 App 托管</b>）→ 本机网关 <code>127.0.0.1:8791</code>。
          网关只监听本机，不直接暴露公网；frpc 随 App 自启，异常退出会自动重连（3s 起、最长 60s 退避）。
        </p>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">一、下载安装 frp</p>
        <ol style="margin:0;padding-left:20px;font-size:13px;line-height:1.9;">
          <li>打开 <a href="#" @click.prevent="openExternal('https://github.com/fatedier/frp/releases')">frp Releases</a>，按平台下载发行包
            <ul style="margin:4px 0;padding-left:18px;">
              <li>云服务器：<code>frps</code>（linux_amd64）</li>
              <li>家里电脑：<code>frpc.exe</code>（windows_amd64）</li>
            </ul>
          </li>
          <li>解压后只需要可执行文件与各自的 <code>*.toml</code> 配置。</li>
        </ol>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">二、服务端 frps（云服务器）</p>
        <ol style="margin:0;padding-left:20px;font-size:13px;line-height:1.9;">
          <li>上传 <code>frps</code> 与 <code>frps.toml</code> 到服务器，如 <code>/opt/frp/</code></li>
          <li>安全组 + 系统防火墙放行 <code>7000</code>（控制端口）与 <code>18791</code>（对外映射端口）</li>
          <li>启动：<code>./frps -c frps.toml</code>；常驻建议用 systemd（<code>Restart=always</code>）</li>
        </ol>
        <pre class="help-pre">bindPort = 7000
# 两端必须一致，请改成你自己的强随机串
auth.token = "YOUR_STRONG_TOKEN"

# 可选管理面板，建议只绑 127.0.0.1
webServer.addr = "127.0.0.1"
webServer.port = 7500</pre>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">三、客户端 frpc（运行工作台的电脑）</p>
        <pre class="help-pre">serverAddr = "你的云服务器IP"
serverPort = 7000
auth.token = "YOUR_STRONG_TOKEN"

[[proxies]]
name = "qihang-mobile"
type = "tcp"
localIP = "127.0.0.1"
localPort = 8791
remotePort = 18791</pre>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">四、在 App 内开启（推荐，不用手动跑 frpc）</p>
        <ol style="margin:0;padding-left:20px;font-size:13px;line-height:1.9;">
          <li>「设置 → 📱 移动端」打开「手机网页访问」，端口保持 <code>8791</code></li>
          <li>「🔗 frpc 内网穿透」里选择 <code>frpc.exe</code> 路径与 <code>frpc.toml</code> 路径，勾选「随 App 启动 frpc」，点「应用 / 重启」</li>
          <li>状态区显示「运行中 + PID」即成功；关闭 App 会一并关闭 frpc</li>
          <li>点「生成配对码」，手机访问 <code>http://公网IP:18791/</code> 输入 6 位配对码（5 分钟有效、一次性）</li>
        </ol>
        <p class="text-muted" style="margin-top:8px;">手机端与桌面端一样采用<strong>单主页 / 单入口</strong>形态：不设底部菜单，「首页」是唯一主页，所有页面入口都收进页头与各页面顶栏的<strong>「全部入口」</strong>按钮，点击才展开「需要时再打开」菜单（对话中心 / 审批 / 待办清单 / 笔记库 / 雷达 / 工作区 / 远程开发 / 完整速查，并可直接搜索笔记 / 会话 / 工作区或问 AI）；首页不再固定平铺入口宫格。非首页页面采用单行移动顶栏（顶栏右侧带醒目的「首页」回首页按钮、「全部入口」按钮与主题；详情页另在左侧保留返回箭头与标题），不照搬桌面双层导航。界面采用与桌面一致的纸墨配色、青瓷绿主色与浅色 / 暗色主题，并针对移动端优化布局与触控：「首页」按小屏精简为类速查页面：紧凑页头 + 统一输入与结果，输入框下方是六个图标 + 角标快速入口（待办 / 工单 / 审批 / 笔记 / 会话 / 昨日，点「昨日」以底部弹层查看昨日简报）；统一输入（顶部切换「速查 / 新对话 / coding / 找资料 / 记笔记 / 记待办」七种模式；多行自增高输入框 + 清空按钮，中文输入法回车不误提交、Shift+Enter 换行；输入框开头输入 `/` 弹出指令菜单快速切模式（`/new`、`/coding`、`/find`、`/ticket`、`/note`、`/todo`），`/coding 工作区名 问题` 会实时匹配工作区并进入 coding 模式启动开发；轻量命令支持「新对话：…」「记笔记：…」「记待办：…」「找：…」「coding：…」；新对话模式在输入框内选择上下文与模型，回车创建会话并进入聊天页；建工单 / coding / 新对话按「选项 + 空格 + 内容」实时识别（工单项目 + 空格 + 标题、工作区名 + 空格 + 问题、工作区名或笔记库 + 空格 + 问题），也可在输入框内直接选好选项后自由输入，清空输入框只清文本不切模式，再点一次当前模式页签或按 Esc 回到速查；建工单带「完整表单」入口；找资料模式仅本地检索笔记文件 / 资料文件 / AI 会话 / 定稿 / 工单，结果带摘要）；「全部入口」菜单即移动端 CommandPalette（外接键盘支持 Ctrl+K），检索笔记 / 会话 / 轮次定稿 / 工作区或直接问 AI；待办清单拆为独立页面，支持本地待办、笔记提炼待办与循环待办的勾选 / 稍后 / 忽略 / 恢复 / 重新扫描；对话列表按项目分组，新建对话默认笔记库上下文、可选工作区与模型、可开「存为笔记」；工作区页含工作区与远程开发（Claude Code 派任务、进度、审批、提问、计划、续聊、停止、回滚，权限模式记住上次选择）；笔记页含笔记与快速记笔记（顶部记笔记按钮，弹窗写入今日收件箱），雷达为独立页面（首页「雷达」角标 / 全部入口进入）；工单与审批页含工单与审批中心（提醒并入待办 / 工单编辑表单；待办在独立待办清单页）；回合完成/失败、待审批、简报完成事件会以顶部横幅实时通知。长期使用建议域名 + HTTPS（nginx 反代，SSE 需关闭 proxy_buffering）。</p>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">五、安全建议</p>
        <ul>
          <li><code>frpc.toml</code> 是本机私密配置，不要提交到代码仓库（文档中的 token 均为占位符）</li>
          <li>公网 <code>18791</code> 适合联调期，长期建议域名 + HTTPS（nginx 反代到 18791）后关闭公网端口，最终仅开放 443 / 80 / 7000</li>
          <li>更换/丢失手机：清空 <code>~/.qihang-ai-desktop/mobile-devices.json</code> 撤销全部设备，再重新配对</li>
        </ul>

        <p style="font-weight:600;margin:14px 0 6px;font-size:13px;">六、常见问题</p>
        <table class="help-table">
          <thead><tr><th>现象</th><th>原因</th><th>处理</th></tr></thead>
          <tbody>
            <tr><td>frpc 显示未运行</td><td>程序/配置路径不存在</td><td>检查两个路径，查看日志中的 <code>[Frpc]</code> 行</td></tr>
            <tr><td><code>token in login doesn't match</code></td><td>两端 token 不一致</td><td>统一 <code>auth.token</code> 后重启 frps / frpc</td></tr>
            <tr><td><code>port already used</code></td><td><code>remotePort</code> 被占用</td><td>改 <code>remotePort</code> 或停掉占用进程</td></tr>
            <tr><td>手机打不开页面</td><td>端口未放行或未连通</td><td>先测 <code>http://IP:18791/api/health</code>，再查安全组/防火墙</td></tr>
            <tr><td>frpc 反复重启</td><td>网络抖动或地址错误</td><td>自动退避重连；持续失败看设置页 <code>lastError</code></td></tr>
          </tbody>
        </table>
      </div>

      <div class="card" id="sec-config">
        <h2>⚙️ 系统配置</h2>
        <p class="text-muted mb-2">所有配置通过「设置」页面管理，无需手动编辑 <code>config.json</code>（开发版在项目根目录，安装版在 <code>~/.qihang-ai-desktop/config.json</code>）。</p>
        <table class="help-table">
          <thead><tr><th>配置项</th><th>说明</th></tr></thead>
          <tbody>
          <tr><td>📚 笔记库</td><td>指定唯一的笔记库目录；「初始化 AI 工作区」创建 <code>qihang-work/</code> 目录树与 README / AGENTS 规则文件，并把旧版位置的文件迁入（幂等）</td></tr>
          <tr><td>💬 对话模型配置</td><td>新增 / 编辑多个模型接入点（名称、服务地址、API Key、模型列表），内置 DeepSeek、硅基流动、Ollama、自定义等快捷模板，可逐个设置上下文窗口 / 推理 / 图片能力并测试连接；后台任务、飞书对话、定时任务可分别指定模型</td></tr>
                    <tr><td>📱 移动端</td><td>手机网页访问网关端口（默认 8791）、飞书 Webhook（群通知推送）、飞书 Bot（飞书内对话）、frpc 内网穿透；详见「📱 手机访问与内网穿透」</td></tr>
          <tr><td>🛡️ 智能体审批与雷达通知</td><td>审批通道开关与端口（默认 8790）、审批飞书群 chat_id、各工具的 hook / 插件自动部署、雷达通知；详见「🛡️ 飞书审批通道」</td></tr>
          <tr><td>🛰 智能体雷达</td><td>采集开关（默认关闭）、采集工具多选、各工具会话源路径、排除目录、会话自动存档天数（默认 30，0 关闭）、消息正文保留天数（默认 90）</td></tr>
          <tr><td>💾 数据备份与恢复</td><td>一键备份、每日自动备份（保留 N 份，默认 30）、从备份文件恢复、开机自启；备份只含 SQLite，笔记库请自行备份</td></tr>
          </tbody>
        </table>
      </div>

      <div class="card" id="sec-log">
        <h2>🖥️ 运行日志</h2>
        <p class="text-muted mb-2">查看应用运行日志，用于排查问题。</p>
        <ul>
          <li><strong>级别过滤</strong> — 全部级别 / ERROR / WARN / INFO / DEBUG</li>
          <li><strong>日志文件切换</strong> — 查看不同日志文件（app.log 等）</li>
          <li><strong>自动刷新</strong> — 勾选后每 3 秒自动拉取最新日志</li>
          <li>双击任意日志行可复制内容</li>
        </ul>
      </div>

      <div class="card" id="sec-faq">
        <h2>❓ 常见问题</h2>
        <table class="help-table">
          <thead><tr><th>问题</th><th>原因</th><th>解决</th></tr></thead>
          <tbody>
          <tr><td>速查识别的项目或时间不对</td><td>项目名来自雷达采集到的目录名，没被采集过的项目认不出来，会被当作关键词</td><td>在搜索框下方的范围条直接改项目或时间范围，改完立即重查</td></tr>
          <tr><td>雷达里看不到我的会话</td><td>雷达默认关闭</td><td>在「设置 → 🛰 智能体雷达」开启并勾选工具；采集只读，不会修改各工具的会话文件</td></tr>
          <tr><td>某个 AI 工具的会话没被采集</td><td>该工具在本机无会话数据，或目录被排除</td><td>先在该工具里正常使用一轮对话，等待下一轮自动采集；也可在设置里手动指定该工具的会话源路径</td></tr>
          <tr><td>会话的摘要什么时候出来</td><td>—</td><td>会话收口后先滚动生成暂存稿，只对价值分达标的会话调模型；手动存档、跨天或补摘扫描时才闭合出一轮不可变的定稿，写进笔记库文件的轮次时间线</td></tr>
          <tr><td>对话为空或超时</td><td>对话模型未配置或配置有误</td><td>在「设置 → 💬 对话模型配置」添加 Provider 和模型，点「测试」验证</td></tr>
          <tr><td>模型下拉是空的 / 不可用</td><td>接入点没有可用模型</td><td>到「设置 → 💬 对话模型配置」为接入添加模型 ID 并测试连接</td></tr>
          <tr><td>可以完全离线吗</td><td>—</td><td>可以。模型配成 Ollama 本地模型，不开飞书和联网搜索，就没有任何外部依赖</td></tr>
          <tr><td>换一台电脑，数据怎么带过去</td><td>—</td><td>把整个笔记库目录拷过去或同步过去，在设置里指向它；<code>qihang-work/</code> 里的文件带着 id，启动时会自动回填成本机索引。简报按设备名分文件，两台电脑互不覆盖</td></tr>
          <tr><td>提醒没弹出</td><td>待办未开启提醒、行内标记格式不对，或一次性提醒日期已过</td><td>打开待办编辑弹窗或直接检查笔记里那一行的 <code>@提醒</code> 标记（如 <code>@提醒 2026-12-31 09:00</code> / <code>@每天09:00</code>）；需要飞书通知时确认已配置 Webhook（笔记待办行内提醒默认推飞书）</td></tr>
          <tr><td>飞书审批卡不弹 / 收不到</td><td>审批通道未开启，或机器人不在配置的群里</td><td>确认「设置 → 🛡️ 智能体审批与雷达通知」已启用，chat_id 对应的群里已加入机器人；点「测试」验证</td></tr>
          <tr><td>飞书消息收不到</td><td>Webhook 或 Bot 配置有误，或未订阅「接收消息」事件 / 订阅方式不是长连接</td><td>在「设置 → 📱 移动端」检查飞书配置，点「测试」验证；按上方「📩 飞书卡片交互」检查事件订阅（<code>im.message.receive_v1</code> + 长连接）并重新发布版本</td></tr>
          <tr><td>私聊没反应，群里 @机器人 正常</td><td>未开通 <code>im:message.p2p_msg:readonly</code>（只开 <code>im:message</code> 不算）</td><td>按上方「飞书应用权限配置」在「权限管理」开通 → 创建版本并发布 → 重启本应用；运行日志搜「收不到私聊消息」可确认</td></tr>
          <tr><td>群里 @机器人 没反应，私聊正常</td><td>未开通 <code>im:message.group_at_msg:readonly</code></td><td>按上方「飞书应用权限配置」补开权限 → 创建版本并发布 → 重启本应用</td></tr>
          <tr><td>飞书机器人回复「仅工作台主人可用」</td><td>已配置主人 open_id，但发送者不是主人本人</td><td>在电脑端设置里核对主人 open_id 配置；不限制发送者时清空该配置即可</td></tr>
          <tr><td>飞书指定项目后弹出「请选择项目」</td><td>项目名没认出来（没登记、本机目录不存在，或项目名和正文粘在一起）</td><td>到「工作区」页确认工作区已登记；发消息时用空格隔开项目名与正文，如 <code>/项目 qihang-erp-pro 检查一下接下来做什么</code>，或改用 <code>qihang-erp-pro 正文</code>、<code>[项目：qihang-erp-pro] 正文</code> 的写法</td></tr>
          <tr><td>飞书卡片按钮点了没反应</td><td>飞书后台未订阅「卡片回传交互」回调</td><td>按上方「📩 飞书卡片交互」的开通步骤，在「回调配置」订阅 <code>card.action.trigger</code>（长连接）并发布生效；或直接回复序号 /「/项目 名称」</td></tr>
          <tr><td>MCP 页面看不到外部服务的数据</td><td>按需读取，进入页面不会主动拉取</td><td>先在左侧选中服务并「读取工具清单」，再选择业务域拉取记录；日常查询可直接在「💬 专属对话」里问该服务的数据</td></tr>
          <tr><td>数据会丢失吗</td><td>—</td><td>数据在本机数据库和笔记库里，正常退出不丢失；「设置 → 💾 数据备份与恢复」可一键备份、开启每日自动备份或恢复，但备份只包含 SQLite，笔记库需要你自己备份</td></tr>
          </tbody>
        </table>
      </div>

      <div class="card" id="sec-privacy">
        <h2>🔒 数据与隐私</h2>
        <table class="help-table">
          <thead><tr><th>数据</th><th>位置</th><th>说明</th></tr></thead>
          <tbody>
          <tr><td>笔记库</td><td>你指定的目录</td><td>数据正本。AI 摘要、档案、工作项、记忆、简报都在 <code>qihang-work/</code></td></tr>
          <tr><td>应用数据库</td><td><code>~/.qihang-ai-desktop/qihang-ai-desktop.db</code></td><td>对话记录、任务、提醒投影、笔记索引、偏好草稿</td></tr>
          <tr><td>雷达数据库</td><td><code>~/.qihang-ai-desktop/radar/radar.db</code></td><td>采集到的会话、消息、轮次定稿，可由笔记库里的会话文件回填</td></tr>
          <tr><td>其余</td><td><code>~/.qihang-ai-desktop/</code> 下的 <code>logs/</code> <code>backups/</code> <code>approval/</code> <code>config.json</code> <code>mobile-devices.json</code></td><td>日志、备份、审批记录、安装版配置、已配对设备</td></tr>
          </tbody>
        </table>
        <ul>
          <li><strong>什么会离开这台机器</strong>：只有你主动配置的通道——模型服务商（对话和各类 AI 提炼）、联网搜索、飞书，以及你接入的外部 MCP 服务。知识库 MCP 只监听本机并需要 token</li>
          <li><strong>完全离线</strong>：模型配成 Ollama 本地模型，不开飞书和联网搜索即可（软件自动更新除外）</li>
          <li><strong>备份范围</strong>：应用内的备份只包含 SQLite 数据库。笔记库请自行用 git 或同步盘备份</li>
          <li><strong>库体积</strong>：<code>radar.db</code> 会随采集增长。退出应用后运行 <code>node scripts/radar-compact.js</code> 可以重建索引、裁剪超期消息并回收空间</li>
        </ul>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from 'vue';

const API = (window as any).electronAPI;
const appVersion = ref('');

/** 外部链接交给系统默认浏览器打开，避免应用窗口被导航走 */
const openExternal = (url: string) => { try { API?.app?.openExternal?.(url); } catch {} };

const sections = [
  { id: 'sec-core', icon: '✨', label: '定位' },
  { id: 'sec-prereq', icon: '📋', label: '使用前必读' },
  { id: 'sec-quickstart', icon: '🚀', label: '快速开始' },
  { id: 'sec-nav', icon: '🧭', label: '页面导航' },
  { id: 'sec-query', icon: '🔍', label: '速查' },
  { id: 'sec-today', icon: '📅', label: '首页' },
  { id: 'sec-chat', icon: '💬', label: '对话' },
  { id: 'sec-kb', icon: '📖', label: '笔记 · 档案 · 雷达' },
  { id: 'sec-layout', icon: '🗂️', label: '笔记库布局' },
  { id: 'sec-items', icon: '🧾', label: '审批与提醒' },
  { id: 'sec-mcp', icon: '🔌', label: 'MCP' },
  { id: 'sec-kbmcp', icon: '🔗', label: '本机 MCP 服务' },
  { id: 'sec-approval', icon: '🛡️', label: '飞书审批通道' },
  { id: 'sec-feishu-card', icon: '📩', label: '飞书卡片交互' },
  { id: 'sec-mobile', icon: '📱', label: '手机访问（frp）' },
  { id: 'sec-config', icon: '⚙️', label: '系统配置' },
  { id: 'sec-log', icon: '🖥️', label: '运行日志' },
  { id: 'sec-faq', icon: '❓', label: '常见问题' },
  { id: 'sec-privacy', icon: '🔒', label: '数据与隐私' },
];

function scrollToSection(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  const body = document.querySelector('.content-body');
  if (body) {
    body.scrollTo({ top: el.offsetTop - 16, behavior: 'smooth' });
  } else {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

onMounted(async () => {
  try {
    if (API?.app?.version) appVersion.value = await API.app.version();
  } catch { /* ignore */ }
});
</script>

<style scoped>
.help-view {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.content-header {
  padding: 16px 24px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  background: var(--surface);
}

.content-title {
  font-size: 18px;
  font-weight: 600;
  color: var(--text-primary);
}

.content-body {
  flex: 1;
  overflow-y: auto;
  padding: 24px;
}

.version-badge {
  display: inline-block;
  margin-top: 6px;
  padding: 2px 10px;
  border-radius: 20px;
  font-size: 12px;
  font-weight: 500;
  color: var(--primary);
  background: rgba(var(--primary-rgb), 0.1);
  border: 1px solid rgba(var(--primary-rgb), 0.2);
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 20px;
  margin-bottom: 16px;
}

.card h2 {
  font-size: 16px;
  font-weight: 600;
  margin: 0 0 8px;
  color: var(--text-primary);
}

.card h3 {
  font-size: 14px;
  font-weight: 500;
  margin: 12px 0 8px;
  color: #5c5f66;
}

.text-muted {
  color: var(--text-muted);
  font-size: 13px;
}

.mb-2 {
  margin-bottom: 8px;
}

.help-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  margin-bottom: 12px;
}

.help-table th, .help-table td {
  padding: 8px 10px;
  text-align: left;
  border-bottom: 1px solid var(--border);
}

.help-table th {
  background: var(--hover);
  font-weight: 600;
  color: var(--text-secondary);
  font-size: 12px;
}

.help-pre {
  background: var(--hover);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.7;
  overflow-x: auto;
  white-space: pre;
  margin: 4px 0 12px;
}

.help-table code,
.card code {
  font-size: 12px;
  background: var(--hover);
  padding: 2px 6px;
  border-radius: 4px;
}

.code-block {
  background: #1e1e2e;
  color: #cdd6f4;
  padding: 12px 14px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.6;
  overflow-x: auto;
  margin: 0;
}

.tip {
  font-size: 12px;
  color: var(--primary);
  background: var(--primary-soft);
  padding: 8px 12px;
  border-radius: 6px;
  margin-top: 8px;
}

.card ul {
  padding-left: 20px;
  margin: 8px 0;
}

.card ul li {
  font-size: 13px;
  line-height: 1.7;
  color: var(--text-primary);
  margin-bottom: 3px;
}

.card ol li {
  font-size: 13px;
  line-height: 1.8;
  color: var(--text-primary);
}

.card-prereq {
  border-color: var(--primary);
  background: linear-gradient(135deg, var(--surface-2) 0%, var(--primary-soft) 100%);
}

.card-index {
  border-color: rgba(var(--primary-rgb), 0.3);
  background: linear-gradient(135deg, var(--surface-2) 0%, var(--primary-soft) 100%);
}

.index-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
}

.index-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  cursor: pointer;
  font-size: 13px;
  color: var(--text-primary);
  transition: all 0.15s;
  text-align: left;
}

.index-item:hover {
  border-color: var(--primary);
  color: var(--primary);
  background: rgba(var(--primary-rgb), 0.06);
  transform: translateY(-1px);
}

.index-icon {
  font-size: 15px;
}

.card-feishu {
  border-color: #bbd7fb;
  background: linear-gradient(135deg, #f8fbff 0%, var(--surface-2) 100%);
}

.prereq-item {
  display: flex;
  gap: 14px;
  margin-bottom: 18px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--border);
}

.prereq-item:last-child {
  margin-bottom: 0;
  padding-bottom: 0;
  border-bottom: none;
}

.prereq-number {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--primary);
  color: white;
  font-size: 14px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 2px;
}

.prereq-content {
  flex: 1;
  min-width: 0;
}

.prereq-content strong {
  font-size: 14px;
  color: var(--text-primary);
  display: block;
  margin-bottom: 4px;
}

.prereq-content .code-block {
  margin: 6px 0;
}

.prereq-content ul {
  padding-left: 16px;
  margin: 4px 0;
}

.prereq-content ul li {
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-primary);
  margin-bottom: 1px;
}
</style>
