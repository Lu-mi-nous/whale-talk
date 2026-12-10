// 传输侧注入的具名桥接服务：不向插件提供任意 URL/请求方法入口。
// agentApi 继续承担原有桥接认证与 HTTP 错误处理。
export function createSlangMcpServices(agentApi) {
  return {
    query({ key, token, q }) {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      return agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, {
        headers: { 'x-agent-token': token }
      });
    },
    submit({ key, token, content, context }) {
      return agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
    }
  };
}

export function createMediaMcpServices(agentApi) {
  const imageReport = (endpoint, timeoutMs, { key, token, refresh, view, metric, range }) => {
    const query = new URLSearchParams({ key });
    if (refresh) query.set('refresh', '1');
    if (view) query.set('view', String(view));
    if (metric) query.set('metric', String(metric));
    if (range) query.set('range', String(range));
    return agentApi(`${endpoint}?${query}`, { headers: { 'x-agent-token': token }, timeoutMs });
  };
  return {
    featureMenu: payload => imageReport('/api/socialV2/send-feature-menu', 120000, payload),
    tokenReport: ({ fresh, view, metric, range, ...payload }) => imageReport('/api/socialV2/token-report', 180000, { ...payload, refresh: fresh, view, metric, range }),
    githubShot: ({ key, token, url }) => agentApi('/api/socialV2/github-shot', {
      method: 'POST', body: JSON.stringify({ key, url }),
      headers: { 'x-agent-token': token }, timeoutMs: 180000
    })
  };
}

export function createImagesMcpServices(agentApi) {
  const post = (endpoint, payload, timeoutMs) => agentApi(endpoint, {
    method: 'POST', body: JSON.stringify(payload), headers: { 'x-agent-token': payload.token },
    ...(timeoutMs ? { timeoutMs } : {})
  });
  return {
    preflight({ key, token, tags, sources }) {
      const q = new URLSearchParams({ key });
      if (tags) q.set('tags', String(tags));
      if (sources) q.set('sources', String(sources));
      return agentApi(`/api/socialV2/image-preflight?${q}`, { headers: { 'x-agent-token': token }, timeoutMs: 20000 });
    },
    archive: ({ key, token, id }) => post('/api/socialV2/archive-image', { key, token, ...(id ? { id } : {}) }, 120000),
    source({ key, token, id }) {
      const q = new URLSearchParams({ key });
      if (id) q.set('id', String(id));
      return agentApi(`/api/socialV2/image-source?${q}`, { headers: { 'x-agent-token': token }, timeoutMs: 20000 });
    },
    reverseSearch({ key, token, messageId, id }) {
      const q = new URLSearchParams({ key });
      if (messageId) q.set('messageId', String(messageId));
      if (id) q.set('id', String(id));
      return agentApi(`/api/socialV2/reverse-search?${q}`, { headers: { 'x-agent-token': token }, timeoutMs: 90000 });
    },
    // token 必须进 payload：post() 从 payload.token 取请求头；漏掉会被
    // Headers 构造器强转成字面量 "undefined"，桥接侧 403「agent token 无效」
    // （2026-11-07 实测 qq_send_image 因此连续失败，图翻到了也发不出）。
    reject: ({ key, token, id, reason }) => post('/api/socialV2/reject-image', { key, token, ...(id ? { id } : {}), ...(reason ? { reason } : {}) }, 20000),
    send: ({ key, token, tags, sources, mode, replyToMessageId }) =>
      post('/api/socialV2/send-image', { key, token, tags: tags ?? [], sources, mode, replyToMessageId }, 180000),
    refresh: ({ key, token }) => post('/api/socialV2/refresh-image-lib', { key, token }, 180000)
  };
}

