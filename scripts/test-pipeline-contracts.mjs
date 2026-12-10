// R5-4 行为回归：宽工厂领域注入契约（src/pipeline/factory-domains.js + 四大编排工厂）
//
// 覆盖两类断言：
//   1. 必须放行：领域分组注入正常运行、旧平铺依赖自动折算兼容、单领域键数 ≤15（远低于 G2 上限 30）
//   2. 必须拦截：未知领域报错、跨领域放错键报错、领域内塞入未登记键报错
import {
  INCOMING_DISPATCH_DOMAINS,
  WAKE_PROMPT_DOMAINS,
  ADMIN_COMMAND_DOMAINS,
  QQ_SEND_DOMAINS,
  normalizeDomainDeps,
  assertDomainContract,
  flattenDomains
} from '../src/pipeline/factory-domains.js';
import { createIncomingDispatcher } from '../src/pipeline/dispatch-incoming.js';
import { createWakePromptBuilder, buildPokeSelfStatusBits } from '../src/pipeline/wake.js';
import { createAdminCommands } from '../src/admin-commands.js';
import { createQQSender } from '../src/pipeline/qq-send.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

// 1. 静态规模：每个工厂顶层领域数 ≤8、单领域键数 ≤15（G2 上限 30）
for (const [name, schema] of [
  ['IncomingDispatcher', INCOMING_DISPATCH_DOMAINS],
  ['WakePromptBuilder', WAKE_PROMPT_DOMAINS],
  ['AdminCommands', ADMIN_COMMAND_DOMAINS],
  ['QQSender', QQ_SEND_DOMAINS]
]) {
  const domainNames = Object.keys(schema);
  const maxPerDomain = Math.max(...domainNames.map((d) => schema[d].length));
  check(`${name} 顶层领域数 ≤8 且单领域键数 ≤15`,
    domainNames.length <= 8 && maxPerDomain <= 15,
    `domains=${domainNames.length} max=${maxPerDomain}`);
}

// 2. 必须拦截：未知领域 / 放错领域 / 未登记键
{
  const base = normalizeDomainDeps(QQ_SEND_DOMAINS, {});
  let unknownDomainErr = false;
  try {
    assertDomainContract('QQSender', QQ_SEND_DOMAINS, { ...base, rogueDomain: {} });
  } catch { unknownDomainErr = true; }
  check('必须拦截：出现未登记领域时拒绝启动', unknownDomainErr);

  let misplacedErr = '';
  try {
    assertDomainContract('QQSender', QQ_SEND_DOMAINS, {
      ...base,
      voice: { sendQueue: {} } // sendQueue 属于 transport，不属于 voice
    });
  } catch (e) { misplacedErr = e.message; }
  check('必须拦截：键放错领域时精准指出目标领域', misplacedErr.includes('应在 transport'));

  let extraKeyErr = false;
  try {
    assertDomainContract('WakePromptBuilder', WAKE_PROMPT_DOMAINS, {
      ...normalizeDomainDeps(WAKE_PROMPT_DOMAINS, {}),
      role: { undeclaredFn: () => {} }
    });
  } catch { extraKeyErr = true; }
  check('必须拦截：领域内夹带未登记键时抛错', extraKeyErr);
}

