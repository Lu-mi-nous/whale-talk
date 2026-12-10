// 唤醒提示构建（第 4A 步：从 bridge.js 抽出的编排层）。
//
// 这里不做状态读写：角色卡、会话状态、记忆包、表情候选、点单判定、检索结果
// 全部由 bridge 注入。目标是把“唤醒提示长什么样”集中在一个文件里，
// 后续调 prompt 不用再翻 bridge 主流程。
import { formatAddressFacts, formatMessageTimeTag, formatRelativeAge, identityTagOf, mentionedIdsOf } from './message-format.js';
import { quotedForwardIdsOf } from '../forward.js';
import { directModeOf, directMaxAgeMsOf } from './reply-gate.js';
import { formatCustomPokeClause } from '../poke-text.js';
import { REACTION_EMOJIS } from '../emoji-react.js';
import { TTS_DEFAULT_PROBABILITY } from '../tts.js';
import {
  WAKE_PROMPT_DOMAINS,
  normalizeDomainDeps,
  assertDomainContract,
  flattenDomains
} from './factory-domains.js';

/**
 * 拼装未读中「拍你」事件的状态片段（最多最近 3 条，附 QQ 号与身份前缀）。
 * R5-4/R5-5 导出纯函数供单元测试直接 import，不再用 new Function 从源码截取。
 */
export function buildPokeSelfStatusBits(unread) {
  const pokeSelfs = (Array.isArray(unread) ? unread : [])
    .filter((m) => m && !m.isSelf && m.poke?.targetIsSelf)
    .slice(-3);
  if (!pokeSelfs.length) return [];
  const who = pokeSelfs
    .map((m) => {
      const uid = m.userId != null && /^[1-9]\d*$/.test(String(m.userId)) ? ` QQ=${m.userId}` : '';
      const custom = formatCustomPokeClause({ action: m.poke?.action, suffix: m.poke?.suffix });
      return `${identityTagOf(m)}${String(m.sender || '某人')}${uid}${custom ? `：${custom}` : ''}`;
    })
    .join('、');
  return [
    `有人戳了你（${who}）——这是冲你来的。回拍就把上面 QQ= 后面的数字原样传给 targetUserId，`
    + `或者直接传 targetUserId="latest"（桥接会解析成最近戳你的人）；不要用记忆里别的号。`
    + `不想回拍就回一句话`
  ];
}

const MENU_INTENT_RE = /(你会什|你会啥|能干嘛|有什么功能|功能声明|功能菜单|功能介绍|会干嘛|会做什么|支持什么功能)/i;
const TOKEN_HINT_RE = /(token|用量|算力|白饭|消耗|账单|烧了多少|回合效率|缓存命中|未缓存)/i;
const VOICE_INTENT_RE = /(语音|说句|听听|声音|念一|读一|讲两句|开口|voice|tts)/i;
const MAX_INLINE_UNREAD = 8;
const MAX_INLINE_UNREAD_CHARS = 240;
const MAX_INLINE_CONTEXT = 2;
const MAX_INLINE_CONTEXT_CHARS = 120;
const ADDRESS_CONTEXT_WINDOW_MS = 5 * 60 * 1000;
const QUOTED_SELF_CONTEXT_WINDOW_MS = 10 * 60 * 1000;
const MEDIA_CONTEXT_WINDOW_MS = 60 * 1000;
const QUOTED_EXCERPT_RE = /^\[引用 [^：\]]+：([^\]]+)\]/;
const SELF_MEDIA_PLACEHOLDER_RE = /^\[(?:表情包|表情|图片|语音)(?:[:：].*)?\]$/;
const MAX_MY_RECENT_TEXT = 5;
const MAX_MY_RECENT_MEDIA = 2;
const MEDIA_PLACEHOLDER = /\[(?:图片|表情\d*)\]/;
const MAX_INLINE_FACE_NAMES = 4;
const INLINE_FACE_NAMES = new Map(REACTION_EMOJIS.map(({ id, name }) => [id, name]));
const MEMORY_REFRESH_TURNS = 8;
const SESSION_CACHE_MAX = 200;

function unreadMatches(unread, re) {
  const list = Array.isArray(unread) ? unread : [];
  for (const m of list.slice(-8)) {
    if (!m || m.isSelf) continue;
    const t = String(m.plain ?? m.text ?? '').trim();
    if (t && re.test(t)) return true;
  }
  return false;
}

function clipUnreadText(raw, maxChars = MAX_INLINE_UNREAD_CHARS) {
  const t = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= maxChars) return t;
  const head = Math.floor(maxChars * 0.5);
  const tail = maxChars - head - 1;
  return `${t.slice(0, head)}…${t.slice(-tail)}`;
}

function inlineMessageBody(message, maxChars) {
  const preview = String(message.text || message.plain || '');
  const body = String(message.plain ?? '');
  if (maxChars < 32 || message.replyToMessageId == null || !body || preview === body) {
    return clipUnreadText(preview, maxChars);
  }
  // 引用预览过长时，时间线可能已截掉当前消息的正文。plain 始终保留当前说话人的文本。
  const quotedPreview = preview.endsWith(body) ? preview.slice(0, -body.length) : preview;
  const quote = clipUnreadText(quotedPreview, Math.floor(maxChars / 2));
  const separator = '｜正文 ';
  return quote + separator + clipUnreadText(body, maxChars - quote.length - separator.length);
}

function timelineRef(message) {
  if (message.seq != null) return `seq:${message.seq}`;
  if (message.messageId != null) return `id:${message.messageId}`;
  return message;
}

function hasExplicitAddress(message) {
  return message.atSelf || message.quoteTargetIsSelf || message.replyToMessageId != null
    || mentionedIdsOf(message).length > 0;
}

/** 只沿原消息的位置向前找，连续几条同一人发的短句和表情可以共用前文。 */
function precedingAddressContext(message, recent) {
  const ref = timelineRef(message);
  const index = recent.findIndex((m) => m && timelineRef(m) === ref);
  if (index < 1) return null;
  const senderId = String(message.userId ?? '');
  const previous = recent.slice(0, index).findLast((m) => m && !m.poke && (
    m.isSelf || !senderId || String(m.userId ?? '') !== senderId || hasExplicitAddress(m)
  ));
  const gap = Number(message.time) - Number(previous?.time);
  return gap > ADDRESS_CONTEXT_WINDOW_MS ? null : previous;
}

function currentBody(message) {
  return String(message.plain ?? message.text ?? '');
}

function hasMessageMedia(message) {
  return message.hasMedia === true || (Array.isArray(message.media) && message.media.length > 0)
    || MEDIA_PLACEHOLDER.test(currentBody(message));
}

/** 只标注当前消息里有真实媒体记录的内置表情，供模型结合上下文理解语气。 */
function inlineFaceTag(media) {
  const names = new Set();
  for (const part of Array.isArray(media) ? media : []) {
    if (part?.kind !== 'face') continue;
    const name = INLINE_FACE_NAMES.get(String(part.faceId ?? ''));
    if (name) names.add(name);
    if (names.size === MAX_INLINE_FACE_NAMES) break;
  }
  return names.size ? ` ［内置表情 ${[...names].join('、')}］` : '';
}

