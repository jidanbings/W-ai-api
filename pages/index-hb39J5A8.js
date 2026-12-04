document.getElementById('app').innerHTML = '<nav class="site-nav"><div class="nav-inner"><a class="nav-brand" href="/"><span class="logo-icon">AI</span><span class="logo-text">W-ai-api</span></a><div class="nav-links" id="navLinks"><a href="/docs/">文档中心</a><a href="/docs/pricing">模型定价</a><a href="/docs/cc-switch-guide">CC Switch</a></div><div class="nav-actions"><button class="floating-btn" id="tb1" aria-label="切换主题"></button><button class="floating-btn floating-btn-accent" id="lb1" aria-label="管理员登录"></button><button class="nav-burger" id="burger" aria-label="菜单"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12h18M3 6h18M3 18h18"/></svg></button></div></div></nav><main class="page-main"><section class="hero"><div class="hero-bg" aria-hidden="true"><span class="blob blob-1"></span><span class="blob blob-2"></span><span class="hero-grid"></span></div><div class="hero-inner"><span class="hero-badge"><span class="badge-dot"></span>W-ai-api · AI API 聚合服务</span><h1 class="hero-title">一套 API，调用<br><span class="grad-text">全球主流大模型</span></h1><p class="hero-sub">基于 Cloudflare 边缘网络，OpenAI 兼容接口，多模型自动切换，免费额度开箱即用。</p><div class="hero-cta"><a class="btn btn-primary btn-lg" href="/docs/api-guide">立即开始使用</a><a class="btn btn-secondary btn-lg" href="/docs/">查看文档</a></div><div class="hero-scroll" id="scrollDown"><span>查看实时用量</span><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></div></div></section><section class="section" id="usage"><div class="section-head"><h2 class="section-title">实时用量</h2><p class="section-sub">平台今日总消耗与各模型用量分布</p></div><div class="dashboard-grid"><div class="stat-card flex-between animate-fade-in-up delay-1"><div><div class="stat-title">今日消耗总量</div><div class="flex-baseline"><span class="neuron-value" id="n1">0</span><span class="neuron-label">Neurons</span></div></div></div><div class="stat-card animate-fade-in-up delay-2" id="mc2"><div class="public-chart-wrapper" id="w1" style="display:none"><div class="chart-col-left"><canvas id="c1"></canvas></div><div class="chart-col-right"><div class="chart-legend-scroll" id="g1"></div></div></div><div class="chart-placeholder" id="h1"><span class="spinner spinner-lg"></span><span>正在载入数据...</span></div></div></div></section><section class="section"><div class="section-head"><h2 class="section-title">核心特性</h2><p class="section-sub">为什么选择 W-ai-api</p></div><div class="feature-grid"><div class="feature-card"><div class="feature-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg></div><h3>多模型聚合</h3><p>一套接口调用 DeepSeek、GLM、Kimi 等主流模型，全平台路由自动切换。</p></div><div class="feature-card"><div class="feature-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg></div><h3>OpenAI 兼容</h3><p>标准 /v1 接口，主流 SDK 与工具开箱即用，零成本迁移现有项目。</p></div><div class="feature-card"><div class="feature-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg></div><h3>稳定可靠</h3><p>依托 Cloudflare 全球边缘网络，自动故障转移，保障服务可用性。</p></div><div class="feature-card"><div class="feature-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg></div><h3>实时统计</h3><p>用量、Token、模型分布一目了然，今日消耗实时更新。</p></div></div></section><section class="section"><div class="section-head"><h2 class="section-title">快速上手</h2><p class="section-sub">从接入到免费体验，几步搞定</p></div><div class="docs-grid"><a class="doc-entry" href="/docs/api-guide"><span class="doc-entry-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg></span><span class="doc-entry-body"><h3>API 调用指南</h3><p>Base URL、认证方式、接口示例</p></span><span class="doc-entry-arrow"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg></span></a><a class="doc-entry" href="/docs/pricing"><span class="doc-entry-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg></span><span class="doc-entry-body"><h3>模型定价</h3><p>22 个预设模型价格对比</p></span><span class="doc-entry-arrow"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg></span></a><a class="doc-entry" href="/docs/cc-switch-guide"><span class="doc-entry-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg></span><span class="doc-entry-body"><h3>CC Switch 配置指南</h3><p>Provider 添加与路由配置</p></span><span class="doc-entry-arrow"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg></span></a></div></section></main><footer class="site-footer"><div class="footer-inner"><div class="footer-brand"><div class="footer-brand-top"><span class="logo-icon">AI</span><span class="logo-text">W-ai-api</span></div><p>社区驱动的 AI API 聚合服务，一套接口调用多种主流模型，免费额度开箱即用。</p></div><div class="footer-col"><h4>站点导航</h4><a href="/">首页</a><a href="/docs/">文档中心</a></div><div class="footer-col"><h4>使用文档</h4><a href="/docs/api-guide">API 调用指南</a><a href="/docs/pricing">模型定价</a><a href="/docs/cc-switch-guide">CC Switch 配置</a></div></div><div class="footer-bottom"><span>&copy; 2026 W-ai-api</span><a href="https://github.com/jidanbings/W-ai-api" target="_blank" rel="noopener"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>GitHub</a></div></footer><div class="modal-overlay" id="m1"><div class="modal-card"><button class="close-btn" id="cb1"></button><div class="login-hero"><div class="login-hero-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></div><h3 id="login-modal-title">管理员登录</h3><p id="login-modal-sub">验证身份后进入管理后台</p></div><div class="modal-body"><div class="form-group" id="login-password-group"><label for="pw1">管理员密码</label><div class="input-wrap"><span class="input-icon"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></span><input type="password" id="pw1" placeholder="请输入管理员密码"></div></div><div class="form-group" id="login-totp-group" style="display:none"><label for="t1">2FA 验证码</label><input type="text" id="t1" placeholder="6 位数字" maxlength="6" style="font-size:18px;letter-spacing:4px;text-align:center;font-family:monospace"></div><button class="btn btn-primary btn-block" id="clg1">登录</button></div></div></div>';
const ICONS = {
	sun: '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg>',
	moon: '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" /></svg>',
	user: '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>',
	close: '<svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>'
};