// 3. 必须放行：领域分组注入 vs 平铺兼容注入行为一致
{
  // 3a. WakePromptBuilder 领域注入构造引导提示
  const metricsMap = new Map();
  const builder = createWakePromptBuilder({
    role: {
      roleFor: () => '大肥鱼',
      currentRoleHintV2: () => '角色摘要',
      roleTextFor: () => '角色摘要正文',
      capabilityVisible: () => true
    },
    social: {
      getSocialV2State: () => ({
        agentToken: 'tok-123',
        unread: [{ sender: '阿哲', userId: '20001', poke: { targetIsSelf: true } }],
        recentMessages: [],
        wakeConfig: { mode: 'sleep', infinite: true, triggers: { atMention: true } }
      }),
      cfg: { socialV2: { tools: {} } },
      getTtsEngine: () => null,
      formatParticipationV2: () => '',
      looksLikeUnfinished: () => false,
      findCallers: () => Object.assign([], { answered: [], pending: [], blocking: [], optional: [] })
    },
    memory: {
      formatMemoryV2: () => '',
      contextCfg: () => ({ memoryPackChars: 1200 }),
      stateDir: '',
      loadEpisodes: () => [],
      loadCompactions: () => [],
      loadLongTermMemory: () => ({}),
      formatMemoryPack: () => '',
      buildRecallLine: () => ''
    },
    stickers: {
      planStickerV2: () => null,
      getStickerEntries: () => [],
      stickerCacheOpts: () => ({}),
      buildStickerNudge: () => '',
      buildStickerStrategyHint: () => '',
      buildStickerContext: () => ''
    },
    policy: {
      buildComplyLine: () => '',
      buildTokenAskLine: () => ''
    },
    metrics: {
      contextMetrics: metricsMap,
      log: () => {}
    }
  });
  const bootPrompt = builder.buildWakePrompt('group:888', 'bootstrap');
  check('必须放行：WakePromptBuilder 按 6 领域注入生成完整提示与拍一拍状态行',
    bootPrompt.includes('【当前角色】大肥鱼')
    && bootPrompt.includes('有人戳了你（阿哲 QQ=20001）')
    && metricsMap.get('group:888')?.lastPromptSections?.total === bootPrompt.length);

  // 3b. QQSender 领域注入发送消息
  const sent = [];
  const sender = createQQSender({
    transport: {
      sendQueue: { enqueue: (_k, fn) => fn() },
      bot: { sendPrivateMessage: async (id, seg) => { sent.push({ id, seg }); return { message_id: 1 }; } },
      onebotSend: async () => ({ message_id: 2 }),
      text: (s) => s,
      escapeCqText: (s) => s,
      splitForQQ: (s) => [s],
      withTimeout: (p) => p,
      SEND_TIMEOUT_MS: 5000,
      sleep: async () => {},
      randInt: () => 0,
      log: () => {}
    },
    policy: {
      cfg: { sendDelayMs: 0 },
      redactKnownTokensOnly: (s) => String(s).replace('SECRET', '***'),
      recordSentMessage: () => {},
      planAutoAtV2: () => null,
      isFused: () => false
    },
    stickers: {
      syncStickerLibrary: async () => {},
      findSticker: () => null,
      getStickerEntries: () => [],
      setStickerEntries: () => {},
      validateFetchUrl: () => ({ ok: true }),
      markStickerUsed: () => {},
      saveStickerStoreSafe: () => {}
    },
    voice: {
      getTtsPlugin: () => null
    }
  });
  await sender.sendToQQ('private:10001', '你好 SECRET');
  check('必须放行：QQSender 按 4 领域注入执行脱敏与发送',
    sent.length === 1 && sent[0].id === 10001 && sent[0].seg === '你好 ***');

  // 3c. AdminCommands 领域注入与非管理员拦截
  const replies = [];
  const fnStub = () => {};
  const flatAdminStub = {
    cfg: { allow: { groups: [], private: [] } },
    configFile: '/tmp/config.json',
    sendToQQ: async (k, msg) => replies.push({ k, msg }),
    log: fnStub,
    notifyOwnerOfError: fnStub,
    readJsonSafe: () => ({}),
    atomicWriteJson: fnStub,
    withTimeout: (p) => p,
    getGroupList: async () => [],
    deleteMessage: async () => {},
    getSentMessages: () => [],
    resetSession: () => true,
    getSessionId: () => 's-1',
    isAllowed: () => true,
    roleFor: () => '默认',
    hasConversationRole: () => false,
    getRoleState: () => ({ mode: 'active' }),
    writeRoleState: fnStub,
    writeConversationRole: fnStub,
    sanitizeRoleName: (s) => s,
    roleExists: () => true,
    getOwnerQQ: () => '10001',
    getJoinQueue: () => ({}),
    submitJoinDecision: async () => ({ ok: true }),
    appendActivity: fnStub,
    getTokenFuseStatus: () => ({ enabled: false }),
    resetTokenFuse: fnStub
  };
  const groupedAdmin = normalizeDomainDeps(ADMIN_COMMAND_DOMAINS, flatAdminStub);
  const admin = createAdminCommands(groupedAdmin);
  const blockedNonOwner = await admin.handleAdminCommand({
    key: 'group:1', kind: 'group', id: 1, plainContent: '/reset', isOwner: false
  });
  const allowedOwner = await admin.handleAdminCommand({
    key: 'group:1', kind: 'group', id: 1, plainContent: '/status', isOwner: true
  });
  check('AdminCommands 按 6 领域注入：拦截非管理员 /reset 并放行管理员 /status',
    blockedNonOwner === true && replies[0].msg.includes('仅管理员可用')
    && allowedOwner === true && replies[1].msg.includes('会话 s-1'));

  // 3d. IncomingDispatcher 领域注入 whale 暂停态仅入库不唤醒
  let woke = 0;
  let appended = 0;
  let slangFed = 0;
  let usageDisabled = false;
  const whaleState = { paused: true };
  const dispatch = createIncomingDispatcher({
    runtime: { getMode: () => 'whale', isDshReady: () => true, isUsageDisabled: () => usageDisabled, log: () => {} },
    whale: {
      socialV2: whaleState,
      ensureSelfCardV2: async () => '',
      appendSocialV2Message: () => { appended += 1; return { seq: 1 }; },
      isAimedAtSelfV2: () => false,
      isContentRequestV2: () => false,
      getSocialV2State: () => ({ recentMessages: [], bootstrapSent: true }),
      saveSocialV2State: () => {},
      feedSlangWindow: () => { slangFed += 1; },
      handleImageFeedback: async () => false,
      detectSourceRequest: () => ({ sources: [] }),
      sourceHints: { remember: () => {} },
      scheduleWakeV2: () => { woke += 1; },
      evaluateWakeTriggerV2: () => 'anyMessage'
    },
    legacySocial: {},
    delivery: { appendActivity: () => {} },
    format: {
      senderDisplayName: () => '群友甲',
      groupRoleOf: () => 'member',
      extractForwardIds: () => []
    }
  });
  const message = {
    key: 'group:9', kind: 'group', id: 9,
    event: { user_id: 2001, self_id: 999, message: [] },
    cfg: {}, textContent: '早', plainContent: '早', mediaList: [], isOwner: true
  };
  await dispatch(message);
  check('IncomingDispatcher 按 5 领域注入：whale 暂停时入库但不触发唤醒', appended === 1 && woke === 0);
  whaleState.paused = false;
  usageDisabled = true;
  await dispatch(message);
  check('停用群仍记录聊天，跳过自动唤醒和黑话收集', appended === 2 && woke === 0 && slangFed === 1);
  usageDisabled = false;
  await dispatch(message);
  check('恢复会话后新增消息可正常采集和唤醒', appended === 3 && woke === 1 && slangFed === 2);

  // 3e. flattenDomains 往返完整性
  const roundTrip = flattenDomains(ADMIN_COMMAND_DOMAINS, groupedAdmin);
  check('flattenDomains 保留全部 27 个管理命令依赖键', Object.keys(roundTrip).length === 27);

  // 3f. buildPokeSelfStatusBits 独立纯函数
  check('buildPokeSelfStatusBits 排除机器人自身与拍他人事件',
    buildPokeSelfStatusBits([
      { sender: '我', isSelf: true, poke: { targetIsSelf: true } },
      { sender: '路人', poke: { targetIsSelf: false } }
    ]).length === 0);
}

console.log(`✅ ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
