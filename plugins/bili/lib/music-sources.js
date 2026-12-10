import { fetchMusicVideo, parseBiliId } from './bili.js';
import { searchVideos } from './bili-auth.js';

const SEARCH_LIMIT = 6;
const PAGE_LIMIT = 10;
const VIDEO_HOSTS = new Set(['www.bilibili.com', 'm.bilibili.com', 'bilibili.com']);

export class BiliMusicError extends Error {}

export function cleanMusicLabel(value, max = 100) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}

function pageNumber(url) {
  if (!url.searchParams.has('p')) return null;
  const rawPage = url.searchParams.get('p');
  const page = Number(rawPage);
  if (!/^\d+$/.test(rawPage) || !Number.isSafeInteger(page) || page < 1) throw new BiliMusicError('分 P 编号不正确。');
  return page;
}

function videoReference(url) {
  if (!VIDEO_HOSTS.has(url.hostname) || !/^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/.test(url.pathname)) {
    throw new BiliMusicError('请发 B 站视频链接、BV/av 号或歌名。');
  }
  return { id: parseBiliId(url.pathname), page: pageNumber(url) };
}

async function resolveReference(query, { fetchImpl, signal }) {
  if (/^BV[0-9A-Za-z]{10}$/.test(query)) return { id: { bvid: query }, page: null };
  if (/^av\d+$/i.test(query)) return { id: parseBiliId('/' + query), page: null };
  if (!/^(?:https?:\/\/|(?:www\.|m\.)?bilibili\.com\/|b23\.tv\/)/i.test(query)) return null;

  let url;
  try { url = new URL(/^https?:\/\//i.test(query) ? query : 'https://' + query); } catch {
    throw new BiliMusicError('这个 B 站链接格式不对。');
  }
  if (url.username || url.password || url.port) throw new BiliMusicError('这个 B 站链接格式不对。');
  if (url.hostname !== 'b23.tv') return videoReference(url);
  if (!/^\/[0-9A-Za-z]+\/?$/.test(url.pathname)) throw new BiliMusicError('这个 B 站短链格式不对。');
  const timeout = AbortSignal.timeout(8000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const requestedPage = pageNumber(url);
  url.protocol = 'https:';
  const response = await fetchImpl(url, { redirect: 'manual', signal: requestSignal });
  const location = response.headers.get('location');
  await response.body?.cancel();
  if (response.status < 300 || response.status >= 400 || !location) {
    throw new BiliMusicError('这个 B 站短链没能打开，可以试试完整视频链接。');
  }
  const target = videoReference(new URL(location, url));
  return { ...target, page: requestedPage ?? target.page };
}

function candidate(video, page) {
  const title = cleanMusicLabel(video.title) || video.bvid;
  const part = cleanMusicLabel(page.part);
  return {
    bvid: video.bvid,
    cid: page.cid,
    page: page.page,
    title: video.pages.length > 1 ? `${title} · P${page.page}${part ? ' ' + part : ''}` : title,
    owner: cleanMusicLabel(video.owner, 45),
    cover: String(video.pic ?? '').trim(),
    durationSec: page.durationSec,
    url: `https://www.bilibili.com/video/${video.bvid}${page.page > 1 ? '?p=' + page.page : ''}`
  };
}

export async function findMusicCandidates(query, auth, {
  fetchImpl = globalThis.fetch, search = searchVideos, videoDetails = fetchMusicVideo, signal
} = {}) {
  const reference = await resolveReference(query, { fetchImpl, signal });
  if (reference) {
    const video = await videoDetails(reference.id, { signal });
    const pages = reference.page == null ? video.pages : video.pages.filter((item) => item.page === reference.page);
    if (!pages.length) throw new BiliMusicError('没有找到这个分 P。');
    return {
      entries: pages.slice(0, PAGE_LIMIT).map((page) => candidate(video, page)),
      morePages: pages.length > PAGE_LIMIT,
      specificVideo: true
    };
  }

  const videos = await search(query, auth, { count: SEARCH_LIMIT, timeoutMs: 10000, signal });
  const details = await Promise.allSettled(videos.filter((item) => /^BV[0-9A-Za-z]{10}$/.test(item.bvid))
    .map((item) => videoDetails({ bvid: item.bvid }, { signal })));
  const entries = details.flatMap((result) => {
    if (result.status !== 'fulfilled' || !result.value.pages.length) return [];
    return [candidate(result.value, result.value.pages[0])];
  });
  if (!entries.length && details.length) throw new BiliMusicError('搜到了视频，暂时取不到它们的分 P 信息。');
  return { entries, morePages: false };
}
