// R4.7-2：Agent 回调读模型（旧只读授权 / 图片查询）。
//
// 只读：不发送、不写会话状态。发送在 `src/console/commands/agent.js`。
// 鉴权 helper（agentTokenOk / v2ToolEnabled）由路由按请求传入，避免读模型持有请求闭包。

import { formatMessageTimeTag } from '../../pipeline/message-format.js';

export function createAgentReadModel({
  cfg = {},
  live = {},
  socialV2 = { conversations: new Map() },
  findMessageMediaAsync,
  findMessageMediaForUpscale,
  fetchMediaData,
  modeAllowed: modeAllowedFn,
  log
} = {}) {
  function lookupMessageTime(key, targetId) {
    const st = socialV2?.conversations?.get?.(key);
    if (!st) return null;
    const want = String(targetId ?? '');
    if (!want) return null;
    const lists = [st.unread, st.recentMessages];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (!m) continue;
        if (String(m.messageId ?? '') === want || String(m.seq ?? '') === want) {
          const ts = Number(m.time ?? m.ts);
          if (Number.isFinite(ts) && ts > 0) return ts;
        }
      }
    }
    return null;
  }
  /** POST /api/authorize/read：旧只读工具的授权检查。 */
  function authorize({ key, token, agentTokenOk } = {}) {
    const keyMatch = /^(group|private):(\d+)$/.exec(key);
    if (!keyMatch) return { ok: false, status: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    if (live.currentMode === 'whale' && !agentTokenOk?.(key, token)) {
      return { ok: false, status: 403, error: '鲸语模式下旧只读工具不可用，请使用带会话令牌的 v2 读工具' };
    }
    if (token && !agentTokenOk?.(key, token)) return { ok: false, status: 403, error: 'agent token 无效' };
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowedFn?.(key, kind, id, cfg, live.currentMode)) {
      return { ok: false, status: 403, error: '当前模式不允许读取该会话' };
    }
    return { ok: true, key };
  }

  /** GET /api/images/message：图片/表情查询（本地缓存优先，未命中回源）。 */
  async function messageImages({ key, messageId, agentToken = '', agentTokenOk, toolEnabled, raw = false, upscaleTarget = false } = {}) {
    const keyMatch = /^(group|private):(\d+)$/.exec(key);
    if (!keyMatch) return { ok: false, status: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    if (!messageId) return { ok: false, status: 400, error: 'messageId 不能为空' };
    if (!agentToken) return { ok: false, status: 403, error: '鲸语模式读取图片必须携带 agent token' };
    if (agentToken && !agentTokenOk?.(key, agentToken)) return { ok: false, status: 403, error: 'agent token 无效' };
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowedFn?.(key, kind, id, cfg, live.currentMode)) {
      return { ok: false, status: 403, error: '当前模式不允许读取该会话' };
    }
    if (agentToken && !toolEnabled?.('getImages')) return { ok: false, status: 403, error: '工具未启用：qq_get_message_images' };
    try {
      // 超分专用：先按“最新一条超分请求”校正目标（引用图说超分时，目标是被引用的那条）。
      // 普通看图仍按传入 messageId 取，避免改变 qq_get_message_images 的语义。
      // raw=1 目前只有 qq_upscale_image 使用（要原始像素做超分），所以也视为超分路径，
      // 让尚未重启的旧 MCP 进程也能得到目标校正。
      const useUpscaleTarget = upscaleTarget === true || raw === true;
      const resolution = useUpscaleTarget && typeof findMessageMediaForUpscale === 'function'
        ? await findMessageMediaForUpscale(key, messageId)
        : { media: await findMessageMediaAsync(key, messageId), resolvedMessageId: String(messageId), redirectedFrom: null, note: '' };
      const media = Array.isArray(resolution?.media) ? resolution.media : [];
      const resolvedId = resolution?.resolvedMessageId || String(messageId);
      const msgTime = lookupMessageTime(key, resolvedId) ?? lookupMessageTime(key, messageId);
      const messageTimeText = msgTime ? formatMessageTimeTag(msgTime) : '';
      const base = {
        ok: true,
        messageId,
        resolvedMessageId: resolvedId,
        redirectedFrom: resolution?.redirectedFrom || null,
        ...(msgTime ? { messageTime: msgTime } : {}),
        ...(messageTimeText ? { messageTimeText } : {})
      };
      if (!media.length) {
        return { ...base, media: [], images: [], note: resolution?.note || '该消息没有可读取的图片/表情元数据' };
      }
      // raw=1：跳过缩放/抽帧，返回原图（供 qq_upscale_image 做超分）
      const images = await fetchMediaData(media, { raw: raw === true });
      return { ...base, media, images, ...(resolution?.note ? { note: resolution.note } : {}) };
    } catch (error) {
      try { log?.(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`); } catch { /* 日志失败不影响返回 */ }
      return { ok: false, status: 500, error: `图片查询失败：${error?.message ?? error}` };
    }
  }

  return { authorize, messageImages };
}
