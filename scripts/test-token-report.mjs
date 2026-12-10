import { mediaMcpHarness } from './helpers/media-mcp-harness.mjs';
const mediaToolConfig = { tools: {} };
const mediaTools = mediaMcpHarness(mediaToolConfig);
// 回归测试：Token 用量报表（数据 → HTML → PNG → 发群）。
//
// 需求（2026-10-21 用户）：「让 bot 能够看到 token 消耗日志，能够以图片形式响应
// 群友要求 token 消耗量相关问题」。
//
// 本测试锁住七件事：
//   ① 口径正确：今日/昨日/近 N 天/累计的加总与日期补齐（周末没说话要画成空柱）
//   ② 缓存命中率不会算出 >100% 的荒谬值（分母必须含 cacheRead）
//   ③ 模型名清洗保留渠道差异（global / cn 是不同池，合并会误导）
//   ④ HTML 自包含、转义到位（模型名里有特殊字符不会破版）
//   ⑤ 空数据/损坏数据不崩，渲染成"没有记录"而不是一堆 0
//   ⑥ 摘要与报表数字同源（模型追问时不会答出和图上不一致的数）
//   ⑦ 接线：MCP 工具、工具开关、preset、桥接端点、控制台按钮都在
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTokenReport, prettyModelName, humanAge, summarizeTokenReport, metricValue, normalizeReportView, normalizeReportMetric, normalizeReportDays } from '../plugins/media-tools/lib/token-report.js';
import { buildTokenReportHtml, escapeHtml } from '../plugins/media-tools/lib/token-report-html.js';
import { readConsoleSource } from './lib/console-src.mjs';
import { readConsoleUiSource } from './lib/console-ui-src.mjs';
import { createMediaMcpServices } from '../src/plugins/mcp-bridge-services.js';

