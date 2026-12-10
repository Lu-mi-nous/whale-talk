// T5：Token 效率指标报表（读 state/turn-metrics.json，按天/会话输出 KPI）。
//
// 用法：
//   node scripts/turn-metrics-report.mjs                 # 今天
//   node scripts/turn-metrics-report.mjs --day 2026-10-28
//   node scripts/turn-metrics-report.mjs --all           # 全部可用日期
//   node scripts/turn-metrics-report.mjs --compare 2026-10-27,2026-10-28
//   node scripts/turn-metrics-report.mjs --json
//   node scripts/turn-metrics-report.mjs --day 2026-11-18 --detail --key group:10001
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTurnMetrics, deriveMetrics } from '../src/turn-metrics.js';
import { summarizeMemoryUsage } from '../src/token-service.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 ? String(args[i + 1] ?? fallback) : fallback;
};
const has = (name) => args.includes(name);

const metrics = createTurnMetrics({ file: path.join(root, 'state', 'turn-metrics.json') });
const today = metrics.stats().day;
const key = flag('--key');
if (key && !/^(group|private):\d+$/.test(key)) throw new Error('--key 应为 group:群号 或 private:QQ号');
let summarizer = {};
try {
  const ledger = JSON.parse(fs.readFileSync(path.join(root, 'state', 'token-usage.json'), 'utf8').replace(/^\uFEFF/, ''));
  summarizer = ledger.summarizer || {};
} catch { /* 背景账本缺失时仍可读取回合指标 */ }

function stats(day) {
  const result = metrics.stats({ day });
  const background = summarizeMemoryUsage(summarizer, result.day);
  return {
    ...result,
    totals: key ? (result.perKey[key] || deriveMetrics()) : result.totals,
    memoryBackground: key ? (background.perKey[key] || {}) : background.bySource
  };
}

const pick = (s) => ({
  day: s.day,
  turns: s.totals.turns,
  sent: s.totals.sentMessages,
  tokensPerTurn: s.totals.tokensPerTurn,
  effectiveTokensPerTurn: s.totals.effectiveTokensPerTurn,
  tokensPerSentMessage: s.totals.tokensPerSentMessage,
  effectiveTokensPerSentMessage: s.totals.effectiveTokensPerSentMessage,
  uncachedInputPerSentMessage: s.totals.uncachedInputPerSentMessage,
  outputPerSentMessage: s.totals.outputPerSentMessage,
  modelCallsPerSentMessage: s.totals.modelCallsPerSentMessage,
  modelCallsPerTurn: s.totals.modelCallsPerTurn,
  toolCallsPerTurn: s.totals.toolCallsPerTurn,
  uncachedInputPerTurn: s.totals.uncachedInputPerTurn,
  cacheReadPerTurn: s.totals.cacheReadPerTurn,
  outputPerTurn: s.totals.outputPerTurn,
  wakeWithoutReply: s.totals.wakeWithoutReply,
  wakeWithoutReplyTokens: s.totals.wakeWithoutReplyTokens,
  turnsWithOnlyWait: s.totals.turnsWithOnlyWait,
  turnsWithOnlyMarkRead: s.totals.turnsWithOnlyMarkRead,
  toolResultCharsPerTurn: s.totals.toolResultCharsPerTurn,
  cacheHitRatio: s.totals.cacheHitRatio,
  promptCharsPerTurn: s.totals.promptCharsPerTurn,
  wakePrompts: s.totals.wakePrompts,
  memoryBackground: s.memoryBackground
});

