// 零依赖单测：不联网，覆盖额度口径计算与 fetchGuard 的关键拒绝路径。
// 跑法：npm test
import { guardUrl, resolveGuardedUrl } from './lib/fetchGuard.mjs';
import { parseStatusResponse, mergeStale } from './lib/refreshSnapshot.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
}

console.log('guardUrl 协议与地址黑名单：');
await t('拒绝非 http(s) 协议', async () => {
  assert.equal(guardUrl('file:///etc/passwd').ok, false);
  assert.equal(guardUrl('ftp://example.com').ok, false);
  assert.equal(guardUrl('gopher://x').ok, false);
});
await t('拒绝 localhost 与环回 IP', async () => {
  assert.equal(guardUrl('http://localhost/api').ok, false);
  assert.equal(guardUrl('http://127.0.0.1:3000/api').ok, false);
  assert.equal(guardUrl('http://[::1]/api').ok, false);
});
await t('拒绝私网与保留地址', async () => {
  for (const u of ['http://10.0.0.1/api', 'http://192.168.1.1/api', 'http://172.16.0.1/api', 'http://169.254.169.254/latest/meta-data', 'http://[::ffff:127.0.0.1]/api', 'http://0.0.0.0/api']) {
    assert.equal(guardUrl(u).ok, false, u);
  }
});
await t('放行公网 https', async () => {
  const g = guardUrl('https://example.com/api/status');
  assert.equal(g.ok, true);
});

console.log('resolveGuardedUrl DNS 层防护：');
await t('DNS 解析失败返回错误而非抛出', async () => {
  const g = await resolveGuardedUrl('https://this-domain-definitely-not-exist-xyz123.invalid/api');
  assert.equal(g.ok, false);
});
await t('localhost 即使写成域名也被拒', async () => {
  assert.equal(guardUrl('https://localhost.localdomain/x').ok, true); // 域名形式先放行给 DNS
  const g = await resolveGuardedUrl('http://localhost/');
  assert.equal(g.ok, false);
});

console.log('sites.json 结构断言：');
await t('数据文件可解析且 sites 为数组', async () => {
  const d = JSON.parse(await readFile(`${ROOT}/data/sites.json`, 'utf8'));
  assert.ok(Array.isArray(d.sites));
  assert.ok(d.meta && typeof d.meta.title === 'string');
});
await t('所有站点 id 唯一', async () => {
  const d = JSON.parse(await readFile(`${ROOT}/data/sites.json`, 'utf8'));
  const ids = d.sites.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
});
await t('每个站点都有可生成政策说明的核心字段', async () => {
  const d = JSON.parse(await readFile(`${ROOT}/data/sites.json`, 'utf8'));
  for (const site of d.sites) {
    assert.equal(typeof site.name, 'string', `${site.id}: name`);
    assert.equal(typeof site.subtitle, 'string', `${site.id}: subtitle`);
    assert.ok(Array.isArray(site.highlights) && site.highlights.length > 0, `${site.id}: highlights`);
    assert.ok(Array.isArray(site.caveats) && site.caveats.length > 0, `${site.id}: caveats`);
  }
});

console.log('刷新快照（纯离线数据）：');
function failedSnapshot(checkedAt = '2026-12-09T01:00:00.000Z') {
  return {
    id: 'test-site', checkedAt, online: true, latencyMs: 1, error: null,
    apiOk: false, pricingOk: false, systemName: null, version: null,
    registerOpen: null, passwordRegister: null, checkinEnabled: null,
    loginMethods: [], topupEnabled: null, quotaPerUnit: null, announcements: [],
    models: null, modelsCount: null,
  };
}
const knownSnapshot = {
  ...failedSnapshot('2026-12-09T00:00:00.000Z'),
  apiOk: true, pricingOk: true, version: '1.2.3', registerOpen: false,
  checkinEnabled: true, quotaPerUnit: 0, loginMethods: ['GitHub OAuth'],
  models: [{ name: 'gpt-5', protocols: [], inputPerMTok: 2 }], modelsCount: 1,
};

await t('HTTP 错误、HTML、错误信封和无关 JSON 不能当作状态数据', () => {
  const status = { version: '1.2.3', checkin_enabled: true };
  const responses = [
    { ok: false, status: 404, json: null },
    { ok: false, status: 503, json: { data: status } },
    { ok: true, status: 200, json: null },
    ...['<html>maintenance</html>', [], 1, {}, { error: 'maintenance' },
      { success: false, data: status }, { success: 'true', data: status },
      { data: null }, { data: [] }, { data: { message: 'not found' } },
      { data: { version: 12, checkin_enabled: 'true', quota_per_unit: '500000' } },
    ].map((json) => ({ ok: true, status: 200, json })),
  ];
  for (const response of responses) assert.equal(parseStatusResponse(response), null, JSON.stringify(response));
});

