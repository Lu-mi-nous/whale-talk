// OneBot HTTP 媒体/文本传输、入站语音转写与群成员名片缓存（R5-3）。
//
// 大图回传说明：SnowLuma 的 OneBot HTTP 入口有写死的 2MB 请求体上限：
//   `readRequestBody(req, maxBytes = 2 * 1024 * 1024)`
// 超限直接 destroy 连接。Buffer ≤ 1.4MB 走 base64 内联，超过则起只监听 127.0.0.1、
// 随机 16 字节令牌路径、发完即关（finally 里 close）的一次性 HTTP 服务绕开请求体限制。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { sniffImageMime } from './web-image-fetch.js';
import { safeFetchBuffer } from './safe-fetch.js';
import { escapeCqText } from './pipeline/text-normalize.js';

export const MAX_INLINE_BYTES = 1_400_000;

export async function serveTempImage(buf) {
  const token = crypto.randomBytes(16).toString('hex');
  const contentType = sniffImageMime(buf) || 'image/png';
  const srv = http.createServer((req, res) => {
    if (req.url !== `/${token}`) {
      res.writeHead(404, { connection: 'close' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': buf.length,
      connection: 'close'
    });
    res.end(buf);
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const port = srv.address()?.port;
  if (!port) {
    try { srv.close(); } catch {}
    throw new Error('临时图片服务启动失败');
  }
  srv.unref?.();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { srv.close(); } catch {}
    const t = setTimeout(() => { try { srv.closeAllConnections?.(); } catch {} }, 5000);
    t.unref?.();
  };
  return { url: `http://127.0.0.1:${port}/${token}`, close };
}

function normalizeNativeVoiceTranscript(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/g, ' ').trim();
  if (/[\uFFFD\p{Cc}\p{Cs}]/u.test(text) || !/[\p{L}\p{N}]/u.test(text)) return '';
  const sentences = text.split(/[。！？!?]+/u).map((part) => part.trim()).filter(Boolean);
  if (sentences.length >= 6 && sentences[0].length >= 5 && sentences.every((part) => part === sentences[0])) return '';
  return text;
}

export function createVoiceTranscriber({
  runtimeState,
  onebotFetchPttText,
  onebotGetRecordWav,
  fetchBuffer = safeFetchBuffer,
  withTimeout = (p) => p,
  voiceTranscriptCache = new Map(),
  log = () => {}
} = {}) {
  const inFlight = new Map();

  async function transcribeLocalVoice(key, file, url) {
    if (!runtimeState?.engines?.asr || (!file && !url)) return '';
    let buffer = null;
    try {
      if (file && !/^https?:\/\//i.test(file) && !/^file:\/\//i.test(file)) {
        buffer = await onebotGetRecordWav(file);
      } else {
        const target = file || url;
        const fetched = await fetchBuffer(target, 10 * 1024 * 1024, {
          userAgent: 'Mozilla/5.0 QQ-Bridge-ASR/1.0',
          headers: { referer: 'https://im.qq.com/' }
        });
        buffer = fetched?.buffer ?? null;
      }
    } catch (error) {
      log(`[语音] ${key} 读取语音失败：${error?.message ?? error}`);
      return '';
    }
    if (!buffer?.length) return '';
    const tmp = path.join(os.tmpdir(), `qq-voice-${crypto.randomBytes(6).toString('hex')}.wav`);
    try {
      fs.writeFileSync(tmp, buffer);
      const r = await withTimeout(runtimeState.engines.asr.transcribe(tmp), 30000, `语音转写 ${key}`);
      return String(r?.text ?? '').replace(/\s+/g, ' ').trim();
    } catch (error) {
      log(`[语音] ${key} 转写失败（保留 [语音] 占位）：${error?.message ?? error}`);
      return '';
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }

  async function resolveTranscript(key, cacheKey, qqId, file, url) {
    const started = Date.now();
    let text = '';
    let source = 'QQ 原生';
    if (onebotFetchPttText && qqId !== null) {
      try {
        text = normalizeNativeVoiceTranscript(await onebotFetchPttText(qqId));
        if (!text) log(`[语音] ${key} QQ 原生转写内容异常`);
      } catch (error) {
        log(`[语音] ${key} QQ 原生转写失败：${error?.message ?? error}`);
      }
    }
    if (!text) {
      source = '本地 ASR';
      text = await transcribeLocalVoice(key, file, url);
    }
    if (!text) return '';
    voiceTranscriptCache.set(cacheKey, text);
    while (voiceTranscriptCache.size > 200) {
      const oldest = voiceTranscriptCache.keys().next().value;
      if (oldest === undefined) break;
      voiceTranscriptCache.delete(oldest);
    }
    log(`[语音] ${key} ${source}转写 ${text.length} 字（${Date.now() - started}ms）：${text.slice(0, 40)}`);
    return text;
  }

  return async function transcribeIncomingVoice(key, messageId, segments) {
    const record = (Array.isArray(segments) ? segments : []).find((seg) => seg?.type === 'record');
    if (!record) return '';
    const file = String(record.data?.file ?? '').trim();
    const url = String(record.data?.url ?? '').trim();
    const id = String(messageId ?? '').trim();
    const numericId = /^-?[1-9]\d*$/.test(id) ? Number(id) : NaN;
    const qqId = Number.isSafeInteger(numericId) ? numericId : null;
    if (!file && !url && (qqId === null || !onebotFetchPttText)) return '';
    const cacheKey = JSON.stringify([key, qqId ?? (file || url)]);
    if (voiceTranscriptCache.has(cacheKey)) return voiceTranscriptCache.get(cacheKey);
    if (!inFlight.has(cacheKey)) {
      const pending = resolveTranscript(key, cacheKey, qqId, file, url).finally(() => inFlight.delete(cacheKey));
      inFlight.set(cacheKey, pending);
    }
    return inFlight.get(cacheKey);
  };
}

export function createOneBotDelivery({
  cfg,
  getBot,
  getSelfQQ = () => '',
  runtimeState,
  knownAgentTokens = new Set(),
  recordSentMessage = () => {},
  withTimeout = (p) => p,
  fetchImpl = globalThis.fetch,
  log = () => {},
  now = Date.now
} = {}) {
  const httpBase = () => String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const authHeaders = () => ({
    'content-type': 'application/json',
    ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
  });

  async function onebotSendImageFile(key, filePath, info = {}) {
    const [kind, id] = String(key).split(':');
    if (kind !== 'group' && kind !== 'private') throw new Error(`会话 key 格式错误：${key}`);
    let fileRef;
    let tempHost = null;
    if (Buffer.isBuffer(filePath)) {
      if (filePath.length <= MAX_INLINE_BYTES) {
        fileRef = `base64://${filePath.toString('base64')}`;
      } else {
        tempHost = await serveTempImage(filePath);
        fileRef = tempHost.url;
      }
    } else {
      const abs = path.resolve(filePath);
      if (!fs.existsSync(abs)) throw new Error(`图片文件不存在：${abs}`);
      fileRef = `file://${abs}`;
    }
    try {
      const segments = [{ type: 'image', data: { file: fileRef } }];
      const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
      const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
      const res = await fetchImpl(`${httpBase()}/${action}`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(120000)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
        throw new Error(`发图失败: ${body.wording || body.retcode || res.status}`);
      }
      recordSentMessage(key, body.data, info?.label ?? `［X推送］${info?.post?.id ?? ''}`);
      return body.data;
    } finally {
      if (tempHost) tempHost.close();
    }
  }

  async function onebotSendVideoFile(key, filePath, info = {}) {
    const [kind, id] = String(key).split(':');
    if (kind !== 'group' && kind !== 'private') throw new Error(`会话 key 格式错误：${key}`);
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) throw new Error(`视频文件不存在：${abs}`);
    const st = fs.statSync(abs);
    if (!st.size) throw new Error('视频文件为空');
    const segments = [{ type: 'video', data: { file: `file://${abs}` } }];
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const res = await fetchImpl(`${httpBase()}/${action}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(300000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      throw new Error(`发视频失败: ${body.wording || body.retcode || res.status}`);
    }
    recordSentMessage(key, body.data, `［X视频］${info?.post?.id ?? ''}`);
    return body.data;
  }

  async function onebotSendVoiceFile(key, filePath, info = {}) {
    const [kind, id] = String(key).split(':');
    if (kind !== 'group' && kind !== 'private') throw new Error(`会话 key 格式错误：${key}`);
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) throw new Error(`语音文件不存在：${abs}`);
    const st = fs.statSync(abs);
    if (!st.size) throw new Error('语音文件为空');
    const segments = [{ type: 'record', data: { file: `file://${abs}` } }];
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const res = await fetchImpl(`${httpBase()}/${action}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(60000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const error = new Error(`发语音失败: ${body.wording || body.retcode || res.status}`);
      error.deliveryRejected = body.status === 'failed' && Number.isInteger(body.retcode) && body.retcode !== 0;
      throw error;
    }
    recordSentMessage(key, body.data, `［语音］${info?.text?.slice(0, 20) ?? ''}`);
    return body.data;
  }

  async function onebotSendAudioDownload(key, filePath, { name } = {}) {
    const target = /^(group|private):([1-9]\d*)$/.exec(key);
    if (!target || !Number.isSafeInteger(Number(target[2]))) throw new Error('文件发送会话无效');
    const abs = path.resolve(filePath);
    const st = fs.statSync(abs);
    if (path.extname(abs) !== '.m4a' || !st.isFile() || !st.size) throw new Error('可下载音频文件无效');
    const [, kind, id] = target;
    const isGroup = kind === 'group';
    const action = isGroup ? 'upload_group_file' : 'upload_private_file';
    const params = { [isGroup ? 'group_id' : 'user_id']: Number(id), file: abs, name: name || 'B站音频.m4a' };
    const res = await fetchImpl(`${httpBase()}/${action}`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify(params), signal: AbortSignal.timeout(120000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0 || !body.data?.file_id) {
      const error = new Error('OneBot 音频文件上传失败');
      error.deliveryRejected = body.status === 'failed' && Number.isInteger(body.retcode) && body.retcode !== 0;
      throw error;
    }
    recordSentMessage(key, body.data, `［B站音频文件］${params.name}`);
    return body.data;
  }

  async function onebotGetRecordWav(file) {
    const res = await fetchImpl(`${httpBase()}/get_record`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ file: String(file), out_format: 'wav' }),
      signal: AbortSignal.timeout(30000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0 || !body.data?.base64) {
      throw new Error(body.wording || `get_record 失败(${res.status})`);
    }
    return Buffer.from(body.data.base64, 'base64');
  }

  async function onebotFetchPttText(messageId) {
    const res = await fetchImpl(`${httpBase()}/fetch_ptt_text`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ message_id: messageId }),
      signal: AbortSignal.timeout(5000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.status !== 'ok' || body.retcode !== 0) {
      throw new Error(body?.wording || body?.message || `HTTP ${res.status} / retcode ${body?.retcode ?? '无'}`);
    }
    return body.data?.text;
  }

  const transcribeIncomingVoice = createVoiceTranscriber({
    runtimeState,
    onebotFetchPttText,
    onebotGetRecordWav,
    withTimeout,
    log
  });

  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    const rawMessage = String(message ?? '');
    if (segments.some((s) => s.type === 'at')) {
      const lead = /^[ \t\u3000\r\n]/.test(rawMessage);
      if (!lead) segments.push({ type: 'text', data: { text: ' ' } });
    }
    const hasKnownToken = [...knownAgentTokens].some((t) => t && rawMessage.includes(t));
    if (hasKnownToken) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    segments.push({ type: 'text', data: { text: escapeCqText(rawMessage) } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const res = await fetchImpl(`${httpBase()}/${action}`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
      throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
    }
    recordSentMessage(`${kind}:${id}`, body.data, rawMessage);
    return body.data;
  }

  let emojiCatalogCache;
  function emojiCatalogIds() {
    if (emojiCatalogCache !== undefined) return emojiCatalogCache;
    emojiCatalogCache = null;
    try {
      const p = cfg.socialV2?.emojiReact?.catalogPath || 'C:/SnowLuma/data/sys-face-catalog.json';
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const ids = new Set();
      for (const pack of raw.packs ?? []) {
        for (const e of pack.emojis ?? []) if (e?.qSid != null) ids.add(String(e.qSid));
      }
      if (ids.size) emojiCatalogCache = ids;
    } catch {}
    return emojiCatalogCache;
  }

  async function setEmojiLike(groupId, messageId, emojiId, set = true) {
    try {
      const res = await fetchImpl(`${httpBase()}/set_msg_emoji_like`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ message_id: Number(messageId), emoji_id: String(emojiId), set: set === true }),
        signal: AbortSignal.timeout(15000)
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.retcode !== 0) {
        log(`贴表情失败 (group:${groupId} msg:${messageId} emoji:${emojiId}): ${body.wording || body.retcode || res.status}`);
        return false;
      }
      return true;
    } catch (error) {
      log(`贴表情异常 (group:${groupId} msg:${messageId}): ${error?.message ?? error}`);
      return false;
    }
  }

  const groupMemberNameCache = new Map();
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const cur = now();
    for (const [k, v] of groupMemberNameCache) {
      if (cur - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }

  async function resolveGroupMemberName(groupId, userId) {
    const cacheKey = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(cacheKey);
    if (hit && now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    const bot = getBot?.();
    if (!bot) return null;
    try {
      let name = null;
      try {
        const info = await bot.getGroupMemberInfo(Number(groupId), Number(userId));
        name = info?.card || info?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(cacheKey, { name, ts: now() });
        pruneGroupMemberNameCache();
        return name;
      }
      const list = await bot.getGroupMemberList(Number(groupId));
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const cur = now();
      for (const m of members) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: cur });
      }
      pruneGroupMemberNameCache();
      return groupMemberNameCache.get(cacheKey)?.name ?? null;
    } catch {
      return null;
    }
  }

  const selfCardCache = new Map();
  const selfCardPending = new Map();
  const SELF_CARD_TTL_MS = 10 * 60 * 1000;

  function selfCardOf(key) {
    if (!key || !key.startsWith('group:')) return '';
    const hit = selfCardCache.get(key.slice(6));
    return hit && now() - hit.at < SELF_CARD_TTL_MS ? hit.card : '';
  }

  async function ensureSelfCardV2(key) {
    const selfQQ = getSelfQQ();
    if (!key || !key.startsWith('group:') || !selfQQ) return '';
    const gid = key.slice(6);
    const hit = selfCardCache.get(gid);
    if (hit && now() - hit.at < SELF_CARD_TTL_MS) return hit.card;
    if (selfCardPending.has(gid)) return selfCardPending.get(gid);
    const p = (async () => {
      try {
        const name = await resolveGroupMemberName(gid, selfQQ);
        if (name) selfCardCache.set(gid, { card: String(name), at: now() });
        return name ? String(name) : '';
      } catch {
        return '';
      } finally {
        selfCardPending.delete(gid);
      }
    })();
    selfCardPending.set(gid, p);
    return p;
  }

  return {
    onebotSend,
    onebotSendImageFile,
    onebotSendVideoFile,
    onebotSendVoiceFile,
    onebotSendAudioDownload,
    onebotGetRecordWav,
    transcribeIncomingVoice,
    serveTempImage,
    emojiCatalogIds,
    setEmojiLike,
    resolveGroupMemberName,
    selfCardOf,
    ensureSelfCardV2
  };
}
