// 控制台运行态命令装配：会话只读 / 核心 / 记忆 / 访问控制 / Agent 回调。
// 从 facets/commands.js 拆出，保留原依赖映射。
import { createSocialReadCommands } from '../commands/social-read.js';
import { createCoreCommands } from '../commands/core.js';
import { createMemoryCommands } from '../commands/memory.js';
import { createAccessCommands } from '../commands/access.js';
import { createAgentCommands } from '../commands/agent.js';

export function createRuntimeCommands({ services = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const context = services.context || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};
  return {
    socialRead: createSocialReadCommands({
      config: { cfg: config.cfg, log: config.log },
      sessions: {
        markReadCalledKeys: sessions.markReadCalledKeys,
        wakeConfigUpdatedKeys: sessions.wakeConfigUpdatedKeys,
        wakeConfigMissCount: sessions.wakeConfigMissCount
      },
      social: {
        getSocialV2State: social.getSocialV2State,
        findCallersV2: social.findCallersV2,
        isSleepingConfigV2: social.isSleepingConfigV2,
        preSleepWaitBlockedV2: social.preSleepWaitBlockedV2,
        ensureWakeableV2: social.ensureWakeableV2,
        computeWakeSafetyV2: social.computeWakeSafetyV2,
        saveSocialV2State: social.saveSocialV2State,
        cancelReplyCheckV2: social.cancelReplyCheckV2,
        setupSleepTimerV2: social.setupSleepTimerV2,
        normalizeSpeakerIdsV2: social.normalizeSpeakerIdsV2,
        sendWakePromptV2: social.sendWakePromptV2
      },
      operations: {
        live: operations.live,
        modeAllowed: social.modeAllowed
      }
    }),
    core: createCoreCommands({
      config: {
        ROOT: config.ROOT,
        STATE_DIR: config.STATE_DIR,
        cfg: config.cfg,
        fs: config.fs,
        path: config.path,
        log: config.log,
        readJsonSafe: config.readJsonSafe,
        atomicWriteJson: config.atomicWriteJson,
        atomicWriteText: config.atomicWriteText
      },
      sessions: {
        state: sessions.state,
        socialV2: sessions.socialV2
      },
      social: {
        cleanupSocialForModeChange: social.cleanupSocialForModeChange,
        clearAllSocialV2Timers: social.clearAllSocialV2Timers,
        drainAllPromptQueues: social.drainAllPromptQueues,
        setupSleepTimerV2: social.setupSleepTimerV2,
        scheduleProactiveCheckV2: social.scheduleProactiveCheckV2
      },
      role: {
        readRoleState: config.readRoleState,
        writeRoleState: config.writeRoleState,
        writeConversationRole: config.writeConversationRole,
        sanitizeRoleName: config.sanitizeRoleName,
        roleExists: config.roleExists,
        roleFor: config.roleFor
      },
      operations: { live: operations.live }
    }),
    memory: createMemoryCommands({
      getSocialV2State: social.getSocialV2State,
      appendMemoryV2: context.appendMemoryV2,
      formatMemoryV2: context.formatMemoryV2,
      saveSocialV2State: social.saveSocialV2State,
      redactKnownTokensOnly: messaging.redactKnownTokensOnly
    }),
    access: createAccessCommands({
      config: {
        ROOT: config.ROOT,
        STATE_DIR: config.STATE_DIR,
        cfg: config.cfg,
        crypto: config.crypto,
        fs: config.fs,
        path: config.path,
        log: config.log,
        readJsonSafe: config.readJsonSafe,
        atomicWriteJson: config.atomicWriteJson,
        atomicWriteText: config.atomicWriteText
      },
      live: operations.live,
      SENSITIVE_RE: config.SENSITIVE_RE,
      allowed: sessions.allowed,
      modeAllowed: social.modeAllowed,
      normalizeOwnerQQ: social.normalizeOwnerQQ,
      normalizePrivateMode: social.normalizePrivateMode,
      refreshFriendList: operations.refreshFriendList,
      escapeCqText: messaging.escapeCqText,
      redactKnownTokensOnly: messaging.redactKnownTokensOnly,
      bot: messaging.bot,
      text: config.text,
      recordSentMessage: messaging.recordSentMessage
    }),
    agent: createAgentCommands({
      config: {
        cfg: config.cfg,
        MAX_MEDIA_BYTES: config.MAX_MEDIA_BYTES,
        SENSITIVE_RE: config.SENSITIVE_RE,
        log: config.log
      },
      operations: {
        live: operations.live,
        ops: operations.ops,
        appendActivity: operations.appendActivity
      },
      sessions: {
        socialV2: sessions.socialV2,
        imageSendTimes: sessions.imageSendTimes,
        getSocialV2State: social.getSocialV2State,
        saveSocialV2State: social.saveSocialV2State
      },
      media: {
        imageSendAllowed: media.imageSendAllowed,
        onebotSendImageFile: media.onebotSendImageFile,
        sendToQQ: messaging.sendToQQ,
        sniffImageMime: media.sniffImageMime,
        sendMessagesV2: messaging.sendMessagesV2
      },
      messaging: {
        recordSentMessagesV2: messaging.recordSentMessagesV2,
        stripLeadingMetaMarker: messaging.stripLeadingMetaMarker,
        unquoteJsonString: messaging.unquoteJsonString,
        isSymbolicReplyRef: messaging.isSymbolicReplyRef,
        resolveReplyTargetV2: messaging.resolveReplyTargetV2
      },
      social: {
        scheduleReplyCheckV2: social.scheduleReplyCheckV2,
        shouldBlockSilentReply: social.shouldBlockSilentReply,
        modeAllowed: social.modeAllowed
      }
    }),
  };
}
