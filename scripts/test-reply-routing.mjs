// 离线回放。QQ 消息结构对应 2026-11-14 的群聊日志，号码与内容已替换。
import { createMessagingCommands } from '../src/console/commands/messaging.js';
import { createReplyTargetService } from '../src/pipeline/reply-target.js';
import { createQQSender } from '../src/pipeline/qq-send.js';
import { createSendQueue } from '../src/pipeline/send-queue.js';
import { createIncomingDispatcher } from '../src/pipeline/dispatch-incoming.js';
import { findPendingCallers } from '../src/pipeline/wake.js';
import { checks, incomingHarness } from './helpers/pipeline-harness.mjs';

const { check, finish } = checks();
const key = 'group:1';
const alice = { seq: 1, messageId: '-101', userId: '10001', atSelf: true, plain: '问机器人' };
const bob = { seq: 2, messageId: '1', userId: '10002', atSelf: true, plain: '另一个问题' };
const sent = [];
const atCandidates = [];
const state = { sendTimes: [], unread: [alice, bob], recentMessages: [alice, bob], answeredSeqs: [], wakeConfig: {} };
const resolver = createReplyTargetService({ bot: {}, segmentsToText: () => '', seenForwardIds: new Map() });
const sender = createQQSender({
  sendQueue: createSendQueue(), cfg: {}, log: () => {}, sleep: async () => {}, getTtsPlugin: () => null,
  planAutoAtV2: (_key, _kind, _messages, _at, target) => { atCandidates.push(target.userId); return null; },
  onebotSend: async (_kind, _id, text, quote, at) => {
    if (text === '拒绝') throw new Error('发送被拒');
    if (text === '超时') throw new DOMException('结果未知', 'TimeoutError');
    sent.push({ text, quote, at });
  }
});
const cmd = createMessagingCommands({
  config: { cfg: {} },
  operations: { live: { currentMode: 'whale' } },
  sessions: { getSocialV2State: () => state },
  social: { modeAllowed: () => true, computeGapsV2: () => [] },
  messaging: {
    normalizeMessagesInput: (messages) => messages, stripLeadingMetaMarkers: (messages) => messages,
    sendMessagesV2: sender.sendMessagesV2, resolveReplyTargetV2: resolver.resolveReplyTargetV2
  }
});
const send = (body) => cmd.sendMessage({
  body: { key, ...body }, headerToken: 'fixture', agentTokenOk: () => true, toolEnabled: () => true
});

const first = await Promise.all([send({ messages: ['给甲的回答'], inReplyTo: '-101' }), send({ messages: ['给甲的回答'], inReplyTo: '-101' })]);
check('无引用回复记为已答，群友 B 仍在待答', first.every((r) => r.ok) &&
  state.answeredSeqs.join(',') === '1' && state.unread[0] === bob);
check('并发重试只发一次，自动 @ 只接收指定消息作者', sent.length === 1 && !sent[0].quote && atCandidates.join(',') === '10001');
check('重复调用返回去重标记与未重发说明，首条不带去重标记',
  !first[0].deduplicated && first[1].deduplicated === true && /并未重复发送/.test(first[1].note || ''));
const repeatedAfter = await send({ messages: ['给甲的回答'], inReplyTo: '-101' });
check('完成后再次重复调用同样标明已跳过且未重发',
  sent.length === 1 && repeatedAfter.ok && repeatedAfter.deduplicated === true && /并未重复发送/.test(repeatedAfter.note || ''));

await send({ messages: ['普通发言'] });
check('普通群发不从未读推断 @ 对象', sent.length === 2 && atCandidates.length === 1);

const wrongAt = await send({ messages: ['冲突'], inReplyTo: '1', atUserId: '10001' });
check('显式 @ 与回复作者不一致时拦截', !wrongAt.ok && sent.length === 2);

const firstFailed = await send({ messages: ['拒绝', '只发了第二条'], inReplyTo: '1', quote: true });
check('带引用的首条失败时保留待答，返回已发和失败的索引', !firstFailed.ok &&
  firstFailed.failedIndexes.join() === '0' && firstFailed.sentIndexes.join() === '1' && state.unread[0] === bob);
const secondFailed = await send({ messages: ['给乙的首条', '超时'], inReplyTo: '1', quote: true });
check('已成功引用旧消息，后续超时单独记录', !secondFailed.ok &&
  sent.at(-1)?.quote === '1' && secondFailed.unknownIndexes.join() === '1' && state.answeredSeqs.includes(2));
const count = sent.length;
const partialRetry = await send({ messages: ['给乙的首条', '超时'], inReplyTo: '1', quote: true });
check('重试同一部分成功的分条不会再次发送并标注已跳过',
  sent.length === count && partialRetry.deduplicated === true && /未再次向群里发送/.test(partialRetry.note || ''));

const h = incomingHarness({ resolveReplyInfo: async () => ({ userId: '9', sender: '机器人', text: '引文' }) });
let routed;
const dispatch = createIncomingDispatcher({
  getMode: () => 'whale', isDshReady: () => true, socialV2: { paused: true },
  senderDisplayName: () => '甲', groupRoleOf: () => 'member', ensureSelfCardV2: () => {},
  extractForwardIds: () => [], feedSlangWindow: () => {}, appendActivity: () => {},
  appendSocialV2Message: (...args) => { routed = args.at(-1); }
});
const eventContext = h.context('', { user_id: 42, message: [
  { type: 'reply', data: { id: '-102' } }, { type: 'at', data: { qq: '10' } },
  { type: 'text', data: { text: '机器人说的对，你怎么看？' } }
] });
await dispatch({ ...eventContext, ...await h.stages.parse(eventContext) });
check('明确 @ 他人时，机器人被引用仅作为上下文', routed.addressedElsewhere && routed.replyToUserId === '9');
const other = { ...routed, atSelf: false, quoteTargetIsSelf: true, plain: '@机器人朋友 你怎么看？' };
check('第三方对话和同名成员不会成为必回直呼',
  findPendingCallers({ unread: [other], answeredSeqs: [] }, { all: ['机器人'] }).blocking.length === 0);

finish();