function initUI() {
	var e = document.getElementById('tb1');
	if (e) {
		var sun = document.createElement('span');
		sun.className = 'theme-icon-sun';
		sun.style.display = 'none';
		sun.innerHTML = ICONS.sun;
		var moon = document.createElement('span');
		moon.className = 'theme-icon-moon';
		moon.innerHTML = ICONS.moon;
		e.append(sun, moon);
		e.onclick = toggleTheme;
	}
	e = document.getElementById('lb1');
	if (e) { e.innerHTML = ICONS.user; e.onclick = openLoginModal; }
	e = document.getElementById('cb1');
	if (e) { e.innerHTML = ICONS.close; e.onclick = closeLoginModal; }
	e = document.getElementById('pw1');
	if (e) e.addEventListener('keydown', function(ev) { if (ev.key === 'Enter') submitLogin(); });
	document.getElementById('clg1').onclick = submitLogin;
	var burger = document.getElementById('burger');
	if (burger) {
		burger.onclick = function() { document.getElementById('navLinks').classList.toggle('open'); };
		document.getElementById('navLinks').querySelectorAll('a').forEach(function(link) {
			link.onclick = function() { document.getElementById('navLinks').classList.remove('open'); };
		});
	}
	var sd = document.getElementById('scrollDown');
	if (sd) sd.onclick = function() { document.getElementById('usage').scrollIntoView({ behavior: 'smooth' }); };
}

function showToast(message, type) {
	type = type || 'success';
	var container = document.querySelector('.toast-container');
	if (!container) {
		container = document.createElement('div');
		container.className = 'toast-container';
		document.body.appendChild(container);
	}
	var toast = document.createElement('div');
	toast.className = 'toast toast-' + type;
	var svg = '';
	if (type === 'success') svg = '<svg class="toast-icon" style="color:#fff" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>';
	else if (type === 'error') svg = '<svg class="toast-icon" style="color:#fff" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>';
	else svg = '<svg class="toast-icon" style="color:#fff" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>';
	toast.innerHTML = svg + '<span>' + message + '</span>';
	container.appendChild(toast);
	toast.offsetHeight;
	toast.classList.add('show');
	setTimeout(function() {
		toast.classList.remove('show');
		setTimeout(function() { toast.remove(); }, 400);
	}, 3000);
}

function initTheme() {
	var t = localStorage.getItem('theme');
	if (t) document.documentElement.setAttribute('data-theme', t);
	else if (!window.matchMedia('(prefers-color-scheme:dark)').matches) document.documentElement.setAttribute('data-theme', 'light');
	updateThemeIcons();
}

var publicModelsChartInstance = null;
var lastPublicSummaryData = null;
var chartJsLoaded = false;

function loadChartJS() {
	return new Promise(function(resolve) {
		if (typeof Chart !== 'undefined') { chartJsLoaded = true; resolve(); return; }
		var s = document.createElement('script');
		s.src = 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js';
		s.crossOrigin = 'anonymous';
		s.integrity = 'sha384-bs/nf9FbdNouRbMiFcrcZfLXYPKiPaGVGplVbv7dLGECccEXDW+S3zjqSKR5ZEaD';
		s.onload = function() { chartJsLoaded = true; resolve(); };
		document.head.appendChild(s);
	});
}

