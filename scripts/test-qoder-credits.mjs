// Qoder 积分同步与 Token→积分估算回归测试。
import assert from 'node:assert/strict';
import {
  BUILTIN_QODER_PRICING,
  buildQoderCreditsView,
  createQoderCreditsService,
  estimateBucketCost,
  normalizeQoderCreditsConfig,
  resolveModelPricing,
  resolveQoderGatewayUrl
} from '../src/qoder-credits.js';
import { CONFIG_DEFAULTS } from '../src/config-defaults.js';
import { validateConfig } from '../src/config-schema.js';
import { buildExample } from './gen-config-example.mjs';
import { createTokenReadModel } from '../src/console/read-model/token.js';

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    const res = await fn();
    if (res === false) throw new Error('assertion returned false');
    pass++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail++;
    console.log(`FAIL  ${name}  ${error?.stack ?? error}`);
  }
}

await check('默认配置包含 qoderCredits 且通过 schema 校验，模板擦除 panelPassword', () => {
  assert.equal(CONFIG_DEFAULTS.socialV2.qoderCredits.enabled, true);
  assert.equal(CONFIG_DEFAULTS.socialV2.qoderCredits.creditsPerUsd, 100);
  const res = validateConfig(CONFIG_DEFAULTS);
  assert.equal(res.errors.length, 0);
  assert.equal(res.unknown.length, 0);
  const example = buildExample();
  assert.equal(example.socialV2.qoderCredits.panelPassword, '');
});

await check('resolveQoderGatewayUrl 优先显式配置，缺省从 contextMemory.gatewayUrl 去掉 /v1', () => {
  assert.equal(
    resolveQoderGatewayUrl({ socialV2: { contextMemory: { gatewayUrl: 'http://127.0.0.1:8790/v1' } } }),
    'http://127.0.0.1:8790'
  );
  assert.equal(
    resolveQoderGatewayUrl({
      socialV2: {
        qoderCredits: { gatewayUrl: 'http://127.0.0.1:9999/' },
        contextMemory: { gatewayUrl: 'http://127.0.0.1:8790/v1' }
      }
    }),
    'http://127.0.0.1:9999'
  );
  assert.equal(resolveQoderGatewayUrl({ socialV2: { qoderCredits: { gatewayUrl: 'file:///etc/passwd' } } }), '');
});

await check('resolveModelPricing 识别 Qoder 模型并排除非 Qoder 模型', () => {
  const df = resolveModelPricing('vgw/DeepSeek-Flash');
  assert.equal(df?.upstreamKey, 'dfmodel');
  assert.equal(df?.rate.in, BUILTIN_QODER_PRICING.dfmodel.in);

  const pro = resolveModelPricing('DeepSeek-V4-Pro');
  assert.equal(pro?.upstreamKey, 'dmodel');

  const gemini = resolveModelPricing('gemini-decision-1');
  assert.equal(gemini, null);
});

await check('estimateBucketCost 正确按未缓存/缓存读/输出折算美元与积分', () => {
  const est = estimateBucketCost(
    { input: 3_000_000, cacheRead: 40_000_000, output: 200_000 },
    { in: 0.28, cached: 0.028, out: 0.42 },
    { creditsPerUsd: 100, calibrationFactor: 1 }
  );
  // 0.84 + 1.12 + 0.084 = 2.044 USD -> 204.4 Credits
  assert.equal(est.priced, true);
  assert.equal(est.usd, 2.044);
  assert.equal(est.credits, 204.4);

  const scaled = estimateBucketCost(
    { input: 1_000_000, cacheRead: 0, output: 0 },
    { in: 0.28, cached: 0.028, out: 0.42 },
    { creditsPerUsd: 100, calibrationFactor: 1.5 }
  );
  assert.equal(scaled.rawCredits, 28);
  assert.equal(scaled.credits, 42);
});

