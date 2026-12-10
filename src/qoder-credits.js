// Qoder 积分同步与 Token→积分估算服务。
//
// 数据源（指向本地 Qoder 网关，如 http://127.0.0.1:8790）：
//   1. 免密公开端点：
//      - GET /credits/summary  实时账号剩余与已用积分（官方口径）
//      - GET /pricing          各模型每 1M Token 参考单价（USD）
//      - GET /v1/models        模型 id / aliases → upstream_key 映射与峰谷倍率
//   2. 可选面板密码端点（仅在用户显式配置 panelPassword 时调用）：
//      - POST /panel/login     获取 X-Panel-Token
//      - GET /accounts/credits/usage  Qoder 官方逐日实扣对照
//      - GET /usage/recent            从近期计费请求拟合各模型的积分单价
//
// 约束：
//   - GET /api/socialV2/token-usage 永不阻塞等待网关 HTTP；只读内存缓存并在过期时异步刷新。
//   - 非 Qoder 模型（如 Gemini decisionGate 的 gemini-decision-1）不计入 Qoder 积分。
//   - panelPassword 不回传明文，仅暴露 hasPanelPassword 布尔状态。

import { estimateModelBucket, estimateModelsMap, fitQoderCreditRates, QODER_SAMPLE_LIMIT } from './qoder-credit-estimator.js';
export { estimateBucketCost } from './qoder-credit-estimator.js';

export const DEFAULT_QODER_CREDITS_CONFIG = Object.freeze({
  enabled: true,
  gatewayUrl: '',
  panelPassword: '',
  creditsPerUsd: 100,
  calibrationFactor: 1,
  pollIntervalMs: 300000
});

// 网关离线时的内置兜底单价（与 Qoder 网关 /pricing 内置表同源，USD / 1M tokens）。
export const BUILTIN_QODER_PRICING = Object.freeze({
  dfmodel: { in: 0.28, cached: 0.028, out: 0.42 },
  dmodel: { in: 0.55, cached: 0.14, out: 2.19 },
  gmodel: { in: 0.6, cached: 0.15, out: 2.2 },
  gmodel_latest: { in: 0.6, cached: 0.15, out: 2.2 },
  gfmodel: { in: 0.06, cached: 0.015, out: 0.4 },
  kmodel: { in: 0.6, cached: 0.15, out: 2.5 },
  kmodel_latest: { in: 0.6, cached: 0.15, out: 2.5 },
  qmodel: { in: 0.4, cached: 0.1, out: 1.2 },
  qmodel_latest: { in: 1.2, cached: 0.3, out: 6.0 },
  qmodel_38max: { in: 1.2, cached: 0.3, out: 6.0 },
  qfmodel: { in: 0.05, cached: 0.012, out: 0.2 },
  mmodel: { in: 0.3, cached: 0.075, out: 1.2 },
  cmodel: { in: 3.0, cached: 0.75, out: 15.0 }
});

export const BUILTIN_QODER_ALIASES = Object.freeze({
  dfmodel: 'dfmodel',
  'deepseek-flash': 'dfmodel',
  'deepseek-v4-flash': 'dfmodel',
  'deepseek-v4-flash-vision-exp': 'dfmodel',
  dmodel: 'dmodel',
  'deepseek-v4-pro': 'dmodel',
  'deepseek-pro': 'dmodel',
  qmodel_38max: 'qmodel_38max',
  'qwen3.8-max': 'qmodel_38max',
  'qwen3.8-max-preview': 'qmodel_38max',
  qmodel_preview: 'qmodel_38max',
  qfmodel: 'qfmodel',
  'qwen3.8-flash': 'qfmodel',
  qmodel_latest: 'qmodel_latest',
  'qwen4-max': 'qmodel_latest',
  'qwen3.7-max': 'qmodel_latest',
  qmodel: 'qmodel',
  gmodel: 'gmodel',
  'glm-5.3': 'gmodel',
  gmodel_latest: 'gmodel_latest',
  'glm-5.4': 'gmodel_latest',
  gfmodel: 'gfmodel',
  'glm-5.3-flash': 'gfmodel',
  kmodel_latest: 'kmodel_latest',
  'kimi-k3.1-pro': 'kmodel_latest',
  'kimi-k3': 'kmodel_latest',
  kmodel: 'kmodel',
  'kimi-k2.8-preview': 'kmodel',
  'kimi-k2.7': 'kmodel',
  mmodel: 'mmodel',
  'minimax-m3.1-flash': 'mmodel',
  'minimax-m3': 'mmodel',
  'minimax-m2.7': 'mmodel',
  'minimax-m2.5': 'mmodel',
  cmodel: 'cmodel'
});

