# 架构与计划：OpenCode 走 Anthropic Messages + SearXNG 本地搜索

> 目标：让 chat-demo 在「非 DeepSeek 官方 API」（OpenCode Go）下也能使用「智能搜索」（web_search / read_url），
> 复用现有 DeepSeek Anthropic 客户端与解析器，搜索走本地 SearXNG，不依赖 DeepSeek 服务端工具。

## 1. 背景与实测结论

- DeepSeek 官方的 `deepseek_web_search` / `deepseek_read_url` 是**服务端工具**，OpenCode Go 网关不透传。
- OpenCode Go 的 `https://opencode.ai/zen/go/v1/messages` **支持 Anthropic Messages 协议**
  （需要 `x-opencode-session`，`x-api-key` 或 Bearer 均可），SSE 事件格式与 Anthropic 一致。
- 该端点**不支持** Anthropic 服务端 `web_search_20250305` 工具，但**支持客户端工具**
  （`tools: [{name, description, input_schema}]`），返回标准 `tool_use`，`tool_result` 往返正常。
- 已实测模型：`deepseek-v4.1-flash`、`grok-4.7`、`claude-haiku-5-5` 均可 tool_use。
- 服务器已恢复本地 SearXNG：`https://aecci.net/searx/search?q=...&format=json`（20 条结果/查询，中英文均可用）。

## 2. 总体架构

```
┌──────────────────────────── 浏览器 chat-demo ────────────────────────────┐
│                                                                          │
│  store.streamReply                                                       │
│    │                                                                     │
│    ├── provider=deepseek ──▶ api/client.ts ──▶ /anthropic/v1/messages    │
│    │                          （服务端工具，现有逻辑不变）                │
│    │                                                                     │
│    └── provider=opencode ──▶ api/anthropic.ts（新增，可配置 transport）  │
│                               │  POST /oc-api/messages                   │
│                               │  headers: x-api-key + anthropic-version   │
│                               │           + x-opencode-session            │
│                               ▼                                          │
│                        stream events（parseEvent.ts 复用）               │
│                               │                                          │
│                        tool_use 块 ──▶ chat/tools.ts 执行                │
│                               │        web_search → GET /searx/search    │
│                               │        read_url   → GET /read-api/...    │
│                               ▼                                          │
│                        tool_result 回传，继续下一轮（≤3 轮）             │
│                               │                                          │
│                        reply.ts / view.ts（复用现有搜索步骤渲染）        │
└──────────────────────────────────────────────────────────────────────────┘
                                    │
                       同源 nginx（无 CORS、无额外 key）
                                    │
                    ┌───────────────┴───────────────┐
                    ▼                               ▼
        /searx/ → 127.0.0.1:8888             /read-api/ → 127.0.0.1:8889
        SearXNG（已恢复，原生 systemd）      正文提取代理（阶段 2 新增，SSRF 防护）
```

### 2.1 关键设计决策

**D1. Transport 抽象，而非复制客户端**
`api/anthropic.ts` 泛化现有 `api/client.ts` 的 `streamMessage`：请求体不变，
差异只在 baseUrl、鉴权头、会话头。DeepSeek 与 OpenCode 共用同一套 SSE 解析
（`sse.ts` / `parseEvent.ts` / `ApiError`）。

**D2. 客户端工具 → 归一化为现有服务端工具块**
执行层把 `tool_use` 归一化为内部已有的 `server_tool_use` 块，
把 SearXNG 结果归一化为 `web_search_tool_result` 块：
- `view.ts` 的 `SearchStep / SourceRegistry / 引用角标 / 底部来源` 全部直接复用；
- `history/toArchive.ts`、`toLocal.ts` 已有这些块的归档映射，**归档格式不用改**；
- 已存在 `canContinueReply` 对 `tool_use` 的禁用逻辑，语义一致。

归一化映射表：

| OpenCode/Anthropic 回调 | 内部块 |
| --- | --- |
| `tool_use{name:"web_search",input:{query}}` | `server_tool_use{name:"deepseek_web_search",input:{action:"search",queries:[query]},kind:"search"}` |
| SearXNG JSON 结果 | `web_search_tool_result{kind:"search",content:[web_search_result…]}` |
| `tool_use{name:"read_url",input:{url}}` | `server_tool_use{name:"deepseek_read_url",input:{action:"read_link",url},kind:"read_link"}` |
| 正文提取结果 | `web_fetch_tool_result{kind:"read_link",content:web_fetch_result}` |

反向映射只用于**本轮后续请求**：把内部块还原成 Anthropic `tool_use` / `tool_result` 消息。

