// 模型 ID 完全由 Cloudflare 官方目录（GET /accounts/{id}/ai/models/search）动态推导，
// 本文件不再内置任何别名表 / 模型清单。
//
// ID 推导规则（见 slugFromPath / buildModelIndex）：
//   @cf/meta/llama-3.1-8b-instruct   → llama-3.1-8b-instruct
//   @cf/openai/gpt-oss-120b          → gpt-oss-120b
// 若短名在目录内冲突，则自动退化为「作者/模型名」限定形式：
//   @cf/meta/llama-3.1-8b-instruct   → meta/llama-3.1-8b-instruct
// 客户端既可用推导出的 ID，也可直接用完整 @cf/... 路径（二者等价）。
// 上下文窗口、定价、任务类型、是否 Paid 专属等元数据同样来自目录，不做硬编码。

// 未知模型的保守上下文窗口，仅用于兜底钳制 max_tokens
// （真实窗口优先取自 CF 目录 API 的 context_window 属性）
const DEFAULT_CONTEXT_WINDOW = 32768;
// 客户端未设置 max_tokens 时的默认输出上限（Workers AI 部分模型不传时默认仅 256）
const DEFAULT_MAX_TOKENS = 4096;

// 透传给上游的公共 OpenAI 兼容请求参数（REST 与 WebSocket 共用）
const COMMON_PASSTHROUGH_FIELDS = [
	'temperature', 'max_tokens', 'top_p', 'n',
	'stop', 'presence_penalty', 'frequency_penalty',
	'logprobs', 'top_logprobs', 'seed', 'user',
	'tools', 'tool_choice', 'parallel_tool_calls',
	'response_format', 'reasoning_effort', 'metadata',
];

// ----------------------------------------------------
// 模型目录（动态获取，替代硬编码）
// 数据源：CF 官方 REST `GET /accounts/{id}/ai/models/search`
// 返回的每个模型形如：
//   { name: '@cf/openai/gpt-oss-120b', task: { name: 'Text Generation' },
//     properties: [ { property_id: 'context_window', value: '128000' },
//                   { property_id: 'price', value: [{unit:'per M input tokens', price:0.35}, ...] },
//                   { property_id: 'require_workers_paid', value: 'true' }, ... ] }
// 由此推导出：上下文窗口、神经元费率、任务类型、是否付费专属。
// 神经元费率换算：Workers AI 定价 $0.011 / 1000 神经元，
//   故 rate(神经元/token) = 单价($/M tokens) / 1e6 * 1000 / 0.011 = 单价 / 11。
// ----------------------------------------------------
const CATALOG_SNAPSHOT_KEY = 'model_catalog_v1';

// 取用于调用目录 API 的凭证列表（按可用性排序）。
// 默认直接复用「账号管理」中已存的 CF 账号（其 apiToken 已在账号测试中校验过 Workers AI Read 权限），
// 无需任何额外环境变量；若显式配置了 CF_API_TOKEN，则优先使用该覆盖项。
async function getCatalogCredentials(env) {
	const creds = [];
	if (env.CF_API_TOKEN) {
		let accountId = env.CF_ACCOUNT_ID;
		if (!accountId) {
			try {
				const accounts = await getAccounts(env);
				const withId = (Array.isArray(accounts) ? accounts : []).find(a => a.accountId);
				if (withId) accountId = withId.accountId;
			} catch (e) { /* ignore */ }
		}
		if (accountId) creds.push({ accountId, apiToken: env.CF_API_TOKEN, name: 'CF_API_TOKEN' });
	}
	// 账号管理里的账号：active 优先，其次其余；均需含 accountId 与 apiToken
	let accounts = [];
	try {
		accounts = await getAccounts(env);
	} catch (e) { /* ignore */ }
	const usable = (Array.isArray(accounts) ? accounts : [])
		.filter(a => a && a.accountId && a.apiToken)
		.sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1))
		.map(a => ({ accountId: a.accountId, apiToken: a.apiToken, name: a.name || a.accountId }));
	creds.push(...usable);
	return creds;
}

