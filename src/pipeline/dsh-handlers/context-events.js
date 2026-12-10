// R4.7-final-3：上下文事件 handler（compaction、assistant usage、主动轮换、超限恢复）。
// 只消费 context / metrics / lifecycle，不接触发送与社交状态。
export function createContextEventHandler({ context, metrics, lifecycle }) {
  const {
    contextRecovery,
    recordSessionProcessed,
    contextCfg,
    STATE_DIR,
    appendCompaction,
    contextMetrics,
    redactSensitiveText,
    sessionContextTokens = null,
    rotateContextIfNeeded = null
  } = context;
  const { recordTokenUsage, turnMetrics = null } = metrics;
  const { log, now = Date.now } = lifecycle;

  function recordProcessed(key) {
    try { recordSessionProcessed?.(key); } catch { /* 忽略 */ }
  }

  function handleCompaction(frame, key) {
    try {
      const d = frame.event.data || {};
      const rawSummary = Array.isArray(d.summary)
        ? d.summary.map((b) => String(b?.text ?? '')).join('\n')
        : String(d.summary ?? '');
      const summary = redactSensitiveText(rawSummary).trim();
      if (summary) {
        const c = contextCfg();
        appendCompaction(STATE_DIR, key, {
          at: now(),
          sessionId: frame.sessionId,
          compactionId: String(d.compactionId || ''),
          summary: summary.slice(0, 4000),
          shadowedTokenCount: Number(d.shadowedTokenCount) || 0,
          provider: String(d.provider || ''),
          model: String(d.model || ''),
          maxTokens: Number(d.maxTokens) || 0
        }, c.compactionKeep);
        const m = contextMetrics.get(key) || {};
        m.lastCompactionAt = now();
        m.lastCompactionNotch = Number(d.shadowedTokenCount) || 0;
        contextMetrics.set(key, m);
        log(`[上下文] ${key} 捕获 DSH 压缩摘要（压掉 ${Math.round((Number(d.shadowedTokenCount) || 0) / 1000)}k tokens）`);
      }
    } catch (error) {
      log(`[上下文] 保存压缩摘要失败：${error?.message ?? error}`);
    }
  }

  function handleAssistantMessage(frame) {
    // 只统计 assistant/message（最终汇总），不统计 assistant/chunk，避免同一份 usage 重复。
    const usage = frame.event.data?.usage;
    if (usage) {
      recordTokenUsage?.(frame.sessionId, usage);
      turnMetrics?.recordAssistantMessage(frame.sessionId, usage);
      // T4：input+cacheRead ≈ 本次请求的上下文大小；留给回合结束判断是否主动轮换。
      const total = Number(usage?.inputTokens ?? usage?.prompt_tokens ?? 0)
        + Number(usage?.cacheReadTokens ?? usage?.cache_read_input_tokens ?? 0);
      if (total > 0 && sessionContextTokens instanceof Map) sessionContextTokens.set(frame.sessionId, total);
    }
  }

  async function maybeRotate(key, frame) {
    // T4：主动轮换。本回合最后一次请求的上下文估算接近模型上限时，
    // 先持久化（由桥接的 rotateContextIfNeeded 完成 episode），再换会话，
    // 不等到 prompt_too_long 才被动恢复。静默摘要回合不触发。
    const estimated = sessionContextTokens instanceof Map ? sessionContextTokens.get(frame.sessionId) : 0;
    if (sessionContextTokens instanceof Map) sessionContextTokens.delete(frame.sessionId);
    if (estimated > 0 && typeof rotateContextIfNeeded === 'function') {
      try {
        await rotateContextIfNeeded(key, frame.sessionId, estimated);
      } catch (error) {
        log(`[上下文] ${key} 主动轮换失败：${error?.message ?? error}`);
      }
    }
  }

  async function recoverOverflow(key, frame, error, { silent, mode }) {
    return contextRecovery.recover({
      key,
      sessionId: frame.sessionId,
      error,
      mode,
      silent
    });
  }

  return { recordProcessed, handleCompaction, handleAssistantMessage, maybeRotate, recoverOverflow };
}
