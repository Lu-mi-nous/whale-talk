// R4.7-final-3：提问 / 审批 / 黑话学习会话交互 handler。
// 只消费 runtime / access / social / lifecycle。
import { createTurnCollector } from '../../dsh-client.js';

export function createInteractionHandler({ runtime, access, social, lifecycle }) {
  const {
    api,
    reverse,
    learnerSessions,
    learnerCollectors,
    learnerWaiters,
    getSlangLearnerSessionId
  } = runtime;
  const { shouldAuditKey, SENSITIVE_RE } = access;
  const { sendToQQ, registerPending } = social;
  const { log } = lifecycle;

  function handleLearnerEvent(frame) {
    const learnerCollector = learnerCollectors.get(frame.sessionId) ?? createTurnCollector();
    learnerCollectors.set(frame.sessionId, learnerCollector);
    const learnerEnded = learnerCollector.push(frame.event);
    if (learnerEnded) {
      learnerCollectors.delete(frame.sessionId);
      const waiters = learnerWaiters.get(frame.sessionId) ?? [];
      const waiter = waiters.shift();
      if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
      if (waiter) {
        clearTimeout(waiter.timer);
        if (learnerEnded.reason.kind === 'completed' && learnerEnded.text.trim()) {
          waiter.resolve(learnerEnded.text);
        } else {
          waiter.reject(new Error(`学习会话 turn 未正常完成：${learnerEnded.reason.kind}`));
        }
      }
      // 旧学习会话 turn 结束后从集合移除，避免残留
      if (frame.sessionId !== getSlangLearnerSessionId()) learnerSessions.delete(frame.sessionId);
    }
  }

  async function handleLearnerRequest(frame, envelope) {
    try {
      if (frame.type === 'question/requested') {
        await api.respond({
          type: 'client-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: { sessionId: frame.sessionId, answer: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } } }
        });
      } else {
        await api.respond({
          type: 'client-response',
          rpcId: envelope.rpcId,
          result: { ok: true, value: { sessionId: frame.sessionId, approvalId: frame.approvalId, outcome: 'rejected' } }
        });
      }
      log('黑话学习会话自动跳过提问/审批');
    } catch (error) {
      log('自动响应学习会话提问/审批失败:', error?.message ?? error);
    }
  }

  async function handleQuestion(frame, envelope) {
    if (learnerSessions.has(frame.sessionId)) return handleLearnerRequest(frame, envelope);
    const key = reverse.get(frame.sessionId);
    if (!key) return;
    const lines = frame.questions.map((q, i) => {
      const qText = String(q.question ?? '');
      const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
      if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
      const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
      let s = `${i + 1}. ${safeQuestion}`;
      if (q.options?.length) {
        const opts = q.options.map((o) => {
          const label = String(o.label ?? '');
          const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
          if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
          return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
        });
        s += '\n   ' + opts.join(' ');
      }
      return s;
    });
    await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
    await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, questions: frame.questions });
  }

  async function handleApproval(frame, envelope) {
    if (learnerSessions.has(frame.sessionId)) return handleLearnerRequest(frame, envelope);
    const key = reverse.get(frame.sessionId);
    if (!key) return;
    const rawReason = frame.reason ?? '';
    const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
    if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
    const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
    const reason = safeReason ? `\n理由：${safeReason}` : '';
    const rawToolName = frame.toolName ?? '';
    const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
    if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
    const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
    await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
    await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, approvalId: frame.approvalId, toolName: frame.toolName });
  }

  return { handleLearnerEvent, handleQuestion, handleApproval };
}