**D3. 工具循环只在单轮内**
```
messages = [system, ...历史文本轮次, user]
for round in 0..2:
  stream(/messages, tools=[web_search,(read_url)])
  merge into reply（thinking / text / tool_use）
  if stop_reason != tool_use: break
  for each tool_use: 执行 → 追加内部结果块到 reply
  messages += assistant(tool_use 块) + user(tool_result 块)
```
- 历史轮次仍只回传正文（与现有 OpenCode 纯文本历史一致），避免把旧工具往返塞进上下文；
- 本轮工具往返只存在于本次请求的消息数组，不落库为 MessageParam；
- 单轮最多 3 次工具循环，防止死循环与费用失控。

**D4. 搜索执行：SearXNG JSON API**
- `GET https://aecci.net/searx/search?q=<query>&format=json`（同源，无需 key）
- 取 `results[]` 的 `title/url/content(摘要)/publishedDate/engine`，最多 8 条回传模型；
- 展示层用现有 `Source` 结构（`page_age`/`snippet`/`site_name` 从域名推导）。

**D5. read_url（阶段 2）**
- 方案 A（推荐）：新增 `127.0.0.1:8889` 小型 Node 正文提取代理（零依赖，仅用 fetch + HTML→文本），
  nginx `location /read-api/` 反代；带 SSRF 防护（拒绝私网/环回/云 metadata，跟随重定向时复检）。
- 方案 B（备选，最快）：nginx `/read-api/` 直接反代 `https://r.jina.ai/`（外部依赖）。

**D6. 设置与 UI**
- `provider=opencode` 时启用「智能搜索」开关（当前 `opencodeSearchUnavailable` 文案与禁用逻辑移除）；
- 思考块：Anthropic 端点已返回 thinking（无需额外参数），沿用现有渲染；
- 模型列表继续用 OpenCode `/models`（OpenAI 格式，现有缓存保留）。

## 3. 分阶段实施计划

### P0：Transport 与解析（半天）
| 文件 | 改动 |
| --- | --- |
| `src/services/api/anthropic.ts`（新增） | `streamAnthropicMessage(opts)`：baseUrl、apiKey、sessionId、headers、body；复用 sse/parseEvent/ApiError |
| `src/services/api/types.ts` | 增加客户端工具请求类型（tools/input_schema）、`AnthropicToolUseBlock`、`input_json_delta` 已存在 |
| `src/services/api/parseEvent.ts` | `tool_use` 返回结构化块；`input_json_delta` 解析 |

验收：用 `deepseek-v4.1-flash` 手写脚本能拿到 tool_use 流事件；DeepSeek 官方路径回归不变。

### P1：工具定义与执行（1 天）
| 文件 | 改动 |
| --- | --- |
| `src/services/chat/tools.ts`（新增） | 工具定义（web_search / read_url）、SearXNG 调用与结果归一化、反向映射 |
| `src/services/chat/opencodeLoop.ts`（新增） | Anthropic 请求 + 工具循环 + 回复归并（复用 reply.ts 的 applyEvent/settleReply） |
| `src/services/chat/reply.ts` | 支持在 tool_use 流过程中缓冲 input，结束后落为内部 `server_tool_use`；工具结果块追加 |
| `src/services/chat/store.ts` | opencode 分支改为调用 opencodeLoop；标题/停止/错误处理复用 |

验收：mock SearXNG（或直接连线上）跑通 web_search 全链路；thinking/text/搜索步骤渲染正确。

### P2：read_url 正文代理（半天，可选/可与 P1 并行）
| 文件 | 改动 |
| --- | --- |
| `deploy` / 服务器 | `/opt/dsh/app` 之外的独立小服务 `chat-reader`（systemd，127.0.0.1:8889）+ nginx `/read-api/` |
| `src/services/chat/tools.ts` | read_url 调 `/read-api/?url=...`，结果归一化为 `web_fetch_tool_result` |

验收：读取普通文章返回标题+正文（截断 8k 字符）；拒绝 127.0.0.1/私网/169.254.169.254。

### P3：设置/UI/文案（2 小时）
| 文件 | 改动 |
| --- | --- |
| `src/components/settings/SettingsDialog.tsx` | OpenCode 下启用搜索开关；说明文案改为「使用本地 SearXNG」 |
| `src/i18n/zh.ts` / `en.ts` | 移除/替换 `opencodeSearchUnavailable`，补充搜索来源文案 |

