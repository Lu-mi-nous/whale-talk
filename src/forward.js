// 合并转发消息（合并聊天记录）相关纯函数：
// - 从 OneBot 消息段中提取并清洗 forward id
// - 把 SnowLuma `get_forward_msg` 返回结果格式化为适合 AI 阅读的紧凑结构
// - 暴露每条消息里的图片/表情元数据与嵌套 forward id，供桥接/MCP 进一步读取
//
// 安全原则：
// - forward id 只允许安全字符，长度受限，避免把任意内容当参数传给 OneBot/日志
// - 只格式化，不访问网络；调用方负责“id 必须来自当前会话已见消息”的校验

import { hideXLinks, isXResourceUrl } from './plugin-api/x-links.js';

export function sanitizeForwardId(value) {
  const s = String(value ?? '').trim();
  if (!s || s.length > 256) return '';
  // 仅用于 OneBot JSON 参数：允许常见 QQ 资源 id 字符，拒绝空白/控制字符。
  if (!/^[\w:.\-/=+@]+$/.test(s)) return '';
  return s;
}

// 从单个 forward 消息段 data 中取 id，供 segmentsToText 与 extractForwardIds 共用。
export function forwardIdFromData(data) {
  const d = data && typeof data === 'object' ? data : {};
  return sanitizeForwardId(d?.id ?? d?.res_id ?? d?.file_id ?? d?.forward_id ?? '');
}

export function extractForwardIds(segments) {
  if (!Array.isArray(segments)) return [];
  const out = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object' || seg.type !== 'forward') continue;
    const id = forwardIdFromData(seg.data);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function segmentText(seg) {
  if (typeof seg === 'string') return seg;
  if (!seg || typeof seg !== 'object') return '';
  const d = seg.data ?? {};
  switch (seg.type) {
    case 'text': return String(d.text ?? '');
    case 'at': return d.qq === 'all' ? '@全体成员' : `@${d.qq ?? ''}`;
    case 'face': return `[表情${d.id ?? ''}]`;
    case 'image': return '[图片]';
    case 'record': return '[语音]';
    case 'video': return '[视频]';
    case 'file': return `[文件${d.name ?? ''}]`;
    case 'reply': return '[引用]';
    case 'forward': return '[转发]';
    case 'json': return '[卡片消息]';
    default: return `[${seg.type ?? '未知'}]`;
  }
}

function sanitizeCqString(s) {
  // 如果 get_forward_msg 返回的是 CQ 字符串，转为占位符，避免把 CQ 码原样塞给 AI。
  return hideXLinks(String(s ?? '').replace(/\[CQ:[^\]]*\]/gi, '[媒体]'));
}

function contentToText(content) {
  if (typeof content === 'string') return sanitizeCqString(content);
  if (Array.isArray(content)) return sanitizeCqString(content.map(segmentText).join('').trim());
  if (content && typeof content === 'object') {
    // 兼容单条 segment 对象（例如 { type:'text', data:{...} }）
    if (content.type) return sanitizeCqString(segmentText(content).trim());
    if (typeof content.text === 'string') return sanitizeCqString(content.text);
    if (Array.isArray(content.content)) return sanitizeCqString(content.content.map(segmentText).join('').trim());
  }
  return '';
}

export function nodeText(node) {
  if (!node || typeof node !== 'object') return '';
  // 标准 OneBot 转发节点：{ type:'node', data:{ name, uin, time, content } }
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const topContent = node.message ?? node.content ?? node.text;
  const dataContent = data.message ?? data.content ?? data.text;
  const text = contentToText(topContent) || contentToText(dataContent);
  return text;
}

function senderName(node) {
  if (!node || typeof node !== 'object') return '';
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const sender = node.sender;
  if (sender && typeof sender === 'object') {
    const name = sender.nickname || sender.card || sender.user_id || '';
    if (name) return String(name).slice(0, 100);
  }
  if (typeof sender === 'string' && sender) return String(sender).slice(0, 100);
  const name = data.name || data.nickname || data.card || data.uin || data.user_id || node.name || node.nickname || '';
  return String(name ?? '').slice(0, 100);
}

function senderUserId(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const sender = node.sender;
  const uid = sender && typeof sender === 'object' ? sender.user_id : data.uin ?? data.user_id ?? node.uin ?? node.user_id;
  return uid != null ? String(uid) : null;
}

function nodeTime(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const t = node.time ?? data.time;
  return t != null ? Number(t) : null;
}

function nodeMessageId(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const id = node.message_id ?? node.messageId ?? data.message_id ?? data.id ?? null;
  return id != null ? String(id) : null;
}

function nodeMessageSeq(node) {
  if (!node || typeof node !== 'object') return null;
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const seq = node.message_seq ?? node.messageSeq ?? data.message_seq ?? data.seq ?? null;
  return seq != null ? String(seq) : null;
}

function nodeContent(node) {
  if (!node || typeof node !== 'object') return [];
  const data = node.data && typeof node.data === 'object' ? node.data : {};
  const topContent = node.message ?? node.content ?? node.text;
  const dataContent = data.message ?? data.content ?? data.text;
  for (const content of [topContent, dataContent]) {
    if (Array.isArray(content)) return content;
    if (content?.type) return [content];
    if (Array.isArray(content?.content)) return content.content;
  }
  return [];
}

function segmentMedia(seg) {
  if (!seg || typeof seg !== 'object') return null;
  const d = seg.data ?? {};
  if (seg.type === 'image') {
    const file = String(d.file ?? d.file_id ?? d.filename ?? '');
    const url = String(d.url ?? d.src ?? '');
    if (isXResourceUrl(url) || isXResourceUrl(file)) return null;
    if (file || url) return { kind: 'image', file: file || undefined, url: url || undefined };
  }
  if (seg.type === 'face') {
    const faceId = String(d.id ?? d.face_id ?? '');
    if (faceId) return { kind: 'face', faceId };
  }
  return null;
}