async function fetchCatalogWith(accountId, apiToken) {
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 10000);
	try {
		const res = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/models/search?per_page=200`,
			{ headers: { 'Authorization': `Bearer ${apiToken}` }, signal: controller.signal }
		);
		if (!res.ok) {
			const body = await res.text().catch(() => '');
			throw new Error(`CF models API ${res.status}: ${body.slice(0, 300)}`);
		}
		const json = await res.json();
		if (!json.success) {
			const msg = (json.errors && json.errors[0] && json.errors[0].message) || 'unknown error';
			throw new Error(`CF models API error: ${msg}`);
		}
		return json.result || [];
	} finally {
		clearTimeout(timeoutId);
	}
}

// 依次尝试各账号凭证，任一成功即返回；全部失败则抛出最后一个错误
async function fetchRawCatalog(env) {
	const creds = await getCatalogCredentials(env);
	if (creds.length === 0) {
		throw new Error('账号管理中无可用 Cloudflare 账号（需含 accountId 与 apiToken），且未配置 CF_API_TOKEN');
	}
	let lastErr = null;
	for (const c of creds) {
		try {
			return await fetchCatalogWith(c.accountId, c.apiToken);
		} catch (e) {
			lastErr = e;
			console.error(`[catalog] 账号 ${c.name} 获取失败:`, e && e.message);
		}
	}
	throw new Error('所有账号均无法获取模型目录：' + ((lastErr && lastErr.message) || lastErr));
}

// 把 CF 原始模型数组解析为索引结构
function parseCatalog(rawModels) {
	const byPath = {};      // path → { task, contextWindow, pricing, paidOnly, author }
	const taskToPaths = {}; // task  → [path]
	for (const m of rawModels) {
		const path = m.name;
		if (!path) continue;
		const props = {};
		for (const p of (m.properties || [])) props[p.property_id] = p.value;

		let pricing = null;
		if (Array.isArray(props.price)) {
			pricing = {};
			for (const entry of props.price) {
				const unit = entry.unit || '';
				if (unit.includes('input token')) pricing.in = entry.price;
				else if (unit.includes('output token')) pricing.out = entry.price;
			}
		}
		const ctxRaw = props.context_window;
		const contextWindow = ctxRaw != null ? parseInt(ctxRaw, 10) : null;

		const task = (m.task && m.task.name) || '';
		byPath[path] = {
			task,
			contextWindow: Number.isFinite(contextWindow) ? contextWindow : null,
			pricing,
			paidOnly: props.require_workers_paid === 'true' || props.require_workers_paid === true,
		};
		if (task) (taskToPaths[task] = taskToPaths[task] || []).push(path);
	}
	return { byPath, taskToPaths };
}

// 从 @cf 路径推导对外模型 ID。
// '@cf/meta/llama-3.1-8b-instruct' → { author: 'meta', model: 'llama-3.1-8b-instruct' }
function splitCfPath(path) {
	const raw = String(path || '').replace(/^@cf\//, '');
	const slash = raw.indexOf('/');
	if (slash === -1) return { author: '', model: raw };
	return { author: raw.slice(0, slash), model: raw.slice(slash + 1) };
}

// 默认短名：去掉 @cf/<author>/ 前缀，只留模型名。
function slugFromPath(path) {
	const { model } = splitCfPath(path);
	return model || path;
}

// 基于目录构建对外 ID ↔ CF 路径的双向索引。
// 短名冲突时（不同作者的模型同名）自动改用「作者/模型名」形式，保证 ID 全局唯一。
function buildModelIndex(byPath) {
	const paths = Object.keys(byPath);

	// 先统计每个短名对应多少个路径
	const slugCount = {};
	for (const p of paths) {
		const s = slugFromPath(p);
		slugCount[s] = (slugCount[s] || 0) + 1;
	}

	const idToPath = {};   // 对外 ID → @cf 路径
	const pathToId = {};   // @cf 路径 → 对外 ID（首选 ID）

	for (const p of paths) {
		const short = slugFromPath(p);
		const id = slugCount[short] === 1 ? short : `${splitCfPath(p).author}/${short}`;
		pathToId[p] = id;
		idToPath[id] = p;
	}

	// 完整 @cf 路径也始终可作为 ID 使用（等价别名），避免老客户端/直连场景失效
	for (const p of paths) {
		if (!idToPath[p]) idToPath[p] = p;
	}

	return { idToPath, pathToId };
}

// 基于目录推导：模型元数据、路径→上下文、（动态）ID 映射
function deriveModelData(catalog) {
	const byPath = catalog.byPath;
	const modelData = {};      // path → { task, contextWindow, pricing, paidOnly, rates, id }
	const contextByPath = {};  // path → context window
	// 全目录推导元数据（覆盖所有 @cf/* 模型）
	for (const [path, entry] of Object.entries(byPath)) {
		let rates = null;
		if (entry.pricing && entry.pricing.in != null) {
			rates = { in: entry.pricing.in / 11, out: (entry.pricing.out || 0) / 11 };
		}
		modelData[path] = {
			task: entry.task,
			contextWindow: entry.contextWindow,
			pricing: entry.pricing,
			paidOnly: entry.paidOnly,
			rates,
		};
		if (entry.contextWindow) contextByPath[path] = entry.contextWindow;
	}

	// 动态 ID 索引（替代原内置别名表）
	const { idToPath, pathToId } = buildModelIndex(byPath);
	for (const [path, entry] of Object.entries(modelData)) {
		entry.id = pathToId[path] || slugFromPath(path);
	}

	return { modelData, contextByPath, idToPath, pathToId };
}

// 加载模型目录：只读 D1 里「手动同步」的快照，不做任何缓存、也不自动回源。
//
// 设计取舍：
//   - 不做跨请求缓存，也不再定时回源 CF，避免多一份过期数据和额外的上游往返。
//   - 快照仅在后台点击「同步 CF 目录」（/api/models/sync）时刷新并落库。
//   - 快照不存在时直接报错，提示先同步，而不是静默返回空列表。
//
// forceRefresh=true 时会真实回源 CF 并覆盖快照（即手动同步路径）。
async function loadCatalog(env, { forceRefresh = false } = {}) {
	const now = Date.now();

	if (!forceRefresh) {
		const row = await env.DB.prepare(
			'SELECT data, updated_at FROM usage_cache WHERE cache_key = ?'
		).bind(CATALOG_SNAPSHOT_KEY).first();
		if (!row || !row.data) {
			throw new Error('模型目录尚未同步：请先在后台「模型映射」页点击「同步 CF 目录」');
		}
		let data;
		try {
			data = JSON.parse(row.data);
		} catch (e) {
			throw new Error('模型目录快照损坏，请重新同步 CF 目录');
		}
		// 快照里存的是精简结构，读取时补齐派生索引（兼容旧快照）
		if (!data.idToPath || !data.pathToId || !data.modelData || !data.contextByPath) {
			data = rebuildCatalogSnapshot(data, row.updated_at || now);
		}
		return data;
	}

	// ---- 手动同步：真实回源 CF 并覆盖快照 ----
	const raw = await fetchRawCatalog(env);
	const catalog = parseCatalog(raw);
	const derived = deriveModelData(catalog);
	const data = {
		...derived,
		modelCount: raw.length,
		fetchedAt: now,
	};
	await env.DB.prepare(
		'INSERT OR REPLACE INTO usage_cache (cache_key, data, updated_at) VALUES (?, ?, ?)'
	).bind(CATALOG_SNAPSHOT_KEY, JSON.stringify(data), now).run();
	return data;
}

// 由快照补齐派生索引（旧快照缺失字段时使用）
function rebuildCatalogSnapshot(snapshot, updatedAt) {
	const modelData = snapshot.modelData || {};
	const byPath = {};
	for (const [path, meta] of Object.entries(modelData)) {
		byPath[path] = {
			task: meta.task,
			contextWindow: meta.contextWindow,
			pricing: meta.pricing,
			paidOnly: meta.paidOnly,
		};
	}
	const { idToPath, pathToId } = buildModelIndex(byPath);
	const contextByPath = {};
	for (const [path, meta] of Object.entries(modelData)) {
		if (meta.contextWindow) contextByPath[path] = meta.contextWindow;
	}
	return {
		...snapshot,
		modelData,
		byPath,
		contextByPath,
		idToPath,
		pathToId,
		fetchedAt: snapshot.fetchedAt || updatedAt,
	};
}

// 对外统一入口：无缓存，直接读快照
async function getModelCatalog(env) {
	return loadCatalog(env);
}

// 对外模型索引：CF 目录动态生成的 ID ↔ 路径，叠加后台自定义映射。
// 自定义映射优先级最高，可覆盖某个自动 ID 的指向。
// 目录未同步时不抛错：仅返回自定义映射，让 @cf/ 路径直连照常工作。
async function getCombinedModelMap(env) {
	const customMap = await getCustomModelMap(env);
	let idToPath = {};
	try {
		const catalog = await getModelCatalog(env);
		idToPath = catalog.idToPath || {};
	} catch (e) {
		// 快照缺失：降级为仅自定义映射，不影响 @cf/ 直连
	}
	return { ...idToPath, ...customMap };
}

// 取模型的上下文窗口（无则回退默认值），用于钳制 max_tokens
async function getModelContextWindow(env, cfModel) {
	try {
		const catalog = await getModelCatalog(env);
		const ctx = catalog.contextByPath && catalog.contextByPath[cfModel];
		if (ctx) return ctx;
	} catch (e) { /* 目录不可用时回退默认值 */ }
	return DEFAULT_CONTEXT_WINDOW;
}

// OpenAI 新参数 max_completion_tokens → 统一折叠为 max_tokens
// （DeepSeek/GLM 等多数外部服务商只认 max_tokens，折叠保证输出上限设置生效）
function foldMaxCompletionTokens(body) {
	if (body.max_completion_tokens !== undefined) {
		if (body.max_tokens === undefined) {
			body.max_tokens = body.max_completion_tokens;
		}
		delete body.max_completion_tokens;
	}
}

// 计算该请求应使用的 max_tokens：
// - 客户端显式传入时：钳制到「上下文窗口 - 估算输入」，避免"输入超长"报错
// - 客户端未传入时：给一个合理默认值（≤4096 且不超出剩余预算），
//   避免依赖模型默认值（部分模型默认 max_tokens=256）导致输出被截断
async function resolveMaxTokens(env, model, messages, clientMaxTokens) {
	const contextWindow = await getModelContextWindow(env, model);
	// 粗略估算输入 tokens（CJK 1 字符 ≈ 1 token，其他 4 字符 ≈ 1 token）
	let promptChars = '';
	for (const msg of messages || []) {
		const c = msg?.content;
		if (typeof c === 'string') promptChars += c;
		else if (c != null) promptChars += JSON.stringify(c);
	}
	const promptTokens = estimateTokensForText(promptChars);
	const remaining = contextWindow - promptTokens;
	const cap = Math.max(remaining, 1); // 剩余预算不足时至少保留 1 个 token 输出

	if (clientMaxTokens !== undefined && clientMaxTokens > 0) {
		return Math.min(clientMaxTokens, cap);
	}
	return Math.min(DEFAULT_MAX_TOKENS, cap);
}

export default {
	async fetch(request, env, ctx) {
		try {
			// 0. 静态资源直接放行，不参与鉴权检查
			const _url = new URL(request.url);
			const _ext = _url.pathname.split('.').pop();
			if (['css', 'js', 'png', 'jpg', 'svg', 'ico', 'woff2'].includes(_ext)) {
				const staticResp = await env.ASSETS.fetch(request);
				return applySecurityHeaders(staticResp, false);
			}
			// 1. 检查是否绑定了 KV 存储（仅 Session / 2FA 用）
			if (!env.KV) {
				return handleKVError(request);
			}

			// 2. 检查是否绑定了 D1 数据库（配置 / 密钥用量 / 限流 / 缓存用）
			if (!env.DB) {
				return handleDBError(request);
			}

			// 3. 检查是否配置了 ADMIN_PASSWORD 环境变量
			if (!env.ADMIN_PASSWORD) {
				return handlePasswordError(request);
			}

			// 处理跨域预检请求（OPTIONS）
			if (request.method === 'OPTIONS') {
				const optResp = new Response(null, {
					headers: {
						'Access-Control-Allow-Origin': '*',
						'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, DELETE',
						'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key'
					}
				});
				addSecurityHeaders(optResp);
				return optResp;
			}

			const url = new URL(request.url);

			// 2. OpenAI 兼容的代理接口（/v1/ 开头）
			if (url.pathname.startsWith('/v1/')) {
				const response = await handleV1Proxy(request, env, ctx);
				return addCORSHeaders(response);
			}

			// 3. 后台管理面板的 API 接口（/api/ 开头）
			if (url.pathname.startsWith('/api/')) {
				const response = await handleDashboardApi(request, env, ctx);
				return addCORSHeaders(response);
			}

			// 4. 后台管理面板页面（/admin 和 /admin.html 均需登录）
			if (url.pathname === '/admin' || url.pathname === '/admin/' || url.pathname === '/admin.html') {
				const isLoggedIn = await verifyAdminCookie(request, env);
				if (isLoggedIn) {
					const adminResp = await handleAdminPage(request, env, ctx);
					return applySecurityHeaders(adminResp, true);
				} else {
					// 未登录则跳转到首页（登录页）
					const redirectResp = new Response(null, {
						status: 302,
						headers: { 'Location': '/' }
					});
					addSecurityHeaders(redirectResp);
					return redirectResp;
				}
			}

			// 5. 首页 / 登录页
			if (url.pathname === '/' || url.pathname === '/index.html') {
				const landingResp = await handleLandingPage(request, env, ctx);
				return applySecurityHeaders(landingResp, true);
			}

			// robots.txt 支持，用于屏蔽搜索引擎爬虫
			if (url.pathname === '/robots.txt') {
				const robotsResp = new Response('User-agent: *\nDisallow: /', {
					headers: { 'Content-Type': 'text/plain; charset=utf-8' }
				});
				addSecurityHeaders(robotsResp);
				return robotsResp;
			}

			// 7. 文档页面（/docs/ 开头）
			if (url.pathname.startsWith('/docs/')) {
				if (url.pathname === '/docs/' || url.pathname === '/docs') {
					url.pathname = '/docs/index.html';
				}
				const docResponse = await env.ASSETS.fetch(new Request(url, request));
				if (docResponse.status !== 404) {
					const docResp = new Response(docResponse.body, {
						status: docResponse.status,
						headers: new Headers(docResponse.headers)
					});
					addPageSecurityHeaders(docResp);
					return docResp;
				}
			}

			// 6. 兜底：尝试从静态资源（static/ 等）中获取
			const staticResponse = await env.ASSETS.fetch(request);
			if (staticResponse.status !== 404) {
				// 给静态资源加浏览器缓存头
				const cacheHeaders = new Headers(staticResponse.headers);
				cacheHeaders.set('Cache-Control', 'public, max-age=3600');
				const fallbackResp = new Response(staticResponse.body, {
					status: staticResponse.status,
					statusText: staticResponse.statusText,
					headers: cacheHeaders
				});
				// HTML 页面允许内联脚本，其余资源使用严格 CSP
				if (_url.pathname.toLowerCase().endsWith('.html')) {
					addPageSecurityHeaders(fallbackResp);
				} else {
					addSecurityHeaders(fallbackResp);
				}
				return fallbackResp;
			}

			// 7. 仍是 404
			return new Response('404 Not Found', { status: 404 });
		} catch (e) {
			console.error('Server error:', e);
			return new Response(JSON.stringify({
				error: {
					message: "Internal server error",
					type: "server_error"
				}
			}), { status: 500, headers: { 'Content-Type': 'application/json' } });
		}
	}
};

// 工具函数：给响应加上跨域（CORS）响应头和安全头
function addCORSHeaders(response) {
	const newResponse = new Response(response.body, response);
	newResponse.headers.set('Access-Control-Allow-Origin', '*');
	newResponse.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
	newResponse.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key');
	// 安全响应头
	addSecurityHeaders(newResponse);
	return newResponse;
}

// 添加安全响应头
function addSecurityHeaders(response) {
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('Referrer-Policy', 'no-referrer');
	// CSP: 只允许加载同源资源和可信 CDN
	response.headers.set('Content-Security-Policy',
		"default-src 'self'; " +
		"script-src 'self' https://cdnjs.cloudflare.com https://static.cloudflareinsights.com; " +
		"style-src 'self' 'unsafe-inline'; " +
		"img-src 'self' data:; " +
		"connect-src 'self' https://cloudflareinsights.com; " +
		"font-src 'self'; " +
		"base-uri 'self'; " +
		"form-action 'self'"
	);
}

// HTML 页面专用安全头：页面自身包含内联脚本，因此 script-src 允许 'unsafe-inline'，
// 但仍将外部脚本来源限制为同源与可信 CDN（配合 SRI 防止供应链注入）
function addPageSecurityHeaders(response) {
	response.headers.set('X-Content-Type-Options', 'nosniff');
	response.headers.set('X-Frame-Options', 'DENY');
	response.headers.set('Referrer-Policy', 'no-referrer');
	response.headers.set('Content-Security-Policy',
		"default-src 'self'; " +
		"script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://static.cloudflareinsights.com; " +
		"style-src 'self' 'unsafe-inline'; " +
		"img-src 'self' data:; " +
		"connect-src 'self' https://cloudflareinsights.com; " +
		"font-src 'self'; " +
		"base-uri 'self'; " +
		"form-action 'self'"
	);
}

// 工具函数：包装 ASSETS 响应并添加安全头（保留 body 与状态码）
function applySecurityHeaders(response, isPage) {
	const newResponse = new Response(response.body, response);
	if (isPage) {
		addPageSecurityHeaders(newResponse);
	} else {
		addSecurityHeaders(newResponse);
	}
	return newResponse;
}

// 工具函数：计算字符串的 SHA-256 哈希值
async function sha256(message) {
	const msgBuffer = new TextEncoder().encode(message);
	const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string') return false;
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return diff === 0;
}

// lastUsedAt 持久化节流：同一密钥 5 分钟内最多写一次 D1，避免每个成功请求都回写
// （跨 isolate 近似生效，lastUsedAt 允许分钟级延迟，不影响功能）
const lastUsedAtThrottle = new Map();
const LAST_USED_AT_THROTTLE_MS = 5 * 60 * 1000;

// ----------------------------------------------------
// 配置存储（config_store 表，按 key 独立存取，避免竞态条件）
// ----------------------------------------------------
// 配置读写：不做进程内缓存，永远以 D1 为准。
// 后台改动即时生效，也避免多 isolate 之间缓存不一致。

async function getConfigValue(env, key, defaultVal) {
	const row = await env.DB.prepare('SELECT value FROM config_store WHERE key = ?').bind(key).first();
	let value = defaultVal;
	if (row && row.value) {
		try { value = JSON.parse(row.value); } catch (e) { }
	}
	return value;
}

async function setConfigValue(env, key, value) {
	await env.DB.prepare('INSERT OR REPLACE INTO config_store (key, value, updated_at) VALUES (?, ?, ?)')
		.bind(key, JSON.stringify(value), Date.now()).run();
}

// ---- 各模块的便捷存取函数 ----

async function getAccounts(env) {
	return getConfigValue(env, 'accounts', []);
}
async function saveAccounts(env, accounts) {
	await setConfigValue(env, 'accounts', accounts);
	await env.DB.prepare('DELETE FROM usage_cache WHERE cache_key = ?').bind('cache_usage_summary').run();
}

async function getApiKeys(env) {
	return getConfigValue(env, 'api_keys', []);
}
async function saveApiKeys(env, keys) {
	await setConfigValue(env, 'api_keys', keys);
}

// 删除 CF 账号 / 外部服务商后，从所有 API 密钥的 providerIds 中剔除该 id
// 避免密钥仍指向已删除的后端导致所有请求被过滤为空（静默失败）
async function stripProviderFromKeys(env, providerId) {
	try {
		const keys = await getApiKeys(env);
		const affected = keys.filter(k => Array.isArray(k.providerIds) && k.providerIds.includes(providerId));
		if (affected.length === 0) return;
		for (const k of affected) {
			k.providerIds = k.providerIds.filter(pid => pid !== providerId);
		}
		await saveApiKeys(env, keys);
	} catch (e) {
		console.error('stripProviderFromKeys error:', e);
	}
}

async function getExternalProviders(env) {
	return getConfigValue(env, 'external_providers', []);
}
async function saveExternalProviders(env, providers) {
	await setConfigValue(env, 'external_providers', providers);
}

// 过滤外部服务商：仅返回活跃且未超每日限额的服务商
// 同时返回今日用量映射供外部使用
async function filterActiveProvidersByLimit(externalProviders, modelLookupKey, env) {
	const today = new Date().toISOString().split('T')[0];

	// 收集有每日限额的服务商，批量查询今日用量
	const providersWithLimits = externalProviders.filter(p => (p.dailyNeuronLimit || 0) > 0);
	let usageMap = {};
	if (providersWithLimits.length > 0) {
		const ids = providersWithLimits.map(p => p.id);
		const placeholders = ids.map(() => '?').join(',');
		const usageRows = await env.DB.prepare(
			`SELECT account_id, COALESCE(SUM(neurons), 0) as total_neurons FROM usage_logs WHERE account_id IN (${placeholders}) AND log_date = ? GROUP BY account_id`
		).bind(...ids, today).all();
		for (const row of usageRows.results || []) {
			usageMap[row.account_id] = row.total_neurons;
		}
	}

	const activeProviders = (externalProviders.filter(p => {
		if (p.status !== 'active') return false;
		if (!p.modelMap || !p.modelMap[modelLookupKey]) return false;
		if ((p.dailyNeuronLimit || 0) > 0) {
			const todayUsed = usageMap[p.id] || 0;
			if (todayUsed >= p.dailyNeuronLimit) return false;
		}
		return true;
	}) || []).map(p => ({
		_type: 'external',
		id: p.id,
		name: p.name,
		baseUrl: p.baseUrl,
		apiKey: p.apiKey,
		priority: p.priority || 0,
		mappedModel: p.modelMap[modelLookupKey]
	}));

	return { activeProviders, usageMap };
}

async function getCustomModelMap(env) {
	return getConfigValue(env, 'custom_model_map', {});
}
async function saveCustomModelMap(env, map) {
	await setConfigValue(env, 'custom_model_map', map);
}

async function getModelNotes(env) {
	return getConfigValue(env, 'model_notes', {});
}
async function saveModelNotes(env, notes) {
	await setConfigValue(env, 'model_notes', notes);
}

// 模型启用状态：按 CF 模型路径记录「显式禁用」。
// 目录内模型默认全部启用；只有显式写入 false 的模型才不对外暴露。
// 默认为空 = 全部禁用（同步目录后需在后台手动启用）。
async function getEnabledModels(env) {
	return getConfigValue(env, 'enabled_models', {});
}
async function saveEnabledModels(env, models) {
	await setConfigValue(env, 'enabled_models', models);
}

// AI Binding 配置（使用统一缓存，避免重复 D1 查询）
// 默认 priority=0，与 CF 账号、外部服务商一同按 priority 升序平等参与后端池排序，
// 由管理后台的 priority 配置决定先后（账号/服务商/AI Binding 一视同仁）。
const DEFAULT_BINDING_CONFIG = { enabled: true, priority: 0 };
async function getBindingConfig(env) {
	try {
		const config = await getConfigValue(env, 'ai_binding', null);
		if (config) {
			return { ...DEFAULT_BINDING_CONFIG, ...config };
		}
	} catch (e) { }
	return { ...DEFAULT_BINDING_CONFIG };
}
async function saveBindingConfig(env, bindingConfig) {
	await setConfigValue(env, 'ai_binding', bindingConfig);
}

// ----------------------------------------------------
// Session 管理（登录后下发随机 Token，过期自动清理）
// ----------------------------------------------------
const SESSION_TTL_SECONDS = 86400; // session 有效期 24 小时

async function createSession(env, adminHash, verified2fa) {
	const token = crypto.randomUUID();
	const now = Date.now();
	await env.KV.put(
		`session:${token}`,
		JSON.stringify({ adminHash, createdAt: now, lastAccessed: now, verified2fa: !!verified2fa }),
		{ expirationTtl: SESSION_TTL_SECONDS }
	);
	return token;
}

// 登录成功响应：写入 HttpOnly Secure Cookie（供多个登录分支复用）
function createAuthSuccessResponse(token) {
	return new Response(JSON.stringify({ success: true }), {
		headers: {
			'Content-Type': 'application/json',
			'Set-Cookie': `admin_token=${token}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=${SESSION_TTL_SECONDS}`
		}
	});
}

async function getSession(env, token) {
	if (!token) return null;
	const raw = await env.KV.get(`session:${token}`);
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

async function deleteSession(env, token) {
	if (!token) return;
	await env.KV.delete(`session:${token}`);
}

async function validateSession(token, env) {
	if (!token) return false;
	const session = await getSession(env, token);
	if (!session) return false;
	const expectedPassword = env.ADMIN_PASSWORD ? env.ADMIN_PASSWORD.trim() : '';
	if (!expectedPassword) return false;
	const expectedHash = await sha256(expectedPassword);
	if (session.adminHash !== expectedHash) {
		// 密码已变更 → 旧 session 全部失效
		await deleteSession(env, token);
		return false;
	}
	// 如果 2FA 已启用，Session 必须经过 2FA 验证
	const twoFAEnabled = await is2FAEnabled(env);
	if (twoFAEnabled && !session.verified2fa) {
		await deleteSession(env, token);
		return false;
	}
	return true;
}

// ----------------------------------------------------
// TOTP / 2FA 工具函数
// ----------------------------------------------------
// RFC 4648 base32 编码表
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(bytes) {
	let bits = 0;
	let value = 0;
	let output = '';
	for (let i = 0; i < bytes.length; i++) {
		value = (value << 8) | bytes[i];
		bits += 8;
		while (bits >= 5) {
			output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	}
	// padding
	while (output.length % 8 !== 0) output += '=';
	return output;
}

function base32Decode(str) {
	str = str.replace(/=+$/, '').toUpperCase();
	const bytes = [];
	let bits = 0;
	let value = 0;
	for (let i = 0; i < str.length; i++) {
		const idx = BASE32_ALPHABET.indexOf(str[i]);
		if (idx === -1) continue;
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			bytes.push((value >>> (bits - 8)) & 255);
			bits -= 8;
		}
	}
	return new Uint8Array(bytes);
}

async function generateTOTPSecret() {
	const bytes = new Uint8Array(20);
	crypto.getRandomValues(bytes);
	return base32Encode(bytes);
}

async function computeTOTP(secret, timeStep) {
	const decoded = base32Decode(secret);
	const counter = new ArrayBuffer(8);
	const view = new DataView(counter);
	view.setBigUint64(0, BigInt(timeStep), false);

	const key = await crypto.subtle.importKey(
		'raw', decoded,
		{ name: 'HMAC', hash: 'SHA-1' },
		false, ['sign']
	);
	const signature = await crypto.subtle.sign('HMAC', key, counter);
	const sigArray = new Uint8Array(signature);
	const offset = sigArray[sigArray.length - 1] & 0xf;
	const code = ((sigArray[offset] & 0x7f) << 24) |
		((sigArray[offset + 1] & 0xff) << 16) |
		((sigArray[offset + 2] & 0xff) << 8) |
		(sigArray[offset + 3] & 0xff);
	return String(code % 1000000).padStart(6, '0');
}

async function verifyTOTP(secret, code) {
	const now = Math.floor(Date.now() / 1000);
	const timeStep = Math.floor(now / 30);
	// 允许前后各 1 个时间窗口（共 3 个窗口，允许 ±30 秒偏差）
	for (let i = -1; i <= 1; i++) {
		const computed = await computeTOTP(secret, timeStep + i);
		if (computed === code) return true;
	}
	return false;
}

const TOTP_TEMP_TTL = 300; // 2FA 临时 token 有效期 5 分钟

async function createTemp2FAToken(env, adminHash) {
	const token = crypto.randomUUID();
	await env.KV.put(
		`2fa_temp:${token}`,
		JSON.stringify({ adminHash, createdAt: Date.now() }),
		{ expirationTtl: TOTP_TEMP_TTL }
	);
	return token;
}

async function getTemp2FAToken(env, token) {
	if (!token) return null;
	const raw = await env.KV.get(`2fa_temp:${token}`);
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

async function deleteTemp2FAToken(env, token) {
	if (!token) return;
	await env.KV.delete(`2fa_temp:${token}`);
}

async function is2FAEnabled(env) {
	const val = await env.KV.get('2fa_enabled');
	return val === 'true';
}

async function get2FASecret(env) {
	return await env.KV.get('2fa_secret');
}

async function set2FASecret(env, secret) {
	await env.KV.put('2fa_secret', secret);
}

async function set2FAEnabled(env, enabled) {
	await env.KV.put('2fa_enabled', enabled ? 'true' : 'false');
}

// ----------------------------------------------------
// 通用限流（基于客户端 IP，统一使用 rate_limits 表，(scope, ip) 联合主键）
// scope = 'login'  登录失败限流
// scope = 'proxy'  代理接口请求限流
// ----------------------------------------------------
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 登录限流窗口：5 分钟
const RATE_LIMIT_MAX = 5;                   // 登录窗口内最多 5 次失败
const PROXY_RATE_LIMIT_WINDOW_MS = 60000;   // 代理限流窗口：1 分钟
const PROXY_RATE_LIMIT_MAX = 60;            // 代理每分钟最多 60 次请求

async function checkRateLimit(env, ip) {
	const row = await env.DB.prepare("SELECT count, window_start FROM rate_limits WHERE scope = 'login' AND ip = ?").bind(ip).first();
	if (!row) return { allowed: true, remaining: RATE_LIMIT_MAX };

	try {
		const elapsed = Date.now() - row.window_start;
		if (elapsed > RATE_LIMIT_WINDOW_MS) {
			return { allowed: true, remaining: RATE_LIMIT_MAX };
		}
		if (row.count >= RATE_LIMIT_MAX) {
			const retryAfter = Math.ceil((RATE_LIMIT_WINDOW_MS - elapsed) / 1000);
			return { allowed: false, remaining: 0, retryAfter };
		}
		return { allowed: true, remaining: RATE_LIMIT_MAX - row.count };
	} catch (e) {
		console.error('checkRateLimit error:', e);
		return { allowed: false, remaining: 0, retryAfter: 60, error: 'rate_limit_check_failed' };
	}
}

async function recordFailedAttempt(env, ip) {
	const now = Date.now();
	// 原子化操作：使用 INSERT ... ON CONFLICT 避免竞态条件
	// 窗口内已有记录时累加，否则新建记录
	await env.DB.prepare(`
		INSERT INTO rate_limits (scope, ip, count, window_start, updated_at)
		VALUES ('login', ?, 1, ?, ?)
		ON CONFLICT(scope, ip) DO UPDATE SET
			count = CASE
				WHEN ? - window_start <= ? THEN count + 1
				ELSE 1
			END,
			window_start = CASE
				WHEN ? - window_start <= ? THEN window_start
				ELSE ?
			END,
			updated_at = ?
	`).bind(ip, now, now, now, RATE_LIMIT_WINDOW_MS, now, RATE_LIMIT_WINDOW_MS, now, now).run();
}

// ----------------------------------------------------
// 登录审计日志
// ----------------------------------------------------
async function logLoginAudit(env, ip, status, userAgent) {
	try {
		await env.DB.prepare(
			'INSERT INTO login_audit_logs (ip, status, user_agent, created_at) VALUES (?, ?, ?, ?)'
		).bind(ip, status, userAgent || '', Date.now()).run();
	} catch (e) {
		// 审计日志写入失败不应影响主流程
		console.error('logLoginAudit error:', e);
	}
}

// ----------------------------------------------------
// 管理员身份验证（同时支持 Cookie 和 Authorization 请求头）
// ----------------------------------------------------
async function checkAdminAuth(request, env) {
	// 1. 先从 Cookie 里取 session token（浏览器访问时走这里）
	const cookies = request.headers.get('Cookie') || '';
	const cookieMatch = cookies.match(/admin_token=([^;]+)/);
	let token = cookieMatch ? cookieMatch[1] : null;

	// 2. Cookie 里没有的话，再从 Authorization 请求头里取（API 工具调用时走这里）
	if (!token) {
		const authHeader = request.headers.get('Authorization');
		if (authHeader && authHeader.startsWith('Bearer ')) {
			token = authHeader.substring(7);
		}
	}

	if (!token) return false;

	return await validateSession(token, env);
}

// 校验管理员的登录 Cookie（用于页面访问的权限判断）
async function verifyAdminCookie(request, env) {
	const cookies = request.headers.get('Cookie') || '';
	const cookieMatch = cookies.match(/admin_token=([^;]+)/);
	if (!cookieMatch) return false;

	const token = cookieMatch[1];
	if (!token) return false;

	return await validateSession(token, env);
}

// ----------------------------------------------------
// 代理接口的鉴权工具函数 — 返回匹配的密钥对象或 null
// ----------------------------------------------------
// API Key 格式校验：密钥必须以 "sk-wa-" 开头，长度至少 20 字符
const API_KEY_PREFIX = 'sk-wa-';
const API_KEY_MIN_LENGTH = 20;

function isValidApiKeyFormat(key) {
	return typeof key === 'string' && key.startsWith(API_KEY_PREFIX) && key.length >= API_KEY_MIN_LENGTH;
}

// 由匹配的密钥对象构建鉴权信息
function buildAuthInfo(matched) {
	return {
		key: matched.key, keyId: matched.id, keyName: matched.name,
		allowedModels: matched.allowedModels || null,
		providerIds: matched.providerIds && matched.providerIds.length > 0 ? matched.providerIds : null,
		dailyNeuronLimit: matched.dailyNeuronLimit || 1000000
	};
}

async function checkProxyAuth(request, env) {
	const apiKeys = await getApiKeys(env);
	if (apiKeys.length === 0) {
		if (env.PUBLIC_API_ENABLED === 'true') {
			return { key: null, keyId: null, keyName: null, allowedModels: null }; // 显式启用公开模式
		}
		return null; // 未配置 API Key 且未启用公开模式时，默认拒绝
	}

	// 先检查 x-api-key 头，再检查 Authorization: Bearer 头
	for (const candidate of [request.headers.get('x-api-key'), (request.headers.get('Authorization') || '').replace(/^Bearer\s+/, '')]) {
		if (!candidate) continue;
		if (!isValidApiKeyFormat(candidate)) continue; // 格式不合法时继续检查下一个候选凭据
		const matched = apiKeys.find(k => constantTimeEqual(k.key, candidate) && k.status !== 'inactive');
		if (matched) return buildAuthInfo(matched);
	}

	return null;
}

// 检查请求的模型是否被 API 密钥的模型白名单允许
// 返回 null 表示允许，返回 Response 表示拒绝
function checkModelAllowed(model, authInfo) {
	if (!authInfo || !authInfo.allowedModels || !Array.isArray(authInfo.allowedModels) || authInfo.allowedModels.length === 0) {
		return null; // 未设置限制 = 允许所有
	}
	if (authInfo.allowedModels.includes(model)) {
		return null; // 模型在白名单中
	}
	// 拒绝
	return new Response(JSON.stringify({
		error: {
			message: `Model "${model}" is not allowed for this API key. Allowed models: ${authInfo.allowedModels.join(', ')}`,
			type: "invalid_request_error",
			code: "model_not_allowed"
		}
	}), { status: 403, headers: { 'Content-Type': 'application/json' } });
}

// ----------------------------------------------------
// 用量统计的缓存工具函数（D1）
// ----------------------------------------------------
async function getCachedSummary(env) {
	const row = await env.DB.prepare('SELECT data, updated_at FROM usage_cache WHERE cache_key = ?').bind('cache_usage_summary').first();
	if (row && row.data) {
		try {
			const data = JSON.parse(row.data);
			if (Date.now() - data.timestamp < 1800000) { // 缓存有效期 30 分钟（公开页面，无需实时）
				return data;
			}
		} catch (e) { }
	}
	return null;
}

async function setCachedSummary(env, summaryData) {
	const data = {
		...summaryData,
		timestamp: Date.now()
	};
	await env.DB.prepare('INSERT OR REPLACE INTO usage_cache (cache_key, data, updated_at) VALUES (?, ?, ?)')
		.bind('cache_usage_summary', JSON.stringify(data), Date.now()).run();
}

async function refreshAccountsUsage(env, accounts, limit = 20) {
	const row = await env.DB.prepare('SELECT data, updated_at FROM usage_cache WHERE cache_key = ?').bind('cache_usage_details').first();
	let cacheMap = {};
	if (row && row.data) {
		try {
			cacheMap = JSON.parse(row.data) || {};
		} catch (e) {
			cacheMap = {};
		}
	}

	// 按最后更新的时间戳升序排序（时间戳为 0 或不存在的最先更新）
	const sortedAccounts = [...accounts].sort((a, b) => {
		const tA = cacheMap[a.id]?.timestamp || 0;
		const tB = cacheMap[b.id]?.timestamp || 0;
		return tA - tB;
	});

	const accountsToUpdate = sortedAccounts.slice(0, limit);

	const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
	sevenDaysAgo.setUTCHours(0, 0, 0, 0);
	const startSevenDays = sevenDaysAgo.toISOString().split('.')[0] + 'Z';

	const todayUTC = new Date();
	todayUTC.setUTCHours(0, 0, 0, 0);
	const startToday = todayUTC.toISOString().split('.')[0] + 'Z';

	const promises = accountsToUpdate.map(async (account) => {
		try {
			const [todayGroups, historyGroups] = await Promise.all([
				queryGraphQL(account.accountId, account.apiToken, startToday),
				queryGraphQL(account.accountId, account.apiToken, startSevenDays)
			]);
			const todayParsed = processAnalytics(todayGroups);
			const historyParsed = processAnalytics(historyGroups);

			cacheMap[account.id] = {
				status: 'active',
				error: null,
				usageToday: todayParsed.todayTotalNeurons,
				modelsToday: todayParsed.todayModels,
				history: historyParsed.history,
				timestamp: Date.now()
			};
		} catch (e) {
			console.error(`Error querying GraphQL for ${account.name}:`, e);
			cacheMap[account.id] = {
				status: 'error',
				error: e.message,
				usageToday: cacheMap[account.id]?.usageToday || 0,
				modelsToday: cacheMap[account.id]?.modelsToday || [],
				history: cacheMap[account.id]?.history || [],
				timestamp: Date.now() // 即使出错也更新时间戳，以便其他账号轮转刷新
			};
		}
	});

	await Promise.all(promises);
	await env.DB.prepare('INSERT OR REPLACE INTO usage_cache (cache_key, data, updated_at) VALUES (?, ?, ?)')
		.bind('cache_usage_details', JSON.stringify(cacheMap), Date.now()).run();
	return cacheMap;
}

// ----------------------------------------------------
// Cloudflare GraphQL 用量分析查询
// ----------------------------------------------------
async function queryGraphQL(accountId, apiToken, startDateTime) {
	const query = `
		query GetAIUsage($accountId: String!, $start: String!) {
			viewer {
				accounts(filter: { accountTag: $accountId }) {
					aiInferenceAdaptiveGroups(
						filter: { datetime_geq: $start }
						limit: 1000
					) {
						count
						sum {
							totalNeurons
						}
						dimensions {
							date
							modelId
						}
					}
				}
			}
		}
	`;
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 秒超时
	try {
		const response = await fetch(`https://api.cloudflare.com/client/v4/graphql`, {
			method: 'POST',
			headers: {
				'Authorization': `Bearer ${apiToken}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				query,
				variables: {
					accountId,
					start: startDateTime
				}
			}),
			signal: controller.signal
		});
		clearTimeout(timeoutId);
		if (!response.ok) {
			throw new Error(`GraphQL API error: ${response.statusText}`);
		}

		const result = await response.json();
		if (result.errors && result.errors.length > 0) {
			throw new Error(result.errors[0].message);
		}

		return result?.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups || [];
	} finally {
		clearTimeout(timeoutId);
	}
}

function processAnalytics(groups) {
	const todayStr = new Date().toISOString().split('T')[0];

	let todayTotalNeurons = 0;
	const todayModelsMap = {};
	const historyMap = {};

	// 先把最近 7 天的历史数据全部初始化为 0
	for (let i = 6; i >= 0; i--) {
		const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
		const dStr = d.toISOString().split('T')[0];
		historyMap[dStr] = 0;
	}

	for (const group of groups) {
		const date = group.dimensions.date;
		const model = group.dimensions.modelId;
		const neurons = group.sum.totalNeurons || 0;
		const count = group.count || 0;

		if (date === todayStr) {
			todayTotalNeurons += neurons;
			if (!todayModelsMap[model]) {
				todayModelsMap[model] = { model, neurons: 0, requests: 0 };
			}
			todayModelsMap[model].neurons += neurons;
			todayModelsMap[model].requests += count;
		}

		if (historyMap[date] !== undefined) {
			historyMap[date] += neurons;
		}
	}

	const todayModels = Object.values(todayModelsMap).sort((a, b) => b.neurons - a.neurons);
	const history = Object.keys(historyMap)
		.sort()
		.map(date => ({ date, neurons: historyMap[date] }));

	return {
		todayTotalNeurons,
		todayModels,
		history
	};
}

// ----------------------------------------------------
// 密钥用量追踪（数据永久保留）
// 记录每个 API 密钥的请求日志，永久保留
// 即使密钥被删除，历史数据仍然保留
// ----------------------------------------------------

// 模型神经元估算：费率由 CF 目录 API 动态推导（rate = 官方单价$/M ÷ 11），不再硬编码。
// 未知模型/目录不可用时回退默认费率。
const DEFAULT_NEURON_RATE = { in: 0.010, out: 0.030 };

// 外部服务商统一神经元费率（每 token 消耗的神经元数）
// 计费标准：外部服务商统一按 $0.11/万神经元 折算（成本 = neurons/1000 × 0.011），不随模型变化
const EXTERNAL_UNIFIED_NEURON_RATE = { in: 0.010, out: 0.030 };

async function estimateNeurons(env, cfModel, promptTokens, completionTokens, isExternal) {
	let rates = EXTERNAL_UNIFIED_NEURON_RATE;
	if (!isExternal) {
		rates = DEFAULT_NEURON_RATE;
		try {
			const catalog = await getModelCatalog(env);
			const entry = catalog.modelData && catalog.modelData[cfModel];
			if (entry && entry.rates) rates = entry.rates;
		} catch (e) { /* 目录不可用时用默认费率 */ }
	}
	return Math.round((promptTokens * rates.in) + (completionTokens * rates.out));
}

function parseMeta(meta) {
	try {
		const obj = JSON.parse(meta || '{}');
		return { endpoint: obj.endpoint || '', error_type: obj.error_type || '' };
	} catch (e) {
		return { endpoint: '', error_type: '' };
	}
}

// usage_logs.account_id：CF 账号落库 acc.accountId，外部服务商落库 provider.id。
// 因此映射 key 需同时覆盖 accountId 与 id，才能正确显示出“CF 账号名 / 外部服务商名”。
async function buildAccountNameMap(env) {
	try {
		const [accounts, providers] = await Promise.all([getAccounts(env), getExternalProviders(env)]);
		const m = {};
		for (const acc of accounts || []) {
			if (acc && acc.accountId) m[acc.accountId] = acc.name || acc.accountId;
		}
		for (const p of providers || []) if (p && p.id) m[p.id] = p.name || p.id;
		return m;
	} catch (e) {
		console.error('buildAccountNameMap error:', e);
		return {};
	}
}

// 由 API 密钥配置构建 id → 密钥名称 映射，供最近请求日志显示内部密钥名称
async function buildKeyNameMap(env) {
	try {
		const keys = await getApiKeys(env);
		const m = {};
		for (const k of keys || []) {
			if (k && k.id) m[k.id] = k.name || k.id;
		}
		return m;
	} catch (e) {
		console.error('buildKeyNameMap error:', e);
		return {};
	}
}

// 统一记录 API 请求的完整日志信息
async function logApiUsage(env, options) {
	const {
		keyId, keyName, model, cfModel, promptTokens, completionTokens,
		accountId, accountName, endpoint, statusCode, durationMs, success, errorType
	} = options;
	try {
		const estimatedNeurons = await estimateNeurons(env, cfModel, promptTokens, completionTokens, options.isExternal);
		const now = new Date();
		const dateStr = now.toISOString().split('T')[0]; // YYYY-MM-DD
		const requestTime = now.getTime();

		// ====== 写入：单条事件记录（每条 API 请求 = usage_logs 一行，永久保留）======
		const errorTypeVal = success ? '' : (errorType || '');

		// 单条事件写入 usage_logs（永久保留，不按日期/维度预聚成多张表）。
		// 精简行宽：不再快照 key_name/account_name（读取时按 key_id/account_id 映射最新名称），
		// endpoint/error_type 并入 meta JSON。密钥/账号/模型/最近日志等仍通过 GROUP BY 聚合推导。
		const meta = JSON.stringify({ endpoint: endpoint || '', error_type: errorTypeVal });
		await env.DB.prepare(
			'INSERT INTO usage_logs (log_date, key_id, account_id, model, success, neurons, prompt_tokens, completion_tokens, duration_ms, meta, created_at) ' +
			'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
		).bind(
			dateStr, keyId || '', accountId || '', model,
			success ? 1 : 0, estimatedNeurons, promptTokens, completionTokens,
			durationMs || 0, meta, requestTime
		).run();

		// ====== 第4步：检查外部服务商每日限额，超限则自动禁用 ======
		if (accountId) {
			try {
				const providers = await getExternalProviders(env);
				const provider = providers.find(p => p.id === accountId);
				if (provider && (provider.dailyNeuronLimit || 0) > 0) {
					const accRow = await env.DB.prepare(
						'SELECT COALESCE(SUM(neurons), 0) as total_neurons FROM usage_logs WHERE account_id = ? AND log_date = ?'
					).bind(accountId, dateStr).first();
					const todayNeurons = accRow?.total_neurons || 0;
					if (todayNeurons >= provider.dailyNeuronLimit) {
						provider.status = 'inactive';
						await saveExternalProviders(env, providers);
					}
				}
			} catch (e) {
				console.error('Auto-disable provider check failed:', e);
			}
		}

		// ====== 第5步：异步更新密钥的 lastUsedAt（仅成功请求时，带节流防抖） ======
		if (keyId && success) {
			try {
				const now = Date.now();
				if (now - (lastUsedAtThrottle.get(keyId) || 0) >= LAST_USED_AT_THROTTLE_MS) {
					lastUsedAtThrottle.set(keyId, now);
					const apiKeys = await getApiKeys(env);
					const matched = apiKeys.find(k => k.id === keyId);
					if (matched) {
						matched.lastUsedAt = new Date(now).toISOString();
						await saveApiKeys(env, apiKeys);
					}
				}
			} catch (e) {
				// 静默失败
			}
		}
	} catch (e) {
		console.error('logApiUsage error:', e);
		// 静默失败，不影响主流程
	}
}

// 轻量维护：清理过期的代理限流记录（usage_logs 永久保留，不再清理）
async function cleanupOldLogs(env) {
	try {
		const now = Date.now();
		// 清理 rate_limits 表 scope='proxy' 的滑动窗口记录，超过 1 小时的无意义，防止表无限累积
		await env.DB.prepare("DELETE FROM rate_limits WHERE scope = 'proxy' AND updated_at < ?")
			.bind(now - 3600000).run();
	} catch (e) {
		console.error('cleanupOldLogs error:', e);
	}
}

// 按 (日期, 模型) 聚合 usage_logs（模型性能统计口径）
// 与最近请求日志同口径：请求数/成功/失败均按明细条数计（合并行算 1 条，不还原合并前的请求数），
// 神经元/token/耗时仍为精确求和。
async function getModelStatsDaily(env, startDate, endDate) {
	const rows = await env.DB.prepare(
		'SELECT log_date, model, ' +
		'COUNT(*) as requests, ' +
		'SUM(CASE WHEN json_extract(meta, \'$.merged\') = 1 THEN (CASE WHEN success > 0 THEN 1 ELSE 0 END) ELSE success END) as success_count, ' +
		'SUM(CASE WHEN json_extract(meta, \'$.merged\') = 1 THEN (CASE WHEN success > 0 THEN 0 ELSE 1 END) ELSE (CASE WHEN success = 0 THEN 1 ELSE 0 END) END) as error_count, ' +
		'SUM(duration_ms) as total_duration_ms, SUM(neurons) as total_neurons, SUM(prompt_tokens) as total_prompt_tokens, SUM(completion_tokens) as total_completion_tokens ' +
		'FROM usage_logs WHERE log_date >= ? AND log_date <= ? GROUP BY log_date, model ORDER BY log_date ASC, requests DESC'
	).bind(startDate, endDate).all();
	return (rows.results || []).map(r => ({
		...r,
		avg_duration_ms: r.requests > 0 ? Math.round((r.total_duration_ms || 0) / r.requests) : 0
	}));
}

// 最近请求日志：读取近期事件，按 (日期, 密钥) 聚合，重建 models/endpoints/error_types/request_times 供详情弹窗使用
async function getRecentRequestLogs(env, limit) {
	const recent = await env.DB.prepare(
		'SELECT log_date, key_id, account_id, model, success, meta, neurons, prompt_tokens, completion_tokens, duration_ms, created_at ' +
		'FROM usage_logs ORDER BY created_at DESC LIMIT ?'
	).bind(limit).all();
	const accountNames = await buildAccountNameMap(env);
	const keyNames = await buildKeyNameMap(env);
	const groups = {};
	const order = [];
	for (const e of recent.results || []) {
		const gk = e.log_date + '|' + e.key_id;
		const { endpoint, error_type } = parseMeta(e.meta);
		if (!groups[gk]) {
			groups[gk] = {
				log_date: e.log_date,
				key_id: e.key_id,
				key_name: e.key_id ? (keyNames[e.key_id] || e.key_id) : '', // 显示内部密钥名称（如“测试”），无名称则回退为 key_id
				requests: 0, success_count: 0, fail_count: 0,
				total_prompt_tokens: 0, total_completion_tokens: 0, total_duration_ms: 0,
				_models: [], _endpoints: [], _error_types: [], _times: []
			};
			order.push(groups[gk]);
		}
		const g = groups[gk];
		g.requests++;
		if (e.success) g.success_count++; else g.fail_count++;
		g.total_prompt_tokens += e.prompt_tokens || 0;
		g.total_completion_tokens += e.completion_tokens || 0;
		g.total_duration_ms += e.duration_ms || 0;
		if (e.model && !g._models.includes(e.model)) g._models.push(e.model);
		if (endpoint && !g._endpoints.includes(endpoint)) g._endpoints.push(endpoint);
		if (error_type && !g._error_types.includes(error_type)) g._error_types.push(error_type);
		g._times.push({
			time: e.created_at, account: e.account_id ? (accountNames[e.account_id] || e.account_id) : '', model: e.model,
			neurons: e.neurons, prompt_tokens: e.prompt_tokens, completion_tokens: e.completion_tokens,
			duration_ms: e.duration_ms || 0, error_type: error_type || ''
		});
	}
	const rows = order.map(g => ({
		log_date: g.log_date,
		key_id: g.key_id,
		key_name: g.key_name,
		requests: g.requests,
		success_count: g.success_count,
		fail_count: g.fail_count,
		total_prompt_tokens: g.total_prompt_tokens,
		total_completion_tokens: g.total_completion_tokens,
		total_duration_ms: g.total_duration_ms,
		models: JSON.stringify(g._models),
		endpoints: JSON.stringify(g._endpoints),
		error_types: JSON.stringify(g._error_types),
		request_times: JSON.stringify(g._times)
	})).sort((a, b) => a.log_date === b.log_date ? b.requests - a.requests : (a.log_date < b.log_date ? 1 : -1));
	const totalRow = await env.DB.prepare('SELECT COUNT(DISTINCT log_date || \'|\' || key_id) as total FROM usage_logs').first();
	return { rows: rows.slice(0, limit), total: totalRow?.total || 0 };
}

// ----------------------------------------------------
// OpenAI 兼容代理接口（/v1/）的处理函数
// ----------------------------------------------------
async function handleV1Proxy(request, env, ctx) {
	const url = new URL(request.url);

	// 0. WebSocket 请求处理
	if (request.headers.get('Upgrade') === 'websocket') {
		return await handleWebSocketRequest(request, env, ctx);
	}

	// 1. 校验调用密钥（API Key）
	const authInfo = await checkProxyAuth(request, env);
	if (!authInfo) {
		// /v1/messages 返回 Anthropic 格式错误，其他路径返回 OpenAI 格式
		if (url.pathname === '/v1/messages') {
			return new Response(JSON.stringify({
				type: 'error',
				error: {
					type: 'authentication_error',
					message: 'Invalid x-api-key or Authorization header.'
				}
			}), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}
		return new Response(JSON.stringify({
			error: {
				message: "Incorrect or missing API key. Configure keys in the dashboard.",
				type: "invalid_request_error",
				param: null,
				code: "invalid_api_key"
			}
		}), { status: 401, headers: { 'Content-Type': 'application/json' } });
	}

	// 1.3 代理接口请求频率限制（基于 IP）
	// 使用 rate_limits 表 scope='proxy' 的滑动窗口（窗口 1 分钟，最多 60 次/分钟）。
	// 原子 upsert + RETURNING 一步完成「窗口重置/累加 + 读取计数」，每请求只需 1 次 D1 查询，
	// 同时消除「先查再改」的并发竞态（两个请求同时读到 59 都放行）。
	// 注意：GET /v1/models 豁免限流，避免客户端轮询模型列表时误触 429。
	const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
	const now = Date.now();
	const isModelListRequest = url.pathname === '/v1/models' && request.method === 'GET';
	// 1.5 检查 API 密钥的每日神经元消耗限制（与限流互不依赖，并行执行省一次串行等待）
	const needsDailyCheck = !!(authInfo && authInfo.keyId && (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/completions' || url.pathname === '/v1/messages' || url.pathname === '/v1/embeddings'));
	const [proxyRateRow, dailyLimitCheck] = await Promise.all([
		isModelListRequest ? Promise.resolve(null) : env.DB.prepare(
			'INSERT INTO rate_limits (scope, ip, count, window_start, updated_at) ' +
			"VALUES ('proxy', ?, 1, ?, ?) " +
			'ON CONFLICT(scope, ip) DO UPDATE SET ' +
			'count = CASE WHEN ? - window_start <= ? THEN count + 1 ELSE 1 END, ' +
			'window_start = CASE WHEN ? - window_start <= ? THEN window_start ELSE ? END, ' +
			'updated_at = excluded.updated_at ' +
			'RETURNING count'
		).bind(clientIp, now, now, now, PROXY_RATE_LIMIT_WINDOW_MS, now, PROXY_RATE_LIMIT_WINDOW_MS, now).first(),
		needsDailyCheck ? checkKeyDailyNeuronLimit(env, authInfo.keyId, authInfo.dailyNeuronLimit) : Promise.resolve(null)
	]);
	const count = proxyRateRow ? proxyRateRow.count : 1;
	if (count > PROXY_RATE_LIMIT_MAX) {
		return new Response(JSON.stringify({
			error: { message: "Too many requests. Please try again later.", type: "rate_limit_error", code: "rate_limit_exceeded" }
		}), { status: 429, headers: { 'Content-Type': 'application/json' } });
	}
	if (dailyLimitCheck) return dailyLimitCheck;

	// 2. 获取模型列表接口（/v1/models）
	// 加 no-store 禁止客户端 / CDN 缓存，保证预设或自定义模型变更后立即反映到模型列表
	// 列出目录内全部模型（默认启用；显式禁用的不列出）
	if (url.pathname === '/v1/models' && request.method === 'GET') {
		let combinedMap, enabledModels, catalog;
		try {
			[catalog, combinedMap, enabledModels] = await Promise.all([
				getModelCatalog(env),
				getCombinedModelMap(env),
				getEnabledModels(env)
			]);
		} catch (e) {
			// 目录未就绪（账号管理中无可用账号，或 CF API 不可达）
			return new Response(JSON.stringify({
				error: {
					message: 'Model catalog unavailable: ' + (e.message || String(e)),
					type: 'catalog_unavailable'
				}
			}), { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
		}

		const modelData = (catalog && catalog.modelData) || {};
		const catalogPaths = (catalog && catalog.byPath) || {};

		// 标准 OpenAI /v1/models 结构：字段严格遵循规范，
		// 目录里的补充信息（上下文窗口、定价、任务类型）放入 OpenAI 允许的扩展位。
		const data = [];
		const seen = new Set();

		for (const [id, path] of Object.entries(combinedMap)) {
			if (seen.has(path)) continue;
			// 仅暴露 Cloudflare 目录内的模型；自定义映射到外部模型的由外部服务商负责
			if (!catalogPaths[path] && !modelData[path]) continue;
			if (!isModelEnabled(enabledModels, path, modelData)) continue;
			seen.add(path);

			const meta = modelData[path] || {};
			const isTextGen = meta.task === 'Text Generation';

			const entry = {
				id,
				object: 'model',
				created: Math.floor((catalog.fetchedAt || Date.now()) / 1000),
				owned_by: splitCfPath(path).author || 'cloudflare',
			};

			// 非标准扩展字段：不破坏标准客户端解析，仅作为附加信息
			entry.context_window = meta.contextWindow || null;
			entry.task = meta.task || null;
			entry.pricing = meta.pricing || null;
			entry.supports_chat = isTextGen;

			data.push(entry);
		}

		// 稳定排序，便于客户端 diff 与人类查看
		data.sort((a, b) => a.id.localeCompare(b.id));

		return new Response(JSON.stringify({
			object: 'list',
			data
		}), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
	}

	// 3. 对话补全 / 文本补全 接口
	if ((url.pathname === '/v1/chat/completions' || url.pathname === '/v1/completions') && request.method === 'POST') {
		return handleCompletions(request, env, ctx, url.pathname, authInfo);
	}

	// 4. Anthropic Messages API 接口（/v1/messages）
	if (url.pathname === '/v1/messages' && request.method === 'POST') {
		return handleMessages(request, env, ctx, authInfo);
	}

	// 向量嵌入接口
	if (url.pathname === '/v1/embeddings' && request.method === 'POST') {
		return handleEmbeddings(request, env, ctx, authInfo);
	}

	return new Response(JSON.stringify({
		error: { message: `Path not found: ${url.pathname}`, type: "invalid_request_error" }
	}), { status: 404, headers: { 'Content-Type': 'application/json' } });
}

// ----------------------------------------------------
// 检查 API 密钥的每日神经元消耗是否超过限制
// 返回 null 表示允许继续，返回 Response 表示已被限流
// ----------------------------------------------------
async function checkKeyDailyNeuronLimit(env, keyId, dailyNeuronLimit) {
	if (!keyId || dailyNeuronLimit <= 0) return null; // 无限制
	const todayUTC = new Date();
	todayUTC.setUTCHours(0, 0, 0, 0);
	const dateStr = todayUTC.toISOString().split('T')[0];

	try {
		const row = await env.DB.prepare(
			'SELECT COALESCE(SUM(neurons), 0) as neurons FROM usage_logs WHERE log_date = ? AND key_id = ?'
		).bind(dateStr, keyId).first();

		const todayNeurons = row ? (row.neurons || 0) : 0;
		if (todayNeurons >= dailyNeuronLimit) {
			return new Response(JSON.stringify({
				error: {
					message: `Daily neuron limit exceeded. Today: ${todayNeurons.toLocaleString()}, Limit: ${dailyNeuronLimit.toLocaleString()}. Please wait until tomorrow or upgrade your key.`,
					type: "insufficient_quota",
					code: "daily_neuron_limit_exceeded"
				}
			}), { status: 429, headers: { 'Content-Type': 'application/json' } });
		}
		return null; // 未超限
	} catch (e) {
		console.error('checkKeyDailyNeuronLimit error:', e);
		return new Response(JSON.stringify({
			error: {
				message: "Quota check temporarily unavailable. Please retry later.",
				type: "server_error",
				code: "quota_check_failed"
			}
		}), { status: 503, headers: { 'Content-Type': 'application/json' } });
	}
}

// ----------------------------------------------------
// 组装后端池（AI Binding + CF 账号 + 外部服务商，全部混池）
// 所有后端统一按优先级升序排序（数字越小越优先），同优先级随机打乱，
// 失败时按顺序自动切换到下一个后端。
// 返回按优先级排好的后端列表及诊断信息。
// ----------------------------------------------------
async function buildBackendPool(env, modelLookupKey, providerIdsFilter) {
	// AI Binding 作为内建后端
	let bindingBackend = [];
	if (env.AI) {
		const bindingConfig = await getBindingConfig(env);
		if (bindingConfig.enabled !== false) {
			bindingBackend = [{
				_type: 'ai-binding',
				id: 'ai-binding',
				name: 'AI Binding',
				priority: bindingConfig.priority || 0
			}];
		}
	}

	// Cloudflare 账号
	let activeAccounts = [];
	try {
		const accounts = await getAccounts(env);
		activeAccounts = (Array.isArray(accounts) ? accounts : [])
			.filter(a => a.status === 'active')
			.map(a => ({
				_type: 'cloudflare',
				id: a.id,
				name: a.name || a.accountId,
				accountId: a.accountId,
				apiToken: a.apiToken,
				priority: a.priority || 0
			}));
	} catch (e) { /* 账号获取失败时忽略，继续尝试其他后端 */ }

	// 外部服务商（有当前模型映射的活跃服务商，含每日限额检查）
	let externalProviders = [];
	try {
		externalProviders = await getExternalProviders(env);
	} catch (e) { /* 忽略外部服务商获取失败 */ }
	const { activeProviders } = await filterActiveProvidersByLimit(externalProviders, modelLookupKey, env);

	// 全部后端（AI Binding + CF 账号 + 外部服务商）混池，
	// 统一由下方 priority 升序排序决定先后（数字小优先），
	// 失败时按顺序自动切换到下一个后端。
	let backends = [...bindingBackend, ...activeAccounts, ...activeProviders];

	// 如果密钥指定了服务商，只保留匹配的后端
	if (providerIdsFilter && providerIdsFilter.length > 0) {
		backends = backends.filter(b => providerIdsFilter.includes(b.id));
	}

	// 按优先级升序排列（数字越小越优先），同优先级下随机打乱
	const priorityGroups = {};
	for (const b of backends) {
		const p = b.priority || 0;
		if (!priorityGroups[p]) priorityGroups[p] = [];
		priorityGroups[p].push(b);
	}
	const shuffledBackends = Object.keys(priorityGroups)
		.sort((a, b) => a - b)
		.flatMap(p => priorityGroups[p].sort(() => Math.random() - 0.5));

	return { backends: shuffledBackends, activeAccounts, activeProviders, externalProviders };
}

// 将 SSE 文本聚合为 OpenAI Chat Completions 完整 JSON。
// 用于兼容部分服务商忽略 stream:false 仍返回 SSE 的情况，
// 避免客户端把「JSON + 流」混杂体当纯 JSON 解析而报错（如 position 164 line 2 column 1）。
function aggregateSSEToChatCompletion(text, model) {
	let id = 'chatcmpl-' + Date.now();
	let created = Math.floor(Date.now() / 1000);
	let content = '';
	let finishReason = 'stop';
	let promptTokens = 0, completionTokens = 0, totalTokens = 0;
	const lines = text.split(/\r?\n/);
	for (const line of lines) {
		if (!line.startsWith('data: ')) continue; // 跳过非 data 行（含前导 JSON 混杂）
		const data = line.slice(6).trim();
		if (!data || data === '[DONE]') continue;
		try {
			const obj = JSON.parse(data);
			if (obj.id) id = obj.id;
			if (obj.created) created = obj.created;
			if (obj.choices && obj.choices[0]) {
				const choice = obj.choices[0];
				if (choice.delta && choice.delta.content) content += choice.delta.content;
				if (choice.message && typeof choice.message.content === 'string') content += choice.message.content;
				if (choice.finish_reason) finishReason = choice.finish_reason;
			}
			if (obj.usage) {
				promptTokens = obj.usage.prompt_tokens || 0;
				completionTokens = obj.usage.completion_tokens || 0;
				totalTokens = obj.usage.total_tokens || 0;
			}
		} catch (e) { /* 跳过无效 JSON 行 */ }
	}
	return {
		id, object: 'chat.completion', created, model,
		choices: [{
			index: 0,
			message: { role: 'assistant', content },
			logprobs: null,
			finish_reason: finishReason
		}],
		usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens }
	};
}

// ----------------------------------------------------
// 可复用的核心 API 调用函数
// 将 OpenAI Chat Completions 格式的请求发送到 Cloudflare AI 网关，
// 支持多账号负载均衡和故障自动切换。
// 返回格式：{ success: true, data: cfJson } 或 { success: false, error: "..." }
// ----------------------------------------------------
async function callOpenAICompatibleAPI(cfPayload, env, stream, originalModel, providerIdsFilter) {
	// 上游 fetch 超时：必须小于 Cloudflare 免费版 30s 墙钟上限，
	// 否则上游迟迟不返回首字节时，Worker 会先被平台以 503 掐断（对客户端不可见、不可诊断）。
	// 25s 内拿不到响应头 → 主动 abort → 返回明确 502 并让池子尝试下一个后端。
	// （付费版 5 分钟墙钟不在此列，但上游 25s 内不发首字节本身已属异常，快速失败更合理。）
	const FETCH_TIMEOUT_MS = 25000;
	// 外部服务商 max_tokens 安全上限：客户端常传 1000000 这类超大值，触发服务商 400
	// （如 DeepSeek 合法范围 [1, 393216]）。统一压到 128K，对所有 OpenAI 兼容服务商都安全。
	const MAX_EXTERNAL_MAX_TOKENS = 131072;
	let lastError = null;
	const cfModel = cfPayload.model;
	const modelLookupKey = originalModel || cfModel; // 模型映射用用户原始模型名查

	// 组装后端池（AI Binding + CF 账号 + 外部服务商，含优先级排序与随机打乱）
	const { backends: allBackends, activeAccounts, activeProviders, externalProviders } = await buildBackendPool(env, modelLookupKey, providerIdsFilter);

	if (allBackends.length === 0) {
		if (providerIdsFilter && providerIdsFilter.length > 0) {
			// 密钥限制到特定服务商，但所选服务商均未配置该模型 / 已停用 / 达到每日限额
			return {
				success: false,
				error: `No active backend available. This API key is restricted to provider(s): ${providerIdsFilter.join(', ')}. None of them currently serve model "${modelLookupKey}" (check model mapping, provider status or daily limit).`,
				_diag: { modelLookupKey, providerIdsFilter }
			};
		}
		return { success: false, error: "No active backend available (no AI Binding, no Cloudflare accounts or external providers configured for this model)." };
	}

	for (const backend of allBackends) {
		if (backend._type === 'cloudflare') {
			// ======== Cloudflare 账号 ========
			// 按模型上下文窗口计算安全的 max_tokens：CF 限制 input + max_tokens ≤ 上下文窗口，
			// 超了会直接报"输入超长"。未传时给合理默认值（≤4096 且不超出剩余预算），
			// 保证长上下文可用，同时避免模型默认 256 输出被截断。
			// 用本地副本而非直接改 cfPayload，避免 CF 的上下文钳制污染后续外部服务商
			const cfRequestPayload = { ...cfPayload };
			// CF 端点通常不接受数组 content，发之前归一化为字符串（外部池不需要，省 CPU）
			// 同时规范化消息顺序：system 必须置顶且唯一，否则部分模型直接报
			// "System message must be at the beginning"
			if (cfRequestPayload.messages) {
				cfRequestPayload.messages = normalizeMessageOrder(
					normalizeMessageContent(cfRequestPayload.messages)
				);
			}
			cfRequestPayload.max_tokens = await resolveMaxTokens(env, cfModel, cfRequestPayload.messages, cfRequestPayload.max_tokens);
			try {
				const t0 = Date.now();
				const controller = new AbortController();
				const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
				const cfResponse = await fetch(
						`https://api.cloudflare.com/client/v4/accounts/${backend.accountId}/ai/v1/chat/completions`,
						{
							method: 'POST',
							headers: {
								'Authorization': `Bearer ${backend.apiToken}`,
								'Content-Type': 'application/json',
							},
							body: JSON.stringify(cfRequestPayload),
							signal: controller.signal,
							cf: { streaming: true },
						}
					);
				clearTimeout(timeoutId);

				if (cfResponse.ok) {
					if (stream) {
						// CF 流式响应中 delta.content 可能是数字，需要清洗后转发
						return { success: true, stream: sanitizeOpenAIStream(cfResponse.body), accountId: backend.accountId, accountName: backend.name || backend.accountId, durationMs: Date.now() - t0 };
					} else {
						const cfJson = await cfResponse.json();
						// 检查响应体中是否有错误信息（Cloudflare 有时返回 200 但 body 含 error）
						if (cfJson && cfJson.error) {
							const errorMsg = typeof cfJson.error === 'string' ? cfJson.error : (cfJson.error.message || JSON.stringify(cfJson.error));
							lastError = `[${backend.name || backend.accountId}] CF API returned error in body: ${errorMsg}`;
						} else {
							return { success: true, data: cfJson, accountId: backend.accountId, accountName: backend.name || backend.accountId, durationMs: Date.now() - t0 };
						}
					}
				} else {
					const errorText = await cfResponse.text();
					lastError = `[${backend.name || backend.accountId}] CF API returned ${cfResponse.status}: ${errorText}`;

					// 5xx 回退到 REST API
					if (cfResponse.status >= 500 && cfResponse.status < 600) {
						const model = cfRequestPayload.model;
						const restPayload = { ...cfRequestPayload };
						delete restPayload.model;

						try {
							const t0r = Date.now();
							const controller2 = new AbortController();
							const timeoutId2 = setTimeout(() => controller2.abort(), FETCH_TIMEOUT_MS);
							const restResponse = await fetch(
								`https://api.cloudflare.com/client/v4/accounts/${backend.accountId}/ai/run/${model}`,
								{
									method: 'POST',
									headers: {
										'Authorization': `Bearer ${backend.apiToken}`,
										'Content-Type': 'application/json',
									},
									body: JSON.stringify(restPayload),
									signal: controller2.signal,
									cf: { streaming: true },
								}
							);
							clearTimeout(timeoutId2);

							if (restResponse.ok) {
								if (stream) {
									const convertedStream = restStreamToOpenAIStream(restResponse.body, model);
									return { success: true, stream: convertedStream, accountId: backend.accountId, accountName: backend.name || backend.accountId, durationMs: Date.now() - t0r };
								} else {
									const restJson = await restResponse.json();
									if (restJson.success) {
										const openaiData = restToOpenAIResponse(restJson, model);
										return { success: true, data: openaiData, accountId: backend.accountId, accountName: backend.name || backend.accountId, durationMs: Date.now() - t0r };
									} else {
										lastError += ` | REST API failed: ${JSON.stringify(restJson.errors)}`;
									}
								}
							} else {
								const restErrorText = await restResponse.text();
								lastError += ` | REST API returned ${restResponse.status}: ${restErrorText}`;
							}
						} catch (e) {
							lastError += ` | REST API error: ${e.message}`;
						}
					}
				}
			} catch (e) {
				if (e.name === 'AbortError') {
					lastError = `[${backend.name || backend.accountId}] Timeout after ${FETCH_TIMEOUT_MS / 1000}s`;
				} else {
					lastError = `[${backend.name || backend.accountId}] Connection error: ${e.message}`;
				}
			}
		} else if (backend._type === 'ai-binding') {
			// ======== AI Binding（内建 Workers AI 绑定）========
			// 强制非流式 + 清理输入字段（Binding 不接受 frequency_penalty 等扩展字段）
			try {
				// 只保留 Binding 接受的字段（与 REST 路径一致的透传字段集；Binding 失败会自动降级到下一个后端）
				const allowedFields = ['messages', 'max_tokens', 'temperature', 'top_p', 'top_k', 'seed', 'stop', 'frequency_penalty', 'presence_penalty', 'n', 'logprobs', 'top_logprobs', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'user', 'reasoning_effort', 'metadata'];
				const bindingPayload = {};
				for (const key of allowedFields) {
					if (cfPayload[key] !== undefined) bindingPayload[key] = cfPayload[key];
				}
				// 同样按上下文窗口计算安全的 max_tokens，保证不超窗口且默认输出不被截断
				// Binding 不接受数组 content，发之前归一化为字符串（外部池不需要，省 CPU）
				// 同样需要规范化消息顺序（system 置顶且唯一）
				if (bindingPayload.messages) {
					bindingPayload.messages = normalizeMessageOrder(
						normalizeMessageContent(bindingPayload.messages)
					);
				}
				bindingPayload.max_tokens = await resolveMaxTokens(env, cfModel, bindingPayload.messages, bindingPayload.max_tokens);
				if (Object.keys(bindingPayload).length === 0) {
					bindingPayload.messages = cfPayload.messages || [];
				}
				const t0 = Date.now();
				const aiResult = await env.AI.run(cfModel, bindingPayload);
				const elapsedMs = Date.now() - t0;
				// 检查 Binding 是否返回了错误信息
				if (aiResult && aiResult.error) {
					const errorMsg = typeof aiResult.error === 'string' ? aiResult.error : (aiResult.error.message || JSON.stringify(aiResult.error));
					lastError = `[AI Binding] returned error: ${errorMsg}`;
				} else if (aiResult) {
					// Binding 返回完整的 OpenAI 兼容格式，提取并过滤掉内部字段
					const choice = (aiResult.choices || [])[0] || {};
					const msg = choice.message || {};
					const content = msg.content || '';
					const role = msg.role || 'assistant';
					const finishReason = choice.finish_reason || 'stop';
					const usage = aiResult.usage || {};

					const openaiData = {
						id: aiResult.id || ('chatcmpl-' + Date.now()),
						object: 'chat.completion',
						created: aiResult.created || Math.floor(Date.now() / 1000),
						model: cfModel,
						choices: [{
							index: 0,
							message: { role, content },
							finish_reason: finishReason,
							logprobs: null
						}],
						usage: {
							prompt_tokens: usage.prompt_tokens || 0,
							completion_tokens: usage.completion_tokens || 0,
							total_tokens: usage.total_tokens || 0
						}
					};
					// 如果客户端需要流式，把完整响应转成标准 SSE
					if (stream) {
						const encoder = new TextEncoder();
						const id = openaiData.id;
						const created = openaiData.created;
						const chunks = [
							`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: cfModel, choices: [{ index: 0, delta: { role, content }, finish_reason: null }] })}\n\n`,
							`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: cfModel, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: openaiData.usage.prompt_tokens, completion_tokens: openaiData.usage.completion_tokens, total_tokens: openaiData.usage.total_tokens } })}\n\n`,
							'data: [DONE]\n\n'
						];
						const sseStream = new ReadableStream({
							start(controller) {
								chunks.forEach(c => controller.enqueue(encoder.encode(c)));
								controller.close();
							}
						});
						return { success: true, stream: sseStream, accountId: 'ai-binding', accountName: 'AI Binding', durationMs: elapsedMs };
					}
					return { success: true, data: openaiData, accountId: 'ai-binding', accountName: 'AI Binding', durationMs: elapsedMs };
				} else {
					lastError = `[AI Binding] returned empty result`;
				}
			} catch (e) {
				lastError = `[AI Binding] Error: ${e.message}`;
			}
		} else if (backend._type === 'external') {
			// ======== 外部 OpenAI 兼容服务商 ========
			const payload = { ...cfPayload, model: backend.mappedModel };
			// 钳制 max_tokens：外部服务商对越界值直接 400（如 DeepSeek 合法范围 [1, 393216]）。
			// 超大值 → 压到安全上限；0/负/非数字 → 删除，让服务商使用默认值。
			if (payload.max_tokens !== undefined) {
				const mt = Number(payload.max_tokens);
				if (!Number.isFinite(mt) || mt <= 0) {
					delete payload.max_tokens;
				} else if (mt > MAX_EXTERNAL_MAX_TOKENS) {
					payload.max_tokens = MAX_EXTERNAL_MAX_TOKENS;
				}
			}
			const baseUrl = backend.baseUrl.replace(/\/+$/, ''); // 去掉尾部斜杠
			const apiEndpoint = `${baseUrl}/chat/completions`;

			try {
				const t0 = Date.now();
				const controller = new AbortController();
				const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
				const response = await fetch(apiEndpoint, {
					method: 'POST',
					headers: {
						'Authorization': `Bearer ${backend.apiKey}`,
						'Content-Type': 'application/json',
					},
					body: JSON.stringify(payload),
					signal: controller.signal,
					cf: { streaming: true },
				});
				clearTimeout(timeoutId);

				if (response.ok) {
					if (stream) {
						return { success: true, stream: response.body, accountId: backend.id, accountName: backend.name, durationMs: Date.now() - t0, isExternal: true };
					} else {
						// 部分服务商忽略 stream:false 仍返回 SSE：先尝试 JSON.parse，
						// 失败则按 SSE 聚合为完整 JSON，避免客户端收到「JSON+流」混杂体报解析错误。
						const rawText = await response.text();
						let json;
						try {
							json = JSON.parse(rawText);
						} catch (e) {
							json = aggregateSSEToChatCompletion(rawText, backend.mappedModel);
						}
						// 检查响应体中是否有错误信息（部分 API 返回 200 但 body 含 error）
						if (json && json.error) {
							const errorMsg = typeof json.error === 'string' ? json.error : (json.error.message || JSON.stringify(json.error));
							lastError = `[${backend.name}] External API returned error in body: ${errorMsg}`;
						} else {
							return { success: true, data: json, accountId: backend.id, accountName: backend.name, durationMs: Date.now() - t0, isExternal: true };
						}
					}
				} else {
					const errorText = await response.text();
					lastError = `[${backend.name}] External API returned ${response.status}: ${errorText}`;
				}
			} catch (e) {
				if (e.name === 'AbortError') {
					lastError = `[${backend.name}] Timeout after ${FETCH_TIMEOUT_MS / 1000}s`;
				} else {
					lastError = `[${backend.name}] Connection error: ${e.message}`;
				}
			}
		}
	}

	return {
		success: false,
		error: `All backends failed. Last error: ${lastError}`,
		_diag: {
			accountsInPool: activeAccounts.length,
			providersInPool: activeProviders.length,
			totalBackends: allBackends.length,
			providersFound: externalProviders.length,
			modelLookupKey,
			shuffledOrder: allBackends.map(b => `${b._type}:${b.name || b.id}`)
		}
	};
}

