// R5-4：宽工厂领域注入契约（G2 合规：单次装配顶层键 ≤30，按职责划定稳定领域对象）。
//
// 统一管理四个核心编排工厂的领域键白名单、平铺迁移兼容与未登记键校验：
//   1. createIncomingDispatcher  (50 项 → 5 个领域)
//   2. createWakePromptBuilder   (31 项 → 6 个领域)
//   3. createAdminCommands       (27 项 → 6 个领域)
//   4. createQQSender            (24 项 → 4 个领域)
//
// 生产代码（bridge.js）统一传领域分组对象；既有单元测试仍可传平铺对象，
// 由 normalizeDomainDeps 自动折算成领域分组，保证行为回归零改写。

export const INCOMING_DISPATCH_DOMAINS = Object.freeze({
  runtime: Object.freeze([
    'getMode', 'isDshReady', 'isUsageDisabled', 'api', 'ensureSession', 'deliverPrompt',
    'queued', 'QUEUE_MAX', 'queuedHintAt', 'QUEUE_HINT_COOLDOWN_MS',
    'enqueueForRetry', 'log'
  ]),
  whale: Object.freeze([
    'socialV2', 'ensureSelfCardV2', 'appendSocialV2Message',
    'isAimedAtSelfV2', 'isContentRequestV2', 'getSocialV2State',
    'saveSocialV2State', 'feedSlangWindow', 'handleImageFeedback',
    'detectSourceRequest', 'sourceHints', 'scheduleWakeV2', 'evaluateWakeTriggerV2'
  ]),
  legacySocial: Object.freeze([
    'isSocialEnabled', 'appendRecentMessage', 'socialState', 'appendSummary',
    'triggerActiveDurationExit', 'scheduleSocialReply', 'isDirectAddress',
    'enterActive', 'buildContextBlock'
  ]),
  delivery: Object.freeze([
    'sendToQQ', 'notifyOwnerOfError', 'auditAndSend', 'appendActivity',
    'resolveMediaList', 'withSlangContext', 'mdToPlain'
  ]),
  format: Object.freeze([
    'senderDisplayName', 'groupRoleOf', 'extractForwardIds', 'currentRoleHint',
    'buildIncomingPrompt', 'mediaHintFor', 'DIRECTION_HINT', 'SPACE_SPLIT_HINT',
    'SILENT_MARKER'
  ])
});

export const WAKE_PROMPT_DOMAINS = Object.freeze({
  role: Object.freeze([
    'roleFor', 'currentRoleHintV2', 'roleTextFor', 'capabilityVisible'
  ]),
  social: Object.freeze([
    'getSocialV2State', 'cfg', 'getTtsEngine', 'formatParticipationV2',
    'looksLikeUnfinished', 'findCallers', 'getSessionId'
  ]),
  memory: Object.freeze([
    'formatMemoryV2', 'contextCfg', 'stateDir', 'loadEpisodes',
    'loadCompactions', 'loadLongTermMemory', 'formatMemoryPack',
    'formatSharedMemoryForWake', 'buildGapNotice', 'buildRecallLine',
    'companionMemoryForWake'
  ]),
  stickers: Object.freeze([
    'planStickerV2', 'getStickerEntries', 'stickerCacheOpts',
    'buildStickerNudge', 'buildStickerStrategyHint', 'buildStickerContext'
  ]),
  policy: Object.freeze([
    'buildComplyLine', 'buildTokenAskLine'
  ]),
  metrics: Object.freeze([
    'contextMetrics', 'memoryBudgets', 'log'
  ])
});

export const ADMIN_COMMAND_DOMAINS = Object.freeze({
  config: Object.freeze([
    'cfg', 'configFile', 'readJsonSafe', 'atomicWriteJson', 'isAllowed', 'getOwnerQQ'
  ]),
  qq: Object.freeze([
    'sendToQQ', 'getGroupList', 'deleteMessage', 'getSentMessages', 'withTimeout'
  ]),
  sessions: Object.freeze([
    'resetSession', 'getSessionId'
  ]),
  roles: Object.freeze([
    'roleFor', 'hasConversationRole', 'getRoleState', 'writeRoleState',
    'writeConversationRole', 'sanitizeRoleName', 'roleExists'
  ]),
  join: Object.freeze([
    'getJoinQueue', 'submitJoinDecision'
  ]),
  ops: Object.freeze([
    'log', 'notifyOwnerOfError', 'appendActivity', 'getTokenFuseStatus', 'resetTokenFuse'
  ])
});