function segmentNestedForwardId(seg) {
  if (!seg || typeof seg !== 'object' || seg.type !== 'forward') return null;
  return forwardIdFromData(seg.data);
}

// 从一段消息内容（数组）中提取图片/表情与嵌套转发 id。
function collectSegmentMeta(content) {
  const media = [];
  const nestedForwardIds = [];
  if (!Array.isArray(content)) return { media, nestedForwardIds };
  for (const seg of content) {
    const m = segmentMedia(seg);
    if (m) media.push(m);
    const nested = segmentNestedForwardId(seg);
    if (nested && !nestedForwardIds.includes(nested)) nestedForwardIds.push(nested);
  }
  return { media, nestedForwardIds };
}

// 新消息已有独立字段。旧消息仅从同会话的引用目标补取，避免从聊天文本猜 id。
export function quotedForwardIdsOf(message, recentMessages = []) {
  if (Array.isArray(message?.quotedForwardIds)) return message.quotedForwardIds;
  const ref = message?.replyToMessageId;
  if (!ref) return [];
  const target = recentMessages.find(m => m?.messageId != null && String(m.messageId) === String(ref));
  return Array.isArray(target?.forwardIds) ? target.forwardIds : [];
}

export function forwardMediaPage(data, offset = 0) {
  const records = [data, ...(data?.nestedPreviews || [])];
  const images = new Map();
  for (const [recordIndex, record] of records.entries()) {
    for (const message of record?.messages || []) {
      for (const media of message?.media || []) {
        const ref = media?.url || media?.file || media?.faceId;
        if (!ref) continue;
        const key = media.kind + ':' + ref;
        if (!images.has(key)) {
          images.set(key, { media, source: { id: record.id, recordIndex, index: message.index } });
        }
      }
    }
  }
  const entries = [...images.values()].slice(offset, offset + 5);
  const next = offset + entries.length;
  return {
    page: entries.map((entry) => entry.media),
    sources: entries.map((entry) => entry.source),
    total: images.size,
    nextMediaOffset: next < images.size ? next : null
  };
}

// 模型通过工具取图。正文保留图片数量和所在消息，避免把下载地址挤进文本预算。
function forwardToolMessage({ media, nestedForwardIds, userId, time, messageId, messageSeq, ...entry }) {
  return {
    ...entry,
    userId: userId ?? undefined,
    time: time ?? undefined,
    messageId: messageId ?? undefined,
    messageSeq: messageSeq ?? undefined,
    mediaCount: media?.length || undefined,
    nestedForwardIds: nestedForwardIds?.length ? nestedForwardIds : undefined
  };
}

function forwardToolRecord({ id, depth, total, messageOffset, nextMessageOffset, truncated, textTruncated, messages, error }) {
  return {
    id,
    depth,
    total,
    messageOffset,
    nextMessageOffset,
    truncated: truncated || undefined,
    textTruncated: textTruncated || undefined,
    error,
    messages: messages?.map(forwardToolMessage)
  };
}

export function forwardToolText(data) {
  const previews = data.nestedPreviews || [];
  const returnedIds = new Set([data.id, ...previews.map((preview) => preview.id)]);
  const hasUnexpandedNested = [data, ...previews].some((record) => record.messages?.some(
    (message) => message.nestedForwardIds?.some((id) => !returnedIds.has(id))
  ));
  return JSON.stringify({
    ...forwardToolRecord(data),
    hasUnexpandedNested: hasUnexpandedNested || undefined,
    nestedPreviews: previews.map(forwardToolRecord)
  });
}

export function formatForwardResponse(data, options = {}) {
  const maxMessages = Math.max(1, Math.min(100, Math.floor(Number(options.maxMessages) || 50)));
  const maxCharsPerMessage = Math.max(1, Math.min(2000, Number(options.maxCharsPerMessage) || 500));
  const maxPageChars = options.maxPageChars ?? Infinity;
  const messageOffset = Number.isSafeInteger(options.messageOffset) ? Math.max(0, options.messageOffset) : 0;
  const raw = Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : []);
  const total = raw.length;
  const messages = [];
  let textTruncated = false;
  let pageChars = 0;
  const end = Math.min(total, messageOffset + maxMessages);
  for (let index = messageOffset; index < end; index++) {
    const node = raw[index];
    const fullText = nodeText(node);
    const text = fullText.slice(0, maxCharsPerMessage);
    const meta = collectSegmentMeta(nodeContent(node));
    const message = {
      index: index + 1,
      sender: senderName(node),
      userId: senderUserId(node),
      time: nodeTime(node),
      messageId: nodeMessageId(node),
      messageSeq: nodeMessageSeq(node),
      text,
      textTruncated: fullText.length > maxCharsPerMessage || undefined,
      media: meta.media,
      nestedForwardIds: meta.nestedForwardIds
    };
    const chars = JSON.stringify(forwardToolMessage(message)).length + 1;
    // 至少返回一条，确保每次续读都会向前移动。
    if (messages.length && pageChars + chars > maxPageChars) break;
    messages.push(message);
    pageChars += chars;
    textTruncated ||= message.textTruncated === true;
  }
  const next = messageOffset + messages.length;
  const nextMessageOffset = next < total ? next : null;
  return {
    total,
    messageOffset,
    nextMessageOffset,
    truncated: nextMessageOffset !== null || textTruncated,
    textTruncated,
    messages
  };
}
