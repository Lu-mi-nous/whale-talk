// 跨群唤醒隔离回归测试（2026-11-18 用户反馈：「当一个群里唤醒机器人后会导致其他群里也同时被唤醒」）。
//
// 真实数据来源（从 state/social-v2.json 的 1,688 条历史唤醒与 state/bridge.log 实测提取）：
//   1. 2026-11-17 13:03:14 CST：group:100002015 被唤醒后，DSH 探活瞬时抖动使 dshReady 翻转
//      false→true，dshWatch 在运行中途重跑 scheduleStartupBackfillV2()，把其余 5 个有闲聊未读的
//      潜水群按 +6s 步进同时拉起（13:03:34 / 13:03:46 / 13:03:52 / 13:03:58 / 13:04:16）；
//   2. 2026-11-18 12:15:34 CST：桥接重启后 scheduleStartupBackfill 只看 unread.length > 0，
//      把静默 60 分钟的 group:1000000007 等 4 个群同时唤醒并绕过 decisionGate + 触发强催发表情；
//   3. qq_set_wake_config 收尾未清理 <= wakeSeqAt 的已读与水位，导致已正常收尾的潜水会话残留未读与水位。
import { createDshWatch } from '../src/bridge/dsh-watch.js';
import { createSocialService } from '../src/social-service.js';
import { createSocialReadCommands } from '../src/console/commands/social-read.js';
import { createWakePromptBuilder } from '../src/pipeline/wake.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

console.log('── 1. dshWatch 探活防抖与单进程启动补投幂等 ──');
{
  let dshReady = false;
  let probeShouldFail = false;
  let backfillCalls = 0;
  let flushCalls = 0;
  const sleepRestored = [];
  const logs = [];
  const conversations = new Map([
    ['group:9100000001', {}],
    ['group:1000000007', {}]
  ]);

  const watch = createDshWatch({
    api: {
      host: {
        async describe() {
          if (probeShouldFail) throw new Error('DSH busy compacting');
          return { result: { ok: true, value: {} } };
        }
      }
    },
    refreshMode: async () => {},
    getDshReady: () => dshReady,
    setDshReady: (v) => { dshReady = v; },
    getCurrentMode: () => 'whale',
    setLastMode: () => {},
    getSocialV2: () => ({ conversations }),
    setupSleepTimerV2: (k) => sleepRestored.push(k),
    scheduleProactiveCheckV2: () => {},
    scheduleStartupBackfillV2: () => { backfillCalls += 1; },
    flushQueue: async () => { flushCalls += 1; },
    slangWindows: new Map(),
    maybeQueueSlangExtraction: () => {},
    startSentSweep: () => {},
    failThreshold: 2,
    log: (m) => logs.push(String(m))
  });

  // 必须放行：进程首次连上 DSH 时执行一次启动补投
  await watch.checkDsh();
  check('首次就绪置 dshReady=true 并触发一次启动补投', dshReady === true && backfillCalls === 1 && flushCalls === 1);

  // 必须拦截：某群唤醒触发大上下文加载导致单次探活超时，不得把 dshReady 翻转成 false
  probeShouldFail = true;
  await watch.checkDsh();
  check('必须拦截：单次探活抖动不翻转 dshReady', dshReady === true);

  probeShouldFail = false;
  await watch.checkDsh();
  check('必须拦截：单次抖动恢复后绝不重跑启动补投', backfillCalls === 1 && flushCalls === 1);

  // 必须拦截：DSH 真重启（连续 2 次探活失败 → dshReady=false → 再恢复），只 flushQueue 不重跑全量启动补投
  probeShouldFail = true;
  await watch.checkDsh();
  await watch.checkDsh();
  check('连续达到阈值探活失败后标记 dshReady=false', dshReady === false);

  probeShouldFail = false;
  await watch.checkDsh();
  check('必须拦截：运行中 DSH 重连恢复只跑 flushQueue，不重跑启动补投叫醒其它群',
    dshReady === true && backfillCalls === 1 && flushCalls === 2);
}

