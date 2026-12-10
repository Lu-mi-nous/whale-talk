import { textOverlap } from '../auto-at.js';

const RECENT_STICKER_COUNT = 6;
const NEARBY_MESSAGE_MS = 90_000;
const messageIdOf = (message) => String(message?.messageId ?? '');
const stickerRef = (value) => String(value ?? '').trim().toUpperCase();

function messageText(message) {
  return String(message?.plain ?? message?.text ?? '')
    .replace(/\[(?:图片|动画表情|表情包?|语音|视频|文件|转发|卡片消息)[^\]]*\]/g, '')
    .replace(/^\s*(?:@[^\s，。！？、：:]+[\s，、：:]+)+/, '')
    .trim();
}

export function stickerRecentIds(state) {
  const refs = state?.recentStickers;
  return Array.isArray(refs) ? refs.slice(-RECENT_STICKER_COUNT).map(stickerRef) : [];
}

export function isRecentSticker(entry, state) {
  const recent = stickerRecentIds(state);
  return [entry?.md5, entry?.id, entry?.resId].some((ref) => ref && recent.includes(stickerRef(ref)));
}

export function selectStickerContext(state, { callers = [], now = Date.now(), maxAgeMs = 0 } = {}) {
  const recent = state?.recentMessages ?? [];
  const unread = state?.unread ?? [];
  const active = state?.activeWakeMessage ?? state?.pendingWakeMessage;
  const fresh = (m) => m && !m.isSelf && !m.addressedElsewhere
    && (!maxAgeMs || now - Number(m.time) <= maxAgeMs)
    && !(state?.answeredSeqs ?? []).includes(Number(m.seq));
  const target = fresh(active) ? active
    : callers.findLast(fresh) ?? unread.findLast(fresh) ?? recent.findLast(fresh);
  if (!target) return null;

  const targetId = messageIdOf(target);
  const quotedId = String(target.replyToMessageId ?? '');
  const sameSpeaker = (m) => target.userId != null && String(m.userId) === String(target.userId);
  const targetText = messageText(target).slice(0, 240);
  const briefFollowup = /^(?:嗯+|对啊|是啊|就是|确实|还有|然后|真的?吗|真的假的|说的就是)[，。！？?\s]*$/u.test(targetText);
  const texts = [];
  const seen = new Set([targetText, '']);
  // 相同引用链优先；附近同一发言人的连续发言可补充这句的语气。
  const nearby = [...recent.slice(-20), ...unread.slice(-8)];
  const quoted = quotedId && [...recent, ...unread].find((m) => messageIdOf(m) === quotedId);
  for (const m of [quoted, ...nearby.reverse()]) {
    if (!m || m === target || (targetId && messageIdOf(m) === targetId)) continue;
    const text = messageText(m).slice(0, 200);
    const linked = m === quoted || (targetId && String(m.replyToMessageId ?? '') === targetId);
    const near = Math.abs(Number(m.time) - Number(target.time)) <= NEARBY_MESSAGE_MS;
    const sameTurn = !m.isSelf && !m.addressedElsewhere && near
      && ((!quotedId && sameSpeaker(m) && briefFollowup) || textOverlap(targetText, text) >= 0.22);
    if (!linked && !sameTurn) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    texts.push(text);
    if (texts.length >= 5) break;
  }
  return { targetText, contextTexts: texts };
}

const SEND_REQUEST = /^(?:麻烦|劳驾|请|能不能|可不可以|可以|给我|帮我|你|也|再|就|直接|给大家)*\s*(?:重发|发|来一张|来张|来个|贴|甩|我想看看?)(?:一个|一张|一下|一遍|一次|下|张|个|出|给我)*\s*/u;
const SEND_NAMED_REQUEST = /^(?:麻烦|请|能不能|可以|给我|帮我|你)*\s*把\s*(.+?)\s*(?:再发|重发|发)(?:一遍|一次|一下|给我)?[吧嘛吗。！!？?]*$/u;
const STICKER_REF = /^[\s「『“"《（(]*(.*?)[\s」』”"》）)？，。！?!.]*$/u;

export function explicitStickerRequest(state, replyToMessageId, entry, entries) {
  if (!(state?.wakeSeqAt > 0)) return '';
  const active = state.activeWakeMessage ?? state.pendingWakeMessage;
  const replied = replyToMessageId && (state.unread ?? []).find((m) => !m.isSelf
    && Number(m.seq) <= state.wakeSeqAt && messageIdOf(m) === String(replyToMessageId));
  const request = replied || active;
  const requestId = messageIdOf(request);
  if (!requestId || request.isSelf || request.addressedElsewhere || requestId === state.lastStickerRepeatRequestId) return '';
  let text = messageText(request);
  if (request.atSelf) {
    text = text.replace(/^@.{1,35}?(?=请|帮我|能不能|重发|再发|发一下|发张|发一个|发一张|来张|来一张)/u, '');
  }
  text = text.replace(/^[，、：:]+\s*/, '');
  const command = SEND_REQUEST.exec(text);
  const namedCommand = SEND_NAMED_REQUEST.exec(text);
  if (!command && !namedCommand) return '';
  const entryRefs = [entry.md5, entry.id, entry.resId].filter(Boolean).map(stickerRef);

  const quoted = request.replyToMessageId && (state.recentMessages ?? []).find((m) => m.isSelf
    && messageIdOf(m) === String(request.replyToMessageId));
  if (quoted?.sticker?.id && entryRefs.includes(stickerRef(quoted.sticker.id))
    && /再发|重发|(?:发|来).{0,6}(?:这张|那张|原图|一样的|同一张)/u.test(text)) return requestId;
  const named = (namedCommand?.[1] ?? text.slice(command[0].length))
    .replace(/^(?:那个|那张|这个|这张|名叫|叫做)\s*/u, '')
    .replace(/(?:给我看看|给我|看看|好不好|行不行|可以吗|可以么|好嘛|吧|呗|嘛|吗|呀)[\s。！!？?]*$/u, '')
    .replace(/[\s，。！!？?]+$/u, '')
    .replace(/(?:的)?(?:那张|这个|这张|那只)?表情(?:包)?$/u, '')
    .match(STICKER_REF)?.[1]?.trim();
  const ref = stickerRef(named);
  if (!ref || /^(?:个|张|那个|这张|表情包?|看看|刚才的|你喜欢的|你选的)$/u.test(ref)) return '';
  if (entryRefs.includes(ref)) return requestId;
  if (ref.length < 3) return '';
  const namedEntries = entries.filter((e) => [e.desc, e.localNote].some((label) => stickerRef(label).includes(ref)));
  const matches = new Set(namedEntries.map((e) => stickerRef(e.md5 || e.id)));
  return matches.size === 1 && matches.has(stickerRef(entry.md5 || entry.id)) ? requestId : '';
}
