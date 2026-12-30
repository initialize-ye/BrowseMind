// BrowseMind 数据同步模块 - 与后端服务通信

import { _toLocalDate, WebsiteClassifier, withBrowsingDataLock } from './dataProcessor.js';

const _syncLog = (...args) => { if (typeof DEBUG !== 'undefined' && DEBUG) console.log('[DataSync]', ...args); };

// dataSync.js 不能从 shared.js 导入 extractDomain：shared.js 反而依赖 dataSync.js。
// 这里保留一个本地解析器，供 syncLocalData 等同步路径使用。
function _extractDomainForSync(url) {
  try {
    return WebsiteClassifier.normalizeDomain(new URL(url).hostname);
  } catch {
    return null;
  }
}

// 未显式绑定时仅在本机统计。旧版地址和令牌不是用户同意同步的证据。
export const DEFAULT_API_BASE_URL = '';

export const DEFAULT_PREFERENCES = {
  apiBaseUrl: DEFAULT_API_BASE_URL,
  autoSyncEnabled: false,
  autoSyncDebounceMs: 15000,
  autoSyncMinIntervalMs: 2 * 60 * 1000,
  dataRetentionDays: 7,
  minVisitDurationSeconds: 3,
  notificationsEnabled: true,
  blackholeThresholdMinutes: 30,
  analysisDays: 7,
  interventionsEnabled: false,
  domainAllowlist: '',
  quietHoursStart: '',
  quietHoursEnd: '',
  focusDurations: '25,45,60',
  focusLockEnabled: true,
  dailySummaryEnabled: false,
  dailySummaryHour: 21,
  // 规则引擎
  rules: '[]',
  rulesSyncTime: 0,
  // 主题自定义
  accentColor: '',
  fontSize: 'medium',
  chartScheme: 'default',
  // 通知
  notificationHistory: '',
  notificationSound: true
};

// 模块级缓存：避免每次调用都重新计算 Object.keys
const ALL_PREF_KEYS = [...Object.keys(DEFAULT_PREFERENCES), 'syncConsentBase'];
const CLOUD_KEYS = [
  'notificationsEnabled', 'minVisitDurationSeconds', 'blackholeThresholdMinutes',
  'analysisDays', 'interventionsEnabled', 'domainAllowlist', 'quietHoursStart',
  'quietHoursEnd', 'focusDurations', 'focusLockEnabled', 'dailySummaryEnabled',
  'dailySummaryHour', 'accentColor', 'fontSize', 'chartScheme', 'notificationSound'
];

function cloudPreferences(values) {
  return Object.fromEntries(CLOUD_KEYS.filter(key => Object.hasOwn(values, key))
    .map(key => [key, values[key]]));
}


/**
 * 规范化后端 API 地址：去空白、去掉末尾斜杠。
 * 空值表示仅本地。
 * @param {string} raw
 * @returns {string}
 */
export function normalizeApiBaseUrl(raw) {
  const trimmed = (raw == null ? '' : String(raw)).trim();
  if (!trimmed) return DEFAULT_API_BASE_URL;
  return trimmed.replace(/\/+$/, '');
}

/**
 * 判断 API 地址是否使用了不安全的明文 HTTP（非 localhost）。
 * 用于在设置界面给出合规提示，不阻止本地开发调试。
 * @param {string} url
 * @returns {boolean}
 */
