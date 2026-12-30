// BrowseMind Popup 脚本 - 展示浏览数据统计（图表增强版）
/* global Chart */

import { analysisWindow, WebsiteClassifier, StatisticsAnalyzer, LocalAdvancedAnalyzer, HabitScorer, isTrackableTabUrl, withBrowsingDataLock } from './dataProcessor.js';
import { DataSync, normalizeAdvancedAnalysis, goalStatus, getPreferences, escapeHtml, validateBrowsingData, formatDuration, authFetch, formatDiagnosisText, renderDiagnosisHtml, describeSyncFailure } from './dataSync.js';
import { chartAnimation, todayString, toLocalDate, extractDomain, calculateDailyTrend, getChartPalette, invalidateChartPalette, getChartPaletteWithAlpha, applyAccentColor, getCategoryColors, CATEGORY_MAP, GOAL_TYPE_NAMES, renderBlackholesToContainer, showConfirm, setupModalFocusTrap, teardownModalFocusTrap, renderAIReport, destroyAIReportChart, setClassifier } from './shared.js';

setClassifier(WebsiteClassifier);

let currentChart = null;
let chartData = null;
let attentionChart = null;
let dataSync = null;
// prefersReducedMotion, chartAnimation, todayString, getChartPalette, invalidateChartPalette, CATEGORY_MAP, GOAL_TYPE_NAMES are defined in shared.js
// getPreferences(), DEFAULT_PREFERENCES, escapeHtml are defined in dataSync.js

async function initDataSync(preferences) {
  const prefs = preferences || await getPreferences();
  dataSync = new DataSync(prefs.apiBaseUrl);
  return dataSync;
}

// popup 内轻量 toast 通知（替代 alert）
function notifyPopup(type, message, duration = 3000) {
  let toast = document.getElementById('popupToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'popupToast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    toast.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:9999;padding:8px 16px;border-radius:8px;font-size:12px;font-weight:500;opacity:0;transition:opacity 0.2s;pointer-events:none;max-width:90%;text-align:center;';
    document.body.appendChild(toast);
  }
  const colors = { info: 'var(--accent)', warning: 'var(--red)', success: 'var(--green)' };
  toast.style.background = colors[type] || colors.info;
  toast.style.color = '#fff';
  toast.textContent = message;
  toast.style.opacity = '1';
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toast.style.opacity = '0'; }, duration);
}

document.addEventListener('DOMContentLoaded', loadData);
document.addEventListener('DOMContentLoaded', () => { setTimeout(renderDataHealthBanner, 600); });

// 数据健康横幅：仅在出现丢失 / 配额告警 / 待恢复时显示，不改动既有 UI
async function renderDataHealthBanner() {
  let health = null;
  try {
    health = await new Promise(resolve => {
      chrome.runtime.sendMessage({ action: 'getDataHealth' }, res => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(res || null);
      });
    });
  } catch { return; }
  if (!health || !health.ok || !health.hasIssue) return;
  if (document.getElementById('dataHealthBanner')) return;

  const parts = [];
  if (health.lostRecords) parts.push(`有 ${health.lostRecords} 条浏览记录未能保存`);
  if (health.level === 'critical') parts.push('本地存储接近 10MB 上限');
  else if (health.level === 'warning') parts.push('本地存储已超过 75%');
  if (health.restoreAvailable) parts.push('主数据为空但存在备份，可在仪表盘恢复');
  if (health.invalidBackups) parts.push(`${health.invalidBackups} 份备份校验失败`);
  if (!parts.length) return;

  const banner = document.createElement('div');
  banner.id = 'dataHealthBanner';
  banner.setAttribute('role', 'status');
  banner.style.cssText = 'margin:8px;padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.5;background:var(--red);color:#fff;cursor:pointer;';
  banner.textContent = `⚠ ${parts.join('；')}。点击打开仪表盘查看「数据健康与备份」。`;
  banner.addEventListener('click', () => { openDashboard(); });
  document.body.prepend(banner);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (_popupFocusTimer) { clearTimeout(_popupFocusTimer); _popupFocusTimer = null; }
    if (_siteTrackerTimer) { clearInterval(_siteTrackerTimer); _siteTrackerTimer = null; }
  } else {
    loadFocusStatus();
    updateCurrentSite();
    _siteTrackerTimer = setInterval(updateCurrentSite, 5000);
  }
});
document.getElementById('refreshBtn').addEventListener('click', loadData);
document.getElementById('syncBtn').addEventListener('click', syncToCloud);
document.getElementById('aiAnalysisBtn').addEventListener('click', showAIAnalysis);
document.getElementById('dashboardBtn').addEventListener('click', openDashboard);
document.getElementById('cleanOldBtn').addEventListener('click', cleanOldData);
document.getElementById('closeModal').addEventListener('click', closeModal);
document.getElementById('addGoalBtn').addEventListener('click', openGoalModal);
document.getElementById('closeGoalModal').addEventListener('click', closeGoalModal);
document.getElementById('saveGoalBtn').addEventListener('click', createGoal);
document.querySelectorAll('.chart-tab').forEach(btn => {
  btn.addEventListener('click', () => switchChart(btn.dataset.chart, btn));
});

// 专注会话
document.getElementById('focusBtn').addEventListener('click', showFocusPicker);
document.getElementById('closeFocusModal').addEventListener('click', closeFocusModal);
document.getElementById('focusDurationModal').addEventListener('click', function(e) { if (e.target === this) closeFocusModal(); });
document.getElementById('focusCustomBtn').addEventListener('click', () => {
  const input = document.getElementById('focusCustomInput');
  const m = parseInt(input.value, 10);
  if (!m || m <= 0 || m > 240) return;
  closeFocusModal();
  startFocusFromPopup(m);
});

// 记录搜索
let _recordSearchTimer = null;
document.getElementById('recordSearchInput')?.addEventListener('input', () => {
  clearTimeout(_recordSearchTimer);
  _recordSearchTimer = setTimeout(() => {
    const search = (document.getElementById('recordSearchInput').value || '').toLowerCase().trim();
    const filtered = search
      ? _popupAllRecords.filter(r => (r.domain || '').toLowerCase().includes(search) || (r.title || '').toLowerCase().includes(search))
      : _popupAllRecords;
    renderPopupRecords(filtered.slice(0, search ? 50 : 10));
  }, 200);
});

// 快捷键
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  if (e.key === 'r' || e.key === 'R') { e.preventDefault(); loadData(); }
  else if (e.key === 's' || e.key === 'S') { e.preventDefault(); syncToCloud(); }
  else if (e.key === 'd' || e.key === 'D') { e.preventDefault(); openDashboard(); }
  else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); showFocusPicker(); }
  else if (e.key === 'a' || e.key === 'A') { e.preventDefault(); showAIAnalysis(); }
  else if (e.key === 'Escape') {
    hideContextMenu();
  }
});

let _popupFocusTimer = null;
let _popupAllRecords = [];

async function showFocusPicker() {
  const preferences = await getPreferences();
  const durations = (preferences.focusDurations || '25,45,60').split(/[,，]/).map(s => parseInt(s.trim())).filter(n => n > 0 && n <= 240);
  const btnContainer = document.getElementById('focusDurationButtons');
  btnContainer.innerHTML = durations.map(m => `<button class="action-btn focus-pick-btn" data-minutes="${m}" style="flex:1;min-width:60px;">${m} 分</button>`).join('');
  btnContainer.querySelectorAll('.focus-pick-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      closeFocusModal();
      startFocusFromPopup(parseInt(btn.dataset.minutes));
    });
  });
  document.getElementById('focusCustomInput').value = '';
  document.getElementById('focusDurationModal').style.display = 'flex';
  setupModalFocusTrap('focusDurationModal', closeFocusModal);
}

