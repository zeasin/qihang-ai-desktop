<template>
  <div class="config-view">
    <div class="content-header">
      <h1 class="content-title">设置</h1>
      <span v-if="appVersion" class="version-badge" title="应用版本号（package.json version）">v{{ appVersion }}</span>
    </div>

    <div class="content-body">

      <!-- 单笔记库 -->
      <div class="card">
        <h2>📚 笔记库</h2>
        <div class="text-muted mb-2">全应用只使用一个笔记库根目录：AI 摘要、工单、项目档案、记忆、简报等都写在这里。更换目录只改变应用读取的位置，不会移动磁盘上的文件。</div>
        <div v-if="!kbLibraries.length" class="text-muted mb-2" style="font-size:13px;">尚未配置笔记库。选择一个本地目录后，AI 对话、AI 摘要、工单与知识库方可使用。</div>
        <div v-for="lib in kbLibraries" :key="lib.id || lib.dir" class="kb-lib-row">
          <div class="kb-lib-main">
            <span class="kb-lib-name">📚 {{ lib.name }}</span>
            <span class="kb-lib-dir text-muted">{{ lib.dir }}</span>
            <span class="text-muted kb-lib-count">{{ lib.docCount || 0 }} 个笔记文件</span>
          </div>
          <div class="kb-lib-actions">
            <button class="text-btn" @click="changeLibDir(lib)">更换目录</button>
          </div>
        </div>
        <div style="margin-top:10px;display:flex;align-items:center;gap:10px;">
          <button class="btn btn-primary" @click="changeLibDir(kbLibraries[0])">{{ kbLibraries.length ? '📂 更换笔记库目录' : '📂 选择笔记库目录' }}</button>
          <button class="btn" :disabled="kbLayoutBusy" @click="ensureLayout" title="在笔记库下创建 qihang-work/ AI 工作区：目录树 + README + AGENTS 规则文件，并把旧版 AI活动/、日报/AI活动/ 的存量文件迁入（幂等，可重复执行）">{{ kbLayoutBusy ? '初始化中…' : '初始化 AI 工作区' }}</button>
          <span v-if="notesDirStatus" class="text-muted" :style="{ color: notesDirStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ notesDirStatus }}</span>
        </div>
        <div style="margin-top:10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="text-muted" style="font-size:13px;">待办文件（相对笔记库）：</span>
          <input v-model="todoFilePath" class="form-control" style="max-width:280px;" placeholder="qihang-work/待办.md" title="应用把本文件里的 - [ ] 当待办（勾选回写 [x]）；行内可写 @提醒 标记">
          <button class="btn btn-sm btn-secondary" @click="saveTodoFilePath">保存待办文件路径</button>
          <span v-if="todoFilePathStatus" class="text-muted" :style="{ color: todoFilePathStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ todoFilePathStatus }}</span>
        </div>
        <div v-if="kbLayoutResult" class="kb-layout-result">
          <div class="kb-layout-summary">
            {{ kbLayoutResult.ok
              ? `✅ 初始化完成 · 根目录 ${kbLayoutResult.root}`
              : `❌ 初始化失败：${kbLayoutResult.error}` }}
          </div>
          <div v-if="kbLayoutResult.ok" class="kb-layout-detail">
            <div>新建目录：<span :class="kbLayoutResult.createdDirs.length ? '' : 'text-muted'">{{ kbLayoutResult.createdDirs.join('、') || '（已存在，跳过）' }}</span></div>
            <div>写入文件：<span :class="kbLayoutResult.createdFiles.length ? '' : 'text-muted'">{{ kbLayoutResult.createdFiles.join('、') || '（已存在，跳过）' }}</span></div>
            <div>迁移旧文件：<span :class="kbLayoutResult.movedFiles.length ? '' : 'text-muted'">{{ kbLayoutResult.movedFiles.length ? kbLayoutResult.movedFiles.join('、') : '（无旧位置文件，跳过）' }}</span></div>
          </div>
        </div>
      </div>

      <!-- 对话模型配置 -->
      <div class="card">
        <h2>💬 对话模型配置</h2>
        <div class="text-muted mb-2">配置 AI 对话使用的模型接入点。选择「默认（DeepSeek）」只需填入 API Key 即可快速开始；选择「自定义」可配置任意 OpenAI 兼容接口（如 DeepSeek、Ollama、LM Studio 等）。配置完成后所有 AI 对话即可直接使用，无需安装终端工具。</div>

        <div v-if="!llmProviders.length" class="llm-empty">
          <div class="llm-empty-icon">🤖</div>
          <div class="text-muted" style="font-size:13px;">尚未配置任何 AI 接入点，使用下方「⚡ 快速配置」选择供应商并填入 API Key</div>
        </div>

        <div v-else class="llm-provider-table">
          <div class="llm-provider-thead">
            <span class="col-name">接入名称</span>
            <span class="col-url">服务地址</span>
            <span class="col-type">API 类型</span>
            <span class="col-models">模型数</span>
            <span class="col-actions">操作</span>
          </div>
          <div v-for="(prov, idx) in llmProviders" :key="idx" class="llm-provider-row">
            <div class="col-name">
              <span class="llm-prov-name">{{ prov.name || '未命名' }}</span>
            </div>
            <div class="col-url">
              <span class="llm-prov-url" :title="prov.baseUrl">{{ prov.baseUrl || '-' }}</span>
            </div>
            <div class="col-type">
              <span class="llm-prov-type">{{ apiTypeLabel(prov.api) }}</span>
            </div>
            <div class="col-models">
              <span class="badge badge-primary">{{ (prov.models || []).length }}</span>
            </div>
            <div class="col-actions">
              <button class="btn btn-sm btn-secondary" @click="openProviderModal(idx)">编辑</button>
              <button class="btn btn-sm btn-secondary" @click="openModelModal(idx)">管理模型</button>
              <button class="btn btn-sm btn-secondary" @click="testLlmProvider(idx)" :disabled="prov.testing">{{ prov.testing ? '测试中' : '测试' }}</button>
              <button class="btn btn-sm btn-danger" @click="removeLlmProvider(idx)">删除</button>
            </div>
          </div>
        </div>

        <div v-if="llmStatus" class="text-muted" :style="{ color: llmStatus.startsWith('✅') ? 'var(--success)' : llmStatus.startsWith('⏳') ? 'var(--warning)' : 'var(--danger)' }" style="margin-top:8px;display:block;">{{ llmStatus }}</div>

        <div class="text-muted" style="font-size:12px;margin-top:12px;">⚡ 快速配置：选择供应商，填写对应字段后点击「添加并生效」</div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:4px;">
          <div class="form-group" style="flex:0 0 210px;">
            <label style="font-size:12px;">供应商</label>
            <select v-model="quickKey" class="form-control" @change="onQuickKeyChange">
              <option v-for="(opt, k) in QUICK_OPTIONS" :key="k" :value="k">{{ opt.label }}</option>
            </select>
          </div>
          <template v-if="quickKey === 'custom'">
            <div class="form-group" style="flex:1;min-width:130px;">
              <label style="font-size:12px;">接入名称</label>
              <input v-model="quickName" type="text" class="form-control" placeholder="如 my-llm">
            </div>
            <div class="form-group" style="flex:1;min-width:220px;">
              <label style="font-size:12px;">服务地址（API Base URL）</label>
              <input v-model="quickBaseUrl" type="text" class="form-control" placeholder="https://api.example.com/v1">
            </div>
            <div class="form-group" style="flex:1;min-width:180px;">
              <label style="font-size:12px;">模型 ID（逗号分隔）</label>
              <input v-model="quickModels" type="text" class="form-control" placeholder="deepseek-chat, deepseek-reasoner">
            </div>
            <div class="form-group" style="flex:0 0 170px;">
              <label style="font-size:12px;">API 类型</label>
              <select v-model="quickApi" class="form-control">
                <option value="openai-completions">Chat Completions</option>
                <option value="openai-responses">Responses API</option>
                <option value="ollama">Ollama</option>
              </select>
            </div>
          </template>
          <div class="form-group" :style="quickKey === 'custom' ? 'flex:1;min-width:200px;' : 'flex:1;min-width:280px;'">
            <label style="font-size:12px;">API Key{{ quickKey === 'ollama' ? '（本地可留空）' : '' }}</label>
            <input v-model="quickApiKey" type="password" class="form-control" :placeholder="quickApiKeyPlaceholder">
          </div>
          <button class="btn btn-primary" @click="applyQuickConfig" :disabled="quickBusy">{{ quickBusy ? '保存中...' : quickKey === 'custom' ? '添加并生效' : '填入并生效' }}</button>
        </div>

        <div class="flex" style="gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center;">
          <button class="btn btn-primary" @click="openProviderModal(-1)">+ 自定义 Provider</button>
          <span v-if="llmProviders.length" class="badge badge-success">● 已配置 {{ llmProviders.length }} 个 Provider</span>
          <span class="text-muted" style="font-size:12px;">改动自动保存并立即生效</span>
        </div>
      </div>

      <!-- 后台任务模型 -->
      <div class="card">
        <h2>🧠 后台任务模型</h2>
        <div class="text-muted mb-2">昨日简报、会话摘要各有独立的专项模型设置，不选择时跟随 pi 默认模型。定时任务在创建/编辑任务时选择模型（重跑时也可临时换）；MCP 数据分类在点击分类时弹窗选模型；工具箱、问雷达、飞书对话也在各自位置单独设置模型。昨日简报生成失败时，可在首页的错误提示处临时换模型重试。</div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:flex-end;">
          <div class="form-group" style="flex:1;min-width:240px;">
            <label style="font-size:12px;">昨日简报模型（简报专属）</label>
            <select v-model="briefModelCfg" class="form-control">
              <option value="">默认{{ bgDefaultLabel ? '（' + bgDefaultLabel + '）' : '（pi 默认模型）' }}</option>
              <option v-for="m in bgModels" :key="'brief-' + m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}{{ m.configured ? '' : '（未配置 Key）' }}</option>
            </select>
          </div>
          <div class="form-group" style="flex:1;min-width:240px;">
            <label style="font-size:12px;">会话摘要模型（摘要专属）</label>
            <select v-model="digestModelCfg" class="form-control">
              <option value="">默认{{ bgDefaultLabel ? '（' + bgDefaultLabel + '）' : '（pi 默认模型）' }}</option>
              <option v-for="m in bgModels" :key="'digest-' + m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}{{ m.configured ? '' : '（未配置 Key）' }}</option>
            </select>
          </div>
          <button class="btn btn-primary" style="margin-bottom:12px;" :disabled="bgModelSaving" @click="saveBgModelConfig">{{ bgModelSaving ? '保存中…' : '保存' }}</button>
        </div>
        <div v-if="!bgModels.length" class="text-muted" style="font-size:12px;">尚未加载到可用模型，请先在上方配置模型接入点。</div>
        <span v-if="bgModelStatus" class="text-muted" :style="{ color: bgModelStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }" style="display:block;margin-top:8px;">{{ bgModelStatus }}</span>
      </div>

      <!-- 昨日简报 · 邮箱（IMAP） -->
      <div class="card">
        <h2>📬 昨日简报 · 邮箱（IMAP）</h2>
        <div class="text-muted mb-2">读取昨日邮件摘要纳入昨日简报：只读连接、不改邮件已读状态；正文截断 300 字并自动脱敏密码/验证码等凭据。QQ/163 等邮箱请填写「授权码 / 应用专用密码」，并先在邮箱设置中开启 IMAP。</div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:flex-end;">
          <div class="form-group" style="flex:0 0 180px;">
            <label style="font-size:12px;">IMAP 服务器</label>
            <input v-model="emailImapHost" type="text" class="form-control" placeholder="imap.qq.com">
          </div>
          <div class="form-group" style="flex:0 0 100px;">
            <label style="font-size:12px;">端口</label>
            <input v-model.number="emailImapPort" type="number" class="form-control" placeholder="993">
          </div>
          <div class="form-group" style="flex:1;min-width:200px;">
            <label style="font-size:12px;">邮箱账号</label>
            <input v-model="emailImapUser" type="text" class="form-control" placeholder="name@example.com">
          </div>
          <div class="form-group" style="flex:1;min-width:200px;">
            <label style="font-size:12px;">授权码 / 应用密码</label>
            <input v-model="emailImapPass" type="password" class="form-control" placeholder="邮箱授权码">
          </div>
        </div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:flex-end;">
          <div class="form-group" style="flex:0 0 140px;">
            <label style="font-size:12px;">文件夹</label>
            <input v-model="emailImapFolder" type="text" class="form-control" placeholder="INBOX">
          </div>
          <div class="form-group" style="flex:0 0 130px;">
            <label style="font-size:12px;">昨日最多读取</label>
            <input v-model.number="emailImapMaxMessages" type="number" class="form-control" placeholder="20" min="1" max="100">
          </div>
          <label style="display:flex;align-items:center;gap:6px;margin-bottom:12px;font-size:13px;">
            <input type="checkbox" v-model="emailImapSecure"> SSL/TLS
          </label>
          <label style="display:flex;align-items:center;gap:6px;margin-bottom:12px;font-size:13px;">
            <input type="checkbox" v-model="emailImapEnabled"> 启用邮箱数据源
          </label>
          <button class="btn btn-primary" style="margin-bottom:12px;" :disabled="emailSaving" @click="saveEmailConfig">{{ emailSaving ? '保存中…' : '保存' }}</button>
          <button class="btn btn-secondary" style="margin-bottom:12px;" :disabled="emailTesting" @click="testEmailConfig">{{ emailTesting ? '测试中…' : '测试连接' }}</button>
        </div>
        <span v-if="emailStatus" class="text-muted" :style="{ color: emailStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ emailStatus }}</span>
      </div>

      <!-- Agent 偏好记忆 -->
      <div class="card">
        <h2>📝 Agent 偏好记忆</h2>
        <div class="text-muted mb-2">把每次纠正 AI 的口径沉淀到这里：工单整理、会话摘要、昨日简报、日报、问雷达、工具箱等所有后台 AI 任务都会自动带上这些偏好，改完即生效、无需重启。文件存在笔记库根目录「Agent偏好.md」，也可以直接在 Obsidian / 笔记库里编辑。</div>
        <button class="btn btn-primary" @click="openPrefsModal">编辑偏好</button>
        <button class="btn btn-secondary" @click="openDraftsModal">🔔 待确认偏好{{ pendingDraftCount ? `（${pendingDraftCount}）` : '' }}</button>
        <span v-if="prefsStatus" style="font-size:12px;margin-left:10px;color:var(--success);">{{ prefsStatus }}</span>
      </div>

      <!-- AI 引擎版本 -->
      <div class="card">
        <h2>🧩 AI 引擎版本</h2>
        <div class="text-muted mb-2">pi 引擎运行在应用主进程内（使用应用内置 SDK，无需本机 CLI）。下列版本用于排查「模型/对话异常」这类版本不匹配问题。</div>
        <div class="engine-version-table">
          <div class="engine-version-row engine-version-head">
            <span>引擎</span>
            <span>应用内置 SDK</span>
            <span>本机安装版本</span>
            <span>状态</span>
          </div>
          <div class="engine-version-row">
            <span class="engine-version-name">pi agent</span>
            <span>{{ agentVersions?.pi?.sdk || (versionsLoading ? '检测中…' : '—') }}</span>
            <span>{{ agentVersions?.pi?.installed || (versionsLoading ? '检测中…' : '未安装（不影响使用）') }}</span>
            <span><span class="badge badge-success">应用内置运行</span></span>
          </div>
        </div>
        <div class="flex" style="gap:10px;margin-top:10px;align-items:center;flex-wrap:wrap;">
          <button class="btn btn-secondary" @click="loadAgentVersions" :disabled="versionsLoading">{{ versionsLoading ? '检测中…' : '重新检测' }}</button>
          <span v-if="versionsError" class="text-muted" style="font-size:12px;color:var(--danger);">{{ versionsError }}</span>
        </div>
      </div>

      <!-- 网络搜索配置 -->
      <div class="card">
        <h2>🔍 网络搜索配置</h2>
        <div class="text-muted mb-2">AI 对话、任务执行中使用的外网搜索。默认「自动引擎」免费可用（百度/Bing/DuckDuckGo 自动降级）；如需更稳定、中文效果更好的搜索，可配置 API Key（博查或 Serper，保存后自动优先使用）。</div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;">
          <div class="form-group" style="flex:0 0 220px;">
            <label style="font-size:12px;">搜索通道</label>
            <select v-model="searchProvider" class="form-control">
              <option value="auto">自动引擎（免费）</option>
              <option value="bocha">博查 Bocha（推荐，中文强）</option>
              <option value="serper">Serper (Google)</option>
            </select>
          </div>
          <div class="form-group" style="flex:1;min-width:260px;">
            <label style="font-size:12px;">API Key（选填）</label>
            <input v-model="searchApiKey" type="password" class="form-control" placeholder="选择博查/Serper 后填写对应 API Key">
          </div>
          <button class="btn btn-primary" @click="saveSearchConfig" style="margin-bottom:12px;">保存</button>
          <button class="btn btn-secondary" @click="testSearchConfig" style="margin-bottom:12px;" :disabled="searchTesting">{{ searchTesting ? '测试中...' : '测试' }}</button>
        </div>
        <span v-if="searchStatus" class="text-muted" :style="{ color: searchStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }" style="display:block;margin-top:8px;">{{ searchStatus }}</span>
      </div>

      <!-- Provider Edit Modal -->
      <div v-if="providerModalOpen" class="modal-overlay" @click.self="closeProviderModal">
        <div class="modal" style="width:520px;">
          <div class="modal-header">
            <h3>{{ editingProviderIndex === -1 ? '添加 Provider' : '编辑 Provider' }}</h3>
          </div>
          <div class="modal-body">
            <div class="form-group">
              <label>接入名称</label>
              <input v-model="providerForm.name" type="text" class="form-control" placeholder="如 deepseek / ollama / sensenova">
            </div>
            <div class="form-group">
              <label>服务地址（API Base URL）</label>
              <input v-model="providerForm.baseUrl" type="text" class="form-control" placeholder="https://api.deepseek.com/v1">
            </div>
            <div class="form-group">
              <label>API 类型</label>
              <select v-model="providerForm.api" class="form-control">
                <option value="openai-completions">Chat Completions (默认)</option>
                <option value="openai-responses">Responses API</option>
                <option value="ollama">Ollama</option>
              </select>
            </div>
            <div class="form-group">
              <label>API Key（Ollama 本地留空）</label>
              <input v-model="providerForm.apiKey" type="password" class="form-control" placeholder="sk-...">
            </div>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" @click="closeProviderModal">取消</button>
            <button class="btn btn-primary" @click="saveProviderFromModal">确定</button>
          </div>
        </div>
      </div>

      <!-- 偏好草稿审阅 Modal（自动沉淀：AI 提议、人拍板） -->
      <div v-if="draftsModalOpen" class="modal-overlay" @click.self="closeDraftsModal">
        <div class="modal" style="width:640px;max-height:82vh;display:flex;flex-direction:column;">
          <div class="modal-header">
            <h3>待确认偏好（{{ pendingDrafts.length }}）</h3>
          </div>
          <div class="modal-body" style="flex:1;min-height:0;overflow:auto;">
            <div v-if="!pendingDrafts.length" class="text-muted">
              暂无待确认的偏好草稿。AI 在对话或工单整理中发现你可能想沉淀的口径时，会在这里列出来等你确认；接受后自动追加进「Agent偏好.md」对应分类。
            </div>
            <div v-for="d in pendingDrafts" :key="d.id" style="border:1px solid var(--border);border-radius:8px;padding:12px;margin-bottom:10px;">
              <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">
                <span style="background:var(--surface-muted);border-radius:4px;padding:1px 8px;font-size:12px;">{{ d.category }}</span>
                <span class="text-muted" style="font-size:12px;">{{ d.source_kind === 'ticket' ? '来自工单修改' : '来自对话' }} · {{ d.created_at }}</span>
              </div>
              <textarea v-if="editingDraftId === d.id" v-model="editingDraftText"
                style="width:100%;min-height:56px;border:1px solid var(--border);border-radius:6px;padding:6px;background:var(--surface-muted);color:var(--text-primary);"></textarea>
              <div v-else style="white-space:pre-wrap;">{{ d.draft }}</div>
              <div style="margin-top:8px;text-align:right;">
                <template v-if="editingDraftId === d.id">
                  <button class="btn btn-secondary" @click="editingDraftId = 0">取消编辑</button>
                  <button class="btn btn-primary" :disabled="draftsBusy" @click="acceptDraft(d, editingDraftText)">保存并接受</button>
                </template>
                <template v-else>
                  <button class="btn btn-secondary" @click="startEditDraft(d)">编辑</button>
                  <button class="btn btn-secondary" :disabled="draftsBusy" @click="decideDraft(d.id, 'rejected')">拒绝</button>
                  <button class="btn btn-primary" :disabled="draftsBusy" @click="acceptDraft(d, d.draft)">接受</button>
                </template>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <span v-if="draftsMsg" :style="{ color: draftsOk ? 'var(--success)' : 'var(--danger)', fontSize: '12px', flex: 1, textAlign: 'left' }">{{ draftsMsg }}</span>
            <button class="btn btn-secondary" @click="closeDraftsModal">关闭</button>
          </div>
        </div>
      </div>

      <!-- Agent 偏好编辑 Modal -->
      <div v-if="prefsModalOpen" class="modal-overlay" @click.self="closePrefsModal">
        <div class="modal" style="width:920px;height:82vh;display:flex;flex-direction:column;">
          <div class="modal-header">
            <h3>Agent 偏好记忆 — Agent偏好.md</h3>
          </div>
          <div class="modal-body" style="flex:1;min-height:0;overflow:hidden;display:flex;">
            <MarkdownEditor v-model="prefsContent" :allow-image="false" :show-actions="false"
              placeholder="一行一条偏好，可用 ## 分类；以 > 开头的说明行不会注入给 AI" style="flex:1;" />
          </div>
          <div class="modal-footer">
            <span v-if="prefsError" style="color:var(--danger);font-size:12px;flex:1;text-align:left;">{{ prefsError }}</span>
            <button class="btn btn-secondary" @click="closePrefsModal">取消</button>
            <button class="btn btn-primary" :disabled="prefsSaving" @click="savePrefs">{{ prefsSaving ? '保存中…' : '保存' }}</button>
          </div>
        </div>
      </div>

      <!-- Model Management Modal -->
      <div v-if="modelModalOpen" class="modal-overlay" @click.self="closeModelModal">
        <div class="modal" style="width:720px;">
          <div class="modal-header">
            <h3>管理模型 — {{ llmProviders[modelModalProviderIndex]?.name || 'Provider' }}</h3>
          </div>
          <div class="modal-body">
            <div v-if="!modelEditList.length" class="text-muted" style="text-align:center;padding:20px;">暂无模型，点击下方按钮添加</div>
            <div v-for="(m, mi) in modelEditList" :key="mi" class="llm-model-edit-row">
              <div class="form-row" style="gap:8px;">
                <div class="form-group" style="flex:2;min-width:160px;margin-bottom:6px;">
                  <label style="font-size:11px;">模型 ID</label>
                  <input v-model="m.id" type="text" class="form-control" placeholder="如 deepseek-chat">
                </div>
                <div class="form-group" style="flex:1;min-width:120px;margin-bottom:6px;">
                  <label style="font-size:11px;">显示名称（可选）</label>
                  <input v-model="m.name" type="text" class="form-control" placeholder="Deepseek Chat">
                </div>
              </div>
              <div class="form-row" style="gap:8px;align-items:flex-end;">
                <div class="form-group" style="flex:1;min-width:100px;margin-bottom:6px;">
                  <label style="font-size:11px;">上下文窗口</label>
                  <input v-model.number="m.contextWindow" type="number" class="form-control" placeholder="1000000">
                </div>
                <div class="form-group" style="flex:1;min-width:100px;margin-bottom:6px;">
                  <label style="font-size:11px;">最大 Token</label>
                  <input v-model.number="m.maxTokens" type="number" class="form-control" placeholder="65535">
                </div>
                <div class="form-group" style="flex:0 0 auto;margin-bottom:6px;display:flex;align-items:center;gap:4px;padding-bottom:4px;">
                  <label style="font-size:11px;margin:0;">推理模型</label>
                  <input v-model="m.reasoning" type="checkbox" style="margin:0;">
                </div>
                <div class="form-group" style="flex:0 0 auto;margin-bottom:6px;display:flex;align-items:center;gap:4px;padding-bottom:4px;">
                  <label style="font-size:11px;margin:0;">支持图片</label>
                  <input type="checkbox" :checked="hasImageInput(m)" @change="toggleImageInput(m)" style="margin:0;">
                </div>
                <button class="btn btn-sm btn-danger" @click="removeModelRow(mi)">删除</button>
              </div>
            </div>
            <div style="margin-top:8px;">
              <button class="btn btn-secondary" @click="addModelRow">+ 添加模型</button>
            </div>
          </div>
          <div class="modal-footer">
            <button class="btn btn-secondary" @click="closeModelModal">取消</button>
            <button class="btn btn-primary" @click="saveModelsFromModal">保存模型</button>
          </div>
        </div>
      </div>

      <!-- 移动端（飞书） -->
      <div class="card">
        <h2>📱 移动端</h2>
        <div class="text-muted mb-2">手机指挥桌面端：<b>飞书</b>在飞书里 @助手 下发任务、收日报、审批与对话。</div>

        <h3>👥 用户管理（飞书身份 + 工单处理人）</h3>
        <div class="text-muted mb-2">一个用户 = 姓名 + 飞书 open_id + 通知 Webhook + 角色。<b>飞书 Bot 只允许这里已启用且绑定了 open_id 的用户使用</b>；事项页工单的「处理人」、指派通知也统一使用这份名单。</div>
        <div v-if="appUsers.length" style="margin-bottom:10px;">
          <div v-for="u in appUsers" :key="u.id"
               style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);"
               :style="u.enabled ? {} : { opacity: 0.55 }">
            <input v-model="u.name" type="text" class="form-control" style="flex:0 1 110px;min-width:90px;" placeholder="姓名" title="用户姓名（工单处理人与飞书对话里的「我」都用这个名字）">
            <input v-model="u.feishu_open_id" type="text" class="form-control" style="flex:1 1 220px;min-width:180px;" placeholder="飞书 open_id（ou_…）">
            <input v-model="u.webhook_url" type="text" class="form-control" style="flex:1 1 180px;min-width:150px;" placeholder="通知 Webhook（可选）" title="工单指派给该用户时通知的 webhook">
            <select v-model="u.role" class="form-control" style="flex:0 0 92px;" title="角色：管理员可管理用户；成员可被指派工单">
              <option value="admin">管理员</option>
              <option value="member">成员</option>
            </select>
            <button class="btn btn-secondary" style="font-size:12px;padding:3px 10px;"
                    :title="u.enabled ? '点击停用' : '点击启用'" @click="toggleUserEnabled(u)">
              {{ u.enabled ? '已启用' : '已停用' }}
            </button>
            <button class="btn btn-primary" style="font-size:12px;padding:3px 10px;" @click="saveUserRow(u)">保存</button>
            <button class="btn btn-danger" style="font-size:12px;padding:3px 10px;" @click="removeUserRow(u)">删除</button>
          </div>
        </div>
        <div v-else class="text-muted" style="font-size:12px;margin-bottom:8px;">
          还没有用户：至少添加一个管理员（你自己）并绑定飞书 open_id，飞书 Bot 才能使用。
        </div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;">
          <div class="form-group" style="flex:1;min-width:110px;">
            <label style="font-size:12px;">新用户姓名</label>
            <input v-model="newUserName" type="text" class="form-control" placeholder="例如：张三">
          </div>
          <div class="form-group" style="flex:1;min-width:200px;">
            <label style="font-size:12px;">飞书 open_id（可用下方「从最近发消息的人里选」）</label>
            <input v-model="newUserOpenId" type="text" class="form-control" placeholder="ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx">
          </div>
          <div class="form-group" style="flex:1;min-width:160px;">
            <label style="font-size:12px;">通知 Webhook（可选）</label>
            <input v-model="newUserWebhook" type="text" class="form-control" placeholder="https://…">
          </div>
          <div class="form-group" style="flex:0 0 100px;">
            <label style="font-size:12px;">角色</label>
            <select v-model="newUserRole" class="form-control">
              <option value="member">成员</option>
              <option value="admin">管理员</option>
            </select>
          </div>
          <button class="btn btn-primary" style="margin-bottom:12px;" @click="addUserRow">添加用户</button>
          <button class="btn btn-secondary" style="margin-bottom:12px;" @click="loadRecentSenders" :disabled="senderLoading">
            {{ senderLoading ? '查询中…' : '从最近发消息的人里选' }}
          </button>
        </div>
        <div v-if="feishuSenders.length" style="margin-bottom:6px;">
          <div v-for="s in feishuSenders" :key="'id-' + s.openId"
               style="font-size:13px;padding:4px 8px;cursor:pointer;border-radius:6px;display:inline-block;margin:2px 6px 2px 0;border:1px solid var(--border);"
               :style="newUserOpenId.trim() === s.openId ? { borderColor: 'var(--primary)', color: 'var(--primary)' } : {}"
               @click="pickSender(s)">
            {{ s.name || s.openId }}<span v-if="s.name" class="text-muted"> · {{ s.openId }}</span>
            <span class="text-muted"> · {{ s.chatType === 'p2p' ? '私聊' : (s.chatType === 'group' ? '群聊' : '点过卡片') }}</span>
          </div>
          <div class="text-muted" style="font-size:12px;">点名字即可填入新用户的 open_id 与姓名，再点「添加用户」。</div>
        </div>
        <div class="text-muted" style="font-size:12px;margin-top:4px;">
          飞书消息按发送者 open_id 匹配用户：匹配到已启用用户才允许使用对话，并知道「我」是谁；未登记或已停用的人会被拒绝，避免泄露知识库与项目信息。
          角色说明：<b>管理员</b> = 管理用户；<b>成员</b> = 可使用飞书对话、可被指派工单（更细的权限后续扩展）。
        </div>
        <div class="flex" style="gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px;">
          <span class="text-muted" style="font-size:12px;">已登记 {{ appUsers.length }} 人，其中启用 {{ appUsers.filter(u => u.enabled).length }} 人</span>
          <span v-if="userStatus" class="text-muted" :style="{ color: userStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ userStatus }}</span>
        </div>

        <hr class="mobile-divider">

        <h3>🔗 飞书 Webhook（群通知推送）</h3>
        <div class="text-muted mb-2">用于发送通知消息到飞书群（如日报、提醒等）。仅支持发送。</div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;">
          <div class="form-group" style="flex:1;min-width:300px;">
            <label style="font-size:12px;">Webhook URL</label>
            <input v-model="webhookUrl" type="text" class="form-control" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/...">
          </div>
          <button class="btn btn-primary" @click="saveWebhook" style="margin-bottom:12px;">保存</button>
          <button class="btn btn-secondary" @click="testWebhook" style="margin-bottom:12px;">测试</button>
        </div>
        <span v-if="webhookStatus" class="text-muted" :style="{ color: webhookStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ webhookStatus }}</span>

        <hr class="mobile-divider">

        <h3>📩 飞书 Bot（飞书内对话）</h3>
        <div class="text-muted mb-2">配置飞书自建应用凭据，连接到飞书事件订阅，实时接收和回复消息。</div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;">
          <div class="form-group" style="flex:1;min-width:200px;">
            <label style="font-size:12px;">App ID</label>
            <input v-model="feishuAppId" type="text" class="form-control" placeholder="飞书自建应用的 App ID">
          </div>
          <div class="form-group" style="flex:1;min-width:200px;">
            <label style="font-size:12px;">App Secret</label>
            <input v-model="feishuAppSecret" type="password" class="form-control" placeholder="飞书自建应用的 App Secret">
          </div>
          <div class="form-group" style="flex:1;min-width:240px;">
            <label style="font-size:12px;">对话模型</label>
            <select v-model="feishuModel" class="form-control">
              <option value="">默认{{ bgDefaultLabel ? '（' + bgDefaultLabel + '）' : '（pi 默认模型）' }}</option>
              <option v-for="m in bgModels" :key="'fs-' + m.pattern" :value="m.pattern">{{ m.providerLabel }} · {{ m.name }}{{ m.configured ? '' : '（未配置 Key）' }}</option>
            </select>
          </div>
        </div>
        <div class="text-muted" style="font-size:12px;margin-top:4px;">飞书 Bot 的首轮对话与「接着问」都使用这里选择的模型；不选择时跟随 pi 默认模型。</div>
        <div class="flex" style="gap:8px;margin-top:8px;">
          <button class="btn btn-primary" @click="saveFeishuBot">保存</button>
          <button class="btn btn-primary" @click="startFeishuBot">{{ feishuRunning ? '重启 Bot' : '启动 Bot' }}</button>
          <button v-if="feishuRunning" class="btn btn-danger" @click="stopFeishuBot">停止 Bot</button>
          <button class="btn btn-secondary" @click="testFeishuBot">测试</button>
          <span v-if="feishuRunning" class="badge badge-success">● 运行中</span>
          <span v-else class="badge badge-gray">○ 已停止</span>
          <span v-if="feishuConnText" class="text-muted" style="font-size:12px;"
                :style="{ color: feishuConnText.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ feishuConnText }}</span>
        </div>
        <span v-if="feishuStatus" class="text-muted" :style="{ color: feishuStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ feishuStatus }}</span>
        <div v-if="feishuRunning" class="flex" style="gap:8px;align-items:center;margin-top:6px;">
          <button class="btn btn-secondary" style="font-size:12px;padding:2px 10px;" @click="checkFeishuScopes" :disabled="scopeChecking">
            {{ scopeChecking ? '检查中…' : '检查接收权限' }}
          </button>
          <span v-if="feishuScopeText" class="text-muted" style="font-size:12px;"
                :style="{ color: feishuScopeOk ? 'var(--success)' : 'var(--danger)' }">{{ feishuScopeText }}</span>
        </div>

        <div style="margin-top:10px;">
          <div style="font-size:13px;font-weight:600;margin-bottom:4px;">飞书应用权限清单</div>
          <div class="text-muted" style="font-size:12px;margin-bottom:4px;">
            到飞书开放平台 → 你的自建应用 → 「开发配置」→「权限管理」，搜索并开通以下权限；每次改动后都要到「应用发布 → 版本管理与发布」创建版本并发布才会生效。状态随上方「检查接收权限」更新。
          </div>
          <table class="vars-table">
            <thead><tr><th>状态</th><th>权限 ID</th><th>显示名</th><th>用途</th></tr></thead>
            <tbody>
              <tr v-for="p in FEISHU_PERMISSIONS" :key="p.scope">
                <td style="white-space:nowrap;">
                  <span v-if="feishuPermState(p) === 'granted'" style="color: var(--success);">✅ 已开通</span>
                  <span v-else-if="feishuPermState(p) === 'missing'" style="color: var(--danger);">❌ 未开通</span>
                  <span v-else class="text-muted">{{ p.required ? '必需' : '可选' }}</span>
                </td>
                <td><code>{{ p.scope }}</code></td>
                <td>{{ p.name }}</td>
                <td>{{ p.usage }}</td>
              </tr>
            </tbody>
          </table>
          <div class="text-muted" style="font-size:12px;margin-top:6px;">
            ⚠️ 大权限 <code>im:message</code> 不能代替前两条接收权限：只开它时连接正常、群里 @ 也能用，但私聊消息飞书不会推送。
            另需在「事件与回调」订阅 <code>im.message.receive_v1</code>（长连接），完整步骤见「帮助 → 📩 飞书卡片交互」。
          </div>
        </div>

        <hr class="mobile-divider">

        <h3>🌐 手机网页访问（本机网关）</h3>
        <div class="text-muted mb-2">
          手机浏览器经 frp/nginx 打开桌面端网页对话。网关只监听 127.0.0.1，默认关闭；开启后生成一次性配对码，在手机页面输入即可。
        </div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;">
          <div class="form-group" style="min-width:120px;">
            <label style="font-size:12px;">端口</label>
            <input v-model="mobilePort" type="number" class="form-control" placeholder="8791" style="width:120px;">
          </div>
          <label class="flex" style="gap:6px;align-items:center;margin-bottom:18px;font-size:13px;cursor:pointer;">
            <input v-model="mobileEnabled" type="checkbox" :disabled="mobileBusy">
            开启移动端网关
          </label>
          <button class="btn btn-primary" @click="applyMobile" style="margin-bottom:12px;" :disabled="mobileBusy">应用</button>
          <button class="btn btn-secondary" @click="genMobilePairCode" style="margin-bottom:12px;" :disabled="mobileBusy || !mobileStatus.running">生成配对码</button>
        </div>
        <div class="flex" style="gap:12px;flex-wrap:wrap;align-items:center;">
          <span v-if="mobileStatus.running" class="badge badge-success">● 运行中</span>
          <span v-else class="badge badge-gray">○ 已停止</span>
          <span class="text-muted" style="font-size:12px;">监听：{{ mobileStatus.address || '—' }}</span>
          <span class="text-muted" style="font-size:12px;">已配对设备：{{ mobileStatus.devices }}</span>
        </div>
        <div v-if="mobilePairCode" class="text-muted" style="font-size:13px;margin-top:10px;">
          配对码 <b style="font-size:20px;letter-spacing:3px;">{{ mobilePairCode }}</b>
          <span style="font-size:12px;">（5 分钟内有效，配对成功后作废）</span>
        </div>
        <div v-if="mobileStatusMsg" class="text-muted" style="font-size:12px;margin-top:6px;"
             :style="{ color: mobileStatusMsg.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ mobileStatusMsg }}</div>

        <hr class="mobile-divider">

        <h3>🔗 frpc 内网穿透</h3>
        <div class="text-muted mb-2" style="font-size:12px;">
          由 App 托管 frpc：随 App 启动，异常退出自动重连。配置通常把本机 127.0.0.1:8791 映射到 VPS 的 18791。
        </div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;">
          <div class="form-group" style="flex:1;min-width:280px;">
            <label style="font-size:12px;">frpc 程序路径</label>
            <div class="flex" style="gap:6px;">
              <input v-model="frpcPath" type="text" class="form-control" placeholder="…\frpc.exe">
              <button class="btn btn-secondary" style="white-space:nowrap;" @click="pickFrpcFile('bin')" :disabled="frpcBusy">选择</button>
            </div>
          </div>
          <div class="form-group" style="flex:1;min-width:280px;">
            <label style="font-size:12px;">frpc 配置文件</label>
            <div class="flex" style="gap:6px;">
              <input v-model="frpcConfigPath" type="text" class="form-control" placeholder="…\frpc.toml">
              <button class="btn btn-secondary" style="white-space:nowrap;" @click="pickFrpcFile('config')" :disabled="frpcBusy">选择</button>
            </div>
          </div>
        </div>
        <div class="flex" style="gap:12px;flex-wrap:wrap;align-items:center;">
          <label class="flex" style="gap:6px;align-items:center;font-size:13px;cursor:pointer;">
            <input v-model="frpcEnabled" type="checkbox" :disabled="frpcBusy">
            随 App 启动 frpc
          </label>
          <button class="btn btn-primary" @click="applyFrpc" :disabled="frpcBusy">应用 / 重启</button>
          <span v-if="frpcStatus.running" class="badge badge-success">● 运行中{{ frpcStatus.pid ? ' · PID ' + frpcStatus.pid : '' }}</span>
          <span v-else class="badge badge-gray">○ 已停止</span>
          <span v-if="frpcStatus.restarts" class="text-muted" style="font-size:12px;">自动重连 {{ frpcStatus.restarts }} 次</span>
        </div>
        <div v-if="frpcStatus.lastError" class="text-muted" style="font-size:12px;margin-top:6px;color:var(--danger);">{{ frpcStatus.lastError }}</div>
        <div v-if="frpcMsg" class="text-muted" style="font-size:12px;margin-top:6px;"
             :style="{ color: frpcMsg.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }">{{ frpcMsg }}</div>
      </div>

      <!-- Agent Approval & Radar Notify -->
      <div class="card">
        <h2>🛡️ 智能体审批与雷达通知</h2>
        <div class="text-muted mb-2">
          审批通道：拦截 Claude Code / DSH 的权限请求，推送飞书审批卡（允许一次 / 本会话放行 / 拒绝），不设超时。
          雷达通知：智能体状态跃迁（开始运行 / 转入空闲，含 TRAE）推送到飞书。两者都要求飞书 Bot 已启动。
        </div>

        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;">
          <div class="form-group" style="flex:1;min-width:280px;">
            <label style="font-size:12px;">飞书接收会话 chat_id（审批卡与雷达通知都发这里；open.feishu.cn 群设置里可查）</label>
            <input v-model="feishuChatId" type="text" class="form-control" placeholder="oc_xxxxxxxxxxxxxxxx">
          </div>
          <button class="btn btn-secondary" style="margin-bottom:12px;" @click="listFeishuChats" :disabled="chatListLoading">
            {{ chatListLoading ? '查询中…' : '列出机器人所在会话' }}
          </button>
        </div>
        <div v-if="feishuChatList.length" style="margin-bottom:10px;">
          <div v-for="c in feishuChatList" :key="c.chatId"
               style="font-size:13px;padding:4px 8px;cursor:pointer;border-radius:6px;display:inline-block;margin:2px 6px 2px 0;border:1px solid var(--border);"
               @click="feishuChatId = c.chatId">
            {{ c.name || c.chatId }}
          </div>
        </div>

        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px;">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
            <input v-model="approverEnabled" type="checkbox"> 启用审批通道（随飞书 Bot 启停）
          </label>
        </div>

        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px;">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
            <input v-model="externalSessionHooksEnabled" type="checkbox"> 外部会话接入（Claude Code hooks / DSH / pi / OpenCode 插件）
          </label>
        </div>
        <div class="text-muted" style="font-size:12px;margin-top:4px;line-height:1.6;">
          默认关闭。关闭时不会往 <code>~/.claude/settings.json</code>、<code>~/.pi/agent/extensions/</code>、<code>~/.config/opencode/plugins/</code> 写入任何 hook/插件，之前自动部署的 Claude hooks / pi 扩展 / OpenCode 插件会被移除；
          DSH 的 dsh-approver 插件由 DSH 自带、不由本应用部署，但外部 DSH 会话发来的审批/上报请求同样会被忽略。
          你在终端 / Claude Code app / DSH / pi / opencode 里自己跑的会话不再把审批和完成通知发到飞书。飞书 <code>/开发</code>、桌面 Coding 工作区页派发、运行窗口等受管会话不受影响。
        </div>

        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;margin-top:10px;">
          <div class="form-group" style="flex:1;min-width:120px;">
            <label style="font-size:12px;">本地端口（外部会话 hook 指向它）</label>
            <input v-model="approverPort" type="text" class="form-control" placeholder="8790">
          </div>
          <div class="form-group" style="flex:2;min-width:240px;">
            <label style="font-size:12px;">dsh.cmd 路径（DSH 桌面端默认安装路径已内置，可覆盖）</label>
            <input v-model="dshPath" type="text" class="form-control" placeholder="留空用默认路径">
          </div>
          <div class="form-group" style="flex:2;min-width:240px;">
            <label style="font-size:12px;">claude 可执行文件路径（可选，留空用 PATH 中的 claude）</label>
            <input v-model="claudePath" type="text" class="form-control" placeholder="留空自动找 claude">
          </div>
        </div>

        <div class="flex" style="gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center;">
          <button class="btn btn-primary" @click="saveApproverConfig">保存</button>
          <button class="btn btn-secondary" @click="queryApproverStatus">查看状态</button>
          <span v-if="approverStatusText" class="text-muted" style="font-size:12px;">{{ approverStatusText }}</span>
        </div>
        <div v-if="approverStatus" class="text-muted" style="font-size:12px;margin-top:6px;">
          开关：{{ approverStatus.enabled ? '已启用' : '未启用' }} ｜ 服务：{{ approverStatus.running ? '● 运行中' : '○ 未运行' }}
          ｜ 端口：{{ approverStatus.port }} ｜ 挂起审批：{{ approverStatus.pending }} ｜ 托管会话：{{ approverStatus.sessions }}
          <template v-if="approverStatus.lastError"> ｜ 错误：{{ approverStatus.lastError }}</template>
        </div>

        <!-- pi CLI 终端上报扩展自动部署 -->
        <div style="margin-top:14px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--card-bg);">
          <div style="font-size:13px;font-weight:600;margin-bottom:4px;">pi CLI 终端上报扩展</div>
          <div class="text-muted" style="font-size:12px;margin-bottom:8px;">
            外部 pi CLI 终端的回合完成/失败通知与「接着问」依赖此扩展（不做工具审批拦截）。扩展随审批通道启动自动部署到
            <code>~/.pi/agent/extensions/pi-approver-gate.ts</code>，无需手动复制。
          </div>
          <div v-if="piGateStatus" class="text-muted" style="font-size:12px;margin-bottom:8px;">
            状态：
            <template v-if="piGateStatus.installed">
              <span style="color:var(--green);">● 已部署</span>（{{ actionLabel(piGateStatus.action) }}）
            </template>
            <template v-else-if="piGateStatus.action === 'failed'">
              <span style="color:var(--red);">● 部署失败</span>：{{ piGateStatus.error }}
            </template>
            <template v-else-if="piGateStatus.action === 'removed'">○ 已移除（外部会话接入关闭）</template>
            <template v-else>○ 未检测（审批通道未启动或未运行）</template>
            <template v-if="piGateStatus.target"> ｜ 路径：<code>{{ piGateStatus.target }}</code></template>
          </div>
          <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:center;">
            <button class="btn btn-secondary" style="font-size:12px;padding:4px 10px;"
                    @click="redeployGate" :disabled="gateDeploying">
              {{ gateDeploying ? '部署中…' : '重新部署' }}
            </button>
            <span v-if="gateStatusText" class="text-muted" style="font-size:12px;">{{ gateStatusText }}</span>
          </div>
        </div>

        <!-- OpenCode 插件自动部署 -->
        <div style="margin-top:14px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--card-bg);">
          <div style="font-size:13px;font-weight:600;margin-bottom:4px;">OpenCode 接入插件</div>
          <div class="text-muted" style="font-size:12px;margin-bottom:8px;">
            外部 opencode 会话（CLI/桌面端）的回合完成/失败通知、工具审批与「接着问」依赖此插件。插件随审批通道启动自动部署到
            <code>~/.config/opencode/plugins/qihang-gate.ts</code>，无需手动复制；文件变更后 opencode 自动热重载。
          </div>
          <div class="text-muted" style="font-size:12px;margin-bottom:8px;">
            审批是<b>双通道</b>：opencode 终端照常弹它自己的原生权限提示（不会被冻结、不会被改判）；
            只有 opencode <b>自己判为 ask</b> 的动作才会额外镜像一张飞书审批卡，
            飞书上的决策会回灌到<b>同一扇窗口</b>；终端先答了，飞书那张卡自动作废。
            <br />
            注：opencode 的 <code>opencode run</code> 非交互模式会直接拒绝无法当面确认的权限请求，
            所以飞书审批只在你<b>开着交互窗口</b>时可用。
          </div>
          <div v-if="openCodeGateStatus" class="text-muted" style="font-size:12px;margin-bottom:8px;">
            状态：
            <template v-if="openCodeGateStatus.installed">
              <span style="color:var(--green);">● 已部署</span>（{{ actionLabel(openCodeGateStatus.action) }}）
            </template>
            <template v-else-if="openCodeGateStatus.action === 'failed'">
              <span style="color:var(--red);">● 部署失败</span>：{{ openCodeGateStatus.error }}
            </template>
            <template v-else-if="openCodeGateStatus.action === 'removed'">○ 已移除（外部会话接入关闭）</template>
            <template v-else>○ 未检测（审批通道未启动或未运行）</template>
            <template v-if="openCodeGateStatus.target"> ｜ 路径：<code>{{ openCodeGateStatus.target }}</code></template>
          </div>
          <div class="form-group" style="margin-bottom:8px;">
            <label style="font-size:12px;">额外加严的动作（默认关闭，逗号分隔，如 shell,edit）</label>
            <input v-model="openCodeEscalateActions" type="text" class="form-control" placeholder="留空 = 只送审 opencode 规则命中 ask 的动作">
            <div class="text-muted" style="font-size:12px;">
              opencode 自己的权限规则命中 <code>ask</code> 的动作<b>始终</b>会送飞书审批；这里填的动作是在此基础上<b>额外加严</b>（连本该放行的也送审）。
              日常建议留空——否则 git status、git diff 这类读操作也会弹审批。
            </div>
            <div class="text-muted" style="font-size:12px;margin-top:6px;">
              想让「高危操作」走飞书审批，推荐改用 opencode 自己的规则（只命中危险命令），在
              <code>~/.config/opencode/opencode.jsonc</code> 里加：
            </div>
            <pre style="margin:4px 0 0;padding:8px;background:var(--card-bg);border:1px solid var(--border);border-radius:6px;font-size:11px;overflow:auto;white-space:pre-wrap;">{
  "permissions": [
    { "action": "shell", "resource": "rm *", "effect": "ask" },
    { "action": "shell", "resource": "git push *", "effect": "ask" },
    { "action": "shell", "resource": "git reset --hard *", "effect": "ask" },
    { "action": "external_directory", "resource": "*", "effect": "ask" }
  ]
}</pre>
          </div>
          <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:center;">
            <button class="btn btn-secondary" style="font-size:12px;padding:4px 10px;"
                    @click="redeployGate" :disabled="gateDeploying">
              {{ gateDeploying ? '部署中…' : '重新部署' }}
            </button>
          </div>
        </div>
      </div>

      <!-- Backup / Restore -->
      <div class="card">
        <h2>💾 数据备份与恢复</h2>
        <div class="text-muted mb-2">备份本地 SQLite 快照（会话、项目、待办、MCP 配置等全部数据）；恢复后需重启应用生效。</div>
        <div class="form-row" style="gap:8px;flex-wrap:wrap;align-items:end;margin-bottom:12px;">
          <div class="form-group" style="flex:1;min-width:300px;margin:0;">
            <label style="font-size:12px;">备份目录（建议选择其他盘符）</label>
            <div class="input-with-btn">
              <input v-model="backupDir" type="text" class="form-control" placeholder="默认 ~/.qihang-ai-desktop/backups" readonly>
              <button class="btn btn-secondary" @click="pickBackupDir">选择</button>
            </div>
          </div>
        </div>
        <div class="flex" style="gap:8px;flex-wrap:wrap;margin-bottom:12px;">
          <button class="btn btn-primary" @click="createBackup" :disabled="backupBusy">{{ backupBusy ? '备份中...' : '一键备份' }}</button>
          <button class="btn btn-secondary" @click="restoreBackup">从备份恢复...</button>
          <button class="btn btn-secondary" @click="openBackupDir">打开备份目录</button>
        </div>
        <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
          <label class="toggle" title="应用运行期间每小时检查一次，距上次备份超过 24 小时自动补一份">
            <input type="checkbox" v-model="autoBackupEnabled" @change="saveAutoBackup">
            <span class="slider"></span>
          </label>
          <span class="text-muted">自动备份（运行期间，距上次超 24 小时自动补一份）</span>
          <div class="form-group" style="margin:0 0 0 16px;display:flex;align-items:center;gap:6px;" title="备份不会被自动删除；需要腾空间时在这里手动清理">
            <label style="font-size:12px;margin:0;">清理旧备份，保留最近</label>
            <input v-model="backupRetention" type="number" min="1" max="365" class="form-control" style="width:80px;" @change="saveAutoBackup">
            <label style="font-size:12px;margin:0;">份</label>
            <button class="btn btn-sm btn-secondary" :disabled="backupBusy" @click="pruneBackups">清理</button>
          </div>
        </div>
        <span v-if="backupStatus" class="text-muted" :style="{ color: backupStatus.startsWith('✅') ? 'var(--success)' : backupStatus.startsWith('⏳') ? 'var(--warning)' : 'var(--danger)' }">{{ backupStatus }}</span>
        <div v-if="backupList.length" class="backup-list">
          <div class="backup-item" v-for="b in backupList" :key="b.path">
            <span class="backup-name">{{ b.name }}</span>
            <span class="backup-size">{{ formatSize(b.size) }}</span>
            <span class="backup-time">{{ formatTime(b.createdAt) }}</span>
            <button class="btn btn-sm btn-secondary" @click="restoreBackupFile(b)">恢复</button>
            <button class="btn btn-sm btn-danger" @click="deleteBackup(b)">删除</button>
          </div>
        </div>
      </div>

      <!-- 通用 -->
      <div class="card">
        <h2>🚀 通用</h2>
        <div class="text-muted mb-2">应用基础行为设置。</div>
        <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:center;">
          <label class="toggle" title="登录系统后自动启动应用">
            <input type="checkbox" v-model="launchAtStartup" @change="toggleLaunchAtStartup">
            <span class="slider"></span>
          </label>
          <span class="text-muted">开机自动启动</span>
        </div>
        <span v-if="startupStatus" class="text-muted" :style="{ color: startupStatus.startsWith('✅') ? 'var(--success)' : 'var(--danger)' }" style="display:block;margin-top:6px;">{{ startupStatus }}</span>
      </div>

      <!-- Agent Radar（智能体雷达） -->
      <div class="card">
        <h2>🛰 智能体雷达</h2>
        <div class="text-muted mb-2">
          监控本机其他 AI 编码工具（ZCode / Claude Code / Codex / OpenCode / Qoder / Trae / DSH / Pi / MiniMax Code / AutoClaw / StepCode）的运行状态，
          会话对话自动存档在本地（~/.qihang-ai-desktop/radar/），<b>不上传任何数据</b>。默认关闭，开启后生效。
        </div>
        <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
          <label class="toggle" title="开启后开始扫描本机 AI 工具的会话记录">
            <input type="checkbox" v-model="radarEnabled" @change="toggleRadar">
            <span class="slider"></span>
          </label>
          <span class="text-muted">开启雷达</span>
          <span class="badge" :class="radarRunning ? 'badge-success' : 'badge-gray'">
            {{ radarRunning ? '监控中' : (radarEnabled ? '启动中…' : '未开启') }}
          </span>
        </div>
        <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:end;margin-bottom:12px;">
          <div class="form-group" style="margin:0;">
            <label style="font-size:12px;">对话入库间隔（毫秒）</label>
            <input v-model="radarIntervalMs" type="number" min="10000" step="10000" class="form-control" style="width:140px;">
          </div>
          <div class="form-group" style="margin:0;">
            <label style="font-size:12px;">状态探针间隔（毫秒）</label>
            <input v-model="radarMonitorMs" type="number" min="1000" step="1000" class="form-control" style="width:140px;">
          </div>
          <div class="form-group" style="flex:1;min-width:260px;margin:0;">
            <label style="font-size:12px;">排除目录（逗号分隔，前缀匹配）</label>
            <input v-model="radarExclude" type="text" class="form-control" placeholder="如 D:\tmp,C:\scratch">
          </div>
        </div>
        <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:end;margin-bottom:12px;">
          <div class="form-group" style="margin:0;">
            <label style="font-size:12px;">自动冻结天数（0 = 关闭）</label>
            <input v-model="radarAutoFreezeDays" type="number" min="0" step="1" class="form-control" style="width:150px;">
          </div>
          <div class="form-group" style="margin:0;">
            <label style="font-size:12px;">活跃窗口（毫秒）</label>
            <input v-model="radarActiveWindowMs" type="number" min="30000" step="30000" class="form-control" style="width:140px;">
          </div>
          <div class="form-group" style="margin:0;">
            <label style="font-size:12px;">空闲超时（毫秒）</label>
            <input v-model="radarIdleTimeoutMs" type="number" min="30000" step="30000" class="form-control" style="width:140px;">
          </div>
        </div>
        <div class="form-group" style="margin-bottom:12px;">
          <label style="font-size:12px;">采集工具（不勾选任何一项 = 全部采集；路径留空 = 自动探测，工具装在非默认位置时手动指定源库路径）</label>
          <div style="display:flex;flex-direction:column;gap:6px;">
            <div v-for="t in RADAR_TOOLS" :key="t.id" style="display:flex;gap:8px;align-items:center;">
              <label class="text-muted" style="font-size:12px;display:flex;align-items:center;gap:4px;cursor:pointer;margin:0;width:120px;flex-shrink:0;">
                <input type="checkbox" :value="t.id" v-model="radarTools"> {{ t.label }}
              </label>
              <input v-model="radarToolPaths[t.id]" type="text" class="form-control" style="flex:1;font-size:12px;" placeholder="源库路径（留空自动探测）">
            </div>
          </div>
        </div>
        <div class="flex" style="gap:8px;flex-wrap:wrap;align-items:center;">
          <button class="btn btn-primary" @click="saveRadarCfg" :disabled="radarBusy">保存设置</button>
          <button class="btn btn-secondary" @click="scanRadarNow" :disabled="radarBusy || !radarEnabled">立即扫描</button>
          <router-link class="btn btn-secondary" to="/radar">打开雷达</router-link>
        </div>
        <span v-if="radarStatus" class="text-muted" :style="{ color: radarStatus.startsWith('✅') ? 'var(--success)' : radarStatus.startsWith('⏳') ? 'var(--warning)' : 'var(--danger)' }">{{ radarStatus }}</span>
      </div>

      </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { promptDialog } from '@/composables/usePromptDialog';
