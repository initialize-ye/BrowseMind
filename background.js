// BrowseMind 后台服务 - 负责监听标签页活动和记录浏览数据

import { WebsiteClassifier, _toLocalDate, splitSpanByLocalMidnight, withBrowsingDataLock, isTrackableTabUrl, STORAGE_QUOTA_BYTES, BACKUP_MAX_SNAPSHOTS, BACKUP_BUDGET_BYTES, BACKUP_MIN_INTERVAL_MS, BACKUP_CHANGE_THRESHOLD, QUOTA_WARN_RATIO, QUOTA_CRITICAL_RATIO, estimateJsonBytes, sanitizeBrowsingRecords, buildBackupSnapshot, verifyBackupSnapshot, shouldCreateBackup, planBackupRetention, computeStorageLevel, mergeBrowsingRecords } from './dataProcessor.js';
import { DataSync, getPreferences, DEFAULT_PREFERENCES, recordAutoSyncFailure, clearAutoSyncFailure, shouldAutoSyncNow } from './dataSync.js';

const DEBUG = false;
function log(...args) { if (DEBUG) console.log('[BrowseMind]', ...args); }

// 日期工具（本地时间，不能用 toISOString 因为它返回 UTC）
function _todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// getPreferences 缓存（5 秒 TTL），避免热路径重复读取 storage
let _prefsCache = null;
let _prefsCacheTime = 0;
async function getCachedPreferences() {
  const now = Date.now();
  if (_prefsCache && now - _prefsCacheTime < 5000) return _prefsCache;
  try {
    _prefsCache = await getPreferences();
    _prefsCacheTime = now;
    return _prefsCache;
  } catch (e) {
    console.warn('getCachedPreferences failed:', e);
    _prefsCache = null;
    _prefsCacheTime = 0;
    return { minVisitDurationSeconds: 3, interventionsEnabled: false, blackholeThresholdMinutes: 30, focusDurations: '25,45,60', focusLockEnabled: true, notificationsEnabled: true };
  }
}

// WebsiteClassifier 缓存（overrides/feedback 不变时复用实例）
let _classifierCache = null;
let _classifierKey = '';
function getCachedClassifier(overrides = {}, feedback = {}) {
  const key = JSON.stringify(overrides) + '|' + JSON.stringify(feedback);
  if (_classifierCache && _classifierKey === key) return _classifierCache;
  _classifierCache = new WebsiteClassifier(overrides, feedback);
  _classifierKey = key;
  return _classifierCache;
}

let _autoSyncTimer = null;
let _isAutoSyncing = false;

// 存储当前活跃标签的信息
let _activeTab = {
  tabId: null,
  url: null,
  title: null,
  startTime: null
};

// 持久化活跃标签状态（service worker 重启后恢复）
function _persistActiveTab() {
  const storage = chrome.storage.session ?? chrome.storage.local;
  storage.set({ _activeTab: { ..._activeTab } }).catch(e => console.warn('计时状态保存失败', e));
}

function _clearActiveTab() {
  _activeTab = { tabId: null, url: null, title: null, startTime: null };
  (chrome.storage.session ?? chrome.storage.local).remove('_activeTab').catch(() => {});
}

// 空闲检测：无键盘/鼠标 5 分钟后停止累计，防止挂机时把时间全部算成浏览。
const IDLE_DETECTION_SECONDS = 300;
// service worker 重启恢复时最多补记 30 分钟，避免关机/休眠间隔被整段计入。
const MAX_RECOVER_SECONDS = 30 * 60;

// 专注会话状态
let _focusSession = {
  active: false,
  startTime: null,
  durationMinutes: 0,
  endTime: null,
  interruptions: 0,
  domains: new Set(),
  focusTabId: null
};

// 初始化：加载历史记录 + 创建右键菜单
chrome.runtime.onInstalled.addListener(async () => {
  try {
    log('BrowseMind 已安装');
    // 不再生成“客户端自报 token”。访问令牌由服务端在仪表盘
    //「设置 → 服务器接入认证」中用 AUTH_BOOTSTRAP_TOKEN 签发并存入 authToken。
    await chrome.storage.local.remove(['bootstrapToken', '_activeTab']);
    const binding = await chrome.storage.local.get(['apiBaseUrl', 'syncConsentBase']);
    if (!binding.syncConsentBase || binding.syncConsentBase !== binding.apiBaseUrl) {
      await chrome.storage.local.remove(['authToken', 'autoSyncEnabled', 'syncConsentBase']);
    }
    await migrateOrCreateRules();
    collectHistoryData();
    createContextMenus();
    // 安装/升级后立刻留一份备份基线
    createBackup('install').catch(e => console.warn('安装后备份失败:', e));
  } catch (e) {
    console.warn('onInstalled 处理失败:', e);
  }
});

// Service worker 即将终止时，刷新待写入的浏览记录
chrome.runtime.onSuspend?.addListener(() => {
  if (_pendingRecords.length) {
    if (_flushTimer) {
      clearTimeout(_flushTimer);
      _flushTimer = null;
    }
    // 走与正常写入相同的锁和配额处理，避免绕过锁直接覆盖主数据。
    flushPendingRecords().catch(e => console.warn('onSuspend 刷新失败:', e));
  }
});

// 首次启动或升级时：将旧设置迁移为规则，或创建默认规则
async function migrateOrCreateRules() {
  const { rules: rulesJson } = await chrome.storage.local.get('rules');
  if (rulesJson && rulesJson !== '[]') return; // 已有规则，跳过

  const stored = await chrome.storage.local.get([
    'categoryTimeLimits', 'domainBlocklist', 'focusModeEnabled',
    'continuousEntertainmentMinutes', 'interventionsEnabled'
  ]);

  const rules = [];
  const _ruleId = () => 'rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

  // 迁移 categoryTimeLimits → limit 规则
  if (stored.categoryTimeLimits) {
    (stored.categoryTimeLimits || '').split(/[,，\n\r]+/).forEach(pair => {
      const [cat, min] = pair.split(':').map(s => s.trim());
      if (cat && min && !isNaN(Number(min))) {
        rules.push({
          id: _ruleId(), type: 'limit', name: `${WebsiteClassifier.CATEGORY_NAMES[cat] || cat}限制`, enabled: true,
          condition: { type: 'category_duration', category: cat.toLowerCase(), operator: 'gte', value: Number(min) * 60 },
          action: { type: 'notify' }, priority: 0, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
        });
      }
    });
  }

  // 迁移 domainBlocklist → domain_block 规则
  if (stored.domainBlocklist) {
    (stored.domainBlocklist || '').split(/[,，\n\r]+/).forEach(d => {
      const domain = d.trim().toLowerCase().replace(/^\*\./, '');
      if (domain) {
        rules.push({
          id: _ruleId(), type: 'domain_block', name: `阻断 ${domain}`, enabled: true,
          condition: { type: 'domain_visit', domain },
          action: { type: 'block' }, priority: 10, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
        });
      }
    });
  }

  // 迁移 focusModeEnabled → limit 规则（娱乐/社交 0 分钟 = 立即触发）
  if (stored.focusModeEnabled === true || stored.focusModeEnabled === 'true') {
    rules.push({
      id: _ruleId(), type: 'limit', name: '专注模式', enabled: true,
      condition: { type: 'category_duration', category: 'entertainment', operator: 'gte', value: 0 },
      action: { type: 'notify' }, priority: 5, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
    });
  }

  // 迁移 continuousEntertainmentMinutes → limit 规则
  if (stored.continuousEntertainmentMinutes && Number(stored.continuousEntertainmentMinutes) > 0) {
    rules.push({
      id: _ruleId(), type: 'limit', name: '连续娱乐提醒', enabled: true,
      condition: { type: 'continuous_duration', category: 'entertainment', operator: 'gte', value: Number(stored.continuousEntertainmentMinutes) * 60 },
      action: { type: 'notify' }, priority: 3, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
    });
  }

  // 如果没有任何迁移规则，创建默认预置规则
  if (!rules.length) {
    rules.push(
      {
        id: _ruleId(), type: 'limit', name: '每日娱乐限制', enabled: true,
        condition: { type: 'category_duration', category: 'entertainment', operator: 'gte', value: 1800 },
        action: { type: 'notify' }, priority: 0, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
      },
      {
        id: _ruleId(), type: 'limit', name: '连续娱乐提醒', enabled: true,
        condition: { type: 'continuous_duration', category: 'entertainment', operator: 'gte', value: 1200 },
        action: { type: 'notify' }, priority: 3, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
      },
      {
        id: _ruleId(), type: 'goal', name: '每日学习目标', enabled: true,
        condition: { type: 'category_duration', category: 'learning', operator: 'gte', value: 3600 },
        action: { type: 'notify' }, priority: 0, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
      }
    );
  }

  await chrome.storage.local.set({ rules: JSON.stringify(rules) });
  log(`规则迁移完成：创建 ${rules.length} 条规则`);
}

// ==================== 右键菜单 ====================