### P4：构建、部署、回归（半天）
1. `pnpm build`（rspack）→ `dist/`
2. tar-over-ssh 部署到 `/home/wwwroot/chat-demo`，chown nginx:nginx
3. 回归清单：
   - DeepSeek 官方：搜索/阅读/思考/续写/标题不变；
   - OpenCode：纯对话、深度思考、智能搜索（中英文查询）、tool_result 后正常收尾、停止生成；
   - 归档导出/导入含搜索步骤正常（复用旧映射）；
   - 移动端布局、访客 IP 页脚不受影响。
4. 提交：chat-demo `aecci` 分支；文档更新 `docs/deployment.md`（新增 `/searx`、`/read-api` 说明）。

## 4. 风险与对策

| 风险 | 对策 |
| --- | --- |
| OpenCode 各模型 tool 支持不一致 | 已实测 3 个；请求失败时回退为纯文本回答（去掉 tools 重试一次） |
| SearXNG 结果字段缺失（snippet/page_age） | 归一化时补默认值（`encrypted_content: ''`、`page_age: null`） |
| 工具循环放大 token/费用 | 单轮 ≤3 轮、每次结果 ≤8 条、正文截断 8k |
| 归档格式兼容 | 不改 schema，复用现有 server_tool_use/结果块映射；旧归档不受影响 |
| read_url SSRF | 拒绝私网/环回/链路本地/云 metadata；重定向后复检；响应体上限 2MB |
| 停止/错误状态 | 复用 reply.ts settleReply 与 AbortController |

## 5. 验收标准（Definition of Done）

- OpenCode 模式下打开「智能搜索」，提问需要实时信息的问题，UI 出现搜索步骤与来源，且回答基于来源；
- 「智能搜索」关闭时只发纯文本请求；
- DeepSeek 官方模式全功能无回归；
- `pnpm typecheck` / `pnpm lint` / `pnpm build` 通过；
- 线上部署后登录/对话/搜索/归档导入导出回归通过。
```

---

## 6. 补充：搜索限额兜底与 web_fetch 工具（移植 Reasonix / DSH）

### 6.1 背景

SearXNG 下游引擎（Google/Bing/DDG 等）是共享池，机房 IP 会触发 CAPTCHA/429（当前实测 DuckDuckGo 已 CAPTCHA，
Google CSE 正常）。当限额触发、搜索结果为空或质量下降时，模型需要另一条路：**自己抓取网页并解析正文**，
不依赖搜索引引擎配额。

### 6.2 照搬的两个实现

| 来源 | 文件 | 可移植点 |
| --- | --- | --- |
| Reasonix `dev/wails` | `internal/tool/builtin/webfetch.go` | 15s 超时、1 MiB 上限、`x/net/html` 提取正文、**拨号时 SSRF 防护**（解析 IP 后拒绝私网/环回/链路本地/云 metadata，重定向/重绑定也拦截）、JSON/纯文本原样返回 |
| DSH | `packages/web/tool-web/src/fetch.ts` | turndown 风格 HTML→Markdown、嵌套深度上限（`MAX_CONVERSION_DEPTH`）、GitHub 风格表格、`parseFetchArgs` 参数校验 |

### 6.3 工具集（OpenCode 模式）

| 工具 | 实现 | 说明 |
| --- | --- | --- |
| `web_search` | 浏览器 → 同源 `GET /searx/search?q=…&format=json` | 主路径；返回 title/url/snippet 列表（≤8 条） |
| `web_fetch` | 浏览器 → 同源 `GET /read-api/?url=…` → 服务端 reader | **限额兜底**：读取任意公开网页（搜索来源、用户给的链接、已知文档站） |
| `read_url` | 语义同 `web_fetch`，作为工具名别名 | 与 DeepSeek 的 `deepseek_read_url` 对齐 |

### 6.4 搜索降级链

1. `web_search` 请求 SearXNG，若 `results=0` 或 `unresponsive_engines` 覆盖主要引擎：
   用 `&engines=bing,google cse,wikipedia,…` 做一次引擎子集重试；
2. 仍失败 → 返回工具错误（含原因），模型可改用 `web_fetch` 抓取已知 URL；
3. 可选（配置了 DeepSeek 官方 key 时）：按 Reasonix 的「独立搜索请求」模式，用官方服务端搜索
   作为二级兜底（单独一次 Messages 请求，只返回 sources，不污染主对话历史）。

### 6.5 服务端 reader（新增，127.0.0.1:8889）

- Go 单文件服务（移植 Reasonix `webfetch.go`，`golang.org/x/net/html`，静态二进制）：
  `GET /?url=…` → `{url,title,text,truncated}`；`GET /healthz`。
- 安全：仅 http/https、DNS 解析后拒绝私网/环回/链路本地/组播/未指定地址（含 169.254.169.254）；
  重定向 ≤3 次且每次重新校验；响应体 ≤1 MiB；15s 超时；不携带 cookie/凭据。
- 部署：systemd `chat-reader.service`（专用用户、只读根文件系统、无网络特权），nginx
  `location /read-api/` 反代；browser 同源调用，无需 CORS。

---

## 7. retrieve_info（DeepSeek Responses 深度研究检索，2026-11-26 补充）

移植自 Reasonix `internal/tool/builtin/retrieve.go` 的个人实现，用于「利用 DeepSeek 服务端能力搜索信息」：

- **接口**：`POST https://api.deepseek.com/responses`（浏览器 CORS 已允许 `https://aecci.net`，无需再开代理）
- **模型**：`deepseek-v4-pro`（服务端 `web_search` 仅该模型支持）
- **服务端搜索**：`tools: [{ type: "web_search" }]`
- **结构化输出**：`text.format = { type: "json_schema", name: "knowledge_extract", schema }`，
  schema 约定 `answer` / `facts` / `sources[{title,url}]`（`name` 必填，否则 DeepSeek 返回 400）