function closeFocusModal() {
  const modal = document.getElementById('focusDurationModal');
  modal.style.display = 'none';
  teardownModalFocusTrap(modal);
  document.getElementById('focusBtn').dataset.picking = '';
  document.getElementById('focusBtn').textContent = '专注';
}

async function startFocusFromPopup(minutes) {
  const res = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 5000);
    chrome.runtime.sendMessage({ action: 'startFocus', durationMinutes: minutes }, res => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) { console.warn('sendMessage:', chrome.runtime.lastError.message); resolve(null); return; }
      resolve(res);
    });
  });
  if (!res) { notifyPopup('warning', '无法启动专注会话，后台服务可能未响应'); return; }
  loadFocusStatus();
}

async function loadFocusStatus() {
  let status = { active: false };
  try {
    status = await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ active: false }), 2000);
      chrome.runtime.sendMessage({ action: 'focusStatus' }, res => {
        clearTimeout(timer);
        if (chrome.runtime.lastError) { resolve({ active: false }); return; }
        resolve(res?.status || { active: false });
      });
    });
  } catch {}
  const bar = document.getElementById('focusStatusBar');
  const text = document.getElementById('focusStatusText');
  const focusBtn = document.getElementById('focusBtn');

  if (status.active) {
    bar.style.display = 'flex';
    const remaining = status.remainingSeconds ?? 0;
    const min = Math.floor(remaining / 60);
    const sec = remaining % 60;
    const remainingText = `${min}:${String(sec).padStart(2, '0')}`;
    text.textContent = '';
    const link = document.createElement('a');
    link.href = '#';
    link.id = 'focusViewLink';
    link.style.cssText = 'color:var(--accent);text-decoration:underline;cursor:pointer;';
    link.textContent = `专注中 ${remainingText} · 打断 ${status.interruptions || 0} 次 · 查看倒计时`;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      if (status.focusTabId) {
        chrome.tabs.update(status.focusTabId, { active: true }, () => {
          if (chrome.runtime.lastError) notifyPopup('warning', '专注标签页可能已关闭');
        });
      }
    });
    focusBtn.disabled = true;
    clearTimeout(_popupFocusTimer);
    _popupFocusTimer = setTimeout(loadFocusStatus, 1000);
  } else {
    bar.style.display = 'none';
    focusBtn.disabled = false;
    clearTimeout(_popupFocusTimer);
    _popupFocusTimer = null;
  }
}

// 当前站点追踪
let _siteTrackerTimer = null;

/**
 * 解析用户当前正在浏览的标签页。
 * popup 运行在独立窗口中，chrome.tabs.query({ currentWindow: true }) 拿到的是
 * popup 窗口自身（chrome-extension://...），因此必须：
 *   1) 优先使用 background 在打开 popup 前记录的来源标签页；
 *   2) 回退到扫描所有窗口的active 标签页，并过滤掉扩展自身/浏览器内部页面。
 * @returns {Promise<object|null>}
 */
async function resolveCurrentBrowsingTab() {
  try {
    const { _popupSourceTabId } = await chrome.storage.local.get('_popupSourceTabId');
    if (_popupSourceTabId) {
      try {
        const tab = await chrome.tabs.get(_popupSourceTabId);
        if (tab && isTrackableTabUrl(tab.url)) return tab;
      } catch { /* 标签页已关闭，继续回退 */ }
    }
    const tabs = await chrome.tabs.query({ active: true });
    const candidate = (tabs || []).find(t => isTrackableTabUrl(t.url));
    return candidate || null;
  } catch (e) {
    console.warn('解析当前浏览标签页失败:', e);
    return null;
  }
}

async function updateCurrentSite() {
  const bar = document.getElementById('currentSiteBar');
  const nameEl = document.getElementById('currentSiteName');
  if (!bar || !nameEl) return;
  const tab = await resolveCurrentBrowsingTab();
  if (!tab || !tab.url) {
    bar.style.display = 'none';
    return;
  }
  try {
    const url = new URL(tab.url);
    const domain = url.hostname.replace(/^www\./, '');
    nameEl.textContent = domain;
    nameEl.title = domain;
    bar.style.display = 'flex';
  } catch {
    bar.style.display = 'none';
  }
}

// 连接诊断面板：点击「云端」状态点时展示具体原因与修复建议
let _connDiagPanel = null;
let _connDiagBound = false;

function showConnectionDiagnosis(diag) {
  if (!diag) return;
  let panel = _connDiagPanel;
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'connDiagPanel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '连接诊断');
    panel.style.cssText = 'position:fixed;left:8px;right:8px;top:40px;z-index:10000;padding:12px 14px;border-radius:10px;background:var(--surface,#fff);color:var(--text,#222);box-shadow:0 8px 24px rgba(0,0,0,.18);font-size:12px;line-height:1.6;display:none;max-height:70%;overflow:auto;';
    document.body.appendChild(panel);
    _connDiagPanel = panel;
  }
  panel.innerHTML = renderDiagnosisHtml(diag) +
    '<div style="margin-top:10px;text-align:right;"><button type="button" data-conn-diag-close class="action-btn secondary">知道了</button></div>';
  panel.style.display = 'block';
  const closeBtn = panel.querySelector('[data-conn-diag-close]');
  if (closeBtn) closeBtn.addEventListener('click', () => { panel.style.display = 'none'; });
}

function bindConnectionDiagnosisTrigger() {
  if (_connDiagBound) return;
  const dot = document.getElementById('connStatus');
  const pill = dot && dot.parentElement;
  if (!pill) return;
  _connDiagBound = true;
  pill.style.cursor = 'pointer';
  pill.addEventListener('click', () => {
    const diag = dataSync && dataSync.lastDiagnosis;
    if (diag) showConnectionDiagnosis(diag);
  });
}

// 连接状态指示器
async function updateConnectionStatus() {
  const dot = document.getElementById('connStatus');
  const aiBtn = document.getElementById('aiAnalysisBtn');
  if (!dot || !dataSync) return;
  bindConnectionDiagnosisTrigger();
  try {
    const diag = await dataSync.diagnose();
    applyConnectionDiagnosis(dot, aiBtn, diag);
  } catch {
    dot.style.background = 'var(--red)';
    dot.title = '后端未连接';
    dot.setAttribute('aria-label', '连接状态：未连接');
    if (aiBtn) { aiBtn.disabled = true; aiBtn.title = '后端未连接，无法使用 AI 分析'; }
  }
}

// 把诊断结果落到连接指示器上（保留原有元素与行为，只增加信息量）
function applyConnectionDiagnosis(dot, aiBtn, diag) {
  const connected = !!(diag && diag.ok);
  const tip = connected ? '已连接后端' : formatDiagnosisText(diag);
  dot.style.background = connected ? 'var(--green)' : diag?.code === 'LOCAL_ONLY' ? 'var(--muted)' : 'var(--red)';
  dot.title = tip;
  const pill = dot.parentElement;
  if (pill) pill.title = tip;
  const reason = (diag && diag.title) || '原因未知';
  dot.setAttribute('aria-label', connected ? '连接状态：已连接' : `连接状态：未连接（${reason}）`);
  if (aiBtn) {
    aiBtn.disabled = !connected;
    aiBtn.title = connected ? '' : `${reason}，无法使用 AI 分析`;
  }
}

