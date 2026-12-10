// R4.7-final-4：bridge 的媒体域装配。
//
// 表情服务、图库门面、取图请求策略和贴表情限流都属于「媒体」责任，
// 统一在 composition 模块创建；bridge 只保留运行时回调与后续包装函数。
import { createStickerService } from '../sticker-service.js';
import { createImageFacade } from '../image-facade.js';
import { createImageRequestService } from '../image-request.js';
import { createReactionGate } from '../emoji-react.js';

export function createBridgeMediaServices({
  stickerApi,
  imageApi,
  cfg,
  stickerFile,
  stickerCacheDir,
  stateDir,
  request,
  getSocialV2State,
  fetchOneBotImage,
  fetchFaceMedia,
  shrinkStickerForUpload,
  uploadMaxBytes,
  uploadTargetBytes,
  log,
  imageLibDir,
  imageFetchStateFile,
  styleCenterFile,
  imageFetchUA,
  sourceDownloadHeaders
}) {
  const stickerService = createStickerService({
    stickerApi,
    cfg,
    file: stickerFile,
    cacheDir: stickerCacheDir,
    stateDir,
    request,
    getSocialV2State,
    fetchOneBotImage,
    fetchFaceMedia,
    shrinkStickerForUpload,
    uploadMaxBytes,
    uploadTargetBytes,
    log
  });

  const imageFacade = createImageFacade({
    imageApi,
    cfg,
    imageLibDir,
    imageFetchStateFile,
    styleCenterFile,
    imageFetchUA,
    sourceDownloadHeaders,
    log
  });
  const imageStore = imageFacade.imageStore;

  const imageRequestService = createImageRequestService({
    imageApi,
    cfg,
    imageStore,
    imageFetchUA,
    sourceDownloadHeaders,
    log
  });

  const emojiReactGate = createReactionGate({
    cooldownMs: Math.max(0, Number(cfg.socialV2?.emojiReact?.cooldownMs) || 60 * 1000),
    maxPerHour: Math.max(0, Number(cfg.socialV2?.emojiReact?.maxPerHour) || 15)
  });

  return { stickerService, imageFacade, imageStore, imageRequestService, emojiReactGate };
}