function createContextMenus() {
  chrome.contextMenus.create({
    id: 'bm-parent',
    title: 'BrowseMind',
    contexts: ['page', 'link']
  });
  chrome.contextMenus.create({
    id: 'bm-allowlist',
    parentId: 'bm-parent',
    title: '将此站点加入白名单',
    contexts: ['page', 'link']
  });
  chrome.contextMenus.create({
    id: 'bm-blocklist',
    parentId: 'bm-parent',
    title: '将此站点加入黑名单',
    contexts: ['page', 'link']
  });
  chrome.contextMenus.create({
    id: 'bm-dashboard',
    parentId: 'bm-parent',
    title: '打开仪表盘',
    contexts: ['page', 'link']
  });
}

function extractDomain(url) {
  try {
    return WebsiteClassifier.normalizeDomain(new URL(url).hostname);
  } catch {
    return null;
  }
}

async function appendToList(listKey, domain) {
  const stored = await chrome.storage.local.get(listKey);
  const list = (stored[listKey] || '').split(/[,，\n\r]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  if (list.includes(domain)) return false;
  list.push(domain);
  await chrome.storage.local.set({ [listKey]: list.join(',') });
  return true;
}

async function addDomainBlockRule(domain) {
  const { rules: rulesJson = '[]' } = await chrome.storage.local.get('rules');
  const rules = JSON.parse(rulesJson);
  if (rules.some(r => r.type === 'domain_block' && r.condition?.domain === domain)) {
    showNotification('info', `${domain} 已在阻断规则中`);
    return;
  }
  rules.push({
    id: 'rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    type: 'domain_block', name: `阻断 ${domain}`, enabled: true,
    condition: { type: 'domain_visit', domain },
    action: { type: 'block' }, priority: 10, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
  });
  await chrome.storage.local.set({ rules: JSON.stringify(rules) });
  await syncDynamicRules();
  showNotification('warning', `已添加阻断规则：${domain}`);
}

async function openDashboard() {
  const url = chrome.runtime.getURL('dashboard.html');
  await chrome.tabs.create({ url });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    const url = info.linkUrl || info.pageUrl;
    const domain = extractDomain(url);

    switch (info.menuItemId) {
      case 'bm-allowlist':
        if (!domain) return;
        if (await appendToList('domainAllowlist', domain)) {
          showNotification('info', `已将 ${domain} 加入白名单`);
        } else {
          showNotification('info', `${domain} 已在白名单中`);
        }
        break;
      case 'bm-blocklist':
        if (!domain) return;
        await addDomainBlockRule(domain);
        break;
      case 'bm-dashboard':
        openDashboard();
        break;
    }
  } catch (e) {
    console.warn('contextMenu 处理失败:', e);
  }
});

// 一次性读取偏好与分类覆盖（供 saveTabDuration + checkTabIntervention 共用）
async function getSharedContext() {
  try {
    const [preferences, { classificationOverrides = {}, classificationFeedback = {} }] = await Promise.all([
      getCachedPreferences(),
      chrome.storage.local.get(['classificationOverrides', 'classificationFeedback'])
    ]);
    return { preferences, classificationOverrides, classificationFeedback };
  } catch (e) {
    console.warn('getSharedContext 失败，使用默认值:', e);
    return { preferences: { ...DEFAULT_PREFERENCES }, classificationOverrides: {}, classificationFeedback: {} };
  }
}

// 从 URL 提取域名（background 内使用，不依赖 shared.js）
function _extractDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// 所有前台切换共用一个队列，用事件到达时间结算，避免等待 Chrome API 期间重复计时。
let trackingQueue = Promise.resolve();
let trackingPaused = false;
function queueTracking(fn) {
  const at = Date.now();
  trackingQueue = trackingQueue.then(() => fn(at)).catch(e => console.warn('计时切换失败:', e));
  return trackingQueue;
}

async function transitionTab(tab, at) {
  if (trackingPaused || tab?.incognito || !isTrackableTabUrl(tab?.url)) tab = null;
  if (tab && _activeTab.tabId === tab.id && _activeTab.url === tab.url) {
    if (tab.title && tab.title !== _activeTab.title) {
      _activeTab.title = tab.title;
      _persistActiveTab();
    }
    return;
  }
  if (!tab && !_activeTab.url) return;
  const ctx = await getSharedContext();
  await saveTabDuration(ctx, at);
  startTrackingTab(tab, at);
  if (tab) await checkTabIntervention(tab, ctx);
}

async function activateForeground(tab, at) {
  if (trackingPaused || !tab || !tab.active) return;
  if (_focusSession.active && _focusSession.focusTabId && tab.id !== _focusSession.focusTabId) {
    recordFocusInterruption(tab.url ? _extractDomain(tab.url) : '');
    const prefs = await getCachedPreferences();
    if (prefs.focusLockEnabled !== false) {
      await transitionTab(null, at);
      await chrome.tabs.update(_focusSession.focusTabId, { active: true }).catch(() => {});
      await showNotification('warning', '专注中！已切回倒计时页面');
      return;
    }
  }
  await transitionTab(tab, at);
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const win = chrome.windows.get(windowId).catch(() => null);
  const tab = chrome.tabs.get(tabId).catch(() => null);
  return queueTracking(async at => {
    if (!(await win)?.focused) return;
    const current = await tab;
    if (current) await activateForeground(current, at);
    else await transitionTab(null, at);
  });
});

chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (!tab.active || !(change.url || change.title || change.status === 'complete')) return;
  const win = chrome.windows.get(tab.windowId).catch(() => null);
  return queueTracking(async at => {
    if (!(await win)?.focused || trackingPaused) return;
    if (change.title && !change.url && change.status !== 'complete' && _activeTab.tabId !== id) return;
    await transitionTab(tab, at);
  });
});

chrome.tabs.onRemoved.addListener(id => queueTracking(async at => {
  if (_activeTab.tabId === id) await transitionTab(null, at);
}));

chrome.windows.onFocusChanged.addListener(windowId => {
  const lost = windowId === chrome.windows.WINDOW_ID_NONE;
  const tabs = lost ? null : chrome.tabs.query({ active: true, windowId }).catch(() => []);
  return queueTracking(async at => {
    const tab = lost ? null : (await tabs)[0];
    if (tab) await activateForeground(tab, at);
    else await transitionTab(null, at);
  });
});

async function resumeForeground(at) {
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  if (!win?.focused) return transitionTab(null, at);
  const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
  await transitionTab(tab, at);
}

chrome.idle?.setDetectionInterval?.(IDLE_DETECTION_SECONDS);
chrome.idle?.onStateChanged?.addListener(state => queueTracking(async at => {
  trackingPaused = state !== 'active';
  if (trackingPaused) await transitionTab(null, at);
  else await resumeForeground(at);
}));

// 开始追踪标签页
function startTrackingTab(tab, at = Date.now()) {
  if (!tab || !tab.url || !isTrackableTabUrl(tab.url)) {
    // 切换到 chrome://、扩展自身页面或无效 URL 时，必须清掉旧活动标签，
    // 否则之后会把这部分时间误记到上一个网站。
    _clearActiveTab();
    return;
  }

  _activeTab = {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url,
    title: tab.title,
    startTime: at
  };
  _persistActiveTab();
}

// 检查当前标签是否需要干预提醒（可接收预读的共享上下文）
async function checkTabIntervention(tab, ctx) {
  try {
    if (!tab.url || tab.url.startsWith('chrome://')) return;
    const preferences = ctx?.preferences || await getPreferences();
    if (!preferences.interventionsEnabled) return;
    // Single combined storage read instead of 3 separate reads
    const stored = ctx?.classificationOverrides != null
      ? { classificationOverrides: ctx.classificationOverrides, classificationFeedback: ctx.classificationFeedback }
      : await chrome.storage.local.get(['classificationOverrides', 'classificationFeedback', 'interventionResponseLog']);
    const overrides = stored.classificationOverrides ?? {};
    const feedback = stored.classificationFeedback ?? {};
    const classifier = getCachedClassifier(overrides, feedback);
    let domain;
    try { domain = WebsiteClassifier.normalizeDomain(new URL(tab.url).hostname); } catch { return; }
    const category = classifier.classify(domain, tab.title || '', tab.url);

    // 自适应阈值：用户切换到非娱乐站点 = 回应了之前的干预
    if (category !== 'entertainment' && category !== 'social') {
      const interventionResponseLog = stored.interventionResponseLog || [];
      const unanswered = interventionResponseLog.filter(r => r.responded === false);
      if (unanswered.length > 0) {
        const fiveMinAgo = Date.now() - 5 * 60 * 1000;
        unanswered.forEach(r => { if (r.time < fiveMinAgo) r.responded = true; });
        await chrome.storage.local.set({ interventionResponseLog });
      }
    }

    await evaluateRules(domain, category);
  } catch (e) {
    console.error('checkTabIntervention error:', e);
  }
}

