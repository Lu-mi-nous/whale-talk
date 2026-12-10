// P0 降本回归：同会话增量提示注入、按需能力提示、黑话去重与未读消息内联。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWakePromptBuilder, formatInlineUnreadBlock, formatMyRecentSpeech } from '../src/pipeline/wake.js';
import { createContentRequestPolicy } from '../src/pipeline/content-request.js';
import { createSlangService } from '../src/slang-service.js';
import * as learner from '../plugins/slang/lib/slang-learner.js';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    const res = typeof fn === 'function' ? fn() : fn;
    if (res === false) throw new Error('assertion returned false');
    pass++;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail++;
    console.log(`FAIL  ${name}  ${error?.message ?? error}`);
  }
}

// 顺序取自用户截图，消息 ID 和 QQ 号用测试值。
const teasing = { seq: 21, messageId: '201', sender: '群友甲', userId: '10001', mentions: ['10002'], text: '@吉米 说脏话了' };
const clarification = { seq: 23, messageId: '203', sender: '吉米', userId: '10002', text: '我说的是打几把游戏，你自己想歪了吧' };
const clarificationBurst = [
  { ...clarification, seq: 22, messageId: '202', text: '？' },
  clarification,
  { ...clarification, seq: 24, messageId: '204', text: '[表情]' }
];