const loadingMessages = ['正在唤醒分析引擎...', '整理你的浏览足迹...', '数据马上就绪...'];
let _loadingMsgTimer = null;
function startLoadingRotation() {
  const el = document.getElementById('loadingMsg');
  if (!el) return;
  let i = 0;
  _loadingMsgTimer = setInterval(() => { i = (i + 1) % loadingMessages.length; el.textContent = loadingMessages[i]; }, 1800);
}
function stopLoadingRotation() { clearInterval(_loadingMsgTimer); _loadingMsgTimer = null; }

// 弹窗数据加载管线：读取 storage → 分类处理 → 渲染统计/图表/排行 → 加载目标和习惯评分
let _loadDataRunning = false;
async function loadData() {
  if (_loadDataRunning) return;
  _loadDataRunning = true;
  const loading = document.getElementById('loading');
  const content = document.getElementById('content');
  const emptyState = document.getElementById('emptyState');

  loading.style.display = 'block';
  content.style.display = 'none';
  emptyState.style.display = 'none';
  startLoadingRotation();

  try {
    const storage = await chrome.storage.local.get(['browsingData', 'classificationOverrides', 'classificationFeedback', 'themeMode', 'accentColor', 'fontSize', 'chartScheme']);
    const preferences = await getPreferences();
    await initDataSync(preferences);
    // 应用主题设置
    const { themeMode = 'light', accentColor = '', fontSize = 'medium', chartScheme = 'default' } = storage;
    const html = document.documentElement;
    if (themeMode === 'dark' || (themeMode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)) html.setAttribute('data-theme', 'dark');
    else html.removeAttribute('data-theme');
    if (accentColor) applyAccentColor(accentColor);
    if (fontSize !== 'medium') html.setAttribute('data-font-size', fontSize); else html.removeAttribute('data-font-size');
    if (chartScheme !== 'default') html.setAttribute('data-chart-scheme', chartScheme); else html.removeAttribute('data-chart-scheme');
    invalidateChartPalette();
    updateCurrentSite();
    clearInterval(_siteTrackerTimer);
    _siteTrackerTimer = setInterval(updateCurrentSite, 5000);
    const browsingData = validateBrowsingData(storage.browsingData);

    if (browsingData.length === 0) {
      stopLoadingRotation(); loading.style.display = 'none';
      emptyState.style.display = 'block';
      return;
    }

    // 数据处理和分类

    const classificationOverrides = storage.classificationOverrides || {};
    const classificationFeedback = storage.classificationFeedback || {};
    const classifier = new WebsiteClassifier(classificationOverrides, classificationFeedback);
    const allVisits = classifier.classifyVisits(browsingData);
    const classifiedData = analysisWindow(allVisits, preferences.analysisDays);

    // 统计分析
    const analyzer = new StatisticsAnalyzer(classifiedData);
    const categoryStats = analyzer.analyzeByCategory();
    const todayStats = analyzer.getTodayStats();
    const hourlyDist = analyzer.getHourlyDistribution();
    const dailyTrend = calculateDailyTrend(classifiedData, preferences.analysisDays);
    // Update analysis window labels
    document.getElementById('categoryStatsLabel').textContent = `${preferences.analysisDays} 天`;
    document.getElementById('weeklyStatsLabel').textContent = `${preferences.analysisDays} 天`;

    // 保存数据供图表使用
    chartData = {
      categoryStats,
      todayStats,
      hourlyDist,
      dailyTrend,
      classifier
    };

    // 计算基础统计（使用已清洗和分类的数据，避免重复计算）
    const stats = calculateStats(classifiedData);

    // 摘要卡片（今日 vs 昨日）
    renderSummaryCard(allVisits);

    // 更新UI
    updateUI(stats, classifiedData, categoryStats, todayStats, classifier);

    // 绘制默认图表（饼图）
    drawPieChart();

    // 加载目标、高级分析和专注状态
    updateConnectionStatus();
    await loadGoals();
    await loadAdvancedAnalysis(classifiedData);
    await loadFocusStatus();

    // 习惯评分
    try {
      const { focusSessions = [] } = await chrome.storage.local.get('focusSessions');
      const scorer = new HabitScorer(classifiedData, focusSessions);
      const todayScore = scorer.computeDailyScore(todayString());
      const scoreEl = document.getElementById('habitScore');
      if (scoreEl) {
        scoreEl.textContent = todayScore ?? '--';
        if (todayScore !== null) {
          scoreEl.style.color = todayScore >= 70 ? 'var(--green)' : todayScore >= 40 ? 'var(--yellow)' : 'var(--red)';
        }
      }
    } catch (e) { console.warn('习惯评分计算失败:', e); }

    stopLoadingRotation(); loading.style.display = 'none';
    content.style.display = 'block';
  } catch (error) {
    console.error('加载数据失败:', error);
    stopLoadingRotation(); loading.style.display = 'none';
    emptyState.style.display = 'block';
    const p = emptyState.querySelector('p:last-child');
    let hint = error.message || '未知错误';
    if (error.message?.includes('QUOTA_BYTES')) {
      hint = '存储空间已满，请在仪表盘清理旧数据';
    } else if (error.message?.includes('network') || error.message?.includes('fetch')) {
      hint = '网络连接异常，请检查网络后重试';
    } else if (error.message?.includes('timeout')) {
      hint = '请求超时，请稍后重试';
    }
    if (p) p.textContent = `加载出错：${hint}`;
  } finally {
    _loadDataRunning = false;
  }
}

async function cleanOldData() {
  const btn = document.getElementById('cleanOldBtn');
  try {
    btn.disabled = true;
    btn.textContent = '清理中...';
    const preferences = await getPreferences();
    let removed = 0;
    await withBrowsingDataLock(async () => {
      const { browsingData = [] } = await chrome.storage.local.get('browsingData');
      const retentionStart = Date.now() - preferences.dataRetentionDays * 24 * 60 * 60 * 1000;
      const filtered = browsingData.filter(r => r.visitTime > retentionStart);
      removed = browsingData.length - filtered.length;
      if (removed > 0) {
        await chrome.storage.local.set({ browsingData: filtered });
      }
    });
    if (removed === 0) {
      btn.textContent = '无旧数据';
    } else {
      btn.textContent = `已清理 ${removed} 条`;
      await loadData();
    }
  } catch (e) {
    btn.textContent = '清理失败';
    console.error('cleanOldData:', e);
  } finally {
    setTimeout(() => { btn.disabled = false; btn.textContent = '清理'; }, 2000);
  }
}

function openDashboard() {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
}

function calculateStats(data) {
  const today = todayString();

  // 今日数据
  const todayData = data.filter(r => r.date === today);
  const todayVisits = todayData.length;
  const todayDuration = todayData.reduce((sum, r) => sum + (r.duration || 0), 0);

  // 当前窗口数据
  const totalVisits = data.length;
  const uniqueSites = new Set(data.map(r => r.domain).filter(Boolean)).size;

  return {
    todayVisits,
    todayDuration,
    totalVisits,
    uniqueSites
  };
}

