# EasyProxy 交接文档（HANDOFF）

> 更新时间：2026-12-23 · 适用版本：`v0.3.0`

## 1. 项目概览与当前基线

- **仓库地址**：`https://github.com/KelliCelia56/easyProxy.git`
- **默认分支**：`main`
- **历史提交**：
  - v0.3.0（按模型绑定 preset-enhance 预设、新子智能体首轮核验、DSH 页面任务通道、独立模型预设下拉框及回归测试）。
  - `836639e`：v0.2.0（思考强度选择、获取上游模型列表、DSH 子智能体实时自动/一键授权、修正 DSH 菜单路径）
  - `5c1fde7`：v0.1.0（限流网关、DSH 插件、手机端 WebUI、单轮子代理 Skill、独立 CLI 与测试套件）
  - `5441e75`：Initial commit（初始 `README.md`）
- **包名与版本**：`dsh-easy-proxy` `0.3.0`
- **运行约束**：
  - **零运行时 `dependencies`、无 `prepare` 构建脚本**：纯 Node.js ESM（`.mjs` / `.js`），保证粘贴 GitHub 仓库链接到 DSH 即可直接安装，不触发 pnpm `allowBuilds` 拦截。
  - **Node.js**：`>= 20.0.0`（本机开发/测试环境为 `v24.15.0`）。
  - **DSH 兼容声明**：`>=0.2.1-rc.1 <0.4.0-0`（已核对桌面端 `0.3.0-rc.2` `app.asar` 与手机端 `0.3.0-rc.4` 运行环境）。
  - **预设绑定功能验收环境**：DSH Web `0.3.0-rc.4` + `dsh-preset-enhance 0.3.8-rc.1`。其他版本的预设工作台协议尚待实测。
- **核心设计目标**：
  1. 按 API 独立限制并发数（`maxConcurrency`）与 60s 滑动窗口 RPM（`rpm`），默认 FIFO 排队等待，可按 API 切换立即返回 `429`。
  2. 手机端友好 WebUI（DSH 侧栏面板 + 独立 CLI 模式 WebUI）。
  3. 通过 DSH 原生 `ctx.llm` 注册 `easy-proxy` 提供方，搭配 `easy-proxy` Skill 让主代理写详细自包含提示词后调用 `subagent(provider="easy-proxy", model="<id>")`，强制禁用多余工具、**一轮回复**并直接享受 DSH 自身的预设提示词注入。
  4. 适配手机端与 `DSH-Go` / `DSH-Mobile` 子路径代理，支持填入仓库链接一键安装。
  5. 在 API 模型配置窗口按实际上游模型选择 preset-enhance 已保存的预设，由新建 spawn 子智能体首轮调用前完成绑定和核验。

---

## 2. 代码结构与模块职责