import MarkdownEditor from '@/components/MarkdownEditor.vue';

const API = window.electronAPI;

// 应用版本号（页头徽章，来源 app.getVersion()，即 package.json 的 version）
const appVersion = ref('');

// Agent 偏好记忆（笔记库根目录 Agent偏好.md，自动注入所有后台 AI 任务）
const prefsModalOpen = ref(false);
const prefsContent = ref('');
const prefsMtime = ref<number | undefined>(undefined);
const prefsSaving = ref(false);
const prefsError = ref('');
const prefsStatus = ref('');

async function openPrefsModal() {
  prefsModalOpen.value = true;
  prefsError.value = '';
  try {
    const r: any = await API.prefs.get();
    if (r && r.ok) {
      prefsContent.value = r.content || '';
      prefsMtime.value = r.mtimeMs;
    } else {
      prefsContent.value = '';
      prefsMtime.value = undefined;
      prefsError.value = (r && r.error) || '读取失败';
    }
  } catch (e: any) {
    prefsError.value = (e && e.message) || '读取失败';
  }
}
function closePrefsModal() { prefsModalOpen.value = false; }

// 偏好自动沉淀草稿审阅（AI 提议 → 人拍板 → 接受后追加进 Agent偏好.md）
const draftsModalOpen = ref(false);
const pendingDrafts = ref<any[]>([]);
const pendingDraftCount = ref(0);
const draftsBusy = ref(false);
const draftsMsg = ref('');
const draftsOk = ref(false);
const editingDraftId = ref(0);
const editingDraftText = ref('');