const clampNum = (v, min, max, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

export function normalizeQoderCreditsConfig(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    enabled: src.enabled !== false,
    gatewayUrl: String(src.gatewayUrl ?? '').trim(),
    panelPassword: String(src.panelPassword ?? '').trim(),
    creditsPerUsd: round4(clampNum(src.creditsPerUsd, 1, 10000, DEFAULT_QODER_CREDITS_CONFIG.creditsPerUsd)),
    calibrationFactor: round4(clampNum(src.calibrationFactor, 0.01, 100, DEFAULT_QODER_CREDITS_CONFIG.calibrationFactor)),
    pollIntervalMs: Math.round(clampNum(src.pollIntervalMs, 15000, 3600000, DEFAULT_QODER_CREDITS_CONFIG.pollIntervalMs))
  };
}

function gatewayRoot(raw) {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const cleanedPath = u.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
    return `${u.origin}${cleanedPath}`;
  } catch {
    return '';
  }
}

/** 推导 Qoder 网关根地址（优先 qoderCredits.gatewayUrl，缺省取 contextMemory.gatewayUrl 去掉 /v1）。 */
export function resolveQoderGatewayUrl(cfg = {}) {
  const explicit = String(cfg?.socialV2?.qoderCredits?.gatewayUrl ?? '').trim();
  const fallback = String(cfg?.socialV2?.contextMemory?.gatewayUrl ?? '').trim();
  return gatewayRoot(explicit || fallback);
}

function normalizeModelLookupKey(modelName) {
  const raw = String(modelName ?? '').trim();
  if (!raw) return '';
  const stripped = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  return stripped.trim().toLowerCase();
}

export function resolveModelPricing(modelName, { pricingTable = BUILTIN_QODER_PRICING, aliasMap = BUILTIN_QODER_ALIASES } = {}) {
  const key = normalizeModelLookupKey(modelName);
  if (!key) return null;
  const upstreamKey = Object.hasOwn(aliasMap, key) ? aliasMap[key] : (Object.hasOwn(pricingTable, key) ? key : '');
  if (!upstreamKey) return null;
  const rate = Object.hasOwn(pricingTable, upstreamKey)
    ? pricingTable[upstreamKey]
    : BUILTIN_QODER_PRICING[upstreamKey];
  if (!rate) return null;
  const inRate = Number(rate.in);
  const cachedRate = Number(rate.cached);
  const outRate = Number(rate.out);
  if (![inRate, cachedRate, outRate].every((value) => Number.isFinite(value) && value >= 0)) return null;
  return {
    upstreamKey,
    rate: { in: inRate, cached: cachedRate, out: outRate }
  };
}

function summarizerAutoModels(cfg, snapshot) {
  if (cfg?.socialV2?.qoderCredits?.enabled === false) return undefined;
  const gatewayUrl = resolveQoderGatewayUrl(cfg);
  if (!gatewayUrl) return undefined;
  const context = cfg?.socialV2?.contextMemory || {};
  const companion = cfg?.socialV2?.companionMemory || {};
  const modelAtGateway = (url, model) => {
    const name = String(model ?? '').trim();
    const pricing = resolveModelPricing(name, snapshot);
    return gatewayRoot(url) === gatewayUrl && pricing ? name : '';
  };
  const episode = modelAtGateway(context.gatewayUrl, context.model);
  return {
    episode,
    slang: episode,
    companion: modelAtGateway(companion.gatewayUrl || context.gatewayUrl, companion.model || context.model)
  };
}