// 保存标签页停留时间（可接收预读的共享上下文）
async function saveTabDuration(ctx, at = Date.now()) {
  if (!_activeTab.startTime || !_activeTab.url) return;

  const preferences = ctx?.preferences || await getPreferences();
  const duration = Math.floor((at - _activeTab.startTime) / 1000); // 秒
  if (duration <= 0 || duration < preferences.minVisitDurationSeconds) return;

  const stored = ctx?.classificationOverrides != null
    ? { classificationOverrides: ctx.classificationOverrides, classificationFeedback: ctx.classificationFeedback }
    : await chrome.storage.local.get(['classificationOverrides', 'classificationFeedback']);
  const overrides = stored.classificationOverrides ?? {};
  const feedback = stored.classificationFeedback ?? {};
  const classifier = getCachedClassifier(overrides, feedback);
  let domain = null;
  try { domain = WebsiteClassifier.normalizeDomain(new URL(_activeTab.url).hostname); } catch {}
  const category = classifier.classify(domain || '', _activeTab.title || '', _activeTab.url);

  const url = (_activeTab.url || '').slice(0, 2048);
  const title = (_activeTab.title || '').slice(0, 2000);
  const segments = splitSpanByLocalMidnight(_activeTab.startTime, duration);
  for (const seg of segments) {
    await addBrowsingRecord({
      url,
      title,
      domain,
      category,
      visitTime: seg.visitTime,
      duration: seg.duration,
      date: seg.date
    });
  }
}

// 同一网址可以在 5 秒内重访。只去重完全相同的起点，和同步端一致。
function recordKey(r) {
  return r.url + '|' + Math.floor(r.visitTime);
}

// 写入缓冲：批量合并多次写入为一次 storage.set
let _pendingRecords = [];
let _flushTimer = null;
let _flushRetryCount = 0;
const FLUSH_MAX_RETRIES = 5;

async function addBrowsingRecord(record) {
  _pendingRecords.push(record);

  // 50ms 内的多次写入合并为一次
  if (!_flushTimer) {
    _flushTimer = setTimeout(flushPendingRecords, 50);
  }
}

const MAX_RECORDS = 10000;

async function flushPendingRecords() {
  _flushTimer = null;
  if (!_pendingRecords.length) return;
  // Swap out before await — new records arriving during the write
  // go into a fresh array and get flushed on the next cycle.
  const toFlush = _pendingRecords;
  _pendingRecords = [];
  try {
    await withBrowsingDataLock(async () => {
      const { browsingData } = await chrome.storage.local.get('browsingData');
      const base = Array.isArray(browsingData) ? browsingData : [];
      if (!Array.isArray(browsingData)) {
        // 主数据结构损坏：不阻塞本次写入，交给完整性检查尝试从备份恢复
        console.error('browsingData 不是数组，触发完整性检查');
        updateDataHealth({ lastCorruptAt: Date.now(), lastCorruptReason: 'browsingData_not_array' }).catch(() => {});
        ensureDataIntegrity('flush').catch(e => console.warn('完整性检查失败:', e));
      }
      // 索引只覆盖本批待写入的起点，不在 worker 内长驻整份浏览历史。
      const pending = new Map();
      for (const record of toFlush) {
        const key = recordKey(record);
        if ((pending.get(key)?.duration ?? -1) < record.duration) pending.set(key, record);
      }
      const times = new Set([...pending.values()].map(r => Math.floor(r.visitTime)));
      for (const previous of base) {
        if (!pending.size) break;
        if (!times.has(Math.floor(previous.visitTime))) continue;
        const key = recordKey(previous);
        const next = pending.get(key);
        if (!next) continue;
        if ((previous.duration || 0) < next.duration) Object.assign(previous, next);
        pending.delete(key);
      }
      base.push(...pending.values());
      // 硬上限：超出时丢弃最旧的记录（必须告知用户）
      if (base.length > MAX_RECORDS) {
        const dropped = base.length - MAX_RECORDS;
        base.splice(0, dropped);
        recordDataLoss(dropped, 'max_records').catch(e => console.warn('记录丢失状态写入失败:', e));
      }
      // 写入前容量预检（低频：最多每分钟一次）
      if (Date.now() - _lastQuotaCheckAt > QUOTA_CHECK_INTERVAL_MS) {
        _lastQuotaCheckAt = Date.now();
        checkStorageQuota().catch(e => console.warn('配额预检失败:', e));
      }
      await chrome.storage.local.set({ browsingData: base });
    });
    _flushRetryCount = 0;
  } catch (e) {
    // 存储写入失败（如 QUOTA_BYTES 超限），将记录推回缓冲区等待重试
    _pendingRecords.unshift(...toFlush);
    _flushRetryCount++;
    const isQuota = /quota/i.test(String(e && e.message));
    if (isQuota) {
      // 优雅降级：先释放备份占用空间，为主数据让路
      await pruneBackupsForSpace().catch(() => 0);
      updateDataHealth({ lastQuotaErrorAt: Date.now() }).catch(() => {});
    }
    if (_pendingRecords.length && !_flushTimer && _flushRetryCount <= FLUSH_MAX_RETRIES) {
      const delay = Math.min(5000 * _flushRetryCount, 60000);
      _flushTimer = setTimeout(flushPendingRecords, delay);
    } else if (_flushRetryCount > FLUSH_MAX_RETRIES) {
      // 重试超限：记录丢失并通知用户（不再静默丢弃）
      const lost = _pendingRecords.length;
      console.error('存储写入重试次数超限，丢弃待写入记录:', lost);
      _pendingRecords = [];
      _flushRetryCount = 0;
      await recordDataLoss(lost, isQuota ? 'storage_quota' : 'storage_write_failed')
        .catch(err => console.error('记录丢失状态写入失败:', err));
    }
    console.warn('存储写入失败，已回退记录:', e.message);
    return;
  }
  // If new records arrived while we were writing, schedule another flush
  if (_pendingRecords.length && !_flushTimer) {
    _flushTimer = setTimeout(flushPendingRecords, 50);
  }
}

// ==================== 数据可靠性：完整性 / 备份 / 恢复 / 健康状态 ====================
// 设计目标：本地浏览数据永不意外丢失。
//  - 写入前预检配额，接近上限时告警 + 释放备份空间，而不是静默丢弃
//  - 任何丢弃路径都必须写入 dataHealth 并通知用户
//  - 自动备份最多 3 份快照，总预算 2MB（压缩存储 + 校验和）
//  - 主数据损坏时自动从最新有效备份合并恢复；空数据只告警，由用户手动恢复

const BACKUP_KEY = 'browsingDataBackup';
const HEALTH_KEY = 'dataHealth';
const QUOTA_CHECK_INTERVAL_MS = 60 * 1000;
const INTEGRITY_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 完整性检查最多每小时一次（alarm 已在跑）
const LOSS_NOTIFY_INTERVAL_MS = 60 * 60 * 1000; // 丢失通知最多每小时一次
const QUOTA_NOTIFY_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOSS_REASON_TEXT = {
  max_records: '超出 10000 条上限，已淘汰最旧记录',
  storage_quota: '本地存储空间已满',
  storage_write_failed: '存储写入失败'
};

let _lastQuotaCheckAt = 0;

/**
 * 读取当前存储占用（优先用浏览器实测值，缺失时退化为 JSON 估算）
 */
async function getStorageUsage() {
  try {
    if (typeof chrome.storage.local.getBytesInUse === 'function') {
      const bytes = await chrome.storage.local.getBytesInUse(null);
      if (typeof bytes === 'number' && Number.isFinite(bytes)) return bytes;
    }
  } catch (e) {
    console.warn('getBytesInUse 失败，改用估算:', e);
  }
  try {
    return estimateJsonBytes(await chrome.storage.local.get(null));
  } catch { return 0; }
}

/**
 * 增量更新持久化的数据健康状态（体积很小，配额紧张时也能写入）
 */
async function updateDataHealth(patch) {
  try {
    const stored = await chrome.storage.local.get(HEALTH_KEY);
    const prev = (stored && typeof stored[HEALTH_KEY] === 'object' && stored[HEALTH_KEY]) || {};
    const next = { ...prev, ...patch, updatedAt: Date.now() };
    await chrome.storage.local.set({ [HEALTH_KEY]: next });
    return next;
  } catch (e) {
    console.warn('更新数据健康状态失败:', e);
    return null;
  }
}

/**
 * 记录数据丢失并（限频）通知用户
 */
async function recordDataLoss(count, reason) {
  const lost = Number(count) || 0;
  if (lost <= 0) return;
  const now = Date.now();
  const stored = await chrome.storage.local.get(HEALTH_KEY);
  const prev = (stored && typeof stored[HEALTH_KEY] === 'object' && stored[HEALTH_KEY]) || {};
  const next = {
    ...prev,
    lostRecords: (Number(prev.lostRecords) || 0) + lost,
    lastLossAt: now,
    lastLossCount: lost,
    lossReason: reason,
    updatedAt: now
  };
  if (now - (Number(prev.lastLossNotifyAt) || 0) >= LOSS_NOTIFY_INTERVAL_MS) {
    next.lastLossNotifyAt = now;
    await chrome.storage.local.set({ [HEALTH_KEY]: next });
    const why = LOSS_REASON_TEXT[reason] || reason;
    await showNotification('warning', `有 ${lost} 条浏览记录未能保存（原因：${why}）。可在仪表盘「插件操作 → 数据健康与备份」查看。`);
  } else {
    await chrome.storage.local.set({ [HEALTH_KEY]: next });
  }
}

