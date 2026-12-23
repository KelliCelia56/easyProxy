# EasyProxy

轻量级、**零依赖、免构建**的 API 并发与 RPM 限流网关，同时是一个**手机端友好**的 **DeepSeek Harness (DSH) 插件**。

- **按 API 独立限流**：限制最大并发数（`maxConcurrency`）与 60 秒滑动窗口 RPM（`rpm`）；默认 FIFO 排队等待（可按 API 切换立即返回 `429`）。
- **多协议支持**：OpenAI 兼容（`/v1/chat/completions`、`/v1/responses`、`/v1/models`）、Anthropic 兼容（`/v1/messages`）以及通用 HTTP 透传（`/proxy/:id/*`）。流式 SSE 全程占用并发槽直到连接结束或断开。
- **DSH 原生模型接入**：启用后的 OpenAI / Anthropic API 会自动注册为 DSH 原生模型提供方 `easy-proxy`（热更新，改完配置立即生效）。
- **自带单轮子代理 Skill（`/easy-proxy`）**：引导主代理先收集好全部上下文、写出详细自包含的提示词，再调用 `subagent(provider="easy-proxy", model="<id>")` 并要求子代理禁用多余工具、**一轮回复**，直接享受 DSH 自身的预设提示词注入。
- **手机端友好 WebUI**：单列卡片、16px 输入框（避免手机端自动放大）、≥44px 触控按钮、安全区适配、深色/浅色主题自适应、中英文自动切换；全部管理请求采用相对路径 `api/easy-proxy/*`，完美兼容 `DSH-Go` / `DSH-Mobile` 等子路径代理。

---

## 一、直接填入仓库链接安装到 DSH

由于本仓库采用纯 Node.js ESM（无 `dependencies`、无 `prepare` 构建脚本），直接填入 GitHub 仓库地址即可安装，不会被 pnpm 构建脚本拦截：

```text
https://github.com/KelliCelia56/easyProxy
```

- **DSH Desktop**：打开 **插件 → 添加插件**，粘贴上面的仓库地址点击安装，重启桌面端（或热重载）。
- **独立 `dsh web` / Termux / 手机远程**：
  ```sh
  dsh plugin --profile web add https://github.com/KelliCelia56/easyProxy
  ```
- **本地开发调试**：
  ```sh
  dsh plugin --profile web add link:<本仓库绝对路径>
  ```

> 请粘贴仓库根链接，不要带 `/tree/main/...`。

---

## 二、在 WebUI 添加 API 并配置限流

安装后，在 DSH 左侧导航栏打开 **EasyProxy**（手机端通过 DSH Web / DSH-Mobile 同样可直接打开）：

1. 切换到 **＋ 新增**，可点击快速模板（OpenAI 兼容 / Anthropic 兼容 / 本地反代 / 通用 HTTP 透传）。
2. 填写 **ID**（唯一标识，如 `my-gpt`）、**上游 Base URL**、**API Key**。
3. 点击 **「获取模型列表」** 自动拉取上游可用模型（支持 OpenAI/Anthropic `data[]`、网关对象映射与 Gemini 格式），搜索后可一键「设为默认」或加入「额外模型」（自动填充上下文/max_tokens/图片能力）。
4. 按需勾选 **思考强度**（`off` / `low` / `medium` / `high` / `xhigh` / `max`）并设置 **默认思考强度** 与参数格式（默认 `auto`；高级设置中可切换 `openai-effort`、`deepseek-thinking`、`anthropic-adaptive`）。
5. 设置 **最大并发数**、**RPM**（`0` 表示不限）与 **超限策略**（默认排队等待，可切为立即返回 `429`）。
6. 保存后立即生效，API 列表页实时显示并发、RPM、排队数和最近恢复倒计时；编辑时 API Key 留空会保留原值，配置文件默认保存在 `~/.dsh/easy-proxy/config.json`（可通过 `EASY_PROXY_CONFIG` 环境变量覆盖）。

---

