# st-goldentown-tasks (Goldentown Tasks)

适用于 **黄金乡公益站** 的 SillyTavern 纯前端 UI 扩展（基于 MIT 协议的 `st-catiecli-tasks` 改造）。

把 SillyTavern 的 Chat Completion 生成请求接管为「**提交任务 + 增量轮询分片**」模式，根治手机切后台、切换 WiFi/流量、Cloudflare 100 秒静默断连导致的回复作废问题。

## 工作原理

```text
ST 前端 ── 拦截 /api/backends/chat-completions/generate
        └─ 直连黄金乡任务网关 (https://gw.windfarbey.cc.cd):
           1. POST /v1/openai/tasks               提交任务（秒回 task_id）
           2. GET  /v1/openai/tasks/{id}?after=N  增量轮询分片
           3. POST /v1/openai/tasks/{id}/cancel   点停止时取消任务并释放并发槽
        └─ 分片原样推进伪 SSE Response → ST 原生打字机解析器照常工作
```

- 仅接管 **Chat Completion → Custom (OpenAI-compatible)** 且 Endpoint 指向黄金乡公益站网关（`gw.windfarbey.cc.cd` / `llm.windfarbey.cc.cd`，或与自定义网关地址同源）的生成请求；切换到其他中转站或官方 API 时自动放行不干预；
- 自动复用黄金乡 LiteLLM 的 Key 鉴权、四级额度（Admin / Pro / Plus / Free）、16:00 重置、每日池次数限额与 Neon 记账；
- 断网自动指数退避重试 3 次，期间任务在后端继续生成不丢字。

## 安装方法

### 方式 A：复制到本地酒馆（立即使用）
将 `st-goldentown-tasks` 整个文件夹复制到 SillyTavern 的：
```text
SillyTavern/public/scripts/extensions/third-party/st-goldentown-tasks
```
刷新酒馆页面即可在扩展面板中看到 **Goldentown Tasks**。

### 方式 B：通过 Git 链接安装（推荐）
SillyTavern → **Extensions（扩展）** → **Install extension** → 填入：
```text
https://github.com/Windfarbe/Goldentown.git
```

## 使用配置

1. **API 连接**：
   - API 选择 **Chat Completion** → 源选择 **Custom (OpenAI-compatible)**
   - **Custom Endpoint** 填：`https://gw.windfarbey.cc.cd/v1`
   - API 密钥填你在 [黄金乡面板](https://panel.windfarbey.cc.cd) 领取的 `sk-...` 密钥，连接并选择模型。
2. **Goldentown Tasks 扩展面板**：
   - 填入同一把 **`sk-...` 密钥** 并点击右侧保存按钮；
   - 点击 **测试连接** 验证网关连通性与可用模型数量；
   - 勾选标题栏 **「接管」** 即可启用。

> 说明：
> - 默认网关为 `https://gw.windfarbey.cc.cd`；若你在酒馆 Custom Endpoint 里填的是 `https://llm.windfarbey.cc.cd/v1`，插件也会自动切换到支持任务 API 的 `gw.windfarbey.cc.cd`。如需连接自建网关，可在「高级选项 → 自定义网关地址」中覆盖。
> - 为与酒馆原生 Custom 源保持一致，插件默认**不透传**预设中的 `reasoning_effort` / `verbosity`（避免预设里的 `low` 压低深度思考与出字量）；如需强制指定思考强度，可在「高级选项」勾选透传开关。支持酒馆的 `custom_include_body` 与 `custom_exclude_body`。
