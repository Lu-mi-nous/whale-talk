// 百度贴吧帖子解析与受控读取（tieba.baidu.com/p/<tid>）。
//
// 设计原则（与 weixin-article.js / bili-auth.json 保持一致）：
//   1. 不绕过验证码/安全验证：使用用户自己配置在 state/tieba-auth.json 的百度登录态 Cookie；
//      遇到「百度安全验证」/ 登录墙 / 已删帖时如实返回 ok:false，绝不伪造正文。
//   2. 凭据隔离：Cookie 仅发送到白名单贴吧域名（*.baidu.com 中明确的贴吧主机），
//      重定向离开白名单域时绝不附带 Cookie；日志与返回值绝不包含 Cookie 明文。
//   3. 热读取：每次抓取时读取 state/tieba-auth.json，控制台保存后立即生效，无需重启桥接或 DSH。
//   4. 解析逻辑均为纯函数（parseTiebaPostHtml / parseTiebaPbJson / detectTiebaBlock），便于离线单测。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeFetch } from './safe-fetch.js';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_TIEBA_AUTH_FILE = path.join(DEFAULT_ROOT, 'state', 'tieba-auth.json');

// 贴吧 PC 帖子页通常 200KB~800KB；默认 50KB 截断会把楼层全切掉。给 2MB 留足余量。
export const TIEBA_READ_CHARS = 2 * 1024 * 1024;
const MAX_FLOORS = 15;
const MAX_TEXT_CHARS = 5000;
const MAX_IMAGES = 12;

export const TIEBA_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
export const TIEBA_MOBILE_UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

export const TIEBA_HOSTS = new Set([
  'tieba.baidu.com',
  'tiebac.baidu.com',
  'm.tieba.baidu.com',
  'wapp.baidu.com',
  'jump2.bdimg.com'
]);

const TIEBA_COOKIE_HOSTS = new Set([
  'tieba.baidu.com',
  'tiebac.baidu.com',
  'm.tieba.baidu.com',
  'c.tieba.baidu.com'
]);

/** 判断是否为允许发送百度贴吧 Cookie 的官方主机（防重定向泄露凭据）。 */
export function isTiebaCookieHost(hostname) {
  return TIEBA_COOKIE_HOSTS.has(String(hostname ?? '').toLowerCase());
}

/**
 * 解析贴吧帖子 URL，提取 tid / 页码 / 只看楼主。
 * 支持：
 *   - https://tieba.baidu.com/p/11228525060?share_from=qq
 *   - https://tiebac.baidu.com/p/11228525060?pn=2&see_lz=1
 *   - https://m.tieba.baidu.com/p/11228525060
 *   - https://jump2.bdimg.com/p/11228525060
 *   - https://tieba.baidu.com/mo/q/m?kz=11228525060
 */