## 三、在 DSH 中使用 `/easy-proxy` 单轮子代理 Skill（吃预设提示词注入）

1. **自动授权（自 v0.2.0 起默认开启）**：EasyProxy 会通过 DSH `ctx.settings` 自动把已暴露的模型实时写入 `subagent-model-selection-settings`（保留其他提供方已勾选的路由，无需重启）。
   - 如果此前关闭了该开关或使用旧版环境，可在侧栏 **EasyProxy** 面板顶部点击 **「一键授权给子智能体」**；
   - 或手动前往 DSH **插件 → 子智能体 → 模型选择**，开启「允许 Agent 为子智能体选择模型」并勾选 `easy-proxy/<你的API-ID>`。
2. 在对话中使用 `/easy-proxy`（或在描述中要求通过 EasyProxy 调用某 API）。
3. 主代理会按内置 `skills/easy-proxy/SKILL.md` 规范：
   - 查询 `list_subagent_models(provider="easy-proxy")` 确认路由与可选思考强度；
   - 先完成全部前置读取与整理；
   - 写出完整、自包含、足够详细的提示词；
   - 调用 `subagent` 指定 `provider: "easy-proxy"` 与 `model: "<id>"`（按需传 `reasoning_effort`）；
   - 约束子代理严禁多余工具调用、在一轮回复内直接输出完整结果（同时自动继承 DSH 自身的预设提示词注入，仅消耗 1 次 RPM）。

### 为不同子模型选择 preset-enhance 预设（v0.3.0）

在 DSH Web 中使用 `dsh-preset-enhance 0.3.8-rc.1` 时，可以在 EasyProxy 的 API 编辑窗口内为**默认上游模型**及「高级设置」中的每个**额外模型**分别选择已保存的预设，然后点击原来的「保存 API」。选择「沿用工作台规则」即可解除该模型的关联。预设按 ID 关联，名称修改后会自动显示新名称。

照常通过 `subagent(provider="easy-proxy", model="<id>")` 或 `<id>/<extraModel>` 指定模型。新建 spawn 子智能体在首轮开始前固定所选预设，由 preset-enhance 编译和注入。已经创建的会话继续使用其会话预设。

有预设关联的模型在派发时需要同一 DSH 实例中至少一个已登录、可响应的 Web 页面。关闭 EasyProxy 面板后仍可使用。遇到预设目录不可用、会话选择冲突、绑定超时或登录失效时，请核对关联并恢复页面后重新派发，绑定失败的子智能体不会消耗上游配额。超时后该子会话的预设写入可能已提交，后续派发会创建新子会话。

升级插件后请重启对应的 DSH 进程。如果编辑窗口显示预设编辑暂不可用，确认新版后端已加载并启用 preset-enhance。无预设关联的模型可照常使用，无需在线页面。

---

## 四、直接作为 HTTP 网关使用

默认监听 `http://127.0.0.1:18080`（端口占用时自动顺延 `+1..+9`，也可在「网关与日志」标签页修改端口或设置 `gatewayToken`）：

- **健康检查**：`GET /health`
- **模型列表**：`GET /v1/models`
- **按模型路由**：
  - `POST /v1/chat/completions`（`model` 填 `<id>` 或 `<id>/<extraModel>`，或传 `X-EasyProxy-Target: <id>`）
  - `POST /v1/responses`
  - `POST /v1/messages`
- **通用透传代理（支持任意 HTTP 方法与路径）**：
  - `ANY /proxy/<id>/...`（例如 `/proxy/my-api/v1/chat/completions` 或自定义 REST 接口）

---

## 五、脱离 DSH 独立运行（CLI）

```sh
node bin/easy-proxy.mjs --host 127.0.0.1 --port 18080
```

打开 `http://127.0.0.1:18080/` 即可使用内置的手机端友好独立 WebUI（默认仅允许回环地址访问管理 API，配置 `gatewayToken` 后也可带令牌远程管理）。

---

## 六、测试

```sh
npm test
```

需要 Node.js `>= 20`（推荐 22 / 24）。
