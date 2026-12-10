// 超分目标解析（纯计算）。
//
// 背景（2026-10-30 group:100002015）：用户先随手发了一张动图（seq=351），
// 约 1.5 秒后又**引用**另一张静态图（messageId=694026089）说「@大肥鱼 超分」。
// 唤醒提示在 352 到达前就已生成，模型只看到 351，便把它当成超分目标，
// 回了一句「动图超不了」——真正要超分的被引用静态图完全没被处理。
//
// 这不是单纯的提示词问题：模型手里只有「最近一条图片消息」时，它的推断是合理的。
// 所以工具侧必须再用会话状态校正一次：只要**最新一条明确说超分的消息是引用消息**，
// 目标就是被引用的那条，而不是参数里更早的图片消息。
//
// 本模块只做纯计算，便于离线回归；不读取 state / 不调用 OneBot。

/** 群友明确要求超分/放大的措辞。故意收窄，避免把“图好大”之类的闲聊当成请求。 */
export const UPSCALE_REQUEST_RE = /超分|放大|高清|清晰度?|分辨率|变清楚|拉大|大图/;

/**
 * 从 OneBot 消息段里取被引用/回复的消息 id。
 * @param {Array} segments
 * @returns {string|null}
 */
export function extractReplyToMessageId(segments) {
  for (const seg of Array.isArray(segments) ? segments : []) {
    if (!seg || typeof seg !== 'object') continue;
    if (seg.type !== 'reply' || seg.data?.id == null) continue;
    const id = String(seg.data.id).trim();
    if (id) return id;
  }
  return null;
}

/**
 * 从引用提示文案里兜底取被引用消息 id。
 *
 * 为什么需要：历史会话（本次修复前写入的 recentMessages）没有 replyToMessageId 字段，
 * 而引用文案由 `quoted-media.js` 统一生成，里面一定带 `messageId="..."`。
 * 只认 `[引用` 开头的消息，避免把普通聊天里恰好出现的 messageId= 当成目标。
 *
 * @param {string} text
 * @returns {string}
 */
export function extractQuotedMessageIdFromText(text) {
  const s = String(text ?? '');
  if (!s.includes('[引用')) return '';
  const m = s.match(/messageId="(-?\d+)"/);
  return m ? m[1] : '';
}

/**
 * 找“最新一条明确要求超分、且引用了某条消息”的请求。
 *
 * 只检查**最新一条实质性的群友消息**，不向更早的历史回溯：
 * 如果用户在这条超分请求之后又说了别的话，就不应该再拿旧请求去改工具目标。
 * 拍一拍/空文本不算“实质消息”，跳过继续往前看。
 *
 * @param {Array} recentMessages 社交状态里的 recentMessages
 * @param {{now?:number, windowMs?:number}} [opts]
 * @returns {{request:object, targetMessageId:string, requestMessageId:string, requestedAt:number}|null}
 */
export function latestUpscaleQuoteTarget(recentMessages, opts = {}) {
  const list = Array.isArray(recentMessages) ? recentMessages : [];
  const now = Number(opts.now) || Date.now();
  // windowMs: 0 = 不按时间过滤（明确传 0 时才这样；默认 5 分钟）
  const windowMs = opts.windowMs === 0 ? 0 : Math.max(0, Number(opts.windowMs) || 5 * 60 * 1000);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || typeof m !== 'object' || m.isSelf) continue;
    if (m.kind === 'poke') continue;
    const text = String(m.plain || m.text || '').trim();
    if (!text) continue;
    const at = Number(m.time) || 0;
    if (at > 0 && windowMs > 0 && now - at > windowMs) return null;
    const targetMessageId = (m.replyToMessageId != null && String(m.replyToMessageId).trim())
      || extractQuotedMessageIdFromText(m.text);
    if (!targetMessageId) return null;
    if (!UPSCALE_REQUEST_RE.test(text)) return null;
    return {
      request: m,
      targetMessageId: String(targetMessageId),
      requestMessageId: m.messageId != null ? String(m.messageId) : '',
      requestedAt: at
    };
  }
  return null;
}