- **鉴权**：使用用户配置的「DeepSeek 官方 API Key」；未配置时**不暴露**该工具，自动降级到
  SearXNG `web_search` + `web_fetch`
- **缓存**：浏览器内存缓存（同一问题 24h 内命中直接返回，最多 30 条），避免重复付费与延迟
- **UI 复用**：结果归一化为 `server_tool_use(kind=deep_search)` +
  `web_search_tool_result(kind=deep_search)`，直接复用现有「边想边搜/来源」渲染与归档
- **触发条件**：智能搜索开关打开即提供；工具列表 = `web_search` + `web_fetch` + `retrieve_info`
- **双模式**：
  - 配置了 DeepSeek 官方 Key → `POST https://api.deepseek.com/responses`（服务端 `web_search` + `json_schema`）
  - 只有 OpenCode Key → **客户端回退**：SearXNG 搜索 → `web_fetch` 抓取前 3 个来源 → OpenCode
    `/oc-api/responses` 按 `knowledge_extract` schema 综合（OpenCode Responses 实测支持协议与 json_schema，
    但**不执行**服务端 web_search，因此回退版由本地工具提供检索素材）
  - 该回退版已验证：`/searx` ×2 → `/read-api` ×4 → `/oc-api/responses` ×1 → 带来源的最终回答

> 说明：Reasonix 原版还包含 decompose/多级检索/蒸馏记忆/concept index 等完整管道；chat-demo 版本是
> 单次 Responses 深度研究检索 + 结果缓存的精简移植，保持与浏览器端一致的成本模型。

### 7.1 修复记录（2026-11-26）：官方 Responses 解析 + 自动回退

- 线上曾报 `retrieve_info: response did not contain structured knowledge`：根因是
  Responses 输出里同时存在 `reasoning`（`reasoning_text`）与 `message`（`output_text`），
  旧解析把思考文本一并拼进 JSON 导致 parse 失败。
- 抽出 `src/services/chat/retrieveParse.ts`：只收集 `message` 条目的 `output_text/text`，
  跳过 reasoning；并容忍前后解释文字、Markdown 代码块（提取首个配平 JSON 对象）。
- 官方路径解析失败时，若配置了 OpenCode Key，**自动降级**到本地检索+综合路径。
- 验证：解析器 7 组 fixture 单测通过；E2E「无效官方 Key + 有效 OpenCode Key」得到
  `401 → searx×2 → read-api×7 → oc-api/responses×2 → 带来源回答`。

### 7.2 输出上限（2026-11-26）：不再人为限制

- OpenCode 请求不再使用固定的 `max_tokens: 4096`；改为从 `/oc-api/models` 的
  `limit.output` 取**模型自身最大输出**（deepseek-v4.1-flash/pro 384000、grok-4.7 500000、
  glm-5.3 131072、claude-haiku-5-5 128000…），元数据不可用时兜底 131072。
- retrieve_info 本地综合移除 `max_output_tokens: 3000`，使用服务端默认/最大值。
- 上下文：模型 `limit.context` 大多为 1M tokens，chat-demo 不截断历史文本轮次。
- 仍保留的工具侧限制（非输出上限）：web_fetch 正文 16000 字符、工具结果 clip 12000 字符、
  搜索 8 条、工具循环最多 3 轮（可按需调整）。
- 验证：E2E 捕获请求体 `max_tokens: 384000`（deepseek-v4.1-flash）。

### 7.3 retrieve_info 来源数量（2026-11-26）：解除聚合上限

- 移除固定聚合上限：`retrieve_info` 默认读取/聚合**全部搜索结果**（实测一次 19~22 个网页），
  不再限制 5/8 个来源。
