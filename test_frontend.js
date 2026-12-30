/**
 * BrowseMind 前端单元测试
 * 测试数据处理、分类、统计等核心逻辑
 * 运行: node test_frontend.js
 */

// ==================== Mock Chrome API ====================
// Proxy-based auto-stub: any missing property returns a no-op function or empty object
function autoStub(depth = 0) {
  return new Proxy(function() {}, {
    get(target, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'then') return undefined; // not thenable
      if (depth > 10) return '';
      return autoStub(depth + 1);
    },
    apply() { return autoStub(depth + 1); }
  });
}
const _chromeStub = autoStub();
global.chrome = {
  storage: {
    local: {
      _data: {},
      async get(keys) {
        if (typeof keys === 'string') return { [keys]: this._data[keys] };
        if (Array.isArray(keys)) {
          const result = {};
          for (const k of keys) result[k] = this._data[k];
          return result;
        }
        return { ...this._data };
      },
      async set(items) {
        Object.assign(this._data, items);
      },
      async remove(keys) {
        if (typeof keys === 'string') { delete this._data[keys]; return; }
        if (Array.isArray(keys)) for (const key of keys) delete this._data[key];
      }
    },
    onChanged: _chromeStub.storage.onChanged
  },
  runtime: _chromeStub.runtime,
  tabs: _chromeStub.tabs,
  windows: _chromeStub.windows,
  alarms: _chromeStub.alarms,
  action: _chromeStub.action,
  notifications: _chromeStub.notifications,
  contextMenus: _chromeStub.contextMenus
};

// ==================== Load modules ====================
const fs = require('fs');
const vm = require('vm');

// Strip ES module import/export syntax for vm sandbox compatibility
function stripModuleSyntax(code) {
  return code
    .replace(/^import\s+.+?from\s+['"].*?['"];?\s*$/gm, '')
    .replace(/^export\s+(function|class|const|let|var|async\s+function)\s/gm, '$1 ')
    .replace(/^export\s+\{[^}]*\};?\s*$/gm, '');
}

// Load modules using IIFE wrapper to capture class declarations
function loadModule(filename, extraGlobals = {}, returnExpr) {
  const code = stripModuleSyntax(fs.readFileSync(filename, 'utf8'));
  const sandbox = { console, Math, Date, Set, Map, Array, Object, JSON, String, Number, RegExp, URL, setTimeout, clearTimeout, parseInt, parseFloat, isNaN, isFinite, Infinity, NaN, undefined, ...extraGlobals };
  const ctx = vm.createContext(sandbox);
  const wrapped = '(function() {' + code + '\n; return ' + returnExpr + '; })()';
  return vm.runInContext(wrapped, ctx);
}

const dpExports = loadModule('dataProcessor.js', {},
  '{ analysisWindow, DataProcessor, WebsiteClassifier, StatisticsAnalyzer, LocalAdvancedAnalyzer, matchesKeyword, splitSpanByLocalMidnight, withBrowsingDataLock, isTrackableTabUrl, STORAGE_QUOTA_BYTES, BACKUP_MAX_SNAPSHOTS, BACKUP_BUDGET_BYTES, BACKUP_MIN_INTERVAL_MS, BACKUP_CHANGE_THRESHOLD, QUOTA_WARN_RATIO, QUOTA_CRITICAL_RATIO, estimateUtf8Bytes, estimateJsonBytes, computeRecordsChecksum, sanitizeBrowsingRecords, packRecordsForBackup, unpackRecordsFromBackup, buildBackupSnapshot, verifyBackupSnapshot, shouldCreateBackup, planBackupRetention, computeStorageLevel, mergeBrowsingRecords }');
const dsExports = loadModule('dataSync.js', {
  chrome, AbortSignal,
  fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
  module: { exports: {} },
  crypto: { randomUUID: () => 'test-uuid' },
  withBrowsingDataLock: dpExports.withBrowsingDataLock,
  WebsiteClassifier: dpExports.WebsiteClassifier,
  _toLocalDate: function(ts) { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
}, '{ DataSync, compressRecords, decompressRecords, formatDuration, validateBrowsingData, getPreferences, normalizeApiBaseUrl, isInsecureApiBaseUrl, DEFAULT_API_BASE_URL, buildDiagnosis, classifyHttpStatus, classifyFetchError, classifyErrorMessage, diagnoseConnection, formatDiagnosisText, renderDiagnosisHtml, describeSyncFailure, computeBackoffDelay, recordAutoSyncFailure, clearAutoSyncFailure, shouldAutoSyncNow, AUTO_SYNC_BACKOFF_BASE_MS, AUTO_SYNC_BACKOFF_MAX_MS, DIAGNOSIS_TIMEOUT_MS }');

// 本地日期工具（与 dataProcessor.js / dataSync.js 保持一致）
function _toLocalDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Load background.js utility functions
const bgCode = stripModuleSyntax(fs.readFileSync('background.js', 'utf8'));
const bgSandbox = {
  console, Math, Date, Set, Map, Array, Object, JSON, String, Number, RegExp, URL,
  setTimeout, clearTimeout, setInterval, clearInterval, parseInt, parseFloat,
  isNaN, isFinite, Infinity, NaN, undefined,
  chrome,
  importScripts: () => {}, // no-op for Node.js
  fetch: () => Promise.resolve({ ok: true }),
  Response: class Response {},
  // Provide symbols that background.js now imports via ES modules
  WebsiteClassifier: dpExports.WebsiteClassifier,
  splitSpanByLocalMidnight: dpExports.splitSpanByLocalMidnight,
  withBrowsingDataLock: dpExports.withBrowsingDataLock,
  isTrackableTabUrl: dpExports.isTrackableTabUrl,
  _toLocalDate: _toLocalDate,
  STORAGE_QUOTA_BYTES: dpExports.STORAGE_QUOTA_BYTES,
  BACKUP_MAX_SNAPSHOTS: dpExports.BACKUP_MAX_SNAPSHOTS,
  BACKUP_BUDGET_BYTES: dpExports.BACKUP_BUDGET_BYTES,
  BACKUP_MIN_INTERVAL_MS: dpExports.BACKUP_MIN_INTERVAL_MS,
  BACKUP_CHANGE_THRESHOLD: dpExports.BACKUP_CHANGE_THRESHOLD,
  QUOTA_WARN_RATIO: dpExports.QUOTA_WARN_RATIO,
  QUOTA_CRITICAL_RATIO: dpExports.QUOTA_CRITICAL_RATIO,
  estimateJsonBytes: dpExports.estimateJsonBytes,
  sanitizeBrowsingRecords: dpExports.sanitizeBrowsingRecords,
  buildBackupSnapshot: dpExports.buildBackupSnapshot,
  verifyBackupSnapshot: dpExports.verifyBackupSnapshot,
  shouldCreateBackup: dpExports.shouldCreateBackup,
  planBackupRetention: dpExports.planBackupRetention,
  computeStorageLevel: dpExports.computeStorageLevel,
  mergeBrowsingRecords: dpExports.mergeBrowsingRecords,
  DataSync: dsExports.DataSync || (class DataSync { constructor() {} }),
  getPreferences: dsExports.getPreferences,
  DEFAULT_PREFERENCES: dsExports.DEFAULT_PREFERENCES || {}
};
const bgCtx = vm.createContext(bgSandbox);
vm.runInContext(bgCode, bgCtx);
const bgContext = {
  recordKey: bgSandbox.recordKey,
  parseListString: bgSandbox.parseListString,
  isInQuietHours: bgSandbox.isInQuietHours,
  startTrackingTab: bgSandbox.startTrackingTab,
  recoverActiveTab: bgSandbox.recoverActiveTab,
  addBrowsingRecord: bgSandbox.addBrowsingRecord,
  flushPendingRecords: bgSandbox.flushPendingRecords,
  cleanOldData: bgSandbox.cleanOldData,
  collectHistoryData: bgSandbox.collectHistoryData
};

const dpContext = {
  DataProcessor: dpExports.DataProcessor, WebsiteClassifier: dpExports.WebsiteClassifier,
  StatisticsAnalyzer: dpExports.StatisticsAnalyzer, LocalAdvancedAnalyzer: dpExports.LocalAdvancedAnalyzer,
  STORAGE_QUOTA_BYTES: dpExports.STORAGE_QUOTA_BYTES,
  BACKUP_MAX_SNAPSHOTS: dpExports.BACKUP_MAX_SNAPSHOTS,
  BACKUP_BUDGET_BYTES: dpExports.BACKUP_BUDGET_BYTES,
  BACKUP_MIN_INTERVAL_MS: dpExports.BACKUP_MIN_INTERVAL_MS,
  BACKUP_CHANGE_THRESHOLD: dpExports.BACKUP_CHANGE_THRESHOLD,
  estimateUtf8Bytes: dpExports.estimateUtf8Bytes,
  estimateJsonBytes: dpExports.estimateJsonBytes,
  computeRecordsChecksum: dpExports.computeRecordsChecksum,
  withBrowsingDataLock: dpExports.withBrowsingDataLock,
  sanitizeBrowsingRecords: dpExports.sanitizeBrowsingRecords,
  packRecordsForBackup: dpExports.packRecordsForBackup,
  unpackRecordsFromBackup: dpExports.unpackRecordsFromBackup,
  buildBackupSnapshot: dpExports.buildBackupSnapshot,
  verifyBackupSnapshot: dpExports.verifyBackupSnapshot,
  shouldCreateBackup: dpExports.shouldCreateBackup,
  planBackupRetention: dpExports.planBackupRetention,
  computeStorageLevel: dpExports.computeStorageLevel,
  mergeBrowsingRecords: dpExports.mergeBrowsingRecords
};
const dsContext = { compressRecords: dsExports.compressRecords, decompressRecords: dsExports.decompressRecords, formatDuration: dsExports.formatDuration, validateBrowsingData: dsExports.validateBrowsingData, getPreferences: dsExports.getPreferences };

// ==================== Test Framework ====================
let passed = 0;
let failed = 0;
const failures = [];
const _asyncTests = [];

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertDeepEqual(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      _asyncTests.push({ name, fn });
      return;
    }
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e.message });
    console.log(`  ✗ ${name}: ${e.message}`);
  }
}

// ==================== DataProcessor Tests ====================
console.log('\n=== DataProcessor ===');

test('clean() filters chrome:// URLs', () => {
  const dp = new dpContext.DataProcessor([
    { url: 'chrome://extensions', title: 'Extensions', visitTime: Date.now(), duration: 10 },
    { url: 'https://github.com', title: 'GitHub', visitTime: Date.now(), duration: 60 }
  ]);
  const result = dp.clean().getData();
  assertEqual(result.length, 1, 'Should filter chrome:// URLs');
  assertEqual(result[0].domain, 'github.com', 'Should extract domain');
});