/**
 * 配额预检：接近上限时告警，critical 时主动释放备份空间
 */
async function checkStorageQuota() {
  const usage = await getStorageUsage();
  const level = computeStorageLevel(usage, STORAGE_QUOTA_BYTES);
  if (level === 'ok') return { level, usage };
  const now = Date.now();
  const stored = await chrome.storage.local.get(HEALTH_KEY);
  const prev = (stored && typeof stored[HEALTH_KEY] === 'object' && stored[HEALTH_KEY]) || {};
  if (now - (Number(prev.lastQuotaWarnAt) || 0) < QUOTA_NOTIFY_INTERVAL_MS) {
    return { level, usage, throttled: true };
  }
  await updateDataHealth({ lastQuotaWarnAt: now, quotaLevel: level, quotaUsageAtWarn: usage });
  const pct = Math.round(usage / STORAGE_QUOTA_BYTES * 100);
  if (level === 'critical') {
    const freed = await pruneBackupsForSpace().catch(() => 0);
    await showNotification('warning', `本地存储已用 ${pct}%（上限 10MB）${freed ? `，已清理 ${Math.round(freed / 1024)}KB 旧备份` : ''}。请尽快在仪表盘导出数据备份。`);
  } else {
    await showNotification('warning', `本地存储已用 ${pct}%（上限 10MB），建议在仪表盘导出一次数据备份。`);
  }
  return { level, usage };
}

/**
 * 为主数据腾空间：只保留最新一份备份
 * @returns {number} 释放的字节数（估算）
 */
async function pruneBackupsForSpace() {
  const stored = await chrome.storage.local.get(BACKUP_KEY);
  const list = Array.isArray(stored[BACKUP_KEY]) ? stored[BACKUP_KEY] : [];
  if (list.length <= 1) return 0;
  const plan = planBackupRetention(list, 1, BACKUP_BUDGET_BYTES);
  const before = list.reduce((sum, s) => sum + (Number(s && s.bytes) || 0), 0);
  await chrome.storage.local.set({ [BACKUP_KEY]: plan.keep });
  return Math.max(0, before - plan.totalBytes);
}

/**
 * 创建一份 browsingData 快照备份（默认带防抖；force=true 时立即备份）
 */
async function createBackup(reason = 'manual', opts = {}) {
  try {
    const stored = await chrome.storage.local.get(['browsingData', BACKUP_KEY]);
    const records = Array.isArray(stored.browsingData) ? stored.browsingData : [];
    const list = Array.isArray(stored[BACKUP_KEY]) ? stored[BACKUP_KEY] : [];
    if (!records.length) return { ok: false, error: '没有可备份的数据' };

    const newest = list.reduce((best, s) => ((s && (s.createdAt || 0) > (best ? best.createdAt || 0 : 0)) ? s : best), null);
    const decision = shouldCreateBackup({
      hasBackup: !!newest,
      lastBackupAt: newest ? newest.createdAt : 0,
      lastBackupCount: newest ? newest.count : 0,
      currentCount: records.length
    }, Date.now(), opts);
    if (!opts.force && !decision.should) return { ok: true, skipped: true, reason: decision.reason };

    const snapshot = buildBackupSnapshot(records, Date.now());
    const plan = planBackupRetention([snapshot, ...list], BACKUP_MAX_SNAPSHOTS, BACKUP_BUDGET_BYTES);

    // 配额预检：备份不得把主数据挤到无法写入
    const usage = await getStorageUsage();
    const existingBytes = list.reduce((sum, s) => sum + (Number(s && s.bytes) || 0), 0);
    const projected = usage - existingBytes + plan.totalBytes;
    if (projected > STORAGE_QUOTA_BYTES * QUOTA_CRITICAL_RATIO) {
      await updateDataHealth({ lastBackupSkipAt: Date.now(), lastBackupSkipReason: 'quota' });
      return { ok: false, error: '存储空间不足，已跳过备份', reason: 'quota' };
    }

    await chrome.storage.local.set({ [BACKUP_KEY]: plan.keep });
    await updateDataHealth({ lastBackupAt: snapshot.createdAt, lastBackupCount: snapshot.count, lastBackupReason: reason });
    log(`备份完成：${snapshot.count} 条 / ${snapshot.bytes} 字节，保留 ${plan.keep.length} 份（${reason}）`);
    return {
      ok: true,
      createdAt: snapshot.createdAt,
      count: snapshot.count,
      bytes: snapshot.bytes,
      kept: plan.keep.length,
      dropped: plan.drop.length
    };
  } catch (e) {
    console.warn('创建备份失败:', e);
    await updateDataHealth({ lastBackupErrorAt: Date.now(), lastBackupError: String(e && e.message) });
    return { ok: false, error: String(e && e.message) };
  }
}

/**
 * 从备份恢复（合并式：只补齐缺失记录，绝不覆盖已有数据）
 * @param {{index?:number, reason?:string}} [opts] index>=0 时指定第几份（0=最新）
 */
// 调用方必须已经持有 withBrowsingDataLock（Web Locks 不支持重入）。
async function _restoreFromBackupLocked(opts = {}) {
  const index = Number.isInteger(opts.index) ? opts.index : -1;
  const reason = opts.reason || 'manual';
  try {
    const stored = await chrome.storage.local.get(['browsingData', BACKUP_KEY]);
    const current = Array.isArray(stored.browsingData) ? stored.browsingData : [];
    const list = (Array.isArray(stored[BACKUP_KEY]) ? stored[BACKUP_KEY] : [])
      .filter(s => s && typeof s === 'object')
      .slice()
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    if (!list.length) return { ok: false, error: '没有可用备份' };

    const candidates = (index >= 0 && list[index]) ? [list[index]] : list;
    let lastFailure = 'unknown';
    for (const snapshot of candidates) {
      const verified = verifyBackupSnapshot(snapshot);
      if (!verified.ok) { lastFailure = verified.reason; continue; }
      const sanitized = sanitizeBrowsingRecords(verified.records);
      const merged = mergeBrowsingRecords(current, sanitized.records);
      await chrome.storage.local.set({ browsingData: merged.records });
      await updateDataHealth({
        restoredAt: Date.now(),
        restoredReason: reason,
        restoredFrom: snapshot.createdAt,
        restoredCount: sanitized.records.length,
        restoredAdded: merged.added
      });
      log(`已从备份恢复：${sanitized.records.length} 条（新增 ${merged.added}，跳过 ${merged.skipped}）`);
      return {
        ok: true,
        restoredCount: sanitized.records.length,
        added: merged.added,
        skipped: merged.skipped,
        dropped: sanitized.dropped,
        from: snapshot.createdAt
      };
    }
    await updateDataHealth({ lastRestoreErrorAt: Date.now(), lastRestoreError: lastFailure });
    return { ok: false, error: `备份校验失败（${lastFailure}）` };
  } catch (e) {
    console.warn('从备份恢复失败:', e);
    return { ok: false, error: String(e && e.message) };
  }
}

async function restoreFromBackup(opts = {}) {
  return withBrowsingDataLock(() => _restoreFromBackupLocked(opts));
}

/**
 * 完整性检查：识别损坏数据 → 修复/隔离；严重损坏 → 自动从备份恢复。
 * 空数据不做自动恢复（可能是用户主动清空），只标记待恢复。
 */
async function ensureDataIntegrity(reason = 'startup') {
  try {
    return await withBrowsingDataLock(async () => {
      await updateDataHealth({ lastIntegrityCheckAt: Date.now() });
      const stored = await chrome.storage.local.get(['browsingData', BACKUP_KEY]);
      const browsingData = stored.browsingData;
      const hasBackup = Array.isArray(stored[BACKUP_KEY]) && stored[BACKUP_KEY].length > 0;

      if (!Array.isArray(browsingData)) {
        await updateDataHealth({ lastCorruptAt: Date.now(), lastCorruptReason: 'browsingData_not_array' });
        const restored = await _restoreFromBackupLocked({ reason: `auto:${reason}:not_array` });
        return { ok: restored.ok, action: 'restored', detail: restored };
      }

      if (browsingData.length === 0) {
        if (hasBackup) {
          await updateDataHealth({ restoreAvailable: true, emptyDetectedAt: Date.now() });
          return { ok: true, action: 'empty_with_backup' };
        }
        return { ok: true, action: 'empty' };
      }

      const result = sanitizeBrowsingRecords(browsingData);
      if (result.records.length === 0) {
        // 全部记录都无效 → 判定为损坏，自动恢复
        await updateDataHealth({ lastCorruptAt: Date.now(), lastCorruptReason: 'all_records_invalid' });
        const restored = await _restoreFromBackupLocked({ reason: `auto:${reason}:all_invalid` });
        return { ok: restored.ok, action: 'restored', detail: restored };
      }

      if (result.dropped > 0 || result.repaired > 0) {
        await chrome.storage.local.set({ browsingData: result.records });
        await updateDataHealth({
          lastCorruptAt: Date.now(),
          lastCorruptReason: reason,
          corruptedDropped: result.dropped,
          corruptedRepaired: result.repaired
        });
        await showNotification('warning', `检测到 ${result.dropped} 条损坏记录已隔离，${result.repaired} 条已自动修复。`);
        return { ok: true, action: 'sanitized', dropped: result.dropped, repaired: result.repaired };
      }
      return { ok: true, action: 'clean' };
    });
  } catch (e) {
    console.warn('完整性检查失败:', e);
    return { ok: false, action: 'error', error: String(e && e.message) };
  }
}