// 计算每日趋势
// calculateDailyTrend 已移至 shared.js

function updateUI(stats, data, categoryStats, todayStats, classifier) {
  // 更新统计数字
  document.getElementById('todayVisits').textContent = stats.todayVisits;
  document.getElementById('todayDuration').textContent = formatDuration(stats.todayDuration);
  document.getElementById('totalVisits').textContent = stats.totalVisits;
  document.getElementById('uniqueSites').textContent = stats.uniqueSites;

  // 更新分类统计
  updateCategoryStats(categoryStats, classifier);

  // 更新今日分类统计
  updateTodayCategoryStats(todayStats, classifier);

  // 生产力指数：(学习 + 编程) / 总时长
  const prodBar = document.getElementById('productivityBar');
  if (prodBar && todayStats && todayStats.length) {
    const totalToday = todayStats.reduce((s, r) => s + (r.totalDuration || 0), 0);
    const productive = todayStats.filter(r => r.category === 'learning' || r.category === 'coding').reduce((s, r) => s + (r.totalDuration || 0), 0);
    const pct = totalToday > 0 ? Math.round(productive / totalToday * 100) : 0;
    const scoreEl = document.getElementById('productivityScore');
    const fillEl = document.getElementById('productivityFill');
    if (scoreEl) scoreEl.textContent = pct + '%';
    if (fillEl) {
      fillEl.style.width = pct + '%';
      if (pct >= 60) fillEl.style.background = 'var(--green)';
      else if (pct >= 30) fillEl.style.background = 'var(--yellow)';
      else fillEl.style.background = 'var(--red)';
    }
    prodBar.style.display = totalToday > 0 ? 'block' : 'none';
  }

  // 显示最近访问记录
  _popupAllRecords = data.slice().sort((a, b) => b.visitTime - a.visitTime);
  const search = (document.getElementById('recordSearchInput')?.value || '').toLowerCase().trim();
  const filtered = search
    ? _popupAllRecords.filter(r => (r.domain || '').toLowerCase().includes(search) || (r.title || '').toLowerCase().includes(search))
    : _popupAllRecords;
  renderPopupRecords(filtered.slice(0, search ? 50 : 10));
}

function renderPopupRecords(records) {
  const recordsContainer = document.getElementById('recentRecords');
  if (!records.length) {
    const searchInput = document.getElementById('recordSearchInput');
    const isSearch = searchInput && searchInput.value.trim();
    recordsContainer.innerHTML = `<div class="empty-state" style="padding:8px;font-size:12px;">${isSearch ? '没有匹配的记录，试试其他关键词' : '暂无浏览记录'}</div>`;
    return;
  }
  recordsContainer.innerHTML = records.map(record => {
    const domain = extractDomain(record.url) || record.url;
    const time = formatTime(record.visitTime);
    const duration = record.duration > 0 ? ` · ${formatDuration(record.duration)}` : '';
    const cat = record.category || 'other';
    return `
      <div class="record-item" data-domain="${escapeHtml(domain)}" data-category="${cat}" tabindex="0" role="button" aria-label="${escapeHtml(domain)} 的操作菜单">
        <div class="record-title" title="${escapeHtml(record.title || domain)}">${escapeHtml(record.title || domain)}</div>
        <div class="record-meta">${domain} · ${time}${duration}</div>
      </div>
    `;
  }).join('');
  recordsContainer.querySelectorAll('.record-item').forEach(item => {
    const showMenu = (e) => { e.preventDefault(); showDomainContextMenu(e, item.dataset.domain, item.dataset.category); };
    item.addEventListener('contextmenu', showMenu);
    item.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); showMenu(e); } });
  });
}

// 摘要卡片：今日 vs 昨日
function renderSummaryCard(classifiedData) {
  const card = document.getElementById('summaryCard');
  if (!card) return;
  const today = todayString();
  const yesterday = new Date(Date.now() - 86400000);
  const yesterdayStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
  const todayData = classifiedData.filter(r => r.date === today);
  const yesterdayData = classifiedData.filter(r => r.date === yesterdayStr);
  const todayDuration = todayData.reduce((s, r) => s + (r.duration || 0), 0);
  const yesterdayDuration = yesterdayData.reduce((s, r) => s + (r.duration || 0), 0);
  const todayFocus = todayData.filter(r => r.category === 'learning' || r.category === 'coding').reduce((s, r) => s + (r.duration || 0), 0);
  const focusPct = todayDuration > 0 ? Math.round(todayFocus / todayDuration * 100) : 0;
  const diff = todayDuration - yesterdayDuration;
  const pct = yesterdayDuration > 0 ? Math.round(Math.abs(diff) / yesterdayDuration * 100) : 0;
  const arrow = diff > 0 ? '↑' : diff < 0 ? '↓' : '→';
  const arrowColor = diff > 0 ? 'var(--yellow)' : diff < 0 ? 'var(--green)' : 'var(--muted)';
  card.style.display = 'flex';
  card.innerHTML = `<span style="color:var(--accent);font-weight:700;">学习 ${focusPct}%</span><span style="color:${arrowColor};">${arrow} ${pct}%</span><span>vs 昨日</span><button id="addNoteBtn" style="margin-left:auto;min-height:28px;padding:4px 10px;font-size:11px;" class="ghost">备注</button>`;
  document.getElementById('addNoteBtn')?.addEventListener('click', showNoteInput);
}

// 域名右键菜单
let _contextMenuEl = null;
function showDomainContextMenu(event, domain, currentCategory) {
  hideContextMenu();
  const categories = WebsiteClassifier.CATEGORIES;
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', `${domain} 操作菜单`);
  menu.style.cssText = `position:fixed;left:${Math.min(event.clientX, window.innerWidth - 180)}px;top:${Math.min(event.clientY, window.innerHeight - 220)}px;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius-sm);box-shadow:0 4px 16px oklch(0% 0 0 / 0.12);z-index:9999;min-width:160px;padding:4px;font-size:12px;`;
  const addItem = (label, onClick, color) => {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.setAttribute('role', 'menuitem');
    btn.style.cssText = `display:block;width:100%;text-align:left;padding:8px 12px;border:0;background:transparent;cursor:pointer;font:inherit;font-size:12px;color:${color || 'var(--text)'};border-radius:4px;min-height:auto;`;
    btn.addEventListener('click', () => { hideContextMenu(); onClick(); });
    btn.addEventListener('mouseenter', () => btn.style.background = 'var(--surface-2)');
    btn.addEventListener('mouseleave', () => btn.style.background = 'transparent');
    menu.appendChild(btn);
  };
  addItem(`修改分类 (${WebsiteClassifier.CATEGORY_NAMES[currentCategory] || currentCategory})`, () => showCategoryPickerPopup(domain, currentCategory));
  const sep = document.createElement('div');
  sep.setAttribute('role', 'separator');
  sep.style.cssText = 'height:1px;background:var(--line);margin:4px 0;';
  menu.appendChild(sep);
  addItem('添加阻断规则', () => addDomainBlockRule(domain), 'var(--red)');
  addItem('加入白名单', () => addToAllowlist(domain), 'var(--green)');
  // 键盘导航：上下箭头移动焦点，Escape 关闭
  menu.addEventListener('keydown', (e) => {
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
    const idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Escape') { hideContextMenu(); }
    else if (e.key === 'Tab') { hideContextMenu(); }
  });
  document.body.appendChild(menu);
  _contextMenuEl = menu;
  const menuItems = menu.querySelectorAll('[role="menuitem"]');
  if (menuItems.length) menuItems[0].focus();
  _contextMenuCloseHandler = (e) => { if (!menu.contains(e.target)) hideContextMenu(); };
  setTimeout(() => document.addEventListener('click', _contextMenuCloseHandler), 0);
}
let _contextMenuCloseHandler = null;
function hideContextMenu() {
  if (_contextMenuEl) { _contextMenuEl.remove(); _contextMenuEl = null; }
  if (_contextMenuCloseHandler) { document.removeEventListener('click', _contextMenuCloseHandler); _contextMenuCloseHandler = null; }
}

