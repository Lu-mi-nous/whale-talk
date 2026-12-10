// 会话级 Token 熔断（二期 F1）：按自然日累计每个 QQ 会话的用量。
//
// 背景：会话级报表实测消耗高度集中（单个群三天 3.68B，占 46%）。一旦某个群
// 进入「高频唤醒 + 巨大会话历史」的循环，目前没有闸门能拦住。这里在事件流里
// 增量累计，达到 warn/fuse 阈值后由 bridge 的唤醒闸门拦截自动行为。
//
// 口径：默认按「总输入（含缓存）」累计，因为实测 96% 是缓存读，熔断要拦的正是
// 巨大会话历史反复重喂；未缓存可配第二阈值。计数是内存 + 每 5 分钟落盘，
// 重启保留当天状态；自然日（上海时区）切换自动归零。
import path from 'node:path';
import { dayKey, humanTokens } from './token-usage.js';
import { createJsonStore } from './state/store.js';

export const DEFAULT_TOKEN_FUSE = Object.freeze({
  enabled: false,
  warnTokens: 1_000_000_000,
  fuseTokens: 2_000_000_000,
  fuseUncachedTokens: 300_000_000,
  resetOnNewDay: true
});

const FILE_NAME = 'token-fuse-state.json';

function clampInt(raw, dflt, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeTokenFuseOverride(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const k of ['warnTokens', 'fuseTokens', 'fuseUncachedTokens']) {
    const n = Number(src[k]);
    if (Number.isFinite(n)) out[k] = Math.min(1e15, Math.max(0, Math.round(n)));
  }
  return out;
}

export function normalizeTokenFuseConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const overrides = {};
  for (const [key, value] of Object.entries(src.overrides || {})) {
    if (!/^(group|private):\d+$/.test(key)) continue;
    const o = normalizeTokenFuseOverride(value);
    if (Object.keys(o).length) overrides[key] = o;
  }
  return {
    enabled: src.enabled === true,
    warnTokens: clampInt(src.warnTokens, DEFAULT_TOKEN_FUSE.warnTokens, 0, 1e15),
    fuseTokens: clampInt(src.fuseTokens, DEFAULT_TOKEN_FUSE.fuseTokens, 0, 1e15),
    fuseUncachedTokens: clampInt(src.fuseUncachedTokens, DEFAULT_TOKEN_FUSE.fuseUncachedTokens, 0, 1e15),
    resetOnNewDay: src.resetOnNewDay !== false,
    overrides
  };
}

/** 某会话的生效阈值：per-key 覆盖优先，缺省回退全局。 */
export function effectiveTokenFuseThresholds(config, key) {
  const c = normalizeTokenFuseConfig(config);
  const o = c.overrides[String(key)] || {};
  return {
    warnTokens: o.warnTokens ?? c.warnTokens,
    fuseTokens: o.fuseTokens ?? c.fuseTokens,
    fuseUncachedTokens: o.fuseUncachedTokens ?? c.fuseUncachedTokens,
    overridden: !!c.overrides[String(key)]
  };
}

export function tokenFuseFile(stateDir) {
  return path.join(stateDir, FILE_NAME);
}

function emptyState(day = '') {
  return { version: 1, day, keys: {} };
}

function normalizeBucket(v) {
  const src = v && typeof v === 'object' ? v : {};
  const state = ['warn', 'fused'].includes(src.state) ? src.state : 'normal';
  return {
    totalInput: Math.max(0, Number(src.totalInput) || 0),
    uncached: Math.max(0, Number(src.uncached) || 0),
    calls: Math.max(0, Math.round(Number(src.calls) || 0)),
    state,
    warnedAt: Number(src.warnedAt) || 0,
    fusedAt: Number(src.fusedAt) || 0,
    fusedNotifiedAt: Number(src.fusedNotifiedAt) || 0,
    resetAt: Number(src.resetAt) || 0,
    ...(Number.isFinite(Number(src.resetBaselineTotal)) ? { resetBaselineTotal: Math.max(0, Number(src.resetBaselineTotal)) } : {}),
    ...(Number.isFinite(Number(src.resetBaselineUncached)) ? { resetBaselineUncached: Math.max(0, Number(src.resetBaselineUncached)) } : {}),
    ...(Number.isFinite(Number(src.resetBaselineCalls)) ? { resetBaselineCalls: Math.max(0, Number(src.resetBaselineCalls)) } : {})
  };
}