- 工具 schema 新增可选 `max_pages`：由模型按问题自行决定读多少页；省略则读全部结果，
  工具描述明确「no fixed upper limit」。
- 抓取改为 4 并发 + 超时 240s，避免来源变多后串行过慢。
- `sources` 不再按 8 条截断，retrieve 的工具结果也不再走 12000 字符 clip。
- 注：`web_search` 仍是搜索列表工具（8 条），二者定位不同。
- 验证：E2E 捕获「深度研究：19 个来源」、read-api 22 次。

---

## 8. 浏览器沙箱工具（2026-11-26）

| 工具 | 运行时 | 能力 |
| --- | --- | --- |
| `python_sandbox` | Pyodide v0.26.4 + Web Worker | Python3 执行、stdout/stderr/返回值、numpy/pandas、matplotlib（Agg 后端）图表 PNG |
| `render_frontend_artifact` | sandbox iframe（allow-scripts） | HTML/JS/TS（sucrase 转译）、Canvas/WebGL/Three.js（CDN）、可重新运行 |

- 工具结果以 `sandbox` 块持久化，卡片展示代码/输出/图片/预览；不进入模型上下文（除工具结果文本）。
- 首次 Python 调用从同源 `/pyodide/` 加载（约 10~20MB，可缓存）；执行默认超时 120s，Worker 超时终止。
- 无服务端代码执行：Python 在浏览器 WASM、前端产物在无同源权限的 iframe 中运行。
- 验证：Three.js 旋转立方体 iframe（srcdoc 含 three，8.6KB）；Python `print(2+2)`；matplotlib `y=sin(x)` 产出 1 张 PNG 并渲染。

---

## 9. 画布（Canvas）升级（2026-11-26）

对齐 Claude Artifacts / Gemini Canvas 的关键能力：

| 能力 | 实现 |
| --- | --- |
| 右侧抽屉式画布 | `ArtifactCanvas`（`role=dialog`，桌面 52vw，移动端全宽），含预览/代码/控制台三标签、全屏、下载、重新运行 |
| 3D / 交互 | srcdoc 注入 **import map**（three + addons、chart.js、matter-js）；iframe 允许 `allow-scripts allow-pointer-lock allow-forms allow-popups` |
| 数理化公式 | 画布注入 KaTeX + mhchem + auto-render（`$…$`/`$$…$$`/`\(…\)`/`\[…\]`），并内置 physics 常用宏（`\dd \dv \pdv \bra \ket \comm \laplacian …`）；聊天的 Markdown 公式渲染器同步注入这些宏 |
| Python 科学绘图 | Pyodide Worker + `matplotlib.use('Agg')`，执行后扫描所有 figure 输出 PNG base64（无需模型写 `plt.show()`） |
| 报错闭环 | 画布 srcdoc 注入 error bridge：`window.onerror` / `unhandledrejection` / `console.error` → `postMessage({source:'ds-canvas'})` → 画布「控制台」去重展示；「让 AI 修复」把错误+代码写回输入框自动发送 |
| 消息内卡片 | artifact/python 在气泡内渲染为沙箱卡片（标题/类型/打开画布/代码），HTML 产物生成后自动打开画布 |

- 验证：Three.js + KaTeX 产物 → 画布自动打开、注入 34KB srcdoc（含 katex/importmap/error bridge）、三标签可用；产物自身 JS 语法错误被控制台捕获并显示「让 AI 修复」。
- 说明：画布 iframe 仍保持 `allow-scripts` 系（无 `allow-same-origin`），无法读取父页面存储；CDN 依赖浏览器网络。

### 9.1 Gemini 式布局（2026-11-26）

- 画布从「fixed 覆盖层」改为 **frame 内的 flex 分屏**：桌面端 `dialog` 与聊天并排（约 45% / 55%），
  窄屏（≤768px）与全屏时仍为覆盖层；实测 1440px 视口：侧栏 261 + 对话 429 + 画布 750。
- 欢迎页新增 4 张快捷演示卡（3D 立方体 / 双摆物理 / Python 绘图 / 数理化公式画布），
  点击即把预设 prompt 写入草稿并直接发送，自动触发对应沙箱工具。
- 欢迎标题使用 Gemini 风格蓝紫红渐变文字；画布打开带滑入动画。

### 9.2 模型选择器与快捷芯片（2026-11-26）