test('clean() filters invalid URLs', () => {
  const dp = new dpContext.DataProcessor([
    { url: '', title: 'Empty', visitTime: Date.now(), duration: 10 },
    { url: 'not-a-url', title: 'Bad', visitTime: Date.now(), duration: 10 },
    { url: 'https://example.com', title: 'Good', visitTime: Date.now(), duration: 60 }
  ]);
  const result = dp.clean().getData();
  assertEqual(result.length, 1, 'Should filter invalid URLs');
});

test('clean() extracts domain correctly', () => {
  const dp = new dpContext.DataProcessor([
    { url: 'https://www.github.com/path', title: 'Test', visitTime: Date.now(), duration: 60 },
    { url: 'https://sub.youtube.com/watch', title: 'Test', visitTime: Date.now(), duration: 60 }
  ]);
  const result = dp.clean().getData();
  assertEqual(result[0].domain, 'github.com', 'Should normalize www');
  assertEqual(result[1].domain, 'sub.youtube.com', 'Should preserve non-www subdomains');
});

test('groupByDay() groups records by date', () => {
  const dp = new dpContext.DataProcessor([
    { url: 'https://a.com', domain: 'a.com', date: '2026-01-01', visitTime: 1, duration: 10 },
    { url: 'https://b.com', domain: 'b.com', date: '2026-01-01', visitTime: 2, duration: 20 },
    { url: 'https://c.com', domain: 'c.com', date: '2026-01-02', visitTime: 3, duration: 30 }
  ]);
  dp.processedData = dp.rawData;
  const grouped = dp.groupByDay();
  assertEqual(Object.keys(grouped).length, 2, 'Should have 2 days');
  assertEqual(grouped['2026-01-01'].length, 2, 'Day 1 should have 2 records');
  assertEqual(grouped['2026-01-02'].length, 1, 'Day 2 should have 1 record');
});

test('deduplicate() keeps longest duration per domain-day', () => {
  const dp = new dpContext.DataProcessor([]);
  dp.processedData = [
    { domain: 'a.com', date: '2026-01-01', duration: 10 },
    { domain: 'a.com', date: '2026-01-01', duration: 30 },
    { domain: 'a.com', date: '2026-01-01', duration: 20 },
    { domain: 'b.com', date: '2026-01-01', duration: 5 }
  ];
  const result = dp.deduplicate().getData();
  assertEqual(result.length, 2, 'Should deduplicate to 2 records');
  const aRec = result.find(r => r.domain === 'a.com');
  assertEqual(aRec.duration, 30, 'Should keep longest duration');
});

test('groupByDomain() calculates correct stats', () => {
  const dp = new dpContext.DataProcessor([]);
  dp.processedData = [
    { domain: 'github.com', title: 'GitHub', duration: 100 },
    { domain: 'github.com', title: 'GitHub PR', duration: 200 },
    { domain: 'youtube.com', title: 'YouTube', duration: 50 }
  ];
  const stats = dp.groupByDomain();
  assertEqual(stats.length, 2, 'Should have 2 domains');
  assertEqual(stats[0].domain, 'github.com', 'Should sort by total duration');
  assertEqual(stats[0].visits, 2, 'Should count visits');
  assertEqual(stats[0].totalDuration, 300, 'Should sum durations');
  assertEqual(stats[0].avgDuration, 150, 'Should calculate average');
});

// ==================== WebsiteClassifier Tests ====================
console.log('\n=== WebsiteClassifier ===');

test('classify() categorizes known domains', () => {
  const classifier = new dpContext.WebsiteClassifier();
  assertEqual(classifier.classify('github.com', '', ''), 'coding', 'GitHub should be coding');
  assertEqual(classifier.classify('youtube.com', '', ''), 'entertainment', 'YouTube should be entertainment');
  assertEqual(classifier.classify('twitter.com', '', ''), 'social', 'Twitter should be social');
  assertEqual(classifier.classify('stackoverflow.com', '', ''), 'learning', 'StackOverflow should be learning');
  assertEqual(classifier.classify('google.com', '', ''), 'tools', 'Google should be tools');
});

test('classify() returns other for unknown domains', () => {
  const classifier = new dpContext.WebsiteClassifier();
  assertEqual(classifier.classify('random-site-xyz.com', '', ''), 'other', 'Unknown should be other');
});

test('matchesKeyword() requires word boundaries', () => {
  assertEqual(dpExports.matchesKeyword('Daily activity tracker', 'ai'), false, 'Daily 不应命中 ai');
  assertEqual(dpExports.matchesKeyword('Daily activity tracker', 'tv'), false, 'activity 不应命中 tv');
  assertEqual(dpExports.matchesKeyword('Using AI today', 'ai'), true, '独立词 AI 应命中');
  assertEqual(dpExports.matchesKeyword('使用AI工具', 'ai'), true, '中文紧邻也应作为词边界');
  assertEqual(dpExports.matchesKeyword('openapi documentation', 'api'), false, 'openapi 不应命中 api');
});

test('classifyDetailed() 不把 Daily/activity 的子串当作关键词加分', () => {
  const classifier = new dpContext.WebsiteClassifier();
  const result = classifier.classifyDetailed(
    'random-site-xyz.com',
    'Daily activity tracker',
    'https://random-site-xyz.com'
  );
  assertEqual(result.category, 'other', '无真实关键词时不应被误分类为工具或娱乐');
});

test('classify() applies user overrides', () => {
  const overrides = { 'github.com': 'learning' };
  const classifier = new dpContext.WebsiteClassifier(overrides);
  assertEqual(classifier.classify('github.com', '', ''), 'learning', 'Override should take precedence');
});

test('normalizeDomain() strips www prefix', () => {
  assertEqual(dpContext.WebsiteClassifier.normalizeDomain('www.github.com'), 'github.com', 'Should strip www');
  assertEqual(dpContext.WebsiteClassifier.normalizeDomain('github.com'), 'github.com', 'Should keep bare domain');
  assertEqual(dpContext.WebsiteClassifier.normalizeDomain('www.sub.github.com'), 'sub.github.com', 'Should strip only www');
});

test('classifyBatch() classifies multiple records', () => {
  const classifier = new dpContext.WebsiteClassifier();
  const records = [
    { domain: 'github.com', title: '', url: 'https://github.com' },
    { domain: 'youtube.com', title: '', url: 'https://youtube.com' },
    { domain: 'unknown.com', title: '', url: 'https://unknown.com' }
  ];
  const result = classifier.classifyBatch(records);
  assertEqual(result[0].category, 'coding', 'GitHub should be coding');
  assertEqual(result[1].category, 'entertainment', 'YouTube should be entertainment');
  assertEqual(result[2].category, 'other', 'Unknown should be other');
});

test('path-level classification works', () => {
  const classifier = new dpContext.WebsiteClassifier();
  assertEqual(classifier.classify('youtube.com', '', 'https://youtube.com/feed/subscriptions'), 'social', 'YouTube subscriptions should be social');
  assertEqual(classifier.classify('github.com', '', 'https://github.com/trending'), 'learning', 'GitHub trending should be learning');
});

test('getAllCategories() returns all categories including other', () => {
  const classifier = new dpContext.WebsiteClassifier();
  const cats = classifier.getAllCategories();
  assert('learning' in cats, 'Should have learning');
  assert('coding' in cats, 'Should have coding');
  assert('entertainment' in cats, 'Should have entertainment');
  assert('social' in cats, 'Should have social');
  assert('tools' in cats, 'Should have tools');
  assert('other' in cats, 'Should have other');
});

// ==================== StatisticsAnalyzer Tests ====================
console.log('\n=== StatisticsAnalyzer ===');

test('analyzeByCategory() calculates correct percentages', () => {
  const data = [
    { category: 'coding', duration: 100, visitTime: Date.now(), date: _toLocalDate(Date.now()) },
    { category: 'coding', duration: 100, visitTime: Date.now(), date: _toLocalDate(Date.now()) },
    { category: 'entertainment', duration: 100, visitTime: Date.now(), date: _toLocalDate(Date.now()) }
  ];
  const analyzer = new dpContext.StatisticsAnalyzer(data);
  const stats = analyzer.analyzeByCategory();
  assertEqual(stats[0].category, 'coding', 'Coding should be first');
  assertEqual(stats[0].percentage, '66.7', 'Coding should be 66.7%');
  assertEqual(stats[1].category, 'entertainment', 'Entertainment should be second');
  assertEqual(stats[1].percentage, '33.3', 'Entertainment should be 33.3%');
});

test('analyzeByCategory() handles empty data', () => {
  const analyzer = new dpContext.StatisticsAnalyzer([]);
  const stats = analyzer.analyzeByCategory();
  assertEqual(stats.length, 0, 'Should return empty array');
});

test('analyzeByCategory() handles zero duration', () => {
  const data = [
    { category: 'coding', duration: 0, visitTime: Date.now(), date: _toLocalDate(Date.now()) }
  ];
  const analyzer = new dpContext.StatisticsAnalyzer(data);
  const stats = analyzer.analyzeByCategory();
  assertEqual(stats[0].percentage, 0, 'Should handle zero duration');
});

test('getHourlyDistribution() returns 24 hours', () => {
  const data = [
    { visitTime: new Date('2026-01-01T10:30:00').getTime(), duration: 60, date: '2026-01-01' },
    { visitTime: new Date('2026-01-01T10:45:00').getTime(), duration: 120, date: '2026-01-01' },
    { visitTime: new Date('2026-01-01T14:00:00').getTime(), duration: 60, date: '2026-01-01' }
  ];
  const analyzer = new dpContext.StatisticsAnalyzer(data);
  const hourly = analyzer.getHourlyDistribution();
  assertEqual(hourly.length, 24, 'Should have 24 hours');
  assertEqual(hourly[10].visits, 2, 'Hour 10 should have 2 visits');
  assertEqual(hourly[10].duration, 180, 'Hour 10 should have 180s duration');
  assertEqual(hourly[14].visits, 1, 'Hour 14 should have 1 visit');
  assertEqual(hourly[0].visits, 0, 'Hour 0 should have 0 visits');
});

// ==================== 跨午夜会话拆分 ====================
console.log('\n=== Local Midnight Split ===');

test('splitSpanByLocalMidnight() 在本地午夜切分且总秒数不变', () => {
  const start = new Date(2026, 0, 1, 23, 59, 30, 0).getTime();
  const segments = dpExports.splitSpanByLocalMidnight(start, 90);
  assertEqual(segments.length, 2, '跨午夜应拆成 2 段');
  assertEqual(segments[0].duration, 30, '午夜前 30 秒');
  assertEqual(segments[0].date, '2026-01-01', '第一段归属开始日');
  assertEqual(segments[1].duration, 60, '午夜后 60 秒');
  assertEqual(segments[1].date, '2026-01-02', '第二段归属次日');
  assertEqual(segments[1].visitTime, new Date(2026, 0, 2, 0, 0, 0, 0).getTime(), '第二段从午夜开始');
  assertEqual(segments.reduce((sum, seg) => sum + seg.duration, 0), 90, '拆分后总秒数守恒');
});