export function extractTiebaThreadInfo(urlLike) {
  let u;
  try {
    u = urlLike instanceof URL ? urlLike : new URL(String(urlLike ?? '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (!TIEBA_HOSTS.has(host)) return null;

  let tid = '';
  const mPath = /^\/p\/(\d{5,18})(?:\/|$)/.exec(u.pathname);
  if (mPath) {
    tid = mPath[1];
  } else if (/^\/mo\/q\/m(?:\/|$)/.test(u.pathname) || host === 'wapp.baidu.com') {
    const kz = String(u.searchParams.get('kz') || '').trim();
    if (/^\d{5,18}$/.test(kz)) tid = kz;
  }
  if (!tid) return null;

  const pnRaw = Number(u.searchParams.get('pn'));
  const pn = Number.isInteger(pnRaw) && pnRaw >= 1 && pnRaw <= 10000 ? pnRaw : 1;
  const seeLz = u.searchParams.get('see_lz') === '1';

  const params = new URLSearchParams();
  if (pn > 1) params.set('pn', String(pn));
  if (seeLz) params.set('see_lz', '1');
  const qs = params.toString();
  const canonicalUrl = `https://tieba.baidu.com/p/${tid}${qs ? `?${qs}` : ''}`;

  return { tid, pn, seeLz, canonicalUrl };
}

/** 是否为百度贴吧帖子链接。 */
export function isTiebaPostUrl(urlLike) {
  return extractTiebaThreadInfo(urlLike) !== null;
}

/** 清理单行 Cookie 值（去换行、误复制的 "Cookie:" 前缀、全角分号与非法非 ASCII 字符）。 */
function sanitizeCookieText(raw) {
  return String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/^\s*cookie\s*:\s*/i, '')
    .replace(/；/g, ';')
    .replace(/[^\x20-\x7e]/g, '')
    .trim();
}

/**
 * 将本地凭据对象或原始字符串组装为标准 Cookie 请求头。
 * - 若只粘贴了裸 BDUSS（不含 `=`），自动补全为 `BDUSS=<值>`；
 * - 若粘贴了整段浏览器 Cookie，保留原样并补齐独立字段中缺失的 BDUSS / STOKEN / BAIDUID。
 */
export function buildTiebaCookieHeader(auth) {
  if (!auth) return '';
  if (typeof auth === 'string') {
    const s = sanitizeCookieText(auth);
    if (!s) return '';
    return s.includes('=') ? s : `BDUSS=${s}`;
  }
  if (typeof auth !== 'object') return '';

  const parts = [];
  const seenKeys = new Set();
  const addPair = (k, v) => {
    const key = String(k ?? '').trim();
    const val = sanitizeCookieText(v);
    if (!key || !val) return;
    const lower = key.toLowerCase();
    if (seenKeys.has(lower)) return;
    seenKeys.add(lower);
    parts.push(`${key}=${val}`);
  };

  const rawCookie = sanitizeCookieText(auth.cookie ?? '');
  if (rawCookie) {
    if (!rawCookie.includes('=')) {
      addPair('BDUSS', rawCookie);
    } else {
      for (const seg of rawCookie.split(';')) {
        const idx = seg.indexOf('=');
        if (idx <= 0) continue;
        const k = seg.slice(0, idx).trim();
        const v = seg.slice(idx + 1).trim();
        if (k && v) addPair(k, v);
      }
    }
  }
  addPair('BDUSS', auth.BDUSS ?? auth.bduss);
  addPair('STOKEN', auth.STOKEN ?? auth.stoken);
  addPair('BAIDUID', auth.BAIDUID ?? auth.baiduid);
  return parts.join('; ');
}

/** 从 state/tieba-auth.json 读取贴吧凭据（文件不存在或损坏时安全返回 null）。 */
export function loadTiebaAuth(authFile = DEFAULT_TIEBA_AUTH_FILE) {
  try {
    if (!fs.existsSync(authFile)) return null;
    const raw = fs.readFileSync(authFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', middot: '·', copy: '©',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’'
};

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const n = parseInt(h, 16);
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const n = parseInt(d, 10);
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : '';
    })
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

function cleanInline(s) {
  return decodeEntities(String(s ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripHtmlPreserveLines(html) {
  const s = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|blockquote|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(s)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function attrOf(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(String(tag ?? ''));
  return m ? decodeEntities(String(m[1] ?? m[2] ?? m[3] ?? '')).trim() : '';
}

function normalizeImageUrl(raw) {
  let s = decodeEntities(String(raw ?? '').trim());
  if (!s || /^(?:data:|javascript:|blob:|file:)/i.test(s)) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  else if (s.startsWith('http://')) {
    try {
      const u = new URL(s);
      if (/(?:^|\.)(?:baidu\.com|bdstatic\.com|bdimg\.com)$/i.test(u.hostname)) {
        u.protocol = 'https:';
        s = u.toString();
      }
    } catch { return ''; }
  }
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString();
  } catch {
    return '';
  }
}

/** 排除贴吧自带小黄脸表情、头像、按钮图标，只保留帖子正文配图。 */
function isIgnoredTiebaImage(url, tag = '') {
  const u = String(url ?? '').toLowerCase();
  const t = String(tag ?? '').toLowerCase();
  if (/tb2\.bdstatic\.com\/tb\/editor\/images\//.test(u)) return true;
  if (/gsp0\.baidu\.com\/.*\/editor\/images\//.test(u)) return true;
  if (/tb\.himg\.baidu\.com\/sys\/portrait/.test(u)) return true;
  if (/gss0\.bdstatic\.com\/.*\/portrait/.test(u)) return true;
  if (/static\.tieba\.baidu\.com\/tb\/static-/.test(u)) return true;
  if (/\bclass\s*=\s*["'][^"']*\b(?:BDE_Smiley|j_user_card|icon_)\b/i.test(t)) return true;
  return false;
}

function formatUnixTime(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x) => String(x).padStart(2, '0');
  // 东八区展示更贴合贴吧习惯
  const bj = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

/** 检测贴吧是否返回了安全验证页 / 登录墙 / 删帖页。 */
export function detectTiebaBlock(body, statusCode = 200, { hasCookie = false } = {}) {
  const s = String(body ?? '');
  const head = s.slice(0, 8000);
  const title = cleanInline((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head) || [])[1] || '');

  if (
    /百度安全验证|wappass\.baidu\.com|sec-captcha|安全验证|人机验证/i.test(title)
    || /百度安全验证|wappass\.baidu\.com\/static\/captcha/i.test(head)
    || (statusCode === 403 && (/验证|captcha|forbidden/i.test(head) || head.length < 4000))
  ) {
    return {
      blocked: true,
      blockKind: 'verify',
      message: hasCookie
        ? '百度贴吧返回了安全验证页（可能是贴吧 Cookie 已过期或触发风控），这篇帖子机器人读不到。请如实告诉群友打不开，不要猜内容；管理员可在控制台「凭据与连接」更新百度贴吧 Cookie。'
        : '百度贴吧返回了安全验证页（当前未配置贴吧登录态 Cookie），这篇帖子机器人读不到。请如实告诉群友打不开，不要猜内容；管理员可在控制台「凭据与连接」填入百度贴吧 Cookie（含 BDUSS）后立即生效。'
    };
  }

  if (
    statusCode === 404
    || /贴吧404|很抱歉，该贴已被删除|该贴已被删除|您访问的贴子不存在|贴子不存在/i.test(head)
  ) {
    return {
      blocked: true,
      blockKind: 'deleted',
      message: '这篇贴吧帖子已被删除或不存在，请如实告诉群友打不开，不要猜内容。'
    };
  }

  if (/请先登录|登录后查看|passport\.baidu\.com/i.test(title)) {
    return {
      blocked: true,
      blockKind: 'login',
      message: hasCookie
        ? '贴吧提示需要重新登录（Cookie 可能已失效），机器人读不到这篇帖子。请如实告诉群友打不开，不要猜内容。'
        : '贴吧提示需要登录后查看（当前未配置贴吧 Cookie），请如实告诉群友打不开，不要猜内容；管理员可在控制台填入百度贴吧 Cookie。'
    };
  }

  if (statusCode < 200 || statusCode >= 400) {
    return {
      blocked: true,
      blockKind: 'http-error',
      message: `贴吧返回 HTTP ${statusCode}，未拿到帖子正文；请如实告诉群友打不开，不要猜内容。`
    };
  }

  return { blocked: false, blockKind: '', message: '' };
}

function buildStructuredResult({ tid, pn, url, forum, title, replyNum, floors, images, hasCookie }) {
  const uniqueImages = [];
  const seen = new Set();
  for (const raw of images) {
    const abs = normalizeImageUrl(raw);
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    uniqueImages.push(abs);
    if (uniqueImages.length >= MAX_IMAGES) break;
  }

  const trimmedFloors = floors.slice(0, MAX_FLOORS);
  const op = trimmedFloors.find((f) => f.floor === 1) || trimmedFloors[0] || null;
  const author = op?.author || '';

  const lines = [];
  if (forum || title) {
    lines.push(`${forum ? `【${forum}吧】` : ''}${title || `贴吧帖子 #${tid}`}`);
  }
  if (replyNum != null && Number.isFinite(Number(replyNum))) {
    lines.push(`回复数：${replyNum}${pn > 1 ? `（当前第 ${pn} 页）` : ''}`);
  }
  for (const f of trimmedFloors) {
    const header = [
      `${f.floor ? `${f.floor}楼` : '楼层'}`,
      f.author ? f.author : '匿名吧友',
      f.date ? `(${f.date})` : ''
    ].filter(Boolean).join(' ');
    const bodyText = f.text || (f.imageCount > 0 ? `[纯图片，共 ${f.imageCount} 张]` : '[空内容]');
    lines.push(`${header}：\n${bodyText}`);
    if (Array.isArray(f.subComments) && f.subComments.length) {
      for (const sc of f.subComments.slice(0, 3)) {
        lines.push(`  ↳ ${sc.author || '吧友'}：${sc.text}`);
      }
    }
  }

  const text = lines.join('\n\n').slice(0, MAX_TEXT_CHARS).trim();
  const notes = [];
  if (op && !op.text && op.imageCount > 0) {
    notes.push('1 楼正文为空、内容在配图里：请调用 web_view_image 查看 images 中的图片直链（一次最多 3 张），再结合图里内容回复群友。');
  } else if (uniqueImages.length > 0) {
    notes.push(`帖子包含 ${uniqueImages.length} 张配图（见 images），如需看图可调用 web_view_image（一次最多 3 张）。`);
  }

  return {
    ok: true,
    kind: 'tieba-post',
    url,
    tid,
    page: pn,
    forum: forum || '',
    title: title || '',
    author,
    replyNum: Number.isFinite(Number(replyNum)) ? Number(replyNum) : null,
    hasCookie,
    text,
    floors: trimmedFloors.map(({ floor, author: a, date, text: t, imageCount, subComments }) => ({
      floor,
      author: a,
      date,
      text: t.slice(0, 800),
      imageCount,
      ...(subComments?.length ? { subComments } : {})
    })),
    images: uniqueImages,
    ...(notes.length ? { notes } : {})
  };
}

/**
 * 解析贴吧移动端 JSON 接口（/mg/p/getPbData 或 /c/f/pb/page）响应。
 */
export function parseTiebaPbJson(json, url = '', { hasCookie = false } = {}) {
  const info = extractTiebaThreadInfo(url) || { tid: '', pn: 1, canonicalUrl: String(url || '') };
  if (!json || typeof json !== 'object') {
    return { ok: false, kind: 'tieba-post', tid: info.tid, blockKind: 'invalid-json', message: '贴吧接口返回的不是有效 JSON' };
  }
  const errno = Number(json.errno ?? json.error_code ?? 0);
  if (Number.isFinite(errno) && errno !== 0) {
    const errmsg = String(json.errmsg || json.error_msg || `errno=${errno}`).trim();
    return {
      ok: false,
      kind: 'tieba-post',
      tid: info.tid,
      blockKind: 'api-error',
      errno,
      message: hasCookie
        ? `贴吧接口返回错误（${errno}: ${errmsg}），未能读取帖子内容。`
        : `贴吧接口返回错误（${errno}: ${errmsg}）；未配置贴吧 Cookie 时可能被接口拒绝。`
    };
  }

  const data = json.data && typeof json.data === 'object' ? json.data : json;
  if (data.is_exists === 0) {
    return {
      ok: false,
      kind: 'tieba-post',
      tid: info.tid,
      blockKind: 'deleted',
      message: '这篇贴吧帖子已被删除或不存在，请如实告诉群友打不开，不要猜内容。'
    };
  }

  const forum = cleanInline(data.forum?.name || data.forum?.forum_name || '');
  const title = cleanInline(data.thread?.title || '');
  const replyNum = data.thread?.reply_num ?? data.page?.total_count ?? null;
  const pn = Number(data.page?.pn || data.page?.current_page || info.pn || 1);
  const postList = Array.isArray(data.post_list) ? data.post_list : [];

  if (!postList.length) {
    return {
      ok: false,
      kind: 'tieba-post',
      tid: info.tid,
      blockKind: 'empty',
      message: '贴吧接口未返回任何楼层内容，请如实告诉群友读不到，不要猜内容。'
    };
  }

  const images = [];
  const floors = [];
  for (const post of postList.slice(0, MAX_FLOORS)) {
    const author = cleanInline(
      post?.author?.show_name || post?.author?.name_show || post?.author?.user_nickname || post?.author?.name || ''
    );
    const floor = Number(post?.floor || 0);
    const date = typeof post?.time === 'number' || /^\d{9,11}$/.test(String(post?.time ?? ''))
      ? formatUnixTime(post.time)
      : cleanInline(post?.time || '');

    const segs = [];
    let floorImgCount = 0;
    const rawContent = post?.content;
    if (Array.isArray(rawContent)) {
      for (const item of rawContent) {
        if (!item || typeof item !== 'object') continue;
        const type = Number(item.type);
        if (type === 0 || type === 4 || type === 9 || type === 18) {
          if (item.text) segs.push(decodeEntities(String(item.text)));
        } else if (type === 1) {
          const t = decodeEntities(String(item.text || item.link || '')).trim();
          if (t) segs.push(t);
        } else if (type === 2) {
          const emo = cleanInline(item.c || item.text || '表情');
          if (emo) segs.push(`[${emo}]`);
        } else if (type === 3 || type === 20) {
          const img = normalizeImageUrl(item.origin_src || item.big_cdn_src || item.cdn_src || item.src || '');
          if (img && !isIgnoredTiebaImage(img)) {
            images.push(img);
            floorImgCount++;
          }
        } else if (type === 5) {
          segs.push('[视频]');
        } else if (item.text) {
          segs.push(decodeEntities(String(item.text)));
        }
      }
    } else if (typeof rawContent === 'string') {
      segs.push(stripHtmlPreserveLines(rawContent));
    }

    const subComments = [];
    const rawSubs = Array.isArray(post?.sub_post_list?.sub_post_list)
      ? post.sub_post_list.sub_post_list
      : (Array.isArray(post?.sub_post_list) ? post.sub_post_list : []);
    for (const sc of rawSubs.slice(0, 3)) {
      const scAuthor = cleanInline(sc?.author?.show_name || sc?.author?.name_show || sc?.author?.name || '');
      const scText = Array.isArray(sc?.content)
        ? sc.content.map((c) => decodeEntities(String(c?.text || ''))).join('').trim()
        : cleanInline(sc?.content || '');
      if (scText) subComments.push({ author: scAuthor, text: scText.slice(0, 200) });
    }

    const text = segs.join('').replace(/\n{3,}/g, '\n\n').trim();
    floors.push({ floor, author, date, text, imageCount: floorImgCount, subComments });
  }

  return buildStructuredResult({
    tid: String(data.thread?.thread_id || data.thread?.id || info.tid),
    pn,
    url: info.canonicalUrl || url,
    forum,
    title,
    replyNum,
    floors,
    images,
    hasCookie
  });
}

function parseDataFieldJson(rawAttr) {
  if (!rawAttr) return null;
  try {
    return JSON.parse(decodeEntities(rawAttr));
  } catch {
    return null;
  }
}

/**
 * 解析贴吧移动 SSR 帖子页 HTML（https://tieba.baidu.com/mo/q/m?kz=<tid>）。
 * 2026 年贴吧 PC `/p/<tid>` 已改为纯前端 CSR 空壳，而 `/mo/q/m?kz=<tid>` 携带用户 Cookie 时
 * 返回完整 SSR HTML（含全部楼层、data-info 元信息、楼中楼预览与带签名配图 data-url）。
 */
function parseTiebaMobileHtml(src, info, hasCookie, url) {
  const blocks = src.split(/<li\b(?=[^>]*\bpost_list_item\b)/i);
  if (blocks.length <= 1) return null;

  const rawPageTitle = cleanInline((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(src) || [])[1] || '');
  const title = cleanInline(
    (/<div[^>]*class="[^"]*\bpost_title_embed\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(src) || [])[1]
    || rawPageTitle.replace(/_百度贴吧$/, '')
  );
  const forum = cleanInline(
    (/forum_name\s*:\s*['"]([^'"]+)['"]/i.exec(src) || [])[1]
    || (/<a[^>]*class="[^"]*\bforum_name\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(src) || [])[1]
    || ''
  ).replace(/吧$/, '').trim();
  const replyMatch = /class="[^"]*\bbtn_reply\b[^"]*"[^>]*>\s*<span[^>]*class="[^"]*\bbtn_icon\b[^"]*"[^>]*>(\d+)<\/span>/i.exec(src);
  const replyNum = replyMatch ? Number(replyMatch[1]) : null;

  const images = [];
  const floors = [];

  for (let i = 1; i < blocks.length && floors.length < MAX_FLOORS; i++) {
    const block = blocks[i];
    const openEnd = block.indexOf('>');
    if (openEnd < 0) continue;
    const openTag = block.slice(0, openEnd);
    const bodyHtml = block.slice(openEnd + 1);
    const df = parseDataFieldJson(attrOf(openTag, 'data-info'));

    const contentOpen = /<div\b[^>]*\bclass="[^"]*\bcontent\b[^"]*"[^>]*>/i.exec(bodyHtml);
    if (!contentOpen) continue;
    const afterOpen = bodyHtml.slice(contentOpen.index + contentOpen[0].length);
    // content 容器内部会嵌套 pb_less_imgs / pb_img_item / j_media_thumb_holder 等 div，
    // 所以按紧随其后的 operate_statistic_wrapper / fr_list 边界截取整段内容。
    const endBoundary = /<div\b[^>]*\bclass="[^"]*\b(?:operate_statistic_wrapper|fr_list)\b/i.exec(afterOpen);
    let innerHtml = endBoundary ? afterOpen.slice(0, endBoundary.index) : afterOpen.slice(0, 6000);
    // 剔除「看高清大图，打开贴吧App」导流横幅，避免混进正文
    innerHtml = innerHtml.replace(/<div\b[^>]*\bid="diversBanner"[^>]*>[\s\S]*?<\/div>/gi, ' ');

    let floorImgCount = 0;
    // 1) 优先取 pb_img_item / BDE_Image 的带签名 data-url（实测无签名 src= 会回 4KB 防盗链占位图）
    for (const dm of innerHtml.matchAll(/<div\b[^>]*\bdata-url\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi)) {
      const rawUrl = dm[1] || dm[2] || '';
      const abs = normalizeImageUrl(rawUrl);
      if (abs && !isIgnoredTiebaImage(abs, dm[0])) {
        images.push(abs);
        floorImgCount++;
      }
    }
    // 2) 兼容普通 <img> 配图（过滤小黄脸表情与头像）
    for (const im of innerHtml.matchAll(/<img\b[^>]*>/gi)) {
      const tag = im[0];
      const rawUrl = attrOf(tag, 'data-url') || attrOf(tag, 'bpic') || attrOf(tag, 'data-original') || attrOf(tag, 'src');
      const abs = normalizeImageUrl(rawUrl);
      if (abs && !isIgnoredTiebaImage(abs, tag)) {
        images.push(abs);
        floorImgCount++;
      }
    }

    const author = cleanInline(df?.name_show || df?.un || '');
    const floor = Number(df?.floor_num || attrOf(openTag, 'fn') || (floors.length + 1));
    const date = cleanInline((/<span[^>]*class="[^"]*\blist_item_time\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(bodyHtml) || [])[1] || '');
    const text = stripHtmlPreserveLines(innerHtml);

    // 楼中楼预览
    const subComments = [];
    for (const sm of bodyHtml.matchAll(/<li\b[^>]*\bclass="[^"]*\blist_item_floor\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi)) {
      if (subComments.length >= 3) break;
      const sb = sm[1] || '';
      const scAuthor = cleanInline((/<a\b[^>]*\bclass="[^"]*\buser_name\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(sb) || [])[1] || '').replace(/[:：]\s*$/, '');
      const scText = cleanInline((/<span\b[^>]*\bclass="[^"]*\bfloor_content\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(sb) || [])[1] || '');
      if (scText) subComments.push({ author: scAuthor, text: scText.slice(0, 200) });
    }

    if (!text && floorImgCount === 0 && !subComments.length) continue;
    floors.push({ floor, author, date, text, imageCount: floorImgCount, subComments });
  }

  if (!floors.length) return null;
  return buildStructuredResult({
    tid: info.tid,
    pn: info.pn,
    url: info.canonicalUrl || url,
    forum,
    title,
    replyNum,
    floors,
    images,
    hasCookie
  });
}

/**
 * 解析贴吧帖子页 HTML（兼容移动 SSR `/mo/q/m` 与经典 PC `/p/<tid>` 结构）。
 * 纯函数，不发起网络请求。
 */
export function parseTiebaPostHtml(html, url = '', { statusCode = 200, hasCookie = false } = {}) {
  const src = String(html ?? '');
  const info = extractTiebaThreadInfo(url) || { tid: '', pn: 1, canonicalUrl: String(url || '') };

  const block = detectTiebaBlock(src, statusCode, { hasCookie });
  if (block.blocked) {
    return {
      ok: false,
      kind: 'tieba-post',
      url: info.canonicalUrl || url,
      tid: info.tid,
      hasCookie,
      statusCode,
      blockKind: block.blockKind,
      message: block.message
    };
  }

  // 0. 优先识别移动 SSR 结构（/mo/q/m?kz=<tid>）
  const mobileParsed = parseTiebaMobileHtml(src, info, hasCookie, url);
  if (mobileParsed) return mobileParsed;

  // 1. 提取标题、吧名、回复数
  const rawPageTitle = cleanInline((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(src) || [])[1] || '');
  let title = cleanInline(
    (/<h[1-3][^>]*class="[^"]*\bcore_title_txt\b[^"]*"[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(src) || [])[1]
    || (/PageData\.thread\s*=\s*\{[\s\S]*?title\s*:\s*["']([^"']+)["']/i.exec(src) || [])[1]
    || ''
  );
  let forum = cleanInline(
    (/<a[^>]*class="[^"]*\bcard_title_fname\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(src) || [])[1]
    || (/PageData\.forum\s*=\s*\{[\s\S]*?(?:forum_name|name)\s*:\s*["']([^"']+)["']/i.exec(src) || [])[1]
    || ''
  );

  // 从 <title>「标题_某某吧_百度贴吧」兜底拆出标题与吧名
  if (rawPageTitle) {
    const mTitle = /^([\s\S]+?)_([^_]+?)吧_百度贴吧$/.exec(rawPageTitle);
    if (mTitle) {
      if (!title) title = mTitle[1].trim();
      if (!forum) forum = mTitle[2].trim();
    } else if (!title) {
      title = rawPageTitle.replace(/_百度贴吧$/, '').trim();
    }
  }
  forum = forum.replace(/吧$/, '').trim();

  const replyMatch =
    /PageData\.thread\s*=\s*\{[\s\S]*?reply_num\s*:\s*(\d+)/i.exec(src)
    || /<span[^>]*class="[^"]*\bred\b[^"]*"[^>]*>(\d+)<\/span>\s*回复贴/i.exec(src);
  const replyNum = replyMatch ? Number(replyMatch[1]) : null;

  // 2. 逐楼提取：按 l_post 块切分，兼顾 data-field 元信息与 d_post_content 正文
  const images = [];
  const floors = [];

  const postBlockRe = /<div\b([^>]*\bclass="[^"]*\bl_post\b[^"]*"[^>]*)>([\s\S]*?)(?=<div\b[^>]*\bclass="[^"]*\bl_post\b[^"]*"|<div\b[^>]*\bid="thread_theme_7"|<div\b[^>]*\bclass="[^"]*\bpb_footer\b|$)/gi;
  for (const m of src.matchAll(postBlockRe)) {
    if (floors.length >= MAX_FLOORS) break;
    const openAttrs = m[1];
    const blockHtml = m[2];
    const df = parseDataFieldJson(attrOf(openAttrs, 'data-field'));

    const contentMatch = /<div\b[^>]*\bid="post_content_(\d+)"[^>]*>([\s\S]*?)<\/div>/i.exec(blockHtml)
      || /<div\b[^>]*\bclass="[^"]*\bd_post_content\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(blockHtml);
    if (!contentMatch) continue;
    const innerHtml = contentMatch[2] ?? contentMatch[1] ?? '';

    let floorImgCount = 0;
    for (const imgMatch of innerHtml.matchAll(/<img\b[^>]*>/gi)) {
      const tag = imgMatch[0];
      const rawSrc = attrOf(tag, 'bpic') || attrOf(tag, 'data-original') || attrOf(tag, 'data-src') || attrOf(tag, 'src');
      const abs = normalizeImageUrl(rawSrc);
      if (abs && !isIgnoredTiebaImage(abs, tag)) {
        images.push(abs);
        floorImgCount++;
      }
    }

    const author = cleanInline(
      df?.author?.user_nickname
      || df?.author?.user_name
      || (/<a[^>]*class="[^"]*\bp_author_name\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(blockHtml) || [])[1]
      || ''
    );
    const floor = Number(df?.content?.post_no || (floors.length + 1));
    const date = cleanInline(
      df?.content?.date
      || (/<span[^>]*class="[^"]*\btail-info\b[^"]*"[^>]*>(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})<\/span>/i.exec(blockHtml) || [])[1]
      || ''
    );
    const text = stripHtmlPreserveLines(innerHtml);
    if (!text && floorImgCount === 0) continue;
    floors.push({ floor, author, date, text, imageCount: floorImgCount, subComments: [] });
  }

  // 兜底：若页面结构调整导致 l_post 没命中，直接扫 post_content_<id> 容器
  if (!floors.length) {
    const fallbackRe = /<div\b[^>]*\bid="post_content_(\d+)"[^>]*>([\s\S]*?)<\/div>/gi;
    let idx = 0;
    for (const m of src.matchAll(fallbackRe)) {
      if (floors.length >= MAX_FLOORS) break;
      idx++;
      const innerHtml = m[2] || '';
      let floorImgCount = 0;
      for (const imgMatch of innerHtml.matchAll(/<img\b[^>]*>/gi)) {
        const tag = imgMatch[0];
        const rawSrc = attrOf(tag, 'bpic') || attrOf(tag, 'data-original') || attrOf(tag, 'data-src') || attrOf(tag, 'src');
        const abs = normalizeImageUrl(rawSrc);
        if (abs && !isIgnoredTiebaImage(abs, tag)) {
          images.push(abs);
          floorImgCount++;
        }
      }
      const text = stripHtmlPreserveLines(innerHtml);
      if (!text && floorImgCount === 0) continue;
      floors.push({ floor: idx, author: '', date: '', text, imageCount: floorImgCount, subComments: [] });
    }
  }

  if (!floors.length) {
    return {
      ok: false,
      kind: 'tieba-post',
      url: info.canonicalUrl || url,
      tid: info.tid,
      hasCookie,
      blockKind: 'empty',
      message: hasCookie
        ? '已打开贴吧页面，但未能解析出帖子楼层内容（可能是页面改版、需重新验证或 Cookie 失效）。请如实告诉群友读不到，不要猜内容。'
        : '未能从贴吧页面解析出楼层内容（未配置贴吧 Cookie 时常被风控或返回空壳页）。请如实告诉群友读不到，不要猜内容；管理员可在控制台填入百度贴吧 Cookie。'
    };
  }

  return buildStructuredResult({
    tid: info.tid,
    pn: info.pn,
    url: info.canonicalUrl || url,
    forum,
    title,
    replyNum,
    floors,
    images,
    hasCookie
  });
}

/**
 * 读取一篇百度贴吧帖子：
 * 1. 自动读取 state/tieba-auth.json 里的个人登录态（改完立即生效）；
 * 2. 先抓取规范化后的 PC 帖子页并做结构化解析；
 * 3. 若被拒/空壳，再尝试移动端 JSON 接口 /mg/p/getPbData；
 * 4. 两条路径均未拿到正文时，如实返回 ok:false 与原因，绝不编造内容。
 */
export async function fetchTiebaPost(urlLike, {
  authFile = DEFAULT_TIEBA_AUTH_FILE,
  fetchImpl = safeFetch
} = {}) {
  const info = extractTiebaThreadInfo(urlLike);
  if (!info) {
    return {
      ok: false,
      kind: 'tieba-post',
      url: String(urlLike ?? ''),
      blockKind: 'invalid-url',
      message: '不是有效的百度贴吧帖子链接（需要形如 https://tieba.baidu.com/p/帖子ID）'
    };
  }

  const auth = loadTiebaAuth(authFile);
  const cookie = buildTiebaCookieHeader(auth);
  const hasCookie = Boolean(cookie);

  // 1. 主路径：移动 SSR 帖子页（/mo/q/m?kz=<tid>）
  //    2026 年实测：PC `/p/<tid>` 已改为纯前端 CSR Vue 空壳（<div id="app">），
  //    而 `/mo/q/m?kz=<tid>` 携带用户 Cookie 直接返回 200 完整 SSR HTML（30 楼 + 楼中楼 + 带签名配图）。
  const moParams = new URLSearchParams({ kz: info.tid });
  if (info.pn > 1) moParams.set('pn', String(info.pn));
  if (info.seeLz) moParams.set('see_lz', '1');
  const mobileUrl = `https://tieba.baidu.com/mo/q/m?${moParams.toString()}`;

  let primaryResult = null;
  try {
    const res = await fetchImpl(mobileUrl, TIEBA_READ_CHARS, {
      userAgent: TIEBA_MOBILE_UA,
      headers: {
        referer: 'https://tieba.baidu.com/',
        'upgrade-insecure-requests': '1'
      },
      cookie,
      cookieHosts: TIEBA_COOKIE_HOSTS
    });
    primaryResult = parseTiebaPostHtml(res.body, info.canonicalUrl, {
      statusCode: res.statusCode,
      hasCookie
    });
    primaryResult.statusCode = res.statusCode;
    primaryResult.contentType = res.contentType || 'text/html';
    if (primaryResult.ok || primaryResult.blockKind === 'deleted') {
      return primaryResult;
    }
  } catch (error) {
    primaryResult = {
      ok: false,
      kind: 'tieba-post',
      url: info.canonicalUrl,
      tid: info.tid,
      hasCookie,
      statusCode: 0,
      blockKind: 'network-error',
      message: `贴吧帖子抓取失败：${error?.message ?? error}`
    };
  }

  // 2. 备用路径 A：移动端结构化 JSON 接口 /mg/p/getPbData
  const pbUrl = `https://tieba.baidu.com/mg/p/getPbData?kz=${info.tid}&pn=${info.pn}&rn=${MAX_FLOORS}&only_post=1${info.seeLz ? '&see_lz=1' : ''}`;
  try {
    const res = await fetchImpl(pbUrl, 1_000_000, {
      userAgent: TIEBA_MOBILE_UA,
      headers: {
        accept: 'application/json, text/plain, */*',
        referer: info.canonicalUrl
      },
      cookie,
      cookieHosts: TIEBA_COOKIE_HOSTS
    });
    if (res.statusCode >= 200 && res.statusCode < 300) {
      let json = null;
      try { json = JSON.parse(res.body); } catch { /* 非 JSON（可能也是验证页 HTML） */ }
      if (json) {
        const parsed = parseTiebaPbJson(json, info.canonicalUrl, { hasCookie });
        if (parsed.ok) {
          return { ...parsed, statusCode: res.statusCode, contentType: res.contentType || 'application/json' };
        }
      }
    }
  } catch { /* 备用接口失败时继续保留主路径诊断 */ }

  // 3. 备用路径 B：PC 帖子页 HTML（若后续恢复 SSR 仍可无缝解析）
  try {
    const res = await fetchImpl(info.canonicalUrl, TIEBA_READ_CHARS, {
      userAgent: TIEBA_DESKTOP_UA,
      headers: {
        referer: 'https://tieba.baidu.com/',
        'upgrade-insecure-requests': '1'
      },
      cookie,
      cookieHosts: TIEBA_COOKIE_HOSTS
    });
    const parsed = parseTiebaPostHtml(res.body, res.url || info.canonicalUrl, {
      statusCode: res.statusCode,
      hasCookie
    });
    if (parsed.ok || parsed.blockKind === 'deleted') {
      return { ...parsed, statusCode: res.statusCode, contentType: res.contentType || 'text/html' };
    }
  } catch { /* 保留主路径诊断 */ }

  return {
    ...(primaryResult || {
      ok: false,
      kind: 'tieba-post',
      url: info.canonicalUrl,
      tid: info.tid,
      hasCookie,
      blockKind: 'unknown',
      message: '未能读取贴吧帖子内容，请如实告诉群友打不开，不要猜内容。'
    }),
    statusCode: primaryResult?.statusCode ?? 403,
    contentType: primaryResult?.contentType ?? 'text/html'
  };
}
