// 控制台媒体类命令装配：图片 / 表情 / 等待 / B站。
// 从 facets/commands.js 拆出，保留原来的依赖映射，不改变命令行为。
import { createImagesCommands } from '../commands/images.js';
import { createStickersCommands } from '../commands/stickers.js';
import { createWaitCommands } from '../commands/wait.js';
import { createBiliCommands } from '../commands/bili.js';

export function createMediaCommands({ services = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};
  return {
    images: createImagesCommands({
      config: {
        cfg: config.cfg,
        ROOT: config.ROOT,
        STATE_DIR: config.STATE_DIR,
        STICKER_CACHE_DIR: config.STICKER_CACHE_DIR,
        MAX_MEDIA_BYTES: config.MAX_MEDIA_BYTES,
        MAX_MEDIA_PIXELS: config.MAX_MEDIA_PIXELS,
        REACTION_EMOJIS: config.REACTION_EMOJIS,
        fs: config.fs,
        path: config.path,
        crypto: config.crypto,
        sleep: config.sleep,
        log: config.log
      },
      operations: {
        live: operations.live,
        ops: operations.ops,
        appendActivity: operations.appendActivity
      },
      sessions: {
        socialV2: sessions.socialV2,
        getSocialV2State: social.getSocialV2State,
        saveSocialV2State: social.saveSocialV2State,
        lastSentImage: sessions.lastSentImage
      },
      media: {
        imageStore: media.imageStore,
        imagesEnabled: media.imagesEnabled,
        sendImageV2: media.sendImageV2,
        archiveImage: media.archiveImage,
        reverseSearcher: media.reverseSearcher,
        findMessageMediaAsync: media.findMessageMediaAsync,
        fetchMediaData: media.fetchMediaData,
        onebotSendImageFile: media.onebotSendImageFile,
        onebotSendVideoFile: media.onebotSendVideoFile,
        getStickerImageData: media.getStickerImageData,
        safeFetchBuffer: media.safeFetchBuffer,
        getImageDimensions: media.getImageDimensions,
        mimeFromBuffer: media.mimeFromBuffer,
        mimeFromUrl: media.mimeFromUrl,
        writeStickerCacheImage: media.writeStickerCacheImage,
        stickerEnabled: media.stickerEnabled,
        refreshImageLib: media.refreshImageLib
      },
      emoji: {
        emojiCatalogIds: media.emojiCatalogIds,
        emojiReactGate: media.emojiReactGate,
        setEmojiLike: media.setEmojiLike,
        validateEmojiId: media.validateEmojiId
      },
      x: { xMonitor: services.plugins?.xMonitor },
      policy: {
        modeAllowed: social.modeAllowed,
        shouldBlockSilentReply: social.shouldBlockSilentReply
      }
    }),
    stickers: createStickersCommands({
      config: {
        cfg: config.cfg,
        STATE_DIR: config.STATE_DIR,
        fs: config.fs,
        path: config.path,
        log: config.log,
        ttsNum: media.ttsNum
      },
      operations: {
        live: operations.live,
        ops: operations.ops,
        appendActivity: operations.appendActivity
      },
      sessions: {
        socialV2: sessions.socialV2,
        getSocialV2State: social.getSocialV2State,
        saveSocialV2State: social.saveSocialV2State,
        gitHubShotTimes: sessions.gitHubShotTimes
      },
      social: { scheduleReplyCheckV2: social.scheduleReplyCheckV2 },
      media: {
        stickerEnabled: media.stickerEnabled,
        applyStickerNoteV2: media.applyStickerNoteV2,
        deleteStickerV2: media.deleteStickerV2,
        setStickerRemarkV2: media.setStickerRemarkV2,
        sendStickerV2: media.sendStickerV2,
        collectStickerV2: media.collectStickerV2,
        syncStickerLibrary: media.syncStickerLibrary,
        saveStickerImage: media.saveStickerImage,
        crawlAigengtu: media.crawlAigengtu,
        crawlUrl: media.crawlUrl,
        readXPost: media.readXPost,
        isAigengtuUrl: media.isAigengtuUrl,
        onebotSendImageFile: media.onebotSendImageFile,
        onebotSendVoiceFile: media.onebotSendVoiceFile,
        sendToQQ: media.sendToQQ
      },
      messaging: {
        recordSentMessagesV2: messaging.recordSentMessagesV2
      },
      github: {
        parseGitHubUrl: media.parseGitHubUrl,
        extractGitHubUrl: media.extractGitHubUrl,
        screenshotGitHubRepo: media.screenshotGitHubRepo
      },
      reply: {
        isSymbolicReplyRef: messaging.isSymbolicReplyRef,
        resolveReplyTargetV2: messaging.resolveReplyTargetV2
      },
      crawl: { bot: messaging.bot },
      policy: {
        modeAllowed: social.modeAllowed,
        shouldBlockSilentReply: social.shouldBlockSilentReply,
        isOwnerTurn: messaging.isOwnerTurn
      },
      menu: {
        renderFeatureMenu: media.renderFeatureMenu,
        roleFor: config.roleFor
      }
    }),
    wait: createWaitCommands({
      config: {
        cfg: config.cfg,
        FORCE_WRAPUP_HINT: config.FORCE_WRAPUP_HINT,
        WAIT_QUIET_CAP_MS: config.WAIT_QUIET_CAP_MS,
        WAIT_TURN_MAX_COUNT: config.WAIT_TURN_MAX_COUNT,
        WAIT_TURN_MAX_MS: config.WAIT_TURN_MAX_MS,
        WAIT_WINDOW_MAX: config.WAIT_WINDOW_MAX,
        WAIT_WINDOW_MS: config.WAIT_WINDOW_MS,
        TOOL_LOG_FILE: config.TOOL_LOG_FILE,
        FEEDBACK_FILE: config.FEEDBACK_FILE,
        fs: config.fs,
        atomicWriteJson: config.atomicWriteJson,
        log: config.log,
        notifyOwnerOfError: operations.notifyOwnerOfError
      },
      sessions: { socialV2: sessions.socialV2 },
      state: {
        activeWaits: sessions.activeWaits,
        waitTurnStats: sessions.waitTurnStats,
        waitTurnTotals: sessions.waitTurnTotals,
        v2TurnStartAt: sessions.v2TurnStartAt,
        state: sessions.state,
        feedbackTimes: sessions.feedbackTimes
      },
      social: {
        getSocialV2State: social.getSocialV2State,
        saveSocialV2State: social.saveSocialV2State,
        cancelReplyCheckV2: social.cancelReplyCheckV2,
        suggestQuietMsV2: social.suggestQuietMsV2,
        preSleepWaitBlockedV2: social.preSleepWaitBlockedV2
      },
      operations: {
        looksLikeUnfinished: messaging.looksLikeUnfinished,
        sleep: config.sleep,
        appendActivity: operations.appendActivity,
        appendFeedbackEntry: operations.appendFeedbackEntry
      }
    }),
    bili: createBiliCommands({
      config: {
        cfg: config.cfg,
        ROOT: config.ROOT,
        STATE_DIR: config.STATE_DIR,
        DEFAULT_SOVITS_DIR: config.DEFAULT_SOVITS_DIR,
        fs: config.fs,
        path: config.path,
        log: config.log,
        ttsSpeechParams: media.ttsSpeechParams,
        readJsonSafe: config.readJsonSafe,
        atomicWriteJson: config.atomicWriteJson
      },
      operations: {
        live: operations.live,
        appendActivity: operations.appendActivity
      },
      sessions: {
        biliInfoCache: sessions.biliInfoCache,
        socialV2: sessions.socialV2,
        biliBrowseState: sessions.biliBrowseState
      },
      media: {
        searchVideos: media.searchVideos,
        fetchVideoInfo: media.fetchVideoInfo,
        resolveBiliId: media.resolveBiliId,
        watchVideo: media.watchVideo,
        handleBiliMusic: media.handleBiliMusic,
        rememberBiliInfo: media.rememberBiliInfo
      },
      social: {
        scheduleBiliBrowse: media.scheduleBiliBrowse,
        runBiliBrowse: media.runBiliBrowse
      },
      cache: {
        collectCacheItems: media.collectCacheItems,
        purgeCache: media.purgeCache,
        humanBytes: config.humanBytes
      }
    }),
  };
}