async function refreshDraftCount() {
  try {
    const r: any = await API.prefsDrafts.pendingCount();
    if (r && r.ok) pendingDraftCount.value = r.count || 0;
  } catch {}
}
async function loadPendingDrafts() {
  try {
    const r: any = await API.prefsDrafts.list('pending');
    if (r && r.ok) {
      pendingDrafts.value = r.drafts || [];
      pendingDraftCount.value = pendingDrafts.value.length;
    }
  } catch (e: any) {
    draftsMsg.value = (e && e.message) || '加载失败';
    draftsOk.value = false;
  }
}
async function openDraftsModal() {
  draftsModalOpen.value = true;
  draftsMsg.value = '';
  editingDraftId.value = 0;
  await loadPendingDrafts();
}
function closeDraftsModal() { draftsModalOpen.value = false; }
function startEditDraft(d: any) { editingDraftId.value = d.id; editingDraftText.value = d.draft; }
async function acceptDraft(d: any, text: string) {
  draftsBusy.value = true;
  draftsMsg.value = '';
  try {
    const r: any = await API.prefsDrafts.decide(d.id, 'accepted', text);
    if (r && r.ok) {
      draftsMsg.value = '✅ 已写入 Agent偏好.md，下一个后台 AI 任务即生效';
      draftsOk.value = true;
      editingDraftId.value = 0;
      await loadPendingDrafts();
    } else {
      draftsMsg.value = (r && r.error) || '操作失败';
      draftsOk.value = false;
    }
  } catch (e: any) {
    draftsMsg.value = (e && e.message) || '操作失败';
    draftsOk.value = false;
  }
  draftsBusy.value = false;
}
async function decideDraft(id: number, decision: 'accepted' | 'rejected') {
  draftsBusy.value = true;
  draftsMsg.value = '';
  try {
    const r: any = await API.prefsDrafts.decide(id, decision);
    if (r && r.ok) {
      await loadPendingDrafts();
    } else {
      draftsMsg.value = (r && r.error) || '操作失败';
      draftsOk.value = false;
    }
  } catch (e: any) {
    draftsMsg.value = (e && e.message) || '操作失败';
    draftsOk.value = false;
  }
  draftsBusy.value = false;
}