function showCategoryPickerPopup(domain, currentCategory) {
  const categories = WebsiteClassifier.CATEGORIES;
  const modal = document.createElement('div');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', `修改 ${domain} 的分类`);
  modal.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:oklch(0% 0 0/0.32);';
  modal.innerHTML = `<div style="background:var(--surface);border-radius:var(--radius-md);padding:20px;max-width:280px;width:100%;"><h3 style="font-size:14px;font-weight:700;margin-bottom:12px;">修改 ${escapeHtml(domain)} 的分类</h3><div role="group" style="display:flex;flex-wrap:wrap;gap:6px;">${categories.map(c => `<button class="ghost${c === currentCategory ? ' primary' : ''}" data-cat="${c}" style="min-height:34px;padding:6px 12px;font-size:12px;">${WebsiteClassifier.CATEGORY_NAMES[c]}</button>`).join('')}</div></div>`;
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.remove();
    const btn = e.target.closest('[data-cat]');
    if (btn) {
      applyCategoryOverride(domain, btn.dataset.cat);
      modal.remove();
    }
  });
  modal.addEventListener('keydown', (e) => { if (e.key === 'Escape') modal.remove(); });
  document.body.appendChild(modal);
  const firstBtn = modal.querySelector('button');
  if (firstBtn) firstBtn.focus();
}

async function applyCategoryOverride(domain, category) {
  const storage = await chrome.storage.local.get(['classificationOverrides']);
  const overrides = storage.classificationOverrides || {};
  overrides[domain] = category;
  await chrome.storage.local.set({ classificationOverrides: overrides });
  notifyPopup('success', `${domain} 已归类为${WebsiteClassifier.CATEGORY_NAMES[category] || category}`);
  loadData();
}

async function addDomainBlockRule(domain) {
  const { rules: rulesJson = '[]' } = await chrome.storage.local.get('rules');
  let rules;
  try { rules = JSON.parse(rulesJson); } catch (e) {
    console.error('规则数据损坏，无法解析:', e);
    notifyPopup('warning', '规则数据损坏，请在设置中手动修复');
    return;
  }
  // 检查是否已存在
  if (rules.some(r => r.type === 'domain_block' && r.condition?.domain === domain)) {
    notifyPopup('info', `${domain} 已在阻断规则中`);
    return;
  }
  rules.push({
    id: 'rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    type: 'domain_block', name: `阻断 ${domain}`, enabled: true,
    condition: { type: 'domain_visit', domain },
    action: { type: 'block' }, priority: 10, dailyProgress: 0, lastTriggered: 0, createdAt: new Date().toISOString()
  });
  await chrome.storage.local.set({ rules: JSON.stringify(rules) });
  notifyPopup('success', `已添加阻断规则：${domain}`);
}

async function addToAllowlist(domain) {
  const { domainAllowlist = '' } = await chrome.storage.local.get('domainAllowlist');
  const list = domainAllowlist.split(/[,，\n\r]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!list.includes(domain)) {
    list.push(domain);
    await chrome.storage.local.set({ domainAllowlist: list.join(',') });
  }
  notifyPopup('success', `已将 ${domain} 加入白名单`);
}

function showNoteInput() {
  const card = document.getElementById('summaryCard');
  if (!card || card.querySelector('#noteInputArea')) return;
  const area = document.createElement('div');
  area.id = 'noteInputArea';
  area.style.cssText = 'display:flex;gap:var(--space-2);width:100%;margin-top:var(--space-2);';
  area.innerHTML = `<input id="noteInput" type="text" placeholder="记录一下此刻的想法..." aria-label="记录此刻的想法" style="flex:1;padding:6px 10px;font-size:12px;"><button id="noteSaveBtn" style="min-height:44px;padding:6px 14px;font-size:11px;">保存</button>`;
  card.style.flexWrap = 'wrap';
  card.appendChild(area);
  const input = document.getElementById('noteInput');
  input.focus();
  document.getElementById('noteSaveBtn')?.addEventListener('click', () => addQuickNote(input.value));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') addQuickNote(input.value); });
}

async function addQuickNote(text) {
  text = (text || '').trim();
  if (!text) { notifyPopup('info', '请输入笔记内容'); return; }
  await withBrowsingDataLock(async () => {
    const storage = await chrome.storage.local.get('browsingData');
    const data = storage.browsingData || [];
    data.push({ url: 'note://quick-note', title: text, domain: 'note', category: 'note', visitTime: Date.now(), duration: 0, date: todayString(), isNote: true });
    await chrome.storage.local.set({ browsingData: data });
  });
  const area = document.getElementById('noteInputArea');
  if (area) area.remove();
  notifyPopup('success', '备注已保存');
}

// 更新分类统计
function updateCategoryStats(categoryStats, classifier) {
  const container = document.getElementById('categoryStats');
  if (!categoryStats || categoryStats.length === 0) {
    container.innerHTML = '<div style="text-align:center;color:var(--muted);padding:12px;">暂无分类数据</div>';
    return;
  }
  const categories = classifier.getAllCategories();
  const catColors = getCategoryColors();

  container.innerHTML = categoryStats.map(stat => {
    const categoryInfo = categories[stat.category] || { name: '其他', icon: WebsiteClassifier.SVG.other };
    const percentage = parseFloat(stat.percentage);
    const color = catColors[stat.category] || 'var(--muted)';

    return `
      <div class="category-item">
        <span class="category-dot" style="background:${color}"></span>
        <span class="category-name">${categoryInfo.name}</span>
        <span class="category-meta">${percentage}%</span>
        <div style="flex:0 0 auto;text-align:right;">
          <div class="category-meta">${formatDuration(stat.totalDuration)}</div>
        </div>
      </div>
      <div class="category-bar" style="margin:0 0 4px 17px;">
        <div class="category-bar-fill" style="width: ${percentage}%"></div>
      </div>
    `;
  }).join('');
}

// 更新今日分类统计
function updateTodayCategoryStats(todayStats, classifier) {
  const container = document.getElementById('todayCategoryStats');
  const categories = classifier.getAllCategories();

  if (todayStats.length === 0) {
    container.innerHTML = '<div class="empty-line">今日暂无数据</div>';
    return;
  }

  const catColorsToday = getCategoryColors();
  container.innerHTML = todayStats.slice(0, 5).map(stat => {
    const categoryInfo = categories[stat.category] || { name: '其他', icon: WebsiteClassifier.SVG.other };
    const percentage = parseFloat(stat.percentage);
    const color = catColorsToday[stat.category] || 'var(--muted)';

    return `
      <div class="category-item-compact">
        <span class="category-dot" style="background:${color};width:6px;height:6px;border-radius:50%;flex-shrink:0;"></span>
        <span class="category-name">${categoryInfo.name}</span>
        <span class="category-value">${percentage}%</span>
      </div>
    `;
  }).join('');
}

