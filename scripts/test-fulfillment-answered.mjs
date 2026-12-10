// 回归测试：语音/发图/超分/报表/功能菜单/GitHub 截图等非文字履约工具标记直呼已答。
//
// 事故（2026-12-03 01:44~01:52，group:100002013）：
//   群友 @ 机器人「不是，用语音愤怒地怼他」，机器人立刻用 qq_send_voice 发了一条 8.6s 愤怒语音，
//   但 sendVoice 未调用 recordAnsweredMessage，导致该 @ 永久滞留 unread 成为「必回直呼」：
//   - autoWrapAfterReply 每次都「保留 1 条未读（含 1 条必回直呼）」；
//   - replyCheck/probability 连续 2 次强制升级为 atMention 再次唤醒；
//   - qq_mark_read 连续 2 次报错拒绝；
//   - 机器人被迫重发第 2 条语音，8 分钟后又无奈补发文字「语音怼了两条了呀，是不是你那边没放出来」。
import { recordAnsweredMessage, recordFulfillmentAnswered } from '../src/console/commands/messaging.js';
import { createStickersCommands } from '../src/console/commands/stickers.js';
import { createImagesCommands } from '../src/console/commands/images.js';
import { createAgentCommands } from '../src/console/commands/agent.js';
import { createTurnWrap } from '../src/pipeline/turn-wrap.js';
import { findPendingCallers } from '../src/pipeline/wake.js';

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
};

const aliasInfo = { all: ['蠢鱼1号', '大肥鱼'] };

console.log('── 1. 事故回放：语音回复 @ 请求后不再滞留未答直呼 ──');
{
  const voiceReq = {
    seq: 101,
    messageId: '-117226256',
    sender: '群粥黑',
    userId: '1000000000',
    atSelf: true,
    quoteTargetIsSelf: true,
    plain: '@蠢鱼1号 不是，用语音愤怒地怼他',
    text: '@蠢鱼1号 不是，用语音愤怒地怼他',
    time: Date.now()
  };
  const chatter = {
    seq: 102,
    messageId: '999',
    sender: '亲友2号',
    userId: '9100000010',
    atSelf: false,
    plain: '666',
    text: '666',
    time: Date.now()
  };
  const st = {
    unread: [voiceReq, chatter],
    recentMessages: [voiceReq, chatter],
    answeredSeqs: [],
    wakeSeqAt: 102,
    activeWakeMessage: voiceReq,
    pendingWakeMessage: voiceReq,
    ttsTimes: [],
    wakeConfig: { noActionCount: 0 }
  };

  const stickersCmd = createStickersCommands({
    config: { cfg: { socialV2: { tts: { maxChars: 140, maxPerHour: 10 } } }, ttsNum: (v, d) => Number(v ?? d), log: () => {} },
    operations: { live: { currentMode: 'whale', ttsEngine: { available: () => true, speak: async () => ({ ok: true, file: 'a.wav', durSec: 8.6 }) } }, ops: { isTokenFused: () => false }, appendActivity: () => {} },
    sessions: { getSocialV2State: () => st, saveSocialV2State: () => {} },
    media: { onebotSendVoiceFile: async () => {} },
    messaging: { recordSentMessagesV2: () => {} },
    policy: { modeAllowed: () => true, shouldBlockSilentReply: () => false }
  });

  const res = await stickersCmd.sendVoice({ key: 'group:100002013', text: '亲友二号你天天就知道666！' });
  check('qq_send_voice 发送成功', res.ok === true);
  check('语音回复后将触发 @ 写入 answeredSeqs 并移出 unread',
    st.answeredSeqs.includes(101) && !st.unread.some((m) => m.seq === 101),
    JSON.stringify({ answered: st.answeredSeqs, unreadSeqs: st.unread.map((m) => m.seq) }));

  const callers = findPendingCallers(st, aliasInfo);
  check('findPendingCallers 不再报告未答必回直呼', callers.blocking.length === 0 && callers.pending.length === 0);

  const wrap = createTurnWrap({
    getState: () => st,
    findCallers: (_k, s) => findPendingCallers(s, aliasInfo),
    ensureWakeable: () => {},
    save: () => {}
  });
  const wrapped = wrap('group:100002013');
  check('自动收尾干净清空剩余未读（blockingCallers=0）', wrapped.blockingCallers === 0 && st.unread.length === 0);
}