test('splitSpanByLocalMidnight() 处理跨多天和非法输入', () => {
  const start = new Date(2026, 0, 1, 23, 0, 0, 0).getTime();
  const segments = dpExports.splitSpanByLocalMidnight(start, 26 * 3600);
  assertEqual(segments.reduce((sum, seg) => sum + seg.duration, 0), 26 * 3600, '多天总秒数守恒');
  assert(segments.length >= 3, '跨多天应拆出至少 3 段');
  assertDeepEqual(dpExports.splitSpanByLocalMidnight(0, 10), [], '非法起始时间应返回空数组');
});

// ==================== DataSync Tests ====================
console.log('\n=== DataSync ===');

test('compressRecords() and decompressRecords() are inverse', () => {
  const records = [
    { url: 'https://github.com', title: 'GitHub', domain: 'github.com', category: 'coding', visitTime: 1234567890, duration: 100, date: '2026-01-01' },
    { url: 'https://youtube.com', title: 'YouTube', domain: 'youtube.com', category: 'entertainment', visitTime: 1234567891, duration: 200, date: '2026-01-01' }
  ];
  const compressed = dsContext.compressRecords(records);
  assertEqual(compressed[0].u, 'https://github.com', 'Compressed should use short keys');
  assertEqual(compressed[0].t, 'GitHub', 'Title should be compressed');
  assertEqual(compressed[0].d, 'github.com', 'Domain should be compressed');

  const decompressed = dsContext.decompressRecords(compressed);
  assertEqual(decompressed[0].url, 'https://github.com', 'Decompressed should restore url');
  assertEqual(decompressed[0].title, 'GitHub', 'Decompressed should restore title');
  assertEqual(decompressed[0].domain, 'github.com', 'Decompressed should restore domain');
  assertEqual(decompressed[0].category, 'coding', 'Decompressed should restore category');
});

test('compressRecords() omits other category', () => {
  const records = [{ url: 'https://x.com', title: 'X', domain: 'x.com', category: 'other', visitTime: 1, duration: 1, date: '2026-01-01' }];
  const compressed = dsContext.compressRecords(records);
  assert(!('c' in compressed[0]), 'Should omit other category');
});

test('formatDuration() formats seconds correctly', () => {
  assertEqual(dsContext.formatDuration(30), '30秒', '30s');
  assertEqual(dsContext.formatDuration(60), '1分钟', '60s');
  assertEqual(dsContext.formatDuration(90), '1分钟', '90s');
  assertEqual(dsContext.formatDuration(3600), '1小时', '3600s');
  assertEqual(dsContext.formatDuration(3900), '1小时5分钟', '3900s');
  assertEqual(dsContext.formatDuration(0), '0秒', '0s');
  assertEqual(dsContext.formatDuration(null), '0秒', 'null');
  assertEqual(dsContext.formatDuration(undefined), '0秒', 'undefined');
});

test('validateBrowsingData() filters invalid records', () => {
  const data = [
    { url: 'https://a.com', visitTime: 1 },
    null,
    { url: 'https://b.com' }, // missing visitTime
    { visitTime: 2 }, // missing url
    'not an object',
    { url: 'https://c.com', visitTime: 3 }
  ];
  const result = dsContext.validateBrowsingData(data);
  assertEqual(result.length, 2, 'Should filter to 2 valid records');
});

test('validateBrowsingData() handles non-array input', () => {
  assertDeepEqual(dsContext.validateBrowsingData(null), [], 'null should return []');
  assertDeepEqual(dsContext.validateBrowsingData(undefined), [], 'undefined should return []');
  assertDeepEqual(dsContext.validateBrowsingData('string'), [], 'string should return []');
});

test('getPreferences() returns defaults when storage is empty', async () => {
  chrome.storage.local._data = {};
  const prefs = await dsContext.getPreferences();
  assertEqual(prefs.apiBaseUrl, dsExports.DEFAULT_API_BASE_URL, 'Default API URL');
  assertEqual(prefs.autoSyncEnabled, false, 'Default autoSyncEnabled');
  assertEqual(prefs.notificationsEnabled, true, 'Default notificationsEnabled');
  assertEqual(prefs.focusLockEnabled, true, 'Default focusLockEnabled');
  assertEqual(prefs.notificationSound, true, 'Default notificationSound');
  assertEqual(prefs.dataRetentionDays, 7, 'Default dataRetentionDays');
  assertEqual(prefs.analysisDays, 7, 'Default analysisDays');
});

test('getPreferences() uses stored values', async () => {
  chrome.storage.local._data = { apiBaseUrl: 'http://localhost:3000', analysisDays: 14 };
  const prefs = await dsContext.getPreferences();
  assertEqual(prefs.apiBaseUrl, 'http://localhost:3000', 'Should use stored API URL');
  assertEqual(prefs.analysisDays, 14, 'Should use stored analysisDays');
});

test('getPreferences() coerces booleans correctly', async () => {
  chrome.storage.local._data = { autoSyncEnabled: 'true', notificationsEnabled: 'false' };
  const prefs = await dsContext.getPreferences();
  assertEqual(prefs.autoSyncEnabled, false, '旧版设置不代表授权');
  assertEqual(prefs.notificationsEnabled, false, '"false" should coerce to false');
});

test('getPreferences() handles null values', async () => {
  chrome.storage.local._data = { apiBaseUrl: null, analysisDays: null };
  const prefs = await dsContext.getPreferences();
  assertEqual(prefs.apiBaseUrl, dsExports.DEFAULT_API_BASE_URL, 'null apiBaseUrl should use default');
  assertEqual(prefs.analysisDays, 7, 'null analysisDays should use default');
});

// ==================== Edge Cases ====================
console.log('\n=== Edge Cases ===');

test('DataProcessor handles empty input', () => {
  const dp = new dpContext.DataProcessor([]);
  const result = dp.clean().getData();
  assertEqual(result.length, 0, 'Empty input should return empty');
});

test('StatisticsAnalyzer handles single record', () => {
  const data = [{ category: 'coding', duration: 60, visitTime: Date.now(), date: _toLocalDate(Date.now()) }];
  const analyzer = new dpContext.StatisticsAnalyzer(data);
  const stats = analyzer.analyzeByCategory();
  assertEqual(stats.length, 1, 'Should have 1 category');
  assertEqual(stats[0].percentage, '100.0', 'Should be 100.0%');
});

test('WebsiteClassifier handles empty domain', () => {
  const classifier = new dpContext.WebsiteClassifier();
  assertEqual(classifier.classify('', '', ''), 'other', 'Empty domain should be other');
});

test('WebsiteClassifier handles null inputs', () => {
  const classifier = new dpContext.WebsiteClassifier();
  assertEqual(classifier.classify(null, null, null), 'other', 'Null inputs should be other');
});

test('compressRecords handles empty array', () => {
  const result = dsContext.compressRecords([]);
  assertDeepEqual(result, [], 'Empty array should return empty');
});

test('decompressRecords handles empty array', () => {
  const result = dsContext.decompressRecords([]);
  assertDeepEqual(result, [], 'Empty array should return empty');
});

test('formatDuration handles negative values', () => {
  assertEqual(dsContext.formatDuration(-10), '0秒', 'Negative should return 0秒');
});

test('DataProcessor handles records with missing fields', () => {
  const dp = new dpContext.DataProcessor([
    { url: 'https://a.com' }, // missing title, duration, date
    { url: 'https://b.com', title: null, duration: null }
  ]);
  const result = dp.clean().getData();
  assertEqual(result.length, 2, 'Should handle missing fields');
});

// ==================== WebsiteClassifier.classifyDetailed Tests ====================
console.log('\n=== WebsiteClassifier.classifyDetailed ===');

test('classifyDetailed() returns confidence and matchedBy', () => {
  const classifier = new dpContext.WebsiteClassifier();
  const result = classifier.classifyDetailed('github.com', '', 'https://github.com');
  assertEqual(result.category, 'coding', 'GitHub should be coding');
  assert(typeof result.confidence === 'number', 'Confidence should be a number');
  assert(result.confidence > 0, 'Confidence should be positive');
  assert(typeof result.matchedBy === 'string', 'matchedBy should be a string');
});

test('classifyDetailed() handles user overrides with high confidence', () => {
  const overrides = { 'github.com': 'learning' };
  const classifier = new dpContext.WebsiteClassifier(overrides);
  const result = classifier.classifyDetailed('github.com', '', 'https://github.com');
  assertEqual(result.category, 'learning', 'Override should take precedence');
  assertEqual(result.confidence, 100, 'Override should have 100 confidence');
  assertEqual(result.matchedBy, 'user-override', 'Should match by user-override');
});

test('classifyDetailed() handles unknown domain with low confidence', () => {
  const classifier = new dpContext.WebsiteClassifier();
  const result = classifier.classifyDetailed('random-xyz.com', '', 'https://random-xyz.com');
  assertEqual(result.category, 'other', 'Unknown should be other');
});

test('classifyDetailed() handles null domain gracefully', () => {
  const classifier = new dpContext.WebsiteClassifier();
  const result = classifier.classifyDetailed(null, '', '');
  assertEqual(result.category, 'other', 'Null domain should be other');
});

test('classifyDetailed() path-level rules override domain rules', () => {
  const classifier = new dpContext.WebsiteClassifier();
  const result = classifier.classifyDetailed('youtube.com', '', 'https://youtube.com/feed/subscriptions');
  assertEqual(result.category, 'social', 'YouTube subscriptions should be social');
  assertEqual(result.matchedBy, 'path-rule', 'Should match by path-rule');
});

test('classifyDetailed() title keywords affect classification', () => {
  const classifier = new dpContext.WebsiteClassifier();
  // YouTube with educational title should classify as learning
  const result = classifier.classifyDetailed('youtube.com', 'Python tutorial for beginners', 'https://youtube.com/watch');
  assertEqual(result.category, 'learning', 'YouTube with tutorial title should be learning');
});

test('matchesDomain() prevents domain suffix matching', () => {
  const classifier = new dpContext.WebsiteClassifier();
  // evil-github.com should NOT match via domain list (github.com) but CAN match via hostname keyword
  assertEqual(classifier.matchesDomain('evil-github.com', 'github.com'), false, 'Should not match via domain suffix');
  assertEqual(classifier.matchesDomain('sub.github.com', 'github.com'), true, 'Subdomain should match');
  assertEqual(classifier.matchesDomain('github.com', 'github.com'), true, 'Exact should match');
  assertEqual(classifier.matchesDomain('notgithub.com', 'github.com'), false, 'Concatenated should not match');
});

// ==================== LocalAdvancedAnalyzer Tests ====================
console.log('\n=== LocalAdvancedAnalyzer ===');

