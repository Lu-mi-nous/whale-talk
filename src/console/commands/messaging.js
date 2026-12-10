// R4.7-3：鲸语发送命令（连发 / 统一消息 / 拍一拍）。
import { waitForSelfPokeEcho } from '../../poke-text.js';
//
// 三个端点原先各有一份 100+ 行的校验、额度预占、引用解析、时间线与失败回滚。
// 收进命令层后，路由只传 body 与 Header token；agentTokenOk/v2ToolEnabled 按请求传入。
// 关键约束保留：st/now 上提到 try 外、失败回滚预占额度、引用失败先回滚、已回复未读移除。

export function recordAnsweredMessage(st, target) {
  if (!st || !target || typeof target !== 'object') return 0;
  const id = String(target.messageId ?? '').trim();
  const seqHint = Number(target.seq);
  if (!id && !(seqHint > 0)) return 0;
  const unread = Array.isArray(st.unread) ? st.unread : [];
  const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
  const matches = (message) => {
    if (!message || typeof message !== 'object') return false;
    if (id && String(message.messageId ?? '') === id) return true;
    if (!id && seqHint > 0 && Number(message.seq) === seqHint) return true;
    return false;
  };
  const entry = unread.find(matches) ?? recent.find(matches);
  const seq = Number(target.seq ?? entry?.seq);
  if (seq > 0) {
    st.answeredSeqs = [...new Set([...(st.answeredSeqs ?? []).map(Number), seq])].slice(-200);
  }
  const before = unread.length;
  st.unread = unread.filter((m) => !matches(m));
  return before - st.unread.length;
}

function isDirectCallerMessage(m) {
  if (!m || m.isSelf) return false;
  const text = String(m.text || m.plain || '');
  if (!text || /^\[拍一拍\]/.test(text)) return false;
  return Boolean(m.atSelf || (m.quoteTargetIsSelf && !m.addressedElsewhere));
}

/**
 * 语音/发图/超分/报表/功能菜单/GitHub截图等无法携带 QQ 引用(reply) 的送达工具完成发送后，
 * 标记本次履约所回应的直呼消息为已答，避免未答 @ 永久滞留 unread 引发反复唤醒与重复回复。
 *
 * 保守边界：
 * 1. 若调用方显式指定了 target（如 inReplyTo / replyToMessageId），仅标记该条；
 * 2. 否则优先匹配本轮触发消息（st.activeWakeMessage ?? st.pendingWakeMessage），不误吞同一批里他人的 @；
 * 3. 若未命中且唤醒水位（wakeSeqAt）内只有 1 条未答直呼（或均来自同一发起人），则一并标记已答；
 * 4. 唤醒水位之后新到的消息（seq > wakeSeqAt）绝不标记。
 */
export function recordFulfillmentAnswered(st, { target = null } = {}) {
  if (!st || typeof st !== 'object') return 0;
  if (target) return recordAnsweredMessage(st, target);

  const unread = Array.isArray(st.unread) ? st.unread : [];
  if (!unread.length) return 0;
  const wakeSeqAt = Number(st.wakeSeqAt) || 0;
  const answeredSet = new Set(
    (Array.isArray(st.answeredSeqs) ? st.answeredSeqs : [])
      .map(Number)
      .filter(Number.isFinite)
  );
  const pendingDirect = unread.filter((m) => {
    if (!isDirectCallerMessage(m)) return false;
    const seq = Number(m.seq);
    if (Number.isFinite(seq) && answeredSet.has(seq)) return false;
    if (wakeSeqAt > 0 && Number.isFinite(seq) && seq > wakeSeqAt) return false;
    return true;
  });
  if (!pendingDirect.length) return 0;

  const active = st.activeWakeMessage ?? st.pendingWakeMessage;
  if (active && typeof active === 'object') {
    const activeMatch = pendingDirect.find((m) =>
      (active.messageId != null && m.messageId != null && String(m.messageId) === String(active.messageId))
      || (Number(active.seq) > 0 && Number(m.seq) === Number(active.seq))
    );
    if (activeMatch) return recordAnsweredMessage(st, activeMatch);
  }

  if (pendingDirect.length === 1) {
    return recordAnsweredMessage(st, pendingDirect[0]);
  }
  const distinctSenders = new Set(pendingDirect.map((m) => String(m.userId || m.sender || '')).filter(Boolean));
  if (distinctSenders.size === 1) {
    let removed = 0;
    for (const m of pendingDirect) removed += recordAnsweredMessage(st, m);
    return removed;
  }
  return 0;
}

