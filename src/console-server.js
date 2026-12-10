// 本地控制台与 MCP 回调 HTTP 服务。依赖由 bridge.js 显式注入，动态状态经 live 访问。
import { createSharedMemoryApi } from './shared-memory-api.js';
import { normalizeTokenFuseConfig, normalizeTokenFuseOverride, effectiveTokenFuseThresholds } from './token-fuse.js';
import { createQoderCreditsService, normalizeQoderCreditsConfig } from './qoder-credits.js';
import { normalizeGapNoticeConfig } from './session-gap.js';
import { createConsoleRouter } from './console/router.js';
import { ensureConsoleServices, assertConsoleDomainKeys } from './console/composition.js';
import { createConsoleFacets } from './console/facets.js';
import * as overviewRoutes from './console/routes/00-overview.js';
import * as coreRoutes from './console/routes/01-core.js';
import * as slangRoutes from './console/routes/02-slang.js';
import * as accessRoutes from './console/routes/03-access.js';
import * as socialV1Routes from './console/routes/04-social-v1.js';
import * as tokenRoutes from './console/routes/05-token.js';
import * as configRoutes from './console/routes/06-config.js';
import * as activityRoutes from './console/routes/07-activity.js';
import * as socialReadRoutes from './console/routes/08-social-read.js';
import * as messagingRoutes from './console/routes/09-messaging.js';
import * as imageRoutes from './console/routes/10-images.js';
import * as stickerRoutes from './console/routes/11-stickers.js';
import * as waitRoutes from './console/routes/12-wait.js';
import * as forwardRoutes from './console/routes/13-forward.js';
import * as biliRoutes from './console/routes/14-bili.js';
import * as memoryRoutes from './console/routes/15-memory.js';
import * as contextRoutes from './console/routes/16-context.js';
import * as agentRoutes from './console/routes/17-agent.js';
import * as opsRoutes from './console/routes/18-ops.js';
import { buildSessionUsageRows, createSessionAuthHelpers } from './console/read-model/session.js';
import { parseChangelogMarkdown, sanitizeDevLogText } from './console/read-model/devlog.js';
import { AGENT_ALLOWED_PATHS, isAgentRouteAllowed } from './console/agent-routes.js';
export { AGENT_ALLOWED_PATHS, isAgentRouteAllowed };
export { parseChangelogMarkdown, sanitizeDevLogText };
export { buildSessionUsageRows };

/** 分域路由模块（顺序无关：每个模块声明自己的 method+path）。 */
const DOMAIN_ROUTES = [
  coreRoutes, slangRoutes, accessRoutes, socialV1Routes, tokenRoutes, configRoutes,
  activityRoutes, socialReadRoutes, messagingRoutes, imageRoutes, stickerRoutes,
  waitRoutes, forwardRoutes, biliRoutes, memoryRoutes, contextRoutes, agentRoutes, opsRoutes
];


