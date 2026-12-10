import assert from 'node:assert/strict';
import fs from 'node:fs';
import { estimateBucketCost, fitQoderCreditRates } from '../src/qoder-credit-estimator.js';
import { resolveModelPricing } from '../src/qoder-credits.js';

// 本机网关 /usage/recent 同源 JSONL 中 Qwen Flash 的计费记录，仅保留三类 Token 数与扣分。
const fixture = JSON.parse(fs.readFileSync(new URL('../test-fixtures/qoder-credit-samples.json', import.meta.url), 'utf8'));
const now = Date.UTC(2026, 11, 1, 12);
const options = { now, pricingFor: resolveModelPricing };
const rows = fixture.map(([prompt, cached, output, credit], i) => ({
  at: now / 1000 - fixture.length + i,
  model: 'Qwen3.8-Flash',
  prompt_tokens: prompt,
  cached_tokens: cached,
  completion_tokens: output,
  credit,
  billable: true,
  cached_reported: true
}));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail++;
    console.log(`FAIL  ${name}  ${error.stack}`);
  }
}

check('按模型从真实计费样本拟合未缓存输入、缓存读取、输出的积分单价', () => {
  const trained = fitQoderCreditRates(rows, options);
  assert.deepEqual(Object.keys(trained), ['qfmodel']);
  const rate = trained.qfmodel;
  assert.equal(rate.samples, rows.length);
  assert.equal(rate.method, 'token-types');
  assert.ok(Math.abs(rate.in - 27.75) < 0.2);
  assert.ok(Math.abs(rate.cached - 2.23) < 0.2);
  assert.ok(Math.abs(rate.out - 60) < 0.2);
});

check('未计费、错误、超窗或缓存记录不可用的请求不进入拟合', () => {
  const invalid = [
    { billable: false },
    { error: 'HTTP 500' },
    { cached_reported: false },
    { cached_tokens: rows[0].prompt_tokens + 1 },
    { at: now / 1000 - 15 * 86400 },
    { at: now / 1000 + 1 },
    { credit: 0 },
    { credit: 'not a number' }
  ].map((change) => ({ ...rows[0], credit: 10000, ...change }));
  assert.deepEqual(fitQoderCreditRates([...rows, ...invalid], options), fitQoderCreditRates(rows, options));
});

check('小样本、三类 Token 无法独立辨识或验证表现退化时回退', () => {
  assert.deepEqual(fitQoderCreditRates(rows.slice(0, 10), options), {});
  const fixedMix = rows.map((row) => ({ ...row, prompt_tokens: 500, cached_tokens: 200, completion_tokens: 40 }));
  assert.equal(fitQoderCreditRates(fixedMix, options).qfmodel.method, 'reference-shape');
  const changedPricing = rows.map((row, i) => i < 42 ? row : {
    ...row,
    credit: ((row.prompt_tokens - row.cached_tokens) * 5 + row.cached_tokens * 1.2 + row.completion_tokens * 20) / 1e6
  });
  assert.equal(fitQoderCreditRates(changedPricing, options).qfmodel.method, 'reference-shape');
});

check('已拟合积分单价独立于美元折算倍率，参考价兜底保留手动倍率', () => {
  const bucket = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 };
  const reference = { in: 0.28, cached: 0.028, out: 0.42 };
  const settings = { creditsPerUsd: 100, calibrationFactor: 2 };
  const estimate = estimateBucketCost(bucket, reference, { ...settings, creditRate: { in: 50, cached: 1.5, out: 200 } });
  assert.deepEqual(estimate, { priced: true, usd: 0.728, rawCredits: 251.5, credits: 251.5 });
  assert.equal(estimateBucketCost(bucket, reference, settings).credits, 145.6);
});

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