function toggleTheme() {
	var cur = document.documentElement.getAttribute('data-theme') || 'dark';
	var next = cur === 'light' ? 'dark' : 'light';
	document.documentElement.setAttribute('data-theme', next);
	localStorage.setItem('theme', next);
	updateThemeIcons();
	if (lastPublicSummaryData) renderPublicSummary(lastPublicSummaryData);
}

function updateThemeIcons() {
	var dark = document.documentElement.getAttribute('data-theme') !== 'light';
	document.querySelectorAll('.theme-icon-sun').forEach(function(el) { el.style.display = dark ? 'block' : 'none'; });
	document.querySelectorAll('.theme-icon-moon').forEach(function(el) { el.style.display = dark ? 'none' : 'block'; });
}

function openLoginModal() {
	document.getElementById('m1').classList.add('active');
	_tempToken = null;
	document.getElementById('login-modal-title').innerText = '管理员登录';
	document.getElementById('login-password-group').style.display = 'block';
	document.getElementById('login-totp-group').style.display = 'none';
	document.getElementById('t1').value = '';
	var inp = document.getElementById('pw1');
	if (inp) { inp.value = ''; setTimeout(function() { inp.focus(); }, 100);}
}

initUI();
initTheme();

window.onload = function() { loadPublicSummary(); };

async function loadPublicSummary() {
	try {
		var res = await fetch('/api/usage/summary');
		renderPublicSummary(await res.json());
	} catch (e) { console.error(e); }
}

function animateNumber(id, end, duration) {
	duration = duration || 1200;
	var el = document.getElementById(id);
	if (!el) return;
	var start = parseInt(el.innerText.replace(/,/g, ''), 10);
	if (isNaN(start) || start <= 0) start = end > 100 ? 100 : 0;
	var range = end - start;
	if (range === 0) { el.innerText = end.toLocaleString(); return; }
	var t0 = performance.now();
	function update(now) {
		var p = Math.min((now - t0) / duration, 1);
		el.innerText = Math.ceil(start + range * (1 - Math.pow(2, -10 * p))).toLocaleString();
		if (p < 1) requestAnimationFrame(update);
		else el.innerText = end.toLocaleString();
	}
	requestAnimationFrame(update);
}

async function renderPublicSummary(data) {
	lastPublicSummaryData = data;
	animateNumber('n1', Math.ceil(data.totalNeuronsToday), 1000);
	var w = document.getElementById('w1');
	var h = document.getElementById('h1');
	var lg = document.getElementById('g1');
	if (data.modelsToday && data.modelsToday.length > 0) {
		if (w) w.style.display = 'flex';
		if (h) h.style.display = 'none';
		var sorted = [...data.modelsToday].sort(function(a, b) { return b.neurons - a.neurons; });
		var labels = sorted.map(function(m) { return m.model.split('/').pop(); });
		var vals = sorted.map(function(m) { return m.neurons; });
		var light = document.documentElement.getAttribute('data-theme') === 'light';
		var tColor = light ? '#64748b' : '#94a3b8';
		var bColor = light ? '#fff' : '#1e293b';
		await loadChartJS();
		var ctx = document.getElementById('c1').getContext('2d');
		if (publicModelsChartInstance) publicModelsChartInstance.destroy();
		if (lg) lg.innerHTML = '';
		publicModelsChartInstance = new Chart(ctx, {
			type: 'doughnut',
			data: { labels: labels, datasets: [{ data: vals, backgroundColor: ['#1e40af','#2563eb','#3b82f6','#60a5fa','#93c5fd','#bfdbfe'], borderWidth: 2, borderColor: bColor }] },
			options: { responsive: true, maintainAspectRatio: false, cutout: '70%', animation: { duration: 300, easing: 'easeOutQuart' }, plugins: { legend: { display: false } } }
		});
		if (lg) {
			var colors = ['#1e40af','#2563eb','#3b82f6','#60a5fa','#93c5fd','#bfdbfe'];
			var total = vals.reduce(function(a, b) { return a + b; }, 0);
			labels.forEach(function(label, i) {
				var item = document.createElement('div');
				item.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px;color:' + tColor + ';opacity:0;transform:translateX(10px);transition:all 0.4s cubic-bezier(0.16,1,0.3,1)';
				item.innerHTML = '<span style="width:8px;height:8px;border-radius:50%;background:' + colors[i % colors.length] + ';flex-shrink:0"></span><span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;font-weight:500" title="' + label + '">' + label + '</span><span style="color:var(--text-muted);font-family:monospace;font-size:11px;flex-shrink:0">' + (total > 0 ? (vals[i] / total * 100).toFixed(1) : '0.0') + '%</span>';
				lg.appendChild(item);
				setTimeout(function() { item.style.opacity = '1'; item.style.transform = 'translateX(0)'; }, i * 80);
			});
		}
	} else {
		if (w) w.style.display = 'none';
		if (h) { h.style.display = 'flex'; h.innerHTML = '<svg style="width:32px;height:32px;opacity:.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M11 3.055A9.001 9.001 0 1020.945 13H11V3.055z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M20.488 9H15V3.512A9.025 9.025 0 0120.488 9z"/></svg><span>今日暂无消耗数据</span>'; }
		if (publicModelsChartInstance) { publicModelsChartInstance.destroy(); publicModelsChartInstance = null; }
	}
}

