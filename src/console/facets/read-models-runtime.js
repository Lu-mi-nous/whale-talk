// 控制台运行态读模型装配：会话只读 / 核心 / 记忆 / 访问控制 / Agent。
// 从 facets/read-models.js 拆出，保留原依赖映射。
import { createSocialReadModel } from '../read-model/social-read.js';
import { createCoreReadModel } from '../read-model/core.js';
import { createMemoryReadModel } from '../read-model/memory.js';
import { createAccessReadModel } from '../read-model/access.js';
import { createAgentReadModel } from '../read-model/agent.js';
import { createSocialV1ReadModel } from '../read-model/social-v1.js';

export function createRuntimeReadModels({ services = {}, buildSessionUsageRows = null, helpers = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const context = services.context || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};
  return {
    socialRead: createSocialReadModel({
      bot: messaging.bot,
      humanSize: config.humanSize,
      searchGroupFiles: media.searchGroupFiles,
      summarizeGroupFiles: media.summarizeGroupFiles,
      formatSummary: social.formatSummary,
      getSocialV2State: social.getSocialV2State,
      socialV2: sessions.socialV2,
      state: sessions.state,
      promptQueues: sessions.promptQueues,
      pendingWakeKeys: sessions.pendingWakeKeys,
      v2TurnStartAt: sessions.v2TurnStartAt,
      collectors: sessions.collectors,
      isConversationBusyV2: social.isConversationBusyV2
    }),
    core: createCoreReadModel({
      ROOT: config.ROOT,
      cfg: config.cfg,
      live: operations.live,
      socialV2: sessions.socialV2,
      state: sessions.state,
      api: config.api,
      unwrap: operations.unwrap,
      readActivityTail: config.readActivityTail,
      readRoleState: config.readRoleState,
      listRoles: config.listRoles,
      readConversationRoles: config.readConversationRoles,
      refreshContextNames: context.refreshContextNames,
      roleFor: config.roleFor,
      sanitizeRoleName: config.sanitizeRoleName,
      fs: config.fs,
      path: config.path
    }),
    memory: createMemoryReadModel({
      cfg: config.cfg,
      STATE_DIR: config.STATE_DIR,
      live: operations.live,
      socialV2: sessions.socialV2,
      state: sessions.state,
      ops: operations.ops,
      contextCfg: context.contextCfg,
      contextStats: context.contextStats,
      contextMetrics: sessions.contextMetrics,
      countContextPendingV2: context.countContextPendingV2,
      longTermStats: context.longTermStats,
      backfillLongTermMemory: context.backfillLongTermMemory,
      journalStats: context.journalStats,
      journalCoverage: context.journalCoverage,
      recallAuditStats: context.recallAuditStats,
      refreshContextNames: context.refreshContextNames,
      loadTokenUsage: context.loadTokenUsage,
      contextDisplayName: context.contextDisplayName,
      sessionFileBytes: context.sessionFileBytes,
      formatMemoryV2: context.formatMemoryV2,
      getSocialV2State: social.getSocialV2State,
      getRecallIndexV2: context.getRecallIndexV2,
      searchMemory: context.searchMemory,
      buildSessionUsageRows,
      sharedMemoryStats: helpers.sharedMemoryStats,
      readBacklogHistory: context.readBacklogHistory
    }),
    access: createAccessReadModel({
      cfg: config.cfg,
      live: operations.live,
      state: sessions.state,
      pending: sessions.pending,
      contextDisplayName: context.contextDisplayName,
      refreshContextNames: context.refreshContextNames
    }),
    agent: createAgentReadModel({
      cfg: config.cfg,
      live: operations.live,
      socialV2: sessions.socialV2,
      findMessageMediaAsync: media.findMessageMediaAsync,
      findMessageMediaForUpscale: media.findMessageMediaForUpscale,
      fetchMediaData: media.fetchMediaData,
      modeAllowed: social.modeAllowed,
      log: config.log
    }),
    socialV1: createSocialV1ReadModel({
      ROOT: config.ROOT,
      cfg: config.cfg,
      social: sessions.social,
      socialV2: sessions.socialV2,
      state: sessions.state,
      contextDisplayName: context.contextDisplayName,
      fs: config.fs,
      path: config.path,
      parseChangelogMarkdown: helpers.parseChangelogMarkdown,
      sanitizeDevLogText: helpers.sanitizeDevLogText
    }),
  };
}