// 切换图表
function switchChart(type, activeButton) {
  // 更新按钮状态
  document.querySelectorAll('.chart-tab').forEach(btn => {
    btn.classList.remove('active');
    btn.setAttribute('aria-selected', 'false');
  });
  if (activeButton) {
    activeButton.classList.add('active');
    activeButton.setAttribute('aria-selected', 'true');
  }

  // 绘制对应图表
  if (type === 'pie') {
    drawPieChart();
  } else if (type === 'bar') {
    drawBarChart();
  } else if (type === 'line') {
    drawLineChart();
  }
}

// 绘制饼图 - 分类占比
function drawPieChart() {
  if (!chartData) return;

  const { categoryStats, classifier } = chartData;
  const categories = classifier.getAllCategories();

  // 准备数据
  const labels = categoryStats.map(stat => {
    const info = categories[stat.category] || { name: '其他', icon: WebsiteClassifier.SVG.other };
    return info.name;
  });

  const data = categoryStats.map(stat => stat.totalDuration / 60); // 转换为分钟

  const colors = getChartPalette();

  destroyChart();

  const ctx = document.getElementById('mainChart').getContext('2d');
  currentChart = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: labels,
      datasets: [{
        data: data,
        backgroundColor: colors,
        borderWidth: 0
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: chartAnimation,
      plugins: {
        legend: {
          position: 'bottom',
          labels: {
            padding: 10,
            font: { size: 11 },
            usePointStyle: true
          }
        },
        tooltip: {
          callbacks: {
            label: function(context) {
              const minutes = Math.round(context.parsed);
              return ` ${formatDuration(minutes * 60)}`;
            }
          }
        }
      }
    }
  });
}

// 绘制柱状图 - 时间分布
function drawBarChart() {
  if (!chartData) return;

  const colors = getChartPalette();
  const { hourlyDist } = chartData;

  // 准备数据（只显示有数据的小时）
  const activeHours = hourlyDist.filter(h => h.duration > 0);
  const labels = activeHours.map(h => `${h.hour}:00`);
  const data = activeHours.map(h => h.duration / 60); // 转换为分钟

  destroyChart();

  const ctx = document.getElementById('mainChart').getContext('2d');
  currentChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: labels,
      datasets: [{
        label: '浏览时长（分钟）',
        data: data,
        backgroundColor: colors[0] + 'b3',
        borderRadius: 0
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: chartAnimation,
      normalized: true,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: function(context) {
              return ` ${formatDuration(context.parsed.y * 60)}`;
            }
          }
        }
      },
      scales: {
        y: {
          beginAtZero: true,
          ticks: {
            font: { size: 10 }
          }
        },
        x: {
          ticks: {
            font: { size: 10 }
          }
        }
      }
    }
  });
}

// 绘制折线图 - 每日趋势
function drawLineChart() {
  if (!chartData) return;

  const colors = getChartPalette();
  const { dailyTrend } = chartData;

  // 准备数据
  const labels = dailyTrend.map(d => {
    const date = new Date(d.date);
    return `${date.getMonth() + 1}/${date.getDate()}`;
  });

  const durationData = dailyTrend.map(d => d.duration / 60); // 分钟
  const visitsData = dailyTrend.map(d => d.visits);

  destroyChart();

  const ctx = document.getElementById('mainChart').getContext('2d');
  currentChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: labels,
      datasets: [
        {
          label: '浏览时长（分钟）',
          data: durationData,
          borderColor: colors[0],
          backgroundColor: colors[0] + '14',
          tension: 0.35,
          fill: true,
          yAxisID: 'y'
        },
        {
          label: '访问次数',
          data: visitsData,
          borderColor: colors[1],
          backgroundColor: colors[1] + '14',
          tension: 0.35,
          fill: true,
          yAxisID: 'y1'
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: chartAnimation,
      normalized: true,
      spanGaps: true,
      interaction: {
        mode: 'index',
        intersect: false
      },
      plugins: {
        legend: {
          position: 'bottom',
          labels: {
            padding: 8,
            font: { size: 10 },
            usePointStyle: true
          }
        }
      },
      scales: {
        y: {
          type: 'linear',
          display: true,
          position: 'left',
          beginAtZero: true,
          ticks: { font: { size: 10 } }
        },
        y1: {
          type: 'linear',
          display: true,
          position: 'right',
          beginAtZero: true,
          grid: { drawOnChartArea: false },
          ticks: { font: { size: 10 } }
        },
        x: {
          ticks: { font: { size: 10 } }
        }
      }
    }
  });
}

// 销毁当前图表
function destroyChart() {
  if (currentChart) {
    currentChart.destroy();
    currentChart = null;
  }
}

// extractDomain 已移至 shared.js

// formatDuration() is defined in dataSync.js (shared with dashboard)

// 格式化时间
function formatTime(timestamp) {
  const date = new Date(timestamp);
  if (isNaN(date.getTime())) return '';
  const now = new Date();
  const diff = now - date;

  // 今天
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }

  // 昨天
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) {
    return '昨天 ' + date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }

  // 7天内
  if (diff < 7 * 24 * 60 * 60 * 1000) {
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return days[date.getDay()] + ' ' + date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  }

  // 更早
  return date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

// HTML转义 — 使用 dataSync.js 中的 escapeHtml()

// 同步到云端
async function syncToCloud() {
  const syncBtn = document.getElementById('syncBtn');
  const originalText = syncBtn.textContent;

  try {
    if (!dataSync) { await initDataSync(); }
    syncBtn.textContent = '检查连接...';
    syncBtn.disabled = true;

    const diag = await dataSync.diagnose();
    if (!diag.ok) {
      notifyPopup('warning', `${diag.title}。本地数据完好，只是这次没上传成功。`, 6000);
      showConnectionDiagnosis(diag);
      return;
    }

    syncBtn.textContent = '上传数据...';
    const result = await dataSync.syncLocalData();
    _goalsCache = { data: null, time: 0 };
    _analysisCache = { data: null, time: 0 };
    syncBtn.textContent = '同步完成';
    notifyPopup('info', result.message || '同步完成');
    await loadData();

  } catch (error) {
    console.error('同步失败:', error);
    const info = describeSyncFailure(error);
    syncBtn.textContent = '同步失败';
    notifyPopup('warning', info.message, 6000);
    showConnectionDiagnosis(info.diagnosis);
  } finally {
    setTimeout(() => {
      syncBtn.textContent = originalText;
      syncBtn.disabled = false;
    }, 2000);
  }
}

