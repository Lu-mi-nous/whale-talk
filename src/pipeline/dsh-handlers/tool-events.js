// R4.7-final-3：工具事件 handler（tool/call、tool/result）。
// 只消费 runtime / tools / metrics / social / lifecycle；发送失败标记仍归 social 状态。
export function createToolEventHandler({ runtime, tools, metrics, social, lifecycle }) {
  const {
    sendToolAttemptedSessions,
    sendToolSucceededSessions,
    pendingSendToolCalls,
    toolCallNames
  } = runtime;
  const { sanitizeToolArgs, appendToolLog, isSendToolName } = tools;
  const { turnMetrics = null } = metrics;
  const { getSocialV2State } = social;
  const { now = Date.now } = lifecycle;
  const SEND_LIKE_TOOL_RE = /^mcp__snowluma__qq_(send_[a-z_]+|reply|token_report|github_shot)$/;
  const isSendLikeToolName = (name) => SEND_LIKE_TOOL_RE.test(String(name ?? ''));

  function isMusicPlay(toolName, rawArgs) {
    if (toolName !== 'mcp__snowluma__qq_bili_music') return false;
    try { return (typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs)?.action === 'play'; } catch { return false; }
  }

  function isAcceptedCover(toolName, resultText) {
    if (toolName !== 'mcp__snowluma__qq_bili_music') return false;
    try {
      const result = JSON.parse(resultText);
      return result?.ok === true && (result.queued === 'cover' || result.alreadyAccepted === 'cover');
    } catch { return false; }
  }

  function handleToolCall(frame, key) {
    const toolName = String(frame.event.data?.name ?? '');
    const callId = frame.event.data?.callId;
    const rawArgs = frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data;
    const args = sanitizeToolArgs(rawArgs);
    appendToolLog({ type: 'call', time: new Date(now()).toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
    turnMetrics?.recordToolCall(frame.sessionId, toolName);
    if (callId != null) {
      const play = isMusicPlay(toolName, rawArgs);
      if (play || isSendLikeToolName(toolName)) sendToolAttemptedSessions.add(frame.sessionId);
      if (play || isSendToolName(toolName)) {
        let pending = pendingSendToolCalls.get(frame.sessionId);
        if (!pending) {
          pending = new Set();
          pendingSendToolCalls.set(frame.sessionId, pending);
        }
        pending.add(callId);
      }
      let nameMap = toolCallNames.get(frame.sessionId);
      if (!nameMap) {
        nameMap = new Map();
        toolCallNames.set(frame.sessionId, nameMap);
      }
      nameMap.set(String(callId), toolName);
    }
  }

  function handleToolResult(frame, key) {
    const callId = frame.event.data?.message?.source?.callId;
    const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
    const resultBlock = frame.event.data?.message?.content?.[0];
    const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
    // 真实 DSH 事件里文本在 content[0].content[].text（type=tool-result），有时也会平铺成 content[0].text。
    // 两种形态都要取，否则 toolResultCharsPerTurn 恒为 0（线上实测）。
    const resultText = typeof resultBlock?.text === 'string'
      ? resultBlock.text
      : (Array.isArray(resultBlock?.content)
        ? resultBlock.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
        : '');
    const errorText = resultError ? String(resultText || resultBlock?.error || frame.event.data?.message?.error || '') : '';
    if (!resultError && isAcceptedCover(toolName, resultText)) {
      sendToolAttemptedSessions.add(frame.sessionId);
      sendToolSucceededSessions.add(frame.sessionId);
    }
    appendToolLog({
      type: 'result',
      time: new Date(now()).toISOString(),
      key,
      sessionId: frame.sessionId,
      tool: toolName,
      ok: !resultError,
      error: errorText ? sanitizeToolArgs(errorText) : null
    });
    // T5：工具结果字符量（文本部分），按工具分组；errors 单独计数。
    turnMetrics?.recordToolResult(frame.sessionId, toolName, resultText.length, resultError);
    // 发送类工具失败（限频/令牌/通道）后，10 分钟内不再拿模型文本兜底：
    // 模型很可能把失败状态写成文本，发出去就是内部状态泄漏。
    const pending = pendingSendToolCalls.get(frame.sessionId);
    if (resultError && (isSendLikeToolName(toolName) || pending?.has(callId))) {
      const st = getSocialV2State(key);
      if (st) st.lastSendErrorAt = now();
    }
    if (callId != null) {
      toolCallNames.get(frame.sessionId)?.delete(String(callId));
      if (pending?.has(callId)) {
        pending.delete(callId);
        if (pending.size === 0) pendingSendToolCalls.delete(frame.sessionId);
        if (!resultError) sendToolSucceededSessions.add(frame.sessionId);
      }
    }
  }

  return { handleToolCall, handleToolResult };
}
