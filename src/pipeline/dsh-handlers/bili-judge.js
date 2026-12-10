// R4.7-final-3：B 站初判回合收集。
// 只消费 runtime / lifecycle，按 turnId + turn 双重校验，迟到帧不回填。
export function createBiliJudgeHandler({ runtime, lifecycle }) {
  const { biliJudgeWaiters, biliJudgeCollectors, currentTurnBySession } = runtime;
  const { log } = lifecycle;

  return function collectBiliJudge(frame) {
    const waiter = biliJudgeWaiters.get(frame.sessionId);
    const current = currentTurnBySession.get(frame.sessionId);
    // 登记前已在途的回合、迟到的旧帧，都不能回填初判。
    if (!waiter || !current || waiter.turnId !== current.turnId || waiter.turn !== frame.event.data?.turn) return;
    const ended = biliJudgeCollectors.get(frame.sessionId)?.push(frame.event);
    if (!ended) return;
    biliJudgeCollectors.delete(frame.sessionId);
    if (ended.text.trim()) {
      try { waiter.resolve(ended.text); } catch {}
    } else {
      // 纯工具回合不算初判结果，等待下一次真实 turn/start。
      waiter.turn = null;
      waiter.turnId = null;
      log(`[B站] 初判回合无文本（工具调用），继续等｜reason=${JSON.stringify(ended.reason)?.slice(0, 60)}`);
    }
  };
}