console.log('── 1. 未读消息内联（P0-2）──');
{
  const empty = formatInlineUnreadBlock([]);
  check('空未读返回空串', empty === '');

  const longText = '头部内容' + '测'.repeat(300) + '尾部内容';
  const block = formatInlineUnreadBlock([
    { messageId: 'm1', seq: 11, sender: '小明', text: '大家好', hasMedia: true },
    { messageId: 'm2', seq: 12, sender: '小红', text: longText, poke: { targetIsSelf: true }, userId: '123456' }
  ], {
    forwardReadHint: (m) => (m.seq === 12 ? '（合并转发 id=f1）' : '')
  });
  check('<=8 条提示已全部列出且无需再调 qq_get_unread_messages',
    block.includes('共 2 条，已全部列出；无需再调 qq_get_unread_messages'));
  check('包含消息 ID、媒体事实和转发提示', block.includes('[id=m1 seq=11]')
    && block.includes('大家好 ［含媒体］') && block.includes('(QQ=123456)')
    && block.includes('（合并转发 id=f1）'));
  check('表情语气归到发件人，含义会影响接话且看不出时才查图', block.includes('结合配文和前文')
    && block.includes('按表情表达的情绪或动作意图回应发件人') && block.includes('表情的意思会影响接话、但眼下还看不出时')
    && block.includes('群友问到画面时') && !block.includes('qq_get_message_images'));
  check('动图的具体动作缺少画面依据时按语气或前文接话',
    block.includes('动图动作以清楚可见的变化为准，拿不准就按语气或前文接话'));
  check('超长单条未读按头尾截断', block.includes('头部内容') && block.includes('尾部内容') && block.includes('…')
    && !block.includes('测'.repeat(260)));

  const many = Array.from({ length: 12 }, (_, i) => ({ messageId: `m${i + 1}`, seq: i + 1, sender: '路人', text: `第${i + 1}条` }));
  const blockMany = formatInlineUnreadBlock(many);
  check('>8 条只内联最新 8 条并提示更早可调工具',
    blockMany.includes('共 12 条，以下为最新 8 条；更早的可调 qq_get_unread_messages')
    && !blockMany.includes('[id=m4 ') && blockMany.includes('[id=m5 ') && blockMany.includes('[id=m12 '));

  const render = (unread, recentMessages) => formatInlineUnreadBlock(unread, { isGroup: true, recentMessages });
  const earlierAlsoUnread = render([teasing, ...clarificationBurst], [teasing, ...clarificationBurst]);
  check('来源已经内联时只标接话关系', !earlierAlsoUnread.includes('【接话前文】')
    && earlierAlsoUnread.includes('可能在接群友甲 #201的话'));

  const robotEarlier = { isSelf: true, sender: '我', inReplyTo: '199', replyToUserId: '10002', text: '你说脏话了' };
  const robotContinuation = render(clarificationBurst, [robotEarlier, ...clarificationBurst]);
  check('群友可以自然接上一条机器人发言', robotContinuation.includes('机器人（你）［接话#199 原作者QQ=10002］')
    && robotContinuation.includes('可能在接机器人') && robotContinuation.includes(clarification.text));

  const otherTarget = { ...teasing, mentions: ['10002', '10003'] };
  check('上一条 @ 多人时只提供前文', !render([clarification], [otherTarget, clarification]).includes('可能在接'));

  const directToRobot = { ...clarification, atSelf: true, mentions: ['10000'] };
  const explicit = render([directToRobot], [teasing, directToRobot]);
  check('本条 @ 优先于前文', explicit.includes('@机器人') && !explicit.includes('可能在接群友甲'));

  const sameSpeakerFirst = { ...clarificationBurst[0], mentions: ['10000'], atSelf: true, text: '@DSH 听我解释' };
  const sameSpeaker = render([clarification], [teasing, sameSpeakerFirst, clarification]);
  check('连续分条发言可以沿用自己开头的 @', sameSpeaker.includes('[id=202 seq=22]')
    && !sameSpeaker.includes('可能在接群友甲'));

  const selfLater = { ...robotEarlier, text: '这是机器人后来才插的话' };
  const beforeOnly = render([clarification], [teasing, clarification, selfLater]);
  check('机器人后来发言不参与对原句的接话推断', beforeOnly.includes('可能在接群友甲 #201的话')
    && !beforeOnly.includes(selfLater.text));

  const quoteAndMention = { ...teasing, replyToMessageId: '-71', replyToUserId: '10004', text: '[引用 同名：我会去] @吉米 你去吗' };
  check('同名群友按 ID 区分 @ 对象和引文作者', render([quoteAndMention], []).includes('@对象=QQ=10002 引用#-71 原作者QQ=10004'));
  const longQuote = { ...quoteAndMention, text: '[引用 同名：' + '旧话'.repeat(99), plain: '@吉米 你去吗' };
  check('引文过长时保留当前发言人的独立正文', render([longQuote], []).includes('｜正文 @吉米 你去吗'));

  const old = { ...teasing, time: 1 };
  const current = { ...clarification, time: 6 * 60 * 1000 };
  check('过期前文不会被当成近期续话线索', !render([current], [old, current]).includes('【接话前文】'));

  // 合成时间线：一个人连续发文字和表情，第三人插话与显式引用另测。
  const caption = { seq: 41, messageId: '-41', sender: '甲', userId: '10001', time: 1000, text: '这局又白打了' };
  const face = { ...caption, seq: 42, messageId: '-42', time: 2000, text: '[表情14]' };
  const sticker = { ...caption, seq: 43, messageId: '-43', time: 3000, plain: '[图片]', text: '[图片]', hasMedia: true };
  const namedFace = { ...face, text: '[表情76][表情76][表情0]', media: [
    { kind: 'face', faceId: '76' }, { kind: 'face', faceId: '76' }, { kind: 'face', faceId: '0' }
  ] };
  check('已知内置表情的名称在发件人的行内出现一次',
    render([namedFace], []).includes('[id=-42 seq=42] 甲(QQ=10001)：[表情76][表情76][表情0] ［内置表情 赞、惊讶］'));
  check('未知内置表情保留原编号，文本里的占位符也不伪造名称',
    render([{ ...face, text: '[表情99999]', media: [{ kind: 'face', faceId: '99999' }] }], []).includes('：[表情99999]\n')
    && !render([{ ...face, text: '我打了一行字 [表情76]' }], []).includes('［内置表情 赞'));
  check('不同人的媒体标注留在各自消息上',
    !render([namedFace, { ...sticker, sender: '乙', userId: '10002' }], []).split('\n').find(line => line.includes('[id=-43 '))
      .includes('内置表情'));
  const later = { ...caption, seq: 44, messageId: '-44', time: 4000, text: '下一局我去吃饭' };
  const stickerBurst = render([face, sticker], [caption, face, sticker, later]);
  check('纯表情连发可以看到已经读过的同一人前文，后来发言不参与',
    stickerBurst.includes('【接话前文】\n- [id=-41 seq=41]') && stickerBurst.includes(caption.text)
    && stickerBurst.match(/［同一发件人的前文 #-41］/g)?.length === 2 && !stickerBurst.includes(later.text));
  check('同一段前文已在未读中时不重复列出',
    !render([caption, face, sticker], [caption, face, sticker]).includes('【接话前文】'));
  check('私聊也能补回同一发件人的前一句',
    formatInlineUnreadBlock([sticker], { recentMessages: [caption, sticker] }).includes('同一发件人的前文 #-41'));
  const interrupted = { ...face, sender: '甲', userId: '10002', text: '我刚进来' };
  check('中间有另一位同名群友发言时不跨发件人补配文',
    !render([sticker], [caption, interrupted, sticker]).includes(caption.text));
  const staleSticker = { ...sticker, time: caption.time + 61_000 };
  check('连续配文只关联一分钟内的前文',
    !formatInlineUnreadBlock([staleSticker], { recentMessages: [caption, staleSticker] }).includes(caption.text));
  const ask = { ...sticker, plain: '图里写的什么？[图片]', text: '图里写的什么？[图片]' };
  check('明确问图时保留当前文字和素材消息 ID，且无需补配文',
    render([ask], [caption, ask]).includes('[id=-43 seq=43]')
    && render([ask], [caption, ask]).includes(ask.plain)
    && !render([ask], [caption, ask]).includes('同一发件人的前文'));
  const quotedSticker = { ...sticker, replyToMessageId: '-51', replyToUserId: '10003' };
  const explicitQuote = render([quotedSticker], [caption, quotedSticker]);
  check('发件人给表情指定了引用时优先保留引用',
    explicitQuote.includes('引用#-51 原作者QQ=10003') && !explicitQuote.includes(caption.text));
  check('纯文字的未读提示不附带媒体说明', !render([caption], [caption]).includes('【图片和表情】'));

  // 2026-12-07 group:1000000007 事故复现：群友引用机器人发言时补回当时接话前文，且表情包不挤占「最近已说过」文字名额。
  const baseT = 1796636637000;
  const fwd = { seq: 3934, messageId: '-237189752', sender: '只会空弦', userId: '9100000008', time: baseT, text: '[转发消息 id=f-demo]' };
  const threat = { seq: 3936, messageId: '-386510212', sender: 'AAA高考志愿辅导', userId: '1000000000', time: baseT + 27_000, text: '我下次真要弄你了' };
  const botComment = { isSelf: true, sender: '我', inReplyTo: '-237189752', replyToUserId: '9100000008', time: baseT + 56_000, text: '好家伙，这黄团子穿蕾丝，我眼睛有点疼' };
  const quoteTurn3 = {
    seq: 3937, messageId: '-1944115520', sender: 'AAA高考志愿辅导', userId: '1000000000',
    atSelf: true, quoteTargetIsSelf: true, replyToMessageId: '-304196485', replyToUserId: '1000000001',
    time: baseT + 101_000,
    text: '[引用 dsh：好家伙，这黄团子穿蕾丝，我眼睛有点疼]@dsh 那就弄他',
    plain: '@dsh 那就弄他'
  };
  const turn3Block = render([quoteTurn3], [fwd, threat, botComment, quoteTurn3]);
  check('引用机器人旧发言时补回 inReplyTo 与紧邻前文（不加可能在接）',
    turn3Block.includes('【接话前文】')
    && turn3Block.includes('[id=-237189752 seq=3934]') && turn3Block.includes('[id=-386510212 seq=3936]')
    && !turn3Block.includes('可能在接'));

  const askGoGet = { seq: 3938, messageId: '137712025', sender: 'AAA高考志愿辅导', userId: '1000000000', atSelf: true, time: baseT + 115_000, text: '@dsh 你去弄@只会空弦' };
  const botGrateful = { isSelf: true, sender: '我', inReplyTo: '137712025', replyToUserId: '1000000000', time: baseT + 124_000, text: '这不好吧，他刚给我发了那么大一包图，本鱼记恩的' };
  const quoteQuestion = {
    seq: 3942, messageId: '-1787540060', sender: 'AAA高考志愿辅导', userId: '1000000000',
    atSelf: true, quoteTargetIsSelf: true, replyToMessageId: '1189031893', replyToUserId: '1000000001',
    time: baseT + 149_000,
    text: '[引用 dsh：这不好吧，他刚给我发了那么大一包图，本鱼记恩的]@dsh ？',
    plain: '@dsh ？'
  };
  const afterLater = { seq: 3943, messageId: '9999', sender: '路人', userId: '10099', time: baseT + 160_000, text: '后来的无关消息' };
  const turn6Block = render([quoteQuestion], [fwd, threat, botComment, quoteTurn3, askGoGet, botGrateful, quoteQuestion, afterLater]);
  check('无 messageId 的机器人文本也能按引文片段匹配并补回当时被问的原话，且不泄后续消息',
    turn6Block.includes('【接话前文】') && turn6Block.includes('[id=137712025 seq=3938]')
    && turn6Block.includes('@dsh 你去弄@只会空弦') && !turn6Block.includes(afterLater.text));

  const staleQuote = { ...quoteQuestion, time: botGrateful.time + 11 * 60 * 1000 };
  check('超过 10 分钟的旧引用不回捞过时前文',
    !render([staleQuote], [askGoGet, botGrateful, staleQuote]).includes('【接话前文】'));
  check('被引用的触发前文已在未读中时不重复出现在接话前文',
    !render([askGoGet, quoteQuestion], [askGoGet, botGrateful, quoteQuestion]).includes('【接话前文】'));

  const selfHistory = [
    { isSelf: true, text: '[表情包:很久以前的旧图]' },
    { isSelf: true, text: '第0条更早的话' },
    { isSelf: true, text: '好家伙，这黄团子穿蕾丝，我眼睛有点疼' },
    { isSelf: true, text: '啊？这就轮到我了' },
    { isSelf: true, text: '本鱼这么圆，不太好弄吧' },
    { isSelf: true, text: '这不好吧，他刚给我发了那么大一包图，本鱼记恩的' },
    { isSelf: true, text: '害，被发现了，本鱼确实是蹭白饭的' },
    { isSelf: true, text: '[表情包:蓝发鲸鱼女仆吃白饭，自豪用]' }
  ];
  const speech = formatMyRecentSpeech(selfHistory);
  check('最近已说过保留最近 5 条文字且表情包不挤占文字名额',
    speech.includes('好家伙，这黄团子穿蕾丝，我眼睛有点疼')
    && speech.includes('[表情包:蓝发鲸鱼女仆吃白饭，自豪用]')
    && !speech.includes('第0条更早的话')
    && !speech.includes('很久以前的旧图'));
  const onlyStickers = formatMyRecentSpeech([
    { isSelf: true, text: '[表情包:1]' },
    { isSelf: true, text: '[表情包:2]' },
    { isSelf: true, text: '[表情包:3]' }
  ]);
  check('纯表情历史仍保留最近 2 条占位不留空',
    !onlyStickers.includes('[表情包:1]') && onlyStickers.includes('[表情包:2]') && onlyStickers.includes('[表情包:3]'));

  // 2026-12-08 01:33 事故复现：内联未读与接话前文必须带发送时刻与距今时长，让模型不再把 00:15 的图当成 01:33 刚发。
  const incidentNow = new Date(2026, 11, 8, 1, 33, 15).getTime();
  const gifAt0015 = {
    seq: 5152, messageId: '1313845957', sender: '群友I', userId: '1000000008',
    time: new Date(2026, 11, 8, 0, 15, 21).getTime(), text: '[图片]', hasMedia: true
  };
  const msgAt0106 = {
    seq: 5153, messageId: '204127836', sender: '群友乙', userId: '1000000000',
    time: new Date(2026, 11, 8, 1, 6, 5).getTime(), text: '测试文本'
  };
  const freshAt0133 = {
    seq: 5154, messageId: '204127837', sender: '群友丙', userId: '9200000009',
    time: incidentNow - 15_000, text: '刚发的消息'
  };
  const timedUnread = formatInlineUnreadBlock([gifAt0015, msgAt0106, freshAt0133], {
    isGroup: true, recentMessages: [gifAt0015, msgAt0106, freshAt0133], now: incidentNow
  });
  check('真实时间戳的内联未读附带时刻与相对年龄',
    timedUnread.includes('[id=1313845957 seq=5152] [00:15 · 1小时17分前]')
    && timedUnread.includes('[id=204127836 seq=5153] [01:06 · 27分钟前]')
    && timedUnread.includes('[id=204127837 seq=5154] [01:33 刚刚]'));
}

console.log('\n── 2. 同会话增量注入与按需提示（P0-1）──');
{
  const metrics = new Map();
  let sessionId = 'sess-1';
  let roleName = '大肥鱼';
  let roleDigest = '【角色摘要】' + '人设细节。'.repeat(120);
  let staticPack = '【长期记忆包】' + '历史事件摘要。'.repeat(80);
  let recallText = '';
  let stickerPlan = null;
  let ttsReady = true;
  const ttsConfig = { enabled: true, provider: 'cosyvoice3', voiceMode: 'model', probability: 0.08 };
  const toolFlags = { sendVoice: true, sendMessage: true };
  const hiddenTools = new Set();
  let unread = [{ messageId: '101', seq: 1, sender: '群友A', text: '今天吃啥呀' }];
  const recentMessages = [
    { messageId: '100', seq: 0, sender: '群友B', text: '刚才聊到午饭' },
    { messageId: '101', seq: 1, sender: '群友A', text: '今天吃啥呀' }
  ];
  const { buildTokenAskLineV2 } = createContentRequestPolicy({ cfg: {} });

  const wake = createWakePromptBuilder({
    role: {
      roleFor: () => roleName,
      currentRoleHintV2: () => '完整卡',
      roleTextFor: () => roleDigest,
      capabilityVisible: (name) => !hiddenTools.has(name)
    },
    social: {
      getSocialV2State: () => ({
        agentToken: 'tok-1',
        unread,
        recentMessages,
        wakeConfig: { mode: 'active', recommendedHint: '推荐潜水说明'.repeat(20) },
        pendingWakeMessage: null,
        lastAiReplyAt: 0
      }),
      cfg: {
        socialV2: {
          tools: toolFlags,
          tts: ttsConfig,
          sticker: { enabled: true, includeInPrompt: true, promptMaxStickers: 8 },
          wake: { preSleepWaitEnabled: true, preSleepWaitMs: 60000, recommendedHint: '沉睡说明'.repeat(25) }
        }
      },
      getTtsEngine: () => ({ available: () => ttsReady }),
      formatParticipationV2: () => '',
      looksLikeUnfinished: () => false,
      findCallers: () => Object.assign([], { answered: [], pending: [], blocking: [], optional: [] }),
      getSessionId: () => sessionId
    },
    memory: {
      formatMemoryV2: () => '短期记忆一段',
      contextCfg: () => ({ memoryPackChars: 1500, recallAuditKeep: 200 }),
      stateDir: '/tmp/qqb-p0-saving',
      loadEpisodes: () => [],
      loadCompactions: () => [],
      loadLongTermMemory: () => ({}),
      formatMemoryPack: () => staticPack,
      formatSharedMemoryForWake: () => '',
      buildGapNotice: () => '',
      buildRecallLine: () => recallText,
      companionMemoryForWake: () => ({ profile: '', state: '', recall: '' })
    },
    stickers: {
      planStickerV2: () => stickerPlan,
      getStickerEntries: () => [{ id: 's1', remark: '哈哈' }],
      stickerCacheOpts: () => ({}),
      buildStickerNudge: (p) => `【本轮建议发表情】${p.moodLabel}`,
      buildStickerStrategyHint: () => '【表情包策略】' + '表情规则。'.repeat(40),
      buildStickerContext: () => '【可用表情】' + '表情清单。'.repeat(40)
    },
    policy: {
      buildComplyLine: () => '',
      buildTokenAskLine: buildTokenAskLineV2
    },
    metrics: {
      contextMetrics: metrics,
      log: () => {}
    }
  });

  const p1 = wake.buildWakePrompt('group:1', 'question');
  check('首轮注入完整静态基线与内联未读',
    p1.includes('【角色摘要】') && p1.includes('【长期记忆包】')
    && p1.includes('【内部信息不外泄】') && p1.includes('【反AI味】')
    && p1.includes('【沉睡前强制等待】') && p1.includes('【表情包策略】')
    && p1.includes('【功能介绍】') && p1.includes('【语音】你能发语音')
    && p1.includes('【Token 用量】') && p1.includes('[id=101 seq=1]'));
  check('有内联未读时省略重复的「最近一条/最近几条」状态段',
    !p1.includes('最近一条来自') && !p1.includes('最近几条（用 messageId'));
  check('首次唤醒只有简短表情策略，没有固定常用榜', !p1.includes('【可用表情】'));

  const p2 = wake.buildWakePrompt('group:1', 'question');
  check('同会话第 2 轮显著瘦身（跳过未变静态块与未命中按需能力）',
    p2.length < p1.length * 0.45
    && p2.includes('【当前角色】大肥鱼（人设同本会话前文）')
    && !p2.includes('【角色摘要】') && !p2.includes('【长期记忆包】')
    && !p2.includes('【内部信息不外泄】') && !p2.includes('【反AI味】')
    && !p2.includes('【沉睡前强制等待】') && !p2.includes('【表情包策略】')
    && !p2.includes('【功能介绍】') && !p2.includes('【语音】你能发语音')
    && !p2.includes('【Token 用量】')
    && p2.includes('[id=101 seq=1]'));
  check('普通热轮次提示同一次发送携带自动语音读法', p2.includes('【自动语音】qq_send_message')
    && p2.includes('voice.instruction') && p2.includes('voice.emphasis') && p2.includes('voice.speed'));

  // 动态检索每轮始终注入
  recallText = '【相关回忆】上次聊过拉面';
  const p2Recall = wake.buildWakePrompt('group:1', 'question');
  check('动态回忆在热轮次始终注入', p2Recall.includes('【相关回忆】上次聊过拉面') && !p2Recall.includes('【长期记忆包】'));
  recallText = '';

  // 按需触发：菜单 / 语音 / Token / 表情掷中
  unread = [{ messageId: '102', seq: 2, sender: '群友A', text: '你会什么功能？顺便发个语音看看今日token用量' }];
  stickerPlan = { moodLabel: '开心', picks: [{ id: 's1' }] };
  const pOnDemand = wake.buildWakePrompt('group:1', 'question');
  check('热轮次命中关键词与表情掷中时按需注入对应段',
    pOnDemand.includes('【功能介绍】') && pOnDemand.includes('【语音】你能发语音')
    && pOnDemand.includes('【Token 用量】') && pOnDemand.includes('【本轮建议发表情】开心'));

  hiddenTools.add('qq_send_voice');
  const pAutoOnly = wake.buildWakePrompt('group:1', 'question');
  check('收窄工具档位隐藏主动语音时仍可为自动语音指定读法',
    pAutoOnly.includes('【自动语音】') && !pAutoOnly.includes('【语音】你能发语音'));
  hiddenTools.clear();
  toolFlags.sendVoice = false;
  const pExplicitDisabled = wake.buildWakePrompt('group:1', 'question');
  check('主动语音开关只控制主动语音提示',
    pExplicitDisabled.includes('【自动语音】') && !pExplicitDisabled.includes('【语音】你能发语音'));
  toolFlags.sendVoice = true;
  ttsConfig.probability = 0;
  const pZeroProbability = wake.buildWakePrompt('group:1', 'question');
  check('自动转语音概率为零时仍保留主动语音提示',
    !pZeroProbability.includes('【自动语音】') && pZeroProbability.includes('【语音】你能发语音'));
  ttsConfig.probability = 0.08;
  ttsConfig.voiceMode = 'fixed';
  const pFixedVoice = wake.buildWakePrompt('group:1', 'question');
  check('固定模式不提示模型选择自动语音读法', !pFixedVoice.includes('【自动语音】'));
  ttsConfig.voiceMode = 'model';
  ttsReady = false;
  const pEngineUnavailable = wake.buildWakePrompt('group:1', 'question');
  check('引擎不可用时省略主动与自动语音提示',
    !pEngineUnavailable.includes('【自动语音】') && !pEngineUnavailable.includes('【语音】你能发语音'));
  ttsReady = true;
  toolFlags.sendMessage = false;
  check('统一发送工具停用时省略自动语音读法',
    !wake.buildWakePrompt('group:1', 'question').includes('【自动语音】'));
  toolFlags.sendMessage = true;

  unread = [{ messageId: '103', seq: 3, sender: '群友A', text: '哈哈好啊' }];
  stickerPlan = null;

  // 角色变化立即重注角色卡
  roleName = '林黛玉';
  roleDigest = '【角色摘要】林黛玉新设定';
  const pRoleChange = wake.buildWakePrompt('group:1', 'question');
  check('切换角色立即注入新角色摘要', pRoleChange.includes('【角色摘要】林黛玉新设定'));

  // 静态记忆变化立即重注记忆
  staticPack = '【长期记忆包】新增一条记忆';
  const pMemChange = wake.buildWakePrompt('group:1', 'question');
  check('静态记忆变化立即重注', pMemChange.includes('【长期记忆包】新增一条记忆'));

  // 压缩后（lastCompactionAt 变化）全量重注
  const curM = metrics.get('group:1') || {};
  metrics.set('group:1', { ...curM, lastCompactionAt: 1700000123456 });
  const pAfterCompact = wake.buildWakePrompt('group:1', 'question');
  check('DSH 压缩后自动全量重注静态基线',
    pAfterCompact.includes('【角色摘要】林黛玉新设定') && pAfterCompact.includes('【内部信息不外泄】')
    && pAfterCompact.includes('【长期记忆包】新增一条记忆'));

  // 压缩后下一轮再次恢复增量模式
  const pAfterCompactWarm = wake.buildWakePrompt('group:1', 'question');
  check('压缩重注后下一轮恢复增量瘦身', !pAfterCompactWarm.includes('【内部信息不外泄】'));

  // 连续 8 轮定期刷新静态记忆
  let refreshedAt8 = false;
  for (let i = 0; i < 8; i++) {
    const p = wake.buildWakePrompt('group:1', 'question');
    if (p.includes('【长期记忆包】新增一条记忆')) refreshedAt8 = true;
  }
  check('同会话达到 8 轮自动刷新一次静态记忆', refreshedAt8);

  // resetSession 或切换 sessionId 后重新全量注入
  wake.resetSession(sessionId);
  const pAfterReset = wake.buildWakePrompt('group:1', 'question');
  check('resetSession 后下一轮全量重注', pAfterReset.includes('【内部信息不外泄】'));

  sessionId = 'sess-2';
  const pNewSession = wake.buildWakePrompt('group:1', 'question');
  check('切换新 sessionId 后全量重注', pNewSession.includes('【内部信息不外泄】'));

  unread = clarificationBurst;
  recentMessages.splice(0, recentMessages.length, teasing, ...clarificationBurst);
  const groupContinuation = wake.buildWakePrompt('group:1', 'anyMessage');
  check('截图复现：真实唤醒包含已读的一条 @、发言人 ID 与接话对象', groupContinuation.includes('【接话前文】')
    && groupContinuation.includes('群友甲(QQ=10001)［@对象=QQ=10002］')
    && groupContinuation.includes('吉米(QQ=10002)［可能在接群友甲 #201的话］：' + clarification.text)
    && groupContinuation.includes('群友之间的对话默认旁观'));

  unread = [{ ...teasing, text: '@吉米 你用了多少token', addressedElsewhere: true }];
  const thirdPartyAsk = wake.buildWakePrompt('group:1', 'anyMessage');
  check('真实唤醒不会强制回应给别人的用量问题', !thirdPartyAsk.includes('本轮必须调 qq_token_report'));
  unread = [{ ...teasing, text: '@DSH 你用了多少token', mentions: ['10000'], atSelf: true }];
  const addressedAsk = wake.buildWakePrompt('group:1', 'atMention');
  check('真实唤醒保留对明确 @ 的用量查询', addressedAsk.includes('本轮必须调 qq_token_report'));

  // 主动机会遇到较旧未读时，状态栏与唤醒原因都应显式提示距今时长，避免延迟挖坟。
  const oldTime = Date.now() - 25 * 60 * 1000;
  unread = [{ messageId: '801', seq: 801, sender: '群友旧', userId: '10088', time: oldTime, text: '[图片]', hasMedia: true }];
  const staleProactive = wake.buildWakePrompt('group:1', 'proactiveCheck');
  check('主动机会遇到旧未读时提示最新未读时长并提醒不必补回冷却表情',
    staleProactive.includes('最新未读 25分钟前')
    && staleProactive.includes('已冷却的闲聊或单张表情不必补回'));
}

console.log('\n── 3. 黑话词库按会话去重注入（P0-1）──');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slang-p0-'));
  try {
    const runtimeState = {
      mode: { dshReady: true },
      slang: { entries: [] }
    };
    const svc = createSlangService({
      slangApi: { ...learner, available: () => true },
      cfg: { slang: { enabled: true, injectMax: 20 } },
      stateDir: tmp,
      runtimeState,
      api: {},
      unwrap: (r) => r
    });
    runtimeState.slang.entries.push({ content: '绝绝子', status: 'confirmed', meaning: '太绝了' });

    const legacy1 = svc.withSlangContext('正文');
    const legacy2 = svc.withSlangContext('正文');
    check('不传 sessionId 时保持每次全量注入（兼容旧调用）',
      legacy1.includes('绝绝子') && legacy2.includes('绝绝子'));

    const s1 = svc.withSlangContext('正文', { sessionId: 's-1', compactionAt: 0 });
    const s2 = svc.withSlangContext('正文', { sessionId: 's-1', compactionAt: 0 });
    check('同会话首轮注入黑话、次轮未变化则跳过',
      s1.includes('绝绝子') && !s2.includes('绝绝子') && s2.includes('【当前时间】') && s2.endsWith('\n\n正文'));

    runtimeState.slang.entries.push({ content: '破防了', status: 'confirmed', meaning: '心态崩了' });
    const s3 = svc.withSlangContext('正文', { sessionId: 's-1', compactionAt: 0 });
    check('黑话词库新增已确认词条后自动重注', s3.includes('破防了'));

    const s4 = svc.withSlangContext('正文', { sessionId: 's-1', compactionAt: 99999 });
    check('压缩时间戳变化后自动重注黑话', s4.includes('破防了'));

    svc.resetSlangSession('s-1');
    const s5 = svc.withSlangContext('正文', { sessionId: 's-1', compactionAt: 99999 });
    check('resetSlangSession 后重新注入黑话', s5.includes('破防了'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
