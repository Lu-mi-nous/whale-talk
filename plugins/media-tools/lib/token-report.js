// Token 消耗报表：把 state/token-usage.json 的聚合结果整理成"给人看"的报表数据。
//
// 需求（2026-10-21 用户）：「让 bot 能够看到 token 消耗日志，能够以图片形式响应
// 群友要求 token 消耗量相关问题」。
//
// ── 分三层，各管一件事 ──────────────────────────────────────────────────
//
//   token-report.js        纯数据：把按天/按模型的累计值算成今日、昨日、近 7 天、
//                          累计、每模型占比、每日柱状条的相对高度。**不做 IO、不渲染。**
//   token-report-html.js   纯字符串：数据 → 自包含 HTML（内联 CSS，无外部依赖）。
//   token-report-render.js IO：HTML → Chrome 无头截图 → PNG（按内容指纹缓存）。
//
// 为什么拆这么细：数据可以单测（不用浏览器、不用磁盘），渲染可以复用功能菜单那套
// 截图逻辑，桥接只负责"取数 → 渲染 → 发图"。三者任一坏了都能单独定位。
//
// ── 数值口径（很重要，别把"用量"说成"花费"）────────────────────────────
//
// inputTokens 是**逐次请求的输入**累加：同一段对话上下文每次请求都要重发一遍，
// 所以它天然远大于"实际新读进去的字数"。cacheReadTokens 更夸张——命中缓存的部分
// 也会计进 input？不会，DSH 里它们是分开的字段，本模块也分开显示。
// 图像里一律标"Token 用量"，不出现"花了多少钱"，因为没有单价数据，不该瞎算。
import { humanTokens } from '../../../src/plugin-api/format.js';
import {
  formatOfficialApiCost,
  priceDaysFromDayModels,
  priceModelBucket,
  priceModelsMap
} from './official-api-pricing.js';

/** 上海时区的 YYYY-MM-DD。 */
function dayKeyOf(ms) {
  try {
    return new Date(Number(ms)).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  } catch {
    return '';
  }
}

/** 日期字符串往前推 n 天（按日历日，不按 24 小时）。 */
function shiftDay(day, delta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ''));
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** 未命中缓存的输入。 */
const uncachedOf = (v) => Number(v?.input) || 0;
/** 总输入 = 未缓存输入 + 缓存读（即 provider 的 prompt_tokens）。 */
const totalInputOf = (v) => (Number(v?.input) || 0) + (Number(v?.cacheRead) || 0);
/** 总 token = 总输入 + 输出。 */
const totalTokensOf = (v) => totalInputOf(v) + (Number(v?.output) || 0);
const hitRateOf = (v) => {
  const total = totalInputOf(v);
  return total > 0 ? Math.round(((Number(v?.cacheRead) || 0) / total) * 1000) / 10 : 0;
};

/** 把若干天的用量相加。 */
function sumDays(days, keys) {
  const out = { input: 0, output: 0, cacheRead: 0, reasoning: 0, calls: 0 };
  for (const k of keys) {
    const v = days?.[k];
    if (!v) continue;
    out.input += Number(v.input) || 0;
    out.output += Number(v.output) || 0;
    out.cacheRead += Number(v.cacheRead) || 0;
    out.reasoning += Number(v.reasoning) || 0;
    out.calls += Number(v.calls) || 0;
  }
  out.totalInput = out.input + out.cacheRead;
  out.totalTokens = out.totalInput + out.output;
  out.cacheHitRate = hitRateOf(out);
  return out;
}

/**
 * 模型名清洗。
 *
 * 实测会话里出现的是 `global:deepseek-v4.1-flash`、`cn:deepseek-v4.1-flash` 这种
 * "供应商前缀:模型名"的形态。前缀对群友没意义（他们只关心用的什么模型），
 * 但**合并会误导**：同名模型走了两个渠道，实际是两个不同的计费/限流池。
 * 所以保留原名，只把前缀换成括号注释，让图上一眼看出「同一个模型还有两个来源」。
 */
