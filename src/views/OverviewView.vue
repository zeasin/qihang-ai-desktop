<!--
  今天页（首页）—— 「打开就知道昨天干了什么、今天从哪开始」
  结构：
    1. 顶部：日期问候 + 今日概况 + 全局入口（Ctrl+K）
    2. 统一输入：一句话查历史 / 找笔记会话工作区 / 问问题（内联 AI 回答 + 来源），或「记待办：…」
    3. 今天重点：审批 / 运行中的智能体 / 临期工单 / 今日提醒 / 紧急待办，按优先级排好并给出下一步动作
    4. 昨天回顾（AI 昨日简报 + 昨天会话/笔记更新）与 待你处理（本地待办 + 笔记待办 + 工单）
    5. 需要时再打开：笔记 / 档案（AI 会话 + 项目记录）/ 雷达 / Coding 工作区 / 完整速查
-->
<template>
  <div class="page today-view" :class="{ 'is-idle': homeIdle }">
    <!-- ========== 页头 ========== -->
    <header class="today-top">
      <div class="tt-main">
        <div class="tt-date-row">
          <span class="tt-date">{{ pageDateStr }}</span>
          <span class="tt-week">{{ pageWeekStr }}</span>
        </div>
        <h1 class="tt-greet">
          {{ greeting }}<span class="tt-comma">，</span><span class="tt-summary">{{ focusSummary }}</span>
        </h1>
      </div>
      <div class="tt-actions">
        <button class="tt-entry" type="button" title="打开全局入口（Ctrl+K）：页面 / 笔记 / 会话 / 工作区 / 问 AI" @click="openCommandPalette()">
          <AppIcon name="search" :size="13" />
          <span>全部入口</span>
          <kbd>Ctrl K</kbd>
        </button>
        <button class="tt-icon" type="button" :disabled="refreshing" :title="refreshing ? '刷新中…' : '刷新首页'" @click="refreshToday">
          <AppIcon name="refresh-cw" :size="14" :class="{ spin: refreshing }" />
        </button>
        <button class="tt-icon" type="button" :title="isDark ? '切换到浅色模式' : '切换到暗色模式'" @click="toggleTheme">
          <AppIcon :name="isDark ? 'sun' : 'moon'" :size="14" />
        </button>
        <button class="tt-icon" type="button" title="设置" @click="openConfig"><AppIcon name="settings" :size="14" /></button>
      </div>
    </header>

    <!-- 一个笔记库都没有：AI 功能门禁 -->
    <NotesGate
      v-if="notesLoaded && !kbCount"
      compact
      desc="昨日回顾由笔记库生成，待办也来自笔记库 Markdown 复选框（默认 qihang-work/待办.md）；添加至少一个笔记库后自动可用，工单不受影响。"
      @ready="onGateReady"
    />

    <template v-else>
      <div class="today-center">
      <!-- ========== 统一输入 ========== -->
      <section class="hero-ask">
        <div class="ha-head">
          <span class="ha-mark"><AppIcon :name="askModeIcon" :size="16" /></span>
          <div>
            <h2 class="ha-title">{{ askModeTitle }}</h2>
            <p class="ha-sub">{{ askModeSub }}</p>
          </div>
        </div>
        <!-- 模式切换：文本框上方，轻量低对比样式，弱化存在感，让输入框成为重点 -->
        <div class="ha-modes" role="tablist" aria-label="输入模式">
          <button class="ha-mode" :class="{ active: askMode === 'ask' }" type="button" role="tab" :aria-selected="askMode === 'ask'" title="AI 速查：直接输入问题，汇总本地检索与 AI 答案" @click="selectMode('ask')"><AppIcon name="sparkles" :size="12" />速查</button>
          <button class="ha-mode" :class="{ active: chatMode }" type="button" role="tab" :aria-selected="chatMode" title="在输入框里选上下文与模型，直接输入内容开始新对话" @click="selectMode('chat')"><AppIcon name="message-square" :size="12" />新对话</button>
          <button class="ha-mode" :class="{ active: devMode }" type="button" role="tab" :aria-selected="devMode" title="选工作区、写正文，用 Claude Code 直接开工" @click="selectMode('dev')"><AppIcon name="terminal" :size="12" />coding</button>
          <button class="ha-mode" :class="{ active: findMode }" type="button" role="tab" :aria-selected="findMode" title="本地查找笔记文件 / 资料 / 会话 / 工单，不调用 AI" @click="selectMode('find')"><AppIcon name="search" :size="12" />找资料</button>
          <button v-if="SHOW_TICKETS" class="ha-mode" :class="{ active: ticketMode }" type="button" role="tab" :aria-selected="ticketMode" title="快速建工单；需要完整表单可进工单页" @click="selectMode('ticket')"><AppIcon name="clipboard-list" :size="12" />建工单</button>
          <button class="ha-mode" :class="{ active: workMode }" type="button" role="tab" :aria-selected="workMode" title="快速登记一件事为工作项；详细内容可进工作项页写" @click="selectMode('work')"><AppIcon name="link" :size="12" />登记事项</button>
          <button class="ha-mode" :class="{ active: noteMode }" type="button" role="tab" :aria-selected="noteMode" title="快速记一条笔记，追加到今日收件箱" @click="selectMode('note')"><AppIcon name="square-pen" :size="12" />记笔记</button>
          <button class="ha-mode" :class="{ active: todoMode }" type="button" role="tab" :aria-selected="todoMode" title="快捷记待办" @click="selectMode('todo')"><AppIcon name="check-square" :size="12" />记待办</button>
        </div>
        <div class="ha-input-wrap">
        <div class="ha-box" :class="{ focus: askFocused, 'dev-on': devMode, 'mode-on': askMode !== 'ask' }">
          <AppIcon :name="askModeBoxIcon" :size="17" class="ha-box-ic" />
          <template v-if="devMode">
            <div ref="devProjWrap" class="dev-proj-pick">
              <button
                class="dev-proj-btn"
                type="button"
                :disabled="devStarting"
                title="切换工作区（默认最近使用的工作区）"
                @click="devProjOpen = !devProjOpen"
              >
                <template v-if="devWorkspacesLoading && !devLocalWorkspaces.length">
                  <AppIcon name="loader" :size="13" class="spin" /><span>读取工作区…</span>
                </template>
                <template v-else-if="devSelected">
                  <AppIcon name="folder" :size="13" /><b>{{ devSelected.name || ('工作区 ' + devSelected.id) }}</b>
                </template>
                <template v-else>
                  <span>选择工作区</span>
                </template>
                <AppIcon name="chevrons-up-down" :size="12" class="dev-proj-caret" />
              </button>
              <div v-if="devProjOpen" class="dev-proj-menu" @mousedown.prevent>
                <div v-if="!devLocalWorkspaces.length" class="dev-menu-empty">
                  <span>还没有本机可用的代码工作区</span>
                  <button class="dev-menu-link" type="button" @click="devProjOpen = false; exitDevMode(); goProjects()">去登记工作区 →</button>
                </div>
                <button
                  v-for="w in devLocalWorkspaces"
                  :key="w.id"
                  class="dev-menu-item"
                  :class="{ on: devWorkspaceId === Number(w.id) }"
                  type="button"
                  @click="pickDevProject(w)"
                >
                  <AppIcon name="folder" :size="13" />
                  <span class="dev-menu-main">
                    <b>{{ w.name || ('工作区 ' + w.id) }}</b>
                    <small>{{ localDirOf(w) }}</small>
                  </span>
                  <span v-if="SHOW_TICKETS && w.openTickets" class="dev-menu-tag">{{ w.openTickets }} 个工单</span>
                  <AppIcon v-if="devWorkspaceId === Number(w.id)" name="check" :size="13" class="dev-menu-check" />
                </button>
              </div>
            </div>
            <div ref="devPermWrap" class="dev-proj-pick">
              <button
                class="dev-proj-btn dev-opt-btn"
                type="button"
                :disabled="devStarting"
                :title="devPermInfo?.desc || 'Claude Code 权限模式'"
                @click="devPermOpen = !devPermOpen"
              >
                <b>{{ devPermInfo?.danger ? '免审批（高风险）' : (devPermInfo?.label || '权限模式') }}</b>
                <AppIcon name="chevrons-up-down" :size="12" class="dev-proj-caret" />
              </button>
              <div v-if="devPermOpen" class="dev-proj-menu dev-opt-menu" @mousedown.prevent>
                <button
                  v-for="m in CLAUDE_PERMISSION_MODES"
                  :key="m.value"
                  class="dev-menu-item"
                  :class="{ on: devPermMode === m.value }"
                  type="button"
                  @click="pickDevPerm(m.value)"
                >
                  <span class="dev-menu-main">
                    <b>{{ m.danger ? '免审批（高风险）' : m.label }}</b>
                    <small class="dev-opt-desc">{{ m.short }}</small>
                  </span>
                  <AppIcon v-if="devPermMode === m.value" name="check" :size="13" class="dev-menu-check" />
                </button>
              </div>
            </div>
          </template>
          <template v-else-if="ticketMode">
            <div ref="ticketProjWrap" class="dev-proj-pick">
              <button
                class="dev-proj-btn dev-opt-btn"
                type="button"
                :disabled="askLoading"
                title="工单项目"
                @click="ticketProjOpen = !ticketProjOpen"
              >
                <AppIcon name="folder" :size="13" />
                <b>{{ ticketProject || '未指定' }}</b>
                <AppIcon name="chevrons-up-down" :size="12" class="dev-proj-caret" />
              </button>
              <div v-if="ticketProjOpen" class="dev-proj-menu dev-opt-menu dev-opt-menu-narrow" @mousedown.prevent>
                <button
                  class="dev-menu-item"
                  :class="{ on: !ticketProject }"
                  type="button"
                  @click="pickTicketProject('')"
                >
                  <span class="dev-menu-main"><b>未指定</b></span>
                  <AppIcon v-if="!ticketProject" name="check" :size="13" class="dev-menu-check" />
                </button>
                <button
                  v-for="p in ticketProjects"
                  :key="p"
                  class="dev-menu-item"
                  :class="{ on: ticketProject === p }"
                  type="button"
                  @click="pickTicketProject(p)"
                >
                  <span class="dev-menu-main"><b>{{ p }}</b></span>
                  <AppIcon v-if="ticketProject === p" name="check" :size="13" class="dev-menu-check" />
                </button>
              </div>
            </div>
          </template>
          <template v-else-if="chatMode">
            <div ref="chatWsWrap" class="dev-proj-pick">
              <button
                class="dev-proj-btn"
                type="button"
                :disabled="chatSending"
                title="对话上下文：默认笔记库；选工作区则只读查询该工作区历史与线索"
                @click="chatWsOpen = !chatWsOpen"
              >
                <AppIcon :name="chatSelectedWs ? 'folder' : 'library'" :size="13" />
                <b>{{ chatSelectedWs ? chatSelectedWs.name : '笔记库' }}</b>
                <AppIcon name="chevrons-up-down" :size="12" class="dev-proj-caret" />
              </button>
              <div v-if="chatWsOpen" class="dev-proj-menu" @mousedown.prevent>
                <button
                  class="dev-menu-item"
                  :class="{ on: !chatWorkspaceId }"
                  type="button"
                  @click="pickChatWorkspace(null)"
                >
                  <AppIcon name="library" :size="13" />
                  <span class="dev-menu-main">
                    <b>笔记库（默认）</b>
                    <small>对所有笔记与资料提问</small>
                  </span>
                  <AppIcon v-if="!chatWorkspaceId" name="check" :size="13" class="dev-menu-check" />
                </button>
                <div v-if="devWorkspacesLoading && !devLocalWorkspaces.length" class="dev-menu-empty">
                  <span>读取工作区…</span>
                </div>
                <button
                  v-for="w in devLocalWorkspaces"
                  :key="w.id"
                  class="dev-menu-item"
                  :class="{ on: chatWorkspaceId === Number(w.id) }"
                  type="button"
                  @click="pickChatWorkspace(w)"
                >
                  <AppIcon name="folder" :size="13" />
                  <span class="dev-menu-main">
                    <b>{{ w.name || ('工作区 ' + w.id) }}</b>
                    <small>{{ localDirOf(w) }}</small>
                  </span>
                  <AppIcon v-if="chatWorkspaceId === Number(w.id)" name="check" :size="13" class="dev-menu-check" />
                </button>
                <div v-if="!devWorkspacesLoading && !devLocalWorkspaces.length" class="dev-menu-empty">
                  <span>还没有登记的工作区，可用笔记库上下文对话</span>
                  <button class="dev-menu-link" type="button" @click="chatWsOpen = false; router.push('/project')">去登记工作区 →</button>
                </div>
              </div>
            </div>
          </template>
          <input
            ref="askInput"
            v-model="askText"
            class="ha-input"
            type="text"
            spellcheck="false"
            :placeholder="askPlaceholder"
            @focus="askFocused = true"
            @blur="askFocused = false"
            @input="onAskUserInput"
            @keydown="onAskKeydown"
          />
          <button v-if="askText" class="ha-clear" type="button" title="清空" @click="clearAskText">
            <AppIcon name="x" :size="13" />
          </button>
          <ModelPicker
            v-if="askMode === 'ask'"
            v-model="askModel"
            :models="askModels"
            :default-label="askDefaultLabel"
            :loading="askModelsLoading"
            @open="ensureModels"
            :disabled="askLoading"
            size="sm"
          />
          <ModelPicker
            v-else-if="chatMode"
            v-model="chatModel"
            :models="askModels"
            :default-label="askDefaultLabel"
            :loading="askModelsLoading"
            @open="ensureModels"
            :disabled="chatSending"
            size="sm"
          />
          <button
            v-if="devMode"
            class="btn btn-primary btn-sm ha-go"
            type="button"
            :disabled="devStarting || !askText.trim() || !devWorkspaceId"
            @click="submitAsk"
          >
            <AppIcon v-if="devStarting" name="loader" :size="13" class="spin" />
            <AppIcon v-else name="terminal" :size="13" />
            {{ devStarting ? '启动中…' : '开始开发' }}
          </button>
          <button v-else class="btn btn-primary btn-sm ha-go" type="button" :disabled="(chatMode ? chatSending : askLoading) || !askText.trim()" @click="submitAsk">
            <AppIcon v-if="chatMode ? chatSending : askLoading" name="loader" :size="13" class="spin" />
            {{ askGoLabel }}
          </button>
        </div>
        <!-- `/` 指令菜单：输入框开头输入 / 快速切模式 -->
        <div v-if="slashItems.length" class="slash-menu">
          <button
            v-for="(c, i) in slashItems"
            :key="c.cmd"
            class="slash-item"
            :class="{ on: i === slashIndex }"
            type="button"
            @mousedown.prevent
            @mouseenter="slashIndex = i"
            @click="applySlashCommand(c.cmd)"
          >
            <AppIcon :name="c.icon" :size="13" />
            <span class="slash-cmd">/{{ c.cmd }}</span>
            <span class="slash-desc">{{ c.desc }}</span>
          </button>
        </div>
        </div>
        <div v-if="devMode" class="dev-mode-hint">
          <template v-if="devError">
            <span class="dev-hint-err"><AppIcon name="alert-triangle" :size="12" />{{ devError }}</span>
          </template>
          <template v-else-if="devProjectFirst && devProjectParse.state === 'unknown'">
            <span class="dev-hint-warn"><AppIcon name="alert-triangle" :size="12" />未找到工作区「{{ devProjectParse.name }}」，请检查工作区名，或从输入框内选择工作区</span>
          </template>
          <template v-else-if="devProjectFirst && (devProjectParse.state === 'empty' || devProjectParse.state === 'pending')">
            <AppIcon name="info" :size="12" /><span>输入「工作区名 + 空格 + 问题」，例如：mcp4j 修复分页越界</span>
          </template>
          <template v-else-if="devSelected">
            <AppIcon name="info" :size="12" />
            <span>将在 <code>{{ localDirOf(devSelected) }}</code> 用 Claude Code 执行，权限模式：<b :class="{ 'dev-hint-danger': devPermInfo?.danger }">{{ devPermInfo?.label }}</b>（{{ devPermInfo?.short }}）；启动后进入 Coding 工作区右侧的开发对话。</span>
          </template>
          <template v-else-if="!devWorkspacesLoading">
            <span class="dev-hint-err"><AppIcon name="alert-triangle" :size="12" />还没有本机可用的代码工作区，请先到「Coding 工作区」页登记</span>
          </template>
        </div>
        <div v-else-if="ticketMode" class="dev-mode-hint">
          <template v-if="ticketError">
            <span class="dev-hint-err"><AppIcon name="alert-triangle" :size="12" />{{ ticketError }}</span>
          </template>
          <template v-else-if="ticketProjectFirst && ticketProjectParse.state === 'unknown'">
            <span class="dev-hint-warn"><AppIcon name="alert-triangle" :size="12" />未找到项目「{{ ticketProjectParse.name }}」，请检查项目名，或从输入框内选择项目</span>
          </template>
          <template v-else-if="ticketProjectFirst && (ticketProjectParse.state === 'empty' || ticketProjectParse.state === 'pending')">
            <AppIcon name="info" :size="12" /><span>输入「项目名 + 空格 + 工单标题」，例如：金箔雲 供应商登录报错</span>
          </template>
          <template v-else>
            <AppIcon name="info" :size="12" />
            <span>回车直接创建工单（项目：<b>{{ ticketProject || '未指定' }}</b>，类型：需求）；需要填内容 / 处理人请</span>
            <button class="dev-menu-link" type="button" @click="goNewTicket">打开完整表单 →</button>
          </template>
        </div>
        <div v-else-if="noteMode" class="dev-mode-hint">
          <AppIcon name="info" :size="12" /><span>输入要记的内容，回车追加到今日收件箱（qihang-work/收件箱/YYYY-MM-DD.md）；也支持在速查框输入「记笔记：…」，或按 Ctrl+Shift+N 打开完整弹窗</span>
        </div>
        <div v-else-if="todoMode" class="dev-mode-hint">
          <AppIcon name="info" :size="12" /><span>输入待办标题，回车直接写入笔记库待办文件；也支持在速查框输入「记待办：…」</span>
        </div>
        <div v-else-if="workMode" class="dev-mode-hint">
          <AppIcon name="info" :size="12" /><span>输入事项标题，回车快速登记为工作项（目标、Markdown 图文可进工作项页补充）；也支持在速查框输入「事项：…」</span>
        </div>
        <div v-else-if="chatMode" class="dev-mode-hint">
          <template v-if="chatOptionParse.state === 'matched' && chatOptionParse.ws">
            <AppIcon name="info" :size="12" />
            <span>已识别上下文 <b>工作区 · {{ chatOptionParse.ws.name }}</b>，发送后创建新会话并进入对话页继续聊（只读查工作区历史与线索，不改代码）</span>
          </template>
          <template v-else-if="chatOptionParse.state === 'matched' && chatOptionParse.isNotes">
            <AppIcon name="info" :size="12" />
            <span>已识别上下文 <b>笔记库（默认）</b>，发送后创建新会话并进入对话页继续聊</span>
          </template>
          <template v-else-if="chatOptionFirst && (chatOptionParse.state === 'empty' || chatOptionParse.state === 'pending')">
            <AppIcon name="info" :size="12" />
            <span>输入「工作区名 / 笔记库 + 空格 + 问题」自动选择上下文（当前 <b>{{ chatSelectedWs ? '工作区 · ' + chatSelectedWs.name : '笔记库（默认）' }}</b>），例如：mcp4j 查一下登录报错历史</span>
          </template>
          <template v-else>
            <AppIcon name="info" :size="12" />
            <span>发送后创建新会话并进入对话页继续聊：当前上下文 <b>{{ chatSelectedWs ? '工作区 · ' + chatSelectedWs.name : '笔记库（默认）' }}</b>{{ chatSelectedWs ? '（只读查工作区历史与线索，不改代码）' : '' }}</span>
          </template>
        </div>
        <div v-else-if="findMode" class="dev-mode-hint">
          <AppIcon name="info" :size="12" /><span>仅本地检索笔记文件 / AI 会话 / 轮次定稿 / 工单，不调用 AI；也支持在速查框输入「找：关键词」</span>
        </div>
        <div v-if="askNotice" class="ask-notice" :class="{ error: askNoticeError }"><AppIcon :name="askNoticeError ? 'alert-triangle' : 'circle-check'" :size="14" /><span>{{ askNotice }}</span></div>

        <!-- 内联结果 -->
        <div v-if="askAsked" class="ask-result">
          <div class="ask-result-head">
            <span class="ask-q"><AppIcon name="search" :size="12" />{{ askSubmitted }}</span>
            <div class="ask-result-actions">
              <button v-if="askKind === 'ask'" class="tool-pill" type="button" title="把这个话题带进对话里继续追问" @click="continueInChat">
                <AppIcon name="message-square" :size="12" />在对话中继续
              </button>
              <button class="tool-pill" type="button" :title="askKind === 'find' ? '把同样的关键词交给 AI 速查（汇总并给出带来源的答案）' : '打开完整速查页（筛选范围、模型、更多结果）'" @click="openFullQuery">
                <AppIcon name="external-link" :size="12" />{{ askKind === 'find' ? '用 AI 速查' : '完整速查' }}
              </button>
              <button class="tool-icon" type="button" title="收起" @click="closeAskResult"><AppIcon name="x" :size="12" /></button>
            </div>
          </div>
          <div v-if="askLoading" class="ask-thinking">
            <AppIcon name="loader" :size="14" class="spin" />
            <span>{{ askKind === 'find' ? '正在本地检索笔记文件、AI 会话、定稿与工单…' : '正在检索笔记与 AI 会话，并汇总答案…' }}</span>
          </div>
          <template v-else>
            <div v-if="askError" class="ask-warn">
              <AppIcon name="alert-triangle" :size="13" />
              <span v-if="askKind === 'find'">本地检索失败：{{ askError }}</span>
              <span v-else>AI 汇总失败：{{ askError }}（下方为本地检索结果）</span>
            </div>
            <div v-if="askAnswer" class="ask-answer brief-md" @click="onAskAnswerClick" v-html="askAnswerHtml"></div>
            <div v-if="askRefs.length" class="ask-refs">
              <span class="ask-refs-label">来源</span>
              <button
                v-for="(r, i) in askRefs.slice(0, 8)"
                :key="i"
                class="ask-ref"
                type="button"
                :title="r.title || ''"
                @click="openSessionRef(r)"
              >
                S{{ i + 1 }} · {{ toolLabel(r.tool) }} · {{ r.title || '（无标题）' }}
              </button>
            </div>
            <div v-if="askHits.length" class="ask-hits">
              <button
                v-for="h in askHits"
                :key="h.key"
                class="ask-hit"
                type="button"
                :title="h.title"
                @click="openAskHit(h)"
              >
                <span class="ask-hit-tag" :class="'k-' + h.kind">{{ h.tag }}</span>
                <span class="ask-hit-main">
                  <span class="ask-hit-top">
                    <span class="ask-hit-title">{{ h.title }}</span>
                    <span v-if="h.sub" class="ask-hit-sub">{{ h.sub }}</span>
                  </span>
                  <span v-if="h.snippet" class="ask-hit-snippet">{{ h.snippet }}</span>
                </span>
                <AppIcon name="chevron-right" :size="12" />
              </button>
            </div>
            <div v-if="!askAnswer && !askError && !askHits.length" class="ask-empty">
              <AppIcon name="circle-help" :size="16" />
              <span v-if="askKind === 'find'">本地没有找到相关笔记文件、会话或工单。换个关键词再试，或点「用 AI 速查」。</span>
              <span v-else>没有找到直接相关的内容。换个说法再试，或点「在对话中继续」直接问。</span>
            </div>
          </template>
        </div>
      </section>

      <!-- ========== 快速入口：图标 + 角标数字 ========== -->
      <div class="today-stats" role="navigation" aria-label="快速入口">
        <button class="ts-chip" type="button" title="打开待办清单" @click="goTodos">
          <span class="ts-ic"><AppIcon name="list-checks" :size="15" /></span>
          <span class="ts-label">待办</span>
          <span class="ts-num" :class="{ zero: !todoStats.total }">{{ todoStats.total }}</span>
        </button>
        <button v-if="SHOW_TICKETS" class="ts-chip" type="button" title="打开工单列表" @click="goItemsTickets">
          <span class="ts-ic"><AppIcon name="clipboard-list" :size="15" /></span>
          <span class="ts-label">工单</span>
          <span class="ts-num" :class="{ zero: !openTicketsTotal }">{{ openTicketsTotal }}</span>
        </button>
        <button class="ts-chip" type="button" title="查看待审批操作" @click="goItemsApprovals">
          <span class="ts-ic" :class="{ danger: approvalsPending.length }"><AppIcon name="alert-triangle" :size="15" /></span>
          <span class="ts-label">审批</span>
          <span class="ts-num" :class="{ zero: !approvalsPending.length, danger: approvalsPending.length }">{{ approvalsPending.length }}</span>
        </button>
        <button class="ts-chip" type="button" :title="'笔记库：' + (stats.notesFileCount || 0) + ' 个文件' + (stats.todayModified ? ' · 今日更新 ' + stats.todayModified : '')" @click="openNotes">
          <span class="ts-ic"><AppIcon name="book-open" :size="15" /></span>
          <span class="ts-label">笔记</span>
          <span class="ts-num" :class="{ zero: !stats.notesFileCount }">{{ stats.notesFileCount }}</span>
        </button>
        <button class="ts-chip" type="button" :title="'AI 会话档案：' + (stats.radarSessions || 0) + ' 个会话'" @click="goSessions">
          <span class="ts-ic"><AppIcon name="message-square" :size="15" /></span>
          <span class="ts-label">会话</span>
          <span class="ts-num" :class="{ zero: !stats.radarSessions }">{{ stats.radarSessions }}</span>
        </button>
        <button class="ts-chip" type="button" :title="briefCountsTitle" @click="openBriefModal">
          <span class="ts-ic"><AppIcon name="history" :size="15" /></span>
          <span class="ts-label">昨日</span>
          <span class="ts-num" :class="{ zero: briefCounts && !briefCounts.total }">{{ briefCounts ? briefCounts.total : '…' }}</span>
        </button>
      </div>

      <!-- ========== 需要时再打开 ========== -->
      <footer class="today-more">
        <span class="tm-label">需要时再打开</span>
        <button class="tm-link" type="button" @click="goChatCenter"><AppIcon name="message-square" :size="13" />对话中心</button>
        <button v-if="SHOW_TICKETS" class="tm-link" type="button" @click="goItems"><AppIcon name="clipboard-list" :size="13" />工单与审批</button>
        <button class="tm-link" type="button" @click="goTodos"><AppIcon name="list-checks" :size="13" />待办清单</button>
        <button class="tm-link" type="button" @click="goWork"><AppIcon name="link" :size="13" />工作项</button>
        <button class="tm-link" type="button" @click="openNotes"><AppIcon name="book-open" :size="13" />笔记</button>
        <button class="tm-link" type="button" @click="goSessions"><AppIcon name="archive" :size="13" />档案</button>
        <button class="tm-link" type="button" @click="goKnowledge"><AppIcon name="radar" :size="13" />雷达</button>
        <button class="tm-link" type="button" @click="goProjects"><AppIcon name="folder" :size="13" />Coding 工作区</button>
        <button class="tm-link" type="button" @click="goFullQuery"><AppIcon name="search" :size="13" />完整速查</button>
      </footer>
      </div>

      <!-- ========== 昨日简报弹层 ========== -->
      <div v-if="briefModalOpen" class="home-modal-mask" @click.self="briefModalOpen = false">
        <div class="home-modal brief-modal" role="dialog" aria-modal="true" aria-label="昨天干了什么">
          <div class="card-head">
            <span class="card-icon icon-primary"><AppIcon name="history" :size="15" /></span>
            <div class="card-head-text">
              <h2 class="card-title">昨天干了什么</h2>
              <p class="card-sub">{{ briefMetaText }}</p>
            </div>
            <div class="card-tools">
              <button class="tool-pill" type="button" :disabled="briefLoading" title="查看历史简报（笔记库「日报/AI活动」目录）" @click="goBriefHistory">
                <AppIcon name="history" :size="12" />历史
              </button>
              <button class="tool-icon" type="button" :disabled="briefLoading" :title="briefLoading ? '生成中…' : '重新生成（覆盖落盘文件，不重推飞书）'" @click="regenBrief">
                <AppIcon name="refresh-cw" :size="12" :class="{ spin: briefLoading }" />
              </button>
              <button class="tool-icon" type="button" title="关闭" @click="briefModalOpen = false"><AppIcon name="x" :size="13" /></button>
            </div>
          </div>
          <div class="home-modal-body brief-modal-body">
            <div v-if="briefLoading && !briefMd" class="brief-body"><p>正在后台汇总昨日 AI 工具动态（按项目）、用户笔记、官网数据与外部消息，生成昨日简报…（首次约十几秒，不阻塞页面，可先做别的事）</p></div>
            <div v-else-if="briefMd" class="brief-body brief-md" v-html="briefHtml"></div>
            <div v-else-if="briefEmpty" class="brief-body"><p>昨天没有 AI 会话、用户笔记更新、官网数据或外部消息。开始工作后，明天早上这里会生成昨日简报。</p></div>
            <div v-else class="brief-body">
              <p v-for="(line, i) in briefLines" :key="i" v-html="line"></p>
            </div>
            <div v-if="briefError" class="brief-error">
              <div class="brief-error-msg">❌ 昨日简报生成失败：{{ briefError }}</div>
              <div class="brief-error-actions">
                <select v-model="briefModel" class="brief-model-select" :disabled="briefLoading" title="选择本次重试使用的大模型">
                  <option value="">默认{{ briefDefaultModelLabel || '（pi 默认模型）' }}</option>
                  <option v-for="m in briefModels" :key="m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}</option>
                </select>
                <button class="btn btn-sm btn-primary" type="button" :disabled="briefLoading" @click="regenBrief">{{ briefLoading ? '生成中…' : '用所选模型重试' }}</button>
              </div>
            </div>
          </div>
        </div>
      </div>

    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { marked } from 'marked';