// 将 CF REST API 的响应转换为 OpenAI 兼容格式
function restToOpenAIResponse(restJson, model) {
	const responseText = restJson.result?.response || '';
	const usage = restJson.result?.usage || {};

	return {
		id: 'chatcmpl-' + Date.now(),
		object: 'chat.completion',
		created: Math.floor(Date.now() / 1000),
		model: model,
		choices: [{
			index: 0,
			message: {
				role: 'assistant',
				content: responseText
			},
			finish_reason: 'stop'
		}],
		usage: {
			prompt_tokens: usage.prompt_tokens || 0,
			completion_tokens: usage.completion_tokens || 0,
			total_tokens: usage.total_tokens || 0
		}
	};
}

// 将 CF REST API 的流式 SSE 转换为 OpenAI SSE 格式
function restStreamToOpenAIStream(restBody, model) {
	const { readable, writable } = new TransformStream();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	let buffer = '';
	let isFirstChunk = true;

	(async () => {
		try {
			const reader = restBody.getReader();
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;

				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split('\n');
				buffer = lines.pop() || '';

				for (const line of lines) {
					if (line.startsWith('data: ')) {
						const data = line.slice(6).trim();
						if (data === '[DONE]') {
							await writer.write(encoder.encode('data: [DONE]\n\n'));
							continue;
						}
						try {
							const parsed = JSON.parse(data);
							// CF 流式事件的 response 可能是数字（token id），统一转成字符串
							const raw = parsed.response;
							const content = raw === null || raw === undefined ? '' : String(raw);
							const openaiChunk = {
								id: 'chatcmpl-' + Date.now(),
								object: 'chat.completion.chunk',
								created: Math.floor(Date.now() / 1000),
								model: model,
								choices: [{
									index: 0,
									delta: isFirstChunk ? { role: 'assistant', content } : { content },
									finish_reason: null
								}]
							};
							isFirstChunk = false;
							await writer.write(encoder.encode('data: ' + JSON.stringify(openaiChunk) + '\n\n'));
						} catch (e) {
							// 跳过无效 JSON
						}
					}
				}
			}

			// 发送结束标记
			const finalChunk = {
				id: 'chatcmpl-' + Date.now(),
				object: 'chat.completion.chunk',
				created: Math.floor(Date.now() / 1000),
				model: model,
				choices: [{
					index: 0,
					delta: {},
					finish_reason: 'stop'
				}]
			};
			await writer.write(encoder.encode('data: ' + JSON.stringify(finalChunk) + '\n\n'));
			await writer.write(encoder.encode('data: [DONE]\n\n'));
		} catch (e) {
			console.error('Stream conversion error:', e);
		} finally {
			await writer.close();
		}
	})();

	return readable;
}

