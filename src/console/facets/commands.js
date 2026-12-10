// R4.7-final：控制台命令装配（从 facets.js 拆出）。
import { createMessagingCommands } from '../commands/messaging.js';
import { createSocialV1Commands } from '../commands/social-v1.js';
import { createSlangCommands } from '../commands/slang.js';
import { createConfigCommands } from '../commands/config.js';
import { createPluginCommands } from '../commands/plugins.js';
import { createMediaCommands } from './commands-media.js';
import { createCoreCommands } from './commands-core.js';
import { createRuntimeCommands } from './commands-runtime.js';

export function createCommands(services = {}, { buildSessionUsageRows, now, helpers = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const context = services.context || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};

  return {
    ...createCoreCommands({ services, helpers }),
    ...createMediaCommands({ services }),
    ...createRuntimeCommands({ services }),
    messaging: createMessagingCommands({
      config: { cfg: config.cfg, SENSITIVE_RE: config.SENSITIVE_RE, log: config.log },
      operations: {
        live: operations.live,
        ops: operations.ops,
        appendActivity: operations.appendActivity
      },
      sessions: {
        socialV2: sessions.socialV2,
        getSocialV2State: social.getSocialV2State,
        saveSocialV2State: social.saveSocialV2State
      },
      social: {
        computeGapsV2: social.computeGapsV2,
        scheduleReplyCheckV2: social.scheduleReplyCheckV2,
        shouldBlockSilentReply: social.shouldBlockSilentReply,
        modeAllowed: social.modeAllowed
      },
      messaging: {
        normalizeMessagesInput: messaging.normalizeMessagesInput,
        stripLeadingMetaMarkers: messaging.stripLeadingMetaMarkers,
        sendMessagesV2: messaging.sendMessagesV2,
        recordSentMessagesV2: messaging.recordSentMessagesV2,
        findCjkSpaceWarning: messaging.findCjkSpaceWarning,
        findSplitBoundaryWarning: messaging.findSplitBoundaryWarning,
        resolveReplyTargetV2: messaging.resolveReplyTargetV2,
        isSymbolicReplyRef: messaging.isSymbolicReplyRef,
        resolvePokeTarget: messaging.resolvePokeTarget,
        isSymbolicPokeRef: messaging.isSymbolicPokeRef,
        resolveGroupMemberName: messaging.resolveGroupMemberName,
        bot: messaging.bot
      }
    }),
    socialV1: createSocialV1Commands({
      config: {
        ROOT: config.ROOT,
        cfg: config.cfg,
        fs: config.fs,
        path: config.path,
        log: config.log,
        readJsonSafe: config.readJsonSafe,
        atomicWriteJson: config.atomicWriteJson,
        roleFor: config.roleFor
      },
      operations: {
        live: operations.live,
        appendActivity: operations.appendActivity,
        deliverPrompt: social.deliverPrompt,
        ensureSession: social.ensureSession
      },
      sessions: {
        socialV2: sessions.socialV2,
        state: sessions.state,
        allowed: sessions.allowed,
        social: sessions.social
      },
      social: {
        enterActive: social.enterActive,
        leaveActive: social.leaveActive,
        flushSummaries: social.flushSummaries,
        getSocialV2State: social.getSocialV2State,
        modeAllowed: social.modeAllowed
      }
    }),
    slang: createSlangCommands({
      live: operations.live,
      cfg: config.cfg,
      SLANG_STATUS: config.SLANG_STATUS,
      createSlangEntry: context.createSlangEntry,
      saveSlangStore: context.saveSlangStore,
      log: config.log,
      slangWindows: sessions.slangWindows,
      slangExtractionCooldowns: sessions.slangExtractionCooldowns,
      slangSubmitTimes: sessions.slangSubmitTimes,
      slangResearchingIds: sessions.slangResearchingIds,
      queueSlangTask: context.queueSlangTask,
      runSlangExtraction: context.runSlangExtraction,
      runSlangResearch: context.runSlangResearch,
      invalidateSlangLearnerSession: context.invalidateSlangLearnerSession,
      ROOT: config.ROOT,
      path: config.path,
      readJsonSafe: config.readJsonSafe,
      atomicWriteJson: config.atomicWriteJson,
      isAvailable: () => !!services.plugins?.pluginHost?.capabilities?.get('slang.instance')
    }),
    config: createConfigCommands({
      config: {
        CREDENTIAL_ITEMS: config.CREDENTIAL_ITEMS,
        ROOT: config.ROOT,
        STATE_DIR: config.STATE_DIR,
        TOOL_FLAGS: config.TOOL_FLAGS,
        DEFAULT_AUTO_AT: config.DEFAULT_AUTO_AT,
        DEFAULT_ERROR_MESSAGES: config.DEFAULT_ERROR_MESSAGES,
        TTS_DEFAULT_PROBABILITY: config.TTS_DEFAULT_PROBABILITY,
        cfg: config.cfg,
        log: config.log,
        maskValue: config.maskValue,
        path: config.path,
        readJsonSafe: config.readJsonSafe,
        atomicWriteJson: config.atomicWriteJson
      },
      helpers: { normalizeGapNoticeConfig: helpers.normalizeGapNoticeConfig },
      reverseSearcher: media.reverseSearcher,
      applyPixivAuth: config.applyPixivAuth,
      refreshAllDefaultWakeConfigsV2: social.refreshAllDefaultWakeConfigsV2
    }),
    plugins: createPluginCommands({
      root: config.ROOT,
      cfg: config.cfg,
      pluginHost: services.plugins?.pluginHost,
      fs: config.fs,
      path: config.path,
      log: config.log,
      maskValue: config.maskValue
    })
  };
}
