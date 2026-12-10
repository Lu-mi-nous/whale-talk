// R4.7-2：配置与凭据读模型。
//
// GET /api/socialV2/credentials、GET /api/socialV2/config 与 GET /api/socialV2/decision-gate。
// 凭据保存与 socialV2 配置归一化在 `src/console/commands/config.js`。
import { normalizeDecisionGateConfig, resolveDecisionGateForKey } from '../../pipeline/decision-gate.js';
import { DECISION_SAMPLE_HOURS } from '../../pipeline/decision-gate-history.js';

const DECISION_MODEL_USD_PER_1M_INPUT = 0.10;
const FALLBACK_SILENT_TOKENS_PER_TURN = 200000;
const HOUR_MS = 3_600_000;
const SESSION_KEY = /^(group|private):\d+$/;

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function normalizeLiveSamples(liveSnap) {
  const list = Array.isArray(liveSnap?.recentSamples) ? liveSnap.recentSamples : [];
  return list.filter((s) => Number.isFinite(s?.at) && SESSION_KEY.test(s.key)).map((s) => {
    const noul = Number.isFinite(s.noul) && s.noul >= 0 && s.noul <= 1 ? s.noul : null;
    const outcome = noul !== null ? (s.allow ? 'allow' : 'block') : (s.allow ? 'failOpen' : 'failClose');
    return { at: s.at, key: s.key, reason: s.reason, outcome, noul };
  });
}

function isStandardGroup(key, overrides) {
  return key.startsWith('group:') && !Object.hasOwn(overrides, key);
}

function summarizeDecisionSamples({ samples, dg, sessionKeys = [], contextDisplayName }) {
  let allowCount = 0;
  let blockCount = 0;
  let failOpenCount = 0;
  let failCloseCount = 0;
  const reasonMap = new Map();
  const keyMap = new Map();
  const standardNouls = [];
  const allNouls = [];
  const overrides = dg.overrides && typeof dg.overrides === 'object' ? dg.overrides : {};

  const ensureBucket = (map, id) => {
    let b = map.get(id);
    if (!b) {
      b = { allow: 0, block: 0, failOpen: 0, failClose: 0, nouls: [] };
      map.set(id, b);
    }
    return b;
  };

  for (const s of samples) {
    const reason = String(s.reason || 'unknown').split(':')[0] || 'unknown';
    const key = String(s.key || 'unknown');
    const rb = ensureBucket(reasonMap, reason);
    const kb = ensureBucket(keyMap, key);
    if (s.outcome === 'allow') {
      allowCount++;
      rb.allow++;
      kb.allow++;
    } else if (s.outcome === 'block') {
      blockCount++;
      rb.block++;
      kb.block++;
    } else if (s.outcome === 'failOpen') {
      failOpenCount++;
      rb.failOpen++;
      kb.failOpen++;
    } else {
      failCloseCount++;
      rb.failClose++;
      kb.failClose++;
    }
    if (s.noul !== null && Number.isFinite(s.noul)) {
      rb.nouls.push(s.noul);
      kb.nouls.push(s.noul);
      allNouls.push(s.noul);
      if (isStandardGroup(key, overrides)) {
        standardNouls.push(s.noul);
      }
    }
  }

  for (const key of sessionKeys) ensureBucket(keyMap, key);

  const validCount = allowCount + blockCount;
  const totalCount = validCount + failOpenCount + failCloseCount;
  const modelAllowRate = validCount > 0 ? round1((allowCount / validCount) * 100) : null;
  const effectiveAllowRate = totalCount > 0 ? round1(((allowCount + failOpenCount) / totalCount) * 100) : null;

  const byReason = [...reasonMap.entries()].map(([reason, b]) => {
    const valid = b.allow + b.block;
    const total = valid + b.failOpen + b.failClose;
    return {
      reason,
      allow: b.allow,
      block: b.block,
      failOpen: b.failOpen,
      failClose: b.failClose,
      valid,
      total,
      modelAllowRate: valid > 0 ? round1((b.allow / valid) * 100) : null,
      effectiveAllowRate: total > 0 ? round1(((b.allow + b.failOpen) / total) * 100) : null,
      nouls: b.nouls
    };
  }).sort((a, b) => (b.total - a.total) || a.reason.localeCompare(b.reason));

  const byKey = [...keyMap.entries()].map(([key, b]) => {
    const valid = b.allow + b.block;
    const total = valid + b.failOpen + b.failClose;
    const isOverride = Object.prototype.hasOwnProperty.call(overrides, key);
    const resolved = resolveDecisionGateForKey(dg, key);
    let displayName = '';
    try { displayName = String(contextDisplayName?.(key) || '').trim(); } catch {}
    return {
      key,
      displayName: displayName || key,
      allow: b.allow,
      block: b.block,
      failOpen: b.failOpen,
      failClose: b.failClose,
      valid,
      total,
      modelAllowRate: valid > 0 ? round1((b.allow / valid) * 100) : null,
      effectiveAllowRate: total > 0 ? round1(((b.allow + b.failOpen) / total) * 100) : null,
      isOverride,
      override: isOverride ? { ...overrides[key] } : null,
      effectiveEnabled: resolved.enabled,
      effectiveThreshold: resolved.threshold,
      effectiveCustomInstructions: resolved.customInstructions,
      nouls: b.nouls
    };
  }).sort((a, b) => (b.total - a.total) || (Number(b.isOverride) - Number(a.isOverride)) || a.key.localeCompare(b.key));

  return {
    allowCount,
    blockCount,
    failOpenCount,
    failCloseCount,
    validCount,
    totalCount,
    modelAllowRate,
    effectiveAllowRate,
    byReason,
    byKey,
    standardNouls,
    allNouls
  };
}

