// R4.7-final-3：唤醒收尾 handler（T1 自动收尾、未设置提醒、繁忙积压补发）。
// 只消费 social / lifecycle；配置值由 composition 传入。
import { pickPendingWake } from '../wake.js';
import { directMaxAgeMsOf } from '../reply-gate.js';

const TOOL_ERROR_RETRY_WINDOW_MS = 60 * 1000;
const TOOL_ERROR_RETRY_MAX = 1;
const TOOL_ERROR_RETRY_DELAY_MS = 1000;

export function createWakeLifecycleHandler({ social, lifecycle, wakeCfg = {}, cfg }) {
  const {
    getSocialV2State,
    pendingWakeKeys,
    wakeConfigUpdatedKeys,
    markReadCalledKeys,
    wakeConfigMissCount,
    armPendingWakeLease,
    disarmPendingWakeLease,
    ensureWakeableV2,
    autoWrapAfterReply = null,
    deliverPrompt,
    buildWakeReminderPromptV2,
    wakePriorityV2,
    pendingWakeSnapshotFromJournalV2,
    scheduleWakeV2,
    defaultWakeConfigV2,
    saveSocialV2State,
    appendActivity = null
  } = social;
  const { log, sleep = null, now = Date.now } = lifecycle;
  const toolErrorRetries = new Map(); // key -> { count, lastAt }

  function buildToolErrorRetryPrompt(key) {
    const st = getSocialV2State(key);
    const tokenLine = st?.agentToken ? `【会话令牌】${st.agentToken}\n` : '';
    const unreadCount = Array.isArray(st?.unread) ? st.unread.length : 0;
    const unreadHint = unreadCount > 0 ? `当前仍有 ${unreadCount} 条未读。` : '';
    return `${tokenLine}【系统重试】上一轮工具调用参数格式无效，未执行任何工具；${unreadHint}请按上一条唤醒内容继续处理，确保工具参数为合法 JSON；无需提及重试。`;
  }

  function clearToolErrorRetry(key) {
    if (key === undefined) toolErrorRetries.clear();
    else toolErrorRetries.delete(key);
  }

  /**
   * 异常结束回合的唤醒态清理：释放 pendingWakeKeys 与租约并保证会话可再次被唤醒，
   * 不再误判成「忘记设置唤醒条件」而投递收尾提醒或递增 wakeConfigMissCount。
   */
  function releaseOnError(key, { ensureWakeable = true } = {}) {
    if (!pendingWakeKeys.has(key)) return;
    pendingWakeKeys.delete(key);
    disarmPendingWakeLease(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
    if (ensureWakeable && typeof ensureWakeableV2 === 'function') {
      ensureWakeableV2(getSocialV2State(key), { key });
    }
  }

  /**
   * 对「明确未执行工具」的上游工具调用协议失败执行有界自动重试（单会话窗口内最多 1 次）。
   * 保持 pendingWakeKeys 与租约占位，避免重试延迟期间被新唤醒并发插队。
   * @returns {boolean} 是否已安排自动重试
   */
  function retryToolProtocolError(key, { errorMessage = '', onRetryFailed = null } = {}) {
    const at = now();
    const prev = toolErrorRetries.get(key);
    const withinWindow = prev && (at - prev.lastAt) < TOOL_ERROR_RETRY_WINDOW_MS;
    const count = withinWindow ? prev.count : 0;
    if (count >= TOOL_ERROR_RETRY_MAX) return false;
    const nextCount = count + 1;
    toolErrorRetries.set(key, { count: nextCount, lastAt: at });

    pendingWakeKeys.add(key);
    armPendingWakeLease(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);

    const retryPrompt = buildToolErrorRetryPrompt(key);
    const shortErr = String(errorMessage ?? '').replace(/\s+/g, ' ').slice(0, 140);
    log(`[whale] ${key} 上游工具调用协议失败（未执行工具），${TOOL_ERROR_RETRY_DELAY_MS}ms 后自动重试 (${nextCount}/${TOOL_ERROR_RETRY_MAX})：${shortErr}`);
    appendActivity?.(`${key} [whale] 上游工具参数协议异常，自动重试 (${nextCount}/${TOOL_ERROR_RETRY_MAX})`);

    const failRetry = (reason) => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      if (typeof ensureWakeableV2 === 'function') ensureWakeableV2(getSocialV2State(key), { key });
      log(`[whale] ${key} 工具协议错误自动重试投递失败：${reason}`);
      onRetryFailed?.(reason);
    };

    Promise.resolve()
      .then(() => (TOOL_ERROR_RETRY_DELAY_MS > 0 && typeof sleep === 'function' ? sleep(TOOL_ERROR_RETRY_DELAY_MS) : undefined))
      .then(() => deliverPrompt(key, retryPrompt))
      .then((result) => {
        if (result && result.ok === false) {
          if (result.skipped === 'usage-disabled') {
            pendingWakeKeys.delete(key);
            disarmPendingWakeLease(key);
            log(`[whale] ${key} 工具协议错误自动重试取消：会话已停用`);
            return;
          }
          failRetry(result.error || '重试投递被拒');
        }
      })
      .catch((error) => {
        failRetry(error?.message ?? String(error));
      });
    return true;
  }

  function wrapUp(key, { sendToolSucceeded, fallbackText }) {
    // whale 防遗忘：每次唤醒回合结束时，若 AI 没有调用 qq_set_wake_config 设置下一次唤醒条件，
    // 则发送提醒；连续未设置达到上限后重置为默认唤醒配置。静默回合不触发。
    if (!pendingWakeKeys.has(key)) return;
    pendingWakeKeys.delete(key);
    disarmPendingWakeLease(key);
    if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key)) {
      ensureWakeableV2(getSocialV2State(key), { key });
      wakeConfigUpdatedKeys.delete(key);
      markReadCalledKeys.delete(key);
      wakeConfigMissCount.delete(key);
    } else if ((sendToolSucceeded || fallbackText) && typeof autoWrapAfterReply === 'function') {
      // T1：本回合已经发过言 = 正常收尾。桥接自动标记已读水位并保证下一次可唤醒，
      // 不再投递「未设置唤醒条件」提醒（那是纯额外的一次模型调用/一个回合）。
      // 未答的 @ 由 autoWrapAfterReply 内部保留，不会顺手标读。
      try {
        autoWrapAfterReply(key);
        log(`[whale] ${key} 已发言${fallbackText && !sendToolSucceeded ? '（兜底转发）' : ''}，自动收尾（T1：已读水位 + 唤醒配置）`);
      } catch (error) {
        log(`[whale] ${key} 自动收尾失败，回退到提醒: ${error?.message ?? error}`);
        ensureWakeableV2(getSocialV2State(key), { key });
      }
      wakeConfigUpdatedKeys.delete(key);
      markReadCalledKeys.delete(key);
      wakeConfigMissCount.delete(key);
    } else {
      const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
      const maxReminders = Number(wakeCfg?.maxWakeConfigReminders) || 2;
      if (currentMiss < maxReminders) {
        wakeConfigMissCount.set(key, currentMiss);
        pendingWakeKeys.add(key);
        armPendingWakeLease(key);
        deliverPrompt(key, buildWakeReminderPromptV2(key)).then((result) => {
          if (result && result.ok === false) {
            pendingWakeKeys.delete(key);
            disarmPendingWakeLease(key);
          }
        }).catch((error) => {
          pendingWakeKeys.delete(key);
          disarmPendingWakeLease(key);
          log(`[whale] ${key} 唤醒提醒投递失败: ${error?.message ?? error}`);
        });
        log(`[whale] ${key} 未设置唤醒条件，发送提醒 (${currentMiss}/${maxReminders})`);
      } else {
        const st = getSocialV2State(key);
        st.wakeConfig = defaultWakeConfigV2();
        st.wakeSeqAt = 0;
        st.lastActionAt = Date.now();
        saveSocialV2State();
        log(`[whale] ${key} 连续未设置唤醒条件，已重置为默认唤醒配置`);
      }
    }
  }

  function flushPending(key) {
    // 繁忙期间被暂存的唤醒原因：当前 turn 结束后补一次，避免关键 @/提问被漏掉。
    // 但如果触发它的消息已经被 AI 在当前回合处理（unread 中已不存在该 seq），则不再补发。
    //
    // ⚠️ 2026-10-11 修：原先只 `shift()` **最旧**一条（FIFO），结果 @ 会被更早的
    // poke/probability 插队——实测群 9100000001：用户 16:08:31 @ 机器人（atMention@20893），
    // 但补发取的是更早的 poke@20871，@ 那条一直排在队列里没补，直到 16:10:01 才被处理，
    // 延迟 90 秒。群友感受就是「@ 它不是必回」。
    // 现在改为：**在仍相关的项里挑优先级最高的**（atMention/question 高于 poke/probability），
    // 与 scheduleWakeV2 合并窗口的升级逻辑保持一致。
    const stEnd = getSocialV2State(key);
    if (!Array.isArray(stEnd.pendingWakeReasons) || !stEnd.pendingWakeReasons.length) return;
    const unread = stEnd.unread ?? [];
    const eligible = new Set(unread.map((m) => Number(m?.seq)).filter((seq) => seq > 0));
    const oldestUnread = Number(unread[0]?.seq);
    const maxAge = directMaxAgeMsOf(cfg);
    const answered = new Set((stEnd.answeredSeqs ?? []).map(Number));
    const all = stEnd.pendingWakeReasons.filter((r) => {
      if (!r || answered.has(Number(r.seq))) return false;
      const snapshot = r.snapshot;
      const direct = Boolean(
        snapshot?.atSelf
        || (snapshot?.quoteTargetIsSelf && !snapshot.addressedElsewhere)
        || r.reason === 'atMention'
        || r.reason === 'private'
        || r.reason === 'pokeSelf'
      );
      const snapTime = Number(snapshot?.time) || 0;
      if (direct && maxAge && snapTime > 0 && Date.now() - snapTime > maxAge) return false;
      if (eligible.has(Number(r.seq))) return true;
      // 被滚动窗口挤出的有效直呼仍可通过快照补答；当 unread 已空时 oldestUnread 为 NaN，
      // 只要存在快照或日志可回填（seq > 0），同样允许补答。
      const evictedBeforeUnread = unread.length === 0
        ? Number(r.seq) > 0
        : Number(r.seq) < oldestUnread;
      if (!direct || !evictedBeforeUnread) return false;
      eligible.add(Number(r.seq));
      return true;
    });
    const pick = pickPendingWake(all, eligible, wakePriorityV2);
    stEnd.pendingWakeReasons = [];
    stEnd.pendingWakeMessage = pick
      ? pick.snapshot ?? pendingWakeSnapshotFromJournalV2(key, pick.seq)
      : null;
    saveSocialV2State();
    if (!pick) return;
    log(`[whale] ${key} 补发繁忙期间积压的唤醒：${pick.reason}@seq${pick.seq}`
      + (all.length > 1 ? `（队列共 ${all.length} 条，已按优先级选取）` : '')
      + (stEnd.pendingWakeMessage ? '，已保留触发消息正文' : ''));
    scheduleWakeV2(key, pick.reason, pick.seq);
  }

  return { wrapUp, flushPending, releaseOnError, retryToolProtocolError, clearToolErrorRetry };
}
