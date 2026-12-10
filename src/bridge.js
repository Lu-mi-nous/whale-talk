import { createBridgePluginApis } from './bridge/plugin-apis.js';
import { createBridgeMediaServices } from './bridge/media-services.js';
import { createBridgeSessionStateServices, createSessionsStore } from './bridge/session-state-services.js';
import { clearSessionTracking as clearSessionTrackingState } from './pipeline/session-tracking.js';
// QQ ↔ DeepSeek Harness 桥接主程序。
//
// 链路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本进程 → DSH Web API session.prompt
//   DSH agent 回复/提问/审批 → events.mux 事件流 → 本进程 → send_msg → QQ
//
// 用法：node src/bridge.js （先编辑 ../config.json）
import { createIncomingStages } from './pipeline/incoming.js';
import { createIncomingDispatcher } from './pipeline/dispatch-incoming.js';
import { createReplyTargetService } from './pipeline/reply-target.js';
import { extractReplyToMessageId, latestUpscaleQuoteTarget } from './pipeline/upscale-target.js';
import { createImageSender } from './pipeline/image-send.js';
import { createSocialStateStore, canonicalV2Key } from './pipeline/social-state.js';
import { createContentRequestPolicy } from './pipeline/content-request.js';
import { createBiliRuntime } from './pipeline/bili-runtime.js';
import { normalizePrivateMode, allowed, privateAllowed as privateAllowedPure, modeAllowed as modeAllowedPure } from './pipeline/admission.js';
import { configSummary } from './config-schema.js';
import {
  loadBridgeConfig,
  writeConfigPath as writeBridgeConfigPath,
  normalizeOwnerQQ
} from './bridge/config-loader.js';
import { createBiliSharing } from './pipeline/bili-sharing.js';
import { createBiliMusicDispatch } from './pipeline/bili-music.js';
import { createRoleService, findCjkSpaceWarning, findSplitBoundaryWarning } from './role-service.js';
import { createSlangService } from './slang-service.js';
import { createProcessGuard } from './bridge/process-guard.js';
import {
  createAuditLogger,
  readJsonSafe,
  atomicWriteJson,
  atomicWriteText
} from './bridge/audit-log.js';
import { createOneBotDelivery } from './onebot-delivery.js';
import { CONTEXT_RECALL_BUDGET_CHARS, createContextService } from './context-service.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { text } from '@snowluma/sdk';
import { AccountBoundOneBotClient } from './onebot-account.js';
import { NodeApiClient, unwrap } from './dsh-client.js';
import { mdToPlain, splitForQQ } from './md-to-plain.js';
import { SENSITIVE_RE } from './sensitive.js';
import { looksLikeUnfinished } from './v2-wait.js';
// 传给模型前把过大图片降采样（防 DSH 侧 base64 爆栈），见模块顶部说明。
import { shrinkStickerForUpload, STICKER_UPLOAD_MAX_BYTES, STICKER_UPLOAD_TARGET_BYTES } from './image-downscale.js';
// 群文件只读分类（列表/统计/搜索，不做写操作），见模块顶部说明。
import { summarizeGroupFiles, formatSummary, searchGroupFiles } from './group-files.js';
import { startBridgePlugins } from './bridge/plugin-startup.js';
import { startBridgeBackgroundTasks } from './bridge/startup-tasks.js';
import { createDshWatch } from './bridge/dsh-watch.js';
import { collectCacheItems, summarizeCache, purgeCache } from './cache-manager.js';
import { createMediaService } from './media-service.js';
import { createSocialEngine } from './social-engine.js';
import { createSocialLoop } from './social-loop.js';
import { createErrorService } from './error-service.js';
import { createBiliBootstrap } from './bili-bootstrap.js';
// 回复时按概率 @ 对方：由桥接掷骰（模型几乎不主动传 atUserId），见 auto-at.js 顶部说明。
import { pickAutoAt, DEFAULT_AUTO_AT } from './auto-at.js';
// 非白名单群的 @：预设话术直接回，不经过 DSH（不消耗 token）。
import { createWhitelistNotifier } from './whitelist-notice.js';
import { searchMemory } from './memory-retrieval.js';
import {
  contextDir,
  loadEpisodes,
  loadCompactions,
  appendCompaction,
  appendContextMessage,
  loadContextMessages,
  journalStats,
  journalCoverage,
  readRecallAudit,
  recallAuditStats,
  readBacklogHistory,
  loadLongTermMemory,
  backfillLongTermMemory,
  longTermStats,
  contextStats,
  formatMemoryPack,
  memoryPackBudgetChars
} from './context-memory.js';
import {
  classifyUpstreamError,
  condenseUpstreamDetail,
  createErrorNotifier,
  buildOwnerReport,
  buildOwnerNotice,
  pickMessage
} from './error-notifier.js';
import { safeFetchBuffer, validateFetchUrl } from './safe-fetch.js';
// 超分回传要按魔数确认"这确实是图片"，不能变成任意文件发送通道。
import { sniffImageMime } from './web-image-fetch.js';
// B 站：自己刷视频 + 全局观看记忆。见 bili.js / bili-browse.js 顶部说明。
import { extractForwardIds, formatForwardResponse } from './forward.js';
import { stripLeadingMetaMarker, stripLeadingMetaMarkers } from './meta-marker.js';
// 拍一拍目标解析：支持 latest / 昵称，避免模型在没有 QQ 号时复用旧号（见 poke-target.js 顶部事故说明）。
import { resolvePokeTarget, isSymbolicPokeRef } from './poke-target.js';
import { extractPokeDetails, notifySelfPokeEcho, registerPokeEchoSource } from './poke-text.js';
import { crawlUrl, crawlAigengtu, saveStickerImage, isAigengtuUrl } from './web-crawler.js';
// 群友功能菜单图（HTML+CSS → Chrome 无头截图），见 feature-menu.js 顶部说明。
import { DEFAULT_TTL_MS as JOIN_TTL_MS } from './join-request.js';
import { validateEmojiId } from './emoji-react.js';
import { startBridgeConsole, loadOrCreateConsoleToken } from './bridge/console-host.js';
import { createBridgeRuntimeState } from './bridge/runtime-state.js';
import { createAdminCommands } from './admin-commands.js';
import { isContextOverflowError, rotateContextSession, shouldRotateProactive } from './context-recovery.js';
import { createTokenFuse } from './token-fuse.js';
import { createTurnMetrics } from './turn-metrics.js';
import { needsNewSession } from './pipeline/session-generation.js';
import { createSessionService } from './session-service.js';
import { createSocialService } from './social-service.js';
import { createTaskService } from './task-service.js';
import { createJoinRequestService } from './join-request-service.js';
import { createTokenService } from './token-service.js';
import { createDshEventPump } from './pipeline/dsh-events.js';
import { identityTagOf, senderDisplayName, groupRoleOf, isOwnerTurn as isOwnerTurnPure, buildMediaHint, buildIncomingPrompt, isCalledByName } from './pipeline/message-format.js';
import { segmentsToText, extractMediaFromSegments } from './pipeline/segments.js';
import { normalizeMessagesInput, escapeCqText, unquoteJsonString } from './pipeline/text-normalize.js';
import { createSendQueue } from './pipeline/send-queue.js';
import { createWakePromptBuilder, findPendingCallers, wakePriorityV2 } from './pipeline/wake.js';
import { selectStickerContext, stickerRecentIds } from './pipeline/sticker-context.js';
import { directModeOf, directMaxAgeMsOf, hasProactiveInput } from './pipeline/reply-gate.js';
import { recordAnsweredMessage } from './console/commands/messaging.js';
import { createDecisionGate } from './pipeline/decision-gate.js';
import { createXPostReader } from './x-post-read.js';
import { createTurnWrap } from './pipeline/turn-wrap.js';
import { createActiveToolProfile } from './pipeline/tool-profile-reader.js';
import { createQQSender } from './pipeline/qq-send.js';
import { createAutoVoicePlanner } from './auto-voice.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const CONVERSATION_ROLE_FILE = path.join(STATE_DIR, 'conversation-roles.json');
const SLANG_FILE = path.join(STATE_DIR, 'slang.json');
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
// Token 用量统计（每日更新）：聚合结果 + 每会话文件的扫描缓存
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.json');
// 会话映射历史：token 统计把轮换前的旧 sessionId 仍归属到原 QQ 会话
const SESSION_HISTORY_FILE = path.join(STATE_DIR, 'session-history.json');
// 加好友/入群邀请的待裁决队列（落盘，重启不丢）
const JOIN_REQUESTS_FILE = path.join(STATE_DIR, 'join-requests.json');
// 上下文持久化（Phase 0/1）：情节摘要 + DSH 压缩摘要，独立目录，不塞进 social-v2.json
const CONTEXT_DIR = path.join(STATE_DIR, 'context');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
const STICKER_CACHE_DIR = path.join(STATE_DIR, 'sticker-cache');
const IMAGE_LIB_DIR = path.join(STATE_DIR, 'image-lib');
// 插件运行时退出清理（main 内初始化；信号处理器在顶层，不能直接拿到 main 的局部变量）
let pluginRuntimeForShutdown = null;
// 收藏原图的默认目录：放在 ROOT 下的 collected/，**刻意不进 state/**——
// state 是运行态缓存（会被清理/淘汰），收藏是用户资产，两者不该混在一起。
const IMAGE_ARCHIVE_DIR = path.join(ROOT, 'collected');
// 图库下载用的 User-Agent：明确自报身份（含项目地址），便于图站识别与追责，
// 也避免被 CDN 当作伪装爬虫拒绝。与 image-sources.js 的 UA 保持一致。
const IMAGE_FETCH_UA = 'qq-bridge/0.1 (personal QQ bot; +https://github.com/DeepSeekHarness/qq-bridge)';
// 各图源的下载附加头。pixiv 的图床 i.pximg.net 有防盗链：**不带 Referer 一律 403**
// （实测），带上 pixiv 域即可 200。
const SOURCE_DOWNLOAD_HEADERS = {
  pixiv: { referer: 'https://www.pixiv.net/' }
};
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

// 语音"概率替换"的默认触发率来自 src/tts.js（桥接/控制台/插件共用同一来源）。
// 注意：**模型主动要求发**（qq_send_voice）不受这个概率影响——
// 群友明确说"发个语音"就该发，那里只有每小时的条数上限。

/**
 * 读取 TTS 数值参数（**0 是合法值，不能被当成"没配"**）。
 *
 * 为什么单独写函数：`Number(cfg?.x) || 默认值` 这个常见写法在 x=0 时会回落成默认值。
 * 而 maxPerHour=0 是**有意义的设置**——"不自动发，只在被要求时发"。
 * 实测踩到：把上限设成 0，状态接口却显示 3 条，看着像保存失败。
 */
function ttsNum(raw, dflt, min, max) {
  const n = Number(raw);
  const v = (raw === undefined || raw === null || raw === '' || !Number.isFinite(n)) ? dflt : n;
  return Math.min(max, Math.max(min, Math.round(v)));
}

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';
function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// DSH MCP 发送类工具：一旦 AI 在回合里调用过这些工具，说明消息已经由工具发出，
// 桥接应跳过该回合的自动转发，避免“工具发一条 + 自动转发一条”的重复。
const SEND_TOOL_RE = /^mcp__snowluma__qq_(send_group_message|send_private_message|reply|send_burst|send_message|send_sticker|send_image|send_voice|send_feature_menu|token_report|github_shot)$/;
function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 分句规则提示：真人聊天不会主动用空格，因此空格被桥接当作“分条信号”。
// 中英文/数字之间的空格同样会分条，所以不想分条就不要加空格。
const SPACE_SPLIT_HINT = '想分多条消息时用空格分隔；不想分条就不要加空格，用标点连接。注意：中英文/数字之间的空格也会被当作分条信号。';
// 群聊指向性提示：引用/回复段表示“这句话是在对被引用的人说”，避免 AI 把群友之间的对话误当成指向自己。
const DIRECTION_HINT = '注意：消息里的 [引用 某人：...] 表示这句话是在回应被引用的人；引用的是你的消息才是在找你，引用别人时别默认是在找你。';

// ── 审计脱敏与有界日志（R5-3：收归 bridge/audit-log.js） ──────────────────────
// 控制台自重启时 stdout 已直接重定向到 bridge.log；若 log() 再 console.log + appendFileSync，
// 同一行日志会被写入两次（2026-11-18 实测）。自重启子进程仅写文件，stderr 仍保留给未捕获异常。
const KNOWN_AGENT_TOKENS = new Set();
const auditLogger = createAuditLogger({
  stateDir: STATE_DIR,
  bridgeLog: BRIDGE_LOG,
  activityLog: ACTIVITY_LOG,
  toolLogFile: TOOL_LOG_FILE,
  feedbackFile: FEEDBACK_FILE,
  knownAgentTokens: KNOWN_AGENT_TOKENS,
  print: process.env.QQB_RESTARTED_BY === 'console' ? () => {} : console.log
});
const {
  redactKnownTokensOnly,
  redactSensitiveText,
  sanitizeToolArgs,
  log,
  appendActivity,
  readActivityTail,
  readFeedbackEntries,
  appendFeedbackEntry,
  readToolLog,
  appendToolLog
} = auditLogger;

// ── 角色与人格服务（R5-2：状态收归 src/role-service.js） ──────────────────────
const roleService = createRoleService({
  root: ROOT,
  roleStateFile: ROLE_STATE_FILE,
  conversationRoleFile: CONVERSATION_ROLE_FILE,
  log: (m) => log(m)
});
const {
  readRoleState,
  writeRoleState,
  readConversationRoles,
  writeConversationRole,
  listRoles,
  roleExists,
  roleFor,
  sanitizeRoleName,
  currentRoleHint,
  currentRoleHintV2,
  roleTextFor
} = roleService;

// ── 配置（R5-1：默认值唯一来自 src/config-defaults.js，经 bridge/config-loader.js 加载）──
let configReport = { warnings: [], missing: 0 };
function loadConfig() {
  const loaded = loadBridgeConfig({
    root: ROOT,
    configFile: path.join(ROOT, 'config.json'),
    readJson: readJsonSafe
  });
  configReport = loaded.report;
  return loaded.cfg;
}

// ── 状态持久化（R5-2：sessions store 收归 bridge/session-state-services.js） ──
const { state, loadState, saveState } = createSessionsStore({
  stateFile: STATE_FILE,
  log: (m) => log(m)
});

// ── 单实例锁与自重启端口等待（R5-3：收归 bridge/process-guard.js） ────────────
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');
const {
  acquireLock,
  releaseLock,
  waitRestartLockRelease,
  waitForPortFree
} = createProcessGuard({ lockFile: LOCK_FILE });

// ── 工具 ────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// R3-3：命名定时任务统一托管；启动/暂停/恢复/手动触发都走 taskService。
const taskService = createTaskService({ log: (m) => log(`[task] ${m}`) });
const convKey = (kind, id) => `${kind}:${id}`;
const SEND_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 消息的身份前缀——给模型看的**客观身份标记**。
 *
 * 三个概念必须分清（2026-10-16 用户要求「区分后台管理员、群主、群管理员」）：
 *   ① 后台管理员（isOwner，即 config.ownerQQ）→ 【管理员】
 *      这是**唯一**能执行管理命令/写操作（删表情、改备注）的身份。
 *   ② 群主（groupRole==='owner'）→ 【群主】
 *      群里的身份。群主**未必**是后台管理员，两者独立。
 *   ③ 群管理员（groupRole==='admin'）→ 【群管理员】
 *      群里的身份，与①②都无关。
 *
 * 一个人可能同时是多种身份，所以标记可以叠加（如「【管理员】【群主】」）。
 * 措辞保持**客观状态描述**而非命令（既有教训：内部指令写成"必须…"会被当台词复述）。
 */
