// R4.7-final-3：turn/start 的 handler-owned contract。
// 只消费 runtime / social / context / metrics / lifecycle 五个领域的具名能力，
// 不再从 70 键依赖袋里取与自己无关的字段。
import { createTurnCollector } from '../../dsh-client.js';
import { makeTurnId } from '../turn-id.js';

export function createTurnStartHandler({ runtime, social, context, metrics, lifecycle }) {
  const {
    collectors,
    currentTurnBySession,
    v2TurnStartAt,
    sendToolSucceededSessions,
    pendingSendToolCalls,
    toolCallNames,
    biliJudgeWaiters,
    biliJudgeCollectors,
    getRoleName = null,
    getMode
  } = runtime;
  const { silentTurns } = social.social || {};
  const { contextMetrics } = context;
  const { turnMetrics = null } = metrics;
  const { now = Date.now } = lifecycle;

  return function startTurn(frame, key) {
    sendToolSucceededSessions.delete(frame.sessionId);
    pendingSendToolCalls.delete(frame.sessionId);
    const startedAt = now();
    v2TurnStartAt.set(frame.sessionId, startedAt);
    const turnId = makeTurnId(frame.sessionId, frame.event.data?.turn);
    currentTurnBySession.set(frame.sessionId, { turn: frame.event.data?.turn, turnId, startedAt });
    // T5：回合开始即记账（静默摘要回合只标记不计入；提示分项取自最近一次唤醒）。
    const silentQueued = (silentTurns.get(frame.sessionId) ?? []).length > 0;
    turnMetrics?.beginTurn(frame.sessionId, key, {
      silent: silentQueued,
      promptChars: contextMetrics.get(key)?.lastPromptSections ?? null,
      role: typeof getRoleName === 'function' ? getRoleName(key) : '',
      mode: getMode()
    });
    // B 站 waiter 只认“登记后真正开始的那一个回合”：
    // 登记时正在跑的旧回合不参与，避免把群聊回复当成初判结果。
    const judgeWaiter = biliJudgeWaiters.get(frame.sessionId);
    if (judgeWaiter && judgeWaiter.turn == null) {
      judgeWaiter.turn = frame.event.data?.turn;
      judgeWaiter.turnId = turnId;
      judgeWaiter.collector = createTurnCollector();
      biliJudgeCollectors.set(frame.sessionId, judgeWaiter.collector);
    }
    collectors.set(frame.sessionId, createTurnCollector());
    toolCallNames.delete(frame.sessionId);
  };
}
