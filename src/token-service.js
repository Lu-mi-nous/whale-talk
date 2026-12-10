// Token 用量服务（R3-8）：统计 DSH 转录、摘要器记账与定时刷新。
//
// 只负责 token-usage.json 的聚合/落盘；报表渲染仍在 token-report 模块。
import fs from 'node:fs';
import path from 'node:path';
import { aggregateTokenUsage, dayKey, humanTokens, priceTierOf } from './token-usage.js';

const MEMORY_SOURCES = ['episode', 'companion'];
const UNATTRIBUTED_MODEL = '(本地网关/未记录模型)';

const SOURCE_META = Object.freeze({
  main: { id: 'main', pluginId: '', label: '主会话（QQ 聊天）', category: 'main', kind: 'dsh' },
  'slang-research': { id: 'slang-research', pluginId: 'slang', label: '黑话词义研究', category: 'plugin', kind: 'dsh' },
  'slang-extract': { id: 'slang-extract', pluginId: 'slang', label: '黑话采集', category: 'plugin', kind: 'gateway' },
  'x-posts': { id: 'x-posts', pluginId: 'x-posts', label: 'X 帖子翻译', category: 'plugin', kind: 'gateway' },
  'content-review': { id: 'content-review', pluginId: 'content-review', label: '内容审查', category: 'plugin', kind: 'gateway' },
  'decision-gate': { id: 'decision-gate', pluginId: '', label: '唤醒预判（Decisions）', category: 'background', kind: 'gateway' },
  episode: { id: 'episode', pluginId: '', label: '情节摘要（记忆）', category: 'background', kind: 'gateway' },
  companion: { id: 'companion', pluginId: '', label: '陪伴记忆抽取', category: 'background', kind: 'gateway' },
  'summarizer-legacy': { id: 'summarizer-legacy', pluginId: '', label: '历史摘要器（未分类）', category: 'background', kind: 'gateway' }
});

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, reasoning: 0, calls: 0 });
const emptyObservation = () => ({
  ...emptyUsage(), elapsedMs: 0, gatewayFailures: 0, invalidOutputs: 0, missingUsage: 0
});

function addUsage(bucket, usage = {}) {
  bucket.calls = (Number(bucket.calls) || 0) + 1;
  bucket.input = (Number(bucket.input) || 0) + (Number(usage.input) || 0);
  bucket.output = (Number(bucket.output) || 0) + (Number(usage.output) || 0);
  bucket.cacheRead = (Number(bucket.cacheRead) || 0) + (Number(usage.cacheRead) || 0);
  const reasoning = Number(usage.reasoning) || 0;
  if (reasoning || bucket.reasoning !== undefined) {
    bucket.reasoning = (Number(bucket.reasoning) || 0) + reasoning;
  }
}

function addCounters(target, src = {}) {
  if (!src || typeof src !== 'object') return target;
  target.input = (Number(target.input) || 0) + (Number(src.input) || 0);
  target.output = (Number(target.output) || 0) + (Number(src.output) || 0);
  target.cacheRead = (Number(target.cacheRead) || 0) + (Number(src.cacheRead) || 0);
  target.reasoning = (Number(target.reasoning) || 0) + (Number(src.reasoning) || 0);
  target.calls = (Number(target.calls) || 0) + (Number(src.calls) || 0);
  if (src.byTier && typeof src.byTier === 'object') {
    const dstTier = target.byTier || (target.byTier = {});
    for (const tier of ['peak', 'offPeak']) {
      const st = src.byTier[tier];
      if (!st || typeof st !== 'object') continue;
      const dt = dstTier[tier] || (dstTier[tier] = { input: 0, output: 0, cacheRead: 0, calls: 0 });
      dt.input += Number(st.input) || 0;
      dt.output += Number(st.output) || 0;
      dt.cacheRead += Number(st.cacheRead) || 0;
      dt.calls += Number(st.calls) || 0;
    }
  }
  return target;
}