import NotesGate from '@/components/NotesGate.vue';
import AppIcon from '@/components/AppIcon.vue';
import ModelPicker from '@/components/ModelPicker.vue';
import { renderMarkdown } from '@/utils/md-render';
import { openCommandPalette } from '@/composables/command-palette';
import { SHOW_TICKETS } from '@/composables/features';
import { CLAUDE_PERMISSION_MODES, loadDevPermissionMode, saveDevPermissionMode } from '@/composables/dev-permission';
import type { ClaudePermissionMode } from '@/composables/dev-permission';
import { toggleTheme, useTheme } from '@/composables/theme';
import { useAgentRunsStore } from '@/stores/agent-runs';

const API: any = window.electronAPI;
const route = useRoute();
const router = useRouter();
const agentRuns = useAgentRunsStore();
const theme = useTheme();
const isDark = computed(() => theme.value === 'dark');

const kbCount = ref(0);
const notesLoaded = ref(false);
const refreshing = ref(false);

const openNotes = () => router.push('/notes');
const openConfig = () => router.push('/config');
const goItems = () => router.push('/items');
const goItemsTickets = () => router.push({ path: '/items', query: { section: 'tickets' } });
const goItemsApprovals = () => router.push({ path: '/items', query: { section: 'approvals' } });
const goChatCenter = () => router.push('/chat');
const goKnowledge = () => router.push('/radar');
const goSessions = () => router.push('/knowledge/sessions');
const goProjects = () => router.push('/project');
const goWork = () => router.push('/work');
const goFullQuery = () => router.push('/query');
const goTodos = () => router.push('/todos');
const goNewTicket = () => router.push({ path: '/items', query: { action: 'new-ticket' } });
const goItemsReminders = goItems;

const stats = ref({
  fileCount: 0, notesFileCount: 0, chunkCount: 0, todayModified: 0, projectCount: 0, totalChats: 0, todoPending: 0, todoOverdue: 0, remindersActive: 0, radarSessions: 0, todayDataRecords: 0
});

const todayStr = ref('');
// ========== 页头日期与问候 ==========
const pageDateStr = computed(() => {
  const d = new Date();
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
});
const pageWeekStr = computed(() => {
  const w = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return w[new Date().getDay()];
});
const greeting = computed(() => {
  const h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 12) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
});
const tomorrowLabel = (() => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
})();