export function prettyModelName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '(未知模型)';
  const m = /^([a-z0-9_-]+):(.+)$/i.exec(s);
  if (!m) return s;
  return `${m[2]}（${m[1]}）`;
}

/**
 * 生成报表数据。
 *
 * @param {{days?:Object, models?:Object, turns?:number, calls?:number, updatedAt?:number, files?:number}} usage
 *   state/token-usage.json 的内容
 * @param {object} opts
 *   - now         当前时间（默认 Date.now()；测试可注入）
 *   - recentDays  柱状图显示多少天（默认 7）
 *   - topModels   模型明细最多列几个（默认 5）
 *   - staleMs     超过多久算"数据过期"（默认 6 小时，供图上标注）
 * @returns {object} 供 HTML 渲染的纯数据
 */
export function buildTokenReport(usage, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const dayCount = Math.max(3, Math.min(30, Number(opts.recentDays) || 7));
  const topModels = Math.max(1, Math.min(12, Number(opts.topModels) || 5));
  const staleMs = Math.max(0, Number(opts.staleMs) || 6 * 3600 * 1000);

  const days = usage?.days && typeof usage.days === 'object' ? usage.days : {};
  const hasDayModels = Boolean(usage?.dayModels && typeof usage.dayModels === 'object' && !Array.isArray(usage.dayModels));
  const models = usage?.models && typeof usage.models === 'object' ? usage.models : {};
  const allKeys = Object.keys(days).filter(Boolean).sort();

  const today = dayKeyOf(now);
  const yesterday = shiftDay(today, -1);
  const modelScope = hasDayModels ? today : 'all';
  const activeModels = hasDayModels
    ? (usage.dayModels[today] && typeof usage.dayModels[today] === 'object' ? usage.dayModels[today] : {})
    : models;

  // 近 N 天：**按日历补齐**（没说话的那天记 0），否则柱状图会把
  // 10-18 和 10-21 画成相邻两根，看起来像连续使用，其实是跳着的。
  const recent = [];
  for (let i = dayCount - 1; i >= 0; i--) {
    const d = shiftDay(today, -i);
    recent.push({ day: d, ...sumDays(days, [d]) });
  }

  // 柱高用**总 token**（未缓存输入 + 缓存读 + 输出），这才是 provider 口径。
  // 以前只算 input+output（漏掉 cacheRead），会把 4B 的日用量画成 150M 的柱子。
  const peak = Math.max(1, ...recent.map((d) => totalTokensOf(d)));
  const bars = recent.map((d) => ({
    day: d.day,
    label: d.day.slice(5),           // MM-DD
    input: d.input,
    uncachedInput: uncachedOf(d),
    cacheRead: d.cacheRead,
    output: d.output,
    calls: d.calls,
    totalInput: totalInputOf(d),
    total: totalTokensOf(d),
    // 相对高度（0~100）。空白天给 0，渲染层画成一条底线而不是齐平的柱子。
    pct: Math.round((totalTokensOf(d) / peak) * 100),
    humanTotal: humanTokens(totalTokensOf(d))
  }));

  const todaySum = sumDays(days, [today]);
  const yesterdaySum = sumDays(days, [yesterday]);
  const recentSum = sumDays(days, recent.map((d) => d.day));
  const allSum = sumDays(days, allKeys);

  // 按模型：有 dayModels 时固定取当天（与顶部今日口径一致），缺 dayModels 时兼容回退全量 models。
  // 按总 token 降序取前 N，其余合并成"其它"，避免模型过多把图撑长。
  const modelList = Object.entries(activeModels).map(([name, v]) => ({
    raw: name,
    name: prettyModelName(name),
    input: Number(v.input) || 0,
    uncachedInput: Number(v.input) || 0,
    output: Number(v.output) || 0,
    cacheRead: Number(v.cacheRead) || 0,
    reasoning: Number(v.reasoning) || 0,
    calls: Number(v.calls) || 0,
    byTier: v.byTier || null,
    totalInput: totalInputOf(v),
    total: totalTokensOf(v)
  })).filter((m) => m.total > 0 || m.calls > 0).sort((a, b) => b.total - a.total);

  const shown = modelList.slice(0, topModels);
  const rest = modelList.slice(topModels);
  if (rest.length) {
    shown.push({
      raw: '(其它)',
      name: `其它 ${rest.length} 个模型`,
      input: rest.reduce((s, x) => s + x.input, 0),
      uncachedInput: rest.reduce((s, x) => s + x.input, 0),
      output: rest.reduce((s, x) => s + x.output, 0),
      cacheRead: rest.reduce((s, x) => s + x.cacheRead, 0),
      reasoning: rest.reduce((s, x) => s + x.reasoning, 0),
      calls: rest.reduce((s, x) => s + x.calls, 0),
      totalInput: rest.reduce((s, x) => s + x.totalInput, 0),
      total: rest.reduce((s, x) => s + x.total, 0)
    });
  }
  const modelPeak = Math.max(1, ...shown.map((m) => m.total));
  const modelTotalSum = shown.reduce((s, x) => s + x.total, 0);
  const shareDenom = modelScope === 'all'
    ? (allSum.totalTokens > 0 ? allSum.totalTokens : modelTotalSum)
    : (modelTotalSum > 0 ? modelTotalSum : todaySum.totalTokens);
  const modelRows = shown.map((m) => {
    const cost = m.raw === '(其它)' ? priceModelsMap(Object.fromEntries(rest.map((x) => [x.raw, x]))) : priceModelBucket(m.raw, m);
    return {
      ...m,
      pct: Math.round((m.total / modelPeak) * 100),
      share: shareDenom > 0
        ? Math.round((m.total / shareDenom) * 1000) / 10
        : 0,
      humanTotal: humanTokens(m.total),
      humanInput: humanTokens(m.input),
      humanTotalInput: humanTokens(m.totalInput),
      humanOutput: humanTokens(m.output),
      officialCost: cost.priced ? cost : null,
      officialCostText: formatOfficialApiCost(cost)
    };
  });

  // 官方 API 文档定价折算（用于报表顶部三张数字卡与同源文字摘要；不标在柱状图/条形图上）。
  const todayCost = hasDayModels ? priceModelsMap(usage.dayModels[today]) : null;
  const todayOutputCost = hasDayModels ? priceModelsMap(usage.dayModels[today], { outputOnly: true }) : null;
  const yesterdayCost = hasDayModels ? priceModelsMap(usage.dayModels[yesterday]) : null;
  const recentCost = hasDayModels ? priceDaysFromDayModels(usage.dayModels, recent.map((d) => d.day)) : null;
  const allCost = priceModelsMap(models);
  const officialPricing = {
    today: todayCost?.priced ? todayCost : null,
    todayText: formatOfficialApiCost(todayCost),
    todayOutput: todayOutputCost?.priced ? todayOutputCost : null,
    todayOutputText: formatOfficialApiCost(todayOutputCost),
    yesterday: yesterdayCost?.priced ? yesterdayCost : null,
    yesterdayText: formatOfficialApiCost(yesterdayCost),
    recent: recentCost?.priced ? recentCost : null,
    recentText: formatOfficialApiCost(recentCost),
    all: allCost.priced ? allCost : null,
    allText: formatOfficialApiCost(allCost),
    hasDeepSeekRange: Boolean(todayCost?.hasRange || todayOutputCost?.hasRange || yesterdayCost?.hasRange || recentCost?.hasRange || allCost.hasRange)
  };

  // 缓存命中率：cacheRead / (input + cacheRead)。
  // 这是"这次请求里有多少是直接读缓存、不用重新算"的直观比例。
  // 分母用 input + cacheRead 而不是只 input：两个字段是分开统计的，
  // 只拿 input 当分母会算出 >100% 的荒谬值（实测 cacheRead 是 input 的 10 倍量级）。
  const cacheHitRate = (s) => {
    const denom = (Number(s.input) || 0) + (Number(s.cacheRead) || 0);
    return denom > 0 ? Math.round(((Number(s.cacheRead) || 0) / denom) * 1000) / 10 : 0;
  };

  const updatedAt = Number(usage?.updatedAt) || 0;
  const ageMs = updatedAt ? Math.max(0, now - updatedAt) : 0;

  return {
    generatedAt: now,
    updatedAt,
    // 数据来自哪次统计：图上要标出来，否则群友会以为这是"此刻实时"的数
    stale: !updatedAt || ageMs > staleMs,
    ageText: updatedAt ? humanAge(ageMs) : '从未统计',
    daysCovered: allKeys.length,
    firstDay: allKeys[0] ?? '',
    lastDay: allKeys[allKeys.length - 1] ?? '',
    turns: Number(usage?.turns) || 0,
    calls: Number(usage?.calls) || 0,
    files: Number(usage?.files) || 0,
    today: { day: today, ...todaySum, cacheHitRate: cacheHitRate(todaySum) },
    yesterday: { day: yesterday, ...yesterdaySum, cacheHitRate: cacheHitRate(yesterdaySum) },
    recent: { days: dayCount, ...recentSum, cacheHitRate: cacheHitRate(recentSum) },
    all: { ...allSum, cacheHitRate: cacheHitRate(allSum) },
    bars,
    models: modelRows,
    modelCount: modelList.length,
    modelScope,
    officialPricing,
    // 按来源明细（优先使用当日口径 todaySources，缺省回退全量 sources）。
    sources: usage?.todaySources && Array.isArray(usage.todaySources.items)
      ? usage.todaySources
      : (usage?.sources && Array.isArray(usage.sources.items) ? usage.sources : null),
    // 回合效率来自 turnMetrics（可选）；没有数据时 efficiency=null，渲染层给空态。
    efficiency: efficiencyOf(opts.turnMetrics || usage?.turnMetrics),
    // 没有数据时渲染层要显示"还没有用量记录"而不是一堆 0
    hasData: allKeys.length > 0
  };
}