function addObservationCounters(target, src = {}) {
  if (!src || typeof src !== 'object') return target;
  addCounters(target, src);
  target.elapsedMs = (Number(target.elapsedMs) || 0) + (Number(src.elapsedMs) || 0);
  target.gatewayFailures = (Number(target.gatewayFailures) || 0) + (Number(src.gatewayFailures) || 0);
  target.invalidOutputs = (Number(target.invalidOutputs) || 0) + (Number(src.invalidOutputs) || 0);
  target.missingUsage = (Number(target.missingUsage) || 0) + (Number(src.missingUsage) || 0);
  return target;
}

function bumpModelMap(map, model, usage = {}) {
  const m = String(model || '').trim();
  if (!m) return;
  const target = map[m] || (map[m] = emptyUsage());
  addCounters(target, usage);
}

function addModelCall(bucket, model, usage = {}, atMs = 0) {
  const m = String(model || '').trim();
  if (!m) return;
  bucket.models ||= {};
  const target = bucket.models[m] || (bucket.models[m] = emptyUsage());
  addUsage(target, usage);
  if (atMs > 0) {
    const tier = priceTierOf(atMs);
    const byTier = target.byTier || (target.byTier = {});
    const tb = byTier[tier] || (byTier[tier] = { input: 0, output: 0, cacheRead: 0, calls: 0 });
    tb.input += Number(usage.input) || 0;
    tb.output += Number(usage.output) || 0;
    tb.cacheRead += Number(usage.cacheRead) || 0;
    tb.calls += 1;
  }
}

function deriveBucket(v = {}) {
  const input = Number(v.input) || 0;
  const cacheRead = Number(v.cacheRead) || 0;
  const output = Number(v.output) || 0;
  const reasoning = Number(v.reasoning) || 0;
  const calls = Number(v.calls) || 0;
  const totalInput = input + cacheRead;
  const totalTokens = totalInput + output;
  return {
    ...v,
    input,
    cacheRead,
    output,
    reasoning,
    calls,
    totalInput,
    totalTokens,
    cacheHitRate: totalInput > 0 ? Math.round((cacheRead / totalInput) * 1000) / 10 : 0
  };
}

function hasUsageActivity(v = {}) {
  return (Number(v.input) || 0) > 0
    || (Number(v.cacheRead) || 0) > 0
    || (Number(v.output) || 0) > 0
    || (Number(v.reasoning) || 0) > 0
    || (Number(v.calls) || 0) > 0
    || (Number(v.gatewayFailures) || 0) > 0
    || (Number(v.invalidOutputs) || 0) > 0;
}

function addObservation(bucket, source, usage, atMs = 0) {
  bucket.bySource ||= {};
  const stats = bucket.bySource[source] ||= emptyObservation();
  if (usage.status === 'invalid-output') {
    stats.invalidOutputs += 1;
    return;
  }
  addUsage(stats, usage);
  stats.elapsedMs += Number(usage.elapsedMs) || 0;
  if (usage.status === 'gateway-error') stats.gatewayFailures += 1;
  if (usage.hasUsage === false) stats.missingUsage += 1;
  if (usage.model) addModelCall(stats, usage.model, usage, atMs);
}

function recordObservationInto(bucket, usage = {}, model = '', atMs = 0) {
  if (usage.status === 'invalid-output') {
    bucket.invalidOutputs = (Number(bucket.invalidOutputs) || 0) + 1;
    return;
  }
  addUsage(bucket, usage);
  bucket.elapsedMs = (Number(bucket.elapsedMs) || 0) + (Number(usage.elapsedMs) || 0);
  if (usage.status === 'gateway-error') bucket.gatewayFailures = (Number(bucket.gatewayFailures) || 0) + 1;
  if (usage.hasUsage === false) bucket.missingUsage = (Number(bucket.missingUsage) || 0) + 1;
  if (model) addModelCall(bucket, model, usage, atMs);
}