async function savePrefs() {
  prefsSaving.value = true;
  prefsError.value = '';
  try {
    const r: any = await API.prefs.save(prefsContent.value, prefsMtime.value);
    if (r && r.ok) {
      prefsMtime.value = r.mtimeMs;
      prefsStatus.value = '✅ 已保存，下一次后台 AI 任务即生效';
      setTimeout(() => { prefsStatus.value = ''; }, 5000);
      prefsModalOpen.value = false;
    } else {
      prefsError.value = (r && r.error) || '保存失败';
      if (r && r.currentMtimeMs) prefsMtime.value = r.currentMtimeMs;
    }
  } catch (e: any) {
    prefsError.value = (e && e.message) || '保存失败';
  }
  prefsSaving.value = false;
}

const projects = ref<any[]>([]);

const webhookUrl = ref('');
const webhookStatus = ref('');

// 昨日简报 · 邮箱（IMAP）
const emailImapEnabled = ref(true);
const emailImapHost = ref('');
const emailImapPort = ref(993);
const emailImapSecure = ref(true);
const emailImapUser = ref('');
const emailImapPass = ref('');
const emailImapFolder = ref('INBOX');
const emailImapMaxMessages = ref(20);
const emailSaving = ref(false);
const emailTesting = ref(false);
const emailStatus = ref('');

async function saveEmailConfig() {
  emailSaving.value = true;
  try {
    await API.config.set({
      emailImapEnabled: emailImapEnabled.value ? '1' : '0',
      emailImapHost: emailImapHost.value.trim(),
      emailImapPort: String(Number(emailImapPort.value) || (emailImapSecure.value ? 993 : 143)),
      emailImapSecure: emailImapSecure.value ? '1' : '0',
      emailImapUser: emailImapUser.value.trim(),
      emailImapPass: emailImapPass.value.trim(),
      emailImapFolder: emailImapFolder.value.trim() || 'INBOX',
      emailImapMaxMessages: String(Math.min(100, Math.max(1, Number(emailImapMaxMessages.value) || 20))),
    });
    emailStatus.value = '✅ 已保存，下次生成昨日简报时生效';
    setTimeout(() => { if (emailStatus.value.startsWith('✅')) emailStatus.value = ''; }, 4000);
  } catch (e: any) {
    emailStatus.value = '❌ ' + (e?.message || '保存失败');
  } finally { emailSaving.value = false; }
}

async function testEmailConfig() {
  if (!emailImapHost.value.trim() || !emailImapUser.value.trim() || !emailImapPass.value.trim()) {
    emailStatus.value = '❌ 请先填写 IMAP 服务器、邮箱账号和授权码/密码';
    return;
  }
  emailTesting.value = true;
  emailStatus.value = '⏳ 正在连接…';
  try {
    const r = await API.email.test({
      host: emailImapHost.value.trim(),
      port: Number(emailImapPort.value) || (emailImapSecure.value ? 993 : 143),
      secure: emailImapSecure.value,
      user: emailImapUser.value.trim(),
      pass: emailImapPass.value.trim(),
      folder: emailImapFolder.value.trim() || 'INBOX',
    });
    emailStatus.value = r.ok
      ? `✅ 连接成功（${r.mailbox || 'INBOX'} 共 ${r.total ?? 0} 封邮件）`
      : '❌ ' + (r.error || '连接失败');
  } catch (e: any) {
    emailStatus.value = '❌ ' + (e?.message || '请求失败');
  } finally { emailTesting.value = false; }
}