console.log('\n── 2. 慢探活并发重入保护 ──');
{
  let releaseProbe = null;
  let describeCount = 0;
  let dshReady = false;
  const watch = createDshWatch({
    api: {
      host: {
        describe: () => {
          describeCount += 1;
          return new Promise((resolve) => { releaseProbe = () => resolve({ result: { ok: true } }); });
        }
      }
    },
    refreshMode: async () => {},
    getDshReady: () => dshReady,
    setDshReady: (v) => { dshReady = v; },
    getCurrentMode: () => 'whale',
    setLastMode: () => {},
    getSocialV2: () => ({ conversations: new Map() }),
    setupSleepTimerV2: () => {},
    scheduleProactiveCheckV2: () => {},
    scheduleStartupBackfillV2: () => {},
    flushQueue: async () => {},
    slangWindows: new Map(),
    maybeQueueSlangExtraction: () => {},
    startSentSweep: () => {}
  });

  const p1 = watch.checkDsh();
  const p2 = watch.checkDsh();
  check('必须拦截：慢探活未返回前重复触发复用同一 Promise，不并发竞争', p1 === p2 && describeCount === 1);
  releaseProbe();
  await p1;
  check('慢探活完成后状态正常收敛', dshReady === true);
}

console.log('\n── 3. 多群隔离联调：A 群被唤醒时 B/C/D 潜水群零误唤醒 ──');
{
  const nowMs = 1_794_975_600_000;
  const conversations = new Map();
  const makeGroup = (unread, extra = {}) => ({
    pendingWakeTimer: null,
    pendingWakeReason: null,
    sleepTimer: null,
    replyCheckTimer: null,
    proactiveTimer: null,
    pendingWakeReasons: [],
    answeredSeqs: [],
    wakeSeqAt: 0,
    lastActionAt: nowMs - 120_000,
    wakeConfig: { mode: 'diving', infinite: true, batchWindowMs: 8000, lastWakeAt: nowMs - 180_000, triggers: { atMention: true, anyMessage: false } },
    recentMessages: [],
    unread,
    ...extra
  });

  // 复现 2026-11-17 / 2026-11-18 现场：4 个群都有积压闲聊未读
  conversations.set('group:100002015', makeGroup([
    { seq: 2812, sender: '达妮娅的西西', text: '@大肥鱼 看看这个', plain: '@大肥鱼 看看这个', atSelf: true, isSelf: false, time: nowMs - 1000 }
  ]));
  conversations.set('group:9100000001', makeGroup([
    { seq: 17700, sender: '群友A', text: '今天抽谁', plain: '今天抽谁', isSelf: false, time: nowMs - 30_000 }
  ]));
  conversations.set('group:1000000002', makeGroup([
    { seq: 1812, sender: '群友B', text: '不到两块一瓶', plain: '不到两块一瓶', isSelf: false, time: nowMs - 900_000 }
  ]));
  conversations.set('group:1000000007', makeGroup([
    { seq: 1310, sender: '群友C', text: '没有人类了', plain: '没有人类了', isSelf: false, time: nowMs - 3500_000 }
  ]));

  const firedWakes = [];
  const timers = [];
  const socialService = createSocialService({
    cfg: { socialV2: { enabled: true, proactive: { enabled: false } } },
    socialV2: { paused: false, conversations },
    getState: (k) => conversations.get(k),
    getMode: () => 'whale',
    isSessionAllowed: () => true,
    isBusy: (k) => k === 'group:100002015' && firedWakes.some((w) => w.key === k),
    isFused: () => false,
    queuePendingWakeReason: () => {},
    ensureWakeable: () => {},
    sendWakePrompt: async (key, reason) => { firedWakes.push({ key, reason }); },
    now: () => nowMs,
    setTimer: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; },
    clearTimer: () => {}
  });

  // A 群收到 @ 唤醒
  socialService.scheduleWake('group:100002015', 'atMention', 2812);
  while (timers.length) timers.shift().fn();

  check('必须放行：被 @ 的 A 群正常唤醒', firedWakes.length === 1 && firedWakes[0].key === 'group:100002015');
  check('必须拦截：A 群唤醒不会带动 B/C/D 任何其它群',
    firedWakes.every((w) => w.key === 'group:100002015'));

  // 即使此刻进程重启执行启动补投（A 群已答复该 @），4 个群也全部安静不被误叫醒
  conversations.get('group:100002015').answeredSeqs.push(2812);
  socialService.scheduleStartupBackfill();
  while (timers.length) timers.shift().fn();
  check('必须拦截：已答 @ + 其余 3 群闲聊未读在启动补投时全部静默（0 误唤醒）', firedWakes.length === 1);
}

