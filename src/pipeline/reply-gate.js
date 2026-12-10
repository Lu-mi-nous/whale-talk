// 回复频率闸门（replyGate）：Bridge 侧先判断“这次唤醒值不值得叫模型”。
//
// 设计基线：docs/reply-gate-design.md
// 原则：
// - 直呼（@/引用/昵称/提问/戳/私聊）按 per-group 三态 must|may|off 处理；
// - 非直呼唤醒（anyMessage/probability/proactiveCheck/poke）受小时/日预算与“刚说过话”间隔限制；
// - replyCheck 不再无条件唤醒：只有直呼、或新消息与机器人上一条发言有明显词面延续时才放行。
//
// 本模块只做纯判断与内存计数，不读盘、不发消息；状态挂在 socialV2.conversations[key].replyGate。
import { textOverlap } from '../auto-at.js';
import { normalizeDecisionGateConfig } from './decision-gate.js';

export const DIRECT_SIGNALS = Object.freeze(['atMention', 'quoteSelf', 'nameMention', 'question', 'pokeSelf', 'private']);
// 直呼的"过期"边界：超过这个年龄的 @ 不再阻塞收尾、也不触发旧事重提的补发。
// 2026-11-04 实测：一条几小时前的 @ 会一直被当成"有人新叫你"，模型反复回旧消息。
export const DEFAULT_DIRECT_MAX_AGE_MS = 30 * 60 * 1000;

export function directMaxAgeMsOf(cfg) {
  const raw = Number(cfg?.socialV2?.replyGate?.directMaxAgeMs);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_DIRECT_MAX_AGE_MS;
}
export const DIRECT_MODES = Object.freeze(['must', 'may', 'off']);

const DIRECT_REASONS = new Set(['atMention', 'quoteSelf', 'nameMention', 'question', 'pokeSelf', 'private', 'speaker', 'bootstrap']);
const UNSOLICITED_REASONS = new Set(['anyMessage', 'probability', 'proactiveCheck', 'poke', 'startupBackfill']);

function baseReason(reason) {
  return String(reason ?? '').split(':')[0];
}

/** 读取直呼信号的三态；未知值按 must（保持旧行为）。 */
export function directModeOf(cfg, signal) {
  const raw = cfg?.socialV2?.replyGate?.direct?.[signal];
  const mode = String(raw ?? 'must').toLowerCase();
  return DIRECT_MODES.includes(mode) ? mode : 'must';
}

/** 是否是直呼类唤醒原因（绕过参与预算）。 */
export function isDirectReason(reason) {
  return DIRECT_REASONS.has(baseReason(reason));
}

/** 是否需要参与预算的非直呼唤醒。 */
export function isUnsolicitedReason(reason) {
  return UNSOLICITED_REASONS.has(baseReason(reason));
}

function newUnreadSince(st, since) {
  const list = Array.isArray(st?.unread) ? st.unread : [];
  const at = Number(since) || 0;
  return list.filter((m) => m && !m.isSelf && Number(m?.time || 0) >= at);
}

function messageText(m) {
  return String(m?.text ?? m?.plain ?? '').trim();
}

function lastSelfMessage(st, now, windowMs) {
  const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    if (!m || !m.isSelf) continue;
    if (now - Number(m.time || 0) > windowMs) return null;
    return m;
  }
  return null;
}

/**
 * 回复检查闸门：机器人发言后 30 秒的检查，只在“值得”时唤醒。
 * @returns {{ allow: boolean, why: string }}
 */
