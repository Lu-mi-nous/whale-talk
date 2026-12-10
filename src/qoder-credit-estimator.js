const TOKENS_PER_MILLION = 1_000_000;
const RATE_FIELDS = ['in', 'cached', 'out'];
const SAMPLE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MIN_MODEL_SAMPLES = 30;
export const QODER_SAMPLE_LIMIT = 1000;

function cost(tokens, rate) {
  return (tokens[0] * rate.in + tokens[1] * rate.cached + tokens[2] * rate.out) / TOKENS_PER_MILLION;
}

function round(value, places) {
  const multiplier = 10 ** places;
  return Math.round(value * multiplier) / multiplier;
}

export function estimateBucketCost(bucket, rate, { creditsPerUsd = 100, calibrationFactor = 1, creditRate } = {}) {
  if (!rate) return { priced: false, usd: 0, rawCredits: 0, credits: 0 };
  const tokens = [bucket?.input, bucket?.cacheRead, bucket?.output].map((value) => Math.max(0, Number(value) || 0));
  const usd = cost(tokens, rate);
  const rawCredits = creditRate ? cost(tokens, creditRate) : usd * creditsPerUsd;
  return {
    priced: true,
    usd: round(usd, 4),
    rawCredits: round(rawCredits, 2),
    credits: round(rawCredits * (creditRate ? 1 : calibrationFactor), 2)
  };
}

export function estimateModelBucket(bucket, pricing, context) {
  const key = pricing?.upstreamKey;
  return estimateBucketCost(bucket, pricing?.rate, {
    creditsPerUsd: context.creditsPerUsd,
    calibrationFactor: context.calibrationFactor,
    creditRate: key && Object.hasOwn(context.creditRates, key) ? context.creditRates[key] : undefined
  });
}

export function estimateModelsMap(models, context) {
  let usd = 0;
  let rawCredits = 0;
  let credits = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  const byModel = {};
  for (const [model, bucket] of Object.entries(models || {})) {
    const pricing = context.pricingFor(model);
    const estimate = estimateModelBucket(bucket, pricing, context);
    const tokens = (Number(bucket?.input) || 0) + (Number(bucket?.cacheRead) || 0) + (Number(bucket?.output) || 0);
    if (!pricing) {
      unpricedTokens += tokens;
      byModel[model] = { ...estimate, upstreamKey: '' };
      continue;
    }
    pricedTokens += tokens;
    usd += estimate.usd;
    rawCredits += estimate.rawCredits;
    credits += estimate.credits;
    byModel[model] = { ...estimate, upstreamKey: pricing.upstreamKey, rate: pricing.rate };
  }
  return {
    priced: pricedTokens > 0 || unpricedTokens === 0,
    usd: round(usd, 4),
    rawCredits: round(rawCredits, 2),
    credits: round(credits, 2),
    pricedTokens,
    unpricedTokens,
    byModel
  };
}

function fitRates(samples, reference) {
  const referenceCosts = samples.map(({ tokens }) => cost(tokens, reference));
  const positiveCosts = referenceCosts.filter((value) => value > 0).sort((a, b) => a - b);
  const weightFloor = positiveCosts.length ? positiveCosts[Math.floor(positiveCosts.length / 2)] / 10 : 1;
  const gram = Array.from({ length: 3 }, () => [0, 0, 0]);
  const target = [0, 0, 0];
  for (const [index, { tokens, credit }] of samples.entries()) {
    // 降低极高用量的单条请求对拟合的影响。
    const weight = 1 / Math.max(weightFloor, referenceCosts[index]);
    for (let i = 0; i < 3; i++) {
      target[i] += weight * tokens[i] * credit;
      for (let j = 0; j < 3; j++) gram[i][j] += weight * tokens[i] * tokens[j];
    }
  }
  const norms = gram.map((row, i) => Math.sqrt(row[i]));
  if (norms.some((norm) => norm === 0)) return null;
  const correlation = gram.map((row, i) => row.map((value, j) => value / (norms[i] * norms[j])));
  const [a, b, c] = [correlation[0][1], correlation[0][2], correlation[1][2]];
  // 三类 Token 的占比过于相似时，样本无法独立确定每类价格。
  if (1 + 2 * a * b * c - a * a - b * b - c * c < 1e-5) return null;

  const weights = [0, 0, 0];
  for (let iteration = 0; iteration < 128; iteration++) {
    for (let i = 0; i < 3; i++) {
      let residual = target[i] / norms[i];
      for (let j = 0; j < 3; j++) {
        if (i !== j) residual -= correlation[i][j] * weights[j];
      }
      weights[i] = Math.max(0, residual);
    }
  }
  const rates = weights.map((weight, i) => weight * TOKENS_PER_MILLION / norms[i]);
  if (!rates.every(Number.isFinite)) return null;
  return Object.fromEntries(RATE_FIELDS.map((field, i) => [field, rates[i]]));
}

