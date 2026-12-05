// BrowseMind 共享工具模块 - popup/dashboard 共用的工具函数和常量

import { escapeHtml, formatDuration } from './dataSync.js';

// ==================== 分类器引用（由消费模块注册） ====================
let _Classifier = null;
export function setClassifier(Cls) { _Classifier = Cls; }

// ==================== 动画偏好 ====================
export const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
export const chartAnimation = prefersReducedMotion ? false : undefined;

// ==================== 日期工具 ====================
export function todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function toLocalDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ==================== URL 工具 ====================
export function extractDomain(url) {
  try {
    const hostname = new URL(url).hostname;
    return _Classifier ? _Classifier.normalizeDomain(hostname) : hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

// ==================== 数据聚合 ====================
export function calculateDailyTrend(data, days = 7) {
  const dailyStats = {};
  data.forEach(record => {
    const date = record.date;
    if (!dailyStats[date]) dailyStats[date] = { date, visits: 0, duration: 0 };
    dailyStats[date].visits++;
    dailyStats[date].duration += record.duration || 0;
  });
  return Object.values(dailyStats).sort((a, b) => a.date.localeCompare(b.date)).slice(-days);
}

// ==================== 图表调色板（带缓存） ====================
let _chartPaletteCache = null;
let _chartPaletteTheme = null;

export function getChartPalette() {
  const theme = document.documentElement.dataset.theme || 'light';
  const scheme = document.documentElement.dataset.chartScheme || 'default';
  const key = `${theme}-${scheme}`;
  if (_chartPaletteCache && _chartPaletteTheme === key) return _chartPaletteCache;
  const cs = getComputedStyle(document.documentElement);
  _chartPaletteCache = [1,2,3,4,5,6].map(i => cs.getPropertyValue(`--chart-${i}`).trim());
  _chartPaletteTheme = key;
  return _chartPaletteCache;
}

export function invalidateChartPalette() {
  _chartPaletteCache = null;
}

// 返回带透明度的调色板，alpha ∈ [0,1]
export function getChartPaletteWithAlpha(alpha) {
  const pal = getChartPalette();
  return pal.map(hex => {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex; // 非标准 hex 直接返回
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  });
}

// ==================== 主题应用工具 ====================
export function applyAccentColor(hex) {
  const root = document.documentElement;
  if (!hex) {
    root.removeAttribute('data-accent');
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-soft');
    root.style.removeProperty('--accent-glow');
    return;
  }
  root.style.setProperty('--accent', hex);
  root.style.setProperty('--accent-soft', `color-mix(in srgb, ${hex} 15%, var(--bg))`);
  root.style.setProperty('--accent-glow', `color-mix(in srgb, ${hex} 20%, transparent)`);
  root.setAttribute('data-accent', hex);
}

// ==================== 分类颜色映射 ====================
// 分类名 → 调色板索引
export const CATEGORY_PALETTE_MAP = {
  learning: 0,
  coding: 1,
  social: 2,
  entertainment: 3,
  other: 4,
  tools: 5
};

// 获取分类颜色对象 { learning: color, coding: color, ... }
export function getCategoryColors() {
  const p = getChartPalette();
  return {
    learning: p[0] || '#6366f1',
    coding: p[1] || '#34d399',
    social: p[2] || '#f87171',
    entertainment: p[3] || '#fbbf24',
    tools: p[4] || '#a1a1aa',
    other: p[5] || '#818cf8'
  };
}

// ==================== 目标类型映射 ====================
export const CATEGORY_MAP = {
  daily_learning: 'learning',
  daily_entertainment: 'entertainment',
  daily_coding: 'coding',
  daily_social: 'social'
};

export const GOAL_TYPE_NAMES = {
  daily_learning: '每日学习时长',
  daily_entertainment: '每日娱乐时长限制',
  daily_coding: '每日编程时长',
  daily_social: '每日社交时长限制'
};

// ==================== 网格颜色 ====================
export function getGridColor() {
  const cs = getComputedStyle(document.documentElement);
  return cs.getPropertyValue('--chart-grid').trim() || 'oklch(88% 0.01 58 / 0.5)';
}

// ==================== 时间黑洞渲染（popup/dashboard 共用） ====================
export function renderBlackholesToContainer(container, blackholes, options = {}) {
  const { maxItems = 5, emptyMsg = '没有明显的时间黑洞。', useShortLabels = false } = options;
  if (!container || !blackholes || !blackholes.topBlackholes || !blackholes.topBlackholes.length) {
    if (container) container.innerHTML = `<div class="empty">${escapeHtml(emptyMsg)}</div>`;
    return;
  }
  const labels = useShortLabels ? _Classifier.BLACKHOLE_TYPE_LABELS_SHORT : _Classifier.BLACKHOLE_TYPE_LABELS;
  const wp = Number(blackholes.wastePercentage || 0).toFixed(1);
  const items = blackholes.topBlackholes.slice(0, maxItems).map(item => {
    const pct = blackholes.totalWastedTime > 0 ? Math.round(item.totalDuration / blackholes.totalWastedTime * 100) : 0;
    const catName = _Classifier.CATEGORY_NAMES[item.category] || '其他';
    const typeLabel = labels[item.blackholeType] || '';
    const meta = item.blackholeType === 'high_frequency'
      ? `${item.visitCount} 次访问 · 累计 ${formatDuration(item.totalDuration)}`
      : `${item.longSessionsCount} 次长访问 · 最长 ${formatDuration(item.longestSession)}`;
    return `<div class="domain-row"><div><div class="domain-name" title="${escapeHtml(item.domain)}">${escapeHtml(item.domain)} <span style="font-size:11px;font-weight:500;color:var(--muted);background:var(--surface-2);padding:1px 6px;border-radius:4px;">${escapeHtml(catName)}</span> <span style="font-size:11px;font-weight:500;color:var(--yellow);">${escapeHtml(typeLabel)}</span></div><div class="domain-meta">${meta}</div></div><div style="text-align:right"><div class="domain-meta">${formatDuration(item.totalDuration)}</div><div class="domain-meta" style="font-size:11px">${pct}%</div></div></div>`;
  }).join('');
  container.innerHTML = `<div class="status-note danger"><strong>${wp}%</strong> 的时间陷入黑洞 · 共 ${formatDuration(blackholes.totalWastedTime)}</div>${items}`;
}

// ==================== 通用确认弹窗（替代原生 confirm） ====================
export function showConfirm(message, { okLabel = '确定', danger = false } = {}) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '确认操作');
    overlay.style.display = 'flex';
    const dangerStyle = danger ? ' style="background:var(--red);border-color:var(--red);"' : '';
    overlay.innerHTML = `<div class="modal-content" style="max-width:340px;text-align:center;"><p id="_confirmMsg" style="margin:0 0 16px;font-size:13px;color:var(--text);"></p><div style="display:flex;gap:8px;justify-content:center;"><button class="action-btn" id="_confirmCancel">取消</button><button class="action-btn primary" id="_confirmOk"${dangerStyle}></button></div></div>`;
    overlay.querySelector('#_confirmMsg').textContent = message;
    overlay.querySelector('#_confirmOk').textContent = okLabel;
    document.body.appendChild(overlay);
    const cancelBtn = overlay.querySelector('#_confirmCancel');
    const okBtn = overlay.querySelector('#_confirmOk');
    const cleanup = (val) => { overlay.remove(); resolve(val); };
    cancelBtn.addEventListener('click', () => cleanup(false));
    okBtn.addEventListener('click', () => cleanup(true));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(false); });
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') cleanup(false);
      if (e.key === 'Tab') {
        const focusable = [cancelBtn, okBtn];
        const idx = focusable.indexOf(document.activeElement);
        e.preventDefault();
        focusable[(idx + (e.shiftKey ? -1 : 1) + focusable.length) % focusable.length].focus();
      }
    });
    okBtn.focus();
  });
}