export function shouldAllowReplyCheck({ st, cfg, since = 0, now = Date.now() } = {}) {
  const gate = cfg?.socialV2?.replyGate;
  if (!gate || gate.enabled === false) return { allow: true, why: 'gate-disabled' };
  if (gate.replyCheck?.enabled === false) return { allow: true, why: 'reply-check-disabled' };

  const atMode = directModeOf(cfg, 'atMention');
  const quoteMode = directModeOf(cfg, 'quoteSelf');
  const pokeMode = directModeOf(cfg, 'pokeSelf');

  // 未回应的 must 直呼（不限"新消息"）：回合可能因为事件流卡住而没能回答旧 @，
  // 只要 must 直呼还挂在未读里，回复检查就该再给一次机会（2026-11-04 实测 3 条 @ 卡死）。
  // may/off 不算——那两种模式下模型本来就可以选择不回，否则会无限重唤。
  // 同时只认"还没过期"的直呼：几小时前的 @ 不再补发，否则模型会一直回旧消息。
  if (atMode === 'must' || quoteMode === 'must' || pokeMode === 'must') {
    const maxAge = directMaxAgeMsOf(cfg);
    const unreadAll = Array.isArray(st?.unread) ? st.unread : [];
    for (const m of unreadAll) {
      if (!m || m.isSelf) continue;
      if (maxAge > 0 && now - (Number(m.time) || 0) > maxAge) continue;
      if (atMode === 'must' && m.atSelf) return { allow: true, why: 'unanswered-at' };
      if (quoteMode === 'must' && m.quoteTargetIsSelf && !m.addressedElsewhere && !m.poke) return { allow: true, why: 'unanswered-quote' };
      if (pokeMode === 'must' && m.poke?.targetIsSelf) return { allow: true, why: 'unanswered-poke' };
    }
  }

  const fresh = newUnreadSince(st, since);
  if (!fresh.length) return { allow: false, why: 'no-new-unread' };

  // 直呼：must/may 都放行；off 视为这条消息不需要回复。
  for (const m of fresh) {
    if (m.atSelf && atMode !== 'off') return { allow: true, why: 'direct-at' };
    if (m.quoteTargetIsSelf && quoteMode !== 'off' && !m.addressedElsewhere && !m.poke) return { allow: true, why: 'direct-quote' };
    if (m.poke?.targetIsSelf && pokeMode !== 'off') return { allow: true, why: 'direct-poke' };
  }

  // 续话：新消息与机器人最近一条发言有词面交集（中文 2-gram/英文词）。
  const windowMs = Math.max(0, Number(gate.replyCheck?.continuationWindowMs) || 300000);
  const lastSelf = lastSelfMessage(st, now, windowMs);
  if (lastSelf) {
    const lastText = messageText(lastSelf);
    const minOverlap = Math.max(0, Number(gate.replyCheck?.minOverlap) || 0.12);
    if (lastText && fresh.some((m) => !m.addressedElsewhere && textOverlap(lastText, messageText(m)) >= minOverlap)) {
      return { allow: true, why: 'continuation' };
    }
  }

  return { allow: false, why: 'not-relevant' };
}

/**
 * 非直呼唤醒预算：anyMessage/probability/proactiveCheck/poke 等默认少叫。
 * 直呼、bootstrap、timeout 等不受此预算影响。
 *
 * 预算统计的是**机器人最近实际发言数**，不是唤醒次数：
 * 2026-11-04 实测活跃群 100002013 每分钟多条消息，若按唤醒次数计数，4 次额度
 * 几分钟就被耗尽，之后所有 anyMessage 都被跳过，表现成“不理人”。
 * 现在按 recentMessages 里 isSelf 的条数限流，只有真的说得多才收手。
 * @returns {{ allow: boolean, why: string, countHour?: number }}
 */
export function allowUnsolicitedWake({ st, cfg, reason, now = Date.now() } = {}) {
  const gate = cfg?.socialV2?.replyGate;
  if (!gate || gate.enabled === false) return { allow: true, why: 'gate-disabled' };
  if (!isUnsolicitedReason(reason)) return { allow: true, why: 'direct-or-exempt' };

  const budget = gate.unsolicited || {};
  // 兼容旧键：maxWakesPerHour/Day 曾经按唤醒次数统计，现在作为 self 回复上限读取。
  const maxHour = Math.max(0, Number(budget.maxSelfRepliesPerHour ?? budget.maxWakesPerHour));
  const maxDay = Math.max(0, Number(budget.maxSelfRepliesPerDay ?? budget.maxWakesPerDay));
  const minGap = Math.max(0, Number(budget.minGapAfterSelfMs));

  if (minGap > 0) {
    const lastReplyAt = Number(st?.lastAiReplyAt) || 0;
    if (lastReplyAt && now - lastReplyAt < minGap) {
      return { allow: false, why: 'just-spoke' };
    }
  }

  const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
  const hourAgo = now - 60 * 60 * 1000;
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const selfTimes = recent
    .filter((m) => m && m.isSelf)
    .map((m) => Number(m.time) || 0)
    .filter((t) => t > 0);
  const countHour = selfTimes.filter((t) => t >= hourAgo).length;
  const countDay = selfTimes.filter((t) => t >= dayAgo).length;
  if (maxHour > 0 && countHour >= maxHour) return { allow: false, why: 'self-reply-budget', countHour };
  if (maxDay > 0 && countDay >= maxDay) return { allow: false, why: 'self-reply-day-budget', countHour };

  // 仅用于控制台观察“最近被放行的主动唤醒”，不再参与限流判断。
  const g = st?.replyGate && typeof st.replyGate === 'object' ? st.replyGate : (st.replyGate = {});
  const times = Array.isArray(g.wakeTimes) ? g.wakeTimes.filter((t) => Number.isFinite(Number(t))) : [];
  times.push(now);
  g.wakeTimes = times.filter((t) => Number(t) >= dayAgo).slice(-200);
  return { allow: true, why: 'ok', countHour };
}

export const DEFAULT_PROACTIVE_UNREAD_MAX_AGE_MS = 30 * 60 * 1000;

