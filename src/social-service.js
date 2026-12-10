// 社交唤醒调度（R3-2）：唤醒合并窗口、回复检查、有限睡眠与主动机会。
//
// 只负责「什么时候该唤醒」；真正投递 prompt 仍由 bridge 的 sendWakePromptV2 完成。
// 所有状态、配置、发送与忙碌判断都显式注入，便于测试与后续继续拆分。
import { wakePriorityV2, pickPendingWake, findPendingCallers } from './pipeline/wake.js';
import { allowUnsolicitedWake, hasProactiveInput, shouldAllowReplyCheck, directModeOf, directMaxAgeMsOf } from './pipeline/reply-gate.js';

const MAX_TIMEOUT_MS = 2147483647;
export const DEFAULT_PROACTIVE_MAX_IDLE_MS = 24 * 60 * 60 * 1000;

/**
 * 判断会话是否已长期无新消息（不应再做主动机会探测 proactiveCheck）。
 *
 * 2026-11-29 根因修复：旧逻辑只判断 `idle >= idleThreshold`，没有上限，导致
 * 数天无消息甚至 `lastIncomingAt === 0` 的空私聊每 3–10 分钟反复触发 proactiveCheck；
 * 叠加代理未就绪时 decisionGate fail-open，每天开机几分钟内就会烧穿默认熔断阈值。
 *
 * 规则：
 * - `proactive.maxIdleMs === 0` 时显式关闭上限；
 * - 有未过期的 `pendingThoughts` 时不判为静默（保留 AI 自己记下的挂念）；
 * - 否则以 `Math.max(lastIncomingAt, recentMessages 非自己消息最大时间)` 为最后活跃时刻，
 *   无记录（<=0）或距今超过 `maxIdleMs`（默认 24h）即视为长期静默。
 */
export function isProactiveSessionStale({ st, cfg = {}, now = Date.now() } = {}) {
  const p = cfg?.socialV2?.proactive ?? {};
  const rawMax = p.maxIdleMs;
  const maxIdleMs = rawMax === 0
    ? 0
    : (Number.isFinite(Number(rawMax)) && Number(rawMax) > 0 ? Number(rawMax) : DEFAULT_PROACTIVE_MAX_IDLE_MS);
  if (maxIdleMs <= 0) return { stale: false, lastActivityAt: 0, idleMs: 0, maxIdleMs: 0 };

  const pendingThoughts = Array.isArray(st?.pendingThoughts)
    ? st.pendingThoughts.filter((t) => t && (!t.expiresAt || now < Number(t.expiresAt))).length
    : 0;
  if (pendingThoughts > 0) return { stale: false, lastActivityAt: 0, idleMs: 0, maxIdleMs, hasPendingThoughts: true };

  const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
  let lastIncomingRecent = 0;
  for (const m of recent) {
    if (!m || m.isSelf) continue;
    const ts = Number(m.time || m.ts || 0);
    if (ts > lastIncomingRecent) lastIncomingRecent = ts;
  }
  const lastActivityAt = Math.max(Number(st?.lastIncomingAt) || 0, lastIncomingRecent);
  if (lastActivityAt <= 0) {
    return { stale: true, lastActivityAt: 0, idleMs: Infinity, maxIdleMs, reason: 'no-incoming' };
  }
  const idleMs = Math.max(0, now - lastActivityAt);
  if (idleMs > maxIdleMs) {
    return { stale: true, lastActivityAt, idleMs, maxIdleMs, reason: 'exceeded-max-idle' };
  }
  return { stale: false, lastActivityAt, idleMs, maxIdleMs };
}