- 设置弹窗保持原有的「通用设置 / 数据管理」两个分组（接口与模型设置本来就在数据管理里）。
- 右上角入口对齐 Gemini：**📂 打开文件 / 🎨 打开画布**（不再放与「设置」重复的模型选择器）。
  「打开文件」走原有附件上传流程加入当前草稿；「打开画布」有产物则重开最近产物，
  没有产物则打开空画布并提示。关闭画布后右下角仍有「重新打开画布」悬浮按钮。
- 输入框常驻 5 个建议芯片（3D / 双摆物理 / Python 绘图 / 公式画布 / 深度研究），
  点击**直接发送**预设 prompt（生成中则保留文本，不打断当前回复）。

### 9.3 画布注入 bug 修复（2026-11-26）

- 现象：画布控制台报 `Uncaught SyntaxError: Invalid or unexpected token`。
- 根因：`buildCanvasSrcDoc` 用 `String.replace(/<\/head>/, head)` 注入底座，而 head 里
  KaTeX 分隔符包含 `$'` / `$$`，被 `replace` 当作**替换模式**（`$'` = 匹配点之后的整段文档），
  导致 `<body>` 内容被插进 `<head>` 的 `onload` 属性 → iframe 内 JS 语法错误。
- 修复：改用函数替换 `replace(re, () => head)`；同时渲染时按原始 `code` 重新构建 srcdoc，
  历史会话里的旧坏文档打开画布即自动修复。
- 验证：旧会话产物重建后 srcdoc 13.7KB、`</head>` 在 `<body>` 前、控制台 0 报错。

### 9.4 画布关闭后重开 / 重新运行（2026-11-26）

- 关闭画布后：消息内沙箱卡片「打开画布」可重开；另新增右下角悬浮「🎨 重新打开画布」按钮
  （`lastArtifact` 记忆最近产物）。
- 「重新运行」语义：HTML 产物 = 重载 iframe（增量 `nonce`）；Python 产物 = 真正重新执行
  Pyodide（`rerunPythonSandbox`），并把 running/done/failed、stdout、图片写回消息里的 sandbox 块。
- 验证：Python 产物画布重跑后图片正常、状态 done；关闭→悬浮按钮→重开成功。

### 9.5 画布入口与“只说不画”兜底（2026-11-26）

- 系统提示强化：用户要求渲染/画布/Canvas/Python 演示时，**必须调用** `render_frontend_artifact`
  或 `python_sandbox`，禁止只用文字声称“已渲染”。
- 右上角「🎨 打开画布」在没有产物时打开**可编辑画布**：HTML/JS 与 Python 两种模式，
  内置示例（Canvas 粒子 + KaTeX/mhchem），点「运行」直接出结果；产物视图支持新建/刷新/下载/全屏。
- 兜底：回复文本声称已渲染但本轮没有 sandbox 块时，消息下方显示「未检测到画布产物」+「打开画布」按钮。
- 验证：用户原 prompt 现在会真正产出画布卡片并自动打开；空白画布运行生成 5.3KB srcdoc（含 katex/mhchem）。

### 9.6 工具工作流：强制 tool_choice + 一次重试（2026-11-26）

- 仅靠系统提示无法保证模型调用工具。OpenCode 循环新增工作流守卫：
  1. 从用户问题识别渲染意图（显式 `render_frontend_artifact`/`python_sandbox`，或“画布/Canvas/3D/动画/公式/页面/演示/绘图”等 + 动作动词）；
  2. 命中时首轮请求带 `tool_choice: {type:'tool', name:'render_frontend_artifact'|'python_sandbox'}` 强制调用；
  3. 若模型仍只返回文字（无 tool_use），自动追加一条“必须调用工具”的 user 提醒并重试一次；
  4. 工具成功调用后恢复自动选择，避免连续强制。
- 已验证：`用画布渲染一个红色方块…` → 画布卡片出现并自动打开（iframe 正常）；端到端 curl 确认 `/oc-api/messages` 支持 tool_choice。

### 9.7 集成 Fable 5 九步技能（2026-11-26）