const feishuAppId = ref('');
const feishuAppSecret = ref('');
const feishuModel = ref('');
const feishuRunning = ref(false);
const feishuStatus = ref('');

// 统一用户管理：飞书身份（open_id）+ 工单处理人（webhook）+ 角色
const appUsers = ref<any[]>([]);
const userStatus = ref('');
const newUserName = ref('');
const newUserOpenId = ref('');
const newUserWebhook = ref('');
const newUserRole = ref<'admin' | 'member'>('member');
let userStatusTimer: number | undefined;
function flashUserStatus(msg: string) {
  userStatus.value = msg;
  if (userStatusTimer) clearTimeout(userStatusTimer);
  if (msg.startsWith('✅')) userStatusTimer = window.setTimeout(() => { if (userStatus.value === msg) userStatus.value = ''; }, 3000);
}
async function loadUsers() {
  try { appUsers.value = await API.users.list(); } catch { appUsers.value = []; }
}
async function addUserRow() {
  const name = newUserName.value.trim();
  if (!name) { flashUserStatus('❌ 请填写用户姓名'); return; }
  try {
    const r = await API.users.add({
      name,
      feishu_open_id: newUserOpenId.value.trim(),
      webhook_url: newUserWebhook.value.trim(),
      role: newUserRole.value,
    });
    if (!r.ok) { flashUserStatus('❌ ' + (r.error || '添加失败')); return; }
    newUserName.value = ''; newUserOpenId.value = ''; newUserWebhook.value = ''; newUserRole.value = 'member';
    await loadUsers();
    flashUserStatus('✅ 用户已添加');
  } catch (e: any) { flashUserStatus('❌ ' + (e.message || '添加失败')); }
}
async function saveUserRow(u: any) {
  try {
    const r = await API.users.update(u.id, {
      name: String(u.name || '').trim(),
      feishu_open_id: String(u.feishu_open_id || '').trim(),
      webhook_url: String(u.webhook_url || '').trim(),
      role: u.role,
      enabled: !!u.enabled,
    });
    if (!r.ok) { flashUserStatus('❌ ' + (r.error || '保存失败')); await loadUsers(); return; }
    await loadUsers();
    flashUserStatus('✅ 用户已保存');
  } catch (e: any) { flashUserStatus('❌ ' + (e.message || '保存失败')); }
}
async function toggleUserEnabled(u: any) {
  try {
    const r = await API.users.update(u.id, { enabled: !u.enabled });
    if (!r.ok) { flashUserStatus('❌ ' + (r.error || '操作失败')); return; }
    await loadUsers();
    flashUserStatus('✅ 已' + (u.enabled ? '停用' : '启用'));
  } catch (e: any) { flashUserStatus('❌ ' + (e.message || '操作失败')); }
}
async function removeUserRow(u: any) {
  if (!confirm(`删除用户「${u.name}」？（已有工单上的处理人名字与流转历史不受影响）`)) return;
  try {
    const r = await API.users.remove(u.id);
    if (!r.ok) { flashUserStatus('❌ ' + (r.error || '删除失败')); return; }
    await loadUsers();
    flashUserStatus('✅ 用户已删除');
  } catch (e: any) { flashUserStatus('❌ ' + (e.message || '删除失败')); }
}

const feishuSenders = ref<FeishuSender[]>([]);
const senderLoading = ref(false);
// 长连接状态：Bot「运行中」不代表连接通着，断开 / 重连要能看出来
const feishuConn = ref<FeishuConnInfo | null>(null);
let connTimer: number | undefined;
const feishuConnText = computed(() => {
  const c = feishuConn.value;
  if (!feishuRunning.value || !c) return '';
  if (c.state === 'connected') {
    return c.lastEventAt
      ? `✅ 长连接正常，最近收到事件 ${new Date(c.lastEventAt).toLocaleTimeString('zh-CN', { hour12: false })}`
      : '✅ 长连接正常（启动后还没收到过事件）';
  }
  if (c.state === 'reconnecting') return '⚠️ 长连接断开，正在重连…';
  if (c.state === 'connecting') return '⚠️ 长连接建立中…';
  if (c.state === 'failed') return '❌ 长连接已断开，30 秒后自动重建';
  return '';
});

async function loadFeishuConn() {
  try { feishuConn.value = await API.feishu.connection(); } catch { /* ignore */ }
}

function pickSender(s: FeishuSender) {
  newUserOpenId.value = s.openId;
  if (s.name && !newUserName.value.trim()) newUserName.value = s.name;
}

async function loadRecentSenders() {
  senderLoading.value = true;
  try {
    feishuSenders.value = await API.feishu.recentSenders();
    if (!feishuSenders.value.length) {
      feishuStatus.value = '还没有记录：Bot 启动后在群里 @ 它发一句，或点一下卡片按钮，再点这里就有了';
      setTimeout(() => { if (feishuStatus.value.startsWith('还没有')) feishuStatus.value = ''; }, 6000);
    }
  } catch (e: any) { feishuStatus.value = '❌ ' + (e.message || '查询失败'); }
  finally { senderLoading.value = false; }
}

// 接收权限自检：连接通着也可能收不到——飞书按应用开通的具体权限决定推不推私聊 / 群 @ 消息
const feishuScope = ref<FeishuScopeCheck | null>(null);
const scopeChecking = ref(false);
const SCOPE_FIX: Record<string, string> = {
  'im:message.p2p_msg:readonly': '「读取用户发给机器人的单聊消息」im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly': '「接收群聊中@机器人消息事件」im:message.group_at_msg:readonly',
};
const feishuScopeOk = computed(() => !!feishuScope.value?.ok);
const feishuScopeText = computed(() => {
  const c = feishuScope.value;
  if (!c) return '';
  if (c.error) return '⚠️ 接收权限检查失败：' + c.error;
  if (c.ok) return '✅ 私聊与群 @ 消息的接收权限都已开通';
  return c.missing
    .map((m) => `⚠️ ${m.label}：到飞书开放平台 → 本应用 → 权限管理，开通 ${SCOPE_FIX[m.scope] || m.scope}，再创建版本并发布`)
    .join('；');
});

async function checkFeishuScopes() {
  if (!feishuRunning.value) return;
  scopeChecking.value = true;
  try {
    feishuScope.value = await API.feishu.scopeCheck();
  } catch (e: any) {
    feishuScope.value = { ok: false, missing: [], granted: [], error: e.message || '查询失败' };
  } finally { scopeChecking.value = false; }
}

// 飞书应用权限清单：必需 + 工作台各功能用到的可选权限；任一 anyOf 命中即视为已开通
const FEISHU_PERMISSIONS = [
  { scope: 'im:message.p2p_msg:readonly', name: '读取用户发给机器人的单聊消息', usage: '接收私聊消息（必需；群里正常、私聊没反应通常缺这条）', required: true, anyOf: ['im:message.p2p_msg', 'im:message.p2p_msg:readonly'] },
  { scope: 'im:message.group_at_msg:readonly', name: '接收群聊中@机器人消息事件', usage: '接收群里 @机器人的消息（必需）', required: true, anyOf: ['im:message.group_at_msg', 'im:message.group_at_msg:readonly', 'im:message.group_at_msg.include_bot:readonly'] },
  { scope: 'im:message:send_as_bot', name: '以应用的身份发消息', usage: '发送回复文本与交互卡片（必需）', required: true, anyOf: ['im:message:send_as_bot'] },
  { scope: 'im:resource', name: '获取与上传图片或文件资源', usage: '接收图片消息：下载图片交给 AI（可选）', required: false, anyOf: ['im:resource'] },
  { scope: 'im:chat:readonly', name: '获取群组信息', usage: '「列出机器人所在会话」，选择审批通知群 chat_id（可选）', required: false, anyOf: ['im:chat:readonly', 'im:chat'] },
  { scope: 'im:chat.members:read', name: '获取群成员信息', usage: '群聊里补全提问人姓名，仅显示用（可选）', required: false, anyOf: ['im:chat.members:read', 'im:chat:read', 'im:chat:readonly', 'im:chat'] },
  { scope: 'im:message:readonly', name: '获取单聊、群组消息', usage: '读取消息资源的兜底权限（可选）', required: false, anyOf: ['im:message:readonly', 'im:message'] },
];
function feishuPermState(p: { anyOf: string[] }): 'granted' | 'missing' | 'unknown' {
  const c = feishuScope.value;
  if (!c || c.error || !c.granted || !c.granted.length) return 'unknown';
  return p.anyOf.some((s) => c.granted.includes(s)) ? 'granted' : 'missing';
}

// 移动端本机网关
const mobileEnabled = ref(false);
const mobilePort = ref('8791');
const mobileStatus = ref<any>({ running: false, port: 0, address: '', devices: 0, clients: 0 });
const mobilePairCode = ref('');
const mobileBusy = ref(false);
const mobileStatusMsg = ref('');

// frpc 内网穿透托管
const frpcEnabled = ref(false);
const frpcPath = ref('');
const frpcConfigPath = ref('');
const frpcStatus = ref<any>({
  running: false, pid: null, enabled: false, binPath: '', configPath: '',
  startedAt: 0, restarts: 0, lastError: '', lastExit: '',
});
const frpcBusy = ref(false);
const frpcMsg = ref('');

// 智能体审批与雷达通知
const feishuChatId = ref('');
const approverEnabled = ref(false);
const externalSessionHooksEnabled = ref(false);
const approverPort = ref('8790');
const dshPath = ref('');
const claudePath = ref('');
const openCodeEscalateActions = ref('');
const feishuChatList = ref<{ chatId: string; name: string }[]>([]);
const chatListLoading = ref(false);
const approverStatus = ref<any>(null);
const approverStatusText = ref('');

// pi CLI 终端审批扩展部署
const piGateStatus = ref<any>(null);
const openCodeGateStatus = ref<any>(null);
const gateDeploying = ref(false);
const gateStatusText = ref('');

const schedulerRunning = ref(false);

// 网络搜索
const searchProvider = ref('auto');
const searchApiKey = ref('');
const searchStatus = ref('');
const searchTesting = ref(false);

