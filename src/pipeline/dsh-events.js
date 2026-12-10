// DSH 事件泵：按事件类型分派，bridge 只注入 8 个领域对象。
//
// R4.7-final-3：具体 handler 已按事件职责下沉到 ./dsh-handlers/：
//   turn-start / turn-finish-state / tool-events / context-events /
//   assistant-output / wake-lifecycle / bili-judge / disconnect / interaction。
// 本文件只保留事件顺序、回合边界与异常路径编排，不再一次性展开 70 个能力。
import { normalizeDshEventDeps, assertDshEventDomains } from './dsh-event-domains.js';
import { isContextOverflowError } from '../context-recovery.js';
import { isRetryableToolProtocolError } from '../error-notifier.js';
import { mdToPlain } from '../md-to-plain.js';
import { createTurnStartHandler } from './dsh-handlers/turn-start.js';
import { createTurnFinishStateHandler } from './dsh-handlers/turn-finish-state.js';
import { createToolEventHandler } from './dsh-handlers/tool-events.js';
import { createContextEventHandler } from './dsh-handlers/context-events.js';
import { createAssistantOutputHandler } from './dsh-handlers/assistant-output.js';
import { createWakeLifecycleHandler } from './dsh-handlers/wake-lifecycle.js';
import { createBiliJudgeHandler } from './dsh-handlers/bili-judge.js';
import { createDisconnectHandler } from './dsh-handlers/disconnect.js';
import { createInteractionHandler } from './dsh-handlers/interaction.js';

export { shouldForwardReserved2Text } from './dsh-text-filter.js';

const TURN_EVENTS = new Set(['turn/start', 'turn/end', 'assistant/message', 'assistant/chunk', 'tool/call', 'tool/result']);

