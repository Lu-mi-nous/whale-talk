// R4.7-final-3：断流清理 handler。
// 正常关闭与异常退出共用；只消费 runtime / social / metrics / lifecycle。
export function createDisconnectHandler({ runtime, social, metrics, lifecycle }) {
  const {
    collectors,
    currentTurnBySession,
    v2TurnStartAt,
    sendToolSucceededSessions,
    sendToolAttemptedSessions,
    pendingSendToolCalls,
    toolCallNames,
    biliJudgeWaiters,
    biliJudgeCollectors,
    activeWaits
  } = runtime;
  const {
    pendingWakeKeys,
    wakeConfigUpdatedKeys,
    markReadCalledKeys,
    wakeConfigMissCount,
    clearAllPendingWakeLeases
  } = social;
  const { silentTurns, exitingSessions } = social.social || {};
  const { turnMetrics = null } = metrics;
  const { log } = lifecycle;

  function resetStreamTracking(reason) {
    const busyKeys = [...pendingWakeKeys];
    collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
    turnMetrics?.resetActive?.(); // T5：断流后未完成的回合不再计入
    silentTurns.clear(); // 清除未消费的摘要静默名额，避免重连后吞掉正常回复
    sendToolSucceededSessions.clear();
    sendToolAttemptedSessions.clear();
    pendingSendToolCalls.clear();
    v2TurnStartAt.clear();
    currentTurnBySession.clear();
    biliJudgeCollectors.clear();
    // B 站 waiter 的 turn/end 已随连接丢失，直接按“没判断出来”结束，别让调用方干等 150s。
    for (const waiter of biliJudgeWaiters.values()) {
      try { waiter.resolve(''); } catch {}
    }
    biliJudgeWaiters.clear();
    toolCallNames.clear();
    pendingWakeKeys.clear();
    clearAllPendingWakeLeases();
    exitingSessions.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    if (activeWaits.size) {
      log(`事件流断开（${reason}），清除等待占位标记：${[...activeWaits].join('、')}`);
      activeWaits.clear();
    }
    // 断流时若有会话正被标记为“唤醒在途”，其 turn/end 已随连接一起丢失，必须就地解除，
    // 否则该会话会被 isConversationBusyV2 判定为永久繁忙。正常情况下这里应为空。
    if (busyKeys.length) log(`事件流断开（${reason}），解除唤醒占用标记：${busyKeys.join('、')}`);
  }

  return { resetStreamTracking };
}