function computeUsageAndSavings({ rawUsage, turnMetrics, sampleSummary }) {
  const dgPlugin = rawUsage?.plugins?.['decision-gate'] || null;
  const failuresOf = (obj) => {
    if (!obj || typeof obj !== 'object') return 0;
    const gw = Number(obj.gatewayFailures) || 0;
    const inv = Number(obj.invalidOutputs) || 0;
    if (gw > 0 || inv > 0) return gw + inv;
    return Number(obj.failures) || 0;
  };
  const totalCalls = Number(dgPlugin?.calls) || 0;
  const totalFailures = failuresOf(dgPlugin);
  const totalInputTokens = Number(dgPlugin?.input) || 0;
  const okCalls = Math.max(0, totalCalls - totalFailures);
  const errorRate = totalCalls > 0 ? round1((totalFailures / totalCalls) * 100) : 0;
  const totalCostUsd = round4((totalInputTokens / 1e6) * DECISION_MODEL_USD_PER_1M_INPUT);
  const lastAt = Number(dgPlugin?.lastAt) || 0;

  const byDayObj = (dgPlugin?.days && typeof dgPlugin.days === 'object' ? dgPlugin.days : null)
    || (dgPlugin?.byDay && typeof dgPlugin.byDay === 'object' ? dgPlugin.byDay : {});
  const activeDayEntries = Object.entries(byDayObj)
    .map(([date, d]) => ({
      date,
      calls: Number(d?.calls) || 0,
      failures: failuresOf(d),
      input: Number(d?.input) || 0,
      costUsd: round4(((Number(d?.input) || 0) / 1e6) * DECISION_MODEL_USD_PER_1M_INPUT)
    }))
    .filter((d) => d.calls > 0 || d.failures > 0 || d.input > 0)
    .sort((a, b) => a.date.localeCompare(b.date));

  const recentDays = activeDayEntries.slice(-14).reverse();

  // 日均统计：当活跃天数 >= 3 且最新一天调用量不足前序均值的 25%（刚过零点的不完整当天）时剔除该日，避免拉偏日均。
  let basisDays = activeDayEntries;
  if (activeDayEntries.length >= 3) {
    const prev = activeDayEntries.slice(0, -1);
    const last = activeDayEntries[activeDayEntries.length - 1];
    const prevAvg = prev.reduce((s, d) => s + d.calls, 0) / prev.length;
    if (prevAvg > 0 && last.calls < prevAvg * 0.25) {
      basisDays = prev;
    }
  }
  const dayCount = basisDays.length;
  const basisCalls = basisDays.reduce((s, d) => s + d.calls, 0);
  const basisFailures = basisDays.reduce((s, d) => s + d.failures, 0);
  const basisInput = basisDays.reduce((s, d) => s + d.input, 0);
  const avgCallsPerDay = dayCount > 0 ? Math.round(basisCalls / dayCount) : 0;
  const avgOkCallsPerDay = dayCount > 0 ? Math.round(Math.max(0, basisCalls - basisFailures) / dayCount) : 0;
  const avgInputPerDay = dayCount > 0 ? Math.round(basisInput / dayCount) : 0;
  const avgCostPerDayUsd = round4((avgInputPerDay / 1e6) * DECISION_MODEL_USD_PER_1M_INPUT);

  // 主模型日均总 token（对齐 basisDays 的日期；不足时取最近 7 天）
  const usageDays = rawUsage?.days && typeof rawUsage.days === 'object' ? rawUsage.days : {};
  const matchedMainTotals = basisDays
    .map((d) => usageDays[d.date])
    .filter(Boolean)
    .map((d) => (Number(d.input) || 0) + (Number(d.cacheRead) || 0) + (Number(d.output) || 0))
    .filter((v) => v > 0);
  let avgMainTokensPerDay = 0;
  if (matchedMainTotals.length > 0) {
    avgMainTokensPerDay = Math.round(matchedMainTotals.reduce((a, b) => a + b, 0) / matchedMainTotals.length);
  } else {
    const allDays = Object.entries(usageDays)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-7)
      .map(([, d]) => (Number(d?.input) || 0) + (Number(d?.cacheRead) || 0) + (Number(d?.output) || 0))
      .filter((v) => v > 0);
    if (allDays.length > 0) {
      avgMainTokensPerDay = Math.round(allDays.reduce((a, b) => a + b, 0) / allDays.length);
    }
  }

  // 单次空转回合平均 token（来自 turn-metrics.json）
  let silentTurns = 0;
  let silentTokens = 0;
  const tmDays = turnMetrics?.days && typeof turnMetrics.days === 'object' ? turnMetrics.days : {};
  const basisDateSet = new Set(basisDays.map((d) => d.date));
  const tmEntries = Object.entries(tmDays).filter(([date]) => basisDateSet.size === 0 || basisDateSet.has(date));
  const tmSource = tmEntries.length > 0 ? tmEntries : Object.entries(tmDays);
  for (const [, dayObj] of tmSource) {
    const keysObj = dayObj?.keys && typeof dayObj.keys === 'object' ? dayObj.keys : {};
    for (const kStats of Object.values(keysObj)) {
      silentTurns += Number(kStats?.wakeWithoutReply) || 0;
      silentTokens += Number(kStats?.wakeWithoutReplyTokens) || 0;
    }
  }
  const avgSilentTokensPerTurn = silentTurns > 0
    ? Math.round(silentTokens / silentTurns)
    : FALLBACK_SILENT_TOKENS_PER_TURN;

  let savingsEstimate = null;
  if (avgOkCallsPerDay > 0 && avgMainTokensPerDay > 0 && sampleSummary.validCount > 0 && sampleSummary.modelAllowRate !== null) {
    const blockRate = Math.max(0, Math.min(1, 1 - sampleSummary.modelAllowRate / 100));
    const estBlockedPerDay = avgOkCallsPerDay * blockRate;
    let anyBlocks = 0;
    let nonAnyBlocks = 0;
    for (const r of sampleSummary.byReason) {
      if (r.reason === 'anyMessage') anyBlocks += r.block;
      else nonAnyBlocks += r.block;
    }
    const totalBlocks = anyBlocks + nonAnyBlocks;
    const nonAnyShare = totalBlocks > 0 ? nonAnyBlocks / totalBlocks : 0.3;
    const anyShare = 1 - nonAnyShare;

    const calc = (savedTurnsPerDay) => {
      const grossSaved = savedTurnsPerDay * avgSilentTokensPerTurn;
      const netSaved = Math.max(0, grossSaved - avgInputPerDay);
      const pct = (avgMainTokensPerDay + grossSaved) > 0
        ? round1((netSaved / (avgMainTokensPerDay + grossSaved)) * 100)
        : 0;
      return {
        savedTurnsPerDay: Math.round(savedTurnsPerDay),
        savedTokensPerDay: Math.round(netSaved),
        pct
      };
    };

    const floor = calc(estBlockedPerDay * nonAnyShare * 0.85);
    const conservative = calc(estBlockedPerDay * (nonAnyShare * 0.85 + anyShare * 0.25));
    const neutral = calc(estBlockedPerDay * 0.55);
    const upper = calc(estBlockedPerDay * 0.85);

    savingsEstimate = {
      basisDays: dayCount,
      avgMainTokensPerDay,
      avgSilentTokensPerTurn,
      silentTurnsSample: silentTurns,
      estBlockedPerDay: Math.round(estBlockedPerDay),
      floorPct: floor.pct,
      conservativePct: conservative.pct,
      neutralPct: neutral.pct,
      upperPct: upper.pct,
      conservativeSavedTokensPerDay: conservative.savedTokensPerDay,
      neutralSavedTokensPerDay: neutral.savedTokensPerDay,
      conservativeSavedTurnsPerDay: conservative.savedTurnsPerDay,
      neutralSavedTurnsPerDay: neutral.savedTurnsPerDay
    };
  }

  return {
    totalCalls,
    okCalls,
    totalFailures,
    errorRate,
    totalInputTokens,
    totalCostUsd,
    lastAt,
    basisDays: dayCount,
    avgCallsPerDay,
    avgOkCallsPerDay,
    avgInputPerDay,
    avgCostPerDayUsd,
    avgMainTokensPerDay,
    recentDays,
    savingsEstimate
  };
}