var _tempToken = null;

async function submitLogin() {
	var pw = document.getElementById('pw1').value;
	var totpCode = document.getElementById('t1').value;
	if (_tempToken && !totpCode) {
		showToast('请输入 2FA 验证码', 'warning');
		return;
	}
	var body = { password: pw };
	if (_tempToken) {
		body.tempToken = _tempToken;
		body.totpCode = totpCode;
	}
	var res = await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	if (res.ok) {
		var data = await res.json();
		if (data.needs2fa) {
			_tempToken = data.tempToken;
			document.getElementById('login-modal-title').innerText = '两步验证';
			document.getElementById('login-password-group').style.display = 'none';
			document.getElementById('login-totp-group').style.display = 'block';
			document.getElementById('t1').value = '';
			setTimeout(function() { document.getElementById('t1').focus(); }, 100);
			showToast('密码验证通过，请输入 2FA 验证码');
			return;
		}
		showToast('登录成功！跳转中...');
		setTimeout(function() { window.location.href = '/admin'; }, 600);
	} else {
		var d = await res.json();
		var errMsg = typeof d.error === 'string' ? d.error : (d.error && d.error.message) || (d.message) || '密码不正确！';
		showToast('登录失败: ' + errMsg, 'error');
	}
}

function closeLoginModal() {
	document.getElementById('m1').classList.remove('active');
	_tempToken = null;
	document.getElementById('login-modal-title').innerText = '管理员登录';
	document.getElementById('login-password-group').style.display = 'block';
	document.getElementById('login-totp-group').style.display = 'none';
	document.getElementById('t1').value = '';
}

/* ===== 首页视觉增强：光晕、漂浮粒子、滚动飘入 ===== */
(function() {
	var hb = document.querySelector('.hero-bg');
	if (hb) {
		var halo = document.createElement('span');
		halo.className = 'hero-halo';
		hb.appendChild(halo);
		var palette = ['rgba(125,211,252,.85)', 'rgba(96,165,250,.85)', 'rgba(59,130,246,.85)', 'rgba(67,56,202,.85)'];
		for (var i = 0; i < 26; i++) {
			var p = document.createElement('span');
			p.className = 'hero-particle';
			var s = 3 + Math.random() * 8;
			p.style.width = s + 'px';
			p.style.height = s + 'px';
			p.style.left = (Math.random() * 100) + '%';
			p.style.bottom = (-20 - Math.random() * 40) + 'px';
			p.style.setProperty('--px', ((Math.random() - 0.5) * 260).toFixed(0) + 'px');
			p.style.setProperty('--py', (-(140 + Math.random() * 220)).toFixed(0) + 'px');
			p.style.animationDuration = (12 + Math.random() * 16).toFixed(1) + 's';
			p.style.animationDelay = (Math.random() * 15).toFixed(1) + 's';
			if (Math.random() < 0.3) p.style.background = 'radial-gradient(circle, rgba(129,140,248,.9), rgba(99,102,241,0) 70%)';
			else p.style.background = 'radial-gradient(circle,' + palette[i % palette.length] + ',rgba(59,130,246,0) 70%)';
			hb.appendChild(p);
		}
	}
	if (typeof IntersectionObserver === 'function') {
		var targets = document.querySelectorAll('.section-head, .feature-card, .doc-entry');
		targets.forEach(function(el) { el.classList.add('reveal'); });
		var io = new IntersectionObserver(function(entries) {
			entries.forEach(function(en) {
				if (en.isIntersecting) {
					en.target.classList.add('in');
					io.unobserve(en.target);
				}
			});
		}, { threshold: 0.12, rootMargin: '0px 0px -8% 0px' });
		targets.forEach(function(el) { io.observe(el); });
	}
})();
