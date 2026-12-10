// 官方 API 文档定价折算（Token 报表概览卡与控制台趋势图悬停明细共用唯一事实源）。
//
// 定价来源（单位：每百万 Tokens）：
//   - DeepSeek 官方 API（api-docs.deepseek.com）：
//       deepseek-flash / deepseek-v4.1-flash：空闲 ¥1.00 / 缓存命中 ¥0.02 / 输出 ¥4.00；
//                                            高峰 ¥2.00 / 缓存命中 ¥0.04 / 输出 ¥8.00
//       deepseek-v4-pro：空闲 ¥4.50 / 缓存命中 ¥0.15 / 输出 ¥13.50；
//                        高峰 ¥9.00 / 缓存命中 ¥0.30 / 输出 ¥27.00
//   - 智谱官方 API（bigmodel.cn）：
//       glm-5.3 / glm-5.2：未命中 ¥8.00 / 缓存命中 ¥2.00 / 输出 ¥28.00
//       glm-5.3-flash：未命中 ¥0.80 / 缓存命中 ¥0.23 / 输出 ¥2.80
//       glm-5.3-flashx：未命中 ¥2.00 / 缓存命中 ¥0.57 / 输出 ¥7.00
//   - Google Gemini Developer API（ai.google.dev）：
//       gemini-decision-1：付费层输入 $0.10 / 输出 $0（Decisions API 不产生输出 token）
//
// 未在官方定价表中的模型（如 auto、未归属模型）返回 priced=false，不强行编造金额。

const OFFICIAL_PRICING_RULES = Object.freeze([
  {
    id: 'deepseek-flash',
    currency: 'CNY',
    match: /^(?:deepseek[-_]?flash|deepseek[-_]?v4(?:\.\d+)?[-_]?flash(?:[-_]?vision[-_]?exp)?|dfmodel)$/i,
    offPeak: { in: 1.0, cached: 0.02, out: 4.0 },
    peak: { in: 2.0, cached: 0.04, out: 8.0 }
  },
  {
    id: 'deepseek-v4-pro',
    currency: 'CNY',
    match: /^(?:deepseek[-_]?v4(?:\.\d+)?[-_]?pro|deepseek[-_]?pro|dmodel)$/i,
    offPeak: { in: 4.5, cached: 0.15, out: 13.5 },
    peak: { in: 9.0, cached: 0.3, out: 27.0 }
  },
  {
    id: 'glm-5.3-flashx',
    currency: 'CNY',
    match: /^glm[-_]?5\.3[-_]?flashx$/i,
    offPeak: { in: 2.0, cached: 0.57, out: 7.0 },
    peak: { in: 2.0, cached: 0.57, out: 7.0 }
  },
  {
    id: 'glm-5.3-flash',
    currency: 'CNY',
    match: /^glm[-_]?5\.3[-_]?flash$/i,
    offPeak: { in: 0.8, cached: 0.23, out: 2.8 },
    peak: { in: 0.8, cached: 0.23, out: 2.8 }
  },
  {
    id: 'glm-5.3',
    currency: 'CNY',
    match: /^glm[-_]?5\.[23]$/i,
    offPeak: { in: 8.0, cached: 2.0, out: 28.0 },
    peak: { in: 8.0, cached: 2.0, out: 28.0 }
  },
  {
    id: 'gemini-decision-1',
    currency: 'USD',
    match: /^gemini[-_]?decision[-_]?1$/i,
    offPeak: { in: 0.1, cached: 0.1, out: 0 },
    peak: { in: 0.1, cached: 0.1, out: 0 }
  }
]);

const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

/** 剥离渠道/供应商前缀（如 cn:deepseek-v4.1-flash、global:...、vgw/DeepSeek-Flash）。 */
export function stripModelChannel(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.includes('/')) s = s.slice(s.lastIndexOf('/') + 1);
  const m = /^[a-z0-9_-]+:(.+)$/i.exec(s);
  if (m) s = m[1];
  return s.trim();
}