```text
easyProxy/
├── package.json              # dsh.bundle + dsh.client manifest（零 dependencies，无 prepare）
├── cordis.patch.yml          # DSH bundle patch：插入 id=easy-proxy, name=dsh-easy-proxy
├── README.md                 # 安装、WebUI、Skill、HTTP 网关、CLI 与测试说明
├── HANDOFF.md                # 本交接文档
├── locale/
│   ├── zh.json               # 中文插件标题与描述
│   └── en.json               # 英文插件标题与描述
├── bin/
│   └── easy-proxy.mjs        # 脱离 DSH 独立运行的 CLI 入口（--host/--port/--config/-h）
├── web/
│   └── index.html            # 独立运行时的手机端友好单页 WebUI
├── skills/
│   └── easy-proxy/
│       └── SKILL.md          # 内置单轮子代理 Skill（插件启动时自动注册进 ctx.skills）
├── dsh-plugin/
│   ├── index.mjs             # DSH 宿主端入口：挂载网关、ctx.llm、ctx.skills、ctx.settings 与管理路由
│   ├── client.js             # DSH 前端入口：手机端响应式面板、模型预设选择、独立于面板的页面任务循环
│   └── preset-link.mjs       # Agent 身份与路由核验、有界 FIFO、任务生命周期和首轮复核
├── src/
│   ├── config-store.mjs      # 配置校验、默认值、原子落盘、脱敏、变更订阅（ConfigStore）
│   ├── rate-limiter.mjs      # ApiBucket（并发 + 60s 滑动窗口 RPM + FIFO 队列）、RateLimiter、RequestLogBuffer
│   ├── sse-parser.mjs        # 纯 JS WHATWG SSE 流式解析器（parseSseStream）
│   ├── gateway-server.mjs    # HTTP 网关（/health、/v1/*、/proxy/:id/*、独立 WebUI 托管、SSE 全程占槽）
│   ├── llm-adapter.mjs       # EasyProxyLlmAdapter（OpenAI/Anthropic 流式/JSON 转译、推理强度映射、错误码归一化）
│   ├── model-discovery.mjs   # 上游模型列表探测与解析（parseModelListing、discoverUpstreamModels）
│   └── api-routes.mjs        # 管理 API 处理器（Web Request -> Response 与 Node (req, res) 适配器）
└── test/
    ├── rate-limiter.test.mjs   # 并发 FIFO、滑动窗口 RPM、429、排队超时/队满、取消中止、热更新与销毁
    ├── gateway-server.test.mjs # URL 去重、鉴权头注入、OpenAI/Anthropic/透传、SSE 占槽、令牌与 429
    ├── llm-adapter.test.mjs    # SSE/JSON 转译、多格式推理强度序列化、空 reasoning 省略、限流与脱敏
    ├── dsh-plugin.test.mjs     # Bundle 规则、精确路由、自动/一键授权、模型发现、client.js 加载与预设编辑权限
    └── preset-link.test.mjs    # 映射持久化、派发顺序、并发、取消、回读、页面协议、模型表单和上游模拟
```

### 核心数据流

- **配置唯一真源**：`ConfigStore`（变更通过 `onChange` 通知订阅方）。
  - `RateLimiter` 实时 `syncApis(snapshot.apis)`：就地更新限流参数并立即 `_drain()` 唤醒队列；删除的 API 立即 `dispose()` 其桶并拒绝残留等待者。
  - `EasyProxyLlmAdapter` 通过 `llmHandle.replace(['easy-proxy'])` 热更新 DSH 模型目录。
  - `dsh-plugin/index.mjs` 在 `autoAuthorizeSubagent !== false` 时调用 `syncSubagentAuthorization()` 同步 DSH `subagent-model-selection-settings`。
- **统一限流桶**：HTTP 网关（`source: 'http-proxy'`）与 DSH 原生模型调用（`source: 'dsh-llm'`）**共享同一个 `RateLimiter` 实例与 `RequestLogBuffer`（最多 100 条脱敏元数据）**；连通性测试记为 `source: 'test'`。
- **按模型预设绑定**：DSH 先确定子模型路由，`agent/created` 等待 `PresetLink` 创建会话任务。同实例可响应的已登录页面通过同源工作台接口写入会话选择并回执。宿主使用实际 Agent 的 `presetReader.read(..., { action: 'current' })` 核验目标预设，在首轮 `agent/request` 中再次检查路由和有效选择后，由 preset-enhance 编译注入，经原 LLM 适配器发出请求。

---

## 3. 对外接口、配置与协议清单

### 3.1 配置持久化

- 路径解析优先级：显式 `configPath` → 环境变量 `EASY_PROXY_CONFIG` → `path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'easy-proxy', 'config.json')`。
- 原子写入：同目录临时文件（`mode: 0o600`）+ `rename`。
- 脱敏与保钥：
  - `GET /api/easy-proxy/config` 不返回明文 `apiKey` / `gatewayToken`，仅返回 `hasApiKey` / `apiKeyPreview`、`hasGatewayToken` / `gatewayTokenPreview`。
  - 更新已有 API 或网关设置时，密钥字段留空或省略会保留原值；仅显式传 `clearApiKey: true` / `clearGatewayToken: true` 才会清空。
  - 所有错误文本、探针结果、日志记录均经 `redactSecrets()` 脱敏。