// 清洗 CF /ai/v1/chat/completions 流式响应为严格 OpenAI 兼容格式：
// 1. CF 部分模型（如 llama-3.2-3b）流式时 delta.content 是数字 token，
//    直接透传会导致客户端（如 Cursor Custom OpenAI）类型校验报错，需统一转成字符串。
// 2. 部分上游不发 finish_reason 或 [DONE]，OpenAI SDK 的 .complete() 会抛
//    "Stream ended without finish_reason"，这里补发标准收尾 chunk + [DONE]。
function sanitizeOpenAIStream(rawBody) {
	const { readable, writable } = new TransformStream();
	const writer = writable.getWriter();
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	let sawFinishReason = false;  // 是否收到过非 null 的 finish_reason
	let sawDone = false;          // 是否收到过 [DONE]
	let lastId = null;            // 复用上游 id，保证收尾 chunk 与前面一致
	let lastCreated = null;
	let lastModel = null;

	// 处理单行：把 delta.content 强制转为字符串后原样输出
	function emitLine(line) {
		if (!line.startsWith('data:')) return encoder.encode(line + '\n');
		const data = line.startsWith('data: ') ? line.slice(6).trim() : line.slice(5).trim();
		if (!data) return encoder.encode(line + '\n');
		if (data === '[DONE]') {
			sawDone = true;
			return encoder.encode('data: [DONE]\n\n');
		}
		try {
			const parsed = JSON.parse(data);
			if (parsed.id) lastId = parsed.id;
			if (parsed.created) lastCreated = parsed.created;
			if (parsed.model) lastModel = parsed.model;
			if (Array.isArray(parsed.choices)) {
				for (const ch of parsed.choices) {
					if (ch && ch.finish_reason) sawFinishReason = true;
					if (ch && ch.delta && ch.delta.content != null && typeof ch.delta.content !== 'string') {
						ch.delta.content = String(ch.delta.content);
					}
				}
			}
			return encoder.encode('data: ' + JSON.stringify(parsed) + '\n\n');
		} catch (e) {
			return encoder.encode(line + '\n');
		}
	}

	// 上游未给收尾时的合成 chunk（严格遵循 chat.completion.chunk 结构）
	function buildSyntheticFinish() {
		const id = lastId || ('chatcmpl-' + Date.now());
		const created = lastCreated || Math.floor(Date.now() / 1000);
		const model = lastModel || 'unknown';
		const chunk = {
			id, object: 'chat.completion.chunk', created, model,
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
		};
		return encoder.encode('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
	}

	(async () => {
		try {
			const reader = rawBody.getReader();
			let buffer = '';
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split('\n');
				buffer = lines.pop() || '';
				for (const line of lines) {
					await writer.write(emitLine(line));
				}
			}
			if (buffer) await writer.write(emitLine(buffer));

			// 补收尾：缺 finish_reason 或缺 [DONE] 都会让标准 OpenAI 客户端解析异常
			if (!sawFinishReason || !sawDone) {
				await writer.write(buildSyntheticFinish());
			}
		} catch (e) {
			console.error('Stream sanitize error:', e);
		} finally {
			await writer.close();
		}
	})();

	return readable;
}

// 共享的模型名解析函数：把客户端传入的 ID 解析为 Cloudflare 实际模型路径。
// 规则（全部基于动态目录，无内置别名表）：
//   1. 完整 @cf/... 路径 → 直接使用（即使目录尚未同步也放行，保证可用性）
//   2. 目录推导出的 ID（如 llama-3.1-8b-instruct）→ 对应 @cf 路径
//   3. 后台自定义映射可覆盖上述两者
//   4. 付费专属模型一律拒绝（免费账号调用必然 403）
//   5. 命中后需未被显式禁用
async function resolveModelName(model, env) {
	const enabledModels = await getEnabledModels(env);

	// 读取目录元数据用于付费判定；目录不可用时降级为 null（不拦截，交由上游报错）
	let modelData = {};
	try {
		const catalog = await getModelCatalog(env);
		modelData = catalog.modelData || {};
	} catch (e) {
		modelData = {};
	}

	// @cf/ 完整路径直通：目录未同步时也能正常调用（否则整站不可用）
	if (typeof model === 'string' && model.startsWith('@cf/')) {
		return isModelEnabled(enabledModels, model, modelData) ? model : null;
	}

	const combinedMap = await getCombinedModelMap(env);
	const path = combinedMap[model];
	if (!path) return null;                 // 未知 ID → 拒绝
	return isModelEnabled(enabledModels, path, modelData) ? path : null;
}

// 启用判定：显式 false 表示禁用；目录模型默认启用（未记录即视为启用），
// 仅 Paid 专属模型默认关闭，避免 Free 计划调用必然 403。
// 启用判定：
//   1. 付费专属模型（require_workers_paid）一律不可用 —— 免费账号调用必然 403
//   2. 显式写入 false 表示禁用
//   3. 其余（未显式配置）默认启用
function isModelEnabled(enabledModels, path, modelData) {
	// 付费专属：直接拒绝，避免免费账号踩 403
	const meta = modelData && modelData[path];
	if (meta && meta.paidOnly) return false;

	if (enabledModels && Object.prototype.hasOwnProperty.call(enabledModels, path)) {
		return !!enabledModels[path];
	}
	return true; // 未显式配置 → 默认启用
}

// 规范化消息顺序，使其满足多数模型模板的硬性要求：
//   1. system 必须位于最前面（Cloudflare 部分模型报 "System message must be at the beginning"）
//   2. 多条 system 合并为一条
//   3. 首条非 system 消息必须是 user —— 若是 assistant，前面补一条占位 user
//   4. 丢弃空 content 的无意义消息
// 只在发送给 Cloudflare 前调用；外部服务商原样透传，避免改变其语义。
function normalizeMessageOrder(messages) {
	if (!Array.isArray(messages)) return messages;

	// 第一步：合并所有 system，并收集非 system 消息
	const systems = [];
	const rest = [];
	for (const msg of messages) {
		if (!msg || !msg.role) continue;

		if (msg.role === 'system') {
			let text;
			if (typeof msg.content === 'string') text = msg.content;
			else if (Array.isArray(msg.content)) {
				text = msg.content.filter(p => p && p.type === 'text').map(p => p.text || '').join('');
			} else text = msg.content == null ? '' : String(msg.content);
			if (text && text.trim()) systems.push(text);
			continue;
		}

		// 丢弃 content 为空且无 tool_calls 的消息
		const hasContent = msg.content != null && String(msg.content).length > 0;
		const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
		if (!hasContent && !hasToolCalls) continue;

		rest.push(msg);
	}

	const out = [];
	if (systems.length > 0) {
		out.push({ role: 'system', content: systems.join('\n\n') });
	}

	// 首条非 system 必须是 user；若为 assistant，补一条占位 user
	if (rest.length > 0 && rest[0].role === 'assistant') {
		out.push({ role: 'user', content: '_' });
	}

	out.push(...rest);
	return out;
}

// 标准化消息内容格式：将数组格式的 content 转换为纯字符串
// 很多 Agent 框架（如 Dify、Flowise）发送 content 为 [{type: "text", text: "..."}] 格式
function normalizeMessageContent(messages) {
	if (!Array.isArray(messages)) return messages;

	return messages.map(msg => {
		if (!msg.content) return msg;

		if (typeof msg.content === 'string') {
			return msg;
		}

		if (Array.isArray(msg.content)) {
			// 含图片等多模态部件时保留数组原样（外部服务商如 Claude 中转 / GLM 视觉模型支持图片）
			const hasImage = msg.content.some(part => part && (part.type === 'image_url' || part.type === 'image'));
			if (hasImage) {
				return msg;
			}
			// 纯文本数组，转换为纯字符串
			let textContent = '';
			for (const part of msg.content) {
				if (part.type === 'text' && part.text) {
					textContent += part.text;
				} else if (typeof part === 'string') {
					textContent += part;
				}
			}
			return { ...msg, content: textContent };
		}

		return { ...msg, content: String(msg.content) };
	});
}

// 格式化后端失败详情（截断 + 附加诊断信息），供日志 errorType 使用
function formatBackendErrorType(result) {
	const detail = (typeof result.error === 'string' ? result.error.substring(0, 200) : '')
		+ (result._diag ? ' | DIAG:' + JSON.stringify(result._diag) : '');
	return detail || 'unknown_error';
}