/** 查询模型的官方 API 文档定价规则；未收录返回 null。 */
export function lookupOfficialApiPricing(modelName) {
  const core = stripModelChannel(modelName);
  if (!core) return null;
  for (const rule of OFFICIAL_PRICING_RULES) {
    if (rule.match.test(core)) return rule;
  }
  return null;
}

function calcRate(bucket, rate, { outputOnly = false } = {}) {
  const inp = outputOnly ? 0 : Math.max(0, Number(bucket?.uncachedInput ?? bucket?.input) || 0);
  const cache = outputOnly ? 0 : Math.max(0, Number(bucket?.cacheRead) || 0);
  const out = Math.max(0, Number(bucket?.output) || 0);
  return (inp * rate.in + cache * rate.cached + out * rate.out) / 1e6;
}

/** 折算单个模型桶的官方 API 费用（若含 byTier.peak/offPeak 则按实际峰谷时段精确计算，未分时段部分回退区间）。 */
export function priceModelBucket(modelName, bucket, { outputOnly = false } = {}) {
  const rule = lookupOfficialApiPricing(modelName);
  const inpTotal = outputOnly ? 0 : Math.max(0, Number(bucket?.uncachedInput ?? bucket?.input) || 0);
  const cacheTotal = outputOnly ? 0 : Math.max(0, Number(bucket?.cacheRead) || 0);
  const outTotal = Math.max(0, Number(bucket?.output) || 0);
  const totalTok = inpTotal + cacheTotal + outTotal;
  if (!rule) {
    return { priced: false, cnyMin: 0, cnyMax: 0, usdMin: 0, usdMax: 0, pricedTokens: 0, unpricedTokens: totalTok };
  }

  let minVal = 0;
  let maxVal = 0;
  const peakB = bucket?.byTier?.peak;
  const offB = bucket?.byTier?.offPeak;
  const hasTier = Boolean((peakB && typeof peakB === 'object') || (offB && typeof offB === 'object'));
  if (hasTier) {
    const pIn = outputOnly ? 0 : Math.max(0, Number(peakB?.input) || 0);
    const pCache = outputOnly ? 0 : Math.max(0, Number(peakB?.cacheRead) || 0);
    const pOut = Math.max(0, Number(peakB?.output) || 0);
    const oIn = outputOnly ? 0 : Math.max(0, Number(offB?.input) || 0);
    const oCache = outputOnly ? 0 : Math.max(0, Number(offB?.cacheRead) || 0);
    const oOut = Math.max(0, Number(offB?.output) || 0);
    const exact = calcRate({ input: pIn, cacheRead: pCache, output: pOut }, rule.peak, { outputOnly })
      + calcRate({ input: oIn, cacheRead: oCache, output: oOut }, rule.offPeak, { outputOnly });
    const rem = {
      input: Math.max(0, inpTotal - pIn - oIn),
      cacheRead: Math.max(0, cacheTotal - pCache - oCache),
      output: Math.max(0, outTotal - pOut - oOut)
    };
    const remMin = calcRate(rem, rule.offPeak, { outputOnly });
    const remMax = calcRate(rem, rule.peak, { outputOnly });
    minVal = round4(exact + remMin);
    maxVal = round4(exact + remMax);
  } else {
    minVal = round4(calcRate(bucket, rule.offPeak, { outputOnly }));
    maxVal = round4(calcRate(bucket, rule.peak, { outputOnly }));
  }

  return {
    priced: true,
    ruleId: rule.id,
    currency: rule.currency,
    cnyMin: rule.currency === 'CNY' ? minVal : 0,
    cnyMax: rule.currency === 'CNY' ? maxVal : 0,
    usdMin: rule.currency === 'USD' ? minVal : 0,
    usdMax: rule.currency === 'USD' ? maxVal : 0,
    pricedTokens: totalTok,
    unpricedTokens: 0
  };
}