test('detectBlackholes() identifies long sessions', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30); // 30 min threshold
  const records = [
    { domain: 'youtube.com', category: 'entertainment', duration: 2000, visitTime: Date.now(), date: '2026-01-01', url: 'https://youtube.com' },
    { domain: 'youtube.com', category: 'entertainment', duration: 500, visitTime: Date.now(), date: '2026-01-01', url: 'https://youtube.com' },
    { domain: 'github.com', category: 'coding', duration: 100, visitTime: Date.now(), date: '2026-01-01', url: 'https://github.com' }
  ];
  const result = analyzer.detectBlackholes(records);
  assert(result.blackholes.length >= 1, 'Should detect at least 1 blackhole');
  assertEqual(result.blackholes[0].domain, 'youtube.com', 'YouTube should be blackhole');
  assertEqual(result.blackholes[0].blackholeType, 'long_session', 'Should be long_session type');
  assert(result.wastePercentage > 0, 'Waste percentage should be positive');
});

test('detectBlackholes() identifies high frequency patterns', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(5); // 5 min threshold
  const records = [];
  for (let i = 0; i < 15; i++) {
    records.push({ domain: 'twitter.com', category: 'social', duration: 30, visitTime: Date.now(), date: '2026-01-01', url: 'https://twitter.com' });
  }
  const result = analyzer.detectBlackholes(records);
  assert(result.blackholes.length >= 1, 'Should detect high frequency blackhole');
  assertEqual(result.blackholes[0].blackholeType, 'high_frequency', 'Should be high_frequency type');
});

test('detectBlackholes() weights entertainment/social higher', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const records = [
    { domain: 'youtube.com', category: 'entertainment', duration: 1000, visitTime: Date.now(), date: '2026-01-01', url: 'https://youtube.com' },
    { domain: 'docs.google.com', category: 'tools', duration: 1000, visitTime: Date.now(), date: '2026-01-01', url: 'https://docs.google.com' }
  ];
  const result = analyzer.detectBlackholes(records);
  if (result.blackholes.length >= 2) {
    assertEqual(result.blackholes[0].domain, 'youtube.com', 'Entertainment should rank higher due to 1.5x weight');
  }
});

test('detectBlackholes() handles empty records', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const result = analyzer.detectBlackholes([]);
  assertEqual(result.blackholes.length, 0, 'Empty records should return no blackholes');
  assertEqual(result.wastePercentage, 0, 'Empty records should have 0 waste');
});

test('detectBlackholes() handles zero total duration', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const records = [
    { domain: 'a.com', category: 'other', duration: 0, visitTime: Date.now(), date: '2026-01-01', url: 'https://a.com' }
  ];
  const result = analyzer.detectBlackholes(records);
  assertEqual(result.wastePercentage, 0, 'Zero duration should have 0 waste percentage');
});

test('analyzeAttention() computes hourly focus scores', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const records = [
    { visitTime: new Date('2026-01-01T10:00:00').getTime(), duration: 100, category: 'coding' },
    { visitTime: new Date('2026-01-01T10:30:00').getTime(), duration: 50, category: 'entertainment' },
    { visitTime: new Date('2026-01-01T14:00:00').getTime(), duration: 200, category: 'learning' }
  ];
  const result = analyzer.analyzeAttention(records);
  assertEqual(result.hourlyFocus.length, 24, 'Should have 24 hours');
  assert(result.hourlyFocus[10].totalDuration > 0, 'Hour 10 should have activity');
  assert(result.hourlyFocus[14].totalDuration > 0, 'Hour 14 should have activity');
  assert(result.hourlyFocus[0].totalDuration === 0, 'Hour 0 should have no activity');
  assert(typeof result.focusScore === 'number', 'focusScore should be a number');
});

test('analyzeAttention() identifies peak and low hours', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  // Create distinct peak (coding at hour 9) and low (entertainment at hour 22)
  const records = [];
  for (let i = 0; i < 10; i++) {
    const min = String(i * 6).padStart(2, '0');
    records.push({ visitTime: new Date(`2026-01-01T09:${min}:00`).getTime(), duration: 100, category: 'coding' });
    records.push({ visitTime: new Date(`2026-01-01T22:${min}:00`).getTime(), duration: 100, category: 'entertainment' });
  }
  const result = analyzer.analyzeAttention(records);
  assert(Array.isArray(result.peakHours), 'peakHours should be array');
  assert(Array.isArray(result.lowHours), 'lowHours should be array');
  assert(result.hourlyFocus[9].totalDuration > 0, 'Hour 9 should have activity');
  assert(result.hourlyFocus[22].totalDuration > 0, 'Hour 22 should have activity');
});

test('analyzeAttention() handles empty records', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const result = analyzer.analyzeAttention([]);
  assertEqual(result.hourlyFocus.length, 24, 'Should have 24 hours');
  assertEqual(result.focusScore, 0, 'Empty records should have 0 focus score');
  assertEqual(result.peakHours.length, 0, 'No peak hours');
  assertEqual(result.lowHours.length, 0, 'No low hours');
  assert(result.recommendations.length > 0, 'Should have at least one recommendation');
});

test('analyzeAttention() handles string visitTime', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const records = [
    { visitTime: '2026-01-01T10:00:00', duration: 100, category: 'coding' }
  ];
  const result = analyzer.analyzeAttention(records);
  assert(result.hourlyFocus[10].totalDuration > 0, 'Should parse string visitTime');
});

test('analyzeAttention() skips invalid visitTime', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const records = [
    { visitTime: null, duration: 100, category: 'coding' },
    { visitTime: 'not-a-date', duration: 100, category: 'coding' },
    { visitTime: new Date('2026-01-01T10:00:00').getTime(), duration: 100, category: 'coding' }
  ];
  const result = analyzer.analyzeAttention(records);
  assertEqual(result.hourlyFocus[10].totalDuration, 100, 'Should only count valid records');
});

test('_formatTimeRanges() formats consecutive hours', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const result = analyzer._formatTimeRanges([9, 10, 11, 14, 15]);
  assertEqual(result, '9:00-12:00、14:00-16:00', 'Should format ranges correctly');
});

test('_formatTimeRanges() handles single hour', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const result = analyzer._formatTimeRanges([10]);
  assertEqual(result, '10:00-11:00', 'Single hour should be 10:00-11:00');
});

test('_formatTimeRanges() handles empty input', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const result = analyzer._formatTimeRanges([]);
  assertEqual(result, '', 'Empty hours should return empty string');
});

test('_generateRecommendations() includes morning check', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  // Create low-scoring morning records (entertainment heavy)
  const hourlyFocus = Array(24).fill(null).map((_, hour) => ({
    hour, score: hour >= 6 && hour <= 11 ? 20 : 80,
    totalDuration: hour >= 6 && hour <= 11 ? 100 : 0,
    focusDuration: 0, entertainmentDuration: hour >= 6 && hour <= 11 ? 100 : 0
  }));
  const recs = analyzer._generateRecommendations([], [], hourlyFocus);
  assert(recs.some(r => r.includes('早晨')), 'Should mention morning efficiency');
});

test('analyzeAll() combines blackhole and attention analysis', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const records = [
    { domain: 'youtube.com', category: 'entertainment', duration: 2000, visitTime: Date.now(), date: '2026-01-01', url: 'https://youtube.com' }
  ];
  const result = analyzer.analyzeAll(records);
  assert(result.blackholes, 'Should have blackholes');
  assert(result.attentionCurve, 'Should have attentionCurve');
});

test('analyzeAll() uses threshold parameter correctly', () => {
  const analyzer = new dpContext.LocalAdvancedAnalyzer(30);
  const records = [
    { domain: 'youtube.com', category: 'entertainment', duration: 500, visitTime: Date.now(), date: '2026-01-01', url: 'https://youtube.com' }
  ];
  // With 5 min threshold, 500s should be a long session
  const result = analyzer.analyzeAll(records, 5);
  assert(result.blackholes.blackholes.length > 0, '5 min threshold should detect 500s as blackhole');
});

// ==================== Background.js Utility Tests ====================
console.log('\n=== Background.js Utilities ===');

test('recordKey() creates consistent keys', () => {
  const key1 = bgContext.recordKey({ url: 'https://example.com', visitTime: 10000 });
  const key2 = bgContext.recordKey({ url: 'https://example.com', visitTime: 10000 });
  assertEqual(key1, key2, 'Same input should produce same key');
});

test('recordKey() keeps distinct visits within 5 seconds', () => {
  const key1 = bgContext.recordKey({ url: 'https://example.com', visitTime: 10000 });
  const key2 = bgContext.recordKey({ url: 'https://example.com', visitTime: 14999 });
  assert(key1 !== key2, '快速重访不应被去重');
});

test('recordKey() separates different windows', () => {
  const key1 = bgContext.recordKey({ url: 'https://example.com', visitTime: 9999 });
  const key2 = bgContext.recordKey({ url: 'https://example.com', visitTime: 10000 });
  assert(key1 !== key2, 'Different 5s windows should produce different keys');
});

test('recordKey() separates different URLs', () => {
  const key1 = bgContext.recordKey({ url: 'https://a.com', visitTime: 10000 });
  const key2 = bgContext.recordKey({ url: 'https://b.com', visitTime: 10000 });
  assert(key1 !== key2, 'Different URLs should produce different keys');
});

test('parseListString() parses comma-separated domains', () => {
  const result = bgContext.parseListString('github.com,youtube.com, twitter.com');
  assertDeepEqual(result, ['github.com', 'youtube.com', 'twitter.com'], 'Should parse comma-separated');
});

test('parseListString() strips wildcard prefix', () => {
  const result = bgContext.parseListString('*.github.com,*.youtube.com');
  assertDeepEqual(result, ['github.com', 'youtube.com'], 'Should strip *. prefix');
});

test('parseListString() lowercases domains', () => {
  const result = bgContext.parseListString('GitHub.COM,YouTube.COM');
  assertDeepEqual(result, ['github.com', 'youtube.com'], 'Should lowercase');
});

test('parseListString() handles Chinese comma', () => {
  const result = bgContext.parseListString('github.com，youtube.com');
  assertDeepEqual(result, ['github.com', 'youtube.com'], 'Should handle Chinese comma');
});

test('parseListString() handles newline separated', () => {
  const result = bgContext.parseListString('github.com\nyoutube.com\r\ntwitter.com');
  assertDeepEqual(result, ['github.com', 'youtube.com', 'twitter.com'], 'Should handle newlines');
});

test('parseListString() handles empty/null input', () => {
  assertDeepEqual(bgContext.parseListString(''), [], 'Empty string should return []');
  assertDeepEqual(bgContext.parseListString(null), [], 'null should return []');
  assertDeepEqual(bgContext.parseListString(undefined), [], 'undefined should return []');
});