// 对话补全 / 文本补全 的代理处理函数
async function handleCompletions(request, env, ctx, pathname, authInfo) {
	try {
		let body;
		try {
			body = await request.json();
		} catch (e) {
			return new Response(JSON.stringify({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }), { status: 400 });
		}

		const { model, messages, prompt, stream } = body;

		foldMaxCompletionTokens(body);

		if (!model) {
			return new Response(JSON.stringify({ error: { message: "model is required", type: "invalid_request_error" } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}

		if (pathname === '/v1/chat/completions' && !messages) {
			return new Response(JSON.stringify({ error: { message: "messages field is required", type: "invalid_request_error" } }), { status: 400 });
		}
		if (pathname === '/v1/completions' && !prompt) {
			return new Response(JSON.stringify({ error: { message: "prompt field is required", type: "invalid_request_error" } }), { status: 400 });
		}

		// 检查 API 密钥的模型白名单
		const modelCheck = checkModelAllowed(model, authInfo);
		if (modelCheck) return modelCheck;

		const cfModel = await resolveModelName(model, env);
		if (!cfModel) {
			return new Response(JSON.stringify({
				error: { message: `Model "${model}" is disabled`, type: 'model_disabled' }
			}), { status: 403, headers: { 'Content-Type': 'application/json' } });
		}

		// 归一化（数组 content → 字符串）已移到 CF/Binding 分支内执行，外部池不需要，省 CPU
		const payloadMessages = pathname === '/v1/chat/completions'
			? messages
			: [{ role: 'user', content: prompt }];

		const cfPayload = {
			model: cfModel,
			messages: payloadMessages,
			stream: !!stream,
		};

		// 流式请求时，请求返回 usage 数据（用于日志记录）
		if (stream) {
			cfPayload.stream_options = { include_usage: true };
		}

		for (const field of COMMON_PASSTHROUGH_FIELDS) {
			if (body[field] !== undefined) cfPayload[field] = body[field];
		}

		const result = await callOpenAICompatibleAPI(cfPayload, env, stream, model, authInfo?.providerIds);

		if (!result.success) {
			// 记录失败请求的日志
			ctx.waitUntil(logApiUsage(env, {
				keyId: authInfo?.keyId,
				keyName: authInfo?.keyName,
				model, cfModel,
				promptTokens: 0, completionTokens: 0,
				accountId: result.accountId,
				accountName: result.accountName,
				isExternal: result.isExternal,
				endpoint: pathname,
				statusCode: 502,
				durationMs: 0,
				success: false,
				errorType: formatBackendErrorType(result)
			}));
			console.error('Completions backend call failed:', result.error);
			return new Response(JSON.stringify({
				error: { message: "Upstream AI backends are temporarily unavailable. Please retry later.", type: "server_error" }
			}), { status: 502, headers: { 'Content-Type': 'application/json' } });
		}

		if (stream) {
			// 流式响应：包装流以捕获最终 usage 数据
			const wrappedStream = wrapStreamWithUsageTracking(result.stream, model, cfModel, authInfo, env, result.accountId, result.accountName, result.isExternal, pathname, ctx);
			return new Response(wrappedStream, {
				headers: {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache',
					'Connection': 'keep-alive',
					'Transfer-Encoding': 'chunked',
				},
			});
		} else {
			const cfJson = result.data;
			if (cfJson.model !== undefined) cfJson.model = model;
			// 确保 choices[0].message.content 始终为字符串
			if (cfJson.choices && cfJson.choices[0] && cfJson.choices[0].message && cfJson.choices[0].message.content !== undefined && cfJson.choices[0].message.content !== null) {
				cfJson.choices[0].message.content = String(cfJson.choices[0].message.content);
			}

			// 非流式：记录密钥用量（无论是否有 usage 数据）
			ctx.waitUntil(logApiUsage(env, {
				keyId: authInfo?.keyId, keyName: authInfo?.keyName,
				model, cfModel,
				promptTokens: cfJson.usage?.prompt_tokens || 0,
				completionTokens: cfJson.usage?.completion_tokens || 0,
				accountId: result.accountId, accountName: result.accountName,
				isExternal: result.isExternal,
				endpoint: pathname,
				statusCode: 200,
				durationMs: result.durationMs || 0,
				success: true,
				errorType: ''
			}));

			return new Response(JSON.stringify(cfJson), {
				headers: { 'Content-Type': 'application/json' },
			});
		}
	} catch (e) {
		console.error('Completions error:', e);
		return new Response(JSON.stringify({
			error: {
				message: "Internal server error",
				type: "server_error"
			}
		}), { status: 500, headers: { 'Content-Type': 'application/json' } });
	}
}

// ----------------------------------------------------
// Anthropic Messages API → OpenAI Chat Completions 格式转换
// ----------------------------------------------------
function convertAnthropicToOpenAI(anthropicBody) {
	const openaiBody = {};

	openaiBody.model = anthropicBody.model;

	if (anthropicBody.max_tokens !== undefined) {
		openaiBody.max_tokens = anthropicBody.max_tokens;
	}

	// stream 显式归一化：Anthropic 未传时按 false 处理，
	// 避免上游收到缺省 stream 字段后按自身默认值（部分实现默认流式）返回 SSE，
	// 导致非流式客户端解析失败。
	openaiBody.stream = anthropicBody.stream === true;

	// 流式请求时请求返回 usage 数据（用于日志记录 + message_delta.usage）
	if (openaiBody.stream) {
		openaiBody.stream_options = { include_usage: true };
	}

	if (anthropicBody.temperature !== undefined) {
		openaiBody.temperature = anthropicBody.temperature;
	}

	if (anthropicBody.top_p !== undefined) {
		openaiBody.top_p = anthropicBody.top_p;
	}

	// stop_sequences → stop
	if (anthropicBody.stop_sequences !== undefined) {
		openaiBody.stop = anthropicBody.stop_sequences;
	}

	// top_k：Anthropic 标准采样参数，OpenAI 无对应字段，
	// 但 Workers AI / 多数兼容服务商接受 top_k，直接透传以保证采样行为一致。
	if (anthropicBody.top_k !== undefined) {
		openaiBody.top_k = anthropicBody.top_k;
	}

	// metadata.user_id → OpenAI user（Anthropic 用 metadata.user_id 标识终端用户）
	if (anthropicBody.metadata && anthropicBody.metadata.user_id) {
		openaiBody.user = String(anthropicBody.metadata.user_id);
	}

	const openaiMessages = [];

	// Anthropic system 字段 → OpenAI system role message (插入到 messages 最前面)
	if (anthropicBody.system) {
		let systemContent = '';
		if (typeof anthropicBody.system === 'string') {
			systemContent = anthropicBody.system;
		} else if (Array.isArray(anthropicBody.system)) {
			// system 为数组格式：[{type: "text", text: "..."}, ...]
			for (const block of anthropicBody.system) {
				if (block.type === 'text' && block.text) {
					systemContent += block.text + '\n';
				}
			}
			systemContent = systemContent.trim();
		}
		if (systemContent) {
			openaiMessages.push({ role: 'system', content: systemContent });
		}
	}

	// 转换 messages
	for (const msg of anthropicBody.messages) {
		const role = msg.role;
		const content = msg.content;

		// Anthropic 的 content 可能是字符串或数组
		if (typeof content === 'string') {
			openaiMessages.push({ role, content });
		} else if (Array.isArray(content)) {

			// assistant 消息：text 和 tool_use 需合并为一条消息（Bug #4）
			if (role === 'assistant') {
				let textContent = '';
				const toolCalls = [];

				for (const block of content) {
					if (block.type === 'text') {
						textContent += block.text || '';
					} else if (block.type === 'tool_use') {
						toolCalls.push({
							id: block.id,
							type: 'function',
							function: {
								name: block.name,
								arguments: JSON.stringify(block.input || {})
							}
						});
					}
				}

				const assistantMsg = { role: 'assistant', content: textContent || null };
				if (toolCalls.length > 0) {
					assistantMsg.tool_calls = toolCalls;
				}
				openaiMessages.push(assistantMsg);
				continue;
			}

			// user 消息：先处理 tool_result，再处理 text/image（Bug #5）
			if (role === 'user') {
				// 先处理 tool_result 块
				for (const block of content) {
					if (block.type === 'tool_result') {
						let resultContent = '';
						if (typeof block.content === 'string') {
							resultContent = block.content;
						} else if (Array.isArray(block.content)) {
							for (const c of block.content) {
								if (c.type === 'text' && c.text) {
									resultContent += c.text;
								}
							}
						}
						const toolMsg = {
							role: 'tool',
							tool_call_id: block.tool_use_id,
							content: resultContent
						};
						if (block.name) toolMsg.name = block.name;
						openaiMessages.push(toolMsg);
					}
				}

				// 再处理剩余的 text 和 image 块
				const openaiContentParts = [];
				for (const block of content) {
					if (block.type === 'text') {
						openaiContentParts.push({ type: 'text', text: block.text || '' });
					} else if (block.type === 'image') {
						// Anthropic image source → OpenAI image_url
						const source = block.source || {};
						let imageUrl = '';
						if (source.type === 'url' && source.url) {
							// URL 类型图片（Bug #3）
							imageUrl = source.url;
						} else if (source.data) {
							const mediaType = source.media_type || 'image/png';
							imageUrl = `data:${mediaType};base64,${source.data}`;
						}
						if (imageUrl) {
							openaiContentParts.push({
								type: 'image_url',
								image_url: { url: imageUrl }
							});
						}
					}
				}

				if (openaiContentParts.length > 0) {
					openaiMessages.push({ role: 'user', content: openaiContentParts });
				}
				continue;
			}

			// 兜底：其他角色只处理 text 块
			const openaiContentParts = [];
			for (const block of content) {
				if (block.type === 'text') {
					openaiContentParts.push({ type: 'text', text: block.text || '' });
				}
			}
			if (openaiContentParts.length > 0) {
				openaiMessages.push({ role, content: openaiContentParts });
			}
		}
	}

	// 规范化消息顺序：system 置顶且合并为一条，首条非 system 必须是 user。
	// 这段逻辑与发往 Cloudflare 前的处理一致，确保中转到严格模型（如 qwen3.8-27b）时不报
	// "System message must be at the beginning"。
	openaiBody.messages = normalizeMessageOrder(openaiMessages);

	// tools 字段转换：Anthropic 格式 → OpenAI 格式
	if (anthropicBody.tools && Array.isArray(anthropicBody.tools)) {
		openaiBody.tools = anthropicBody.tools.map(tool => ({
			type: 'function',
			function: {
				name: tool.name,
				description: tool.description || '',
				parameters: tool.input_schema || {}
			}
		}));
	}

	// tool_choice 转换
	if (anthropicBody.tool_choice) {
		const tc = anthropicBody.tool_choice;
		if (tc.type === 'auto') {
			openaiBody.tool_choice = 'auto';
		} else if (tc.type === 'any') {
			openaiBody.tool_choice = 'required';
		} else if (tc.type === 'tool' && tc.name) {
			openaiBody.tool_choice = { type: 'function', function: { name: tc.name } };
		}
	}

	return openaiBody;
}

// ----------------------------------------------------
// OpenAI Chat Completion 响应 → Anthropic Messages 格式转换
// ----------------------------------------------------
function convertOpenAIToAnthropic(openaiResponse, originalModel, originalStopSequences) {
	const choice = openaiResponse.choices?.[0] || {};
	const message = choice.message || {};

	const anthropicResponse = {
		id: `msg_${crypto.randomUUID()}`,
		type: 'message',
		role: 'assistant',
		content: [],
		model: originalModel,
		stop_reason: null,
		stop_sequence: null,
		usage: {
			input_tokens: openaiResponse.usage?.prompt_tokens || 0,
			output_tokens: openaiResponse.usage?.completion_tokens || 0
		}
	};

	// 文本内容 → text block
	if (message.content) {
		anthropicResponse.content.push({
			type: 'text',
			text: message.content
		});
	}

	// tool_calls → tool_use blocks
	if (message.tool_calls && Array.isArray(message.tool_calls)) {
		for (const tc of message.tool_calls) {
			let inputObj = {};
			try {

				inputObj = typeof tc.function.arguments === 'string'
					? JSON.parse(tc.function.arguments)
					: tc.function.arguments;
			} catch (_) {
				inputObj = {};
			}
			anthropicResponse.content.push({
				type: 'tool_use',
				id: tc.id,
				name: tc.function.name,
				input: inputObj
			});
		}
	}

	// finish_reason → stop_reason 映射
	// Anthropic 规范只允许 4 种：end_turn / max_tokens / stop_sequence / tool_use，
	// 未知值一律归为 end_turn，避免客户端解析到非法枚举。
	anthropicResponse.stop_reason = mapFinishReasonToStopReason(choice.finish_reason, originalStopSequences);

	return anthropicResponse;
}

// OpenAI finish_reason → Anthropic stop_reason（严格遵循规范枚举）
function mapFinishReasonToStopReason(finishReason, stopSequences) {
	switch (finishReason) {
		case 'tool_calls':
		case 'function_call':
			return 'tool_use';
		case 'length':
			return 'max_tokens';
		case 'stop':
			// 命中 stop_sequences 时 Anthropic 要求区分 stop_sequence 与 end_turn
			return (Array.isArray(stopSequences) && stopSequences.length) ? 'stop_sequence' : 'end_turn';
		default:
			return 'end_turn';
	}
}

// ----------------------------------------------------
// OpenAI 错误 → Anthropic 错误格式转换
// Anthropic 标准错误类型：
//   invalid_request_error / authentication_error / permission_error /
//   not_found_error / request_too_large / rate_limit_error /
//   api_error / overloaded_error
// 按上游状态码映射到最贴近的类别，而不是一律 api_error。
// ----------------------------------------------------
function convertOpenAIErrorToAnthropic(openaiError, statusCode) {
	const message = openaiError?.error?.message || openaiError?.message || 'Unknown error';
	const upstreamType = openaiError?.error?.type || '';

	let type = 'api_error';
	if (statusCode === 400 || statusCode === 422) type = 'invalid_request_error';
	else if (statusCode === 401) type = 'authentication_error';
	else if (statusCode === 403) {
		// 模型被禁用 / 无权限，Anthropic 用 permission_error 表达
		type = (upstreamType === 'model_disabled') ? 'permission_error' : 'permission_error';
	}
	else if (statusCode === 404) type = 'not_found_error';
	else if (statusCode === 413) type = 'request_too_large';
	else if (statusCode === 429) type = 'rate_limit_error';
	else if (statusCode === 529) type = 'overloaded_error';
	else if (statusCode >= 500) type = 'api_error';

	return {
		type: 'error',
		error: { type, message }
	};
}

// ----------------------------------------------------
// Anthropic /v1/messages 路由处理函数
// ----------------------------------------------------
async function handleMessages(request, env, ctx, authInfo) {
	// 认证由 handleV1Proxy 的 checkProxyAuth 统一处理（支持 x-api-key + Bearer）

	// 解析请求体
	let anthropicBody;
	try {
		anthropicBody = await request.json();
	} catch (e) {
		return new Response(JSON.stringify({
			type: 'error',
			error: { type: 'invalid_request_error', message: 'Invalid JSON body.' }
		}), { status: 400, headers: { 'Content-Type': 'application/json' } });
	}

	// 基本参数校验
	if (!anthropicBody.messages || !Array.isArray(anthropicBody.messages)) {
		return new Response(JSON.stringify({
			type: 'error',
			error: { type: 'invalid_request_error', message: 'messages field is required and must be an array.' }
		}), { status: 400, headers: { 'Content-Type': 'application/json' } });
	}
	if (!anthropicBody.max_tokens) {
		return new Response(JSON.stringify({
			type: 'error',
			error: { type: 'invalid_request_error', message: 'max_tokens is required.' }
		}), { status: 400, headers: { 'Content-Type': 'application/json' } });
	}

	// 解析模型名映射
	const model = anthropicBody.model;

	if (!model) {
		return new Response(JSON.stringify({
			type: 'error',
			error: { type: 'invalid_request_error', message: 'model is required.' }
		}), { status: 400, headers: { 'Content-Type': 'application/json' } });
	}

	// 检查 API 密钥的模型白名单
	const modelCheck = checkModelAllowed(model, authInfo);
	if (modelCheck) return modelCheck;

	const cfModel = await resolveModelName(model, env);
	if (!cfModel) {
		return new Response(JSON.stringify({
			type: 'error',
			error: { type: 'model_disabled', message: `Model "${model}" is disabled` }
		}), { status: 403, headers: { 'Content-Type': 'application/json' } });
	}

	// Anthropic → OpenAI 格式转换
	const openaiBody = convertAnthropicToOpenAI(anthropicBody);
	openaiBody.model = cfModel;

	const stream = !!anthropicBody.stream;

	const result = await callOpenAICompatibleAPI(openaiBody, env, stream, model, authInfo?.providerIds);

	if (!result.success) {
		// 尝试解析 CF 错误详情
		let errorDetail;
		try {
			if (result.error && result.error.includes('CF API returned')) {
				const match = result.error.match(/CF API returned \d+: (.+)/);
				if (match) {
					errorDetail = JSON.parse(match[1]);
				}
			}
		} catch (_) { }

		// 记录失败请求
		ctx.waitUntil(logApiUsage(env, {
			keyId: authInfo?.keyId, keyName: authInfo?.keyName,
			model, cfModel,
			promptTokens: 0, completionTokens: 0,
			accountId: result.accountId, accountName: result.accountName,
			isExternal: result.isExternal,
			endpoint: '/v1/messages',
			statusCode: 502,
			durationMs: 0,
			success: false,
			errorType: formatBackendErrorType(result)
		}));

		console.error('Messages backend call failed:', result.error);
		const anthropicError = convertOpenAIErrorToAnthropic(
			{ message: "Upstream AI backends are temporarily unavailable. Please retry later." },
			502
		);
		return new Response(JSON.stringify(anthropicError), {
			status: 502,
			headers: { 'Content-Type': 'application/json' }
		});
	}

	if (stream) {
		// 流式：先包装日志追踪，再转换 Anthropic 格式
		const trackingStream = wrapStreamWithUsageTracking(
			result.stream, model, cfModel, authInfo, env,
			result.accountId, result.accountName, result.isExternal, '/v1/messages', ctx
		);
		const transformedStream = anthropicStreamTransform(trackingStream, model, anthropicBody.messages, anthropicBody.stop_sequences);
		return new Response(transformedStream, {
			headers: {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				'Connection': 'keep-alive',
				'Transfer-Encoding': 'chunked',
			},
		});
	} else {
		// 非流式：转换响应
		const openaiResponse = result.data;
		const anthropicResponse = convertOpenAIToAnthropic(openaiResponse, model, anthropicBody.stop_sequences);

		// 记录密钥用量（无论是否有 usage 数据）
		ctx.waitUntil(logApiUsage(env, {
			keyId: authInfo?.keyId, keyName: authInfo?.keyName,
			model, cfModel,
			promptTokens: openaiResponse?.usage?.prompt_tokens || 0,
			completionTokens: openaiResponse?.usage?.completion_tokens || 0,
			accountId: result.accountId, accountName: result.accountName,
			isExternal: result.isExternal,
			endpoint: '/v1/messages',
			statusCode: 200,
			durationMs: result.durationMs || 0,
			success: true,
			errorType: ''
		}));

		return new Response(JSON.stringify(anthropicResponse), {
			headers: { 'Content-Type': 'application/json' },
		});
	}
}

// ----------------------------------------------------
// Anthropic SSE 流式转换
// 将 OpenAI SSE 格式实时转换为 Anthropic SSE 格式
// ----------------------------------------------------
function anthropicStreamTransform(upstreamBody, modelName, originalMessages, originalStopSequences) {
	const reader = upstreamBody.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';
	let messageId = `msg_${crypto.randomUUID()}`;
	let contentBlockIndex = -1;  // 首次递增后从 0 开始（Bug #8）
	let currentToolCallId = null;
	let currentToolName = null;
	let currentToolArgs = '';
	let streamStarted = false;
	let blockStopSent = false;  // 跟踪最后一个 content block 是否已发送 stop（Bug #2）
	let inputTokens = 0;
	let outputTokens = 0;
	let upstreamFinishReason = null;  // 上游 finish_reason，用于映射 Anthropic stop_reason

	let enqueuedAny = false;
	let finalSent = false;

	return new ReadableStream({
		async pull(controller) {
			enqueuedAny = false;
			const originalEnqueue = controller.enqueue.bind(controller);
			controller.enqueue = (chunk) => {
				enqueuedAny = true;
				originalEnqueue(chunk);
			};

			while (true) {
				const { value, done } = await reader.read();
				if (done) {
					if (buffer.trim()) {
						buffer = processLines(buffer, controller);
					}
					// 上游流结束但从未发 [DONE]/finish_reason 时，也要补发收尾事件，
					// 否则 Anthropic 客户端会认为流被提前截断（与 OpenAI 路径的 finish_reason 同理）
					if (!finalSent) {
						sendFinalEvent(controller);
						finalSent = true;
					}
					controller.close();
					break;
				}

				buffer += decoder.decode(value, { stream: true });
				buffer = processLines(buffer, controller);

				if (buffer.indexOf('\n') === -1) {
					if (enqueuedAny) {
						break;
					}
				}
			}
		},
		cancel() {
			reader.cancel();
		},
	});

	function processLines(data, controller) {
		const lines = data.split('\n');
		const remaining = lines.pop();

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;

			if (trimmed.startsWith('data: ')) {
				const dataStr = trimmed.slice(6);
				if (dataStr === '[DONE]') {
					// 发送最终事件
					sendFinalEvent(controller);
					continue;
				}

				try {
					const chunk = JSON.parse(dataStr);

					// 先更新 usage：usage-only chunk 的 choices 为空数组，必须在 continue 之前捕获
					if (chunk.usage) {
						inputTokens = chunk.usage.prompt_tokens || 0;
						outputTokens = chunk.usage.completion_tokens || 0;
					}

					const choice = chunk.choices?.[0];
					if (!choice) continue;

					const delta = choice.delta || {};

					// 处理 tool_calls delta
					if (delta.tool_calls && Array.isArray(delta.tool_calls)) {
						// 首次发送任何数据前先发送 message_start（Bug #1）
						if (!streamStarted) {
							sendMessageStart(controller);
							streamStarted = true;
						}

						for (const tc of delta.tool_calls) {
							if (tc.id) {
								// 新的 tool_call 开始
								if (currentToolCallId) {
									// 先结束上一个
									sendContentBlockStop(controller);
									blockStopSent = true;
								}
								currentToolCallId = tc.id;
								currentToolName = tc.function?.name || '';
								currentToolArgs = '';
								contentBlockIndex++;
								blockStopSent = false;

								sendContentBlockStart(controller, 'tool_use');
							}

							if (tc.function?.arguments) {
								currentToolArgs += tc.function.arguments;
								// 发送 tool_use 的 input_json_delta
								sendToolUseDelta(controller, tc.function.arguments);
							}
						}
					} else if (delta.content) {
						// 文本内容 delta
						if (!streamStarted) {
							sendMessageStart(controller);
							contentBlockIndex++;
							sendContentBlockStart(controller, 'text');
							streamStarted = true;
							blockStopSent = false;
						}

						// 如果之前有 tool_call 在进行中，先结束
						if (currentToolCallId) {
							sendContentBlockStop(controller);
							blockStopSent = true;
							currentToolCallId = null;
							currentToolName = null;
							currentToolArgs = '';

							// 开始新的 text block
							contentBlockIndex++;
							sendContentBlockStart(controller, 'text');
							blockStopSent = false;
						}

						sendTextDelta(controller, delta.content);
					}

					// 检查 finish_reason
					if (choice.finish_reason) {
						upstreamFinishReason = choice.finish_reason;
						if (currentToolCallId && currentToolArgs) {
							// 发送最终的 tool_use input
							sendToolUseFinalInput(controller);
						}
					}
				} catch (_) {
					// 忽略解析错误
				}
			}
		}
		return remaining;
	}

	function sendMessageStart(controller) {
		const event = {
			type: 'message_start',
			message: {
				id: messageId,
				type: 'message',
				role: 'assistant',
				content: [],
				model: modelName,
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: inputTokens, output_tokens: outputTokens }
			}
		};
		controller.enqueue(encoder.encode(`event: message_start\ndata: ${JSON.stringify(event)}\n\n`));
	}

	function sendContentBlockStart(controller, blockType) {
		const event = {
			type: 'content_block_start',
			index: contentBlockIndex,
			content_block: blockType === 'tool_use'
				? { type: 'tool_use', id: currentToolCallId, name: currentToolName, input: {} }
				: { type: 'text', text: '' }
		};
		controller.enqueue(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify(event)}\n\n`));
	}

	function sendTextDelta(controller, text) {
		const event = {
			type: 'content_block_delta',
			index: contentBlockIndex,
			delta: { type: 'text_delta', text }
		};
		controller.enqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify(event)}\n\n`));
	}

	function sendToolUseDelta(controller, argsDelta) {
		const event = {
			type: 'content_block_delta',
			index: contentBlockIndex,
			delta: { type: 'input_json_delta', partial_json: argsDelta }
		};
		controller.enqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify(event)}\n\n`));
	}

	function sendToolUseFinalInput(controller) {
		// 发送最终的 content_block_stop
		controller.enqueue(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({
			type: 'content_block_stop',
			index: contentBlockIndex
		})}\n\n`));
		blockStopSent = true;
	}

	function sendContentBlockStop(controller) {
		controller.enqueue(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({
			type: 'content_block_stop',
			index: contentBlockIndex
		})}\n\n`));
	}

	function sendFinalEvent(controller) {
		finalSent = true;
		// 如果 finish_reason 触发时已发送过 content_block_stop，跳过重复发送（Bug #2）
		if (!blockStopSent) {
			sendContentBlockStop(controller);
		}

		// stop_reason 严格使用 Anthropic 规范枚举：
		// end_turn / max_tokens / stop_sequence / tool_use
		let stopReason = 'end_turn';
		if (currentToolCallId) {
			stopReason = 'tool_use';
		} else if (upstreamFinishReason) {
			stopReason = mapFinishReasonToStopReason(upstreamFinishReason, originalStopSequences);
		}

		const event = {
			type: 'message_delta',
			delta: {
				stop_reason: stopReason,
				stop_sequence: null
			},
			usage: { output_tokens: outputTokens || 0 }
		};
		controller.enqueue(encoder.encode(`event: message_delta\ndata: ${JSON.stringify(event)}\n\n`));

		controller.enqueue(encoder.encode(`event: message_stop\ndata: ${JSON.stringify({
			type: 'message_stop'
		})}\n\n`));
	}
}

// 向量嵌入（Embeddings）的代理处理函数
async function handleEmbeddings(request, env, ctx, authInfo) {
	let body;
	try {
		body = await request.json();
	} catch (e) {
		return new Response(JSON.stringify({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }), { status: 400 });
	}

	const { model, input } = body;
	if (!model) {
		return new Response(JSON.stringify({ error: { message: "model is required", type: "invalid_request_error" } }), { status: 400 });
	}
	if (!input) {
		return new Response(JSON.stringify({ error: { message: "input is required", type: "invalid_request_error" } }), { status: 400 });
	}

	// 检查 API 密钥的模型白名单
	const modelCheck = checkModelAllowed(model, authInfo);
	if (modelCheck) return modelCheck;

	// 解析模型名映射（与聊天接口一致的 resolveModelName：检查禁用映射，未知模型直接拒绝而非静默兜底）
	const cfModel = await resolveModelName(model, env);
	if (!cfModel) {
		return new Response(JSON.stringify({
			error: { message: `Model "${model}" is disabled`, type: 'model_disabled' }
		}), { status: 403, headers: { 'Content-Type': 'application/json' } });
	}

	const textArray = Array.isArray(input) ? input : [input];

	// 组装后端池（与 chat 路径一致：AI Binding + CF 账号 + 外部服务商全量混池，按优先级排序与随机打乱）
	const { backends } = await buildBackendPool(env, model, authInfo?.providerIds);

	if (backends.length === 0) {
		return new Response(JSON.stringify({
			error: { message: "No active backend available for embeddings", type: "server_error" }
		}), { status: 503, headers: { 'Content-Type': 'application/json' } });
	}

	let lastError = null;

	for (const backend of backends) {
		if (backend._type === 'ai-binding') {
			// ======== AI Binding ========
			try {
				const t0 = Date.now();
				const bindingResult = await env.AI.run(cfModel, { text: textArray });
				// AI Binding 返回 `{ shape, data }`，无 REST 的 success 包装字段
				if (bindingResult && Array.isArray(bindingResult.data) && bindingResult.data.length > 0) {
					const embeddings = bindingResult.data.map((emb, index) => ({
						object: "embedding",
						index: index,
						embedding: emb
					}));

					const responseObj = {
						object: "list",
						data: embeddings,
						model: model,
						usage: {
							prompt_tokens: textArray.reduce((acc, text) => acc + estimateTokensForText(text), 0),
							total_tokens: textArray.reduce((acc, text) => acc + estimateTokensForText(text), 0)
						}
					};

					ctx.waitUntil(logApiUsage(env, {
						keyId: authInfo?.keyId, keyName: authInfo?.keyName,
						model, cfModel,
						promptTokens: responseObj.usage?.prompt_tokens || 0, completionTokens: 0,
						accountId: 'ai-binding', accountName: 'AI Binding',
						endpoint: '/v1/embeddings',
						statusCode: 200,
						durationMs: Date.now() - t0,
						success: true,
						errorType: ''
					}));

					return new Response(JSON.stringify(responseObj), { headers: { 'Content-Type': 'application/json' } });
				} else {
					lastError = `[AI Binding] returned empty or unsuccessful result`;
				}
			} catch (e) {
				lastError = `[AI Binding] Error: ${e.message}`;
			}
		} else if (backend._type === 'cloudflare') {
			// ======== CF 账号：官方 OpenAI 兼容端点 /ai/v1/embeddings ========
			// 上游直接返回标准 OpenAI 格式，无需自行拼装 data/usage。
			try {
				const t0 = Date.now();
				const controller = new AbortController();
				const timeoutId = setTimeout(() => controller.abort(), 25000);
				const cfResponse = await fetch(`https://api.cloudflare.com/client/v4/accounts/${backend.accountId}/ai/v1/embeddings`, {
					method: 'POST',
					headers: {
						'Authorization': `Bearer ${backend.apiToken}`,
						'Content-Type': 'application/json'
					},
					body: JSON.stringify({ model: cfModel, input: textArray }),
					signal: controller.signal
				});
				clearTimeout(timeoutId);

				if (cfResponse.ok) {
					const cfJson = await cfResponse.json();
					if (cfJson && Array.isArray(cfJson.data)) {
						// 归一化为标准 OpenAI 响应，并把 model 换回客户端请求的 ID
						const responseObj = {
							object: 'list',
							data: cfJson.data.map((item, index) => ({
								object: 'embedding',
								index: item.index !== undefined ? item.index : index,
								embedding: item.embedding
							})),
							model: model,
							usage: cfJson.usage || {
								prompt_tokens: textArray.reduce((acc, text) => acc + estimateTokensForText(text), 0),
								total_tokens: textArray.reduce((acc, text) => acc + estimateTokensForText(text), 0)
							}
						};

						ctx.waitUntil(logApiUsage(env, {
							keyId: authInfo?.keyId, keyName: authInfo?.keyName,
							model, cfModel,
							promptTokens: responseObj.usage?.prompt_tokens || 0, completionTokens: 0,
							accountId: backend.accountId, accountName: backend.name,
							endpoint: '/v1/embeddings',
							statusCode: 200,
							durationMs: Date.now() - t0,
							success: true,
							errorType: ''
						}));

						return new Response(JSON.stringify(responseObj), { headers: { 'Content-Type': 'application/json' } });
					}
					lastError = `[${backend.name}] Invalid embeddings response from /ai/v1/embeddings`;
				} else {
					const errorText = await cfResponse.text();
					lastError = `[${backend.name}] CF /ai/v1/embeddings returned ${cfResponse.status}: ${errorText}`;
				}
			} catch (e) {
				lastError = e.name === 'AbortError'
					? `[${backend.name}] Timeout after 25s`
					: `[${backend.name}] Connection error: ${e.message}`;
			}
		} else if (backend._type === 'external') {
			// ======== 外部服务商（OpenAI 兼容 /embeddings 端点）========
			try {
				const baseUrl = backend.baseUrl.replace(/\/+$/, '');
				const t0 = Date.now();
				const response = await fetch(`${baseUrl}/embeddings`, {
					method: 'POST',
					headers: {
						'Authorization': `Bearer ${backend.apiKey}`,
						'Content-Type': 'application/json'
					},
					body: JSON.stringify({ model: backend.mappedModel, input: textArray })
				});

				if (response.ok) {
					const json = await response.json();
					if (json && json.data && Array.isArray(json.data)) {
						const responseObj = {
							object: "list",
							data: json.data.map((item, index) => ({
								object: "embedding",
								index: item.index !== undefined ? item.index : index,
								embedding: item.embedding
							})),
							model: model,
							usage: {
								prompt_tokens: json.usage?.prompt_tokens || textArray.reduce((acc, text) => acc + estimateTokensForText(text), 0),
								total_tokens: json.usage?.total_tokens || textArray.reduce((acc, text) => acc + estimateTokensForText(text), 0)
							}
						};

						ctx.waitUntil(logApiUsage(env, {
							keyId: authInfo?.keyId, keyName: authInfo?.keyName,
							model, cfModel,
							promptTokens: responseObj.usage?.prompt_tokens || 0, completionTokens: 0,
							accountId: backend.id, accountName: backend.name,
							isExternal: true,
							endpoint: '/v1/embeddings',
							statusCode: 200,
							durationMs: Date.now() - t0,
							success: true,
							errorType: ''
						}));

						return new Response(JSON.stringify(responseObj), { headers: { 'Content-Type': 'application/json' } });
					} else {
						lastError = `[${backend.name}] Invalid embeddings response format`;
					}
				} else {
					const errorText = await response.text();
					lastError = `[${backend.name}] API returned ${response.status}: ${errorText}`;
				}
			} catch (e) {
				lastError = `[${backend.name}] Connection error: ${e.message}`;
			}
		}
	}

	console.error('Embeddings backend call failed:', lastError);
	return new Response(JSON.stringify({
		error: { message: "Upstream AI backends are temporarily unavailable. Please retry later.", type: "server_error" }
	}), { status: 502, headers: { 'Content-Type': 'application/json' } });
}