/** 汇总一个 { [modelName]: usageBucket } 映射的官方 API 费用。 */
export function priceModelsMap(modelsMap, { outputOnly = false } = {}) {
  const acc = {
    priced: false,
    cnyMin: 0,
    cnyMax: 0,
    usdMin: 0,
    usdMax: 0,
    pricedTokens: 0,
    unpricedTokens: 0,
    hasRange: false
  };
  if (!modelsMap || typeof modelsMap !== 'object') return acc;
  for (const [model, bucket] of Object.entries(modelsMap)) {
    if (!bucket || typeof bucket !== 'object') continue;
    const p = priceModelBucket(model, bucket, { outputOnly });
    if (p.priced) {
      acc.priced = true;
      acc.cnyMin += p.cnyMin;
      acc.cnyMax += p.cnyMax;
      acc.usdMin += p.usdMin;
      acc.usdMax += p.usdMax;
      acc.pricedTokens += p.pricedTokens;
    } else {
      acc.unpricedTokens += p.unpricedTokens;
    }
  }
  acc.cnyMin = round4(acc.cnyMin);
  acc.cnyMax = round4(acc.cnyMax);
  acc.usdMin = round4(acc.usdMin);
  acc.usdMax = round4(acc.usdMax);
  acc.hasRange = Math.abs(acc.cnyMax - acc.cnyMin) >= 0.005;
  return acc;
}

/** 汇总多天 dayModels[day] 的官方 API 费用。 */
export function priceDaysFromDayModels(dayModels, dayKeys) {
  const acc = {
    priced: false,
    cnyMin: 0,
    cnyMax: 0,
    usdMin: 0,
    usdMax: 0,
    pricedTokens: 0,
    unpricedTokens: 0,
    hasRange: false
  };
  if (!dayModels || typeof dayModels !== 'object') return acc;
  for (const d of dayKeys || []) {
    const p = priceModelsMap(dayModels[d]);
    if (p.priced) {
      acc.priced = true;
      acc.cnyMin += p.cnyMin;
      acc.cnyMax += p.cnyMax;
      acc.usdMin += p.usdMin;
      acc.usdMax += p.usdMax;
      acc.pricedTokens += p.pricedTokens;
    }
    acc.unpricedTokens += p.unpricedTokens;
  }
  acc.cnyMin = round4(acc.cnyMin);
  acc.cnyMax = round4(acc.cnyMax);
  acc.usdMin = round4(acc.usdMin);
  acc.usdMax = round4(acc.usdMax);
  acc.hasRange = Math.abs(acc.cnyMax - acc.cnyMin) >= 0.005;
  return acc;
}

function fmtMoney(v, symbol) {
  const n = Math.max(0, Number(v) || 0);
  if (n === 0) return `${symbol}0`;
  if (n < 0.01) return `<${symbol}0.01`;
  if (n >= 1000) return `${symbol}${Math.round(n).toLocaleString('en-US')}`;
  return `${symbol}${n.toFixed(2)}`;
}

/** 把官方 API 折算结果格式化成紧凑可读的金额标注；不可换算或全 0 时返回空串。 */
export function formatOfficialApiCost(cost) {
  if (!cost || !cost.priced) return '';
  if (cost.pricedTokens <= 0 && cost.cnyMax <= 0 && cost.usdMax <= 0) return '';
  const parts = [];
  if (cost.cnyMax > 0) {
    if (Math.abs(cost.cnyMax - cost.cnyMin) >= 0.005) {
      parts.push(`${fmtMoney(cost.cnyMin, '¥')}~${fmtMoney(cost.cnyMax, '¥')}`);
    } else {
      parts.push(fmtMoney(cost.cnyMax, '¥'));
    }
  }
  if (cost.usdMax > 0) {
    parts.push(fmtMoney(cost.usdMax, '$'));
  }
  if (!parts.length) return '';
  const totalTok = (Number(cost.pricedTokens) || 0) + (Number(cost.unpricedTokens) || 0);
  const partial = totalTok > 0 && (Number(cost.unpricedTokens) || 0) / totalTok > 0.05;
  return `${partial ? '已定价部分折合 ' : '约 '}${parts.join(' + ')}`;
}