/**
 * 判定单个会话在进程首次启动时是否确实需要补投唤醒。
 *
 * 2026-11-18 根因修复：潜水中的群聊平时收到普通闲聊也会写入 st.unread 留作上下文
 *（入站时 evaluateWakeTriggerV2 / decisionGate 已经判定无需唤醒）。旧逻辑只要
 * unread.length > 0 就一律拉起 startupBackfill，导致每次重启或 DSH 重连都把所有
 * 有历史闲聊未读的群同时叫醒（每隔 6s 连环开口）。
 *
 * 现在只对以下四类真正「被重启打断或待回直呼」的会话补投：
 *   1. 繁忙期间已入队暂存的唤醒原因（pendingWakeReasons，未答且未过期）；
 *   2. 私聊中未答且未过期的新消息；
 *   3. 群聊未读中未答且未过期的直呼（@/引用自己/拍自己）；
 *   4. 重启前刚被唤醒、尚在途中未完成收尾的回合（wakeSeqAt > 0 且 lastActionAt < lastWakeAt）。
 */
export function resolveStartupBackfillTarget({
  key,
  st,
  cfg = {},
  findCallers = null,
  now = Date.now()
} = {}) {
  if (!st || typeof st !== 'object') return null;
  const maxAge = directMaxAgeMsOf(cfg);
  const isExpiredTime = (ts) => maxAge > 0 && (now - (Number(ts) || 0)) > maxAge;
  const answered = new Set(
    (Array.isArray(st.answeredSeqs) ? st.answeredSeqs : [])
      .map(Number)
      .filter(Number.isFinite)
  );
  const unread = Array.isArray(st.unread) ? st.unread : [];
  const unreadNonSelf = unread.filter((m) => m && !m.isSelf);

  // 1) 繁忙队列暂存项（重启前正在跑上一轮，新触发被记在 pendingWakeReasons）
  if (Array.isArray(st.pendingWakeReasons) && st.pendingWakeReasons.length > 0) {
    const eligible = new Set(
      unreadNonSelf
        .map((m) => Number(m?.seq))
        .filter((seq) => seq > 0 && !answered.has(seq))
    );
    const oldestUnread = Number(unread[0]?.seq);
    const valid = st.pendingWakeReasons.filter((r) => {
      if (!r || answered.has(Number(r.seq))) return false;
      const snap = r.snapshot;
      const direct = Boolean(
        snap?.atSelf
        || (snap?.quoteTargetIsSelf && !snap.addressedElsewhere)
        || r.reason === 'atMention'
        || r.reason === 'private'
        || r.reason === 'pokeSelf'
      );
      const snapTime = Number(snap?.time) || 0;
      if (direct && snapTime > 0 && isExpiredTime(snapTime)) return false;
      if (eligible.has(Number(r.seq))) return true;
      const evictedBeforeUnread = unread.length === 0
        ? Number(r.seq) > 0
        : Number(r.seq) < oldestUnread;
      if (!direct || !evictedBeforeUnread) return false;
      eligible.add(Number(r.seq));
      return true;
    });
    const picked = pickPendingWake(valid, eligible, wakePriorityV2);
    if (picked) {
      return {
        reason: picked.reason,
        seq: picked.seq,
        fromPendingQueue: true,
        snapshot: picked.snapshot ?? null
      };
    }
  }

  if (!unreadNonSelf.length) return null;

  // 2) 私聊：未答且未过期的入站消息
  if (String(key ?? '').startsWith('private:') && directModeOf(cfg, 'private') !== 'off') {
    const freshPrivate = unreadNonSelf.filter((m) =>
      !(Number.isFinite(Number(m.seq)) && answered.has(Number(m.seq)))
      && !isExpiredTime(m.time)
    );
    if (freshPrivate.length > 0) {
      return { reason: 'private', seq: freshPrivate.at(-1)?.seq };
    }
    return null;
  }

  // 3) 群聊未读里的未答直呼（@ / 引用自己 / 拍自己）
  const callers = typeof findCallers === 'function'
    ? findCallers(key, st)
    : findPendingCallers(st, { all: [] }, {
        atMentionMode: directModeOf(cfg, 'atMention'),
        quoteMode: directModeOf(cfg, 'quoteSelf'),
        maxAgeMs: maxAge,
        now
      });
  const directCaller = (Array.isArray(callers?.blocking) && callers.blocking.length)
    ? callers.blocking.at(-1)
    : ((Array.isArray(callers?.pending) && callers.pending.length) ? callers.pending.at(-1) : null);
  if (directCaller) {
    return { reason: 'atMention', seq: directCaller.seq };
  }

  if (directModeOf(cfg, 'pokeSelf') !== 'off') {
    const freshPokes = unreadNonSelf.filter((m) =>
      m?.poke?.targetIsSelf
      && !(Number.isFinite(Number(m.seq)) && answered.has(Number(m.seq)))
      && !isExpiredTime(m.time)
    );
    if (freshPokes.length > 0) {
      return { reason: 'pokeSelf', seq: freshPokes.at(-1)?.seq };
    }
  }

  // 4) 重启前刚被唤醒、在途尚未收尾的回合（wakeSeqAt > 0 且未完成任何收尾动作）
  const wakeSeqAt = Number(st.wakeSeqAt) || 0;
  const lastWakeAt = Number(st.wakeConfig?.lastWakeAt) || 0;
  const lastActionAt = Number(st.lastActionAt) || 0;
  if (wakeSeqAt > 0 && lastWakeAt > 0 && lastActionAt < lastWakeAt && !isExpiredTime(lastWakeAt)) {
    return { reason: 'startupBackfill', seq: wakeSeqAt };
  }

  return null;
}