/**
 * 可查询的数据健康状态（供 popup/dashboard 展示）
 */
async function getDataHealth() {
  try {
    const stored = await chrome.storage.local.get(['browsingData', BACKUP_KEY, HEALTH_KEY]);
    const records = Array.isArray(stored.browsingData) ? stored.browsingData : [];
    const list = Array.isArray(stored[BACKUP_KEY]) ? stored[BACKUP_KEY] : [];
    const health = (stored[HEALTH_KEY] && typeof stored[HEALTH_KEY] === 'object') ? stored[HEALTH_KEY] : {};
    const usage = await getStorageUsage();
    const level = computeStorageLevel(usage, STORAGE_QUOTA_BYTES);
    const backups = list
      .filter(s => s && typeof s === 'object')
      .map(s => {
        const v = verifyBackupSnapshot(s);
        return { createdAt: Number(s.createdAt) || 0, count: Number(s.count) || 0, bytes: Number(s.bytes) || 0, ok: v.ok, reason: v.reason };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
    const lostRecords = Number(health.lostRecords) || 0;
    return {
      ok: true,
      recordCount: records.length,
      bytesInUse: usage,
      quotaBytes: STORAGE_QUOTA_BYTES,
      usageRatio: STORAGE_QUOTA_BYTES > 0 ? usage / STORAGE_QUOTA_BYTES : 0,
      level,
      backupCount: backups.length,
      lastBackupAt: backups.length ? backups[0].createdAt : 0,
      backups,
      invalidBackups: backups.filter(b => !b.ok).length,
      lostRecords,
      lastLossAt: Number(health.lastLossAt) || 0,
      lastLossCount: Number(health.lastLossCount) || 0,
      lossReason: health.lossReason || '',
      lossReasonText: LOSS_REASON_TEXT[health.lossReason] || health.lossReason || '',
      corruptedDropped: Number(health.corruptedDropped) || 0,
      corruptedRepaired: Number(health.corruptedRepaired) || 0,
      lastCorruptAt: Number(health.lastCorruptAt) || 0,
      restoredAt: Number(health.restoredAt) || 0,
      restoredReason: health.restoredReason || '',
      restoreAvailable: !!health.restoreAvailable,
      hasIssue: lostRecords > 0 || level !== 'ok' || backups.some(b => !b.ok) || !!health.restoreAvailable
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message) };
  }
}

// 从 Chrome 历史 API 采集数据，与本地记录合并（按 url+visitTime 去重）
async function collectHistoryData() {
  const preferences = await getPreferences();
  const retentionStart = Date.now() - preferences.dataRetentionDays * 24 * 60 * 60 * 1000;

  // 避免每次 onInstalled 和 alarm 都重复拉取（但允许手动清空数据后重新采集）
  const { lastCollectTime = 0, browsingData: existingData = [] } = await chrome.storage.local.get(['lastCollectTime', 'browsingData']);
  if (lastCollectTime > retentionStart && existingData.length > 0) return;

  const historyItems = await new Promise((resolve) => {
    try {
      chrome.history.search({
        text: '',
        startTime: retentionStart,
        maxResults: 1000,
        maxItems: 1000
      }, (items) => {
        if (chrome.runtime.lastError) {
          resolve([]);
          return;
        }
        resolve(items || []);
      });
    } catch {
      resolve([]);
    }
  });

  // 初始化分类器，为历史记录补充 domain 和 category
  const { classificationOverrides = {}, classificationFeedback = {} } = await chrome.storage.local.get(['classificationOverrides', 'classificationFeedback']);
  const classifier = getCachedClassifier(classificationOverrides, classificationFeedback);

  const records = historyItems
    .filter(item => item.url && !item.url.startsWith('chrome://'))
    .map(item => {
      let domain = null;
      try { domain = WebsiteClassifier.normalizeDomain(new URL(item.url).hostname); } catch {}
      const category = domain ? classifier.classify(domain, item.title || '', item.url) : 'other';
      return {
        url: item.url,
        title: item.title,
        domain: domain,
        category: category,
        visitTime: item.lastVisitTime,
        duration: 0,
        date: _toLocalDate(item.lastVisitTime)
      };
    });

  // 合并策略：已有的本地记录（含 duration > 0 和 domain/category）优先。
  // 在锁内重新读取当前数据，避免覆盖采集期间新写入的浏览记录。
  const unique = await withBrowsingDataLock(async () => {
    const { browsingData = [] } = await chrome.storage.local.get('browsingData');
    const existingMap = new Map(browsingData.map(r => [`${r.url}-${r.visitTime}`, r]));

    // 仅在 key 不冲突，或历史记录能补充缺失字段时才写入
    for (const hist of records) {
      const key = `${hist.url}-${hist.visitTime}`;
      if (!existingMap.has(key)) {
        existingMap.set(key, hist);
      }
    }

    const merged = Array.from(existingMap.values());
    await chrome.storage.local.set({ browsingData: merged, lastCollectTime: Date.now() });
    return merged;
  });
  log(`已采集 ${records.length} 条历史记录，合并后共 ${unique.length} 条`);
}

// 定期清理旧数据（每小时执行一次）
chrome.alarms.create('cleanOldData', { periodInMinutes: 60 });

// 恢复专注会话状态（service worker 重启后）
chrome.storage.local.get('_activeFocusSession').then(async ({ _activeFocusSession: s }) => {
  if (s && s.active && s.endTime > Date.now()) {
    _focusSession = { ...s, domains: new Set(s.domains || []) };
    // 验证 focusTabId 是否仍然有效
    if (s.focusTabId) {
      try {
        await chrome.tabs.get(s.focusTabId);
      } catch {
        // 标签页已关闭，结束专注会话（视为中断）
        log('专注标签页已关闭，结束专注会话');
        await endFocusSession(false);
        return;
      }
    }
    chrome.action.setBadgeText({ text: 'F' });
    chrome.action.setBadgeBackgroundColor({ color: '#6366f1' });
    log('已恢复专注会话状态');
  }
}).catch(e => console.error('focus session restore failed:', e));

// 恢复活跃标签状态（service worker 重启后，先结算已积累的停留时间）
async function recoverActiveTab(t) {
  if (!t || !t.startTime || !t.url) return;

  const ctx = await getSharedContext();
  const preferences = ctx.preferences;
  let tab = null;
  try { tab = await chrome.tabs.get(t.tabId); } catch { tab = null; }

  // 闸门 1：标签页已关闭、URL 已变化或已变成不可追踪页面时，丢弃旧状态，
  // 避免把关机/休眠期间的时间误记到某个旧网页。
  if (!tab || tab.incognito || tab.url !== t.url || !isTrackableTabUrl(t.url)) {
    _clearActiveTab();
    log('丢弃待恢复的活跃标签：标签页不存在或 URL 已变化');
    return;
  }

  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (trackingPaused || !tab.active || !win?.focused) {
    _clearActiveTab();
    return;
  }
  const now = Date.now();
  const rawDuration = Math.max(0, Math.floor((now - t.startTime) / 1000));
  // 闸门 2：最多补记 30 分钟，避免关机 10 小时后被记成 10 小时浏览。
  const duration = Math.min(rawDuration, MAX_RECOVER_SECONDS);
  const minDuration = Number(preferences.minVisitDurationSeconds) || 0;
  if (duration >= minDuration) {
    const overrides = ctx.classificationOverrides ?? {};
    const feedback = ctx.classificationFeedback ?? {};
    const classifier = getCachedClassifier(overrides, feedback);
    let domain = null;
    try { domain = WebsiteClassifier.normalizeDomain(new URL(t.url).hostname); } catch {}
    const category = classifier.classify(domain || '', t.title || '', t.url);
    const url = (t.url || '').slice(0, 2048);
    const title = (t.title || '').slice(0, 2000);
    for (const seg of splitSpanByLocalMidnight(t.startTime, duration)) {
      await addBrowsingRecord({
        url, title, domain, category,
        visitTime: seg.visitTime, duration: seg.duration, date: seg.date
      });
    }
  }
  if (rawDuration > MAX_RECOVER_SECONDS) {
    log(`恢复停留时间已截断：${rawDuration}s → ${MAX_RECOVER_SECONDS}s`);
  }

  _activeTab = { ...t, windowId: tab.windowId, title: tab.title || t.title, startTime: now };
  _persistActiveTab();
}

queueTracking(async at => {
  const { _activeTab: saved } = await (chrome.storage.session ?? chrome.storage.local).get('_activeTab');
  const idle = await chrome.idle?.queryState?.(IDLE_DETECTION_SECONDS);
  trackingPaused = idle === 'idle' || idle === 'locked';
  // 同一浏览器会话内，唤醒 worker 的可能就是切页或失焦事件。先恢复起点再按队列结算。
  if (chrome.storage.session && saved?.startTime && saved.url && at >= saved.startTime &&
      at - saved.startTime <= MAX_RECOVER_SECONDS * 1000) {
    _activeTab = saved;
    if (trackingPaused) await transitionTab(null, at);
  } else {
    await recoverActiveTab(saved);
  }
  if (!trackingPaused && chrome.windows.getLastFocused) await resumeForeground(at);
});

// ==================== 专注会话 ====================

function _persistFocusSession() {
  chrome.storage.local.set({ _activeFocusSession: {
    active: _focusSession.active, startTime: _focusSession.startTime,
    durationMinutes: _focusSession.durationMinutes, endTime: _focusSession.endTime,
    interruptions: _focusSession.interruptions, domains: Array.from(_focusSession.domains),
    focusTabId: _focusSession.focusTabId
  }});
}

async function startFocusSession(durationMinutes) {
  if (_focusSession.active) {
    await endFocusSession(false).catch(e => console.warn('结束旧专注会话失败:', e));
  }
  const now = Date.now();
  _focusSession = {
    active: true,
    startTime: now,
    durationMinutes,
    endTime: now + durationMinutes * 60 * 1000,
    interruptions: 0,
    domains: new Set(),
    focusTabId: null
  };
  // 创建专注倒计时标签页
  try {
    const focusTab = await chrome.tabs.create({ url: chrome.runtime.getURL('focus.html'), active: true });
    _focusSession.focusTabId = focusTab.id;
  } catch (e) {
    console.warn('创建专注标签页失败:', e);
  }
  // 持久化专注会话状态，防止 service worker 重启丢失
  _persistFocusSession();
  chrome.alarms.create('_focusSessionEnd', { delayInMinutes: durationMinutes });
  chrome.action.setBadgeText({ text: 'F' });
  chrome.action.setBadgeBackgroundColor({ color: '#6366f1' });
  log(`专注会话开始：${durationMinutes} 分钟`);
}

async function endFocusSession(completed = true) {
  if (!_focusSession.active) return;
  const now = Date.now();
  const startTime = _focusSession.startTime || now;
  const actualDuration = Math.floor((now - startTime) / 1000);
  const focusTabId = _focusSession.focusTabId;

  const session = {
    startTime,
    endTime: now,
    plannedDuration: _focusSession.durationMinutes * 60,
    actualDuration,
    completed,
    interruptions: _focusSession.interruptions,
    domains: Array.from(_focusSession.domains)
  };

  // 保存到本地
  const { focusSessions = [] } = await chrome.storage.local.get('focusSessions');
  focusSessions.push(session);
  await chrome.storage.local.set({ focusSessions });

  _focusSession = { active: false, startTime: null, durationMinutes: 0, endTime: null, interruptions: 0, domains: new Set(), focusTabId: null };
  chrome.storage.local.remove('_activeFocusSession');
  chrome.alarms.clear('_focusSessionEnd');
  chrome.action.setBadgeText({ text: '' });

  // 关闭专注倒计时标签页
  if (focusTabId) {
    chrome.tabs.remove(focusTabId).catch(() => {});
  }

  log(`专注会话结束：${completed ? '完成' : '中断'}，实际 ${actualDuration} 秒`);
}

function getFocusStatus() {
  if (!_focusSession.active) return { active: false };
  return {
    active: true,
    startTime: _focusSession.startTime,
    durationMinutes: _focusSession.durationMinutes,
    endTime: _focusSession.endTime,
    remainingSeconds: Math.max(0, Math.floor((_focusSession.endTime - Date.now()) / 1000)),
    interruptions: _focusSession.interruptions,
    focusTabId: _focusSession.focusTabId
  };
}

function recordFocusInterruption(domain) {
  if (!_focusSession.active) return;
  _focusSession.interruptions++;
  _focusSession.domains.add(domain);
  _persistFocusSession();
}

// 定期兜底同步浏览数据（每5分钟）
chrome.alarms.create('syncBrowsingData', { periodInMinutes: 5 });

// Service worker 启动时同步阻断规则到 declarativeNetRequest
syncDynamicRules().catch(e => console.warn('syncDynamicRules init failed:', e));

// 每日摘要检查（每小时）
chrome.alarms.create('dailySummary', { periodInMinutes: 60 });

// 数据可靠性：每小时检查完整性 + 按需自动备份（防抖在 createBackup 内部）
chrome.alarms.create('autoBackup', { periodInMinutes: 60 });

// Service worker 启动时做一次完整性检查（只修复/恢复，不改动正常数据）。
// 先读体积很小的 dataHealth 做节流，避免每次 SW 唤醒都全量读取 browsingData。
async function maybeRunStartupIntegrity() {
  try {
    const stored = await chrome.storage.local.get(HEALTH_KEY);
    const health = (stored && typeof stored[HEALTH_KEY] === 'object' && stored[HEALTH_KEY]) || {};
    if (Date.now() - (Number(health.lastIntegrityCheckAt) || 0) < INTEGRITY_CHECK_INTERVAL_MS) return;
    await ensureDataIntegrity('startup');
  } catch (e) {
    console.warn('启动完整性检查失败:', e);
  }
}
maybeRunStartupIntegrity();

async function cleanOldData() {
  const preferences = await getPreferences();
  await withBrowsingDataLock(async () => {
    const { browsingData = [] } = await chrome.storage.local.get('browsingData');
    const retentionStart = Date.now() - preferences.dataRetentionDays * 24 * 60 * 60 * 1000;
    const filtered = browsingData.filter(r => r.visitTime > retentionStart);
    if (filtered.length !== browsingData.length) {
      // 清理前先留一份备份，避免保留期调整导致数据不可挽回
      await createBackup('before-clean').catch(e => console.warn('清理前备份失败:', e));
      await chrome.storage.local.set({ browsingData: filtered });
      log(`清理旧数据：${browsingData.length - filtered.length} 条已移除`);
    }
  });
}

async function checkDailySummary() {
  const preferences = await getPreferences();
  if (!preferences.dailySummaryEnabled || !preferences.notificationsEnabled) return;
  if (isInQuietHours(preferences)) return;

  const now = new Date();
  // 使用 >= 而非精确匹配，防止 alarm 偏移导致跳过目标小时
  if (now.getHours() < preferences.dailySummaryHour) return;

  const today = _todayString();
  const { lastDailySummary = '' } = await chrome.storage.local.get('lastDailySummary');
  if (lastDailySummary === today) return;

  const { browsingData = [] } = await chrome.storage.local.get('browsingData');
  const todayData = browsingData.filter(r => r.date === today);
  if (!todayData.length) return;

  const totalDuration = todayData.reduce((s, r) => s + (r.duration || 0), 0);
  const uniqueDomains = new Set(todayData.map(r => r.domain).filter(Boolean)).size;

  // 分类统计
  const catStats = {};
  for (const r of todayData) {
    const cat = r.category || 'other';
    catStats[cat] = (catStats[cat] || 0) + (r.duration || 0);
  }
  const topCat = Object.entries(catStats).sort((a, b) => b[1] - a[1])[0];
  const topCatText = topCat ? `${WebsiteClassifier.CATEGORY_NAMES[topCat[0]] || topCat[0]} ${Math.round(topCat[1] / 60)}分钟` : '';

  const hours = Math.floor(totalDuration / 3600);
  const minutes = Math.round((totalDuration % 3600) / 60);
  const durationText = hours > 0 ? `${hours}小时${minutes}分钟` : `${minutes}分钟`;

  const message = `今日浏览 ${durationText}，${uniqueDomains} 个站点。${topCatText ? '最多：' + topCatText + '。' : ''}共 ${todayData.length} 次访问。`;

  await showNotification('info', message);
  await chrome.storage.local.set({ lastDailySummary: today });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    if (alarm.name === 'cleanOldData') {
      cleanOldData().catch(e => console.error('cleanOldData failed:', e));
    } else if (alarm.name === 'syncBrowsingData') {
      syncLocalDataInBackground('alarm').catch(e => console.error('syncBrowsingData failed:', e));
    } else if (alarm.name === '_focusSessionEnd') {
      // 如果 service worker 重启导致状态丢失，从 storage 恢复
      if (!_focusSession.active) {
        const { _activeFocusSession: s } = await chrome.storage.local.get('_activeFocusSession');
        if (s && s.active) _focusSession = { ...s, domains: new Set(s.domains || []) };
      }
      endFocusSession(true).catch(e => console.error('endFocusSession failed:', e));
      showNotification('info', '专注会话完成！你做到了。').catch(e => console.error('showNotification failed:', e));
    } else if (alarm.name === 'dailySummary') {
      checkDailySummary().catch(e => console.error('dailySummary failed:', e));
    } else if (alarm.name === 'autoBackup') {
      ensureDataIntegrity('alarm').catch(e => console.error('integrity check failed:', e));
      createBackup('alarm').catch(e => console.error('autoBackup failed:', e));
    } else if (alarm.name === 'clearBadge') {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch (e) {
    console.error('alarm handler error:', e);
  }
});

// 检查当前是否在安静时段（支持跨午夜时间范围，如 23:00-07:00）
function isInQuietHours(preferences) {
  const start = preferences.quietHoursStart;
  const end = preferences.quietHoursEnd;
  if (!start || !end || !start.includes(':') || !end.includes(':')) return false;
  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const [startH, startM] = start.split(':').map(Number);
  const [endH, endM] = end.split(':').map(Number);
  if (isNaN(startH) || isNaN(startM) || isNaN(endH) || isNaN(endM)) return false;
  const startMinutes = startH * 60 + startM;
  const endMinutes = endH * 60 + endM;
  if (startMinutes <= endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  }
  // 跨午夜（如 23:00 - 7:00）
  return currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

async function showNotification(type, message) {
  try {
    const preferences = await getPreferences();
    // 安静时段跳过所有通知
    if (isInQuietHours(preferences)) return;
    // 通知系统开关是全局的，干预通知也受此控制
    if (!preferences.notificationsEnabled) {
      console.warn('showNotification: 通知已禁用, 跳过', type, message);
      // 即使通知被禁用，干预类提醒仍设置角标
      if (type === 'warning' || type === 'intervention') {
        chrome.action.setBadgeText({ text: '!' });
        chrome.action.setBadgeBackgroundColor({ color: '#f87171' });
        chrome.alarms.create('clearBadge', { delayInMinutes: 5 / 60 });
      }
      return;
    }

    const title =
      type === 'achieved' ? '目标达成' :
      type === 'info' ? 'BrowseMind' :
      type === 'intervention' || type === 'warning' ? '浏览提醒' :
      '时间提醒';

    const priority = preferences.notificationSound === false ? 1 : 2;
    const notificationId = await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: title,
      message: message,
      priority
    });
    log('通知已发送:', notificationId, type, message);

    // 写入通知历史（最多 50 条）
    try {
      const { notificationHistory = '' } = await chrome.storage.local.get('notificationHistory');
      const lines = notificationHistory ? notificationHistory.split('\n') : [];
      lines.push(`${Date.now()}|${type}|${message}`);
      if (lines.length > 50) lines.splice(0, lines.length - 50);
      await chrome.storage.local.set({ notificationHistory: lines.join('\n') });
    } catch (e) {
      console.warn('写入通知历史失败:', e);
    }
  } catch (error) {
    console.error('通知发送失败:', error);
    // API 失败时也尝试设置角标作为降级方案
    try {
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#f87171' });
      chrome.alarms.create('clearBadge', { delayInMinutes: 5 / 60 });
    } catch {}
  }
}

