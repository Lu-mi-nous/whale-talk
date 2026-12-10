// Shared by QQ's generic web tools and the guarded X post reader. Local URL classification only.
const POST_HOSTS = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'm.twitter.com']);
const X_DOMAINS = ['x.com', 'twitter.com', 't.co', 'twimg.com', 'fxtwitter.com', 'fixupx.com', 'vxtwitter.com', 'fixvx.com', 'xcancel.com', 'nitter.net'];
const X_HOST_PATTERN = X_DOMAINS.map(host => host.replaceAll('.', '\\.')).join('|');
const URL_IN_TEXT = new RegExp(String.raw`(?:https?://|(?<![\w./@-])(?:[\w-]+\.)*(?:${X_HOST_PATTERN})(?=[:/\s.,，。?!？！"'”）()<>\]]|$))[^\s<>"'“”‘’。，、；！…（）【】《》\[\]]*`, 'giu');
const TRAILING_PUNCTUATION = /[.,!?;:)]+$/;

function toHttpUrl(value) {
  if (value instanceof URL) return value;
  const text = String(value ?? '').trim();
  if (!text) return null;
  try { return new URL(text.includes('://') ? text : `https://${text}`); }
  catch { return null; }
}

function hostnameOf(url) {
  return url.hostname.toLowerCase().replace(/\.+$/, '');
}

export function isXResourceUrl(value) {
  const url = toHttpUrl(value);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return false;
  const host = hostnameOf(url);
  return X_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`));
}

export function parseXPostUrl(value) {
  const url = toHttpUrl(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password) return null;
  if (!POST_HOSTS.has(hostnameOf(url))) return null;
  const match = /^\/(?:i\/web|[A-Za-z0-9_]{1,15})\/status\/([1-9]\d{0,19})(?:\/(?:photo|video)\/[1-9]\d*)?\/?$/.exec(url.pathname);
  return match ? { id: match[1], url: `https://x.com/i/web/status/${match[1]}` } : null;
}

export function linksInText(text) {
  return [...String(text ?? '').matchAll(URL_IN_TEXT)].map(match => match[0].replace(TRAILING_PUNCTUATION, ''));
}

export function hideXLinks(text) {
  return String(text ?? '').replace(URL_IN_TEXT, match => {
    const url = match.replace(TRAILING_PUNCTUATION, '');
    return isXResourceUrl(url) ? `[X 链接]${match.slice(url.length)}` : match;
  });
}

export function isXSearchReference(query) {
  return linksInText(query).some(link => isXResourceUrl(link)
    || [...(toHttpUrl(link)?.searchParams.values() ?? [])].some(isXResourceUrl));
}

export function assertNotXResource(url) {
  if (isXResourceUrl(url)) {
    throw new Error('X 原帖仅在群友明确请求时由 qq_crawl_web 的文本入口审查读取');
  }
}
