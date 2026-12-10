import { randomUUID } from 'node:crypto';
import { withMusicAudio } from './music-audio.js';
import { BiliMusicError, findMusicCandidates } from './music-sources.js';
import { renderMusicCard } from './music-card.js';

const HELP = '发送「取歌 歌名或B站链接」，再回复序号听歌，或回复「1 下载」拿 M4A 文件。';
const CHAT_TTL_MS = 90_000;
const AGENT_TTL_MS = 300_000;
const COVER_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const COVER_REQUEST_LIMIT = 512;
const resultError = (error, status = 400) => ({ ok: false, error, status });
const coverAlreadyAccepted = () => ({ ok: true, alreadyAccepted: 'cover', message: '这条 QQ 消息的翻唱已受理。' });
const musicRequestKey = (key, requestId) => requestId ? JSON.stringify([key, requestId]) : null;
const receiptItems = (saved) => Array.isArray(saved?.items) ? saved.items : [];
const COVER_HELP = '发送「原调翻唱 歌名或B站链接」。也可在 BV 号后加起始秒和片段时长，例如「原调翻唱 BV1i2h96bEwj 73 24」。';

function parseCoverQuery(input) {
  let query = input.trim();
  const part = /\s+(整首|全曲|副歌)$/u.exec(query);
  if (part) query = query.slice(0, part.index).trim();
  const args = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+(\S+)(?:\s+(\S+))?)?$/u.exec(query);
  const reference = /^(?:BV[\da-z]{10}$|av\d+$|https?:\/\/|(?:www\.|m\.)?bilibili\.com\/|b23\.tv\/)/i;
  if (args && (args[1] || args[2] || reference.test(args[3] || ''))) query = args[1] || args[2] || args[3];
  else return { query, seconds: part && part[1] !== '副歌' ? -1 : 0, chorus: part?.[1] === '副歌' };
  return {
    query, startSeconds: Number(args[4] ?? 0), seconds: part && part[1] !== '副歌' ? -1 : Number(args[5] ?? 0),
    chorus: part?.[1] === '副歌'
  };
}

function coverTiming(request, ready, chorusStart) {
  const startSeconds = request?.chorus ? chorusStart : request?.startSeconds ?? 0;
  if (request?.chorus && chorusStart == null) throw new BiliMusicError('这版的副歌位置还没核对，请给出起始秒数。');
  const seconds = request?.seconds === 0 || request?.seconds == null ? ready.seconds : request.seconds;
  if (!Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds >= 900
      || (seconds === -1 ? startSeconds !== 0 : !Number.isInteger(seconds) || seconds < 5 || seconds > 120)) {
    throw new BiliMusicError('片段可唱 5–120 秒。整首请填起始秒 0、时长 -1。');
  }
  return { startSeconds, seconds };
}