// 显示 AI 分析
let _aiAnalysisRunning = false;
async function showAIAnalysis() {
  if (_aiAnalysisRunning) return;
  _aiAnalysisRunning = true;
  const aiBtn = document.getElementById('aiAnalysisBtn');
  if (aiBtn) { aiBtn.disabled = true; aiBtn.textContent = '分析中...'; }
  const modal = document.getElementById('aiAnalysisModal');
  const content = document.getElementById('aiAnalysisContent');

  modal.style.display = 'flex';
  setupModalFocusTrap('aiAnalysisModal', closeModal);
  content.innerHTML = '<div class="ai-loading"><div class="spinner"></div><p>检查连接中...</p></div>';

  try {
    const diag = await dataSync.diagnose();
    if (!diag.ok) {
      content.innerHTML = renderDiagnosisHtml(diag) +
        '<p class="ai-fallback-note" style="color:var(--muted);text-align:center;margin-top:10px;">本地统计和图表不受影响，可以继续正常使用。</p>';
      return;
    }

    content.innerHTML = '<div class="ai-loading"><div class="spinner"></div><p>准备分析数据...</p></div>';
    await dataSync.initUserId();
    if (!dataSync.userId) { notifyPopup('warning', '用户ID初始化失败'); return; }
    const preferences = await getPreferences();

    content.innerHTML = '<div class="ai-loading"><div class="spinner"></div><p>AI 正在分析中，请稍候...</p></div>';
    const response = await authFetch(
      `${dataSync.apiBaseUrl}/api/ai-analysis/${dataSync.userId}?days=${preferences.analysisDays}`,
      { method: 'POST' }
    );

    if (!response.ok) {
      let detail = '分析失败';
      try { const err = await response.json(); detail = err.detail || detail; } catch {}
      throw new Error(detail);
    }

    const analysis = await response.json();

    // 显示分析结果
    displayAIAnalysis(analysis);

  } catch (error) {
    console.error('AI 分析失败:', error);
    const isConnection = error.message.includes('连接') || error.message.includes('fetch') || error.message.includes('network');
    content.innerHTML = `
      <p class="ai-error-msg">
        AI 分析失败<br>
        ${escapeHtml(error.message)}<br><br>
        ${error.message.includes('API') ? '请配置 AI_API_KEY 环境变量' : ''}
      </p>
      <div class="ai-fallback">
        <div class="ai-fallback-title">
          <svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 00-3.8 10.6c.5.5.8 1.1.8 1.8V16h6v-.6c0-.7.3-1.3.8-1.8A6 6 0 0012 3z"/><path d="M9.5 19h5M10.5 21.5h3"/></svg>
          本地分析仍可用
        </div>
        <div>仪表盘的「洞察」页面提供本地时间黑洞检测和专注曲线分析，无需后端连接。</div>
        <button type="button" data-open-dashboard class="action-btn secondary" style="margin-top:10px;">打开仪表盘</button>
      </div>
    `;
    content.querySelector('[data-open-dashboard]')?.addEventListener('click', openDashboard);
  } finally {
    _aiAnalysisRunning = false;
    if (aiBtn) { aiBtn.disabled = false; aiBtn.textContent = 'AI 分析'; }
  }
}

// 显示 AI 分析结果 — analysis 包含：summary, category_stats, top_domains, issues, suggestions
function displayAIAnalysis(analysis) {
  renderAIReport('aiAnalysisContent', analysis, { compact: true, categoryNames: WebsiteClassifier.CATEGORY_NAMES });
}

// 关闭模态框
function closeModal() {
  const modal = document.getElementById('aiAnalysisModal');
  modal.style.display = 'none';
  destroyAIReportChart();
  teardownModalFocusTrap(modal);
}

// 点击模态框外部关闭
document.getElementById('aiAnalysisModal').addEventListener('click', function(e) {
  if (e.target === this) closeModal();
});
document.getElementById('goalModal').addEventListener('click', function(e) {
  if (e.target === this) closeGoalModal();
});

function displayAdvancedAnalysisEmptyState(message = '同步云端数据后将显示高级分析结果') {
  const blackholeContainer = document.getElementById('blackholeStats');
  const attentionStatsContainer = document.getElementById('attentionStats');

  blackholeContainer.innerHTML = `<p class="empty-line">${escapeHtml(message)}</p>`;
  attentionStatsContainer.innerHTML = `<p class="empty-line">${escapeHtml(message)}</p>`;

  if (attentionChart) {
    attentionChart.destroy();
    attentionChart = null;
  }
}

// 自动加载高级分析
// 高级分析缓存
let _analysisCache = { data: null, time: 0 };
const ANALYSIS_CACHE_TTL = 60000; // 60 秒

// 高级分析：优先从后端获取，失败时回退到本地 LocalAdvancedAnalyzer
async function loadAdvancedAnalysis(localVisits) {
  try {
    const isConnected = await dataSync.checkConnection();
    if (isConnected) {
      // 检查缓存
      const now = Date.now();
      if (_analysisCache.data && now - _analysisCache.time < ANALYSIS_CACHE_TTL) {
        displayBlackholes(_analysisCache.data.blackholes);
        displayAttentionCurve(_analysisCache.data.attentionCurve);
        return;
      }

      await dataSync.initUserId();
      if (!dataSync.userId) return;
      const preferences = await getPreferences();
      const response = await authFetch(
        `${dataSync.apiBaseUrl}/api/advanced-analysis/${dataSync.userId}?days=${preferences.analysisDays}&blackhole_threshold=${preferences.blackholeThresholdMinutes}`
      );

      if (response.ok) {
        const analysis = normalizeAdvancedAnalysis(await response.json());
        _analysisCache = { data: analysis, time: now };
        displayBlackholes(analysis.blackholes);
        displayAttentionCurve(analysis.attentionCurve);
        return;
      }

      if (response.status !== 404) {
        let detail = '分析失败';
        try { const err = await response.json(); detail = err.detail || detail; } catch {}
        throw new Error(detail);
      }
    }

    // 离线分析复用本次弹窗已分类的快照。
    if (!localVisits.length) {
      displayAdvancedAnalysisEmptyState('暂无浏览数据，无法进行高级分析');
      return;
    }
    const preferences = await getPreferences();
    const localAnalyzer = new LocalAdvancedAnalyzer(preferences.blackholeThresholdMinutes);
    const analysis = localAnalyzer.analyzeAll(localVisits, preferences.blackholeThresholdMinutes);
    displayBlackholes(analysis.blackholes);
    displayAttentionCurve(analysis.attentionCurve);
  } catch (error) {
    console.error('高级分析失败:', error);
    displayAdvancedAnalysisEmptyState('高级分析暂时不可用，请稍后重试');
  }
}

// 显示时间黑洞
function displayBlackholes(blackholes) {
  renderBlackholesToContainer(document.getElementById('blackholeStats'), blackholes, {
    maxItems: 3,
    emptyMsg: '没有时间黑洞 — 你的浏览节奏很好',
    useShortLabels: true
  });
}

// 显示注意力曲线
function displayAttentionCurve(attentionCurve) {
  const statsContainer = document.getElementById('attentionStats');

  // 显示统计信息
  const focusScore = attentionCurve.focusScore;
  const peakHours = attentionCurve.peakHours;
  const recommendations = attentionCurve.recommendations;

  let statsHtml = `
    <div class="attention-stats">
      <div class="attention-stat-item">
        <div class="attention-stat-value">${focusScore}</div>
        <div class="attention-stat-label">专注度分数</div>
      </div>
      <div class="attention-stat-item">
        <div class="attention-stat-value">${peakHours.length}</div>
        <div class="attention-stat-label">高效时段</div>
      </div>
    </div>
  `;

  if (recommendations && recommendations.length > 0) {
    statsHtml += `
      <div style="margin-top: 12px; padding: 10px; background: var(--accent-soft); border-radius: 8px; font-size: 11px; color: var(--muted);">
        ${escapeHtml(recommendations[0])}
      </div>
    `;
  }

  statsContainer.innerHTML = statsHtml;

  // 绘制注意力曲线图
  drawAttentionChart(attentionCurve.hourlyFocus);
}