await check('buildQoderCreditsView 计算日/模型/来源/会话积分并给出校准建议', () => {
  const raw = {
    models: { 'DeepSeek-Flash': { input: 3_000_000, cacheRead: 40_000_000, output: 200_000 } },
    dayModels: { '2026-11-27': { 'DeepSeek-Flash': { input: 3_000_000, cacheRead: 40_000_000, output: 200_000 } } },
    plugins: {
      'decision-gate': {
        models: { 'gemini-decision-1': { input: 600_000, cacheRead: 0, output: 0 } },
        days: { '2026-11-27': { models: { 'gemini-decision-1': { input: 600_000, cacheRead: 0, output: 0 } } } }
      }
    }
  };
  const merged = {
    days: { '2026-11-27': { input: 3_600_000, cacheRead: 40_000_000, output: 200_000 } },
    models: {
      'DeepSeek-Flash': { input: 3_000_000, cacheRead: 40_000_000, output: 200_000 },
      'gemini-decision-1': { input: 600_000, cacheRead: 0, output: 0 }
    },
    dayModels: {
      '2026-11-27': {
        'DeepSeek-Flash': { input: 3_000_000, cacheRead: 40_000_000, output: 200_000 },
        'gemini-decision-1': { input: 600_000, cacheRead: 0, output: 0 }
      }
    }
  };
  const view = buildQoderCreditsView({
    raw,
    merged,
    today: '2026-11-27',
    scopeDay: '2026-11-27',
    sources: {
      items: [
        { id: 'main', kind: 'dsh', input: 3_000_000, cacheRead: 40_000_000, output: 200_000 },
        { id: 'decision-gate', kind: 'gateway', input: 600_000, cacheRead: 0, output: 0 }
      ]
    },
    sessions: [
      { key: 'group:1000000007', currentSessionId: 's1', current: { input: 1_000_000, cacheRead: 0, output: 0 }, cumulative: { input: 2_000_000, cacheRead: 10_000_000, output: 100_000 } }
    ],
    cfg: { dsh: { model: 'DeepSeek-Flash' }, socialV2: { qoderCredits: normalizeQoderCreditsConfig({}) } },
    snapshot: {
      connected: true,
      fetchedAt: 123456,
      pricingSource: 'gateway',
      summary: { remain: 588, accountsCount: 1, accounts: [] },
      officialUsage: { total: 1000, daily: [{ date: '2026-11-27', value: 408.8 }] }
    }
  });

  // gemini-decision-1 不被计入 Qoder 积分
  assert.equal(view.today.credits, 204.4);
  assert.equal(view.today.officialCredits, 408.8);
  assert.equal(view.byModel['gemini-decision-1'].priced, false);
  assert.equal(view.byModel['gemini-decision-1'].credits, 0);
  assert.equal(view.bySource['decision-gate'].priced, false);
  assert.equal(view.bySource.main.credits, 204.4);
  assert.equal(view.bySession['group:1000000007'].credits, 88.2);
  // 408.8 / 204.4 = 2.0
  assert.equal(view.calibrationSuggestion?.suggestedFactor, 2);
  assert.equal(view.config.hasPanelPassword, false);
  assert.equal('panelPassword' in view.config, false);
});

await check('createQoderCreditsService 拉取免密端点并在配置密码时登录读取官方逐日积分（含 401 重登）', async () => {
  let loginCount = 0;
  let usageCount = 0;
  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/credits/summary')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ totals: { remain: 588, accounts: 1 }, accounts: [{ uid: 'u1', nickname: '测试号', realm: 'cn', credits_remain_effective: 588 }] })
      };
    }
    if (u.endsWith('/pricing')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, table: { dfmodel: { in: 0.3, cached: 0.03, out: 0.5 } } }) };
    }
    if (u.endsWith('/v1/models')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'Custom-Flash', upstream_key: 'dfmodel', aliases: ['cf-alias'] }] }) };
    }
    if (u.endsWith('/panel/login')) {
      loginCount++;
      const body = JSON.parse(opts.body || '{}');
      if (body.password !== 'secret-pass') return { ok: false, status: 401, text: async () => '{"error":{"message":"bad pwd"}}' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ token: `tok-${loginCount}` }) };
    }
    if (u.endsWith('/accounts/credits/usage')) {
      usageCount++;
      if (usageCount === 1) return { ok: false, status: 401, text: async () => '{"error":{"message":"expired"}}' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ total: 1234.5, daily: [{ date: '2026-11-27', value: 222.5 }] }) };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const svc = createQoderCreditsService({
    getConfig: () => ({
      socialV2: {
        contextMemory: { gatewayUrl: 'http://127.0.0.1:8790/v1' },
        qoderCredits: { enabled: true, panelPassword: 'secret-pass' }
      }
    }),
    fetchImpl: mockFetch
  });
  const snap = await svc.refresh({ force: true });
  assert.equal(snap.connected, true);
  assert.equal(snap.summary.remain, 588);
  assert.equal(snap.pricingSource, 'gateway');
  assert.equal(snap.pricingTable.dfmodel.in, 0.3);
  assert.equal(snap.aliasMap['cf-alias'], 'dfmodel');
  assert.equal(loginCount, 2); // 首次登录 + 401 自动重登
  assert.equal(snap.officialUsage.total, 1234.5);
});