// 从 OneBot 消息段中提取图片/表情元数据（不下载字节，仅记录定位信息）。
// 供一代自动内联、鲸语按需工具、控制台/日志使用。
// 实现在 quoted-media.js（与「引用消息里的图」共用同一份判定，也便于离线回归测试）。
//
// 分享卡片的**封面图**也作为一项 media 加进来：这样 qq_get_message_images 能直接
// 看到封面（fetchOneBotImage 已支持只用 media.url 取图），无需另写取图路径。
// 注意 cover 项没有 file、只有 url，所以判断「有无媒体」时不能只看 file。

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  // 进程内运行态统一对象：mode / access / context / slang / engines / ui / session / plugins / bili。
  // 最先创建：插件 API 的 capability 查询也经它读取运行时句柄。
  const runtimeState = createBridgeRuntimeState();
  const {
    imageApi,
    biliApi,
    stickerApi,
    slangApi,
    mediaToolsApi,
    sharedMemoryApi
  } = createBridgePluginApis({ getCapability: name => runtimeState.plugins.runtime?.capabilities.get(name) });
  const { fetchFromSources, resolveTagName, sourcePageOf, loadPixivAuth, setPixivCookie, detectSourceRequest, createReverseSearcher, classifyImageFeedback } = imageApi;
  const { createVideoMemory, resolveBiliId, fetchVideoInfo, fetchPopularVideos, setBiliCookie, loadBiliAuth, searchVideos, buildSearchKeywords, pickSearchQuery, pickCandidate, watchDepth, watchVideo, canSelfBrowse, nextBrowseDelay, buildBrowsePrompt, buildScanPrompt, buildExtendedPrompt, parseScanVerdict, categoryGroup, categoryWeight } = biliApi;
  const { formatStickerList, findSticker, buildStickerContext, buildStickerStrategyHint, markStickerUsed, writeStickerCacheImage, pickStickerCandidates, buildStickerNudge, moodOfText } = stickerApi;
  const { renderFeatureMenu, parseGitHubUrl, extractGitHubUrl, screenshotGitHubRepo, buildTokenReport, summarizeTokenReport, renderTokenReport, pruneTokenReportCache } = mediaToolsApi;
  const { loadSlang, saveSlang, upsertSlangEntry, buildSlangContext, buildExtractionPrompt, buildResearchPrompt, parseExtractionJson, parseResearchJson, createSlangEntry, mergeEvidence, SLANG_STATUS } = slangApi;
  const { normalizeSharedMemoryConfig, mergeEpisodeToSharedMemory, formatSharedMemoryForWake } = sharedMemoryApi;
  const cfg = loadConfig();
  let bot = null;
  const fetchOneBot = cfg.snowluma.expectedSelfId ? (url, init) => {
    if (!bot) throw new Error('OneBot 账号尚未通过校验，收发已暂停');
    return bot.fetchOneBot(url, init);
  } : globalThis.fetch;
  let selfNickname = 'deepseek'; // 机器人昵称（启动时从网关获取，识别"被提到"用）
  let selfQQ = '';               // 机器人自身 QQ（启动时获取；好友列表里剔除自己用）
  let selfDisplayName = '';      // 账号昵称的原始大小写（别名判断原样使用）

  // 插件配置写入：只能由插件宿主调用，路径已由 context 限制在插件自己的
  // configPath 命名空间内。写盘失败时不改内存（与其它配置保存一致）。
  function writeConfigPath(dotted, value) {
    return writeBridgeConfigPath({
      configFile: path.join(ROOT, 'config.json'),
      cfg,
      dotted,
      value,
      readJson: readJsonSafe,
      writeJson: atomicWriteJson
    });
  }

  // 配置摘要：一眼看出关键能力是否开启，以及有多少字段在用默认值。
  {
    const s = configSummary(cfg);
    log(`[配置] DSH ${s.dsh} | 控制台 :${s.consolePort} | 图库 ${s.images ? '开' : '关'} | 语音 ${s.tts ? '开' : '关'} | B站 ${s.bili ? '开' : '关'} | 超分 ${s.upscale ? '开' : '关'} | 工具 ${s.toolsOn}/${s.toolsTotal}`);
    if (configReport.missing) log(`[配置] ${configReport.missing} 个字段未填写，使用默认值`);
    if (configReport.warnings.length) {
      log(`[配置] 发现 ${configReport.warnings.length} 个未知字段（可能是拼写错误或新版本字段）：${configReport.warnings.slice(0, 8).join(', ')}`);
    }
  }

  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 自重启时新进程可能与父进程并发启动：父进程在 spawn 之后、exit 之前还有一小段
  // 时间持锁。这里让**被自重启拉起**的进程稍等再抢锁，避免新进程撞上"已有实例"
  // 直接 exit(2) —— 那会变成"重启按钮把服务关掉"的最坏结果。
  if (process.env.QQB_RESTARTED_BY) {
    await waitRestartLockRelease(5000);
  }
  acquireLock();
  if (process.env.QQB_RESTARTED_BY) {
    log(`桥接已启动（由${process.env.QQB_RESTARTED_BY === 'console' ? '控制台重启' : process.env.QQB_RESTARTED_BY}拉起，PID ${process.pid}）`);
    // 锁释放 ≠ 端口已释放。父进程 releaseLock() 之后还要走完 process.exit 的收尾，
    // :3100 的监听可能晚几十毫秒才真正关闭。此时子进程如果已经抢到锁并 bind，
    // 会命中 EADDRINUSE → exit(2)，服务就彻底停了（比不重启还糟）。
    // 所以抢到锁之后再探一次端口，占用就等它放开（有上限）。
    await waitForPortFree(Number(cfg.consolePort) || 3100, 5000);
  }
  loadState();

  // 会话映射历史 / 记忆断层 / 上下文超限恢复器：统一由 bridge/session-state-services.js 装配。
  // 历史首次启用时登记当前映射，并从已有的上下文压缩记录回填旧 sessionId（只读本地文件）。
  const { sessionHistory, sessionGap, contextRecovery } = createBridgeSessionStateServices({
    sessionHistoryFile: SESSION_HISTORY_FILE,
    contextDir: CONTEXT_DIR,
    stateSessions: state.sessions,
    sessionGapFile: path.join(STATE_DIR, 'session-gap.json'),
    rotateSession: rotateSessionForContextOverflow,
    buildWakePrompt: (key) => buildWakePromptV2(key, 'contextRecovery'),
    deliverPrompt: (key, prompt) => deliverWakePrompt(key, prompt, 'contextRecovery', { contextRecovery: true }),
    notifyOwnerOfError,
    appendActivity,
    log
  });

  // T4：主动轮换。回合结束时按最后一次请求的上下文大小判断；超过阈值先补一条 episode
  // 再换会话（不等到 prompt_too_long）。阈值来自 socialV2.contextMemory.rotateAtRatio /
  // modelLimitTokens；静默摘要回合不触发（事件泵里已排除）。
  async function rotateContextIfNeeded(key, sessionId, estimatedTokens) {
    if (isUsageDisabledV2(key)) return { rotated: false };
    const cm = contextCfg();
    if (!shouldRotateProactive(estimatedTokens, cm)) return { rotated: false };
    try {
      // 先持久化：把最近消息压成 episode，保证换会话后 recall/记忆能补上小窗口缺口。
      await makeEpisodeNow(key, { force: false });
    } catch (error) {
      log(`[上下文] ${key} 主动轮换前 episode 失败（不阻断轮换）：${error?.message ?? error}`);
    }
    return contextRecovery.rotateProactive({ key, sessionId, estimatedTokens });
  }

  // DSH 客户端（词义研究与聊天主流程共用）
  const api = new NodeApiClient(cfg.dsh.baseUrl);
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反馈限频（内存态）

  // ── 群聊黑话/网络用语学习（R5-2：状态与编排收归 src/slang-service.js） ────────
  const slangService = createSlangService({
    slangApi,
    cfg,
    stateDir: STATE_DIR,
    slangFile: SLANG_FILE,
    slangSessionFile: SLANG_SESSION_FILE,
    isUsageDisabled: isUsageDisabledV2,
    recordExtractionUsage: (key, usage) => recordSummarizerUsage(key, usage, 'slang'),
    runtimeState,
    api,
    unwrap,
    log
  });
  const {
    slangWindows,
    slangExtractionCooldowns,
    slangSubmitTimes,
    slangResearchingIds,
    learnerSessions,
    learnerCollectors,
    learnerWaiters,
    saveSlangStore,
    queueSlangTask,
    invalidateSlangLearnerSession,
    runSlangExtraction,
    runSlangResearch,
    sweepSlangExtraction,
    feedSlangWindow,
    allowSlangSubmit,
    publicSlangEntry,
    confirmedSlangListV2,
    withSlangContext,
    resetSlangSession
  } = slangService;

  // ── 表情包 / 图库 / 取图请求（媒体域）──────────────────────────────────
  // 具体服务由 bridge/media-services.js 统一装配；这里只注入运行时回调与路径。
  const IMAGE_FETCH_STATE_FILE = path.join(STATE_DIR, 'image-fetch-state.json');
  const STYLE_CENTER_FILE = path.join(STATE_DIR, 'style-center.json');
  const {
    stickerService,
    imageFacade,
    imageStore,
    imageRequestService,
    emojiReactGate
  } = createBridgeMediaServices({
    stickerApi,
    imageApi,
    cfg,
    stickerFile: STICKER_FILE,
    stickerCacheDir: STICKER_CACHE_DIR,
    stateDir: STATE_DIR,
    request: (action, params) => bot.request(action, params),
    getSocialV2State: (key) => getSocialV2State(key),
    fetchOneBotImage,
    fetchFaceMedia,
    shrinkStickerForUpload,
    uploadMaxBytes: STICKER_UPLOAD_MAX_BYTES,
    uploadTargetBytes: STICKER_UPLOAD_TARGET_BYTES,
    log,
    imageLibDir: cfg.socialV2?.images?.libDir ? String(cfg.socialV2.images.libDir) : IMAGE_LIB_DIR,
    imageFetchStateFile: IMAGE_FETCH_STATE_FILE,
    styleCenterFile: STYLE_CENTER_FILE,
    imageFetchUA: IMAGE_FETCH_UA,
    sourceDownloadHeaders: SOURCE_DOWNLOAD_HEADERS
  });
  // ── pixiv 登录态（可选，见 src/pixiv-auth.js）────────────────────────────
  // 不设独立开关：**凭据文件存在就带，不存在就是匿名**。多一个隐藏开关只会让
  // 用户填完凭据却「什么也没发生」，排查成本远高于它挡掉的风险。
  // 默认状态（没有 state/pixiv-auth.json）与改造前完全一致：请求头里不出现 cookie。
  const pixivAuthFile = path.resolve(
    ROOT,
    String(cfg.socialV2?.images?.sources?.pixiv?.authFile || 'state/pixiv-auth.json')
  );
  /** 读取并注入 pixiv 登录态。启动时调一次；控制台保存后也调（立即生效）。 */
  function applyPixivAuth(reason = '启动') {
    const pa = loadPixivAuth(pixivAuthFile);
    setPixivCookie(pa.loaded ? pa.cookie : '');
    if (pa.loaded) {
      log(pa.hasSession
        ? `[图库] pixiv 登录态已加载（${reason}，请求会带凭据）`
        : `[图库] pixiv 凭据已加载但没有登录态（${reason}：${pa.reason}），等同匿名`);
    } else {
      log(`[图库] pixiv 匿名访问（${reason}：${pa.reason}）`);
    }
    return { loaded: pa.loaded, hasSession: !!pa.hasSession };
  }
  applyPixivAuth();
  // 反向搜图（以图搜图，查出处）：SauceNAO。与图库的「按标签正向找图」是两件事。
  // apiKey 未配置时 available() 返回 false，端点会明确告知（不静默失败）。
  const reverseSearcher = createReverseSearcher({
    root: ROOT,
    log: (m) => log(`[反查] ${m}`),
    proxy: String(cfg.imageReverseSearch?.proxy || cfg.socialV2?.images?.proxy || ''),
    apiKey: String(cfg.socialV2?.images?.reverseSearchApiKey || cfg.imageReverseSearch?.apiKey || '').trim()
  });
  // 上游额度/限流类报错的拦截器：群内发人设化短句（同会话 3 分钟一次），详情私聊管理员。
  const errorNotifier = createErrorNotifier({
    windowMs: Math.max(0, Number(cfg.socialV2?.errorNotice?.windowMs) || 3 * 60 * 1000)
  });
  function imagesEnabled() {
    return imageFacade.imagesEnabled();
  }

  function startSentSweep() {
    return imageFacade.startSentSweep();
  }

  async function refreshImageLib(opts = {}) {
    return imageFacade.refreshImageLib(opts);
  }

  const imageSendTimes = imageRequestService.imageSendTimes;
  const lastSentImage = imageRequestService.lastSentImage;
  const imageFeedbackGate = imageRequestService.imageFeedbackGate;
  const sourceHints = imageRequestService.sourceHints;

  function sourcesWithHint(key, explicit) { return imageRequestService.sourcesWithHint(key, explicit); }
  function imageSendAllowed(key, opts = {}) { return imageRequestService.sendAllowed(key, opts); }
  function normalizeSourceFilter(raw) { return imageRequestService.normalizeSourceFilter(raw); }
  function sourceFilterForPick(filter) { return imageRequestService.sourceFilterForPick(filter); }
  function groupImageOpts() { return imageRequestService.groupImageOpts(); }
  function imagePreflightV2(tags, sources, key = '') { return imageRequestService.preflight(tags, sources, key); }
  async function archiveImage(entry) { return imageRequestService.archive(entry); }
  function imageAnnotation(entry) { return imageRequestService.annotation(entry); }
  // 发送工厂在启动依赖就绪后绑定；函数声明保留给较早创建的路由/反馈回调。
  function sendImageV2(key, options) { return imageSender.sendImageV2(key, options); }

  function stickerEnabled() {
    return stickerService.enabled();
  }

  function saveStickerStoreSafe() {
    return stickerService.saveSafe();
  }

  async function syncStickerLibrary(force = false) {
    return stickerService.sync(force);
  }

  async function listStickersForV2(query = '', count = 48, force = false) {
    return stickerService.list(query, count, force);
  }

  async function getStickerImageData(stickerId) {
    return stickerService.getImageEntry(stickerId);
  }

  function applyStickerNoteV2(stickerId, note, tags, usage) {
    return stickerService.applyNote(stickerId, note, tags, usage);
  }

  async function setStickerRemarkV2(stickerId, remark) {
    return stickerService.setRemark(stickerId, remark);
  }

  async function deleteStickerV2(stickerId) {
    return stickerService.remove(stickerId);
  }

  async function collectStickerV2(key, messageRef, remark) {
    return stickerService.collect(key, messageRef, remark);
  }

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名单为空且 allowAllWhenEmpty=true：将转发所有私聊/群聊消息给 agent');
  }

  // DSH 侧
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：当前 turn 内 MCP 发送类工具至少成功一次
  const sendToolAttemptedSessions = new Set(); // sessionId：当前 turn 内是否尝试过发送类工具（含失败）
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：whale turn 开始时间，用于判断是否“无行动”
  // sessionId -> { turn, turnId }：当前正在进行的 DSH 回合。turnId 用于把“本回合已 @”/
  // B站 waiter 等状态绑定到具体回合，而不是只按 sessionId 猜（同一 session 的相邻回合会互相污染）。
  const currentTurnBySession = new Map();
  // 本回合已自动 @ 过的会话（turnId，旧版无 turnId 时退回 sessionId → 上次 @ 的时间戳）。
  //
  // 为什么需要：模型回同一个人时常常**分多次调用** qq_send_message（实测 17:55:43 /
  // 17:55:56 / 17:56:09 三次单条发送），而 autoAt 每次都会独立掷骰。
  // 单次调用内部本来就只有第一条带 @（sendMessagesV2 里 `i === 0` 限定），
  // 但跨调用会叠加，同一个人可能连着被 @ 两三次——比不 @ 更像催债。
  // 有了这个标记：**一个回合内最多 @ 一次**。
  const autoAtTurnDone = new Map(); // sessionId#turn -> 时间戳
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用于结果日志关联工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // whale 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();
  const activeWaits = new Set(); // key：正在执行 qq_wait_for_messages 长轮询的会话，防止同一会话并发挂起
  // ── 值班循环硬上限（成因 G 防复发）────────────────────────────────────
  // 活跃群里模型会陷入「唤醒→wait→观察→收尾」的循环：要么单回合无限延长
  // （实测 48 分钟 / 22 步 / 上下文 40 万 token），要么每回合都正常结束但立刻被
  // 新消息再次唤醒（实测同一群 1 小时内 32 次唤醒、0 次发言）。两种形态都会让
  // isConversationBusyV2 长期为 true，新唤醒（含 @）只能排队——表现为「不理人」。
  // 用跨回合的滑动窗口计数（不按回合分桶，因为每回合计数会被重置）：
  // 最近 WAIT_WINDOW_MS 内 wait 超过 WAIT_WINDOW_MAX 次即强制收尾。
  const waitTurnStats = new Map(); // key -> number[]（最近若干次 wait 的时间戳）
  const WAIT_WINDOW_MS = 12 * 60 * 1000;
  const WAIT_WINDOW_MAX = 8;
  // 单回合硬上限：无论滑动窗口是否过期，同一个 DSH turn 内等待超过 2 次或累计 120s
  // 就强制收尾。实测活跃群会连续 wait 6 次、单回合拖到 24 分钟，期间所有新消息排队。
  const waitTurnTotals = new Map(); // sessionId -> { turnStart, count, totalMs }
  const WAIT_TURN_MAX_MS = 120000;
  const WAIT_TURN_MAX_COUNT = 2;
  // quietMs 只用于判断“对方是否说完”，不应让一次 wait 超过总超时太多。
  // 模型实测传 75~80s，旧实现会放大到 timeout + maxQuietMs（245s）；这里硬压到 15s。
  const WAIT_QUIET_CAP_MS = 15000;
  const FORCE_WRAPUP_HINT = '桥接强制收尾：你已连续多轮只观察不发言，群里可能有人在等你回应，而排队中的消息无法被处理。请立即结束本回合——不要再调用任何工具（包括 qq_wait_for_messages / qq_mark_read / qq_set_wake_config），直接输出一句简短结束语即可。需要安静一会儿的话，请先正常结束回合，下一次唤醒时用 qq_set_wake_config 设置较长的潜水时长。';
  const pendingWakeLeaseTimers = new Map(); // key -> timeout：防止 accepted 但无 turn/end 的唤醒把 key 永久标记为 busy
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  const reverse = new Map(); // sessionId -> conv key
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  // DSH 0.2 的事件是 per-session follow 流；把当前 reverse 集合给客户端，
  // 由 NodeApiClient 按需打开/关闭 session/follow，避免全局轮询所有 DSH 会话。
  // 黑话学习会话不映射 QQ（不在 reverse 里），但同样需要事件回填 turn/end。
  api.setSessionProvider?.(() => [...new Set([...reverse.keys(), ...learnerSessions])]);

  // 会话级 Token 熔断（二期）：默认关闭；只在 assistant/message 的 usage 上累计，
  // 达到阈值后由 scheduleWakeV2 / sendWakePromptV2 / B 站自主刷的闸门拦截自动行为。
  const tokenFuse = createTokenFuse({
    stateDir: STATE_DIR,
    getConfig: () => cfg.socialV2?.tokenFuse || {},
    resolveKey: (sessionId) => reverse.get(sessionId) || sessionHistory.get(sessionId) || '',
    notifyOwner: (key, title, detail, extra) => notifyOwnerOfError(key, title, detail, extra),
    appendActivity,
    log
  });
  process.on('SIGINT', () => { try { tokenFuse.flush(); } catch {} });
  process.on('SIGTERM', () => { try { tokenFuse.flush(); } catch {} });

  // 并发创建去重 Map 由 runtimeState.session.promises 持有。
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每个 QQ 会话串行投递 DSH prompt，保证 turn 顺序

  // R3-1：会话映射/代际/并发创建收进 session-service；bridge 只保留编排。
  async function createDshSessionForService({ dir, preset }) {
    let lastError = null;
    // 归组：所有 QQ 会话挂到同一个 workspace（幂等创建），GUI 里不再散落「未分组」
    for (const withPreset of [true, false]) {
      try {
        const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
        if (wsValue.created && cfg.workspaceTitle) {
          await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
        }
        const params = { workspaceId: wsValue.workspace.workspaceId };
        if (withPreset && preset) params.agentPreset = preset;
        const value = unwrap(await api.sessions.create(params), 'session.create');
        if (value?.sessionId) return value.sessionId;
      } catch (error) {
        lastError = error;
      }
    }
    log(`归组创建失败（${lastError?.message}），回退无参创建`);
    const value = unwrap(await api.sessions.create({}), 'session.create');
    return value.sessionId;
  }

  const sessionService = createSessionService({
    state,
    reverse,
    sessionPromises: runtimeState.session.promises,
    getEpoch: () => runtimeState.session.epoch,
    getMode: () => runtimeState.mode.current,
    getPreset: (key, mode) => modePreset(key, mode, cfg) ?? '',
    getSessionDir: () => (cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents')),
    needsNewSession,
    createDshSession: createDshSessionForService,
    archiveSession: (sessionId) => api.workspace.archiveSession({ sessionId }),
    ensureVisionModel,
    retireForModeChange: (key, oldSessionId, oldMeta, desired) => retireSessionForModeChange(key, oldSessionId, oldMeta, desired),
    sessionHistory,
    saveState,
    log,
    now: Date.now
  });

  // 唤醒“防卡死”租约：正常应在 turn/end 时删除 pendingWakeKeys；若 DSH 接受了但一直没回合结束，
  // 30 分钟后强制解除 busy 标记，避免该会话永久无法被唤醒。
  function armPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      pendingWakeKeys.delete(key);
      pendingWakeLeaseTimers.delete(key);
    }, 30 * 60 * 1000);
    timer.unref?.();
    pendingWakeLeaseTimers.set(key, timer);
  }
  function disarmPendingWakeLease(key) {
    const old = pendingWakeLeaseTimers.get(key);
    if (old) clearTimeout(old);
    pendingWakeLeaseTimers.delete(key);
  }
  function clearAllPendingWakeLeases() {
    for (const t of pendingWakeLeaseTimers.values()) clearTimeout(t);
    pendingWakeLeaseTimers.clear();
  }

  // DSH 可用性探活 + 重启容错队列：
  // DSH 重启期间收到的 QQ 消息先入队（不丢），DSH 恢复后按序补投。
  // 模式/就绪状态由 runtimeState.mode 持有（默认 whale / false）。
  const queued = new Map(); // key -> { promptText }[]
  const queuedHintAt = new Map(); // key -> timestamp（冷却提示）
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map(); // key -> 连续补投失败次数（用于退避/暂停恢复）

  // reset 竞态导致 ensureSession 抛「会话创建期间已重置」时，把消息放回队列稍后重试。
  // 已在队列中的相同文本不重复入队。
  const enqueueForRetry = (key, promptText, opts = {}) => {
    if (opts.manual !== true && isUsageDisabledV2(key)) return;
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, manual: opts.manual === true, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakePromptMetrics: opts.wakePromptMetrics });
      queued.set(key, items);
    }
    queueRetries.delete(key); // 新消息入队视为新的机会，重置退避计数
    setTimeout(() => { flushQueue(); }, 3000);
  };

  // 从 DSH settings 读取桥接模式；命名空间未注册时回退本地 state/mode.json。
  // 旧值只用于一次性迁移：chat / closed-agent / reserved / reserved2 全部折叠到 whale。
  const LEGACY_MODES = new Set(['chat', 'closed-agent', 'reserved', 'reserved2']);
  function normalizeMode(value) {
    const v = String(value ?? '').trim();
    if (v === 'whale') return 'whale';
    return LEGACY_MODES.has(v) ? 'whale' : '';
  }
  const MODE_FILE = path.join(STATE_DIR, 'mode.json');
  function migrateLocalModeFile() {
    const local = readJsonSafe(MODE_FILE, null);
    if (!local?.mode || local.mode === 'whale') return;
    if (normalizeMode(local.mode) !== 'whale') return;
    try { atomicWriteJson(MODE_FILE, { mode: 'whale' }); } catch { /* 迁移失败不阻塞启动 */ }
  }
  async function refreshMode() {
    migrateLocalModeFile();
    try {
      const s = unwrap(await api.settings.describe({}), 'settings.describe');
      const ns = s.namespaces.find((n) => n.ns === 'qq-mode' || n.ns === 'qq-mode-console');
      const nextMode = normalizeMode(ns?.value?.mode);
      if (nextMode) {
        runtimeState.mode.current = nextMode;
        // DSH 设置页也可配置管理员 QQ；留空/未设置时不覆盖 config.json。
        // DSH 0.2 的插件 Config 会始终下发默认空串，不能把空串当成“已配置”。
        if (ns.value.ownerQQ !== undefined && String(ns.value.ownerQQ).trim() !== '') {
          try {
            cfg.ownerQQ = normalizeOwnerQQ(ns.value.ownerQQ);
          } catch (error) {
            log(`DSH settings ownerQQ 无效，已忽略: ${error?.message ?? error}`);
          }
        }
        return;
      }
    } catch {}
    const local = readJsonSafe(MODE_FILE, null);
    const localMode = normalizeMode(local?.mode);
    if (localMode) runtimeState.mode.current = localMode;
  }

  // ── QQ 好友列表缓存（私聊准入 'friends' 模式用）─────────────────────────
  // 为什么要真问 QQ 而不是看事件里的 sub_type：sub_type 只区分「好友私聊 / 临时会话」，
  // 而我们要的判据是「这个 QQ 是不是我好友」——get_friend_list 直接给答案，更准。
  // 设计：**后台预热 + 定期刷新**，让 modeAllowed 保持同步（它有 18 个调用点，
  // 全改成 async 既费事又容易漏）。启动时拉一次，之后每 5 分钟刷新。
  // friendIds / friendIdsAt / friendListLoading 统一由 runtimeState.access 持有。
  const FRIEND_LIST_TTL_MS = 5 * 60 * 1000;
  // 私聊被拒时「强制刷新好友列表」的全局限流时间戳。
  // 防止非好友持续发消息把桥接变成打 SnowLuma 接口的放大器（见 handleIncoming 注释）。
  async function refreshFriendList({ force = false } = {}) {
    if (!force && Date.now() - runtimeState.access.friendIdsAt < FRIEND_LIST_TTL_MS) return runtimeState.access.friendIds;
    if (runtimeState.access.friendListLoading) return runtimeState.access.friendListLoading;
    runtimeState.access.friendListLoading = (async () => {
      try {
        const list = await withTimeout(bot.getFriendList(), 10000, '获取好友列表');
        const next = new Set();
        for (const f of (Array.isArray(list) ? list : [])) {
          const uid = String(f?.user_id ?? '').trim();
          if (uid) next.add(uid);
        }
        // 机器人自己也会出现在列表里（自聊会话），剔掉避免"给自己放行"
        if (selfQQ) next.delete(String(selfQQ));
        runtimeState.access.friendIds = next;
        runtimeState.access.friendIdsAt = Date.now();
        return runtimeState.access.friendIds;
      } catch (error) {
        // 拿不到就沿用上一次的结果（可能是空的）；调用方按 fail-closed 处理。
        log(`获取好友列表失败（沿用上次缓存）：${error?.message ?? error}`);
        return runtimeState.access.friendIds;
      } finally {
        runtimeState.access.friendListLoading = null;
      }
    })();
    return runtimeState.access.friendListLoading;
  }

  /**
   * 私聊准入判定（叠加在 allowed() 之前）。
   *
   * 三种策略（config.json 的 `allow.privateMode`）：
   *   - `'list'`    ：不干预，交回 allowed() 走白名单 —— 旧行为，默认
   *   - `'friends'` ：除 deny 外，**QQ 好友自动放行**；非好友（临时会话）仍需命中 allow.private
   *   - `'all'`     ：除 deny 外全放行（**纯黑名单制**）——群里任何人都能通过临时会话私聊，慎用
   *
   * `deny` 优先级最高：即使命中 allow / 是好友，被 deny 也一律拒。
   * 单个好友名单来源是**缓存**（见 refreshFriendList）：同步判定，避免改动 18 个调用点。
   */
  function privateAllowed(id, cfg) { return privateAllowedPure(id, cfg, runtimeState.access.friendIds); }
  function modeAllowed(key, kind, id, cfg, mode) { return modeAllowedPure(key, kind, id, cfg, mode, runtimeState.access.friendIds); }

  /**
   * 当前这一轮请求是不是管理员发起的（用于"仅管理员可用"的写操作，如删表情）。
   *
   * 为什么按 st.lastRequesterId 判而不是看会话类型：群里管理员和群友共用同一个会话，
   * 「当前模式允许该会话」只说明这个群在白名单里，不等于"刚说话的人是管理员"。
   * 判据取**最近一条入站消息的发送者** —— DSH 的每次 prompt 都由某条消息触发，
   * 那条就是本次请求的发起人。
   *
   * fail-closed：拿不到发起人（老状态/无 userId）时返回 false，宁可拒绝。
   */
  /**
   * 本回合的请求者是不是后台管理员（owner）。
   *
   * 两层判据，缺一不可：
   *   ① 最近一条入站消息就是管理员发的 → 直接通过；
   *   ② 否则看**时间窗**：管理员在最近 N 分钟内说过话 → 也算。
   *
   * ② 是为了修「删不掉表情包」（2026-10-22 用户反馈）。实测时间线：
   *   13:55:48 管理员说"把这个表情包删了"
   *   13:56:06 群友拍一拍 → lastRequesterId 被覆盖
   *   13:56:35 模型才调删除工具 → 判成非管理员、拒绝
   * 管理员的请求被后续闲聊冲掉，群越热闹越容易发生。模型从"看到消息"到
   * "调用工具"可能隔几十秒（它会先回一句、再想、再调），这期间别人插话很常见。
   *
   * 窗口给 5 分钟：够覆盖模型的思考与多轮工具调用，又不至于把"很久以前
   * 管理员说过话"也算成授权。可用 socialV2.adminCommandWindowMs 调整。
   */
  function isOwnerTurn(key) {
    return isOwnerTurnPure({
      ownerQQ: cfg.ownerQQ,
      state: getSocialV2State(key),
      windowMs: cfg.socialV2?.adminCommandWindowMs,
      now: Date.now()
    });
  }

  /** 当前模式下的会话预设 */
  function modePreset(key, mode, cfg) {
    // 鲸语模式优先使用 socialV2.agentPreset；未配置时回退到默认聊天预设
    return cfg.socialV2?.agentPreset || cfg.agentPreset || undefined;
  }

  /** 判断一个会话 key 是否仍被当前模式/白名单允许（供唤醒调度与 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    const m = /^(group|private):(\d+)$/.exec(key);
    if (!m) return false;
    return modeAllowed(key, m[1], Number(m[2]), cfg, runtimeState.mode.current);
  }

  let flushingQueue = false;
  const flushQueue = async () => {
    if (flushingQueue) return;
    flushingQueue = true;
    try {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const [kind, idStr] = key.split(':');
            const id = Number(idStr);
            if (!modeAllowed(key, kind, id, cfg, runtimeState.mode.current)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${runtimeState.mode.current}）`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, item);
            if (result.skipped === 'usage-disabled') continue;
            if (!result.ok) {
              log(`补投失败 ${key}: ${result.error || '未知错误'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`补投异常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            // 当前项 + 剩余项整体放回，避免丢失；旧消息优先
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已补投 ${key}: 成功 ${sent} 条，失败 ${failed} 条`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`补投持续失败，暂停快速重试，队列保留 (${key})，60 秒后恢复一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
    }
  };
  const dshWatch = createDshWatch({
    api,
    refreshMode,
    getDshReady: () => runtimeState.mode.dshReady,
    setDshReady: (value) => { runtimeState.mode.dshReady = value; },
    getCurrentMode: () => runtimeState.mode.current,
    setLastMode: (value) => { runtimeState.mode.last = value; },
    getSocialV2: () => socialV2,
    setupSleepTimerV2,
    scheduleProactiveCheckV2,
    scheduleStartupBackfillV2,
    flushQueue,
    startSentSweep,
    // 回合看门狗：turn/start 后迟迟没有 turn/end（事件流卡住）会让会话永远繁忙、@ 全部排队。
    // 超过 15 分钟强制释放该会话的回合态，并按「有未答 @ 则必回」的语义补发一次唤醒。
    getTurnStarts: () => [...v2TurnStartAt.entries()],
    getSessionMap: () => state.sessions || {},
    staleTurnMs: 15 * 60 * 1000,
    onStuckTurn: (key, sessionId, age) => {
      log(`[whale] ${key} 回合超过 ${Math.round(age / 60000)} 分钟未结束（turn/end 疑似丢失），强制释放回合态`);
      appendActivity(`${key} [whale] 回合 ${Math.round(age / 60000)} 分钟未结束，已强制释放并补发唤醒`);
      clearSessionTracking(sessionId);
      // anyMessage 会被 sendWakePromptV2 的「未答 @ 升级」改成 atMention（ blocking 直呼必回）；
      // 预算上此时距上次发言早已超过 minGap，不会被 just-spoke 拦截。
      scheduleWakeV2(key, 'anyMessage');
    },
    log
  });
  function startDshWatch() {
    dshWatch.start();
  }

  // ── 本地控制台（独立 Web 面板，不依赖 DSH WebUI） ───────────────────────────
  // 模式/角色/静默状态都存 state/*.json，桥接即时感知；此服务只读写这些文件。
  

  // 会话代际：reset/清空工作区时递增，防止在途 ensureSession 把旧会话"复活"
  // 数值由 runtimeState.session.epoch 持有（默认 0）。

  // 待应答的提问/审批：convKey -> pending
  const pending = new Map(); // key -> { kind, rpcId, sessionId, ... }

  // QQ 发送队列（顺序发送 + 间隔，避免触发频率限制）
  const sendQueue = createSendQueue();

  /**
   * 群友对刚发的图给出差评时：删掉那张图（并记入拒绝名单，不再拉回），再发一张新的。
   *
   * 返回 true 表示已识别并接管（调用方**不应**再让模型照常回复这条消息）。
   *
   * 设计要点：
   *   - **必须记住"最近发的是哪张"**：图片在消息里只显示 `[图片]`，无法从文本定位。
   *     记录时机是发图成功之后（见 sendImageV2），内存 Map，重启即清（可接受：
   *     重启后群友再骂一次即可）。
   *   - 识别用 `classifyImageFeedback`，传 `recentImageMs` 让"换一张"这类省略说法
   *     在刚发图窗口内也算数（群里最常见的正是这种）。
   *   - 换图走 `sendImageV2`，**复用原查询 tags**，但那张已被拒绝，所以会挑到别的图。
   *   - 限流 90 秒：连骂三句不该连发三张。
   *
   * @param {string} key
   * @param {string} text 用户消息文本
   * @returns {Promise<boolean>} 是否已接管
   */
  async function handleImageFeedback(key, text) {
    const ic = cfg.socialV2?.images ?? {};
    if (ic.enabled !== true || ic.feedbackSwap === false) return false;

    const last = lastSentImage.get(key);
    if (!last) return false;
    const ageMs = Date.now() - last.at;
    const windowMs = Math.max(0, Number(ic.feedbackWindowMs) || 120 * 1000);
    const inWindow = ageMs <= windowMs;

    // 在窗口内才允许"省略图字"也判差评；窗口外要求句子里明确提到图。
    const verdict = classifyImageFeedback(text, inWindow ? { recentImageMs: ageMs } : {});
    if (!verdict.negative) return false;

    const gate = imageFeedbackGate.shouldSwap(key);
    if (!gate.allow) {
      log(`[图库] ${key} 差评（${verdict.reason}）但 ${Math.ceil(gate.retryAfterMs / 1000)}s 内已换过图，跳过`);
      return false;
    }

    // 1) 先删掉被差评的这张（含拒绝名单，避免下次又拉回来）
    const rej = imageStore.reject(last.id, { reason: `差评：${text.slice(0, 40)}` });
    log(`[图库] ${key} 收到差评（${verdict.reason}），已删除 ${last.id}${rej.existed ? '' : '（条目已不在库）'}并加入拒绝名单`);
    appendActivity(`${key} [图库] 差评换图：删除 ${last.id}（${text.slice(0, 20)}）`);
    lastSentImage.delete(key);

    // 2) 再发一张新的（沿用原查询条件；被拒的那张已排除，会挑到别的）
    try {
      const r = await sendImageV2(key, { tags: last.tags ?? [], _fromFeedback: true });
      if (r?.sent) {
        log(`[图库] ${key} 差评后已换发新图：${r.entry.id}`);
        return true;
      }
    } catch (error) {
      // 换不成就如实说——别让群友干等一张永远不来的图
      log(`[图库] ${key} 差评换图失败：${error?.message ?? error}`);
      try { await sendToQQ(key, '诶，没找到别的了……要不你换个词？'); } catch {}
    }
    return true;
  }

  // ── 运行中自愈：DSH 丢掉 provider 配置 ────────────────────────────────
  // 起因：打开 DSH 桌面端（0.2.0-rc.2）会把 ~/.dsh/settings.yaml 改名成
  // settings.yaml.imported（它的"旧版遗留导入"逻辑），而桥接用的 CLI 版
  // （0.1.1-rc.2）只认 settings.yaml → provider 表变空 → 每轮投递报
  // `no adapter serves provider "vgw"`，表现为机器人集体不理人。
  //
  // start-all.ps1 里的脚本只在**启动时**自愈；但桌面端是运行中打开的，
  // 那时没人修，会一直坏到下次重启。所以这里在检测到该错误时主动重写一次配置
  // （复用 scripts/ensure-dsh-provider.mjs，从 .imported 读回）。
  let providerHealRunning = null;
  const PROVIDER_HEAL_COOLDOWN_MS = 2 * 60 * 1000;
  const providerHealAtByKind = new Map(); // kind -> 上次修复时间（两类错误各自节流，别互相压住）
  function isProviderLostError(text) {
    return /no adapter serves provider|no adapter registered for provider|model-unavailable/i.test(String(text ?? ''));
  }
  // 推理档位冲突：provider 级 `reasoning: <默认档>` 与模型自己的 `reasoningEfforts` 表对不上，
  // DSH 直接拒：`pi-ai provider "vgw" model "X" does not support reasoning effort "high"`。
  // 成因是 `scripts/switch-realm-model.mjs` 早期硬编码 `reasoningEfforts: false`（2026-10-10 实测触发）。
  function isEffortMismatchError(text) {
    return /does not support reasoning effort|UNSUPPORTED_REASONING_EFFORT/i.test(String(text ?? ''));
  }
  // 两类错误的修复脚本不同，但都是「配置写坏 → 每轮投递全失败」，共用同一套节流与私聊通知。
  function healScriptFor(text) {
    if (isProviderLostError(text)) return { kind: 'provider', name: 'ensure-dsh-provider.mjs', label: 'provider 配置丢失', ok: /已写入 providers\.vgw|正常，无需处理/ };
    if (isEffortMismatchError(text)) return { kind: 'effort', name: 'fix-reasoning-efforts.mjs', label: '推理档位声明与 provider 默认档冲突', ok: /已写入 models|无需改动/ };
    return null;
  }
  function healDshConfig(reason, detail) {
    const spec = healScriptFor(detail);
    if (!spec) return Promise.resolve(false);
    if (providerHealRunning) return providerHealRunning;
    const now = Date.now();
    const lastAt = providerHealAtByKind.get(spec.kind) || 0;
    if (now - lastAt < PROVIDER_HEAL_COOLDOWN_MS) {
      log(`[自愈] ${spec.label} 恢复冷却中（${Math.ceil((PROVIDER_HEAL_COOLDOWN_MS - (now - lastAt)) / 1000)}s），跳过`);
      return Promise.resolve(false);
    }
    providerHealAtByKind.set(spec.kind, now);
    const script = path.join(ROOT, 'scripts', spec.name);
    providerHealRunning = (async () => {
      try {
        if (!fs.existsSync(script)) { log(`[自愈] 找不到 ${script}，无法自动恢复`); return false; }
        log(`[自愈] 检测到${spec.label}（${reason}），执行 ${spec.name}…`);
        const { execFile } = await import('node:child_process');
        const out = await new Promise((resolve) => {
          execFile(process.execPath, [script], { cwd: ROOT, timeout: 120000 }, (err, stdout, stderr) => {
            resolve(`${stdout ?? ''}${stderr ?? ''}${err ? `\n[exit ${err.code}]` : ''}`);
          });
        });
        for (const line of String(out).trim().split('\n')) if (line.trim()) log(`[自愈] ${line.trim()}`);
        const healed = spec.ok.test(out);
        if (healed) {
          log(`[自愈] ${spec.label} 已修复；被拒的唤醒会由后续重试/补投重新投递`);
          notifyOwnerOfError('', `DSH ${spec.label}，已自动修复`, `触发原因：${reason}\n${String(out).slice(0, 600)}`, {
            说明: `已执行 scripts/${spec.name} 自动修好，无需手工操作。`
          }, true);
        } else {
          log(`[自愈] ${spec.label} 未能自动修复，请看上面的输出`);
          notifyOwnerOfError('', `DSH ${spec.label}，自动修复失败`, `${reason}\n${String(out).slice(0, 800)}`, {
            处置: `需手工排查：scripts/${spec.name}`
          }, true);
        }
        return healed;
      } catch (error) {
        log(`[自愈] 修复${spec.label}出错：${error?.message ?? error}`);
        return false;
      } finally {
        providerHealRunning = null;
      }
    })();
    return providerHealRunning;
  }

  /**
   * 上游额度/限流类报错的处理：详情私聊管理员（默认群内不发任何提示）。
   *
   * 返回 true 表示已识别并接管（调用方**不应**再发原始错误串），
   * false 表示不是额度类错误，调用方按原逻辑处理。
   *
   * @param {string} key 会话 key
   * @param {string} rawError 原始错误文本（发给管理员的详情里会原样带上）
   * @param {{sessionId?:string}} [extra]
   */
  let errorService = null;
  async function handleUpstreamError(...args) { return errorService?.handleUpstreamError(...args) ?? false; }
  function notifyOwnerOfError(...args) { return errorService?.notifyOwnerOfError(...args); }
  errorService = createErrorService({
    cfg,
    errorNotifier,
    sendToQQ: (...args) => sendToQQ(...args),
    log,
    appendActivity,
    contextDisplayName: (...args) => contextDisplayName(...args),
    buildOwnerReport,
    buildOwnerNotice,
    condenseUpstreamDetail,
    classifyUpstreamError,
    pickMessage,
    healScriptFor,
    healDshConfig
  });

  function singleLineForQQ(s) {
    return String(s ?? '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // 超长段落：先按次要标点拆，再按字符硬拆，保证不丢内容、不退回单条长消息。
  // URL 会被当作不可拆分的原子，避免把 https://... 这种整条网页地址拆断。
  function splitLongSegment(segment, max) {
    const s = String(segment ?? '').trim();
    if (!s) return [];
    const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 500;
    if (s.length <= safeMax) return [s];

    const urlRe = /https?:\/\/[^\s，。；、]+/g;
    const urls = [];
    const masked = s.replace(urlRe, (m) => {
      urls.push(m);
      return `\u0000URL${urls.length - 1}\u0000`;
    });

    const raw = masked.split(/([，、；：,;:])/);
    const tokens = [];
    for (let i = 0; i < raw.length; i += 2) {
      tokens.push(((raw[i] ?? '') + (raw[i + 1] ?? '')).trim());
    }
    const out = [];
    let cur = '';
    for (const tok of tokens) {
      if (!tok) continue;
      if (tok.length > safeMax) {
        if (cur) { out.push(cur); cur = ''; }
        for (let i = 0; i < tok.length; i += safeMax) out.push(tok.slice(i, i + safeMax));
      } else if (cur.length + tok.length <= safeMax) {
        cur += tok;
      } else {
        out.push(cur);
        cur = tok;
      }
    }
    if (cur) out.push(cur);

    return out
      .map((chunk) => chunk.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)] ?? ''))
      .filter(Boolean);
  }

  // 判断字符是否属于“中文汉字”范围，用于识别空格分句意图。
  // 注意：这里只认汉字，不认中文标点/全角符号，避免“你好， 世界”这种 AI 排版空格被误拆。
  function isCjkChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF)
    );
  }

  // 按“有意的空格”拆分：真人不会主动用空格，因此 AI 回复里的空格视为分条信号。
  // 空格两侧只要有一侧是中文/中文标点，就按分条处理（包括中英文/数字之间的空格）。
  // 注意：该逻辑只用于一代 reserved 的自动转发文本；鲸语 whale 不走这里，鲸语必须显式用数组分条。
  function splitByCjkSpaces(src) {
    const tokens = String(src ?? '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
    if (tokens.length <= 1) return tokens;
    const groups = [];
    let cur = tokens[0];
    for (let i = 1; i < tokens.length; i++) {
      const prevLast = [...cur].pop() || '';
      const currFirst = [...tokens[i]][0] || '';
      // 空格两侧只要有一侧是汉字，就视为分条信号。
      if (isCjkChar(prevLast) || isCjkChar(currFirst)) {
        groups.push(cur);
        cur = tokens[i];
      } else {
        cur = cur + ' ' + tokens[i];
      }
    }
    if (cur) groups.push(cur);
    return groups;
  }

  // 新分句逻辑：分句权交给 AI。
  // AI 用空格表示“这里要分成下一条消息”，桥接按空格拆条；
  // 不想分条时用标点连接、不加空格即可。单条消息只做 maxReplyChars（默认 500 字）安全硬拆。
  function planSocialTimeline(text, socialCfg) {
    const src = String(text ?? '').replace(/\r\n/g, '\n').trim();
    const rawMaxChars = Number(socialCfg?.maxReplyChars ?? 500);
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1 ? Math.floor(rawMaxChars) : 500;
    const enabled = socialCfg?.burstEnabled !== false;
    if (!src) return { main: [], followUp: null };

    // 关闭分条：整条作为一条消息发送，只做安全硬拆
    if (!enabled) {
      return { main: splitLongSegment(src, maxChars).map(singleLineForQQ), followUp: null };
    }

    // 按空格（含换行）拆成候选消息；每个候选再按 maxChars 安全硬拆
    const parts = splitByCjkSpaces(src);
    if (parts.length <= 1) {
      return { main: splitLongSegment(parts[0] || src, maxChars).map(singleLineForQQ), followUp: null };
    }

    const main = [];
    for (const part of parts) {
      main.push(...splitLongSegment(part, maxChars).map(singleLineForQQ));
    }
    return { main: main.filter(Boolean), followUp: null };
  }

  // 分条发送：与 sendToQQ 共用本会话的发送队列，严格顺序；条间随机间隔，
  // 有概率使用长间隔（错落感）；最后一条后不再 sleep。
  // ── 已发消息登记（供管理员 /recall 撤回）────────────────────────────────
  // 四条发送通道（onebotSend 文本 / sendToQQ 系统提示 / 表情 / 图库）成功后都登记
  // OneBot 返回的 message_id，按会话保留最近 20 条。进程重启后记录清空（可接受：
  // 撤回本来就只对刚发的消息有意义）。
  const SENT_MSG_KEEP = 20;
  const sentMessages = new Map(); // key -> [{ messageId, at, preview }]
  // T5：按回合的 Token 效率指标（KPI 见 docs/refactor-t5-acceptance.md）。
  const turnMetrics = createTurnMetrics({
    file: path.join(STATE_DIR, 'turn-metrics.json'),
    log
  });
  const keyForKindId = (kind, id) => `${kind}:${id}`;
  function recordSentMessage(key, data, preview = '') {
    try { turnMetrics.recordSent(key); } catch { /* 指标失败不影响发送 */ }
    try {
      const mid = data?.message_id ?? data?.messageId;
      if (mid === undefined || mid === null || String(mid) === '') return;
      const arr = sentMessages.get(key) ?? [];
      arr.push({ messageId: mid, at: Date.now(), preview: String(preview).replace(/\s+/g, ' ').slice(0, 40) });
      while (arr.length > SENT_MSG_KEEP) arr.shift();
      sentMessages.set(key, arr);
    } catch {}
  }

  // ── OneBot 媒体/文本传输、入站语音转写与群成员名片缓存（R5-3：收归 src/onebot-delivery.js）──
  const onebotDelivery = createOneBotDelivery({
    cfg,
    fetchImpl: fetchOneBot,
    getBot: () => bot,
    getSelfQQ: () => selfQQ,
    runtimeState,
    knownAgentTokens: KNOWN_AGENT_TOKENS,
    recordSentMessage,
    withTimeout,
    log
  });
  const {
    onebotSend,
    onebotSendImageFile,
    onebotSendVideoFile,
    onebotSendVoiceFile,
    transcribeIncomingVoice,
    emojiCatalogIds,
    setEmojiLike,
    resolveGroupMemberName,
    selfCardOf,
    ensureSelfCardV2
  } = onebotDelivery;

  // ── 图片/表情字节解析（供一代自动内联与鲸语按需工具） ────────────────────
  const MAX_MEDIA_COUNT = 5;
  const MAX_MEDIA_BYTES = Math.max(1024 * 1024, Number(cfg.socialV2?.media?.maxMessageBytes) || 8 * 1024 * 1024);
  const MAX_MEDIA_PIXELS = 64_000_000;
  const MAX_MEDIA_STORE_PER_KEY = 500;
  let mediaService = null;
  function mimeFromBuffer(buf) { return mediaService?.mimeFromBuffer(buf) ?? 'image/jpeg'; }
  function mimeFromUrl(url, fallback = 'image/jpeg') { return mediaService?.mimeFromUrl(url, fallback) ?? fallback; }
  function getImageDimensions(buf) { return mediaService?.getImageDimensions(buf) ?? null; }
  async function fetchOneBotImage(media) { return mediaService?.fetchOneBotImage(media) ?? null; }
  async function fetchFaceMedia(media) { return mediaService?.fetchFaceMedia(media) ?? { text: '' }; }
  async function resolveMediaList(mediaList) { return mediaService?.resolveMediaList(mediaList) ?? []; }
  async function fetchMediaData(mediaList, opts = {}) { return mediaService?.fetchMediaData(mediaList, opts) ?? []; }

  function mediaHintFor(key, messageRef, mediaList) {
    return buildMediaHint({ mode: runtimeState.mode.current, key, messageRef, mediaList });
  }

  function findMessageMedia(key, ref) {
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    // 鲸语：消息对象上直接带 media（仅在确实存在鲸语会话状态时读取，避免为 gen1 创建影子状态）
    if (runtimeState.mode.current === 'whale' || socialV2.conversations.has(key)) {
      try {
        const st = getSocialV2State(key);
        if (st && Array.isArray(st.recentMessages)) {
          const found = st.recentMessages.find((m) => m && (String(m.messageId || '') === refStr || String(m.seq || '') === refStr));
          if (found && Array.isArray(found.media)) return found.media;
        }
      } catch {}
    }
    // 一代/普通模式：messageMediaStore
    const byRef = messageMediaStore.get(key);
    if (byRef) {
      const hit = byRef.get(refStr);
      if (Array.isArray(hit)) return hit;
      // 兼容按 seq 查找（messageMediaStore 只存 messageId 时，尝试遍历所有值）
      for (const [storedRef, media] of byRef) {
        if (String(storedRef) === refStr && Array.isArray(media)) return media;
      }
    }
    return [];
  }

  /**
   * 异步版的 findMessageMedia：本地缓存没命中时**回源向 QQ 取那条消息**。
   *
   * 为什么必须回源：本地缓存只装「桥接见过的消息」，而**群友引用别人的图**时，
   * 被引用的那条消息桥接可能压根没经手（或已超出 recentMessages 窗口），
   * 于是 `qq_get_message_images` 返回「没有可读取的图片元数据」——模型就看不了图。
   * 实测这是「别人回复图片消息，机器人看不到图」的直接原因。
   *
   * 归属校验与 resolveReplyInfo 一致：只接受本会话的消息，避免跨会话读取。
   */
  async function findMessageMediaAsync(key, ref, depth = 0) {
    const local = findMessageMedia(key, ref);
    if (local.length) return local;
    const refStr = String(ref ?? '').trim();
    if (!refStr) return [];
    const keyMatch = /^(group|private):(\d+)$/.exec(key);
    if (!keyMatch) return [];
    const kind = keyMatch[1];
    const convId = keyMatch[2];
    try {
      const numericId = Number(refStr);
      if (!Number.isSafeInteger(numericId)) return [];
      const raw = await bot.getMessage(numericId);
      if (!raw) return [];
      // 归属校验（同 resolveReplyInfo）：群消息必须属于该群；私聊必须无群归属
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null || String(rawGroup) !== String(convId)) return [];
      } else {
        if ((raw.group_id ?? raw.groupId) != null) return [];
      }
      const media = extractMediaFromSegments(raw.message ?? []);
      // 顺手写回缓存，避免同一条被反复回源
      if (media.length) {
        let byRef = messageMediaStore.get(key);
        if (!byRef) { byRef = new Map(); messageMediaStore.set(key, byRef); }
        byRef.set(refStr, media);
        return media;
      }
      // 这条消息本身没有图，但它是**引用消息**时，跟随被引用的那条取图。
      // 模型经常把“当前这条请求消息”的 id 传进来（尤其是引用图说「超分」），
      // 之前这里直接返回空，工具只能回「没有可取到的图片」。
      if (depth < 2) {
        const replyId = extractReplyToMessageId(raw.message ?? []);
        if (replyId) {
          const quoted = await findMessageMediaAsync(key, replyId, depth + 1);
          if (quoted.length) {
            let byRef = messageMediaStore.get(key);
            if (!byRef) { byRef = new Map(); messageMediaStore.set(key, byRef); }
            byRef.set(refStr, quoted);
            return quoted;
          }
        }
      }
      return [];
    } catch (error) {
      log(`回源取被引用消息图片失败 ${key} ${refStr}: ${error?.message ?? error}`);
      return [];
    }
  }

  /**
   * 超分专用取图：按“最新一条超分请求”校正目标。
   *
   * 事故（2026-10-30 group:100002015）：用户在 08:04:02 的唤醒提示生成后才发出
   * 「引用静态图 + @大肥鱼 超分」，模型手里只有 1.5 秒前那张动图（seq=351），
   * 于是超分了 351 并回「动图超不了」。这一层按会话状态再校正一次：
   * 最新一条实质消息只要是“引用某条消息 + 超分”，目标就是被引用的那条。
   *
   * @returns {{media:Array, resolvedMessageId:string, redirectedFrom:string|null, note:string}}
   */
  async function findMessageMediaForUpscale(key, ref) {
    const refStr = String(ref ?? '').trim();
    let st = null;
    try { st = getSocialV2State(key); } catch { /* 状态不可读时退回普通取图 */ }
    const latest = latestUpscaleQuoteTarget(st?.recentMessages, { now: Date.now() });
    if (latest?.targetMessageId && String(latest.targetMessageId) !== refStr) {
      const targetMedia = await findMessageMediaAsync(key, latest.targetMessageId);
      if (targetMedia.length) {
        return {
          media: targetMedia,
          resolvedMessageId: String(latest.targetMessageId),
          redirectedFrom: refStr || null,
          note: `已按最新一条超分请求引用的消息 ${latest.targetMessageId} 取图（调用参数 ${refStr || '空'} 指向的是另一条消息）。`
        };
      }
      // 目标消息取不到图时**不能退回 ref**——ref 往往正是模型误判的那张旧图。
      // 明确失败让模型如实告诉群友，比悄悄超分错图好。
      return {
        media: [],
        resolvedMessageId: String(latest.targetMessageId),
        redirectedFrom: refStr || null,
        note: `最新一条超分请求引用的消息 ${latest.targetMessageId} 取不到图片（原参数 ${refStr || '空'} 不是目标）。`
      };
    }
    const media = await findMessageMediaAsync(key, refStr);
    return {
      media,
      resolvedMessageId: refStr || null,
      redirectedFrom: null,
      note: ''
    };
  }

  function clampGapV2(ms, sendCfg) {
    const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
    const max = Math.max(min, Number(sendCfg.maxGapMs) || 10000);
    return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 1000, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        delays.push(clampGapV2(base + chars * perChar, sendCfg));
      }
    } else {
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      for (let i = 0; i < messages.length - 1; i++) {
        const useLong = longProb > 0 && Math.random() < longProb;
        const min = useLong ? (Number(sendCfg.longGapMinMs) || 5000) : (Number(sendCfg.burstIntervalMinMs) || 1000);
        const max = useLong ? (Number(sendCfg.longGapMaxMs) || 10000) : (Number(sendCfg.burstIntervalMaxMs) || 3000);
        delays.push(clampGapV2(randInt(Math.max(100, min), Math.max(100, max)), sendCfg));
      }
    }
    return delays;
  }

  /**
   * 决定这次发送要不要自动 @，并把结果记进会话状态（用于冷却与每小时上限）。
   * 只在真正要发时调用（planAutoAtV2 不产生副作用以外的东西）。
   */
  function planAutoAtV2(key, kind, messages, explicitAtUserId, quoted) {
    if (kind !== 'group') return null;
    const sendCfg = cfg.socialV2?.send ?? {};
    const autoCfg = { ...DEFAULT_AUTO_AT, ...(sendCfg.autoAt ?? {}) };
    if (autoCfg.enabled === false) return null;
    try {
      const st = getSocialV2State(key);
      const now = Date.now();
      // 「本回合已 @ 过」就不再 @（用户要求：回同一个人多条时只在第一条 @）。
      //
      // 判据用 v2TurnStartAt（本回合开始时间）而不是固定时间窗：
      // 固定窗会误伤——一个回合可能持续几分钟（模型连续调用工具），
      // 而两个不同回合可能相隔几秒。用"是否同一回合"才准确。
      // 极端情况下（拿不到 sessionId / 没有回合标记）退回 90 秒窗口兜底，
      // 覆盖"模型连续调用但回合标记已清理"的间隙。
      const sid = state.sessions[key];
      const currentTurn = sid ? currentTurnBySession.get(sid) : null;
      const turnId = currentTurn?.turnId || '';
      const turnStart = sid ? Number(v2TurnStartAt.get(sid)) || 0 : 0;
      const lastAutoAtTurn = sid ? Number(autoAtTurnDone.get(turnId || sid)) || 0 : 0;
      if (sid) {
        if (turnId) {
          if (lastAutoAtTurn > 0) {
            log(`[自动@] ${key} 跳过：本回合已 @ 过（回多条只在第一条点名）`);
            return null;
          }
        } else if (turnStart > 0) {
          if (lastAutoAtTurn >= turnStart) {
            log(`[自动@] ${key} 跳过：本回合已 @ 过（回多条只在第一条点名）`);
            return null;
          }
        } else if (lastAutoAtTurn > 0 && now - lastAutoAtTurn < 90 * 1000) {
          // 没有回合标记（非 whale / 刚重置）：用 90 秒窗口兜底
          log(`[自动@] ${key} 跳过：刚 @ 过（${Math.round((now - lastAutoAtTurn) / 1000)}s 前）`);
          return null;
        }
      }
      const times = (st.autoAtTimes || []).filter((t) => now - Number(t) < 3600000);
      const picked = pickAutoAt({
        kind,
        atUserId: explicitAtUserId,
        quoted: quoted ?? null,
        unreadMessages: [],
        recentMessages: Array.isArray(st.recentMessages) ? st.recentMessages : [],
        replyText: String(messages?.[0] ?? ''),
        lastAutoAt: st.lastAutoAt || 0,
        autoAtTimes: times,
        config: autoCfg,
        now
      });
      if (!picked.userId) {
        // 只在"掷中但被排除"这类值得关注的情况下记一行，避免刷屏日志。
        if (picked.reason === 'cooldown' || picked.reason === 'hourly-cap') {
          log(`[自动@] ${key} 跳过：${picked.reason}`);
        }
        return null;
      }
      // 记额度（冷却与每小时上限都基于它）
      st.autoAtTimes = [...times, now].slice(-100);
      st.lastAutoAt = now;
      saveSocialV2State();
      // 记「本回合已 @ 过」：同一回合后续的多次发送不再点名（见上面的说明）。
      // 只放内存：回合标记本身是进程内状态，重启后归零也无害。
      if (sid) {
        autoAtTurnDone.set(turnId || sid, now);
        // 有界：会话不多，但避免长期运行无限增长
        if (autoAtTurnDone.size > 500) {
          const oldest = autoAtTurnDone.keys().next().value;
          if (oldest !== undefined) autoAtTurnDone.delete(oldest);
        }
      }
      const who = String(quoted?.sender ?? '').trim();
      // 日志里带上"凭什么选他"：@错人时不用再翻会话记录。
      // 重合度只对内容匹配有意义；引用/明确@ 的分数可能为 0，属正常。
      const score = picked.overlap > 0 ? ` 重合度=${picked.overlap}` : '';
      const hitText = picked.matchedText ? ` 命中="${String(picked.matchedText).slice(0, 40)}"` : '';
      log(`[自动@] ${key} @${picked.userId}${who ? `（${who}）` : ''} 来源=${picked.reason}${score}${hitText}`);
      if (Array.isArray(picked.candidates) && picked.candidates.length > 1) {
        log(`[自动@] ${key} 候选：${picked.candidates.map((c) => `${c.userId}:${c.overlap}`).join(' / ')}`);
      }
      appendActivity(`${key} 自动 @${picked.userId}（${picked.reason}）`);
      return { userId: picked.userId, reason: picked.reason, overlap: picked.overlap || 0 };
    } catch (error) {
      log(`[自动@] 判定失败（已忽略）: ${error?.message ?? error}`);
      return null;
    }
  }

  /**
   * 统一发送（所有 whale 发送端点最终都走这里）。
   *
   * `options.quoted` 传入引用解析出的被引消息（{userId, sender, messageId}），
   * 供「按概率 @ 对方」定位目标；`options.autoAt` 传 false 可跳过（例如发图片标注）。
   */
  /**
   * 语音消息掷骰：这次回复要不要**改用语音**发出去。
   *
   * 需求（2026-10-21 用户）：「让它有概率发出语音消息」。
   *
   * ── 为什么由桥接掷骰而不是让模型决定 ────────────────────────────────
   *
   * 与自动 @ 同一个道理：让模型自己判断"这次要不要发语音"，它要么几乎不发、
   * 要么想起来就连续发好几条，频率完全不可控。交给桥接按固定概率掷，
   * 群友听到的节奏是稳定的（默认 8%，约每 12 条回复里 1 条）。
   *
   * ── 哪些情况不发语音 ────────────────────────────────────────────────
   *
   * 这些限制都是"发了会更糟"的情形，不是保守：
   *   - 文本太长（>140 字）：语音要念 30 秒以上，群里没人愿意听；
   *   - 含链接/代码/数字串：念出来没法用，反而丢失信息；
   *   - 多段消息：分条语音会变成刷屏；
   *   - 自己刚发过语音（1 小时内）：避免叮叮叮连着响。
   */
  // 按唤醒对象准备候选，由模型结合准备发送的回复决定是否配图。
  function planStickerV2(key, st) {
    const sc = cfg.socialV2?.sticker ?? {};
    if (sc.enabled === false) return null;
    if (sc.autoNudge === false) return null;
    const stickerEntries = stickerService.getEntries();
    if (!Array.isArray(stickerEntries) || !stickerEntries.length) return null;
    // 工具被关掉时不要要求——否则模型只能违规或空转
    if (cfg.socialV2?.tools?.sendSticker === false) return null;

    const now = Date.now();
    // 频率：默认 15%（每 6~7 轮约 1 轮提供表情候选），
    // 间隔兜底防止模型连聊时每轮都命中。
    const minGapMs = Math.max(0, Number(sc.autoNudgeMinGapMs) || 3 * 60 * 1000);
    if (now - (Number(st.lastStickerAt) || 0) < minGapMs) return null;
    const prob = Math.max(0, Math.min(1, Number(sc.autoNudgeProbability ?? 0.15)));
    if (Math.random() >= prob) return null;
    // 每小时硬上限：表情比语音吵，超了就宁可这轮不发
    const maxPerHour = Math.max(0, Number(sc.autoNudgeMaxPerHour) || 6);
    const hist = (Array.isArray(st.stickerNudgeTimes) ? st.stickerNudgeTimes : [])
      .filter((x) => now - Number(x) < 3600000);
    if (maxPerHour > 0 && hist.length >= maxPerHour) return null;

    const context = selectStickerContext(st, { callers: findCallersV2(key, st).pending, now, maxAgeMs: directMaxAgeMsOf(cfg) });
    if (!context) return null;
    const picked = pickStickerCandidates(stickerEntries, {
      ...context,
      recentIds: stickerRecentIds(st),
      max: sc.autoNudgeCandidates,
      allowGeneral: true
    });
    if (!picked?.picks?.length) return null;

    // 记下这次"要求过"，用于频率限制。真正的 lastStickerAt 在发送成功时更新。
    st.stickerNudgeTimes = [...hist, now].slice(-100);
    try { saveSocialV2State(); } catch { /* 存不上也不影响本轮 */ }

    return picked;
  }

  /** 语音韵律参数由 TTS 插件现读配置；桥接只保留薄包装供控制台/发送层调用。 */
  function ttsSpeechParams() {
    return runtimeState.plugins.runtime?.ttsSpeechParams?.() ?? {};
  }

  // 鲸语模式对所有会话统一审计。
  function shouldAuditKey(key) {
    return true;
  }

  // 静默模式：除 owner 私聊外，不发送任何在途 AI 回复。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`;
  }

  // 统一出站消息：先完整文本审计，再发送。返回是否真的发出。
  async function auditAndSend(key, text) {
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && String(text ?? '').includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
      appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      // 群内不再提示（会暴露内部机制）；只私聊管理员，原样带上被拦的正文便于判断误判。
      notifyOwnerOfError(key, '安全策略拦截了一条回复', String(text ?? ''), {
        原因: hasKnownToken ? '含会话令牌' : '疑似包含敏感信息（路径/凭据）',
        处置: '该条回复未发出，群友看不到'
      });
      return false;
    }
    await sendToQQ(key, text);
    return true;
  }

  // 视觉模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用 DeepSeek-V4-Flash-Vision-Exp + max 思考强度。
  const visionModelAppliedSessions = new Set();
  async function ensureVisionModel(sessionId) {
    if (visionModelAppliedSessions.has(sessionId)) return;
    const provider = String(cfg.dsh?.provider || 'deepseek-official');
    const model = String(cfg.dsh?.model || 'deepseek-v4-flash-vision-exp');
    // reasoningEffort：未配置（键不存在）时沿用旧的 max 兜底；显式留空（""）表示不指定该字段——
    // 供不支持 reasoning 参数的 provider 使用（例如本地 OpenAI 兼容端点），传了会被判 model-unavailable。
    const effortRaw = cfg.dsh?.reasoningEffort;
    const effort = effortRaw === undefined || effortRaw === null ? 'max' : String(effortRaw).trim();
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const selectArgs = { sessionId, provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
        const result = unwrap(await api.sessions.selectModel(selectArgs), 'session.selectModel');
        visionModelAppliedSessions.add(sessionId);
        log(`已设置会话视觉模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
        return;
      } catch (error) {
        log(`设置会话视觉模型失败 ${sessionId}（第 ${attempt}/2 次）: ${error?.message ?? error}`);
        if (attempt < 2) await sleep(1000);
      }
    }
  }

  async function ensureSession(key) {
    return sessionService.ensureSession(key);
  }

  // ── 仿真群友社交引擎（仿真模式，内部标识 reserved） ────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };


  // 判定"是不是在叫它"用的别名集合。自动@ 与唤醒提示（findCallersV2）必须**同源**，
  // 否则会出现"提示里说 A 在叫它、自动@ 却选了 B"这种自相矛盾。
  // primary = 真正的名字（角色名/账号昵称/群名片），匹配时可以从正文里剔除；
  // keywords = 唤醒关键词，可能是 DS/R1 这类短词，只剔除 `@关键词` 写法。
  function botAliasNamesV2(key, st) {
    const role = roleFor(key);
    const primary = [...new Set([
      selfCardOf(key),
      selfDisplayName,
      selfNickname,
      role
    ].map((x) => String(x ?? '').trim()).filter(Boolean))];
    const keywords = [...new Set(
      (Array.isArray(st?.wakeConfig?.triggers?.keywords) ? st.wakeConfig.triggers.keywords : [])
        .map((x) => String(x ?? '').trim()).filter(Boolean)
    )];
    return { primary, keywords, all: [...new Set([...primary, ...keywords])] };
  }
  const SILENT_TURN_TIMEOUT_MS = 300000; // 摘要静默名额 5 分钟未消费则作废，避免吞掉后续正常回复
  const social = {
    states: new Map(),             // key -> { phase: 'idle'|'active'|'probing'|'exiting', lastCheckAt, nextCheckAt, lastActiveMessageAt, activeEnteredAt, activeDeadlineAt, activeExitAt, probeDeadline }
    recentMessages: new Map(),     // key -> [{sender, text, time}]（最近消息窗口，AI 的"持续感知"）
    pendingSummaries: new Map(),   // key -> { items: [{sender, text, time}], since }（观望期未参与消息）
    silentContext: new Map(),      // key -> [{sender, text, time}]：选择性沉默但"已看到未回应"的消息，下次投递时带给模型
    loopTimer: null,
    silentTurns: new Map(),        // sessionId -> { id, ts }[]：待静默的摘要 turn 队列（FIFO + 超时回收）
    pendingTimers: new Map(),      // key -> Set<timerId>：社交排程中尚未触发的定时器
    exitingSessions: new Set()     // sessionId：当前正在等待“活跃超时退场”发言完成的 DSH 会话
  };

  // ── 鲸语模式（whale）运行时状态与唤醒配置 ────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制台可暂停整个鲸语 AI 活动（停止唤醒/等待）
  };

  // ── B 站「自己刷」运行时状态 ──────────────────────────────────────────────
  // 记忆是全局的（跨群共用），所以放在 socialV2.conversations 之外。
  // 运行态字段（mem/timer/auth/时间戳/防重入）统一由 src/bridge/bili-state.js 持有，
  // 再经 runtimeState.bili 暴露给 bridge / bili-runtime / 控制台 live，不再各存一份同名变量。
  // 控制台显示用：当前正在刷到哪一步 + 最近一次看了什么（进程内状态，不落盘）
  const biliBrowseState = { phase: '', startedAt: 0, video: null, key: '' };
  // 最近看过的视频元信息（bvid -> info），用于在模型调 qq_bili_record 时补全简介。
  const biliInfoCache = new Map();
  // 「自己刷」两段式观看：第一段让模型做初判，这里登记等待者（sessionId -> {token, resolve}）。
  // 事件流收到该 session 的回合结束时回填文本，见 judgeBiliScan 的说明。
  const biliJudgeWaiters = new Map();
  // 初判专用 turn 收集器（sessionId -> collector）。为什么不复用 `collectors`：
  // 那个只在 v2TurnStartAt 有标记时才建，而初判 prompt 是直接投递的、没有标记，
  // 复用它会导致拿不到 turn/end（2026-10-19 实测 liked=null 的根因）。
  const biliJudgeCollectors = new Map();
  // GitHub 截图去重：key|url -> 上次发送时间。群友常把同一个链接连发两次，
  // 30 秒内不重复截（截图要起一个 Chrome、花 10 秒左右，重复毫无意义）。
  const gitHubShotTimes = new Map();
  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 鲸语模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 鲸语会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  const seenForwardIds = new Map(); // key -> Set<string>

  // 社交调度服务在稍后创建；social-state 加载阶段可能提前调用 schedule/setup 包装，
  // 此时应安全 no-op，等 DSH 就绪后再统一恢复定时器。
  let socialService = null;

  // 归一化“指定群友发言唤醒”名单：
  // - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/“null”/非法字符等脏数据；
  // - 去重并限制最多 20 个，避免唤醒名单无限膨胀/被恶意塞入异常值；
  // - undefined/null 都视为“不启用”（空数组）。
  const {
    normalizeSpeakerIdsV2, defaultWakeConfigV2, refreshDefaultWakeConfigV2, refreshAllDefaultWakeConfigsV2, hasExplicitEndV2, isSleepingConfigV2,
    preSleepWaitBlockedV2, computeWakeSafetyV2, ensureWakeableV2, getSocialV2State, loadSocialV2State, saveSocialV2State
  } = createSocialStateStore({
    cfg, socialV2, state, v2TurnStartAt, KNOWN_AGENT_TOKENS, seenForwardIds,
    SOCIAL_V2_FILE, scheduleProactiveCheckV2, setupSleepTimerV2, log
  });

  function formatParticipationV2(st) {
    if (!st) return '';
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const fiveMin = 5 * 60 * 1000;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
    const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
    if (!aiCount && !otherCount) return '';
    const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
    const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
    const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
    // replyGate：参与度只作客观背景，不再给“插一句/别潜水”这类行动建议；
    // 是否发言统一按 wake.js 的【发言门槛】判断（默认沉默）。
    return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。以上只作背景，不代表应该发言；是否开口按【发言门槛】判断。`;
  }

  function suggestQuietMsV2(st) {
    const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
    if (!st) return defaultMs;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const last = [...recent].reverse().find((m) => m && !m.isSelf);
    if (!last) return defaultMs;
    const text = String(last.tail || last.plain || last.text || '').trim();
    if (looksLikeUnfinished(text)) return 12000;
    const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
    if (burst >= 3) return 12000;
    return defaultMs;
  }

  function formatMemoryV2(st) {
    if (!st) return '';
    const lines = [];
    const topics = Array.isArray(st.activeTopics) ? st.activeTopics.filter((t) => t && t.text) : [];
    if (topics.length) {
      lines.push('【进行中的话题】');
      for (const t of topics.slice(-10)) {
        const ago = t.lastMentionAt ? Math.round((Date.now() - t.lastMentionAt) / 60000) : 0;
        const stale = t.lastMentionAt && Date.now() - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已搁置）' : '';
        lines.push(`- ${t.text}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${t.pendingQuestion ? `；待追问：${t.pendingQuestion}` : ''}`);
      }
    }
    const thoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
    if (thoughts.length) {
      lines.push('【你想说但还没说的】');
      for (const t of thoughts.slice(-10)) {
        lines.push(`- ${t.text}${t.motivation ? `（${t.motivation}）` : ''}`);
      }
    }
    const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
    const names = Object.keys(impressions);
    if (names.length) {
      lines.push('【对群友的印象】');
      for (const name of names.slice(-10)) {
        const im = impressions[name] || {};
        const traits = Array.isArray(im.traits) ? im.traits : [];
        lines.push(`- ${name}：${traits.length ? traits.join('、') : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次）`);
      }
    }
    return lines.join('\n');
  }

  function appendMemoryV2(st, category, content, extra = {}) {
    if (!st) return;
    const text = redactKnownTokensOnly(String(content ?? '')).trim();
    const cat = String(category || '').trim();
    // 轻量清理：过期想法移除；超过 24h 未提起的话题移除（避免无限膨胀）。
    if (Array.isArray(st.pendingThoughts)) {
      st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt)));
    }
    if (Array.isArray(st.activeTopics)) {
      st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || Date.now() - Number(t.lastMentionAt) < 24 * 60 * 60 * 1000));
    }
    if (cat === 'activeTopic' && text) {
      if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
      const existing = st.activeTopics.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.lastMentionAt = Date.now();
        if (Array.isArray(extra.participants)) {
          const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redactKnownTokensOnly(String(p)))]);
          existing.participants = [...set].slice(0, 10);
        }
        if (extra.pendingQuestion) existing.pendingQuestion = redactKnownTokensOnly(String(extra.pendingQuestion)).slice(0, 200);
      } else {
        st.activeTopics.push({
          text: text.slice(0, 200),
          lastMentionAt: Date.now(),
          participants: Array.isArray(extra.participants) ? extra.participants.map((p) => redactKnownTokensOnly(String(p))).slice(0, 10) : [],
          pendingQuestion: redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200)
        });
      }
      if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
    } else if (cat === 'pendingThought' && text) {
      if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
      const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.createdAt = Date.now();
        existing.expiresAt = Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000);
        if (extra.motivation) existing.motivation = redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      } else {
        st.pendingThoughts.push({
          text: text.slice(0, 200),
          createdAt: Date.now(),
          expiresAt: Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000),
          motivation: redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50)
        });
      }
      if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
    } else if (cat === 'memberImpression') {
      const target = String(extra.target || '').trim();
      if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
      if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
      const old = st.memberImpressions[target] || {};
      const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
      if (text && !traits.includes(text.slice(0, 50))) traits.push(text.slice(0, 50));
      st.memberImpressions[target] = {
        traits,
        interactionCount: (Number(old.interactionCount) || 0) + 1,
        lastSeenAt: Date.now()
      };
      const impressionEntries = Object.entries(st.memberImpressions);
      if (impressionEntries.length > 50) {
        impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
        for (let i = 0; i < impressionEntries.length - 50; i++) {
          delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
    }
    saveSocialV2State();
  }

  loadSocialV2State();

  // ── 上下文记忆与陪伴记忆编排服务（R5-3：收归 src/context-service.js） ──────────
  const contextService = createContextService({
    cfg,
    stateDir: STATE_DIR,
    state,
    socialV2,
    runtimeState,
    getBot: () => bot,
    sharedMemoryApi,
    tokenFuse,
    getSocialV2State,
    isConversationBusyV2,
    isUsageDisabled: isUsageDisabledV2,
    recordSummarizerUsage: (key, usage, source) => recordSummarizerUsage(key, usage, source),
    redactSensitiveText,
    appendActivity,
    withTimeout,
    sleep,
    log
  });
  const {
    contextMetrics,
    sessionContextTokens,
    contextCfg,
    sharedCfg,
    gapNoticeCfg,
    refreshContextNames,
    contextDisplayName,
    getRecallIndexV2,
    clearRecallIndex,
    buildRecallLineV2,
    countContextPendingV2,
    makeEpisodeNow,
    contextSweep,
    sessionFileBytes,
    companionMemory,
    backfillCompanionMemory
  } = contextService;
  backfillCompanionMemory();

  function isSocialEnabled() {
    // 一代仿真模式已移除；保留函数签名供旧调用点安全降级。
    return false;
  }

  function socialState(key) {
    if (!social.states.has(key)) {
      social.states.set(key, { phase: 'idle', lastCheckAt: 0, nextCheckAt: 0, lastActiveMessageAt: 0, activeEnteredAt: 0, activeDeadlineAt: 0, activeExitAt: 0, lastAiReplyAt: 0, lastFollowUpAt: 0, probeDeadline: 0, proactiveNextCheckAt: 0 });
    }
    return social.states.get(key);
  }

  // 启动阶段的"明确与 AI 有关"：@ / 提到名字 / 必回关键词 / 管理员私聊
  function isDirectAddress(textContent, event, kind) {
    if (kind !== 'group') return true;
    const lower = String(textContent ?? '').toLowerCase();
    const selfId = String(event?.self_id ?? '');
    if (selfId && lower.includes('@' + selfId)) return true;
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  // 是否"直接针对 AI"的提问/挑战：提到 AI 相关词且带疑问/比较，或对"你"开火，或追问催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|大肥鱼|小鲸鱼|鲸鱼|d指导|d老师|d师傅|深度求索|\bds\b|ai|人工智障|机器人|模型/.test(lower);
    const challenge = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
    const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑问/比较/挑战（放宽，避免漏掉"你有claude一半强吗"这类直接问）
    if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|一半|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
    // "你是...还是... / 你是...吗 / 你是...？"（如：你是人类还是ai、你是真人吗）
    if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
    // 追问/催促：AI 没回时的真人式催促
    if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
    return false;
  }

  // 活跃期批量检测用的"必须回"判断：不依赖 event，只认昵称/关键词/直接针对 AI 的提问
  function isMustReplyText(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  function appendRecentMessage(key, sender, textContent, plainText, quoteTargetIsSelf = false, isOwner = false, media = [], messageRef = '', groupRole = '', share = null) {
    if (!social.recentMessages.has(key)) social.recentMessages.set(key, []);
    const arr = social.recentMessages.get(key);
    // 分享卡片（小红书/B站等）的链接放在文本末尾，200 字硬切会把 xsec_token 切掉。
    // 卡片消息放宽到 1200 字，并单独存 shareUrl，保证模型拿到完整可打开的链接。
    const shareUrl = share?.url ? String(share.url).slice(0, 1200) : '';
    const textLimit = shareUrl ? 1200 : 200;
    arr.push({
      sender,
      text: String(textContent).slice(0, textLimit),
      plain: String(plainText ?? textContent).slice(0, textLimit),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      // 群内身份（owner=群主 / admin=群管理员），与后台管理员 isOwner 分开算。
      groupRole: groupRole || '',
      isGroupOwner: groupRole === 'owner',
      isGroupAdmin: groupRole === 'admin',
      media: Array.isArray(media) ? media : [],
      messageId: messageRef ? String(messageRef) : '',
      hasMedia: Array.isArray(media) && media.length > 0,
      shareUrl,
      shareCover: share?.cover ? String(share.cover).slice(0, 1200) : '',
      shareTitle: share?.title ? String(share.title).slice(0, 200) : '',
      sharePlatform: share?.platform ? String(share.platform).slice(0, 40) : '',
      time: Date.now()
    });
    const cap = Math.max(50, Number(cfg.social?.contextWindow ?? 15) * 2);
    while (arr.length > cap) arr.shift();
  }

  function appendSummary(key, sender, textContent, plainText, isOwner = false, media = [], messageRef = '') {
    if (!social.pendingSummaries.has(key)) {
      social.pendingSummaries.set(key, { items: [], since: Date.now() });
    }
    const entry = social.pendingSummaries.get(key);
    entry.items.push({ sender, text: String(textContent).slice(0, 200), plain: String(plainText ?? textContent).slice(0, 200), isOwner: !!isOwner, media: Array.isArray(media) ? media : [], messageId: messageRef ? String(messageRef) : '', hasMedia: Array.isArray(media) && media.length > 0, time: Date.now() });
    if (entry.items.length > 60) entry.items.shift();
  }

  function buildContextBlock(key) {
    const ctx = (social.recentMessages.get(key) ?? []).slice(-Number(cfg.social?.contextWindow ?? 15));
    return ctx.map((m) => `${identityTagOf(m)}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media)}`).join('\n') || '（无）';
  }

  // 触发进入活跃（启动阶段 → 活跃阶段）
  function enterActive(key) {
    const now = Date.now();
    const st = socialState(key);
    st.phase = 'active';
    st.lastCheckAt = now;
    st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
    st.lastActiveMessageAt = now;
    st.activeEnteredAt = now;
    st.probeDeadline = 0;
    // 从进入活跃那一刻起，随机一个“最长活跃持续时间”；到点后主动收尾退场（当前仅群聊启用）
    if (key.startsWith('group:') && cfg.social?.activeDurationEnabled !== false) {
      st.activeDeadlineAt = now + randInt(
        Number(cfg.social?.activeDurationMinMs ?? 15 * 60 * 1000),
        Number(cfg.social?.activeDurationMaxMs ?? 30 * 60 * 1000)
      );
    } else {
      st.activeDeadlineAt = 0;
    }
    st.activeExitAt = 0;
  }

  function cancelSocialTimers(key) {
    const timers = social.pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    social.pendingTimers.delete(key);
  }

  function cancelAllSocialTimers() {
    for (const timers of social.pendingTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    social.pendingTimers.clear();
  }

  // 离开仿真模式时清理全部社交运行时状态，避免旧定时器/状态残留。
  function cleanupSocialForModeChange() {
    cancelAllSocialTimers();
    social.states.clear();
    social.recentMessages.clear();
    messageMediaStore.clear();
    social.pendingSummaries.clear();
    social.silentContext.clear();
    social.silentTurns.clear();
    social.exitingSessions.clear();
    // 拒绝仍在排队中的 prompt，避免调用方 await 永远挂起
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error('模式切换，已取消排队中的投递'));
    }
    promptQueues.clear();
  }

  function leaveActive(key) {
    cancelSocialTimers(key);
    social.states.delete(key);
    social.silentContext.delete(key);
  }

  // 活跃阶段：只贴"没给过 AI 的新消息"（上下文在会话历史里，不重复贴，不贴人格）
  // allowSilent=false 表示这条必须回（被 @/点名/私聊等），不提供 [SILENT] 出口。
  function buildBatchPrompt(key, newMsgs, allowSilent = true) {
    const lines = newMsgs.map((m) => `${identityTagOf(m)}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media)}`).join('\n');
    const directionHint = lines.includes('[引用') ? `${DIRECTION_HINT}\n` : '';
    if (!allowSilent) {
      return `【新消息】\n${lines}\n\n${directionHint}请回复消息。\n${SPACE_SPLIT_HINT}`;
    }
    return `【新消息】\n${lines}\n\n${directionHint}请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${SPACE_SPLIT_HINT}`;
  }

  // 冷场试探：让 AI 基于会话自然说一句（只给状态背景，不注入"试探"意图）
  function buildProbePrompt(key) {
    return `【群聊上下文】\n${buildContextBlock(key)}\n\n群里安静了一会儿，你可以说点什么。如果不想说，请只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
  }

  // 活跃超时退场：让 AI 自然地说一句收尾/潜水话，说完后安静下来。
  // 只给“该收尾了”的暗示，不暴露桥接的计时机制。
  function buildActiveExitPrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n你已经参与群聊有一阵子了，现在该自然地收尾/潜水了。请说一句简短的退场话（例如“我先潜水了”“你们聊，我摸鱼去了”），说完后就安静下来，不再继续接话。`;
    return p;
  }

  // 活跃超时判定：到达进入活跃时随机出的最长时间后，安排一次“收尾退场”投递，
  // 并把状态切到 exiting（退场中），等待 AI 的退场发言完成后再回到观望。
  function triggerActiveDurationExit(key, st, now) {
    if (!st || st.phase !== 'active') return false;
    if (!key.startsWith('group:')) return false; // 仅群聊启用，私聊不自动退场
    if (cfg.social?.activeDurationEnabled === false) return false;
    const deadline = st.activeDeadlineAt || 0;
    if (!deadline || now < deadline) return false;
    if (st.phase === 'exiting') return true;
    st.phase = 'exiting';
    st.activeExitAt = now;
    // 先取消尚未触发的旧回复/补刀定时器，避免退场期间再冒出旧发言
    cancelSocialTimers(key);
    const roleHint = currentRoleHint(key);
    const promptText = buildActiveExitPrompt(key, roleHint);
    scheduleSocialReply(
      key, promptText,
      Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
      Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
      '活跃超时退场',
      true
    );
    log(`社交模式：${key} 活跃超过时长上限，提示 AI 收尾退场`);
    return true;
  }

  // 二期：观望阶段主动开话题（第三种触发）
  function buildProactivePrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n群内已经长时间没人说话了，你打算开启一个新话题。优先结合你的人格/角色设定的兴趣，其次结合群里大家的兴趣，挑一个合适的话题。可以联网搜索一些新鲜话题来聊。如果你觉得现在不适合开口，可以只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
    return p;
  }

  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  async function deliverPromptNow(key, promptText, opts = {}) {
    const blocked = () => opts.manual !== true && isUsageDisabledV2(key);
    const stopped = { ok: false, skipped: 'usage-disabled', error: '会话已停用' };
    if (blocked()) return stopped;
    if (!runtimeState.mode.dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, manual: opts.manual === true, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakePromptMetrics: opts.wakePromptMetrics });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (blocked()) return stopped;
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    if (blocked()) return stopped;
    const slangOpts = { sessionId, compactionAt: Number(contextMetrics.get(key)?.lastCompactionAt) || 0 };
    const deliveredText = withSlangContext(promptText, slangOpts);
    let content = [{ type: 'text', text: deliveredText }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media);
      content = [{ type: 'text', text: deliveredText }, ...imageParts];
    }
    if (blocked()) return stopped;
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (opts.farewell) social.exitingSessions.add(sessionId);
    let accepted;
    try {
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
    } catch (error) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const errText = String(error?.message ?? error);
      if (isContextOverflowError(errText)) {
        await contextRecovery.recover({ key, sessionId, error: errText, mode: runtimeState.mode.current, silent: !!opts.silent });
        return { ok: false, error: errText, recovered: true };
      }
      throw error;
    }
    if (!accepted.result.ok) {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      if (isContextOverflowError(errText)) {
        await contextRecovery.recover({ key, sessionId, error: errText, mode: runtimeState.mode.current, silent: !!opts.silent });
        return { ok: false, error: errText, recovered: true };
      }
      if (!opts.silent) notifyOwnerOfError(key, '消息未被 DSH 接受', errText, { sessionId });
      return { ok: false, error: errText };
    }
    if (opts.wakePromptMetrics && !opts.silent && !accepted.result.value.command?.text) {
      try {
        turnMetrics.recordWakePrompt(key, { ...opts.wakePromptMetrics, promptChars: content[0].text.length });
      } catch (error) { log(`[Token] 唤醒提示计量失败：${error?.message ?? error}`); }
    }
    if (accepted.result.value.command?.text && !opts.silent && runtimeState.mode.current !== 'whale') {
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
    } else if (accepted.result.value.command?.text && opts.silent && opts.farewell) {
      social.exitingSessions.delete(sessionId);
    }
    return { ok: true };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(key);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(key, entry);
      }
      entry.queue.push({ promptText, opts, resolve, reject });
      processPromptQueue(key);
    });
  }

  async function processPromptQueue(key) {
    const entry = promptQueues.get(key);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(key);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(key, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (entry.queue.length) processPromptQueue(key);
      else promptQueues.delete(key);
    }
  }

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null) {
    const delay = randInt(minDelay, maxDelay);
    log(`社交模式：${label} ${key}，延迟 ${Math.round(delay / 1000)}s 后投递`);
    const timer = setTimeout(() => {
      const timers = social.pendingTimers.get(key);
      if (timers) {
        timers.delete(timer);
        if (timers.size === 0) social.pendingTimers.delete(key);
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投递异常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
  }

  // 全局扫描：驱动观望期主动开话题、活跃期检测、冷场处理、试探回退
  const socialLoop = createSocialLoop({
    cfg,
    social,
    socialState,
    isSocialEnabled,
    enterActive,
    leaveActive,
    triggerActiveDurationExit,
    currentRoleHint: (...args) => currentRoleHint(...args),
    buildProactivePrompt,
    scheduleSocialReply,
    buildBatchPrompt,
    buildProbePrompt,
    appendSummary,
    isMustReplyText,
    state,
    log,
    randInt
  });
  function socialLoopTick() { return socialLoop.tick(); }

  async function flushSummaries(key = null) {
    const targets = key ? (social.pendingSummaries.has(key) ? [[key, social.pendingSummaries.get(key)]] : []) : [...social.pendingSummaries.entries()];
    for (const [k, entry] of targets) {
      if (!entry.items.length) continue;
      const lines = entry.items.map((m) => `${identityTagOf(m)}${m.sender}：${m.text}${mediaHintFor(k, m.messageId, m.media)}`).join('\n');
      const summaryMedia = entry.items.flatMap((m) => Array.isArray(m.media) ? m.media : []);
      let sessionId;
      try {
        sessionId = await ensureSession(k);
      } catch (error) {
        log(`摘要投喂创建会话失败 (${k}): ${error?.message ?? error}`);
        continue;
      }
      const roleHint = currentRoleHint(k);
      const summaryText = `${roleHint ? roleHint + '\n\n' : ''}【群聊摘要】过去一段时间群里发生了这些（你未逐条参与）：\n${lines}\n\n【最近对话】\n${buildContextBlock(k)}\n\n你不需要回复，只需记住这些内容，后续聊天会更自然。`;
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      social.silentTurns.set(sessionId, [...(social.silentTurns.get(sessionId) ?? []), { id: silentId, ts: Date.now() }]);
      const popSilent = () => {
        const arr = social.silentTurns.get(sessionId) ?? [];
        const next = arr.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      try {
        const result = await deliverPrompt(k, summaryText, { silent: true, media: summaryMedia });
        if (result.ok) {
          log(`已投喂群聊摘要 (${k}) ${entry.items.length} 条`);
          entry.items = [];
        } else {
          popSilent();
          log(`摘要投喂被拒 (${k}): ${result.error || '未知错误'}`);
        }
      } catch (error) {
        popSilent();
        log(`摘要投喂失败 (${k}): ${error?.message ?? error}`);
      }
    }
    for (const k of [...social.pendingSummaries.keys()]) {
      if (social.pendingSummaries.get(k)?.items?.length === 0) social.pendingSummaries.delete(k);
    }
  }

  // 一代仿真模式已移除；鲸语模式使用 social-service 的 V2 唤醒调度，不启动旧 social-loop。

  // T3：profile 收窄时，唤醒提示里的能力片段一起缺席（与 preset 的 restrict 读同一份数据）。
  const activeToolProfile = createActiveToolProfile({
    getPreset: () => modePreset('', runtimeState.mode.current, cfg)
  });
  function capabilityVisibleForPrompt(toolName) {
    try { return activeToolProfile.allows(toolName); } catch { return true; }
  }

  let replyTargetService = null;
  async function resolveReplyInfo(...args) { return replyTargetService?.resolveReplyInfo(...args) ?? null; }
  async function resolveReplyTargetV2(...args) { return replyTargetService?.resolveReplyTargetV2(...args) ?? null; }
  function isSymbolicReplyRef(ref) { return replyTargetService?.isSymbolicReplyRef(ref) ?? false; }

  // ── 鲸语模式（whale）唤醒调度 ──────────────────────────────────
  let socialEngine = null;
  function appendSocialV2Message(...args) { return socialEngine?.appendSocialV2Message(...args); }
  function appendSocialV2Poke(...args) { return socialEngine?.appendSocialV2Poke(...args); }
  function recordSentMessagesV2(...args) { return socialEngine?.recordSentMessagesV2(...args); }
  socialEngine = createSocialEngine({
    cfg,
    getSocialV2State,
    saveSocialV2State,
    appendContextMessage,
    STATE_DIR,
    seenForwardIds,
    redactKnownTokensOnly,
    scheduleProactiveCheck: scheduleProactiveCheckV2,
    log
  });

  function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf, addressedElsewhere, xReadRequest) {
    if (kind === 'private') return 'private';
    const tr = st.wakeConfig?.triggers ?? {};
    const atMode = directModeOf(cfg, 'atMention');
    const quoteMode = directModeOf(cfg, 'quoteSelf');
    const questionMode = directModeOf(cfg, 'question');
    const nameMode = directModeOf(cfg, 'nameMention');
    // 顺序必须按 WAKE_PRIORITY 从高到低。`anyMessage` 若放在前面，会把所有
    // @/提问/指定成员/名字/关键词都吞成低优先级的 anyMessage——群一热闹就被
    // 限流丢掉。2026-10-23 群 100002004 实测：owner 的「查下来源」被记成
    // anyMessage@seq7064，之后只剩「唤醒频率超限，跳过」，表现就是 @ 了不理。
    if (!addressedElsewhere && tr.atMention) {
      const atSelf = Array.isArray(event?.message) && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
      // replyGate 直呼三态：off 完全不唤醒；may 仍唤醒，但是否回应交给模型。
      if (atSelf && atMode !== 'off') return 'atMention';
      if (quoteTargetIsSelf && quoteMode !== 'off') return 'atMention';
    }
    const calledByName = isCalledByName(plainContent, botAliasNamesV2(key, st).primary);
    if (!addressedElsewhere && tr.question && questionMode !== 'off' &&
      (xReadRequest || ((calledByName || quoteTargetIsSelf) && isDirectedAtAi(plainContent)))) return 'question';
    if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
      const speakerId = String(event?.user_id ?? event?.sender?.user_id ?? '');
      if (speakerId && tr.speakerIds.some((id) => String(id) === speakerId)) {
        const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
        return `speaker:${senderLabel}`;
      }
    }
    if (!addressedElsewhere && tr.nameMention && nameMode !== 'off' && calledByName) return 'nameMention';
    if (!addressedElsewhere && Array.isArray(tr.keywords) && tr.keywords.length) {
      const lower = String(plainContent ?? '').toLowerCase();
      for (const kw of tr.keywords) {
        const kwStr = String(kw ?? '').toLowerCase();
        if (!kwStr) continue;
        // 短英文/数字关键词（如 DS/R1）用词边界匹配，避免 ADS/BDSM/DSL 误触发。
        if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
          if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) return `keyword:${kw}`;
        } else if (lower.includes(kwStr)) {
          return `keyword:${kw}`;
        }
      }
    }
    if (tr.anyMessage) return 'anyMessage';
    if (Number(tr.probability) > 0 && Math.random() < Number(tr.probability)) return 'probability';
    return null;
  }

  const { isAimedAtSelfV2, isContentRequestV2, rollComplyV2, latestOrderV2, buildTokenAskLineV2, buildComplyLineV2 } = createContentRequestPolicy({
    cfg, getSocialV2State, saveSocialV2State, log, getBotNames: (key, st) => botAliasNamesV2(key, st).primary
  });

  // 判定未读里有哪些消息是「在叫机器人」，并按「是否已经答过」分成两组。
  // 别名集合 = 机器人昵称 + 角色名 + 该会话唤醒关键词（如「大肥鱼」这类群友常用的称呼）。
  // 模型自己不一定认得出别名（实测 @大肥鱼 被判成「没人叫我」），所以由桥接权威判定，
  // 既用于唤醒提示（明确告诉它有人在叫），也用于 mark_read 的硬拦截（不许直接已读收尾）。
  //
  // 关键：区分「已答过」与「还没答」。活跃群里同一条 @ 会反复出现在未读里
  // （群消息几分钟就堆满上限，旧消息被挤出而未读里的 @ 仍在），模型每轮都当新问题重答一遍，
  // 实测出现「这条我答过两回了」这种尴尬输出，群友直接问「怎么一直回复同一条」。
  // 判据：该消息的入库时间早于机器人上次发言时间 → 上一轮它已经看过并回过了。
  // 群聊停用状态用于唤醒、模型投递和后台任务。读取状态时无需创建会话。
  function isUsageDisabledV2(key) {
    return socialV2.conversations.get(key)?.usageDisabled === true;
  }

  function findCallersV2(key, st) {
    return findPendingCallers(st, botAliasNamesV2(key, st), {
      atMentionMode: directModeOf(cfg, 'atMention'),
      quoteMode: directModeOf(cfg, 'quoteSelf'),
      maxAgeMs: directMaxAgeMsOf(cfg),
      now: Date.now()
    });
  }

  // T1：发言回合的自动收尾（自动标已读水位 + 保证可唤醒）。
  // 逻辑在 pipeline/turn-wrap.js（可单测）；这里只做依赖注入。
  const autoWrapAfterReply = createTurnWrap({
    getState: getSocialV2State,
    findCallers: findCallersV2,
    ensureWakeable: ensureWakeableV2,
    save: saveSocialV2State,
    appendActivity,
    log,
    now: Date.now
  });

  // 第 4A 步 / R5-4：唤醒提示构建器按 6 个领域注入（role / social / memory / stickers / policy / metrics）。
  const wakePrompts = createWakePromptBuilder({
    role: {
      roleFor,
      currentRoleHintV2,
      roleTextFor,
      capabilityVisible: capabilityVisibleForPrompt
    },
    social: {
      getSocialV2State,
      cfg,
      getTtsEngine: () => runtimeState.engines.tts,
      formatParticipationV2,
      looksLikeUnfinished,
      findCallers: findCallersV2,
      getSessionId: (key) => state.sessions[key] || ''
    },
    memory: {
      formatMemoryV2,
      contextCfg,
      stateDir: STATE_DIR,
      loadEpisodes,
      loadCompactions,
      loadLongTermMemory,
      formatMemoryPack,
      formatSharedMemoryForWake: (key, st, longTerm) => formatSharedMemoryForWake(STATE_DIR, {
        key,
        st,
        localMemory: longTerm,
        cfg: sharedCfg()
      }),
      buildGapNotice: (key) => sessionGap.buildNotice(key, gapNoticeCfg()),
      buildRecallLine: buildRecallLineV2,
      companionMemoryForWake: (key, st) => ({
        profile: companionMemory.profileLine(key, st),
        state: companionMemory.stateLine(key),
        recall: companionMemory.recallLine(key, st)
      })
    },
    stickers: {
      planStickerV2,
      buildStickerNudge,
      buildStickerStrategyHint
    },
    policy: {
      buildComplyLine: buildComplyLineV2,
      buildTokenAskLine: buildTokenAskLineV2
    },
    metrics: {
      contextMetrics,
      memoryBudgets: () => ({
        contextPack: memoryPackBudgetChars(contextCfg().memoryPackChars),
        sharedProfile: sharedCfg().maxPromptChars,
        contextRecall: CONTEXT_RECALL_BUDGET_CHARS,
        ...companionMemory.promptBudgets()
      }),
      log
    }
  });

  function deliverWakePrompt(key, promptText, reason, opts = {}) {
    const memory = contextMetrics.get(key)?.lastWakeMemory;
    const wakePromptMetrics = memory ? { ...memory, reason } : undefined;
    return deliverPrompt(key, promptText, { ...opts, wakePromptMetrics });
  }

  function buildWakePromptV2(key, reason) {
    const base = wakePrompts.buildWakePrompt(key, reason);
    const game = runtimeState.plugins.runtime?.get('arknights-coop');
    const status = game && canSendPluginGroupNotice(key) ? game.promptFor(key) : '';
    return status ? base + '\n\n' + status : base;
  }

  function buildWakeReminderPromptV2(key) {
    const roleName = roleFor(key);
    // 与主唤醒提示一致：T3 起默认给角色摘要（完整卡走 bootstrap / qq_get_prompt detail=full）。
    // 这条提醒是「模型忘了收尾」时补发的，措辞若只催"收尾"，它会直接
    // qq_set_wake_config 潜水，把还没回的 @ 一起带走。
    const roleCard = roleName ? roleTextFor(key, 'wakeReminder') : '';
    const roleLine = roleName
      ? `【当前角色】${roleName}\n\n${roleCard ? roleCard.trim() + '\n\n' : ''}`
      : '';
    const st = getSocialV2State(key);
    const tokenLine = `【会话令牌】${st.agentToken}（调用鲸语状态工具时请在参数中带上此令牌）\n\n`;
    const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    // 先看有没有欠着的（未读里有人叫你），有就先回，再谈收尾。
    const pending = Array.isArray(st.unread) ? st.unread.length : 0;
    const pendingLine = pending > 0
      ? `【先别急着收尾】还有 ${pending} 条未读没处理。如果其中有人 @ 你、问你、拍你，**先回应**——用 qq_send_message / qq_reply / qq_send_poke 回完再收尾。没人找你才可以安静收尾。\n\n`
      : '';
    return `${roleLine}${tokenLine}${pendingLine}【提醒】你还没有完成回合收尾。请调用 qq_set_wake_config 设置下一次唤醒条件（例如继续潜水多久、@/名字/关键词/提问/概率/指定成员等），或者调用 qq_mark_read 表示你看过且决定不接。这是为了防止你忘记收尾后进入“永眠”。**如果本回合已经发过言且没有待回 @，直接结束回合即可，不要再用 qq_wait_for_messages 守候**；只有本回合还没发过言、准备直接潜水时，才先按【沉睡前强制等待】完成一次观察。`;
  }

  /**
   * 「自己刷 B 站」的调度循环。
   *
   * 为什么要单独一条循环而不是挂进社交唤醒：
   *   社交唤醒是"群里有动静"驱动的；自己刷是"机器人自己的空闲时间"，与群消息无关。
   *   混在一起会让刷视频和回复群友抢同一个唤醒通道，且每日额度的记账也变得含糊。
   *
   * 节奏（用户选定）：
   *   - 潜水时随机间隔（20~90 分钟）尝试一次
   *   - 每天累计 ≤ 30 分钟（按**实际观看秒数**记账，不是挂钟时间）
   *   - 群友发的链接不计入这个额度（那是应要求观看，见 /api/socialV2/bili-watch）
   *
   * 为什么用"观看秒数"而不是真实耗时：下载+抽帧的真实耗时跟视频长度、网速有关，
   * 但真正"看进去"的是截取的那几秒。用秒数记账更接近"我看了多久视频"的直觉，
   * 也能防止一晚上刷几百条标题。
   */
  // ── Token 用量统计（每日更新 + 落盘 + 日志）─────────────────────────────
  //
  // 需求（2026-10-21 用户）：「把 token 记录做成日志，每日更新并且放进控制台」。
  //
  // 数据来源：DSH 的会话转录（`~/.dsh/sessions/**/session*.jsonl.zstd`）。
  // 解析逻辑复用 scripts/token-usage.mjs 的思路（zstd 多帧、usage 去重），
  // 已在 src/token-usage.js 里做成可复用模块。
  //
  // 为什么要落盘 + 增量缓存：
  //   - 全量扫一遍要 13~15 秒（15 个文件、最大的 72MB），不能每次请求都算；
  //   - 但**每天算一次**是够的（用户要的就是"每日更新"）；
  //   - 中间重启时用文件 mtime+size 指纹复用上次结果，只有变化的文件才重解。
  const tokenService = createTokenService({
    file: TOKEN_USAGE_FILE,
    getConfig: () => cfg,
    sessionHistory,
    state,
    contextMetrics,
    appendActivity,
    taskService,
    readJsonSafe,
    atomicWriteJson,
    log
  });

  function loadTokenUsage() { return tokenService.load(); }
  function recordSummarizerUsage(key, usage, source) { return tokenService.recordSummarizerUsage(key, usage, source); }
  function recordPluginTokenUsage(pluginId, usage, meta) { return tokenService.recordPluginUsage(pluginId, usage, meta); }
  async function refreshTokenUsage(opts) {
    const r = await tokenService.refresh(opts);
    // 对账：实时事件计数器会漏掉进程启动前/映射缺失/摘要器的用量，用权威日桶补齐，
    // 否则 14 卡上下两张表的数字会长期不一致。
    try { tokenFuse.syncFromUsage(tokenService.load()); } catch (error) { log(`[Token熔断] 对账失败（不影响主流程）：${error?.message ?? error}`); }
    return r;
  }
  // 启动时先用缓存日桶对一次账（不触发全量扫描）。
  try { tokenFuse.syncFromUsage(tokenService.load()); } catch { /* 缓存缺失就算了 */ }
  function startTokenUsageScheduler() { return tokenService.startScheduler(); }

  function scheduleBiliBrowse() {
    if (!biliApi.available()) return;
    const b = cfg.socialV2?.bili ?? {};
    const sb = b.selfBrowsing ?? {};
    if (b.enabled === false || sb.enabled === false || !runtimeState.bili.mem) return;
    if (runtimeState.bili.timer) { clearTimeout(runtimeState.bili.timer); runtimeState.bili.timer = null; }

    runtimeState.bili.scheduledAt = Date.now();
    runtimeState.bili.nextDelay = nextBrowseDelay({
      minIntervalMs: sb.minIntervalMs,
      maxIntervalMs: sb.maxIntervalMs
    });
    runtimeState.bili.timer = setTimeout(() => {
      runtimeState.bili.timer = null;
      void runBiliBrowse().catch((e) => log(`[B站] 自己刷异常：${e?.message ?? e}`));
    }, runtimeState.bili.nextDelay);
    runtimeState.bili.timer.unref?.();
    log(`[B站] 下次自己刷：${Math.round(runtimeState.bili.nextDelay / 60000)} 分钟后`);
  }

  // 选群与浏览编排显式接线；模式、观看记录和时间戳必须实时读写。
  const { groupActivityScore, pickBiliSessionKey, maybeShareBiliVideo } = createBiliSharing({
    cfg, socialV2, isSessionAllowedInCurrentMode, isConversationBusyV2, shouldBlockSilentReply,
    sendToQQ: (...args) => sendToQQ(...args), askModelOnce, log, live: {
      get currentMode() { return runtimeState.mode.current; },
      get lastBiliShareAt() { return runtimeState.bili.lastShareAt; },
      set lastBiliShareAt(value) { runtimeState.bili.lastShareAt = value; }
    }
  });
  const { runBiliBrowse } = createBiliRuntime({
    biliApi,
    cfg, socialV2, log, scheduleBiliBrowse, pickBiliSessionKey, biliBrowseState,
    isTokenFused: (key) => tokenFuse.isFused(key),
    isUsageDisabled: isUsageDisabledV2,
    rememberBiliInfo, judgeBiliScan, deliverBiliPrompt, maybeShareBiliVideo,
    live: {
      get biliMem() { return runtimeState.bili.mem; },
      set biliMem(value) { runtimeState.bili.mem = value; },
      get biliBrowsing() { return runtimeState.bili.browsing; },
      set biliBrowsing(value) { runtimeState.bili.browsing = value; },
      get lastBiliBrowseAt() { return runtimeState.bili.lastBrowseAt; },
      set lastBiliBrowseAt(value) { runtimeState.bili.lastBrowseAt = value; },
      get lastBiliSearchKeyword() { return runtimeState.bili.lastSearchKeyword; },
      set lastBiliSearchKeyword(value) { runtimeState.bili.lastSearchKeyword = value; },
      get biliAuth() { return runtimeState.bili.auth; },
      set biliAuth(value) { runtimeState.bili.auth = value; },
      get asrEngine() { return runtimeState.engines.asr; },
      set asrEngine(value) { runtimeState.engines.asr = value; },
      get lastBiliWatch() { return runtimeState.bili.lastWatch; },
      set lastBiliWatch(value) { runtimeState.bili.lastWatch = value; },
    }
  });

  /** 记住看过的视频元信息（含简介），供模型稍后记录时补全。 */
  function rememberBiliInfo(info, grid) {
    if (!info?.bvid) { log('[B站] rememberBiliInfo: 无 bvid，跳过'); return; }
    biliInfoCache.set(String(info.bvid), {
      bvid: info.bvid,
      title: info.title || '',
      owner: info.owner || '',
      category: info.category || '',
      durationSec: Number(info.durationSec) || 0,
      desc: String(info.desc || '').slice(0, 600),
      biliTags: Array.isArray(info.tags) ? info.tags.slice(0, 10) : [],
      // 字幕片段（如果这次看的时候抓到了）：模型随后 qq_bili_record 时补进长期记忆
      subtitle: String(grid?.subtitleText || info.subtitleText || '').slice(0, 1200)
    });
    // 有界：超过 30 条删最旧的（进程内缓存，重启丢失可接受——
    // 真正长期的是 bili-memory.json，这里只为"刚看完就要记录"这一小段时间补全）
    while (biliInfoCache.size > 30) {
      const oldest = biliInfoCache.keys().next().value;
      if (oldest === undefined) break;
      biliInfoCache.delete(oldest);
    }
  }
  // 初判使用独立 waiter，投递前登记，并只接受匹配 turn/turnId 的回填；
  // 超时或异常返回 null，调用方只保留第一段画面，不能阻塞整个浏览流程。
  async function judgeBiliScan(key, info, scan) {
    if (isUsageDisabledV2(key)) return null;
    const sessionId = await ensureSession(key);
    if (isUsageDisabledV2(key)) return null;
    // 投递前再确认一次：挑会话和真正投递之间隔了几秒（要下载视频），
    // 期间该群可能来了消息、会话变忙，初判就会排在群消息后面。
    // 实测有一次因此等了 90 秒才回，被判成"没判断出来"。
    const st = getSocialV2State(key);
    if (isConversationBusyV2(key, st)) {
      log(`[B站] 初判前发现 ${key} 已变忙，仍投递但预计会排队`);
    }
    const prompt = buildScanPrompt(info, scan.hint);

    const text = await new Promise((resolve) => {
      const token = crypto.randomBytes(8).toString('hex');
      // 超时给足（默认 150 秒）：这个会话可能正忙于处理群消息，模型排在队列后面。
      // 实测 90 秒不够——有一次响应在超时后 1 秒才回来，白白判成"没判断出来"，
      // 于是本该追加观看的视频只看了 4 秒。宁可多等，也别漏判"喜欢"。
      const timeoutMs = Math.max(30000, Number(cfg.socialV2?.bili?.selfBrowsing?.judgeTimeoutMs) || 150000);
      const timer = setTimeout(() => {
        biliJudgeWaiters.delete(sessionId);
        biliJudgeCollectors.delete(sessionId);
        log(`[B站] 初判超时（${sessionId}，${Math.round(timeoutMs / 1000)}s），按"没判断出来"处理`);
        resolve('');
      }, timeoutMs);
      timer.unref?.();
      biliJudgeWaiters.set(sessionId, {
        token,
        turn: null,
        turnId: null,
        collector: null,
        resolve: (t) => {
          clearTimeout(timer);
          biliJudgeWaiters.delete(sessionId);
          // 诊断：把实际拿到的原文长度与开头打出来，定位"liked=null 但模型明明回了 JSON"
          log(`[B站] 初判拿到文本（${String(t || '').length} 字）：${String(t || '').slice(0, 100).replace(/\s+/g, ' ')}`);
          resolve(t || '');
        }
      });

      const content = [{ type: 'text', text: prompt }];
      const scanimgs = Array.isArray(scan.grid?.sheets) && scan.grid.sheets.length
        ? scan.grid.sheets
        : (scan.grid?.buffer?.length ? [{ buffer: scan.grid.buffer, mimeType: scan.grid.mimeType }] : []);
      for (let i = 0; i < scanimgs.length; i += 1) {
        const img = scanimgs[i];
        if (!img?.buffer?.length) continue;
        const mime = String(img.mimeType || 'image/png');
        content.push({
          type: 'image',
          mediaType: mime,
          data: img.buffer.toString('base64'),
          name: `bili-scan-${i + 1}.${mime.includes('jpeg') ? 'jpg' : 'png'}`
        });
      }
      api.sessions.prompt({ sessionId, mode: 'queue', content }).catch((error) => {
        log(`[B站] 初判 prompt 投递失败：${error?.message ?? error}`);
        biliJudgeWaiters.get(sessionId)?.resolve('');
      });
    });

    if (!text) return null;
    const verdict = parseScanVerdict(text);
    log(`[B站] 初判：liked=${verdict.liked} interest=${verdict.interest ?? '-'} tags=${(verdict.tags || []).join('/') || '-'}`);
    return verdict;
  }

  /**
   * 刷到喜欢的视频时，偶尔在群里推荐（标题 + 链接 + 一句推荐语）。
   *
   * 用户要求：「推荐视频的时候顺便给出标题和链接」。
   *
   * 设计取舍：
   *   - **链接与标题由桥接提供，不让模型自己写**。模型编 URL 是高频问题
   *     （之前引用消息就踩过"凭记忆猜编号"），而 B 站链接错了点不开。
   *     所以消息结构固定为「推荐语 + 标题 + 链接」，模型只负责写推荐语。
   *   - 概率/门槛走 `socialV2.bili.share`：兴趣分 ≥ minInterest、按 probability 掷骰、
   *     距上次 ≥ minGapMs（默认 6 小时），避免刷屏。
   *   - 分享失败不影响观看记录（调用方已 try/catch）。
   *
   * @returns {Promise<{ok:boolean, messageId?:any, reason?:string}>}
   */
  /**
   * 向某个会话投一条 prompt，等模型回一段文本（复用初判那套 waiter 机制）。
   * 与 judgeBiliScan 的区别：这里只是要一句话，不解析 JSON。
   */
  async function askModelOnce(key, promptText, timeoutMs = 60000) {
    if (isUsageDisabledV2(key)) return '';
    const sessionId = await ensureSession(key);
    if (isUsageDisabledV2(key)) return '';
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        biliJudgeWaiters.delete(sessionId);
        biliJudgeCollectors.delete(sessionId);
        resolve('');
      }, Math.max(5000, timeoutMs));
      timer.unref?.();
      biliJudgeWaiters.set(sessionId, {
        token: 'recommend',
        turn: null,
        turnId: null,
        collector: null,
        resolve: (t) => { clearTimeout(timer); biliJudgeWaiters.delete(sessionId); biliJudgeCollectors.delete(sessionId); resolve(t || ''); }
      });
      api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] })
        .catch((error) => {
          log(`[B站] 推荐语投递失败：${error?.message ?? error}`);
          biliJudgeWaiters.get(sessionId)?.resolve('');
        });
    });
  }

  /**
   * 把"看的视频"作为一条带图的 prompt 投递给模型。
   *
   * 帧序列可能被切成**多张图**（见 bili.js 的分页拼图）：一帧一图时单帧只有 142×80，
   * 字幕读不清。这里按时间顺序把每张都作为独立的 image part 投递，模型能一次接收多张。
   */
  async function deliverBiliPrompt(key, promptText, imageBuffer, mimeType = 'image/png') {
    const stopped = { ok: false, reason: 'usage-disabled' };
    if (isUsageDisabledV2(key)) return stopped;
    const sessionId = await ensureSession(key);
    if (isUsageDisabledV2(key)) return stopped;
    const parts = Array.isArray(imageBuffer?.sheets) && imageBuffer.sheets.length
      ? imageBuffer.sheets
      : (imageBuffer?.buffer ? [{ buffer: imageBuffer.buffer, mimeType: imageBuffer.mimeType || mimeType }] : []);
    const content = [
      { type: 'text', text: promptText }
    ];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part?.buffer?.length) continue;
      const mime = String(part.mimeType || mimeType || 'image/png');
      const ext = mime.includes('jpeg') ? 'jpg' : 'png';
      content.push({
        type: 'image',
        mediaType: mime,
        data: part.buffer.toString('base64'),
        name: `bili-frames-${i + 1}.${ext}`
      });
    }
    await withTimeout(
      api.sessions.prompt({ sessionId, mode: 'queue', content }),
      30000,
      `B站观看 prompt ${key}`
    );
  }

  /** 从消息对象提取可持久化的快照：繁忙期间 unread/recent 会被新消息挤出，只留 seq 不够。 */
  function snapshotWakeMessageV2(m) {
    if (!m || typeof m !== 'object') return null;
    return {
      seq: Number(m.seq) || 0,
      messageId: m.messageId != null ? String(m.messageId) : null,
      sender: String(m.sender || ''),
      userId: m.userId != null ? String(m.userId) : null,
      text: String(m.text || m.plain || '').slice(0, 1200),
      plain: String(m.plain || m.text || '').slice(0, 1200),
      tail: String(m.tail || m.plain || m.text || '').slice(-1200),
      time: Number(m.time) || 0,
      atSelf: m.atSelf,
      quoteTargetIsSelf: m.quoteTargetIsSelf === true,
      mentions: m.mentions,
      replyToMessageId: m.replyToMessageId,
      forwardIds: m.forwardIds,
      quotedForwardIds: m.quotedForwardIds,
      replyToUserId: m.replyToUserId,
      addressedElsewhere: m.addressedElsewhere,
      isOwner: m.isOwner === true,
      ownerLabel: String(m.ownerLabel || ''),
      shareUrl: String(m.shareUrl || '').slice(0, 1200),
      shareTitle: String(m.shareTitle || '').slice(0, 200),
      sharePlatform: String(m.sharePlatform || '').slice(0, 40)
    };
  }

  /**
   * 繁忙时把唤醒原因和触发消息快照一起入队。
   * 只存 seq 不够：活跃群 30 条未读/100 条 recent 几分钟就滚过去了，
   * 等回合结束只剩一个 atMention@seq，没有正文，模型无法补答（2026-10-23 B站 @ 实测）。
   */
  function queuePendingWakeReasonV2(st, key, reason, seq) {
    if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
    const nseq = Number(seq) || 0;
    const pool = [...(Array.isArray(st.unread) ? st.unread : []), ...(Array.isArray(st.recentMessages) ? st.recentMessages : [])];
    const trigger = [...pool].reverse().find((m) => m && Number(m.seq) === nseq) ?? null;
    const existing = st.pendingWakeReasons.find((r) => r && r.reason === reason && Number(r.seq) === nseq);
    if (existing) {
      // 旧状态/早期队列可能只有 seq，这次拿到正文就补上。
      if (!existing.snapshot) existing.snapshot = snapshotWakeMessageV2(trigger);
      return;
    }
    st.pendingWakeReasons.push({ reason, seq: nseq, snapshot: snapshotWakeMessageV2(trigger) });
    if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
  }

  /** 回合结束时若旧队列只有 seq，从完整消息日志把正文补回来。 */
  function pendingWakeSnapshotFromJournalV2(key, seq) {
    try {
      const n = Number(seq) || 0;
      if (!n) return null;
      const rows = loadContextMessages(STATE_DIR, key, { afterSeq: n - 1, limit: 1 });
      return snapshotWakeMessageV2(rows[0]);
    } catch { return null; }
  }

  const decisionGate = createDecisionGate({
    log,
    sampleFile: path.join(STATE_DIR, 'decision-gate-samples.json'),
    legacySampleLogFile: BRIDGE_LOG,
    onUsage: (usage, meta) => recordPluginTokenUsage('decision-gate', usage, meta)
  });
  const decisionGateInFlight = new Set();

  async function sendWakePromptV2(key, reason, opts = {}) {
    // T5：记下本次唤醒原因，回合开始/结束按它统计 wakeTurns 与无发言唤醒。
    try { turnMetrics.setWakeReason(key, reason); } catch { /* 指标失败不影响唤醒 */ }
    if (cfg.socialV2?.enabled === false) return;
    if (runtimeState.mode.current !== 'whale' || socialV2.paused) return;
    if (!isSessionAllowedInCurrentMode(key)) {
      log(`[whale] 跳过唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
      return;
    }
    // 手动停用优先于熔断：停用期间自动唤醒一律跳过；控制台手动唤醒（manual）仍可放行。
    if (!opts.manual && isUsageDisabledV2(key)) {
      log(`[使用开关] 跳过唤醒 ${key}（${reason}）：群聊已手动停用`);
      appendActivity(`${key} [使用开关] 已停用，跳过自动唤醒（${reason}）`);
      return;
    }
    // 自动唤醒在熔断后一律拦住；控制台手动唤醒带 manual:true，管理员私聊也不受影响。
    if (!opts.manual && tokenFuse.isFused(key)) {
      log(`[Token熔断] 跳过唤醒 ${key}（${reason}）：会话已熔断`);
      appendActivity(`${key} [Token] 熔断中，已跳过自动唤醒（${reason}）`);
      return;
    }
    const st = getSocialV2State(key);
    // 兜底升级：只要未读里还有没答过的 @，这次唤醒就按 atMention 处理。
    // 否则 anyMessage/probability 定时器会在限流时被直接丢掉，@ 跟着一起饿死
    // （2026-10-23 群 100002004：owner 的「查下来源」就是这样被反复跳过的）。
    let triggerSeq = opts.triggerSeq;
    if (triggerSeq != null && st.answeredSeqs?.includes(Number(triggerSeq))) {
      if (Number(st.pendingWakeMessage?.seq) === Number(triggerSeq)) st.pendingWakeMessage = null;
      return;
    }
    try {
      const callers = findCallersV2(key, st);
      const blocking = callers.blocking ?? callers.pending;
      const pendingCallers = blocking.length;
      if (pendingCallers > 0 && wakePriorityV2(reason) < 90) {
        log(`[whale] ${key} 有 ${pendingCallers} 个未答 @，唤醒原因 ${reason} → atMention`);
        reason = 'atMention';
        triggerSeq = blocking.at(-1)?.seq;
      }
    } catch { /* 判定失败不阻塞唤醒 */ }
    const proactive = !opts.manual && reason === 'proactiveCheck';
    if (proactive && !hasProactiveInput(st)) return;
    // 每次唤醒都是一个新回合：清空上一轮可能残留的“沉睡前已观察/已等待”标记，
    // 确保 AI 这一轮想再次潜水时，必须重新走 5 分钟沉睡前观察。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveSocialV2State();
    // 防重入：如果该会话已经有一个 DSH turn 在进行中（AI 正在思考/调用工具），
    // 或已有排队/在途 prompt，则不再投递新的候选唤醒，避免“思维链进行中又塞入一个 question 唤醒”。
    if (isConversationBusyV2(key, st)) {
      const seq = triggerSeq ?? st.lastUnreadSeq ?? 0;
      queuePendingWakeReasonV2(st, key, reason, seq);
      log(`[whale] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}）`);
      return;
    }
    // 唤醒频率硬限制：超限则跳过本次唤醒，避免成本失控。
    //
    // ⚠️ 但**不能连 @ 和"戳你"一起丢**。实测（2026-10-21）：`唤醒频率超限，跳过` 出现 40 次，
    // 其中包含 `pokeSelf`（用户戳它、花了高优先级排队、缩短了等待，最后被这条限制直接扔了）。
    // 群聊一热闹，anyMessage/probability 这类低价值唤醒就把配额吃光，
    // 真正冲它来的 @ / 戳反而被饿死 —— 群友感受就是"@它不回、戳它不回"。
    //
    // 规则：高优先级（私聊/@/戳你/提问/名字）**永不被限流丢弃**；
    // 低优先级（anyMessage/probability/replyCheck 等）照旧受限，用来兜住成本。
    const now = Date.now();
    const maxPerMinute = Number(cfg.socialV2?.wake?.maxWakePerMinute) || 0;
    const maxPerHour = Number(cfg.socialV2?.wake?.maxWakePerHour) || 0;
    const recentMinute = (st.wakeTimes || []).filter((t) => now - t < 60000).length;
    const recentHour = (st.wakeTimes || []).filter((t) => now - t < 3600000).length;
    // 阈值与 WAKE_PRIORITY 对齐：>=75 视为"冲它来的"（speaker/question/pokeSelf/atMention/private）。
    // 用常量而不是散落的魔法数，改优先级表时不会漏。
    const isHighPriorityWake = wakePriorityV2(reason) >= 75;
    if (!isHighPriorityWake && ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour))) {
      log(`[whale] 唤醒频率超限，跳过 ${key}（${reason}，低优先级）`);
      return;
    }
    if (isHighPriorityWake && ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour))) {
      log(`[whale] 唤醒频率超限但放行 ${key}（${reason}：高优先级，不能被饿死）`);
    }
    if (decisionGateInFlight.has(key)) {
      log(`[decisionGate] 会话 ${key} 正在评估中，跳过重复唤醒（${reason}）`);
      return;
    }
    decisionGateInFlight.add(key);
    let gateDecision;
    try {
      const botNames = botAliasNamesV2(key, st)?.primary ?? [];
      gateDecision = await decisionGate.evaluate({
        cfg,
        key,
        reason,
        st,
        botNames,
        manual: !!opts.manual
      });
    } finally {
      decisionGateInFlight.delete(key);
    }
    if (proactive && !hasProactiveInput(st)) return;
    if (gateDecision && !gateDecision.allow) {
      if (gateDecision.why === 'api-error-blocked' || gateDecision.why === 'invalid-response-blocked') {
        appendActivity(`${key} [decisionGate] 调用异常已 fail-close 拦截（${reason}）：${gateDecision.error || gateDecision.why}`);
        return;
      }
      const p = Number.isFinite(gateDecision.prob) ? gateDecision.prob.toFixed(2) : '?';
      const th = Number.isFinite(gateDecision.threshold) ? gateDecision.threshold.toFixed(2) : '?';
      log(`[decisionGate] 跳过唤醒 ${key}（${reason}）：noul=${p} < ${th}（${gateDecision.latencyMs ?? 0}ms）`);
      appendActivity(`${key} [decisionGate] 跳过唤醒（${reason}）：noul=${p} < ${th}`);
      return;
    }
    if (gateDecision?.checked && gateDecision.why === 'decision-allow') {
      const p = Number.isFinite(gateDecision.prob) ? gateDecision.prob.toFixed(2) : '?';
      const th = Number.isFinite(gateDecision.threshold) ? gateDecision.threshold.toFixed(2) : '?';
      log(`[decisionGate] 放行唤醒 ${key}（${reason}）：noul=${p} >= ${th}（${gateDecision.latencyMs ?? 0}ms）`);
      appendActivity(`${key} [decisionGate] 放行唤醒（${reason}）：noul=${p} >= ${th}（${gateDecision.latencyMs ?? 0}ms）`);
    } else if (gateDecision?.checked && gateDecision.why === 'api-error') {
      appendActivity(`${key} [decisionGate] 调用异常已放行（${reason}）：${gateDecision.error || 'unknown'}`);
    }
    if (runtimeState.mode.current !== 'whale' || socialV2.paused || (!opts.manual && isUsageDisabledV2(key))) return;
    if (isConversationBusyV2(key, st)) {
      const seq = triggerSeq ?? st.lastUnreadSeq ?? 0;
      queuePendingWakeReasonV2(st, key, reason, seq);
      log(`[whale] 门限放行后会话已繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}）`);
      return;
    }
    cancelReplyCheckV2(key); // 本次唤醒已接管，清理仍在排队的回复检查
    const wakeTime = now;
    st.wakeTimes.push(wakeTime);
    if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
    // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
    const prevSleepUntil = st.wakeConfig.sleepUntil;
    const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig.sleepUntil = null;
    st.wakeConfig.lastWakeAt = now;
    st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
    st.lastWakeReason = reason;
    // 记录「本轮唤醒的水位」= 唤醒时未读里最大的 seq。
    // mark_read 只清理 seq ≤ 水位的（= 本轮确实看过的），水位之后新到的不动。
    // 为什么需要：原先 mark_read 的保留逻辑写反了，导致未读永久滞留，
    // 每轮唤醒模型都看到同一批旧 @ 而重复回答（详见 mark_read 处的说明）。
    st.wakeSeqAt = (Array.isArray(st.unread) ? st.unread : [])
      .reduce((mx, m) => Math.max(mx, Number(m?.seq) || 0), 0);
    saveSocialV2State();
    // 唤醒提示里要判断"谁在叫它"，别名必须包含当前群的群名片。
    // 群消息入站时已经会异步刷新，这里再 await 一次兜住两种空档：
    // 重启补投（没有新消息）与刚进群/刚改名片。
    await ensureSelfCardV2(key);
    const selected = st.unread.find((m) => Number(m?.seq) === Number(triggerSeq));
    if (selected) st.pendingWakeMessage = snapshotWakeMessageV2(selected);
    st.activeWakeMessage = st.pendingWakeMessage;
    const promptText = buildWakePromptV2(key, reason);
    // Phase 0：记录本会话最近一次唤醒提示长度，控制台/日志用它观察上下文膨胀。
    {
      const cm = contextCfg();
      const m = contextMetrics.get(key) || {};
      m.lastPromptChars = promptText.length;
      m.lastPromptAt = Date.now();
      contextMetrics.set(key, m);
      if (cm.promptBudgetChars > 0 && promptText.length > cm.promptBudgetChars) {
        log(`[上下文] ${key} 唤醒提示 ${promptText.length} 字符，超过预算 ${cm.promptBudgetChars}`);
      }
    }
    log(`[whale] 唤醒 ${key}（${reason}）`);
    const rollbackWakeTime = () => {
      const idx = st.wakeTimes.lastIndexOf(wakeTime);
      if (idx >= 0) st.wakeTimes.splice(idx, 1);
      st.wakeSeqAt = 0;
      saveSocialV2State();
    };
    try {
      pendingWakeKeys.add(key);
      armPendingWakeLease(key);
      const result = await deliverWakePrompt(key, promptText, reason, { manual: opts.manual === true });
      const restoreFiniteSleep = () => {
        if (hadFiniteSleep) {
          st.wakeConfig.sleepUntil = prevSleepUntil;
          st.wakeConfig.infinite = false;
          saveSocialV2State();
          setupSleepTimerV2(key);
        }
      };
      if (result && result.ok === false) {
        pendingWakeKeys.delete(key);
        disarmPendingWakeLease(key);
        rollbackWakeTime();
        restoreFiniteSleep();
        log(`[whale] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
      } else if (result && result.queued === true) {
        // 入队而非真正在途：保留 pendingWakeKeys，等 DSH 恢复后真正投递的 turn/end 再触发收尾保护；
        // 不能在这里删除，否则补投的唤醒回合会丢失“未设置唤醒配置”的安全兜底。
        log(`[whale] 唤醒已入队 ${key}（${reason}），等待 DSH 恢复后补投`);
      }
      // 快照只注入一次：真正投递成功后清掉；入队则保留到实际投递。
      if (result && result.ok !== false && result.queued !== true && st.pendingWakeMessage) {
        st.pendingWakeMessage = null;
        saveSocialV2State();
      }
    } catch (error) {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      rollbackWakeTime();
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
      log(`[whale] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
    }
  }

  // R3-2：唤醒合并、回复检查、有限睡眠与主动机会交给 social-service。
  socialService = createSocialService({
    cfg,
    socialV2,
    getState: getSocialV2State,
    getMode: () => runtimeState.mode.current,
    isSessionAllowed: isSessionAllowedInCurrentMode,
    isBusy: isConversationBusyV2,
    isFused: (key) => tokenFuse.isFused(key),
    isUsageDisabled: isUsageDisabledV2,
    findCallers: findCallersV2,
    saveState: saveSocialV2State,
    queuePendingWakeReason: queuePendingWakeReasonV2,
    ensureWakeable: ensureWakeableV2,
    sendWakePrompt: sendWakePromptV2,
    appendActivity,
    log
  });

  function cancelReplyCheckV2(key) {
    return socialService?.cancelReplyCheck(key);
  }

  function scheduleReplyCheckV2(key) {
    return socialService?.scheduleReplyCheck(key);
  }

  function isConversationBusyV2(key, st) {
    if (st && st.pendingWakeTimer) return true;
    if (pendingWakeKeys.has(key)) return true;
    const q = promptQueues.get(key);
    if (q && (q.running || q.queue.length > 0)) return true;
    const sid = state.sessions[key];
    if (sid && (v2TurnStartAt.has(sid) || collectors.has(sid))) return true;
    return false;
  }

  function scheduleStartupBackfillV2() {
    return socialService?.scheduleStartupBackfill();
  }

  function scheduleWakeV2(key, reason, triggerSeq) {
    return socialService?.scheduleWake(key, reason, triggerSeq);
  }

  function setupSleepTimerV2(key) {
    return socialService?.setupSleepTimer(key);
  }

  function cancelProactiveCheckV2(key) {
    return socialService?.cancelProactiveCheck(key);
  }

  function scheduleProactiveCheckV2(key) {
    return socialService?.scheduleProactiveCheck(key);
  }

  function clearSocialV2Timers(key) {
    return socialService?.clearTimers(key);
  }

  function clearAllSocialV2Timers() {
    socialService?.clearAllTimers();
    pendingWakeKeys.clear();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    messageMediaStore.clear();
  }

  function drainPromptQueue(key, errorMsg) {
    const entry = promptQueues.get(key);
    if (!entry) return;
    for (const item of entry.queue) item.reject(new Error(errorMsg));
    entry.queue = [];
    promptQueues.delete(key);
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  // QQ 消息 → DSH prompt
  // 非白名单群的 @：直接回一条预设话术（OneBot HTTP），不调用 DSH、不消耗 token。
  const whitelistNoticeCache = new Map(); // groupId -> { at, index, count }

  // 会话回合态共用同一个清理器；映射、群聊记忆等按调用场景另行处理。
  function clearSessionTracking(sessionId) {
    clearSessionTrackingState({ collectors, v2TurnStartAt, currentTurnBySession, autoAtTurnDone,
      sendToolSucceededSessions, sendToolAttemptedSessions, pendingSendToolCalls, toolCallNames, social,
      biliJudgeCollectors, biliJudgeWaiters }, sessionId);
    wakePrompts.resetSession?.(sessionId);
    resetSlangSession?.(sessionId);
  }

  function clearAllSessionTracking() {
    const ids = new Set([...collectors.keys(), ...currentTurnBySession.keys(), ...v2TurnStartAt.keys(),
      ...biliJudgeWaiters.keys(), ...biliJudgeCollectors.keys()]);
    for (const sid of ids) clearSessionTracking(sid);
    autoAtTurnDone.clear();
  }

  /** 重置会话全部上下文与登记；返回旧会话是否存在。 */
  function resetSession(key) {
    const old = sessionService.detachMapping(key, 'reset');
    if (!old) return false;
    runtimeState.session.epoch++;
    clearSessionTracking(old);
    collectors.delete(old);
    sendToolSucceededSessions.delete(old);
    sendToolAttemptedSessions.delete(old);
    pendingSendToolCalls.delete(old);
    v2TurnStartAt.delete(old);
    currentTurnBySession.delete(old);
    toolCallNames.delete(old);
    social.silentTurns.delete(old);
    social.exitingSessions.delete(old);
    const pe = pending.get(key);
    if (pe) {
      clearTimeout(pe.timer);
      cancelPendingEntry(pe).catch(() => {});
    }
    pending.delete(key);
    queued.delete(key);
    queuedHintAt.delete(key);
    runtimeState.session.promises.delete(key);
    drainPromptQueue(key, '会话已重置');
    social.recentMessages.delete(key);
    messageMediaStore.delete(key);
    social.pendingSummaries.delete(key);
    social.states.delete(key);
    social.silentContext.delete(key);
    slangWindows.delete(key);
    slangExtractionCooldowns.delete(key);
    slangSubmitTimes.delete(key);
    cancelSocialTimers(key);
    clearSocialV2Timers(key);
    pendingWakeKeys.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
    wakeConfigMissCount.delete(key);
    const removedV2 = socialV2.conversations.get(key);
    if (removedV2?.agentToken) KNOWN_AGENT_TOKENS.delete(removedV2.agentToken);
    socialV2.conversations.delete(key);
    seenForwardIds.delete(key);
    saveSocialV2State();
    saveState();
    return true;
  }

  /**
   * 模式 / agent preset 变化时停用旧 DSH 会话。
   * 旧会话的能力面（工具集/系统提示）不会随配置变化，继续复用会静默错配。
   * 只摘会话映射与 session 级状态，保留 socialV2 的群聊记忆。
   */
  async function retireSessionForModeChange(key, oldSessionId, oldMeta, desired) {
    if (state.sessions[key] === oldSessionId) delete state.sessions[key];
    if (state.sessionMeta) delete state.sessionMeta[key];
    if (reverse.get(oldSessionId) === key) reverse.delete(oldSessionId);
    clearSessionTracking(oldSessionId);
    collectors.delete(oldSessionId);
    v2TurnStartAt.delete(oldSessionId);
    currentTurnBySession.delete(oldSessionId);
    autoAtTurnDone.delete(oldSessionId);
    sendToolSucceededSessions.delete(oldSessionId);
    sendToolAttemptedSessions.delete(oldSessionId);
    pendingSendToolCalls.delete(oldSessionId);
    toolCallNames.delete(oldSessionId);
    social.silentTurns.delete(oldSessionId);
    social.exitingSessions.delete(oldSessionId);
    biliJudgeCollectors.delete(oldSessionId);
    const judgeWaiter = biliJudgeWaiters.get(oldSessionId);
    if (judgeWaiter) {
      try { judgeWaiter.resolve(''); } catch {}
      biliJudgeWaiters.delete(oldSessionId);
    }
    runtimeState.session.promises.delete(key);
    const pe = pending.get(key);
    if (pe && pe.sessionId === oldSessionId) {
      clearTimeout(pe.timer);
      pending.delete(key);
      cancelPendingEntry(pe).catch(() => {});
    }
    try { await api.workspace.archiveSession({ sessionId: oldSessionId }); } catch (error) {
      log(`[会话] 归档旧会话失败 ${oldSessionId}：${error?.message ?? error}`);
    }
    sessionHistory.record(oldSessionId, key, 'mode');
    saveState();
    log(`[会话] ${key} 已停用旧会话 ${oldSessionId}（${oldMeta?.mode || '?'}/${oldMeta?.preset || '默认'} → ${desired.mode}/${desired.preset || '默认'}）`);
  }

  /**
   * 上下文超限时摘除中毒会话的映射与 session 级状态。
   *
   * 关键：**不动 socialV2.conversations**（bridge 侧的 recentMessages / episodes /
   * 长期记忆都在那里）。旧 DSH 会话的历史已经超过模型上限，换新会话后靠这些记忆
   * 重建人格与上下文，而不是把整个群的状态一起清掉。
   */
  function rotateSessionForContextOverflow(key, oldSessionId) {
    return rotateContextSession({
      state,
      reverse,
      collectors,
      v2TurnStartAt,
      currentTurnBySession,
      autoAtTurnDone,
      sendToolSucceededSessions,
      sendToolAttemptedSessions,
      pendingSendToolCalls,
      toolCallNames,
      social,
      biliJudgeCollectors,
      biliJudgeWaiters,
      sessionPromises: runtimeState.session.promises,
      pending,
      cancelPendingEntry,
      saveState,
      log,
      recordSessionHistory: (sessionId, key2, reason) => sessionHistory.record(sessionId, key2, reason),
      bumpSessionEpoch: () => { runtimeState.session.epoch++; }
    }, key, oldSessionId);
  }

  bot = new AccountBoundOneBotClient(cfg.snowluma, { log });

  mediaService = createMediaService({
    getUpscalePlugin: () => runtimeState.plugins.runtime?.upscale() ?? null,
    cfg,
    bot,
    log,
    MAX_MEDIA_COUNT,
    MAX_MEDIA_BYTES,
    MAX_MEDIA_PIXELS
  });
  replyTargetService = createReplyTargetService({
    bot,
    segmentsToText,
    resolveGroupMemberName,
    extractForwardIds,
    seenForwardIds,
    keyForKindId,
    loadContextMessages,
    STATE_DIR,
    log
  });

  // 第 4B 步 / R5-4：QQ 发送通道按 4 个领域注入（transport / policy / stickers / voice）。
  const qqSend = createQQSender({
    transport: {
      sendQueue,
      bot,
      onebotSend,
      fetchImpl: fetchOneBot,
      text,
      escapeCqText,
      splitForQQ,
      withTimeout,
      SEND_TIMEOUT_MS,
      sleep,
      randInt,
      log
    },
    policy: {
      cfg,
      redactKnownTokensOnly,
      recordSentMessage,
      planAutoAtV2,
      isFused: (key) => tokenFuse.isFused(key)
    },
    stickers: {
      syncStickerLibrary,
      findSticker: (entries, ref) => findSticker(entries, ref),
      getStickerEntries: () => stickerService.getEntries(),
      setStickerEntries: (v) => { stickerService.setEntries(v); },
      validateFetchUrl,
      markStickerUsed,
      saveStickerStoreSafe
    },
    voice: {
      getTtsPlugin: () => runtimeState.plugins.runtime?.tts?.() ?? null,
      planAutoVoice: createAutoVoicePlanner({
        getModelConfig: contextCfg,
        getRecentMessages: (key) => getSocialV2State(key).recentMessages,
        redact: redactSensitiveText,
        onAttempt: (usage) => recordPluginTokenUsage('tts', usage, { label: '自动语音读法' })
      })
    }
  });
  const sendToQQ = qqSend.sendToQQ;
  const sendBurstToQQ = qqSend.sendBurstToQQ;
  const sendMessagesV2 = qqSend.sendMessagesV2;
  const sendAsVoice = qqSend.sendAsVoice;
  const sendStickerV2 = qqSend.sendStickerV2;

  function canSendPluginGroupNotice(key) {
    return /^group:\d{5,12}$/.test(key) && isSessionAllowedInCurrentMode(key)
      && !isUsageDisabledV2(key) && !socialV2.paused
      && !shouldBlockSilentReply(key) && !tokenFuse.isFused(key);
  }

  function sendPluginGroupNotice(key, message, { expiresAt, isCurrent } = {}) {
    const text = String(message ?? '').trim();
    if (!text || text.length > 320 || !Number.isFinite(expiresAt) || typeof isCurrent !== 'function') return false;
    const maySend = () => Date.now() < expiresAt && isCurrent() && canSendPluginGroupNotice(key);
    if (!maySend()) return false;
    return sendQueue.enqueue(key, async () => {
      if (!maySend()) return false;
      await onebotSend('group', key.slice(6), text);
      return true;
    });
  }
  // 管理命令执行器（R5-4：按 config / qq / sessions / roles / join / ops 6 个领域注入）。
  const adminCommands = createAdminCommands({
    config: {
      cfg,
      configFile: path.join(ROOT, 'config.json'),
      readJsonSafe,
      atomicWriteJson,
      isAllowed: (kind, id) => allowed(kind, id, cfg),
      getOwnerQQ: () => cfg.ownerQQ
    },
    qq: {
      sendToQQ,
      getGroupList: () => bot.getGroupList({ noCache: true }),
      deleteMessage: (messageId) => bot.deleteMessage(messageId),
      getSentMessages: (key) => sentMessages.get(key) ?? [],
      withTimeout
    },
    sessions: {
      resetSession,
      getSessionId: (key) => state.sessions[key]
    },
    roles: {
      roleFor,
      hasConversationRole: (key) => !!readConversationRoles()[key],
      getRoleState: () => readRoleState(),
      writeRoleState,
      writeConversationRole,
      sanitizeRoleName,
      roleExists
    },
    join: {
      getJoinQueue: () => joinQueue,
      submitJoinDecision: (item, approve) => submitJoinDecision(item, approve)
    },
    ops: {
      log,
      notifyOwnerOfError,
      appendActivity,
      getTokenFuseStatus: () => tokenFuse.status(),
      resetTokenFuse: (key) => tokenFuse.resetKey(key, (() => { try { return tokenService.load(); } catch { return null; } })())
    }
  });



  const imageSender = createImageSender({
    imageApi,
    fetchImpl: fetchOneBot,
    cfg, imagesEnabled, imageSendAllowed, sourcesWithHint, imageStore, sourceFilterForPick,
    groupImageOpts, refreshImageLib, imageAnnotation, recordSentMessage, onebotSend,
    log, lastSentImage, imageSendTimes, sendQueue,
    live: {
      get lastFetchCorrections() { return imageFacade.lastFetchCorrections; },
      set lastFetchCorrections(value) { imageFacade.lastFetchCorrections = value; }
    }
  });

  const maybeSendWhitelistNotice = createWhitelistNotifier({ getSelfQQ: () => selfQQ, whitelistNoticeCache, onebotSend, log });
  const biliMusic = createBiliMusicDispatch({
    biliApi, getAuth: () => runtimeState.bili.auth, sendQueue, sendText: onebotSend,
    sendImage: onebotDelivery.onebotSendImageFile,
    sendVoice: onebotSendVoiceFile,
    sendFile: onebotDelivery.onebotSendAudioDownload,
    getAgentState: getSocialV2State,
    recordSent(key, message, target) {
      if (runtimeState.mode.current !== 'whale') return;
      try {
        if (target) recordAnsweredMessage(getSocialV2State(key), target);
        recordSentMessagesV2(key, [message], target);
      } catch (error) {
        log(`[B站取歌] 已发送，记录会话历史失败：${error?.message ?? error}`);
      }
    },
    getCoverPlugin: () => runtimeState.plugins.runtime?.capabilities.get('local-cover.instance') ?? null,
    isAllowed: (key) => isSessionAllowedInCurrentMode(key) && !isUsageDisabledV2(key) && !socialV2.paused
      && !shouldBlockSilentReply(key),
    isTokenFused: (key) => tokenFuse.isFused(key)
  });

  const xPostReader = createXPostReader({
    root: ROOT,
    getConfig: () => cfg,
    getMonitor: () => runtimeState.plugins.runtime?.xMonitor(),
    getContentReview: () => runtimeState.plugins.runtime?.contentReview,
    isAllowed: (key) => runtimeState.mode.current === 'whale' && isSessionAllowedInCurrentMode(key)
      && !socialV2.paused && !isUsageDisabledV2(key) && cfg.socialV2?.tools?.crawl !== false && cfg.socialV2?.crawl?.enabled !== false
  });
  const incomingStages = createIncomingStages({
    getMode: () => runtimeState.mode.current, modeAllowed, maybeSendWhitelistNotice, refreshFriendList, log,
    resolveGroupMemberName, resolveReplyInfo, extractMediaFromSegments,
    transcribeIncomingVoice, messageMediaStore, MAX_MEDIA_STORE_PER_KEY,
    isUsageDisabled: isUsageDisabledV2,
    readRoleState, adminCommands, pending, handlePendingAnswer, appendActivity, sendToQQ
  });

  async function handleIncoming(kind, id, event, cfg) {
    const context = { key: convKey(kind, id), kind, id, event, cfg };
    if (!await incomingStages.admit(context)) return;
    const parsed = await incomingStages.parse(context);
    if (!parsed) return;
    Object.assign(context, parsed);
    if (await incomingStages.divert(context)) return;
    if (await biliMusic.handleChat(context)) return;
    context.xReadRequest = xPostReader.observe({ ...context, selfId: event.self_id ?? selfQQ });
    return dispatchIncoming(context);
  }

  // R5-4：入站派发按 5 个领域注入（runtime / whale / legacySocial / delivery / format）。
  const dispatchIncoming = createIncomingDispatcher({
    runtime: {
      getMode: () => runtimeState.mode.current,
      isDshReady: () => runtimeState.mode.dshReady,
      isUsageDisabled: isUsageDisabledV2,
      api,
      ensureSession,
      deliverPrompt,
      queued,
      QUEUE_MAX,
      queuedHintAt,
      QUEUE_HINT_COOLDOWN_MS,
      enqueueForRetry,
      log
    },
    whale: {
      socialV2,
      ensureSelfCardV2,
      appendSocialV2Message,
      isAimedAtSelfV2,
      isContentRequestV2,
      getSocialV2State,
      saveSocialV2State,
      feedSlangWindow,
      handleImageFeedback,
      detectSourceRequest,
      sourceHints,
      scheduleWakeV2,
      evaluateWakeTriggerV2
    },
    legacySocial: {
      isSocialEnabled,
      appendRecentMessage,
      socialState,
      appendSummary,
      triggerActiveDurationExit,
      scheduleSocialReply,
      isDirectAddress,
      enterActive,
      buildContextBlock
    },
    delivery: {
      sendToQQ,
      notifyOwnerOfError,
      auditAndSend,
      appendActivity,
      resolveMediaList,
      withSlangContext,
      mdToPlain
    },
    format: {
      senderDisplayName,
      groupRoleOf,
      extractForwardIds,
      currentRoleHint,
      buildIncomingPrompt,
      mediaHintFor,
      DIRECTION_HINT,
      SPACE_SPLIT_HINT,
      SILENT_MARKER
    }
  });

  // 取消/拒绝一个挂起的提问或审批，并给 DSH 回执（超时、被新请求覆盖时使用）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      if (entry.kind === 'approval') {
        await withTimeout(api.respond({
          type: 'client-response',
          rpcId: entry.rpcId,
          result: { ok: true, value: { sessionId: entry.sessionId, approvalId: entry.approvalId, outcome: 'rejected' } }
        }), 5000, '取消挂起回执');
        log(`已取消挂起审批（拒绝回执）: ${entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout(api.respond({
          type: 'client-response',
          rpcId: entry.rpcId,
          result: { ok: true, value: { sessionId: entry.sessionId, answer: { answers: [] } } }
        }), 5000, '取消挂起回执');
        log(`已取消挂起提问（空答案回执）: ${entry.rpcId}`);
      }
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  // 回答挂起的提问/审批
  async function handlePendingAnswer(p, answerText, key, isOwner = false) {
    if (p.kind === 'question') {
      const answers = [];
      for (const q of p.questions) {
        const opts = q.options ?? [];
        const hit = opts.find((o) => o.label.trim().toLowerCase() === answerText.trim().toLowerCase());
        if (hit) answers.push({ id: q.id, selected: [hit.label] });
        else answers.push({ id: q.id, selected: [], custom: answerText });
      }
      try {
        const receipt = await api.respond({
          type: 'client-response',
          rpcId: p.rpcId,
          result: { ok: true, value: { sessionId: p.sessionId, answer: { answers } } }
        });
        log(`已回答提问 (${key}):`, receipt);
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答问题失败（保留挂起以便重试）:', error.message);
        // 报错不进群，只私聊管理员（挂起保留，群友可再回一次）。
        notifyOwnerOfError(key, '回答 agent 提问回执失败', error.message, { 说明: '挂起已保留，可再回复一次' });
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          type: 'client-response',
          rpcId: p.rpcId,
          result: { ok: true, value: { sessionId: p.sessionId, approvalId: p.approvalId, outcome } }
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        // 报错不进群，只私聊管理员（挂起保留，可再回复一次）。
        notifyOwnerOfError(key, '审批回执提交失败', error.message, { 说明: '挂起已保留，可再回复「通过」或「拒绝」', 决定: outcome });
      }
      return;
    }
  }

  // 鲸语拍一拍（notify/poke）事件处理：写入消息流并按需唤醒。
  async function handlePokeNotice(event) {
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id ?? selfQQ;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    const senderIsSelf = !!(senderId && selfId != null && String(senderId) === String(selfId));
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id);
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id);
    }
    if (!modeAllowed(key, kind, id, cfg, runtimeState.mode.current)) return;
    if (runtimeState.mode.current !== 'whale') {
      if (!senderIsSelf) appendActivity(`${key} 收到拍一拍事件（非 whale，仅记录）：${senderId} -> ${targetId}`);
      return;
    }
    const { action, suffix } = extractPokeDetails(event);
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    let targetName = targetId;
    if (kind === 'group' && targetId && !targetIsSelf) {
      try {
        targetName = await resolveGroupMemberName(Number(id), targetId) || targetId;
      } catch {}
    }
    // 自己发出的拍一拍回显（含对方自定义 action/suffix）：写入/升级 recentMessages 并通知等待中的 qq_send_poke，
    // 但绝不入未读、绝不唤醒，避免自唤醒或把自拍当成群友事件。
    if (senderIsSelf) {
      const msg = appendSocialV2Poke(key, {
        sender: '我',
        userId: senderId || null,
        targetId: targetId || (kind === 'private' ? id : null),
        targetName: kind === 'private' ? '对方' : targetName,
        targetIsSelf,
        isSelf: true,
        isOwner: true,
        groupId: groupId != null ? String(groupId) : null,
        action,
        suffix
      });
      notifySelfPokeEcho(key, targetId || id, msg);
      appendActivity(`${key} 拍一拍回显：${msg.text.slice(0, 80)}`);
      return;
    }
    let sender = senderId;
    if (kind === 'group' && senderId) {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId) || senderId;
      } catch {}
    }
    const isOwner = String(senderId) === String(cfg.ownerQQ ?? '');
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetName,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action,
      suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (runtimeState.mode.current !== 'whale') return;
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (st.wakeConfig?.triggers?.poke) {
      // 区分「拍你」和「拍别人」：
      // 原来一律用 'poke'，提示词又写「可能拍你，也可能拍别人」，于是模型多半判断
      // "跟我无关"就不回 —— 群里感受就是「戳它有时候不理」。拍自己时用独立原因，
      // 提示词里给出明确指令（必须回应），优先级也高于普通拍一拍。
      // replyGate 直呼三态：pokeSelf=off 时连唤醒都不发；may 仍唤醒，由提示词交给模型判断。
      if (targetIsSelf && directModeOf(cfg, 'pokeSelf') === 'off') return;
      scheduleWakeV2(key, targetIsSelf ? 'pokeSelf' : 'poke');
    }
  }

  async function registerPending(key, entry) {
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新挂起请求覆盖旧请求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`挂起请求超时 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        // 超时属系统侧异常（报错不进群）；只通知管理员。群友侧表现为这条提问自然过期。
        notifyOwnerOfError(key, '等待回答超时，已取消挂起请求', `等待 ${Math.round((cfg.questionTimeoutMs || 0) / 1000)} 秒无人回答`, {
          请求类型: entry.kind === 'approval' ? '审批' : '提问'
        });
      }
    }, cfg.questionTimeoutMs);
    entry.timer = timer;
    pending.set(key, entry);
  }

  // 第 4C 步：DSH 事件分派、回合收尾和断流恢复由独立模块处理。
  const { pumpMux } = createDshEventPump({
    // R4.7-5：8 个领域接口（不再向 pump 平铺 70 项）。
    runtime: {
      api, reverse, collectors, currentTurnBySession, v2TurnStartAt,
      sendToolSucceededSessions, sendToolAttemptedSessions, pendingSendToolCalls, toolCallNames,
      biliJudgeWaiters, biliJudgeCollectors, learnerSessions, learnerCollectors, learnerWaiters,
      getSlangLearnerSessionId: () => slangService.getLearnerSessionId(),
      getMode: () => runtimeState.mode.current,
      getRoleName: (key) => roleFor(key) || "",
      activeWaits
    },
    social: {
      social, getSocialV2State, defaultWakeConfigV2, saveSocialV2State,
      pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount,
      clearAllPendingWakeLeases, armPendingWakeLease, disarmPendingWakeLease, ensureWakeableV2,
      autoWrapAfterReply, deliverPrompt, buildWakeReminderPromptV2, wakePriorityV2,
      pendingWakeSnapshotFromJournalV2, scheduleWakeV2,
      isSocialEnabled, socialState, shouldBlockSilentReply, planSocialTimeline,
      sendBurstToQQ, sendToQQ, registerPending, appendActivity,
      ingestCompanionTurn: ({ key, assistantText }) => {
        const st = getSocialV2State(key);
        return companionMemory.ingestTurn({
          key,
          assistantText,
          latestSeq: Number(st?.lastUnreadSeq) || 0,
          messages: [...(st?.unread || []), ...(st?.recentMessages || [])]
        });
      }
    },
    context: {
      contextRecovery, recordSessionProcessed: (key) => sessionGap.markProcessed(key),
      contextCfg, STATE_DIR, appendCompaction, contextMetrics, redactSensitiveText,
      sessionContextTokens, rotateContextIfNeeded
    },
    metrics: {
      recordTokenUsage: (sessionId, usage) => tokenFuse.recordUsage(sessionId, usage),
      turnMetrics
    },
    tools: { sanitizeToolArgs, appendToolLog, isSendToolName },
    access: { KNOWN_AGENT_TOKENS, shouldAuditKey, SENSITIVE_RE, isSilentMarker, SILENT_MARKER },
    config: { cfg, SILENT_TURN_TIMEOUT_MS },
    lifecycle: { handleUpstreamError, notifyOwnerOfError, log, sleep }
  });

  // QQ 侧（SnowLuma OneBot WebSocket 客户端）


  bot.onPrivateMessage(async (event) => {
    if (event.post_type === 'message_sent' || (event.user_id != null && String(event.user_id) === String(event.self_id ?? selfQQ))) return;
    try { await handleIncoming('private', event.user_id, event, cfg); } catch (error) { log('处理私聊消息出错:', error?.message ?? error); }
  });
  bot.onGroupMessage(async (event) => {
    const ownId = String(event.self_id ?? selfQQ);
    if (event.post_type === 'message_sent' || [event.sender?.user_id, event.user_id].some((uid) => uid != null && String(uid) === ownId)) return;
    try { await handleIncoming('group', event.group_id, event, cfg); } catch (error) { log('处理群消息出错:', error?.message ?? error); }
  });
  registerPokeEchoSource(true);
  bot.onNotice('notify', async (event) => {
    try { await handlePokeNotice(event); } catch (error) { log('处理拍一拍事件出错:', error?.message ?? error); }
  });

  // ── 加好友 / 入群邀请：通知管理员并等人工裁决 ───────────────────────────
  //
  // 用户要求（2026-10-20）：「当 bot 账号被请求加好友或者拉进群的时候通知管理员
  // 并且询问同意或拒绝」。
  //
  // OneBot 的请求事件（`post_type: 'request'`）：
  //   - 加好友：request_type='friend'，带 user_id / comment / flag
  //   - 群邀请：request_type='group'，sub_type='invite'，带 group_id / user_id / flag
  //     （还有 sub_type='add' 的"主动申请入群"，QQ 上少见，一并处理）
  //
  // 默认**不自动同意**：这两件事都在扩张攻击面——好友能私聊它、群能让它出现在
  // 陌生人面前。没人处理就超时拒绝（fail-closed）。
  const joinRequestService = createJoinRequestService({
    cfg,
    file: JOIN_REQUESTS_FILE,
    ttlMs: Math.max(30 * 1000, Number(cfg.socialV2?.joinRequest?.ttlMs) || JOIN_TTL_MS),
    getSelfQQ: () => selfQQ,
    setFriendAddRequest: (...args) => bot.setFriendAddRequest(...args),
    setGroupAddRequest: (...args) => bot.setGroupAddRequest(...args),
    getGroupMemberInfo: (...args) => bot.getGroupMemberInfo(...args),
    getStrangerInfo: (id) => bot.getStrangerInfo?.(id) ?? null,
    getGroupInfo: (id) => bot.getGroupInfo?.(id) ?? null,
    sendToQQ: (...args) => sendToQQ(...args),
    appendActivity,
    withTimeout,
    log
  });
  const joinQueue = joinRequestService.queue;
  async function isBotInGroupV2(groupId) { return joinRequestService.isBotInGroup(groupId); }
  async function submitJoinDecision(item, approve, reason = '') { return joinRequestService.submitDecision(item, approve, reason); }
  async function notifyJoinRequest(n, item) { return joinRequestService.notify(n, item); }
  async function handleJoinRequest(event) { return joinRequestService.handle(event); }

  bot.onRequest(async (event) => {
    try { await handleJoinRequest(event); } catch (error) { log(`处理加入请求出错：${error?.message ?? error}`); }
  });

  // 机器人自己被拉进群：QQ 可能已经替我们同意了邀请（实测 2026-10-22，
  // 入群通知与群邀请事件同一秒到达）。队列里那条邀请随即作废——
  // 不清掉的话管理员照着通知回 /yes，只会得到 "matching group request not found"。
  // 与 onRequest 的处理顺序无关，所以入队前检查 + 这里兜底两条路径都要有。
  bot.onNotice('group_increase', async (event) => {
    try {
      if (event?.user_id == null || event?.self_id == null) return;
      if (String(event.user_id) !== String(event.self_id)) return;
      const gid = Number(event.group_id) || 0;
      if (!gid) return;
      const removed = joinQueue.takeWhere((it) => it.requestType === 'group'
        && Number(it.groupId) === gid
        && (it.subType === 'invite' || !it.subType));
      if (!removed.length) return;
      log(`[加入请求] 机器人已加入 ${gid}，作废待决邀请 ${removed.map((it) => `#${it.n}`).join('、')}`);
      const owner = String(cfg.ownerQQ ?? '').trim();
      if (owner) {
        sendToQQ(`private:${owner}`,
          `${removed.map((it) => `#${it.n}`).join('、')} 的入群邀请已由 QQ 自动同意（机器人已在群里），无需再裁决。`).catch(() => {});
      }
    } catch (error) {
      log(`处理入群通知出错：${error?.message ?? error}`);
    }
  });

  // 启动时补拒绝：重启前就在排队、但已经超时的请求。
  //
  // 为什么必须单独处理（2026-10-20 实测）：`createJoinQueue` 会在 load 时丢掉过期项，
  // 如果不管它们，那些请求就从队列里消失、却**从未向 QQ 提交过拒绝**——
  // 申请人一直挂着等，日志里也什么都没有。这里把它们捞出来补发拒绝。
  // 延后几秒执行：此时 bot 可能还没连上，太早调用会失败。
  taskService.define('joinRequestStartup', {
    kind: 'timeout',
    delayMs: 15000,
    run: () => {
      try {
        const stale = joinQueue.takeExpiredAtStartup();
        if (!stale.length) return;
        for (const it of stale) {
          void submitJoinDecision(it, false, '超时未处理').catch(() => {});
        }
        log(`[加入请求] 启动时发现 ${stale.length} 条已超时的旧请求，已补发拒绝`);
      } catch (error) {
        log(`[加入请求] 补拒绝旧请求出错：${error?.message ?? error}`);
      }
    }
  });
  taskService.start('joinRequestStartup');

  // 定时清理超时请求并自动拒绝（fail-closed）。
  // 不能只在"下一条请求到来时"才清：那样最后一条会一直挂着。
  taskService.define('joinRequestSweep', {
    everyMs: 30 * 1000,
    run: () => {
      try {
        const expired = joinQueue.pruneExpired();
        if (!expired.length) return;
        for (const it of expired) {
          void submitJoinDecision(it, false, '超时未处理').catch(() => {});
        }
        log(`[加入请求] ${expired.length} 条超时未处理，已自动拒绝`);
        const owner = String(cfg.ownerQQ ?? '').trim();
        if (owner) {
          sendToQQ(`private:${owner}`,
            `有 ${expired.length} 条好友/入群请求超时未处理，已自动拒绝。`).catch(() => {});
        }
      } catch (error) {
        log(`[加入请求] 超时清理出错：${error?.message ?? error}`);
      }
    }
  });
  taskService.start('joinRequestSweep');

  // 上下文持久化（Phase 1）：启动 90 秒后补扫一次（把积压的最近消息总结成 episode），
  // 之后每 5 分钟扫一次。串行执行、失败只记日志，不影响消息收发。
  log('[上下文] 扫描定时器已启动（首次 90s，之后每 5 分钟）');
  taskService.define('contextSweep', {
    everyMs: 5 * 60 * 1000,
    initialDelayMs: 90 * 1000,
    run: () => contextSweep()
  });
  taskService.start('contextSweep');

  taskService.define('slangExtraction', { everyMs: 5000, run: sweepSlangExtraction });
  taskService.start('slangExtraction');

  // 群名/昵称独立刷新：context-status 30 秒轮询只读缓存，不会每次都打 OneBot。
  taskService.define('contextNames', {
    everyMs: 5 * 60 * 1000,
    initialDelayMs: 10 * 1000,
    run: () => refreshContextNames(true)
  });
  taskService.start('contextNames');

  bot.on('open', () => log(`SnowLuma 已连接：${cfg.snowluma.wsUrl}`));
  bot.on('close', (info) => log(`SnowLuma 连接断开（code=${info?.code ?? '?'}），重连中…`));
  bot.on('error', (error) => log('SnowLuma 错误:', error));

  await bot.connect();
  // 读取机器人昵称（用于社交模式"被提到"识别）与自身 QQ（用于好友列表剔除自己）
  try {
    const login = await bot.getLoginInfo();
    if (login?.nickname) {
      selfDisplayName = String(login.nickname);
      selfNickname = selfDisplayName.toLowerCase();
      log(`机器人昵称: ${login.nickname}`);
    }
    if (login?.user_id != null) selfQQ = String(login.user_id);
  } catch {}
  log('桥接已启动。按 Ctrl+C 退出。');
  // 自重启时在**这里**再打一次启动完成标记（带着 PID 与来源）：
  // 前面那条"由控制台重启拉起"打在 connectDSH 之前，只说明进程起来了，
  // 不说明服务已经可用——排查时容易把"刚拉起"误读成"已就绪"。
  if (process.env.QQB_RESTARTED_BY) {
    log(`桥接已就绪（控制台自重启，PID ${process.pid}）`);
  }
  const biliBootstrap = createBiliBootstrap({
    biliApi,
    cfg,
    root: ROOT,
    log,
    scheduleBiliBrowse,
    setBiliMem: (v) => { runtimeState.bili.mem = v; },
    setBiliAuth: (v) => { runtimeState.bili.auth = v; },
    setAsrEngine: (v) => { runtimeState.engines.asr = v; }
  });


  // ── 插件运行时（R3-4）：核心只装配运行时，不直接创建宿主 ──────────────
  // 启动细节收在 bridge/plugin-startup.js；bridge 仍持有 runtimeState.plugins.runtime 与 runtimeState.engines.tts。
  const pluginStartup = await startBridgePlugins({
    root: ROOT,
    log,
    getConfig: () => cfg,
    setConfig: writeConfigPath,
    services: {
      social: { getState: getSocialV2State, save: saveSocialV2State },
      send: { voiceFile: onebotSendVoiceFile, groupNotice: sendPluginGroupNotice },
      activity: appendActivity,
      tokenUsage: { record: recordPluginTokenUsage }
    },
    loadPixivAuth,
    pixivAuthFile,
    setPixivCookie,
    startSentSweep,
    biliBootstrap,
    stickerService,
    stickerApi,
    stickerFile: STICKER_FILE,
    loadSlang,
    slangFile: SLANG_FILE,
    onRuntime: (runtime) => {
      runtimeState.plugins.runtime = runtime;
      pluginRuntimeForShutdown = runtime;
    }
  });
  runtimeState.plugins.runtime = pluginStartup.runtime;
  pluginRuntimeForShutdown = runtimeState.plugins.runtime;
  runtimeState.engines.tts = pluginStartup.ttsEngine;
  if (Array.isArray(pluginStartup.slangEntries)) runtimeState.slang.entries = pluginStartup.slangEntries;
  // 启动后的后台预热：Token 统计、表情库、好友列表。
  startBridgeBackgroundTasks({
    cfg,
    log,
    startTokenUsageScheduler,
    syncStickerLibrary,
    refreshFriendList,
    taskService,
    friendListTtlMs: FRIEND_LIST_TTL_MS
  });

  // ── X（Twitter）按需拉取 ────────────────────────────────────────────────
  // 实现已迁到 plugins/x-posts/（R4.5-3）：插件构造 XMonitor 并暴露能力；
  // 插件缺席时 xMonitor 为 null，控制台相关端点回 503（P0 关闭时根本走不到）。
  const xMonitor = runtimeState.plugins.runtime?.xMonitor?.() ?? null;

  startDshWatch();
  startBridgeConsole({
    config: {
      ACTIVITY_LOG,
      DEFAULT_AUTO_AT,
      FEEDBACK_FILE,
      FORCE_WRAPUP_HINT,
      KNOWN_AGENT_TOKENS,
      MAX_MEDIA_BYTES,
      MAX_MEDIA_PIXELS,
      ROOT,
      SLANG_STATUS,
      SOCIAL_V2_FILE,
      STATE_DIR,
      STICKER_CACHE_DIR,
      TOOL_LOG_FILE,
      WAIT_QUIET_CAP_MS,
      WAIT_TURN_MAX_COUNT,
      WAIT_TURN_MAX_MS,
      WAIT_WINDOW_MAX,
      WAIT_WINDOW_MS,
      atomicWriteJson,
      atomicWriteText,
      cfg,
      crypto,
      fs,
      http,
      log,
      path,
      readJsonSafe,
      readActivityTail,
      readConversationRoles,
      readRoleState,
      writeRoleState,
      writeConversationRole,
      listRoles,
      roleExists,
      roleFor,
      sanitizeRoleName,
      currentRoleHint,
      currentRoleHintV2,
      sleep,
      text,
      allowSlangSubmit,
      readToolLog,
      readFeedbackEntries,
      applyPixivAuth,
    },
    sessions: {
      activeWaits,
      allowed,
      biliBrowseState,
      biliInfoCache,
      collectors,
      contextMetrics,
      feedbackTimes,
      gitHubShotTimes,
      imageSendTimes,
      lastSentImage,
      markReadCalledKeys,
      messageMediaStore,
      pending,
      pendingSendToolCalls,
      pendingWakeKeys,
      promptQueues,
      queued,
      queuedHintAt,
      reverse,
      seenForwardIds,
      sendToolSucceededSessions,
      sessionPromises: runtimeState.session.promises,
      slangExtractionCooldowns,
      slangResearchingIds,
      slangSubmitTimes,
      slangWindows,
      socialV2,
      state,
      toolCallNames,
      v2TurnStartAt,
      waitTurnStats,
      waitTurnTotals,
      wakeConfigMissCount,
      wakeConfigUpdatedKeys,
      canonicalV2Key,
      saveState,
    },
    messaging: {
      api,
      bot,
      escapeCqText,
      findCjkSpaceWarning,
      findSplitBoundaryWarning,
      normalizeMessagesInput,
      recordSentMessage,
      recordSentMessagesV2,
      redactKnownTokensOnly,
      resolveGroupMemberName,
      resolvePokeTarget,
      resolveReplyTargetV2,
      sendMessagesV2,
      sendToQQ,
      stripLeadingMetaMarker,
      stripLeadingMetaMarkers,
      unquoteJsonString,
      formatForwardResponse,
      resolveReplyInfo,
      isOwnerTurn,
      isSymbolicPokeRef,
      isSymbolicReplyRef,
      looksLikeUnfinished,
    },
    social: {
      cleanupSocialForModeChange,
      clearAllPendingWakeLeases,
      clearAllSocialV2Timers,
      clearSocialV2Timers,
      cancelAllSocialTimers,
      cancelPendingEntry,
      cancelReplyCheckV2,
      cancelSocialTimers,
      computeGapsV2,
      computeWakeSafetyV2,
      deliverPrompt,
      drainAllPromptQueues,
      drainPromptQueue,
      ensureSession,
      ensureWakeableV2,
      enterActive,
      findCallersV2,
      flushSummaries,
      formatParticipationV2,
      formatSummary,
      getSocialV2State,
      isConversationBusyV2,
      isSleepingConfigV2,
      leaveActive,
      modeAllowed,
      normalizeOwnerQQ,
      normalizePrivateMode,
      normalizeSpeakerIdsV2,
      preSleepWaitBlockedV2,
      refreshAllDefaultWakeConfigsV2,
      saveSocialV2State,
      scheduleProactiveCheckV2,
      scheduleReplyCheckV2,
      sendWakePromptV2,
      setupSleepTimerV2,
      shouldBlockSilentReply,
      social,
      suggestQuietMsV2,
      isSessionAllowedInCurrentMode,
    },
    media: {
      archiveImage,
      collectCacheItems,
      collectStickerV2,
      crawlAigengtu,
      crawlUrl,
      readXPost: xPostReader.read,
      deleteStickerV2,
      emojiCatalogIds,
      emojiReactGate,
      extractGitHubUrl,
      fetchMediaData,
      fetchVideoInfo,
      findMessageMediaAsync,
      findMessageMediaForUpscale,
      getImageDimensions,
      getStickerImageData,
      groupActivityScore,
      imagesEnabled,
      imagePreflightV2,
      imageSendAllowed,
      imageStore,
      isAigengtuUrl,
      onebotSendImageFile,
      onebotSendVideoFile,
      onebotSendVoiceFile,
      purgeCache,
      refreshImageLib,
      rememberBiliInfo,
      renderFeatureMenu,
      resolveBiliId,
      reverseSearcher,
      runBiliBrowse,
      safeFetchBuffer,
      saveStickerImage,
      scheduleBiliBrowse,
      screenshotGitHubRepo,
      searchVideos,
      sendImageV2,
      sendStickerV2,
      setEmojiLike,
      setStickerRemarkV2,
      applyStickerNoteV2,
      sniffImageMime,
      sourcePageOf,
      stickerCacheOpts: () => stickerService.cacheOpts(),
      stickerEnabled,
      summarizeCache,
      syncStickerLibrary,
      ttsNum,
      ttsSpeechParams,
      validateEmojiId,
      watchVideo,
      handleBiliMusic: biliMusic.handleAgent,
      writeStickerCacheImage,
      formatStickerList,
      mimeFromBuffer,
      mimeFromUrl,
      joinQueue,
      buildStickerContext,
      buildStickerStrategyHint,
      normalizeSourceFilter,
      parseGitHubUrl,
      searchGroupFiles,
      summarizeGroupFiles,
    },
    context: {
      appendMemoryV2,
      backfillLongTermMemory,
      buildSlangContext,
      clearRecallIndex,
      confirmedSlangListV2,
      contextCfg,
      contextDir,
      contextDisplayName,
      contextStats,
      countContextPendingV2,
      createSlangEntry,
      formatMemoryV2,
      getRecallIndexV2,
      invalidateSlangLearnerSession,
      journalCoverage,
      journalStats,
      loadEpisodes,
      loadLongTermMemory,
      longTermStats,
      makeEpisodeNow,
      mergeEvidence,
      publicSlangEntry,
      queueSlangTask,
      readBacklogHistory,
      readRecallAudit,
      recallAuditStats,
      refreshContextNames,
      runSlangExtraction,
      runSlangResearch,
      saveSlangStore,
      searchMemory,
      sessionFileBytes,
      buildTokenReport,
      pruneTokenReportCache,
      refreshTokenUsage,
      renderTokenReport,
      summarizeTokenReport,
      loadTokenUsage,
    },
    plugins: {
      pluginHost: runtimeState.plugins.runtime?.host ?? null,
      taskService,
      xMonitor,
    },
    operations: {
      loadOrCreateConsoleToken: () => loadOrCreateConsoleToken(STATE_DIR),
      releaseLock,
      unwrap,
      notifyOwnerOfError,
      appendActivity,
      appendFeedbackEntry,
      refreshFriendList,
      live: {
        // T5：Token 效率指标（控制台 14 Token 卡读取）；按日审阅必须把 day 透传给 stats。
        turnMetrics: (opts) => turnMetrics.stats(opts),
        decisionGateStats: () => decisionGate.snapshot(),
        get asrEngine() { return runtimeState.engines.asr; },
        set asrEngine(value) { runtimeState.engines.asr = value; },
        get biliAuth() { return runtimeState.bili.auth; },
        set biliAuth(value) { runtimeState.bili.auth = value; },
        get biliBrowsing() { return runtimeState.bili.browsing; },
        set biliBrowsing(value) { runtimeState.bili.browsing = value; },
        get biliMem() { return runtimeState.bili.mem; },
        set biliMem(value) { runtimeState.bili.mem = value; },
        get biliNextDelay() { return runtimeState.bili.nextDelay; },
        set biliNextDelay(value) { runtimeState.bili.nextDelay = value; },
        get biliScheduledAt() { return runtimeState.bili.scheduledAt; },
        set biliScheduledAt(value) { runtimeState.bili.scheduledAt = value; },
        get biliTimer() { return runtimeState.bili.timer; },
        set biliTimer(value) { runtimeState.bili.timer = value; },
        get contextNameCache() { return runtimeState.context.nameCache; },
        set contextNameCache(value) { runtimeState.context.nameCache = value; },
        get currentMode() { return runtimeState.mode.current; },
        set currentMode(value) { runtimeState.mode.current = value; },
        get dshReady() { return runtimeState.mode.dshReady; },
        set dshReady(value) { runtimeState.mode.dshReady = value; },
        get friendIds() { return runtimeState.access.friendIds; },
        set friendIds(value) { runtimeState.access.friendIds = value; },
        get imageFetchedAt() { return imageFacade.imageFetchedAt; },
        set imageFetchedAt(value) { imageFacade.imageFetchedAt = value; },
        get imageFetching() { return imageFacade.imageFetching; },
        set imageFetching(value) { imageFacade.imageFetching = value; },
        get lastBiliBrowseAt() { return runtimeState.bili.lastBrowseAt; },
        set lastBiliBrowseAt(value) { runtimeState.bili.lastBrowseAt = value; },
        get lastBiliSearchKeyword() { return runtimeState.bili.lastSearchKeyword; },
        set lastBiliSearchKeyword(value) { runtimeState.bili.lastSearchKeyword = value; },
        get lastBiliShareAt() { return runtimeState.bili.lastShareAt; },
        set lastBiliShareAt(value) { runtimeState.bili.lastShareAt = value; },
        get lastBiliWatch() { return runtimeState.bili.lastWatch; },
        set lastBiliWatch(value) { runtimeState.bili.lastWatch = value; },
        get lastForcedAgentStickerSync() { return stickerService.lastForcedAgentStickerSync; },
        set lastForcedAgentStickerSync(value) { stickerService.lastForcedAgentStickerSync = value; },
        get lastMode() { return runtimeState.mode.last; },
        set lastMode(value) { runtimeState.mode.last = value; },
        get pickPathBusy() { return runtimeState.ui.pickPathBusy; },
        set pickPathBusy(value) { runtimeState.ui.pickPathBusy = value; },
        get slangEntries() { return runtimeState.slang.entries; },
        set slangEntries(value) { runtimeState.slang.entries = value; },
        get stickerEntries() { return stickerService.getEntries(); },
        set stickerEntries(value) { stickerService.setEntries(value); },
        get stickerSyncedAt() { return stickerService.syncedAt; },
        set stickerSyncedAt(value) { stickerService.syncedAt = value; },
        get tokenUsage() { return tokenService.get(); },
        set tokenUsage(value) { tokenService.set(value); },
        get ttsEngine() { return runtimeState.engines.tts; },
        set ttsEngine(value) { runtimeState.engines.tts = value; }
      },
      ops: {
        clearSessionTracking, clearAllSessionTracking,
        recordSessionHistory: (sessionId, key, reason) => sessionHistory.record(sessionId, key, reason),
        tokenFuseStatus: () => tokenFuse.status(),
        resetTokenFuse: (key) => tokenFuse.resetKey(key, (() => { try { return tokenService.load(); } catch { return null; } })()),
        isTokenFused: (key) => tokenFuse.isFused(key),
        checkDsh: () => dshWatch.checkDsh(),
        bumpSessionEpoch() { runtimeState.session.epoch++; }
      },
    },
  });

  await pumpMux();
}

process.on('SIGINT', () => {
  log('退出中…');
  try { taskService.stopAll(); } catch {}
  try { pluginRuntimeForShutdown?.stop(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  try { taskService.stopAll(); } catch {}
  try { pluginRuntimeForShutdown?.stop(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => log('未处理异常:', error?.message ?? error));
// 崩溃前留痕：桥接由隐藏窗口启动，stderr 无人接收，进程一死什么痕迹都没有
// （实测 2026-09-26 00:54 一次计划外重启，死因无法追查）。先记日志再按守护模式退出，
// 让 start.bat 的守护循环 5 秒后拉起新实例。
process.on('uncaughtException', (error) => {
  try { log('💥 未捕获异常，进程即将退出:', error?.stack ?? error?.message ?? error); } catch {}
  setTimeout(() => process.exit(1), 500);
});
process.on('exit', () => releaseLock());

main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});
