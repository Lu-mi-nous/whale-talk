// 控制台媒体类读模型装配：图片 / 表情 / 等待 / B站。
// 从 facets/read-models.js 拆出，保留原依赖映射。
import { createImagesReadModel } from '../read-model/images.js';
import { createStickersReadModel } from '../read-model/stickers.js';
import { createWaitReadModel } from '../read-model/wait.js';
import { createBiliReadModel } from '../read-model/bili.js';

export function createMediaReadModels({ services = {} } = {}) {
  const config = services.config || {};
  const sessions = services.sessions || {};
  const messaging = services.messaging || {};
  const media = services.media || {};
  const social = services.social || {};
  const operations = services.operations || {};
  return {
    images: createImagesReadModel({
      cfg: config.cfg,
      live: operations.live,
      imageStore: media.imageStore,
      lastSentImage: sessions.lastSentImage,
      imagesEnabled: media.imagesEnabled,
      imagePreflightV2: media.imagePreflightV2,
      imageSendAllowed: media.imageSendAllowed,
      normalizeSourceFilter: media.normalizeSourceFilter,
      sourcePageOf: media.sourcePageOf,
      reverseSearcher: media.reverseSearcher
    }),
    stickers: createStickersReadModel({
      cfg: config.cfg,
      live: operations.live,
      stickerEnabled: media.stickerEnabled,
      syncStickerLibrary: media.syncStickerLibrary,
      formatStickerList: media.formatStickerList,
      stickerCacheOpts: media.stickerCacheOpts
    }),
    wait: createWaitReadModel({
      readToolLog: config.readToolLog,
      readFeedbackEntries: config.readFeedbackEntries,
      getSocialV2State: social.getSocialV2State,
      resolveReplyInfo: messaging.resolveReplyInfo
    }),
    bili: createBiliReadModel({
      cfg: config.cfg,
      ROOT: config.ROOT,
      live: operations.live,
      socialV2: sessions.socialV2,
      biliBrowseState: sessions.biliBrowseState,
      CACHE_GROUPS: config.CACHE_GROUPS,
      DEFAULT_SOVITS_DIR: config.DEFAULT_SOVITS_DIR,
      TTS_DEFAULT_PROBABILITY: config.TTS_DEFAULT_PROBABILITY,
      joinQueue: media.joinQueue,
      collectCacheItems: media.collectCacheItems,
      summarizeCache: media.summarizeCache,
      groupActivityScore: media.groupActivityScore,
      ttsNum: media.ttsNum,
      ttsSpeechParams: media.ttsSpeechParams,
      path: config.path
    }),
  };
}