/** 计算给定 token 汇总视图对应的 Qoder 积分估算与官方对照。 */
export function buildQoderCreditsView({
  raw = {},
  merged = {},
  today = '',
  scopeDay = '',
  sources = null,
  sessions = [],
  cfg = {},
  snapshot = {}
} = {}) {
  const qc = normalizeQoderCreditsConfig(cfg?.socialV2?.qoderCredits);
  const gatewayUrl = resolveQoderGatewayUrl(cfg);
  const pricingTable = { ...BUILTIN_QODER_PRICING, ...(snapshot.pricingTable || {}) };
  const aliasMap = { ...BUILTIN_QODER_ALIASES, ...(snapshot.aliasMap || {}) };
  const pricingCtx = {
    pricingFor: (model) => resolveModelPricing(model, { pricingTable, aliasMap }),
    creditRates: snapshot.creditRates || {},
    creditsPerUsd: qc.creditsPerUsd,
    calibrationFactor: qc.calibrationFactor
  };
  const fittedRates = Object.values(pricingCtx.creditRates);
  const fittedRateSummary = fittedRates.length ? {
    models: fittedRates.length,
    samples: fittedRates.reduce((total, rate) => total + rate.samples, 0),
    tokenTypeModels: fittedRates.filter((rate) => rate.method === 'token-types').length
  } : null;

  // 官方逐日消耗映射
  const officialDaily = {};
  for (const row of snapshot.officialUsage?.daily || []) {
    if (row && typeof row.date === 'string' && Number.isFinite(Number(row.value))) {
      officialDaily[row.date] = round2(Number(row.value));
    }
  }
  const hasOfficial = Object.keys(officialDaily).length > 0 || Number.isFinite(Number(snapshot.officialUsage?.total));

  // 按日计算（从合并后的 dayModels 逐模型累加，确保非 Qoder 模型如 gemini-decision-1 不会被误算入）
  const dayModelsAll = merged?.dayModels || {};
  const byDay = {};
  const dayKeys = Object.keys(merged?.days || {}).sort().reverse();
  for (const d of dayKeys) {
    const est = estimateModelsMap(dayModelsAll[d] || {}, pricingCtx);
    byDay[d] = {
      usd: est.usd,
      rawCredits: est.rawCredits,
      credits: est.credits,
      officialCredits: d in officialDaily ? officialDaily[d] : null
    };
  }

  // 今日 & 累计 & 当前审阅区间按模型
  const todayEst = today ? estimateModelsMap(dayModelsAll[today] || {}, pricingCtx) : { usd: 0, rawCredits: 0, credits: 0 };
  const totalEst = estimateModelsMap(merged?.models || {}, pricingCtx);
  const scopedModelsSrc = scopeDay ? (dayModelsAll[scopeDay] || {}) : (merged?.models || {});
  const scopedModelsEst = estimateModelsMap(scopedModelsSrc, pricingCtx);

  // 自动校准建议（取近 14 个同时有本地估算和官方扣分的重叠日）
  let calibrationSuggestion = null;
  if (hasOfficial && !fittedRateSummary) {
    let overlapDays = 0;
    let officialSum = 0;
    let rawSum = 0;
    for (const d of dayKeys) {
      if (overlapDays >= 14) break;
      const off = officialDaily[d];
      const rawC = byDay[d]?.rawCredits || 0;
      if (Number.isFinite(off) && off > 0 && rawC > 0) {
        overlapDays++;
        officialSum += off;
        rawSum += rawC;
      }
    }
    if (overlapDays > 0 && rawSum > 0) {
      calibrationSuggestion = {
        overlapDays,
        officialSum: round2(officialSum),
        estimatedRawSum: round2(rawSum),
        suggestedFactor: round4(clampNum(officialSum / rawSum, 0.05, 20, 1))
      };
    }
  }

  // 按来源 / 插件估算
  const defaultMainModel = String(cfg?.dsh?.model || 'DeepSeek-Flash');
  const defaultSummaryModel = String(cfg?.socialV2?.contextMemory?.model || defaultMainModel);
  const defaultMainPricing = pricingCtx.pricingFor(defaultMainModel);
  const defaultSummaryPricing = pricingCtx.pricingFor(defaultSummaryModel);

  const bySource = {};
  for (const item of sources?.items || []) {
    const id = String(item?.id || '');
    if (!id) continue;
    if (id === 'main') {
      const mSrc = scopeDay ? (raw?.dayModels?.[scopeDay] || {}) : (raw?.models || {});
      const est = Object.keys(mSrc).length
        ? estimateModelsMap(mSrc, pricingCtx)
        : estimateModelBucket(item, defaultMainPricing, pricingCtx);
      bySource[id] = { priced: est.priced, usd: est.usd, credits: est.credits };
      continue;
    }
    if (item.kind === 'dsh' && raw?.dshPlugins?.[id]) {
      const dp = raw.dshPlugins[id];
      const mSrc = scopeDay ? (dp.dayModels?.[scopeDay] || {}) : (dp.models || {});
      const est = Object.keys(mSrc).length
        ? estimateModelsMap(mSrc, pricingCtx)
        : estimateModelBucket(item, defaultMainPricing, pricingCtx);
      bySource[id] = { priced: est.priced, usd: est.usd, credits: est.credits };
      continue;
    }
    if (raw?.plugins?.[id]) {
      const pb = raw.plugins[id];
      const mSrc = scopeDay ? (pb.days?.[scopeDay]?.models || {}) : (pb.models || {});
      if (Object.keys(mSrc).length) {
        const est = estimateModelsMap(mSrc, pricingCtx);
        bySource[id] = { priced: est.pricedTokens > 0, usd: est.usd, credits: est.credits };
      } else if (id === 'decision-gate') {
        bySource[id] = { priced: false, usd: 0, credits: 0, note: '非 Qoder 渠道（Gemini Decisions）' };
      } else {
        const est = estimateModelBucket(item, defaultSummaryPricing, pricingCtx);
        bySource[id] = { priced: est.priced, usd: est.usd, credits: est.credits };
      }
      continue;
    }
    // 摘要器子项（episode / companion / slang-extract）
    if (id === 'episode' || id === 'companion' || id === 'slang-extract') {
      const est = item.models
        ? estimateModelsMap(item.models, pricingCtx)
        : estimateModelBucket(item, defaultSummaryPricing, pricingCtx);
      bySource[id] = { priced: est.priced, usd: est.usd, credits: est.credits };
      continue;
    }
    bySource[id] = { priced: false, usd: 0, credits: 0 };
  }

  // 按会话估算：使用当前主会话默认模型单价（会话桶未再按模型细分，DSH 均走配置的主模型）
  const bySession = {};
  for (const row of sessions || []) {
    if (!row?.key) continue;
    const cumEst = estimateModelBucket(row.cumulative, defaultMainPricing, pricingCtx);
    const curEst = row.currentSessionId ? estimateModelBucket(row.current, defaultMainPricing, pricingCtx) : { credits: 0 };
    bySession[row.key] = {
      credits: cumEst.credits,
      usd: cumEst.usd,
      currentCredits: curEst.credits
    };
  }

  return {
    enabled: qc.enabled,
    gatewayUrl,
    connected: Boolean(snapshot.connected),
    fetchedAt: Number(snapshot.fetchedAt) || 0,
    pricingSource: snapshot.pricingSource || 'builtin',
    fittedRateSummary,
    lastError: snapshot.lastError || '',
    officialConnected: hasOfficial,
    officialError: snapshot.officialError || '',
    config: {
      enabled: qc.enabled,
      gatewayUrl: qc.gatewayUrl,
      creditsPerUsd: qc.creditsPerUsd,
      calibrationFactor: qc.calibrationFactor,
      pollIntervalMs: qc.pollIntervalMs,
      hasPanelPassword: qc.panelPassword.length > 0
    },
    summary: snapshot.summary || null,
    today: {
      usd: todayEst.usd,
      rawCredits: todayEst.rawCredits,
      credits: todayEst.credits,
      officialCredits: today && today in officialDaily ? officialDaily[today] : null
    },
    total: {
      usd: totalEst.usd,
      rawCredits: totalEst.rawCredits,
      credits: totalEst.credits,
      officialTotal: hasOfficial && Number.isFinite(Number(snapshot.officialUsage?.total))
        ? round2(Number(snapshot.officialUsage.total))
        : null
    },
    calibrationSuggestion,
    byDay,
    byModel: scopedModelsEst.byModel,
    bySource,
    bySession
  };
}