export function createDshEventPump(input) {
  // 8 个领域接口；旧测试仍可传平铺对象（normalize 兼容）。
  const domains = normalizeDshEventDeps(input);
  assertDshEventDomains(domains, { allowMissing: true });

  const { runtime, social, context, metrics, tools, access, config, lifecycle } = domains;
  const cfg = config.cfg || {};
  const wakeCfg = cfg.socialV2?.wake || {};
  const silentTurnTimeoutMs = Number(config.SILENT_TURN_TIMEOUT_MS) || 60000;

  const turnStart = createTurnStartHandler({ runtime, social, context, metrics, lifecycle });
  const turnFinishState = createTurnFinishStateHandler({
    runtime, social, lifecycle, wakeCfg, silentTurnTimeoutMs
  });
  const toolEvents = createToolEventHandler({ runtime, tools, metrics, social, lifecycle });
  const contextEvents = createContextEventHandler({ context, metrics, lifecycle });
  const assistantOutput = createAssistantOutputHandler({
    runtime, social, access, lifecycle, socialCfg: cfg.social || {}
  });
  const wakeLifecycle = createWakeLifecycleHandler({ social, lifecycle, wakeCfg, cfg });
  const collectBiliJudge = createBiliJudgeHandler({ runtime, lifecycle });
  const disconnect = createDisconnectHandler({ runtime, social, metrics, lifecycle });
  const interaction = createInteractionHandler({ runtime, access, social, lifecycle });

  async function finishTurn(frame, key, ended) {
    // 回合结束即视为“处理过”：记忆断层用它判断下次唤醒间隔。
    // 失败不影响回合；静默/工具/报错回合也要记，否则重启后会把正常处理误判成断层。
    contextEvents.recordProcessed(key);
    const isErrorTurn = ended.reason.kind === 'error';
    const state = turnFinishState.beginFinish(frame, key, { isError: isErrorTurn });
    // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。
    // 静默摘要回合如果也撞上上下文超限，仍要轮换会话；但不重试摘要。
    if (state.isSilentTurn) {
      if (isErrorTurn && isContextOverflowError(ended.reason.error?.message ?? '')) {
        await contextEvents.recoverOverflow(key, frame, ended.reason.error?.message ?? '', {
          silent: true,
          mode: runtime.getMode()
        });
      }
      turnFinishState.consumeSilent(frame, key);
      return;
    }

    // 报错回合必须先于普通收尾处理：
    //   1. 不应误走 wakeLifecycle.wrapUp 的「未设置唤醒条件」提醒（会浪费一次调用且误计数）；
    //   2. 上下文超限直接释放当前唤醒态并走会话轮换恢复，不再向中毒会话补发提醒；
    //   3. 鲸语模式下未执行任何发送工具的上游工具调用协议失败（如非法 JSON 参数），
    //      有界自动重试一次，重试仍失败才通知管理员。
    if (isErrorTurn) {
      const msg = ended.reason.error?.message ?? '未知错误';
      await contextEvents.maybeRotate(key, frame);
      if (isContextOverflowError(msg)) {
        wakeLifecycle.releaseOnError(key, { ensureWakeable: false });
        await contextEvents.recoverOverflow(key, frame, msg, {
          silent: false,
          mode: runtime.getMode()
        });
        return;
      }
      const canRetryToolError = runtime.getMode() === 'whale'
        && !state.sendToolAttempted
        && !state.sendToolSucceeded
        && isRetryableToolProtocolError(msg);
      if (canRetryToolError) {
        const retried = wakeLifecycle.retryToolProtocolError(key, {
          errorMessage: msg,
          onRetryFailed: () => {
            wakeLifecycle.flushPending(key);
            void assistantOutput.handleError(key, {
              ended,
              isFarewell: state.isFarewell,
              sessionId: ended.sessionId ?? ''
            });
          }
        });
        if (retried) return;
      }
      wakeLifecycle.releaseOnError(key);
      wakeLifecycle.flushPending(key);
      await assistantOutput.handleError(key, {
        ended,
        isFarewell: state.isFarewell,
        sessionId: ended.sessionId ?? ''
      });
      return;
    }

    if (ended.reason.kind === 'completed') {
      wakeLifecycle.clearToolErrorRetry(key);
    }

    // 陪伴记忆：回合结束后异步抽取本轮新消息；不阻塞回复/收尾。
    // 必须放在 wakeLifecycle.wrapUp 之前——自动收尾会清空 unread。
    if (typeof social.ingestCompanionTurn === 'function') {
      try {
        social.ingestCompanionTurn({
          key,
          assistantText: ended.reason.kind === 'completed' ? ended.text : ''
        });
      } catch (error) {
        lifecycle.log(`[陪伴记忆] 入队失败 (${key}): ${error?.message ?? error}`);
      }
    }

    // whale 兜底（临时关闭）：直接点名/关键词唤醒时，模型只写文本不调发送工具，就把文本发出去。
    // 2026-10-30 用户要求先关闭：兜底仍会误发「这轮我回应完了，先歇一下」这类内部收尾。
    // 恢复条件：先做文本分类器/更严格的内部状态识别，再把 textFallbackEnabled 打开。
    // 先算出来，T1 的自动收尾也把它当作“本回合已发言”，避免再投一次“未设置唤醒条件”提醒。
    const endedPlain = ended.reason.kind === 'completed' ? mdToPlain(ended.text) : '';
    const fallbackText = assistantOutput.computeFallback(key, {
      sendToolSucceeded: state.sendToolSucceeded,
      sendToolAttempted: state.sendToolAttempted,
      endedPlain
    });
    // T4：主动轮换。本回合最后一次请求的上下文估算接近模型上限时，
    // 先持久化（由桥接的 rotateContextIfNeeded 完成 episode），再换会话。
    await contextEvents.maybeRotate(key, frame);
    wakeLifecycle.wrapUp(key, {
      sendToolSucceeded: state.sendToolSucceeded,
      fallbackText
    });
    wakeLifecycle.flushPending(key);

    if (ended.reason.kind === 'completed' && ended.text.trim()) {
      const plain = mdToPlain(ended.text);
      await assistantOutput.handleCompleted(key, {
        plain,
        fallbackText,
        isFarewell: state.isFarewell,
        sendToolSucceeded: state.sendToolSucceeded
      });
    } else if (ended.reason.kind === 'aborted') {
      await assistantOutput.handleAborted(key, { isFarewell: state.isFarewell });
    } else if (!ended.text.trim()) {
      assistantOutput.handleEmpty(key, { isFarewell: state.isFarewell });
    }
  }

  const sessionHandlers = new Map([
    ['turn/start', turnStart],
    ['assistant/message', contextEvents.handleAssistantMessage],
    ['tool/call', toolEvents.handleToolCall],
    ['tool/result', toolEvents.handleToolResult],
    ['compaction/summary', contextEvents.handleCompaction]
  ]);

  async function handleSessionEvent(frame) {
    const key = runtime.reverse.get(frame.sessionId);
    if (!key) {
      if (runtime.learnerSessions.has(frame.sessionId)) interaction.handleLearnerEvent(frame);
      return;
    }
    const event = frame.event;
    const current = runtime.currentTurnBySession.get(frame.sessionId);
    // 宽容的传输 schema 允许扩展 data，但回合事件不能缺少归属再猜当前回合。
    if (TURN_EVENTS.has(event.type) && !Number.isInteger(event.data?.turn)) return;
    if (event.type === 'turn/start') {
      // 重复开始不能清掉已收集的文本；旧开始不能覆盖新回合。
      if (event.data.turn < 0 || (current && event.data.turn <= current.turn)) return;
    } else if (event.data?.turn != null && (!current || event.data.turn !== current.turn)) {
      return;
    }
    sessionHandlers.get(event.type)?.(frame, key);
    if (!runtime.currentTurnBySession.has(frame.sessionId)) return;
    collectBiliJudge(frame);
    const ended = runtime.collectors.get(frame.sessionId)?.push(event);
    if (ended) {
      try {
        await finishTurn(frame, key, ended);
      } finally {
        // T5：无论收尾从哪个分支返回（含静默/报错提前 return），都要关闭回合记账。
        metrics.turnMetrics?.finishTurn(frame.sessionId);
      }
    }
  }

  const frameHandlers = new Map([
    ['session/event', handleSessionEvent],
    ['question/requested', interaction.handleQuestion],
    ['approval/requested', interaction.handleApproval],
    ['stream/error', frame => lifecycle.log('事件流错误:', frame.error)]
  ]);

  async function handleEnvelope(envelope) {
    const frame = envelope.payload;
    await frameHandlers.get(frame.type)?.(frame, envelope);
  }

  function resetStreamTracking(reason) {
    wakeLifecycle.clearToolErrorRetry();
    disconnect.resetStreamTracking(reason);
  }

  async function pumpMux({ signal } = {}) {
    while (!signal?.aborted) {
      let streamEnded = false;
      try {
        lifecycle.log('连接 DSH 事件流…');
        for await (const envelope of runtime.api.events.mux({}, signal)) {
          await handleEnvelope(envelope);
        }
        streamEnded = true;
      } catch (error) {
        lifecycle.log('事件流中断:', error?.message ?? error);
      } finally {
        resetStreamTracking(streamEnded ? 'WebSocket 正常关闭' : '读取异常');
      }
      if (!signal?.aborted) await lifecycle.sleep(3000);
    }
  }

  return { handleEnvelope, resetStreamTracking, pumpMux };
}