// ========== 引擎简报（由现有数据汇编，不额外调用 AI） ==========
const briefLines = computed<string[]>(() => []);

// ========== 昨日简报（AI 生成；失败时展示错误并可换模型重试） ==========
const briefMd = ref('');
const briefGeneratedAt = ref('');
const briefLoading = ref(false);
const briefEmpty = ref(false);
const briefError = ref('');
const BRIEF_MODEL_KEY = 'brief_model_pi';
const briefModel = ref(localStorage.getItem(BRIEF_MODEL_KEY) || '');
const briefModels = ref<any[]>([]);
const briefDefaultModel = ref('');
const briefDefaultModelLabel = computed(() => {
  if (!briefDefaultModel.value) return '';
  const hit = briefModels.value.find((m: any) => m.pattern === briefDefaultModel.value);
  return '（' + (hit ? hit.providerLabel + ' · ' + hit.name : briefDefaultModel.value) + '）';
});
const briefHtml = computed(() => {
  // 卡片标题已经是「昨天干了什么」，去掉 AI 简报自带的同义开头标题，避免重复
  const src = String(briefMd.value || '').replace(/^\s*#{1,3}\s*(?:昨天|昨日)[^\n]*\n+/, '');
  try { return marked.parse(src, { async: false }) as string; } catch { return src; }
});
const briefMetaText = computed(() => {
  if (briefLoading.value) return '生成中…';
  if (briefGeneratedAt.value) return `AI 生成的昨日回顾 · ${briefGeneratedAt.value}`;
  return 'AI 汇总昨日动态与待办，帮你快速回顾';
});

let modelsRequested = false;
// ========== 首页快速入口：昨日动态计数（不生成简报）+ 弹层开关 ==========
const briefCounts = ref<{ total: number; sessions: number; notes: number; tickets: number; external: number } | null>(null);
const briefCountsLoading = ref(false);
const briefModalOpen = ref(false);
const briefCountsTitle = computed(() => {
  const c = briefCounts.value;
  if (!c) return '查看昨日简报';
  return `昨日动态：AI 会话 ${c.sessions} · 笔记 ${c.notes} · 工单 ${c.tickets} · 外部消息 ${c.external}`;
});
async function loadBriefCounts(force = false) {
  if (briefCountsLoading.value && !force) return;
  briefCountsLoading.value = true;
  try {
    const r: any = await API.radar.briefCounts(force);
    if (r?.ok) briefCounts.value = {
      total: Number(r.total) || 0,
      sessions: Number(r.sessions) || 0,
      notes: Number(r.notes) || 0,
      tickets: Number(r.tickets) || 0,
      external: Number(r.external) || 0,
    };
  } catch { /* 保持上次结果 */ }
  finally { briefCountsLoading.value = false; }
}
function openBriefModal() {
  briefModalOpen.value = true;
  if (!briefMd.value && !briefLoading.value && !briefEmpty.value && !briefError.value) void loadBrief(false);
}

/** 模型列表懒加载：不在今天页首屏拉（pi SDK 冷加载会占住主进程），点开模型下拉或需要重试时再加载 */
function ensureModels(): Promise<void> {
  if (modelsRequested) return Promise.resolve();
  modelsRequested = true;
  return loadBriefModels();
}
async function loadBriefModels() {
  askModelsLoading.value = true;
  try {
    const [res, cfg] = await Promise.all([API.pi.models(), API.config.get()]);
    const list = (res?.models || []).filter((m: any) => m.pattern);
    briefModels.value = list;
    askModels.value = list;
    briefDefaultModel.value = String(cfg?.briefModel || '').trim() || String(res?.defaultPattern || '').trim();
    const defaultPattern = String(res?.defaultPattern || '').trim();
    const dm = list.find((m: any) => m.pattern === defaultPattern);
    askDefaultLabel.value = dm ? `${dm.providerLabel || dm.provider || ''} · ${dm.name}`.replace(/^ · /, '') : defaultPattern;
    const saved = localStorage.getItem(ASK_MODEL_KEY);
    if (saved && list.some((m: any) => m.pattern === saved)) askModel.value = saved;
  } catch {
    briefModels.value = [];
    askModels.value = [];
    modelsRequested = false;
  } finally {
    askModelsLoading.value = false;
  }
}

let briefPollTimer: number | undefined;
function stopBriefPoll() {
  if (briefPollTimer) { window.clearInterval(briefPollTimer); briefPollTimer = undefined; }
}
function applyBriefResult(r: any) {
  briefLoading.value = false;
  stopBriefPoll();
  if (r?.ok && r.brief) {
    briefMd.value = r.brief;
    briefGeneratedAt.value = r.generatedAt || '';
    briefEmpty.value = false;
    briefError.value = '';
    if (!r.fromCache) { if (briefModel.value) localStorage.setItem(BRIEF_MODEL_KEY, briefModel.value); else localStorage.removeItem(BRIEF_MODEL_KEY); }
  } else if (r?.ok && r.empty) {
    briefMd.value = '';
    briefGeneratedAt.value = '';
    briefEmpty.value = true;
    briefError.value = '';
  } else {
    briefError.value = r?.error || '未知错误';
    ensureModels();
  }
}
function startBriefPoll() {
  if (briefPollTimer) return;
  briefPollTimer = window.setInterval(async () => {
    try {
      const s: any = await API.radar.briefStatus();
      if (s?.pending || s?.running) return;
      if (s?.idle) { stopBriefPoll(); await loadBrief(false); return; }
      applyBriefResult(s);
    } catch { /* 主进程忙 / 旧版本无此接口：下一轮再试 */ }
  }, 2000);
}
function onBriefEvent(evt: any) {
  if (!evt || evt.type === 'started') return;
  if (evt.result) applyBriefResult(evt.result);
}
async function loadBrief(force = false) {
  if (briefLoading.value && !force) return;
  briefLoading.value = true;
  briefError.value = '';
  try {
    const r: any = await API.radar.brief(force, briefModel.value || undefined);
    if (r?.pending) {
      // 后台生成中：首页不等长请求，保持「生成中」提示并先做别的事，完成由事件推送 / 轮询回填
      if (briefLoading.value) startBriefPoll();
      return;
    }
    applyBriefResult(r);
  } catch (e: any) {
    stopBriefPoll();
    briefLoading.value = false;
    briefError.value = e?.message || String(e);
  }
}
function regenBrief() { ensureModels(); void loadBrief(true); }

/** 历史简报入口：跳笔记库默认库的昨日简报文件，文件树里可浏览「日报/AI活动」全部历史 */
async function goBriefHistory() {
  try {
    const libs = (await API.kb.list()) || [];
    const lib = libs.find((l: any) => l.isDefault) || libs[0];
    if (!lib) return;
    const y = new Date();
    y.setDate(y.getDate() - 1);
    const key = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
    router.push({ path: '/notes', query: { lib: String(lib.id), file: '日报/AI活动/' + key + '.md' } });
  } catch { /* 忽略 */ }
}

// ========== 未处理工单（非「待办」类型、未完结） ==========
const openTickets = ref<any[]>([]);
const openTicketsTotal = ref(0);

function ticketPromiseInfo(p: string): { label: string; urgent: boolean } | null {
  const s = String(p || '').trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { label: s.slice(0, 10), urgent: false };
  const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diff = Math.round((due - today) / 86_400_000);
  const md = `${m[2]}-${m[3]}`;
  if (diff < 0) return { label: `${md} 已逾期`, urgent: true };
  if (diff === 0) return { label: `${md} 今天`, urgent: true };
  if (diff === 1) return { label: `${md} 明天`, urgent: false };
  return { label: md, urgent: false };
}

const TOOL_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code', codex: 'Codex', trae: 'Trae', opencode: 'OpenCode',
  qoder: 'Qoder', zcode: 'ZCode', dsh: 'DSH', pi: 'Pi',
  mcode: 'MiniMax Code', autoclaw: 'AutoClaw', stepcode: 'StepCode',
};
function toolLabel(tool: string): string {
  return TOOL_LABELS[String(tool || '')] || String(tool || 'AI');
}
function openAiSession(s: any) {
  router.push({ path: `/radar/session/${encodeURIComponent(s.tool)}/${encodeURIComponent(s.sessionId)}` });
}
function openSessionRef(r: any) {
  if (r?.tool && r?.sessionId) openAiSession(r);
}
// ========== 审批（待你审批的权限请求） ==========
const approvalsPending = ref<ApprovalRequest[]>([]);
async function loadApprovals() {
  try {
    const p = await API.approver.pending();
    approvalsPending.value = Array.isArray(p) ? p : [];
  } catch { approvalsPending.value = []; }
}
let approvalDebounce: number | undefined;
function onApprovalEvent(e: any) {
  const t = String(e?.type || '');
  if (!t.startsWith('approval.') && !t.startsWith('dev.')) return;
  if (approvalDebounce) window.clearTimeout(approvalDebounce);
  approvalDebounce = window.setTimeout(() => { approvalDebounce = undefined; void loadApprovals(); }, 250);
}