// 对话模型（支持多个接入，每个接入可含多个模型）
interface LlmModelEntry {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  compat?: any;
  [k: string]: any;
}
interface LlmProviderRow {
  name: string;
  baseUrl: string;
  apiKey: string;
  api: string;
  models: LlmModelEntry[];
  modelNamesText: string;
  testing: boolean;
  status: string;
}
const llmProviders = ref<LlmProviderRow[]>([]);
const llmStatus = ref('');
const notesDirStatus = ref('');
const todoFilePath = ref('qihang-work/待办.md');
const todoFilePathStatus = ref('');
async function saveTodoFilePath() {
  const v = String(todoFilePath.value || '').trim().replace(/\\/g, '/').replace(/^\.?\//, '');
  if (!v || !/\.md$/i.test(v) || v.includes('..')) {
    todoFilePathStatus.value = '❌ 请填写相对笔记库的 .md 路径（如 qihang-work/待办.md）';
    return;
  }
  try {
    await API.config.set({ todoFilePath: v });
    todoFilePath.value = v;
    todoFilePathStatus.value = '✅ 已保存，下次扫描生效';
    setTimeout(() => { todoFilePathStatus.value = ''; }, 3000);
  } catch (e: any) {
    todoFilePathStatus.value = '❌ ' + (e?.message || '保存失败');
  }
}

// AI 引擎版本（应用内置 SDK vs 本机安装 CLI）
const agentVersions = ref<{
  pi: { sdk: string | null; installed: string | null };
} | null>(null);
const versionsLoading = ref(false);
const versionsError = ref('');

async function loadAgentVersions() {
  versionsLoading.value = true;
  versionsError.value = '';
  try { agentVersions.value = await API.agent.versions(); }
  catch {
    agentVersions.value = null;
    versionsError.value = '版本检测失败，请重启应用后再试';
  }
  finally { versionsLoading.value = false; }
}

// 后台任务模型（仅昨日简报 / 会话摘要两个专项；定时任务在任务上选模型，MCP 分类点击时弹窗选模型，工具箱、问雷达不在此列）
const bgModels = ref<{ providerLabel: string; name: string; pattern: string; configured: boolean }[]>([]);
const bgDefaultLabel = ref('');
const briefModelCfg = ref('');
const digestModelCfg = ref('');
const bgModelSaving = ref(false);
const bgModelStatus = ref('');

async function loadBgModels() {
  try {
    const res = await API.pi.models();
    bgModels.value = (res?.models || []).filter((m: any) => m.pattern);
    const dp = String(res?.defaultPattern || '');
    const dm = bgModels.value.find((m: any) => m.pattern === dp);
    bgDefaultLabel.value = dp ? (dm ? `${dm.providerLabel} · ${dm.name}` : dp) : '';
  } catch { bgModels.value = []; }
}

async function saveBgModelConfig() {
  bgModelSaving.value = true;
  try {
    await API.config.set({ briefModel: briefModelCfg.value, digestModel: digestModelCfg.value });
    bgModelStatus.value = '✅ 已保存，下次后台任务生效';
  } catch (e: any) {
    bgModelStatus.value = '❌ ' + (e?.message || '保存失败');
  } finally {
    bgModelSaving.value = false;
    setTimeout(() => { bgModelStatus.value = ''; }, 4000);
  }
}

// Provider modal state
const providerModalOpen = ref(false);
const editingProviderIndex = ref(-1);
const providerForm = ref<{ name: string; baseUrl: string; apiKey: string; api: string }>({ name: '', baseUrl: '', apiKey: '', api: 'openai-completions' });

// Model modal state
const modelModalOpen = ref(false);
const modelModalProviderIndex = ref(-1);
const modelEditList = ref<LlmModelEntry[]>([]);

function apiTypeLabel(api: string): string {
  if (api === 'openai-responses') return 'Responses API';
  if (api === 'ollama') return 'Ollama';
  return 'Chat Completions';
}

function openProviderModal(idx: number) {
  editingProviderIndex.value = idx;
  if (idx >= 0 && llmProviders.value[idx]) {
    const p = llmProviders.value[idx];
    providerForm.value = { name: p.name, baseUrl: p.baseUrl, apiKey: p.apiKey, api: p.api || 'openai-completions' };
  } else {
    providerForm.value = { name: '', baseUrl: '', apiKey: '', api: 'openai-completions' };
  }
  providerModalOpen.value = true;
}

function closeProviderModal() {
  providerModalOpen.value = false;
}

async function saveProviderFromModal() {
  const form = providerForm.value;
  if (!form.name.trim()) { llmStatus.value = '❌ 请填写接入名称'; return; }
  if (!form.baseUrl.trim()) { llmStatus.value = '❌ 请填写服务地址'; return; }
  const isNew = editingProviderIndex.value === -1;
  if (isNew) {
    const entry: LlmProviderRow = {
      name: form.name.trim(),
      baseUrl: form.baseUrl.trim(),
      apiKey: form.apiKey.trim(),
      api: form.api,
      models: [],
      modelNamesText: '',
      testing: false,
      status: '',
    };
    llmProviders.value.push(entry);
  } else {
    const p = llmProviders.value[editingProviderIndex.value];
    p.name = form.name.trim();
    p.baseUrl = form.baseUrl.trim();
    p.apiKey = form.apiKey.trim();
    p.api = form.api;
  }
  providerModalOpen.value = false;
  await saveLlmConfig(isNew ? '✅ 已新增接入点并生效' : '✅ 已保存接入点并生效');
}

function openModelModal(idx: number) {
  modelModalProviderIndex.value = idx;
  const p = llmProviders.value[idx];
  if (p) {
    modelEditList.value = (p.models || []).map((m: any) => ({
      id: m.id || '',
      name: m.name || '',
      reasoning: !!m.reasoning,
      input: Array.isArray(m.input) ? [...m.input] : undefined,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      compat: m.compat,
    }));
  } else {
    modelEditList.value = [];
  }
  modelModalOpen.value = true;
}

function closeModelModal() {
  modelModalOpen.value = false;
}

function addModelRow() {
  modelEditList.value.push({ id: '', name: '', reasoning: false, input: ['text'], contextWindow: undefined, maxTokens: undefined });
}

function removeModelRow(mi: number) {
  modelEditList.value.splice(mi, 1);
}

function hasImageInput(m: LlmModelEntry): boolean {
  return Array.isArray(m.input) && m.input.includes('image');
}

function toggleImageInput(m: LlmModelEntry) {
  if (!Array.isArray(m.input)) m.input = ['text'];
  const idx = m.input.indexOf('image');
  if (idx >= 0) m.input.splice(idx, 1);
  else m.input.push('image');
}

async function saveModelsFromModal() {
  const p = llmProviders.value[modelModalProviderIndex.value];
  if (!p) { modelModalOpen.value = false; return; }
  const cleanList = modelEditList.value.filter((m) => m.id && m.id.trim());
  if (!cleanList.length) {
    llmProviders.value.splice(modelModalProviderIndex.value, 1);
    modelModalOpen.value = false;
    await saveLlmConfig(`✅ 「${p.name || '未命名'}」模型已清空，接入点已一并删除`);
    return;
  }
  const models = cleanList.map((m) => {
    const entry: any = { id: m.id.trim() };
    if (m.name && m.name.trim()) entry.name = m.name.trim();
    if (m.reasoning) entry.reasoning = true;
    if (Array.isArray(m.input) && m.input.length) entry.input = [...m.input];
    if (m.contextWindow) entry.contextWindow = Number(m.contextWindow);
    if (m.maxTokens) entry.maxTokens = Number(m.maxTokens);
    return entry;
  });
  p.models = models;
  p.modelNamesText = models.map((m: any) => m.id).join('\n');
  modelModalOpen.value = false;
  await saveLlmConfig('✅ 模型变更已生效');
}

type ProviderPresetKey = 'deepseek' | 'siliconflow' | 'ollama' | 'sensenova';
const PROVIDER_PRESETS: Record<ProviderPresetKey, Partial<LlmProviderRow> & { presetModels: LlmModelEntry[] }> = {
  deepseek: {
    name: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    api: 'openai-responses',
    apiKey: '',
    presetModels: [
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', reasoning: true, input: ['text'], contextWindow: 1000000, maxTokens: 65535 },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', reasoning: true, input: ['text'], contextWindow: 1000000, maxTokens: 65535 },
    ],
  },
  siliconflow: {
    name: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    api: 'openai-completions',
    apiKey: '',
    presetModels: [
      { id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3', reasoning: false, input: ['text'], contextWindow: 131072, maxTokens: 16384 },
      { id: 'Qwen/Qwen2.5-72B-Instruct', name: 'Qwen 2.5 72B', reasoning: false, input: ['text'], contextWindow: 131072, maxTokens: 16384 },
    ],
  },
  ollama: {
    name: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    api: 'ollama',
    apiKey: '',
    presetModels: [
      { id: 'qwen2.5:7b', name: 'Qwen 2.5 7B', reasoning: false, input: ['text'], contextWindow: 131072, maxTokens: 8192 },
      { id: 'llama3.1:8b', name: 'Llama 3.1 8B', reasoning: false, input: ['text'], contextWindow: 131072, maxTokens: 8192 },
    ],
  },
  sensenova: {
    name: 'sensenova',
    baseUrl: 'https://token.sensenova.cn/v1',
    api: 'openai-responses',
    apiKey: '',
    presetModels: [
      { id: 'sensenova-6.8-flash-lite', name: '日日新 6.8 Flash Lite', reasoning: false, input: ['text', 'image'], contextWindow: 262144, maxTokens: 65535 },
      { id: 'sensenova-6.9-flash', name: '日日新 6.9 Flash', reasoning: false, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 131072 },
      { id: 'kimi-k3', name: 'Kimi K3', reasoning: true, input: ['text'], contextWindow: 1000000, maxTokens: 131072 },
      { id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 131072 },
      { id: 'glm-5.3', name: 'GLM 5.3', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 131072 },
    ],
  },
};

/** 按预设键构建一个完整的 Provider 行（含模型列表），未配置 API Key */
function buildPresetProvider(key: ProviderPresetKey): LlmProviderRow {
  const preset = PROVIDER_PRESETS[key];
  const models = [...(preset?.presetModels || [])];
  return {
    name: preset?.name || '',
    baseUrl: preset?.baseUrl || '',
    apiKey: preset?.apiKey || '',
    api: preset?.api || 'openai-completions',
    models,
    modelNamesText: models.map((m: any) => m.id).join('\n'),
    testing: false,
    status: '',
  };
}

// ---- 快速配置（供应商下拉） ----
type QuickProviderKey = ProviderPresetKey | 'custom';
const QUICK_OPTIONS: Record<QuickProviderKey, { label: string }> = {
  deepseek: { label: '🔷 DeepSeek' },
  siliconflow: { label: '🟣 硅基流动 SiliconFlow' },
  ollama: { label: '🐳 Ollama 本地' },
  sensenova: { label: '🟦 SensNova' },
  custom: { label: '⚙️ 自定义' },
};
const quickKey = ref<QuickProviderKey>('deepseek');
const quickApiKey = ref('');
const quickName = ref('');
const quickBaseUrl = ref('');
const quickApi = ref('openai-completions');
const quickModels = ref('');
const quickBusy = ref(false);

const quickApiKeyPlaceholder = computed(() => {
  if (quickKey.value === 'ollama') return '本地 Ollama 可留空';
  if (quickKey.value === 'deepseek') return 'sk-...（仅需填 API Key，服务地址与模型已内置）';
  return 'sk-...';
});

const quickApiKeyRequired = computed(() => quickKey.value !== 'ollama');

function onQuickKeyChange() {
  // 切到非自定义时，清掉自定义专用字段，避免误带
  quickName.value = '';
  quickBaseUrl.value = '';
  quickModels.value = '';
  quickApi.value = quickKey.value === 'deepseek' ? 'openai-responses' : 'openai-completions';
}

async function applyQuickConfig() {
  quickBusy.value = true;
  try {
    if (quickKey.value !== 'custom') {
      const key = quickKey.value;
      const preset = PROVIDER_PRESETS[key];
      if (!preset) return;
      if (quickApiKeyRequired.value && !quickApiKey.value.trim()) {
        llmStatus.value = key === 'deepseek' ? '❌ 请填写 DeepSeek API Key' : `❌ 请填写「${preset.name}」的 API Key`;
        return;
      }
      let row = llmProviders.value.find((p) => p.name === preset.name);
      if (!row) {
        row = buildPresetProvider(key);
        llmProviders.value.push(row);
      }
      if (!row.models || !row.models.length) row.models = [...(preset.presetModels || [])];
      if (quickApiKey.value.trim()) row.apiKey = quickApiKey.value.trim();
      llmStatus.value = `✅ 已填写「${preset.name}」配置，正在保存生效`;
    } else {
      if (!quickName.value.trim()) { llmStatus.value = '❌ 请填写接入名称'; return; }
      if (!quickBaseUrl.value.trim()) { llmStatus.value = '❌ 请填写服务地址'; return; }
      const modelIds = quickModels.value.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      if (!modelIds.length) { llmStatus.value = '❌ 请至少填写一个模型 ID'; return; }
      llmProviders.value.push({
        name: quickName.value.trim(),
        baseUrl: quickBaseUrl.value.trim(),
        apiKey: quickApiKey.value.trim(),
        api: quickApi.value,
        models: modelIds.map((id) => ({ id, input: ['text'] })),
        modelNamesText: modelIds.join('\n'),
        testing: false,
        status: '',
      });
      llmStatus.value = '✅ 已添加自定义 Provider，正在保存...';
    }
    await saveLlmConfig();
    quickApiKey.value = '';
    quickName.value = '';
    quickBaseUrl.value = '';
    quickModels.value = '';
  } catch (e: any) {
    llmStatus.value = '❌ ' + (e.message || '保存失败');
  } finally {
    quickBusy.value = false;
  }
}

// Backup
const backupBusy = ref(false);
const backupStatus = ref('');
const backupList = ref<any[]>([]);
const autoBackupEnabled = ref(false);
const backupRetention = ref('30');
const backupDir = ref('');

async function loadBackups() {
  try { backupList.value = await API.backup.list(); } catch { backupList.value = []; }
}

async function loadAutoBackup() {
  try {
    const s = await API.backup.autoStatus();
    autoBackupEnabled.value = !!s.enabled;
    backupRetention.value = String(s.retention || 30);
    backupDir.value = s.dir || '';
  } catch {}
}

async function pickBackupDir() {
  try {
    const dir = await API.backup.pickDir();
    if (!dir) return;
    const res = await API.backup.setDir(dir);
    if (res.ok) {
      backupDir.value = res.dir || dir;
      backupStatus.value = `✅ 备份目录已设置为: ${dir}`;
      await loadBackups();
      setTimeout(() => { if (backupStatus.value.startsWith('✅')) backupStatus.value = ''; }, 5000);
    } else {
      backupStatus.value = '❌ ' + (res.error || '设置失败');
    }
  } catch (e: any) { backupStatus.value = '❌ ' + (e.message || '设置失败'); }
}

function formatSize(size: number): string {
  if (!size) return '0 B';
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
  return (size / 1024 / 1024).toFixed(1) + ' MB';
}

function formatTime(iso: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch { return iso; }
}

async function createBackup() {
  backupBusy.value = true;
  backupStatus.value = '⏳ 正在备份...';
  try {
    const res = await API.backup.create();
    if (res.ok) {
      backupStatus.value = `✅ 备份完成: ${res.path}`;
      await loadBackups();
    } else {
      backupStatus.value = '❌ ' + (res.error || '备份失败');
    }
  } catch (e: any) { backupStatus.value = '❌ ' + (e.message || '备份失败'); }
  backupBusy.value = false;
  setTimeout(() => { if (backupStatus.value.startsWith('✅')) backupStatus.value = ''; }, 6000);
}

async function restoreBackup() {
  try {
    const file = await API.backup.pickFile();
    if (!file) return;
    if (!confirm('恢复会替换当前全部数据，且需要重启应用。确定继续？')) return;
    const res = await API.backup.restore(file);
    if (res.ok) {
      alert('✅ 恢复成功，请重启应用生效');
    } else {
      alert('❌ 恢复失败: ' + (res.error || '未知错误'));
    }
  } catch (e: any) { alert('❌ 恢复失败: ' + (e.message || e)); }
}

async function restoreBackupFile(b: any) {
  if (!confirm(`从备份「${b.name}」恢复？\n将替换当前全部数据，且需要重启应用。`)) return;
  try {
    const res = await API.backup.restore(b.path);
    if (res.ok) {
      alert('✅ 恢复成功，请重启应用生效');
    } else {
      alert('❌ 恢复失败: ' + (res.error || '未知错误'));
    }
  } catch (e: any) { alert('❌ 恢复失败: ' + (e.message || e)); }
}

async function deleteBackup(b: any) {
  if (!confirm(`删除备份「${b.name}」？`)) return;
  try {
    const res = await API.backup.deleteFile(b.path);
    if (!res.ok) alert('❌ 删除失败: ' + (res.error || '未知错误'));
    await loadBackups();
  } catch (e: any) { alert('❌ 删除失败: ' + (e.message || e)); }
}

async function saveAutoBackup() {
  try {
    await API.config.set({ autoBackupEnabled: autoBackupEnabled.value ? '1' : '0', backupRetention: backupRetention.value || '30' });
    await API.backup.setAuto(autoBackupEnabled.value);
    backupStatus.value = autoBackupEnabled.value ? '✅ 自动备份已开启' : '✅ 自动备份已关闭';
    setTimeout(() => { if (backupStatus.value.startsWith('✅')) backupStatus.value = ''; }, 3000);
  } catch (e: any) { backupStatus.value = '❌ ' + (e.message || '保存失败'); }
}

// 手动清理旧备份：只保留最近 N 份（N 取上方输入框）。自动备份之后不再自动清理，删除只走这里
async function pruneBackups() {
  const n = Math.max(1, Math.min(365, Number(backupRetention.value) || 30));
  if (!confirm(`删除较早的备份，只保留最近 ${n} 份？此操作不可撤销。`)) return;
  backupBusy.value = true;
  backupStatus.value = '⏳ 正在清理...';
  try {
    const res = await API.backup.prune(n);
    if (res.ok) {
      backupStatus.value = `✅ 已清理 ${res.removed || 0} 份旧备份，保留最近 ${n} 份`;
      await loadBackups();
    } else {
      backupStatus.value = '❌ ' + (res.error || '清理失败');
    }
  } catch (e: any) { backupStatus.value = '❌ ' + (e.message || '清理失败'); }
  backupBusy.value = false;
  setTimeout(() => { if (backupStatus.value.startsWith('✅')) backupStatus.value = ''; }, 6000);
}

async function openBackupDir() {
  try {
    const s = await API.backup.autoStatus();
    await API.backup.openDir(s.dir);
  } catch {}
}


async function loadProjects() {
  try { projects.value = await API.project.list(); } catch { projects.value = []; }
}

// ===== 项目管理 =====
const kbLibraries = ref<any[]>([]);
async function loadKbLibraries() {
  try { kbLibraries.value = await API.kb.list(); } catch { kbLibraries.value = []; }
}
function kbFlash(msg: string) {
  notesDirStatus.value = msg;
  setTimeout(() => notesDirStatus.value = '', 4000);
}
async function changeLibDir(lib: any) {
  try {
    const dir = await API.dialog.openDirectory();
    if (!dir) return;
    if (lib?.dir && dir === lib.dir) return;
    if (lib?.dir && !confirm(`笔记库目录将改为新目录（磁盘上的文件不受影响，应用会改读新目录）。继续？`)) return;
    const r = await API.kb.setDir(dir);
    if (r?.error) { kbFlash('❌ ' + r.error); return; }
    kbFlash('✅ 已更新笔记库目录');
    await loadKbLibraries();
  } catch (e: any) { kbFlash('❌ ' + (e?.message || '更换失败')); }
}

// ===== qihang-work AI 工作区初始化 =====
const kbLayoutBusy = ref(false);
const kbLayoutResult = ref<any>(null);
async function ensureLayout() {
  kbLayoutBusy.value = true;
  kbLayoutResult.value = null;
  try {
    kbLayoutResult.value = await API.kb.ensureLayout();
  } catch (e: any) {
    kbLayoutResult.value = { ok: false, error: e?.message || String(e) };
  } finally {
    kbLayoutBusy.value = false;
  }
}
async function loadSchedulerStatus() {
  try { const s = await API.service.status(); schedulerRunning.value = s.scheduler; } catch {}
}

async function saveWebhook() {
  const url = webhookUrl.value.trim();
  if (!url.startsWith('https://')) { webhookStatus.value = '❌ URL 必须以 https:// 开头'; return; }
  try {
    await API.feishu.setWebhook(url);
    webhookStatus.value = '✅ 已保存';
    setTimeout(() => webhookStatus.value = '', 3000);
  } catch (e: any) { webhookStatus.value = '❌ ' + (e.message || '保存失败'); }
}

async function testWebhook() {
  const url = webhookUrl.value.trim();
  if (!url) { webhookStatus.value = '❌ 请先输入 Webhook URL'; return; }
  try {
    const result = await API.feishu.testWebhook(url);
    webhookStatus.value = result.ok ? '✅ 测试消息已发送，请查看飞书！' : '❌ ' + (result.error || '发送失败');
  } catch (e: any) { webhookStatus.value = '❌ ' + (e.message || '请求失败'); }
  setTimeout(() => webhookStatus.value = '', 5000);
}

async function saveFeishuBot() {
  try {
    await API.feishu.saveBot(feishuAppId.value, feishuAppSecret.value, feishuModel.value);
    feishuStatus.value = '✅ 配置已保存';
    setTimeout(() => feishuStatus.value = '', 3000);
  } catch (e: any) { feishuStatus.value = '❌ ' + (e.message || '保存失败'); }
}

async function startFeishuBot() {
  if (!feishuAppId.value || !feishuAppSecret.value) { feishuStatus.value = '❌ 请先填写 App ID 和 App Secret'; return; }
  try {
    await API.feishu.saveBot(feishuAppId.value, feishuAppSecret.value, feishuModel.value);
    const ok = await API.service.startFeishu({ app_id: feishuAppId.value, app_secret: feishuAppSecret.value });
    feishuRunning.value = true;
    feishuStatus.value = ok ? '✅ Bot 已启动' : '❌ 启动失败，请检查配置';
    if (!ok) feishuRunning.value = false;
    loadFeishuConn();   // 刚启动时多半还是「连接建立中」，之后由定时刷新跟上
    setTimeout(checkFeishuScopes, 4000);   // 等 SDK 加载完再查，太早会报「Bot 未启动」
    setTimeout(() => feishuStatus.value = '', 5000);
  } catch (e: any) { feishuStatus.value = '❌ ' + (e.message || '启动失败'); }
}

async function stopFeishuBot() {
  try {
    await API.service.stopFeishu();
    feishuRunning.value = false;
    loadFeishuConn();
    feishuStatus.value = '✅ Bot 已停止';
    setTimeout(() => feishuStatus.value = '', 3000);
  } catch (e: any) { feishuStatus.value = '❌ ' + (e.message || '停止失败'); }
}

async function testFeishuBot() {
  if (!feishuAppId.value || !feishuAppSecret.value) { feishuStatus.value = '❌ 请先填写 App ID 和 App Secret'; return; }
  feishuStatus.value = '⏳ 正在验证...';
  try {
    const result = await API.feishu.testBot(feishuAppId.value, feishuAppSecret.value);
    if (result.ok) {
      feishuStatus.value = result.botName ? `✅ 验证成功，Bot: ${result.botName}` : '✅ 验证成功';
    } else {
      feishuStatus.value = '❌ ' + (result.error || '验证失败');
    }
  } catch (e: any) { feishuStatus.value = '❌ ' + (e.message || '请求失败'); }
  setTimeout(() => { if (feishuStatus.value.startsWith('⏳')) feishuStatus.value = ''; }, 5000);
}

async function loadConfig() {
  try {
    const cfg = await API.config.get();
    webhookUrl.value = cfg.feishuWebhookUrl || '';
    todoFilePath.value = cfg.todoFilePath || 'qihang-work/待办.md';
    feishuAppId.value = cfg.feishuAppId || '';
    feishuAppSecret.value = cfg.feishuAppSecret || '';
    feishuModel.value = cfg.feishuModel || '';
    feishuChatId.value = cfg.feishuChatId || '';
    approverEnabled.value = cfg.approverEnabled === '1';
    externalSessionHooksEnabled.value = cfg.externalSessionHooksEnabled === '1';
    approverPort.value = cfg.approverPort || '8790';
    dshPath.value = cfg.dshPath || '';
    claudePath.value = cfg.claudePath || '';
    openCodeEscalateActions.value = cfg.opencodeEscalateActions || '';
    briefModelCfg.value = cfg.briefModel || '';
    digestModelCfg.value = cfg.digestModel || '';
    emailImapEnabled.value = cfg.emailImapEnabled !== '0';
    emailImapHost.value = cfg.emailImapHost || '';
    emailImapPort.value = Number(cfg.emailImapPort) || 993;
    emailImapSecure.value = cfg.emailImapSecure !== '0';
    emailImapUser.value = cfg.emailImapUser || '';
    emailImapPass.value = cfg.emailImapPass || '';
    emailImapFolder.value = cfg.emailImapFolder || 'INBOX';
    emailImapMaxMessages.value = Number(cfg.emailImapMaxMessages) || 20;
  } catch { console.warn('加载配置失败'); }
}

// 智能体审批与雷达通知：保存后按需启停审批通道（雷达通知改配置即时生效，无需重启）
async function saveApproverConfig() {
  try {
    await API.config.set({
      feishuChatId: feishuChatId.value.trim(),
      approverEnabled: approverEnabled.value ? '1' : '0',
      externalSessionHooksEnabled: externalSessionHooksEnabled.value ? '1' : '0',
      approverPort: approverPort.value.trim() || '8790',
      dshPath: dshPath.value.trim(),
      claudePath: claudePath.value.trim(),
      opencodeEscalateActions: openCodeEscalateActions.value.trim(),
    });
    await API.approver.apply();
    await queryApproverStatus();
    approverStatusText.value = '✅ 已保存并生效';
  } catch (e: any) { approverStatusText.value = '❌ ' + (e.message || '保存失败'); }
  setTimeout(() => approverStatusText.value = '', 4000);
}

async function listFeishuChats() {
  chatListLoading.value = true;
  try {
    const res = await API.approver.chats();
    if (!res.ok) {
      approverStatusText.value = '❌ ' + (res.error || '查询失败');
      setTimeout(() => approverStatusText.value = '', 4000);
      return;
    }
    feishuChatList.value = res.chats || [];
    if (!feishuChatList.value.length) {
      approverStatusText.value = '机器人不在任何群/会话里，先把机器人拉进群';
      setTimeout(() => approverStatusText.value = '', 5000);
    }
  } catch (e: any) {
    approverStatusText.value = '❌ ' + (e.message || '查询失败');
    setTimeout(() => approverStatusText.value = '', 4000);
  } finally { chatListLoading.value = false; }
}

async function queryApproverStatus() {
  try {
    approverStatus.value = await API.approver.status();
    if (approverStatus.value?.piGate) piGateStatus.value = approverStatus.value.piGate;
    if (approverStatus.value?.opencodeGate) openCodeGateStatus.value = approverStatus.value.opencodeGate;
  } catch { approverStatus.value = null; }
}

function actionLabel(action: string): string {
  switch (action) {
    case 'installed': return '本次安装';
    case 'updated': return '已更新到新版';
    case 'skipped': return '已是最新（跳过）';
    case 'removed': return '移除（外部会话接入已关闭）';
    case 'failed': return '失败';
    default: return '未检测';
  }
}

async function redeployGate() {
  gateDeploying.value = true;
  gateStatusText.value = '';
  try {
    const res = await API.approver.deployGate();
    if (approverStatus.value) approverStatus.value = { ...approverStatus.value, ...res };
    if (res.piGate) piGateStatus.value = res.piGate;
    if (res.opencodeGate) openCodeGateStatus.value = res.opencodeGate;
    gateStatusText.value = res.ok
      ? `✅ 已${actionLabel(res.piGate?.action || 'installed')}`
      : `❌ 部署失败：${res.error || '未知错误'}`;
  } catch (e: any) {
    gateStatusText.value = '❌ ' + (e.message || '部署失败');
  } finally {
    gateDeploying.value = false;
    setTimeout(() => gateStatusText.value = '', 4000);
  }
}

async function loadLlmConfig() {
  try {
    const res = await API.pi.configGet();
    const providers = res?.providers || [];
    llmProviders.value = providers.map((p: any) => ({
      name: p.name || '',
      baseUrl: p.baseUrl || '',
      apiKey: p.apiKey || '',
      api: p.api || 'openai-completions',
      models: (p.models || []).map((m: any) => ({
        id: m.id || '',
        name: m.name || '',
        reasoning: m.reasoning,
        input: m.input,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        compat: m.compat,
      })).filter((m: any) => m.id),
      modelNamesText: (p.models || []).map((m: any) => m.id || '').filter(Boolean).join('\n'),
      testing: false,
      status: '',
    }));
  } catch { llmProviders.value = []; }
}

async function removeLlmProvider(idx: number) {
  const p = llmProviders.value[idx];
  if (!p) return;
  if (!confirm(`删除接入点「${p.name || '未命名'}」？删除后立即生效。`)) return;
  llmProviders.value.splice(idx, 1);
  await saveLlmConfig(`✅ 已删除接入点「${p.name || '未命名'}」并生效`);
}

async function loadSearchConfig() {
  try {
    const cfg = await API.search.configGet();
    searchProvider.value = cfg?.provider || 'auto';
    searchApiKey.value = cfg?.apiKey || '';
  } catch { /* 默认 auto */ }
}

async function saveSearchConfig() {
  try {
    const res = await API.search.configSet({ provider: searchProvider.value, apiKey: searchApiKey.value });
    if (res?.ok) {
      searchStatus.value = '✅ 已保存' + (searchProvider.value === 'auto' ? '（免费引擎通道）' : '，AI 搜索将优先使用该通道');
    } else {
      searchStatus.value = '❌ ' + (res?.error || '保存失败');
    }
    setTimeout(() => { if (searchStatus.value.startsWith('✅')) searchStatus.value = ''; }, 5000);
  } catch (e: any) {
    searchStatus.value = '❌ ' + (e?.message || '保存失败');
  }
}

async function testSearchConfig() {
  searchTesting.value = true;
  searchStatus.value = '⏳ 正在测试网络搜索...';
  try {
    const res = await API.search.test();
    if (res?.ok) {
      searchStatus.value = `✅ 搜索正常（${res.text || res.source || '免费引擎'}）`;
    } else {
      searchStatus.value = '❌ ' + (res?.error || '搜索失败');
    }
  } catch (e: any) {
    searchStatus.value = '❌ ' + (e?.message || '请求失败');
  }
  searchTesting.value = false;
  setTimeout(() => { if (searchStatus.value.startsWith('✅')) searchStatus.value = ''; }, 8000);
}

async function saveLlmConfig(okMsg = '✅ 已保存并生效') {
  const providers = llmProviders.value
    .map((p) => ({
      name: p.name.trim(),
      displayName: p.name.trim(),
      baseUrl: p.baseUrl.trim(),
      apiKey: p.apiKey.trim(),
      api: p.api || 'openai-completions',
      modelNames: (p.models || []).map((m: any) => (m.id || '').trim()).filter(Boolean),
      models: (p.models || []).map((m: any) => {
        const entry: any = { id: (m.id || '').trim() };
        if (m.name) entry.name = m.name.trim();
        if (m.reasoning) entry.reasoning = true;
        if (Array.isArray(m.input) && m.input.length) entry.input = [...m.input];
        else entry.input = ['text'];
        if (m.contextWindow) entry.contextWindow = Number(m.contextWindow);
        if (m.maxTokens) entry.maxTokens = Number(m.maxTokens);
        if (m.compat) entry.compat = JSON.parse(JSON.stringify(m.compat));
        return entry;
      }).filter((m: any) => m.id),
    }))
    .filter((p) => p.name && p.baseUrl);
  llmStatus.value = '⏳ 正在保存...';
  try {
    const r = await API.pi.configSet(JSON.parse(JSON.stringify(providers)));
    if (r.ok) {
      llmStatus.value = okMsg;
      await loadLlmConfig();
      // 模型/接入点变更后，后台任务模型下拉与「默认」文案同步刷新（否则仍显示旧模型）
      await loadBgModels();
      setTimeout(() => { if (llmStatus.value.startsWith('✅')) llmStatus.value = ''; }, 4000);
    } else {
      llmStatus.value = '❌ ' + (r.error || '保存失败');
    }
  } catch (e: any) {
    llmStatus.value = '❌ ' + (e.message || '保存失败');
  }
}

async function testLlmProvider(idx: number) {
  const prov = llmProviders.value[idx];
  if (!prov) return;
  if (!prov.baseUrl.trim() || !(prov.models || []).length) {
    prov.status = '❌ 请先配置服务地址和模型';
    llmStatus.value = '❌ 请先配置服务地址和模型';
    return;
  }
  const firstModel = (prov.models || []).map((m: any) => (m.id || '').trim()).find(Boolean);
  if (!firstModel) { llmStatus.value = '❌ 模型 ID 不能为空'; return; }
  prov.testing = true;
  prov.status = '⏳ 正在测试连接...';
  try {
    const r = await API.pi.configTest({
      baseUrl: prov.baseUrl.trim(),
      apiKey: prov.apiKey.trim(),
      modelName: firstModel,
    });
    if (r.ok) {
      prov.status = `✅ 连接成功（延迟 ${r.latencyMs ?? '?'}ms）`;
    } else {
      prov.status = '❌ ' + (r.error || '连接失败');
    }
  } catch (e: any) {
    prov.status = '❌ ' + (e.message || '测试异常');
  }
  prov.testing = false;
  llmStatus.value = prov.status;
  setTimeout(() => { prov.status = ''; }, 8000);
}

// ========== 智能体雷达 ==========
const radarEnabled = ref(false);
const radarRunning = ref(false);
const radarIntervalMs = ref('60000');
const radarMonitorMs = ref('3000');
const radarExclude = ref('');
const radarAutoFreezeDays = ref('30');
const radarActiveWindowMs = ref('180000');
const radarIdleTimeoutMs = ref('180000');
const radarBusy = ref(false);
const radarStatus = ref('');
// 雷达采集工具清单（与 electron/radar/radar-config.ts 的 ALL_TOOLS 对齐）；勾选集写 agentRadarTools，空 = 全部
const RADAR_TOOLS = [
  { id: 'zcode', label: 'ZCode' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'qoder', label: 'Qoder' },
  { id: 'trae', label: 'Trae' },
  { id: 'dsh', label: 'DSH' },
  { id: 'pi', label: 'Pi' },
  { id: 'mcode', label: 'MiniMax Code' },
  { id: 'autoclaw', label: 'AutoClaw' },
  { id: 'stepcode', label: 'StepCode' },
];
const radarTools = ref<string[]>([]);
// 各工具手动源路径（agentRadarToolPaths JSON，写库前剔除空值）
const radarToolPaths = ref<Record<string, string>>({});

async function loadRadarCfg() {
  try {
    const [cfg, st] = await Promise.all([API.config.get(), API.radar.status()]);
    // 开关以服务真实状态为准（与「监控中」徽标同源），config 值仅作兜底
    radarEnabled.value = typeof st?.enabled === 'boolean' ? st.enabled : String(cfg.agentRadarEnabled || '') === '1';
    radarIntervalMs.value = String(cfg.agentRadarIntervalMs || '60000');
    radarMonitorMs.value = String(cfg.agentRadarMonitorMs || '3000');
    radarExclude.value = cfg.agentRadarExclude || '';
    radarAutoFreezeDays.value = String(cfg.agentRadarAutoFreezeDays || '30');
    radarActiveWindowMs.value = String(cfg.agentRadarActiveWindowMs || '180000');
    radarIdleTimeoutMs.value = String(cfg.agentRadarIdleTimeoutMs || '180000');
    radarTools.value = String(cfg.agentRadarTools || '').split(',').map((s: string) => s.trim()).filter(Boolean);
    try {
      const parsed = JSON.parse(String(cfg.agentRadarToolPaths || '{}'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const paths: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') paths[k] = v;
        radarToolPaths.value = paths;
      }
    } catch { /* 非法 JSON：保持空，走自动探测 */ }
    radarRunning.value = !!st?.running;
  } catch { /* 雷达 IPC 不可用时保持默认 */ }
}

async function saveRadarCfg() {
  radarBusy.value = true;
  try {
    const freezeDays = parseInt(radarAutoFreezeDays.value);
    const toolPaths: Record<string, string> = {};
    for (const [k, v] of Object.entries(radarToolPaths.value)) {
      const p = String(v || '').trim();
      if (p) toolPaths[k] = p;
    }
    await API.config.set({
      agentRadarIntervalMs: String(parseInt(radarIntervalMs.value) || 60000),
      agentRadarMonitorMs: String(parseInt(radarMonitorMs.value) || 3000),
      agentRadarExclude: radarExclude.value.trim(),
      agentRadarTools: radarTools.value.join(','),
      agentRadarToolPaths: JSON.stringify(toolPaths),
      agentRadarAutoFreezeDays: String(Number.isFinite(freezeDays) && freezeDays >= 0 ? freezeDays : 30),
      agentRadarActiveWindowMs: String(parseInt(radarActiveWindowMs.value) || 180000),
      agentRadarIdleTimeoutMs: String(parseInt(radarIdleTimeoutMs.value) || 180000),
    });
    // 工具/路径/间隔/窗口改动需重启采集循环生效；setEnabled(true) 在服务已运行时是幂等 no-op，须先停再启
    if (radarEnabled.value) {
      await API.radar.setEnabled(false);
      const res = await API.radar.setEnabled(true);
      if (res?.status) radarRunning.value = !!res.status.running;
    }
    radarStatus.value = '✅ 已保存' + (radarEnabled.value ? '并重新加载采集循环' : '（雷达未开启，开关打开后生效）');
    setTimeout(() => { radarStatus.value = ''; }, 3000);
  } catch (e: any) {
    radarStatus.value = '❌ ' + (e?.message || e);
  } finally { radarBusy.value = false; }
}

async function toggleRadar() {
  radarBusy.value = true;
  try {
    radarStatus.value = radarEnabled.value ? '⏳ 正在启动…' : '⏳ 正在停止…';
    const res = await API.radar.setEnabled(radarEnabled.value);
    if (res?.status) radarRunning.value = !!res.status.running;
    radarStatus.value = res?.ok
      ? (radarEnabled.value ? '✅ 雷达已开启' : '✅ 雷达已关闭')
      : '❌ ' + (res?.error || '操作失败');
    if (res?.ok) setTimeout(() => { radarStatus.value = ''; }, 3000);
  } catch (e: any) {
    radarStatus.value = '❌ ' + (e?.message || e);
  } finally { radarBusy.value = false; }
}

async function scanRadarNow() {
  radarBusy.value = true;
  try {
    radarStatus.value = '⏳ 扫描中…';
    const r = await API.radar.scanNow();
    radarStatus.value = r?.ok ? '✅ 扫描完成' : '❌ ' + (r?.error || '扫描失败');
    if (r?.ok) setTimeout(() => { radarStatus.value = ''; }, 3000);
  } catch (e: any) {
    radarStatus.value = '❌ ' + (e?.message || e);
  } finally { radarBusy.value = false; }
}

// 开机自启
const launchAtStartup = ref(false);
const startupStatus = ref('');

async function loadStartupSetting() {
  try {
    const res = await API.app.startupGet();
    launchAtStartup.value = !!res?.enabled;
  } catch { /* 保持默认关闭 */ }
}

async function toggleLaunchAtStartup() {
  const target = launchAtStartup.value;
  try {
    const res = await API.app.startupSet(target);
    launchAtStartup.value = !!res?.enabled;
    startupStatus.value = launchAtStartup.value ? '✅ 已开启开机自启' : '✅ 已关闭开机自启';
  } catch (e: any) {
    launchAtStartup.value = !target; // 失败回滚
    startupStatus.value = '❌ ' + (e?.message || '设置失败');
  }
  setTimeout(() => { if (startupStatus.value.startsWith('✅')) startupStatus.value = ''; }, 3000);
}

// ===== 移动端本机网关 =====
async function loadMobile(): Promise<void> {
  try {
    const s = await API.mobile.status();
    mobileStatus.value = s;
    mobileEnabled.value = !!s?.running;
    if (s?.port) mobilePort.value = String(s.port);
  } catch {}
}

async function applyMobile(): Promise<void> {
  mobileBusy.value = true;
  mobileStatusMsg.value = '';
  mobilePairCode.value = '';
  try {
    const port = Math.trunc(Number(mobilePort.value)) || 8791;
    const r = await API.mobile.setEnabled(mobileEnabled.value, port);
    if (r?.status) mobileStatus.value = r.status;
    mobileEnabled.value = !!r?.status?.running;
    if (r?.ok) {
      mobileStatusMsg.value = mobileEnabled.value ? '✅ 移动端网关已开启' : '✅ 移动端网关已关闭';
      setTimeout(() => { mobileStatusMsg.value = ''; }, 3000);
    } else {
      mobileStatusMsg.value = '❌ ' + (r?.error || '操作失败');
    }
  } catch (e: any) {
    mobileStatusMsg.value = '❌ ' + (e?.message || e);
  } finally {
    mobileBusy.value = false;
  }
}

async function genMobilePairCode(): Promise<void> {
  try {
    const r = await API.mobile.pairCode();
    mobilePairCode.value = r?.code || '';
  } catch (e: any) {
    mobileStatusMsg.value = '❌ ' + (e?.message || e);
  }
}

async function loadFrpc(): Promise<void> {
  try {
    const s = await API.frpc.status();
    frpcStatus.value = s;
    frpcEnabled.value = !!s?.enabled;
    frpcPath.value = s?.binPath || '';
    frpcConfigPath.value = s?.configPath || '';
  } catch {}
}

async function pickFrpcFile(kind: 'bin' | 'config'): Promise<void> {
  const filters = kind === 'bin'
    ? [{ name: 'frpc 程序', extensions: ['exe'] }]
    : [{ name: 'frpc 配置', extensions: ['toml', 'ini', 'json', 'yaml', 'yml'] }];
  const picked = await API.dialog.openFile(filters);
  if (!picked) return;
  if (kind === 'bin') frpcPath.value = picked;
  else frpcConfigPath.value = picked;
}

async function applyFrpc(): Promise<void> {
  frpcBusy.value = true;
  frpcMsg.value = '';
  try {
    const r = await API.frpc.set({
      enabled: frpcEnabled.value,
      binPath: frpcPath.value.trim(),
      configPath: frpcConfigPath.value.trim(),
    });
    if (r?.status) frpcStatus.value = r.status;
    if (r?.ok) {
      frpcMsg.value = frpcStatus.value.running ? '✅ frpc 已在运行' : '✅ 已停止 frpc';
      setTimeout(() => { frpcMsg.value = ''; }, 3000);
    } else {
      frpcMsg.value = '❌ ' + (r?.error || '启动失败');
    }
  } catch (e: any) {
    frpcMsg.value = '❌ ' + (e?.message || e);
  } finally {
    frpcBusy.value = false;
  }
}

onMounted(async () => {
  try { if (API?.app?.version) appVersion.value = await API.app.version(); } catch { /* ignore */ }
  await loadConfig();
  await loadUsers();
  await loadStartupSetting();
  await loadLlmConfig();
  await loadBgModels();
  await loadSearchConfig();
  await loadAgentVersions();
  await loadProjects();
  await loadKbLibraries();
  await loadSchedulerStatus();
  await loadBackups();
  await loadAutoBackup();
  await loadRadarCfg();
  await loadMobile();
  await loadFrpc();
  refreshDraftCount();
  try {
    const svc = await API.service.status();
    feishuRunning.value = svc.feishu;
  } catch {}
  loadFeishuConn();
  checkFeishuScopes();
  connTimer = window.setInterval(loadFeishuConn, 10000);
});

onUnmounted(() => { if (connTimer) window.clearInterval(connTimer); });
</script>

<style scoped>
.config-view { display: flex; flex-direction: column; height: 100%; }
.content-header { padding: 16px 24px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; flex-shrink: 0; background: var(--surface); }
.content-title { font-size: 18px; font-weight: 600; color: var(--text-primary); }
.version-badge {
  padding: 2px 10px;
  border-radius: 20px;
  font-size: 12px;
  font-weight: 500;
  color: var(--primary);
  background: rgba(var(--primary-rgb), 0.1);
  border: 1px solid rgba(var(--primary-rgb), 0.2);
}
.content-body { flex: 1; overflow-y: auto; padding: 24px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 20px; margin-bottom: 16px; }

.template-help {
  padding: 6px 10px;
  margin-bottom: 8px;
  background: var(--hover);
  border-radius: 6px;
  cursor: pointer;
  font-size: 13px;
  color: var(--primary);
  display: flex;
  align-items: center;
  gap: 4px;
  user-select: none;
}
.template-help:hover { background: #e8eaed; }
.template-help-content {
  margin-bottom: 8px;
  max-height: 300px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-2);
}

.vars-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.vars-table th { text-align: left; padding: 6px 10px; background: var(--hover); font-weight: 600; color: var(--text-secondary); border-bottom: 1px solid var(--border); position: sticky; top: 0; }
.vars-table td { padding: 4px 10px; border-bottom: 1px solid var(--border); color: var(--text-primary); }
.vars-table code { font-size: 11px; background: var(--hover); padding: 1px 4px; border-radius: 3px; color: var(--primary); }
.code-editor {
  width: 100%;
  font-family: 'SF Mono', 'Fira Code', 'Consolas', monospace;
  font-size: 12px;
  line-height: 1.6;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--code-bg);
  color: var(--code-fg);
  resize: vertical;
  min-height: 200px;
  tab-size: 2;
}
.code-editor:focus { outline: none; border-color: var(--primary); }
.code-editor::placeholder { color: var(--text-secondary); }
.card h2 { font-size: 16px; font-weight: 600; margin: 0 0 8px; color: var(--text-primary); }
.card h3 { font-size: 14px; font-weight: 600; margin: 0 0 8px; color: var(--text-primary); }
.mobile-divider { border: none; border-top: 1px solid var(--border); margin: 18px 0; }

/* AI 引擎版本 */
.engine-version-table { border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
.engine-version-row {
  display: grid;
  grid-template-columns: 1.1fr 1.1fr 1.4fr 0.8fr;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  align-items: center;
  font-size: 13px;
}
.engine-version-row:last-child { border-bottom: none; }
.engine-version-head { background: var(--hover); font-size: 12px; font-weight: 600; color: var(--text-secondary); }
.engine-version-name { font-weight: 500; color: var(--text-primary); }
.card-title-row { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.card-title-row h2 { margin: 0; }
.form-group { margin-bottom: 12px; }
.form-group label { display: block; font-size: 13px; font-weight: 500; color: #5c5f66; margin-bottom: 4px; }
.form-row { display: flex; gap: 8px; flex-wrap: wrap; }
.input-with-btn { display: flex; gap: 8px; }
.input-with-btn .form-control { flex: 1; }
.flex { display: flex; align-items: center; }
.text-muted { color: var(--text-muted); font-size: 13px; }
.mb-2 { margin-bottom: 8px; }
.config-table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
.config-table th, .config-table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--border); }
.config-table th { background: var(--hover); font-weight: 600; color: var(--text-secondary); font-size: 12px; }
.config-table td code { font-size: 12px; background: var(--hover); padding: 2px 6px; border-radius: 4px; }
.config-table .task-project-name { font-size: 12px; color: var(--text-secondary); }
.badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 20px; font-size: 12px; font-weight: 500; margin-right: 6px; }
.badge-gray { background: var(--hover); color: var(--text-muted); }
.badge-primary { background: rgba(var(--primary-rgb), 0.1); color: var(--primary); }
.badge-success { background: rgba(34, 197, 94, 0.1); color: var(--success); }
.badge-warning { background: rgba(251, 146, 60, 0.1); color: var(--warning); }
.badge-danger { background: rgba(220, 38, 38, 0.1); color: var(--danger); }

/* Agent grid */
.agent-grid { display: flex; gap: 12px; }
.agent-card { flex: 1; display: flex; align-items: center; gap: 12px; padding: 16px; border-radius: 10px; border: 1px solid var(--border); }
.agent-card.installed { background: var(--success-soft); border-color: var(--success-soft); }
.agent-card.missing { background: var(--danger-soft); border-color: var(--danger-soft); }
.agent-icon { font-size: 28px; }
.agent-name { font-size: 14px; font-weight: 600; color: var(--text-primary); }
.agent-version { font-size: 12px; color: var(--text-muted); margin-top: 2px; }
.agent-meta { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 4px; }

/* Modal */
.modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.4); display: flex; align-items: center; justify-content: center; z-index: 1000; }
.modal { background: var(--surface); border-radius: 12px; width: 520px; max-width: 90vw; box-shadow: 0 20px 60px rgba(0,0,0,0.15); max-height: 80vh; display: flex; flex-direction: column; }
.modal-header { padding: 20px 24px 0; }
.modal-header h3 { font-size: 16px; font-weight: 600; margin: 0; }
.modal-body { padding: 16px 24px; overflow-y: auto; }
.modal-footer { padding: 12px 24px 20px; display: flex; gap: 8px; justify-content: flex-end; }
.help-section { margin-bottom: 20px; }
.help-section h4 { font-size: 14px; font-weight: 600; margin: 0 0 6px; color: var(--text-primary); }
.help-section p { font-size: 13px; color: var(--text-muted); margin: 0 0 8px; line-height: 1.5; }
.help-code { background: var(--code-bg); color: var(--code-fg); padding: 10px 14px; border-radius: 8px; font-family: 'Cascadia Code', 'Fira Code', monospace; font-size: 13px; }