function textAlongsideMedia(message) {
  return currentBody(message).replace(/\[(?:图片|表情\d*)\]/g, '').trim();
}

/** 单发的媒体可接同一人刚才的文字。跨发件人、跨引用或超时就停止。 */
function precedingMediaText(message, recent) {
  const senderId = String(message.userId ?? '');
  if (!senderId || message.replyToMessageId != null || !hasMessageMedia(message) || textAlongsideMedia(message)) return null;
  const ref = timelineRef(message);
  const index = recent.findIndex((m) => m && timelineRef(m) === ref);
  for (let i = index - 1; i >= 0; i--) {
    const previous = recent[i];
    if (!previous || previous.isSelf || previous.poke || String(previous.userId ?? '') !== senderId) break;
    const gap = Number(message.time) - Number(previous.time);
    if (!Number.isFinite(gap) || gap < 0 || gap > MEDIA_CONTEXT_WINDOW_MS) break;
    if (textAlongsideMedia(previous)) return previous;
    if (previous.replyToMessageId != null) break;
  }
  return null;
}

function isSelfMediaPlaceholder(message) {
  if (message?.kind === 'sticker') return true;
  const text = String(message?.text || message?.plain || '').trim();
  return Boolean(text) && SELF_MEDIA_PLACEHOLDER_RE.test(text);
}

/**
 * 拼装「你最近已说过」：保留最近几条文字发言（纯表情包/图片不挤占文字名额），
 * 避免连发一两张表情就把两分钟前的真实态度顶出焦点。
 */
export function formatMyRecentSpeech(recentMessages, {
  maxText = MAX_MY_RECENT_TEXT,
  maxMedia = MAX_MY_RECENT_MEDIA
} = {}) {
  const selfList = (Array.isArray(recentMessages) ? recentMessages : [])
    .filter((m) => m && m.isSelf && String(m.text || m.plain || '').trim());
  if (!selfList.length) return '';
  const kept = [];
  let textCount = 0;
  let mediaCount = 0;
  for (let i = selfList.length - 1; i >= 0; i--) {
    const m = selfList[i];
    if (isSelfMediaPlaceholder(m)) {
      if (mediaCount < maxMedia) {
        kept.push(m);
        mediaCount++;
      }
      continue;
    }
    if (textCount < maxText) {
      kept.push(m);
      textCount++;
    }
    if (textCount >= maxText && mediaCount >= maxMedia) break;
  }
  if (!kept.length) return '';
  const oldestText = kept.findLast((m) => !isSelfMediaPlaceholder(m));
  const oldestTextIdx = oldestText ? selfList.indexOf(oldestText) : -1;
  const ordered = kept
    .filter((m) => oldestTextIdx < 0 || !isSelfMediaPlaceholder(m) || selfList.indexOf(m) >= oldestTextIdx)
    .reverse();
  return ordered
    .map((m) => `「${String(m.text || m.plain || '').slice(0, m.kind === 'poke' ? 80 : 30)}」`)
    .join('');
}

function quotedExcerptOf(message) {
  const match = String(message?.text || '').match(QUOTED_EXCERPT_RE);
  if (!match) return '';
  return match[1].replace(/(?:…|\.\.\.)+$/, '').trim();
}

function findQuotedSelfIndex(message, recent, searchEnd) {
  if (!message?.quoteTargetIsSelf || searchEnd <= 0) return -1;
  if (message.replyToMessageId != null) {
    const targetId = String(message.replyToMessageId);
    for (let i = searchEnd - 1; i >= 0; i--) {
      const m = recent[i];
      if (!m?.isSelf) continue;
      if (m.messageId != null && String(m.messageId) === targetId) return i;
    }
  }
  const excerpt = quotedExcerptOf(message);
  if (excerpt.length < 2) return -1;
  for (let i = searchEnd - 1; i >= 0; i--) {
    const m = recent[i];
    if (!m?.isSelf) continue;
    const gap = Number(message.time) - Number(m.time);
    if (gap > QUOTED_SELF_CONTEXT_WINDOW_MS) break;
    if (gap < 0) continue;
    const selfText = String(m.text || m.plain || '').trim();
    if (!selfText) continue;
    if (selfText === excerpt || selfText.startsWith(excerpt) || excerpt.startsWith(selfText)) return i;
  }
  return -1;
}

/** 群友引用机器人旧消息时，补回机器人当时接话所依据的 1~2 条前文。 */
function precedingQuotedSelfContext(message, recent) {
  if (!message?.quoteTargetIsSelf || !recent.length) return [];
  const ref = timelineRef(message);
  const idx = recent.findIndex((m) => m && timelineRef(m) === ref);
  const searchEnd = idx >= 0 ? idx : recent.length;
  const quotedIdx = findQuotedSelfIndex(message, recent, searchEnd);
  if (quotedIdx < 1) return [];
  const quotedSelf = recent[quotedIdx];
  const quoteGap = Number(message.time) - Number(quotedSelf?.time);
  if (quoteGap > QUOTED_SELF_CONTEXT_WINDOW_MS) return [];
  const picked = [];
  const addIfFresh = (candidate) => {
    if (!candidate || candidate.poke) return;
    const gap = Number(quotedSelf?.time) - Number(candidate.time);
    if (gap > ADDRESS_CONTEXT_WINDOW_MS || gap < 0) return;
    if (!picked.some((p) => timelineRef(p) === timelineRef(candidate))) picked.push(candidate);
  };
  if (quotedSelf.inReplyTo != null) {
    const targetId = String(quotedSelf.inReplyTo);
    for (let i = quotedIdx - 1; i >= 0; i--) {
      const m = recent[i];
      if (m && m.messageId != null && String(m.messageId) === targetId) {
        addIfFresh(m);
        break;
      }
    }
  }
  for (let i = quotedIdx - 1; i >= 0; i--) {
    const m = recent[i];
    if (!m || m.isSelf || m.poke) continue;
    addIfFresh(m);
    break;
  }
  return picked;
}

function collectUnreadContext(shown, recent, isGroup) {
  const visible = new Set(shown.map(timelineRef));
  const context = new Map();
  const candidates = new Map();
  const mediaContext = new Map();
  const include = (previous) => {
    const ref = timelineRef(previous);
    if (visible.has(ref) || context.has(ref)) return true;
    if (context.size >= MAX_INLINE_CONTEXT) return false;
    context.set(ref, previous);
    return true;
  };
  for (const message of shown.toReversed()) {
    if (message.isSelf || message.poke) continue;
    const precedingText = precedingMediaText(message, recent);
    if (precedingText && include(precedingText)) mediaContext.set(message, precedingText);
    if (message.quoteTargetIsSelf) {
      for (const prev of precedingQuotedSelfContext(message, recent)) include(prev);
      continue;
    }
    if (!isGroup || hasExplicitAddress(message)) continue;
    const previous = precedingAddressContext(message, recent);
    if (!previous || !include(previous)) continue;
    const mentions = mentionedIdsOf(previous);
    const senderId = String(message.userId ?? '');
    const addressedToSender = mentions.length
      ? mentions.length === 1 && mentions[0] === senderId
      : !previous.atSelf && String(previous.replyToUserId ?? '') === senderId;
    if (senderId && addressedToSender) candidates.set(message, previous);
  }
  return { context: recent.filter((m) => m && context.has(timelineRef(m))), candidates, mediaContext };
}