/** 创建 Qoder 网关积分拉取与缓存服务。 */
export function createQoderCreditsService({
  getConfig = () => ({}),
  fetchImpl = globalThis.fetch,
  now = Date.now,
  log = () => {}
} = {}) {
  const initialSnapshot = {
    connected: false,
    fetchedAt: 0,
    pricingSource: 'builtin',
    pricingTable: { ...BUILTIN_QODER_PRICING },
    aliasMap: { ...BUILTIN_QODER_ALIASES },
    summary: null,
    officialUsage: null,
    creditRates: {},
    lastError: '',
    officialError: ''
  };
  let snapshot = initialSnapshot;
  let snapshotKey = '';
  let panelToken = '';
  let panelTokenKey = ''; // gatewayUrl + password 指纹，配置变更时失效
  let inFlight = null;

  async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 4000 } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch 不可用');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`请求超时 (${timeoutMs}ms)`)), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ac.signal
      });
      const text = await res.text().catch(() => '');
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      return { ok: res.ok, status: res.status, json, text };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loginPanel(baseUrl, password) {
    const r = await fetchJson(`${baseUrl}/panel/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { password },
      timeoutMs: 4000
    });
    if (!r.ok || !r.json?.token) {
      const msg = r.json?.error?.message || `HTTP ${r.status}`;
      throw new Error(`面板登录失败：${msg}`);
    }
    panelToken = String(r.json.token);
    panelTokenKey = `${baseUrl}\n${password}`;
    return panelToken;
  }

  function createPanelReader(baseUrl, password) {
    const key = `${baseUrl}\n${password}`;
    const session = panelToken && panelTokenKey === key ? panelToken : loginPanel(baseUrl, password);
    let renewedSession;
    return async (path, label) => {
      const request = (token) => fetchJson(`${baseUrl}${path}`, { headers: { 'X-Panel-Token': token }, timeoutMs: 5000 });
      let result = await request(await session);
      if (result.status === 401) {
        renewedSession ||= loginPanel(baseUrl, password);
        result = await request(await renewedSession);
      }
      if (!result.ok || !result.json || typeof result.json !== 'object') {
        throw new Error(`${label}：${result.json?.error?.message || `HTTP ${result.status}`}`);
      }
      return result.json;
    };
  }

  function syncConfig(cfg) {
    const qc = normalizeQoderCreditsConfig(cfg?.socialV2?.qoderCredits);
    const baseUrl = resolveQoderGatewayUrl(cfg);
    return { qc, baseUrl, key: JSON.stringify([qc.enabled, baseUrl, qc.panelPassword]) };
  }

  async function doRefresh({ qc, baseUrl, key }) {
    const previous = snapshotKey === key ? snapshot : initialSnapshot;
    if (!qc.enabled || !baseUrl) {
      return { ...previous, connected: false, lastError: qc.enabled ? '未配置 Qoder 网关地址' : '' };
    }

    const next = {
      ...previous,
      fetchedAt: now(),
      lastError: '',
      officialError: '',
      creditRates: {}
    };
    const errs = [];
    let anyOk = false;

    const [sumRes, priceRes, modelsRes] = await Promise.allSettled([
      fetchJson(`${baseUrl}/credits/summary`, { timeoutMs: 4000 }),
      fetchJson(`${baseUrl}/pricing`, { timeoutMs: 4000 }),
      fetchJson(`${baseUrl}/v1/models`, { timeoutMs: 4000 })
    ]);

    if (sumRes.status === 'fulfilled' && sumRes.value.ok && sumRes.value.json) {
      anyOk = true;
      const d = sumRes.value.json;
      next.summary = {
        remain: Number(d?.totals?.remain ?? 0),
        accountsCount: Number(d?.totals?.accounts ?? (Array.isArray(d?.accounts) ? d.accounts.length : 0)),
        sharedDeduped: Boolean(d?.totals?.shared_deduped),
        unlimitedOrgs: Number(d?.totals?.unlimited_orgs || 0),
        byRealm: d?.by_realm || {},
        accounts: Array.isArray(d?.accounts) ? d.accounts.map((a) => ({
          uid: String(a?.uid || ''),
          nickname: String(a?.nickname || ''),
          realm: String(a?.realm || ''),
          remain: Number(a?.credits_remain_effective ?? a?.credits_remain ?? 0),
          counted: Number(a?.credits_counted ?? a?.credits_remain_effective ?? a?.credits_remain ?? 0),
          sharedUnlimited: Boolean(a?.credits_shared_unlimited),
          org: String(a?.credits_org || ''),
          used: Number(a?.credits_used ?? 0),
          size: Number(a?.credits_size ?? 0),
          composition: Array.isArray(a?.composition) ? a.composition : [],
          registeredAt: Number(a?.registered_at || 0),
          expiresAt: Number(a?.expires_at || 0)
        })) : []
      };
    } else {
      errs.push('credits/summary: ' + (sumRes.status === 'rejected' ? (sumRes.reason?.message || String(sumRes.reason)) : `HTTP ${sumRes.value.status}`));
    }

    if (priceRes.status === 'fulfilled' && priceRes.value.ok && priceRes.value.json?.table) {
      anyOk = true;
      next.pricingTable = { ...BUILTIN_QODER_PRICING, ...priceRes.value.json.table };
      next.pricingSource = 'gateway';
    }

    if (modelsRes.status === 'fulfilled' && modelsRes.value.ok && Array.isArray(modelsRes.value.json?.data)) {
      anyOk = true;
      const aliases = { ...BUILTIN_QODER_ALIASES };
      for (const m of modelsRes.value.json.data) {
        const up = String(m?.upstream_key || '').trim();
        if (!up) continue;
        aliases[up.toLowerCase()] = up;
        if (m.id) aliases[normalizeModelLookupKey(m.id)] = up;
        if (m.name) aliases[normalizeModelLookupKey(m.name)] = up;
        for (const a of Array.isArray(m.aliases) ? m.aliases : []) {
          const k = normalizeModelLookupKey(a);
          if (k) aliases[k] = up;
        }
      }
      next.aliasMap = aliases;
    }

    if (qc.panelPassword) {
      const readPanel = createPanelReader(baseUrl, qc.panelPassword);
      const [officialResult, samplesResult] = await Promise.allSettled([
        readPanel('/accounts/credits/usage', '读取官方积分消耗失败'),
        readPanel(`/usage/recent?limit=${QODER_SAMPLE_LIMIT}&realm=all`, '读取逐请求积分失败')
      ]);
      if (officialResult.status === 'fulfilled') {
        const data = officialResult.value;
        next.officialUsage = {
          total: Number(data.total) || 0,
          daily: Array.isArray(data.daily) ? data.daily : [],
          accounts: Array.isArray(data.accounts) ? data.accounts : []
        };
        anyOk = true;
      } else {
        next.officialError = officialResult.reason?.message || String(officialResult.reason);
      }
      if (samplesResult.status === 'fulfilled' && Array.isArray(samplesResult.value.rows)) {
        next.creditRates = fitQoderCreditRates(samplesResult.value.rows, {
          pricingFor: (model) => resolveModelPricing(model, next),
          now: now()
        });
        anyOk = true;
      }
    }

    next.connected = anyOk;
    if (!anyOk && errs.length) {
      next.lastError = errs.join('；');
      log(`[Qoder积分] 同步失败（${baseUrl}）：${next.lastError}`);
    }
    return next;
  }

  async function refresh({ force = false } = {}) {
    const cfg = syncConfig(getConfig());
    if (inFlight) {
      if (inFlight.key === cfg.key) return inFlight.promise;
      await inFlight.promise.catch(() => {});
      return refresh({ force });
    }
    if (!force && snapshotKey === cfg.key && snapshot.fetchedAt && now() - snapshot.fetchedAt < cfg.qc.pollIntervalMs) {
      return snapshot;
    }
    const promise = doRefresh(cfg).then((next) => {
      if (syncConfig(getConfig()).key === cfg.key) {
        snapshot = next;
        snapshotKey = cfg.key;
      }
      return next;
    }).finally(() => { inFlight = null; });
    inFlight = { key: cfg.key, promise };
    return promise;
  }

  function buildView(args = {}) {
    const cfg = getConfig() || {};
    if (cfg?.socialV2?.qoderCredits?.enabled !== false) void refresh().catch(() => {});
    return buildQoderCreditsView({ ...args, cfg, snapshot: matchingSnapshot(cfg) });
  }

  function matchingSnapshot(cfg) {
    return snapshotKey === syncConfig(cfg).key ? snapshot : initialSnapshot;
  }

  function clearAuth() {
    panelToken = '';
    panelTokenKey = '';
  }

  return {
    refresh, buildView, clearAuth,
    getSnapshot: () => matchingSnapshot(getConfig()),
    getSummarizerAutoModels: () => {
      const cfg = getConfig() || {};
      return summarizerAutoModels(cfg, matchingSnapshot(cfg));
    }
  };
}