// ==================== Modal Focus Trap ====================
let _modalKeyHandler = null;
export function setupModalFocusTrap(modal, closeFn) {
  if (typeof modal === 'string') modal = document.getElementById(modal);
  if (!modal) return;
  modal._returnFocus = document.activeElement;
  if (_modalKeyHandler) document.removeEventListener('keydown', _modalKeyHandler);
  function onKey(e) {
    if (e.key === 'Escape') { closeFn(); return; }
    if (e.key === 'Tab') {
      const focusable = modal.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])');
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }
  teardownModalFocusTrap(); // 防御：切换弹窗时先移除上一个监听器
  _modalKeyHandler = onKey;
  document.addEventListener('keydown', onKey);
  const firstBtn = modal.querySelector('button, input, select, [tabindex]');
  if (firstBtn) setTimeout(() => firstBtn.focus(), 50);
}

/**
 * 移除当前模态框的键盘监听器并恢复焦点。
 * 所有关闭弹窗的路径都应调用它，避免监听器泄漏（Escape/Tab 继续拦截）。
 */
export function teardownModalFocusTrap(modal) {
  if (typeof modal === 'string') modal = document.getElementById(modal);
  if (_modalKeyHandler) {
    document.removeEventListener('keydown', _modalKeyHandler);
    _modalKeyHandler = null;
  }
  if (modal && modal._returnFocus && typeof modal._returnFocus.focus === 'function') {
    modal._returnFocus.focus();
  }
}