- 关键新增字段（v0.2.0）：
  - `gateway.autoAuthorizeSubagent`（默认 `true`）
  - `api.reasoningEfforts`（`string[]`，允许值：`off` / `low` / `medium` / `high` / `xhigh` / `max`，按标准顺序去重；`passthrough` 强制置空）
  - `api.defaultReasoningEffort`（默认 `''`；非空时必须包含在 `reasoningEfforts` 中）
  - `api.reasoningFormat`（`auto` / `openai-effort` / `deepseek-thinking` / `anthropic-adaptive`，默认 `auto`）
- 关键新增字段（v0.3.0）：`api.subagentPresets`，默认 `[]`，配置文件版本仍为 1。
  - 每个记录为 `{ model, presetId }`，其中 `model` 为该 API 的实际上游模型名（默认路由使用 `api.model || api.id`，额外路由使用完整模型名）。`presetId` 为 PE 的不透明 ID。
  - 省略字段时保留旧关联，传 `[]` 清空，修改模型集合时删除已不存在的模型关联。新提交的重复模型、未知模型、无效 ID 或错误类型返回 400。所有配置快照逐项复制映射。
  - 仅 DSH owner 的 `POST / PUT /api/easy-proxy/apis/save` 可以显式编辑该字段。保存配置后，预设关联在此后新建的子会话生效。

### 3.2 HTTP 代理网关端点（默认 `http://127.0.0.1:18080`，冲突自动顺延 `+1..+9`）

| 方法与路径 | 说明 |
|---|---|
| `GET / HEAD /health` | 公开健康检查，返回 `{ ok, status, version, listenUrl, apiCount, enabledApiCount }` |
| `GET /v1/models` | OpenAI 格式模型目录（含主 `<id>` 与 `<id>/<extraModel>`） |
| `POST /v1/chat/completions` | 按 `X-EasyProxy-Target` 或 `body.model` 路由，必要时重写上游 `model` |
| `POST /v1/responses` | 同上 |
| `POST /v1/messages` | Anthropic 兼容路由，默认补 `anthropic-version: 2023-06-01` 与 `x-api-key` |
| `ANY /proxy/:id` 与 `ANY /proxy/:id/*` | 通用限流透传代理；JSON 请求在 `openai`/`anthropic` 下同样支持 `model` 别名重写 |

- 若设置了 `gateway.gatewayToken`，所有代理端点校验 `Authorization: Bearer <token>` 或 `X-EasyProxy-Token: <token>`（`timingSafeEqual`）。
- 超限拒单返回 HTTP `429` + `Retry-After`（秒）+ OpenAI 风格错误 JSON。
- `standaloneUi: true` 时托管 `GET /` → `web/index.html`，并将 `/api/easy-proxy/*` 限制为回环地址或携带有效 `gatewayToken`。

### 3.3 管理 API（全部采用精确静态路径）

| 方法与路径 | 说明 |
|---|---|
| `GET /api/easy-proxy/status` | 网关运行态、版本、`dsh` 接入状态、`subagentSelection` 授权状态、`presetLink` 概况、各 API 实时计数 |
| `GET /api/easy-proxy/config` | 脱敏后的完整配置与配置文件路径 |
| `POST / PUT /api/easy-proxy/gateway` | 更新网关监听地址/端口/令牌/`autoAuthorizeSubagent`，监听参数变更时自动重启网关 |
| `POST /api/easy-proxy/apis` | 兼容创建接口（调用 `upsertApi(body, null)`） |
| `POST / PUT /api/easy-proxy/apis/save` | 新增或更新 API（带 `targetId` 时更新，支持部分字段并保留密钥）。DSH owner 路径支持显式编辑 `subagentPresets` |
| `POST /api/easy-proxy/apis/toggle` | `{ id, enabled? }` 快速启停 |
| `POST /api/easy-proxy/apis/delete` | `{ id }` 删除 API 并同步移除限流桶与子智能体授权路由 |
| `POST /api/easy-proxy/apis/test` | `{ id }` 轻量连通性探测（`openai`/`anthropic` 探测 `/v1/models`，`passthrough` 探测 `HEAD` 并在 `405`/`501` 回退 `GET`） |
| `POST /api/easy-proxy/apis/discover` | `{ targetId?, baseUrl?, apiKey?, protocol?, authHeader?, extraHeaders? }` 拉取上游模型列表；兼容 OpenAI/Anthropic `data[]`、网关对象映射 `models{}` 与 Gemini `models[]`（自动跳过非 `generateContent` 模型） |
| `POST /api/easy-proxy/subagent-auth` | `{ enable? }` 立即调用 `ctx.settings.mutate` 同步 `easy-proxy` 模型到 DSH `subagent-model-selection-settings` |
| `GET /api/easy-proxy/logs?limit=50` | 获取最近脱敏请求日志（倒序） |
| `POST /api/easy-proxy/stats/reset` | 清空计数与日志 |

