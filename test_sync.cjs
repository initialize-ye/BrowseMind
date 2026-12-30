// 测试生产入口的打包产物。所有网络、存储和历史记录均隔离在内存中。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const code = buildSync({
  entryPoints: ['dataSync.js'], write: false, bundle: true, format: 'iife',
  globalName: 'sync', target: 'chrome111'
}).outputFiles[0].text;
const base = 'https://api.example.test/v1';
const bound = { apiBaseUrl: base, syncConsentBase: base, authToken: 'test-token', userId: 'user_test' };
function sandbox(state = {}, handler = () => ({ success: true })) {
  const calls = [];
  const local = {
    async get(keys) {
      return structuredClone(Object.fromEntries([keys].flat().map(k => [k, state[k]])));
    },
    async set(values) { Object.assign(state, structuredClone(values)); },
    async remove(keys) { for (const key of [keys].flat()) delete state[key]; }
  };
  const context = vm.createContext({
    chrome: { storage: { local } }, URL, AbortController, AbortSignal, setTimeout, clearTimeout,
    TextEncoder, crypto: require("node:crypto").webcrypto,
    console: { error() {}, warn() {}, log() {} },
    fetch: async (url, init) => {
      calls.push({ url, init });
      const result = await handler(url, init);
      return result instanceof Response ? result : Response.json(result);
    }
  });
  vm.runInContext(code, context);
  return { ...context.sync, calls, state, client: new context.sync.DataSync(state.apiBaseUrl) };
}

test('新装、老版升级、无令牌、地址变更时不探测也不上传', async () => {
  for (const state of [{}, { apiBaseUrl: base, authToken: 'old', autoSyncEnabled: true },
    { ...bound, authToken: '' }, { ...bound, apiBaseUrl: 'https://new.example.test' }]) {
    const s = sandbox(state);
    assert.equal(await s.client.checkConnection(), false);
    await assert.rejects(s.client.syncLocalData());
    await assert.rejects(s.client.uploadData([]));
    assert.equal(s.calls.length, 0);
  }
});

test('绑定拒绝明文远程、欺骗性主机和内嵌凭据，仅放行 HTTPS 和回环', async () => {
  const s = sandbox({ apiBaseUrl: base, bootstrapToken: 'legacy' }, () => ({ token: 'fresh' }));
  for (const url of ['http://localhost.example.test', 'http://example.test', 'https://a:b@example.test',
    'http://localhost@evil.test', 'https://example.test/?password=x', 'file:///tmp']) {
    await assert.rejects(s.bindAccess(url, 'key', 'user_test'));
  }
  assert.equal(s.calls.length, 0);
  assert.equal(s.safeBase('http://[::1]:8080/'), 'http://[::1]:8080');
  await s.bindAccess(base, 'key', 'user_test');
  assert.equal(s.state.bootstrapToken, undefined);
  assert.equal(s.state.autoSyncEnabled, false);
  assert.equal(s.calls[0].init.redirect, 'error');
  assert.equal(s.state.syncConsentBase, base);
});

test('令牌不能用在其他主机、路径、自动同步或解绑后', async () => {
  const s = sandbox({ ...bound });
  await assert.rejects(s.authFetch('https://api.example.test/api/stats'));
  await assert.rejects(s.authFetch('https://other.example.test/v1/api/stats'));
  await assert.rejects(new s.DataSync(base, true).syncLocalData());
  await s.authFetch(base + '/api/stats');
  Object.assign(s.state, s.disconnected);
  await assert.rejects(s.authFetch(base + '/api/stats'));
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].init.headers['X-Auth-Token'], 'test-token');
  assert.equal(s.calls[0].init.credentials, 'omit');
  assert.equal(s.calls[0].init.redirect, 'error');
});

test('云端设置无法改写服务器、令牌、自动开关和历史记录', async () => {
  const s = sandbox({ ...bound }, () => ({
    updated_at: new Date().toISOString(),
    settings: { apiBaseUrl: 'https://other.example', authToken: 'bad', autoSyncEnabled: true,
      syncConsentBase: 'https://other.example', browsingData: [], analysisDays: 14 }
  }));
  await s.client.syncSettings();
  assert.equal(s.state.analysisDays, 14);
  assert.equal(s.state.apiBaseUrl, base);
  assert.equal(s.state.authToken, bound.authToken);
  assert.equal(s.state.autoSyncEnabled, undefined);
  assert.equal(s.state.browsingData, undefined);
});

test('上传不带凭据、查询串、锚点、本地路径、笔记、通知记录或本机配置', async () => {
  const s = sandbox({ ...bound, notificationHistory: 'private' });
  await s.client.syncSettings();
  const settings = JSON.parse(s.calls.at(-1).init.body);
  for (const key of ['apiBaseUrl','authToken','autoSyncEnabled','notificationHistory','dataRetentionDays'])
    assert.equal(settings[key], undefined);
  await s.client.uploadData([{url:'https://a:b@site.test/page?q=x#secret',extra:'sensitive'},
    {url:'file:///example'}, {url:'note://quick-note'}, {url:'https://site.test',isNote:true}]);
  assert.deepEqual(JSON.parse(s.calls.at(-1).init.body).records, [{url:'https://site.test/page'}]);
});