// ----------------------------------------------------
// 粗略估算 token 数量
// CJK 字符（中文/日文假名/韩文）按 1 字符 ≈ 1 token，其他按 4 字符 ≈ 1 token
// （英文通用启发式 chars/4 会严重低估中文，导致神经元计量和限额偏低）
// ----------------------------------------------------
function estimateTokensForText(str) {
	if (!str) return 0;
	str = String(str);
	const cjk = (str.match(/[一-鿿぀-ヿ가-힯]/g) || []).length;
	const other = str.length - cjk;
	return cjk + Math.ceil(other / 4);
}

// 流式响应包装器：捕获最终 SSE 数据块中的 usage 信息并记录密钥用量
function wrapStreamWithUsageTracking(upstreamBody, modelName, cfModel, authInfo, env, accountId, accountName, isExternal, endpoint, ctx) {
	const reader = upstreamBody.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let buffer = '';
	let lastUsage = null;
	const startTime = Date.now();

	// 是否已收到上游的非 null finish_reason（用于判断上游是否没给收尾）
	let sawFinishReason = false;
	// 是否透传过任何有效 chunk（含 choices 字段）——完全没数据就结束视为上游错误
	let sawAnyChunk = false;
	// 上游流是否以错误中断（reader.read 抛错 / 平台掐断）
	let upstreamError = null;
	// 是否已写入收尾
	let finalized = false;

	const { readable, writable } = new TransformStream();
	const writer = writable.getWriter();

	// 在独立的异步上下文中处理整个流，用 ctx.waitUntil 确保日志写入完成
	const processPromise = (async () => {
		try {
			// 预编译模型名替换用的正则（比每次 new RegExp 快）
			const modelRe = /"model":\s*"[^"]*"/;
			// 转义模型名中的 JSON 特殊字符，防止含引号/反斜杠的模型名破坏流出 SSE 的 JSON
			const safeModelName = String(modelName).replace(/[\\"]/g, '\\$&');
			const modelReplacement = `"model":"${safeModelName}"`;
			const modelDetectRe = /"model":\s*"([^"]*)"/;
			// 是否重写模型名：从首个含 model 字段的 chunk 判断上游返回的模型名，
			// 若与用户请求的模型名一致，则后续直接透传，省掉每个 chunk 的正则替换 CPU
			// （长流式响应下这是免费版 CPU 超限的重要开销来源）
			let rewriteModel = true;
			let modelSeen = false;

			while (true) {
				const { value, done } = await reader.read();
				if (done) {
					// 先冲刷残留在 buffer 中的最后一行，避免吞掉被截断的收尾 chunk
					if (buffer.trim()) {
						for (const line of buffer.trim().split('\n')) {
							const trimmed = line.trim();
							if (!trimmed) continue;
							await writer.write(encoder.encode(trimmed + '\n'));
						}
					}
					// 部分中转（尤其 Claude→OpenAI 适配）不发送 finish_reason 直接结束流/发 [DONE]。
					// OpenAI SDK 的 .complete() 会因此抛 "Stream ended without finish_reason"。
					// 这里若确认上游没给收尾，就补一个合成 finish_reason 让客户端正常收尾。
					if (!sawFinishReason && !finalized) {
						if (!sawAnyChunk) {
							// 上游完全没给任何有效数据就结束——这通常是上游错误，暴露出来而非假装成功
							try {
								await writer.write(encoder.encode(`data: ${JSON.stringify({ error: { message: 'Upstream stream ended without any data', type: 'server_error' } })}\n\n`));
							} catch (_) {}
						} else {
							const synth = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
							if (lastUsage) synth.usage = lastUsage;
							try {
								await writer.write(encoder.encode(`data: ${JSON.stringify(synth)}\n\n`));
							} catch (_) {}
						}
					}
					if (!finalized) {
						finalized = true;
						try { await writer.write(encoder.encode('data: [DONE]\n\n')); } catch (_) {}
						try { await writer.close(); } catch (_) {}
					}
					break;
				}

				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split('\n');
				buffer = lines.pop() || '';

				for (const line of lines) {
					const trimmed = line.trim();
					if (!trimmed) continue;

					if (trimmed.startsWith('data: ')) {
						const dataStr = trimmed.slice(6);
						if (dataStr === '[DONE]') continue;
						// 跟踪有效 chunk 与收尾状态（廉价字符串检查，避免给每个 chunk 加正则开销）
						if (dataStr.includes('"choices"')) sawAnyChunk = true;
						if (!sawFinishReason && dataStr.includes('finish_reason') && /["']finish_reason["']\s*:\s*["']/.test(dataStr)) {
							sawFinishReason = true;
						}

						// 快速路径：仅当 chunk 包含 usage 字段时才做完整 JSON 解析
						// 其他 chunk 直接用字符串替换模型名，跳过 JSON.parse/stringify
						if (dataStr.includes('"usage"')) {
							try {
								const chunk = JSON.parse(dataStr);
								if (chunk.usage) {
									lastUsage = chunk.usage;
								}
								// 解析路径内兜底确认 finish_reason（防字符串正则漏检）
								if (chunk.choices && Array.isArray(chunk.choices) && chunk.choices[0] && chunk.choices[0].finish_reason) {
									sawFinishReason = true;
								}
								if (chunk.model !== undefined && rewriteModel) chunk.model = modelName;
								await writer.write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
							} catch (_) {
								await writer.write(encoder.encode(`${line}\n`));
							}
						} else {
							// 快速透传：默认字符串替换模型名，跳过 JSON 解析
							if (rewriteModel && dataStr.includes('"model"')) {
								const m = dataStr.match(modelDetectRe);
								if (m) {
									if (!modelSeen) {
										modelSeen = true;
										if (m[1] === modelName) rewriteModel = false;
									}
									if (rewriteModel) {
										try {
											await writer.write(encoder.encode(`data: ${dataStr.replace(modelRe, modelReplacement)}\n\n`));
										} catch (_) {
											await writer.write(encoder.encode(`${line}\n`));
										}
									} else {
										await writer.write(encoder.encode(`${line}\n`));
									}
								} else {
									await writer.write(encoder.encode(`${line}\n`));
								}
							} else {
								// 上游返回的模型名与请求一致（或 chunk 无 model 字段）→ 原样透传
								await writer.write(encoder.encode(`${line}\n`));
							}
						}
					} else {
						await writer.write(encoder.encode(`${line}\n`));
					}
				}
			}
		} catch (e) {
			// 上游流中途中断（网络重置 / 上游崩溃 / 平台掐断）。不要把截断伪装成正常完成：
			// 给客户端发一个 error 事件，让它明确感知失败，而不是拿着残缺内容继续执行。
			upstreamError = e;
			console.error('[stream] upstream error:', e && e.message);
			try {
				await writer.write(encoder.encode(`data: ${JSON.stringify({ error: { message: 'Upstream stream interrupted: ' + (e && e.message), type: 'server_error' } })}\n\n`));
			} catch (_) {}
			try { await writer.close(); } catch (_) {}
		} finally {
			// 流处理完成后记录日志（在独立上下文，不影响响应）。
			// abnormalEnd 与 upstreamError 可区分三种故障：
			//   平台 CPU/墙钟掐断 → 此日志可能根本不会执行（进程被杀）；
			//   上游崩溃 → upstreamError 有值；
			//   中转不给 finish_reason → abnormalEnd=true 且 upstreamError 为空。
			const abnormalEnd = !sawFinishReason;
			const durationMs = Date.now() - startTime;
			console.error(`[stream] endpoint=${endpoint} model=${modelName} abnormalEnd=${abnormalEnd} upstreamError=${upstreamError ? upstreamError.message : 'none'} durationMs=${durationMs} sawAnyChunk=${sawAnyChunk}`);
			const promptTokens = lastUsage?.prompt_tokens || 0;
			const completionTokens = lastUsage?.completion_tokens || 0;
			try {
				await logApiUsage(env, {
					keyId: authInfo?.keyId, keyName: authInfo?.keyName,
					model: modelName, cfModel,
					promptTokens, completionTokens,
					accountId, accountName,
					isExternal,
					endpoint,
					statusCode: 200,
					durationMs,
					success: !abnormalEnd && !upstreamError,
					errorType: upstreamError ? 'upstream_stream_error' : (!sawAnyChunk ? 'empty_stream' : (abnormalEnd ? 'missing_finish_reason' : ''))
				});
			} catch (e) {
			}
		}
	})();

	ctx.waitUntil(processPromise);

	return readable;
}