function fitReferenceShape(samples, reference) {
  const paid = samples.reduce((total, row) => total + row.credit, 0);
  const equivalent = samples.reduce((total, row) => total + cost(row.tokens, reference), 0);
  if (!(equivalent > 0)) return null;
  const ratio = paid / equivalent;
  const rates = RATE_FIELDS.map((field) => reference[field] * ratio);
  if (!rates.every(Number.isFinite)) return null;
  return Object.fromEntries(RATE_FIELDS.map((field, i) => [field, rates[i]]));
}

function aggregateError(samples, rate) {
  const blocks = Math.max(1, Math.min(8, Math.floor(samples.length / 5)));
  let error = 0;
  for (let i = 0; i < blocks; i++) {
    const from = Math.floor(i * samples.length / blocks);
    const to = Math.floor((i + 1) * samples.length / blocks);
    const difference = samples.slice(from, to).reduce((sum, row) => sum + cost(row.tokens, rate) - row.credit, 0);
    error += Math.abs(difference);
  }
  return error;
}

function fitVerifiedRates(samples, reference) {
  samples.sort((a, b) => a.at - b.at);
  const split = Math.floor(samples.length * 0.8);
  const training = samples.slice(0, split);
  const holdout = samples.slice(split);
  const candidate = fitRates(training, reference);
  const baseline = fitReferenceShape(training, reference);
  // 用连续时段的合计误差选单价，贴近报表的逐日聚合。
  if (candidate && (!baseline || aggregateError(holdout, candidate) <= aggregateError(holdout, baseline))) {
    const rate = fitRates(samples, reference);
    if (rate) return { ...rate, method: 'token-types' };
  }
  const rate = fitReferenceShape(samples, reference);
  return rate ? { ...rate, method: 'reference-shape' } : null;
}

/** 从网关 /usage/recent 的计费请求拟合每百万 Token 的积分单价。 */
export function fitQoderCreditRates(rows, { now, pricingFor } = {}) {
  const groups = new Map();
  for (const row of rows || []) {
    if (row?.billable !== true || row.error || row.cached_reported === false) continue;
    const at = Number(row.at) * 1000;
    if (!(at >= now - SAMPLE_AGE_MS && at <= now)) continue;
    const [prompt, cached, output, credit] = [row.prompt_tokens, row.cached_tokens, row.completion_tokens, row.credit];
    if (![prompt, cached, output].every(Number.isSafeInteger) || !Number.isFinite(credit)
        || prompt < cached || cached < 0 || output < 0 || credit <= 0 || prompt + output <= 0) continue;
    const pricing = pricingFor(row.upstream_model_key) || pricingFor(row.model) || pricingFor(row.requested_model);
    if (!pricing) continue;
    if (!groups.has(pricing.upstreamKey)) groups.set(pricing.upstreamKey, { reference: pricing.rate, samples: [] });
    groups.get(pricing.upstreamKey).samples.push({ at, tokens: [prompt - cached, cached, output], credit });
  }

  const rates = new Map();
  for (const [model, { reference, samples }] of groups) {
    if (samples.length < MIN_MODEL_SAMPLES) continue;
    const rate = fitVerifiedRates(samples, reference);
    if (rate) rates.set(model, { ...rate, samples: samples.length });
  }
  return Object.fromEntries(rates);
}
