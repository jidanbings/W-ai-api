# W-ai-api

> Cloudflare Workers AI API 网关 — 将 Cloudflare Workers AI 转换为 OpenAI / Anthropic 兼容的 API 接口

[![Deploy to Cloudflare](https://img.shields.io/badge/Deploy-Cloudflare-F38020?logo=cloudflare)](https://dash.cloudflare.com)
[![Live Demo](https://img.shields.io/badge/%F0%9F%9A%80%20%E4%BD%93%E9%AA%8C%E7%AB%99%E7%82%B9-api.markbl.de5.net-2ea44f)](https://api.markbl.de5.net)

## 简介

**W-ai-api** 是一个基于 **Cloudflare Workers + Pages** 的 AI API 代理网关。它把 Cloudflare Workers AI 托管的开源模型（`@cf/*`）封装成标准的 **OpenAI 兼容** 和 **Anthropic Messages 兼容** 的 REST API，让任何兼容 OpenAI SDK 的客户端都能直接使用。

无需自建服务器，零成本部署，自动全球加速。

### 在线体验

项目已部署在 Cloudflare Pages 上，可通过以下地址直接体验：

> **https://api.markbl.de5.net**

你也可以部署自己的实例，Cloudflare Pages 会免费提供一个 `你的项目名.pages.dev` 域名，**无需自行购买域名**。

<p align="center">
  <img src="pictures/1.png" alt="首页" width="700" />
  <br/>
  <em>首页 / 登录页</em>
</p>

## 功能特性

### 核心亮点：三端聚合 + 智能负载均衡

**W-ai-api** 最核心的能力是聚合多种 AI 后端，实现统一的 API 出口：

| 后端类型 | 说明 | 适用场景 |
|----------|------|----------|
| **AI Binding** 🎯 | Cloudflare Workers 内建 AI 绑定（`env.AI`） | 零额外延迟，作为兜底或主力后端 |
| **多个 Cloudflare 账号** 🔁 | 通过 REST API 调用多个 CF 账号的 Workers AI | 突破单账号配额限制，扩容神经元用量 |
| **外部 OpenAI 兼容服务商** 🔗 | 任意 OpenAI 兼容 API 端点（自定义 Base URL） | 混合使用多家 AI 服务商 |

三种后端按 **优先级（priority）** 分组，同优先级随机打乱，智能故障切换 —— 一个后端失败自动切换到下一个，最大化可用性。

### 其他功能

- **OpenAI 兼容** — `/v1/chat/completions`、`/v1/completions`、`/v1/embeddings`、`/v1/models`
- **Anthropic 兼容** — `/v1/messages` 完整支持，含格式自动转换和 SSE 流式转换
- **API Key 鉴权** — 支持模型白名单、每日神经元限额、服务商过滤
- **管理后台** — Web 界面管理账号、密钥、用量统计、模型映射
- **2FA 双因素认证** — 基于 TOTP 的管理员登录保护
- **用量追踪** — 密钥级、账号级、模型级每日用量统计
- **WebSocket 流式对话** — 实时 SSE 推送
- **神经元估算** — 精准估算每次调用的消耗

### 管理后台预览

<p align="center">
  <img src="pictures/2.png" alt="管理后台 - 数据看板" width="700" />
  <br/>
  <em>管理后台 - 数据看板</em>
</p>

<p align="center">
  <img src="pictures/3.png" alt="管理后台 - 管理功能" width="700" />
  <br/>
  <em>管理后台 - 账号 / 密钥 / 用量管理</em>
</p>

## 快速开始

本项目**只支持通过连接 GitHub 仓库部署**。这种方式下版本可追溯、更新可回滚，推送后自动重新部署，无需任何手动操作。

> 仓库结构：Cloudflare 站点项目全部位于 `pages/` 子目录，根目录只放 README、文档等仓库说明内容。Cloudflare 部署时指向 `pages`。

### 第 1 步：Fork 仓库

1. 打开 [jidanbings/W-ai-api](https://github.com/jidanbings/W-ai-api)
2. 点击右上角 **Fork**，创建到你自己的账号下

### 第 2 步：连接 Cloudflare Pages

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com)
2. 进入 **Workers & Pages** → **Create** → **Pages** → **Connect to Git**
3. 授权 GitHub 并选择你 Fork 的 `W-ai-api` 仓库
4. 分支选 `main`

### 第 3 步：构建设置（关键）

| 配置项 | 填写 |
|--------|------|
| 框架预设 | **None** |
| 构建命令 | **留空** |
| 构建输出目录 | **`pages`** |

> ⚠️ **构建输出目录必须填 `pages`**。站点文件都在这个子目录里，留空会导致部署后 404。

本项目是纯静态文件 + Pages Functions（`_worker.js`），**不需要任何构建步骤**。填了构建命令反而会失败。

点击 **Save and Deploy**，Cloudflare 会自动完成首次部署，并分配一个 `你的项目名.pages.dev` 域名。

### 第 4 步：后续更新

```bash
# 从上游同步最新代码
git remote add upstream https://github.com/jidanbings/W-ai-api.git
git fetch upstream
git merge upstream/main
git push origin main
```

推送到你 Fork 的 `main` 分支后，Cloudflare 会自动重新部署，无需任何手动操作。

> **无需自行购买域名**，Cloudflare 提供的 `.pages.dev` 域名即可使用。也支持在 Pages 项目的 **Custom domains** 里绑定自定义域名。

### 配置环境变量和绑定

> **💡 不熟悉 Cloudflare 的用户请看这里：**
> 以下步骤教你如何创建 KV 和 D1 并绑定到 Pages 项目。

#### 第 1 步：创建 KV 命名空间

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com)
2. 进入 **Workers & Pages** → **KV**
3. 点击 **Create a namespace**（创建命名空间）
4. **命名空间名称随便取**，例如 `apikv`
5. 点击 **Create** 完成创建

#### 第 2 步：创建 D1 数据库

1. 进入 **Workers & Pages** → **D1**
2. 点击 **Create database**（创建数据库）
3. **数据库名称随便取**，例如 `apid1`
4. 点击 **Create** 完成创建

#### 第 3 步：绑定到 Pages 项目

1. 进入 **Workers & Pages** → **Pages**，点击你部署的项目
2. 进入项目 **Settings**（设置）→ **Functions**
3. 在 **KV namespace bindings**（KV 命名空间绑定）区域：
   - 点击 **Add binding**
   - **Variable name** 输入 `KV`（**必须是大写**）
   - **KV namespace** 选择刚才创建的命名空间（例如 `apikv`）
   - 点击 **Save**
4. 在 **D1 database bindings**（D1 数据库绑定）区域：
   - 点击 **Add binding**
   - **Variable name** 输入 `DB`（**必须是大写**）
   - **D1 database** 选择刚才创建的数据库（例如 `apid1`）
   - 点击 **Save**
5. 在 **Environment variables**（环境变量）区域：
   - 点击 **Add variable**
   - **Variable name** 输入 `ADMIN_PASSWORD`
   - **Value** 输入你设置的管理员密码
   - 点击 **Save**

<p align="center">
  <img src="pictures/4.png" alt="Cloudflare Pages 设置页面" width="700" />
  <br/>
  <em>Cloudflare Pages 设置页面 — 在这里配置环境变量和绑定 KV / D1</em>
</p>

配置完成后，页面显示如下：

| 绑定类型 | 变量名 | 必填 | 说明 |
|----------|--------|------|------|
| 环境变量 | `ADMIN_PASSWORD` | **是** | 管理员登录密码，未配置时所有请求被拦截 |
| 环境变量 | `CF_API_TOKEN` | 否 | 覆盖用的目录 API 令牌（需 **Workers AI Read** 权限）。**默认不需要配置**——直接复用「账号管理」中已存账号的 `apiToken` 拉取模型目录 |
| 环境变量 | `CF_ACCOUNT_ID` | 否 | 仅当配置了 `CF_API_TOKEN` 时用于指定其账号 ID |
| KV 命名空间 | `KV` | **是** | Session 和 2FA 临时数据（需 TTL 自动过期） |
| D1 数据库 | `DB` | **是** | 配置、密钥用量、限流、模型目录缓存等持久化数据 |
| AI Binding | `AI` | 否 | 内建推理后端（可选，作为负载均衡兜底） |

> ⚠️ **重要提醒**：KV 和 D1 的命名空间名称可以随意取（如 `apikv`、`apid1`），但**绑定的变量名必须是 `KV` 和 `DB`（全大写）**，否则项目无法正常工作。
>
> 📌 **模型列表为动态获取**：项目不内置任何模型清单或别名表，模型全部来自 CF 官方目录 API（`GET /accounts/{id}/ai/models/search`），上下文窗口、定价、任务类型等元数据一并推导。
> **不再自动拉取，也不做任何缓存**：只有你在管理后台「模型映射」页点击「**同步 CF 目录**」时才会回源 CF 并把快照写入 D1；日常请求直接读这份快照，零额外上游往返。
> 首次部署后请先点一次「同步 CF 目录」，否则 `/v1/models` 会返回 503 并提示同步。
> **凭证来源：直接复用「账号管理」中已添加的 Cloudflare 账号**（按 `active` 优先依次尝试，任一成功即用）——账号测试功能本身就用同一个端点校验权限，因此能通过账号测试的账号即可用于同步，**无需额外配置任何环境变量**。
>
> 🏷️ **模型 ID 自动推导**：`@cf/meta/llama-3.1-8b-instruct` → `llama-3.1-8b-instruct`；同名冲突时自动改用 `作者/模型名`（如 `meta/llama-3.1-8b-instruct`）。完整 `@cf/...` 路径同样可直接调用，两种写法等价。
>
> 🔓 **免费模型默认全部启用**：同步后目录内的**免费模型**默认可用。若想下线某个模型，在「模型映射」页把「禁用」即可，`/v1/models` 会立即不再列出，调用返回 403 `model_disabled`。
>
> 💰 **付费专属模型自动过滤**：Cloudflare 标记 `require_workers_paid` 的模型（如 `kimi-k2.6`、`glm-5.2`、`glm-5.3`、`deepseek-v4-pro-0813` 等）需要 Workers Paid 计划，免费账号调用必然 403。这类模型会**自动从 `/v1/models` 中排除，且无法通过任何方式调用**（即使后台显式启用也不行），避免踩空。后台「模型映射」页会把它们标记为「需付费」。

### 初始化 D1 数据库表

> ⚠️ **必须手动建表**：`_worker.js` 不包含自动建表逻辑，部署后请先执行建表 SQL，否则项目无法正常登录和使用。完整建表 SQL（含全部索引）如下，可整体复制到 D1 控制台或通过 `wrangler d1 execute` 执行：

```sql
-- ===== W-ai-api D1 建表 SQL（幂等，可重复执行）=====
CREATE TABLE IF NOT EXISTS config_store (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
    scope TEXT NOT NULL DEFAULT 'login',
    ip TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    window_start INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, ip)
);

-- 用量事件表：每条 API 请求 = 一行（永久保留），密钥/账号/模型统计及最近日志均由该表 GROUP BY 实时聚合。
CREATE TABLE IF NOT EXISTS usage_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    log_date TEXT NOT NULL,           -- 日期 YYYY-MM-DD（按 UTC）
    key_id TEXT NOT NULL DEFAULT '',
    account_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    success INTEGER NOT NULL DEFAULT 0,
    neurons REAL NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    meta TEXT NOT NULL DEFAULT '{}',  -- JSON：{"endpoint":"", "error_type":""}
    created_at INTEGER NOT NULL       -- 毫秒时间戳，用于最近日志排序
);
CREATE INDEX IF NOT EXISTS idx_usage_logs_date_key ON usage_logs(log_date, key_id, neurons, prompt_tokens, completion_tokens);
CREATE INDEX IF NOT EXISTS idx_usage_logs_date_account ON usage_logs(log_date, account_id);
CREATE INDEX IF NOT EXISTS idx_usage_logs_created_at ON usage_logs(created_at);

CREATE TABLE IF NOT EXISTS usage_cache (
    cache_key TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS login_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    status TEXT NOT NULL,
    user_agent TEXT DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_audit_logs_created_at ON login_audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_login_audit_logs_ip ON login_audit_logs(ip);
```

> 📌 **用量存储为单一事件表 `usage_logs`**：每次 API 请求写入一行，密钥/账号/模型统计与最近请求日志全部在读取时通过 `GROUP BY` 实时聚合，不再预聚合成多张日汇总表。
>
> 若数据库中存在早期版本的旧表（`key_usage_logs` / `request_logs` / `account_usage` / `model_stats` / `usage_stats` / `feedback`），确认 `usage_logs` 正常写入后可执行下方 SQL 清理（旧表数据不迁移）：
>
> ```sql
> DROP TABLE IF EXISTS feedback;
> DROP TABLE IF EXISTS usage_stats;
> DROP TABLE IF EXISTS request_logs;
> DROP TABLE IF EXISTS key_usage_logs;
> DROP TABLE IF EXISTS account_usage;
> DROP TABLE IF EXISTS model_stats;
> ```

## API 使用

### 聊天补全 (OpenAI 格式)

```bash
curl https://api.markbl.de5.net/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-api-key: sk-wa-xxxx" \
  -d '{
    "model": "gpt-oss-120b",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": true
  }'
```

### Anthropic Messages 格式

```bash
curl https://api.markbl.de5.net/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: sk-wa-xxxx" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "gpt-oss-120b",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Hello!"}]
  }'
```

### 向量嵌入

```bash
curl https://api.markbl.de5.net/v1/embeddings \
  -H "Content-Type: application/json" \
  -H "x-api-key: sk-wa-xxxx" \
  -d '{
    "model": "bge-m3",
    "input": "要生成向量的文本"
  }'
```

更多 API 细节见 [API 使用指南](https://api.markbl.de5.net/docs/api-guide.html)。

## 模型

本项目**不内置任何模型清单**。可用模型完全取决于你的 Cloudflare 账号实际开通了哪些，由目录 API 实时同步得到。

### 查看可用模型

```bash
curl https://你的域名/v1/models \
  -H "x-api-key: sk-wa-xxxx"
```

返回标准 OpenAI `list` 结构：

```json
{
  "object": "list",
  "data": [
    {
      "id": "llama-3.1-8b-instruct",
      "object": "model",
      "created": 1735600000,
      "owned_by": "meta",
      "context_window": 32768,
      "task": "Text Generation",
      "pricing": { "in": 0.011, "out": 0.033 },
      "supports_chat": true
    }
  ]
}
```

> `id` / `object` / `created` / `owned_by` 为 OpenAI 标准字段；`context_window`、`task`、`pricing`、`supports_chat` 是附加信息，标准客户端会自动忽略。

### 模型 ID 规则

| Cloudflare 路径 | 对外 ID |
|-----------------|---------|
| `@cf/meta/llama-3.1-8b-instruct` | `llama-3.1-8b-instruct` |
| `@cf/openai/gpt-oss-120b` | `gpt-oss-120b` |
| 同名冲突时 | `meta/llama-3.1-8b-instruct`（作者前缀限定） |

完整 `@cf/...` 路径也能直接用作 `model`，与短名完全等价：

```bash
curl https://你的域名/v1/chat/completions \
  -H "x-api-key: sk-wa-xxxx" \
  -d '{"model":"@cf/meta/llama-3.1-8b-instruct","messages":[{"role":"user","content":"Hi"}]}'
```

### 自定义名称

想给某个模型起更好记的名字（或映射到外部服务商的模型），在管理后台「模型映射」页添加自定义映射即可，优先级高于自动 ID。

## 项目结构

```
├── pages/                   # ★ Cloudflare Pages 项目（构建输出目录填这个）
│   ├── _worker.js           # 主线 Worker（所有后端逻辑）
│   ├── _routes.json         # Pages 路由规则
│   ├── index.html           # 首页/登录页
│   ├── admin.html           # 管理后台单页应用（含 SRI 安全属性）
│   └── docs/                # 站点文档页面
├── README.md                # 仓库说明（不参与部署）
├── CHANGELOG.md             # 更新日志（不参与部署）
├── LICENSE                  # 许可证（不参与部署）
├── pictures/                # README 截图（不参与部署）
├── .gitignore
└── .gitattributes
```

## 技术栈

- **运行时**: Cloudflare Workers (JavaScript ES Module)
- **静态托管**: Cloudflare Pages (ASSETS)
- **存储**: Cloudflare KV (Session/2FA) + D1 (配置/用量/日志)
- **前端**: 纯 Vanilla JS + Chart.js (CDN)
- **2FA**: TOTP (HMAC-SHA1), QRCode.js (CDN)

## 架构概览

```
客户端 (OpenAI SDK / Anthropic SDK)
  │
  ▼
/v1/chat/completions 或 /v1/messages
  │
  ├─ 鉴权 → 模型解析 → 限额检查 → 请求频率限制
  │
  ├─ 格式转换 (Anthropic ↔ OpenAI，仅 /v1/messages)
  │
  └─ 三端聚合负载均衡
       ├─ 🎯 AI Binding (env.AI)           ← 零延迟内建推理
       ├─ 🔁 多个 Cloudflare 账号 (REST)    ← 突破配额限制
       └─ 🔗 外部 OpenAI 兼容服务商         ← 混合多家 AI 服务
            │
            └─ 按优先级 → 随机打乱 → 故障切换
```

三种后端类型均支持配置独立 **优先级（priority）**，数字越小越优先。同一优先级内随机打乱实现负载均衡，请求失败自动切换到下一可用后端，最大化整体可用性。

## 安全

- 管理员密码通过 `ADMIN_PASSWORD` 环境变量配置
- Session 基于 HttpOnly/Secure/SameSite=Strict Cookie
- 支持 TOTP 双因素认证 (2FA)
- 同一 IP 5 分钟内最多 5 次登录尝试（原子化操作，避免竞态条件）
- CSRF 防护：登录接口验证 Origin/Referer 请求头
- 登录审计日志：所有登录尝试记录到 D1 数据库
- API Key 支持模型白名单和每日限额
- API Key 格式校验：必须以 `sk-wa-` 开头且长度至少 20 字符
- 代理接口请求频率限制：每分钟最多 60 次请求
- 响应安全头：CSP、X-Content-Type-Options、X-Frame-Options、Referrer-Policy
- CDN 脚本子资源完整性 (SRI)：Chart.js 和 QRCode.js 均配置 integrity 哈希
- CF Token 在管理后台遮盖显示，仅存于内存变量

---

## 更新日志

详细的版本更新记录见 [CHANGELOG.md](CHANGELOG.md)。

---

> 如果你觉得这个项目有帮助，欢迎 Star ⭐
>
> 感谢 Cloudflare 提供的 AI 推理能力和 Pages 部署服务 🙌