function parseMusicCommand(text, shareUrl, allowNatural) {
  const line = String(text ?? '').trim();
  if (/^\/?取消翻唱$/.test(line)) return { action: 'cancel', mode: 'cover', explicit: true };
  const cover = /^\/?(原调翻唱|翻唱)(?:[\s:：]+(.*))?$/su.exec(line);
  if (cover && (cover[1] === '原调翻唱' || line.startsWith('/') || allowNatural)) {
    const { query, ...timing } = parseCoverQuery(cover[2]?.trim() || shareUrl || '');
    return { action: 'search', query, mode: 'cover', cover: timing, natural: true };
  }
  const search = /^\/?(取歌|搜索歌曲|下载歌曲)(?:[\s:：]+(.*))?$/su.exec(line);
  if (search) return { action: 'search', query: search[2]?.trim() || shareUrl || '', mode: search[1] === '下载歌曲' ? 'file' : 'voice' };
  const download = /^\/?下载\s+(.+)$/su.exec(line);
  if (download) return { action: 'search', query: download[1].trim(), mode: 'file' };
  if (/^\/?取消取歌$/.test(line)) return { action: 'cancel', explicit: true };
  if (line === '取消') return { action: 'cancel' };
  const pick = /^(\/?选歌\s+)?([1-9]\d?)(?:\s*下载)?$/.exec(line);
  if (pick) return { action: 'pick', index: Number(pick[2]), download: line.endsWith('下载'), explicit: !!pick[1] };
  if (!allowNatural) return null;
  const request = /^(?:(?:麻烦(?:你)?|请(?:你)?|帮我|给我)\s*)?(?:唱(?:个|一?首)|(?:来|放|播|点)一?首|点歌)[\s:：]*(.*)$/su.exec(line);
  if (!request) return null;
  const words = request[1].trim().replace(/[。！？!?~～]+$/u, '').replace(/(?:给我听听?|听听)(?:吧|啊|啦)?$/u, '').trim();
  const query = /^(?:歌|一首歌)?(?:吧|啊|啦)?$/u.test(words) ? shareUrl || '' : words.replace(/^《(.+)》$/u, '$1');
  if (/自己(?:写|编|作)|^原创(?:的)?(?:歌曲?)?$/u.test(query)) return null;
  return { action: 'search', query, mode: 'voice', natural: true };
}

function comparableTitle(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');
}

function exactMusicChoice(query, { entries, specificVideo }) {
  if (specificVideo) return entries.length === 1 ? 1 : null;
  const title = comparableTitle(query);
  if (!title) return null;
  const matches = entries.map((entry, index) => comparableTitle(entry.title) === title ? index + 1 : 0).filter(Boolean);
  return matches.length === 1 ? matches[0] : null;
}