- 来源：GitHub [THEBLUEGHOSTSSSS/Fable5-Thinking-Skill](https://github.com/THEBLUEGHOSTSSSS/Fable5-Thinking-Skill) 的 `SKILL.md`（九条刚性原则 + 九步闭环工作流）。
- 集成：`src/services/chat/skillFable5.ts` 保存技能文本，拼接到 `SYSTEM_PROMPT` **强制每轮生效**；
  同时映射本应用工具（render_frontend_artifact / python_sandbox / web_search / web_fetch / retrieve_info）。
- 与 9.6 的 tool_choice 强制配合：方法论约束 + 渲染类请求强制工具调用。
- 验证：拦截 `/oc-api/messages` 请求体，system 字段长度 1337，包含 “Fable 5”“九步闭环”“防虚假完成”。

### 9.8 布局与入口修正（2026-11-26）

- 思考/工具过程默认**折叠**（点击标题展开），不再默认铺开。
- 右上角「📂 打开文件」改为列出**当前对话生成的文件**（sandbox 画布产物），点击直接在画布打开；
  不再调起本地文件选择器。
- 移除重复的右下角「重新打开画布」悬浮按钮；关闭画布后用右上角「🎨 打开画布」重开（最近产物）。
- 欢迎页布局：问候与演示卡居中，输入框移到底部，不再占据页面中间。

### 9.9 入口位置与输入宽度（2026-11-26）

- 「📂 打开文件 / 🎨 打开画布」从右上角移到**输入框下方**（右对齐），顶部不再占用/挤压布局；
  欢迎页与会话页一致。
- 画布分屏比例 52% → **46%**，对话列与输入框更宽（1440px 下聊天 516px、输入 452px）。

### 9.10 响应式布局审计（2026-11-26）

- 历史产物不再自动弹出画布：仅对 **2 分钟内新生成**的 HTML 产物自动打开（`createdAt` 判断）。
- ≤1180px 时画布改为**全屏覆盖层**，不再按 46% 分屏把聊天列挤到 291px。
- tmux + headless Chrome 审计 1440 / 1024 / 390 宽度：无横向溢出；
  1440 分屏聊天 516px、输入 452px、画布 663px；1024 覆盖层画布 1025px。

### 9.11 会话删除确认就地弹出（2026-11-26）

- 背景：此前删除确认用的是通用居中 `Modal`，鼠标要从左侧会话项移到屏幕中央，操作距离大。
- 改为 `SessionDeleteConfirm`：锚定在会话项正下方（右侧/上方空间不足时自动翻转），
  外部点击或 Esc 取消，删除逻辑不变。
- 实测：会话项 `(12,160,236,40)`，确认浮层 `(12,206,280,142)`，紧贴会话项下方。

### 9.12 工具轮次耗尽导致“只有思考没输出”修复（2026-11-26）

- 现象：python_sandbox 类请求连续多轮工具调用时，回复区只有思考/工具步骤，没有最终文字。
- 根因：OpenCode 循环上限为 3 轮，达到上限时在执行完工具后**直接结束**，没有给模型“总结成文字”的机会
  （工具结果本身正常，图片/卡片能看到）。不是工具接线问题，是流程轮次预算问题。
- 修复：工具轮次上限 3 → 6；并新增**总结轮**（`round === MAX_TOOL_ROUNDS`）：
  不发送工具、不强制 tool_choice，追加一条“请基于工具结果给出最终回答”的 user 提醒，保证有正文输出。
- UI 兜底：若回复有 sandbox 块但确实没有文字总结，显示“工具已执行完成，结果见沙箱卡片”提示。
- 验证：同一 prompt 现在 4 张图 + 完整文字结论；请求日志可见多轮 tool_use/tool_result 后正常收尾。

### 9.13 轮次/时长上限与分步回答（2026-11-26）

- 工具轮次上限 6 → **100 轮**（仅上限，不要求跑满）。
- 单次回复总时长上限 **30 分钟**；到点或轮次用尽进入总结轮，不提供工具，强制输出分步答案。
- 总结轮提示与系统提示都要求分步回答：`1. 2. 3. …`，每步给结论与依据；检索类问题优先
  `web_search/web_fetch` 快速检索并直接回答。
- 验证：matplotlib prompt 仍输出 4 张图 + 分步正文，请求日志多轮工具调用正常收尾。

### 9.14 HTML 误入 Python 沙箱的自动纠错（2026-11-26）

- 现象：模型偶发把 HTML/CSS 传给 `python_sandbox`，Pyodide 编译 CSS 报
  `SyntaxError: invalid decimal literal`，画布出现 Python traceback。
- 修复：`executeToolCall` 增加交叉路由：
  - `python_sandbox` 收到 HTML 标签 / CSS 片段 → 自动改走 `render_frontend_artifact`；
  - `render_frontend_artifact` 收到 Python 代码 → 自动改走 `python_sandbox`。
- 工具描述同时加固：Python 工具禁止传 HTML/CSS/JS，画布工具禁止传 Python。
- 验证：render 3D 立方体 prompt 正常产出前端沙箱卡片 + iframe，无 Python 卡片/语法错误。

### 9.15 深度研究对齐 Google Deep Research（2026-12-08）

按 Google Deep Research 五阶段改造 `retrieve_info`（本地/OpenCode 路径）：

1. **规划**：先让模型生成研究计划（3-6 个子问题 + 2-5 个首轮查询），并把它注入综合提示。
2. **迭代检索（BFS + DFS）**：首轮多查询并行检索 + 并行抓取正文；读完后让模型基于缺口/矛盾派生 1-4 个追问查询，再补一轮检索与阅读。
3. **工具/推理平衡**：所有结论必须基于已抓取来源；综合输出结构化 JSON（answer/facts/sources）。
4. **上下文与统计**：把来源/网页正文全部喂给综合模型；结果按 query 缓存 24h；块上记录
   `plan / rounds / stats`，前端显示「计划 N 步 · M 轮检索 · 阅读 K 页」。
5. **报告合成**：answer 要求 Markdown 分节（结论/论证/冲突与不确定/局限）、行内 `[n]` 引用、
   权威信源优先、显式列出冲突；综合失败时用已读网页摘录做确定性兜底报告。

性能与上限：单轮 ≤12 来源、默认 ≤6 页/轮、单页 3000 字符、抓取并发 6；规划/追问输出上限
1200 tokens，综合 12000 tokens。

验证：`retrieve_info` 研究诺贝尔奖 prompt → UI 显示「计划 5 步 · 2 轮检索 · 阅读 8 页」、
「深度研究：12 个来源」，正文含分步结论。

尚未对齐：可编辑计划（Human-in-the-Loop）、异步断点续跑/跨端通知、原生图表与音频、MCP 私有数据源。

### 9.16 可编辑研究计划 + 计划持久化（2026-12-09）

- 深度研究步骤完成后显示「研究计划」按钮：可编辑子问题（每行一个）与检索词（每行一个），
  点「按此计划重新研究」会把 plan/queries 原样发给模型，`retrieve_info` 支持直接传入
  `plan`/`queries` 并跳过自动规划。
- 计划元数据（plan / researchQueries / rounds / stats）随搜索片段写入历史归档，刷新后仍可编辑。
- 流式回复期间新增**节流落盘**（约 1.5s/次），深度研究这类长回复中途刷新不会丢掉已完成的工具块。
- 当前回复未结束时点击重跑：计划写入输入框并提示「稍后可再次发送」，不会打断当前回复。
- 验证：计划编辑器可打开并回填 5 步计划与检索词；刷新后 IndexedDB 中 `hasPlan: true`。

### 9.17 两阶段深度研究（执行前确认，2026-12-09）

- `retrieve_info` 改为两阶段：
  1. 无有效确认令牌时只生成研究计划，返回 `planOnly` 块并结束本轮（不检索）；
  2. 用户点「开始研究」后前端签发**计划确认令牌**（localStorage，TTL 60min、最多 30 条），
     并把 plan/queries 发给模型；工具校验令牌通过后才真正执行迭代检索与综合。
- 模型自行填写 plan 无法绕过：令牌不匹配就再次返回计划确认卡片。
- UI：计划卡片展示子问题与检索词，可「编辑计划」或「开始研究」；计划/令牌随历史归档持久化。
- 验证：深度研究 prompt 首轮只出计划卡（5 个子问题、5 个检索词）；点击开始研究后才进入检索轮次。

关于数据库：两阶段确认不需要新增服务端数据库；计划、令牌与结果都在浏览器本地持久化。
若未来要做跨设备/异步长任务，可再加 SQLite 服务（建议：WAL、TTL 7 天、DB ≤500MB、
日志 logrotate ≤100MB、仅监听 127.0.0.1 由 nginx 鉴权转发）。

- 计划确认卡片移到**折叠区外**（消息正文），默认折叠思考过程时也能直接看到「编辑计划 / 开始研究」。

- 计划确认卡改到 `AssistantMessage` 正文层渲染（不再位于 `ReplyArea` 思考/工具容器内），
  折叠思考时也直接可见。
- 研究意图轮次只向模型暴露 `retrieve_info` 工具（避免模型忽略 tool_choice 去用 web_search 跳过计划）。
- 计划步骤不再进入思考时间线；过滤后若没有可见步骤，`ReplyArea` 直接不渲染，展开思考时仍能看到真实思考内容。

### 9.18 正文列宽随侧栏自适应（2026-12-09）

- 之前 `--message-list-max-width` 固定 840px（居中），侧栏收起只增加两侧留白，正文行宽不变。
- 现在由 App 根据侧栏状态设置列宽变量：
  - 侧栏展开：`clamp(640px, calc(100vw - 380px), 840px)`
  - 侧栏收起：`clamp(640px, calc(100vw - 200px), 980px)`
- 实测 1440px 视口：侧栏展开正文 752px，收起后 892px，自动重排；仍保留上限保证可读性。