> 注：`src/api-routes.mjs` 内仍保留了对 `/api/easy-proxy/apis/:id` 与 `/api/easy-proxy/apis/:id/(toggle|test)` 的 REST 兼容匹配，但 `dsh-plugin/client.js` 与 `web/index.html` 统一使用上表中的精确静态路径。

### 3.4 DSH Web 预设任务通道（v0.3.0）

两个端点仅在 owner 鉴权的 `connection.fetch.register` 精确路由注册，独立网关及旧版前缀回退均不可访问。

| 方法与路径 | 请求与响应 |
|---|---|
| `POST /api/easy-proxy/preset-jobs/next` | `{v:1}`；长轮询最长 20 秒，返回 `{ok:true,job:null}`、另含 `idle:true`，或 `{ok:true,job:{jobId,sessionId,presetId,remainingMs}}` |
| `POST /api/easy-proxy/preset-jobs/finish` | `{v:1,jobId,outcome:"bound"}` 或 `{v:1,jobId,outcome:"failed",code}`；重复、未知和过期回执返回 409 |

- `status.dsh.presetLink` 返回 `bridgeVersion:1`、`channelAvailable`、`readerAvailable`、`mappedRoutes`、`waitingClients`、`pendingJobs`、`verifiedCount`、`lastErrorCode`。
- 默认每项任务总预算 10 秒，等待队列与页面领取者各最多 16 项。每个任务仅交付一个页面，已交付任务失联时等待超时。当前绑定核验结束后立即处理下一项，模型生成与绑定队列独立。
- 页面循环位于客户端模块 `apply(ctx)` 的 effect，支持面板关闭、空闲长轮询、隐藏/显示、重连与卸载。无映射时暂停领取，有新映射后唤醒。
- PE 目录协议为 `GET preset-enhance/api?picker=1&presetId=`，仅取 ID、名称和 revision。绑定时增加 `sessionId` 重新读取，然后 `POST preset-enhance/api` 发送 `{action:"select-session-preset",sessionId,presetId,revision}`。成功后页面二次读取显式状态并回执；宿主再读取实际生效预设。只对明确 revision 冲突补写一次。显式关闭或使用其他预设的会话报告冲突。
- 请求均使用同源页面登录态及文档相对路径。页面从任务中取会话 ID 和预设 ID。无凭据持久化、无通用代理、无对 PE 状态文件的直接读写。

---

## 4. DSH 运行时契约与避坑指南

以下结论均来自对本地 DSH Desktop `0.3.0-rc.2` `app.asar` 源码与手机端 `0.3.0-rc.4` 实机的核对：