console.log('\n── 4. setWakeConfig 收尾同步清理已读水位与 wake.js 启动补看提示 ──');
{
  const st = {
    wakeConfig: {
      mode: 'diving',
      infinite: true,
      sleepUntil: null,
      batchWindowMs: 8000,
      triggers: { atMention: true, nameMention: true, question: true, poke: true, anyMessage: false, keywords: [], speakerIds: [] }
    },
    wakeSeqAt: 50,
    unread: [
      { seq: 49, sender: '甲', text: '旧闲聊1', isSelf: false },
      { seq: 50, sender: '乙', text: '旧闲聊2', isSelf: false },
      { seq: 51, sender: '丙', text: '本轮唤醒后刚到的新消息', isSelf: false }
    ],
    recentMessages: [{ text: '晚安', isSelf: false }]
  };

  const cmds = createSocialReadCommands({
    config: { cfg: { socialV2: { wake: { preSleepWaitEnabled: false } } } },
    sessions: {
      markReadCalledKeys: new Set(),
      wakeConfigUpdatedKeys: new Set(),
      wakeConfigMissCount: new Map()
    },
    social: {
      getSocialV2State: () => st,
      findCallersV2: () => Object.assign([], { blocking: [], pending: [], answered: [] }),
      isSleepingConfigV2: () => true,
      preSleepWaitBlockedV2: () => false,
      ensureWakeableV2: () => {},
      computeWakeSafetyV2: () => ({ guaranteed: true }),
      saveSocialV2State: () => {},
      cancelReplyCheckV2: () => {},
      setupSleepTimerV2: () => {},
      normalizeSpeakerIdsV2: () => [],
      sendWakePromptV2: () => {}
    },
    operations: { live: { currentMode: 'whale' }, modeAllowed: () => true }
  });

  const res = cmds.setWakeConfig({
    key: 'group:100002015',
    body: { config: { mode: 'diving', infinite: true, triggers: { atMention: true } } }
  });
  check('setWakeConfig 收尾成功', res.ok === true);
  check('setWakeConfig 清理 <= wakeSeqAt 的已读并保留水位后新消息',
    st.unread.length === 1 && st.unread[0].seq === 51);
  check('setWakeConfig 将 wakeSeqAt 归零（避免下次重启误判为在途回合）', st.wakeSeqAt === 0);

  let stickerRolls = 0;
  const builder = createWakePromptBuilder({
    role: {
      roleFor: () => '大肥鱼',
      currentRoleHintV2: () => '角色卡',
      roleTextFor: () => '角色摘要',
      capabilityVisible: () => true
    },
    social: {
      getSocialV2State: () => ({ agentToken: 'tok123', unread: [], recentMessages: [], wakeConfig: st.wakeConfig }),
      cfg: { socialV2: { sticker: { enabled: true, includeInPrompt: true } } },
      getTtsEngine: () => null,
      formatParticipationV2: () => '',
      looksLikeUnfinished: () => false,
      findCallers: () => Object.assign([], { blocking: [], pending: [], optional: [], answered: [] })
    },
    memory: {
      formatMemoryV2: () => '',
      contextCfg: () => ({ memoryPackChars: 1000 }),
      stateDir: '',
      loadEpisodes: () => [],
      loadCompactions: () => [],
      loadLongTermMemory: () => ({}),
      formatMemoryPack: () => '',
      buildRecallLine: () => ''
    },
    stickers: {
      planStickerV2: () => { stickerRolls += 1; return { moodLabel: '通用', picks: [{ id: '1' }] }; },
      getStickerEntries: () => [],
      stickerCacheOpts: () => ({}),
      buildStickerNudge: () => '【本轮要求发表情】',
      buildStickerStrategyHint: () => '【表情策略】',
      buildStickerContext: () => ''
    },
    policy: {
      buildComplyLine: () => '',
      buildTokenAskLine: () => ''
    },
    metrics: {
      contextMetrics: new Map(),
      log: () => {}
    }
  });

  const backfillPrompt = builder.buildWakePrompt('group:100002015', 'startupBackfill');
  check('必须拦截：startupBackfill 不掷骰强催发表情，且使用【启动补看】低打扰提示',
    stickerRolls === 0 && backfillPrompt.includes('【启动补看】') && !backfillPrompt.includes('【本轮要求发表情】'));

  const atPrompt = builder.buildWakePrompt('group:100002015', 'atMention');
  check('必须放行：正常 atMention 唤醒照常触发 planStickerV2',
    stickerRolls === 1 && atPrompt.includes('【本轮要求发表情】'));
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