async function getDataSync() {
  const preferences = await getPreferences();
  return new DataSync(preferences.apiBaseUrl, true);
}

async function scheduleAutoSync() {
  const preferences = await getPreferences();
  if (!preferences.autoSyncEnabled) return;

  if (_autoSyncTimer) {
    clearTimeout(_autoSyncTimer);
  }

  _autoSyncTimer = setTimeout(() => {
    _autoSyncTimer = null;
    syncLocalDataInBackground('storage-change');
  }, preferences.autoSyncDebounceMs);
}

// 后台同步 — 防并发 + 最小间隔保护（source 标识调用来源，用于日志）
async function syncLocalDataInBackground(source) {
  if (_isAutoSyncing) return;

  // 退避守卫：后端连续失败时拉长重试间隔（60s 起指数、30min 封顶），
  // 避免对着不可达的服务器反复探测消耗电量。手动触发（manual）不受限。
  if (source !== 'manual' && !(await shouldAutoSyncNow())) {
    return;
  }

  _isAutoSyncing = true;

  try {
    const preferences = await getPreferences();
    if (!preferences.autoSyncEnabled) return;

    const { browsingData = [], lastSyncTime } = await chrome.storage.local.get(['browsingData', 'lastSyncTime']);
    if (!browsingData.length) return;

    if (lastSyncTime && Date.now() - lastSyncTime < preferences.autoSyncMinIntervalMs) {
      return;
    }

    const dataSync = await getDataSync();
    const isConnected = await dataSync.checkConnection();
    if (!isConnected) {
      // 连不上也算一次失败，进入退避
      await recordAutoSyncFailure();
      return;
    }

    const result = await dataSync.syncLocalData();
    await clearAutoSyncFailure();
    log('后台自动同步完成:', source, result.message || '成功');
  } catch (error) {
    await recordAutoSyncFailure();
    console.error('后台自动同步失败:', source, error);
  } finally {
    _isAutoSyncing = false;
  }
}