export function isInsecureApiBaseUrl(url) {
  const value = normalizeApiBaseUrl(url);
  if (!/^http:\/\//i.test(value)) return false;
  return !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(value);
}

// 统一获取偏好设置（供 popup/dashboard/background 共用）
export async function getPreferences() {
  const stored = await chrome.storage.local.get(ALL_PREF_KEYS);
  const defaults = DEFAULT_PREFERENCES;
  const bool = (value, fallback) => value == null ? fallback : (value === true || value === 'true');
  return {
    apiBaseUrl: (stored.apiBaseUrl != null && stored.apiBaseUrl !== '') ? normalizeApiBaseUrl(stored.apiBaseUrl) : defaults.apiBaseUrl,
    autoSyncEnabled: Boolean(stored.syncConsentBase && stored.syncConsentBase === stored.apiBaseUrl &&
      stored.autoSyncEnabled === true),
    autoSyncDebounceMs: stored.autoSyncDebounceMs != null ? Number(stored.autoSyncDebounceMs) : defaults.autoSyncDebounceMs,
    autoSyncMinIntervalMs: stored.autoSyncMinIntervalMs != null ? Number(stored.autoSyncMinIntervalMs) : defaults.autoSyncMinIntervalMs,
    dataRetentionDays: stored.dataRetentionDays != null ? Number(stored.dataRetentionDays) : defaults.dataRetentionDays,
    minVisitDurationSeconds: stored.minVisitDurationSeconds != null ? Number(stored.minVisitDurationSeconds) : defaults.minVisitDurationSeconds,
    notificationsEnabled: bool(stored.notificationsEnabled, defaults.notificationsEnabled),
    blackholeThresholdMinutes: stored.blackholeThresholdMinutes != null ? Number(stored.blackholeThresholdMinutes) : defaults.blackholeThresholdMinutes,
    analysisDays: stored.analysisDays != null ? Number(stored.analysisDays) : defaults.analysisDays,
    interventionsEnabled: bool(stored.interventionsEnabled, defaults.interventionsEnabled),
    domainAllowlist: stored.domainAllowlist != null ? stored.domainAllowlist : defaults.domainAllowlist,
    quietHoursStart: stored.quietHoursStart != null ? stored.quietHoursStart : defaults.quietHoursStart,
    quietHoursEnd: stored.quietHoursEnd != null ? stored.quietHoursEnd : defaults.quietHoursEnd,
    focusDurations: stored.focusDurations != null ? stored.focusDurations : defaults.focusDurations,
    focusLockEnabled: bool(stored.focusLockEnabled, defaults.focusLockEnabled),
    dailySummaryEnabled: bool(stored.dailySummaryEnabled, defaults.dailySummaryEnabled),
    dailySummaryHour: stored.dailySummaryHour != null ? Number(stored.dailySummaryHour) : defaults.dailySummaryHour,
    // 规则引擎
    rules: stored.rules || defaults.rules,
    rulesSyncTime: stored.rulesSyncTime != null ? Number(stored.rulesSyncTime) : defaults.rulesSyncTime,
    // 主题自定义
    accentColor: stored.accentColor || defaults.accentColor,
    fontSize: stored.fontSize || defaults.fontSize,
    chartScheme: stored.chartScheme || defaults.chartScheme,
    // 通知
    notificationHistory: stored.notificationHistory || defaults.notificationHistory,
    notificationSound: bool(stored.notificationSound, defaults.notificationSound)
  };
}

export function escapeHtml(text) {
  return (text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 数据验证：确保浏览记录数组有效
export function validateBrowsingData(data) {
  if (!Array.isArray(data)) return [];
  return data.filter(r => r && typeof r === 'object' && r.url && r.visitTime).map(r => {
    // 确保 date 字段存在且格式正确
    if (!r.date || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) {
      try { r.date = _toLocalDate(r.visitTime); } catch { r.date = _toLocalDate(Date.now()); }
    }
    return r;
  });
}

// 压缩浏览记录：移除冗余字段，缩短键名
export function compressRecords(records) {
  return records.map(r => {
    const compressed = {};
    if (r.url) compressed.u = r.url;
    if (r.title) compressed.t = r.title;
    if (r.domain) compressed.d = r.domain;
    if (r.category && r.category !== 'other') compressed.c = r.category;
    if (r.visitTime) compressed.v = r.visitTime;
    if (r.duration) compressed.s = r.duration;
    if (r.date) compressed.dt = r.date;
    return compressed;
  });
}

// 解压浏览记录：恢复完整字段名
export function decompressRecords(records) {
  return records.map(r => ({
    url: r.u || '',
    title: r.t || '',
    domain: r.d || '',
    category: r.c || 'other',
    visitTime: r.v || 0,
    duration: r.s || 0,
    date: r.dt || ''
  }));
}

// 同步副本不带账号、参数、锚点。排除本地文件、扩展页和快速笔记。
export function syncUrl(raw) {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return (url.origin + url.pathname).slice(0, 2048);
  } catch { return null; }
}

// 带重试的 fetch 封装
export async function fetchWithRetry(url, options = {}, maxRetries = 2) {
  for (let i = 0; i <= maxRetries; i++) {
    try {
      return await authFetch(url, options);
    } catch (error) {
      if (i === maxRetries || error.name !== 'TypeError') throw error;
      await new Promise(r => setTimeout(r, 1000 * (i + 1)));
    }
  }
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  if (total < 60) return `${total}秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}分钟`;
  const hours = Math.floor(minutes / 60);
  const remain = minutes % 60;
  return remain ? `${hours}小时${remain}分钟` : `${hours}小时`;
}

// 限制令牌和数据的目标。绑定范围包括反向代理的路径前缀。
export function safeBase(raw) {
  const base = normalizeApiBaseUrl(raw);
  if (!base) throw new Error('仅本地模式：请先在插件设置中配置服务器。');
  let parsed;
  try { parsed = new URL(base); } catch { throw new Error('服务器地址格式错误'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(loopback && parsed.protocol === 'http:')) {
    throw new Error('远程服务器必须使用 HTTPS，HTTP 仅允许本机回环地址。');
  }
  if (parsed.username || parsed.password || /[?#\\\s]/.test(base) ||
      !/^https?:\/\/[^/]/i.test(base)) throw new Error('服务器地址不能包含账号、密码、空格、参数或片段。');
  return parsed.href.replace(/\/+$/, '');
}

export const disconnected = {
  syncConsentBase: '', authToken: '', autoSyncEnabled: false,
  settingsSyncTime: 0, rulesSyncTime: 0, classificationRulesSyncTime: 0,
  lastSyncTime: 0, syncSnapshot: null, autoSyncFailures: 0, autoSyncNextRetryAt: 0
};

async function accessFor(base, automatic = false) {
  const state = await chrome.storage.local.get(['apiBaseUrl', 'syncConsentBase', 'authToken', 'autoSyncEnabled']);
  if (!base || base !== state.apiBaseUrl || base !== state.syncConsentBase ||
      typeof state.authToken !== 'string' || !state.authToken.trim() ||
      (automatic && state.autoSyncEnabled !== true)) {
    throw new Error('仅本地模式：请先确认服务器地址并绑定访问令牌。');
  }
  return state.authToken;
}

export async function authFetch(url, options = {}) {
  const { apiBaseUrl } = await chrome.storage.local.get('apiBaseUrl');
  const base = safeBase(apiBaseUrl);
  const target = new URL(url);
  if (!target.href.startsWith(base + '/api/') || target.username || target.password) {
    throw new Error('请求地址与授权服务器不一致');
  }
  const { automatic, ...init } = options;
  const token = await accessFor(base, automatic);
  return fetch(target.href, {
    ...init, signal: init.signal ?? AbortSignal.timeout(120000),
    headers: { ...init.headers, 'X-Auth-Token': token },
    credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer'
  });
}

export async function bindAccess(raw, key, userId) {
  const base = safeBase(raw);
  if (!key.trim() || !userId) throw new Error('请填写接入密钥');
  const response = await fetch(base + '/api/auth/token', {
    method: 'POST', signal: AbortSignal.timeout(15000), redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json', 'X-Bootstrap-Token': key.trim() },
    body: JSON.stringify({ user_id: userId })
  });
  if (!response.ok) throw new Error('绑定失败（HTTP ' + response.status + '）');
  const { token } = await response.json();
  if (typeof token !== 'string' || !token.trim()) throw new Error('服务器没有返回访问令牌');
  if ((await chrome.storage.local.get('apiBaseUrl')).apiBaseUrl !== base) {
    throw new Error('服务器地址已变化，请重新绑定。');
  }
  await chrome.storage.local.remove('bootstrapToken');
  await chrome.storage.local.set({ ...disconnected, apiBaseUrl: base, syncConsentBase: base, authToken: token });
}

/** 主探测超时（毫秒） */
export const DIAGNOSIS_TIMEOUT_MS = 5000;
/** 二次探测（no-cors）超时上限（毫秒） */
export const DIAGNOSIS_PROBE_TIMEOUT_MS = 2500;

/**
 * 失败类型 → 面向用户的中文说明（说人话，不暴露技术黑话）。
 * code 供程序判断，title/detail/suggestion 供界面展示。
 */
const DIAGNOSIS_TEMPLATES = {
  LOCAL_ONLY: {
    title: '仅本地模式', detail: '未授权云端连接，浏览记录保留在本机。',
    suggestion: '如需同步，请在插件设置中确认 HTTPS 地址并绑定访问令牌。'
  },
  OK: {
    title: '后端连接正常',
    detail: '服务器健康检查通过。',
    suggestion: ''
  },
  OFFLINE: {
    title: '你的电脑当前没有联网',
    detail: '浏览器报告网络处于离线状态。',
    suggestion: '请先恢复网络连接（Wi‑Fi / 网线 / 代理），再点一次同步。本地统计和图表不受影响。'
  },
  INVALID_URL: {
    title: '后端地址格式不正确',
    detail: '当前配置的后端地址不是有效的 http(s) 地址。',
    suggestion: '请到「插件设置 → 后端 API 地址」填写形如 http://localhost:端口 或 https://域名 的地址。'
  },
  DNS_FAILED: {
    title: '找不到服务器（域名解析失败）',
    detail: '浏览器无法把你填的域名解析成 IP 地址。',
    suggestion: '请确认域名拼写无误且仍然有效；远程地址请使用支持 HTTPS 的域名。'
  },
  TLS_ERROR: {
    title: '服务器证书有问题',
    detail: '已连上服务器，但它的 HTTPS 证书无法通过校验（过期、自签名或域名不匹配）。',
    suggestion: '请给后端换上有效的证书（Let\'s Encrypt 免费）。'
  },
  TIMEOUT: {
    title: '连接服务器超时',
    detail: '在限定时间内没有收到服务器的任何回应（数据包被静默丢弃）。',
    suggestion: '最常见原因是云服务器安全组或系统防火墙没有放行该端口（云服务器默认只开 22/80/443）。请依次确认：1) 云控制台安全组已放行 TCP 8000；2) 服务器上 ufw/iptables 已放行；3) 服务确实在监听 0.0.0.0 而非 127.0.0.1。若以上都正常，再排查服务器负载与网络质量。'
  },
  PORT_UNREACHABLE: {
    title: '无法连接到服务器',
    detail: '浏览器无法与服务器建立连接：端口不通，或服务没有在运行。',
    suggestion: '1) 确认后端服务已启动（systemctl status browsemind）；2) 确认云服务器安全组和系统防火墙已放行该端口；3) 确认地址里的端口号没写错。'
  },
  CORS_BLOCKED: {
    title: '服务器拒绝了本扩展的请求',
    detail: '服务器端口是通的，但拒绝了来自本扩展的跨域请求。',
    suggestion: '请在服务器 .env 的 ALLOWED_EXTENSION_IDS 里加上本扩展的 ID（在 chrome://extensions 页面可以看到），然后重启后端服务。'
  },
  AUTH_FAILED: {
    title: '服务器要求身份验证',
    detail: '服务器拒绝了请求，因为访问令牌缺失或已失效。',
    suggestion: '请打开仪表盘「设置 → 服务器接入认证」，填写服务端 .env 中的 AUTH_BOOTSTRAP_TOKEN，然后点击“绑定访问令牌”。'
  },
  HTTPS_REQUIRED: {
    title: '服务器要求使用加密连接（HTTPS）',
    detail: '服务器已开启强制 HTTPS，但当前配置的是明文 HTTP 地址。',
    suggestion: '请把后端地址改成 https:// 开头（推荐给后端配域名 + 证书）。'
  },
  NOT_FOUND: {
    title: '服务器上找不到这个接口',
    detail: '服务器在运行，但这个地址没有返回任何接口。',
    suggestion: '多半是后端地址填错了（端口或路径不对），或者后端版本太旧、没有 /health 接口。请核对「后端 API 地址」。'
  },
  RATE_LIMITED: {
    title: '请求太频繁了',
    detail: '服务器暂时限制了请求频率。',
    suggestion: '稍等一两分钟再试即可，自动同步会自己放慢节奏，不需要手动处理。'
  },
  BAD_REQUEST: {
    title: '服务器没看懂这次请求',
    detail: '服务器认为请求格式有问题。',
    suggestion: '通常是前后端版本不匹配或某条数据字段异常，把后端升级到最新版本一般就能解决。'
  },
  SERVER_ERROR: {
    title: '服务器内部出错了',
    detail: '服务器进程在运行，但处理请求时出错。',
    suggestion: '请登录服务器查看后端日志（journalctl -u browsemind -n 100）。如果健康检查返回 503，多半是数据库不可用。'
  },
  UNKNOWN: {
    title: '连接失败（原因暂时无法确定）',
    detail: '这次失败的原因浏览器没有给出明确信息。',
    suggestion: '请先确认后端服务正在运行、端口已放行；本地统计和图表仍然可以正常使用。'
  }
};

/**
 * 构造一个结构化诊断结果。
 * @param {string} code DIAGNOSIS_TEMPLATES 中的键
 * @param {object} [overrides] 覆盖字段（detail / suggestion / raw / endpoint / latencyMs / host）
 * @returns {{ok:boolean, code:string, title:string, detail:string, suggestion:string, raw:string, endpoint:string, latencyMs:number, host:string}}
 */
export function buildDiagnosis(code, overrides = {}) {
  const key = DIAGNOSIS_TEMPLATES[code] ? code : 'UNKNOWN';
  const tpl = DIAGNOSIS_TEMPLATES[key];
  return {
    ok: key === 'OK',
    code: key,
    title: tpl.title,
    detail: tpl.detail,
    suggestion: tpl.suggestion,
    raw: '',
    endpoint: '',
    latencyMs: 0,
    host: '',
    ...overrides
  };
}

/**
 * 根据 HTTP 状态码（和响应体片段）判断失败原因。
 * @param {number} status
 * @param {string} [bodyText] 响应体前若干字符，用于区分 403 的两种成因
 * @returns {object} 诊断结果
 */
export function classifyHttpStatus(status, bodyText = '') {
  const body = String(bodyText == null ? '' : bodyText).slice(0, 500);
  const code = Number(status) || 0;

  if (code >= 200 && code < 300) return buildDiagnosis('OK', { raw: body });
  if (code === 401) return buildDiagnosis('AUTH_FAILED', { raw: body });
  if (code === 403) {
    // 后端强制 HTTPS 时会返回 403 且正文提到 HTTPS / 明文
    if (/https/i.test(body) || body.includes('明文')) return buildDiagnosis('HTTPS_REQUIRED', { raw: body });
    return buildDiagnosis('AUTH_FAILED', { raw: body });
  }
  if (code === 404) return buildDiagnosis('NOT_FOUND', { raw: body });
  if (code === 429) return buildDiagnosis('RATE_LIMITED', { raw: body });
  if (code === 503 && /database|数据库/i.test(body)) {
    return buildDiagnosis('SERVER_ERROR', { raw: body, detail: '服务器进程在运行，但它的数据库连不上（健康检查返回 503）。' });
  }
  if (code >= 500) return buildDiagnosis('SERVER_ERROR', { raw: body, detail: `服务器进程在运行，但处理请求时出错（HTTP ${code}）。` });
  if (code >= 400) return buildDiagnosis('BAD_REQUEST', { raw: body, detail: `服务器拒绝了这次请求（HTTP ${code}）。` });
  return buildDiagnosis('UNKNOWN', { raw: body, detail: `服务器返回了意料之外的状态（HTTP ${code}）。` });
}

/**
 * 根据 fetch 抛出的异常判断失败原因。
 * 浏览器出于安全考虑不会暴露底层错误细节，这里只能按异常名/文案归类；
 * 无法区分「端口不通」和「服务没启动」时会归到 PORT_UNREACHABLE（两者修复动作一致）。
 * @param {Error|any} error
 * @param {{online?: boolean}} [options]
 * @returns {object} 诊断结果
 */
export function classifyFetchError(error, options = {}) {
  const name = (error && error.name) || '';
  const message = (error && error.message) || String(error == null ? '' : error);
  const online = options.online !== false;

  if (name === 'AbortError' || /abort|timeout|timed out/i.test(message)) {
    return buildDiagnosis('TIMEOUT', { raw: message });
  }
  if (online === false) return buildDiagnosis('OFFLINE', { raw: message });
  if (/certificate|ssl|tls|self[- ]signed|ERR_CERT/i.test(message)) {
    return buildDiagnosis('TLS_ERROR', { raw: message });
  }
  if (/dns|getaddrinfo|ENOTFOUND|NAME_NOT_RESOLVED/i.test(message)) {
    return buildDiagnosis('DNS_FAILED', { raw: message });
  }
  return buildDiagnosis('PORT_UNREACHABLE', { raw: message });
}

/**
 * 从一段错误文案里推断失败原因（用于同步/AI 分析失败后的兜底归类）。
 * @param {string} message
 * @returns {object} 诊断结果
 */
export function classifyErrorMessage(message) {
  const text = String(message == null ? '' : message);
  if (/abort|timeout|timed out/i.test(text)) return buildDiagnosis('TIMEOUT', { raw: text });
  const statusMatch = text.match(/\b([45]\d{2})\b/);
  if (statusMatch) return classifyHttpStatus(Number(statusMatch[1]), text);
  if (/certificate|ssl|tls|self[- ]signed/i.test(text)) return buildDiagnosis('TLS_ERROR', { raw: text });
  if (/dns|getaddrinfo|ENOTFOUND|NAME_NOT_RESOLVED/i.test(text)) return buildDiagnosis('DNS_FAILED', { raw: text });
  if (/failed to fetch|networkerror|network error|load failed/i.test(text)) {
    return buildDiagnosis('PORT_UNREACHABLE', { raw: text });
  }
  return buildDiagnosis('UNKNOWN', { raw: text });
}

/**
 * 单次带超时的探测请求。
 * @param {Function} fetchImpl
 * @param {string} url
 * @param {{timeoutMs:number, mode?:string}} opts
 * @returns {Promise<{ok:boolean, response?:any, error?:any}>}
 */
async function _probe(fetchImpl, url, opts) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DIAGNOSIS_TIMEOUT_MS;
  const canAbort = typeof AbortController === 'function';
  const controller = canAbort ? new AbortController() : null;
  let timer = null;
  if (controller) {
    timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
  }
  try {
    const init = { method: 'GET', cache: 'no-store', redirect: 'error', credentials: 'omit' };
    if (opts.mode) init.mode = opts.mode;
    if (controller) init.signal = controller.signal;
    const response = await fetchImpl(url, init);
    return { ok: true, response };
  } catch (error) {
    return { ok: false, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 诊断后端连通性，返回结构化结果（含可操作的中文建议）。
 *
 * 流程：GET /health → 失败时再用 no-cors 探测一次，用于区分
 * 「端口根本不通」和「端口通但跨域/证书被拒」。
 *
 * @param {string} apiBaseUrl
 * @param {{timeoutMs?:number, probeTimeoutMs?:number, fetchImpl?:Function, online?:boolean}} [options]
 * @returns {Promise<object>} 诊断结果
 */
export async function diagnoseConnection(apiBaseUrl, options = {}) {
  const base = normalizeApiBaseUrl(apiBaseUrl);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DIAGNOSIS_TIMEOUT_MS;
  const probeTimeoutMs = Number(options.probeTimeoutMs) > 0
    ? Number(options.probeTimeoutMs)
    : Math.min(DIAGNOSIS_PROBE_TIMEOUT_MS, timeoutMs);
  const fetchImpl = options.fetchImpl || (async (url, init) => {
    await accessFor(safeBase(base));
    return fetch(url, init);
  });
  const online = options.online !== undefined
    ? options.online !== false
    : !(typeof navigator !== 'undefined' && navigator && navigator.onLine === false);
  const endpoint = `${base}/health`;
  const started = Date.now();

  if (!fetchImpl) {
    return buildDiagnosis('UNKNOWN', { endpoint, raw: '当前运行环境不支持 fetch' });
  }

  let parsed;
  try {
    parsed = new URL(safeBase(base));
  } catch {
    return buildDiagnosis('INVALID_URL', { endpoint, raw: base });
  }
  if (!/^https?:$/i.test(parsed.protocol)) {
    return buildDiagnosis('INVALID_URL', { endpoint, raw: base, detail: `地址协议「${parsed.protocol}」不是 http/https。` });
  }
  if (online === false) {
    return buildDiagnosis('OFFLINE', { endpoint, host: parsed.host });
  }

  const primary = await _probe(fetchImpl, endpoint, { timeoutMs });
  const latencyMs = Date.now() - started;

  if (primary.ok && primary.response) {
    const resp = primary.response;
    let body = '';
    try {
      body = typeof resp.text === 'function' ? String(await resp.text()).slice(0, 500) : '';
    } catch { /* 读不到正文不影响状态码判断 */ }
    const diag = classifyHttpStatus(resp.status, body);
    return { ...diag, endpoint, latencyMs, host: parsed.host };
  }

  const first = classifyFetchError(primary.error, { online });
  if (first.code === 'TIMEOUT' || first.code === 'OFFLINE') {
    return { ...first, endpoint, latencyMs, host: parsed.host };
  }

  // 二次探测：no-cors 请求不校验跨域，能成功说明服务器端口可达
  const probe = await _probe(fetchImpl, endpoint, { timeoutMs: probeTimeoutMs, mode: 'no-cors' });
  const totalMs = Date.now() - started;

  if (probe.ok) {
    return {
      ...buildDiagnosis('CORS_BLOCKED', { raw: first.raw }),
      endpoint,
      latencyMs: totalMs,
      host: parsed.host
    };
  }

  const second = classifyFetchError(probe.error, { online });
  let code = 'PORT_UNREACHABLE';
  if (second.code === 'TLS_ERROR' || first.code === 'TLS_ERROR') code = 'TLS_ERROR';
  else if (second.code === 'DNS_FAILED' || first.code === 'DNS_FAILED') code = 'DNS_FAILED';
  else if (second.code === 'TIMEOUT') code = 'TIMEOUT';

  const detail = code === 'PORT_UNREACHABLE'
    ? `浏览器无法与 ${parsed.host} 建立连接：端口不通，或后端服务没有在运行。`
    : undefined;
  return {
    ...buildDiagnosis(code, { raw: first.raw || second.raw, ...(detail ? { detail } : {}) }),
    endpoint,
    latencyMs: totalMs,
    host: parsed.host
  };
}

/**
 * 把诊断结果压成一段纯文本（用于 title 悬停提示）。
 * @param {object} diag
 * @returns {string}
 */
export function formatDiagnosisText(diag) {
  if (!diag || !diag.title) return '';
  const parts = [diag.title];
  if (diag.detail) parts.push(diag.detail);
  if (diag.suggestion) parts.push('怎么修：' + diag.suggestion);
  return parts.filter(Boolean).join('\n');
}

/**
 * 把诊断结果渲染成安全 HTML 片段（所有动态内容都经过 escapeHtml）。
 * @param {object} diag
 * @returns {string}
 */
export function renderDiagnosisHtml(diag) {
  if (!diag || !diag.title) return '';
  const rows = [`<div class="conn-diag-title">${escapeHtml(diag.title)}</div>`];
  if (diag.detail) rows.push(`<div class="conn-diag-detail">${escapeHtml(diag.detail)}</div>`);
  if (diag.suggestion) {
    rows.push(`<div class="conn-diag-suggestion"><strong>怎么修：</strong>${escapeHtml(diag.suggestion)}</div>`);
  }
  const meta = [];
  if (diag.endpoint) meta.push(`检测地址：${escapeHtml(diag.endpoint)}`);
  if (diag.latencyMs) meta.push(`耗时 ${escapeHtml(String(diag.latencyMs))} 毫秒`);
  if (meta.length) rows.push(`<div class="conn-diag-meta">${meta.join(' · ')}</div>`);
  if (diag.raw) rows.push(`<div class="conn-diag-raw">${escapeHtml(String(diag.raw).slice(0, 300))}</div>`);
  return `<div class="conn-diag" data-diag-code="${escapeHtml(diag.code || '')}">${rows.join('')}</div>`;
}

/**
 * 把同步失败翻译成用户能看懂的话，并明确「本地数据没丢」。
 * @param {Error|any} error
 * @returns {{ok:boolean, localDataIntact:boolean, title:string, message:string, suggestion:string, diagnosis:object, raw:string}}
 */
export function describeSyncFailure(error) {
  const raw = (error && error.message) || String(error == null ? '' : error);
  const diagnosis = (error && error.diagnosis) || classifyErrorMessage(raw);
  return {
    ok: false,
    localDataIntact: true,
    title: '同步未完成',
    message: error?.partial ? raw : `本地数据完好，同步未完成。${diagnosis.title}。`,
    suggestion: diagnosis.suggestion,
    diagnosis,
    raw
  };
}

// ==================== 自动同步退避 ====================
// background.js 的 scheduleAutoSync() 只有防抖 + 最小间隔，失败后不会拉长间隔，
// 后端长期不可达时会反复发起连接检查。这里提供指数退避 + 抖动 + 上限的纯函数与存储助手，
// 供调用方在失败时记录、在成功时清零。

/** 首次失败后的等待时长（毫秒） */
export const AUTO_SYNC_BACKOFF_BASE_MS = 60 * 1000;
/** 退避上限（毫秒） */
export const AUTO_SYNC_BACKOFF_MAX_MS = 30 * 60 * 1000;

/**
 * 计算指数退避等待时长（带抖动与上限）。
 * @param {number} attempt 已连续失败的次数（从 0 开始）
 * @param {{baseMs?:number, maxMs?:number, jitter?:number, random?:number}} [options]
 * @returns {number} 毫秒
 */
export function computeBackoffDelay(attempt, options = {}) {
  const baseMs = Number(options.baseMs) > 0 ? Number(options.baseMs) : AUTO_SYNC_BACKOFF_BASE_MS;
  const maxMs = Number(options.maxMs) > 0 ? Number(options.maxMs) : AUTO_SYNC_BACKOFF_MAX_MS;
  const jitter = options.jitter === undefined ? 0.2 : Number(options.jitter) || 0;
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  const exponential = Math.min(maxMs, baseMs * Math.pow(2, n));
  if (!jitter) return Math.round(exponential);
  const rand = options.random === undefined ? Math.random() : Number(options.random);
  const factor = 1 + (Math.max(0, Math.min(1, rand)) * 2 - 1) * jitter; // [1-jitter, 1+jitter]
  return Math.max(1000, Math.round(Math.min(maxMs, exponential * factor)));
}

/**
 * 记录一次自动同步失败，并算出下一次允许重试的时间。
 * @param {number} [now]
 * @returns {Promise<{attempt:number, delayMs:number, nextRetryAt:number}>}
 */
export async function recordAutoSyncFailure(now = Date.now()) {
  const { autoSyncFailures = 0 } = await chrome.storage.local.get('autoSyncFailures');
  const attempt = Math.max(0, Number(autoSyncFailures) || 0);
  const delayMs = computeBackoffDelay(attempt);
  const nextRetryAt = now + delayMs;
  await chrome.storage.local.set({ autoSyncFailures: attempt + 1, autoSyncNextRetryAt: nextRetryAt });
  return { attempt: attempt + 1, delayMs, nextRetryAt };
}

/**
 * 同步成功后清零退避状态。
 * @returns {Promise<void>}
 */
export async function clearAutoSyncFailure() {
  await chrome.storage.local.set({ autoSyncFailures: 0, autoSyncNextRetryAt: 0 });
}

/**
 * 当前是否允许发起自动同步（退避窗口内返回 false）。
 * @param {number} [now]
 * @returns {Promise<boolean>}
 */
export async function shouldAutoSyncNow(now = Date.now()) {
  const { autoSyncNextRetryAt = 0 } = await chrome.storage.local.get('autoSyncNextRetryAt');
  return !(Number(autoSyncNextRetryAt) > now);
}

// 只保留每批的摘要，不在本地复制第二份浏览明细。手动同步始终全量重传。
const UPLOAD_BATCH_SIZE = 500;
async function batchDigest(records) {
  if (!globalThis.crypto?.subtle) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(records));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

function partialFailure(message) {
  return Object.assign(new Error(message), { partial: true });
}

// 服务端沿用 snake_case；只映射图表需要的字段，不缓存云端返回的原始会话。
export function normalizeAdvancedAnalysis(data) {
  const curve = data.attention_curve ?? data.attentionCurve;
  const holes = data.blackholes;
  const hours = curve?.hourly_focus ?? curve?.hourlyFocus;
  if (!Array.isArray(hours) || !holes) throw new Error('服务器高级分析格式异常');
  return {
    attentionCurve: {
      focusScore: Number(curve.focus_score ?? curve.focusScore) || 0,
      peakHours: curve.peak_hours ?? curve.peakHours ?? [],
      lowHours: curve.low_hours ?? curve.lowHours ?? [],
      recommendations: curve.recommendations ?? [],
      hourlyFocus: hours.map(h => ({
        hour: Number(h.hour), score: Number(h.score),
        totalDuration: Number(h.total_duration ?? h.totalDuration) || 0,
        focusDuration: Number(h.focus_duration ?? h.focusDuration) || 0,
        entertainmentDuration: Number(h.entertainment_duration ?? h.entertainmentDuration) || 0
      }))
    },
    blackholes: {
      totalWastedTime: Number(holes.total_wasted_time ?? holes.totalWastedTime) || 0,
      wastePercentage: Number(holes.waste_percentage ?? holes.wastePercentage) || 0,
      topBlackholes: (holes.top_blackholes ?? holes.topBlackholes ?? []).map(h => ({
        domain: h.domain, category: h.category, blackholeType: h.blackhole_type ?? h.blackholeType,
        totalDuration: Number(h.total_duration ?? h.totalDuration) || 0,
        visitCount: Number(h.visit_count ?? h.visitCount) || 0,
        longSessionsCount: Number(h.long_sessions_count ?? h.longSessionsCount) || 0,
        longestSession: Number(h.longest_session ?? h.longestSession) || 0
      }))
    }
  };
}

export function goalStatus(goal) {
  const limit = ['daily_entertainment', 'daily_social'].includes(goal.goal_type);
  const pct = Number(goal.progress_percentage) || 0;
  if (limit && pct >= 80) return { kind: 'warning', label: pct >= 100 ? '已达上限' : '接近上限' };
  if (!limit && pct >= 100) return { kind: 'achieved', label: '已完成' };
  return { kind: 'normal', label: limit ? '限额内' : '进行中' };
}

export class DataSync {
  constructor(apiBaseUrl = DEFAULT_API_BASE_URL, automatic = false) {
    this.automatic = automatic;
    this.apiBaseUrl = normalizeApiBaseUrl(apiBaseUrl);
    this.userId = null;
    this._initPromise = null; // mutex for concurrent initUserId() calls
    /** 最近一次诊断结果（供 UI 展示原因与修复建议） */
    this.lastDiagnosis = null;
    this._diagnosisPromise = null;
    this._diagnosisTime = 0;
  }

  _checkAccess() {
    return accessFor(safeBase(this.apiBaseUrl), this.automatic);
  }

  _request(url, init = {}) {
    return authFetch(url, { ...init, automatic: this.automatic });
  }

  // 初始化用户ID（带互斥锁，防止并发生成重复ID）
  async initUserId() {
    if (this.userId) return this.userId;
    if (this._initPromise) return this._initPromise;

    this._initPromise = this._initUserIdImpl();
    try {
      return await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  async _initUserIdImpl() {
    const { userId } = await chrome.storage.local.get('userId');
    if (userId) {
      this.userId = userId;
    } else {
      this.userId = 'user_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
      await chrome.storage.local.set({ userId: this.userId });
    }
    return this.userId;
  }

  // 上传浏览数据到服务器
  async uploadData(records) {
    await this.initUserId();

    try {
      const payload = {
        user_id: this.userId,
        records: records.flatMap(record => {
          const url = syncUrl(record.url);
          if (!url || record.isNote || record.category === 'note') return [];
          const { title, domain, category, visit_time, duration, date } = record;
          return [{ url, title, domain, category, visit_time, duration, date }];
        })
      };

      _syncLog(`上传数据: ${records.length} 条记录`);

      const response = await fetchWithRetry(`${this.apiBaseUrl}/api/upload`, {
        automatic: this.automatic,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        throw new Error(`上传失败: ${response.status}`);
      }

      const result = await response.json();
      if (result?.success !== true) throw new Error('服务器未确认上传成功');
      _syncLog('数据上传成功:', result);
      return result;

    } catch (error) {
      console.error('上传数据失败:', error);
      throw error;
    }
  }

  // 从服务器获取分析结果
  async getAnalysis(days = 7) {
    await this.initUserId();

    try {

      const response = await this._request(
        `${this.apiBaseUrl}/api/analysis/${this.userId}?days=${days}`,
      );

      if (!response.ok) {
        throw new Error(`获取分析失败: ${response.status}`);
      }

      const analysis = await response.json();
      return analysis;

    } catch (error) {
      console.error('获取分析失败:', error);
      throw error;
    }
  }

  // 获取统计概览
  async getStats() {
    await this.initUserId();

    try {

      const response = await this._request(`${this.apiBaseUrl}/api/stats/${this.userId}`);

      if (!response.ok) {
        throw new Error(`获取统计失败: ${response.status}`);
      }

      const stats = await response.json();
      return stats;

    } catch (error) {
      console.error('获取统计失败:', error);
      throw error;
    }
  }

  // 只在同步任务间互斥。采集写锁不跨越网络请求。
  async syncLocalData() {
    if (globalThis.navigator?.locks?.request) {
      return navigator.locks.request('browsemind:sync', () => this._syncOnce());
    }
    return this._syncOnce();
  }

  async _syncOnce() {
    await this._checkAccess();
    await this.initUserId();
    const incomplete = [];
    for (const [label, sync] of [['设置', this.syncSettings], ['分类规则', this.syncClassificationRules], ['规则', this.syncRules]]) {
      try {
        const result = await sync.call(this);
        if (result.action === 'skip') incomplete.push(label);
      } catch {
        incomplete.push(label);
      }
    }

    // 获取本地数据和分类覆盖规则
    const { browsingData = [], classificationOverrides = {}, classificationFeedback = {} } = await chrome.storage.local.get([
      'browsingData', 'classificationOverrides', 'classificationFeedback'
    ]);

    // 初始化分类器（带用户覆盖规则和反馈学习）
    const classifier = new WebsiteClassifier(classificationOverrides, classificationFeedback);

    // 转换数据格式并分类（截断超长字段避免后端 422）
    const records = browsingData.map(record => {
      const url = syncUrl(record?.url);
      if (!url || record.isNote || record.category === 'note') return null;
      if (!Number.isFinite(record.visitTime) || record.visitTime < 946684800000 ||
          record.visitTime > 4102444800000) throw new Error('记录时间异常，请先运行数据完整性检查。');
      const domain = _extractDomainForSync(record.url);
      const title = String(record.title || '');
      // 重新计算分类，而不是沿用旧 record.category：这样新的分类规则、
      // 用户覆盖和反馈才能反映到云端。其余自定义分类保留原值。
      const standardCategory = !record.category || ['learning', 'coding', 'entertainment', 'social', 'tools', 'other'].includes(record.category);
      const category = standardCategory
        ? classifier.classify(domain || '', title, record.url || '')
        : record.category;

      // 确保 date 字段格式正确 (YYYY-MM-DD)
      let date = record.date;
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        try { date = _toLocalDate(record.visitTime); } catch { date = _toLocalDate(Date.now()); }
      }

      return {
        url,
        title: title.slice(0, 2000),
        domain: domain ? domain.slice(0, 253) : domain,
        category: (category || '').slice(0, 50),
        visit_time: Math.floor(record.visitTime), // 转换为整数
        duration: Math.max(0, Math.floor(Number(record.duration) || 0)), // 转换为整数
        date
      };
    }).filter(Boolean);

    const { syncSnapshot } = await chrome.storage.local.get('syncSnapshot');
    const previous = this.automatic && syncSnapshot?.base === this.apiBaseUrl &&
      syncSnapshot.userId === this.userId ? syncSnapshot.batches : [];
    const batches = [];
    let sent = 0;
    for (let i = 0; i < records.length; i += UPLOAD_BATCH_SIZE) {
      const batch = records.slice(i, i + UPLOAD_BATCH_SIZE);
      const digest = await batchDigest(batch);
      const unchanged = digest && previous?.[batches.length] === digest;
      batches.push(digest);
      if (unchanged) continue;
      try {
        await this.uploadData(batch);
      } catch (error) {
        if (!sent) throw error;
        throw partialFailure(`已发送 ${sent} 条，后续批次失败，尚未完成同步。本地记录保留，请重试。`);
      }
      sent += batch.length;
    }
    let pulled;
    try {
      pulled = await this.pullFromServer();
    } catch {
      throw partialFailure(`已发送 ${sent} 条记录，云端拉取未完成，本地记录保留。请检查连接或重新绑定后重试。`);
    }
    if (incomplete.length) {
      throw partialFailure(`浏览记录已同步，${incomplete.join('、')}未完成，请重试。`);
    }
    await this._checkAccess();
    await chrome.storage.local.set({
      lastSyncTime: Date.now(),
      syncSnapshot: { base: this.apiBaseUrl, userId: this.userId, batches }
    });
    return { success: true, sent, received: pulled?.added ?? 0, updated: pulled?.updated ?? 0,
      message: `已发送 ${sent} 条，新增 ${pulled?.added ?? 0} 条，更新 ${pulled?.updated ?? 0} 条。` };
  }

  async pullFromServer() {
    await this.initUserId();
    const prefs = await getPreferences();
    const days = Math.min(365, Math.max(1, Math.floor(prefs.dataRetentionDays) || 7));
    const response = await fetchWithRetry(
      `${this.apiBaseUrl}/api/records/${this.userId}?days=${days}&limit=10000`,
      { automatic: this.automatic }
    );
    if (!response.ok) throw new Error(`拉取记录失败: ${response.status}`);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error('服务器记录格式异常');

    return withBrowsingDataLock(async () => {
      const { browsingData = [] } = await chrome.storage.local.get('browsingData');
      if (!Array.isArray(browsingData)) throw new Error('请先修复本地记录');
      const key = (url, time) => JSON.stringify([url, Math.floor(time)]);
      const index = new Map(browsingData.map(r => [key(syncUrl(r.url), r.visitTime), r]));
      const now = Date.now();
      let added = 0, updated = 0;
      for (const row of rows.slice(0, 10000)) {
        if (row?.user_id && row.user_id !== this.userId) continue;
        const url = syncUrl(row?.url);
        if (!url || row.category === 'note') continue;
        // 新后端使用绝对毫秒数。旧版 ISO 时间只做兼容读取。
        const visitTime = row.visit_time_ms ?? Date.parse(row.visit_time);
        if (!Number.isSafeInteger(visitTime) || visitTime < now - days * 86400000 ||
            visitTime > now + 60000 || !Number.isFinite(row.duration) || row.duration < 0) continue;
        const id = key(url, visitTime);
        const current = index.get(id);
        if (current) {
          if (row.duration > (current.duration || 0)) {
            current.duration = row.duration;
            updated++;
          }
          continue;
        }
        // 不以云端记录挤掉未上传的本地数据。
        if (browsingData.length >= 10000) continue;
        const record = {
          url, title: String(row.title || '').slice(0, 2000), domain: _extractDomainForSync(url) || '',
          category: String(row.category || 'other').slice(0, 50),
          visitTime, duration: row.duration, date: _toLocalDate(visitTime)
        };
        browsingData.push(record);
        index.set(id, record);
        added++;
      }
      if (added || updated) {
        await this._checkAccess();
        browsingData.sort((a, b) => a.visitTime - b.visitTime);
        await chrome.storage.local.set({ browsingData });
      }
      return { added, updated };
    });
  }

  // 检查服务器连接（保持返回布尔值的旧契约）
  // 与 diagnose() 共用同一份探测结果，避免同一界面里重复探测、拖慢本地渲染。
  async checkConnection() {
    const diag = await this.diagnose({ checkAuth: false, timeoutMs: 8000, probeTimeoutMs: 2000 });
    return !!(diag && diag.ok);
  }

  /**
   * 诊断后端连通性，返回结构化结果（原因 + 修复建议）。
   * 默认 10 秒内复用上次结果；options.force 为 true 时强制重新探测。
   * @param {{force?:boolean, checkAuth?:boolean, timeoutMs?:number}} [options]
   * @returns {Promise<object>}
   */
  async diagnose(options = {}) {
    const now = Date.now();
    if (!options.force && this._diagnosisPromise && now - this._diagnosisTime < 10000) {
      return this._diagnosisPromise;
    }
    this._diagnosisTime = now;
    this._diagnosisPromise = this._doDiagnose(options).catch((e) => {
      const diag = classifyErrorMessage(e && e.message);
      this.lastDiagnosis = diag;
      return diag;
    });
    return this._diagnosisPromise;
  }

  async _doDiagnose(options) {
    try { await this._checkAccess(); }
    catch { return (this.lastDiagnosis = buildDiagnosis('LOCAL_ONLY')); }
    const diag = await diagnoseConnection(this.apiBaseUrl, options);

    // 连得上时再探测一次需要令牌的只读接口，用于发现 401/403 鉴权问题
    if (diag.ok && options.checkAuth !== false) {
      try {
        await this.initUserId();

        const url = `${this.apiBaseUrl}/api/settings/${this.userId}`;
        const resp = await this._request(url, { method: 'GET', cache: 'no-store' });
        if (!resp.ok) {
          let body = '';
          try { body = String(await resp.text()).slice(0, 500); } catch { /* ignore */ }
          const authDiag = classifyHttpStatus(resp.status, body);
          diag.ok = false;
          diag.code = authDiag.code;
          diag.title = authDiag.title;
          diag.detail = authDiag.detail;
          diag.suggestion = authDiag.suggestion;
          diag.raw = authDiag.raw;
          diag.endpoint = url;
        }
      } catch (error) {
        return (this.lastDiagnosis = classifyErrorMessage(error.message));
      }
    }

    this.lastDiagnosis = diag;
    return diag;
  }

  // 双向同步设置 — 三方决策：云端更新→拉取 / 本地更新→推送 / 首次→推送本地
  async syncSettings() {
    await this.initUserId();
    // 拉取云端设置
    let cloudData;
    try {
      const resp = await this._request(`${this.apiBaseUrl}/api/settings/${this.userId}`);
      if (!resp.ok) throw new Error('拉取失败');
      cloudData = await resp.json();
    } catch {
      return { action: 'skip', message: '无法拉取云端设置' };
    }

    const cloudSettings = cloudPreferences(cloudData.settings || {});
    const cloudUpdatedAt = cloudData.updated_at ? new Date(cloudData.updated_at).getTime() : 0;
    const { settingsSyncTime = 0 } = await chrome.storage.local.get('settingsSyncTime');
    const localPrefs = cloudPreferences(await getPreferences());

    if (!cloudUpdatedAt) {
      // 云端无设置，推送本地设置
      const resp = await this._request(`${this.apiBaseUrl}/api/settings/${this.userId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(localPrefs)
      });
      if (!resp.ok) return { action: 'skip', message: `推送设置失败: ${resp.status}` };
      await chrome.storage.local.set({ settingsSyncTime: Date.now() });
      return { action: 'push', message: '首次同步：已推送本地设置到云端' };
    }

    if (cloudUpdatedAt > settingsSyncTime) {
      // 云端更新，拉取到本地（合并：云端覆盖本地，但保留本地独有的键）
      await this._checkAccess();
      await chrome.storage.local.set({ ...cloudSettings, settingsSyncTime: Date.now() });
      return { action: 'pull', message: '已从云端拉取最新设置' };
    }

    // 本地更新或相同，推送本地设置
    const resp = await this._request(`${this.apiBaseUrl}/api/settings/${this.userId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(localPrefs)
    });
    if (!resp.ok) return { action: 'skip', message: `推送设置失败: ${resp.status}` };
    await chrome.storage.local.set({ settingsSyncTime: Date.now() });
    return { action: 'push', message: '已推送本地设置到云端' };
  }

  // 同步分类规则（双向）
  async syncClassificationRules() {
    await this.initUserId();
    let cloudData;
    try {
      const resp = await this._request(`${this.apiBaseUrl}/api/classification-rules/${this.userId}`);
      if (!resp.ok) throw new Error('拉取失败');
      cloudData = await resp.json();
    } catch {
      return { action: 'skip', message: '无法拉取云端分类规则' };
    }

    const cloudRules = cloudData.rules || {};
    const cloudUpdatedAt = cloudData.updated_at ? new Date(cloudData.updated_at).getTime() : 0;
    const { classificationRulesSyncTime: rulesSyncTime = 0, classificationOverrides = {} } = await chrome.storage.local.get(['classificationRulesSyncTime', 'classificationOverrides']);

    if (!cloudUpdatedAt) {
      // 云端无规则，推送本地
      const resp = await this._request(`${this.apiBaseUrl}/api/classification-rules/${this.userId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(classificationOverrides)
      });
      if (!resp.ok) return { action: 'skip', message: `推送分类规则失败: ${resp.status}` };
      await chrome.storage.local.set({ classificationRulesSyncTime: Date.now() });
      return { action: 'push', message: '首次同步：已推送本地分类规则到云端' };
    }

    if (cloudUpdatedAt > rulesSyncTime) {
      // 云端更新，合并到本地（两边都有的取最新，只一边有的保留）
      const merged = { ...classificationOverrides, ...cloudRules };
      await this._checkAccess();
      await chrome.storage.local.set({ classificationOverrides: merged, classificationRulesSyncTime: Date.now() });
      return { action: 'pull', message: '已从云端合并分类规则' };
    }

    // 本地更新或相同，推送
    const resp = await this._request(`${this.apiBaseUrl}/api/classification-rules/${this.userId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(classificationOverrides)
    });
    if (!resp.ok) return { action: 'skip', message: `推送分类规则失败: ${resp.status}` };
    await chrome.storage.local.set({ classificationRulesSyncTime: Date.now() });
    return { action: 'push', message: '已推送本地分类规则到云端' };
  }

  // 双向同步规则引擎规则
  async syncRules() {
    await this.initUserId();
    let cloudData;
    try {
      const resp = await this._request(`${this.apiBaseUrl}/api/rules/${this.userId}`);
      if (!resp.ok) throw new Error('拉取失败');
      cloudData = await resp.json();
    } catch {
      return { action: 'skip', message: '无法拉取云端规则' };
    }

    const cloudRules = cloudData.rules;
    const cloudUpdatedAt = cloudData.updated_at ? new Date(cloudData.updated_at).getTime() : 0;
    const { rulesSyncTime = 0, rules: localRulesJson = '[]' } = await chrome.storage.local.get(['rulesSyncTime', 'rules']);

    if (!cloudUpdatedAt) {
      // 云端无规则，推送本地
      const resp = await this._request(`${this.apiBaseUrl}/api/rules/${this.userId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules: localRulesJson })
      });
      if (!resp.ok) return { action: 'skip', message: `推送规则失败: ${resp.status}` };
      await chrome.storage.local.set({ rulesSyncTime: Date.now() });
      return { action: 'push', message: '首次同步：已推送本地规则到云端' };
    }

    if (cloudUpdatedAt > rulesSyncTime) {
      // 云端更新，拉取到本地
      await this._checkAccess();
      await chrome.storage.local.set({ rules: cloudRules || '[]', rulesSyncTime: Date.now() });
      return { action: 'pull', message: '已从云端拉取最新规则' };
    }

    // 本地更新或相同，推送
    const resp = await this._request(`${this.apiBaseUrl}/api/rules/${this.userId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: localRulesJson })
    });
    if (!resp.ok) return { action: 'skip', message: `推送规则失败: ${resp.status}` };
    await chrome.storage.local.set({ rulesSyncTime: Date.now() });
    return { action: 'push', message: '已推送本地规则到云端' };
  }
}