export function proactiveUnreadMaxAgeMsOf(cfg) {
  const raw = cfg?.socialV2?.proactive?.unreadMaxAgeMs;
  if (raw === 0) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : DEFAULT_PROACTIVE_UNREAD_MAX_AGE_MS;
}

/** 主动机会使用新未读（默认 30 分钟内有效，0 为不限）或显式留下的待跟进事项。 */
export function hasProactiveInput(st, now = Date.now(), options = {}) {
  const thoughts = Array.isArray(st?.pendingThoughts) ? st.pendingThoughts : [];
  if (thoughts.some((thought) => thought && (!thought.expiresAt || now < Number(thought.expiresAt)))) return true;
  const since = Number(st?.wakeConfig?.lastWakeAt) || 0;
  const answered = new Set((Array.isArray(st?.answeredSeqs) ? st.answeredSeqs : []).map(Number));
  const rawMaxAge = options?.unreadMaxAgeMs;
  const maxAgeMs = rawMaxAge === 0
    ? 0
    : (Number.isFinite(Number(rawMaxAge)) && Number(rawMaxAge) > 0
      ? Number(rawMaxAge)
      : (options?.cfg ? proactiveUnreadMaxAgeMsOf(options.cfg) : DEFAULT_PROACTIVE_UNREAD_MAX_AGE_MS));
  const unread = Array.isArray(st?.unread) ? st.unread : [];
  return unread.some((message) => {
    if (!message || message.isSelf || message.poke || answered.has(Number(message.seq))) return false;
    const msgTime = Number(message.time);
    if (!(msgTime > since)) return false;
    if (maxAgeMs > 0 && now - msgTime > maxAgeMs) return false;
    return true;
  });
}

/** 归一化 replyGate 配置（控制台保存/旧配置兼容）。 */
export function normalizeReplyGateConfig(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const d = src.direct && typeof src.direct === 'object' ? src.direct : {};
  const mode = (v) => (DIRECT_MODES.includes(String(v ?? '').toLowerCase()) ? String(v).toLowerCase() : 'must');
  const num = (v, fallback, min = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.round(n)) : fallback;
  };
  const rc = src.replyCheck && typeof src.replyCheck === 'object' ? src.replyCheck : {};
  const un = src.unsolicited && typeof src.unsolicited === 'object' ? src.unsolicited : {};
  return {
    enabled: src.enabled !== false,
    directMaxAgeMs: num(src.directMaxAgeMs, DEFAULT_DIRECT_MAX_AGE_MS, 0),
    mode: ['conservative', 'balanced', 'chatty'].includes(String(src.mode)) ? String(src.mode) : 'conservative',
    direct: {
      atMention: mode(d.atMention),
      pokeSelf: mode(d.pokeSelf),
      quoteSelf: mode(d.quoteSelf),
      nameMention: mode(d.nameMention),
      question: mode(d.question),
      private: mode(d.private)
    },
    replyCheck: {
      enabled: rc.enabled !== false,
      continuationWindowMs: num(rc.continuationWindowMs, 300000, 0),
      minOverlap: Math.min(1, Math.max(0, Number(rc.minOverlap) || 0.12))
    },
    unsolicited: {
      maxSelfRepliesPerHour: num(un.maxSelfRepliesPerHour ?? un.maxWakesPerHour, 8, 0),
      maxSelfRepliesPerDay: num(un.maxSelfRepliesPerDay ?? un.maxWakesPerDay, 40, 0),
      minGapAfterSelfMs: num(un.minGapAfterSelfMs, 180000, 0)
    },
    decisionGate: normalizeDecisionGateConfig(src.decisionGate)
  };
}

/** 给测试/控制台用的当前预算快照。 */
export function replyGateSnapshot(st, cfg, now = Date.now()) {
  const gate = cfg?.socialV2?.replyGate || {};
  const times = Array.isArray(st?.replyGate?.wakeTimes) ? st.replyGate.wakeTimes : [];
  const hourAgo = now - 60 * 60 * 1000;
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
  const selfTimes = recent.filter((m) => m && m.isSelf).map((m) => Number(m.time) || 0);
  return {
    enabled: gate.enabled !== false,
    mode: gate.mode || 'conservative',
    direct: {
      atMention: directModeOf(cfg, 'atMention'),
      quoteSelf: directModeOf(cfg, 'quoteSelf'),
      nameMention: directModeOf(cfg, 'nameMention'),
      question: directModeOf(cfg, 'question'),
      pokeSelf: directModeOf(cfg, 'pokeSelf'),
      private: directModeOf(cfg, 'private')
    },
    wakesLastHour: times.filter((t) => Number(t) >= hourAgo).length,
    wakesLastDay: times.filter((t) => Number(t) >= dayAgo).length,
    selfRepliesLastHour: selfTimes.filter((t) => t >= hourAgo).length,
    selfRepliesLastDay: selfTimes.filter((t) => t >= dayAgo).length
  };
}