// ----------------------------------------------------
// WebSocket 请求处理函数
// ----------------------------------------------------
async function handleWebSocketRequest(request, env, ctx) {
	try {
		const upgradeHeader = request.headers.get('Upgrade');
		if (upgradeHeader !== 'websocket') {
			return new Response('Expected Upgrade: websocket', { status: 426 });
		}

		const url = new URL(request.url);
		// 安全：仅从请求头获取 API Key，不使用 URL 参数（避免日志泄漏和 Referer 泄漏）
		const apiKey = request.headers.get('x-api-key');

		const webSocketPair = new WebSocketPair();
		const [client, server] = Object.values(webSocketPair);

		const apiKeys = await getApiKeys(env);
		let authInfo = null;
		// 与 REST 鉴权（checkProxyAuth）保持一致：未配置任何密钥且未显式开启公开模式时拒绝连接，
		// 避免 WebSocket 在零密钥部署下绕过 PUBLIC_API_ENABLED 约束裸连
		if (apiKeys.length === 0 && env.PUBLIC_API_ENABLED !== 'true') {
			return new Response('Unauthorized', { status: 401 });
		}
		if (apiKeys.length > 0) {
			// 与 REST 鉴权一致：校验格式 + 仅放行非 inactive 的密钥
			if (!apiKey || !isValidApiKeyFormat(apiKey)) {
				return new Response('Unauthorized', { status: 401 });
			}
			const matchedKey = apiKeys.find(k => constantTimeEqual(k.key, apiKey) && k.status !== 'inactive');
			if (!matchedKey) {
				return new Response('Unauthorized', { status: 401 });
			}
			authInfo = {
				keyId: matchedKey.id,
				keyName: matchedKey.name || matchedKey.key.slice(0, 10),
				allowedModels: matchedKey.allowedModels || null,
				providerIds: matchedKey.providerIds && matchedKey.providerIds.length > 0 ? matchedKey.providerIds : null,
				dailyNeuronLimit: matchedKey.dailyNeuronLimit || 1000000
			};
		}

		server.accept();

		server.addEventListener('message', async (event) => {
			try {
				const body = JSON.parse(event.data);
				const { model, messages, stream = true } = body;
				const startTime = Date.now();
				let promptTokens = 0;
				let completionTokens = 0;
				let success = false;
				let errorType = '';

				foldMaxCompletionTokens(body);

				if (!model || !messages || !Array.isArray(messages)) {
					server.send(JSON.stringify({
						error: { message: "model and messages are required", type: "invalid_request_error" }
					}));
					server.close(1003, 'Missing required fields');
					return;
				}
				// 用量估算：prompt 令牌 ≈ 消息体字符数 / 4（与 REST 路径的估算口径一致）
				promptTokens = Math.round(JSON.stringify(messages).length / 4);

				// 检查 API 密钥的模型白名单（与 REST 一致）
				const modelCheck = checkModelAllowed(model, authInfo);
				if (modelCheck) {
					server.send(JSON.stringify({ error: { message: `Model "${model}" is not allowed for this API key`, type: "invalid_request_error", code: "model_not_allowed" } }));
					server.close(1003, 'Model not allowed');
					return;
				}

				// 检查密钥每日神经元限额
				if (authInfo && authInfo.keyId) {
					const limitCheck = await checkKeyDailyNeuronLimit(env, authInfo.keyId, authInfo.dailyNeuronLimit);
					if (limitCheck) {
						server.send(JSON.stringify({ error: { message: 'Daily neuron limit exceeded', type: "insufficient_quota", code: "daily_neuron_limit_exceeded" } }));
						server.close(1008, 'Daily limit exceeded');
						return;
					}
				}

				const cfModel = await resolveModelName(model, env);
				if (!cfModel) {
					server.close(1003, `Model "${model}" is disabled`);
					return;
				}
				// 归一化（数组 content → 字符串）已移到 CF/Binding 分支内执行，外部池不需要，省 CPU
				const cfPayload = {
					model: cfModel,
					messages,
					stream: true,
				};

				for (const field of COMMON_PASSTHROUGH_FIELDS) {
					if (body[field] !== undefined) cfPayload[field] = body[field];
				}

				const result = await callOpenAICompatibleAPI(cfPayload, env, true, model, authInfo ? authInfo.providerIds : null);

				if (result.success && result.stream) {
					const reader = result.stream.getReader();
					const decoder = new TextDecoder();
					let buffer = '';

					let wsSawFinishReason = false;
					let wsSawAnyChunk = false;
					let wsFinalized = false;
					let upstreamStreamError = null;
					let wsContentChars = 0;
					while (true) {
						let value, done;
						try {
							({ value, done } = await reader.read());
						} catch (e) {
							// 上游流中断：发错误并终止，不让客户端拿到残缺流（验证过的修复：OmniRoute #7816）
							upstreamStreamError = e;
							console.error('WS upstream stream error:', e && e.message);
							try { server.send(JSON.stringify({ error: { message: 'Upstream stream interrupted: ' + (e && e.message) } })); } catch (_) {}
							break;
						}
						if (done) {
							// 上游正常结束但从未给 finish_reason：补一个终态 chunk（验证过的修复：OmniRoute #7804）
							if (!wsSawFinishReason) {
								if (wsSawAnyChunk) {
									const synth = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
									synth.model = model;
									try { server.send(JSON.stringify(synth)); } catch (_) {}
								} else {
									try { server.send(JSON.stringify({ error: { message: 'Upstream stream ended without any data' } })); } catch (_) {}
								}
							}
							if (!wsFinalized) { wsFinalized = true; try { server.send(JSON.stringify({ type: 'end' })); } catch (_) {} }
							break;
						}
						buffer += decoder.decode(value, { stream: true });
						const lines = buffer.split('\n');
						buffer = lines.pop() || '';
						for (const line of lines) {
							const trimmed = line.trim();
							if (!trimmed || !trimmed.startsWith('data: ')) continue;
							const dataStr = trimmed.slice(6);
							if (dataStr === '[DONE]') {
								// 中转在 [DONE] 前也没给 finish_reason → 先补终态再结束
								if (!wsSawFinishReason && wsSawAnyChunk) {
									const synth = { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
									synth.model = model;
									try { server.send(JSON.stringify(synth)); } catch (_) {}
									wsSawFinishReason = true;
								}
								if (!wsFinalized) { wsFinalized = true; try { server.send(JSON.stringify({ type: 'end' })); } catch (_) {} }
								continue;
							}
							wsContentChars += dataStr.length;
							if (dataStr.includes('"choices"')) wsSawAnyChunk = true;
							if (!wsSawFinishReason && dataStr.includes('finish_reason') && /["']finish_reason["']\s*:\s*["']/.test(dataStr)) {
								wsSawFinishReason = true;
							}
							try {
								const chunk = JSON.parse(dataStr);
								if (chunk.choices && Array.isArray(chunk.choices) && chunk.choices[0] && chunk.choices[0].finish_reason) {
									wsSawFinishReason = true;
								}
								if (chunk.model !== undefined) chunk.model = model;
								server.send(JSON.stringify(chunk));
							} catch (_) {
							}
						}
					}
					completionTokens = Math.round(wsContentChars / 4);
					success = !upstreamStreamError && wsSawFinishReason;
					errorType = upstreamStreamError ? 'upstream_stream_error' : (!wsSawAnyChunk ? 'empty_stream' : (wsSawFinishReason ? '' : 'missing_finish_reason'));
				} else if (result.success && result.data) {
					// 非流式结果（如 AI Binding 的非流式回退）
					const data = result.data;
					if (data.model !== undefined) data.model = model;
					server.send(JSON.stringify(data));
					success = true;
					if (data.usage) {
						promptTokens = data.usage.prompt_tokens || 0;
						completionTokens = data.usage.completion_tokens || 0;
					} else {
						completionTokens = Math.round(String(data.choices?.[0]?.message?.content || '').length / 4);
					}
				} else {
					server.send(JSON.stringify({
						error: { message: result.error || 'All backends failed' }
					}));
					errorType = 'upstream_error';
				}

				// 记录 WebSocket 用量（异步执行，不阻塞连接关闭）
				const durationMs = Date.now() - startTime;
				ctx.waitUntil(logApiUsage(env, {
					keyId: authInfo?.keyId, keyName: authInfo?.keyName,
					model, cfModel,
					promptTokens, completionTokens,
					accountId: result.accountId, accountName: result.accountName,
					isExternal: result.isExternal,
					endpoint: '/v1/chat/completions',
					statusCode: 200,
					durationMs,
					success,
					errorType
				}).catch(() => {}));

				server.close(1000, 'Complete');
			} catch (e) {
				console.error('WebSocket error:', e);
				try {
					server.send(JSON.stringify({ error: { message: e.message } }));
				} catch (_) { }
				server.close(1011, 'Error');
			}
		});

		server.addEventListener('close', () => { });
		server.addEventListener('error', () => { });

		return new Response(null, {
			status: 101,
			webSocket: client,
		});
	} catch (e) {
		console.error('WebSocket init error:', e);
		return new Response(JSON.stringify({ error: { message: e.message } }), { status: 500 });
	}
}

// ----------------------------------------------------
// 后台管理面板的 API 接口处理函数
// ----------------------------------------------------
async function handleDashboardApi(request, env, ctx) {
		const url = new URL(request.url);
		const method = request.method;

		// 1. 查询初始化状态（密码通过环境变量配置，所以这里永远返回已初始化）
	if (url.pathname === '/api/auth/status' && method === 'GET') {
		return new Response(JSON.stringify({
			isSetup: true
		}), { headers: { 'Content-Type': 'application/json' } });
	}

	// 2. 设置首个管理员密码（已停用，改由环境变量 ADMIN_PASSWORD 配置）
	if (url.pathname === '/api/auth/setup' && method === 'POST') {
		return new Response(JSON.stringify({ error: 'Setup is handled via environment variable ADMIN_PASSWORD' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
	}

	// 3. 登录（session + 2FA + 限流 + CSRF 防护 + Secure Cookie）
	if (url.pathname === '/api/auth/login' && method === 'POST') {
		// CSRF 防护：验证 Origin 或 Referer 是否与请求自身的 Host 匹配（同源校验）
		// 使用 Host 头而非硬编码域名列表，确保自定义域名也能正常使用
		const host = request.headers.get('Host');
		const origin = request.headers.get('Origin');
		const referer = request.headers.get('Referer');
		if (origin) {
			try {
				const originUrl = new URL(origin);
				if (originUrl.hostname !== host && originUrl.hostname !== 'localhost') {
					return new Response(JSON.stringify({ error: 'CSRF: Invalid origin' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
				}
			} catch {
				return new Response(JSON.stringify({ error: 'CSRF: Invalid origin' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
			}
		} else if (referer) {
			try {
				const refererUrl = new URL(referer);
				if (refererUrl.hostname !== host && refererUrl.hostname !== 'localhost') {
					return new Response(JSON.stringify({ error: 'CSRF: Invalid referer' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
				}
			} catch {
				return new Response(JSON.stringify({ error: 'CSRF: Invalid referer' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
			}
		}
		// 无 Origin 且无 Referer（如 curl 等非浏览器客户端）时放行
		// 限流：同一 IP 5 分钟内最多 5 次失败
		const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
		const rateCheck = await checkRateLimit(env, clientIp);
		if (!rateCheck.allowed) {
			return new Response(JSON.stringify({
				error: `登录过于频繁，请 ${rateCheck.retryAfter} 秒后再试`
			}), {
				status: 429,
				headers: {
					'Content-Type': 'application/json',
					'Retry-After': String(rateCheck.retryAfter)
				}
			});
		}

		const { password, totpCode, tempToken } = await request.json();
		const expectedPassword = env.ADMIN_PASSWORD ? env.ADMIN_PASSWORD.trim() : '';

		// 如果携带有 tempToken，说明是 2FA 第二步验证
		if (tempToken) {
			const tempData = await getTemp2FAToken(env, tempToken);
			if (!tempData) {
				return new Response(JSON.stringify({ error: '2FA 验证已过期，请重新登录' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
			}
			if (!totpCode) {
				return new Response(JSON.stringify({ error: '请输入 2FA 验证码' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
			}
			const secret = await get2FASecret(env);
			if (!secret) {
				return new Response(JSON.stringify({ error: '2FA 未配置' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
			}
			const valid = await verifyTOTP(secret, totpCode);
			if (!valid) {
				await recordFailedAttempt(env, clientIp);
				ctx.waitUntil(logLoginAudit(env, clientIp, '2FA 验证码错误', request.headers.get('User-Agent') || ''));
				return new Response(JSON.stringify({ error: '2FA 验证码错误' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
			}
			// 2FA 验证通过，创建正式 session
			await deleteTemp2FAToken(env, tempToken);
			ctx.waitUntil(logLoginAudit(env, clientIp, '登录成功 (2FA)', request.headers.get('User-Agent') || ''));
			const token = await createSession(env, tempData.adminHash, true);
			return createAuthSuccessResponse(token);
		}

		// 第一步：验证密码（恒定时间比较，防时序侧信道）
		if (!constantTimeEqual(password, expectedPassword)) {
			await recordFailedAttempt(env, clientIp);
			// 记录登录审计日志
			ctx.waitUntil(logLoginAudit(env, clientIp, '密码错误', request.headers.get('User-Agent') || ''));
			return new Response(JSON.stringify({ error: '密码错误' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}

		const expectedHash = await sha256(expectedPassword);

		// 检查是否启用了 2FA
		const twoFAEnabled = await is2FAEnabled(env);
		if (twoFAEnabled) {
			const secret = await get2FASecret(env);
			if (secret) {
				// 验证 TOTP 码（如果用户在第一步就同时提供了 TOTP 码）
				if (totpCode) {
					const valid = await verifyTOTP(secret, totpCode);
					if (valid) {
						// TOTP 验证通过，直接创建 session
						const token = await createSession(env, expectedHash, true);
						ctx.waitUntil(logLoginAudit(env, clientIp, '登录成功 (2FA 一步验证)', request.headers.get('User-Agent') || ''));
						return createAuthSuccessResponse(token);
					}
					// TOTP 验证失败，记录失败并计入限流
					await recordFailedAttempt(env, clientIp);
					ctx.waitUntil(logLoginAudit(env, clientIp, '2FA 验证码错误 (一步验证)', request.headers.get('User-Agent') || ''));
					// 仍然需要先经过 2FA 步骤
				}
				// 需要 2FA 第二步
				const tempToken = await createTemp2FAToken(env, expectedHash);
				return new Response(JSON.stringify({ 
					success: true, 
					needs2fa: true, 
					tempToken: tempToken 
				}), {
					headers: { 'Content-Type': 'application/json' }
				});
			}
		}

		// 没有 2FA 或 2FA 未启用，直接创建 session
		const token = await createSession(env, expectedHash);
		ctx.waitUntil(logLoginAudit(env, clientIp, '登录成功', request.headers.get('User-Agent') || ''));
		return createAuthSuccessResponse(token);
	}

	// 4. 退出登录（清除 session + 删除 Cookie）
	if (url.pathname === '/api/auth/logout' && method === 'POST') {
		// 从 Cookie 或 Authorization 中取出 token 并删除 session
		const cookies = request.headers.get('Cookie') || '';
		const cookieMatch = cookies.match(/admin_token=([^;]+)/);
		let token = cookieMatch ? cookieMatch[1] : null;
		if (!token) {
			const authHeader = request.headers.get('Authorization');
			if (authHeader && authHeader.startsWith('Bearer ')) {
				token = authHeader.substring(7);
			}
		}
		if (token) await deleteSession(env, token);

		return new Response(JSON.stringify({ success: true }), {
			headers: {
				'Content-Type': 'application/json',
				'Set-Cookie': `admin_token=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0`
			}
		});
	}

	// 5. 2FA 状态查询
	if (url.pathname === '/api/auth/2fa/status' && method === 'GET') {
		const isAdmin = await checkAdminAuth(request, env);
		if (!isAdmin) {
			return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}
		const enabled = await is2FAEnabled(env);
		return new Response(JSON.stringify({ enabled }), {
			headers: { 'Content-Type': 'application/json' }
		});
	}

	// 6. 2FA 设置 - 生成密钥
	if (url.pathname === '/api/auth/2fa/setup' && method === 'POST') {
		const isAdmin = await checkAdminAuth(request, env);
		if (!isAdmin) {
			return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}
		const secret = await generateTOTPSecret();
		// 暂存，等待验证后启用
		await env.KV.put('2fa_pending_secret', secret, { expirationTtl: 600 });
		// 生成 otpauth URI
		const issuer = encodeURIComponent('W-ai-api');
		const otpauth = `otpauth://totp/${issuer}:${issuer}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
		return new Response(JSON.stringify({ secret, otpauth }), {
			headers: { 'Content-Type': 'application/json' }
		});
	}

	// 7. 2FA 验证并启用
	if (url.pathname === '/api/auth/2fa/verify-setup' && method === 'POST') {
		const isAdmin = await checkAdminAuth(request, env);
		if (!isAdmin) {
			return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}
		const { code } = await request.json();
		if (!code) {
			return new Response(JSON.stringify({ error: '请输入验证码' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}
		const pendingSecret = await env.KV.get('2fa_pending_secret');
		if (!pendingSecret) {
			return new Response(JSON.stringify({ error: '未找到待验证的密钥，请重新开始设置' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}
		const valid = await verifyTOTP(pendingSecret, code);
		if (!valid) {
			return new Response(JSON.stringify({ error: '验证码错误，请重试' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}
		// 验证通过，保存密钥并启用 2FA
		await set2FASecret(env, pendingSecret);
		await set2FAEnabled(env, true);
		await env.KV.delete('2fa_pending_secret');
		return new Response(JSON.stringify({ success: true, message: '2FA 已成功启用' }), {
			headers: { 'Content-Type': 'application/json' }
		});
	}

	// 8. 禁用 2FA
	if (url.pathname === '/api/auth/2fa/disable' && method === 'POST') {
		const isAdmin = await checkAdminAuth(request, env);
		if (!isAdmin) {
			return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
		}
		const { code } = await request.json();
		if (!code) {
			return new Response(JSON.stringify({ error: '请输入当前 2FA 验证码以确认禁用' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}
		const secret = await get2FASecret(env);
		if (!secret) {
			return new Response(JSON.stringify({ error: '2FA 未启用' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}
		const valid = await verifyTOTP(secret, code);
		if (!valid) {
			return new Response(JSON.stringify({ error: '验证码错误' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
		}
		await set2FAEnabled(env, false);
		await env.KV.delete('2fa_secret');
		return new Response(JSON.stringify({ success: true, message: '2FA 已禁用' }), {
			headers: { 'Content-Type': 'application/json' }
		});
	}

	// 9. 公开的用量汇总（首页未登录时也能看到）
	if (url.pathname === '/api/usage/summary') {
		if (method === 'GET') {
			const cached = await getCachedSummary(env);
			if (cached) {
				return new Response(JSON.stringify(cached), { headers: { 'Content-Type': 'application/json' } });
			}

			const accounts = await getAccounts(env);
			if (accounts.length === 0) {
				return new Response(JSON.stringify({
					totalNeuronsToday: 0,
					totalAccounts: 0,
					needUpdate: false
				}), { headers: { 'Content-Type': 'application/json' } });
			}

			// 读取缓存的卡片明细来检查更新时间
			const detailsRow = await env.DB.prepare('SELECT data FROM usage_cache WHERE cache_key = ?').bind('cache_usage_details').first();
			let cacheMap = {};
			if (detailsRow && detailsRow.data) {
				try {
					cacheMap = JSON.parse(detailsRow.data) || {};
				} catch (e) { }
			}

			// 判断是否有任意一个账号的更新时间超过了 20 分钟 (20 * 60 * 1000)
			const now = Date.now();
			const hasOutdated = accounts.some(account => {
				const lastUpdated = cacheMap[account.id]?.timestamp || 0;
				return (now - lastUpdated) > 20 * 60 * 1000;
			});

			// 计算当前缓存中的汇总数据和模型占比
			let totalNeuronsToday = 0;
			let modelsToday = {};
			accounts.forEach(account => {
				const cachedItem = cacheMap[account.id];
				if (cachedItem) {
					if (cachedItem.usageToday) {
						totalNeuronsToday += cachedItem.usageToday;
					}
					if (cachedItem.modelsToday) {
						cachedItem.modelsToday.forEach(m => {
							modelsToday[m.model] = (modelsToday[m.model] || 0) + m.neurons;
						});
					}
				}
			});

			// 今日消耗总量 = CF账号 + 外部服务商（AI绑定已计入CF账号用量，不再单独统计）
			// AI 绑定与外部服务商的消耗记录在 usage_logs（account_id 标记，log_date 按 UTC 写入），
			// 排除聚合行 total、ai-binding 以及已由 GraphQL 统计的 CF 账号行，避免重复计算。
			try {
				const todayStr = new Date().toISOString().split('T')[0];
				const cfIds = new Set(accounts.map(a => a.accountId));
				const rows = await env.DB.prepare(
					'SELECT account_id, SUM(neurons) as neurons FROM usage_logs WHERE log_date = ? AND account_id != \'\' GROUP BY account_id'
				).bind(todayStr).all();
				for (const r of rows.results || []) {
					if (r.account_id === 'total' || r.account_id === 'ai-binding') continue;
					if (cfIds.has(r.account_id)) continue;
					totalNeuronsToday += r.neurons || 0;
				}
			} catch (e) { /* 读取失败时忽略，仅用账号用量 */ }

			const formattedModelsToday = Object.keys(modelsToday).map(model => ({
				model,
				neurons: modelsToday[model]
			}));

			const summary = {
				totalNeuronsToday,
				totalAccounts: accounts.length,
				modelsToday: formattedModelsToday,
				needUpdate: hasOutdated
			};

			await setCachedSummary(env, summary);
			return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'POST') {
			// POST 会触发 GraphQL 刷新，仅管理员可用（GET 只读缓存，保持公开）
			const isAuthorized = await checkAdminAuth(request, env);
			if (!isAuthorized) {
				return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
			}

			const accounts = await getAccounts(env);
			if (accounts.length === 0) {
				return new Response(JSON.stringify({
					totalNeuronsToday: 0,
					totalAccounts: 0,
					totalLimit: 0,
					usagePercentage: 0,
					modelsToday: [],
					needUpdate: false
				}), { headers: { 'Content-Type': 'application/json' } });
			}

			// 刷新最老数据的 20 个账号
			const cacheMap = await refreshAccountsUsage(env, accounts, 20);

			// 计算最新总量和模型占比
			let totalNeuronsToday = 0;
			let modelsToday = {};
			accounts.forEach(account => {
				const cachedItem = cacheMap[account.id];
				if (cachedItem) {
					if (cachedItem.usageToday) {
						totalNeuronsToday += cachedItem.usageToday;
					}
					if (cachedItem.modelsToday) {
						cachedItem.modelsToday.forEach(m => {
							modelsToday[m.model] = (modelsToday[m.model] || 0) + m.neurons;
						});
					}
				}
			});

			// 今日消耗总量 = CF账号 + AI绑定 + 外部服务商（排除聚合行 total 及已统计的 CF 账号行）
			try {
				const todayStr = new Date().toISOString().split('T')[0];
				const cfIds = new Set(accounts.map(a => a.accountId));
				const rows = await env.DB.prepare(
					'SELECT account_id, SUM(neurons) as neurons FROM usage_logs WHERE log_date = ? AND account_id != \'\' GROUP BY account_id'
				).bind(todayStr).all();
				for (const r of rows.results || []) {
					if (r.account_id === 'total' || r.account_id === 'ai-binding') continue;
					if (cfIds.has(r.account_id)) continue;
					totalNeuronsToday += r.neurons || 0;
				}
			} catch (e) { /* 读取失败时忽略，仅用账号用量 */ }

			const formattedModelsToday = Object.keys(modelsToday).map(model => ({
				model,
				neurons: modelsToday[model]
			}));

			const totalLimit = accounts.length * 10000;
			const usagePercentage = totalLimit > 0 ? parseFloat(((totalNeuronsToday / totalLimit) * 100).toFixed(2)) : 0;

			const summary = {
				totalNeuronsToday,
				totalAccounts: accounts.length,
				totalLimit,
				usagePercentage,
				modelsToday: formattedModelsToday,
				needUpdate: false
			};

			await setCachedSummary(env, summary);
			return new Response(JSON.stringify(summary), { headers: { 'Content-Type': 'application/json' } });
		}
	}

	// --------------------------------------------------
	// 下面这些都是需要登录后才能访问的接口
	// --------------------------------------------------
	const isAuthorized = await checkAdminAuth(request, env);
	if (!isAuthorized) {
		return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
	}

	function maskAccountId(id) {
		if (!id || id === '(built-in)') return id;
		return id.length > 10
			? id.slice(0, 6) + '...' + id.slice(-4)
			: id.slice(0, 4) + '...';
	}

	// 一键合并最近 7 天（默认）以外的 usage_logs 为汇总行，压缩历史数据量
	// 早于 cutoff（今天-7 天）的所有行（明细 + 此前已合并的汇总行）全部归并到 cutoff 当天，
	// 按 (账号, 模型) 分组汇总，密钥一并覆盖为 merged；已合并行的请求数/成功数从 meta 还原。
	// 按账号分批原子执行（INSERT 该账号汇总 + DELETE 该账号旧行 同一 batch），可安全重跑。
	if (url.pathname === '/api/usage/merge-old' && method === 'POST') {
		try {
			const days = Math.max(1, parseInt(url.searchParams.get('days') || '7', 10) || 7);
			const cutoff = new Date(Date.now() - days * 86400000).toISOString().split('T')[0]; // 与 log_date 同口径（UTC）
			const rows = await env.DB.prepare(
				'SELECT account_id, model, ' +
				'SUM(CASE WHEN json_extract(meta, \'$.merged\') = 1 THEN json_extract(meta, \'$.requests\') ELSE 1 END) as cnt, ' +
				'SUM(CASE WHEN json_extract(meta, \'$.merged\') = 1 THEN json_extract(meta, \'$.success\') ELSE success END) as success_sum, ' +
				'SUM(neurons) as total_neurons, SUM(prompt_tokens) as total_prompt, SUM(completion_tokens) as total_completion, ' +
				'SUM(duration_ms) as total_duration, MAX(created_at) as last_ts ' +
				'FROM usage_logs WHERE log_date < ? ' +
				'GROUP BY account_id, model'
			).bind(cutoff).all();
			const groups = rows.results || [];
			if (groups.length === 0) {
				return new Response(JSON.stringify({ success: true, merged: 0, deleted: 0, cutoff, message: `没有早于 ${cutoff} 的数据需要合并` }), { headers: { 'Content-Type': 'application/json' } });
			}
			// 按账号分桶，每桶一个原子 batch（INSERT 该账号汇总 + DELETE 该账号旧行）
			const byAccount = new Map();
			for (const r of groups) {
				const key = r.account_id || '';
				if (!byAccount.has(key)) byAccount.set(key, []);
				byAccount.get(key).push(r);
			}
			let merged = 0, deleted = 0;
			for (const [accountId, rs] of byAccount) {
				const stmts = rs.map(r => {
					const meta = JSON.stringify({ merged: true, requests: r.cnt, success: r.success_sum });
					return env.DB.prepare(
						'INSERT INTO usage_logs (log_date, key_id, account_id, model, success, neurons, prompt_tokens, completion_tokens, duration_ms, meta, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
					).bind(cutoff, 'merged', accountId, r.model, r.success_sum, r.total_neurons, r.total_prompt, r.total_completion, r.total_duration, meta, r.last_ts);
				});
				stmts.push(env.DB.prepare(
					'DELETE FROM usage_logs WHERE log_date < ? AND account_id = ?'
				).bind(cutoff, accountId));
				await env.DB.batch(stmts);
				merged += rs.length;
				deleted += rs.reduce((s, r) => s + r.cnt, 0);
			}
			const message = `已将 ${cutoff} 之前的数据合并为 ${merged} 条汇总记录（归并至 ${cutoff} 当天，明细 ${deleted} 条）`;
			return new Response(JSON.stringify({ success: true, merged, deleted, cutoff, message }), { headers: { 'Content-Type': 'application/json' } });
		} catch (e) {
			return new Response(JSON.stringify({ success: false, error: e.message }), { headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 一键重建 usage_logs 表并重排 id（从 1 重新连续编号）。结构不可逆，先备份再执行：
	//  1) CREATE TABLE usage_logs_backup_<ts> AS SELECT * FROM usage_logs   ---- 完整备份（保原 id）
	//  2) CREATE TABLE usage_logs_new ... 重建表结构（id INTEGER PRIMARY KEY AUTOINCREMENT）
	//  3) INSERT INTO usage_logs_new (去 id 列) SELECT ... ORDER BY created_at ---- 重排 id = 1..N
	//  4) 原子交换：DROP 旧表 + RENAME 新表
	if (url.pathname === '/api/usage/reindex-id' && method === 'POST') {
		const tempTable = 'usage_logs_new_reindex';
		const dataCols = ['log_date', 'key_id', 'account_id', 'model', 'success', 'neurons', 'prompt_tokens', 'completion_tokens', 'duration_ms', 'meta', 'created_at'];
		try {
			// 1) 备份
			const ts = Date.now();
			const backupTable = 'usage_logs_backup_' + ts;
			await env.DB.prepare('DROP TABLE IF EXISTS ' + tempTable).run();
			await env.DB.prepare('DROP TABLE IF EXISTS ' + backupTable).run();
			await env.DB.prepare('CREATE TABLE ' + backupTable + ' AS SELECT * FROM usage_logs').run();
			const srcCount = await env.DB.prepare('SELECT COUNT(*) as c FROM usage_logs').first();
			if (!srcCount || srcCount.c === undefined) {
				return new Response(JSON.stringify({ success: false, error: '无法读取 usage_logs' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
			}
			if (srcCount.c === 0) {
				const m = `usage_logs 为空，无需重排（已生成空备份 ${backupTable}）`;
				return new Response(JSON.stringify({ success: true, backupTable, count: 0, message: m }), { headers: { 'Content-Type': 'application/json' } });
			}
			// 2) 重建表结构：读取原表每列的真实类型，保证统计语义(dbc_num/success/token等)不变
			const colInfo = await env.DB.prepare('PRAGMA table_info(usage_logs)').all();
			const typeByName = {};
			for (const c of (colInfo.results || [])) typeByName[c.name] = c.type || 'TEXT';
			const colDefs = dataCols.map(c => '"' + c + '" ' + (typeByName[c] || 'TEXT')).join(', ');
			await env.DB.prepare(
				'CREATE TABLE ' + tempTable + ' (id INTEGER PRIMARY KEY AUTOINCREMENT, ' + colDefs + ')'
			).run();
			// 3) 按时间顺序重新写入，id 自动从 1 分配
			await env.DB.prepare(
				'INSERT INTO ' + tempTable + ' (' + dataCols.join(', ') + ') ' +
				'SELECT ' + dataCols.join(', ') + ' FROM usage_logs ORDER BY created_at ASC, id ASC'
			).run();
			const newCount = await env.DB.prepare('SELECT COUNT(*) as c FROM ' + tempTable).first();
			// 4) 原子交换
			await env.DB.batch([
				env.DB.prepare('DROP TABLE usage_logs'),
				env.DB.prepare('ALTER TABLE ' + tempTable + ' RENAME TO usage_logs')
			]);
			const message = `已重建 usage_logs，id 从 1 重新连续编号（共 ${newCount.c} 行）。完整备份保留在：${backupTable}`;
			return new Response(JSON.stringify({ success: true, count: newCount.c, backupTable, message }), { headers: { 'Content-Type': 'application/json' } });
		} catch (e) {
			// 失败时清理临时表，原表不动（如步骤 4 交换失败则回退备份）——尽量不丢数据
			try { await env.DB.prepare('DROP TABLE IF EXISTS ' + tempTable).run(); } catch (_) {}
			return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 只返回 usage_logs 备份表名（名称 + 行数），绝不返回备份内容/详情字段
	if (url.pathname === '/api/usage/backups' && method === 'GET') {
		try {
			const tables = await env.DB.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'usage_logs_backup_%' ORDER BY name"
			).all();
			const list = [];
			for (const t of (tables.results || [])) {
				const cnt = await env.DB.prepare('SELECT COUNT(*) as c FROM "' + t.name + '"').first();
				list.push({ table: t.name, rows: cnt?.c || 0 });
			}
			return new Response(JSON.stringify({ success: true, backups: list }), { headers: { 'Content-Type': 'application/json' } });
		} catch (e) {
			return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 下载某个备份表：仅接受形如 usage_logs_backup_<数字时间戳> 的表名，导出为 CSV 供用户下载保存
	if (url.pathname === '/api/usage/backups/download' && method === 'GET') {
		try {
			const table = url.searchParams.get('table') || '';
			if (!/^usage_logs_backup_[0-9]+$/.test(table)) {
				return new Response(JSON.stringify({ success: false, error: '非法备份表名' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
			}
			const exists = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").bind(table).first();
			if (!exists) {
				return new Response(JSON.stringify({ success: false, error: '备份表不存在' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
			}
			const rows = await env.DB.prepare('SELECT * FROM "' + table + '" ORDER BY id ASC, created_at ASC').all();
			const cols = ['id', 'log_date', 'key_id', 'account_id', 'model', 'success', 'neurons', 'prompt_tokens', 'completion_tokens', 'duration_ms', 'meta', 'created_at'];
			// 对 key_id / account_id 打码：保留前 3 后 3，中间用 6 个 * 代替；过短或空值（如系统标记）保留原样
			const mask = v => {
				if (v === null || v === undefined) return '';
				const s = String(v);
				if (s.length <= 6) return s;
				return s.slice(0, 3) + '******' + s.slice(-3);
			};
			const esc = v => { const s = v === null || v === undefined ? '' : String(v); return '"' + s.replace(/"/g, '""') + '"'; };
			const lines = [cols.join(',')];
			for (const r of (rows.results || [])) {
				lines.push(cols.map(c => {
					let v = r[c];
					if (c === 'key_id' || c === 'account_id') v = mask(v);
					return esc(v);
				}).join(','));
			}
			return new Response(lines.join('\n'), {
				status: 200,
				headers: {
					'Content-Type': 'text/csv; charset=utf-8',
					'Content-Disposition': 'attachment; filename="' + table + '.csv"'
				}
			});
		} catch (e) {
			return new Response(JSON.stringify({ success: false, error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
		}
	}

	if (url.pathname === '/api/accounts') {
		if (method === 'GET') {
			let accounts = await getAccounts(env);
			// 如果 AI Binding 已配置，加入列表
			if (env.AI) {
				const bindingConfig = await getBindingConfig(env);
				accounts = [
					{
						id: 'ai-binding',
						name: 'AI Binding',
						accountId: '(built-in)',
						apiToken: '(binding)',
						status: bindingConfig.enabled !== false ? 'active' : 'inactive',
						priority: bindingConfig.priority || 0,
						_isBinding: true
					},
					...accounts
				];
			}
			const masked = accounts.map(a => ({
				...a,
				accountId: maskAccountId(a.accountId),
				apiToken: a.apiToken
					? a.apiToken.slice(0, 4) + '****' + a.apiToken.slice(-4)
					: a.apiToken
			}));
			return new Response(JSON.stringify(masked), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'POST') {
			const { id, name, accountId, apiToken, priority } = await request.json();

			// AI Binding 优先级编辑
			if (id === 'ai-binding') {
				if (priority !== undefined) {
					const bindingConfig = await getBindingConfig(env);
					bindingConfig.priority = priority;
					await saveBindingConfig(env, bindingConfig);
				}
				return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
			}

			if (!accountId || !apiToken) {
				return new Response(JSON.stringify({ error: 'AccountId and ApiToken are required' }), { status: 400 });
			}

			if (priority !== undefined) {
				const accounts = await getAccounts(env);
				const providers = await getExternalProviders(env);
				const dupAccount = accounts.find(a => a.id !== id && (a.priority || 0) === priority);
				const dupProvider = providers.find(p => (p.priority || 0) === priority);
				if (dupAccount || dupProvider) {
					const dup = dupAccount || dupProvider;
					return new Response(JSON.stringify({
						error: `Priority ${priority} is already used by "${dup.name || dup.id}"`
					}), { status: 409 });
				}
			}

			let accounts = await getAccounts(env);
			if (id) {
				// 编辑已有账号
				accounts = accounts.map(a => {
					if (a.id === id) {
						const updatedToken = (apiToken && apiToken.includes('****')) ? a.apiToken : apiToken;
						const updatedAccountId = (accountId && accountId.includes('...')) ? a.accountId : accountId;
						return { ...a, name: name || a.name, accountId: updatedAccountId, apiToken: updatedToken, priority: priority !== undefined ? priority : (a.priority || 0) };
					}
					return a;
				});
			} else {
				// 新增账号
				accounts.push({
					id: crypto.randomUUID(),
					name: name || 'CF Account',
					accountId,
					apiToken,
					status: 'active',
					priority: priority || 0
				});
			}
			await saveAccounts(env, accounts);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'DELETE') {
			const { id } = await request.json();
			if (id === 'ai-binding') {
				return new Response(JSON.stringify({ error: 'AI Binding 不允许删除' }), { status: 400 });
			}
			let accounts = await getAccounts(env);
			accounts = accounts.filter(a => a.id !== id);
			await saveAccounts(env, accounts);
			// 清理引用该账号的 API 密钥，避免密钥被限制到已删除的后端而全部请求静默失败
			await stripProviderFromKeys(env, id);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'PATCH') {
			const { id, status } = await request.json();
			// AI Binding 开关
			if (id === 'ai-binding') {
				if (status === 'active' || status === 'inactive') {
					const bindingConfig = await getBindingConfig(env);
					bindingConfig.enabled = (status === 'active');
					await saveBindingConfig(env, bindingConfig);
				}
				return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
			}
			let accounts = await getAccounts(env);
			const idx = accounts.findIndex(a => a.id === id);
			if (idx === -1) {
				return new Response(JSON.stringify({ error: 'Account not found' }), { status: 404 });
			}
			if (status === 'active' || status === 'inactive') {
				accounts[idx].status = status;
			}
			await saveAccounts(env, accounts);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 7. 测试账号是否能正常连接
	if (url.pathname === '/api/accounts/test' && method === 'POST') {
		const { id, accountId, apiToken } = await request.json();
		let targetAccountId = accountId;
		let targetApiToken = apiToken;

		if (id) {
			const accounts = await getAccounts(env);
			const acc = accounts.find(a => a.id === id);
			if (acc) {
				if (!targetAccountId || targetAccountId.includes('...')) targetAccountId = acc.accountId;
				if (!targetApiToken || targetApiToken.includes('****')) {
					targetApiToken = acc.apiToken;
				}
			}
		}

		if (!targetAccountId || !targetApiToken) {
			return new Response(JSON.stringify({ success: false, error: 'Account info not found' }), { status: 400 });
		}

		const [readResult, editResult, analyticsResult] = await Promise.all([
			// 1. Workers AI > Read
			(async () => {
				try {
					const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${targetAccountId}/ai/models/search?limit=1`, {
						method: 'GET',
						headers: {
							'Authorization': `Bearer ${targetApiToken}`,
							'Content-Type': 'application/json'
						}
					});
					const data = await res.json();
					if (res.ok && data.success !== false) {
						return { success: true };
					}
					return { success: false, error: data.errors?.[0]?.message || `HTTP ${res.status}` };
				} catch (e) {
					return { success: false, error: e.message };
				}
			})(),
			// 2. Workers AI > Edit
			(async () => {
				try {
					const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${targetAccountId}/ai/run/@cf/google/embeddinggemma-300m`, {
						method: 'POST',
						headers: {
							'Authorization': `Bearer ${targetApiToken}`,
							'Content-Type': 'application/json'
						},
						body: JSON.stringify({ text: ['test'] })
					});
					const data = await res.json();
					if (res.ok && data.success !== false) {
						return { success: true };
					}
					return { success: false, error: data.errors?.[0]?.message || `HTTP ${res.status}` };
				} catch (e) {
					return { success: false, error: e.message };
				}
			})(),
			// 3. Account Analytics > Read
			(async () => {
				try {
					const query = `
						query GetAIUsage($accountId: String!, $start: String!) {
							viewer {
								accounts(filter: { accountTag: $accountId }) {
									aiInferenceAdaptiveGroups(
										filter: { datetime_geq: $start }
										limit: 1
									) {
										count
									}
								}
							}
						}
					`;
					const todayUTC = new Date();
					todayUTC.setUTCHours(0, 0, 0, 0);
					const startToday = todayUTC.toISOString().split('.')[0] + 'Z';

					const res = await fetch(`https://api.cloudflare.com/client/v4/graphql`, {
						method: 'POST',
						headers: {
							'Authorization': `Bearer ${targetApiToken}`,
							'Content-Type': 'application/json'
						},
						body: JSON.stringify({
							query,
							variables: {
								accountId: targetAccountId,
								start: startToday
							}
						})
					});
					const data = await res.json();
					if (res.ok && !data.errors && data.data?.viewer?.accounts) {
						return { success: true };
					}
					return { success: false, error: data.errors?.[0]?.message || `HTTP ${res.status}` };
				} catch (e) {
					return { success: false, error: e.message };
				}
			})()
		]);

		const allSuccess = readResult.success && editResult.success && analyticsResult.success;
		let overallError = null;
		if (!allSuccess) {
			const failedPerms = [];
			if (!readResult.success) failedPerms.push(`Workers AI > Read (${readResult.error})`);
			if (!editResult.success) failedPerms.push(`Workers AI > Edit (${editResult.error})`);
			if (!analyticsResult.success) failedPerms.push(`Account Analytics > Read (${analyticsResult.error})`);
			overallError = failedPerms.join('; ');
		}

		return new Response(JSON.stringify({
			success: allSuccess,
			error: overallError,
			permissions: {
				workersAiRead: readResult,
				workersAiEdit: editResult,
				accountAnalyticsRead: analyticsResult
			}
		}), { headers: { 'Content-Type': 'application/json' } });
	}

	// 外部服务商管理
	if (url.pathname === '/api/external-providers') {
		if (method === 'GET') {
			const providers = await getExternalProviders(env);

			// 查询所有外部服务商的总用量（神经元和费用）
			let totalUsageMap = {};
			if (providers.length > 0) {
				const placeholders = providers.map(() => '?').join(',');
				const totalRows = await env.DB.prepare(
					`SELECT account_id, COALESCE(SUM(neurons), 0) as total_neurons FROM usage_logs WHERE account_id IN (${placeholders}) GROUP BY account_id`
				).bind(...providers.map(p => p.id)).all();
				for (const row of totalRows.results || []) {
					const neurons = row.total_neurons;
					totalUsageMap[row.account_id] = {
						totalNeurons: neurons,
						totalCost: Math.round((neurons / 1000) * 0.011 * 10000) / 10000
					};
				}
			}

			// 查询今日用量（用于每日限额显示）
			const today = new Date().toISOString().split('T')[0];
			let todayUsageMap = {};
			if (providers.length > 0) {
				const placeholders = providers.map(() => '?').join(',');
				const todayRows = await env.DB.prepare(
					`SELECT account_id, COALESCE(SUM(neurons), 0) as today_neurons FROM usage_logs WHERE account_id IN (${placeholders}) AND log_date = ? GROUP BY account_id`
				).bind(...providers.map(p => p.id), today).all();
				for (const row of todayRows.results || []) {
					todayUsageMap[row.account_id] = row.today_neurons;
				}
			}

			const masked = providers.map(p => {
				const totalUsage = totalUsageMap[p.id] || { totalNeurons: 0, totalCost: 0 };
				return {
					...p,
					apiKey: p.apiKey
						? p.apiKey.slice(0, 4) + '****' + p.apiKey.slice(-4)
						: p.apiKey,
					totalNeurons: totalUsage.totalNeurons,
					totalCost: totalUsage.totalCost,
					todayNeurons: todayUsageMap[p.id] || 0
				};
			});
			return new Response(JSON.stringify(masked), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'POST') {
			const { id, name, baseUrl, apiKey, priority, modelMap, dailyNeuronLimit } = await request.json();
			if (!baseUrl || !apiKey) {
				return new Response(JSON.stringify({ error: 'Base URL and API Key are required' }), { status: 400 });
			}

			if (priority !== undefined) {
				const accounts = await getAccounts(env);
				const providers = await getExternalProviders(env);
				const dupProvider = providers.find(p => p.id !== id && (p.priority || 0) === priority);
				const dupAccount = accounts.find(a => (a.priority || 0) === priority);
				if (dupProvider || dupAccount) {
					const dup = dupProvider || dupAccount;
					return new Response(JSON.stringify({
						error: `Priority ${priority} is already used by "${dup.name || dup.id}"`
					}), { status: 409 });
				}
			}

			let providers = await getExternalProviders(env);
			if (id) {
				// 编辑
				providers = providers.map(p => {
					if (p.id === id) {
						const updatedKey = (apiKey.includes('****')) ? p.apiKey : apiKey;
						return { ...p, name: name || p.name, baseUrl, apiKey: updatedKey, priority: priority !== undefined ? priority : (p.priority || 0), modelMap: modelMap || p.modelMap || {}, dailyNeuronLimit: dailyNeuronLimit !== undefined ? dailyNeuronLimit : (p.dailyNeuronLimit || 0) };
					}
					return p;
				});
			} else {
				// 新增
				providers.push({
					id: crypto.randomUUID(),
					name: name || 'External Provider',
					baseUrl,
					apiKey,
					priority: priority || 0,
					status: 'active',
					modelMap: modelMap || {},
					dailyNeuronLimit: dailyNeuronLimit || 0
				});
			}
			await saveExternalProviders(env, providers);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'PATCH') {
			const { id, status } = await request.json();
			let providers = await getExternalProviders(env);
			const idx = providers.findIndex(p => p.id === id);
			if (idx === -1) {
				return new Response(JSON.stringify({ error: 'Provider not found' }), { status: 404 });
			}
			if (status === 'active' || status === 'inactive') {
				providers[idx].status = status;
			}
			await saveExternalProviders(env, providers);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'DELETE') {
			const { id } = await request.json();
			let providers = await getExternalProviders(env);
			providers = providers.filter(p => p.id !== id);
			await saveExternalProviders(env, providers);
			// 清理引用该服务商的 API 密钥，避免密钥被限制到已删除的后端而全部请求静默失败
			await stripProviderFromKeys(env, id);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 测试外部服务商连接
	if (url.pathname === '/api/external-providers/test' && method === 'POST') {
		const { id, baseUrl, apiKey } = await request.json();
		let targetUrl = baseUrl;
		let targetKey = apiKey;

		if (id) {
			const providers = await getExternalProviders(env);
			const p = providers.find(x => x.id === id);
			if (p) {
				if (!targetUrl) targetUrl = p.baseUrl;
				if (!targetKey || targetKey.includes('****')) {
					targetKey = p.apiKey;
				}
			}
		}

		if (!targetUrl || !targetKey) {
			return new Response(JSON.stringify({ success: false, error: 'Provider info not found' }), { status: 400 });
		}

		try {
			const baseUrlClean = targetUrl.replace(/\/+$/, '');

			// 1. 标准 OpenAI 兼容探测：GET /models 拉取模型列表
			const res = await fetch(`${baseUrlClean}/models`, {
				method: 'GET',
				headers: { 'Authorization': `Bearer ${targetKey}` }
			});
			if (res.ok) {
				const data = await res.json();
				const models = (data.data || []).map(m => m.id);
				return new Response(JSON.stringify({ success: true, models }), { headers: { 'Content-Type': 'application/json' } });
			}

			// 2. 部分服务商/中转不暴露 /models 端点，降级用最小 chat 请求验证连通性与鉴权
			let chatRes;
			try {
				chatRes = await fetch(`${baseUrlClean}/chat/completions`, {
					method: 'POST',
					headers: {
						'Authorization': `Bearer ${targetKey}`,
						'Content-Type': 'application/json'
					},
					body: JSON.stringify({
						model: 'test',
						messages: [{ role: 'user', content: 'ping' }],
						max_tokens: 1
					})
				});
			} catch (chatErr) {
				const modelsErr = await res.text();
				return new Response(JSON.stringify({
					success: false,
					error: `models 端点 HTTP ${res.status}: ${(modelsErr || '').substring(0, 500)} | chat 请求网络错误: ${chatErr.message}`
				}), { headers: { 'Content-Type': 'application/json' } });
			}

			// 收到 401/403 说明鉴权失败
			if (chatRes.status === 401 || chatRes.status === 403) {
				const chatErr = await chatRes.text();
				return new Response(JSON.stringify({
					success: false,
					error: `认证失败（HTTP ${chatRes.status}）: ${(chatErr || '').substring(0, 500)}`
				}), { headers: { 'Content-Type': 'application/json' } });
			}

			// 其它任意 HTTP 状态都说明网络 + 鉴权 + 服务商在线（模型名无效也会返回 4xx）
			return new Response(JSON.stringify({
				success: true,
				models: [],
				note: `models 端点不可用（HTTP ${res.status}），已通过 chat/completions 验证连通性（HTTP ${chatRes.status}）。若返回 4xx 通常是测试用的模型名不存在，实际模型名以服务商为准`
			}), { headers: { 'Content-Type': 'application/json' } });
		} catch (e) {
			return new Response(JSON.stringify({ success: false, error: e.message }), { headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 8. 登录后看到的详细用量统计
	if (url.pathname === '/api/accounts/usage' && method === 'GET') {
		const accounts = await getAccounts(env);
		if (accounts.length === 0) {
			return new Response(JSON.stringify({ accounts: [], accountsToday: 0, allToday: 0 }), { headers: { 'Content-Type': 'application/json' } });
		}

		// 刷新最老数据的20个账号
		const cacheMap = await refreshAccountsUsage(env, accounts, 20);

		// 构建完整结果列表，若没有缓存数据则标为 pending
		const results = accounts.map(account => {
			const cached = cacheMap[account.id];
			return {
				id: account.id,
				name: account.name,
				accountId: maskAccountId(account.accountId),
				priority: account.priority || 0,
				activeStatus: account.status || 'active',
				status: cached ? cached.status : 'pending',
				error: cached ? cached.error : undefined,
				usageToday: cached ? cached.usageToday : 0,
				modelsToday: cached ? cached.modelsToday : [],
				history: cached ? cached.history : [],
				lastUpdated: cached ? cached.timestamp : 0
			};
		});

		// 账号消耗总量 = 仅 CF 账号今日用量（GraphQL 实际值）
		const accountsToday = results.reduce((s, a) => s + (a.usageToday || 0), 0);
		// 今日消耗总量 = 账号 + AI Binding + 外部服务商
		// AI Binding 与外部服务商的消耗记录在 usage_logs 表（account_id 标记，log_date 按 UTC 写入），
		// 需排除聚合行 total 以及已由 GraphQL 统计的 CF 账号行，避免重复计算。
		let otherToday = 0;
		try {
			const todayStr = new Date().toISOString().split('T')[0];
			const cfIds = new Set(accounts.map(a => a.accountId));
			const rows = await env.DB.prepare(
				'SELECT account_id, SUM(neurons) as neurons FROM usage_logs WHERE log_date = ? AND account_id != \'\' GROUP BY account_id'
			).bind(todayStr).all();
			for (const r of rows.results || []) {
				if (r.account_id === 'total' || r.account_id === 'ai-binding') continue;
				if (cfIds.has(r.account_id)) continue;
				otherToday += r.neurons || 0;
			}
		} catch (e) { /* 读取失败时忽略，仅用账号用量 */ }

		return new Response(JSON.stringify({
			accounts: results,
			accountsToday,
			allToday: accountsToday + otherToday
		}), { headers: { 'Content-Type': 'application/json' } });
	}

	// 11.5 用量统计聚合端点（统一 模型统计 + 请求日志）
	// 无缓存：每次直接查 D1 聚合，保证后台看到的永远是最新数据。
	if (url.pathname === '/api/usage/overview' && method === 'GET') {
		try {
			const mode = url.searchParams.get('mode') || '7d';

			// 统一按 mode 解析日期范围（复用 model-stats 逻辑：中国时区/月/上月/14d/30d/7d + 30 天上限）
			let startDate, endDate;
			const _now = new Date(Date.now() + 8 * 3600 * 1000);
			const today = _now.toISOString().split('T')[0];
			if (mode === 'custom') {
				startDate = url.searchParams.get('start') || today;
				endDate = url.searchParams.get('end') || today;
			} else if (mode === 'month') {
				startDate = _now.getFullYear() + '-' + String(_now.getMonth() + 1).padStart(2, '0') + '-01';
				endDate = today;
			} else if (mode === 'lastMonth') {
				const firstOfMonth = new Date(_now.getFullYear(), _now.getMonth(), 1);
				const lastMonthEnd = new Date(firstOfMonth - 1);
				const lastMonthStart = new Date(lastMonthEnd.getFullYear(), lastMonthEnd.getMonth(), 1);
				startDate = lastMonthStart.toISOString().split('T')[0];
				endDate = lastMonthEnd.toISOString().split('T')[0];
			} else if (mode === '14d') {
				startDate = new Date(Date.now() - 13 * 86400000).toISOString().split('T')[0];
				endDate = today;
			} else {
				const days = mode === '30d' ? 30 : 7;
				startDate = new Date(Date.now() - days * 86400000).toISOString().split('T')[0];
				endDate = today;
			}
			const maxStart = new Date(new Date(endDate + 'T23:59:59').getTime() - 30 * 86400000).toISOString().split('T')[0];
			if (startDate < maxStart) startDate = maxStart;

			// 1) 模型统计（从 usage_logs 按 日期×模型 聚合）
			const mRows = await getModelStatsDaily(env, startDate, endDate);
			let mTotals = { requests: 0, success_count: 0, error_count: 0, total_neurons: 0, total_prompt_tokens: 0, total_completion_tokens: 0 };
			const dailyMap = {};
			for (const r of mRows) {
				mTotals.requests += r.requests;
				mTotals.success_count += r.success_count;
				mTotals.error_count += r.error_count;
				mTotals.total_neurons += r.total_neurons;
				mTotals.total_prompt_tokens += r.total_prompt_tokens;
				mTotals.total_completion_tokens += r.total_completion_tokens;
				if (!dailyMap[r.log_date]) dailyMap[r.log_date] = { date: r.log_date, models: {} };
				dailyMap[r.log_date].models[r.model] = {
					requests: r.requests,
					success_count: r.success_count,
					error_count: r.error_count,
					avg_duration_ms: r.avg_duration_ms,
					total_neurons: r.total_neurons
				};
			}
			const fullDaily = [];
			const cursor = new Date(startDate);
			const end = new Date(endDate + 'T23:59:59');
			while (cursor <= end) {
				const dateStr = cursor.toISOString().split('T')[0];
				fullDaily.push(dailyMap[dateStr] || { date: dateStr, models: {} });
				cursor.setDate(cursor.getDate() + 1);
			}

			// 2) 请求日志（最近 N 条，仅保留必要明细信息）
			ctx.waitUntil(cleanupOldLogs(env));
			const recentLogs = await getRecentRequestLogs(env, 5000);

			const body = JSON.stringify({
				mode,
				startDate,
				endDate,
				modelStats: { rows: mRows, totals: mTotals, daily: fullDaily },
				requestLogs: { rows: recentLogs.rows, total: recentLogs.total }
			});
			return new Response(body, { headers: { 'Content-Type': 'application/json' } });
		} catch (e) {
			return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 13. 代理接口用的自定义 API 密钥管理
	if (url.pathname === '/api/keys') {
		if (method === 'GET') {
			const keys = await getApiKeys(env);
			// 附加上今日用量
			const todayUTC = new Date();
			todayUTC.setUTCHours(0, 0, 0, 0);
			const dateStr = todayUTC.toISOString().split('T')[0];
			try {
				const usageRows = await env.DB.prepare(
					'SELECT key_id, SUM(neurons) as neurons FROM usage_logs WHERE log_date = ? GROUP BY key_id'
				).bind(dateStr).all();
				const usageMap = {};
				for (const row of usageRows.results || []) {
					usageMap[row.key_id] = row.neurons || 0;
				}
				for (const k of keys) {
					k.todayNeurons = usageMap[k.id] || 0;
				}
			} catch (_) {}
			return new Response(JSON.stringify(keys), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'POST') {
			const { id, name, key, allowedModels, providerIds, dailyNeuronLimit } = await request.json();
			if (!name) {
				return new Response(JSON.stringify({ error: 'Name is required' }), { status: 400 });
			}

			// 校验 providerIds 引用的后端是否真实存在（AI Binding / CF 账号 / 外部服务商）
			// 避免把密钥限制到已删除或不存在的服务商，导致所有请求静默失败
			if (Array.isArray(providerIds) && providerIds.length > 0) {
				const [accounts, providers] = await Promise.all([getAccounts(env), getExternalProviders(env)]);
				const validIds = new Set(['ai-binding', ...accounts.map(a => a.id), ...providers.map(p => p.id)]);
				const invalid = providerIds.filter(pid => !validIds.has(pid));
				if (invalid.length > 0) {
					return new Response(JSON.stringify({
						error: `服务商不存在或已被删除: ${invalid.join(', ')}。请返回重新选择服务商。`
					}), { status: 400, headers: { 'Content-Type': 'application/json' } });
				}
			}

			const keys = await getApiKeys(env);

			if (id) {
				// 编辑已有密钥
				const updated = keys.map(k => {
					if (k.id === id) {
						const allowed = Array.isArray(allowedModels) && allowedModels.length > 0 ? allowedModels : undefined;
						return {
							...k,
							name,
							allowedModels: allowed,
							providerIds: providerIds !== undefined ? providerIds : (k.providerIds || []),
							dailyNeuronLimit: dailyNeuronLimit !== undefined ? Number(dailyNeuronLimit) : (k.dailyNeuronLimit || 1000000)
						};
					}
					return k;
				});
				await saveApiKeys(env, updated);
				return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
			}

			// 新增
			const generatedKey = key || `sk-wa-${crypto.randomUUID().replace(/-/g, '')}`;
			keys.push({
				id: crypto.randomUUID(),
				name,
				key: generatedKey,
				createdAt: new Date().toISOString(),
				allowedModels: Array.isArray(allowedModels) && allowedModels.length > 0 ? allowedModels : undefined,
				providerIds: Array.isArray(providerIds) && providerIds.length > 0 ? providerIds : [],
				dailyNeuronLimit: dailyNeuronLimit ? Number(dailyNeuronLimit) : 1000000,
				status: 'active'
			});
			await saveApiKeys(env, keys);
			return new Response(JSON.stringify({ success: true, key: generatedKey }), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'PATCH') {
			const { id, status } = await request.json();
			let keys = await getApiKeys(env);
			const idx = keys.findIndex(k => k.id === id);
			if (idx === -1) {
				return new Response(JSON.stringify({ error: 'Key not found' }), { status: 404 });
			}
			if (status === 'active' || status === 'inactive') {
				keys[idx].status = status;
			}
			await saveApiKeys(env, keys);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'DELETE') {
			const { id } = await request.json();
			let keys = await getApiKeys(env);
			keys = keys.filter(k => k.id !== id);
			await saveApiKeys(env, keys);
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}
	}

	// 10. 获取完整模型列表（预设 + 自定义），不做缓存，保证后台改动即时生效
	if (url.pathname === '/api/models' && method === 'GET') {
		const combinedMap = await getCombinedModelMap(env);
		const modelList = Object.keys(combinedMap);
		return new Response(JSON.stringify(modelList), { headers: { 'Content-Type': 'application/json' } });
	}

	// 10b. 强制从 CF 官方 REST API 同步模型目录（需登录；POST 为主，GET 便于排查）
	if (url.pathname === '/api/models/sync' && (method === 'POST' || method === 'GET')) {
		try {
			console.error('[catalog-sync] start');
			const catalog = await loadCatalog(env, { forceRefresh: true });
			console.error('[catalog-sync] ok, models=' + catalog.modelCount);
			const payload = JSON.stringify({
				success: true,
				modelCount: catalog.modelCount,
				fetchedAt: catalog.fetchedAt
			});
			return new Response(payload, { headers: { 'Content-Type': 'application/json' } });
		} catch (e) {
			console.error('[catalog-sync] failed:', e && (e.stack || e.message) || e);
			let msg;
			try { msg = (e && e.message) || String(e); } catch (_) { msg = 'unknown error'; }
			return new Response(JSON.stringify({ success: false, error: msg }), {
				status: 502, headers: { 'Content-Type': 'application/json' }
			});
		}
	}

	// 11. 模型设置和映射
	if (url.pathname === '/api/settings') {
		if (method === 'GET') {
			const [customMap, modelNotes, enabledModels, catalog] = await Promise.all([
				getCustomModelMap(env),
				getModelNotes(env),
				getEnabledModels(env),
				getModelCatalog(env).catch(() => null)
			]);
			// defaultModelMap 完全由动态目录推导（ID → @cf 路径），无内置表
			const defaultModelMap = (catalog && catalog.idToPath) || {};
			return new Response(JSON.stringify({
				customModelMap: customMap,
				modelNotes: modelNotes,
				enabledModels: enabledModels || {},
				defaultModelMap,
				modelData: (catalog && catalog.modelData) || {},
				catalogFetchedAt: catalog ? catalog.fetchedAt : null
			}), { headers: { 'Content-Type': 'application/json' } });
		}

		if (method === 'POST') {
			const body = await request.json();
			if (body.customModelMap !== undefined) {
				if (!body.customModelMap || typeof body.customModelMap !== 'object') {
					return new Response(JSON.stringify({ error: 'Invalid customModelMap payload' }), { status: 400 });
				}
				await saveCustomModelMap(env, body.customModelMap);
			}
			if (body.modelNotes !== undefined) {
				if (typeof body.modelNotes !== 'object') {
					return new Response(JSON.stringify({ error: 'Invalid modelNotes payload' }), { status: 400 });
				}
				await saveModelNotes(env, body.modelNotes);
			}
			if (body.enabledModels !== undefined) {
				if (typeof body.enabledModels !== 'object' || body.enabledModels === null) {
					return new Response(JSON.stringify({ error: 'Invalid enabledModels payload' }), { status: 400 });
				}
				await saveEnabledModels(env, body.enabledModels);
			}
			return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
		}
	}

	return new Response(JSON.stringify({ error: 'Endpoint not found' }), { status: 404 });
}

// ----------------------------------------------------
// 前端页面处理函数（按页面拆分）
// ----------------------------------------------------

// 1. 首页 / 登录页
async function handleLandingPage(request, env, ctx) {
	return env.ASSETS.fetch(new URL('/index.html', request.url).toString());
}


// 2. 后台管理控制台页面（静态文件，_worker.js 只做权限校验）
function handleAdminPage(request, env, ctx) {
	return env.ASSETS.fetch(new URL('/admin.html', request.url).toString());
}


// 3. KV 未绑定时的报错页面
// 共享错误页面渲染器，消除三个错误页面间重复的 HTML/CSS 模板
function renderErrorPage(title, icon, contentHtml) {
	return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${title} - W-ai-api</title><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,sans-serif;background:#07080a;color:#f8fafc;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
.card{background:rgba(15,18,30,.55);border:1px solid rgba(59,130,246,.2);border-radius:20px;padding:40px;max-width:500px;width:100%;text-align:center;box-shadow:0 8px 32px rgba(0,0,0,.5)}
.icon{font-size:48px;margin-bottom:16px}
h1{font-size:24px;color:#3b82f6;margin-bottom:16px;font-weight:600}
p{color:#94a3b8;font-size:15px;line-height:1.6;margin-bottom:24px}
.hint{background:rgba(0,0,0,.25);padding:20px;border-radius:12px;font-family:monospace;font-size:13px;color:#93c5fd;text-align:left;margin-bottom:26px;border:1px solid rgba(255,255,255,.05);line-height:1.8}
</style></head><body><div class="card"><div class="icon">${icon}</div><h1>${title}</h1>${contentHtml}</div></body></html>`;
}

function handleKVError(request) {
	const url = new URL(request.url);
	if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/api/')) {
		return new Response(JSON.stringify({
			error: { message: "Cloudflare KV namespace binding 'KV' is missing. Please bind a KV namespace to 'KV' in your Worker/Pages settings.", type: "server_error" }
		}), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
	}
	const resp = new Response(renderErrorPage('KV 绑定异常', '⚠️',
		`<p>系统检测到您未在 Cloudflare 平台中为该项目绑定 KV 命名空间，或者绑定的变量名称不为 <strong>KV</strong>。这会导致数据无法保存，系统无法正常运行。</p>
		<div class="hint"><strong>解决方案：</strong><br>1. 进入您的 Cloudflare Workers/Pages 仪表盘。<br>2. 导航至 Settings → Functions (或 Settings → Variables) → KV namespace bindings。<br>3. 添加绑定，将【变量名称】设置为: <strong>KV</strong><br>4. 保存并重新部署项目即可。</div>
		<a href="https://developers.cloudflare.com/kv/learning/kv-bindings/" target="_blank" style="display:inline-block;background:linear-gradient(135deg,#1e3a8a,#2563eb);color:#fff;text-decoration:none;padding:12px 28px;border-radius:10px;font-weight:600;font-size:14px">查看官方绑定教程</a>`
	), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
	addSecurityHeaders(resp);
	return resp;
}

function handleDBError(request) {
	const resp = new Response(renderErrorPage('D1 绑定异常', '🔴',
		`<p>系统检测到 D1 数据库未绑定到当前 Worker。<br>请先创建并绑定 D1 数据库。</p>
		<div class="hint"><strong>部署步骤：</strong><br>1. 在 Cloudflare 控制台创建 D1 数据库<br>2. 在 Pages 项目设置中绑定 D1（变量名：<code>DB</code>）<br>3. 首次部署后，系统会自动创建所需的表结构</div>`
	), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
	addSecurityHeaders(resp);
	return resp;
}

function handlePasswordError(request) {
	const url = new URL(request.url);
	if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/api/')) {
		return new Response(JSON.stringify({
			error: { message: "ADMIN_PASSWORD environment variable is missing. Please add the ADMIN_PASSWORD variable to your Worker/Pages settings.", type: "server_error" }
		}), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key' } });
	}
	const resp = new Response(renderErrorPage('管理员密码未配置', '🔑',
		`<p>系统检测到您未在 Cloudflare 平台中为该项目配置 <strong>ADMIN_PASSWORD</strong> 环境变量。为了您的接口和管理后台安全，系统已拦截所有访问，直到密码配置完成。</p>
		<div class="hint"><strong>解决方案：</strong><br>1. 进入您的 Cloudflare Workers/Pages 仪表盘。<br>2. 导航至 Settings → Variables (或 Settings → Environment Variables)。<br>3. 点击【Add variable】，将【Variable name】设置为: <strong>ADMIN_PASSWORD</strong><br>4. 输入您的管理员登录密码作为其值，保存并部署即可。</div>`
	), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
	addSecurityHeaders(resp);
	return resp;
}