function summarizeSources(summarizer, scopeDay, sources) {
  const bySource = {};
  const perKey = {};
  for (const [key, history] of Object.entries(summarizer || {})) {
    if (!/^(group|private):\d+$/.test(key)) continue;
    const bucket = scopeDay ? history?.days?.[scopeDay] : history;
    for (const source of sources) {
      const stats = bucket?.bySource?.[source];
      if (!stats) continue;
      const session = perKey[key] ||= {};
      session[source] = stats;
      const total = bySource[source] ||= emptyObservation();
      addObservationCounters(total, stats);
    }
  }
  return { scopeDay: scopeDay || 'all', bySource, perKey };
}

/** 拆解单个 summarizer 桶（全时段或单日），确保 episode/companion/legacy/slang 零重叠。 */
function extractSummarizerParts(bucket = {}) {
  const episode = bucket?.bySource?.episode ? addObservationCounters(emptyObservation(), bucket.bySource.episode) : emptyObservation();
  const companion = bucket?.bySource?.companion ? addObservationCounters(emptyObservation(), bucket.bySource.companion) : emptyObservation();
  const slang = bucket?.bySource?.slang ? addObservationCounters(emptyObservation(), bucket.bySource.slang) : emptyObservation();
  const legacyOnly = emptyUsage();
  for (const f of ['input', 'output', 'cacheRead', 'reasoning', 'calls']) {
    const top = Number(bucket?.[f]) || 0;
    const classified = (Number(episode[f]) || 0) + (Number(companion[f]) || 0);
    legacyOnly[f] = Math.max(0, top - classified);
  }
  return { episode, companion, slang, legacyOnly };
}

/**
 * 把 token-usage.json 的全部来源（主会话 + 插件 DSH + 插件网关 + 后台摘要器）按非重叠维度拆解。
 * scopeDay 为空时汇总全时段，否则只取 YYYY-MM-DD 当天。
 */