export function createSocialService({
  cfg,
  socialV2,
  getState,
  getMode,
  isSessionAllowed,
  isBusy,
  isFused,
  isUsageDisabled = () => false,
  findCallers = null,
  saveState = null,
  queuePendingWakeReason,
  ensureWakeable,
  sendWakePrompt,
  appendActivity = () => {},
  log = () => {},
  now = Date.now,
  random = Math.random,
  setTimer = setTimeout,
  clearTimer = clearTimeout
} = {}) {
  if (!cfg || !socialV2) throw new Error('createSocialService: cfg/socialV2 不能为空');
  if (typeof getState !== 'function') throw new Error('createSocialService: getState 不能为空');

  function enabled() {
    return cfg.socialV2?.enabled !== false;
  }

  function paused() {
    return socialV2.paused === true;
  }

  function cancelReplyCheck(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.replyCheckTimer) return;
    clearTimer(st.replyCheckTimer);
    st.replyCheckTimer = null;
  }

  function scheduleReplyCheck(key) {
    if (!enabled()) return;
    if (paused() || getMode() !== 'whale') return;
    const st = getState(key);
    if (st.pendingWakeTimer || st.sleepTimer || st.replyCheckTimer) return;
    let delay = Math.max(1000, Number(cfg.socialV2?.autoReplyCheckMs) || 30000);
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const recentSelf = recent.filter((m) => m && m.isSelf && now() - Number(m.time || 0) < 15000);
    const askedQuestion = recentSelf.some((m) => /[?？吗呢怎么有没有能不能]/.test(String(m.text || m.plain || '')));
    if (askedQuestion) delay = Math.round(delay * 1.5);
    if (recentSelf.length >= 3) delay = Math.round(delay * 1.3);
    // T1：记录排程时刻，到时只对「这之后到达的未读」唤醒。
    const since = now();
    st.replyCheckTimer = setTimer(() => {
      st.replyCheckTimer = null;
      // T1：没人接话时不再无条件叫醒模型（那是一次纯浪费的模型调用）。
      // 已经有别的唤醒在排队/睡眠定时器时也跳过，避免一条消息两次唤醒。
      const fresh = getState(key);
      if (fresh.pendingWakeTimer || fresh.sleepTimer) {
        log(`[whale] 回复检查 ${key}：已有待处理唤醒，跳过`);
        return;
      }
      const unread = Array.isArray(fresh.unread) ? fresh.unread : [];
      const hasNew = unread.some((m) => Number(m?.time || 0) >= since);
      if (!hasNew) {
        log(`[whale] 回复检查 ${key}：无新消息，跳过唤醒`);
        return;
      }
      // replyGate：只有直呼或与机器人上一条发言明显续话才值一次模型调用。
      const gate = shouldAllowReplyCheck({ st: fresh, cfg, since, now: now() });
      if (!gate.allow) {
        log(`[whale] 回复检查 ${key}：跳过（${gate.why}）`);
        appendActivity(`${key} [replyGate] 回复检查跳过：${gate.why}`);
        return;
      }
      log(`[whale] 回复检查 ${key}：允许（${gate.why}）`);
      void sendWakePrompt(key, 'replyCheck').catch((error) => log(`[whale] replyCheck 唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.replyCheckTimer.unref?.();
    log(`[whale] 已安排回复检查唤醒 ${key}，${Math.round(delay / 1000)}s 后检查`);
  }

  function scheduleStartupBackfill() {
    if (!enabled() || paused()) return;
    const pending = [];
    let cleanedStaleQueue = false;
    const nowMs = now();
    for (const [key, st] of socialV2.conversations) {
      if (!isSessionAllowed(key)) continue;
      if (isUsageDisabled(key) || isFused(key)) continue;
      const target = resolveStartupBackfillTarget({
        key,
        st,
        cfg,
        findCallers,
        now: nowMs
      });
      if (!target) {
        if (Array.isArray(st?.pendingWakeReasons) && st.pendingWakeReasons.length > 0) {
          st.pendingWakeReasons = [];
          cleanedStaleQueue = true;
        }
        continue;
      }
      if (target.fromPendingQueue) {
        st.pendingWakeReasons = [];
        if (target.snapshot) st.pendingWakeMessage = target.snapshot;
        cleanedStaleQueue = true;
      }
      const unread = Array.isArray(st.unread) ? st.unread.length : 0;
      pending.push({ key, unread, reason: target.reason, seq: target.seq });
    }
    if (cleanedStaleQueue) saveState?.();
    if (!pending.length) return;
    log(`[whale] 启动补投：${pending.length} 个会话有待处理唤醒（${pending.map((p) => `${p.key}[${p.reason}]×${p.unread}`).join('、')}）`);
    pending.forEach((p, i) => {
      const delay = 6000 + i * 6000;
      setTimer(() => {
        const st = socialV2.conversations.get(p.key);
        if (!st) return;
        if (!isBusy(p.key, st)) {
          log(`[whale] 启动补投唤醒 ${p.key}（原因 ${p.reason}，积压 ${p.unread} 条未读）`);
          scheduleWake(p.key, p.reason, p.seq);
        } else {
          log(`[whale] 启动补投跳过 ${p.key}（会话正忙）`);
        }
      }, delay).unref?.();
    });
  }

  function scheduleWake(key, reason, triggerSeq) {
    if (!enabled() || paused()) return;
    if (!isSessionAllowed(key)) {
      log(`[whale] 跳过计划唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    // 手动停用优先于熔断：停用后连熔断判断都不需要做。
    if (isUsageDisabled(key)) {
      log(`[使用开关] 跳过计划唤醒 ${key}（${reason}）：群聊已手动停用`);
      appendActivity(`${key} [使用开关] 已停用，跳过计划唤醒（${reason}）`);
      return;
    }
    if (isFused(key)) {
      log(`[Token熔断] 跳过计划唤醒 ${key}（${reason}）：会话已熔断`);
      appendActivity(`${key} [Token] 熔断中，已跳过计划唤醒（${reason}）`);
      return;
    }
    const st = getState(key);
    // replyGate：非直呼唤醒受参与预算限制；直呼/私聊/启动补投不受影响。
    const gate = allowUnsolicitedWake({ st, cfg, reason, now: now() });
    if (!gate.allow) {
      log(`[whale] 跳过计划唤醒 ${key}（${reason}）：replyGate ${gate.why}`);
      appendActivity(`${key} [replyGate] 跳过计划唤醒（${reason}）：${gate.why}`);
      return;
    }
    if (st.pendingWakeTimer) {
      const cur = st.pendingWakeReason || reason;
      if (wakePriorityV2(reason) > wakePriorityV2(cur)) {
        st.pendingWakeReason = reason;
        st.pendingWakeSeq = triggerSeq;
        log(`[whale] 合并窗口内升级唤醒原因 ${key}: ${cur} -> ${reason}`);
      }
      return;
    }
    if (isBusy(key, st)) {
      const seq = triggerSeq ?? st.lastUnreadSeq ?? 0;
      queuePendingWakeReason(st, key, reason, seq);
      log(`[whale] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}）`);
      return;
    }
    cancelReplyCheck(key);
    if (st.sleepTimer) {
      clearTimer(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.pendingWakeReason = reason;
    st.pendingWakeSeq = triggerSeq;
    const batchMsDefault = Math.max(1000, Number(st.wakeConfig?.batchWindowMs) || 8000);
    const isHighPriority = wakePriorityV2(reason) >= 80;
    const batchMs = isHighPriority ? Math.min(batchMsDefault, 1500) : batchMsDefault;
    st.pendingWakeTimer = setTimer(() => {
      st.pendingWakeTimer = null;
      const finalReason = st.pendingWakeReason || reason;
      const seq = st.pendingWakeSeq;
      st.pendingWakeReason = null;
      st.pendingWakeSeq = undefined;
      void (seq == null ? sendWakePrompt(key, finalReason) : sendWakePrompt(key, finalReason, { triggerSeq: seq })).catch((error) => log(`[whale] 计划唤醒异常 ${key}:`, error?.message ?? error));
    }, batchMs);
    log(`[whale] 计划唤醒 ${key}（${reason}），${Math.round(batchMs / 1000)}s 后发送${isHighPriority && batchMs < batchMsDefault ? '（高优先级，已缩短等待）' : ''}`);
  }

  function setupSleepTimer(key) {
    if (!enabled() || !isSessionAllowed(key)) return;
    const st = getState(key);
    cancelReplyCheck(key);
    if (st.sleepTimer) {
      clearTimer(st.sleepTimer);
      st.sleepTimer = null;
    }
    if (paused()) return;
    const wc = st.wakeConfig;
    if (!wc || wc.infinite || !wc.sleepUntil) return;
    const until = Date.parse(wc.sleepUntil);
    if (!Number.isFinite(until)) return;
    const delay = until - now();
    if (delay <= 0) {
      void sendWakePrompt(key, 'timeout').catch((error) => log(`[whale] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
      return;
    }
    if (delay > MAX_TIMEOUT_MS) {
      st.sleepTimer = setTimer(() => {
        st.sleepTimer = null;
        setupSleepTimer(key);
      }, MAX_TIMEOUT_MS);
      st.sleepTimer.unref?.();
      log(`[whale] 设置远未来有限潜水定时器 ${key}，首段 ${Math.round(MAX_TIMEOUT_MS / 86400000)} 天后续期`);
      return;
    }
    st.sleepTimer = setTimer(() => {
      st.sleepTimer = null;
      void sendWakePrompt(key, 'timeout').catch((error) => log(`[whale] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
    }, delay);
    st.sleepTimer.unref?.();
    log(`[whale] 设置有限潜水定时器 ${key}，剩余 ${Math.round(delay / 1000)}s`);
  }

  function cancelProactiveCheck(key) {
    const st = socialV2.conversations.get(key);
    if (!st || !st.proactiveTimer) return;
    clearTimer(st.proactiveTimer);
    st.proactiveTimer = null;
  }

  function scheduleProactiveCheck(key) {
    if (cfg.socialV2?.proactive?.enabled === false) return;
    if (paused() || getMode() !== 'whale') return;
    if (!isSessionAllowed(key)) return;
    if (isUsageDisabled(key)) return;
    const st = getState(key);
    if (st.proactiveTimer || !hasProactiveInput(st, now(), { cfg })) return;
    const staleBefore = isProactiveSessionStale({ st, cfg, now: now() });
    if (staleBefore.stale) return;
    const p = cfg.socialV2?.proactive ?? {};
    const min = Math.max(60 * 1000, Number(p.checkIntervalMinMs) || 30 * 60 * 1000);
    const max = Math.max(min, Number(p.checkIntervalMaxMs) || 90 * 60 * 1000);
    const delay = Math.floor(min + random() * (max - min));
    st.proactiveTimer = setTimer(() => {
      st.proactiveTimer = null;
      if (paused() || getMode() !== 'whale' || !isSessionAllowed(key) || isUsageDisabled(key)) return;
      ensureWakeable(st, { key });
      const nowMs = now();
      const staleCheck = isProactiveSessionStale({ st, cfg, now: nowMs });
      if (staleCheck.stale) {
        const idleText = Number.isFinite(staleCheck.idleMs)
          ? `已静默 ${Math.round(staleCheck.idleMs / 3600000)}h`
          : '无入站消息记录';
        log(`[whale] 主动机会 ${key} 暂停：会话长期无消息（${idleText}），待有新消息后再恢复`);
        return;
      }
      if (!hasProactiveInput(st, nowMs, { cfg })) return;
      const idleThreshold = Number(p.idleThresholdMs) || 15 * 60 * 1000;
      const idle = staleCheck.lastActivityAt > 0 ? (nowMs - staleCheck.lastActivityAt) : (nowMs - (st.lastIncomingAt || 0));
      const probBase = Number(p.probability);
      let prob = Math.min(1, Math.max(0, Number.isFinite(probBase) ? probBase : 0.4));
      const pendingThoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && (!t.expiresAt || nowMs < Number(t.expiresAt))).length : 0;
      if (pendingThoughts > 0) prob = Math.min(1, prob * 1.4);
      if (st.lastAiReplyAt && nowMs - Number(st.lastAiReplyAt) < 30 * 60 * 1000) prob *= 0.5;
      const hour = new Date(nowMs).getHours();
      if (hour >= 23 || hour < 8) prob *= 0.3;
      const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
      const aiCount = recent.filter((m) => m && m.isSelf && nowMs - Number(m.time || 0) < 60 * 60 * 1000).length;
      if (aiCount >= 5) prob *= 0.3;
      if (idle >= idleThreshold && random() < prob && !isBusy(key, st)) {
        const gate = allowUnsolicitedWake({ st, cfg, reason: 'proactiveCheck', now: nowMs });
        if (!gate.allow) {
          log(`[whale] 主动机会 ${key} 跳过：replyGate ${gate.why}`);
          appendActivity(`${key} [replyGate] 主动机会跳过：${gate.why}`);
        } else {
          void sendWakePrompt(key, 'proactiveCheck').catch((error) => log(`[whale] proactive 唤醒异常 ${key}:`, error?.message ?? error));
        }
      }
      scheduleProactiveCheck(key);
    }, delay);
    st.proactiveTimer.unref?.();
    log(`[whale] 已安排主动机会检查 ${key}，约 ${Math.round(delay / 60000)}min 后`);
  }

  function clearTimers(key) {
    const st = socialV2.conversations.get(key);
    if (!st) return;
    if (st.pendingWakeTimer) { clearTimer(st.pendingWakeTimer); st.pendingWakeTimer = null; }
    st.pendingWakeReason = null;
    if (st.sleepTimer) { clearTimer(st.sleepTimer); st.sleepTimer = null; }
    if (st.replyCheckTimer) { clearTimer(st.replyCheckTimer); st.replyCheckTimer = null; }
    if (st.proactiveTimer) { clearTimer(st.proactiveTimer); st.proactiveTimer = null; }
    if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  }

  function clearAllTimers() {
    for (const key of socialV2.conversations.keys()) clearTimers(key);
  }

  return {
    cancelReplyCheck,
    scheduleReplyCheck,
    scheduleStartupBackfill,
    scheduleWake,
    setupSleepTimer,
    cancelProactiveCheck,
    scheduleProactiveCheck,
    clearTimers,
    clearAllTimers
  };
}
