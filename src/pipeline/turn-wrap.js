// T1：发言回合的自动收尾（把「必填 mark_read / set_wake_config」移出模型控制流）。
//
// 背景：过去每轮回复后模型都必须再调 qq_mark_read 或 qq_set_wake_config，漏了事件泵
// 会投递「未设置唤醒条件」提醒——那是额外一次模型调用；实测回复后不调用的回合很常见。
// 现在：本回合成功发过言 = 正常收尾，由这里完成两件事：
//   ① 标记已读水位（只清唤醒时已存在的未读，`wakeSeqAt` 之后新到的一条不动）；
//   ② ensureWakeable 保证下一轮一定还能被唤醒。
//
// 收尾逐条保留仍待答的直呼与唤醒水位之后到达的消息。没有水位时保留未读。
export function createTurnWrap({ getState, findCallers, ensureWakeable, save, appendActivity = () => {}, log = () => {}, now = Date.now }) {
  if (typeof getState !== 'function' || typeof findCallers !== 'function' || typeof ensureWakeable !== 'function' || typeof save !== 'function') {
    throw new TypeError('createTurnWrap: getState/findCallers/ensureWakeable/save 必填');
  }
  return function autoWrapAfterReply(key) {
    const st = getState(key);
    const nowMs = now();
    const callers = findCallers(key, st);
    // replyGate：只有 must 直呼会阻止自动收尾；may/off 的 @ 不阻塞（否则会永远无法 mark_read）。
    const blocking = Array.isArray(callers.blocking) ? callers.blocking : callers.pending;
    const before = st.unread.length;
    const wakeSeqAt = Number(st.wakeSeqAt) || 0;
    const pending = new Set(blocking);
    if (wakeSeqAt > 0) {
      st.unread = st.unread.filter((m) => pending.has(m) || !Number(m?.seq) || Number(m.seq) > wakeSeqAt);
    }
    const cleared = before - st.unread.length;
    st.wakeSeqAt = 0;
    st.lastActionAt = nowMs;
    st.wakeConfig.noActionCount = 0;
    ensureWakeable(st, { key });
    st.wakeConfig.confirmedAt = nowMs;
    st.wakeConfig.confirmedBy = 'auto_reply';
    save();
    if (blocking.length) {
      log(`[whale] ${key} 自动收尾：保留 ${st.unread.length} 条未读（含 ${blocking.length} 条必须回的直呼）`);
      appendActivity(`${key} [whale] 自动收尾：保留 ${st.unread.length} 条未读（含 ${blocking.length} 条必回直呼）`);
    } else {
      log(`[whale] ${key} 自动收尾：标记已读 ${cleared} 条，保留 ${st.unread.length} 条`);
      // 活动日志此前只记录「消息已入未读」，没有对应的已读事件，信息流看起来永远停在未读。
      // 只在确实清掉消息时补一行，避免每轮刷屏。
      if (cleared > 0) appendActivity(`${key} [whale] 自动收尾：已读 ${cleared} 条，余 ${st.unread.length} 条未读`);
    }
    return { cleared, kept: st.unread.length, pendingCallers: callers.pending.length, blockingCallers: blocking.length };
  };
}