function browserRows(n) {
  const now = Date.now() - 60000;
  return Array.from({ length: n }, (_, i) => ({
    url: 'https://site.test/' + i + '?private=1', title: 'test', duration: 2, visitTime: now + i
  }));
}
function backend(url) {
  if (url.includes('/api/records/')) return [];
  return { success: true };
}

test('自动同步 501 条拆成两批，增量更新时长、手动完整修复', async () => {
  const s = sandbox({ ...bound, autoSyncEnabled: true, browsingData: browserRows(501) }, backend);
  const auto = new s.DataSync(base, true);
  assert.equal((await auto.syncLocalData()).sent, 501);
  assert.equal((await auto.syncLocalData()).sent, 0);
  s.state.browsingData[500].duration++;
  assert.equal((await auto.syncLocalData()).sent, 1);
  assert.equal((await s.client.syncLocalData()).sent, 501);
  const batches = s.calls.filter(c => c.url.endsWith('/upload')).map(c => JSON.parse(c.init.body).records.length);
  assert.deepEqual(batches, [500, 1, 1, 500, 1]);
});

test('空库可拉取，跨时区使用毫秒值，过期和其他用户的记录不混入', async () => {
  const now = Date.now();
  const row = { url: 'https://site.test/a?q=1', visit_time: '2020-01-01', visit_time_ms: now, duration: 12 };
  const s = sandbox({ ...bound, dataRetentionDays: 1 }, url => url.includes('/records/') ? [
    row, { ...row, visit_time_ms: now - 2 * 86400000 }, { ...row, user_id: 'another', url: 'https://b.test' }
  ] : backend(url));
  assert.equal((await s.client.syncLocalData()).received, 1);
  assert.equal(s.state.browsingData[0].visitTime, now);
  assert.equal(s.state.browsingData[0].url, 'https://site.test/a');
  s.state.browsingData[0].url += '?local=1';
  row.duration = 42;
  assert.equal((await s.client.pullFromServer()).updated, 1);
  assert.equal(s.state.browsingData[0].duration, 42);
  assert.equal(s.state.browsingData[0].url, 'https://site.test/a?local=1');
  assert.equal(s.state.browsingData.length, 1);
});

test('拉取失败、设置失败、未确认上传都不能推进同步时间或摘要', async () => {
  for (const endpoint of ['/records/', '/settings/', '/upload']) {
    const s = sandbox({ ...bound, browsingData: browserRows(1), lastSyncTime: 77 },
      url => url.includes(endpoint) ? (endpoint === '/upload' ? { success: false } : new Response('', { status: 503 })) : backend(url));
    await assert.rejects(s.client.syncLocalData());
    assert.equal(s.state.lastSyncTime, 77);
    assert.equal(s.state.syncSnapshot, undefined);
  }
});

test('批次间关闭自动同步立即阻止后续上传', async () => {
  const s = sandbox({ ...bound, autoSyncEnabled: true, browsingData: browserRows(501) }, url => {
    if (url.endsWith('/upload')) s.state.autoSyncEnabled = false;
    return backend(url);
  });
  await assert.rejects(new s.DataSync(base, true).syncLocalData());
  assert.equal(s.calls.filter(c => c.url.endsWith('/upload')).length, 1);
  assert.equal(s.state.lastSyncTime, undefined);
});

test('云端分析映射时长、专注度与黑洞，不保留会话明细', () => {
  const { normalizeAdvancedAnalysis } = sandbox();
  const actual = normalizeAdvancedAnalysis({
    attention_curve: { focus_score: 72, hourly_focus: [{ hour: 7, score: 100, total_duration: 60 }], peak_hours: [7] },
    blackholes: { total_wasted_time: 90, top_blackholes: [{ domain: 'site.test', visit_count: 4,
      total_duration: 90, blackhole_type: 'long_session', sessions: ['private'] }] }
  });
  assert.equal(actual.attentionCurve.hourlyFocus[0].totalDuration, 60);
  assert.equal(actual.attentionCurve.focusScore, 72);
  assert.equal(actual.blackholes.topBlackholes[0].visitCount, 4);
  assert.equal(actual.blackholes.topBlackholes[0].sessions, undefined);
});

test('限额与正向目标分别判定', () => {
  const { goalStatus } = sandbox();
  const status = (goal_type, progress_percentage) => goalStatus({ goal_type, progress_percentage }).kind;
  assert.equal(status('daily_social', 100), 'warning');
  assert.equal(status('daily_entertainment', 80), 'warning');
  assert.equal(status('daily_coding', 80), 'normal');
  assert.equal(status('daily_learning', 100), 'achieved');
});