// ========== 待办统计（唯一来源：笔记库 md 复选框，经 digest 缓存） ==========
// 不阻塞首屏：先读上次缓存立即展示，再在后台刷新（不 await）；今天页本身不等待笔记库扫描
const TODO_STATS_KEY = 'today_todo_stats_v1';
function readTodoStatsCache(): number | null {
  try {
    const raw = localStorage.getItem(TODO_STATS_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return Number.isFinite(Number(obj?.note)) ? Number(obj.note) : null;
  } catch { return null; }
}
function writeTodoStatsCache(note: number) {
  try { localStorage.setItem(TODO_STATS_KEY, JSON.stringify({ note, at: Date.now() })); } catch {}
}
const noteTodoCount = ref<number | null>(readTodoStatsCache());
const noteTodoLoading = ref(false);
async function loadTodoStatsSilent() {
  if (noteTodoLoading.value) return;
  noteTodoLoading.value = true;
  try {
    const d: any = await API.noteDigest.extract(false);
    const pending = Array.isArray(d?.todayTodos)
      ? d.todayTodos.length
      : (d?.todos || []).filter((t: any) => !t.done).length;
    noteTodoCount.value = pending;
    writeTodoStatsCache(pending);
  } catch { /* 保持缓存值 */ }
  finally { noteTodoLoading.value = false; }
}
const todoStats = computed(() => {
  const note = noteTodoCount.value ?? 0;
  return { note, total: note };
});

const focusSummary = computed(() => {
  const parts: string[] = [];
  if (approvalsPending.value.length) parts.push(`${approvalsPending.value.length} 个审批待处理`);
  if (agentRuns.runningCount) parts.push(`${agentRuns.runningCount} 个智能体在跑`);
  const urgent = SHOW_TICKETS ? openTickets.value.filter((t) => t.promiseUrgent).length : 0;
  if (urgent) parts.push(`${urgent} 个工单临期`);
  if (todoStats.value.total) parts.push(`${todoStats.value.total} 项待办`);
  return parts.length ? parts.join(' · ') : '暂无紧要事项';
});

// ========== 统一输入：速查 / 新对话 / 记待办 / 建工单 / coding / 找资料 ==========
type AskMode = 'ask' | 'chat' | 'note' | 'todo' | 'dev' | 'ticket' | 'work' | 'find';
type SlashCmd = 'new' | 'coding' | 'find' | 'ticket' | 'note' | 'todo' | 'work';
const SLASH_COMMANDS: { cmd: SlashCmd; icon: string; desc: string }[] = [
  { cmd: 'new', icon: 'message-square', desc: '新对话（可继续输入内容）' },
  { cmd: 'coding', icon: 'terminal', desc: '工作区名 + 空格 + 问题，用 Claude Code 开工' },
  { cmd: 'find', icon: 'search', desc: '本地查找笔记文件 / 资料 / 会话 / 工单' },
  { cmd: 'ticket', icon: 'clipboard-list', desc: '项目名 + 空格 + 标题，快速创建工单' },
  { cmd: 'note', icon: 'square-pen', desc: '记一条笔记（追加到今日收件箱）' },
  { cmd: 'todo', icon: 'check-square', desc: '记一条笔记待办' },
  { cmd: 'work', icon: 'link', desc: '登记事项：快速建一个工作项（标题）' },
];
const askInput = ref<HTMLInputElement | null>(null);
const askText = ref('');
const askFocused = ref(false);
const askAsked = ref(false);
const askLoading = ref(false);
// 与速查页一致：还没有提交结果时，输入区在页面中垂直居中
const homeIdle = computed(() => !askAsked.value && !askLoading.value);
const askSubmitted = ref('');
const askAnswer = ref('');
const askRefs = ref<any[]>([]);
const askHits = ref<any[]>([]);
const askError = ref('');
const askNotice = ref('');
const askNoticeError = ref(false);
const askMode = ref<AskMode>('ask');
const slashIndex = ref(0);
const devProjectFirst = ref(false);
const chatOptionFirst = ref(false);
const ticketProjectFirst = ref(false);
const ticketError = ref('');
const slashItems = computed(() => {
  if (askMode.value !== 'ask') return [];
  const m = askText.value.match(/^\/([^\s]*)$/);
  if (!m) return [];
  const q = m[1].toLowerCase();
  return SLASH_COMMANDS.filter((c) => (SHOW_TICKETS || c.cmd !== 'ticket') && c.cmd.startsWith(q));
});
const askKind = ref<'ask' | 'find'>('ask');
const devMode = computed(() => askMode.value === 'dev');
const chatMode = computed(() => askMode.value === 'chat');
const noteMode = computed(() => askMode.value === 'note');
const todoMode = computed(() => askMode.value === 'todo');
const ticketMode = computed(() => askMode.value === 'ticket');
const workMode = computed(() => askMode.value === 'work');
const findMode = computed(() => askMode.value === 'find');
// 新对话（内联）：上下文（笔记库 / 项目工作区）+ 模型 + 内容，发送后创建会话并进入对话页继续聊
const CHAT_MODEL_KEY = 'chat_home_model_pi';
const chatModel = ref(localStorage.getItem(CHAT_MODEL_KEY) || '');
watch(chatModel, (v) => {
  try {
    if (v) localStorage.setItem(CHAT_MODEL_KEY, v);
    else localStorage.removeItem(CHAT_MODEL_KEY);
  } catch { /* ignore */ }
});
const chatWorkspaceId = ref<number | null>(null);
const chatWsOpen = ref(false);
const chatWsWrap = ref<HTMLElement | null>(null);
const chatSending = ref(false);
const chatSelectedWs = computed(() => devLocalWorkspaces.value.find((w: any) => Number(w.id) === Number(chatWorkspaceId.value)) || null);
/** 新对话：文本开头按「项目名 / 笔记库 + 空格 + 问题」实时识别上下文（仅解析已知选项，未命中时按普通内容处理） */
const chatOptionParse = computed<{ state: 'empty' | 'pending' | 'matched'; ws?: any; rest?: string; isNotes?: boolean }>(() => {
  if (!chatMode.value || !chatOptionFirst.value) return { state: 'empty' };
  const s = askText.value.replace(/^\s+/, '').replace(/^@/, '');
  if (!s) return { state: 'empty' };
  const hit = matchLeadingWorkspace(s, devLocalWorkspaces.value);
  if (hit) return { state: 'matched', ws: hit.ws, rest: hit.rest };
  const nm = s.match(/^(?:笔记库|知识库|默认)(?:\s+([\s\S]*))?$/);
  if (nm) return { state: 'matched', isNotes: true, rest: String(nm[1] || '').trim() };
  return { state: 'pending' };
});
watch(chatOptionParse, (p) => {
  if (!p || p.state !== 'matched') return;
  const id = p.ws ? Number(p.ws.id) : null;
  if (chatWorkspaceId.value !== id) chatWorkspaceId.value = id;
});
const TICKET_TYPE_FIXED = '需求';
const TICKET_PROJECTS_FALLBACK = ['金箔雲'];
const TICKET_PROJECT_KEY = 'today_ticket_project';
const ticketProjects = ref<string[]>([...TICKET_PROJECTS_FALLBACK]);
const ticketProject = ref(localStorage.getItem(TICKET_PROJECT_KEY) || '');
const ticketProjOpen = ref(false);
const ticketProjWrap = ref<HTMLElement | null>(null);
let ticketProjectsLoaded = false;
/** 建工单：文本开头按「项目名 + 空格 + 标题」实时识别工单项目 */
const ticketProjectParse = computed<{ state: 'empty' | 'pending' | 'unknown' | 'matched'; name?: string; value?: string; rest?: string }>(() => {
  if (!ticketMode.value || !ticketProjectFirst.value) return { state: 'empty' };
  const s = askText.value.replace(/^\s+/, '');
  if (!s) return { state: 'empty' };
  const hit = matchLeadingOption(s, ticketProjects.value);
  if (hit) return { state: 'matched', value: hit.value, rest: hit.rest };
  const bare = s.replace(/^@/, '');
  const sp = bare.search(/\s/);
  if (sp > 0) return { state: 'unknown', name: bare.slice(0, sp) };
  return { state: 'pending' };
});
watch(ticketProjectParse, (p) => {
  if (!p || p.state !== 'matched' || !p.value) return;
  if (ticketProject.value !== p.value) ticketProject.value = p.value;
});
watch(ticketProject, (v) => {
  try {
    if (v) localStorage.setItem(TICKET_PROJECT_KEY, v);
    else localStorage.removeItem(TICKET_PROJECT_KEY);
  } catch { /* ignore */ }
});
const askModeMeta = computed(() => {
  switch (askMode.value) {
    case 'chat':
      return { icon: 'message-square', title: '新对话', sub: '输入「工作区名 / 笔记库 + 空格 + 问题」实时识别上下文与模型，Enter 发送；发送后进入对话页继续聊' };
    case 'dev':
      return { icon: 'terminal', title: 'coding', sub: '输入「工作区名 + 空格 + 问题」实时匹配工作区并由 Claude Code 开工（也支持「@工作区名 任务」）；也可在输入框内选好工作区后直接输入任务正文' };
    case 'note':
      return { icon: 'square-pen', title: '记笔记', sub: '输入内容回车追加到今日收件箱（qihang-work/收件箱/YYYY-MM-DD.md），不用再写前缀；也支持在速查框输入「记笔记：…」' };
    case 'todo':
      return { icon: 'check-square', title: '记待办', sub: '输入标题回车写入笔记库待办文件（- [ ] 标题），不用再写前缀；也支持在速查框输入「记待办：…」' };
    case 'work':
      return { icon: 'link', title: '登记事项', sub: '输入事项标题回车快速登记为工作项（目标、Markdown 图文可进工作项页补充），不用再写前缀；也支持在速查框输入「事项：…」' };
    case 'ticket':
      return { icon: 'clipboard-list', title: '快速建工单', sub: '输入「项目名 + 空格 + 工单标题」实时匹配项目，回车直接创建（类型默认需求）；也可在输入框内选好项目后直接输入标题' };
    case 'find':
      return { icon: 'search', title: '找资料', sub: '仅本地检索笔记文件 / AI 会话 / 轮次定稿 / 工单，不调用 AI；也支持在速查框输入「找：关键词」' };
    default:
      return { icon: 'sparkles', title: '想做点什么？', sub: SHOW_TICKETS ? '一句话速查并给出带来源的 AI 总结；也可输入 / 快速切模式（/new、/coding、/find、/ticket、/work、/note、/todo），或直接输入「记笔记：…」「记待办：…」「事项：…」「coding：…」等命令前缀' : '一句话速查并给出带来源的 AI 总结；也可输入 / 快速切模式（/new、/coding、/find、/work、/note、/todo），或直接输入「记笔记：…」「记待办：…」「事项：…」「coding：…」等命令前缀' };
  }
});
const askModeIcon = computed(() => askModeMeta.value.icon);
const askModeTitle = computed(() => askModeMeta.value.title);
const askModeSub = computed(() => askModeMeta.value.sub);
const askModeBoxIcon = computed(() => {
  if (askMode.value === 'dev') return 'terminal';
  if (askMode.value === 'chat') return 'message-square';
  if (askMode.value === 'note') return 'square-pen';
  if (askMode.value === 'todo') return 'check-square';
  if (askMode.value === 'ticket') return 'clipboard-list';
  if (askMode.value === 'work') return 'link';
  return 'search';
});
const askPlaceholder = computed(() => {
  switch (askMode.value) {
    case 'chat':
      return chatOptionFirst.value
        ? '工作区名 / 笔记库 + 空格 + 问题，例如：mcp4j 查一下登录报错历史'
        : (chatSelectedWs.value
          ? `在工作区「${chatSelectedWs.value.name || '工作区'}」里查历史 / 理线索（只读，不改代码），Enter 发送…`
          : '向笔记库提问，或描述想查的内容，Enter 发送…');
    case 'dev': return devProjectFirst.value ? '工作区名 + 空格 + 问题，例如：mcp4j 修复分页越界' : '输入要开发的任务正文，例如：修复供应商列表分页越界并补上单测';
    case 'note': return '输入要记的内容，例如：供应商报价先按旧版走，明天再确认';
    case 'todo': return '输入待办标题，例如：给孟总回电话';
    case 'work': return '输入事项标题，例如：修复供应商登录异常';
    case 'ticket': return ticketProjectFirst.value ? '项目名 + 空格 + 工单标题，例如：金箔雲 供应商登录报错' : '输入工单标题，例如：供应商登录页报错';
    case 'find': return '输入关键词，查找笔记文件 / AI 会话 / 工单，例如：报销流程';
    default: return '例如：昨天做了什么 / 输入 / 快速切模式（/coding 工作区名 问题、/todo）';
  }
});
const askGoLabel = computed(() => {
  if (askMode.value === 'chat') return chatSending.value ? '发送中…' : '发送';
  if (askLoading.value) return '处理中…';
  switch (askMode.value) {
    case 'dev': return '开始开发';
    case 'note': return '记笔记';
    case 'todo': return '记待办';
    case 'work': return '登记事项';
    case 'ticket': return '建工单';
    case 'find': return '查找';
    default: return '开始';
  }
});
let noticeTimer: number | undefined;

// 统一输入的 AI 模型选择：记住上次选择，默认跟随 pi 默认模型
const ASK_MODEL_KEY = 'today_ask_model_pi';
const askModel = ref(localStorage.getItem(ASK_MODEL_KEY) || '');
const askModels = ref<any[]>([]);
const askDefaultLabel = ref('');
const askModelsLoading = ref(false);
watch(askModel, (v) => {
  try {
    if (v) localStorage.setItem(ASK_MODEL_KEY, v);
    else localStorage.removeItem(ASK_MODEL_KEY);
  } catch { /* ignore */ }
});

// coding（原「直接开发」）：借鉴飞书 /开发——输入框内「项目: [下拉，默认最近使用] + 任务正文」，Enter 即用 Claude Code 开工
const DEV_PROJECT_KEY = 'today_dev_project';
const devWorkspaces = ref<any[]>([]);
const devWorkspacesLoading = ref(false);
const devWorkspaceId = ref<number | null>(null);
const devProjOpen = ref(false);
const devProjWrap = ref<HTMLElement | null>(null);
const devStarting = ref(false);
const devError = ref('');
const devPermMode = ref<ClaudePermissionMode>(loadDevPermissionMode());
const devPermOpen = ref(false);
const devPermWrap = ref<HTMLElement | null>(null);
const devPermInfo = computed(() => CLAUDE_PERMISSION_MODES.find((m) => m.value === devPermMode.value));
const devLocalWorkspaces = computed(() => devWorkspaces.value.filter((w: any) => !!localDirOf(w)));
const devSelected = computed(() => devLocalWorkspaces.value.find((w: any) => Number(w.id) === devWorkspaceId.value) || null);
/** `/coding` 流程：正文按「项目名 + 空格 + 问题」解析，实时匹配工作区（名称 / 别名，支持带空格项目名的最长匹配） */
const devProjectParse = computed<{ state: 'empty' | 'pending' | 'unknown' | 'matched'; name?: string; ws?: any; prompt?: string }>(() => {
  if (!devMode.value || !devProjectFirst.value) return { state: 'empty' };
  const s = askText.value.replace(/^\s+/, '');
  if (!s) return { state: 'empty' };
  const lower = s.toLowerCase();
  let best: { ws: any; len: number } | null = null;
  for (const w of devLocalWorkspaces.value) {
    const names = [w?.name, ...(Array.isArray(w?.aliases) ? w.aliases : [])]
      .map((x: any) => String(x || '').trim()).filter(Boolean);
    for (const nm of names) {
      const n = nm.toLowerCase();
      if (lower === n) {
        if (!best || n.length > best.len) best = { ws: w, len: n.length };
      } else if (lower.startsWith(n) && s.length > n.length && /\s/.test(s.charAt(n.length))) {
        if (!best || n.length > best.len) best = { ws: w, len: n.length };
      }
    }
  }
  if (best) return { state: 'matched', ws: best.ws, prompt: s.slice(best.len).trim() };
  const sp = s.search(/\s/);
  if (sp > 0) return { state: 'unknown', name: s.slice(0, sp) };
  return { state: 'pending' };
});
watch(devProjectParse, (p) => {
  if (!p || p.state !== 'matched' || !p.ws) return;
  const id = Number(p.ws.id);
  if (devWorkspaceId.value !== id) {
    devWorkspaceId.value = id;
    try { localStorage.setItem(DEV_PROJECT_KEY, String(id)); } catch { /* ignore */ }
  }
});
watch(() => slashItems.value.map((c) => c.cmd).join(','), () => { slashIndex.value = 0; });
// 速查模式下的 `/` 指令：输入 `/coding `（指令 + 空格）即自动切到对应模式，剩余内容带入正文
watch(askText, (raw) => {
  if (devError.value) devError.value = '';
  if (ticketError.value) ticketError.value = '';
  if (askMode.value !== 'ask') { slashIndex.value = 0; return; }
  const m = raw.match(/^\/(\S+)\s+([\s\S]*)$/);
  if (!m) return;
  const hit = SLASH_COMMANDS.find((c) => c.cmd === m[1].toLowerCase());
  if (hit) applySlashCommand(hit.cmd, m[2]);
});

function localDirOf(w: any): string {
  const arr = Array.isArray(w?.localDirs) ? w.localDirs : [];
  return String(arr[0] || '').trim();
}

/** 读取本机可用的代码项目（按最近活跃倒序）；默认选中上次用过的，否则最近使用（lastAt 最大）的那个 */
async function loadDevWorkspaces() {
  if (devWorkspacesLoading.value) return;
  devWorkspacesLoading.value = true;
  try {
    const res: any = await API.project.workspaces();
    const list = Array.isArray(res?.workspaces) ? res.workspaces : (Array.isArray(res) ? res : []);
    const locals = list
      .filter((w: any) => !!localDirOf(w))
      .sort((a: any, b: any) => Number(b.lastAt || 0) - Number(a.lastAt || 0));
    devWorkspaces.value = locals;
    if (!devWorkspaceId.value || !locals.some((w: any) => Number(w.id) === devWorkspaceId.value)) {
      let saved = 0;
      try { saved = Number(localStorage.getItem(DEV_PROJECT_KEY) || 0); } catch {}
      if (saved && locals.some((w: any) => Number(w.id) === saved)) devWorkspaceId.value = saved;
      else devWorkspaceId.value = locals.length ? Number(locals[0].id) : null;
    }
  } catch {
    devWorkspaces.value = [];
  } finally {
    devWorkspacesLoading.value = false;
  }
}

function focusAskInput() {
  nextTick(() => {
    const el = askInput.value;
    if (!el) return;
    el.focus();
    try { const len = askText.value.length; el.setSelectionRange(len, len); } catch { /* ignore */ }
  });
}

/** 文本开头匹配工作区名称 / 别名（支持 `@项目名` 与「项目名 + 空格 + 内容」，项目名带空格时最长匹配） */
function matchLeadingWorkspace(raw: string, list: any[]): { ws: any; rest: string } | null {
  const trimmed = String(raw || '').replace(/^\s+/, '');
  const s = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  if (!s) return null;
  const lower = s.toLowerCase();
  let best: { ws: any; len: number } | null = null;
  for (const w of (list || [])) {
    const names = [w?.name, ...(Array.isArray(w?.aliases) ? w.aliases : [])]
      .map((x: any) => String(x || '').trim()).filter(Boolean);
    for (const nm of names) {
      const n = nm.toLowerCase();
      if (lower === n) {
        if (!best || n.length > best.len) best = { ws: w, len: n.length };
      } else if (lower.startsWith(n) && s.length > n.length && /\s/.test(s.charAt(n.length))) {
        if (!best || n.length > best.len) best = { ws: w, len: n.length };
      }
    }
  }
  if (!best) return null;
  return { ws: best.ws, rest: s.slice(best.len).replace(/^\s+/, '').trim() };
}

/** 文本开头匹配枚举选项（如工单项目）：支持「选项 + 空格 + 其余内容」 */
function matchLeadingOption(raw: string, options: string[]): { value: string; rest: string } | null {
  const trimmed = String(raw || '').replace(/^\s+/, '');
  const s = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
  if (!s) return null;
  const lower = s.toLowerCase();
  const sorted = [...(options || [])].map((x) => String(x || '').trim()).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const opt of sorted) {
    const n = opt.toLowerCase();
    if (lower === n) return { value: opt, rest: '' };
    if (lower.startsWith(n) && s.length > n.length && /\s/.test(s.charAt(n.length))) {
      return { value: opt, rest: s.slice(opt.length).replace(/^\s+/, '').trim() };
    }
  }
  return null;
}

/** 解析「coding / 直接开发 / 开发：」命令前缀；返回 null = 不是该命令，'' = 只有命令词 */
function matchDevCommand(raw: string): string | null {
  const s = raw.trim();
  let m = s.match(/^(?:coding|直接开发|快速开发|项目开发)(?:\s*[:：]\s*|\s+)([\s\S]*)$/i);
  if (m) return m[1].trim();
  m = s.match(/^开发\s*[:：]\s*([\s\S]*)$/);
  if (m) return m[1].trim();
  if (/^(?:coding|直接开发|项目开发)$/i.test(s)) return '';
  return null;
}
function matchChatCommand(raw: string): string | null {
  const s = raw.trim();
  const m = s.match(/^(?:新对话|新开对话|开新对话|开一个新对话)\s*[:：]\s*([\s\S]*)$/);
  if (m) return m[1].trim();
  if (/^(?:新对话|新开对话|开新对话)$/.test(s)) return '';
  return null;
}
function matchNoteCommand(raw: string): string | null {
  const m = raw.trim().match(/^(?:记笔记|记一条笔记|记个笔记|速记|随手记|笔记)\s*[:：]\s*([\s\S]+)$/);
  return m ? m[1].trim() : null;
}
function matchTodoCommand(raw: string): string | null {
  const m = raw.trim().match(/^(?:记待办|记个待办|添加待办|待办)\s*[:：]\s*([\s\S]+)$/);
  return m ? m[1].trim() : null;
}
function matchWorkCommand(raw: string): string | null {
  const m = raw.trim().match(/^(?:登记事项|记事项|新建事项|登记工作项|记工作项|事项|工作项)\s*[:：]\s*([\s\S]+)$/);
  return m ? m[1].trim() : null;
}
function matchTicketCommand(raw: string): string | null {
  if (!SHOW_TICKETS) return null;
  const m = raw.trim().match(/^(?:建工单|新建工单|提工单|工单)\s*[:：]\s*([\s\S]+)$/);
  return m ? m[1].trim() : null;
}
function matchFindCommand(raw: string): string | null {
  const m = raw.trim().match(/^(?:找资料|找笔记|找文件|查资料|查笔记|查找|找|查)\s*[:：]\s*([\s\S]+)$/);
  return m ? m[1].trim() : null;
}
function parseTicketInput(raw: string): { title: string; type: string } {
  return { type: TICKET_TYPE_FIXED, title: raw.trim() };
}
async function ensureTicketProjects() {
  if (ticketProjectsLoaded) return;
  ticketProjectsLoaded = true;
  try {
    const schema: any = await API?.ticket?.settings?.get?.();
    const opts = (schema?.projectOptions || []).map((x: any) => String(x || '').trim()).filter(Boolean);
    if (opts.length) {
      ticketProjects.value = opts;
      if (!opts.includes(ticketProject.value)) ticketProject.value = opts[0];
    }
  } catch { ticketProjectsLoaded = false; }
}