// ==================== AI 分析报告渲染（popup/dashboard 共用） ====================
let _aiReportChart = null;

export function destroyAIReportChart() {
  if (_aiReportChart) { _aiReportChart.destroy(); _aiReportChart = null; }
}

/**
 * 渲染 AI 分析报告到指定容器
 * @param {HTMLElement|string} container - 目标容器或 ID
 * @param {object} analysis - API 返回的分析数据 { summary, issues, suggestions, category_stats, top_domains }
 * @param {object} opts - { maxDomains, compact, categoryNames }
 */
export function renderAIReport(container, analysis, { maxDomains = 5, compact = false, categoryNames = {} } = {}) {
  if (typeof container === 'string') container = document.getElementById(container);
  if (!container) return;

  const categoryColors = getCategoryColors();
  const stats = analysis.category_stats || [];
  const domains = analysis.top_domains || [];

  // 计算指标
  const totalDuration = stats.reduce((s, c) => s + (c.total_duration || 0), 0);
  const totalVisits = stats.reduce((s, c) => s + (c.visits || 0), 0);
  const uniqueDomains = domains.length;
  const productiveDuration = stats.filter(s => s.category === 'learning' || s.category === 'coding').reduce((s, c) => s + (c.total_duration || 0), 0);
  const efficiencyScore = totalDuration > 0 ? Math.round(productiveDuration / totalDuration * 100) : 0;
  const scoreColor = efficiencyScore >= 70 ? 'var(--green)' : efficiencyScore >= 40 ? 'var(--yellow)' : 'var(--red)';

  // 1. 指标卡片
  let html = `
    <div class="ai-metric-grid">
      <div class="ai-metric"><span>总浏览时长</span><strong>${formatDuration(totalDuration)}</strong></div>
      <div class="ai-metric"><span>访问次数</span><strong>${totalVisits}</strong></div>
      <div class="ai-metric"><span>活跃网站</span><strong>${uniqueDomains}</strong></div>
      <div class="ai-metric"><span>效率得分</span><strong style="color:${scoreColor}">${efficiencyScore}</strong></div>
    </div>
  `;

  // 2. 总结卡片
  html += `
    <div class="ai-summary-card">
      <div class="ai-summary-label">行为总结</div>
      <p>${escapeHtml(analysis.summary || '暂无总结')}</p>
    </div>
  `;

  // 3. 分类占比 doughnut 图表容器
  if (stats.length > 0) {
    html += `
      <div class="ai-chart-wrap">
        <div class="ai-bar-chart-title">分类时间分布</div>
        <div style="position:relative;height:${compact ? 160 : 200}px;">
          <canvas id="aiReportChart"></canvas>
        </div>
      </div>
    `;
  }

  // 4. 热门网站表格（带内联时长条）
  if (domains.length > 0) {
    const maxDur = Math.max(...domains.slice(0, maxDomains).map(d => d.totalDuration || d.total_duration || 0));
    const rows = domains.slice(0, maxDomains).map((d, i) => {
      const dur = d.totalDuration || d.total_duration || 0;
      const pct = maxDur > 0 ? Math.round(dur / maxDur * 100) : 0;
      return `<tr>
        <td style="color:var(--muted);font-size:11px;">${i + 1}</td>
        <td class="domain-name" title="${escapeHtml(d.domain)}">${escapeHtml(d.domain)}</td>
        <td><div class="ai-domain-bar-wrap"><div class="ai-domain-bar" style="width:${pct}%"></div><span>${formatDuration(dur)}</span></div></td>
      </tr>`;
    }).join('');
    html += `
      <div class="ai-table-wrap">
        <div class="ai-table-title">热门网站 Top ${Math.min(maxDomains, domains.length)}</div>
        <table class="ai-table">
          <thead><tr><th>#</th><th>网站</th><th>时长</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  // 5. 问题卡片（带严重度）
  const issues = analysis.issues || [];
  const highKeywords = ['过高', '过长', '过多', '太大', '严重', '危险'];
  const issuesHtml = issues.map(issue => {
    const isHigh = highKeywords.some(kw => issue.includes(kw));
    return `<li class="ai-issue-card${isHigh ? ' high' : ''}">${escapeHtml(issue)}</li>`;
  }).join('') || '<li class="ai-issue-card">暂未发现明显问题。</li>';

  // 6. 建议卡片（带序号）
  const suggestions = analysis.suggestions || [];
  const suggestionsHtml = suggestions.map((s, i) =>
    `<li class="ai-suggestion-card"><span class="ai-suggestion-num">${i + 1}</span><span>${escapeHtml(s)}</span></li>`
  ).join('') || '<li class="ai-suggestion-card">暂无建议。</li>';

  html += `<ul class="ai-card-list">${issuesHtml}</ul><ul class="ai-card-list">${suggestionsHtml}</ul>`;

  container.innerHTML = html;

  // 渲染 Chart.js doughnut
  if (stats.length > 0 && typeof Chart !== 'undefined') {
    destroyAIReportChart();
    const canvas = container.querySelector('#aiReportChart');
    if (canvas) {
      const labels = stats.map(s => categoryNames[s.category] || s.category);
      const data = stats.map(s => s.percentage);
      const colors = stats.map(s => categoryColors[s.category] || getChartPalette()[4]);
      const durations = stats.map(s => s.total_duration);

      _aiReportChart = new Chart(canvas.getContext('2d'), {
        type: 'doughnut',
        data: {
          labels,
          datasets: [{ data, backgroundColor: colors, borderWidth: 0 }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: chartAnimation,
          cutout: '65%',
          plugins: {
            legend: {
              position: 'bottom',
              labels: { padding: 10, font: { size: 11 }, usePointStyle: true }
            },
            tooltip: {
              callbacks: {
                label(ctx) {
                  const dur = durations[ctx.dataIndex];
                  return `${ctx.label}: ${ctx.parsed}% (${formatDuration(dur)})`;
                }
              }
            }
          }
        },
        plugins: [{
          id: 'centerText',
          afterDraw(chart) {
            const { ctx: c, chartArea } = chart;
            const cx = (chartArea.left + chartArea.right) / 2;
            const cy = (chartArea.top + chartArea.bottom) / 2;
            c.save();
            c.textAlign = 'center';
            c.textBaseline = 'middle';
            c.font = `bold ${compact ? 20 : 24}px system-ui`;
            c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--text').trim() || '#333';
            c.fillText(efficiencyScore, cx, cy - 6);
            c.font = `${compact ? 10 : 11}px system-ui`;
            c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() || '#888';
            c.fillText('效率得分', cx, cy + 12);
            c.restore();
          }
        }]
      });
    }
  }
}