// 绘制注意力曲线图
function drawAttentionChart(hourlyFocus) {
  // 销毁旧图表
  if (attentionChart) {
    attentionChart.destroy();
    attentionChart = null;
  }

  // 只显示有数据的小时
  const activeHours = hourlyFocus.filter(h => h.totalDuration > 0);
  if (activeHours.length === 0) {
    const statsContainer = document.getElementById('attentionStats');
    statsContainer.innerHTML = '<p class="empty-line">暂无足够数据生成注意力曲线</p>';
    return;
  }

  const labels = activeHours.map(h => `${h.hour}:00`);
  const data = activeHours.map(h => h.score);

  const ctx = document.getElementById('attentionChart').getContext('2d');
  const attColors = getChartPalette();
  attentionChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: labels,
      datasets: [{
        label: '专注度',
        data: data,
        borderColor: attColors[0],
        backgroundColor: attColors[0] + '14',
        tension: 0.35,
        fill: true,
        pointRadius: 3,
        pointHoverRadius: 5
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: chartAnimation,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: function(context) {
              return ` 专注度: ${context.parsed.y.toFixed(1)}`;
            }
          }
        }
      },
      scales: {
        y: {
          beginAtZero: true,
          max: 100,
          ticks: { font: { size: 9 } }
        },
        x: {
          ticks: { font: { size: 9 } }
        }
      }
    }
  });
}

// ==================== 目标管理功能 ====================

// 目标缓存：避免重复请求
let _goalsCache = { data: null, time: 0 };
const GOALS_CACHE_TTL = 30000; // 30 秒

async function loadGoals(force = false) {
  try {
    const { userId } = await chrome.storage.local.get('userId');
    if (!userId || !dataSync) {
      const container = document.getElementById('goalsContainer');
      if (container) container.innerHTML = '<p class="empty-line">同步数据后可管理目标</p>';
      return;
    }

    // 检查缓存
    const now = Date.now();
    const today = todayString();
    const key = JSON.stringify([dataSync.apiBaseUrl, userId, today]);
    if (!force && _goalsCache.key === key && _goalsCache.data && now - _goalsCache.time < GOALS_CACHE_TTL) {
      displayGoals(_goalsCache.data);
      return;
    }

    const isConnected = await dataSync.checkConnection().catch(() => false);
    if (!isConnected) return;

    const endpoint = `${dataSync.apiBaseUrl}/api/goals/${userId}`;
    const response = await authFetch(`${endpoint}/update-progress?date=${today}`, { method: 'POST' });
    if (!response.ok) throw new Error('更新目标进度失败');
    const { data } = await response.json();
    let goals = data?.goals;
    if (!Array.isArray(goals)) {
      const list = await authFetch(`${endpoint}?date=${today}&is_active=1`);
      if (!list.ok) throw new Error('读取目标失败');
      goals = await list.json();
    }
    if (data?.notifications?.length && (await getPreferences()).notificationsEnabled) {
      for (const item of data.notifications) {
        notifyPopup(item.type === 'achieved' ? 'success' : 'warning', item.message);
      }
    }
    _goalsCache = { data: goals, time: now, key };
    displayGoals(goals);
  } catch (error) {
    console.error('加载目标失败:', error);
    const container = document.getElementById('goalsContainer');
    if (container) container.innerHTML = '<p class="empty-line">加载目标失败，请稍后重试</p>';
  }
}

function displayGoals(goals) {
  const container = document.getElementById('goalsContainer');

  if (!goals || goals.length === 0) {
    container.innerHTML = '<p class="empty-line">还没有目标 — 设一个小目标开始追踪吧</p>';
    return;
  }

  container.innerHTML = goals.map(goal => {
    const percentage = Number(goal.progress_percentage) || 0;
    const { kind: statusClass, label: statusText } = goalStatus(goal);
    const isWarning = statusClass === 'warning';
    const isAchieved = statusClass === 'achieved';

    return `
      <div class="goal-item ${isAchieved ? 'achieved' : ''}">
        <div class="goal-header">
          <span class="goal-type">${escapeHtml(GOAL_TYPE_NAMES[goal.goal_type] || goal.goal_type)}</span>
          <div>
            <span class="goal-status ${statusClass}">${statusText}</span>
            <button class="goal-delete" data-goal-id="${escapeHtml(String(goal.id))}" aria-label="删除目标">×</button>
          </div>
        </div>
        <div class="goal-progress-bar">
          <div class="goal-progress-fill ${isWarning ? 'warning' : ''}" style="width: ${Math.min(percentage, 100)}%"></div>
        </div>
        <div class="goal-meta">
          <span>${formatDuration(goal.current_progress || 0)} / ${formatDuration(goal.target_duration || 0)}</span>
          <span>${percentage.toFixed(1)}%</span>
        </div>
      </div>
    `;
  }).join('');

  // 添加删除事件监听
  container.querySelectorAll('.goal-delete').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const goalId = e.target.dataset.goalId;
      deleteGoal(goalId);
    });
  });
}

function openGoalModal() {
  const modal = document.getElementById('goalModal');
  modal.style.display = 'flex';
  setupModalFocusTrap('goalModal', closeGoalModal);
}

function closeGoalModal() {
  const modal = document.getElementById('goalModal');
  modal.style.display = 'none';
  teardownModalFocusTrap(modal);
}

let _savingGoal = false;
async function createGoal() {
  if (_savingGoal) return;
  _savingGoal = true;
  const saveBtn = document.getElementById('saveGoalBtn');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '保存中...'; }
  try {
    const { userId } = await chrome.storage.local.get('userId');
    if (!userId || !dataSync) {
      notifyPopup('warning', '请先同步数据');
      return;
    }

    const goalType = document.getElementById('goalTypeSelect').value;
    const durationMinutes = parseInt(document.getElementById('goalDurationInput').value);

    if (!durationMinutes || durationMinutes <= 0 || durationMinutes > 1440) {
      notifyPopup('warning', '请输入有效的时长（1-1440 分钟）');
      return;
    }

    const today = todayString();

    const response = await authFetch(`${dataSync.apiBaseUrl}/api/goals/${userId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal_type: goalType,
        category: CATEGORY_MAP[goalType],
        target_duration: durationMinutes * 60,
        date: today
      })
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      notifyPopup('warning', error.detail || '创建目标失败');
      return;
    }

    closeGoalModal();
    await loadGoals(true);
    notifyPopup('success', '目标已创建');
  } catch (error) {
    console.error('保存目标失败:', error);
    notifyPopup('warning', '保存失败，请重试');
  } finally {
    _savingGoal = false;
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '添加目标'; }
  }
}

let _deletingGoal = false;
async function deleteGoal(goalId) {
  if (_deletingGoal) return;
  if (!await showConfirm('确定要删除这个目标吗？')) {
    return;
  }
  _deletingGoal = true;
  try {
    if (!dataSync) { await initDataSync(); }
    const response = await authFetch(`${dataSync.apiBaseUrl}/api/goals/${goalId}`, {
      method: 'DELETE'
    });

    if (!response.ok) {
      notifyPopup('warning', '删除失败');
      return;
    }

    await loadGoals(true);
  } catch (error) {
    console.error('删除目标失败:', error);
    notifyPopup('warning', '删除失败，请重试');
  } finally {
    _deletingGoal = false;
  }
}