test('isInQuietHours() returns false for empty preferences', () => {
  assertEqual(bgContext.isInQuietHours({}), false, 'Empty prefs should return false');
  assertEqual(bgContext.isInQuietHours({ quietHoursStart: '', quietHoursEnd: '' }), false, 'Empty strings should return false');
  assertEqual(bgContext.isInQuietHours({ quietHoursStart: '23:00', quietHoursEnd: '' }), false, 'Missing end should return false');
});

test('isInQuietHours() handles same-day range', () => {
  // Mock Date to return 10:30
  const origDate = bgSandbox.Date;
  bgSandbox.Date = function(...args) {
    if (args.length === 0) {
      const d = new origDate('2026-01-01T10:30:00');
      return d;
    }
    return new origDate(...args);
  };
  bgSandbox.Date.now = origDate.now;

  const result = bgContext.isInQuietHours({ quietHoursStart: '9:00', quietHoursEnd: '17:00' });
  assertEqual(result, true, '10:30 should be within 9:00-17:00');

  bgSandbox.Date = origDate;
});

test('isInQuietHours() handles midnight-crossing range', () => {
  const origDate = bgSandbox.Date;
  bgSandbox.Date = function(...args) {
    if (args.length === 0) {
      const d = new origDate('2026-01-01T01:00:00');
      return d;
    }
    return new origDate(...args);
  };
  bgSandbox.Date.now = origDate.now;

  const result = bgContext.isInQuietHours({ quietHoursStart: '23:00', quietHoursEnd: '7:00' });
  assertEqual(result, true, '01:00 should be within 23:00-7:00 (cross midnight)');

  bgSandbox.Date = origDate;
});

// ==================== API 地址 ====================
console.log('\n=== API Base URL ===');

test('新安装不指定云端服务器', () => {
  assertEqual(dsExports.DEFAULT_API_BASE_URL, '', '默认仅本地');
});

test('normalizeApiBaseUrl() 去除空白与末尾斜杠', () => {
  assertEqual(dsExports.normalizeApiBaseUrl('  https://api.example.com/  '), 'https://api.example.com', '应去除空白和末尾斜杠');
  assertEqual(dsExports.normalizeApiBaseUrl('https://api.example.com///'), 'https://api.example.com', '应去除多个末尾斜杠');
  assertEqual(dsExports.normalizeApiBaseUrl(''), dsExports.DEFAULT_API_BASE_URL, '空值应回退默认地址');
  assertEqual(dsExports.normalizeApiBaseUrl(null), dsExports.DEFAULT_API_BASE_URL, 'null 应回退默认地址');
});

test('isInsecureApiBaseUrl() 仅标记非本机的明文 HTTP', () => {
  assertEqual(dsExports.isInsecureApiBaseUrl('http://119.29.55.112:8000'), true, '公网 IP 的 HTTP 应标记为不安全');
  assertEqual(dsExports.isInsecureApiBaseUrl('https://api.example.com'), false, 'https 不应标记');
  assertEqual(dsExports.isInsecureApiBaseUrl('http://localhost:8000'), false, '本机开发地址不标记');
  assertEqual(dsExports.isInsecureApiBaseUrl('http://127.0.0.1:8000'), false, '127.0.0.1 不标记');
});

test('background 不追踪扩展自身页面', () => {
  delete chrome.storage.local._data._activeTab;
  bgContext.startTrackingTab({ id: 2, url: 'chrome-extension://abcdef/popup.html', title: 'popup' });
  assertEqual(chrome.storage.local._data._activeTab, undefined, '扩展页面不应被追踪');
});

test('background 正常追踪普通网页', () => {
  delete chrome.storage.local._data._activeTab;
  bgContext.startTrackingTab({ id: 3, url: 'https://github.com', title: 'GitHub' });
  assert(chrome.storage.local._data._activeTab, '普通网页应被追踪');
  assertEqual(chrome.storage.local._data._activeTab.url, 'https://github.com', '应记录 URL');
});

test('background 切换到不可追踪页面会清除旧活跃标签', () => {
  chrome.storage.local._data = {};
  bgContext.startTrackingTab({ id: 3, url: 'https://github.com', title: 'GitHub' });
  assert(chrome.storage.local._data._activeTab, '普通网页应被追踪');
  bgContext.startTrackingTab({ id: 4, url: 'chrome://extensions', title: 'Extensions' });
  assertEqual(chrome.storage.local._data._activeTab, undefined, '切换到浏览器内部页应清除旧活动标签');
});

// ==================== 上架合规：标签页 URL 判定 ====================
console.log('\n=== Compliance: Trackable Tab URL ===');

test('isTrackableTabUrl() 只允许 http/https/file 页面', () => {
  assertEqual(dpExports.isTrackableTabUrl('https://github.com'), true, 'https 应可追踪');
  assertEqual(dpExports.isTrackableTabUrl('http://example.com'), true, 'http 应可追踪');
  assertEqual(dpExports.isTrackableTabUrl('file:///tmp/a.html'), true, 'file 应可追踪');
});

test('isTrackableTabUrl() 过滤扩展自身与浏览器内部页面', () => {
  assertEqual(dpExports.isTrackableTabUrl('chrome-extension://abc/popup.html'), false, '扩展页面不可追踪');
  assertEqual(dpExports.isTrackableTabUrl('chrome://extensions'), false, 'chrome:// 不可追踪');
  assertEqual(dpExports.isTrackableTabUrl('devtools://devtools/bundled/inspector.html'), false, 'devtools 不可追踪');
  assertEqual(dpExports.isTrackableTabUrl('about:blank'), false, 'about: 不可追踪');
  assertEqual(dpExports.isTrackableTabUrl('view-source:https://a.com'), false, 'view-source 不可追踪');
  assertEqual(dpExports.isTrackableTabUrl(''), false, '空 URL 不可追踪');
  assertEqual(dpExports.isTrackableTabUrl(null), false, 'null 不可追踪');
  assertEqual(dpExports.isTrackableTabUrl('not-a-url'), false, '非法 URL 不可追踪');
});

// ==================== 连接诊断 ====================
console.log('\n=== Connection Diagnosis ===');

// 异步测试收集器（在文件末尾统一 await 后再输出汇总）
function asyncTest(name, fn) { _asyncTests.push({ name, fn }); }

test('buildDiagnosis() 返回结构化结果且未知 code 回退 UNKNOWN', () => {
  const d = dsExports.buildDiagnosis('PORT_UNREACHABLE', { endpoint: 'http://x:8000/health', latencyMs: 12 });
  assertEqual(d.ok, false, '非 OK 必须 ok=false');
  assertEqual(d.code, 'PORT_UNREACHABLE', 'code 应保留');
  assert(d.title && d.detail && d.suggestion, '必须带中文标题/细节/建议');
  assertEqual(d.latencyMs, 12, '覆盖字段应生效');
  assertEqual(dsExports.buildDiagnosis('NOT_A_REAL_CODE').code, 'UNKNOWN', '未知 code 应回退');
  assertEqual(dsExports.buildDiagnosis('OK').ok, true, 'OK 时 ok=true');
});

test('classifyHttpStatus() 区分 401/403/404/429/5xx 与正常响应', () => {
  assertEqual(dsExports.classifyHttpStatus(200).code, 'OK', '200 应为 OK');
  assertEqual(dsExports.classifyHttpStatus(401).code, 'AUTH_FAILED', '401 应为鉴权问题');
  assertEqual(dsExports.classifyHttpStatus(403, 'forbidden').code, 'AUTH_FAILED', '普通 403 归为鉴权问题');
  assertEqual(dsExports.classifyHttpStatus(403, '检测到明文 HTTP 传输，必须通过 HTTPS').code, 'HTTPS_REQUIRED', '提到 HTTPS/明文的 403 应为 HTTPS 不匹配');
  assertEqual(dsExports.classifyHttpStatus(404).code, 'NOT_FOUND', '404 应为接口不存在');
  assertEqual(dsExports.classifyHttpStatus(429).code, 'RATE_LIMITED', '429 应为限流');
  assertEqual(dsExports.classifyHttpStatus(500).code, 'SERVER_ERROR', '500 应为服务端错误');
  assertEqual(dsExports.classifyHttpStatus(503, '{"database":"error"}').code, 'SERVER_ERROR', '健康检查 503 应为服务端错误');
  assertEqual(dsExports.classifyHttpStatus(422).code, 'BAD_REQUEST', '422 应为请求格式问题');
});

test('classifyFetchError() 区分超时/离线/证书/DNS/端口不通', () => {
  const abort = Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
  assertEqual(dsExports.classifyFetchError(abort).code, 'TIMEOUT', 'AbortError 应为超时');
  assertEqual(dsExports.classifyFetchError(new TypeError('Failed to fetch'), { online: false }).code, 'OFFLINE', '离线时应为 OFFLINE');
  assertEqual(dsExports.classifyFetchError(new TypeError('Failed to fetch')).code, 'PORT_UNREACHABLE', '默认应归为端口不通');
  assertEqual(dsExports.classifyFetchError(new Error('ERR_CERT_AUTHORITY_INVALID')).code, 'TLS_ERROR', '证书错误应识别');
  assertEqual(dsExports.classifyFetchError(new Error('getaddrinfo ENOTFOUND api.example.com')).code, 'DNS_FAILED', 'DNS 失败应识别');
});

test('classifyErrorMessage() 从同步错误文案推断原因', () => {
  assertEqual(dsExports.classifyErrorMessage('上传失败: 401 - unauthorized').code, 'AUTH_FAILED', '401 文案应归为鉴权');
  assertEqual(dsExports.classifyErrorMessage('上传失败: 500 - boom').code, 'SERVER_ERROR', '500 文案应归为服务端错误');
  assertEqual(dsExports.classifyErrorMessage('Failed to fetch').code, 'PORT_UNREACHABLE', 'Failed to fetch 应归为端口不通');
  assertEqual(dsExports.classifyErrorMessage('The operation timed out').code, 'TIMEOUT', '超时文案应识别');
  assertEqual(dsExports.classifyErrorMessage('某种没见过的错误').code, 'UNKNOWN', '无法判断时回退 UNKNOWN');
});

test('describeSyncFailure() 明确告知本地数据完好', () => {
  const info = dsExports.describeSyncFailure(new Error('上传失败: 500 - boom'));
  assertEqual(info.localDataIntact, true, '必须标记本地数据完好');
  assert(info.message.includes('本地数据完好'), '文案必须说明本地数据完好');
  assertEqual(info.diagnosis.code, 'SERVER_ERROR', '应附带诊断结果');
});

