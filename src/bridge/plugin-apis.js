// R4.7-final-4：bridge 的插件 API 领域装配。
//
// 六个 `*-api.js` 网关都是「取插件能力 → 返回具名接口」的同一类依赖，
// 由这个 composition 模块统一创建，bridge 只保留一个装配入口。
// getCapability 必须是实时回调：pluginRuntime 在 main() 后段才创建。
import { createImagesApi } from '../images-api.js';
import { createBiliApi } from '../bili-api.js';
import { createStickersApi } from '../stickers-api.js';
import { createMediaToolsApi } from '../media-tools-api.js';
import { createSlangApi } from '../slang-api.js';
import { createSharedMemoryApi } from '../shared-memory-api.js';

export function createBridgePluginApis({ getCapability } = {}) {
  const capability = typeof getCapability === 'function' ? getCapability : () => undefined;
  return {
    imageApi: createImagesApi({ getCapability: capability }),
    biliApi: createBiliApi({ getCapability: capability }),
    stickerApi: createStickersApi({ getCapability: capability }),
    mediaToolsApi: createMediaToolsApi({ getCapability: capability }),
    slangApi: createSlangApi({ getCapability: capability }),
    sharedMemoryApi: createSharedMemoryApi({ getCapability: capability })
  };
}