console.log('\n── 2. 多人同时 @ 时的安全边界（不误吞别人未答的 @）──');
{
  const alice = { seq: 10, messageId: 'm10', sender: '甲', userId: '1001', atSelf: true, plain: '@蠢鱼1号 用语音回我', time: Date.now() };
  const bob = { seq: 11, messageId: 'm11', sender: '乙', userId: '1002', atSelf: true, plain: '@蠢鱼1号 帮我查一下', time: Date.now() };
  const st = {
    unread: [alice, bob],
    recentMessages: [alice, bob],
    answeredSeqs: [],
    wakeSeqAt: 11,
    activeWakeMessage: alice
  };
  const removed = recordFulfillmentAnswered(st);
  check('有 activeWakeMessage 时只标甲已答、保留乙待答',
    removed === 1 && st.answeredSeqs.join(',') === '10' && st.unread.length === 1 && st.unread[0].seq === 11);

  // 无 activeWakeMessage 且两个不同人同时 @ → 保守不误吞
  const stAmb = {
    unread: [alice, bob],
    recentMessages: [alice, bob],
    answeredSeqs: [],
    wakeSeqAt: 11,
    activeWakeMessage: null,
    pendingWakeMessage: null
  };
  check('多人 @ 且无触发消息/显式目标时不误吞', recordFulfillmentAnswered(stAmb) === 0 && stAmb.unread.length === 2);

  // 显式指定 target 时精确只标目标
  check('显式指定 target 只标乙、保留甲',
    recordFulfillmentAnswered(stAmb, { target: { messageId: 'm11' } }) === 1
    && stAmb.answeredSeqs.join(',') === '11'
    && stAmb.unread.length === 1 && stAmb.unread[0].seq === 10);

  // 同一人连发两条 @（在唤醒水位内）→ 一并标已答
  const a1 = { seq: 20, messageId: 'm20', sender: '甲', userId: '1001', atSelf: true, plain: '@蠢鱼1号 用语音怼他', time: Date.now() };
  const a2 = { seq: 21, messageId: 'm21', sender: '甲', userId: '1001', atSelf: true, plain: '@蠢鱼1号 凶一点', time: Date.now() };
  const aNew = { seq: 25, messageId: 'm25', sender: '甲', userId: '1001', atSelf: true, plain: '@蠢鱼1号 刚发的新消息', time: Date.now() };
  const stBurst = {
    unread: [a1, a2, aNew],
    recentMessages: [a1, a2, aNew],
    answeredSeqs: [],
    wakeSeqAt: 21
  };
  check('同发起人水位内连发 @ 一并标已答，水位外新 @ 绝不吞',
    recordFulfillmentAnswered(stBurst) === 2
    && stBurst.answeredSeqs.join(',') === '20,21'
    && stBurst.unread.length === 1 && stBurst.unread[0].seq === 25);
}

console.log('\n── 3. 其它非文字履约工具（发图 / 超分 / 功能菜单）──');
{
  const imgReq = { seq: 30, messageId: 'm30', sender: '甲', userId: '1001', atSelf: true, plain: '@蠢鱼1号 来张图', time: Date.now() };
  const stImg = { unread: [imgReq], recentMessages: [imgReq], answeredSeqs: [], wakeSeqAt: 30, wakeConfig: { noActionCount: 0 } };
  const imgCmd = createImagesCommands({
    config: { cfg: { socialV2: { context: { recentLimit: 20 } } }, log: () => {} },
    operations: { live: { currentMode: 'whale' }, ops: { isTokenFused: () => false }, appendActivity: () => {} },
    sessions: { socialV2: { paused: false }, getSocialV2State: () => stImg, saveSocialV2State: () => {} },
    media: { sendImageV2: async () => ({ entry: { id: 'i1', source: 'safebooru', artist: 'a', page: 'http://x' }, annotation: '' }) },
    policy: { modeAllowed: () => true, shouldBlockSilentReply: () => false }
  });
  const rImg = await imgCmd.sendImage({ key: 'group:1', body: {} });
  check('qq_send_image 履约后标记直呼已答', rImg.ok && stImg.answeredSeqs.includes(30) && stImg.unread.length === 0);

  const upReq = { seq: 31, messageId: 'm31', sender: '乙', userId: '1002', atSelf: true, plain: '@蠢鱼1号 超分一下', time: Date.now() };
  const stUp = { unread: [upReq], recentMessages: [upReq], answeredSeqs: [], wakeSeqAt: 31, wakeConfig: { noActionCount: 0 } };
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64');
  const agentCmd = createAgentCommands({
    config: { cfg: {}, MAX_MEDIA_BYTES: 1024 * 1024, log: () => {} },
    operations: { live: { currentMode: 'whale' }, ops: { isTokenFused: () => false }, appendActivity: () => {} },
    sessions: { socialV2: { paused: false }, imageSendTimes: new Map(), getSocialV2State: () => stUp, saveSocialV2State: () => {} },
    media: { imageSendAllowed: () => ({ ok: true }), onebotSendImageFile: async () => ({ message_id: 1 }), sniffImageMime: () => 'image/png' },
    social: { modeAllowed: () => true, shouldBlockSilentReply: () => false }
  });
  const rUp = await agentCmd.sendUpscaled({ body: { key: 'group:1', data: pngB64 }, headerToken: 't', agentTokenOk: () => true, toolEnabled: () => true });
  check('qq_upscale_image (sendUpscaled) 履约后标记直呼已答', rUp.ok && stUp.answeredSeqs.includes(31) && stUp.unread.length === 0);

  // seq-only 兜底（无 messageId 时也能标已答）
  const seqOnly = { seq: 40, messageId: null, sender: '丙', atSelf: true, plain: '@蠢鱼1号 在吗' };
  const stSeq = { unread: [seqOnly], recentMessages: [seqOnly], answeredSeqs: [] };
  check('recordAnsweredMessage 兼容仅有 seq 的消息', recordAnsweredMessage(stSeq, seqOnly) === 1 && stSeq.answeredSeqs.includes(40));
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
