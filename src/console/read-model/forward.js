// R4.7-2：转发与活跃成员读模型。
//
// 合并转发查询只登记从当前会话可见记录中发现的嵌套 id。
// agentTokenOk / v2ToolEnabled 由路由按请求传入。

const MAX_NESTED_DEPTH = 3;
const MAX_NESTED_READS = 5;

export function createForwardReadModel({
  bot,
  cfg = {},
  live = {},
  fetchMediaData,
  formatForwardResponse,
  getSocialV2State,
  log,
  modeAllowed,
  seenForwardIds
} = {}) {
  const logLine = (message, error) => { try { log?.(message, error); } catch { /* 日志失败不影响返回 */ } };

  async function readForwardPage(id, options, timeoutMs = 30000) {
    const data = await bot.raw('get_forward_msg', { id }, { timeoutMs });
    if (!Array.isArray(data) && !Array.isArray(data?.messages)) {
      throw new Error('OneBot 未返回可读取的转发记录');
    }
    return formatForwardResponse(data, options);
  }

  /** GET /api/socialV2/forward-message */
  async function forwardMessage({ key, id, messageOffset = 0, agentToken = '', agentTokenOk, toolEnabled } = {}) {
    const keyMatch = /^(group|private):(\d+)$/.exec(key);
    if (!keyMatch) return { ok: false, status: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
    if (!id) return { ok: false, status: 400, error: 'id 不能为空' };
    if (!Number.isSafeInteger(messageOffset) || messageOffset < 0) {
      return { ok: false, status: 400, error: 'messageOffset 必须是非负整数' };
    }
    if (live.currentMode !== 'whale') return { ok: false, status: 403, error: '合并转发查看仅 鲸语模式可用' };
    if (!agentToken) return { ok: false, status: 403, error: '鲸语模式读取合并转发必须携带 agent token' };
    if (!agentTokenOk?.(key, agentToken)) return { ok: false, status: 403, error: 'agent token 无效' };
    const kind = keyMatch[1];
    const num = Number(keyMatch[2]);
    if (!Number.isFinite(num) || num <= 0 || typeof modeAllowed !== 'function' || !modeAllowed(key, kind, num, cfg, live.currentMode)) {
      return { ok: false, status: 403, error: '当前模式不允许读取该会话' };
    }
    if (!toolEnabled?.('getForwardMsg')) return { ok: false, status: 403, error: '工具未启用：qq_get_forward_msg' };
    // 安全边界：只允许读取本会话确实收到过的 forward id，防止 AI 任意探测/跨会话读取
    const st = getSocialV2State(key);
    const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
    const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
    const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
    if (!seenInRecent && !seenInUnread && !seenInMemory) {
      return { ok: false, status: 404, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' };
    }
    try {
      const formatted = await readForwardPage(id, { messageOffset, maxPageChars: 4000 });
      if (messageOffset > 0 && messageOffset >= formatted.total) {
        return { ok: false, status: 400, error: '正文续读位置超出范围，请从首条重新读取' };
      }
      const nestedPreviews = [];
      const discovered = new Set([id]);
      const queue = [];
      function discover(record, depth) {
        for (const message of record.messages || []) {
          for (const childId of message.nestedForwardIds || []) {
            if (discovered.has(childId)) continue;
            discovered.add(childId);
            if (depth <= MAX_NESTED_DEPTH && queue.length < MAX_NESTED_READS) {
              queue.push({ id: childId, depth });
            }
          }
        }
      }

      // 逐层展开。保留没有展开的 id，以便模型按原会话读取下一层。
      discover(formatted, 1);
      for (const child of queue) {
        try {
          const preview = await readForwardPage(child.id, { maxMessages: 12, maxPageChars: 1000 }, 10000);
          nestedPreviews.push({ ...child, ...preview });
          discover(preview, child.depth + 1);
        } catch (error) {
          logLine(`嵌套转发读取失败 ${key} ${child.id}:`, error?.message ?? error);
          nestedPreviews.push({ ...child, error: '子转发读取失败，可用此 id 单独重试' });
        }
      }
      if (discovered.size > 1) {
        if (!agentTokenOk(key, agentToken)) return { ok: false, status: 403, error: 'agent token 无效' };
        const seen = seenForwardIds.get(key) ?? new Set();
        for (const childId of discovered) {
          if (childId !== id) seen.add(childId);
        }
        while (seen.size > 1000) seen.delete(seen.values().next().value);
        seenForwardIds.set(key, seen);
      }
      return { ok: true, key, id, ...formatted, nestedPreviews };
    } catch (error) {
      logLine(`合并转发查询失败 ${key} ${id}:`, error?.message ?? error);
      return { ok: false, status: 500, error: `合并转发查询失败：${error?.message ?? error}` };
    }
  }

  /** POST /api/socialV2/forward-media */
  async function forwardMedia({ key, media = [], agentToken = '', agentTokenOk, toolEnabled } = {}) {
    if (agentToken && !agentTokenOk?.(key, agentToken)) return { ok: false, status: 403, error: 'agent token 无效' };
    if (agentToken && !toolEnabled?.('getForwardMsg')) return { ok: false, status: 403, error: '工具未启用：qq_get_forward_msg' };
    if (live.currentMode !== 'whale') return { ok: false, status: 403, error: '转发媒体读取仅 鲸语模式可用' };
    if (!media.length) return { ok: true, key, media: [], images: [] };
    try {
      const images = await fetchMediaData(media);
      return { ok: true, key, media, images };
    } catch (error) {
      logLine(`转发媒体读取失败 ${key}:`, error?.message ?? error);
      return { ok: false, status: 500, error: `转发媒体读取失败：${error?.message ?? error}` };
    }
  }

  /** GET /api/socialV2/active-members：按发言次数与最近时间排序。 */
  function activeMembers({ key, limit, agentToken = '', agentTokenOk, toolEnabled } = {}) {
    const lim = Math.min(20, Math.max(1, Number(limit) || 10));
    if (agentToken && !agentTokenOk?.(key, agentToken)) return { ok: false, status: 403, error: 'agent token 无效' };
    if (agentToken && !toolEnabled?.('getActiveMembers')) return { ok: false, status: 403, error: '工具未启用：qq_get_active_members' };
    const st = getSocialV2State(key);
    const map = new Map();
    for (const m of st.recentMessages) {
      if (!m || m.isSelf) continue;
      const uid = m.userId ? String(m.userId) : '';
      const key2 = uid || String(m.sender || '未知');
      const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
      if (!cur.userId && uid) cur.userId = uid;
      cur.count += 1;
      if (m.time > cur.lastTime) cur.lastTime = m.time;
      if (m.isOwner) cur.isOwner = true;
      map.set(key2, cur);
    }
    const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, lim);
    return { ok: true, key, members };
  }

  return { forwardMessage, forwardMedia, activeMembers };
}