function tokenFuseStore(stateDir) {
  return createJsonStore({
    file: tokenFuseFile(stateDir),
    version: 1,
    defaults: emptyState
  });
}

export function loadTokenFuseState(stateDir) {
  const data = tokenFuseStore(stateDir).read();
  if (!data || typeof data !== 'object') return emptyState();
  const out = emptyState(String(data.day || ''));
  for (const [key, bucket] of Object.entries(data.keys || {})) {
    if (!/^(group|private):\d+$/.test(key)) continue;
    out.keys[key] = normalizeBucket(bucket);
  }
  return out;
}

export function saveTokenFuseState(stateDir, state) {
  tokenFuseStore(stateDir).write(state);
}

/**
 * @param {object} deps
 * - stateDir
 * - getConfig(): socialV2.tokenFuse 原始配置
 * - resolveKey(sessionId): sessionId → QQ key（当前/历史映射）
 * - notifyOwner(key,title,detail,extra)：只私聊管理员
 * - appendActivity(line)
 * - log(...)
 */
export function createTokenFuse({
  stateDir,
  getConfig = () => ({}),
  resolveKey = () => '',
  notifyOwner = () => {},
  appendActivity = () => {},
  log = () => {},
  now = Date.now,
  saveIntervalMs = 5 * 60 * 1000
} = {}) {
  let state = loadTokenFuseState(stateDir);
  let lastSaveAt = 0;
  let dirty = false;

  function cfg() {
    return normalizeTokenFuseConfig(getConfig());
  }

  function ensureDay() {
    const c = cfg();
    const day = dayKey(now());
    if (!day) return;
    if (c.resetOnNewDay && state.day !== day) {
      state = emptyState(day);
      dirty = true;
      log(`[Token熔断] 跨天重置为 ${day}`);
    } else if (!state.day) {
      state.day = day;
      dirty = true;
    }
  }

  function save(force = false) {
    if (!force && !dirty) return;
    try {
      saveTokenFuseState(stateDir, state);
      dirty = false;
      lastSaveAt = now();
    } catch (error) {
      log(`[Token熔断] 状态落盘失败：${error?.message ?? error}`);
    }
  }

  function bucketOf(key) {
    let b = state.keys[key];
    if (!b) {
      b = normalizeBucket({});
      state.keys[key] = b;
    }
    return b;
  }

  function evaluate(key, b, c) {
    const before = b.state;
    const overFuse = (c.fuseTokens > 0 && b.totalInput >= c.fuseTokens)
      || (c.fuseUncachedTokens > 0 && b.uncached >= c.fuseUncachedTokens);
    const overWarn = c.warnTokens > 0 && b.totalInput >= c.warnTokens;
    if (overFuse) b.state = 'fused';
    else if (overWarn) b.state = 'warn';
    if (b.state === before) return;
    if (b.state === 'warn') {
      if (!b.warnedAt) {
        b.warnedAt = now();
        notifyOwner(key, 'Token 超限提醒', `今日总输入 ${humanTokens(b.totalInput)}（未缓存 ${humanTokens(b.uncached)}）已达提醒阈值 ${humanTokens(c.warnTokens)}；自动唤醒仍继续，达到熔断阈值会停止。`, {
          会话: key,
          说明: '这是会话级 Token 熔断的预警，不影响群友当前聊天'
        });
        appendActivity(`${key} [Token] 用量提醒：${humanTokens(b.totalInput)} / ${humanTokens(c.warnTokens)}`);
        log(`[Token熔断] ${key} 进入 warn：${humanTokens(b.totalInput)}`);
      }
    } else if (b.state === 'fused') {
      if (!b.fusedNotifiedAt) {
        b.fusedNotifiedAt = now();
        b.fusedAt = b.fusedAt || now();
        notifyOwner(key, 'Token 超限熔断', `今日总输入 ${humanTokens(b.totalInput)}（未缓存 ${humanTokens(b.uncached)}）已达熔断阈值；该会话的自动唤醒与 B 站自主刷已停止。管理员私聊、控制台手动唤醒/手动刷不受影响。解除：控制台 16 卡或 /tf off ${key}`, {
          会话: key,
          说明: '熔断只停自动行为，群里不会收到任何提示'
        });
        appendActivity(`${key} [Token] 已熔断：${humanTokens(b.totalInput)}`);
        log(`[Token熔断] ${key} 进入 fused：${humanTokens(b.totalInput)}`);
      }
    }
    save(true);
  }

  /**
   * 处理一条 assistant/message 的 usage。只统计 assistant/message（最终汇总），
   * 不统计 assistant/chunk，避免同一份 usage 在流式增量里重复。
   */
  function recordUsage(sessionId, usage) {
    const c = cfg();
    if (!c.enabled) return null;
    ensureDay();
    const key = String(resolveKey(sessionId) || '');
    if (!/^(group|private):\d+$/.test(key)) return null;
    const input = Number(usage?.inputTokens ?? usage?.prompt_tokens ?? 0) || 0;
    const cacheRead = Number(usage?.cacheReadTokens ?? usage?.cache_read_input_tokens ?? 0) || 0;
    const totalInput = input + cacheRead;
    if (!totalInput) return null;
    const b = bucketOf(key);
    b.totalInput += totalInput;
    b.uncached += input;
    b.calls += 1;
    dirty = true;
    evaluate(key, b, effectiveTokenFuseThresholds(c, key));
    if (now() - lastSaveAt > saveIntervalMs) save();
    return { ...b };
  }

  function isFused(key) {
    const c = cfg();
    if (!c.enabled) return false;
    ensureDay();
    return state.keys[String(key)]?.state === 'fused';
  }

  function status() {
    ensureDay();
    const c = cfg();
    const keys = Object.entries(state.keys)
      .map(([key, b]) => ({ key, ...b, ...effectiveTokenFuseThresholds(c, key) }))
      .sort((a, b) => b.totalInput - a.totalInput);
    return {
      day: state.day,
      enabled: c.enabled,
      config: c,
      keys,
      fused: keys.filter((x) => x.state === 'fused').length,
      warn: keys.filter((x) => x.state === 'warn').length
    };
  }

  function resetKey(key, usage = null) {
    ensureDay();
    const k = String(key || '');
    if (!state.keys[k]) return false;
    // 有权威日桶时记下“清零那一刻”的基线：后续对账只补增量，不把已清零的旧用量加回来。
    let baseline = null;
    if (usage && typeof usage === 'object') {
      const day = state.day;
      let input = 0; let cacheRead = 0; let calls = 0;
      for (const [sid, bucket] of Object.entries(usage.sessions || {})) {
        if (String(resolveKey(sid) || '') !== k) continue;
        const d = bucket?.days?.[day];
        if (!d) continue;
        input += Number(d.input) || 0;
        cacheRead += Number(d.cacheRead) || 0;
        calls += Number(d.calls) || 0;
      }
      const sm = usage.summarizer?.[k]?.days?.[day];
      if (sm) { input += Number(sm.input) || 0; cacheRead += Number(sm.cacheRead) || 0; calls += Number(sm.calls) || 0; }
      baseline = { input, cacheRead, calls };
    }
    state.keys[k] = normalizeBucket({
      state: 'normal',
      resetAt: now(),
      ...(baseline ? {
        resetBaselineTotal: baseline.input + baseline.cacheRead,
        resetBaselineUncached: baseline.input,
        resetBaselineCalls: baseline.calls
      } : {})
    });
    dirty = true;
    save(true);
    log(`[Token熔断] ${k} 已解除`);
    return true;
  }

  /**
   * 用权威的 token-usage 日桶对账（修复上下表口径不一致）。
   *
   * 实时计数器只收 assistant/message 事件：进程启动前、resolveKey 暂时缺失的事件、
   * 摘要器调用都不会进来，所以下表会低于上表（2026-11-04 实测 11.38M vs 19.81M）。
   * token-usage.json 是按 DSH 转录扫描的权威值（含历史 session + 摘要器），
   * 这里把它合并进来：只向上对齐（Math.max），不因缓存滞后把计数调低；
   * 当天手动点过「解除熔断」的会话跳过，避免刚清零又被旧用量复活。
   */
  function syncFromUsage(usage, { day } = {}) {
    if (!usage || typeof usage !== 'object') return { ok: false, reason: 'no-usage' };
    if (!cfg().enabled) return { ok: false, reason: 'disabled' };
    ensureDay();
    const target = String(day || state.day || '');
    if (!target) return { ok: false, reason: 'no-day' };
    const add = new Map();
    const bump = (key, d) => {
      if (!/^(group|private):\d+$/.test(String(key || ''))) return;
      const acc = add.get(key) || { input: 0, cacheRead: 0, calls: 0 };
      acc.input += Number(d?.input) || 0;
      acc.cacheRead += Number(d?.cacheRead) || 0;
      acc.calls += Number(d?.calls) || 0;
      add.set(key, acc);
    };
    for (const [sid, bucket] of Object.entries(usage.sessions || {})) {
      const d = bucket?.days?.[target];
      if (d) bump(resolveKey(sid), d);
    }
    // 摘要器也是该会话触发的模型消耗，上表「含摘要器」，这里同样计入。
    for (const [key, bucket] of Object.entries(usage.summarizer || {})) {
      const d = bucket?.days?.[target];
      if (d) bump(key, d);
    }
    let changed = 0;
    for (const [key, computed] of add) {
      const b = bucketOf(key);
      const total = computed.input + computed.cacheRead;
      // 当天手动解除过熔断：有基线就只补清零之后的增量；旧版本没有基线时直接跳过，
      // 避免刚清零又被旧用量顶回去。
      let adjTotal = total;
      let adjUncached = computed.input;
      let adjCalls = computed.calls;
      if (b.resetAt && dayKey(b.resetAt) === state.day) {
        if (Number.isFinite(Number(b.resetBaselineTotal))) {
          adjTotal = Math.max(0, total - Number(b.resetBaselineTotal));
          adjUncached = Math.max(0, computed.input - (Number(b.resetBaselineUncached) || 0));
          adjCalls = Math.max(0, computed.calls - (Number(b.resetBaselineCalls) || 0));
        } else {
          continue;
        }
      }
      const nextTotal = Math.max(b.totalInput, adjTotal);
      const nextUncached = Math.max(b.uncached, adjUncached);
      const nextCalls = Math.max(b.calls, adjCalls);
      if (nextTotal === b.totalInput && nextUncached === b.uncached && nextCalls === b.calls) continue;
      b.totalInput = nextTotal;
      b.uncached = nextUncached;
      b.calls = nextCalls;
      changed += 1;
      evaluate(key, b, effectiveTokenFuseThresholds(cfg(), key));
    }
    if (changed) { dirty = true; save(true); }
    return { ok: true, synced: add.size, changed };
  }

  function sweep() {
    ensureDay();
    save();
  }

  function flush() {
    save(true);
  }

  return { recordUsage, isFused, status, resetKey, sweep, flush, syncFromUsage };
}