export function createStickersMcpServices(agentApi) {
  const post = (endpoint, payload, timeoutMs) => agentApi(endpoint, {
    method: 'POST', body: JSON.stringify(payload), headers: { 'x-agent-token': payload.token },
    ...(timeoutMs ? { timeoutMs } : {})
  });
  return {
    list({ key, token, query, count, refresh }) {
      const q = new URLSearchParams({ key });
      if (query) q.set('query', String(query));
      if (count != null) q.set('count', String(count));
      if (refresh) q.set('refresh', '1');
      return agentApi(`/api/socialV2/sticker-list?${q}`, { headers: { 'x-agent-token': token } });
    },
    image({ key, token, stickerId }) {
      const q = new URLSearchParams({ key, stickerId: String(stickerId) });
      return agentApi(`/api/socialV2/sticker-image?${q}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
    },
    send: ({ key, token, stickerId, replyToMessageId, atUserId }) =>
      post('/api/socialV2/send-sticker', { key, token, stickerId: String(stickerId), replyToMessageId, exactReplyId: true, atUserId: atUserId ?? null }, 300000),
    collect: ({ key, token, messageId, remark }) =>
      post('/api/socialV2/collect-sticker', { key, token, messageId: String(messageId), remark: remark || '' }, 60000),
    note({ key, token, stickerId, note, tags, usage }) {
      const payload = { key, token, stickerId: String(stickerId) };
      if (note !== undefined && note !== null) payload.note = String(note);
      if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
      if (usage !== undefined && usage !== null) payload.usage = String(usage);
      return post('/api/socialV2/sticker-note', payload);
    },
    remove: ({ key, token, stickerId }) => post('/api/socialV2/sticker-delete', { key, token, stickerId: String(stickerId) }),
    remark: ({ key, token, stickerId, remark }) =>
      post('/api/socialV2/sticker-remark', { key, token, stickerId: String(stickerId), remark: String(remark || '') })
  };
}

export function createTtsMcpServices(agentApi) {
  return {
    send({ key, token, text, inReplyTo, voice }) {
      return agentApi('/api/socialV2/send-voice', {
        method: 'POST', body: JSON.stringify({ key, text: String(text ?? ''), ...(inReplyTo != null ? { inReplyTo } : {}), voice }),
        headers: { 'x-agent-token': token }, timeoutMs: 210000
      });
    }
  };
}

export function createUpscaleMcpServices(agentApi) {
  return {
    messageImage({ key, messageId, token }) {
      const q = new URLSearchParams({ key, messageId: String(messageId), raw: '1', upscaleTarget: '1' });
      return agentApi(`/api/images/message?${q}`, {
        headers: token ? { 'x-agent-token': token } : {}, timeoutMs: 180000
      });
    },
    publish({ key, token, data }) {
      return agentApi('/api/socialV2/send-upscaled', {
        method: 'POST', headers: token ? { 'x-agent-token': token } : {},
        body: JSON.stringify({ key, token, data }), timeoutMs: 120000
      });
    }
  };
}

export function createXPostsMcpServices(agentApi) {
  return {
    fetch({ key, token, handle, count, date, lastHours }) {
      return agentApi('/api/socialV2/fetch-x-posts', {
        method: 'POST', body: JSON.stringify({ key, handle, count, date, lastHours }),
        headers: { 'x-agent-token': token }, timeoutMs: 180000
      });
    }
  };
}

export function createBiliMcpServices(agentApi) {
  const post = (endpoint, payload, timeoutMs) => agentApi(endpoint, {
    method: 'POST', body: JSON.stringify(payload), headers: { 'x-agent-token': payload.token },
    ...(timeoutMs ? { timeoutMs } : {})
  });
  return {
    record: ({ key, token, bvid, title, owner, category, durationSec, liked, interest, tags, notes, source }) =>
      post('/api/socialV2/bili-record', { key, token, bvid, title, owner, category, durationSec, liked, interest, tags, notes, source }),
    watch: ({ key, token, url, seconds, frames }) => post('/api/socialV2/bili-watch', { key, token, url, seconds, frames }, 360000),
    search: ({ key, token, query, count, order }) => post('/api/socialV2/bili-search', { key, token, query, count, order }, 60000),
    music: ({ key, token, action, query, selectionId, index, startSeconds, seconds }) => post('/api/socialV2/bili-music', {
      key, token, action, query, selectionId, index, startSeconds, seconds
    }, action === 'play' ? 240_000 : 35_000),
    memory({ key, token, limit, likedOnly, q }) {
      const params = new URLSearchParams({ key, limit: String(limit ?? 10) });
      if (likedOnly) params.set('liked', '1');
      if (q) params.set('q', String(q));
      return agentApi(`/api/socialV2/bili-memory?${params}`, { headers: { 'x-agent-token': token } });
    }
  };
}
