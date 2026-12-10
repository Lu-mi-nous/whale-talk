// 表情语境、低频轮换和投递去重回归。
import { selectStickerContext, explicitStickerRequest, stickerRecentIds } from '../src/pipeline/sticker-context.js';
import { createSendQueue } from '../src/pipeline/send-queue.js';
import { createQQSender } from '../src/pipeline/qq-send.js';
import fs from 'node:fs';
import path from 'node:path';
import { readConsoleSource } from './lib/console-src.mjs';
import { readConsoleUiSource } from './lib/console-ui-src.mjs';

let pass = 0, fail = 0;
const check = (n, c, e = '') => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? '  ' + e : ''}`); };

const root = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Z]:)/, '$1') + '/..';

const wakeSrc = fs.readFileSync(path.join(root, 'src', 'pipeline', 'wake.js'), 'utf8');
const consoleServerSrc = readConsoleSource();
const html = readConsoleUiSource({ unescape: true });

const { MOOD_RULES, moodOfSticker, moodOfText, pickStickerCandidates, buildStickerNudge } =
  await import('../plugins/stickers/lib/sticker-pick.js');

// 构造一组典型表情（对应真实库里的备注格式）
const LIB = [
  { id: 'a', md5: 'MD5_A', desc: '蓝发女仆小鲸鱼无语脸，被吐槽时用', useCount: 10 },
  { id: 'b', md5: 'MD5_B', desc: '鲸鱼娘在米饭里翻滚打滚，搞笑用', useCount: 4 },
  { id: 'c', md5: 'MD5_C', desc: '鲸鱼娘脸红女仆装，害羞用', useCount: 2 },
  { id: 'd', md5: 'MD5_D', desc: '戴狐面具白团子挥手，打招呼用', useCount: 1 },
  { id: 'e', md5: 'MD5_E', desc: '灰发女孩眯眼撇嘴，无语旁观用', useCount: 3 },
  { id: 'f', md5: 'MD5_F', desc: '', useCount: 0 }
];

// ── 1. 语气分类 ──
console.log('── 1. 语气分类 ──');
{
  check('有语气规则表', MOOD_RULES.length >= 6, `${MOOD_RULES.length} 类`);
  check('每条规则有 mood/label/words',
    MOOD_RULES.every((r) => r.mood && r.label && Array.isArray(r.words) && r.words.length));

  // 从备注推断表情的语气
  check('表情"无语脸"归到无语', moodOfSticker(LIB[0]) === 'speechless');
  check('表情"搞笑用"归到搞笑', moodOfSticker(LIB[1]) === 'laugh');
  check('表情"脸红"归到害羞', moodOfSticker(LIB[2]) === 'shy');
  check('表情"挥手"归到打招呼', moodOfSticker(LIB[3]) === 'greet');
  check('无备注的表情不硬猜', moodOfSticker(LIB[5]) === '');

  // 从回复文本判断语气
  check('"哈哈哈哈" → 搞笑', moodOfText('哈哈哈哈笑死我了') === 'laugh');
  check('"行吧，随你" → 无语', moodOfText('行吧，随你') === 'speechless');
  check('"？？" → 疑惑', moodOfText('？？你在说什么') === 'confused');
  check('"晚安" → 打招呼', moodOfText('晚安啦') === 'greet');
  // 这条是修 bug 的断言：「哇你好厉害啊」原来因为含"你好"被分到 greet
  check('"你好厉害" → 得意（不被"你好"抢走）', moodOfText('哇你好厉害啊') === 'proud');
  check('普通陈述不硬判语气', moodOfText('今天天气不错') === '');
}


console.log('\n── 2. 语境与候选轮换 ──');
{
  const context = selectStickerContext({
    activeWakeMessage: { messageId: '11', replyToMessageId: '10', text: '真的假的？', userId: '8', time: 300 },
    unread: [{ messageId: '12', text: '晚安啦', userId: '9', time: 400 }],
    recentMessages: [
      { messageId: '10', text: '出发时间改到明晚八点', userId: '7', time: 200 },
      { messageId: '9', text: '说到猫粮我就想笑死', userId: '8', time: 250 }
    ]
  });
  check('用唤醒对象与被引用内容，比群里更新但无关的消息优先', context.targetText === '真的假的？'
    && context.contextTexts.length === 1 && context.contextTexts[0].includes('明晚八点'));

  const alternatives = [
    ...LIB,
    { id: 'low', md5: 'MD5_LOW', desc: '小鲸鱼摊手，没话说用', useCount: 0 },
    { id: 'quiet', md5: 'MD5_QUIET', desc: '只是角色的名字', tags: ['无语', '撒娇'], useCount: 100 },
    { id: 'comfort', md5: 'MD5_COMFORT', desc: '摸摸头安慰', useCount: 0 },
    { id: 'confirm', md5: 'MD5_CONFIRM', desc: '点头确认', useCount: 0 },
    { id: 'doubt', md5: 'MD5_DOUBT', desc: '兔子冒问号', useCount: 1 },
    { id: 'deadpan', md5: 'MD5_DEADPAN', desc: '懂了但装正经，和熟人接梗用' },
    { id: 'harsh', md5: 'MD5_HARSH', desc: '指着别人哈哈大笑，嘲笑用' }
  ];
  const choose = (opts) => pickStickerCandidates(alternatives, { random: () => 0.2, ...opts }).picks.map((p) => p.id);
  const speechless = choose({ targetText: '行吧，随你', max: 10 });
  check('最多三张且同语气允许多个替代', speechless.length === 3
    && speechless.every((id) => ['MD5_A', 'MD5_E', 'MD5_LOW', 'MD5_QUIET'].includes(id)));
  check('最低频的同类有一个名额', speechless.includes('MD5_LOW'));
  check('情绪弱时可用已筛出的相关上文', choose({ targetText: '嗯嗯嗯？', contextTexts: ['行吧，随你'] }).includes('MD5_LOW'));
  check('没有明确语气的普通提问可直接回文字', choose({ targetText: '文件几点交？' }).length === 0);
  check('语境冲突时不随意扩大候选类别', choose({ targetText: '这件事你觉得呢？', contextTexts: ['行吧', '哈哈哈哈'] }).length === 0);
  check('严重场景跳过即使之前在开玩笑', choose({ targetText: '家人刚去世', contextTexts: ['哈哈哈哈'] }).length === 0);
  check('倾诉给安慰，避免混入其它类别', choose({ targetText: '我很难过，想哭' }).join() === 'MD5_COMFORT');
  check('反问确认提供确认与疑惑，模型可按实际回复选', ['MD5_CONFIRM', 'MD5_DOUBT'].every((id) => choose(context).includes(id)));
  check('激烈嘲笑不参与普通接梗', !choose({ targetText: '哈哈哈哈哈' }).includes('MD5_HARSH'));
  check('装正经的回应优先同一个梗', choose({ targetText: '咱们就装正经' }).join() === 'MD5_DEADPAN');
  check('一图可同时用于两种场景', choose({ targetText: '贴贴' }).includes('MD5_QUIET')
    && choose({ targetText: '行吧', recentIds: ['MD5_A', 'MD5_E'] }).includes('MD5_QUIET'));
  check('同语气用尽时不从最近发送回填', !choose({ targetText: '行吧，随你', recentIds: ['a', 'md5_e', 'MD5_LOW', 'MD5_QUIET'] }).length);
  check('候选数可以设成一张且保有低频机会', choose({ targetText: '行吧，随你', max: 1 }).join() === 'MD5_LOW');
  check('空库安全', pickStickerCandidates([], { targetText: '哈哈哈哈' }).picks.length === 0);

  const replay = [
    { id: 'old1', md5: 'old1', desc: '压力一只蓝色大肥鱼？女仆装小鲸鱼', useCount: 55 },
    { id: 'old2', md5: 'old2', desc: '白兔歪头冒泡「真的吗」，疑问用', useCount: 51 },
    { id: 'less', md5: 'less', desc: '橘白猫满脸问号，懵圈用', useCount: 8 },
    { id: 'other', md5: 'other', desc: '黄帽猫猫臭脸，不爽用', useCount: 24 }
  ];
  const picked = pickStickerCandidates(replay, { targetText: '这是怎么回事？', recentIds: ['old1', 'old2'] });
  check('12 月 3 日场景只推相关低频图', picked.picks.length === 1 && picked.picks[0].id.toLowerCase() === 'less');

  // 日常闲聊兜底（allowGeneral: true）：让 15% 概率在普通群聊也能生效，同时守住严重场景/排重/禁用图边界
  const generalPool = [
    ...alternatives,
    { id: 'ref', md5: 'MD5_REF', desc: '鲸鱼娘女仆装三视图，画风参考用', useCount: 0 },
    { id: 'gen', md5: 'MD5_GEN', desc: '好图偷了，v50小鲸鱼', useCount: 0 },
    { id: 'bye', md5: 'MD5_BYE', desc: '挥手道别，晚安用', useCount: 0 },
    { id: 'cry', md5: 'MD5_CRY', desc: '小猫哭脸，委屈用', useCount: 0 }
  ];
  const casual = pickStickerCandidates(generalPool, { targetText: '给你🦐', allowGeneral: true, random: () => 0.2 });
  const casualIds = casual.picks.map((p) => p.id);
  check('日常闲聊兜底返回多样候选且留低频席位', casual.mood === 'general' && casual.picks.length >= 3 && casual.picks.length <= 5
    && casual.picks.some((p) => p.useCount === 0));
  check('日常闲聊兜底排除无备注/三视图/嘲讽/道别/委屈图',
    ['MD5_F', 'MD5_REF', 'MD5_HARSH', 'MD5_BYE', 'MD5_CRY'].every((id) => !casualIds.includes(id)));
  check('日常闲聊兜底仍遵守最近发送排重',
    !pickStickerCandidates(generalPool, { targetText: '给你🦐', allowGeneral: true, recentIds: casualIds, random: () => 0.2 })
      .picks.some((p) => casualIds.includes(p.id)));
  check('日常闲聊兜底排除 reference 标签图',
    !pickStickerCandidates([...generalPool, { id: 'r2', md5: 'MD5_REF2', desc: '测试立绘', tags: ['reference'], useCount: 0 }],
      { targetText: '给你🦐', allowGeneral: true, random: () => 0.2 }).picks.some((p) => p.id === 'MD5_REF2'));
  check('日常闲聊兜底在严重场景必须拦截',
    pickStickerCandidates(generalPool, { targetText: '家人刚去世', allowGeneral: true }).picks.length === 0
    && pickStickerCandidates(generalPool, { targetText: '嗯', contextTexts: ['刚进急诊抢救'], allowGeneral: true }).picks.length === 0);
}

console.log('\n── 3. 提示与发图去重 ──');
{
  const nudge = buildStickerNudge(pickStickerCandidates(LIB, { targetText: '行吧，随你' }));
  check('候选提示给标识且允许只回文字', /【本轮表情候选】/.test(nudge) && /md5=MD5_A/.test(nudge)
    && /只回文字/.test(nudge) && !/必须发|第 1 个/.test(nudge));
  check('空候选不生成提示', buildStickerNudge({ picks: [] }) === '');

  const entry = { id: 's1', md5: 'AAAA', desc: '白兔歪头冒泡「真的吗」，疑问用', url: 'https://img.example.com/a' };
  const others = { id: 's2', md5: 'BBBB', desc: '兔子挥手道别', url: 'https://img.example.com/b' };
  const active = { messageId: '-73', seq: 8, text: '@大肥鱼再发一次「白兔歪头」', atSelf: true };
  const state = { recentStickers: ['unused','1','2','3','4','5','aaaa'], wakeSeqAt: 8, activeWakeMessage: active };
  const entries = [entry, others];
  check('按实际近六次投递比较', stickerRecentIds(state).join() === '1,2,3,4,5,AAAA');
  check('实际点名能核对到唯一图片', explicitStickerRequest(state, null, entry, entries) === '-73'
    && explicitStickerRequest(state, null, others, entries) === '');
  check('从引用可确认要求重复刚发的那张', explicitStickerRequest({
    ...state, activeWakeMessage: { ...active, text: '把这张再发一次', replyToMessageId: '42' },
    recentMessages: [{ isSelf: true, messageId: '42', sticker: { id: 's1' } }]
  }, null, entry, entries) === '-73');
  check('泛泛索要或过往请求无法解锁', explicitStickerRequest({ ...state, activeWakeMessage: { ...active, text: '发个表情包' } }, null, entry, entries) === ''
    && explicitStickerRequest({ ...state, wakeSeqAt: 0 }, null, entry, entries) === '');

  let deliveries = 0;
  let failNext = false;
  const sender = createQQSender({
    sendQueue: createSendQueue(), cfg: {}, log: () => {}, randInt: () => 0,
    sleep: async () => {}, recordSentMessage: () => {},
    syncStickerLibrary: async () => ({ entries }), getStickerEntries: () => entries,
    findSticker: (list, ref) => list.find((e) => [e.id, e.md5].includes(ref)), validateFetchUrl: async () => {},
    fetchImpl: async () => {
      if (failNext) return Response.json({ status: 'error', retcode: 1 });
      deliveries++;
      return Response.json({ status: 'ok', retcode: 0, data: { message_id: deliveries } });
    },
    markStickerUsed: () => ({ entries, entry }), setStickerEntries: () => {}, saveStickerStoreSafe: () => {}
  });
  const autoState = { recentStickers: [] };
  const calls = await Promise.allSettled([
    sender.sendStickerV2('group:1', 's1', { stickerState: autoState }),
    sender.sendStickerV2('group:1', 'AAAA', { stickerState: autoState })
  ]);
  check('同群并发的两种表情标识只实际投递一次', deliveries === 1 && autoState.recentStickers.join() === 'AAAA'
    && calls.filter((c) => c.reason?.code === 'RECENT_STICKER').length === 1);
  await sender.sendStickerV2('group:1', 's1', { stickerState: state });
  const blocked = await sender.sendStickerV2('group:1', 's1', { stickerState: state }).catch((e) => e);
  check('一次点名只能放行一次', deliveries === 2 && blocked.code === 'RECENT_STICKER');
  failNext = true;
  const failedState = { recentStickers: [] };
  await sender.sendStickerV2('group:2', 's1', { stickerState: failedState }).catch(() => {});
  check('投递失败不占防重名额', failedState.recentStickers.length === 0);
}

console.log('\n── 4. 桥接接线 ──');
{
  check('命中时注入当前候选', /deps\.buildStickerNudge\(stickerPlan\)/.test(wakeSrc));
  check('唤醒不注入常用榜', !/deps\.buildStickerContext/.test(wakeSrc));
  check('配置保存时 clamp 概率', /merged\.sticker\.autoNudgeProbability = Math\.min\(1, Math\.max\(0/.test(consoleServerSrc));
  check('保存的候选上限为三', /merged\.sticker\.autoNudgeCandidates = Math\.min\(3, Math\.max\(1/.test(consoleServerSrc));
  // 控制台
  check('控制台有开关', /id="v2StickerAutoNudge"/.test(html));
  check('控制台有概率输入', /id="v2StickerNudgeProb"/.test(html));
  check('控制台有间隔输入', /id="v2StickerNudgeGapSec"/.test(html));
  check('控制台有每小时上限', /id="v2StickerNudgePerHour"/.test(html));
  check('控制台有候选数量', /id="v2StickerNudgeCandidates"/.test(html));
  check('控制台加载时回填', /document\.getElementById\('v2StickerAutoNudge'\)\.checked/.test(html));
  check('控制台保存时提交', /autoNudge: document\.getElementById\('v2StickerAutoNudge'\)\.checked/.test(html));
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
