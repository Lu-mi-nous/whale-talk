// R4.7-final-3：assistant 输出 handler（兜底判定、审计、回复发送、错误出口）。
// 只消费 runtime / social / access / lifecycle；不负责上下文轮换与唤醒收尾。
import { shouldForwardReserved2Text } from '../dsh-text-filter.js';

export function createAssistantOutputHandler({ runtime, social, access, lifecycle, socialCfg = {} }) {
  const { getMode, textFallbackEnabled = false } = runtime;
  const {
    getSocialV2State,
    isSocialEnabled,
    socialState,
    shouldBlockSilentReply,
    planSocialTimeline,
    sendBurstToQQ,
    sendToQQ,
    appendActivity
  } = social;
  const { KNOWN_AGENT_TOKENS, shouldAuditKey, SENSITIVE_RE, isSilentMarker, SILENT_MARKER } = access;
  const { handleUpstreamError, notifyOwnerOfError, log, now = Date.now } = lifecycle;

  function returnToIdle(key, label) {
    const st = socialState(key);
    if (st.phase === 'exiting') {
      st.phase = 'idle';
      st.activeDeadlineAt = 0;
      st.activeExitAt = 0;
      log(`社交模式：${key} ${label}，回到观望`);
    }
  }

  function computeFallback(key, { sendToolSucceeded, sendToolAttempted, endedPlain }) {
    const lastSendErrorAt = Number(getSocialV2State(key)?.lastSendErrorAt) || 0;
    const sendErrorRecent = lastSendErrorAt > 0 && now() - lastSendErrorAt < 10 * 60 * 1000;
    return (textFallbackEnabled
      && !sendToolSucceeded
      && !sendToolAttempted
      && !sendErrorRecent
      && getMode() === 'whale'
      && !(typeof shouldBlockSilentReply === 'function' && shouldBlockSilentReply(key))
      && endedPlain.trim()
      && shouldForwardReserved2Text(key, getSocialV2State(key)?.lastWakeReason, endedPlain))
      ? endedPlain
      : '';
  }

  async function handleCompleted(key, { plain, fallbackText, isFarewell, sendToolSucceeded }) {
    if (!plain.trim()) {
      log(`agent 回复为空（仅格式/空白）(${key})`);
      if (isFarewell) returnToIdle(key, '空退场回合');
      return;
    }
    // 社交模式静默标记：AI 主动选择“潜水/不接话”，不发送到 QQ
    if (isSilentMarker(plain)) {
      log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
      if (isFarewell) returnToIdle(key, '退场选择静默');
      return;
    }
    // 本回合已经通过 MCP 发送工具成功发出消息：跳过自动转发，避免重复发送。
    if (sendToolSucceeded) {
      log(`工具已发送消息，跳过自动转发 (${key})`);
      if (isFarewell) returnToIdle(key, '工具发送后退场完成');
      return;
    }
    // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && plain.includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
      log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
      appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      // 群内不再提示（会暴露内部机制）；只私聊管理员，附被拦正文便于判断误判。
      notifyOwnerOfError(key, '安全策略拦截了一条回复', plain, {
        原因: hasKnownToken ? '含会话令牌' : '疑似包含敏感信息（路径/凭据）',
        处置: '该条回复未发出，群友看不到'
      });
      if (isFarewell) returnToIdle(key, '退场发言被拦截');
      return;
    }
    // 仿真群友模式：时间线多段发送（主回复 + 可选二次补刀）
    if (isSocialEnabled()) {
      if (shouldBlockSilentReply(key)) {
        log(`静默模式，拦截在途回复 (${key})`);
        appendActivity(`${key} 静默模式，拦截在途回复`);
        if (isFarewell) returnToIdle(key, '静默模式下退场回合被拦截');
        return;
      }
      const timeline = planSocialTimeline(plain, socialCfg);
      const messages = timeline.main;
      log(`agent 回复 (${key}) ${plain.length} 字 → ${messages.length} 条`);
      appendActivity(`${key} agent 回复：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '条）' : ''}${messages[0].length > 80 ? '…' : ''}`);
      if (messages.length > 1) {
        await sendBurstToQQ(key, messages, socialCfg);
      } else {
        await sendToQQ(key, messages[0]);
      }
      // 发言后刷新活跃时间，并调度可能的二次补刀
      const st = socialState(key);
      if (isFarewell) {
        // 确认为退场发言：不再刷新活跃时间、不调度补刀，直接进入观望
        st.phase = 'idle';
        st.activeDeadlineAt = 0;
        st.activeExitAt = 0;
        log(`社交模式：${key} 退场发言完成，进入观望`);
      } else if (st.phase === 'exiting') {
        // 退场期间有旧回复恰好完成：照常发出，但不把它当作退场，也不调度补刀
        log(`社交模式：${key} 退场期间旧回复完成，保持退场状态`);
      } else {
        st.lastActiveMessageAt = now();
        st.lastAiReplyAt = now();
        log(`社交模式：发言完成，刷新活跃时间 (${key})`);
      }
    } else if (getMode() === 'whale') {
      if (fallbackText) {
        log(`[whale] 模型只写了文本、未调用发送工具，兜底转发 (${key}, ${getSocialV2State(key)?.lastWakeReason || 'unknown'})`);
        appendActivity(`${key} [whale] 兜底转发：${fallbackText.slice(0, 80)}${fallbackText.length > 80 ? '…' : ''}`);
        try {
          await sendToQQ(key, fallbackText);
        } catch (error) {
          log(`[whale] 兜底转发失败 (${key}): ${error?.message ?? error}`);
          appendActivity(`${key} [whale] 兜底转发失败：${error?.message ?? error}`);
        }
      } else {
        log(`[whale] AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
        appendActivity(`${key} [whale] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
      }
    } else {
      if (shouldBlockSilentReply(key)) {
        log(`静默模式，拦截在途回复 (${key})`);
        appendActivity(`${key} 静默模式，拦截在途回复`);
        return;
      }
      log(`agent 回复 (${key}) ${plain.length} 字`);
      appendActivity(`${key} agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
      await sendToQQ(key, plain);
    }
  }

  async function handleError(key, { ended, isFarewell, sessionId }) {
    const msg = ended.reason.error?.message ?? '未知错误';
    // 先让报错拦截器处理「额度/限流」类错误（含私聊管理员详情）。
    // 返回 false 表示不是额度类（如模型输出为空、网络抖动）。
    const handled = await handleUpstreamError(key, msg, { sessionId })
      .catch((e) => { log(`[报错拦截] 处理失败：${e?.message ?? e}`); return false; });
    // 兜底：不论是否额度类，**一律不再往群里发任何报错字样**（用户要求），
    // 只私聊管理员。群友侧表现为这一轮机器人没说话。
    if (!handled) {
      notifyOwnerOfError(key, 'agent 处理出错', msg, { sessionId });
    }
    if (isFarewell) returnToIdle(key, '退场发言出错');
  }

  async function handleAborted(key, { isFarewell }) {
    await sendToQQ(key, '⏹️ 已停止');
    if (isFarewell) returnToIdle(key, '退场发言中止');
  }

  function handleEmpty(key, { isFarewell }) {
    // completed 但没文本（纯工具调用回合）
    log(`回合完成但无文本 (${key})`);
    if (isFarewell) returnToIdle(key, '退场回合无文本');
  }

  return { computeFallback, handleCompleted, handleError, handleAborted, handleEmpty };
}