function resetAskFeedback() {
  askNotice.value = '';
  askNoticeError.value = false;
  devError.value = '';
  ticketError.value = '';
  askError.value = '';
  devProjOpen.value = false;
  devPermOpen.value = false;
  ticketProjOpen.value = false;
  chatWsOpen.value = false;
  chatOptionFirst.value = false;
  ticketProjectFirst.value = false;
}

function enterChatMode(prefill = '', optionFirst = true) {
  if (chatSending.value) return;
  resetAskFeedback();
  askAsked.value = false;
  askMode.value = 'chat';
  chatOptionFirst.value = optionFirst;
  askText.value = prefill.trim();
  // 实时解析「项目名 / 笔记库 + 空格 + 问题」依赖项目工作区列表
  void loadDevWorkspaces();
  void ensureModels().then(() => {
    if (chatModel.value) return;
    const saved = localStorage.getItem(CHAT_MODEL_KEY);
    if (saved && askModels.value.some((m: any) => m.pattern === saved)) {
      chatModel.value = saved;
      return;
    }
    const first = askModels.value.find((m: any) => m.configured);
    if (first) chatModel.value = first.pattern;
  });
  focusAskInput();
}

function exitChatMode() {
  if (chatSending.value) return;
  askMode.value = 'ask';
  chatWsOpen.value = false;
  chatSending.value = false;
  chatOptionFirst.value = false;
  askText.value = '';
  askNotice.value = '';
}

function enterDevMode(prefill = '', projectFirst = false) {
  resetAskFeedback();
  askAsked.value = false;
  askMode.value = 'dev';
  devProjectFirst.value = projectFirst;
  askText.value = prefill.trim();
  void loadDevWorkspaces().then(() => {
    // 主动切到 coding（非 `/coding` 实时流程）时，识别文本开头的项目名并选中、剥离项目名前缀
    if (askMode.value !== 'dev' || devProjectFirst.value) return;
    const hit = matchLeadingWorkspace(askText.value, devLocalWorkspaces.value);
    if (hit) {
      devWorkspaceId.value = Number(hit.ws.id);
      try { localStorage.setItem(DEV_PROJECT_KEY, String(hit.ws.id)); } catch { /* ignore */ }
      askText.value = hit.rest;
    }
    focusAskInput();
  });
  focusAskInput();
}

function exitDevMode() {
  if (devStarting.value) return;
  askMode.value = 'ask';
  devProjOpen.value = false;
  devPermOpen.value = false;
  devProjectFirst.value = false;
  devError.value = '';
  askText.value = '';
  askNotice.value = '';
  slashIndex.value = 0;
}

/** 应用 `/` 指令：切换到对应模式并把指令后的正文带入（coding 进入「项目名 + 空格 + 问题」流程） */
function applySlashCommand(cmd: SlashCmd, body = '') {
  if (cmd === 'ticket' && !SHOW_TICKETS) return;
  const text = String(body || '').replace(/^\s+/, '');
  slashIndex.value = 0;
  if (cmd === 'coding') {
    enterDevMode(text, true);
    focusAskInput();
    return;
  }
  if (cmd === 'new') { enterChatMode(text, true); return; }
  resetAskFeedback();
  const map: Record<'find' | 'ticket' | 'note' | 'todo' | 'work', AskMode> = { find: 'find', ticket: 'ticket', note: 'note', todo: 'todo', work: 'work' };
  askMode.value = map[cmd];
  askText.value = text;
  if (cmd === 'ticket') { ticketProjectFirst.value = true; void ensureTicketProjects(); }
  focusAskInput();
}

/** 清空输入框只清空文本，不改变当前模式；要退出模式请再点一次当前模式页签或按 Esc */
function clearAskText() {
  askText.value = '';
  askNotice.value = '';
  askNoticeError.value = false;
  focusAskInput();
}

/** 用户手动编辑：删除文本不再自动切换模式 */
function onAskUserInput() {
  if (askNotice.value) {
    askNotice.value = '';
    askNoticeError.value = false;
  }
}

function onAskKeydown(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (slashItems.value.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); slashIndex.value = (slashIndex.value + 1) % slashItems.value.length; return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); slashIndex.value = (slashIndex.value - 1 + slashItems.value.length) % slashItems.value.length; return; }
    if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      const c = slashItems.value[slashIndex.value];
      if (c) applySlashCommand(c.cmd);
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); askText.value = ''; slashIndex.value = 0; return; }
  }
  if (e.key === 'Enter') { e.preventDefault(); void submitAsk(); return; }
  if (e.key === 'Escape') onAskEsc();
}
function onAskEsc() {
  if (devMode.value) { exitDevMode(); return; }
  if (chatMode.value) { exitChatMode(); return; }
  if (askMode.value !== 'ask') {
    resetAskFeedback();
    askMode.value = 'ask';
    focusAskInput();
  }
}

/** 切换输入模式；会把当前输入里的命令前缀剥离/带入对应模式 */
function switchMode(mode: AskMode) {
  if (askMode.value === 'dev' && devStarting.value) return;
  if (askMode.value === 'chat' && chatSending.value) return;
  const raw = askText.value.trim();
  const cmdMap: Record<AskMode, string | null> = {
    ask: null,
    chat: matchChatCommand(raw),
    dev: matchDevCommand(raw),
    note: matchNoteCommand(raw),
    todo: matchTodoCommand(raw),
    ticket: matchTicketCommand(raw),
    work: matchWorkCommand(raw),
    find: matchFindCommand(raw),
  };
  const anyCmd = Object.values(cmdMap).some((v) => v !== null);
  if (mode === 'ask') {
    resetAskFeedback();
    askMode.value = 'ask';
    if (anyCmd) askText.value = '';
    focusAskInput();
    return;
  }
  const prefill = cmdMap[mode] !== null ? String(cmdMap[mode]) : (anyCmd ? '' : raw);
  if (mode === 'chat') { enterChatMode(prefill, true); return; }
  // 主动切到 coding：进入与 `/coding` 相同的「项目名 + 空格 + 问题」实时识别流程
  if (mode === 'dev') { enterDevMode(prefill, true); return; }
  resetAskFeedback();
  askMode.value = mode;
  askText.value = prefill;
  // 主动切到建工单：进入与 `/ticket` 相同的「项目名 + 空格 + 标题」实时识别流程
  if (mode === 'ticket') { ticketProjectFirst.value = true; void ensureTicketProjects(); }
  focusAskInput();
}

function pickDevProject(w: any) {
  devWorkspaceId.value = Number(w.id);
  devProjOpen.value = false;
  devProjectFirst.value = false;
  devError.value = '';
  try { localStorage.setItem(DEV_PROJECT_KEY, String(w.id)); } catch { /* ignore */ }
  focusAskInput();
}

function pickDevPerm(mode: ClaudePermissionMode) {
  devPermMode.value = mode;
  saveDevPermissionMode(mode);
  devPermOpen.value = false;
  focusAskInput();
}

function pickTicketProject(p: string) {
  ticketProject.value = p;
  ticketProjectFirst.value = false;
  ticketError.value = '';
  ticketProjOpen.value = false;
  focusAskInput();
}

/** 模式页签：切到对应模式；再次点击当前非速查模式则清空模式回到「速查」 */
function selectMode(mode: AskMode) {
  if (askMode.value === mode) {
    if (mode === 'ask') { focusAskInput(); return; }
    if (chatSending.value || devStarting.value) return;
    resetAskFeedback();
    askMode.value = 'ask';
    devProjectFirst.value = false;
    chatOptionFirst.value = false;
    ticketProjectFirst.value = false;
    slashIndex.value = 0;
    focusAskInput();
    return;
  }
  switchMode(mode);
}

/** 快捷入口「coding」：切到开发模式（工作区下拉 + 任务正文），再次点击或 Esc 退出 */
function startDevCommand() {
  if (devMode.value) { exitDevMode(); return; }
  switchMode('dev');
}

function pickChatWorkspace(w: any | null) {
  chatWorkspaceId.value = w ? Number(w.id) : null;
  chatOptionFirst.value = false;
  chatWsOpen.value = false;
  focusAskInput();
}

/** 快捷入口「新对话」：不跳页，在输入框里选上下文（笔记库 / 工作区）+ 模型 + 输入内容，发送后才进入对话页 */
function startChatCommand() {
  if (chatMode.value) { exitChatMode(); return; }
  switchMode('chat');
}

/** 启动开发：固定 Claude Code + 所选权限模式托管执行，启动后进入 Coding 工作区右侧的开发对话（/project?run=<会话 id>） */
async function startDevInline() {
  if (devStarting.value) return;
  let prompt = askText.value.trim();
  let targetWs = devSelected.value;
  if (devProjectFirst.value) {
    const p = devProjectParse.value;
    if (p.state === 'unknown') {
      devError.value = `未找到工作区「${p.name}」，请检查工作区名，或从输入框内选择工作区`;
      focusAskInput();
      return;
    }
    if (p.state === 'empty' || p.state === 'pending') {
      devError.value = '请输入「工作区名 + 空格 + 问题」，例如：mcp4j 修复分页越界';
      focusAskInput();
      return;
    }
    if (!p.prompt) {
      devError.value = '请在工作区名后输入任务内容';
      focusAskInput();
      return;
    }
    targetWs = p.ws;
    devWorkspaceId.value = Number(p.ws.id);
    prompt = p.prompt;
  }
  if (!devWorkspaceId.value || !targetWs) {
    devError.value = '请先选择工作区（还没有本机可用的代码工作区就到「Coding 工作区」页登记）';
    return;
  }
  if (!prompt) {
    devError.value = '请输入要开发的任务正文';
    focusAskInput();
    return;
  }
  devStarting.value = true;
  devError.value = '';
  try {
    const res: any = await API.project.dispatchStart({
      workspaceId: devWorkspaceId.value,
      agent: 'claude',
      mode: 'managed',
      permissionMode: devPermMode.value,
      title: prompt.replace(/\s+/g, ' ').slice(0, 40),
      summary: prompt,
    });
    if (res?.ok && res.sessionId) {
      // 先按执行中登记，随后 session.updated 会校正真实状态（与 Coding 工作区页/派发任务同一套）
      agentRuns.openSession(res.sessionId, res.session ? { ...res.session, status: 'running' } : undefined);
      const name = String(targetWs?.name || '工作区');
      askMode.value = 'ask';
      devProjOpen.value = false;
      devProjectFirst.value = false;
      askText.value = '';
      showNotice(`已启动 Claude Code：${name}`);
    } else {
      devError.value = res?.error || '启动失败';
    }
  } catch (e: any) {
    devError.value = e?.message || '启动失败';
  } finally {
    devStarting.value = false;
  }
}

type AskHit = {
  key: string;
  kind: 'note' | 'session' | 'round' | 'file' | 'ticket';
  tag: string;
  title: string;
  sub?: string;
  snippet?: string;
  go: () => void;
};

function attrEsc(s: string) {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const askAnswerHtml = computed(() => {
  const refs = askRefs.value;
  const src = String(askAnswer.value || '').replace(/\[\s*S(\d+(?:\s*[,，、]\s*S?\d+)*)\s*\]/g, (m, list: string) => {
    const nums = list.split(/\s*[,，、]\s*S?/).map((n) => Number(n.replace(/^S/, '')));
    if (!nums.every((n) => refs[n - 1])) return m;
    return nums.map((n) => `⟦CITE:${n}⟧`).join(' ');
  });
  return renderMarkdown(src).replace(/⟦CITE:(\d+)⟧/g, (_m, n) => {
    const r = refs[Number(n) - 1];
    return r ? `<span class="ask-cite" data-s="${n}" title="${attrEsc(String(r.title || ''))}">S${n}</span>` : '';
  });
});

function onAskAnswerClick(e: MouseEvent) {
  const el = (e.target as HTMLElement | null)?.closest?.('.ask-cite') as HTMLElement | null;
  if (!el) return;
  const r = askRefs.value[Number(el.dataset.s) - 1];
  if (r) openSessionRef(r);
}

function noteWhere(rel: string): string {
  const r = String(rel || '').replace(/\\/g, '/');
  const i = r.lastIndexOf('/');
  return i > 0 ? r.slice(0, i) : '';
}
function shortDir(p: string): string {
  const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.slice(-2).join('/');
}

function showNotice(msg: string, error = false) {
  askNotice.value = msg;
  askNoticeError.value = error;
  if (noticeTimer) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { askNotice.value = ''; askNoticeError.value = false; }, 5000);
}

function startTodoCommand() {
  if (todoMode.value) { switchMode('ask'); return; }
  switchMode('todo');
}
function startTicketCommand() {
  if (ticketMode.value) { switchMode('ask'); return; }
  switchMode('ticket');
}
function startFindCommand() {
  if (findMode.value) { switchMode('ask'); return; }
  switchMode('find');
}

async function quickAddNote(text: string) {
  const content = String(text || '').trim();
  if (!content) return;
  askLoading.value = true;
  askError.value = '';
  try {
    const libs: any[] = (await API.kb.list()) || [];
    const dir = String(libs[0]?.dir || '');
    if (!dir) throw new Error('还没有配置笔记库');
    const r = await API.notes.quickCapture(dir, { mode: 'inbox', content });
    if (!r?.ok) throw new Error(r?.error || '写入笔记失败');
    askText.value = '';
    showNotice(`已记到今日收件箱：${content.length > 30 ? content.slice(0, 30) + '…' : content}`);
  } catch (e: any) {
    askError.value = e?.message || '记笔记失败';
    showNotice('记笔记失败：' + askError.value, true);
  } finally {
    askLoading.value = false;
  }
}

async function quickAddTodo(title: string) {
  askLoading.value = true;
  askError.value = '';
  try {
    const r = await API.noteTodo.add({ title });
    if (!r?.ok) throw new Error(r?.error || '写入笔记库待办失败');
    askText.value = '';
    showNotice(`已写入笔记库待办：${title}`);
    void loadTodoStatsSilent();
  } catch (e: any) {
    askError.value = e?.message || '添加待办失败';
    showNotice('添加待办失败：' + askError.value, true);
  } finally {
    askLoading.value = false;
  }
}

async function quickAddWork(raw: string) {
  const title = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!title) return;
  askLoading.value = true;
  askError.value = '';
  try {
    const item = await API.work.create({ title });
    askText.value = '';
    showNotice(`已登记事项${item?.id ? ' #' + item.id : ''}：${title}（可在「工作项」里补充目标与内容）`);
  } catch (e: any) {
    askError.value = e?.message || '登记事项失败';
    showNotice('登记事项失败：' + askError.value, true);
  } finally {
    askLoading.value = false;
  }
}

async function quickAddTicket(raw: string) {
  await ensureTicketProjects();
  let titleRaw = raw;
  if (ticketMode.value && ticketProjectFirst.value) {
    const p = ticketProjectParse.value;
    if (p.state === 'unknown') {
      ticketError.value = `未找到项目「${p.name}」，请检查项目名，或从输入框内选择项目`;
      focusAskInput();
      return;
    }
    if (p.state === 'empty' || p.state === 'pending') {
      ticketError.value = '请输入「项目名 + 空格 + 工单标题」，例如：金箔雲 供应商登录报错';
      focusAskInput();
      return;
    }
    if (!p.rest) {
      ticketError.value = '请在项目名后输入工单标题';
      focusAskInput();
      return;
    }
    if (p.value) ticketProject.value = p.value;
    titleRaw = p.rest;
  } else if (!ticketMode.value) {
    // 速查框直接「工单：项目 标题」也支持项目前缀识别
    const hit = matchLeadingOption(raw, ticketProjects.value);
    if (hit) {
      ticketProject.value = hit.value;
      titleRaw = hit.rest;
    }
  }
  const parsed = parseTicketInput(titleRaw);
  if (!parsed.title) {
    askError.value = '请输入工单标题';
    ticketError.value = '请输入工单标题';
    showNotice('请输入工单标题', true);
    return;
  }
  ticketError.value = '';
  const type = TICKET_TYPE_FIXED;
  const project = ticketProject.value || '';
  askLoading.value = true;
  askError.value = '';
  try {
    await API.ticket.data.create({ '标题': parsed.title, '类型': type, '项目': project, '状态': '待处理', '承诺时间': '' });
    askText.value = '';
    showNotice(`已创建工单（${project || '未指定项目'}）：${parsed.title}`);
    await loadOverviewData();
  } catch (e: any) {
    askError.value = e?.message || '创建工单失败';
    showNotice('创建工单失败：' + askError.value, true);
  } finally {
    askLoading.value = false;
  }
}