export function createConsoleServer(input) {
  // R4.7-1：生产入口只接收 8 个领域对象；旧测试/旧调用仍可传平铺 deps（迁移期兼容）。
  const services = ensureConsoleServices(input);
  assertConsoleDomainKeys(services, { allowMissing: true });
  // 生产宿主直接从 8 个领域取能力；不再构造 266 键的扁平兼容视图。
  const live = services.operations.live;
  const pluginHost = services.plugins.pluginHost;
  const { normalizeSharedMemoryConfig, sharedMemoryStats, listSharedPeople, forgetSharedPerson, clearSharedMemory } = createSharedMemoryApi({ getCapability: name => pluginHost?.capabilities?.get(name) });
  const {
    ROOT,
    TOOL_FLAGS,
    cfg,
    fs,
    http,
    log,
    path,
    text
  } = services.config;
  const { api } = services.messaging;
  const { groupedToolFlags, toolNamesOf } = services.plugins;
  const { loadOrCreateConsoleToken } = services.operations;

    // R4.7-2/3：面向用例的读模型与命令。只从 8 个领域对象取实现，
    // 路由不再把 266 项平铺 deps 当依赖袋（见 src/console/facets.js）。
    // helpers 是 console-server 内的纯工具/归一化函数，读模型与命令按需取用。
    const qoderCredits = createQoderCreditsService({
      getConfig: () => cfg,
      log
    });
    // 启动后异步预热一次 Qoder 积分与定价（不阻塞控制台监听）
    void qoderCredits.refresh({ force: true }).catch(() => {});

    const consoleHelpers = {
      buildSessionUsageRows,
      parseChangelogMarkdown,
      sanitizeDevLogText,
      isAgentRouteAllowed,
      normalizeGapNoticeConfig,
      normalizeSharedMemoryConfig,
      sharedMemoryStats,
      listSharedPeople,
      forgetSharedPerson,
      clearSharedMemory,
      normalizeTokenFuseConfig,
      normalizeTokenFuseOverride,
      effectiveTokenFuseThresholds,
      qoderCredits,
      normalizeQoderCreditsConfig
    };
    const { readModels, commands } = createConsoleFacets(services, { buildSessionUsageRows, helpers: consoleHelpers });

    const port = cfg.consolePort ?? 3100;
    // 控制台鉴权：
    //   - `consoleAuth: false` → **不要求令牌**（用户要求：每次刷新都要填太麻烦）。
    //   - 否则：优先用 config.consoleToken，未配置则自动生成并持久化到 state/console-token。
    //
    // 为什么每次刷新都会问：浏览器直接访问 `/` 是普通导航，**没法带自定义请求头**，
    // 所以即便 localStorage 里存着令牌，根路径那一步仍然 401 → 弹 prompt；
    // `?token=` 进来的那次会被前端 replaceState 从地址栏抹掉，于是下次刷新又丢。
    // 关掉鉴权就绕过了这个死循环。
    //
    // 关闭后仍保留两道防线（见下方 CSRF 段）：
    //   ① 只监听 127.0.0.1（外网/局域网访问不到）；
    //   ② 写操作必须是 application/json 且 Origin 为本机页面——
    //      这能挡住「别的网页用表单/图片/跨站 fetch 打 /api/restart 这类破坏性接口」。
    const authDisabled = cfg.consoleAuth === false;
    const configuredToken = String(cfg.consoleToken ?? '').trim();
    const tokenValid = configuredToken.length >= 16 && configuredToken.length <= 128 && /^[A-Za-z0-9_-]+$/.test(configuredToken);
    // 令牌会被 POST /api/console/token 旋转。用对象持有同一份引用，
    // 分域路由（03-access）改到的是这里，而不是一份快照。
    const authState = {
      consoleToken: authDisabled ? '' : (tokenValid ? configuredToken : loadOrCreateConsoleToken())
    };
    if (authDisabled) log('控制台鉴权已关闭（config.consoleAuth=false）：不校验令牌，仅监听 127.0.0.1 + 写操作校验 Origin');
    else if (!tokenValid && configuredToken) log(`控制台 config.consoleToken 长度/字符不合法，已忽略并回退到自动生成令牌`);
    else if (!configuredToken) log(`控制台未配置 consoleToken，已自动生成：${String(authState.consoleToken).slice(0, 6)}…（完整值保存在 state/console-token）`);
    // 鲸语会话级隔离：MCP 工具调用时若带 x-agent-token，则必须匹配该会话的 agentToken。
    // 控制台/管理端请求不带此头，仍走 consoleToken 管理通道。
    // 会话 token 对账与准入判断收在 console/read-model/session.js。
    const { agentTokenOk, v2SessionAllowed, isPaused } = createSessionAuthHelpers(services.sessions, services.social);
    const v2ToolEnabled = (flag) => cfg.socialV2?.tools?.[flag] !== false;
    // R4：控制台路由按域拆到 src/console/routes/*.js。这里只装配路由表，
    // 鉴权 / CSRF / agent 白名单 / 暂停隔离仍在本文件统一处理；命中即返回。
    const consoleRouter = createConsoleRouter();
    // 概览类（about/plugins/tasks/tool-flags）用 register() 直接挂 handler。
    const routeStaticCtx = { cfg, root: ROOT, TOOL_FLAGS, groupedToolFlags, toolNamesOf };
    overviewRoutes.register(consoleRouter, routeStaticCtx);
    // 其余按域模块：模块自带 routes 清单 + handle，内部保留原来的 if 链。
    for (const routeModule of DOMAIN_ROUTES) {
      const owner = { '02-slang': 'slang', '10-images': 'images', '11-stickers': 'stickers', '14-bili': 'bili' }[routeModule.id];
      consoleRouter.use({ ...routeModule, handle: (req, res, url, ctx) => {
        if (owner && pluginHost && !pluginHost.capabilities?.get(`${owner}.instance`)) {
          ctx.sendJson({ ok: false, error: '插件能力不可用' }, 503); return;
        }
        return routeModule.handle(req, res, url, ctx);
      } });
    }

    // 插件控制台路由（R4-5）：插件用 ctx.console.registerRoute 声明，核心只转发。
    // 路径必须以 /api/plugins/<id>/ 开头（context.js 已校验），没有注册就没有入口。
    for (const plugin of pluginHost?.list?.() ?? []) {
      const pctx = pluginHost?.getContext?.(plugin.id);
      for (const route of pctx?.console?.routes ?? []) {
        const handler = (req, res, url, rctx) => {
          const current = pluginHost?.getContext?.(plugin.id);
          const active = current?.console?.routes?.find(r => r.path === route.path && r.method === route.method);
          if (!active) return rctx.sendJson({ ok: false, error: '插件能力不可用' }, 404);
          return active.handler(req, res, url, {
          sendJson: rctx.sendJson,
          readBody: rctx.readBody,
          config: current.config,
          state: current.state,
          log: current.log
        });
        };
        if (String(route.method).toUpperCase() === 'POST') consoleRouter.post(route.path, handler);
        else consoleRouter.get(route.path, handler);
      }
    }
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const SECURITY_HEADERS = {
        'X-Frame-Options': 'DENY',
        // img-src / media-src / connect-src 需要单独放行 blob:。
        //
        // 为什么（两次都踩到，症状都极隐蔽）：
        //   ① 2026-10-21「生成报表图」：fetch → Blob → createObjectURL → <img>。
        //      `default-src 'self'` 不含 blob:，图被静默拦掉——
        //      img 在、complete 为 true、naturalWidth 却是 0，页面只剩 alt 文字。
        //   ② 2026-10-22「试听一句」：<audio src=blob:...> 同理。
        //      media-src 没放行 → 播放器空白；页面内 fetch(blob:) 也失败
        //      （TypeError: Failed to fetch），因为 connect-src 也没放行。
        //      表面看是"按钮点了没反应"，实际是 CSP 静默拦截。
        // 只放开这三类（分别是图片、音视频、同页 fetch），script-src 仍限 self。
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; "
          + "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
          + "media-src 'self' blob: data:; connect-src 'self' blob: data:",
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      };
      const sendJson = (obj, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
        res.end(JSON.stringify(obj, null, 2));
      };
      // 请求体读取。默认上限 1MB（控制台/配置类请求都远小于此，
      // 收得紧一些可以挡掉恶意大包），个别需要传图片的路由可以显式放宽。
      //
      // 为什么要能放宽（2026-10-19）：超分回传要 POST 一张 base64 图片，
      // 800×652 的 PNG 就 600KB、编码后 800KB，稍微大一点就撞 413。
      // 但**不放宽全局**——只有白名单里的路由能申请大上限，其余仍受 1MB 约束。
      //
      // 注意这里管的是**第一跳**（MCP → 桥接），不是发到 QQ 的那一跳：
      //   链路是 MCP --base64--> 桥接(:3100) --base64--> OneBot(:3000) --> QQ
      //   第一跳放宽到 8MB 只是让请求进得来；第二跳受 OneBot 自身限制（实测 base64
      //   超过约 2MB 就直接 ECONNRESET，且不返回错误码），那个改不了，只能靠
      //   MCP 侧提前压到 1.3MB 原始字节（≈1.73MB base64）。两者是**并存**的，
      //   不是二选一：只放宽第一跳，图会在第二跳静默失败（实测 6.8MB base64：
      //   第一跳 500「发送失败: fetch failed」= 它成功收到了大图、但转发时被 OneBot 拒绝）。
      const BIG_BODY_ROUTES = new Set(['/api/socialV2/send-upscaled']);
      const readBody = (options = {}) => new Promise((resolve, reject) => {
        // 路由级上限：只允许白名单路由申请，且不得超过 8MB（够放 3~4MB 图片的 base64）。
        const routeWantsBig = BIG_BODY_ROUTES.has(String(options.route ?? ''));
        const MAX_BODY_BYTES = routeWantsBig
          ? Math.min(8_000_000, Number(options.maxBytes) || 8_000_000)
          : 1_000_000;
        const chunks = [];
        let total = 0;
        let settled = false;
        let bodyTimer = null;
        const fail = (status, message) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          const err = new Error(message);
          err.statusCode = status;
          reject(err);
        };
        const done = (val) => {
          if (settled) return;
          settled = true;
          if (bodyTimer) clearTimeout(bodyTimer);
          resolve(val);
        };
        // 提前按 Content-Length 拒绝超限请求体
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
          fail(413, '请求体过大（超过 1MB）');
          return;
        }
        bodyTimer = setTimeout(() => fail(400, '请求体读取超时'), 30000);
        req.on('data', (c) => {
          if (settled) return;
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          total += buf.length;
          if (total > MAX_BODY_BYTES) {
            req.pause();
            fail(413, '请求体过大（超过 1MB）');
            return;
          }
          chunks.push(buf);
        });
        req.on('end', () => {
          if (settled) return;
          const data = Buffer.concat(chunks).toString('utf8');
          if (!data.trim()) { done({}); return; }
          let parsed;
          try { parsed = JSON.parse(data); } catch { fail(400, '请求体必须是合法 JSON'); return; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            fail(400, '请求体必须是 JSON 对象');
            return;
          }
          done(parsed);
        });
        // 请求体超限/连接异常时也要结束等待，避免 handler 悬挂
        req.on('error', () => fail(400, '请求体读取失败'));
        req.on('aborted', () => fail(400, '请求体读取中断'));
      });
      // 控制台静态资源（C0）：/console/* 只服务 public/console/**，仅本机监听。
      //
      // 为什么放在鉴权之前：页面里的 <link>/<script src> 无法带 ?token=，
      // 若对静态资源也要求令牌，页面样式和脚本会 401。这里只暴露**前端源码**
      // （仓库里本就可见），不含任何配置/状态数据；数据接口仍然全部鉴权。
      if (req.method === 'GET' && url.pathname.startsWith('/console/')) {
        let rel = '';
        try { rel = decodeURIComponent(url.pathname.slice('/console/'.length)); } catch {}
        const base = path.join(ROOT, 'public', 'console');
        const file = path.resolve(base, rel);
        const ext = path.extname(file).toLowerCase();
        const MIME = {
          '.js': 'text/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.svg': 'image/svg+xml',
          '.html': 'text/html; charset=utf-8'
        };
        if (!rel || !file.startsWith(base + path.sep) || !MIME[ext]) {
          sendJson({ ok: false, error: 'not found' }, 404);
          return;
        }
        try {
          const buf = fs.readFileSync(file);
          res.writeHead(200, { 'content-type': MIME[ext], 'cache-control': 'no-cache', ...SECURITY_HEADERS });
          res.end(buf);
        } catch {
          sendJson({ ok: false, error: 'not found' }, 404);
        }
        return;
      }
      // 控制台鉴权：所有请求需带 x-console-token 或 ?token=
      // 注意：MCP 工具（AI 侧）调用时**同时**带 x-console-token 和 x-agent-token
      // （见 mcp-snowluma-safe.js 的 agentApi：它会读 state/console-token 补上），
      // 所以这里不需要为 agent 调用开豁免——曾误加过一个 AGENT_CALLABLE 白名单，
      // 既多余（请求本来就带 console token）又危险（会绕开控制台令牌）。
      const suppliedToken = url.searchParams.get('token') ?? req.headers['x-console-token'];
      if (authState.consoleToken && suppliedToken !== authState.consoleToken) {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end('<!doctype html><meta charset="utf-8"><title>需要令牌</title><script>const t=prompt(\'请输入控制台访问令牌\');if(t)location.href=\'/?token=\'+encodeURIComponent(t);</script>');
        } else {
          sendJson({ ok: false, error: '未授权：请提供控制台访问令牌' }, 401);
        }
        return;
      }
      // CSRF 防护：所有写操作必须是 application/json，且（若带 Origin）必须来自本机页面。
      // 默认未配 consoleToken 时，这可阻止任意网页用表单/跨站请求触发
      // /api/restart、/api/workspace/reset、/api/role 等破坏性接口。
      if (req.method !== 'GET') {
        const ctype = String(req.headers['content-type'] ?? '');
        if (!ctype.toLowerCase().includes('application/json')) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
        const origin = req.headers['origin'];
        if (origin) {
          let originHost = '';
          try { originHost = new URL(String(origin)).host; } catch {}
          if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(originHost)) {
            sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
            return;
          }
        }
      }
      try {
        // 空 agent token 一律拒绝，防止 MCP 传入空字符串时被当作“管理端/无 token”绕过校验。
        // Headers 构造器会把 undefined 头值强转成字面量 "undefined"（实测 2026-11-07：
        // images 具名服务 payload 漏 token，发图全部 403「agent token 无效」，极难排查），
        // 所以 "undefined"/"null" 也按空处理，让这类 bug 变成一眼能看懂的报错。
        if (req.headers['x-agent-token'] === '' || req.headers['x-agent-token'] === 'undefined' || req.headers['x-agent-token'] === 'null') {
          sendJson({ ok: false, error: 'agent token 不能为空（MCP 侧请求头丢了 token，通常是具名服务 payload 漏传 token）' }, 403);
          return;
        }
        // 暂停鲸语 AI 时，所有带 agent token 的 v2 工具调用一律拒绝
        if (isPaused() && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 鲸语模式总开关：关闭后 agent token 调用的 v2 工具全部拒绝（控制台仍可管理）
        if (cfg.socialV2?.enabled === false && req.headers['x-agent-token'] && (url.pathname.startsWith('/api/socialV2/') || url.pathname.startsWith('/api/send/') || url.pathname.startsWith('/api/images/'))) {
          sendJson({ ok: false, error: '鲸语模式已关闭，当前不允许执行 v2 工具' }, 403);
          return;
        }
        // 模式隔离：带 agent token 的 v2 接口只允许在 鲸语模式下使用
        if (req.headers['x-agent-token'] && url.pathname.startsWith('/api/socialV2/') && live.currentMode !== 'whale') {
          sendJson({ ok: false, error: '该接口仅 鲸语模式可用' }, 403);
          return;
        }
        // Agent 默认拒绝，只允许 MCP 实际需要的显式路由；新增工具必须同步加入允许清单。
        if (req.headers['x-agent-token'] && !isAgentRouteAllowed(url.pathname, req.method)) {
          sendJson({ ok: false, error: '该接口仅控制台可用' }, 403);
          return;
        }
        // R4：分域路由（src/console/routes/*）先匹配；未命中再走下方内联路由。
        if (await consoleRouter.handle(req, res, url, {
          ...routeStaticCtx,
          req, res, url, sendJson, readBody,
          port,
          authState,
          securityHeaders: SECURITY_HEADERS,
          agentTokenOk,
          v2SessionAllowed,
          v2ToolEnabled,
          readModels,
          commands,
          helpers: consoleHelpers
        })) return;
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          try {
            res.end(fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8'));
          } catch {
            res.end('控制台页面缺失：qq-bridge/public/console.html');
          }
          return;
        }
        // R4：路由已按域拆到 src/console/routes/*.js，上方 consoleRouter.handle 统一分派。
        // 走到这里说明所有分域路由都没命中。
        sendJson({ ok: false, error: 'not found' }, 404);
      } catch (error) {
        const status = Number(error?.statusCode) || 500;
        sendJson({ ok: false, error: error?.message ?? String(error) }, status);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      log(`本地控制台已启动：http://127.0.0.1:${port}`);
    });
    // 端口被占用说明已有实例在跑：以 exit 2 退出，守护脚本会识别为"已有实例"而不是无限重启
    server.on('error', (error) => {
      log(`控制台服务错误: ${error?.message ?? error}`);
      if (error?.code === 'EADDRINUSE') {
        console.error(`[bridge] 控制台端口 ${port} 已被占用（可能已有实例在运行），退出。`);
        process.exit(2);
      }
      process.exit(1);
    });
    return server;
  }