function durationText(seconds) {
  if (!seconds) return '时长未知';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function renderChoices(selection) {
  const lines = selection.entries.map((item, i) => `${i + 1}. ${item.title} · ${durationText(item.durationSec)}${item.owner ? ' · ' + item.owner : ''}`);
  const hint = selection.mode === 'file'
    ? '90 秒内回复序号下载 M4A，回复「取消」退出。'
    : selection.mode === 'cover' ? '90 秒内回复序号选定要翻唱的版本，回复「取消翻唱」退出。'
    : '90 秒内回复序号听歌，或回复「1 下载」拿 M4A 文件。回复「取消」退出。';
  return [selection.mode === 'cover' ? '本地原调翻唱' : 'B 站取歌', ...lines,
    ...(selection.morePages ? ['这里只列前 10 个分 P，可用带 ?p= 的链接指定其他分 P。'] : []), hint].join('\n');
}

function agentChoices(selection) {
  return {
    ok: true, selectionId: selection.id, morePages: selection.morePages,
    choices: selection.entries.map(({ title, owner, page, durationSec, url }, i) => ({ index: i + 1, title, owner, page, durationSec, url }))
  };
}

export function createBiliMusic({
  enabled, find = findMusicCandidates, prepare = withMusicAudio, renderCard = renderMusicCard,
  now = Date.now, log = () => {}, coverRequestStore
}) {
  const selections = new Map();
  const jobs = new Map();
  let coverRequests;
  let running = false;

  const canUse = (io) => running && enabled() && io.allowed();
  const requests = () => coverRequests ??= receiptItems(coverRequestStore?.read());
  function hasCoverRequest(requestKey) {
    const cutoff = now() - COVER_REQUEST_TTL_MS;
    return !!requestKey && requests().some((item) =>
      item?.requestKey === requestKey && Number(item.acceptedAt) > cutoff
    );
  }

  function rememberCoverRequest(requestKey) {
    if (!requestKey) return;
    const acceptedAt = now();
    const cutoff = acceptedAt - COVER_REQUEST_TTL_MS;
    const retain = (items) => [
      ...items.filter((item) => typeof item?.requestKey === 'string' && item.requestKey !== requestKey
        && Number(item.acceptedAt) > cutoff).slice(1 - COVER_REQUEST_LIMIT),
      { requestKey, acceptedAt }
    ];
    coverRequests = retain(requests());
    try {
      coverRequestStore?.update((saved) => { saved.items = retain(receiptItems(saved)); });
    }
    catch (error) { log(`翻唱受理记录写入失败 (${error?.code || error?.name || 'Error'})`); }
  }

  function selectionOf(scope) {
    const selection = selections.get(scope);
    if (!selection || selection.expiresAt > now()) return selection;
    selections.delete(scope);
    return undefined;
  }

  function begin(scope, kind, limit, requestKey) {
    if (jobs.has(scope) || [...jobs.values()].filter(job => job.kind === kind).length >= limit) return null;
    const abort = new AbortController();
    jobs.set(scope, { kind, abort, requestKey });
    return abort;
  }

  async function search(scope, query, io, { mode, ttl, token, cover, requestKey } = {}) {
    if (!query) return resultError(mode === 'cover' ? COVER_HELP : HELP);
    if (query.length > 512) return resultError('歌名或链接太长了，可以去掉多余的分享文字再试。');
    const abort = begin(scope, 'search', 4, requestKey);
    if (!abort) return resultError(mode === 'cover' ? '正在处理取歌或翻唱请求，请稍等再试。' : '正在处理取歌请求，请稍等再试。', 429);
    selections.delete(scope);
    try {
      let source = query;
      if (mode === 'cover') {
        const ready = io.cover?.status();
        if (!ready?.ok) return resultError(ready?.error || '本地原调翻唱不可用。', 503);
        const recording = io.cover.resolve(query);
        source = recording.query;
        cover = coverTiming(cover, ready, recording.chorusStart);
      }
      const { entries, morePages, specificVideo } = await find(source, io.auth, { signal: abort.signal });
      if (abort.signal.aborted || !canUse(io)) return resultError('取歌已停止。', 409);
      if (!entries.length) return resultError('没搜到可选的歌曲，可以试试歌手加歌名。', 404);
      for (const key of selections.keys()) selectionOf(key);
      if (selections.size >= 200) selections.delete(selections.keys().next().value);
      const selection = { id: randomUUID(), query, entries, morePages, specificVideo, mode, token, cover,
        requestKey, expiresAt: now() + ttl };
      selections.set(scope, selection);
      return { ok: true, selection };
    } catch (error) {
      if (abort.signal.aborted || !canUse(io)) return resultError('取歌已停止。', 409);
      if (error instanceof BiliMusicError) return resultError(error.message);
      log(`取歌检索失败 (${error?.name || 'Error'})`);
      return resultError('暂时连不上 B 站搜索或视频详情，可以稍后再试。', 502);
    } finally {
      jobs.delete(scope);
    }
  }

  async function deliver(scope, selection, index, mode, io, timing = selection.cover) {
    const track = Number.isInteger(index) && selection.entries[index - 1];
    if (!track) return resultError(`请回复 1 到 ${selection.entries.length} 之间的序号。`);
    const isCover = mode === 'cover';
    if (isCover) {
      if (hasCoverRequest(selection.requestKey)) return coverAlreadyAccepted();
      const ready = io.cover?.status();
      if (!ready?.ok) return resultError(ready?.error || '本地原调翻唱不可用。', 503);
      try { timing = coverTiming(timing, ready); } catch (error) { return resultError(error.message); }
      if (track.durationSec > 900) return resultError('这个视频超过 15 分钟，请发歌曲的单独链接。');
      if (track.durationSec && timing.startSeconds >= track.durationSec) return resultError('起始秒超出了视频范围。');
    }
    const abort = begin(scope, isCover ? 'cover' : 'deliver', isCover ? 1 : 2, selection.requestKey);
    if (!abort) return resultError(isCover ? '我还在忙上一首，等我一下。' : '正在处理取歌请求，请稍等再试。', 429);
    const stillAllowed = () => !abort.signal.aborted && canUse(io) && (!isCover || io.cover.status().ok);
    async function run() {
      let sending = false;
      try {
        const send = (artifact) => io.send(artifact, () => {
          if (!stillAllowed()) return false;
          sending = true;
          return true;
        });
        if (isCover) {
          await io.reply(`开始翻唱《${track.title}》${timing.seconds === -1 ? '（整首）' : '（片段）'}，完成后发语音。`, stillAllowed);
          if (!stillAllowed()) return resultError('翻唱已停止。', 409);
        }
        await prepare(track, isCover ? 'source' : mode, (artifact) => {
          if (!isCover) return send(artifact);
          if (!stillAllowed()) throw new Error('翻唱已停止');
          return io.cover.render(artifact.path, timing,
            (file) => send({ path: file, mode: 'voice', title: `原调翻唱 ${track.title}` }), { signal: abort.signal });
        }, { signal: abort.signal });
        selections.delete(scope);
        return { ok: true, sent: isCover ? 'voice' : mode, title: track.title, url: track.url };
      } catch (error) {
        if (sending && error?.deliveryRejected !== true) {
          selections.delete(scope);
          return resultError('QQ 暂未确认是否发出，请先查看聊天记录。', 502);
        }
        if (!stillAllowed()) return resultError(isCover ? '翻唱已停止。' : '取歌已停止。', 409);
        if (error instanceof BiliMusicError) return resultError(error.message, 422);
        if (isCover) {
          log(`翻唱失败 (${error?.message || error?.name || 'Error'})`);
          return resultError(sending ? 'QQ 拒绝了这条翻唱语音。' : '分轨或换声失败，请稍后再试。', 502);
        }
        log(`取歌投递失败 (${error?.name || 'Error'})`);
        return resultError(mode === 'voice' ? `QQ 没能发出语音，可以试试「${index} 下载」。` : 'QQ 没能发送文件，可以稍后重试。', 502);
      } finally {
        jobs.delete(scope);
      }
    }
    if (!isCover) return run();
    // 后台任务在受理时记录。QQ 结果不确定、进程重启或会话轮换时，同一消息不会再启动渲染。
    rememberCoverRequest(selection.requestKey);
    selections.delete(scope);
    void run().then((result) => {
      if (!result.ok && result.status !== 409) return io.reply(result.error, stillAllowed);
    }).catch((error) => log(`翻唱结果通知失败 (${error?.name || 'Error'})`));
    return { ok: true, queued: 'cover', title: track.title, url: track.url, message: '受理通知和完成的语音由桥接发送。' };
  }

  async function handleChat({ key, userId, text, shareUrl, allowNatural, requestId }, io) {
    if (!userId || !canUse(io)) return false;
    const command = parseMusicCommand(text, shareUrl, allowNatural);
    if (!command) return false;
    const scope = `chat:${key}:${userId}`;
    const current = selectionOf(scope);
    const requestKey = musicRequestKey(key, requestId);
    const reply = (message, allowed = () => canUse(io)) => io.reply(message, allowed);
    if (command.action === 'cancel') {
      const job = jobs.get(scope);
      if (command.mode === 'cover' && job?.kind !== 'cover' && current?.mode !== 'cover') {
        await reply('现在没有待处理的翻唱。'); return true;
      }
      if (job?.kind === 'deliver') { await reply('音频正在处理，请稍等。'); return true; }
      if (!current && !job && !command.explicit) return false;
      job?.abort.abort();
      selections.delete(scope);
      await reply(current?.mode === 'cover' || job?.kind === 'cover' ? '已取消翻唱。'
        : current || job ? '已取消取歌。' : '现在没有待选的歌曲。');
      return true;
    }
    if (command.action === 'search') {
      if (command.mode === 'cover' && requestKey && (hasCoverRequest(requestKey)
        || current?.requestKey === requestKey || jobs.get(scope)?.requestKey === requestKey)) return true;
      if (command.natural && command.mode !== 'cover' && !command.query) {
        await reply('想听哪首？发歌名、歌词或 B 站链接都行。');
        return true;
      }
      const result = await search(scope, command.query, io, {
        mode: command.mode, ttl: CHAT_TTL_MS, cover: command.cover, requestKey
      });
      if (result.ok) {
        const selection = result.selection;
        const isCurrent = () => canUse(io) && selectionOf(scope) === selection;
        const exact = command.natural ? exactMusicChoice(command.query, selection) : null;
        if (exact && isCurrent()) {
          const played = await deliver(scope, selection, exact, command.mode, io);
          if (!played.ok && played.status !== 409) await reply(played.error);
          return true;
        }
        try {
          let cardBuffer = null;
          if (command.mode !== 'cover' && typeof io.replyImage === 'function' && typeof renderCard === 'function') {
            try {
              cardBuffer = await renderCard(selection, { log });
            } catch (renderError) {
              log(`取歌卡片渲染失败，回退文字选单 (${renderError?.message ?? renderError})`);
            }
          }
          if (Buffer.isBuffer(cardBuffer) && cardBuffer.length > 0) {
            if (isCurrent()) selection.expiresAt = now() + CHAT_TTL_MS;
            await io.replyImage(cardBuffer, isCurrent);
          } else {
            await reply(renderChoices(selection), isCurrent);
          }
        } catch (error) {
          if (selectionOf(scope) === selection) selections.delete(scope);
          throw error;
        }
      } else if (result.status !== 409) {
        await reply(command.natural && result.status === 404 ? '没搜到这首。手头有歌名或 B 站链接吗？' : result.error);
      }
      return true;
    }
    if (!current && !command.explicit) return false;
    if (current?.mode === 'cover' && command.download) {
      await reply('回复序号即可选定翻唱版本。'); return true;
    }
    const result = current
      ? await deliver(scope, current, command.index, command.download ? 'file' : current.mode, io)
      : resultError('没有待选的歌曲。' + HELP, 404);
    if (!result.ok && result.status !== 409) await reply(result.error);
    return true;
  }

  async function handleAgent({ key, token, action, query, selectionId, index, startSeconds, seconds, requestId }, io) {
    if (!canUse(io)) return resultError('当前会话无法使用 B 站取歌。', 403);
    const scope = `agent:${key}`;
    const requestKey = musicRequestKey(key, requestId);
    if ((action === 'search' || action === 'cover') && hasCoverRequest(requestKey)) return coverAlreadyAccepted();
    if (action === 'search' || (action === 'cover' && query && !selectionId)) {
      const mode = action === 'cover' ? 'cover' : 'voice';
      const result = await search(scope, String(query ?? '').trim(), io, {
        mode, ttl: AGENT_TTL_MS, token, cover: { startSeconds, seconds }, requestKey
      });
      if (!result.ok) return result;
      const exact = mode === 'cover' && exactMusicChoice(result.selection.query, result.selection);
      return exact ? deliver(scope, result.selection, exact, mode, io) : agentChoices(result.selection);
    }
    if (action !== 'play' && action !== 'cover') return resultError('请选择 search、play 或 cover。');
    const current = selectionOf(scope);
    if (!current || current.id !== selectionId || current.token !== token) return resultError('取歌候选已失效，请重新搜索。', 409);
    const timing = { startSeconds: startSeconds ?? current.cover?.startSeconds, seconds: seconds ?? current.cover?.seconds };
    return deliver(scope, current, index, action === 'cover' ? 'cover' : 'voice', io, timing);
  }

  return {
    start() { running = true; },
    stop() {
      running = false;
      selections.clear();
      for (const { abort } of jobs.values()) abort.abort();
    },
    handleChat,
    handleAgent
  };
}