function pushKnowledgeHits(hits: AskHit[], lr: any, opts: { notes: number; sessions: number; rounds: number; snippet?: boolean }) {
  const cleanSnippet = (s: any) => String(s || '').replace(/[『』]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  for (const n of (lr?.notes || []).slice(0, opts.notes)) {
    hits.push({
      key: 'note:' + (n.absPath || n.rel),
      kind: 'note',
      tag: '笔记',
      title: String(n.title || n.rel || '（无标题）'),
      sub: noteWhere(n.rel),
      snippet: opts.snippet ? cleanSnippet(n.snippet) : undefined,
      go: () => router.push({ path: '/notes', query: { file: n.rel } }),
    });
  }
  for (const s of (lr?.sessions || []).slice(0, opts.sessions)) {
    hits.push({
      key: 'session:' + s.tool + '/' + s.sessionId,
      kind: 'session',
      tag: toolLabel(s.tool),
      title: String(s.title || '（无标题）'),
      sub: s.projectDir ? shortDir(s.projectDir) : '',
      go: () => openAiSession(s),
    });
  }
  for (const r of (lr?.rounds || []).slice(0, opts.rounds)) {
    hits.push({
      key: 'round:' + r.tool + '/' + r.sessionId + '/' + r.roundNo,
      kind: 'round',
      tag: '轮次定稿',
      title: String(r.title || '（无标题）'),
      sub: `${toolLabel(r.tool)} · 第 ${r.roundNo} 轮`,
      go: () => openAiSession(r),
    });
  }
}

/** 找资料：只做本地检索（笔记 / 资料文件 / 会话 / 定稿 / 工单），不调用 AI */
async function runFindQuery(text: string) {
  const q = String(text || '').trim();
  if (!q) return;
  askKind.value = 'find';
  askSubmitted.value = q;
  askAsked.value = true;
  askLoading.value = true;
  askError.value = '';
  askAnswer.value = '';
  askRefs.value = [];
  askHits.value = [];
  try {
    const notesDir = await Promise.resolve(API?.kb?.getDir?.()).catch(() => '');
    const [lr, kbFiles, allTickets] = await Promise.all([
      Promise.resolve(API?.knowledge?.search?.(q)).catch((e: any) => ({ ok: false, error: e?.message || String(e) })),
      notesDir ? Promise.resolve(API?.kb?.search?.(notesDir, q)).catch(() => []) : Promise.resolve([]),
      Promise.resolve(API?.ticket?.data?.list?.()).catch(() => []),
    ]);
    const hits: AskHit[] = [];
    pushKnowledgeHits(hits, lr, { notes: 5, sessions: 4, rounds: 2, snippet: true });
    const noteRels = new Set<string>((lr?.notes || []).map((n: any) => String(n.rel || '').replace(/\\/g, '/')));
    const baseDir = String(notesDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    for (const f of (Array.isArray(kbFiles) ? kbFiles : []).slice(0, 6)) {
      const src = String(f?.source || '').replace(/\\/g, '/');
      const rel = baseDir && src.startsWith(baseDir + '/') ? src.slice(baseDir.length + 1) : String(f?.title || '');
      if (!rel || noteRels.has(rel)) continue;
      noteRels.add(rel);
      if (hits.length >= 14) break;
      hits.push({
        key: 'file:' + rel,
        kind: 'file',
        tag: '文件',
        title: String(f?.title || rel.split('/').pop() || '（文件）'),
        sub: noteWhere(rel),
        snippet: String(f?.text || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        go: () => router.push({ path: '/notes', query: { file: rel } }),
      });
    }
    const low = q.toLowerCase();
    const matchedTickets = (Array.isArray(allTickets) ? allTickets : []).filter((t: any) =>
      ['标题', '内容', '备注', '处理人', '项目', '类型', '来源', '状态'].some((k) => String(t?.[k] || '').toLowerCase().includes(low))
    ).slice(0, 4);
    for (const t of matchedTickets) {
      hits.push({
        key: 'ticket:' + t.id,
        kind: 'ticket',
        tag: '工单',
        title: String(t['标题'] || '（无标题）'),
        sub: [t['类型'], t['状态']].filter(Boolean).join(' · '),
        go: () => { void router.push('/items'); },
      });
    }
    askHits.value = hits.slice(0, 14);
    if (lr && lr.ok === false) askError.value = String(lr.error || '本地检索失败');
  } catch (e: any) {
    askError.value = e?.message || String(e);
  } finally {
    askLoading.value = false;
  }
}

async function submitChatInline() {
  let text = askText.value.trim();
  if (chatMode.value && chatOptionFirst.value) {
    const p = chatOptionParse.value;
    if (p.state === 'matched' && p.ws) {
      chatWorkspaceId.value = Number(p.ws.id);
      text = String(p.rest || '').trim();
    } else if (p.state === 'matched' && p.isNotes) {
      chatWorkspaceId.value = null;
      text = String(p.rest || '').trim();
    }
  }
  if (chatSending.value) return;
  if (!text) {
    askError.value = '请输入对话内容';
    showNotice('请输入对话内容', true);
    focusAskInput();
    return;
  }
  chatSending.value = true;
  askError.value = '';
  try {
    const id = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const wsId = Number(chatWorkspaceId.value);
    const isProject = Number.isFinite(wsId) && wsId > 0 && !!chatSelectedWs.value;
    const title = text.length > 24 ? text.slice(0, 24) + '…' : text;
    await API.chat.createSession(
      id,
      isProject ? wsId : null,
      title,
      isProject ? 'project' : 'general',
      isProject ? 'pi' : 'general',
      'ui',
    );
    try {
      if (chatModel.value) localStorage.setItem(CHAT_MODEL_KEY, chatModel.value);
      else localStorage.removeItem(CHAT_MODEL_KEY);
    } catch { /* ignore */ }
    sessionStorage.setItem('new_chat_handoff', JSON.stringify({
      sessionId: id, text, images: [], outputMode: 'chat', outputTarget: '',
    }));
    askText.value = '';
    askMode.value = 'ask';
    chatWsOpen.value = false;
    await router.push({ path: '/chat', query: { session: id } });
  } catch (e: any) {
    askError.value = e?.message || '创建对话失败';
    showNotice('创建新对话失败：' + askError.value, true);
  } finally {
    chatSending.value = false;
  }
}

async function submitAsk() {
  const text = askText.value.trim();
  if (askLoading.value || chatSending.value) return;
  askNotice.value = '';
  askNoticeError.value = false;
  // 当前模式：新对话（内联上下文 + 模型 + 内容，发送后创建会话并进入对话页）
  if (chatMode.value) {
    await submitChatInline();
    return;
  }
  // 当前模式：coding 直接开工
  if (devMode.value) {
    await startDevInline();
    return;
  }
  if (noteMode.value) {
    if (!text) return;
    await quickAddNote(matchNoteCommand(text) || text);
    return;
  }
  if (todoMode.value) {
    if (!text) return;
    await quickAddTodo(matchTodoCommand(text) || text);
    return;
  }
  if (workMode.value) {
    if (!text) return;
    await quickAddWork(matchWorkCommand(text) || text);
    return;
  }
  if (ticketMode.value) {
    if (!text) return;
    await quickAddTicket(text);
    return;
  }
  if (findMode.value) {
    if (!text) return;
    await runFindQuery(matchFindCommand(text) || text);
    return;
  }
  if (!text) return;
  // 轻量命令：新对话：xxx / 新对话 → 进入新对话模式（输入框内选上下文与模型）
  const chatCmd = matchChatCommand(text);
  if (chatCmd !== null) {
    enterChatMode(chatCmd);
    return;
  }
  // 速查框里的轻量命令：coding：xxx / 开发：xxx → 进入 coding 模式（项目下拉 + 预填正文）
  const devCmd = matchDevCommand(text);
  if (devCmd !== null) {
    enterDevMode(devCmd, false);
    return;
  }
  // 轻量命令：工单：标题（可前置类型：工单：问题 标题）
  const ticketCmd = matchTicketCommand(text);
  if (ticketCmd) {
    await quickAddTicket(ticketCmd);
    return;
  }
  // 轻量命令：记笔记 / 笔记：xxx → 追加到今日收件箱
  const noteMatch = matchNoteCommand(text);
  if (noteMatch) {
    await quickAddNote(noteMatch);
    return;
  }
  // 轻量命令：记待办 / 待办：xxx
  const todoMatch = matchTodoCommand(text);
  if (todoMatch) {
    await quickAddTodo(todoMatch);
    return;
  }
  // 轻量命令：找 / 找资料：关键词 → 本地检索，不调用 AI
  const workCmd = matchWorkCommand(text);
  if (workCmd) {
    await quickAddWork(workCmd);
    return;
  }
  const findCmd = matchFindCommand(text);
  if (findCmd) {
    await runFindQuery(findCmd);
    return;
  }
  askKind.value = 'ask';
  askSubmitted.value = text;
  askAsked.value = true;
  askLoading.value = true;
  askError.value = '';
  askAnswer.value = '';
  askRefs.value = [];
  askHits.value = [];
  try {
    const [lr, ar] = await Promise.all([
      Promise.resolve(API?.knowledge?.search?.(text)).catch((e: any) => ({ ok: false, error: e?.message || String(e) })),
      Promise.resolve(API?.radar?.ask?.(text, askModel.value || undefined)).catch((e: any) => ({ ok: false, error: e?.message || String(e) })),
    ]);
    const hits: AskHit[] = [];
    pushKnowledgeHits(hits, lr, { notes: 3, sessions: 3, rounds: 2 });
    askHits.value = hits.slice(0, 7);
    if (ar?.ok) {
      askAnswer.value = String(ar.answer || '');
      askRefs.value = Array.isArray(ar.refs) ? ar.refs : [];
    } else {
      askError.value = String(ar?.error || lr?.error || 'AI 汇总失败');
    }
  } catch (e: any) {
    askError.value = e?.message || String(e);
  } finally {
    askLoading.value = false;
  }
}

function closeAskResult() {
  askAsked.value = false;
  askAnswer.value = '';
  askRefs.value = [];
  askHits.value = [];
  askError.value = '';
}

function openAskHit(h: AskHit) {
  h.go();
}

function openFullQuery() {
  if (!askSubmitted.value) return;
  router.push({ path: '/query', query: { q: askSubmitted.value } });
}

/** 把当前问题带进对话里继续 */
async function continueInChat() {
  const text = askSubmitted.value.trim();
  if (!text) return;
  try {
    const id = 'session_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    await API.chat.createSession(id, null, '新对话', 'general', 'general', 'ui');
    sessionStorage.setItem('new_chat_handoff', JSON.stringify({
      sessionId: id, text, images: [], outputMode: 'chat', outputTarget: '',
    }));
    router.push({ path: '/chat', query: { session: id } });
  } catch (e: any) {
    alert('创建对话失败: ' + (e?.message || e));
  }
}

// ========== 数据加载 ==========
async function loadOverviewData() {
  const d = new Date();
  todayStr.value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  try { stats.value = await API.insights.stats(); } catch {}
  // 工单入口已隐藏（SHOW_TICKETS=false）时首页不再拉工单列表，避免无关的 IPC 拖慢首屏
  if (!SHOW_TICKETS) { openTickets.value = []; openTicketsTotal.value = 0; return; }
  try {
    const all = (await API.ticket.data.list()) || [];
    const isClosed = (t: any) => ['已完成', '已关闭'].includes(String(t['状态'] || ''));
    const ts = (v: any): number => {
      const s = String(v || '').trim().replace(' ', 'T');
      const d = new Date(s);
      return isNaN(d.getTime()) ? Number.MAX_SAFE_INTEGER : d.getTime();
    };
    const openList = all
      .filter((t: any) => !isClosed(t))
      .map((t: any) => {
        const pinfo = ticketPromiseInfo(String(t['承诺时间'] || ''));
        return {
          id: t.id,
          title: String(t['标题'] || '(无标题)'),
          type: String(t['类型'] || '工单'),
          status: String(t['状态'] || '待处理'),
          owner: String(t['处理人'] || ''),
          promiseLabel: pinfo?.label || '',
          promiseUrgent: !!pinfo?.urgent,
          _sort: ts(t['承诺时间']),
          _created: String(t.created_at || ''),
        };
      })
      .sort((a: any, b: any) => (a._sort - b._sort) || b._created.localeCompare(a._created));
    openTicketsTotal.value = openList.length;
    openTickets.value = openList.slice(0, 5);
  } catch {}
}

async function loadKbCount() {
  try { kbCount.value = ((await API.kb.list()) || []).length; } catch { kbCount.value = 0; }
  notesLoaded.value = true;
}

async function refreshToday() {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    void loadTodoStatsSilent();
    await Promise.all([
      loadOverviewData(),
      loadApprovals(),
      loadBriefCounts(true),
      briefModalOpen.value ? loadBrief(false) : Promise.resolve(),
    ]);
  } finally {
    refreshing.value = false;
  }
}

async function onGateReady() {
  await loadKbCount();
  await loadOverviewData();
  void loadTodoStatsSilent();
  await Promise.all([loadApprovals(), loadBriefCounts()]);
}

let offApprovalEvent: (() => void) | undefined;
let offBriefEvent: (() => void) | undefined;
function onVisibility() {
  if (document.hidden) return;
  void loadApprovals();
  void loadBriefCounts();
}
function onHomeKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  if (briefModalOpen.value) { e.preventDefault(); briefModalOpen.value = false; }
}
function applyRouteOpen() {
  const open = String(route.query.open || '');
  if (open === 'brief') openBriefModal();
  if (open) {
    const q = { ...route.query };
    delete q.open;
    void router.replace({ path: route.path, query: q });
  }
}
watch(() => route.query.open, (v) => { if (v) applyRouteOpen(); });
function onDocMousedown(e: MouseEvent) {
  if (devProjOpen.value) {
    const el = devProjWrap.value;
    if (!(el && e.target instanceof Node && el.contains(e.target))) devProjOpen.value = false;
  }
  if (chatWsOpen.value) {
    const el = chatWsWrap.value;
    if (!(el && e.target instanceof Node && el.contains(e.target))) chatWsOpen.value = false;
  }
  if (devPermOpen.value) {
    const el = devPermWrap.value;
    if (!(el && e.target instanceof Node && el.contains(e.target))) devPermOpen.value = false;
  }
  if (ticketProjOpen.value) {
    const el = ticketProjWrap.value;
    if (!(el && e.target instanceof Node && el.contains(e.target))) ticketProjOpen.value = false;
  }
}

onMounted(() => {
  loadOverviewData();
  void loadTodoStatsSilent();
  loadKbCount();
  loadApprovals();
  loadBriefCounts();
  applyRouteOpen();
  offApprovalEvent = API?.on?.('approver:event', onApprovalEvent);
  offBriefEvent = API?.on?.('radar:brief:event', onBriefEvent);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('mousedown', onDocMousedown);
  window.addEventListener('keydown', onHomeKeydown);
});

onUnmounted(() => {
  offApprovalEvent?.();
  offBriefEvent?.();
  stopBriefPoll();
  document.removeEventListener('visibilitychange', onVisibility);
  document.removeEventListener('mousedown', onDocMousedown);
  window.removeEventListener('keydown', onHomeKeydown);
  if (noticeTimer) window.clearTimeout(noticeTimer);
  if (approvalDebounce) window.clearTimeout(approvalDebounce);
});
</script>

<style scoped>
.today-view { display: flex; flex-direction: column; gap: 16px; }
.today-view > * { flex-shrink: 0; }
/* 与速查页一致：内容居中，未提交查询时输入区在页面中垂直居中 */
.today-center {
  width: 100%; max-width: 900px; margin: 0 auto;
  display: flex; flex-direction: column; gap: 16px;
}
.today-view.is-idle .today-center { margin-top: auto; margin-bottom: auto; padding-bottom: 8vh; }
.spin { animation: today-spin 1s linear infinite; }
@keyframes today-spin { to { transform: rotate(360deg); } }

/* ========== 页头 ========== */
.today-top { width: 100%; max-width: 900px; margin: 0 auto; display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.tt-main { min-width: 0; }
.tt-date-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.tt-date { font-size: 12px; font-weight: 600; color: var(--primary); }
.tt-week {
  font-size: 11px; font-weight: 500; color: var(--primary);
  background: var(--primary-soft); padding: 2px 8px; border-radius: 999px;
}
.tt-meta { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--text-muted); }
.tt-greet {
  margin: 6px 0 0; font-size: 21px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.3;
  color: var(--text-primary); display: flex; align-items: baseline; flex-wrap: wrap;
}
.tt-comma { color: var(--text-muted); font-weight: 400; }
.tt-summary { font-size: 14px; font-weight: 500; color: var(--text-secondary); }
.tt-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.tt-entry {
  display: inline-flex; align-items: center; gap: 7px;
  height: 32px; padding: 0 8px 0 11px;
  border: 1px solid var(--border); border-radius: 9px;
  background: var(--surface); color: var(--text-secondary);
  font-size: 12px; cursor: pointer; transition: all 0.15s;
}
.tt-entry:hover { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.tt-entry kbd {
  font-family: var(--font-mono); font-size: 10px; line-height: 1;
  padding: 2px 5px; border-radius: 5px; border: 1px solid var(--border);
  background: var(--bg-main); color: var(--text-muted);
}
.tt-icon {
  width: 32px; height: 32px; border-radius: 9px;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-secondary);
  display: inline-flex; align-items: center; justify-content: center;
  cursor: pointer; transition: all 0.15s;
}
.tt-icon:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.tt-icon:disabled { opacity: 0.6; cursor: default; }
.tt-badge {
  min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--primary-soft); color: var(--primary);
  font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums;
}