await check('多账号池同步：动态保留全部账号、共享池去重与无限组织标记', async () => {
  const svc = createQoderCreditsService({
    getConfig: () => ({ socialV2: { contextMemory: { gatewayUrl: 'http://127.0.0.1:8790/v1' } } }),
    fetchImpl: async (url) => {
      if (String(url).endsWith('/credits/summary')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            by_realm: { cn: 4149 },
            totals: { remain: 4149, accounts: 2, unlimited_orgs: 0, shared_deduped: true },
            accounts: [
              {
                uid: 'u-1',
                nickname: '示例昵称A',
                realm: 'cn',
                credits_remain_effective: 1151,
                credits_counted: 1151,
                credits_shared_unlimited: false,
                credits_org: 'org-1',
                credits_used: 3000,
                credits_size: 3000,
                registered_at: 1796059895,
                expires_at: 1796918400,
                composition: [{ name: '共享额度池', kind: 'shared', remain: 1151, used: 11849, size: 13000 }]
              },
              {
                uid: 'u-2',
                nickname: '522026320222',
                realm: 'cn',
                credits_remain_effective: 2998,
                credits_counted: 2998,
                credits_shared_unlimited: false,
                credits_org: 'org-2',
                credits_used: 2,
                credits_size: 3000,
                registered_at: 1796060583,
                expires_at: 1798732800,
                composition: [{ name: '套餐内 Credits', kind: 'plan', remain: 2998, used: 2, size: 3000 }]
              }
            ]
          })
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    }
  });
  const snap = await svc.refresh({ force: true });
  assert.equal(snap.connected, true);
  assert.equal(snap.summary.remain, 4149);
  assert.equal(snap.summary.accountsCount, 2);
  assert.equal(snap.summary.sharedDeduped, true);
  assert.equal(snap.summary.accounts.length, 2);
  assert.equal(snap.summary.accounts[0].nickname, '示例昵称A');
  assert.equal(snap.summary.accounts[1].nickname, '522026320222');
  assert.equal(snap.summary.accounts[1].remain, 2998);
  assert.equal(snap.summary.accounts[1].counted, 2998);
  assert.equal(snap.summary.accounts[1].expiresAt, 1798732800);
});

await check('网关离线时优雅降级：不抛错并保留内置兜底单价', async () => {
  const svc = createQoderCreditsService({
    getConfig: () => ({ socialV2: { contextMemory: { gatewayUrl: 'http://127.0.0.1:8790/v1' } } }),
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
  });
  const snap = await svc.refresh({ force: true });
  assert.equal(snap.connected, false);
  assert.match(snap.lastError, /ECONNREFUSED/);
  const view = svc.buildView({
    merged: { days: { '2026-11-27': {} }, models: { 'DeepSeek-Flash': { input: 1_000_000, cacheRead: 0, output: 0 } }, dayModels: { '2026-11-27': { 'DeepSeek-Flash': { input: 1_000_000, cacheRead: 0, output: 0 } } } },
    today: '2026-11-27'
  });
  assert.equal(view.pricingSource, 'builtin');
  assert.equal(view.today.credits, 28);
});