/** "3 分钟前" / "5 小时前" 这类人话。 */
export function humanAge(ms) {
  const s = Math.max(0, Math.round(Number(ms) / 1000));
  if (s < 60) return '刚刚';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

// ── 报表视图 / 口径 ─────────────────────────────────────────────────────
//
// 同一份 usage 数据可以被切成不同图：总览、趋势、模型、构成、回合效率。
// 视图与指标只影响“怎么画”，不影响取数与口径；PNG 缓存按实际 HTML 变化，
// 因此也会按 view/metric 自动失效。
export const REPORT_VIEWS = Object.freeze(['overview', 'trend', 'models', 'composition', 'efficiency']);
export const REPORT_METRICS = Object.freeze(['tokens', 'input', 'uncached', 'cacheRead', 'output', 'calls']);

export const METRIC_META = Object.freeze({
  tokens: { label: '总 tokens', short: '总 tokens', color: '#347083' },
  input: { label: '总输入（含缓存）', short: '总输入', color: '#4f899c' },
  uncached: { label: '未缓存输入', short: '未缓存', color: '#d08821' },
  cacheRead: { label: '缓存读', short: '缓存读', color: '#347083' },
  output: { label: '输出', short: '输出', color: '#6a9a63' },
  calls: { label: '模型调用次数', short: '调用', color: '#8a6db1' }
});

export function normalizeReportView(value) {
  const v = String(value ?? '').trim();
  return REPORT_VIEWS.includes(v) ? v : 'overview';
}

export function normalizeReportMetric(value) {
  const v = String(value ?? '').trim();
  return REPORT_METRICS.includes(v) ? v : 'tokens';
}

/** 报表窗口：7 / 14 / 30 天；其他值回落到默认 7。 */
export function normalizeReportDays(value, fallback = 7) {
  const n = Math.round(Number(value) || 0);
  return [7, 14, 30].includes(n) ? n : fallback;
}

/** 从日/模型聚合行里取指定口径的值。 */
export function metricValue(row, metric = 'tokens') {
  const input = Number(row?.uncachedInput ?? row?.input) || 0;
  const cacheRead = Number(row?.cacheRead) || 0;
  const output = Number(row?.output) || 0;
  const totalInput = Number(row?.totalInput) || (input + cacheRead);
  const total = Number(row?.total) || (totalInput + output);
  switch (normalizeReportMetric(metric)) {
    case 'input': return totalInput;
    case 'uncached': return input;
    case 'cacheRead': return cacheRead;
    case 'output': return output;
    case 'calls': return Number(row?.calls) || 0;
    case 'tokens':
    default: return total;
  }
}

function efficiencyOf(turnMetrics) {
  const t = turnMetrics?.totals;
  if (!t || !Number(t.turns)) return null;
  return {
    day: String(turnMetrics.day || ''),
    turns: Number(t.turns) || 0,
    sentMessages: Number(t.sentMessages) || 0,
    tokensPerTurn: Number(t.tokensPerTurn) || 0,
    tokensPerSentMessage: Number(t.tokensPerSentMessage) || 0,
    effectiveTokensPerTurn: Number(t.effectiveTokensPerTurn) || 0,
    effectiveTokensPerSentMessage: Number(t.effectiveTokensPerSentMessage) || 0,
    modelCallsPerTurn: Number(t.modelCallsPerTurn) || 0,
    toolCallsPerTurn: Number(t.toolCallsPerTurn) || 0,
    cacheHitRatio: Number(t.cacheHitRatio) || 0,
    uncachedInputPerTurn: Number(t.uncachedInputPerTurn) || 0,
    wakeTurns: Number(t.wakeTurns) || 0,
    wakeWithoutReply: Number(t.wakeWithoutReply) || 0,
    wakeWithoutReplyTokens: Number(t.wakeWithoutReplyTokens) || 0,
    turnsWithOnlyWait: Number(t.turnsWithOnlyWait) || 0,
    turnsWithOnlyMarkRead: Number(t.turnsWithOnlyMarkRead) || 0,
    toolResultCharsPerTurn: Number(t.toolResultCharsPerTurn) || 0,
    promptCharsPerTurn: Number(t.promptCharsPerTurn?.total) || 0
  };
}

/**
 * 一句话摘要（给 MCP 工具返回给模型的文本用）。
 *
 * 为什么要给文本而不只给图：模型需要知道"图里是什么"，才能在群友追问时回答，
 * 也才不会在图发出去后又凭印象胡说数字。这段文字和图上数字**同源**。
 */
export function summarizeTokenReport(r) {
  if (!r?.hasData) return '还没有任何 Token 用量记录（可能是桥接刚启用，或 DSH 会话目录里没有本项目的记录）。';
  const f = (x) => humanTokens(x);
  const op = r.officialPricing || {};
  const costTag = (txt) => (txt ? `（按官方 API ${txt}）` : '');
  const lines = [
    `今日（${r.today.day}）：总输入 ${f(r.today.totalInput)}（未缓存 ${f(r.today.input)} / 缓存读 ${f(r.today.cacheRead)}，命中 ${r.today.cacheHitRate}%）/ 输出 ${f(r.today.output)}，调用 ${r.today.calls} 次${costTag(op.todayText)}`,
    `昨日：总输入 ${f(r.yesterday.totalInput)}（未缓存 ${f(r.yesterday.input)} / 缓存读 ${f(r.yesterday.cacheRead)}）/ 输出 ${f(r.yesterday.output)}，调用 ${r.yesterday.calls} 次${costTag(op.yesterdayText)}`,
    `近 ${r.recent.days} 天：总输入 ${f(r.recent.totalInput)} / 输出 ${f(r.recent.output)}，调用 ${r.recent.calls} 次${costTag(op.recentText)}`,
    `累计（${r.daysCovered} 天，截至 ${r.lastDay}）：总输入 ${f(r.all.totalInput)}（未缓存 ${f(r.all.input)} / 缓存读 ${f(r.all.cacheRead)}，命中 ${r.all.cacheHitRate}%）/ 输出 ${f(r.all.output)}，调用 ${r.all.calls} 次${costTag(op.allText)}`
  ];
  const view = normalizeReportView(r.activeView);
  const metric = normalizeReportMetric(r.activeMetric);
  const meta = METRIC_META[metric] || METRIC_META.tokens;
  const fmtVal = (v) => (metric === 'calls' ? `${Number(v || 0)} 次` : f(v));
  const modelItemText = (m, valStr) => `${m.name} ${valStr}${m.officialCostText ? `（${m.officialCostText}）` : ''}`;
  if (view === 'trend') {
    lines.push(`当前图表：趋势视图（近 ${r.recent.days} 天 · ${meta.label}）——窗口合计 ${fmtVal(metricValue(r.recent, metric))}${costTag(op.recentText)}，今日 ${fmtVal(metricValue(r.today, metric))}${costTag(op.todayText)}`);
  } else if (view === 'models') {
    const scopePrefix = r.modelScope && r.modelScope !== 'all' ? `今日（${r.modelScope}）` : '';
    const top = Array.isArray(r.models)
      ? r.models
        .filter((m) => m.raw !== '(其它)')
        .slice()
        .sort((a, b) => metricValue(b, metric) - metricValue(a, metric))
        .slice(0, 5)
        .map((m) => modelItemText(m, fmtVal(metricValue(m, metric))))
      : [];
    if (top.length) lines.push(`当前图表：${scopePrefix}按模型视图（${meta.label}）——前列：${top.join('；')}`);
    else lines.push(`当前图表：${scopePrefix}按模型视图（${meta.label}）——暂无模型调用记录`);
  } else if (view === 'composition') {
    lines.push(`当前图表：构成视图——未缓存输入 ${f(r.all.input)} / 缓存读 ${f(r.all.cacheRead)} / 输出 ${f(r.all.output)}（累计总计 ${f(r.all.totalTokens)}，缓存命中率 ${r.all.cacheHitRate}%）${costTag(op.allText)}`);
  } else if (view === 'efficiency') {
    const e = r.efficiency;
    if (e) {
      lines.push(`当前图表：回合效率视图（${e.day || '今日'}）——${e.turns} 回合 / 发送 ${e.sentMessages} 条，${f(e.tokensPerTurn)} tokens/回合（有效 ${f(e.effectiveTokensPerTurn)}），无发言唤醒 ${e.wakeWithoutReply}/${e.wakeTurns}（浪费 ${f(e.wakeWithoutReplyTokens)}）`);
    } else {
      lines.push('当前图表：回合效率视图——暂无回合效率数据');
    }
  } else if (r.modelScope && r.modelScope !== 'all' && Array.isArray(r.models) && r.models.length) {
    const top = r.models
      .filter((m) => m.raw !== '(其它)')
      .slice(0, 5)
      .map((m) => modelItemText(m, `${f(m.total)} / ${m.share}%`));
    if (top.length) lines.push(`今日按模型（${r.modelScope}）：${top.join('；')}`);
  }
  if (r.sources?.other?.totalTokens > 0) {
    const parts = [];
    if (r.sources.plugins?.totalTokens > 0) parts.push(`插件 ${f(r.sources.plugins.totalTokens)}`);
    if (r.sources.background?.totalTokens > 0) parts.push(`后台 ${f(r.sources.background.totalTokens)}`);
    const srcDay = r.sources.scopeDay && r.sources.scopeDay !== 'all' ? `${r.sources.scopeDay}，` : '';
    lines.push(`其中非主会话消耗：${f(r.sources.other.totalTokens)}${(srcDay || parts.length) ? `（${srcDay}${parts.join(' / ')}）` : ''}`);
  }
  const hasAnyCost = Boolean(op.todayText || op.yesterdayText || op.recentText || op.allText || (Array.isArray(r.models) && r.models.some((m) => m.officialCostText)));
  if (hasAnyCost) {
    lines.push(`金额口径：按各模型官方 API 文档单价分峰谷时段折算${op.hasDeepSeekRange ? '（缺时段记录的历史按空闲~高峰区间）' : '（DeepSeek 按北京时间工作日 9-12/14-18 点高峰、其余空闲半价）'}，不含无官方定价的模型（如 auto）。`);
  }
  lines.push(`数据更新于 ${r.ageText}${r.stale ? '（已过期，图上的数字不是此刻实时值）' : ''}`);
  return lines.join('\n');
}