test('formatDiagnosisText()/renderDiagnosisHtml() 输出安全文本', () => {
  const diag = dsExports.buildDiagnosis('PORT_UNREACHABLE', { endpoint: 'http://x:8000/health', raw: '<img src=x onerror=alert(1)>' });
  const text = dsExports.formatDiagnosisText(diag);
  assert(text.includes('无法连接到服务器'), '文本应含标题');
  assert(text.includes('怎么修'), '文本应含修复建议');
  const html = dsExports.renderDiagnosisHtml(diag);
  assert(!html.includes('<img'), '原始字段中的标签必须被转义，不能形成真实元素');
  assert(html.includes('&lt;img'), '应使用 escapeHtml 转义');
  assertEqual(dsExports.renderDiagnosisHtml(null), '', '空诊断返回空串');
});

test('computeBackoffDelay() 指数增长且有上限与抖动', () => {
  assertEqual(dsExports.computeBackoffDelay(0, { jitter: 0 }), dsExports.AUTO_SYNC_BACKOFF_BASE_MS, '首次失败使用基础间隔');
  assertEqual(dsExports.computeBackoffDelay(2, { jitter: 0 }), dsExports.AUTO_SYNC_BACKOFF_BASE_MS * 4, '应指数增长');
  assertEqual(dsExports.computeBackoffDelay(50, { jitter: 0 }), dsExports.AUTO_SYNC_BACKOFF_MAX_MS, '应封顶');
  const low = dsExports.computeBackoffDelay(3, { jitter: 0.2, random: 0 });
  const high = dsExports.computeBackoffDelay(3, { jitter: 0.2, random: 1 });
  assert(low < high, '抖动应产生区间');
  assert(high <= dsExports.AUTO_SYNC_BACKOFF_MAX_MS, '抖动后仍不超过上限');
  assert(low >= 1000, '不低于 1 秒');
});

asyncTest('diagnoseConnection() 健康检查通过时返回 OK', async () => {
  const diag = await dsExports.diagnoseConnection('https://example.test:8000', {
    fetchImpl: async () => ({ status: 200, ok: true, text: async () => '{"status":"ok"}' })
  });
  assertEqual(diag.ok, true, '健康检查通过应为 OK');
  assertEqual(diag.code, 'OK', 'code 应为 OK');
  assertEqual(diag.endpoint, 'https://example.test:8000/health', '应探测 /health');
});

asyncTest('diagnoseConnection() 区分端口不通与跨域被拒', async () => {
  const portClosed = await dsExports.diagnoseConnection('https://example.test:8000', {
    fetchImpl: async (_url, init) => {
      if (init && init.mode === 'no-cors') throw new TypeError('Failed to fetch');
      throw new TypeError('Failed to fetch');
    }
  });
  assertEqual(portClosed.code, 'PORT_UNREACHABLE', '两次都失败应判定端口不通');
  assert(portClosed.suggestion.includes('安全组') || portClosed.suggestion.includes('防火墙'), '建议应提到防火墙/安全组');

  const cors = await dsExports.diagnoseConnection('https://example.test:8000', {
    fetchImpl: async (_url, init) => {
      if (init && init.mode === 'no-cors') return { status: 0, type: 'opaque' };
      throw new TypeError('Failed to fetch');
    }
  });
  assertEqual(cors.code, 'CORS_BLOCKED', 'no-cors 可达应判定跨域被拒');
  assert(cors.suggestion.includes('ALLOWED_EXTENSION_IDS'), '建议应提到扩展 ID 白名单');
});

asyncTest('diagnoseConnection() 识别超时、离线与 HTTP 错误', async () => {
  const timeout = await dsExports.diagnoseConnection('https://example.test:8000', {
    fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }
  });
  assertEqual(timeout.code, 'TIMEOUT', 'AbortError 应判定超时');

  const offline = await dsExports.diagnoseConnection('https://example.test:8000', {
    online: false,
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); }
  });
  assertEqual(offline.code, 'OFFLINE', '离线应判定 OFFLINE');

  const serverError = await dsExports.diagnoseConnection('https://example.test:8000', {
    fetchImpl: async () => ({ status: 503, ok: false, text: async () => '{"database":"error"}' })
  });
  assertEqual(serverError.code, 'SERVER_ERROR', '503 应判定服务端错误');
  assertEqual(serverError.ok, false, '服务端错误时 ok=false');

  const badUrl = await dsExports.diagnoseConnection('ftp://example.test');
  assertEqual(badUrl.code, 'INVALID_URL', '非 http(s) 协议应判定地址无效');
});

asyncTest('自动同步退避：失败后拉长间隔、成功后清零', async () => {
  await dsExports.clearAutoSyncFailure();
  assertEqual(await dsExports.shouldAutoSyncNow(), true, '初始应允许同步');
  const first = await dsExports.recordAutoSyncFailure(1000);
  assertEqual(first.attempt, 1, '失败次数应递增');
  const base = dsExports.AUTO_SYNC_BACKOFF_BASE_MS;
  assert(first.delayMs >= base * 0.8 && first.delayMs <= base * 1.2, '首次失败应在基础间隔 ±20% 抖动区间内');
  assertEqual(await dsExports.shouldAutoSyncNow(1500), false, '退避窗口内不应同步');
  assertEqual(await dsExports.shouldAutoSyncNow(first.nextRetryAt + 1), true, '退避窗口结束后应允许同步');
  const second = await dsExports.recordAutoSyncFailure(1000);
  assertEqual(second.attempt, 2, '失败次数应继续递增');
  await dsExports.clearAutoSyncFailure();
  assertEqual(await dsExports.shouldAutoSyncNow(1000), true, '清零后立即允许同步');
});

// ==================== 数据可靠性：完整性 / 备份 / 恢复 ====================
console.log('\n=== 数据完整性 ===');

test('estimateUtf8Bytes() 正确计算 ASCII / 中文 / Emoji 字节数', () => {
  assertEqual(dpContext.estimateUtf8Bytes('abc'), 3, 'ASCII 每字符 1 字节');
  assertEqual(dpContext.estimateUtf8Bytes('中文'), 6, '中文每字符 3 字节');
  assertEqual(dpContext.estimateUtf8Bytes('😀'), 4, '代理对应计 4 字节');
  assertEqual(dpContext.estimateUtf8Bytes(''), 0, '空串为 0');
  assertEqual(dpContext.estimateUtf8Bytes(null), 0, '非字符串安全返回 0');
});

test('sanitizeBrowsingRecords() 隔离损坏记录并修复缺失字段', () => {
  const result = dpContext.sanitizeBrowsingRecords([
    { url: 'https://a.com', visitTime: 1700000000000, duration: 10, domain: 'a.com', category: 'tools', date: '2023-11-14', title: 'A' },
    null,
    { title: 'no url', visitTime: 1700000000000 },
    { url: 'https://b.com', visitTime: 'abc' },
    { url: 'https://c.com', visitTime: 1700000000000 } // 缺 date/domain/category/title/duration
  ]);
  assertEqual(result.corrupted, false, '数组输入不应标记 corrupted');
  assertEqual(result.dropped, 3, '应隔离 3 条无效记录');
  assertEqual(result.records.length, 2, '应保留 2 条有效记录');
  assertEqual(result.repaired, 1, '只有缺字段那条被修复');
  assert(result.reasons.not_object === 1, '应记录 not_object 原因');
  assert(result.reasons.missing_url === 1, '应记录 missing_url 原因');
  assert(result.reasons.invalid_visitTime === 1, '应记录 invalid_visitTime 原因');
  const fixed = result.records[1];
  assertEqual(fixed.category, 'other', '缺失分类应补 other');
  assertEqual(fixed.domain, 'c.com', '缺失域名应从 URL 提取');
  assertEqual(fixed.duration, 0, '缺失时长应补 0');
  assertEqual(fixed.title, '', '缺失标题应补空串');
  assert(/^\d{4}-\d{2}-\d{2}$/.test(fixed.date), '缺失日期应按 visitTime 补齐');
});

test('sanitizeBrowsingRecords() 对非数组输入标记 corrupted 且不抛错', () => {
  const result = dpContext.sanitizeBrowsingRecords({ nope: true });
  assertEqual(result.corrupted, true, '非数组应标记 corrupted');
  assertEqual(result.records.length, 0, '不应产出记录');
  assertEqual(dpContext.sanitizeBrowsingRecords(undefined).corrupted, true, 'undefined 也应安全');
});

test('sanitizeBrowsingRecords() 不修改原始对象', () => {
  const raw = { url: 'https://a.com', visitTime: 1700000000000 };
  dpContext.sanitizeBrowsingRecords([raw]);
  assert(raw.category === undefined, '原始记录不应被就地修改');
});

test('computeRecordsChecksum() 对内容敏感且顺序敏感', () => {
  const a = [{ url: 'https://a.com', visitTime: 1, duration: 5 }];
  const b = [{ url: 'https://a.com', visitTime: 1, duration: 6 }];
  const two = [
    { url: 'https://a.com', visitTime: 1, duration: 5 },
    { url: 'https://b.com', visitTime: 2, duration: 5 }
  ];
  assertEqual(dpContext.computeRecordsChecksum(a), dpContext.computeRecordsChecksum([{ ...a[0] }]), '相同内容校验和一致');
  assert(dpContext.computeRecordsChecksum(a) !== dpContext.computeRecordsChecksum(b), '时长变化应改变校验和');
  assert(dpContext.computeRecordsChecksum(two) !== dpContext.computeRecordsChecksum([...two].reverse()), '顺序变化应改变校验和');
  assertEqual(dpContext.computeRecordsChecksum(a), dpContext.computeRecordsChecksum([{ u: 'https://a.com', v: 1, s: 5 }]), '压缩键名与完整键名应算出同一校验和');
  assertEqual(dpContext.computeRecordsChecksum([]), dpContext.computeRecordsChecksum(null), '空与非数组一致');
});

console.log('\n=== 备份快照 ===');

test('packRecordsForBackup() / unpackRecordsFromBackup() 完整往返', () => {
  const records = [
    { url: 'https://a.com/x', title: '标题', domain: 'a.com', category: 'coding', visitTime: 1700000000000, duration: 42, date: '2023-11-14' }
  ];
  const packed = dpContext.packRecordsForBackup(records);
  assert(packed[0].u === 'https://a.com/x' && packed[0].v === 1700000000000, '应使用短键名');
  assertDeepEqual(dpContext.unpackRecordsFromBackup(packed), records, '往返后字段应完全一致');
});

test('buildBackupSnapshot() + verifyBackupSnapshot() 校验通过并还原', () => {
  const records = [
    { url: 'https://a.com', title: 'A', domain: 'a.com', category: 'tools', visitTime: 1700000000000, duration: 10, date: '2023-11-14' },
    { url: 'https://b.com', title: 'B', domain: 'b.com', category: 'other', visitTime: 1700000001000, duration: 0, date: '2023-11-14' }
  ];
  const snapshot = dpContext.buildBackupSnapshot(records, 12345);
  assertEqual(snapshot.version, 1, '快照版本应为 1');
  assertEqual(snapshot.createdAt, 12345, '应记录创建时间');
  assertEqual(snapshot.count, 2, '应记录条数');
  assert(snapshot.bytes > 0, '应记录体积');
  assertEqual(snapshot.checksum.length, 8, '校验和应为 8 位十六进制');

  const verified = dpContext.verifyBackupSnapshot(snapshot);
  assertEqual(verified.ok, true, '未被篡改的快照应校验通过');
  assertEqual(verified.count, 2, '应还原 2 条');
  assertDeepEqual(verified.records, records, '还原记录应与原始一致');
});