export function createConfigReadModel({
  CREDENTIAL_ITEMS,
  ROOT,
  STATE_DIR,
  cfg = {},
  now = Date.now,
  live = {},
  socialV2 = null,
  loadTokenUsage = null,
  contextDisplayName = null,
  maskValue,
  path,
  readJsonSafe
} = {}) {
  /** GET /api/socialV2/credentials：默认不下发明文，单条 reveal 才给。 */
  function credentials({ reveal = false, only = '' } = {}) {
    // 读取当前值：config 走点路径，file 走 state 下的 json
    const readValue = (item) => {
      try {
        if (item.where === 'config') {
          const file = readJsonSafe(path.join(ROOT, 'config.json'), null);
          if (!file) return { ok: false, value: '', error: 'config.json 读取失败' };
          let cur = file;
          for (const k of item.path.split('.')) {
            cur = cur?.[k];
            if (cur === undefined) break;
          }
          return { ok: true, value: cur == null ? '' : String(cur) };
        }
        const file = readJsonSafe(path.join(STATE_DIR, item.file), null);
        if (!file) return { ok: true, value: '' }; // 文件不存在 = 未配置，不是错误
        const v = file[item.path];
        return { ok: true, value: v == null ? '' : String(v) };
      } catch (error) {
        return { ok: false, value: '', error: String(error?.message ?? error) };
      }
    };

    const items = (only ? CREDENTIAL_ITEMS.filter((it) => it.key === only) : CREDENTIAL_ITEMS)
      .map((item) => {
        const r = readValue(item);
        const configured = !!r.value;
        return {
          key: item.key,
          label: item.label,
          group: item.group,
          kind: item.kind,
          restart: item.restart === true,
          doc: item.doc,
          // 明文下发规则（2026-10-20 用户要求「连接这部分不要脱敏，直接显示明文」）：
          //   - kind='text'（代理地址等**非秘密**）：直接给明文，不然用户没法确认填得对不对。
          //   - kind='secret'（真正的 key / cookie）：默认只给脱敏预览；点眼睛时
          //     （reveal=1 且指定了 key）才给那一条的明文。
          //   整表 reveal 仍然不允许——那会让所有密钥一次性进浏览器内存。
          value: item.kind === 'text'
            ? (r.ok ? r.value : '')
            : ((reveal && only) ? (r.ok ? r.value : '') : ''),
          configured,
          // 连接类不需要脱敏预览（前端直接显示明文）
          preview: configured && item.kind !== 'text' ? maskValue(r.value) : '',
          ...(r.ok ? {} : { error: r.error })
        };
      });
    return { ok: true, items };
  }

  /** GET /api/socialV2/config */
  function socialConfig() {
    return { ok: true, config: cfg.socialV2 ?? {} };
  }

  /** GET /api/socialV2/decision-gate：决策模型门限的配置（脱敏）、实时/历史放行率与省 Token 估算。 */
  function decisionGate({ hours, session } = {}) {
    const rawDg = cfg?.socialV2?.replyGate?.decisionGate || {};
    const dg = normalizeDecisionGateConfig(rawDg);
    const hasConfigApiKey = Boolean(dg.apiKey);
    const hasEnvApiKey = Boolean(process.env.GEMINI_API_KEY);
    const maskedPreview = hasConfigApiKey
      ? (typeof maskValue === 'function' ? maskValue(dg.apiKey) : '******')
      : '';

    const configView = {
      enabled: dg.enabled,
      hasApiKey: hasConfigApiKey || hasEnvApiKey,
      hasConfigApiKey,
      hasEnvApiKey,
      apiKeyPreview: maskedPreview,
      model: dg.model,
      endpoint: dg.endpoint,
      proxy: dg.proxy,
      threshold: dg.threshold,
      timeoutMs: dg.timeoutMs,
      gateDirect: dg.gateDirect,
      recentLimit: dg.recentLimit,
      unreadLimit: dg.unreadLimit,
      customInstructions: dg.customInstructions,
      overrides: dg.overrides
    };

    let liveSnap = null;
    try {
      liveSnap = typeof live?.decisionGateStats === 'function' ? live.decisionGateStats() : null;
    } catch {}
    const endAt = now();
    const windowHours = Math.min(DECISION_SAMPLE_HOURS, Math.max(1, Math.trunc(Number(hours)) || DECISION_SAMPLE_HOURS));
    const requestedSession = String(session ?? '').trim();
    const selectedSession = requestedSession === 'standard' || SESSION_KEY.test(requestedSession) ? requestedSession : '';
    const recent = normalizeLiveSamples(liveSnap).filter((s) => s.at >= endAt - HOUR_MS * DECISION_SAMPLE_HOURS && s.at <= endAt);
    const period = windowHours === DECISION_SAMPLE_HOURS ? recent : recent.filter((s) => s.at >= endAt - HOUR_MS * windowHours);
    const active = socialV2?.conversations;
    const sessionKeys = new Set([
      ...(active instanceof Map ? active.keys() : Object.keys(active || {})),
      ...Object.keys(dg.overrides),
      ...(Array.isArray(cfg.allow?.groups) ? cfg.allow.groups.map((id) => `group:${String(id).trim()}`) : []),
      ...(Array.isArray(cfg.allow?.private) ? cfg.allow.private.map((id) => `private:${String(id).trim()}`) : []),
      ...recent.map((s) => s.key),
      selectedSession
    ].filter((key) => SESSION_KEY.test(key)));
    const periodSummary = summarizeDecisionSamples({ samples: period, dg, sessionKeys, contextDisplayName });
    const overall = period === recent ? periodSummary : summarizeDecisionSamples({ samples: recent, dg });
    let filtered = periodSummary;
    if (selectedSession) {
      const scoped = selectedSession === 'standard'
        ? period.filter((s) => isStandardGroup(s.key, dg.overrides))
        : period.filter((s) => s.key === selectedSession);
      filtered = summarizeDecisionSamples({ samples: scoped, dg });
    }

    let rawUsage = null;
    try {
      rawUsage = live?.tokenUsage || (typeof loadTokenUsage === 'function' ? loadTokenUsage() : null);
    } catch {}
    let turnMetrics = null;
    if (typeof readJsonSafe === 'function' && path && STATE_DIR) {
      try { turnMetrics = readJsonSafe(path.join(STATE_DIR, 'turn-metrics.json'), null); } catch {}
    }

    const usage = computeUsageAndSavings({ rawUsage, turnMetrics, sampleSummary: overall });

    return {
      ok: true,
      config: configView,
      live: liveSnap ? {
        checked: Number(liveSnap.checked) || 0,
        allowed: Number(liveSnap.allowed) || 0,
        blocked: Number(liveSnap.blocked) || 0,
        errors: Number(liveSnap.errors) || 0,
        failOpen: Number(liveSnap.failOpen) || 0,
        failClose: Number(liveSnap.failClose) || 0,
        skipped: Number(liveSnap.skipped) || 0,
        totalInputTokens: Number(liveSnap.totalInputTokens) || 0,
        lastDecision: liveSnap.lastDecision || null
      } : null,
      // 直方图按筛选统计，独立门限表继续提供当前时段所有会话的数据。
      samples: { ...filtered, windowHours, session: selectedSession, byKey: periodSummary.byKey },
      overview: { windowHours: DECISION_SAMPLE_HOURS, modelAllowRate: overall.modelAllowRate },
      usage
    };
  }

  return { credentials, socialConfig, decisionGate };
}