// ==================== 规则引擎 ====================

function parseListString(str) {
  return (str || '').split(/[,，\n\r]+/).map(s => s.trim().toLowerCase().replace(/^\*\./, '')).filter(Boolean);
}

// 从 storage 读取规则数组
async function _loadRules() {
  const { rules: rulesJson = '[]' } = await chrome.storage.local.get('rules');
  try { return JSON.parse(rulesJson); } catch { return []; }
}

// 保存规则数组到 storage
async function _saveRules(rules) {
  await chrome.storage.local.set({ rules: JSON.stringify(rules) });
}

// 规则引擎：评估当前域名/分类是否触发规则
async function evaluateRules(domain, category) {
  const preferences = await getCachedPreferences();
  if (!preferences.interventionsEnabled) return;

  // 专注会话打断（独立于规则引擎）
  if (_focusSession.active && (category === 'entertainment' || category === 'social')) {
    recordFocusInterruption(domain);
    await showNotification('warning', `专注会话中！你正在访问${WebsiteClassifier.CATEGORY_NAMES[category]}类站点，已记录打断。`);
  }

  // 全局 allowlist 跳过
  const normalizedDomain = (domain || '').toLowerCase();
  const allowlist = parseListString(preferences.domainAllowlist);
  if (allowlist.some(d => normalizedDomain === d || normalizedDomain.endsWith('.' + d))) return;

  const rules = await _loadRules();
  if (!rules.length) return;

  const { browsingData = [] } = await chrome.storage.local.get('browsingData');
  const today = _todayString();
  const now = Date.now();

  // 预聚合：一次性构建今日各分类累计时长 Map（O(n) 替代每条规则 O(n) 过滤）
  const dailyCategoryDuration = new Map();
  for (const r of browsingData) {
    if (r.date === today && r.category) {
      dailyCategoryDuration.set(r.category, (dailyCategoryDuration.get(r.category) || 0) + (r.duration || 0));
    }
  }

  // 按 priority 降序排列
  const sorted = rules.filter(r => r.enabled).sort((a, b) => (b.priority || 0) - (a.priority || 0));

  for (const rule of sorted) {
    const cond = rule.condition;
    if (!cond) continue;

    let triggered = false;
    let currentDuration = 0;

    if (cond.type === 'domain_visit' && rule.type === 'domain_block') {
      // 域名匹配
      const ruleDomain = (cond.domain || '').toLowerCase();
      if (normalizedDomain === ruleDomain || normalizedDomain.endsWith('.' + ruleDomain)) {
        triggered = true;
      }
    } else if (cond.type === 'category_duration') {
      // 分类累计时长（使用预聚合 Map，O(1) 查找）
      if (cond.category !== category) continue;
      currentDuration = dailyCategoryDuration.get(cond.category) || 0;
      if (cond.operator === 'gte' && currentDuration >= cond.value) triggered = true;
      if (cond.operator === 'lte' && currentDuration < cond.value) triggered = true;
    } else if (cond.type === 'continuous_duration') {
      // 连续浏览时长
      if (cond.category && cond.category !== category) continue;
      const cutoff = now - cond.value * 1000;
      let totalDur = 0;
      for (const r of browsingData) {
        if (r.visitTime > cutoff) totalDur += r.duration || 0;
      }
      if (totalDur >= cond.value) triggered = true;
      currentDuration = totalDur;
    }

    if (!triggered) continue;

    // 冷却检查：仅用于「提醒」类规则（limit/goal），防止短时间内重复通知。
    // 阻断类规则（domain_block）不设冷却 —— 阻断必须持续生效，否则冷却期内等于放行。
    const isBlockRule = rule.type === 'domain_block' || rule.action?.type === 'block';
    if (!isBlockRule) {
      const cooldownMs = (rule.action?.cooldownMinutes || 30) * 60 * 1000;
      if (rule.lastTriggered && now - rule.lastTriggered < cooldownMs) continue;
    }

    // 更新 lastTriggered
    rule.lastTriggered = now;

    // 执行动作
    const actionType = rule.action?.type || 'notify';
    const catName = WebsiteClassifier.CATEGORY_NAMES[category] || category;
    const durationMin = Math.round(currentDuration / 60);
    const targetMin = cond.value ? Math.round(cond.value / 60) : 0;

    if (rule.type === 'goal') {
      // 目标类型：正向提醒
      if (cond.operator === 'gte') {
        await showNotification('success', `目标"${rule.name}"达成！今日${catName}已 ${durationMin} 分钟，目标 ${targetMin} 分钟。`);
      } else if (cond.operator === 'lte') {
        await showNotification('info', `目标"${rule.name}"进度：今日${catName}已 ${durationMin} 分钟，目标 ${targetMin} 分钟。`);
      }
    } else if (rule.type === 'limit') {
      // 限制类型
      await showNotification('warning', `限制"${rule.name}"：${catName}今日已 ${durationMin} 分钟，超过 ${targetMin} 分钟限制。`);
    } else if (rule.type === 'domain_block') {
      await showNotification('warning', `规则"${rule.name}"：你正在访问 ${domain}。`);
    }

    // 记录干预响应日志（供自适应阈值使用）
    const { interventionResponseLog = [] } = await chrome.storage.local.get('interventionResponseLog');
    interventionResponseLog.push({ ruleId: rule.id, domain, category, time: now, responded: false });
    // 只保留最近 100 条
    if (interventionResponseLog.length > 100) interventionResponseLog.splice(0, interventionResponseLog.length - 100);
    await chrome.storage.local.set({ interventionResponseLog });

    // 阻断或冷却动作
    if (actionType === 'block' || actionType === 'cooldown') {
      try {
        const ruleId = rule.id;
        // 用 lastFocusedWindow 而非 currentWindow：service worker 中 currentWindow
        // 语义不可靠（可能指向扩展自身窗口），拿不到用户真实浏览的标签页
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (tab && tab.url && isTrackableTabUrl(tab.url)) {
          const blockedUrl = chrome.runtime.getURL(`blocked.html?ruleId=${ruleId}&domain=${encodeURIComponent(domain)}`);
          await chrome.tabs.update(tab.id, { url: blockedUrl });
        }
      } catch (e) {
        console.warn('阻断页面跳转失败:', e);
      }
    }
  }

  // 更新 goal/limit 类型的 dailyProgress（复用预聚合 Map，无需再次读取 storage）
  for (const rule of rules) {
    if (!rule.condition || rule.condition.type !== 'category_duration') continue;
    const progress = dailyCategoryDuration.get(rule.condition.category) || 0;
    if (rule.dailyProgress !== progress) rule.dailyProgress = progress;
  }

  // 保存完整规则列表（包括未启用的规则）
  await _saveRules(rules);
}

