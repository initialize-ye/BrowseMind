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
    chrome: { storage: { local } }, URL, AbortController, setTimeout, clearTimeout,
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