test('verifyBackupSnapshot() 识别篡改与结构损坏', () => {
  const snapshot = dpContext.buildBackupSnapshot([{ url: 'https://a.com', visitTime: 1, duration: 10, date: '2023-11-14' }], 1);
  const tampered = { ...snapshot, records: [{ u: 'https://evil.com', v: 1, s: 10, dt: '2023-11-14' }] };
  assertEqual(dpContext.verifyBackupSnapshot(tampered).ok, false, '篡改内容应校验失败');
  assertEqual(dpContext.verifyBackupSnapshot(tampered).reason, 'checksum_mismatch', '应报告校验和不匹配');
  assertEqual(dpContext.verifyBackupSnapshot(null).reason, 'not_object', 'null 应报 not_object');
  assertEqual(dpContext.verifyBackupSnapshot({ checksum: 'x' }).reason, 'records_not_array', '缺 records 应报 records_not_array');
  assertEqual(dpContext.verifyBackupSnapshot({ records: [] }).reason, 'missing_checksum', '缺校验和应报 missing_checksum');
  assertEqual(dpContext.verifyBackupSnapshot(null).records.length, 0, '失败时不应产出记录');
});

test('shouldCreateBackup() 按防抖与变化量阈值决策', () => {
  const now = 1_000_000_000;
  assertEqual(dpContext.shouldCreateBackup({ hasBackup: false, currentCount: 10 }, now).reason, 'no_backup', '无备份时应立即备份');
  assertEqual(dpContext.shouldCreateBackup({ hasBackup: true, currentCount: 0 }, now).should, false, '无数据时不应备份');
  const notDue = dpContext.shouldCreateBackup({ hasBackup: true, lastBackupAt: now - 1000, lastBackupCount: 100, currentCount: 120 }, now);
  assertEqual(notDue.should, false, '间隔不足且变化量不足时应跳过');
  assertEqual(notDue.reason, 'not_due', '原因应为 not_due');
  const byChange = dpContext.shouldCreateBackup({ hasBackup: true, lastBackupAt: now - 1000, lastBackupCount: 100, currentCount: 100 + dpContext.BACKUP_CHANGE_THRESHOLD }, now);
  assertEqual(byChange.should, true, '变化量达到阈值应备份');
  assertEqual(byChange.reason, 'change_threshold', '原因应为 change_threshold');
  const byInterval = dpContext.shouldCreateBackup({ hasBackup: true, lastBackupAt: now - dpContext.BACKUP_MIN_INTERVAL_MS, lastBackupCount: 100, currentCount: 101 }, now);
  assertEqual(byInterval.should, true, '超过最小间隔应备份');
  assertEqual(byInterval.reason, 'interval', '原因应为 interval');
});

test('planBackupRetention() 保留最近 N 份且不超预算', () => {
  const mk = (createdAt, bytes) => ({ createdAt, bytes, count: 1, checksum: 'x', records: [] });
  const list = [mk(1, 100), mk(2, 100), mk(3, 100), mk(4, 100)];
  const plan = dpContext.planBackupRetention(list, 3, 10000);
  assertEqual(plan.keep.length, 3, '应保留 3 份');
  assertEqual(plan.keep[0].createdAt, 4, '应保留最新的');
  assertEqual(plan.drop.length, 1, '应淘汰 1 份最旧');
  assertEqual(plan.drop[0].createdAt, 1, '淘汰的应是最旧那份');

  const tight = dpContext.planBackupRetention(list, 3, 250);
  assertEqual(tight.keep.length, 2, '预算不足时只保留能放下的份数');
  assert(tight.totalBytes <= 250, '总字节不得超过预算');

  const single = dpContext.planBackupRetention([mk(9, 999999)], 3, 10);
  assertEqual(single.keep.length, 1, '唯一备份即使超预算也必须保留');
  assertEqual(dpContext.planBackupRetention(null).keep.length, 0, '非数组输入安全返回空');
});

test('computeStorageLevel() 配额水位判定', () => {
  const q = dpContext.STORAGE_QUOTA_BYTES;
  assertEqual(dpContext.computeStorageLevel(0, q), 'ok', '空存储为 ok');
  assertEqual(dpContext.computeStorageLevel(q * 0.8, q), 'warning', '80% 应为 warning');
  assertEqual(dpContext.computeStorageLevel(q * 0.95, q), 'critical', '95% 应为 critical');
  assertEqual(dpContext.computeStorageLevel(q * 0.5), 'ok', '默认配额应为 10MB');
});

test('mergeBrowsingRecords() 只增不减并按 url+visitTime 去重', () => {
  const existing = [{ url: 'https://a.com', visitTime: 1, duration: 5 }];
  const incoming = [
    { url: 'https://a.com', visitTime: 1, duration: 999 }, // 重复
    { url: 'https://b.com', visitTime: 2, duration: 7 }
  ];
  const merged = dpContext.mergeBrowsingRecords(existing, incoming);
  assertEqual(merged.added, 1, '应新增 1 条');
  assertEqual(merged.skipped, 1, '应跳过 1 条重复');
  assertEqual(merged.records.length, 2, '合并后共 2 条');
  assertEqual(merged.records[0].duration, 5, '已有记录必须保持原值（不被覆盖）');
  assertEqual(dpContext.mergeBrowsingRecords(null, null).records.length, 0, '非数组输入安全');
});

asyncTest('background: 写入丢失会记账并可从备份恢复', async () => {
  const local = chrome.storage.local;
  local._data = {};
  const records = [
    { url: 'https://a.com', title: 'A', domain: 'a.com', category: 'tools', visitTime: 1700000000000, duration: 10, date: '2023-11-14' },
    { url: 'https://b.com', title: 'B', domain: 'b.com', category: 'other', visitTime: 1700000001000, duration: 20, date: '2023-11-14' }
  ];

  // 1) 备份
  await local.set({ browsingData: records });
  const created = await bgSandbox.createBackup('test', { force: true });
  assertEqual(created.ok, true, '应成功创建备份');
  assertEqual(created.count, 2, '备份应含 2 条');
  assert(Array.isArray(local._data.browsingDataBackup), '应写入 browsingDataBackup 键');
  assertEqual(local._data.browsingDataBackup.length, 1, '应保留 1 份快照');

  // 2) 防抖：未到阈值不应重复备份
  const skipped = await bgSandbox.createBackup('test');
  assertEqual(skipped.skipped, true, '未到阈值应跳过备份');

  // 3) 主数据损坏 → 自动恢复
  await local.set({ browsingData: { broken: true } });
  const check = await bgSandbox.ensureDataIntegrity('test');
  assertEqual(check.action, 'restored', '结构损坏应触发自动恢复');
  assertEqual(local._data.browsingData.length, 2, '恢复后应找回 2 条记录');

  // 4) 数据丢失记账
  await bgSandbox.recordDataLoss(7, 'storage_quota');
  assertEqual(local._data.dataHealth.lostRecords, 7, '应累计丢失条数');
  assertEqual(local._data.dataHealth.lossReason, 'storage_quota', '应记录丢失原因');

  // 5) 健康状态可查询
  const health = await bgSandbox.getDataHealth();
  assertEqual(health.ok, true, '健康状态应可查询');
  assertEqual(health.recordCount, 2, '应报告记录总数');
  assertEqual(health.lostRecords, 7, '应报告丢失条数');
  assertEqual(health.backupCount, 1, '应报告备份份数');
  assertEqual(health.invalidBackups, 0, '备份应全部有效');
  assertEqual(health.hasIssue, true, '有丢失时应标记异常');
});

asyncTest('background: 手动恢复为合并式，不覆盖已有数据', async () => {
  const local = chrome.storage.local;
  local._data = {};
  await local.set({ browsingData: [{ url: 'https://a.com', visitTime: 1, duration: 5, date: '2023-11-14', domain: 'a.com', category: 'tools' }] });
  await bgSandbox.createBackup('test', { force: true });

  // 备份之后新增一条记录，再执行恢复
  const current = local._data.browsingData.concat([{ url: 'https://new.com', visitTime: 2, duration: 9, date: '2023-11-14', domain: 'new.com', category: 'other' }]);
  await local.set({ browsingData: current });

  const restored = await bgSandbox.restoreFromBackup({ reason: 'test' });
  assertEqual(restored.ok, true, '恢复应成功');
  assertEqual(restored.added, 0, '备份内容已存在，不应新增');
  assertEqual(local._data.browsingData.length, 2, '已有数据不得被覆盖或减少');
  assertEqual(local._data.browsingData[1].url, 'https://new.com', '备份之后的新记录必须保留');
});

asyncTest('background: 空数据只告警不自动恢复', async () => {
  const local = chrome.storage.local;
  local._data = {};
  await local.set({ browsingData: [{ url: 'https://a.com', visitTime: 1, duration: 5, date: '2023-11-14', domain: 'a.com', category: 'tools' }] });
  await bgSandbox.createBackup('test', { force: true });
  await local.set({ browsingData: [] });
  const check = await bgSandbox.ensureDataIntegrity('test');
  assertEqual(check.action, 'empty_with_backup', '空数据应只标记待恢复');
  assertEqual(local._data.browsingData.length, 0, '不应擅自写回数据');
  assertEqual(local._data.dataHealth.restoreAvailable, true, '应标记可恢复');
});

asyncTest('DataSync.syncLocalData() 正常构建域名与分类', async () => {
  const previousData = chrome.storage.local._data;
  const originalUpload = dsExports.DataSync.prototype.uploadData;
  const originalPull = dsExports.DataSync.prototype.pullFromServer;
  let uploaded = null;
  dsExports.DataSync.prototype.uploadData = async function(records) {
    uploaded = records;
    return { success: true, message: 'ok' };
  };
  dsExports.DataSync.prototype.pullFromServer = async function() {};
  try {
    chrome.storage.local._data = {
      apiBaseUrl: 'http://localhost:9999', syncConsentBase: 'http://localhost:9999', authToken: 'fixture',
      browsingData: [
        { url: 'https://www.github.com/owner/repo', title: 'Repo', visitTime: Date.now(), duration: 30, category: 'entertainment' },
        { url: 'note://quick-note', title: '记得买牛奶', domain: 'note', category: 'note', visitTime: Date.now(), duration: 0, isNote: true }
      ],
      classificationOverrides: {}
    };
    const ds = new dsExports.DataSync('http://localhost:9999');
    const result = await ds.syncLocalData();
    assertEqual(result.success, true, '同步应成功');
    assertEqual(uploaded.length, 1, '只上传网页，不上传笔记');
    assertEqual(uploaded[0].domain, 'github.com', '同步时域名应归一化');
    assertEqual(uploaded[0].category, 'coding', '同步时应按最新规则重新分类，而非沿用旧 category');
  } finally {
    dsExports.DataSync.prototype.uploadData = originalUpload;
    dsExports.DataSync.prototype.pullFromServer = originalPull;
    chrome.storage.local._data = previousData;
  }
});