export function summarizeTokenSources(data = {}, scopeDay = '', { summarizerAutoModels } = {}) {
  const raw = data && typeof data === 'object' ? data : {};
  const day = String(scopeDay || '').trim();

  // 1. 主会话（DSH state-agents）
  const mainBucket = { ...emptyUsage(), turns: 0, files: 0 };
  if (day) {
    addCounters(mainBucket, raw.days?.[day]);
  } else {
    for (const v of Object.values(raw.days || {})) addCounters(mainBucket, v);
    mainBucket.turns = Number(raw.turns) || 0;
    mainBucket.files = Number(raw.files) || 0;
  }

  const items = [];
  items.push({
    ...SOURCE_META.main,
    ...deriveBucket(mainBucket),
    turns: mainBucket.turns,
    files: mainBucket.files
  });

  // 2. DSH 插件会话（如黑话词义研究 state-slang-agent）
  for (const [id, dp] of Object.entries(raw.dshPlugins || {})) {
    if (!dp || typeof dp !== 'object') continue;
    const meta = SOURCE_META[id] || {
      id,
      pluginId: String(dp.pluginId || id),
      label: String(dp.label || id),
      category: 'plugin',
      kind: 'dsh'
    };
    const b = { ...emptyUsage(), turns: 0, files: 0 };
    if (day) {
      addCounters(b, dp.days?.[day]);
    } else {
      for (const v of Object.values(dp.days || {})) addCounters(b, v);
      b.turns = Number(dp.turns) || 0;
      b.files = Number(dp.files) || 0;
    }
    if (hasUsageActivity(b)) {
      items.push({
        ...meta,
        label: String(dp.label || meta.label),
        ...deriveBucket(b),
        turns: b.turns,
        files: b.files
      });
    }
  }

  // 3. 实时记账插件 / 后台模块（x-posts、content-review、decision-gate、自定义插件等）
  for (const [pid, p] of Object.entries(raw.plugins || {})) {
    if (!p || typeof p !== 'object') continue;
    const meta = SOURCE_META[pid] || {
      id: pid,
      pluginId: pid,
      label: String(p.label || pid),
      category: p.category === 'background' ? 'background' : 'plugin',
      kind: 'gateway'
    };
    const src = day ? (p.days?.[day] || null) : p;
    const b = addObservationCounters(emptyObservation(), src || {});
    if (hasUsageActivity(b)) {
      items.push({
        ...meta,
        label: String(p.label || meta.label),
        category: p.category === 'background' ? 'background' : meta.category,
        ...deriveBucket(b)
      });
    }
  }

  // 4. 摘要器域（黑话采集 + 情节摘要 + 陪伴记忆 + 历史未分类摘要器）
  const epTotal = emptyObservation();
  const compTotal = emptyObservation();
  const slangTotal = emptyObservation();
  const legacyTotal = emptyUsage();
  const summaryModels = summarizerAutoModels ? { episode: {}, companion: {}, slang: {} } : null;
  for (const [key, history] of Object.entries(raw.summarizer || {})) {
    if (!/^(group|private):\d+$/.test(key)) continue;
    const scoped = day ? history?.days?.[day] : history;
    if (!scoped) continue;
    const parts = extractSummarizerParts(scoped);
    addObservationCounters(epTotal, parts.episode);
    addObservationCounters(compTotal, parts.companion);
    addObservationCounters(slangTotal, parts.slang);
    addCounters(legacyTotal, parts.legacyOnly);
    if (summaryModels) {
      for (const source of Object.keys(summaryModels)) {
        mergeSourceModelsInto(summaryModels[source], parts[source], scoped.bySource?.[source]?.models, summarizerAutoModels[source]);
      }
    }
  }
  for (const [id, bucket, models] of [
    ['slang-extract', slangTotal, summaryModels?.slang],
    ['episode', epTotal, summaryModels?.episode],
    ['companion', compTotal, summaryModels?.companion],
    ['summarizer-legacy', legacyTotal]
  ]) {
    if (hasUsageActivity(bucket)) {
      items.push({
        ...SOURCE_META[id],
        ...deriveBucket(bucket),
        ...(models ? { models } : {})
      });
    }
  }

  // 分类汇总
  const pluginSum = emptyUsage();
  const bgSum = emptyUsage();
  const otherSum = emptyUsage();
  const grandSum = emptyUsage();
  for (const item of items) {
    addCounters(grandSum, item);
    if (item.category === 'plugin') {
      addCounters(pluginSum, item);
      addCounters(otherSum, item);
    } else if (item.category === 'background') {
      addCounters(bgSum, item);
      addCounters(otherSum, item);
    }
  }

  const grandDerived = deriveBucket(grandSum);
  const categoryRank = { main: 0, plugin: 1, background: 2 };
  const decorated = items
    .map((item) => ({
      ...item,
      share: grandDerived.totalTokens > 0
        ? Math.round((item.totalTokens / grandDerived.totalTokens) * 1000) / 10
        : 0
    }))
    .sort((a, b) => (categoryRank[a.category] ?? 9) - (categoryRank[b.category] ?? 9)
      || b.totalTokens - a.totalTokens
      || b.calls - a.calls);

  return {
    scopeDay: day || 'all',
    main: deriveBucket(mainBucket),
    plugins: deriveBucket(pluginSum),
    background: deriveBucket(bgSum),
    other: deriveBucket(otherSum),
    total: grandDerived,
    items: decorated
  };
}

/** 把一个来源的 models 与总体差额（未记录模型的历史调用）并入目标 modelMap。 */
function mergeSourceModelsInto(targetModels, bucket, explicitModels, autoModel = '') {
  const covered = emptyUsage();
  if (explicitModels && typeof explicitModels === 'object') {
    for (const [m, v] of Object.entries(explicitModels)) {
      if (!v || typeof v !== 'object') continue;
      const model = autoModel && m.trim().toLowerCase() === 'auto' ? autoModel : m;
      bumpModelMap(targetModels, model, v);
      addCounters(covered, v);
    }
  }
  const rem = emptyUsage();
  for (const f of ['input', 'output', 'cacheRead', 'reasoning', 'calls']) {
    rem[f] = Math.max(0, (Number(bucket?.[f]) || 0) - (Number(covered[f]) || 0));
  }
  if (hasUsageActivity(rem)) bumpModelMap(targetModels, UNATTRIBUTED_MODEL, rem);
}