1. **零构建安装**：`package.json` 必须保持无 `dependencies`、无 `prepare` 脚本；`@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 放 `peerDependenciesMeta` 标 `optional: true`，`dsh-plugin/index.mjs` 动态 `import('@deepseek-ai/schemastery')`。
2. **顶层 `inject` 必须为空**：`dsh-plugin/index.mjs` 导出 `export const inject = []`；`llm`、`skills`、`settings`、`connection`、`webServer` 全部走嵌套 `ctx.inject([...])`，防止在任一 profile 缺少可选服务时插件永久卡在 `PENDING`。
3. **`connection.fetch.register` 是精确路径匹配（非前缀匹配）**：
   - DSH 源码使用 `this.fetchRoutes.get(url.pathname)` 查找路由，**禁止**注册 `/api/easy-proxy/apis/` 这类动态前缀路由，否则 0.3.x 上必定 404。
   - `webServer.register`（前缀匹配）仅作为无 `connection.fetch.register` 时的旧版回退。
4. **前端请求必须用无前导 `/` 的文档相对路径**：如 `api/easy-proxy/status`、`api/easy-proxy/apis/discover`、`api/easy-proxy/subagent-auth`，确保兼容 `DSH-Go` / `DSH-Mobile` 或 `/dsh/dsh/` 子路径代理。
5. **前端模块 ID 一致性**：`dsh-plugin/client.js` 的 `window.__ModuleLoader__.load({ id: 'dsh-easy-proxy', ... })` 必须与 `package.json` 的 `"name": "dsh-easy-proxy"` 完全一致。
6. **推理强度契约**：
   - `LlmRuntime.normalizeModelInfo` 在 `reasoning.efforts` 为空数组时会抛 `INVALID_MODEL_REASONING`，因此未配置 `reasoningEfforts` 时**必须省略 `reasoning` 字段**。
   - `auto` 与 `openai-effort` 模式下，`effort === 'off'` 时省略 `reasoning_effort`（与 DSH `pi-ai` 的 `off: null` 约定一致）。
   - Anthropic `auto` / `openai-effort` 使用 `thinking: { type: 'enabled', budget_tokens }`，并保证 `max_tokens > budget_tokens`（`max_tokens > 2048` 时裁剪 budget，否则抬高 `max_tokens`）。
7. **子智能体模型授权机制**：
   - 宿主设置命名空间是 `subagent-model-selection-settings`（由 `@deepseek-ai/dsh-web-app` 挂载）。
   - 真实 UI 路径是 **插件 → 子智能体 → 模型选择 → 允许 Agent 为子智能体选择模型**（不是旧提示里的“设置 → 子代理模型选择”）。
   - 启用态下 `allowedModels` 不能为空（否则 DSH 抛 `INVALID_MODEL_SELECTION_SETTINGS`），因此当合并后路由为空时，`syncSubagentAuthorizationOnce()` 会自动将 `enabled` 置为 `false`。
   - 同步时必须保留其他提供方（如 `o2a`）的已授权路由；遇 `SETTINGS_CONFLICT` 自动重试 1 次。
8. **`patchReload: live` 不会重载 Node ESM 模块**：
   - 升级插件后端代码后，浏览器刷新会加载新的 `client.js`，但 DSH 进程内存里仍运行旧版 `dsh-plugin/index.mjs`（v0.1.0），从而出现 **「顶部显示 `v0.1.0` + 点击新按钮报 `HTTP 404`」**。必须重启 DSH 进程才能生效。
9. **SSE 并发槽生命周期**：`gateway-server.mjs` 和 `llm-adapter.mjs` 均在 `finally` 中释放 `lease`，保证流式传输结束或客户端断开前持续占用并发槽；在队列中 `AbortSignal` 取消时直接移出队列，不消耗 RPM 时间戳。
10. **预设绑定必须早于工具和提示词准备**：DSH 0.3.0-rc.4 串行等待 `agent/created`，此时 Session 与 Agent 已注册，模型选择和 `subagent/descriptor` 已写入。仅当 `source === 'startup'`、会话来源为子智能体、未 seeded、descriptor 为 spawn、模型提供方为 EasyProxy 且该路由存在映射时绑定；首轮 `agent/request` 使用 `WeakMap` 保存的期望值再次核验，覆盖首轮重试，结束后清理。
11. **预设生效由 PE 负责**：`presetReader` 必须是 `apiVersion:1`，目标会话 ID、`enabled:true` 与 `presetId` 严格匹配。无映射的模型沿用原规则。失败代码包括 `PRESET_UNAVAILABLE`、`SESSION_UNVERIFIED`、`PAGE_UNAVAILABLE`、`LOGIN_REQUIRED`、`PRESET_MISSING`、`BINDING_CONFLICT`、`LINK_TIMEOUT`、`LINK_BUSY`、`VERIFY_FAILED`，在上游请求前终止。已提交的子会话选择由 PE 管理，超时或取消后可能保留该子会话的写入。
12. **前后端兼容检测**：表单依据 `status.dsh.presetLink.bridgeVersion === 1` 与 `channelAvailable` 启用预设编辑。新版客户端加载到旧后端时，预设下拉框禁用并提示重启。宿主服务更换、配置热更新和首轮期间的预设变化均须经过复核。

---

## 5. 验证现状

### 5.1 已通过的自动化验证

- v0.3.0（Node.js `v24.15.0`）：
  - `npm test`（`node --test test/*.test.mjs`）：**32 pass / 0 fail**，包括原 22 项和新增预设关联与派发测试。
  - 覆盖模型映射迁移、局部更新、密钥保留、配置复制、多级模型路径、并发子会话与多页面领取、取消和超时、重复回执、revision 冲突重试、工作台响应校验、页面失联与卸载、权限隔离、首轮复核，以及模拟 OpenAI / Anthropic 上游内容及请求计数。
  - `node --check` 通过，`npm pack --dry-run --json` 确认 `dsh-plugin/preset-link.mjs` 纳入发布包，零运行时依赖与无构建脚本约束通过。
- v0.2.0 历史基线 `836639e301697181505ed9cb250f2cb53f1703c4`：22 项测试通过。

### 5.2 手机实机环境与历史问题

- **设备**：Android 已 root，USB 连接（`adb` 可用）。
- **运行的 DSH 环境**：Ubuntu proot 内 `node /opt/stca-dsh-0.3.0-rc.4/bin/dsh web --host 127.0.0.1 --port 3081 --no-open`（数据与 profile 在 `/data/data/com.termux/files/home/uroot/.dsh/`，`patchReload: live`）。
  - 注：手机上同时存在另一套 Termux 原生 `3080` 进程，**EasyProxy 安装和测试目标均为 `3081` 这套 Ubuntu proot 实例**。
- **Ubuntu 启动快捷方式**：`/data/data/com.termux/files/home/.shortcuts/tasks/dsh-ubuntu`（调用 `/data/adb/service.d/dshup-ubuntu open`）。该脚本专为 3081 启动并打开浏览器。
- **已配置 API**：`o2a-test`（`openai`，`http://127.0.0.1:8080/v1`，默认模型 `deepseek-v4.1-flash-free`，`maxConcurrency: 2`，`rpm: 3`，`onLimit: queue`，`contextWindow: 512000`，`maxTokens: 16384`，`supportsImages: true`，`exposeToDsh: true`）。
- **此前遇到的两个问题与根因**：
  1. AI 提示 `MODEL_ROUTE_NOT_ALLOWED`：当时运行的是 v0.1.0，`subagent-model-selection-settings` 为 `enabled: false, allowedModels: []`。
  2. 升级到 v0.2.0 后点击「一键授权给子智能体」报 `HTTP 404`：磁盘 `node_modules/dsh-easy-proxy/package.json` 已更新为 `0.2.0` 且浏览器加载了新版 `client.js`，但 `3081` DSH 进程**尚未重启**，内存仍在运行旧版 `v0.1.0` 后端（状态接口仍返回 `"version":"0.1.0"`，缺少 `/api/easy-proxy/subagent-auth` 与 `/api/easy-proxy/apis/discover`）。

### 5.3 v0.3.0 功能真机验收（2026-12-23）

完成 P0–P4 实施，在 Ubuntu 3081 环境定向部署功能代码，重启后从已登录的 Edge DSH Web 页面验收。PE 版本为 `0.3.8-rc.1`，使用本机模拟 OpenAI 上游及临时测试 API、预设与会话。

| 验收场景 | 观察结果 |
|---|---|
| 登录页面、后端状态与授权 | `status` 返回 200，`llmRegistered` 和 `skillRegistered` 为 true，`bridgeVersion:1`，`channelAvailable:true`、`readerAvailable:true`，临时模型已授权 |
| P0，关闭 EasyProxy 面板后派发 | 页面照常领取，实际 PE 会话选择成功，宿主核验计数增加 1，目标子模型收到一次请求 |
| P0，失效预设 ID | DSH 会话轨迹显示 `EasyProxy PRESET_MISSING`，模拟上游和 EasyProxy 日志中该子模型请求数为 0 |
| P4，表单保存与回显 | 默认模型选择 A、额外模型选择 B、另一额外模型沿用工作台规则，保存及重开正确回显；重排额外模型后关联跟随模型名；取消编辑无持久化变更 |
| P4，A/B 与未绑定模型并发派发 | 首个实际子模型请求分别含 A 一次、B 一次、无测试标记；用户任务保留，三者各记录一条 `dsh-llm` 请求，父模型请求无 A/B 标记 |
| P4，解除 B 后再次派发 | B 恢复工作台规则、A 仍注入一次；宿主累计 `verifiedCount:3` |
| 测试恢复 | 删除两个临时 API、两个临时 PE 预设和四个测试会话及其子代理。确认原 4 个预设及全局选择恢复，唯一 EasyProxy 授权路由为 `o2a-test`，`mappedRoutes:0`、`pendingJobs:0`，新会话模型恢复 `deepseek-v4.1-flash-free` / High、预设模式 |

手机端已保留通过 P4 的功能代码，测试时部署的包元数据仍为 `0.2.0`。发布 `0.3.0` 后应按正常安装更新流程并重启 3081，以使包版本及状态显示同步。手机原插件代码的回退备份位于 Ubuntu 的 `/root/.easyproxy-p0-backup-20261223`。

本机模拟上游进程及本次测试的 USB 端口转发已关闭。Windows 临时目录中的 `easyproxy-p0-cdp.mjs`、`easyproxy-p0-upstream.mjs`、`easyproxy-p4-upstream.mjs` 因执行策略未能删除，属于离线测试脚本。

### 5.4 后续实机验收

- 使用正式 v0.3.0 安装包重启 3081 后，从已登录页面确认版本、授权及 `presetLink` 状态。
- 当前版本的真机 Anthropic 上游、断网、休眠、多标签页争用等场景尚待实测，相关行为已有模拟测试。
- v0.2.0 模型发现、使用真实免费模型的推理强度选择、从 `/easy-proxy` Skill 发起完整真实模型任务，还可在后续使用中验收。

---

## 6. 后续改进建议（Backlog）

- **前后端版本失配提示**：v0.3.0 已针对预设编辑使用 `bridgeVersion` 判断新版后端是否加载。可进一步提供全局版本失配提示，避免在其他新功能中遇到旧后端的 `HTTP 404`。
- **按模型独立配置思考强度与上下文**：当前 `extraModels` 与主 `model` 共享同一套 `reasoningEfforts`、`contextWindow`、`maxTokens` 和 `supportsImages`，后续如需异构多模型共用限流桶，可扩展 per-model override。
- **一键授权状态刷新细节**：在 DSH 中同时验证 `settings.mutate` 完成后 `subagent-model-selection-settings` 与 `ui-settings-subagent` 界面状态是否即时同步。
- **Anthropic 连通性探测增强**：当前 `probeApi` 对 Anthropic 默认发 `GET /v1/models`，部分兼容网关未实现该路径时可按实际反馈补充提示或回退策略。
- **行尾统一**：仓库在 Windows 提交时 git 提示 LF/CRLF 转换，后续可按需添加 `.gitattributes` 统一为 LF。

---

## 7. 常用命令速查

```powershell
# 运行全部自动化测试
npm test

# 关键脚本语法检查
node --check dsh-plugin/index.mjs
node --check dsh-plugin/client.js
node --check dsh-plugin/preset-link.mjs
node --check bin/easy-proxy.mjs

# 脱离 DSH 独立运行（带独立手机端 WebUI）
node bin/easy-proxy.mjs --host 127.0.0.1 --port 18080

# 推送到 GitHub（本机默认 credential helper 可能命中过期账号 pingzeshi，推荐显式走 gh 登录态 KelliCelia56）
git -c credential.helper= -c "credential.helper=!gh auth git-credential" push -u origin main
```

### 手机端只读排查（`adb`）

```powershell
adb devices
adb shell 'ps -A -o PID,ARGS | grep "stca-dsh-0.3.0-rc.4/bin/dsh web" | grep -e "--port 3081"'
adb shell 'curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3081/api/easy-proxy/status'
```

第三条为匿名 HTTP 探测，未登录时预期返回 401。实际状态须在同实例登录后的 DSH 页面请求文档相对路径 `api/easy-proxy/status` 与 `api/easy-proxy/config` 核对。
