// R4.7-final-3：回合结束时的状态收尾（无行动记账、运行态清理、静默队列）。
// 只消费 runtime / social / lifecycle，配置值由 composition 传入。
export function createTurnFinishStateHandler({ runtime, social, lifecycle, wakeCfg = {}, silentTurnTimeoutMs = 0 }) {
  const {
    collectors,
    currentTurnBySession,
    v2TurnStartAt,
    sendToolSucceededSessions,
    sendToolAttemptedSessions,
    pendingSendToolCalls,
    toolCallNames,
    getMode
  } = runtime;
  const {
    getSocialV2State,
    defaultWakeConfigV2,
    saveSocialV2State
  } = social;
  const { silentTurns, exitingSessions } = social.social || {};
  const { log, now = Date.now } = lifecycle;

  function recordNoAction(frame, key, sendToolSucceeded, isSilentTurn) {
    if (getMode() !== 'whale' || !key || isSilentTurn) return;
    const st = getSocialV2State(key);
    const turnStart = currentTurnBySession.get(frame.sessionId)?.startedAt ?? 0;
    const actionTaken = sendToolSucceeded || (turnStart > 0 && st.lastActionAt >= turnStart);
    if (actionTaken) {
      st.wakeConfig.noActionCount = 0;
    } else {
      st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
      const limit = Number(wakeCfg?.noActionLimit) || 3;
      if (st.wakeConfig.noActionCount >= limit) {
        log(`[whale] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
        st.wakeConfig = defaultWakeConfigV2();
        st.bootstrapSent = true;
        st.wakeConfig.noActionCount = 0;
      }
    }
    saveSocialV2State();
  }

  function beginFinish(frame, key, { isError = false } = {}) {
    const silentQueueNow = silentTurns.get(frame.sessionId) ?? [];
    // 上游/模型报错中断不是模型主动「无行动」，不计入 noActionCount，避免误重置唤醒配置。
    if (!isError) {
      recordNoAction(frame, key, sendToolSucceededSessions.has(frame.sessionId), silentQueueNow.length > 0);
    }

    v2TurnStartAt.delete(frame.sessionId);
    {
      const curTurn = currentTurnBySession.get(frame.sessionId);
      if (!curTurn || curTurn.turn === frame.event.data?.turn) currentTurnBySession.delete(frame.sessionId);
    }
    collectors.delete(frame.sessionId);
    const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
    const sendToolAttempted = sendToolAttemptedSessions.has(frame.sessionId);
    sendToolSucceededSessions.delete(frame.sessionId);
    sendToolAttemptedSessions.delete(frame.sessionId);
    pendingSendToolCalls.delete(frame.sessionId);
    toolCallNames.delete(frame.sessionId);
    // 标记本次 turn 是否为“活跃超时退场”发言（用于准确回到观望，避免把旧回复误判为退场）
    const isFarewell = exitingSessions.has(frame.sessionId);
    if (isFarewell) exitingSessions.delete(frame.sessionId);

    // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。超时回收避免计数残留吞掉后续正常回复。
    const silentQueue = silentTurns.get(frame.sessionId) ?? [];
    const silentNow = now();
    while (silentQueue.length && silentTurnTimeoutMs > 0 && silentNow - silentQueue[0].ts > silentTurnTimeoutMs) silentQueue.shift();
    return {
      isSilentTurn: silentQueue.length > 0,
      silentQueue,
      isFarewell,
      sendToolSucceeded,
      sendToolAttempted
    };
  }

  function consumeSilent(frame, key) {
    const queue = silentTurns.get(frame.sessionId) ?? [];
    queue.shift();
    if (queue.length > 0) silentTurns.set(frame.sessionId, queue);
    else silentTurns.delete(frame.sessionId);
    log(`摘要投喂 turn 结束，静默 (${key})`);
  }

  return { beginFinish, consumeSilent };
}