/**
 * 把最近几条未读消息直接内联到唤醒提示，避免模型首步必须调 qq_get_unread_messages
 * 多走一整轮 65K+ 上下文往返。
 */
export function formatInlineUnreadBlock(unread, {
  forwardReadHint = () => '', maxItems = MAX_INLINE_UNREAD, maxTextChars = MAX_INLINE_UNREAD_CHARS,
  isGroup = false, recentMessages = [], now = Date.now()
} = {}) {
  const list = (Array.isArray(unread) ? unread : []).filter(Boolean);
  if (!list.length) return '';
  const shown = list.slice(-maxItems);
  const header = list.length <= maxItems
    ? `【未读消息（共 ${list.length} 条，已全部列出；无需再调 qq_get_unread_messages）】`
    : `【未读消息（共 ${list.length} 条，以下为最新 ${shown.length} 条；更早的可调 qq_get_unread_messages）】`;
  const { context, candidates, mediaContext } = collectUnreadContext(
    shown, Array.isArray(recentMessages) ? recentMessages : [], isGroup
  );
  const formatLine = (m, maxChars, previous = null) => {
    const idTag = `id=${m.messageId ?? '?'}`;
    const seqTag = m.seq != null ? ` seq=${m.seq}` : '';
    const timeTag = formatMessageTimeTag(m.time ?? m.ts, now);
    const timePart = timeTag ? ` [${timeTag}]` : '';
    const who = m.isSelf
      ? (isGroup ? '机器人（你）' : '我')
      : `${identityTagOf(m)}${String(m.sender || '某人').slice(0, 16)}`;
    const uidTag = !m.isSelf && (isGroup || m.poke?.targetIsSelf) && m.userId != null && /^[1-9]\d*$/.test(String(m.userId))
      ? `(QQ=${m.userId})`
      : '';
    const address = isGroup ? formatAddressFacts(m) : '';
    const contextTag = address ? `［${address}］` : '';
    const replyName = previous?.isSelf ? '机器人' : clipUnreadText(previous?.sender || '群友', 16);
    const replyTag = previous ? `［可能在接${replyName}${previous.messageId != null ? ` #${previous.messageId}` : ''}的话］` : '';
    const body = inlineMessageBody(m, maxChars) || '(空)';
    const contextMessageId = mediaContext.get(m)?.messageId;
    const mediaContextTag = contextMessageId != null ? `［同一发件人的前文 #${contextMessageId}］` : '';
    const mediaTag = hasMessageMedia(m) && !MEDIA_PLACEHOLDER.test(body) ? ' ［含媒体］' : '';
    const faceTag = inlineFaceTag(m.media);
    const fwdTag = forwardReadHint(m);
    return `- [${idTag}${seqTag}]${timePart} ${who}${uidTag}${contextTag}${replyTag}${mediaContextTag}：${body}${mediaTag}${faceTag}${fwdTag}`;
  };
  const lines = shown.map((m) => formatLine(m, maxTextChars, candidates.get(m)));
  const contextLines = context.length
    ? `【接话前文】\n${context.map((m) => formatLine(m, MAX_INLINE_CONTEXT_CHARS)).join('\n')}\n\n`
    : '';
  const mediaHint = shown.some((m) => !m.isSelf && hasMessageMedia(m))
    ? '【图片和表情】结合配文和前文，按表情表达的情绪或动作意图回应发件人。动图动作以清楚可见的变化为准，拿不准就按语气或前文接话。表情的意思会影响接话、但眼下还看不出时，或群友问到画面时，按素材消息 ID 查图。\n'
    : '';
  return `${contextLines}${header}\n${lines.join('\n')}\n${mediaHint}\n`;
}

