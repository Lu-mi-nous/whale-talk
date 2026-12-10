// replyGate 行为测试：直呼三态、replyCheck 续话判定、非直呼唤醒预算。
import {
  allowUnsolicitedWake,
  directModeOf,
  hasProactiveInput,
  shouldAllowReplyCheck
} from '../src/pipeline/reply-gate.js';
import { findPendingCallers } from '../src/pipeline/wake.js';
import { CONFIG_DEFAULTS } from '../src/config-defaults.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};
const cfgWith = (direct = {}, unsolicited = {}, replyCheck = {}) => ({
  socialV2: {
    replyGate: {
      enabled: true,
      direct: { atMention: 'must', pokeSelf: 'must', quoteSelf: 'must', ...direct },
      replyCheck: { enabled: true, continuationWindowMs: 300000, minOverlap: 0.12, ...replyCheck },
      unsolicited: { maxWakesPerHour: 2, maxWakesPerDay: 4, minGapAfterSelfMs: 0, ...unsolicited }
    }
  }
});
const now = 1_800_000_000_000;
const unread = (over = {}) => ({ time: now - 1000, text: '随便聊聊', plain: '随便聊聊', ...over });

console.log('\n── 直呼三态 ──');
check('默认 must', directModeOf(cfgWith(), 'atMention') === 'must' && directModeOf(cfgWith(), 'pokeSelf') === 'must');
check('可配置 may/off', directModeOf(cfgWith({ atMention: 'may' }), 'atMention') === 'may'
  && directModeOf(cfgWith({ pokeSelf: 'off' }), 'pokeSelf') === 'off');
check('未知值回退 must', directModeOf({ socialV2: { replyGate: { direct: { atMention: 'weird' } } } }, 'atMention') === 'must');

console.log('\n── replyCheck ──');
{
  const st = { unread: [unread({ atSelf: true })], recentMessages: [], lastAiReplyAt: 0 };
  check('直呼 @ + may 放行', shouldAllowReplyCheck({ st, cfg: cfgWith({ atMention: 'may' }), since: now - 5000, now }).allow);
  check('直呼 @ + off 不放行', !shouldAllowReplyCheck({ st, cfg: cfgWith({ atMention: 'off' }), since: now - 5000, now }).allow);
  const unrelated = { unread: [unread({ text: '今晚吃什么', plain: '今晚吃什么' })], recentMessages: [], lastAiReplyAt: 0 };
  check('无关新消息不放行', !shouldAllowReplyCheck({ st: unrelated, cfg: cfgWith(), since: now - 5000, now }).allow);
  const continuation = {
    unread: [unread({ text: '你刚才说的那个终末地前瞻我也看了', plain: '你刚才说的那个终末地前瞻我也看了' })],
    recentMessages: [{ isSelf: true, text: '终末地前瞻今天晚上的直播', time: now - 60000 }],
    lastAiReplyAt: now - 60000
  };
  check('与上一条发言续话放行', shouldAllowReplyCheck({ st: continuation, cfg: cfgWith(), since: now - 5000, now }).allow);
  check('没有新未读不放行', !shouldAllowReplyCheck({ st: { unread: [], recentMessages: [] }, cfg: cfgWith(), since: now, now }).allow);
  check('replyCheck 关闭时放行（旧行为）', shouldAllowReplyCheck({ st: unrelated, cfg: cfgWith({}, {}, { enabled: false }), since: now - 5000, now }).allow);

  // 未回应的 must 直呼：即使不再"新"，也要给一次补答机会（回合卡死/漏答场景）。
  const oldAt = {
    unread: [unread({ atSelf: true, time: now - 900000 })],
    recentMessages: [],
    lastAiReplyAt: now - 900000
  };
  check('must 下未答旧 @ 补发', shouldAllowReplyCheck({ st: oldAt, cfg: cfgWith(), since: now, now }).why === 'unanswered-at');
  const ancientAt = {
    unread: [unread({ atSelf: true, time: now - 2 * 3600 * 1000 })],
    recentMessages: [],
    lastAiReplyAt: now - 2 * 3600 * 1000
  };
  check('超过 directMaxAgeMs 的旧 @ 不再补发（避免回旧消息）',
    !shouldAllowReplyCheck({ st: ancientAt, cfg: cfgWith(), since: now, now }).allow);
  check('may 下未答旧 @ 不补发（可回语义允许沉默）',
    !shouldAllowReplyCheck({ st: oldAt, cfg: cfgWith({ atMention: 'may' }), since: now, now }).allow);
}