.btn { padding: 4px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: 12px; cursor: pointer; background: var(--surface); color: var(--text-primary); }
.btn-sm { padding: 2px 8px; font-size: 12px; }
.btn-primary { background: var(--primary); color: white; border-color: var(--primary); }
.btn-secondary { background: var(--hover); }
.btn-danger { background: var(--danger-soft); border-color: var(--danger-soft); color: var(--danger); }
.btn-outline { background: var(--surface); border: 1px solid #e5e7eb; color: var(--text-secondary); }
.btn-outline:hover { background: rgba(var(--primary-rgb),0.05); border-color: rgba(var(--primary-rgb),0.3); color: var(--primary); }

/* Toggle switch */
.toggle { position: relative; display: inline-block; width: 36px; height: 20px; cursor: pointer; }
.toggle input { opacity: 0; width: 0; height: 0; }
.toggle .slider { position: absolute; inset: 0; background: #d1d5db; border-radius: 20px; transition: 0.2s; }
.toggle .slider::before { content: ''; position: absolute; height: 16px; width: 16px; left: 2px; bottom: 2px; background: var(--surface); border-radius: 50%; transition: 0.2s; }
.toggle input:checked + .slider { background: var(--primary); }
.toggle input:checked + .slider::before { transform: translateX(16px); }

.task-controls { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }

.backup-list { margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px; }
.backup-item { display: flex; align-items: center; gap: 10px; padding: 6px 4px; font-size: 13px; border-bottom: 1px solid var(--border); }
.backup-item:last-child { border-bottom: none; }
.backup-name { flex: 1; font-family: 'SF Mono', 'Consolas', monospace; font-size: 12px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.backup-size { font-size: 12px; color: var(--text-muted); min-width: 60px; text-align: right; }
.backup-time { font-size: 12px; color: var(--text-muted); min-width: 140px; }

/* LLM Provider table */
.llm-empty { text-align: center; padding: 32px 16px; }

.kb-lib-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 10px; border: 1px solid var(--border-color, #2a2f3a); border-radius: 8px; margin-bottom: 6px; flex-wrap: wrap; }
.kb-lib-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
.kb-lib-name { font-weight: 600; font-size: 13px; }
.kb-lib-badge { font-size: 11px; padding: 1px 7px; border-radius: 8px; background: rgba(34,197,94,.15); color: var(--success); }
.kb-lib-dir { font-size: 11px; word-break: break-all; }
.kb-lib-count { font-size: 11px; white-space: nowrap; }
.kb-lib-actions { display: flex; gap: 8px; flex-shrink: 0; }
.kb-layout-result { margin-top: 10px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; font-size: 12px; line-height: 1.9; }
.kb-layout-summary { font-weight: 600; font-size: 13px; word-break: break-all; }
.kb-layout-detail { margin-top: 4px; color: var(--text-secondary, #9aa1a9); word-break: break-all; }
.kb-layout-detail > div { white-space: normal; }
.llm-empty-icon { font-size: 32px; margin-bottom: 8px; }
.llm-provider-table { border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
.llm-provider-thead {
  display: grid;
  grid-template-columns: 1.2fr 2fr 1fr 0.6fr auto;
  gap: 8px;
  padding: 10px 14px;
  background: var(--hover);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border);
}
.llm-provider-row {
  display: grid;
  grid-template-columns: 1.2fr 2fr 1fr 0.6fr auto;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  align-items: center;
  font-size: 13px;
}
.llm-provider-row:last-child { border-bottom: none; }
.llm-provider-row:hover { background: rgba(var(--primary-rgb),0.03); }
.llm-prov-name { font-weight: 500; color: var(--text-primary); }
.llm-prov-url { color: var(--text-muted); font-family: monospace; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.llm-prov-type { color: var(--text-secondary); font-size: 12px; }

/* Model edit rows */
.llm-model-edit-row {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
  background: var(--surface-2);
}
</style>