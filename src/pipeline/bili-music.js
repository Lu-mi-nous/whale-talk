import { rawTextOfMessage } from '../admin-commands.js';
import { directModeOf } from './reply-gate.js';

function musicRequestId(message) {
  const id = String(message?.messageId ?? '').trim();
  if (id && id !== '0') return `message:${id}`;
  const seq = Number(message?.seq);
  return seq > 0 ? `seq:${seq}` : null;
}

function isMusicMessage(message) {
  const text = String(message?.plain ?? message?.text ?? '').trim();
  return message && !message.isSelf && !message.poke && !/^(?:\[(?:图片|表情)\]\s*)+$/.test(text);
}

function agentMusicMessage(state) {
  const watermark = Number(state?.wakeSeqAt) || 0;
  if (!watermark) return null;
  const active = state.activeWakeMessage;
  if (state.lastWakeReason !== 'proactiveCheck' && isMusicMessage(active)
    && Number(active.seq) > 0 && Number(active.seq) <= watermark) return active;
  if (state.answeredSeqs?.some((seq) => Number(seq) === watermark)) return null;
  const atWatermark = (message) => Number(message?.seq) === watermark && isMusicMessage(message);
  return state.unread?.find(atWatermark) ?? state.recentMessages?.find(atWatermark) ?? null;
}

export function createBiliMusicDispatch({
  biliApi, getAuth, isAllowed, isTokenFused, sendQueue, sendText, sendImage, sendVoice, sendFile,
  getCoverPlugin = () => null, getAgentState, recordSent = () => {}
}) {
  function output(key, source, guard = () => true) {
    const [kind, id] = key.split(':');
    return {
      auth: getAuth(),
      cover: {
        status: () => getCoverPlugin()?.status() ?? { ok: false, error: '本地原调翻唱插件未加载。' },
        resolve: (query) => getCoverPlugin()?.resolve(query) ?? { query },
        render: (source, request, send, options) => {
          const plugin = getCoverPlugin();
          if (!plugin) throw new Error('本地原调翻唱插件未加载');
          return plugin.render(source, request, send, options);
        }
      },
      allowed: () => isAllowed(key) && guard(),
      reply: (message, allowed) => sendQueue.enqueue(key, async () => {
        if (!allowed()) return;
        const result = await sendText(kind, id, message);
        recordSent(key, message, source);
        return result;
      }),
      replyImage: typeof sendImage === 'function'
        ? (buffer, allowed) => sendQueue.enqueue(key, () => {
            if (allowed()) return sendImage(key, buffer, { label: '［B站取歌］候选歌单卡片' });
          })
        : null,
      send: (artifact, allowed) => sendQueue.enqueue(key, async () => {
        if (!allowed()) throw new Error('B 站取歌的发送条件已变更');
        const isVoice = artifact.mode !== 'file';
        const result = isVoice
          ? await sendVoice(key, artifact.path, { text: artifact.title })
          : await sendFile(key, artifact.path, { name: artifact.name });
        recordSent(key, { text: isVoice ? artifact.title : `[文件] ${artifact.name}`, isVoice }, source);
        return result;
      })
    };
  }

  return {
    handleChat({ key, cfg, event, mentions, quoteTargetIsSelf, shareCard }) {
      const selfId = String(event.self_id);
      if (mentions?.some(q => q !== selfId)) return false;
      const userId = String(event.user_id ?? '');
      if (!/^\d+$/.test(userId) || userId === selfId) return false;
      const allowNatural = key.startsWith('private:')
        || (mentions?.includes(selfId) && directModeOf(cfg, 'atMention') !== 'off')
        || (quoteTargetIsSelf && directModeOf(cfg, 'quoteSelf') !== 'off');
      const source = { messageId: event.message_id, userId };
      return biliApi.handleMusicChat({
        key, userId, text: rawTextOfMessage(event.message), shareUrl: shareCard?.url, allowNatural,
        requestId: musicRequestId(source)
      }, output(key, source));
    },
    handleAgent(request, guard = () => true) {
      const agentAllowed = () => guard() && !isTokenFused(request.key);
      const source = getAgentState ? agentMusicMessage(getAgentState(request.key)) : null;
      const requestId = musicRequestId(source);
      if (getAgentState && !requestId) {
        return { ok: false, status: 409, error: '当前回合没有新的点歌或翻唱请求。' };
      }
      return biliApi.handleMusicAgent({ ...request, requestId }, output(request.key, source, agentAllowed));
    }
  };
}