export function createWakePromptBuilder(input = {}) {
  const domains = normalizeDomainDeps(WAKE_PROMPT_DOMAINS, input);
  assertDomainContract('WakePromptBuilder', WAKE_PROMPT_DOMAINS, domains, { allowMissing: true });
  const deps = flattenDomains(WAKE_PROMPT_DOMAINS, domains);
  const {
    roleFor,
    currentRoleHintV2,
    roleTextFor,
    getSocialV2State,
    cfg,
    getTtsEngine,
    formatMemoryV2,
    contextCfg,
    stateDir,
    loadEpisodes,
    loadCompactions,
    loadLongTermMemory,
    formatMemoryPack,
    contextMetrics,
    log,
    buildRecallLine,
    companionMemoryForWake,
    formatParticipationV2,
    planStickerV2,
    buildStickerNudge,
    buildStickerStrategyHint,
    buildComplyLine,
    buildTokenAskLine,
    looksLikeUnfinished,
    findCallers
  } = deps;

  // P0-1：按 DSH sessionId 追踪本会话已注入过的静态片段与记忆指纹。
  // 同一会话后续唤醒跳过未变更的重复块，大幅降低每轮未缓存输入并延缓 90K 轮换。
  // 无 sessionId（如单测或新建前首轮）、bootstrap、contextRecovery 或压缩后自动回退全量基线。
  const sessionInjected = new Map();
  function rememberSession(sid, entry) {
    if (!sid) return;
    if (sessionInjected.has(sid)) sessionInjected.delete(sid);
    sessionInjected.set(sid, entry);
    if (sessionInjected.size > SESSION_CACHE_MAX) {
      const oldest = sessionInjected.keys().next().value;
      if (oldest !== undefined) sessionInjected.delete(oldest);
    }
  }
  function resetSession(sid) {
    if (sid) sessionInjected.delete(String(sid));
  }

  function buildWakePromptImpl(key, reason) {
    const roleName = deps.roleFor(key);
    const st = deps.getSocialV2State(key);
    const sid = typeof deps.getSessionId === 'function' ? String(deps.getSessionId(key) || '') : '';
    const compactionAt = Number(deps.contextMetrics?.get(key)?.lastCompactionAt) || 0;
    const prev = sid ? sessionInjected.get(sid) : null;
    const forceFull = !sid || !prev || prev.compactionAt !== compactionAt || reason === 'bootstrap' || reason === 'contextRecovery';
    const isWarm = !forceFull;

    // 角色卡：首轮 / 角色切换 / bootstrap / 压缩后注入完整或摘要，同会话未变更时只给一行锚点。
    const roleChanged = !isWarm || prev.roleName !== roleName;
    const roleCard = roleName && roleChanged
      ? (typeof deps.roleTextFor === 'function' ? deps.roleTextFor(key, reason) : deps.currentRoleHintV2(key))
      : '';
    // 能力可见性：profile 收窄时对应提示片段一起缺席（T3 闭环）。
    const visible = typeof deps.capabilityVisible === 'function' ? deps.capabilityVisible : () => true;
    const roleLine = roleName
      ? (roleChanged
        ? `【当前角色】${roleName}\n\n${roleCard ? roleCard.trim() + '\n\n' : ''}`
        : `【当前角色】${roleName}（人设同本会话前文）\n\n`)
      : '';
    const tokenLine = (!isWarm || prev.agentToken !== st.agentToken)
      ? `【会话令牌】${st.agentToken}（调用鲸语状态工具时请在参数中带上此令牌）\n\n`
      : `【会话令牌】${st.agentToken}\n\n`;
    // 点单判定与 Token 用量提问判定：提前算出，供按需能力提示复用。
    const complyLine = deps.buildComplyLine(key, st);
    const tokenAskLine = deps.buildTokenAskLine(key, st);

    // 功能介绍与角色无关：首轮或未读问到功能/菜单时才注入，避免每轮重复灌 162 字。
    const wantMenuHint = !isWarm || unreadMatches(st.unread, MENU_INTENT_RE);
    const menuLine = deps.cfg.socialV2?.tools?.getFeatureMenu !== false && visible('qq_send_feature_menu') && wantMenuHint
      ? '【功能介绍】群友询问“你会什么 / 你会啥 / 能干嘛 / 有什么功能 / 功能声明 / 功能菜单 / 功能介绍”时，可用 qq_send_feature_menu(key, token) 直接发送本地缓存的功能图。该图按当前角色和已启用功能生成；发送成功后无需逐条复述或追加未列出的能力，失败时如实说明图片暂时发不了。\n\n'
      : '';
    // Token 用量图：首轮注入一次，或未读出现用量/算力关键词且未走 tokenAskLine 强提示时补注，避免每轮重复灌 660 字。
    const wantTokenHint = !isWarm || (!tokenAskLine && unreadMatches(st.unread, TOKEN_HINT_RE));
    const tokenReportLine = deps.cfg.socialV2?.tools?.tokenReport !== false && visible('qq_token_report') && wantTokenHint
      ? '【Token 用量】群友只要在问「机器人自己消耗了多少 token」或要看多口径用量图，**一律调 qq_token_report** 生成统计图并发到当前会话。触发说法很多，别只认固定词：'
        + '「用了/耗了/花了/吃了多少 token」「token 用多少了」「今天消耗多少」「这个月烧了多少」「花了多少算力」「吃了多少白饭」「你这么能吃？」「看看你的用量/统计/账单」「今天跑了多少」'
        + '「看看趋势图/构成图/模型占比/回合效率/未缓存输入/缓存命中/输出口径」等，只要语义是在问**用量/消耗/口径图表**，都用这个工具。\n'
        + '支持按需切换多口径参数：view=overview（总览，默认）/ trend（按天趋势）/ models（按模型排行）/ composition（未缓存·缓存读·输出构成环图）/ efficiency（T5 回合效率）；'
        + 'metric=tokens（总tokens）/ input（总输入）/ uncached（未缓存输入）/ cacheRead（缓存读）/ output（输出）/ calls（调用次数）；range=7 / 14 / 30（天数窗口）；问实时数字传 fresh=true。\n'
        + '**绝对不要自己估算、翻日志或凭印象报数字**——你算不准，编出来的数会被图上真实数字当场打脸。'
        + '**也不要说「我没有查用量的口子/这个统计不归我管」**：你有这个工具，说没有是错的。\n'
        + '返回里带与图同源的文字摘要（图顶部概览卡与摘要均已按官方 API 文档单价标好折算金额），追问具体数字或金额时照它回答，不要自行改算或给无定价模型编金额；只有工具真的返回失败时，才如实说「统计图暂时生成不了」并带上原因。\n\n'
      : '';
    const ttsConfig = cfg.socialV2?.tts;
    const voiceReady = getTtsEngine()?.available();
    const modelChoosesVoice = ttsConfig?.provider === 'cosyvoice3' && ttsConfig.voiceMode !== 'fixed';
    // 主动语音继续按需提示。自动转语音的读法随普通回复一起提交。
    const wantVoiceHint = !isWarm || unreadMatches(st.unread, VOICE_INTENT_RE);
    const explicitVoiceLine = voiceReady && wantVoiceHint && cfg.socialV2?.tools?.sendVoice !== false && visible('qq_send_voice')
      ? '【语音】你能发语音（qq_send_voice）。群友明确要听声音时（「发个语音」「说句听听」「用语音回我」）就调它，'
        + '台词写口语。'
        + (modelChoosesVoice ? '按语境选读法和语速，有想突出的词就填 voice.emphasis。' : '')
        + '日常聊天不要主动发语音。'
        + '发完不要再复述同一句话。发不出来（比如正在加载）就如实说，改发文字。\n\n'
      : '';
    const autoVoiceLine = voiceReady && modelChoosesVoice && Number(ttsConfig.probability ?? TTS_DEFAULT_PROBABILITY) > 0
      && cfg.socialV2?.tools?.sendMessage !== false && visible('qq_send_message')
      ? '【自动语音】qq_send_message 的单条回复抽中语音时会按语境选读法。'
        + '已有读法可随回复传递，voice.instruction 写语气、停顿和句尾，voice.emphasis 填重读原词，voice.speed 是整句语速。正文只写台词。\n\n'
      : '';
    const voiceLine = explicitVoiceLine + autoVoiceLine;
    // 短期/人工记忆（activeTopics / pendingThoughts / memberImpressions）
    const memoryBase = deps.formatMemoryV2(st);
    // Phase 1/2：长期情节记忆（episodes）+ 长期人物/事实/线索 + DSH 压缩摘要兜底。
    // 两段分开拼，避免 deps.formatMemoryV2 的【】小节被覆盖。
    let memoryPack = '';
    let sharedText = '';
    let gapText = '';
    let companionProfile = '';
    let companionState = '';
    let companionRecall = '';
    try {
      const cm = deps.contextCfg();
      const episodes = deps.loadEpisodes(deps.stateDir, key, 3);
      const compactions = deps.loadCompactions(deps.stateDir, key, 1);
      const longTerm = deps.loadLongTermMemory(deps.stateDir, key);
      memoryPack = deps.formatMemoryPack({
        episodes,
        compactions,
        longTerm,
        budgetChars: cm.memoryPackChars
      });
      // P2 跨会话人物记忆：只注入「此刻在这个会话里出现过」的人的稳定偏好。
      // 关闭时 formatter 返回空串，拼装结果与旧版完全一致。
      if (typeof deps.formatSharedMemoryForWake === 'function') {
        try { sharedText = String(deps.formatSharedMemoryForWake(key, st, longTerm) || '').trim(); } catch { sharedText = ''; }
      }
      // G1 记忆断层：只在真实间隔超过阈值时补一段运行状态背景；关闭时为空串。
      if (typeof deps.buildGapNotice === 'function') {
        try { gapText = String(deps.buildGapNotice(key, st) || '').trim(); } catch { gapText = ''; }
      }
      // 陪伴记忆：跨会话画像 / 当前关系状态 / 按本轮话题检索到的 L1-L4 事实。
      // 关闭或不可用时全部为空串，拼装结果与旧版逐字节一致。
      if (typeof deps.companionMemoryForWake === 'function') {
        try {
          const cm = deps.companionMemoryForWake(key, st) || {};
          companionProfile = String(cm.profile || '').trim();
          companionState = String(cm.state || '').trim();
          companionRecall = String(cm.recall || '').trim();
        } catch (error) {
          deps.log(`[陪伴记忆] 读取失败：${error?.message ?? error}`);
        }
      }
      const m = deps.contextMetrics.get(key) || {};
      m.lastMemoryChars = memoryPack.length;
      m.lastSharedChars = sharedText.length;
      m.lastGapChars = gapText.length;
      m.lastCompanionChars = companionProfile.length + companionState.length;
      m.lastCompanionRecallChars = companionRecall.length;
      deps.contextMetrics.set(key, m);
    } catch (error) {
      deps.log(`[上下文] 读取记忆包失败：${error?.message ?? error}`);
    }
    // Phase 3 P0：固定记忆包 + 按当前未读/待回复消息检索到的相关记忆。
    // 检索结果只作背景，不会替代固定包；失败时静默退回旧行为。
    const recallText = deps.buildRecallLine(key, st).trim();
    const staticMemoryText = [companionProfile, companionState, memoryBase, memoryPack, sharedText].filter(Boolean).join('\n');
    const prevMemTurns = isWarm ? (Number(prev.memoryTurns) || 0) : 0;
    const includeStaticMemory = !isWarm || prev.staticMemory !== staticMemoryText || prevMemTurns >= MEMORY_REFRESH_TURNS;
    const memoryParts = {
      companionProfile: includeStaticMemory ? companionProfile : '',
      companionState: includeStaticMemory ? companionState : '',
      shortTerm: includeStaticMemory ? memoryBase : '',
      contextPack: includeStaticMemory ? memoryPack : '',
      sharedProfile: includeStaticMemory ? sharedText : '',
      gapNotice: gapText,
      contextRecall: recallText,
      companionRecall
    };
    const memoryText = Object.values(memoryParts).filter(Boolean).join('\n');
    const memoryLine = memoryText ? `${memoryText}\n\n` : '';
    // 注意：黑话表不在这里注入，deliverPromptNow 的 withSlangContext 会统一注入，
    // 避免唤醒 prompt 出现两份黑话表。
    const participationText = deps.formatParticipationV2(st);
    const participationLine = participationText ? `${participationText}\n\n` : '';
    const antiAiLine = !isWarm
      ? '【反AI味】你不是客服：不用有求必应，可以装傻、已读乱回、拒绝推荐；少用“一绝/真管用/保证/绝对”这类词。\n\n'
      : '';
    // 元信息防泄漏：同会话首轮注入，后续已在上下文里保留。
    const metaLine = !isWarm
      ? '【内部信息不外泄】下面所有【】里的内容（状态、唤醒原因、令牌、策略、记忆、参与度等）都是你内部参考，不是台词。绝对不要复述、转述或提及它们，也不要说“我收到指令”“系统提醒我”“这条我答过了”“我不再重复”这类关于自己调度的话——像真人一样只聊群里的事。\n\n'
      : '';
    const stickerCfg = deps.cfg.socialV2?.sticker ?? {};
    const stickerHints = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false && visible('qq_send_sticker');
    const stickerPlan = stickerHints && !['startupBackfill', 'timeout', 'proactiveCheck'].includes(reason)
      ? deps.planStickerV2(key, st) : null;
    if (stickerPlan) {
      deps.log(`[表情] ${key} 本轮有表情候选（语气=${stickerPlan.moodLabel}，候选 ${stickerPlan.picks.length} 个）`);
    }
    const stickerLine = stickerPlan
      ? `${deps.buildStickerNudge(stickerPlan)}\n\n`
      : stickerHints && !isWarm ? `${deps.buildStickerStrategyHint()}\n\n` : '';
    const preSleepMs = Math.max(0, Number(deps.cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    const preSleepEnabled = deps.cfg.socialV2?.wake?.preSleepWaitEnabled !== false && preSleepMs > 0;
    const proactiveLine = !isWarm
      ? '【积极性】不要习惯性潜水：群里有你能接的话题就主动参与，偶尔插一句别人的话题也很正常；只有确实没话可说、对方已明确结束、或长时间没人说话时才潜水。\n\n'
      : '';
    const preSleepLine = (!isWarm && preSleepEnabled)
      ? `【沉睡前强制等待】除非对方明确说“不聊了/晚安/下了/拜拜”等结束语，否则每次设置潜水/下一次唤醒前，必须先调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察；短等待（30秒/60秒/180秒）不能代替这次完整观察。若 ${Math.round(preSleepMs / 60000)} 分钟内没人说话，返回 preSleepWaitSatisfied=true，可以设置下一次唤醒并沉睡；若期间有人发新消息，先查看返回的 newMessages——判断不需要你参与就可以直接沉睡，若你选择参与回复，则下次想睡时需要重新等待观察窗口。如果返回里带 preSleepWaitRemainingMs，就按剩余时间继续等待。\n\n`
      : '';
    const wrapLine = !isWarm
      ? '【回合收尾】本回合已经发过言后，不要再调用 qq_wait_for_messages 守候后续消息，也不用特意补 qq_mark_read / qq_set_wake_config——直接结束回合即可：桥接会自动标记已读并保证下一次唤醒，只在有人回复或出现新消息时才再叫醒你。只有还没发过言、准备直接潜水时，才需要用一次 qq_wait_for_messages 完成观察后再收尾。同一个回合最多等 2 次、累计不超过 120 秒，超时桥接会强制收尾。\n\n'
      : '【回合收尾】发言后直接结束；不发言请 qq_mark_read。\n\n';

    const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
    const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
    const statusBits = [`未读 ${(st.unread || []).length} 条`];
    const forwardReadHint = (message) => {
      if (cfg.socialV2?.tools?.getForwardMsg === false) return '';
      const quotedIds = quotedForwardIdsOf(message, st.recentMessages);
      const ids = [...new Set([...quotedIds, ...(message?.forwardIds || [])])];
      if (!ids.length) return '';
      return '（合并转发 id=' + ids.join(',') + '。若回应涉及该转发，先调用 qq_get_forward_msg，根据 nextMessageOffset、nextMediaOffset 和未展开的子转发 id 续读所需文本与图片。）';
    };
    // P0-2：直接内联最多 8 条未读原文与 messageId，减少首步 qq_get_unread_messages 往返。
    const isGroup = String(key).startsWith('group:');
    const addressLine = isGroup
      ? '【群聊指向】正文里的「我」是发言人，引文沿用原发言人与原对话。「你」看当时的 @、引用和接话前文。「可能在接」是线索，结合话题判断。群友之间的对话默认旁观，别人刚说过的意思不复读；以第三方身份接话时点清对象，避免省主语被误以为在说自己。\n\n'
      : '';
    const nowMs = Date.now();
    const unreadLine = formatInlineUnreadBlock(st.unread, { forwardReadHint, isGroup, recentMessages: st.recentMessages, now: nowMs });
    const hasInlineUnread = unreadLine.length > 0;
    let newestUnreadTime = 0;
    for (const m of (Array.isArray(st.unread) ? st.unread : [])) {
      if (!m || m.isSelf) continue;
      const t = Number(m.time ?? m.ts);
      if (Number.isFinite(t) && t > newestUnreadTime) newestUnreadTime = t;
    }
    const newestUnreadAgeMs = newestUnreadTime >= 946684800000 ? Math.max(0, nowMs - newestUnreadTime) : null;
    if (newestUnreadAgeMs != null && newestUnreadAgeMs >= 2 * 60 * 1000) {
      statusBits.push(`最新未读 ${formatRelativeAge(newestUnreadAgeMs)}`);
    }
    if (lastMsg && !hasInlineUnread) {
      const seqTag = lastMsg.seq != null ? `（seq=${lastMsg.seq}）` : '';
      const ownerTag = identityTagOf(lastMsg);
      const lastText = String(lastMsg.text || lastMsg.plain || '').trim();
      const lastSummary = lastText.length <= 60 ? lastText : `${lastText.slice(0, 24)}…${lastText.slice(-36)}`;
      statusBits.push(`最近一条来自 ${ownerTag}${String(lastMsg.sender || '未知')}${seqTag}：${lastSummary}`);
    }
    if (lastMsg && deps.looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('对方可能没说完');
    if (lastAiMin != null) statusBits.push(`你上次发言 ${lastAiMin} 分钟前`);
    if (!hasInlineUnread) {
      const recentOthers = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])]
        .filter((m) => m && !m.isSelf && m.seq != null)
        .slice(-4);
      if (recentOthers.length > 1) {
        const list = recentOthers
          .map((m) => `messageId=${m.messageId ?? '未知'} ${identityTagOf(m)}${String(m.sender || '某人').slice(0, 8)}：${String(m.text || m.plain || '').slice(0, 24)}`)
          .join(' ｜ ');
        statusBits.push(`最近几条（用 messageId 指定回复目标）→ ${list}`);
      }
    }
    const shareMsg = [...(Array.isArray(st.unread) ? st.unread : [])]
      .reverse()
      .find((m) => m && !m.isSelf && m.shareUrl);
    if (shareMsg) {
      statusBits.push(`分享链接（${shareMsg.sharePlatform || '卡片'}，seq=${shareMsg.seq}）：${shareMsg.shareUrl}`);
    }
    const mine = formatMyRecentSpeech(st.recentMessages);
    if (mine) {
      statusBits.push(`你最近已说过：${mine}`);
    }
    const calledBy = deps.findCallers(key, st);
    if (calledBy.length) {
      const showText = (m) => {
        const t = String(m.text || m.plain || '').trim();
        if (t.length <= 60) return t;
        return `${t.slice(0, 24)}…${t.slice(-36)}`;
      };
      const fmt = (m) => `${identityTagOf(m)}${String(m.sender || '某人')}：${showText(m)}${forwardReadHint(m)}`;
      if (calledBy.blocking?.length) {
        const withSeq = calledBy.blocking.slice(-3).map((m) => `${fmt(m)}（messageId=${m.messageId ?? '未知'}，seq=${m.seq}）`).join('；');
        statusBits.push(`有人新叫你（${withSeq}）`);
      }
      if (calledBy.optional?.length) {
        const withSeq = calledBy.optional.slice(-3).map((m) => `${fmt(m)}（messageId=${m.messageId ?? '未知'}，seq=${m.seq}）`).join('；');
        statusBits.push(`另有 ${calledBy.optional.length} 条在叫你，但按当前策略可自行判断是否回应（${withSeq}）`);
      }
      if (calledBy.answered.length) {
        statusBits.push(`另有 ${calledBy.answered.length} 条 @ 你的是你已回过的（未读列表里的旧消息，无需再处理）`);
      }
    }
    const pendingMsg = st.pendingWakeMessage;
    const pendingMaxAge = directMaxAgeMsOf(cfg);
    const pendingFresh = (!pendingMsg || !pendingMaxAge || (Date.now() - (Number(pendingMsg.time) || 0)) <= pendingMaxAge)
      && !st.answeredSeqs?.includes(Number(pendingMsg?.seq));
    if (pendingMsg && typeof pendingMsg === 'object' && pendingFresh) {
      const ptext = String(pendingMsg.text || pendingMsg.plain || '').trim();
      const pshown = ptext.length <= 800 ? ptext : `${ptext.slice(0, 360)}…${ptext.slice(-360)}`;
      if (pshown) {
        statusBits.push(`本轮触发消息：${identityTagOf(pendingMsg)}${String(pendingMsg.sender || '某人')}：${pshown}${forwardReadHint(pendingMsg)}${pendingMsg.messageId ? `（messageId=${pendingMsg.messageId}）` : ''}`);
      }
    }
    statusBits.push(...buildPokeSelfStatusBits(st.unread));
    const statusLine = `【此刻状态】${statusBits.join('；')}\n\n`;
    const wc = st.wakeConfig || {};
    const wcTr = wc.triggers || {};
    const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
    const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
    const wcTriggers = [];
    if (wcTr.atMention) wcTriggers.push('@');
    if (wcTr.nameMention) wcTriggers.push('名字');
    if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('关键词');
    if (wcTr.question) wcTriggers.push('提问');
    if (wcTr.poke) wcTriggers.push('拍一拍');
    if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成员(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
    if (wcTr.anyMessage) wcTriggers.push('任意消息');
    if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
    const wakeLine = !isWarm
      ? `【当前唤醒】${wcMode}，${wcTime}${wcTriggers.length ? `；触发：${wcTriggers.join('/')}` : ''}\n\n`
      : '';
    // 记录本会话注入状态（供同会话后续唤醒做增量跳过）。
    if (sid) {
      rememberSession(sid, {
        compactionAt,
        roleName,
        agentToken: st.agentToken,
        staticMemory: staticMemoryText,
        memoryTurns: includeStaticMemory ? 0 : (prevMemTurns + 1)
      });
    }
    // complyLine 紧随令牌行、排在 antiAiLine **之前**：点单判定要压过「拒绝有求必应」的默认倾向。
    // metaLine 放在最前（角色行之后）：防泄漏约束要早于所有内部小节出现。
    const base = roleLine + metaLine + tokenLine + menuLine + tokenReportLine + voiceLine + complyLine + tokenAskLine + antiAiLine + proactiveLine + stickerLine + preSleepLine + wrapLine + statusLine + addressLine + unreadLine + wakeLine + memoryLine + participationLine;
    // T3：唤醒提示分项字符数（persona/role/plugin prompt 各占多少），供报表与回归对比。
    try {
      const m = deps.contextMetrics.get(key) || {};
      m.lastPromptSections = {
        total: 0, // 由外层包装补上（含 reason 分支的正文）
        role: roleLine.length,
        meta: metaLine.length,
        token: tokenLine.length,
        menu: menuLine.length,
        tokenReport: tokenReportLine.length,
        voice: voiceLine.length,
        sticker: stickerLine.length,
        preSleep: preSleepLine.length,
        wrap: wrapLine.length,
        status: statusLine.length,
        unread: addressLine.length + unreadLine.length,
        wake: wakeLine.length,
        memory: memoryLine.length,
        participation: participationLine.length,
        fixed: complyLine.length + tokenAskLine.length + antiAiLine.length + proactiveLine.length
      };
      m.lastWakeMemory = {
        memoryChars: memoryLine.length,
        sections: Object.fromEntries(Object.entries(memoryParts).map(([name, text]) => [name, String(text ?? '').length])),
        budgetChars: deps.memoryBudgets?.()
      };
      deps.contextMetrics.set(key, m);
    } catch { /* 指标失败不影响提示 */ }
    if (reason === 'bootstrap') {
      return `${base}【引导唤醒】你已接入 QQ 会话 ${key}。\n当前是鲸语模式：你的文本输出不会自动发送到 QQ，所有发言必须通过工具完成。\n请先调用 qq_get_prompt 查看你的角色、推荐值、可用工具和当前状态，然后用 qq_set_wake_config 设置你希望如何被唤醒。`;
    }
    if (reason === 'timeout') {
      return `${base}【唤醒】${key}\n原因：你设置的有限潜水时间已到；在你规定的时间内没有任何一项条件被触发，只是因为时间到了所以你被唤醒。\n你可以查看消息，或继续设置新的唤醒条件。`;
    }
    if (reason === 'replyCheck') {
      return `${base}【回复检查】${key}
原因：你刚刚发送过消息；现在有人接着说话，桥接确认这条与你有直接关系或明显续话，所以叫醒你看看。
${hasInlineUnread ? '结合上方未读消息判断' : '先查看未读消息'}：如果确实在回你，就正常接话；如果只是普通续聊、没有非说不可的内容，直接收尾（qq_mark_read 或 qq_set_wake_config），不用守着等后续。`;
    }
    if (reason === 'proactiveCheck') {
      const staleNote = newestUnreadAgeMs != null && newestUnreadAgeMs >= 10 * 60 * 1000
        ? `（最新未读距今已 ${formatRelativeAge(newestUnreadAgeMs)}，已冷却的闲聊或单张表情不必补回，也别把更早的消息当成此刻刚发）`
        : '（结合每条消息标注的发送时间与距今时长判断即时性，不把更早的消息当成此刻刚发）';
      return `${base}【主动机会】${key}\n原因：群里已经安静了一段时间，看看有没有值得接的近期话题或待跟进事项${staleNote}。历史里已回复的请求和已发出的语音属于对话背景。\n默认不发言。有具体且仍合时宜的话题时自然开口，否则安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
    }
    if (reason === 'startupBackfill') {
      return `${base}【启动补看】${key}\n原因：桥接刚刚重启恢复，上一轮查看尚未收尾。\n默认不发言：${hasInlineUnread ? '结合上方未读判断' : '先查看未读消息'}，只有确实有人在叫你或上一轮有未答完的请求时才回应；若只是群友之间的闲聊，直接安静收尾（qq_mark_read 或 qq_set_wake_config），不要主动报到或解释自己刚重启。`;
    }
    if (reason === 'pokeSelf') {
      const pokeMode = directModeOf(deps.cfg, 'pokeSelf');
      if (pokeMode === 'may') {
        return `${base}【唤醒】${key}\n原因：有人拍了你（拍一拍的目标就是你）。\n按当前直呼策略，你可以回拍/回一句短的（「诶？」「干嘛」「在」），也可以判断没必要就不回；不会因为你没回应而反复重试。\n**要回拍时对象就是上面【此刻状态】里那个戳你的人**：直接用他后面的 QQ= 数字，或者传 targetUserId="latest"；不要凭记忆填号（填错会拍到别人）。\n不打算回就安静收尾（qq_mark_read 或 qq_set_wake_config），不用解释调度。
【发送】要说话就调用 qq_send_message / qq_reply；文字输出不会进群。`;
      }
      return `${base}【唤醒】${key}\n原因：**有人拍了你**（拍一拍的目标就是你）。\n这是冲你来的动作，必须回应——哪怕只回一个拍一拍（qq_send_poke）或一句短话（「诶？」「干嘛」「在」），别装没看见。真人被戳了不会一声不吭。\n**回拍的对象就是上面【此刻状态】里那个戳你的人**：直接用他后面的 QQ= 数字，或者传 targetUserId="latest"，桥接会解析成最近戳你的人；不要凭记忆填一个号（填错就会拍到别人身上）。\n回完就收尾（qq_mark_read 或 qq_set_wake_config），不用长篇大论。
【发送】要说话就调用 qq_send_message / qq_reply；文字输出不会进群。`;
    }
    if (reason === 'poke') {
      return `${base}【唤醒】${key}\n原因：群里有人拍了别人（**不是拍你**）。\n默认不发言，安静收尾（qq_mark_read 或 qq_set_wake_config）。别人已经回过或吐槽过的内容不要换个说法复读；名字相近的群友或其他机器人不是你。确有新梗才以第三方口吻补一句，说到别人时点清主语，别让人误以为在说你自己。`;
    }
    if (isWarm) {
      return `${base}【唤醒】${key}（原因：${reason}）\n默认不发言；有人叫你、聊到你或确有新信息/梗再回复，其余直接 qq_mark_read。文字输出不会进群，发言请调 qq_send_message / qq_reply（需引用时传 inReplyTo + quote=true）。`;
    }
    return `${base}【唤醒】${key}\n原因：${reason}\n【发言门槛】默认不发言。只有以下情况才说话：\n1. 有人叫你（@/昵称/引用你/向你提问/拍你）：按当前直呼策略处理；\n2. 群里在聊你、你的角色、你的记忆，或接着你刚说的话：可以回；\n3. 你确实有具体的新信息/情绪/梗要补充，而不是重复别人：可以在预算内回。\n其余情况直接收尾（qq_mark_read 或 qq_set_wake_config），不解释、不调用 wait 守候。“可以插一句”不等于“应该说”；沉默是正常结果。\n【回复目标】用 qq_send_message 的 inReplyTo 指定正在回应的真实 messageId，同时传 quote=true 可显示 QQ 引用。有人插话或多人交谈时，引用原来那条消息。目标不清楚时先查看消息；作为普通群聊参与可以省略 inReplyTo。\n你可以调用工具查看未读消息、人设、状态，自行决定是否发言；决定潜水前必须按上面的【沉睡前强制等待】先等够观察窗口。
【发送】文字输出不会进群；要说话就调用 qq_send_message / qq_reply，只有工具调用才算发言。`;
  }
  // T3：外层包装，补上含 reason 分支的总长度；分项长度在 buildWakePromptImpl 里记。
  function buildWakePrompt(key, reason) {
    const prompt = buildWakePromptImpl(key, reason);
    try {
      const m = deps.contextMetrics.get(key) || {};
      m.lastPromptSections = { ...(m.lastPromptSections || {}), total: prompt.length };
      deps.contextMetrics.set(key, m);
    } catch { /* 指标失败不影响提示 */ }
    return prompt;
  }
  return { buildWakePrompt, resetSession };
}

// 明确未答的点名判定；由事件收尾和控制台读/潜水护栏共用。
//
// replyGate 直呼三态（options.atMentionMode / quoteMode）：
// - must：保持旧行为，pending 同时进入 blocking；
// - may ：仍算 pending（提示里告诉模型可自行判断），但不进入 blocking（不阻塞 mark_read/自动收尾）；
// - off ：直接进 ignored，不算叫你，不阻塞也不提示。
// options.maxAgeMs：超过这个年龄的直呼视为**过期**（进 ignored）——否则一条几小时前的 @ 会永远
// 阻塞已读收尾，并在每次唤醒里被当成"有人新叫你"，模型就一直回旧消息（2026-11-04 实测）。
export function findPendingCallers(st, aliasInfo, options = {}) {
  const atMode = String(options.atMentionMode ?? 'must').toLowerCase();
  const quoteMode = String(options.quoteMode ?? 'must').toLowerCase();
  const maxAgeMs = Math.max(0, Number(options.maxAgeMs) || 0);
  const nowMs = Number(options.now) || Date.now();
  const expired = (m) => maxAgeMs > 0 && (nowMs - (Number(m?.time) || 0)) > maxAgeMs;
  // 与自动@ 用同一份别名（含当前群的群名片），避免出现
  // "提示说群友A在叫它、自动@ 却选了别人"这种自相矛盾。
  const unreadList = Array.isArray(st?.unread) ? st.unread : [];
  const lastReplyAt = Number(st?.lastAiReplyAt) || 0;
  const ignored = [];
  const atHitOf = (m) => {
    if (typeof m?.atSelf === 'boolean') return m.atSelf;
    const t = String(m?.plain || '').toLowerCase();
    return !!t && aliasInfo.all.some((nm) => t.includes(`@${nm}`.toLowerCase()));
  };
  const quoteHitOf = (m) => !!m?.quoteTargetIsSelf && !m.addressedElsewhere;
  const callers = unreadList.filter((m) => m && !m.isSelf).filter((m) => {
    const t = String(m.text || m.plain || '');
    if (!t) return false;
    // 拍一拍不算「在叫你」：它不是言语请求，被拍的人也不该被要求必须回应。
    // 而且 appendSocialV2Poke 会把 targetIsSelf 写进 quoteTargetIsSelf，
    // 若把它当成「引用自己」就会让每条拍一拍都触发拦截 —— 实测导致机器人
    // 每次想潜水都被拒、只能反复 wait，回合卡死、群消息全排队（2026-10-01）。
    if (/^\[拍一拍\]/.test(t)) return false;
    const atHit = atHitOf(m);
    const quoteHit = quoteHitOf(m);
    if (!atHit && !quoteHit) return false;
    // 过期的直呼不再算「在叫你」：既不阻塞收尾，也不在唤醒提示里旧事重提。
    if (expired(m)) { ignored.push(m); return false; }
    const atActive = atHit && atMode !== 'off';
    const quoteActive = quoteHit && quoteMode !== 'off';
    if (!atActive && !quoteActive) { ignored.push(m); return false; }
    return true;
  });
  // 已答过 = 已确认回复目标的 seq（answeredSeqs）。不再按时间推断：
  // 同一批里回复了 A，不代表比 A 更早/更新的 B 也答过了。旧状态没有
  // answeredSeqs 时走一次时间兜底（仅兼容旧数据/测试），加载时会补种。
  // 实测 2026-10-23 群 100002004：机器人引用回复 seq7150 后，owner 的
  // seq7128「查下来源」仍是未答，但旧时间判据让它被 mark_read 一并标掉。
  const hasAnsweredTracking = Array.isArray(st?.answeredSeqs);
  const answeredSet = new Set(
    (hasAnsweredTracking ? st.answeredSeqs : [])
      .map(Number)
      .filter(Number.isFinite)
  );
  const answered = [];
  const pending = [];
  for (const m of callers) {
    if (hasAnsweredTracking) {
      if (Number.isFinite(Number(m.seq)) && answeredSet.has(Number(m.seq))) answered.push(m);
      else pending.push(m);
    } else {
      const t = Number(m.time) || 0;
      if (lastReplyAt && t && t <= lastReplyAt + 5000) answered.push(m);
      else pending.push(m);
    }
  }
  // blocking = 必须回应的直呼；optional = 可自行判断是否回应的直呼（may）。
  const blocking = pending.filter((m) => {
    const atMust = atHitOf(m) && atMode === 'must';
    const quoteMust = quoteHitOf(m) && quoteMode === 'must';
    return atMust || quoteMust;
  });
  const blockingSet = new Set(blocking);
  const optional = pending.filter((m) => !blockingSet.has(m));
  return Object.assign(callers, { answered, pending, blocking, optional, ignored });
}

export const WAKE_PRIORITY = {
  private: 100,
  atMention: 90,
  // 「拍你」仅次于 @：这是明确冲你来的动作，不回会显得在装死。
  // 与 poke（拍别人）分开是因为实测两者混用导致拍谁都唤醒它，
  // 而模型看到"拍了别人"就不回 —— 群里感受就是「戳它不回」。
  pokeSelf: 85,
  question: 80,
  speaker: 75,
  nameMention: 70,
  keyword: 60,
  anyMessage: 50,
  replyCheck: 40,
  // 「拍别人」：只是群里的热闹，看一眼就好，优先级低于普通消息。
  poke: 35,
  timeout: 30,
  proactiveCheck: 20,
  // 启动补投：优先级最低——它是「收拾重启前的积压」，若同窗口内有真实新消息触发
  // 更高优先级的原因（@/提问等），应让那个原因胜出。
  startupBackfill: 10
};

// 唤醒原因可能带子类型（如 keyword:小鲸鱼、speaker:昵称），取冒号前的基名计算优先级。
export function wakePriorityV2(reason) {
  const base = String(reason ?? '').split(':')[0];
  return WAKE_PRIORITY[base] ?? 0;
}


export function pickPendingWake(queue, unreadSeqs, priority = wakePriorityV2) {
  const all = queue.filter((r) => r && typeof r === 'object');
  if (!all.length) return null;
  return all.filter((r) => unreadSeqs.has(Number(r.seq))).sort((a, b) => {
    const dp = priority(b.reason) - priority(a.reason);
    return dp || Number(b.seq || 0) - Number(a.seq || 0);
  })[0] ?? null;
}