await check('控制台使用网关计费样本：日、模型、来源明细一致，外部网关的 auto 仍待归属', async () => {
  const day = '2026-12-01';
  const stamp = Date.UTC(2026, 11, 1, 4);
  const rows = Array.from({ length: 48 }, (_, i) => {
    const input = [900, 13000, 2300, 8000][i % 4];
    const cacheRead = 512 * (i % 6);
    const output = 20 * (i % 5 + 1);
    return {
      at: stamp / 1000 - 48 + i,
      prompt_tokens: input + cacheRead,
      cached_tokens: cacheRead,
      completion_tokens: output,
      upstream_model_key: 'dfmodel',
      billable: true,
      credit: (50 * input + 1.5 * cacheRead + 150 * output) / 1e6
    };
  });
  const cfg = {
    dsh: { model: 'DeepSeek-Flash' },
    socialV2: {
      qoderCredits: { gatewayUrl: 'http://127.0.0.1:8790', panelPassword: 'fixture-secret', calibrationFactor: 4 },
      contextMemory: { gatewayUrl: 'http://127.0.0.1:8790/v1', model: 'DeepSeek-Flash' },
      companionMemory: { gatewayUrl: 'http://127.0.0.1:8890/v1', model: 'Qwen3.8-Flash' }
    }
  };
  const reqs = [];
  const mockFetch = async (url, options) => {
    const route = new URL(url);
    reqs.push(route.pathname);
    const resp = (value, status = 200) => ({ ok: status === 200, status, text: async () => JSON.stringify(value) });
    if (route.pathname === '/panel/login') return resp({ token: 'fixture-panel-token' });
    if (route.pathname === '/credits/summary') return resp({ totals: { remain: 20 } });
    if (route.pathname === '/accounts/credits/usage' || route.pathname === '/usage/recent') {
      assert.equal(options.headers['X-Panel-Token'], 'fixture-panel-token');
    }
    if (route.pathname === '/accounts/credits/usage') return resp({ total: 201, daily: [{ date: day, value: 76 }] });
    if (route.pathname === '/usage/recent') {
      assert.equal(route.searchParams.get('realm'), 'all');
      return resp({ rows });
    }
    return resp({}, 404);
  };
  const service = createQoderCreditsService({ getConfig: () => cfg, now: () => stamp, fetchImpl: mockFetch });
  const [first, second] = await Promise.all([service.refresh({ force: true }), service.refresh({ force: true })]);
  assert.equal(first, second);
  assert.equal(reqs.filter((route) => route === '/panel/login').length, 1);
  assert.equal(reqs.filter((route) => route === '/usage/recent').length, 1);
  assert.equal(first.creditRates.dfmodel.samples, 48);

  const main = { input: 1_000_000, calls: 8 };
  const episode = { input: 100_000, cacheRead: 200_000, output: 30_000, calls: 3 };
  const companion = { input: 100_000, output: 10_000, calls: 2 };
  const history = {
    input: 200_000, cacheRead: 200_000, output: 40_000, calls: 5,
    bySource: { episode: { ...episode, models: { auto: episode } }, companion: { ...companion, models: { Auto: companion } } }
  };
  const raw = {
    models: { 'DeepSeek-Flash': main },
    days: { [day]: main },
    dayModels: { [day]: { 'DeepSeek-Flash': main } },
    summarizer: { 'group:1': { ...history, days: { [day]: history } } }
  };
  const route = createTokenReadModel({ live: { tokenUsage: raw }, now: () => new Date(stamp), qoderCredits: service });
  const report = route.usageView(day).body;
  const credits = report.qoderCredits;
  assert.equal(credits.today.credits, 59.8);
  assert.equal(credits.byDay[day].credits, 59.8);
  assert.equal(credits.byModel['DeepSeek-Flash'].credits, 59.8);
  assert.equal(credits.byModel.Auto.priced, false);
  assert.equal(credits.bySource.main.credits, 50);
  assert.equal(credits.bySource.episode.credits, 9.8);
  assert.equal(credits.bySource.companion.priced, false);
  assert.equal(credits.today.officialCredits, 76);
  assert.equal(credits.calibrationSuggestion, null);
  assert.deepEqual(credits.fittedRateSummary, { models: 1, samples: 48, tokenTypeModels: 1 });
  assert.equal(report.models.find((row) => row.model === 'DeepSeek-Flash').input, 1_100_000);
  assert.ok(raw.summarizer['group:1'].bySource.episode.models.auto);

  cfg.socialV2.qoderCredits.panelPassword = '';
  service.clearAuth();
  assert.equal(service.buildView().fittedRateSummary, null);
  await service.refresh({ force: true });
  assert.equal(service.buildView().officialConnected, false);
});

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
