# 更新日志

## [2.0.0] - 2026-12-04

### 重构：彻底移除内置模型清单，模型 ID 全自动推导

- **删除 `ALIAS_MAP`**：不再内置任何模型别名表，避免清单与 CF 实际目录脱节
- **模型 ID 自动推导**：`@cf/meta/llama-3.1-8b-instruct` → `llama-3.1-8b-instruct`；短名冲突时自动退化为 `作者/模型名`（如 `meta/llama-3.1-8b-instruct`）
- **`@cf/...` 完整路径可直接调用**，与短名完全等价
- **默认全部启用**：同步目录后所有模型立即可用，不再需要逐个启用；需要下线时显式禁用即可

### 重构：模型目录改为手动同步，且不做任何缓存

- **不再自动回源 CF，也不再缓存**（原为内存 + D1 双层、6 小时 TTL）
- 只有后台点击「同步 CF 目录」时才真实回源并写入 D1 快照；日常请求直接读快照，零额外上游往返
- 未同步时 `/v1/models` 返回 503 并明确提示先同步；`@cf/...` 直连不受影响
- 同步接口不再返回 `brokenAliases`（别名机制已移除）

### 优化：移除多余缓存，数据始终实时

| 缓存 | 处理 |
|------|------|
| 模型目录（内存 + D1，6 小时） | **移除**，改为手动同步快照 |
| 配置项 `config_store`（30 秒） | **移除**，后台改动立即生效 |
| 用量统计 `/api/usage/overview`（5 分钟） | **移除**，每次直查 D1 |
| 前端 `_apiCache`（60~300 秒） | **移除** |
| 前端 `fetchWithCache`（120 秒） | **移除** |
| 首页 `/api/usage/summary`（30 分钟） | 保留 |
| 账号用量快照 `cache_usage_details` | 保留 |

### 修复：严格对齐 OpenAI / Anthropic 官方规范

- **OpenAI 流式响应急修复**：上游缺 `finish_reason` 或缺 `[DONE]` 时自动补发标准收尾 chunk，修复 OpenAI SDK `.complete()` 抛 `Stream ended without finish_reason`
- **`/v1/embeddings` 改用官方 `ai/v1/embeddings`** 兼容端点（原为 `/ai/run` 手工拼装）
- **Anthropic `stop_reason` 严格枚举**：非法值不再透传，统一映射为 `end_turn` / `max_tokens` / `stop_sequence` / `tool_use`
- **Anthropic 命中 `stop_sequences` 时**返回 `stop_sequence` 而非 `end_turn`
- **Anthropic 错误类型按状态码映射**：`400→invalid_request_error`、`401→authentication_error`、`403→permission_error`、`404→not_found_error`、`413→request_too_large`、`429→rate_limit_error`、`529→overloaded_error`（原为一律 `api_error`）
- **补齐 Anthropic 标准参数转换**：`top_k` 透传、`metadata.user_id` → OpenAI `user`
- **`stream` 显式归一化**：Anthropic 未传时强制 `false`，避免上游按默认值返回 SSE

### 变更：`/v1/models` 返回更完整的标准结构

- 标准字段：`id` / `object` / `created` / `owned_by`（`owned_by` 取模型作者，不再硬编码 `meta`）
- 附加字段：`context_window` / `task` / `pricing` / `supports_chat`（标准客户端自动忽略）
- 结果按 `id` 稳定排序，便于客户端 diff

## [1.2.0] - 2026-09-15

### 文档：新增 4 个免费模型（共 27 个）

枚举 Cloudflare 官方模型目录全部 86 个条目（剔除已弃用 7 个付费专属），新增 4 个 Free 计划可用的新模型：

- `llama-3.2-11b-vision`（Meta 11B 原生视觉，$0.049/$0.676，约 66 神经元/次，视觉多模态最便宜）
- `deepseek-r1-distill-qwen-32b`（DeepSeek R1 蒸馏推理，80K 上下文，约 489 神经元/次，最高档但推理强）
- `whisper-large-v3-turbo`（OpenAI Whisper 增强版，$0.0005/音频分钟）
- `flux-2-klein-9b`（Black Forest Labs FLUX.2 蒸馏文生图，2026 新增）

已同步更新 `docs/models-reference.md` 定价速查表、分层章节、场景建议与页脚统计。

## [1.1.0] - 2026-09-15

### 文档：更新 Workers AI 模型参考手册（仅保留免费模型）

同步 Cloudflare 官方模型目录与定价页（2026-08-28 更新，共 86 个模型），更新 `docs/models-reference.md`：

- **仅保留 Free 计划可用模型**：移除全部付费专属模型（Paid 专属名单：kimi-k2.6 / kimi-k2.7-code / glm-5.2 / glm-5.3 / glm-5.3-flash / deepseek-v4-flash-0731 / deepseek-v4-pro-0813 均不收录）
- **新增推荐模型**：`granite-4.0-h-micro`（IBM，$0.017/$0.11，全场最低价，约 12 神经元/次，支持函数调用）、`qwen3.8-27b`（27B，262K 上下文，FC/Reasoning/Vision，Free 计划可用）
- **恢复模型**：`llama-3.1-8b-fp8-fast`（官方定价页 2026-08-28 仍收录且为 Free 计划可用）
- **移除模型**：`phi-3-mini`（官方目录与定价页均已移除）
- **修正数据**：`llama-4-scout` 上下文由 10M 修正为 131K（官方当前值）；`glm-4.7-flash` 上下文由 200K 修正为 131K
- 清理过期的「本次新增推荐」标记，刷新场景选择建议与价格日期，预设模型共 23 个（全部 Free 计划可用）

