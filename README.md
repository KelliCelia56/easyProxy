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
2. 填写 **ID**（唯一标识，如 `my-gpt`）、**上游 Base URL**、**API Key**、**默认上游模型**。
3. 设置 **最大并发数**、**RPM**（`0` 表示不限）与 **超限策略**（默认排队等待，可切为立即返回 `429`）。
4. 保存后立即生效，API 列表页实时显示并发、RPM、排队数和最近恢复倒计时；编辑时 API Key 留空会保留原值，配置文件默认保存在 `~/.dsh/easy-proxy/config.json`（可通过 `EASY_PROXY_CONFIG` 环境变量覆盖）。

---

## 三、在 DSH 中使用 `/easy-proxy` 单轮子代理 Skill（吃预设提示词注入）

1. 打开 DSH **设置 → 子代理模型选择**，开启子代理模型选择，并勾选允许 `easy-proxy/<你的API-ID>`（以及需要使用的额外模型 `easy-proxy/<id>/<model>`）。
2. 在对话中使用 `/easy-proxy`（或在描述中要求通过 EasyProxy 调用某 API）。
3. 主代理会按内置 `skills/easy-proxy/SKILL.md` 规范：
   - 先完成全部前置读取与整理；
   - 写出完整、自包含、足够详细的提示词；
   - 调用 `subagent` 指定 `provider: "easy-proxy"` 与 `model: "<id>"`；
   - 约束子代理严禁多余工具调用、在一轮回复内直接输出完整结果（同时自动继承 DSH 自身的预设提示词注入，仅消耗 1 次 RPM）。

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