let pass = 0, fail = 0, skip = 0;
const check = (n, c, e = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? '  ' + e : ''}`); };
const skipped = (n, why) => { skip++; console.log(`SKIP  ${n}  （${why}）`); };

const root = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Z]:)/, '$1') + '/..';

// 固定的"现在"，避免测试随真实时间漂移（跨日跑会随机失败）。
// 2026-10-21 20:00 +08:00 = 12:00 UTC
const NOW = Date.UTC(2026, 9, 21, 12, 0, 0);

// ── 1. 口径 ──
console.log('── 1. 口径 ──');
{
  const usage = {
    updatedAt: NOW - 5 * 60 * 1000,
    turns: 100,
    calls: 300,
    files: 3,
    days: {
      '2026-10-15': { input: 1000, output: 100, cacheRead: 10000, reasoning: 0, calls: 10 },
      '2026-10-19': { input: 5000, output: 500, cacheRead: 50000, reasoning: 0, calls: 50 },
      '2026-10-20': { input: 4000, output: 400, cacheRead: 40000, reasoning: 0, calls: 40 },
      '2026-10-21': { input: 3000, output: 300, cacheRead: 30000, reasoning: 0, calls: 30 }
    },
    models: {
      'global:deepseek-v4.1-flash': { input: 9000, output: 900, cacheRead: 90000, reasoning: 0, calls: 90 },
      'cn:deepseek-v4.1-flash': { input: 3000, output: 300, cacheRead: 30000, reasoning: 0, calls: 30 },
      'cn:glm-5.3': { input: 1000, output: 100, cacheRead: 10000, reasoning: 0, calls: 10 }
    }
  };
  const r = buildTokenReport(usage, { now: NOW });

  check('今日取对上', r.today.day === '2026-10-21' && r.today.input === 3000 && r.today.calls === 30);
  check('昨日取对上', r.yesterday.day === '2026-10-20' && r.yesterday.input === 4000);
  check('近 7 天包含今日与 10-15', r.recent.days === 7 && r.recent.input === 13000, String(r.recent.input));
  check('累计含全部天数', r.all.input === 13000 && r.all.calls === 130);
  check('天数覆盖正确', r.daysCovered === 4, String(r.daysCovered));
  check('首末日期正确', r.firstDay === '2026-10-15' && r.lastDay === '2026-10-21');

  // 柱状图必须按日历补齐 7 根，中间没说话的日子给 0（否则会画成"连续使用"）
  check('柱状图正好 7 根', r.bars.length === 7, String(r.bars.length));
  check('柱状图最后一天是今天', r.bars[6].day === '2026-10-21');
  const zeroDays = r.bars.filter((b) => b.total === 0).map((b) => b.day);
  check('空白日补成 0（不是缺行）', zeroDays.length === 3 && zeroDays.includes('2026-10-16'),
    zeroDays.join(','));
  check('空白日 pct 为 0', r.bars.filter((b) => b.total === 0).every((b) => b.pct === 0));
  check('峰值日 pct=100', r.bars[4].pct === 100, `10-19 → ${r.bars[4].pct}%`);

  // ② 缓存命中率：分母必须含 cacheRead，否则 30000/(3000) = 1000%
  check('缓存命中率不会超 100%', r.all.cacheHitRate <= 100, String(r.all.cacheHitRate));
  check('缓存命中率计算正确', r.today.cacheHitRate === 90.9,
    `30000/(3000+30000)=90.9%，实际 ${r.today.cacheHitRate}`);
  check('今日总输入 = 未缓存 + 缓存读', r.today.totalInput === 33000, String(r.today.totalInput));
  check('今日总 tokens 含输出', r.today.totalTokens === 33300, String(r.today.totalTokens));
  check('累计总输入包含所有缓存', r.all.totalInput === 143000, String(r.all.totalInput));
  check('柱状图用总 tokens（不是只算未缓存）', r.bars[4].total === 55500, String(r.bars[4].total));

  // ③ 模型名保留渠道
  check('模型名保留渠道前缀', prettyModelName('global:deepseek-v4.1-flash') === 'deepseek-v4.1-flash（global）');
  check('无前缀原样返回', prettyModelName('some-model') === 'some-model');
  check('空模型名有兜底', prettyModelName('') === '(未知模型)');
  check('两个渠道不合并', r.models.filter((m) => m.name.includes('deepseek-v4.1-flash')).length === 2);
  check('模型按总量降序', r.models[0].total >= r.models[1].total);
  check('占比合计约 100%', Math.abs(r.models.reduce((s, m) => s + m.share, 0) - 100) < 0.5,
    String(Math.round(r.models.reduce((s, m) => s + m.share, 0) * 10) / 10));

  // 新鲜度
  check('5 分钟前不算过期', r.stale === false && r.ageText === '5 分钟前', r.ageText);
  const old = buildTokenReport({ ...usage, updatedAt: NOW - 10 * 3600 * 1000 }, { now: NOW });
  check('10 小时前标记为过期', old.stale === true);
  check('ageText 说人话', humanAge(90 * 1000) === '2 分钟前' && humanAge(3 * 3600 * 1000) === '3 小时前');
}

// ── 2. 空数据与坏数据 ──
console.log('\n── 2. 空数据与坏数据 ──');
{
  const empty = buildTokenReport({ days: {}, models: {} }, { now: NOW });
  check('空数据 hasData=false', empty.hasData === false);
  check('空数据不崩、字段齐全', empty.today.input === 0 && empty.all.calls === 0 && empty.bars.length === 7);
  const html = buildTokenReportHtml(empty);
  // 注意别拿 CSS 注释里的示例串（"1.06B"）当判据——那是样式说明文字，不是正文数字。
  // 正确判据：空态里**没有数字卡区**，只有一句"没有记录"的说明。
  check('空数据渲染成"没有记录"而不是一堆 0',
    /没有可统计的用量|还没有找到/.test(html) && !/class="stats"/.test(html));
  check('空数据摘要说明原因', /还没有任何 Token 用量记录/.test(summarizeTokenReport(empty)));

  check('null 不崩', (() => { try { return buildTokenReport(null, { now: NOW }).hasData === false; } catch { return false; } })());
  check('未统计过（updatedAt=0）不崩',
    (() => { const x = buildTokenReport({ days: {}, updatedAt: 0 }, { now: NOW }); return x.ageText === '从未统计'; })());
  check('坏值当 0 处理', (() => {
    const x = buildTokenReport({ days: { '2026-10-21': { input: 'abc', output: null } } }, { now: NOW });
    return x.today.input === 0 && x.today.output === 0;
  })());
}

// ── 3. HTML ──
console.log('\n── 3. HTML ──');
{
  const usage = {
    updatedAt: NOW - 60 * 1000, turns: 9, calls: 19, files: 1,
    days: { '2026-10-21': { input: 1000, output: 200, cacheRead: 500, reasoning: 0, calls: 7 } },
    models: { 'evil<script>alert(1)</script>': { input: 1000, output: 200, cacheRead: 0, reasoning: 0, calls: 7 } }
  };
  const r = buildTokenReport(usage, { now: NOW });
  const html = buildTokenReportHtml(r, { title: 'Token 用量' });

  check('自包含（无外部资源）', !/<(?:img|link|script)[^>]+src=["']https?:/i.test(html) && !/@import/.test(html));
  check('内联了 CSS', /<style>/.test(html) && /\.chart\s*\{/.test(html));
  check('有量高脚本（Chrome CLI 无 full-page）', /data-h/.test(html) && /getBoundingClientRect/.test(html));
  check('模型名转义（不破版、不执行）', !/<script>alert/.test(html) && /&lt;script&gt;/.test(html));
  check('escapeHtml 处理引号', escapeHtml(`a"b'c<d>&`) === 'a&quot;b&#39;c&lt;d&gt;&amp;');
  check('标题出现在 h1 里', /<h1>Token 用量/.test(html));
  check('有过期提示位（未过期时不显示）', r.stale === false && !/数据已过期/.test(html));
  check('写清了"不是实时值"', /不是此刻的实时值/.test(html));
  check('写清了输入 token 是每次请求累加', /每次请求累加/.test(html));
  check('没有七天合计卡（用户要求删掉）', !/近 7 天合计|近 7 天总用量/.test(html));
  check('有今日总消耗/累计总消耗', /今日总消耗/.test(html) && /累计总消耗/.test(html));
  check('总消耗卡小字标未命中 token', /未命中 1.0K/.test(html));
  check('柱状图是分色堆叠（蓝/橙/绿渐变）', /linear-gradient\(to top/.test(html) && /#d08821/.test(html) && /#6a9a63/.test(html));
  check('按模型也是分色堆叠条', /class="mstack"/.test(html) && /linear-gradient\(to right/.test(html));
  check('命中率标在蓝段、未命中率已删除', /class="stack-label"[^>]*>命中/.test(html) && !/未命中 \d+(\.\d+)?%/.test(html));
  check('柱状图有图例', /class="legend"/.test(html) && /未命中缓存/.test(html) && /命中缓存/.test(html));
  check('柱顶显示总消耗', /class="bar-val"[^>]*>[^<]+/.test(html));
  check('没有编造金额', !/[¥$]\s*\d|元\/|美元|花费\s*\d/.test(html));

  const staleHtml = buildTokenReportHtml(buildTokenReport({ ...usage, updatedAt: NOW - 20 * 3600 * 1000 }, { now: NOW }));
  check('过期时显示黄标', /数据已过期/.test(staleHtml));

  // ── 多视图：同一份数据按不同口径出图 ──
  const trend = buildTokenReportHtml(r, { view: 'trend', metric: 'output' });
  check('趋势视图带当前口径标题', /最近 7 天 · 输出/.test(trend));
  check('趋势视图能按输出口径重画', /输出/.test(trend) && /class="chart"/.test(trend));
  const modelsView = buildTokenReportHtml(r, { view: 'models', metric: 'calls' });
  check('模型视图按调用次数排序展示', /按模型 · 模型调用次数/.test(modelsView) && /class="mstack"/.test(modelsView));
  const composition = buildTokenReportHtml(r, { view: 'composition' });
  check('构成视图是环形构成图', /conic-gradient/.test(composition) && /未缓存输入/.test(composition) && /缓存读/.test(composition));
  const noEff = buildTokenReportHtml(r, { view: 'efficiency' });
  check('回合效率无数据时明确空态', /暂无回合效率数据/.test(noEff));
  const effReport = buildTokenReport({ ...usage, turnMetrics: { day: '2026-10-21', totals: {
    turns: 10, sentMessages: 8, tokensPerTurn: 1200, tokensPerSentMessage: 1500,
    effectiveTokensPerTurn: 900, effectiveTokensPerSentMessage: 1100, modelCallsPerTurn: 1.2,
    toolCallsPerTurn: 1.5, cacheHitRatio: 0.9, uncachedInputPerTurn: 100,
    wakeTurns: 4, wakeWithoutReply: 1, wakeWithoutReplyTokens: 300,
    turnsWithOnlyWait: 1, turnsWithOnlyMarkRead: 0, toolResultCharsPerTurn: 200,
    promptCharsPerTurn: { total: 800 }
  } } }, { now: NOW });
  check('回合效率视图读取 turnMetrics', /tokens \/ 回合/.test(buildTokenReportHtml(effReport, { view: 'efficiency' })) && /缓存命中率/.test(buildTokenReportHtml(effReport, { view: 'efficiency' })));
  check('视图/指标/窗口归一化', normalizeReportView('bad') === 'overview' && normalizeReportMetric('bad') === 'tokens'
    && normalizeReportDays(14) === 14 && normalizeReportDays(5) === 7 && normalizeReportDays(30) === 30);
  const singleMetricNoView = buildTokenReportHtml(r, { metric: 'uncached' });
  check('只传单一口径未传 view 时自动切到趋势视图重画', /最近 7 天 · 未缓存输入/.test(singleMetricNoView));
  const multiModelReport = buildTokenReport({
    ...usage,
    models: {
      'a:low-calls': { input: 9000, output: 100, cacheRead: 90000, calls: 2 },
      'b:high-calls': { input: 1000, output: 100, cacheRead: 1000, calls: 50 }
    }
  }, { now: NOW });
  const sortedModelsHtml = buildTokenReportHtml(multiModelReport, { view: 'models', metric: 'calls' });
  check('按模型视图真正按所选口径降序排列', sortedModelsHtml.indexOf('high-calls') < sortedModelsHtml.indexOf('low-calls'));
  check('metricValue 四种 token 口径', metricValue({ input: 2, cacheRead: 3, output: 4, calls: 5 }, 'tokens') === 9
    && metricValue({ input: 2, cacheRead: 3, output: 4, calls: 5 }, 'input') === 5
    && metricValue({ input: 2, cacheRead: 3, output: 4, calls: 5 }, 'uncached') === 2
    && metricValue({ input: 2, cacheRead: 3, output: 4, calls: 5 }, 'calls') === 5);
}

// ── 4. 摘要与报表同源 ──
console.log('\n── 4. 摘要同源 ──');
{
  const usage = {
    updatedAt: NOW - 60 * 1000, turns: 9, calls: 19, files: 1,
    days: {
      '2026-10-20': { input: 2000000, output: 200000, cacheRead: 0, reasoning: 0, calls: 11 },
      '2026-10-21': { input: 1000000, output: 100000, cacheRead: 0, reasoning: 0, calls: 7 }
    },
    models: { 'm': { input: 3000000, output: 300000, cacheRead: 0, reasoning: 0, calls: 18 } }
  };
  const r = buildTokenReport(usage, { now: NOW });
  const s = summarizeTokenReport(r);
  check('摘要含今日总输入（1.00M）', /今日.*总输入 1\.00M/.test(s), s.split('\n')[0]);
  check('摘要含调用次数', /调用 7 次/.test(s));
  check('摘要含累计', /累计/.test(s) && /3\.00M/.test(s), s.split('\n')[3]);
  check('摘要与报表数字一致（今日 input）',
    String(r.today.input) === '1000000' && s.includes('1.00M'));
  check('摘要提到数据更新于', /数据更新于/.test(s));

  // 含插件/后台来源时，报表 HTML 和摘要同步展示来源构成
  const withSrc = buildTokenReport({
    ...usage,
    sources: {
      scopeDay: 'all',
      main: { totalTokens: 3300000, calls: 18 },
      plugins: { totalTokens: 500000, calls: 6 },
      background: { totalTokens: 100000, calls: 2 },
      other: { totalTokens: 600000, calls: 8 },
      total: { totalTokens: 3900000, calls: 26 },
      items: [
        { id: 'main', label: '主会话（QQ 聊天）', category: 'main', totalTokens: 3300000, calls: 18, share: 84.6 },
        { id: 'slang-research', label: '黑话词义研究', category: 'plugin', totalTokens: 500000, calls: 6, share: 12.8 },
        { id: 'episode', label: '情节摘要（记忆）', category: 'background', totalTokens: 100000, calls: 2, share: 2.6 }
      ]
    }
  }, { now: NOW });
  const withSrcHtml = buildTokenReportHtml(withSrc);
  const withSrcSummary = summarizeTokenReport(withSrc);
  check('含插件用量时总览 HTML 渲染按来源区块', /按来源（主会话 \/ 插件 \/ 后台）/.test(withSrcHtml) && /黑话词义研究/.test(withSrcHtml));
  check('含插件用量时摘要说明非主会话消耗', /其中非主会话消耗：600\.0K/.test(withSrcSummary) && /插件 500\.0K/.test(withSrcSummary));

  // 当天口径：传入 dayModels / todaySources 时，总览与模型视图都只展示当天，不把历史累计混进来
  const dailyReport = buildTokenReport({
    updatedAt: NOW - 60 * 1000,
    turns: 20,
    calls: 50,
    files: 2,
    days: {
      '2026-10-20': { input: 9000000, output: 900000, cacheRead: 90000000, calls: 40 },
      '2026-10-21': { input: 1000000, output: 100000, cacheRead: 9000000, calls: 10 }
    },
    models: {
      'old:historical-model': { input: 9000000, output: 900000, cacheRead: 90000000, calls: 40 },
      'cn:today-flash': { input: 1000000, output: 100000, cacheRead: 9000000, calls: 10 }
    },
    dayModels: {
      '2026-10-20': { 'old:historical-model': { input: 9000000, output: 900000, cacheRead: 90000000, calls: 40 } },
      '2026-10-21': { 'cn:today-flash': { input: 1000000, output: 100000, cacheRead: 9000000, calls: 10 } }
    },
    todaySources: {
      scopeDay: '2026-10-21',
      main: { totalTokens: 9500000, calls: 8 },
      plugins: { totalTokens: 600000, calls: 2 },
      background: { totalTokens: 0, calls: 0 },
      other: { totalTokens: 600000, calls: 2 },
      total: { totalTokens: 10100000, calls: 10 },
      items: [
        { id: 'main', label: '主会话（QQ 聊天）', category: 'main', totalTokens: 9500000, calls: 8, share: 94.1 },
        { id: 'x-posts', label: 'X 帖子翻译', category: 'plugin', totalTokens: 600000, calls: 2, share: 5.9 }
      ]
    }
  }, { now: NOW });
  const dailyOverviewHtml = buildTokenReportHtml(dailyReport);
  const dailyModelsHtml = buildTokenReportHtml(dailyReport, { view: 'models' });
  const dailySummary = summarizeTokenReport(dailyReport);
  check('有 dayModels 时按模型只取当天（不混入历史模型）',
    dailyReport.modelScope === '2026-10-21'
    && dailyReport.models.length === 1
    && dailyReport.models[0].raw === 'cn:today-flash'
    && dailyReport.models[0].share === 100);
  check('总览与模型视图标题明确标注今日日期且不出现历史模型',
    /今日按模型（2026-10-21）/.test(dailyOverviewHtml)
    && !dailyOverviewHtml.includes('historical-model')
    && /今日按来源（2026-10-21/.test(dailyOverviewHtml)
    && /今日按模型（2026-10-21）/.test(dailyModelsHtml)
    && !dailyModelsHtml.includes('historical-model'));
  check('摘要与当日按模型明细同源', /今日按模型（2026-10-21）.*today-flash/.test(dailySummary));

  const emptyTodayModels = buildTokenReport({
    updatedAt: NOW - 60 * 1000,
    days: { '2026-10-20': { input: 1000, output: 100, cacheRead: 0, calls: 1 } },
    models: { 'old:yesterday-only': { input: 1000, output: 100, cacheRead: 0, calls: 1 } },
    dayModels: { '2026-10-20': { 'old:yesterday-only': { input: 1000, output: 100, cacheRead: 0, calls: 1 } } }
  }, { now: NOW });
  const emptyTodayHtml = buildTokenReportHtml(emptyTodayModels);
  check('当天尚无模型调用时显示今日空态而不是回退历史累计',
    emptyTodayModels.models.length === 0
    && /今日（2026-10-21）还没有按模型的统计/.test(emptyTodayHtml)
    && !emptyTodayHtml.includes('yesterday-only'));

  // 官方 API 文档定价折算：只在文字摘要标注，绝不进入 PNG 报表图；未定价模型不强行标金额
  const pricedReport = buildTokenReport({
    updatedAt: NOW - 60 * 1000,
    turns: 30,
    calls: 60,
    files: 2,
    days: {
      '2026-10-20': { input: 1000000, output: 1000000, cacheRead: 1000000, calls: 20 },
      '2026-10-21': { input: 2000000, output: 1000000, cacheRead: 10000000, calls: 40 }
    },
    models: {
      'cn:deepseek-v4.1-flash': { input: 2000000, output: 1000000, cacheRead: 10000000, calls: 30 },
      'cn:glm-5.3': { input: 1000000, output: 1000000, cacheRead: 1000000, calls: 20 },
      'gemini-decision-1': { input: 1000000, output: 0, cacheRead: 0, calls: 10 },
      auto: { input: 500000, output: 100000, cacheRead: 0, calls: 5 }
    },
    dayModels: {
      '2026-10-20': {
        'cn:glm-5.3': { input: 1000000, output: 1000000, cacheRead: 1000000, calls: 20 }
      },
      '2026-10-21': {
        'cn:deepseek-v4.1-flash': { input: 2000000, output: 1000000, cacheRead: 10000000, calls: 30 },
        'gemini-decision-1': { input: 1000000, output: 0, cacheRead: 0, calls: 10 },
        auto: { input: 500000, output: 100000, cacheRead: 0, calls: 5 }
      }
    }
  }, { now: NOW });
  const pricedHtml = buildTokenReportHtml(pricedReport);
  const pricedSummary = summarizeTokenReport(pricedReport);
  // DeepSeek-Flash: offPeak = 2*1 + 10*0.02 + 1*4 = ¥6.20; peak = 2*2 + 10*0.04 + 1*8 = ¥12.40
  // DeepSeek-Flash 输出单项: offPeak = 1*4 = ¥4.00; peak = 1*8 = ¥8.00
  // GLM-5.3: 1*8 + 1*2 + 1*28 = ¥38.00
  // gemini-decision-1: 1*0.10 = $0.10
  const statsSlice = pricedHtml.slice(pricedHtml.indexOf('<div class="stats">'), pricedHtml.indexOf('<section class="sec">'));
  const chartsSlice = pricedHtml.slice(pricedHtml.indexOf('<section class="sec">'), pricedHtml.indexOf('<footer class="foot">'));
  check('顶部三张概览卡按官方 API 单价标出金额（今日总消耗 / 今日输出 / 累计总消耗）',
    /class="cost">官价[^<]*¥6\.20~¥12\.40 \+ \$0\.10/.test(statsSlice)
    && /class="cost">官价[^<]*¥4\.00~¥8\.00/.test(statsSlice)
    && /class="cost">官价[^<]*¥44\.20~¥50\.40 \+ \$0\.10/.test(statsSlice));
  check('下方统计图与按模型区域不标注任何金额符号', !/[¥$]\s*\d/.test(chartsSlice));
  check('摘要今日项标出 DeepSeek 空闲~高峰区间 + Gemini 美元金额',
    /今日（2026-10-21）.*¥6\.20~¥12\.40 \+ \$0\.10/.test(pricedSummary), pricedSummary.split('\n')[0]);
  check('摘要昨日项标出 GLM-5.3 固定人民币金额（¥38.00）',
    /昨日：.*¥38\.00/.test(pricedSummary), pricedSummary.split('\n')[1]);
  check('摘要按模型项对已定价模型标金额、未定价模型 auto 不标金额',
    /deepseek-v4\.1-flash（cn）.*¥6\.20~¥12\.40/.test(pricedSummary)
    && /gemini-decision-1.*\$0\.10/.test(pricedSummary)
    && !/auto[^；\n]*[¥$]/.test(pricedSummary));

  // DeepSeek 分峰谷时段精确计价：有 byTier 时输出单一精确金额而不是区间
  const { isDeepSeekPeakTime } = await import('../src/token-usage.js');
  check('DeepSeek 峰谷时段判定（北京时间工作日 9-12 / 14-18 为高峰，午休与周末为空闲）',
    isDeepSeekPeakTime(Date.parse('2026-11-27T10:30:00+08:00')) === true      // 周五 10:30 高峰
    && isDeepSeekPeakTime(Date.parse('2026-11-27T12:30:00+08:00')) === false  // 周五 12:30 午休空闲
    && isDeepSeekPeakTime(Date.parse('2026-11-27T15:00:00+08:00')) === true   // 周五 15:00 高峰
    && isDeepSeekPeakTime(Date.parse('2026-11-27T18:00:00+08:00')) === false  // 周五 18:00 空闲
    && isDeepSeekPeakTime(Date.parse('2026-11-29T10:30:00+08:00')) === false  // 周日 10:30 空闲
  );
  const tieredReport = buildTokenReport({
    updatedAt: NOW - 60 * 1000,
    days: { '2026-10-21': { input: 2000000, output: 1000000, cacheRead: 10000000, calls: 20 } },
    models: {
      'DeepSeek-Flash': {
        input: 2000000, output: 1000000, cacheRead: 10000000, calls: 20,
        byTier: {
          peak: { input: 1000000, output: 500000, cacheRead: 5000000, calls: 10 },     // 2 + 0.2 + 4 = ¥6.20
          offPeak: { input: 1000000, output: 500000, cacheRead: 5000000, calls: 10 }   // 1 + 0.1 + 2 = ¥3.10
        }
      }
    },
    dayModels: {
      '2026-10-21': {
        'DeepSeek-Flash': {
          input: 2000000, output: 1000000, cacheRead: 10000000, calls: 20,
          byTier: {
            peak: { input: 1000000, output: 500000, cacheRead: 5000000, calls: 10 },
            offPeak: { input: 1000000, output: 500000, cacheRead: 5000000, calls: 10 }
          }
        }
      }
    }
  }, { now: NOW });
  const tieredHtml = buildTokenReportHtml(tieredReport);
  check('DeepSeek 分峰谷精确算成单一金额（¥9.30，输出单项 ¥6.00）且不再出现区间波浪号',
    tieredReport.officialPricing.todayText === '约 ¥9.30'
    && tieredReport.officialPricing.todayOutputText === '约 ¥6.00'
    && /class="cost">官价 约 ¥9\.30<\/div>/.test(tieredHtml)
    && /class="cost">官价 约 ¥6\.00<\/div>/.test(tieredHtml));
}

// ── 5. 渲染（真实浏览器，可选）──
console.log('\n── 5. 渲染 ──');
{
  const { findBrowser } = await import('../plugins/media-tools/lib/feature-menu-render.js');
  if (!findBrowser()) {
    skipped('真实渲染 PNG', '本机没有 Chrome/Edge');
  } else {
    const { renderTokenReport, REPORT_WIDTH } = await import('../plugins/media-tools/lib/token-report-render.js');
    const usage = {
      updatedAt: NOW - 60 * 1000, turns: 9, calls: 19, files: 1,
      days: {
        '2026-10-19': { input: 5000000, output: 500000, cacheRead: 0, reasoning: 0, calls: 40 },
        '2026-10-20': { input: 4000000, output: 400000, cacheRead: 0, reasoning: 0, calls: 30 },
        '2026-10-21': { input: 3000000, output: 300000, cacheRead: 0, reasoning: 0, calls: 20 }
      },
      models: {
        'global:deepseek-v4.1-flash': { input: 9000000, output: 900000, cacheRead: 0, reasoning: 0, calls: 80 },
        'cn:glm-5.3': { input: 3000000, output: 300000, cacheRead: 0, reasoning: 0, calls: 10 }
      }
    };
    const r = buildTokenReport(usage, { now: NOW });
    const t0 = Date.now();
    const out = await renderTokenReport(r, { force: true });
    const ms = Date.now() - t0;
    if (!out.ok) {
      check('渲染成功', false, out.error);
    } else {
      check('渲染成功', true, `${Math.round(out.bytes / 1024)}KB / ${ms}ms`);
      check('宽度固定 1080', out.width === REPORT_WIDTH, String(out.width));
      check('高度合理（不是一整条细线）', out.height > 400 && out.height < 4000, String(out.height));
      check('单次渲染在 15 秒内', ms < 15000, `${ms}ms`);
      // 第二次必须命中缓存（同一份数据不该重复起浏览器）
      const again = await renderTokenReport(r);
      check('同数据第二次命中缓存', again.ok && again.cached === true);
      check('缓存文件在 state/token-report 下', /state[\\/]token-report[\\/]token-report-[0-9a-f]{16}\.png$/.test(out.file), out.file);
      const trendOut = await renderTokenReport(r, { force: true, view: 'trend', metric: 'output' });
      check('趋势视图可渲染 PNG', trendOut.ok && trendOut.height > 300, trendOut.ok ? `${trendOut.width}x${trendOut.height}` : trendOut.error);
      const compositionOut = await renderTokenReport(r, { force: true, view: 'composition' });
      check('构成视图可渲染 PNG', compositionOut.ok && compositionOut.height > 300, compositionOut.ok ? `${compositionOut.width}x${compositionOut.height}` : compositionOut.error);
    }
  }
}

// ── 6. 接线 ──
console.log('\n── 6. 接线 ──');
{
  const bridge = readConsoleSource();
  // R4.7-3：渲染/发送/缓存清理已移到命令层，接线断言跟着看命令模块。
  const tokenCommands = fs.readFileSync(path.join(root, 'src', 'console', 'commands', 'token.js'), 'utf8');

  const mcp = fs.readFileSync(path.join(root, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const preset = fs.readFileSync(path.join(root, 'dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml'), 'utf8');
  const html = readConsoleUiSource({ unescape: true });
  const { TOOL_FLAGS, toolNamesOf } = await import('../src/tool-flags.js');

  check('MCP 注册了 qq_token_report', mediaTools.has('qq_token_report'));
  check('MCP 工具受 tokenReport 开关控制', (() => { mediaToolConfig.tools.tokenReport = false; const off = !mediaTools.get('qq_token_report').isEnabled(); delete mediaToolConfig.tools.tokenReport; return off && mediaTools.get('qq_token_report').isEnabled(); })());
  check('工具清单里有 tokenReport', TOOL_FLAGS.some((x) => x.flag === 'tokenReport' && x.tools.includes('qq_token_report')));
  check('工具清单总工具数已同步', toolNamesOf().includes('qq_token_report'));

  check('桥接有发群端点', /pathname === '\/api\/socialV2\/token-report'/.test(bridge));
  check('桥接有控制台预览端点', /pathname === '\/api\/socialV2\/token-report-image'/.test(bridge));
  check('发群端点要求 agent token', /发送 Token 报表必须携带 agent token/.test(bridge));
  check('发群端点检查工具开关', /v2ToolEnabled\('tokenReport'\)/.test(bridge));
  check('预览端点返回 PNG', /'content-type': 'image\/png'/.test(bridge));
  check('返回值带与图同源的摘要', /summary: [^\n]*summarizeTokenReport\(report\)/.test(tokenCommands));
  check('支持 fresh 重算', /refresh'\) === '1'/.test(bridge) && /await refresh\(\{\}\)/.test(tokenCommands));
  check('会清理旧报表缓存', /pruneTokenReportCache\?\.\(/.test(tokenCommands));

  check('preset 有 Token 用量规则', /【Token 用量/.test(preset));
  check('preset 禁止编数字', /不要自己算，也不要凭印象编数字|不要编一段数字冒充统计/.test(preset));
  check('preset 工具清单列出报表工具', /qq_token_report：生成 \*\*Token 用量统计图\*\*/.test(preset));

  check('控制台有生成报表按钮', /id="tokenReport"/.test(html));
  check('控制台有预览容器', /id="tokenReportPreview"/.test(html));
  check('控制台预览不落明文令牌到 URL', !/token-report-image\?.*consoleToken/.test(html));
  const tokenRoute = fs.readFileSync(path.join(root, 'src', 'console', 'routes', '05-token.js'), 'utf8');
  check('预览/发群端点接受 view/metric/range', /searchParams\.get\('view'\)/.test(tokenRoute)
    && /searchParams\.get\('metric'\)/.test(tokenRoute) && /searchParams\.get\('range'\)/.test(tokenRoute));
  check('命令层把 range 传给 buildTokenReport', /normalizeRangeDays\(range\)/.test(tokenCommands));
  let mcpUrl = '';
  const services = createMediaMcpServices(async (url) => { mcpUrl = url; return { ok: true }; });
  await services.tokenReport({ key: 'group:1', token: 't', fresh: true, view: 'trend', metric: 'output', range: 14 });
  check('MCP 桥接透传报表口径', /view=trend/.test(mcpUrl) && /metric=output/.test(mcpUrl) && /range=14/.test(mcpUrl) && /refresh=1/.test(mcpUrl));

  // 命令层兜底：模型漏传 view/metric/range 时，自动从会话未读消息补齐多口径参数；模型显式传了非默认值时以模型为准
  const { createTokenCommands } = await import('../src/console/commands/token.js');
  {
    let renderedOpts = null;
    let builtRange = null;
    const convs = new Map([
      ['group:123', { unread: [
        { plain: '看看近14天未缓存token趋势', isSelf: false },
        { plain: '@群友 看看近30天的token构成图', addressedElsewhere: true }
      ], recentMessages: [] }]
    ]);
    const cmds = createTokenCommands({
      live: { currentMode: 'whale', tokenUsage: { updatedAt: NOW, days: { '2026-10-21': { input: 10, output: 2, cacheRead: 0, calls: 1 } }, models: {} } },
      socialV2: { paused: false, conversations: convs },
      modeAllowed: () => true,
      buildTokenReport: (u, o) => { builtRange = o?.recentDays; return buildTokenReport(u, { ...o, now: NOW }); },
      renderTokenReport: async (_rep, opts) => { renderedOpts = opts; return { ok: true, file: 'dummy.png', bytes: 2048, cached: true }; },
      summarizeTokenReport,
      onebotSendImageFile: async () => {}
    });
    const fallbackRes = await cmds.sendReport({ key: 'group:123', kind: 'group', id: 123, view: null, metric: null, range: null });
    check('模型漏传多口径参数时跳过指向他人的消息并补齐', fallbackRes.ok && renderedOpts?.view === 'trend' && renderedOpts?.metric === 'uncached' && builtRange === 14);
    const explicitRes = await cmds.sendReport({ key: 'group:123', kind: 'group', id: 123, view: 'composition', metric: 'output', range: 30 });
    check('模型显式传非默认多口径参数时优先按模型执行', explicitRes.ok && renderedOpts?.view === 'composition' && renderedOpts?.metric === 'output' && builtRange === 30);
  }

  // CSP 必须放行 blob:（2026-10-21 实测坑）：预览用 fetch → Blob → createObjectURL，
  // 而 `default-src 'self'` **不包含 blob: 协议**，图片会被静默拦掉——
  // img 在、complete=true、naturalWidth=0，页面上只剩 alt 文字，控制台也无报错。
  // CSP 现在是**多行字符串拼接**（2026-10-22 为加 media-src/connect-src 拆开的），
  // 所以不能再用 `'...': "([^"]+)"` 抠单行字面量——那样只能拿到第一段。
  // 改成：把整个 SECURITY_HEADERS 块取出来，去掉换行与 + 拼接符，再按分号判断。
  const cspBlock = (() => {
    const i = bridge.indexOf("'Content-Security-Policy':");
    if (i < 0) return '';
    const j = bridge.indexOf('Cache-Control', i);
    return bridge.slice(i, j).replace(/\s*\+\s*/g, '').replace(/\\n/g, '');
  })();
  check('CSP 放行 blob: 图片', /img-src[^;]*blob:/.test(cspBlock), cspBlock.slice(0, 90));
  check('CSP 没有放宽 script-src 到 blob:', !/script-src[^;]*blob:/.test(cspBlock));
  check('CSP 仍限制脚本为 self', /script-src 'self'/.test(cspBlock));

  // 默认开启
  
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败${skip ? ` / ${skip} 跳过` : ''}`);
process.exit(fail === 0 ? 0 : 1);