/**
 * 将原始 token-usage.json 合并为「主会话 + 插件 + 后台摘要」统一口径（不修改入参）。
 * 用于控制台读模型与 Token 报表生成，确保今日/累计/按日/按模型都把插件用量算进去。
 */
export function mergeTokenUsage(raw = {}, { summarizerAutoModels = {} } = {}) {
  if (!raw || typeof raw !== 'object') return raw;
  if (raw.merged === true) return raw;

  const days = {};
  const models = {};
  const dayModels = {};
  const addDay = (d, v) => {
    if (!d || !v || typeof v !== 'object') return;
    const target = days[d] || (days[d] = emptyUsage());
    addCounters(target, v);
  };
  const addDayModel = (d, m, v) => {
    if (!d || !m || !v || typeof v !== 'object') return;
    const dm = dayModels[d] || (dayModels[d] = {});
    bumpModelMap(dm, m, v);
  };

  // 1. 主会话
  for (const [d, v] of Object.entries(raw.days || {})) addDay(d, v);
  for (const [m, v] of Object.entries(raw.models || {})) bumpModelMap(models, m, v);
  for (const [d, mm] of Object.entries(raw.dayModels || {})) {
    for (const [m, v] of Object.entries(mm || {})) addDayModel(d, m, v);
  }
  let turns = Number(raw.turns) || 0;
  let files = Number(raw.files) || 0;
  let extraCalls = 0;

  // 2. DSH 插件工作区（如黑话词义研究）
  for (const dp of Object.values(raw.dshPlugins || {})) {
    if (!dp || typeof dp !== 'object') continue;
    for (const [d, v] of Object.entries(dp.days || {})) addDay(d, v);
    for (const [m, v] of Object.entries(dp.models || {})) bumpModelMap(models, m, v);
    for (const [d, mm] of Object.entries(dp.dayModels || {})) {
      for (const [m, v] of Object.entries(mm || {})) addDayModel(d, m, v);
    }
    turns += Number(dp.turns) || 0;
    files += Number(dp.files) || 0;
    extraCalls += Number(dp.calls) || 0;
  }

  // 3. 实时记账插件（x-posts、content-review、decision-gate 等）
  for (const p of Object.values(raw.plugins || {})) {
    if (!p || typeof p !== 'object') continue;
    extraCalls += Number(p.calls) || 0;
    mergeSourceModelsInto(models, p, p.models);
    for (const [d, dv] of Object.entries(p.days || {})) {
      if (!dv || typeof dv !== 'object') continue;
      addDay(d, dv);
      const dm = dayModels[d] || (dayModels[d] = {});
      mergeSourceModelsInto(dm, dv, dv.models);
    }
  }

  // 4. 摘要器域（episode / companion / slang / legacy，去重叠）
  for (const [key, history] of Object.entries(raw.summarizer || {})) {
    if (!/^(group|private):\d+$/.test(key)) continue;
    const topParts = extractSummarizerParts(history);
    extraCalls += (Number(topParts.episode.calls) || 0)
      + (Number(topParts.companion.calls) || 0)
      + (Number(topParts.slang.calls) || 0)
      + (Number(topParts.legacyOnly.calls) || 0);
    mergeSourceModelsInto(models, topParts.episode, history?.bySource?.episode?.models, summarizerAutoModels.episode);
    mergeSourceModelsInto(models, topParts.companion, history?.bySource?.companion?.models, summarizerAutoModels.companion);
    mergeSourceModelsInto(models, topParts.slang, history?.bySource?.slang?.models, summarizerAutoModels.slang);
    mergeSourceModelsInto(models, topParts.legacyOnly, null);

    for (const [d, dv] of Object.entries(history?.days || {})) {
      if (!dv || typeof dv !== 'object') continue;
      const parts = extractSummarizerParts(dv);
      const dayCombined = emptyUsage();
      addCounters(dayCombined, parts.episode);
      addCounters(dayCombined, parts.companion);
      addCounters(dayCombined, parts.slang);
      addCounters(dayCombined, parts.legacyOnly);
      if (hasUsageActivity(dayCombined)) addDay(d, dayCombined);

      const dm = dayModels[d] || (dayModels[d] = {});
      mergeSourceModelsInto(dm, parts.episode, dv?.bySource?.episode?.models, summarizerAutoModels.episode);
      mergeSourceModelsInto(dm, parts.companion, dv?.bySource?.companion?.models, summarizerAutoModels.companion);
      mergeSourceModelsInto(dm, parts.slang, dv?.bySource?.slang?.models, summarizerAutoModels.slang);
      mergeSourceModelsInto(dm, parts.legacyOnly, null);
      if (!Object.keys(dm).length) delete dayModels[d];
    }
  }

  const sources = summarizeTokenSources(raw, '');
  const baseCalls = Number(raw.calls) || 0;
  return {
    ...raw,
    merged: true,
    days,
    models,
    dayModels,
    turns,
    calls: baseCalls + extraCalls,
    files,
    sources
  };
}