asyncTest('background 重启恢复最多补记 30 分钟并继续追踪', async () => {
  const local = chrome.storage.local;
  const previousData = local._data;
  const oldTabs = chrome.tabs;
  const oldWindows = chrome.windows;
  local._data = {};
  try {
    const oldStart = Date.now() - 3 * 60 * 60 * 1000;
    const saved = { tabId: 5, url: 'https://example.com/a', title: 'A', startTime: oldStart };
    local._data._activeTab = saved;
    chrome.tabs = {
      get: async () => ({ id: 5, url: 'https://example.com/a', title: 'A', active: true, windowId: 1 }),
      query: async () => []
    };
    chrome.windows = {
      get: async () => ({ id: 1, focused: true }),
      getLastFocused: async () => ({ id: 1, focused: true })
    };
    await bgContext.recoverActiveTab({ ...saved });
    await new Promise(resolve => setTimeout(resolve, 120));
    const records = local._data.browsingData || [];
    const restored = records.reduce((sum, r) => sum + r.duration, 0);
    assertEqual(restored, 1800, '恢复最多补记 30 分钟');
    assert(local._data._activeTab && local._data._activeTab.startTime > oldStart, '恢复后从当前时间重新计时');
  } finally {
    chrome.tabs = oldTabs;
    chrome.windows = oldWindows;
    local._data = previousData;
  }
});

asyncTest('background 清理旧数据期间的新写入不会被旧快照覆盖', async () => {
  const local = chrome.storage.local;
  const previousData = local._data;
  const previousCreateBackup = bgSandbox.createBackup;
  const oldVisitTime = Date.now() - 30 * 24 * 60 * 60 * 1000;
  local._data = {
    dataRetentionDays: 7,
    browsingData: [{
      url: 'https://old.example/page', title: 'Old', domain: 'old.example',
      category: 'other', visitTime: oldVisitTime, duration: 10, date: _toLocalDate(oldVisitTime)
    }]
  };
  // 模拟 createBackup 在清理持有锁时耗时，让新记录在此期间进入待写入缓冲。
  bgSandbox.createBackup = async () => {
    await new Promise(resolve => setTimeout(resolve, 120));
    return { ok: true };
  };
  try {
    const cleaning = bgContext.cleanOldData();
    await new Promise(resolve => setTimeout(resolve, 20));
    const now = Date.now();
    await bgContext.addBrowsingRecord({
      url: 'https://new.example/page', title: 'New', domain: 'new.example',
      category: 'other', visitTime: now, duration: 10, date: _toLocalDate(now)
    });
    await cleaning;
    await new Promise(resolve => setTimeout(resolve, 160));
    const rows = local._data.browsingData || [];
    assertEqual(rows.length, 1, '清理后应保留清理期间的新记录');
    assertEqual(rows[0].url, 'https://new.example/page', '新记录不能被旧快照覆盖');
    assert(!rows.some(r => r.url === 'https://old.example/page'), '旧记录应被清理');
  } finally {
    bgSandbox.createBackup = previousCreateBackup;
    local._data = previousData;
  }
});

test('跨小时按实际秒数拆分，访问次数只计一次', () => {
  const data = [{ visitTime: new Date(2026, 4, 3, 10, 59, 50).getTime(), duration: 80 }];
  const hours = new dpContext.StatisticsAnalyzer(data).getHourlyDistribution();
  assertEqual(hours[10].duration, 10, '前十秒');
  assertEqual(hours[11].duration, 70, '后七十秒');
  assertEqual(hours.reduce((n, h) => n + h.visits, 0), 1, '不重复计数');
});

asyncTest('前台计时：窗口、同页加载、SPA、空闲、关闭与快速重访', async () => {
  const local = chrome.storage.local;
  const before = local._data;
  const events = {};
  const listen = name => ({ addListener(fn) { events[name] = fn; } });
  const tab = { id: 41, windowId: 7, active: true, url: 'https://example.test/a', title: 'A' };
  const origin = new Date(2026, 3, 4, 12).getTime();
  let now = origin;
  const fake = {
    ...chrome,
    tabs: { ...chrome.tabs, get: async () => tab, query: async () => [tab],
      onActivated: listen('activate'), onUpdated: listen('update'), onRemoved: listen('close') },
    windows: { ...chrome.windows, WINDOW_ID_NONE: -1, onFocusChanged: listen('focus'),
      get: async id => ({ id, focused: id === 7 }), getLastFocused: async () => ({ id: 7, focused: true }) },
    idle: { queryState: async () => 'active', onStateChanged: listen('idle') }
  };
  const sandbox = { ...bgSandbox, chrome: fake, Date: class extends Date { static now() { return now; } } };
  local._data = { minVisitDurationSeconds: 1, browsingData: [], dataHealth: { lastIntegrityCheckAt: now } };
  try {
    vm.createContext(sandbox);
    vm.runInContext(bgCode, sandbox);
    await vm.runInContext('trackingQueue', sandbox);
    const event = (seconds, fn, ...args) => { now = origin + seconds * 1000; return events[fn](...args); };
    await event(1, 'update', 41, { status: 'complete' }, { ...tab, title: 'Fresh' });
    await event(2, 'update', 88, { status: 'complete' }, { ...tab, id: 88, windowId: 8 });
    const change = event(3, 'update', 41, { url: 'https://example.test/b' }, { ...tab, url: 'https://example.test/b' });
    const back = event(4, 'update', 41, { url: tab.url }, tab);
    await Promise.all([change, back]);
    await event(7, 'idle', 'idle');
    await event(13, 'update', 41, { status: 'complete' }, tab);
    await event(21, 'idle', 'active');
    await event(23, 'focus', -1);
    await event(29, 'focus', 7);
    await event(33, 'close', 41);
    await sandbox.flushPendingRecords();
    assertEqual(local._data.browsingData.map(x => x.duration).join(','), '3,1,3,2,4', '只计前台，使用事件时间');
    assertEqual(local._data.browsingData[0].title, 'Fresh', '完成加载仅刷新标题');
    assertEqual(local._data._activeTab, undefined, '已关闭标签结束计时');
  } finally {
    local._data = before;
  }
});

test('分类回归：混合平台、子域名、路径边界、品牌及中英文课程', () => {
  const classifier = new dpExports.WebsiteClassifier();
  for (const [url, title, category] of require('./classification-cases.json')) {
    assertEqual(classifier.classify('', title, 'https://' + url), category, title);
  }
  const custom = new dpExports.WebsiteClassifier({ 'example.org': 'social', 'docs.example.org': 'learning' });
  assertEqual(custom.classify('docs.example.org'), 'learning', '子域名优先');
  assertEqual(custom.classify('example.org'), 'social', '主域名规则仍可用');
});

test('单次分类清洗保留原记录，七天范围只含今天及前六天', () => {
  const now = new Date(2026, 5, 8, 12).getTime();
  const rows = [1, 2, 8, 9].map(day => ({ url: 'https://example.org', visitTime: new Date(2026,5,day).getTime(), duration: 15 }));
  const visits = new dpExports.WebsiteClassifier().classifyVisits([...rows, { ...rows[1], duration: -1 }, null]);
  assertEqual(visits.length, 4, '清除负时长');
  assertEqual(dpExports.analysisWindow(visits, 7, now).length, 2, '七天不含第八天和未来');
  assertEqual(rows[0].category, undefined, '不修改原记录');
});

test('注意力曲线与小时图在跨午夜时分摊一致', () => {
  const data = [
    { visitTime: new Date(2026, 0, 1, 23, 59, 50).getTime(), duration: 80, category: 'coding' },
    { visitTime: new Date(2026, 0, 2, 0, 59, 40).getTime(), duration: 45, category: 'social' }
  ];
  const hours = new dpContext.LocalAdvancedAnalyzer().analyzeAttention(data).hourlyFocus;
  assertEqual(hours[23].focusDuration, 10, '午夜前十秒');
  assertEqual(hours[0].focusDuration, 70, '午夜后七十秒');
  assertEqual(hours[0].entertainmentDuration, 20, '零点娱乐');
  assertEqual(hours[1].entertainmentDuration, 25, '一点娱乐');
  assertEqual(hours.reduce((sum, h) => sum + h.totalDuration, 0), 125, '总秒数不变');
});

asyncTest('新浏览器会话不补记上次关闭前的活动页，同会话唤醒沿用起点', async () => {
  const original = chrome.storage.local._data;
  const at = Date.now();
  const tab = { id: 8, windowId: 3, active: true, title: 'test', url: 'https://example.test/session' };
  const stored = { tabId: tab.id, windowId: 3, title: tab.title, url: tab.url, startTime: at - 150000 };
  try {
    for (const same of [false, true]) {
      const state = same ? { _activeTab: stored } : {};
      const session = { get: async () => state, set: async v => Object.assign(state, v),
        remove: async k => { delete state[k]; } };
      chrome.storage.local._data = { _activeTab: stored, dataHealth: { lastIntegrityCheckAt: at }, browsingData: [] };
      const fake = { ...chrome, storage: { ...chrome.storage, session },
        tabs: { onActivated: autoStub(), onUpdated: autoStub(), onRemoved: autoStub(), get: async () => tab, query: async () => [tab] },
        windows: { onFocusChanged: autoStub(), get: async () => ({ focused: true }), getLastFocused: async () => ({ id: 3, focused: true }) } };
      const sandbox = vm.createContext({ ...bgSandbox, chrome: fake, Date: class extends Date { static now() { return at; } } });
      vm.runInContext(bgCode, sandbox);
      await vm.runInContext('trackingQueue', sandbox);
      assertEqual(state._activeTab.startTime, same ? stored.startTime : at, '按会话恢复');
      assertEqual(chrome.storage.local._data.browsingData.length, 0, '启动时不重复记账');
    }
  } finally { chrome.storage.local._data = original; }
});

// ==================== Results ====================
(async () => {
for (const t of _asyncTests) {
  try {
    await t.fn();
    passed++;
    console.log(`  ✓ ${t.name}`);
  } catch (e) {
    failed++;
    failures.push({ name: t.name, error: e.message });
    console.log(`  ✗ ${t.name}: ${e.message}`);
  }
}

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failures.length > 0) {
  console.log('\nFailures:');
  failures.forEach(f => console.log(`  - ${f.name}: ${f.error}`));
}
console.log('='.repeat(50));

process.exit(failed > 0 ? 1 : 0);
})();