/* ========== 统一输入 ========== */
.hero-ask {
  position: relative;
  padding: 20px 22px 18px;
  border: 1px solid rgba(var(--primary-rgb), 0.28);
  border-radius: var(--radius-lg);
  background:
    radial-gradient(600px 180px at 0% 0%, rgba(var(--primary-rgb), 0.13), transparent 70%),
    var(--surface);
  box-shadow: var(--shadow-sm);
}
.ha-head { display: flex; align-items: flex-start; gap: 11px; margin-bottom: 14px; }
.ha-mark {
  width: 34px; height: 34px; border-radius: 10px; flex-shrink: 0;
  background: var(--primary); color: #fff;
  display: flex; align-items: center; justify-content: center;
  box-shadow: 0 4px 12px rgba(var(--primary-rgb), 0.28);
}
.ha-title { margin: 0; font-size: 16px; font-weight: 700; color: var(--text-primary); line-height: 1.35; }
.ha-sub { margin: 3px 0 0; font-size: 12px; color: var(--text-muted); line-height: 1.55; }
/* 输入模式切换：位于文本框上方，低对比弱化样式，突出输入框 */
.ha-modes { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 4px; margin: -4px 0 8px; }
.ha-mode {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px;
  border: 1px solid transparent; border-radius: 999px; background: transparent;
  color: var(--text-muted); font: inherit; font-size: 11.5px; font-weight: 400;
  cursor: pointer; white-space: nowrap; transition: background 0.15s, color 0.15s;
}
.ha-mode svg { opacity: 0.75; }
.ha-mode:hover { background: var(--hover); color: var(--text-secondary); }
.ha-mode.active { background: rgba(var(--primary-rgb), 0.07); color: var(--text-secondary); font-weight: 500; }
.ha-mode.active svg { color: var(--primary); opacity: 0.8; }
.ha-input-wrap { position: relative; }
.slash-menu {
  position: absolute; left: 0; right: 0; top: calc(100% + 6px); z-index: 45;
  padding: 5px; display: flex; flex-direction: column; gap: 2px;
  background: var(--surface); border: 1px solid var(--border); border-radius: 11px;
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.16);
}
.slash-item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 7px 9px; border: none; border-radius: 8px;
  background: transparent; color: var(--text-secondary); font: inherit; font-size: 12px;
  text-align: left; cursor: pointer; transition: background 0.12s;
}
.slash-item.on, .slash-item:hover { background: var(--primary-soft); color: var(--text-primary); }
.slash-item > svg { color: var(--text-muted); flex-shrink: 0; }
.slash-item.on > svg { color: var(--primary); }
.slash-cmd { font-family: var(--font-mono); font-size: 11.5px; font-weight: 600; color: var(--text-primary); flex-shrink: 0; }
.slash-desc { min-width: 0; font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ha-box {
  display: flex; align-items: center; gap: 9px;
  padding: 7px 8px 7px 13px;
  background: var(--surface); border: 1.5px solid var(--border);
  border-radius: 12px; transition: border-color 0.15s, box-shadow 0.15s;
  box-shadow: var(--shadow-sm);
}
.ha-box.focus { border-color: var(--primary); box-shadow: 0 0 0 4px var(--primary-soft); }
.ha-box-ic { color: var(--primary); flex-shrink: 0; }
.ha-input {
  flex: 1; min-width: 0; height: 32px; border: none; outline: none; background: transparent;
  color: var(--text-primary); font: inherit; font-size: 14px;
}
.ha-input::placeholder { color: var(--text-muted); }
.ha-clear {
  border: none; background: none; color: var(--text-muted); cursor: pointer;
  display: inline-flex; padding: 4px; border-radius: 6px;
}
.ha-clear:hover { color: var(--text-primary); background: var(--hover); }
.ha-go { flex-shrink: 0; min-width: 70px; justify-content: center; gap: 5px; }
.ha-chips { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-top: 11px; }
.ha-chips-label { font-size: 11px; color: var(--text-muted); margin-right: 1px; }
.ha-chip {
  display: inline-flex; align-items: center; gap: 5px;
  height: 27px; padding: 0 10px; border-radius: 999px;
  border: 1px solid var(--border); background: var(--surface);
  color: var(--text-secondary); font-size: 11.5px; cursor: pointer; transition: all 0.15s;
}
.ha-chip:hover { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.ha-chip.active { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }

.ask-notice {
  margin-top: 11px; display: flex; align-items: center; gap: 6px;
  padding: 8px 11px; border-radius: 9px;
  background: var(--success-soft); color: var(--success);
  font-size: 12.5px; font-weight: 500;
}
.ask-notice.error { background: #fef2f2; color: var(--danger); }
.ask-result {
  margin-top: 14px; border-top: 1px dashed var(--border);
  padding-top: 12px; display: flex; flex-direction: column; gap: 10px;
}
.ask-result-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ask-q {
  flex: 1; min-width: 180px; display: inline-flex; align-items: center; gap: 6px;
  font-size: 12.5px; font-weight: 600; color: var(--text-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.ask-q :deep(svg) { color: var(--primary); flex-shrink: 0; }
.ask-result-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.ask-thinking {
  display: flex; align-items: center; gap: 7px; padding: 10px 12px;
  border-radius: 9px; background: var(--bg-main); color: var(--text-secondary); font-size: 12.5px;
}
.ask-warn {
  display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-radius: 8px;
  background: var(--warning-soft); color: var(--warning); font-size: 12px; line-height: 1.5;
}
.ask-answer {
  padding: 12px 14px; border-radius: 10px;
  background: var(--bg-main); border: 1px solid var(--border);
  font-size: 13px; line-height: 1.75; color: var(--text-primary);
}
.ask-answer :deep(h1), .ask-answer :deep(h2) { font-size: 14px; margin: 14px 0 6px; font-weight: 600; }
.ask-answer :deep(h1:first-child), .ask-answer :deep(h2:first-child), .ask-answer :deep(h3:first-child) { margin-top: 0; }
.ask-answer :deep(h3) { font-size: 13.5px; margin: 12px 0 6px; font-weight: 600; }
.ask-answer :deep(p) { margin: 0 0 8px; }
.ask-answer :deep(p:last-child) { margin-bottom: 0; }
.ask-answer :deep(ul), .ask-answer :deep(ol) { margin: 0 0 8px; padding-left: 18px; }
.ask-answer :deep(li) { margin-bottom: 3px; }
.ask-answer :deep(code) { font-size: 12px; background: var(--hover); border-radius: 4px; padding: 1px 5px; }
.ask-answer :deep(.ask-cite) {
  display: inline-block; min-width: 18px; padding: 0 4px; margin: 0 1px;
  font-size: 10.5px; font-family: var(--font-mono); line-height: 16px; text-align: center;
  border-radius: 5px; background: var(--primary-soft); color: var(--primary);
  cursor: pointer; vertical-align: 1px;
}
.ask-answer :deep(.ask-cite:hover) { background: var(--primary); color: #fff; }
.ask-refs { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ask-refs-label { font-size: 11px; color: var(--text-muted); }
.ask-ref {
  max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  height: 24px; padding: 0 9px; border-radius: 999px;
  border: 1px solid var(--border); background: var(--surface);
  color: var(--text-secondary); font-size: 11px; cursor: pointer; transition: all 0.15s;
}
.ask-ref:hover { border-color: var(--primary); color: var(--primary); background: var(--primary-soft); }
.ask-hits { display: flex; flex-direction: column; gap: 2px; }
.ask-hit {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 9px; border: none; border-radius: 8px;
  background: transparent; color: var(--text-primary); font: inherit; text-align: left; cursor: pointer;
}
.ask-hit:hover { background: var(--primary-soft); }
.ask-hit-tag {
  flex-shrink: 0; font-size: 10px; line-height: 1.6; padding: 0 6px; border-radius: 999px;
  background: var(--hover); color: var(--text-secondary);
}
.ask-hit-tag.k-note { background: var(--warning-soft); color: var(--warning); }
.ask-hit-tag.k-session { background: var(--primary-soft); color: var(--primary); }
.ask-hit-tag.k-file { background: var(--success-soft); color: var(--success); }
.ask-hit-tag.k-ticket { background: var(--primary-soft); color: var(--primary); }
.ask-hit-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ask-hit-top { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ask-hit-title { flex: 0 1 auto; min-width: 0; font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ask-hit-sub { font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 1; }
.ask-hit-snippet { font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ask-hit > :deep(svg) { margin-left: auto; color: var(--text-muted); flex-shrink: 0; }
.ask-empty {
  display: flex; align-items: center; gap: 7px; padding: 10px 4px;
  font-size: 12.5px; color: var(--text-muted);
}

/* ========== 今天重点 ========== */
.focus-card {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-sm); overflow: hidden;
}
.fc-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 11px 16px; border-bottom: 1px solid var(--border); flex-wrap: wrap;
}
.fc-title-wrap { display: flex; align-items: center; gap: 8px; }
.fc-mark {
  width: 26px; height: 26px; border-radius: 8px; background: var(--warning-soft); color: var(--warning);
  display: flex; align-items: center; justify-content: center;
}
.fc-title { margin: 0; font-size: 13.5px; font-weight: 600; color: var(--text-primary); }
.fc-sub { font-size: 11px; color: var(--text-muted); }
.fc-list { display: flex; flex-direction: column; }
.fc-item {
  position: relative; display: flex; align-items: center; gap: 10px;
  padding: 10px 16px; border-top: 1px solid var(--border);
  transition: background 0.15s;
}
.fc-item:first-child { border-top: none; }
.fc-item:hover { background: var(--primary-soft); }
.fc-item::before { content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: var(--border); }
.fc-item.lv-danger::before { background: var(--danger); }
.fc-item.lv-warn::before { background: var(--warning); }
.fc-item.lv-run::before { background: var(--primary); }
.fc-rank {
  width: 20px; height: 20px; border-radius: 50%; flex-shrink: 0;
  background: var(--hover); color: var(--text-secondary);
  font-family: var(--font-mono); font-size: 11px; font-weight: 600;
  display: flex; align-items: center; justify-content: center;
}
.fc-item.lv-danger .fc-rank { background: var(--danger-soft, rgba(239, 68, 68, 0.12)); color: var(--danger); }
.fc-item.lv-warn .fc-rank { background: var(--warning-soft); color: var(--warning); }
.fc-item.lv-run .fc-rank { background: var(--primary-soft); color: var(--primary); }
.fc-ic { color: var(--text-muted); display: inline-flex; flex-shrink: 0; }
.fc-item.lv-danger .fc-ic { color: var(--danger); }
.fc-item.lv-warn .fc-ic { color: var(--warning); }
.fc-item.lv-run .fc-ic { color: var(--primary); }
.fc-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; cursor: pointer; }
.fc-main b { font-size: 13px; font-weight: 500; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fc-main small { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fc-go { flex-shrink: 0; display: inline-flex; align-items: center; gap: 3px; }
.fc-empty {
  display: flex; align-items: center; justify-content: center; gap: 7px;
  padding: 20px 16px; font-size: 12.5px; color: var(--text-muted);
}

/* ========== 主体网格 ========== */
.today-grid {
  display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr);
  gap: 16px; align-items: start;
}
.today-grid.solo { grid-template-columns: minmax(0, 1fr); }
.today-main, .today-side { display: flex; flex-direction: column; gap: 16px; min-width: 0; }

/* ========== 卡片通用 ========== */
.today-card {
  background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-sm); overflow: hidden; min-width: 0;
}
.card-head {
  display: flex; align-items: center; gap: 10px;
  padding: 12px 15px; border-bottom: 1px solid var(--border);
}
.card-icon {
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
}
.card-icon.icon-primary { background: var(--primary-soft); color: var(--primary); }
.card-icon.icon-muted { background: var(--hover); color: var(--text-secondary); }
.card-head-text { flex: 1; min-width: 0; }
.card-title { font-size: 13.5px; font-weight: 600; color: var(--text-primary); line-height: 1.3; margin: 0; }
.card-sub { font-size: 11px; color: var(--text-muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.card-tools { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.count-pill {
  min-width: 24px; height: 24px; padding: 0 8px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums;
  background: var(--hover); color: var(--text-secondary); flex-shrink: 0;
}
.count-pill.accent { background: var(--primary-soft); color: var(--primary); }
.tool-pill {
  display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 10px;
  border: 1px solid var(--border); border-radius: 999px; background: var(--surface);
  color: var(--text-secondary); font-size: 11.5px; cursor: pointer; transition: all 0.15s; flex-shrink: 0;
}
.tool-pill:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.tool-icon {
  width: 26px; height: 26px; border-radius: 50%;
  border: 1px solid var(--border); background: var(--surface); color: var(--text-muted);
  cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: all 0.15s; flex-shrink: 0;
}
.tool-icon:hover:not(:disabled) { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.tool-pill:disabled, .tool-icon:disabled { opacity: 0.5; cursor: default; }

/* ========== 昨天干了什么（简报） ========== */
.brief-card { display: flex; flex-direction: column; }
.brief-card .card-body { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 14px 18px 16px; }
.brief-scroll { flex: 1; min-height: 0; overflow: visible; }
.brief-body { display: flex; flex-direction: column; gap: 5px; }
.brief-body p { font-size: 12.5px; line-height: 1.75; color: var(--text-secondary); }
.brief-body p :deep(b) {
  display: inline-block; padding: 0 6px; border-radius: 4px;
  background: var(--primary-soft); color: var(--primary); font-weight: 600;
  font-variant-numeric: tabular-nums; line-height: 1.6;
}
.brief-md { font-size: 13px; line-height: 1.75; color: var(--text-primary); }
.brief-md :deep(h1), .brief-md :deep(h2) { font-size: 14px; margin: 14px 0 6px; color: var(--text-primary); font-weight: 600; }
.brief-md :deep(h1:first-child), .brief-md :deep(h2:first-child) { margin-top: 0; }
.brief-md :deep(h3) { font-size: 13.5px; margin: 12px 0 6px; color: var(--text-primary); font-weight: 600; }
.brief-md :deep(p) { margin: 0 0 8px; }
.brief-md :deep(ul), .brief-md :deep(ol) { margin: 0 0 8px; padding-left: 18px; }
.brief-md :deep(li) { margin-bottom: 3px; color: var(--text-primary); }
.brief-md :deep(strong) { font-weight: 600; }
.brief-md :deep(code) { font-size: 12px; background: var(--hover); border-radius: 4px; padding: 1px 5px; }
.brief-error {
  margin-top: 10px; padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
  border-radius: 8px; background: color-mix(in srgb, var(--danger) 8%, transparent);
  display: flex; flex-direction: column; gap: 8px;
}
.brief-error-msg { font-size: 12.5px; line-height: 1.6; color: var(--danger); word-break: break-all; }
.brief-error-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.brief-model-select {
  max-width: 280px; font-size: 12px; padding: 4px 8px;
  border: 1px solid var(--border); border-radius: 6px;
  background: var(--surface); color: var(--text-primary); outline: none;
}

/* ========== 昨天还有这些 ========== */
.yday-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.yday-col { min-width: 0; }
.yday-grid.single { grid-template-columns: minmax(0, 1fr); }
.yday-grid.single .yday-col + .yday-col { border-left: none; }
.yday-col + .yday-col { border-left: 1px solid var(--border); }
.yday-col-head {
  display: flex; align-items: center; gap: 5px; padding: 8px 14px 6px;
  background: var(--surface-2); font-size: 11px; font-weight: 600; color: var(--text-secondary);
  border-bottom: 1px solid var(--border);
}
.yday-col-head span { margin-left: auto; font-family: var(--font-mono); color: var(--text-muted); font-weight: 400; }
.ai-row {
  display: flex; align-items: center; gap: 7px;
  padding: 8px 14px; border-top: 1px solid var(--border);
  cursor: pointer; transition: background 0.15s;
}
.yday-col .ai-row:first-of-type { border-top: none; }
.ai-row:hover { background: var(--primary-soft); }
.ai-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: var(--text-muted); opacity: 0.5; }
.ai-dot.run { background: var(--success); opacity: 1; box-shadow: 0 0 0 3px var(--success-soft); }
.ai-tool {
  font-size: 10px; color: var(--primary); background: var(--primary-soft);
  padding: 1px 6px; border-radius: 999px; flex-shrink: 0; white-space: nowrap;
}
.ai-title { flex: 1; min-width: 0; font-size: 12px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.worklog-row {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 14px; border-top: 1px solid var(--border);
  cursor: pointer; transition: background 0.15s;
}
.yday-col .worklog-row:first-of-type { border-top: none; }
.worklog-row:hover { background: var(--primary-soft); }
.worklog-icon {
  width: 22px; height: 22px; border-radius: 6px; flex-shrink: 0;
  background: var(--primary-soft); color: var(--primary);
  display: flex; align-items: center; justify-content: center;
}
.worklog-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; overflow: hidden; }
.worklog-text b { font-size: 12px; font-weight: 500; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.worklog-text em { font-style: normal; font-size: 10.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.todo-dt { font-family: var(--font-mono); font-size: 10.5px; color: var(--text-muted); flex-shrink: 0; }
.empty-row { font-size: 12px; color: var(--text-muted); padding: 18px 14px; text-align: center; }

/* ========== 待你处理 ========== */
.todo-card { display: flex; flex-direction: column; max-height: 560px; }
.todo-list { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow-y: auto; }
.todo-group-head {
  display: flex; align-items: center; gap: 7px; padding: 8px 14px 6px;
  background: var(--surface-2); border-top: 1px solid var(--border);
  font-size: 11.5px; color: var(--text-secondary);
}
.todo-group-head:first-child { border-top: none; }
.todo-group-name {
  display: inline-flex; align-items: center; gap: 5px; font-weight: 600; color: var(--text-secondary);
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-group-name :deep(svg) { color: var(--primary); flex-shrink: 0; }
.todo-group-proj {
  font-size: 10.5px; color: var(--text-muted); padding: 1px 6px; border-radius: 999px;
  background: var(--hover); flex-shrink: 0; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-group-count {
  margin-left: auto; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10.5px; font-family: var(--font-mono); color: var(--text-muted);
  background: var(--hover); flex-shrink: 0;
}
.todo-row {
  position: relative; display: flex; align-items: flex-start; gap: 10px;
  padding: 10px 14px; border-top: 1px solid var(--border); transition: background 0.15s;
}
.todo-row:first-child { border-top: none; }
.todo-row:hover { background: var(--primary-soft); }
.todo-row.clickable { cursor: pointer; }
.todo-row.done .todo-title { color: var(--text-muted); text-decoration: line-through; }
.todo-row.overdue { background: var(--danger-soft); }
.todo-row.is-recurring::before {
  content: ''; position: absolute; left: 0; top: 9px; bottom: 9px; width: 2.5px;
  border-radius: 0 2px 2px 0; background: var(--primary); opacity: 0.65;
}
.todo-check {
  width: 17px; height: 17px; margin-top: 1px;
  border: 1.5px solid var(--text-muted); border-radius: 6px;
  background: var(--surface); cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  color: #fff; flex-shrink: 0; padding: 0;
  transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
}
.todo-check:hover:not(:disabled) { border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.todo-check:disabled { cursor: wait; opacity: 0.7; }
.todo-row.done .todo-check { background: var(--primary); border-color: var(--primary); }
.todo-main { flex: 1; min-width: 0; }
.todo-title {
  font-size: 13px; line-height: 1.45; color: var(--text-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.todo-row.clickable:hover .todo-title { color: var(--primary-dark, var(--primary)); }
.todo-meta { display: flex; align-items: center; gap: 6px; margin-top: 4px; flex-wrap: wrap; }
.todo-meta-text { font-size: 11px; color: var(--text-muted); }
.todo-badge {
  display: inline-flex; align-items: center; gap: 3px;
  font-size: 10.5px; line-height: 1.5; padding: 1px 7px; border-radius: 999px;
  background: var(--hover); color: var(--text-secondary); white-space: nowrap;
}
.badge-local { background: var(--primary-soft); color: var(--primary); font-weight: 500; }
.badge-cycle { background: var(--primary-soft); color: var(--primary-dark, var(--primary)); font-weight: 600; }
.badge-due { background: var(--hover); color: var(--text-secondary); }
.badge-warn { background: var(--warning-soft); color: var(--warning); font-weight: 600; }
.todo-acts { display: flex; gap: 3px; flex-shrink: 0; margin-top: 1px; opacity: 0.45; transition: opacity 0.15s; }
.todo-row:hover .todo-acts, .todo-row:focus-within .todo-acts { opacity: 1; }
.todo-act {
  border: 1px solid transparent; background: transparent; color: var(--text-muted); border-radius: 999px;
  font-size: 11px; line-height: 1.5; padding: 2px 8px; cursor: pointer; flex-shrink: 0; transition: all 0.15s;
}
.todo-act:hover { color: var(--primary); background: var(--surface); border-color: var(--border); }
.hidden-toggle {
  display: flex; align-items: center; justify-content: center; gap: 5px;
  font-size: 11.5px; color: var(--text-muted); padding: 9px 14px; border-top: 1px solid var(--border);
  background: var(--surface-2); cursor: pointer; transition: all 0.15s;
}
.hidden-toggle:hover { color: var(--primary); background: var(--primary-soft); }
.hidden-caret { font-size: 10px; opacity: 0.7; }
.hidden-row { opacity: 0.78; padding-top: 8px; padding-bottom: 8px; }
.hidden-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); margin: 7px 5px 0 6px; flex-shrink: 0; opacity: 0.5; }
.todo-empty {
  display: flex; flex-direction: column; align-items: center; gap: 8px;
  padding: 28px 16px; font-size: 12px; color: var(--text-muted);
}
.todo-empty-icon {
  width: 32px; height: 32px; border-radius: 50%; background: var(--primary-soft); color: var(--primary);
  display: flex; align-items: center; justify-content: center;
}

/* ========== 未处理工单 ========== */
.ticket-row {
  display: flex; align-items: center; gap: 10px; padding: 9px 15px;
  border-top: 1px solid var(--border); cursor: pointer; transition: background 0.15s;
}
.ticket-row:first-child { border-top: none; }
.ticket-row:hover { background: var(--primary-soft); }
.ticket-main { flex: 1; min-width: 0; }
.ticket-title { font-size: 12.5px; font-weight: 500; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ticket-meta { display: flex; align-items: center; gap: 6px; margin-top: 4px; flex-wrap: wrap; }
.badge-type { background: var(--primary-soft); color: var(--primary); font-weight: 500; }

/* ========== 提醒日程 ========== */
.reminder-row {
  display: flex; align-items: center; gap: 10px; padding: 8px 15px;
  border-top: 1px solid var(--border); cursor: pointer; transition: background 0.15s;
}
.reminder-row:first-child { border-top: none; }
.reminder-row:hover { background: var(--primary-soft); }
.reminder-when {
  font-size: 11px; font-family: var(--font-mono); color: var(--primary);
  background: var(--primary-soft); padding: 2px 8px; border-radius: 999px; flex-shrink: 0; white-space: nowrap;
}
.reminder-name { flex: 1; min-width: 0; font-size: 12.5px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reminder-row :deep(svg) { color: var(--text-muted); flex-shrink: 0; }
.reminder-empty { cursor: pointer; }
.reminder-empty:hover { color: var(--primary); }

/* ========== 需要时再打开 ========== */
.today-more {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 10px 14px; border: 1px dashed var(--border); border-radius: 12px;
  background: var(--surface-2);
}
.tm-label { font-size: 11px; color: var(--text-muted); margin-right: 2px; }
.tm-link {
  display: inline-flex; align-items: center; gap: 5px;
  height: 26px; padding: 0 10px; border-radius: 999px;
  border: 1px solid var(--border); background: var(--surface);
  color: var(--text-secondary); font-size: 11.5px; cursor: pointer; transition: all 0.15s;
}
.tm-link:hover { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }

/* ========== 首页快速入口：图标 + 角标数字 ========== */
.today-stats { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ts-chip {
  display: inline-flex; align-items: center; gap: 8px;
  height: 40px; padding: 0 12px 0 7px;
  border: 1px solid var(--border); border-radius: 12px;
  background: var(--surface); color: var(--text-secondary);
  font: inherit; font-size: 12.5px; cursor: pointer;
  box-shadow: var(--shadow-sm); transition: all 0.15s;
}
.ts-chip:hover { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); transform: translateY(-1px); }
.ts-ic {
  width: 26px; height: 26px; border-radius: 8px; flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--primary-soft); color: var(--primary);
}
.ts-ic.danger { background: var(--danger-soft, rgba(239, 68, 68, 0.12)); color: var(--danger); }
.ts-label { font-weight: 500; white-space: nowrap; }
.ts-num {
  min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--hover); color: var(--text-primary);
  font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap;
}
.ts-num.zero { background: var(--surface-2); color: var(--text-muted); font-weight: 500; }
.ts-num.danger { background: var(--danger-soft, rgba(239, 68, 68, 0.12)); color: var(--danger); }

/* ========== 首页弹层（今日重点 / 昨日简报） ========== */
.home-modal-mask {
  position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center; padding: 24px;
  background: rgba(15, 23, 42, 0.45);
}
.home-modal {
  width: 680px; max-width: 94vw; max-height: 84vh;
  display: flex; flex-direction: column; overflow: hidden;
  background: var(--surface); border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.28);
}
.home-modal.brief-modal { width: 820px; }
.home-modal-body { flex: 1; min-height: 0; overflow-y: auto; padding: 10px 0; }
.brief-modal-body { padding: 16px 20px 20px; }
.home-modal-tools { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

/* ========== 直接开发：输入框内「项目: [下拉，默认最近使用] + 任务正文」（借鉴飞书 /开发） ========== */
.ha-chip-dev { border-color: rgba(var(--primary-rgb), 0.35); color: var(--primary); }
.ha-chip-dev:hover, .ha-chip-dev.active { background: var(--primary); color: #fff; border-color: var(--primary); }
.ha-box.dev-on, .ha-box.mode-on { border-color: var(--primary); box-shadow: 0 0 0 4px var(--primary-soft); }
.dev-prefix { flex-shrink: 0; font-size: 11px; font-weight: 400; color: var(--text-muted); user-select: none; }
.dev-proj-pick { position: relative; flex-shrink: 0; }
/* 输入框内选项（项目 / 权限 / 工单项目）：小号浅色低对比，弱化存在感，突出输入框 */
.dev-proj-btn {
  display: inline-flex; align-items: center; gap: 4px;
  height: 26px; padding: 0 7px; max-width: 200px;
  border: 1px solid transparent; border-radius: 7px;
  background: transparent; color: var(--text-muted);
  font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer; transition: all 0.15s;
}
.dev-proj-btn:hover:not(:disabled) { background: var(--hover); color: var(--text-secondary); }
.dev-proj-btn:disabled { opacity: 0.55; cursor: default; }
.dev-proj-btn b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dev-proj-btn :deep(svg) { color: var(--text-muted); opacity: 0.75; flex-shrink: 0; }
.dev-proj-btn .dev-proj-caret { color: var(--text-muted); opacity: 0.6; }
.dev-opt-btn { padding-right: 5px; }
.dev-opt-menu { min-width: 230px; max-width: 300px; padding: 5px; }
.dev-opt-menu.dev-opt-menu-narrow { min-width: 140px; max-width: 220px; }
.dev-opt-menu .dev-menu-item { padding: 7px 8px; }
.dev-menu-main .dev-opt-desc {
  font-family: inherit; font-size: 10.5px; line-height: 1.4; white-space: normal;
}
.dev-proj-menu {
  position: absolute; top: calc(100% + 6px); left: 0; z-index: 40;
  min-width: 300px; max-width: 440px; max-height: 300px; overflow-y: auto;
  padding: 6px; display: flex; flex-direction: column; gap: 2px;
  background: var(--surface); border: 1px solid var(--border); border-radius: 11px;
  box-shadow: 0 12px 32px rgba(15, 23, 42, 0.18);
}
.dev-menu-item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 8px 9px; border: none; border-radius: 8px;
  background: transparent; color: var(--text-primary); font: inherit; text-align: left; cursor: pointer;
  transition: background 0.12s;
}
.dev-menu-item:hover, .dev-menu-item.on { background: var(--primary-soft); }
.dev-menu-item > :deep(svg) { color: var(--text-muted); flex-shrink: 0; }
.dev-menu-item.on > :deep(svg:first-child) { color: var(--primary); }
.dev-menu-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.dev-menu-main b { font-size: 12.5px; font-weight: 600; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dev-menu-main small { font-size: 10.5px; color: var(--text-muted); font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dev-menu-tag {
  flex-shrink: 0; font-size: 10px; padding: 1px 6px; border-radius: 999px;
  background: var(--warning-soft); color: var(--warning); white-space: nowrap;
}
.dev-menu-check { color: var(--primary) !important; }
.dev-menu-empty { display: flex; flex-direction: column; gap: 6px; padding: 12px 10px; font-size: 12px; color: var(--text-muted); }
.dev-menu-link {
  align-self: flex-start; border: none; background: none; padding: 0;
  color: var(--primary); font: inherit; font-size: 12px; cursor: pointer;
}
.dev-menu-link:hover { text-decoration: underline; }
.dev-mode-hint {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  margin-top: 9px; font-size: 11.5px; color: var(--text-muted); line-height: 1.55;
}
.dev-mode-hint code { font-family: var(--font-mono); font-size: 11px; background: var(--hover); color: var(--text-secondary); padding: 1px 5px; border-radius: 4px; }
.dev-hint-err { display: inline-flex; align-items: center; gap: 5px; color: var(--danger); }
.dev-hint-warn { display: inline-flex; align-items: center; gap: 5px; color: var(--warning); }
.dev-hint-danger { color: var(--text-secondary); font-weight: 600; }

/* ========== 响应式 ========== */
@media (max-width: 1080px) {
  .today-grid { grid-template-columns: minmax(0, 1fr); }
  .brief-card, .todo-card { max-height: none; }
}
@media (max-width: 720px) {
  .yday-grid { grid-template-columns: minmax(0, 1fr); }
  .yday-col + .yday-col { border-left: none; border-top: 1px solid var(--border); }
  .hero-ask { padding: 16px 14px; }
  .fc-go { display: none; }
  .ts-chip { flex: 1 1 calc(33.33% - 8px); min-width: 0; padding-right: 8px; }
  .home-modal-mask { padding: 12px; }
  .home-modal { max-height: 88vh; }
}
</style>
