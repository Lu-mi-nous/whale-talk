// X（Twitter）帖子插件（R4.5-3）。
//
// 边界：抓取、翻页、置顶识别、翻译、卡片渲染、配图/视频缓存全部在 `lib/`；
// 这里只构造 XMonitor 实例并交给运行时（`pluginRuntime.xMonitor()`），以及控制台卡片。
//
// 群聊的 qq_crawl_web 通过运行时访问单帖文本。私聊按账号转发沿用 fetchXPosts 开关。
import { XMonitor } from './lib/index.mjs';
import { createConfigItems } from './config-items.js';
import { registerXPostsTools } from './mcp-tools.js';

export function create(ctx) {
  registerXPostsTools(ctx);
  const monitor = new XMonitor({
    root: ctx.root,
    onTokenUsage: (usage, meta) => ctx.tokenUsage?.record?.(usage, meta),
    log: (m) => ctx.log(m)
  });

  ctx.console?.registerCard?.({
    id: 'x-posts',
    title: 'X（Twitter）帖子',
    description: '群聊单帖文本经过审查。私聊可按账号拉取并渲染卡片。',
    endpoint: '/api/plugins/x-posts/card'
  });
  ctx.console?.registerConfigItems?.(createConfigItems(ctx));
  ctx.console?.registerRoute?.('/api/plugins/x-posts/card', (req, res, url, helpers) => {
    let auth = null;
    try { auth = monitor.describeAuth(); } catch (error) { auth = { available: false, error: String(error?.message ?? error) }; }
    helpers.sendJson({
      ok: true,
      id: 'x-posts',
      enabled: ctx.config.get().enabled !== false,
      auth
    });
  });

  function start() {
    const cfg = ctx.config.get() || {};
    let auth = null;
    try { auth = monitor.describeAuth(); } catch {}
    ctx.log(`已加载（配置${cfg.enabled === false ? '关闭' : '开启'}；私聊转发登录态 ${auth?.available ? '可用' : '不可用'}）`);
  }

  function stop() {
    try { monitor?.mediaCache?.stop?.(); } catch {}
  }

  return { start, stop, monitor };
}