// 更新规则进度（goal/limit 类型的 dailyProgress）
async function updateRuleProgress() {
  const rules = await _loadRules();
  if (!rules.length) return;

  const { browsingData = [] } = await chrome.storage.local.get('browsingData');
  const today = _todayString();

  // 预聚合今日各分类时长
  const dailyCategoryDuration = new Map();
  for (const r of browsingData) {
    if (r.date === today && r.category) {
      dailyCategoryDuration.set(r.category, (dailyCategoryDuration.get(r.category) || 0) + (r.duration || 0));
    }
  }

  let changed = false;
  for (const rule of rules) {
    if (!rule.condition || rule.condition.type !== 'category_duration') continue;
    const progress = dailyCategoryDuration.get(rule.condition.category) || 0;
    if (rule.dailyProgress !== progress) {
      rule.dailyProgress = progress;
      changed = true;
    }
  }

  if (changed) await _saveRules(rules);
}

// 将 block/cooldown 类型的域名规则同步到 declarativeNetRequest
// 注意：临时放行（allowlist）中的域名不生成 DNR 规则，否则用户点击「继续访问」
// 后会立刻被 DNR 再次重定向回 blocked.html，形成死循环。
async function syncDynamicRules() {
  try {
    if (!chrome.declarativeNetRequest) return;
    const rules = await _loadRules();
    const { _blockAllowlist = {} } = await chrome.storage.local.get('_blockAllowlist');
    const now = Date.now();

    // 过滤掉已放行（且未过期）的域名
    const domainRules = rules.filter(r => {
      if (!r.enabled || r.type !== 'domain_block' || !r.condition?.domain) return false;
      const until = _blockAllowlist[r.condition.domain];
      if (until && until > now) return false; // 放行期内不阻断
      return true;
    });
    const blockedUrl = chrome.runtime.getURL('blocked.html');

    // 构建 dynamic rules
    const addRules = domainRules.map((rule, i) => ({
      id: i + 1,
      priority: 1,
      action: { type: 'redirect', redirect: { url: `${blockedUrl}?ruleId=${encodeURIComponent(rule.id)}&domain=${encodeURIComponent(rule.condition.domain)}` } },
      condition: { urlFilter: `||${rule.condition.domain}`, resourceTypes: ['main_frame'] }
    }));

    // 获取现有规则并删除
    const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
    const removeRuleIds = existingRules.map(r => r.id);

    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  } catch (e) {
    console.warn('同步动态阻断规则失败:', e);
  }
}

// 临时放行某个域名（cooldown 倒计时结束后用户选择继续访问时调用）
// minutes 后自动恢复阻断；返回实际放行截止时间戳
async function allowDomainTemporarily(domain, minutes = 30) {
  if (!domain) return 0;
  const { _blockAllowlist = {} } = await chrome.storage.local.get('_blockAllowlist');
  const now = Date.now();
  // 清理过期条目，避免存储无限增长
  for (const [d, until] of Object.entries(_blockAllowlist)) {
    if (!until || until <= now) delete _blockAllowlist[d];
  }
  const until = now + minutes * 60 * 1000;
  _blockAllowlist[domain] = until;
  await chrome.storage.local.set({ _blockAllowlist });
  await syncDynamicRules();
  return until;
}

// 监听浏览记录变化，实时更新规则进度与自动同步
let _rulesDebounceTimer = null;
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'local' && Object.keys(changes).some(key => Object.hasOwn(DEFAULT_PREFERENCES, key))) {
    _prefsCache = null;
  }
  if (namespace === 'local' && changes.browsingData) {
    clearTimeout(_rulesDebounceTimer);
    _rulesDebounceTimer = setTimeout(() => {
      updateRuleProgress().catch(e => console.error('updateRuleProgress failed:', e));
    }, 3000);

    scheduleAutoSync();
  }
  // 规则变更时同步阻断规则
  if (namespace === 'local' && changes.rules) {
    syncDynamicRules().catch(e => console.warn('syncDynamicRules failed:', e));
  }
});

// 监听 popup/dashboard 发来的消息
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'showNotification') {
    showNotification(msg.type, msg.message)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg.action === 'startFocus') {
    startFocusSession(msg.durationMinutes).then(() => {
      sendResponse({ ok: true, status: getFocusStatus() });
    }).catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg.action === 'stopFocus') {
    endFocusSession(false).then(() => {
      sendResponse({ ok: true, status: getFocusStatus() });
    }).catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg.action === 'focusStatus') {
    sendResponse({ ok: true, status: getFocusStatus() });
  } else if (msg.action === 'closeTab') {
    chrome.tabs.remove(msg.tabId).catch(() => {});
    sendResponse({ ok: true });
  } else if (msg.action === 'allowDomain') {
    // blocked.html 的「继续访问」：临时放行该域名，避免 DNR 立刻再次拦截形成死循环
    allowDomainTemporarily(msg.domain, msg.minutes || 30)
      .then(until => sendResponse({ ok: true, until }))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg.action === 'getDataHealth') {
    // 数据健康状态（记录数 / 占用 / 丢失 / 备份）
    getDataHealth()
      .then(health => sendResponse(health))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg.action === 'createBackup') {
    createBackup('manual', { force: true })
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  } else if (msg.action === 'restoreBackup') {
    restoreFromBackup({ index: Number.isInteger(msg.index) ? msg.index : -1, reason: 'manual' })
      .then(result => sendResponse(result))
      .catch(e => sendResponse({ ok: false, error: e.message }));
    return true;
  } else {
    sendResponse({ ok: false, error: 'Unknown action: ' + msg.action });
  }
});

// 点击扩展图标 → 打开 popup 窗口（无 Chrome 内置弹出动画）
let _popupWindowId = null;
chrome.action.onClicked.addListener(async () => {
  // 记录打开 popup 之前用户正在浏览的标签页，供 popup 的「当前站点」栏使用
  // （popup 是独立窗口，currentWindow 指向 popup 自身，拿不到真实浏览页面）
  try {
    const [srcTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (srcTab && isTrackableTabUrl(srcTab.url)) {
      await chrome.storage.local.set({ _popupSourceTabId: srcTab.id, _popupSourceWindowId: srcTab.windowId });
    } else {
      await chrome.storage.local.remove(['_popupSourceTabId', '_popupSourceWindowId']);
    }
  } catch (e) {
    console.warn('记录来源标签页失败:', e);
  }
  // 如果已有 popup 窗口，聚焦它
  if (_popupWindowId !== null) {
    try {
      const win = await chrome.windows.get(_popupWindowId);
      if (win) { await chrome.windows.update(_popupWindowId, { focused: true }); return; }
    } catch { _popupWindowId = null; }
  }
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL('popup.html'),
    type: 'popup',
    width: 430,
    height: 650,
    focused: true
  });
  _popupWindowId = win.id;
  chrome.windows.onRemoved.addListener(function onRemoved(windowId) {
    if (windowId === _popupWindowId) {
      _popupWindowId = null;
      chrome.windows.onRemoved.removeListener(onRemoved);
    }
  });
});