export function createMessagingCommands({
  config = {},
  operations = {},
  sessions = {},
  social = {},
  messaging = {}
} = {}) {
  const { cfg = {}, SENSITIVE_RE, log } = config;
  const { live = {}, ops = {}, appendActivity } = operations;
  const { socialV2 = { conversations: new Map() }, getSocialV2State, saveSocialV2State } = sessions;
  const {
    normalizeMessagesInput,
    stripLeadingMetaMarkers,
    sendMessagesV2,
    recordSentMessagesV2,
    findCjkSpaceWarning,
    findSplitBoundaryWarning,
    resolveReplyTargetV2,
    isSymbolicReplyRef,
    resolvePokeTarget,
    isSymbolicPokeRef,
    resolveGroupMemberName,
    bot
  } = messaging;
  const { computeGapsV2, scheduleReplyCheckV2, shouldBlockSilentReply, modeAllowed } = social;
  const replyAttempts = new Map();
  const logLine = (message, error) => { try { log?.(message, error); } catch { /* 日志失败不影响主流程 */ } };

  function pushSendTimes(st, now, count) {
    for (let i = 0; i < count; i++) st.sendTimes.push(now);
    if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
  }

  function rollbackSendTimes(st, now, count) {
    for (let i = 0; i < count; i++) {
      const idx = st.sendTimes.indexOf(now);
      if (idx >= 0) st.sendTimes.splice(idx, 1);
    }
    if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
  }

  /** POST /api/socialV2/send-burst */
  async function sendBurst({ body = {}, headerToken = '', agentTokenOk, toolEnabled } = {}) {
    const key = String(body.key ?? '').trim();
    const messages = stripLeadingMetaMarkers(normalizeMessagesInput(body.messages))
      .map((m) => String(m ?? '').trim())
      .filter(Boolean);
    const replyToMessageId = body.replyToMessageId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      return { ok: false, status: 400, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' };
    }
    if (!key || !messages.length) return { ok: false, status: 400, error: 'key 和 messages 不能为空' };
    const sendCfgBurst = cfg.socialV2?.send ?? {};
    if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
      return { ok: false, status: 403, error: '已禁用多条发送，请合并为一条消息' };
    }
    if (headerToken && !agentTokenOk?.(key, headerToken)) return { ok: false, status: 403, error: 'agent token 无效' };
    if (headerToken && !toolEnabled?.('sendBurst')) return { ok: false, status: 403, error: '工具未启用：qq_send_burst' };
    if (live.currentMode !== 'whale') return { ok: false, status: 403, error: '该接口仅 鲸语模式可用' };
    if (!headerToken) return { ok: false, status: 403, error: '鲸语模式发送必须携带 agent token' };
    if (ops.isTokenFused?.(key)) {
      return { ok: false, status: 403, error: '会话已触发 Token 熔断，自动发送已停止；请先在控制台解除熔断' };
    }
    const keyMatch = /^(group|private):(\d+)$/.exec(key);
    if (!keyMatch) return { ok: false, status: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || typeof modeAllowed !== 'function' || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
      return { ok: false, status: 403, error: '目标不在当前模式允许范围内' };
    }
    if (typeof shouldBlockSilentReply === 'function' && shouldBlockSilentReply(key)) {
      return { ok: false, status: 403, error: '静默模式已开启，当前不允许发送' };
    }
    const sendCfg = cfg.socialV2?.send ?? {};
    const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
    const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
    if (messages.length > maxMsgs) return { ok: false, status: 400, error: `最多发送 ${maxMsgs} 条` };
    for (const msg of messages) {
      if (msg.length > maxChars) return { ok: false, status: 400, error: `单条消息不能超过 ${maxChars} 字` };
      if (SENSITIVE_RE?.test(msg)) return { ok: false, status: 403, error: '消息含敏感信息，已阻止发送' };
    }
    const st = getSocialV2State(key);
    const now = Date.now();
    try {
      const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
      const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
      const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
      const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
      if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
        return { ok: false, status: 429, error: '发送频率超限，请稍后再试' };
      }
      pushSendTimes(st, now, messages.length);
      const delays = computeGapsV2(messages, 'auto', undefined, undefined, sendCfg);
      const sentMessages = await sendMessagesV2(key, messages, delays, null, null, { voice: body.voice });
      recordSentMessagesV2?.(key, sentMessages);
      st.lastAiReplyAt = now;
      st.lastActionAt = now;
      st.wakeConfig.noActionCount = 0;
      if (sentMessages.length > 0 && recordFulfillmentAnswered(st)) {
        appendActivity?.(key + ' [whale] 已回复消息从未读移除');
      }
      saveSocialV2State?.();
      logLine(`[whale] 工具分条发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
      appendActivity?.(`${key} [whale] 工具分条发送：成功 ${sentMessages.length}/${messages.length} 条`);
      if (sentMessages.length > 0) scheduleReplyCheckV2?.(key);
      const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
      const spaceWarn = findCjkSpaceWarning?.(messages);
      const splitWarn = findSplitBoundaryWarning?.(messages);
      return {
        ok: true,
        key,
        sent: sentMessages.length,
        failed: messages.length - sentMessages.length,
        ...(burstHint ? { hint: burstHint } : {}),
        ...(spaceWarn ? { warn: spaceWarn } : {}),
        ...(splitWarn ? { splitWarn } : {})
      };
    } catch (error) {
      if (error?.sent?.length) {
        recordSentMessagesV2?.(key, error.sent);
        logLine(`[whale] 工具分条发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
      }
      const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
      rollbackSendTimes(st, now, Math.max(0, messages.length - sentCount));
      saveSocialV2State?.();
      return { ok: false, status: 500, error: error?.message ?? String(error) };
    }
  }

  /** POST /api/socialV2/send-message */
  async function sendMessage({ body = {}, headerToken = '', agentTokenOk, toolEnabled } = {}) {
    const key = String(body.key ?? '').trim();
    const rawMessages = normalizeMessagesInput(body.messages);
    const isRawString = typeof body.messages === 'string' && rawMessages.length === 1;
    // 剥掉模型误写在开头的元标记（如 `[[这是玩笑]]正文`）。
    const messages = stripLeadingMetaMarkers(rawMessages).map((m) => String(m ?? '').trim()).filter(Boolean);
    const replyToMessageId = body.replyToMessageId;
    const inReplyTo = body.inReplyTo;
    const targetRef = inReplyTo ?? replyToMessageId;
    const showQuote = inReplyTo == null ? replyToMessageId != null : body.quote === true;
    const atUserId = String(body.atUserId ?? '').trim() || null;
    // 鲸语不再按空格自动分条：字符串就是一条消息；数组模式原样使用调用方间隔。
    const gapMode = (isRawString && messages.length > 1) ? 'auto' : (body.gapMode === 'fixed' || body.gapMode === 'byLength' ? body.gapMode : 'auto');
    const gapMs = Number(body.gapMs);
    const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
    if (!key || !messages.length) return { ok: false, status: 400, error: 'key 和 messages 不能为空' };
    const sendCfgBurst = cfg.socialV2?.send ?? {};
    if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
      return { ok: false, status: 403, error: '已禁用多条发送，请合并为一条消息' };
    }
    if (headerToken && !agentTokenOk?.(key, headerToken)) return { ok: false, status: 403, error: 'agent token 无效' };
    if (headerToken && !toolEnabled?.('sendMessage')) return { ok: false, status: 403, error: '工具未启用：qq_send_message' };
    if (live.currentMode !== 'whale') return { ok: false, status: 403, error: '该接口仅 鲸语模式可用' };
    if (!headerToken) return { ok: false, status: 403, error: '鲸语模式发送必须携带 agent token' };
    if (ops.isTokenFused?.(key)) {
      return { ok: false, status: 403, error: '会话已触发 Token 熔断，自动发送已停止；请先在控制台解除熔断' };
    }
    const keyMatch = /^(group|private):(\d+)$/.exec(key);
    if (!keyMatch) return { ok: false, status: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || typeof modeAllowed !== 'function' || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
      return { ok: false, status: 403, error: '目标不在当前模式允许范围内' };
    }
    if (kind === 'private' && atUserId) return { ok: false, status: 400, error: '私聊不需要 @' };
    if (typeof shouldBlockSilentReply === 'function' && shouldBlockSilentReply(key)) {
      return { ok: false, status: 403, error: '静默模式已开启，当前不允许发送' };
    }
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== ''
      && !isSymbolicReplyRef?.(replyToMessageId) && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
      return { ok: false, status: 400, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数），或传 latest/上一条 表示引用最近一条别人的消息' };
    }
    const sendCfg = cfg.socialV2?.send ?? {};
    const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
    const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
    if (messages.length > maxMsgs) return { ok: false, status: 400, error: `最多发送 ${maxMsgs} 条` };
    for (const msg of messages) {
      if (msg.length > maxChars) return { ok: false, status: 400, error: `单条消息不能超过 ${maxChars} 字` };
      if (SENSITIVE_RE?.test(msg)) return { ok: false, status: 403, error: '消息含敏感信息，已阻止发送' };
    }
    const delays = computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg);
    if (inReplyTo != null && (replyToMessageId != null || !/^-?[1-9]\d*$/.test(String(inReplyTo).trim()))) {
      return { ok: false, status: 400, error: 'inReplyTo 须单独使用当前会话消息列表里的真实 messageId' };
    }
    const resolveTarget = (state) => targetRef == null || String(targetRef).trim() === ''
      ? null
      : resolveReplyTargetV2?.(state, kind, id, String(targetRef).trim(), {
        messageIdOnly: inReplyTo != null || body.exactReplyId === true,
        allowLookup: inReplyTo == null
      });
    if (body.dryRun === true) {
      const resolved = await resolveTarget(getSocialV2State(key));
      return {
        ok: !!resolved || targetRef == null || String(targetRef).trim() === '',
        key,
        dryRun: true,
        wouldSend: messages,
        replyToMessageId: showQuote ? resolved?.messageId ?? null : null,
        quoted: resolved?.info ?? null
      };
    }
    // 先做频率检查并预占额度，再解析引用目标，避免未限流的引用查询打爆 OneBot。
    const st = getSocialV2State(key);
    const now = Date.now();
    const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
    const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
    const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMinute + messages.length > maxPerMinute) || (maxPerHour > 0 && recentHour + messages.length > maxPerHour)) {
      return { ok: false, status: 429, error: '发送频率超限，请稍后再试' };
    }
    pushSendTimes(st, now, messages.length);
    let quotedInfo = null;
    let actualReplyToMessageId = null;
    if (targetRef != null && String(targetRef).trim() !== '') {
      const resolved = await resolveTarget(st);
      if (!resolved) {
        rollbackSendTimes(st, now, messages.length);
        saveSocialV2State?.();
        return { ok: false, status: 400, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' };
      }
      quotedInfo = resolved.info;
      actualReplyToMessageId = showQuote ? resolved.messageId : null;
      if (atUserId != null && String(atUserId) !== String(quotedInfo?.userId ?? '')) {
        rollbackSendTimes(st, now, messages.length);
        return { ok: false, status: 400, error: '@ 对象与回复目标的作者不一致，请确认目标' };
      }
    }
    // 相同目标和正文的工具重试共用一次发送。仅记录已确认送达的批次。
    const attemptKey = quotedInfo?.messageId != null
      ? JSON.stringify([key, quotedInfo.messageId, messages, actualReplyToMessageId, atUserId])
      : null;
    const existing = attemptKey && replyAttempts.get(attemptKey);
    if (existing && (!existing.finishedAt || now - existing.finishedAt < 600000)) {
      rollbackSendTimes(st, now, messages.length);
      const cached = await existing.result;
      const note = cached?.ok
        ? '相同内容刚才已发出，本次重复调用已被桥接跳过，群里并未重复发送；直接结束即可，无需再解释或补发。'
        : '该批次之前已尝试发送过，本次重复调用已被桥接跳过，未再次向群里发送。';
      return { ...cached, deduplicated: true, note };
    }
    const attempt = attemptKey ? { result: null, finishedAt: 0 } : null;
    let finishAttempt;
    if (attempt) {
      for (const [cachedKey, cached] of replyAttempts) {
        if (cached.finishedAt && now - cached.finishedAt >= 600000) replyAttempts.delete(cachedKey);
      }
      attempt.result = new Promise((resolve) => { finishAttempt = resolve; });
      replyAttempts.set(attemptKey, attempt);
    }
    const complete = (result) => {
      if (attempt) {
        attempt.finishedAt = Date.now();
        if (!result.sent && !result.unknownIndexes?.length) replyAttempts.delete(attemptKey);
        finishAttempt(result);
      }
      return result;
    };
    try {
      const sentMessages = await sendMessagesV2(key, messages, delays, actualReplyToMessageId, atUserId, {
        quoted: quotedInfo, ...(body.voice ? { voice: body.voice } : {})
      });
      recordSentMessagesV2?.(key, sentMessages, quotedInfo);
      st.lastAiReplyAt = now;
      st.lastActionAt = now;
      st.wakeConfig.noActionCount = 0;
      if (sentMessages.length > 0 && recordAnsweredMessage(st, quotedInfo)) {
        appendActivity?.(key + ' [whale] 已回复消息从未读移除');
      }
      saveSocialV2State?.();
      logLine(`[whale] 工具统一发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
      appendActivity?.(`${key} [whale] 工具统一发送：成功 ${sentMessages.length}/${messages.length} 条`);
      if (sentMessages.length > 0) scheduleReplyCheckV2?.(key);
      const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
      const spaceWarn = findCjkSpaceWarning?.(messages);
      const splitWarn = findSplitBoundaryWarning?.(messages);
      return complete({
        ok: true,
        key,
        sent: sentMessages.length,
        failed: messages.length - sentMessages.length,
        delays,
        quoted: quotedInfo,
        ...(burstHint ? { hint: burstHint } : {}),
        ...(spaceWarn ? { warn: spaceWarn } : {}),
        ...(splitWarn ? { splitWarn } : {})
      });
    } catch (error) {
      if (error?.sent?.length) {
        const confirmedTarget = error.sentIndexes?.includes(0) || !showQuote ? quotedInfo : null;
        recordSentMessagesV2?.(key, error.sent, confirmedTarget);
        recordAnsweredMessage(st, confirmedTarget);
        st.lastAiReplyAt = now;
        st.lastActionAt = now;
        logLine(`[whale] 工具统一发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
      }
      const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
      rollbackSendTimes(st, now, Math.max(0, messages.length - sentCount));
      saveSocialV2State?.();
      return complete({
        ok: false, status: 500, error: error?.message ?? String(error),
        sent: sentCount, sentIndexes: error?.sentIndexes ?? [], failedIndexes: error?.failedIndexes ?? [],
        unknownIndexes: error?.unknownIndexes ?? []
      });
    }
  }

  /** POST /api/socialV2/send-poke */
  async function sendPoke({ body = {}, headerToken = '', agentTokenOk, toolEnabled } = {}) {
    const key = String(body.key ?? '').trim();
    let targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
    if (!key) return { ok: false, status: 400, error: 'key 不能为空' };
    if (live.currentMode !== 'whale') return { ok: false, status: 403, error: '该接口仅 鲸语模式可用' };
    if (!headerToken) return { ok: false, status: 403, error: '鲸语模式发送拍一拍必须携带 agent token' };
    if (!agentTokenOk?.(key, headerToken)) return { ok: false, status: 403, error: 'agent token 无效' };
    if (!toolEnabled?.('sendPoke')) return { ok: false, status: 403, error: '工具未启用：qq_send_poke' };
    if (socialV2.paused) return { ok: false, status: 403, error: '鲸语 AI 已暂停，不能发送拍一拍' };
    if (ops.isTokenFused?.(key)) {
      return { ok: false, status: 403, error: '会话已触发 Token 熔断，自动发送已停止；请先在控制台解除熔断' };
    }
    const keyMatch = /^(group|private):(\d+)$/.exec(key);
    if (!keyMatch) return { ok: false, status: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || typeof modeAllowed !== 'function' || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
      return { ok: false, status: 403, error: '当前模式不允许操作该会话' };
    }
    if (typeof shouldBlockSilentReply === 'function' && shouldBlockSilentReply(key)) {
      return { ok: false, status: 403, error: '静默模式已开启，当前不允许拍一拍' };
    }
    if (kind === 'group' && !targetUserId) {
      return { ok: false, status: 400, error: '群聊拍一拍必须指定 targetUserId（QQ 号 / 昵称 / latest）' };
    }
    // 目标解析：允许 latest（最近戳我的人）或对方昵称，由桥接在本会话消息里换算成 QQ 号。
    if (kind === 'group') {
      const peek = getSocialV2State(key);
      const resolved = resolvePokeTarget?.({
        ref: targetUserId,
        unread: peek.unread,
        recentMessages: peek.recentMessages
      });
      if (!resolved?.ok) {
        if (resolved?.reason === 'ambiguous') {
          const cands = (resolved.candidates || []).map((c) => `${c.sender}(${c.userId})`).join('、');
          return { ok: false, status: 400, error: `昵称「${targetUserId}」在本会话对应多人：${cands}。请直接传 QQ 号` };
        }
        if (resolved?.reason === 'not-found') {
          return {
            ok: false,
            status: 400,
            error: isSymbolicPokeRef?.(targetUserId)
              ? '最近没有戳你的人，无法用 latest；请传 QQ 号或对方昵称'
              : `本会话里找不到「${targetUserId}」对应的 QQ 号，请传数字 QQ 号，或传 latest（最近戳你的人）`
          };
        }
        return { ok: false, status: 400, error: 'targetUserId 不能为空' };
      }
      if (resolved.reason !== 'numeric') {
        logLine(`[拍一拍] ${key} 目标解析：${targetUserId} → ${resolved.userId}${resolved.sender ? `（${resolved.sender}）` : ''}，来源=${resolved.reason}`);
        targetUserId = resolved.userId;
      }
    }
    if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
      return { ok: false, status: 400, error: 'targetUserId 必须是正整数 QQ 号' };
    }
    const st = getSocialV2State(key);
    const sendCfg = cfg.socialV2?.send ?? {};
    const now = Date.now();
    const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
    const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
    const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
    if ((maxPerMinute > 0 && recentMinute + 1 > maxPerMinute) || (maxPerHour > 0 && recentHour + 1 > maxPerHour)) {
      return { ok: false, status: 429, error: '发送频率超限，请稍后再试' };
    }
    st.sendTimes.push(now);
    if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
    const effectiveTargetId = targetUserId || String(id);
    const echoPromise = waitForSelfPokeEcho(key, effectiveTargetId, 800);
    try {
      if (kind === 'group') {
        await bot.raw('group_poke', { group_id: id, user_id: Number(targetUserId) });
      } else {
        await bot.raw('send_poke', { user_id: id });
      }
      st.lastActionAt = now;
      st.lastAiReplyAt = now;
      st.wakeConfig.noActionCount = 0;
      // 自己的拍一拍记成**名字**并明确「你拍了拍」，不再写裸 QQ 号。
      let targetName = targetUserId;
      if (kind === 'group') {
        try {
          targetName = (await resolveGroupMemberName?.(id, targetUserId)) || targetUserId;
        } catch { /* 查不到名字就退回号，不影响发送 */ }
      }
      const echoMsg = await echoPromise;
      const pokeText = kind === 'group'
        ? `[拍一拍] 你拍了拍 ${targetName}`
        : '[拍一拍] 你拍了拍对方';
      let finalText = echoMsg?.text || pokeText;
      // 若 QQ 回推的自拍事件已在等待期间写入（含对方自定义 action/suffix），就不再追加占位副本。
      const alreadyRecorded = !!echoMsg || st.recentMessages.slice(-5).some((m) =>
        m && m.isSelf && m.kind === 'poke' && m.poke?.fromEcho
        && String(m.poke?.targetId ?? '') === effectiveTargetId
        && Math.abs(Date.now() - (Number(m.time) || 0)) < 5000
      );
      if (!alreadyRecorded) {
        st.recentMessages.push({
          messageId: null,
          sender: '我',
          text: pokeText,
          plain: pokeText,
          tail: pokeText,
          kind: 'poke',
          quoteTargetIsSelf: false,
          isOwner: true,
          ownerLabel: '我',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          poke: { targetId: effectiveTargetId, targetName: kind === 'group' ? targetName : '对方', targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
          time: Date.now()
        });
        const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
        if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
      } else if (!echoMsg) {
        const matched = [...st.recentMessages].reverse().find((m) =>
          m && m.isSelf && m.kind === 'poke' && m.poke?.fromEcho
          && String(m.poke?.targetId ?? '') === effectiveTargetId
        );
        if (matched?.text) finalText = matched.text;
      }
      st.preSleepWaitSatisfiedAt = 0;
      st.preSleepWaitObservedAt = 0;
      st.preSleepWaitAccumMs = 0;
      saveSocialV2State?.();
      logLine(`[whale] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}${echoMsg?.poke?.suffix ? `（${echoMsg.poke.suffix}）` : ''}`);
      appendActivity?.(`${key} [whale] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
      return {
        ok: true,
        key,
        kind,
        targetUserId: effectiveTargetId,
        ...(kind === 'group' ? { targetName } : {}),
        text: finalText,
        ...(echoMsg?.poke?.action ? { action: echoMsg.poke.action } : {}),
        ...(echoMsg?.poke?.suffix ? { suffix: echoMsg.poke.suffix } : {})
      };
    } catch (error) {
      const idx = st.sendTimes.indexOf(now);
      if (idx >= 0) st.sendTimes.splice(idx, 1);
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      logLine(`[whale] 工具拍一拍失败 ${key}:`, error?.message ?? error);
      return { ok: false, status: 500, error: `拍一拍失败：${error?.message ?? error}` };
    }
  }

  return { sendBurst, sendMessage, sendPoke };
}