if (has('--json')) {
  const day = flag('--day', '');
  const out = has('--all')
    ? metrics.stats().availableDays.map((d) => pick(stats(d)))
    : [pick(stats(day || undefined))];
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

const printOne = (s, title) => {
  const t = s.totals;
  console.log(`\n== ${title || s.day}${key ? ` · ${key}` : ''} ==`);
  console.log(`回合 ${t.turns} ｜ 发送消息 ${t.sentMessages} ｜ 唤醒 ${t.wakeTurns}（无发言 ${t.wakeWithoutReply}）`);
  console.log(`tokens/回合 ${t.tokensPerTurn} ｜ 有效(未缓存+输出)/回合 ${t.effectiveTokensPerTurn} ｜ tokens/消息 ${t.tokensPerSentMessage} ｜ 缓存命中 ${(t.cacheHitRatio * 100).toFixed(1)}%`);
  console.log(`模型调用/回合 ${t.modelCallsPerTurn} ｜ 工具调用/回合 ${t.toolCallsPerTurn} ｜ 工具结果字符/回合 ${t.toolResultCharsPerTurn}`);
  console.log(`每条已发送消息 ｜ 未缓存输入 ${t.uncachedInputPerSentMessage} ｜ 输出 ${t.outputPerSentMessage} ｜ 模型调用 ${t.modelCallsPerSentMessage}`);
  console.log(`未缓存输入/回合 ${t.uncachedInputPerTurn} ｜ 缓存读/回合 ${t.cacheReadPerTurn} ｜ 输出/回合 ${t.outputPerTurn}`);
  console.log(`无发言唤醒 tokens ${t.wakeWithoutReplyTokens} ｜ 只有 wait 的回合 ${t.turnsWithOnlyWait} ｜ 只有 mark_read 的回合 ${t.turnsWithOnlyMarkRead}`);
  console.log(`提示分项/回合 ${JSON.stringify(t.promptCharsPerTurn)}`);
  printWakePrompt('已接受的唤醒提示', t.wakePrompts.totals);
  for (const [source, m] of Object.entries(s.memoryBackground)) {
    const label = source === 'episode' ? '情节摘要' : '陪伴抽取';
    const avgMs = m.calls > 0 ? Math.round(m.elapsedMs / m.calls) : 0;
    console.log(`${label} ${m.calls} 次 ｜ 未缓存 ${m.input} / 缓存读 ${m.cacheRead} / 输出 ${m.output} Token ｜ 平均 ${avgMs}ms ｜ 网关失败 ${m.gatewayFailures} ｜ 解析失败 ${m.invalidOutputs} ｜ 缺 usage ${m.missingUsage}`);
  }
};

function printWakePrompt(label, sample) {
  if (!sample?.prompts) return;
  console.log(`${label} ${sample.prompts} 份 ｜ 总提示 ${sample.promptChars} 字符 ｜ 记忆 ${sample.memoryChars} 字符`);
  if (Object.keys(sample.sections).length) console.log(`  分项字符合计 ${JSON.stringify(sample.sections)}`);
  if (Object.keys(sample.budgetChars).length) console.log(`  格式器预算合计 ${JSON.stringify(sample.budgetChars)}`);
}

const totalOf = (d) => (Number(d?.input) || 0) + (Number(d?.cacheRead) || 0) + (Number(d?.output) || 0);
const printDimTable = (map, label, { tool = false } = {}) => {
  const rows = Object.entries(map || {})
    .sort((a, b) => totalOf(b[1]) - totalOf(a[1]))
    .slice(0, 12);
  if (!rows.length) return;
  console.log(`\n${label}`);
  for (const [name, d] of rows) {
    if (tool) {
      console.log(`  ${name}: 调用 ${d.calls} ｜ 结果 ${d.resultChars} 字符 ｜ 错误 ${d.errors}`);
    } else {
      console.log(`  ${name}: 回合 ${d.turns} ｜ 输入(未缓存) ${d.input} / 缓存读 ${d.cacheRead} / 输出 ${d.output} ｜ 发言 ${d.sent} ｜ 无发言 ${d.noReply}（${d.noReplyTokens} tokens）`);
    }
  }
};
const printDetails = (s) => {
  const t = s.totals;
  printDimTable(t.byReason, '按唤醒原因');
  for (const [reason, sample] of Object.entries(t.wakePrompts.byReason)) printWakePrompt(`  ${reason}`, sample);
  printDimTable(t.byRole, '按角色');
  printDimTable(t.byMode, '按模式');
  printDimTable(t.byHour, '按小时（回合开始）');
  printDimTable(t.byTool, '按工具', { tool: true });
};

const compare = flag('--compare', '');
if (compare) {
  const [a, b] = compare.split(',').map((x) => x.trim()).filter(Boolean);
  const pickDelta = (from, to) => {
    const keys = ['tokensPerTurn', 'effectiveTokensPerTurn', 'tokensPerSentMessage', 'effectiveTokensPerSentMessage', 'uncachedInputPerSentMessage', 'outputPerSentMessage', 'modelCallsPerSentMessage', 'modelCallsPerTurn', 'toolCallsPerTurn', 'uncachedInputPerTurn', 'cacheReadPerTurn', 'outputPerTurn', 'toolResultCharsPerTurn', 'cacheHitRatio'];
    const out = {};
    for (const k of keys) {
      const delta = Number(to[k]) - Number(from[k]);
      out[k] = { before: from[k], after: to[k], delta: Math.round(delta * 100) / 100, pct: Number(from[k]) > 0 ? Math.round((delta / from[k]) * 1000) / 10 : null };
    }
    return out;
  };
  const one = pick(stats(a));
  const two = pick(stats(b));
  console.log(JSON.stringify({ compare: { before: one, after: two, delta: pickDelta(one, two) } }, null, 2));
  process.exit(0);
}

if (has('--all')) {
  for (const d of metrics.stats().availableDays) printOne(stats(d));
} else {
  const one = stats(flag('--day', '') || undefined);
  printOne(one, flag('--day', '') || today);
  if (has('--detail')) printDetails(one);
}