await t('兼容直接状态与 data 信封，保留布尔 false 和数值 0', () => {
  const status = { version: '1.2.3', register_enabled: false, check_in_enabled: false, topup_enabled: false, quota_per_unit: 0, github_oauth: true };
  const direct = parseStatusResponse({ ok: true, json: status });
  const wrapped = parseStatusResponse({ ok: true, json: { success: true, data: status } });
  assert.deepEqual(wrapped, direct);
  assert.equal(direct.version, '1.2.3');
  assert.equal(direct.registerOpen, false);
  assert.equal(direct.checkinEnabled, false);
  assert.equal(direct.topupEnabled, false);
  assert.equal(direct.quotaPerUnit, 0);
  assert.deepEqual(direct.loginMethods, ['GitHub OAuth']);
  assert.equal(parseStatusResponse({ ok: true, json: { checkin_enabled: false } }).checkinEnabled, false);
});

await t('状态接口错误时沿用已有数据，而非刷成空值', () => {
  for (const response of [
    { ok: false, status: 404, json: null },
    { ok: true, status: 200, json: null },
    { ok: true, status: 200, json: { success: false, message: 'maintenance' } },
  ]) {
    const status = parseStatusResponse(response);
    const fresh = { ...failedSnapshot(), ...(status ?? {}), apiOk: status !== null };
    const merged = mergeStale(knownSnapshot, fresh);
    assert.equal(merged.apiOk, false);
    assert.equal(merged.version, '1.2.3');
    assert.equal(merged.checkinEnabled, true);
    assert.equal(merged.dataStale, true);
    assert.ok(merged.staleFields.includes('version'));
  }
});

await t('连续失败保留状态与模型、原始过期时间和准确字段清单', () => {
  const first = mergeStale(knownSnapshot, failedSnapshot());
  const second = mergeStale(first, failedSnapshot('2026-12-10T01:00:00.000Z'));
  assert.equal(second.apiOk, false);
  assert.equal(second.pricingOk, false);
  assert.equal(second.checkedAt, '2026-12-10T01:00:00.000Z');
  assert.equal(second.version, '1.2.3');
  assert.equal(second.registerOpen, false);
  assert.equal(second.quotaPerUnit, 0);
  assert.deepEqual(second.models, knownSnapshot.models);
  assert.equal(second.modelsCount, 1);
  assert.equal(second.staleFrom, first.checkedAt);
  assert.equal(second.dataStale, true);
  assert.deepEqual(second.staleFields, ['version', 'registerOpen', 'checkinEnabled', 'loginMethods', 'quotaPerUnit', 'models']);
  assert.equal(knownSnapshot.dataStale, undefined); // 合并不修改输入。
});

await t('状态与定价独立恢复，不把新数据标为过期', () => {
  const statusFailed = mergeStale(knownSnapshot, { ...failedSnapshot(), pricingOk: true, models: [], modelsCount: 0 });
  assert.deepEqual(statusFailed.models, []);
  assert.equal(statusFailed.modelsCount, 0);
  assert.equal(statusFailed.staleFields.includes('models'), false);
  const pricingFailed = mergeStale(knownSnapshot, { ...failedSnapshot(), apiOk: true, checkinEnabled: false });
  assert.equal(pricingFailed.version, null);
  assert.equal(pricingFailed.checkinEnabled, false);
  assert.deepEqual(pricingFailed.staleFields, ['models']);
});

await t('兼容没有 staleFields 且上次请求已失败的旧快照', () => {
  // 现有 live.json 的 dabaifan 曾保存 pricingOk:false 但仍有沿用的模型。
  const legacy = {
    ...knownSnapshot, apiOk: false, pricingOk: false, dataStale: true,
    staleFrom: '2026-12-08T05:56:46.804Z',
  };
  const merged = mergeStale(legacy, failedSnapshot());
  assert.equal(merged.version, legacy.version);
  assert.deepEqual(merged.models, legacy.models);
  assert.equal(merged.staleFrom, legacy.staleFrom);
  assert.ok(merged.staleFields.includes('models'));
});

await t('没有旧值时不虚构过期字段', () => {
  for (const previous of [undefined, { ...failedSnapshot(), apiOk: true }, { ...failedSnapshot(), pricingOk: true, models: [], modelsCount: 0 }]) {
    const merged = mergeStale(previous, failedSnapshot());
    assert.equal(merged.dataStale, false);
    assert.equal(merged.staleFrom, null);
    assert.deepEqual(merged.staleFields, []);
  }
});

await t('成功恢复可清空模型并关闭功能，同时清除过期标记', () => {
  const stale = mergeStale(knownSnapshot, failedSnapshot());
  const recovered = mergeStale(stale, {
    ...failedSnapshot('2026-12-10T01:00:00.000Z'), apiOk: true, pricingOk: true,
    checkinEnabled: false, registerOpen: false, quotaPerUnit: 0, models: [], modelsCount: 0,
  });
  assert.equal(recovered.checkinEnabled, false);
  assert.equal(recovered.registerOpen, false);
  assert.equal(recovered.quotaPerUnit, 0);
  assert.deepEqual(recovered.loginMethods, []);
  assert.deepEqual(recovered.models, []);
  assert.equal(recovered.modelsCount, 0);
  assert.equal(recovered.dataStale, false);
  assert.equal(recovered.staleFrom, null);
  assert.deepEqual(recovered.staleFields, []);
});

console.log(`\n${failed ? `✗ ${failed} 个用例失败` : `✓ 全部 ${passed} 个用例通过`}`);
process.exit(failed ? 1 : 0);