export const QQ_SEND_DOMAINS = Object.freeze({
  transport: Object.freeze([
    'sendQueue', 'bot', 'onebotSend', 'text', 'escapeCqText', 'splitForQQ',
    'withTimeout', 'SEND_TIMEOUT_MS', 'sleep', 'randInt', 'log', 'fetchImpl'
  ]),
  policy: Object.freeze([
    'cfg', 'redactKnownTokensOnly', 'recordSentMessage', 'planAutoAtV2', 'isFused'
  ]),
  stickers: Object.freeze([
    'syncStickerLibrary', 'findSticker', 'getStickerEntries', 'setStickerEntries',
    'validateFetchUrl', 'markStickerUsed', 'saveStickerStoreSafe'
  ]),
  voice: Object.freeze([
    'getTtsPlugin', 'planAutoVoice'
  ])
});

export function isDomainGrouped(schema, input) {
  if (!input || typeof input !== 'object') return false;
  const domainNames = Object.keys(schema);
  return domainNames.length > 0 && domainNames.every((d) => input[d] && typeof input[d] === 'object' && !Array.isArray(input[d]));
}

export function normalizeDomainDeps(schema, input = {}) {
  if (isDomainGrouped(schema, input)) {
    return input;
  }
  const out = {};
  for (const [domain, keys] of Object.entries(schema)) {
    const bag = {};
    for (const k of keys) {
      if (input && typeof input === 'object' && k in input && input[k] !== undefined) {
        Object.defineProperty(bag, k, {
          enumerable: true,
          configurable: true,
          get: () => input[k],
          set: (v) => { input[k] = v; }
        });
      }
    }
    out[domain] = bag;
  }
  return out;
}

export function assertDomainContract(label, schema, domains, { allowMissing = true } = {}) {
  const seen = new Map();
  for (const [domain, keys] of Object.entries(schema)) {
    for (const k of keys) {
      if (seen.has(k)) throw new Error(`${label} 领域键重复定义：${k}（${seen.get(k)} / ${domain}）`);
      seen.set(k, domain);
    }
  }
  const inputKeys = Object.keys(domains || {});
  const validDomains = new Set(Object.keys(schema));
  const unknownDomains = inputKeys.filter((d) => !validDomains.has(d));
  if (unknownDomains.length) {
    throw new Error(`${label} 出现未登记领域：${unknownDomains.join(', ')}`);
  }
  const actual = new Set();
  for (const domain of validDomains) {
    const bag = domains?.[domain];
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) {
      throw new Error(`${label} 领域缺失：${domain}`);
    }
    const allowedInDomain = new Set(schema[domain]);
    for (const k of Object.keys(bag)) {
      if (!allowedInDomain.has(k)) {
        const rightDomain = seen.get(k);
        throw new Error(rightDomain
          ? `${label} 键 ${k} 放错领域（应在 ${rightDomain}，实际在 ${domain}）`
          : `${label} 领域 ${domain} 出现未登记键：${k}`);
      }
      actual.add(k);
    }
  }
  if (!allowMissing) {
    const missing = [...seen.keys()].filter((k) => !actual.has(k));
    if (missing.length) throw new Error(`${label} 缺少领域键：${missing.join(', ')}`);
  }
  return { domains: validDomains.size, keys: seen.size };
}

export function flattenDomains(schema, domains) {
  const flat = {};
  for (const [domain, keys] of Object.entries(schema)) {
    const bag = domains?.[domain];
    if (!bag || typeof bag !== 'object') continue;
    for (const k of keys) {
      if (k in bag) {
        Object.defineProperty(flat, k, {
          enumerable: true,
          configurable: true,
          get: () => bag[k],
          set: (v) => { bag[k] = v; }
        });
      }
    }
  }
  return flat;
}