> 说明：`ai-project/_worker.js` 与 `admin.html` 的预设模型本身不含付费专属模型，无需改动；站点文档 `ai-project/docs/pricing.html`、`free-plan.html` 中 `llama-4-scout` 仍标注 10M 上下文（已修正为 131K），如需同步请另行处理。

## [1.0.0] - 2026-07-27

### 技术优化：内联错误页面代码瘦身

三个错误处理函数（KV 未绑定、D1 未绑定、密码未配置）中嵌入的完整 HTML 页面被提取为共享 `renderErrorPage` 渲染器，消除三份重复的 CSS 模板和 HTML 结构。

- 代码行数：从 ~680 行降至 ~48 行，减少约 93%
- 移除 Google Fonts 外部 CDN 请求（3 次），改用系统字体栈
- CSS 压缩为单行，功能完全保留

### 安全修复：添加响应安全头和 CSP 策略

所有响应（包括错误页面）统一添加安全响应头，防止常见 Web 攻击。

- `X-Content-Type-Options: nosniff` — 防止 MIME 类型嗅探
- `X-Frame-Options: DENY` — 禁止页面被嵌入 iframe，防止点击劫持
- `Referrer-Policy: no-referrer` — 禁止在请求头中发送 Referer 信息
- `Content-Security-Policy` — 限制资源加载来源，仅允许同源和可信 CDN（cdnjs.cloudflare.com）

### 安全修复：CDN 脚本添加子资源完整性 (SRI)

管理后台 `admin.html` 中引用的 Chart.js 和 QRCode.js 添加 `integrity` 和 `crossorigin="anonymous"` 属性，防止 CDN 被篡改后执行恶意代码。

- `Chart.js 4.4.1` — `sha384-bs/nf9FbdNouRbMiFcrcZfLXYPKiPaGVGplVbv7dLGECccEXDW+S3zjqSKR5ZEaD`
- `QRCode.js 1.0.0` — `sha384-3zSEDfvllQohrq0PHL1fOXJuC/jSOO34H46t6UQfobFOmxE5BpjjaIJY5F2/bMnU`

### 安全修复：WebSocket 认证加固

`handleWebSocketRequest` 中 API Key 仅从 `x-api-key` 请求头获取，不再支持 URL 参数传递，避免 API Key 出现在服务器日志、浏览器历史记录和 Referer 头中。

### 安全修复：管理后台 CF Token 保护

CF Token 不再嵌入 HTML `onclick` 属性，仅存于 JS 内存变量 `window.__accounts`，防止通过查看页面源码泄露 Token。

### 安全修复：API Key 格式校验

`checkProxyAuth` 中新增 `isValidApiKeyFormat` 校验，密钥必须以 `sk-wa-` 开头且长度至少 20 字符，格式不合法直接拒绝，减少无效认证请求开销。

### 功能修复：登录限流原子化

`recordFailedAttempt` 使用 `INSERT ... ON CONFLICT` 原子操作替代先查后改，避免并发登录请求绕过限流检查。

### 功能修复：GraphQL 超时控制

Cloudflare 账号用量查询（GraphQL API）添加 `AbortController` 30 秒超时，避免某个账号响应慢导致整个请求卡死。

### 功能修复：代理接口请求频率限制

`handleV1Proxy` 中新增基于 IP 的请求频率限制，每分钟最多 60 次请求，超限返回 HTTP 429 `rate_limit_exceeded`，防止滥用。

### 功能修复：CSRF 防护

`/api/auth/login` 登录接口验证 `Origin` 或 `Referer` 是否与请求自身的 `Host` 头匹配（同源校验），而非硬编码域名白名单，确保自定义域名也能正常使用。无 Origin/Referer 时放行（兼容 curl 等非浏览器客户端）。

### 功能修复：登录审计日志

新增 `login_audit_logs` 数据库表和 `logLoginAudit` 函数，每次登录尝试（成功/失败）均记录 IP、状态、User-Agent 和时间戳，便于安全审计。

> **部署注意**：需要在 D1 数据库中执行以下 SQL 创建新表：
> ```sql
> CREATE TABLE IF NOT EXISTS login_audit_logs (
>     id INTEGER PRIMARY KEY AUTOINCREMENT,
>     ip TEXT NOT NULL,
>     status TEXT NOT NULL,
>     user_agent TEXT DEFAULT '',
>     created_at INTEGER NOT NULL
> );
> CREATE INDEX IF NOT EXISTS idx_login_audit_logs_created_at ON login_audit_logs(created_at);
> CREATE INDEX IF NOT EXISTS idx_login_audit_logs_ip ON login_audit_logs(ip);
> ```

### 技术优化：流式响应 CPU 优化

`wrapStreamWithUsageTracking` 中仅解析包含 `usage` 字段的 SSE 数据块，对 ~99% 的文本 delta 块直接透传（跳过 JSON.parse/stringify），1000 块响应从 ~25ms 降至 ~1.5ms。

### 技术优化：配置缓存 TTL 调整

`CONFIG_CACHE_TTL` 从 60 秒降至 30 秒，配置变更后更快生效，减少管理后台操作后的等待时间。

### 技术优化：Fetch 超时

`callOpenAICompatibleAPI` 中后端请求统一设置 `FETCH_TIMEOUT_MS = 60000` 超时，避免某个后端卡死导致整个请求失败。

### 文档：更新架构文档

`docs/architecture.md` 全面更新安全机制章节，新增安全头、SRI、CSRF 防护、登录审计日志、代理接口限流等说明，以及 `login_audit_logs` 表结构定义。

### 文档：更新 README

README.md 更新安全章节、项目结构、初始化 SQL 表定义（新增 `login_audit_logs` 表），架构概览图补充请求频率限制步骤。

### 文档：清理演示域名和 API Key

移除所有演示域名引用，替换为 `你的项目名.pages.dev` 通用占位符。