console.log('\n── 非直呼唤醒预算（按实际发言数）──');
{
  const quietSt = { replyGate: {}, lastAiReplyAt: 0, recentMessages: [] };
  const cfg = cfgWith({}, { maxSelfRepliesPerHour: 2, maxSelfRepliesPerDay: 4, minGapAfterSelfMs: 600000 });
  check('直呼绕过预算', allowUnsolicitedWake({ st: quietSt, cfg, reason: 'atMention', now }).allow);
  check('没说过话时 anyMessage 放行', allowUnsolicitedWake({ st: quietSt, cfg, reason: 'anyMessage', now }).allow);
  check('再次唤醒也不因“唤醒次数”被拦', allowUnsolicitedWake({ st: quietSt, cfg, reason: 'anyMessage', now: now + 1000 }).allow);
  const busySt = {
    replyGate: {},
    lastAiReplyAt: 0,
    recentMessages: [
      { isSelf: true, time: now - 1000 },
      { isSelf: true, time: now - 2000 }
    ]
  };
  check('机器人 1 小时已说满 2 条 → 拒绝', allowUnsolicitedWake({ st: busySt, cfg, reason: 'anyMessage', now }).why === 'self-reply-budget');
  const gapSt = { replyGate: {}, lastAiReplyAt: now - 1000, recentMessages: [] };
  check('刚说过话拒绝非直呼', allowUnsolicitedWake({ st: gapSt, cfg, reason: 'proactiveCheck', now }).why === 'just-spoke');
  check('非直呼 startupBackfill 同样受参与预算约束（直呼已提前升级为 atMention/private）',
    allowUnsolicitedWake({ st: busySt, cfg, reason: 'startupBackfill', now }).why === 'self-reply-budget');
}

console.log('\n── 主动机会只处理新输入 ──');
{
  const st = {
    wakeConfig: { lastWakeAt: now - 2000 },
    answeredSeqs: [12],
    unread: [unread({ seq: 11, time: now - 3000 }), unread({ seq: 12 }), unread({ seq: 13, isSelf: true })]
  };
  check('已看、已答或机器人自己的消息都不重复触发主动机会', !hasProactiveInput(st, now));
  st.unread.push(unread({ seq: 14 }));
  check('新到的群友未读允许主动机会', hasProactiveInput(st, now));
  const oldOnlySt = {
    wakeConfig: { lastWakeAt: now - 2 * 3600 * 1000 },
    answeredSeqs: [],
    unread: [unread({ seq: 15, time: now - 31 * 60 * 1000 })]
  };
  check('超过默认 30 分钟有效期的旧未读不再触发主动机会', !hasProactiveInput(oldOnlySt, now));
  check('有效期内（29 分钟前）的未读仍允许主动机会', hasProactiveInput({
    ...oldOnlySt,
    unread: [unread({ seq: 16, time: now - 29 * 60 * 1000 })]
  }, now));
  check('cfg.socialV2.proactive.unreadMaxAgeMs=0 时放开上限',
    hasProactiveInput(oldOnlySt, now, { cfg: { socialV2: { proactive: { unreadMaxAgeMs: 0 } } } }));
  check('cfg.socialV2.proactive.unreadMaxAgeMs 可收窄到 10 分钟',
    !hasProactiveInput({
      ...oldOnlySt,
      unread: [unread({ seq: 17, time: now - 11 * 60 * 1000 })]
    }, now, { cfg: { socialV2: { proactive: { unreadMaxAgeMs: 10 * 60 * 1000 } } } }));
  st.unread = [];
  st.pendingThoughts = [{ text: '记得问结果', expiresAt: now + 1000 }];
  check('明确留下且未过期的事项仍可跟进', hasProactiveInput(st, now));
  check('过期的待跟进事项不触发主动机会', !hasProactiveInput(st, now + 1001));
}

console.log('\n── findPendingCallers 三态 ──');
{
  const st = {
    unread: [unread({ atSelf: true, seq: 1 })],
    answeredSeqs: [],
    lastAiReplyAt: 0
  };
  const alias = { all: ['小鲸鱼'] };
  const must = findPendingCallers(st, alias, { atMentionMode: 'must', quoteMode: 'must' });
  check('must：pending 与 blocking 都有', must.pending.length === 1 && must.blocking.length === 1);
  const may = findPendingCallers(st, alias, { atMentionMode: 'may', quoteMode: 'must' });
  check('may：pending 有、blocking 无、optional 有', may.pending.length === 1 && may.blocking.length === 0 && may.optional.length === 1);
  const off = findPendingCallers(st, alias, { atMentionMode: 'off', quoteMode: 'must' });
  check('off：不算 pending，进 ignored', off.pending.length === 0 && off.ignored.length === 1);
  // 过期直呼：超过 maxAgeMs 不再阻塞已读收尾。
  const oldSt = { unread: [unread({ atSelf: true, seq: 2, time: now - 2 * 3600 * 1000 })], answeredSeqs: [], lastAiReplyAt: 0 };
  const expired = findPendingCallers(oldSt, alias, { atMentionMode: 'must', quoteMode: 'must', maxAgeMs: 1800000, now });
  check('过期 @ 不再 blocking/pending', expired.pending.length === 0 && expired.blocking.length === 0 && expired.ignored.length === 1);
}

console.log('\n── 默认配置 ──');
check('默认配置含 replyGate', !!CONFIG_DEFAULTS.socialV2?.replyGate);
check('默认 @/戳一戳为 must（保持旧行为）',
  CONFIG_DEFAULTS.socialV2.replyGate.direct.atMention === 'must'
  && CONFIG_DEFAULTS.socialV2.replyGate.direct.pokeSelf === 'must');

console.log(`\n✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