export function summarizeMemoryUsage(summarizer = {}, scopeDay = '') {
  return summarizeSources(summarizer, scopeDay, MEMORY_SOURCES);
}

export function summarizeSlangUsage(summarizer = {}, scopeDay = '') {
  return summarizeSources(summarizer, scopeDay, ['slang']).bySource.slang ?? emptyObservation();
}

export function createTokenService({
  file,
  getConfig = () => ({}),
  sessionHistory,
  state,
  contextMetrics,
  appendActivity = () => {},
  taskService = null,
  readJsonSafe,
  atomicWriteJson,
  aggregateFn = aggregateTokenUsage,
  sessionsRoot = '',
  log = () => {},
  now = Date.now
} = {}) {
  if (!file) throw new Error('createTokenService: file 不能为空');
  if (!sessionHistory) throw new Error('createTokenService: sessionHistory 不能为空');
  if (!state) throw new Error('createTokenService: state 不能为空');
  if (typeof readJsonSafe !== 'function' || typeof atomicWriteJson !== 'function') {
    throw new Error('createTokenService: readJsonSafe/atomicWriteJson 不能为空');
  }

  let tokenUsage = null;
  let busy = false;

  function load() {
    try {
      const raw = readJsonSafe(file, null);
      if (raw && typeof raw === 'object' && (raw.days || raw.plugins || raw.dshPlugins || raw.summarizer)) return raw;
    } catch {}
    return null;
  }

  function recordSummarizerUsage(key, usage = {}, source = '') {
    const k = String(key || '');
    if (!/^(group|private):\d+$/.test(k)) return;
    const slang = source === 'slang';
    const tracked = slang || MEMORY_SOURCES.includes(source);
    // 采集用量独立记账，摘要累计用于现有会话 Token 熔断。
    const countLegacy = !slang && (!tracked || (usage.status !== 'gateway-error' && usage.status !== 'invalid-output'));
    const at = now();
    const day = dayKey(at);
    try {
      const disk = load() || {
        updatedAt: at, days: {}, models: {}, dayModels: {}, sessions: {}, summarizer: {}, plugins: {}, dshPlugins: {}, turns: 0, calls: 0
      };
      if (!disk.summarizer || typeof disk.summarizer !== 'object') disk.summarizer = {};
      const bucket = disk.summarizer[k] ||= { ...emptyUsage(), days: {} };
      const entries = bucket.days ||= {};
      const d = entries[day] ||= emptyUsage();
      if (countLegacy) {
        addUsage(bucket, usage);
        addUsage(d, usage);
      }
      if (tracked) {
        addObservation(bucket, source, usage, at);
        addObservation(d, source, usage, at);
      }
      atomicWriteJson(file, disk);
      if (tokenUsage) tokenUsage.summarizer = disk.summarizer;
      if (countLegacy) {
        const m = contextMetrics?.get(k) || {};
        m.lastSummaryTokens = (Number(usage.input) || 0) + (Number(usage.output) || 0);
        m.lastSummaryAt = at;
        contextMetrics?.set(k, m);
        if (usage.hasUsage === false) {
          log(`[Token] 摘要器 ${k} 调用已记账，但网关响应没有 usage 字段（只记次数）`);
        }
      }
    } catch (error) {
      log(`[Token] 摘要器用量记账失败（不影响摘要）：${error?.message ?? error}`);
    }
  }

  /**
   * 记录插件或后台模块的直接模型/网关调用用量（如 x-posts 翻译、content-review、decision-gate）。
   * 独立存在 token-usage.json 的 plugins 桶中，刷新 DSH 转录时原样保留。
   */
  function recordPluginUsage(pluginId, usage = {}, meta = {}) {
    const pid = String(pluginId || '').trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(pid)) return;
    const at = now();
    const day = dayKey(at);
    const model = String(usage?.model ?? meta?.model ?? '').trim();
    const label = String(meta?.label || SOURCE_META[pid]?.label || pid).trim();
    const category = meta?.category === 'background' ? 'background' : (SOURCE_META[pid]?.category || 'plugin');
    try {
      const disk = load() || {
        updatedAt: at, days: {}, models: {}, dayModels: {}, sessions: {}, summarizer: {}, plugins: {}, dshPlugins: {}, turns: 0, calls: 0
      };
      if (!disk.plugins || typeof disk.plugins !== 'object') disk.plugins = {};
      const bucket = disk.plugins[pid] ||= {
        pluginId: pid,
        label,
        category,
        ...emptyObservation(),
        models: {},
        days: {}
      };
      if (label) bucket.label = label;
      if (category) bucket.category = category;
      const entries = bucket.days ||= {};
      const d = entries[day] ||= { ...emptyObservation(), models: {} };
      recordObservationInto(bucket, usage, model, at);
      recordObservationInto(d, usage, model, at);
      atomicWriteJson(file, disk);
      if (tokenUsage) tokenUsage.plugins = disk.plugins;
      if (usage.hasUsage === false && usage.status !== 'gateway-error' && usage.status !== 'invalid-output') {
        log(`[Token] 插件 ${pid} 调用已记账，但网关响应没有 usage 字段（只记次数）`);
      }
    } catch (error) {
      log(`[Token] 插件 ${pid} 用量记账失败（不影响插件执行）：${error?.message ?? error}`);
    }
  }

  async function refresh(opts = {}) {
    if (busy) return tokenUsage;
    busy = true;
    const startedAt = now();
    try {
      const prev = load();
      const home = process.env.USERPROFILE || process.env.HOME || '';
      const rootDir = sessionsRoot || path.join(home, '.dsh', 'sessions');
      const mainRoots = [];
      const slangRoots = [];
      try {
        for (const name of fs.readdirSync(rootDir)) {
          if (!name.includes('qq-bridge')) continue;
          if (/-state-agents--$/i.test(name)) mainRoots.push(path.join(rootDir, name));
          else if (/-state-slang-agent--$/i.test(name)) slangRoots.push(path.join(rootDir, name));
        }
      } catch {}
      if (!mainRoots.length && !slangRoots.length) {
        log('[Token] 未找到 DSH 会话目录，跳过统计');
        return tokenUsage;
      }
      const prevCache = opts.force ? {} : (prev?.cache || {});
      const emptyAgg = { days: {}, models: {}, dayModels: {}, sessions: {}, turns: 0, calls: 0, files: 0, cache: {}, scanned: 0, reused: 0 };
      const agg = mainRoots.length
        ? aggregateFn(mainRoots, {
          cache: prevCache,
          maxFiles: 400,
          sessionKeys: sessionHistory.mapping(),
          currentSessions: state.sessions
        })
        : emptyAgg;
      const slangAgg = slangRoots.length
        ? aggregateFn(slangRoots, {
          cache: prevCache,
          maxFiles: 400
        })
        : emptyAgg;
      const dshPlugins = {};
      if (slangAgg && (slangAgg.files > 0 || slangAgg.calls > 0 || Object.keys(slangAgg.days || {}).length > 0)) {
        dshPlugins['slang-research'] = {
          pluginId: 'slang',
          label: SOURCE_META['slang-research'].label,
          days: slangAgg.days || {},
          models: slangAgg.models || {},
          dayModels: slangAgg.dayModels || {},
          turns: slangAgg.turns || 0,
          calls: slangAgg.calls || 0,
          files: slangAgg.files || 0
        };
      }
      const latest = load();
      const out = {
        updatedAt: now(),
        days: agg.days,
        models: agg.models,
        dayModels: agg.dayModels || {},
        sessions: agg.sessions || {},
        summarizer: latest?.summarizer || prev?.summarizer || {},
        plugins: latest?.plugins || prev?.plugins || {},
        dshPlugins,
        turns: agg.turns,
        calls: agg.calls,
        files: agg.files,
        cache: { ...(agg.cache || {}), ...(slangAgg.cache || {}) }
      };
      atomicWriteJson(file, out);
      tokenUsage = out;
      const today = new Date(now()).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const todayBreakdown = summarizeTokenSources(out, today);
      const totalBreakdown = summarizeTokenSources(out, '');
      const t = todayBreakdown.total;
      const tot = totalBreakdown.total;
      const scanned = (Number(agg.scanned) || 0) + (Number(slangAgg.scanned) || 0);
      const reused = (Number(agg.reused) || 0) + (Number(slangAgg.reused) || 0);
      const secs = ((now() - startedAt) / 1000).toFixed(1);
      log(`[Token] 统计完成（${secs}s，新解析 ${scanned} 文件 / 复用 ${reused}）`);
      const otherToday = todayBreakdown.other.totalTokens > 0
        ? `（含插件/后台 ${humanTokens(todayBreakdown.other.totalTokens)}）`
        : '';
      const otherTot = totalBreakdown.other.totalTokens > 0
        ? `（含插件/后台 ${humanTokens(totalBreakdown.other.totalTokens)}）`
        : '';
      log(`[Token] 今日 ${today}：输入 ${humanTokens(t.input)} / 输出 ${humanTokens(t.output)} / 缓存读 ${humanTokens(t.cacheRead)} / 调用 ${t.calls}${otherToday}`);
      log(`[Token] 累计：输入 ${humanTokens(tot.input)} / 输出 ${humanTokens(tot.output)} / 缓存读 ${humanTokens(tot.cacheRead)} / 调用 ${tot.calls}${otherTot}`);
      appendActivity(`[Token] 今日 输入 ${humanTokens(t.input)} / 输出 ${humanTokens(t.output)} / 调用 ${t.calls}${otherToday}`);
      return out;
    } catch (error) {
      log(`[Token] 统计失败（不影响桥接）：${error?.message || error}`);
      return tokenUsage;
    } finally {
      busy = false;
    }
  }

  function startScheduler() {
    if (!taskService) throw new Error('createTokenService: taskService 不能为空');
    taskService.define('tokenUsageFirst', { kind: 'timeout', delayMs: 30 * 1000, run: () => refresh() });
    taskService.define('tokenUsage', {
      everyMs: 60 * 60 * 1000,
      run: () => {
        const prev = tokenUsage || load();
        const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        const lastDay = prev?.updatedAt
          ? new Date(prev.updatedAt).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
          : '';
        const ageMs = now() - (Number(prev?.updatedAt) || 0);
        if (lastDay !== today || ageMs > 6 * 3600 * 1000) return refresh();
        return undefined;
      }
    });
    taskService.start('tokenUsageFirst');
    taskService.start('tokenUsage');
  }

  return {
    load,
    recordSummarizerUsage,
    recordPluginUsage,
    refresh,
    startScheduler,
    get: () => tokenUsage,
    set: (value) => { tokenUsage = value || null; }
  };
}
