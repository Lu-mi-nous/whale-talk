// 控制台核心读模型装配：Token / 活动 / 上下文。
// 从 facets/read-models.js 拆出，保留原依赖映射。
import { createTokenReadModel } from '../read-model/token.js';
import { createActivityReadModel } from '../read-model/activity.js';
import { createContextReadModel } from '../read-model/context.js';

export function createCoreReadModels({ services = {}, buildSessionUsageRows = null, now = Date.now, helpers = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const context = services.context || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};
  return {
    token: createTokenReadModel({
      live: operations.live,
      state: sessions.state,
      loadTokenUsage: context.loadTokenUsage,
      contextDisplayName: context.contextDisplayName,
      buildSessionUsageRows,
      qoderCredits: helpers.qoderCredits,
      now
    }),
    activity: createActivityReadModel({
      live: operations.live,
      socialV2: sessions.socialV2,
      cfg: config.cfg,
      state: sessions.state,
      contextDisplayName: context.contextDisplayName,
      findCallersV2: social.findCallersV2,
      isConversationBusyV2: social.isConversationBusyV2,
      getSocialV2State: social.getSocialV2State,
      computeWakeSafetyV2: social.computeWakeSafetyV2,
      roleFor: config.roleFor,
      currentRoleHint: config.currentRoleHint,
      currentRoleHintV2: config.currentRoleHintV2,
      confirmedSlangListV2: context.confirmedSlangListV2,
      buildSlangContext: context.buildSlangContext,
      formatMemoryV2: context.formatMemoryV2,
      formatParticipationV2: social.formatParticipationV2,
      stickerEnabled: media.stickerEnabled,
      stickerCacheOpts: media.stickerCacheOpts,
      buildStickerContext: media.buildStickerContext,
      buildStickerStrategyHint: media.buildStickerStrategyHint,
      syncStickerLibrary: media.syncStickerLibrary
    }),
    context: createContextReadModel({
      cfg: config.cfg,
      STATE_DIR: config.STATE_DIR,
      live: operations.live,
      socialV2: sessions.socialV2,
      state: sessions.state,
      ops: operations.ops,
      contextDisplayName: context.contextDisplayName,
      contextStats: context.contextStats,
      loadLongTermMemory: context.loadLongTermMemory,
      backfillLongTermMemory: context.backfillLongTermMemory,
      longTermStats: context.longTermStats,
      journalStats: context.journalStats,
      loadEpisodes: context.loadEpisodes,
      readRecallAudit: context.readRecallAudit,
      confirmedSlangListV2: context.confirmedSlangListV2,
      buildSlangContext: context.buildSlangContext,
      normalizeSharedMemoryConfig: helpers.normalizeSharedMemoryConfig,
      sharedMemoryStats: helpers.sharedMemoryStats,
      listSharedPeople: helpers.listSharedPeople,
      normalizeTokenFuseConfig: helpers.normalizeTokenFuseConfig,
      effectiveTokenFuseThresholds: helpers.effectiveTokenFuseThresholds
    }),
  };
}
