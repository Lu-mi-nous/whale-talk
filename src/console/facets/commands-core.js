// 控制台核心命令装配：Token / 活动 / 任务 / 上下文 / 运维。
// 从 facets/commands.js 拆出，保留原依赖映射。
import { createTokenCommands } from '../commands/token.js';
import { createActivityCommands } from '../commands/activity.js';
import { createTaskCommands } from '../commands/tasks.js';
import { createContextCommands } from '../commands/context.js';
import { createOpsCommands } from '../commands/ops.js';

export function createCoreCommands({ services = {}, helpers = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const context = services.context || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};
  return {
    token: createTokenCommands({
      live: operations.live,
      cfg: config.cfg,
      ROOT: config.ROOT,
      path: config.path,
      readJsonSafe: config.readJsonSafe,
      atomicWriteJson: config.atomicWriteJson,
      socialV2: sessions.socialV2,
      ops: operations.ops,
      fs: config.fs,
      loadTokenUsage: context.loadTokenUsage,
      refreshTokenUsage: context.refreshTokenUsage,
      buildTokenReport: context.buildTokenReport,
      renderTokenReport: context.renderTokenReport,
      summarizeTokenReport: context.summarizeTokenReport,
      pruneTokenReportCache: context.pruneTokenReportCache,
      onebotSendImageFile: media.onebotSendImageFile,
      appendActivity: operations.appendActivity,
      log: config.log,
      modeAllowed: social.modeAllowed,
      shouldBlockSilentReply: social.shouldBlockSilentReply,
      qoderCredits: helpers.qoderCredits,
      normalizeQoderCreditsConfig: helpers.normalizeQoderCreditsConfig
    }),
    activity: createActivityCommands({
      live: operations.live,
      socialV2: sessions.socialV2,
      state: sessions.state,
      ops: operations.ops,
      log: config.log,
      atomicWriteJson: config.atomicWriteJson,
      SOCIAL_V2_FILE: config.SOCIAL_V2_FILE,
      KNOWN_AGENT_TOKENS: config.KNOWN_AGENT_TOKENS,
      sessionPromises: sessions.sessionPromises,
      reverse: sessions.reverse,
      collectors: sessions.collectors,
      v2TurnStartAt: sessions.v2TurnStartAt,
      toolCallNames: sessions.toolCallNames,
      pendingSendToolCalls: sessions.pendingSendToolCalls,
      sendToolSucceededSessions: sessions.sendToolSucceededSessions,
      pendingWakeKeys: sessions.pendingWakeKeys,
      wakeConfigUpdatedKeys: sessions.wakeConfigUpdatedKeys,
      markReadCalledKeys: sessions.markReadCalledKeys,
      wakeConfigMissCount: sessions.wakeConfigMissCount,
      seenForwardIds: sessions.seenForwardIds,
      clearAllSocialV2Timers: social.clearAllSocialV2Timers,
      clearAllPendingWakeLeases: social.clearAllPendingWakeLeases,
      drainAllPromptQueues: social.drainAllPromptQueues,
      setupSleepTimerV2: social.setupSleepTimerV2,
      scheduleProactiveCheckV2: social.scheduleProactiveCheckV2,
      saveSocialV2State: social.saveSocialV2State
    }),
    tasks: createTaskCommands({ taskService: services.plugins?.taskService }),
    context: createContextCommands({
      config: {
        cfg: config.cfg,
        ROOT: config.ROOT,
        STATE_DIR: config.STATE_DIR,
        fs: config.fs,
        path: config.path,
        readJsonSafe: config.readJsonSafe,
        atomicWriteJson: config.atomicWriteJson,
        log: config.log,
        SLANG_STATUS: config.SLANG_STATUS,
        KNOWN_AGENT_TOKENS: config.KNOWN_AGENT_TOKENS
      },
      helpers: {
        normalizeSharedMemoryConfig: helpers.normalizeSharedMemoryConfig,
        sharedMemoryStats: helpers.sharedMemoryStats,
        forgetSharedPerson: helpers.forgetSharedPerson,
        clearSharedMemory: helpers.clearSharedMemory,
        normalizeTokenFuseConfig: helpers.normalizeTokenFuseConfig,
        normalizeTokenFuseOverride: helpers.normalizeTokenFuseOverride
      },
      sessions: {
        state: sessions.state,
        socialV2: sessions.socialV2,
        social: sessions.social,
        reverse: sessions.reverse,
        collectors: sessions.collectors,
        v2TurnStartAt: sessions.v2TurnStartAt,
        toolCallNames: sessions.toolCallNames,
        pendingSendToolCalls: sessions.pendingSendToolCalls,
        sendToolSucceededSessions: sessions.sendToolSucceededSessions,
        pendingWakeKeys: sessions.pendingWakeKeys,
        wakeConfigUpdatedKeys: sessions.wakeConfigUpdatedKeys,
        markReadCalledKeys: sessions.markReadCalledKeys,
        wakeConfigMissCount: sessions.wakeConfigMissCount,
        sessionPromises: sessions.sessionPromises,
        pending: sessions.pending,
        queued: sessions.queued,
        queuedHintAt: sessions.queuedHintAt,
        messageMediaStore: sessions.messageMediaStore,
        slangWindows: sessions.slangWindows,
        slangExtractionCooldowns: sessions.slangExtractionCooldowns,
        slangSubmitTimes: sessions.slangSubmitTimes,
        lastSentImage: sessions.lastSentImage,
        seenForwardIds: sessions.seenForwardIds,
        contextMetrics: sessions.contextMetrics,
        saveState: sessions.saveState,
        writeConversationRole: config.writeConversationRole
      },
      social: {
        cancelSocialTimers: social.cancelSocialTimers,
        clearSocialV2Timers: social.clearSocialV2Timers,
        drainPromptQueue: social.drainPromptQueue,
        saveSocialV2State: social.saveSocialV2State
      },
      context: {
        contextDir: context.contextDir,
        contextStats: context.contextStats,
        longTermStats: context.longTermStats,
        backfillLongTermMemory: context.backfillLongTermMemory,
        makeEpisodeNow: context.makeEpisodeNow,
        clearRecallIndex: context.clearRecallIndex
      },
      slang: {
        allowSlangSubmit: config.allowSlangSubmit,
        redactKnownTokensOnly: messaging.redactKnownTokensOnly,
        publicSlangEntry: context.publicSlangEntry,
        mergeEvidence: context.mergeEvidence,
        saveSlangStore: context.saveSlangStore,
        queueSlangTask: context.queueSlangTask,
        runSlangResearch: context.runSlangResearch,
        createSlangEntry: context.createSlangEntry
      },
      operations: {
        live: operations.live,
        ops: operations.ops,
        appendActivity: operations.appendActivity
      }
    }),
    ops: createOpsCommands({
      config: {
        ROOT: config.ROOT,
        STATE_DIR: config.STATE_DIR,
        ACTIVITY_LOG: config.ACTIVITY_LOG,
        KNOWN_AGENT_TOKENS: config.KNOWN_AGENT_TOKENS,
        cfg: config.cfg,
        fs: config.fs,
        path: config.path,
        log: config.log,
        unwrap: operations.unwrap
      },
      sessions: {
        state: sessions.state,
        socialV2: sessions.socialV2,
        social: sessions.social,
        reverse: sessions.reverse,
        collectors: sessions.collectors,
        sendToolSucceededSessions: sessions.sendToolSucceededSessions,
        pendingSendToolCalls: sessions.pendingSendToolCalls,
        v2TurnStartAt: sessions.v2TurnStartAt,
        toolCallNames: sessions.toolCallNames,
        pending: sessions.pending,
        queued: sessions.queued,
        queuedHintAt: sessions.queuedHintAt,
        sessionPromises: sessions.sessionPromises,
        messageMediaStore: sessions.messageMediaStore,
        slangWindows: sessions.slangWindows,
        slangExtractionCooldowns: sessions.slangExtractionCooldowns,
        slangSubmitTimes: sessions.slangSubmitTimes,
        pendingWakeKeys: sessions.pendingWakeKeys,
        wakeConfigUpdatedKeys: sessions.wakeConfigUpdatedKeys,
        markReadCalledKeys: sessions.markReadCalledKeys,
        wakeConfigMissCount: sessions.wakeConfigMissCount,
        seenForwardIds: sessions.seenForwardIds,
        saveState: sessions.saveState
      },
      social: {
        cancelSocialTimers: social.cancelSocialTimers,
        clearSocialV2Timers: social.clearSocialV2Timers,
        drainPromptQueue: social.drainPromptQueue,
        drainAllPromptQueues: social.drainAllPromptQueues,
        cancelAllSocialTimers: social.cancelAllSocialTimers,
        clearAllSocialV2Timers: social.clearAllSocialV2Timers,
        cancelPendingEntry: social.cancelPendingEntry,
        saveSocialV2State: social.saveSocialV2State
      },
      operations: {
        ops: operations.ops,
        api: messaging.api ?? config.api,
        live: operations.live,
        releaseLock: operations.releaseLock
      }
    }),
  };
}
