// 桥接插件运行时启动装配（从 bridge.js main() 抽出）。
//
// 只负责「创建 runtime → 启动 → 启动后恢复插件相关状态」，不持有业务状态；
// bridge 仍是状态所有者，传入 getter/setter 与启动后需要执行的窄回调。
import { createPluginRuntime } from '../plugin-runtime.js';

export async function startBridgePlugins({
  root,
  log = () => {},
  getConfig = () => ({}),
  setConfig = null,
  services = {},
  loadPixivAuth = () => ({ loaded: false, cookie: '' }),
  pixivAuthFile = '',
  setPixivCookie = () => {},
  startSentSweep = () => {},
  biliBootstrap = null,
  stickerService = null,
  stickerApi = null,
  stickerFile = '',
  loadSlang = () => [],
  slangFile = '',
  onRuntime = null
} = {}) {
  let runtime = null;
  let ttsEngine = null;
  let slangEntries = null;
  try {
    runtime = createPluginRuntime({
      root,
      log: (m) => log(m),
      getConfig,
      setConfig,
      services
    });
    // 必须在 start 前把 runtime 回填给 bridge：biliApi 等网关的 getCapability
    // 是延迟查询，但 biliBootstrap.start() 要在 runtime.start 之后立刻执行。
    if (typeof onRuntime === 'function') onRuntime(runtime);
    await runtime.start();
    const pixivAuth = loadPixivAuth(pixivAuthFile);
    setPixivCookie(pixivAuth.loaded ? pixivAuth.cookie : '');
    startSentSweep();
    biliBootstrap?.start?.();
    if (stickerService && stickerApi) stickerService.setEntries(stickerApi.loadStickerStore(stickerFile));
    slangEntries = loadSlang(slangFile);
    ttsEngine = runtime.ttsEngine();
    if (!runtime.tts()) log('[plugin] TTS 插件未加载；只发文字');
  } catch (error) {
    log(`[plugin] 运行时启动失败（不影响核心）：${error?.message ?? error}`);
    ttsEngine = null;
  }
  return { runtime, ttsEngine, slangEntries };
}
