// 通用 HTML 网页正文提取（纯函数，无网络调用）。
//
// 为什么需要（2026-11-29 PRTS 实测）：
// web_fetch 原本只对微信公众号与贴吧做解析，其余 HTML 页面原样返回前 50KB 源码。
// MediaWiki（PRTS / 萌娘 / Wikipedia）与现代网页的 <head> / <script> / 内联 <style>
// 动辄占满前 25KB~60KB，经 DSH 的 12K tool-result-pruner 截断后只剩脚本和样式，
// 模型根本看不到正文。
//
// 本模块在返回给模型之前剥离脚本/样式/导航骨架、优先定位正文容器（MediaWiki
// #mw-content-text / <main> / <article> / <body>），保留表格字段分隔与换行，
// 输出干净的可读纯文本；非 HTML（JSON / text/plain / API 响应）保持原样。

export const HTML_READ_CHARS = 500_000;
export const HTML_TEXT_MAX_CHARS = 10_000;

const CHALLENGE_RE = /(?:Just a moment|Attention Required|Access denied|Enable JavaScript and cookies|Making sure you(?:'|&#39;|&#x27;)re not a bot|sisyphus_challenge|anubis_challenge|百度安全验证|安全验证|人机验证|访问过于频繁|请稍后再试)/i;
const CHALLENGE_HOST_RE = /(?:^|\.)sisyphus\.prts\.wiki$/i;

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

export function decodeHtmlEntities(input) {
  return String(input ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    if (entity[0] === '#') {
      const isHex = entity[1] === 'x' || entity[1] === 'X';
      const code = parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
      if (code >= 0xd800 && code <= 0xdfff) return '';
      try {
        return String.fromCodePoint(code);
      } catch {
        return full;
      }
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : full;
  });
}

function sliceByCodePoints(s, max) {
  const str = String(s ?? '');
  if (str.length <= max) return { text: str, truncated: false };
  const chars = Array.from(str);
  if (chars.length <= max) return { text: str, truncated: false };
  return { text: chars.slice(0, max).join(''), truncated: true };
}

/** 判断响应是否为 HTML 页面（非 JSON / 纯文本 / XML API）。 */
export function isHtmlResponse(contentType = '', body = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct) {
    if (/\b(?:text\/html|application\/xhtml\+xml)\b/.test(ct)) return true;
    if (/\b(?:application\/json|text\/plain|application\/xml|text\/xml|text\/markdown|text\/csv)\b/.test(ct)) return false;
  }
  const head = String(body || '').slice(0, 512).trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

/** 识别常见反爬 / 人机验证拦截页（不绕过，如实报错）。 */
export function isAntiBotChallengePage(body = '', urlString = '') {
  try {
    if (urlString) {
      const host = new URL(urlString).hostname;
      if (CHALLENGE_HOST_RE.test(host)) return true;
    }
  } catch { /* ignore invalid url */ }
  const head = String(body || '').slice(0, 4000);
  return CHALLENGE_RE.test(head);
}

function extractTitle(html) {
  const m = String(html || '').match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return '';
  return decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaDescription(html) {
  const src = String(html || '').slice(0, 32000);
  const patterns = [
    /<meta\b[^>]*\bname=["']description["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i,
    /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']description["'][^>]*>/i,
    /<meta\b[^>]*\bproperty=["']og:description["'][^>]*\bcontent=["']([^"']+)["'][^>]*>/i,
    /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bproperty=["']og:description["'][^>]*>/i,
  ];
  for (const re of patterns) {
    const m = src.match(re);
    if (m && m[1]) {
      return decodeHtmlEntities(m[1]).replace(/\s+/g, ' ').trim().slice(0, 300);
    }
  }
  return '';
}

function extractMediaWikiRegion(html) {
  const startMatch =
    html.match(/<div\b[^>]*\bid=["']mw-content-text["'][^>]*>/i) ||
    html.match(/<div\b[^>]*\bclass=["'][^"']*\bmw-parser-output\b[^"']*["'][^>]*>/i);
  if (!startMatch || startMatch.index == null) return null;
  const start = startMatch.index + startMatch[0].length;
  const tail = html.slice(start);
  const stopPatterns = [
    /<div\b[^>]*\bid=["']catlinks["']/i,
    /<div\b[^>]*\bclass=["'][^"']*\bprintfooter\b/i,
    /<div\b[^>]*\bid=["']mw-navigation["']/i,
    /<div\b[^>]*\bid=["']mw-panel["']/i,
    /<footer\b[^>]*\bid=["']footer["']/i,
    /<div\b[^>]*\bid=["']footer["']/i,
    /<\/body>/i,
  ];
  let end = tail.length;
  for (const re of stopPatterns) {
    const m = tail.match(re);
    if (m && m.index != null && m.index < end) end = m.index;
  }
  return tail.slice(0, end);
}

function extractBalancedElement(html, tagName) {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'i');
  const first = openRe.exec(html);
  if (!first) return null;
  const contentStart = first.index + first[0].length;
  const tokenRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi');
  tokenRe.lastIndex = contentStart;
  let depth = 1;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth === 0) return html.slice(contentStart, m.index);
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
  }
  return html.slice(contentStart);
}

function stripNoiseBlocks(fragment, { stripChrome = false } = {}) {
  let s = String(fragment || '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(head|script|style|noscript|template|svg|iframe|canvas|math)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  // 防止原始 HTML 在 <style>/<script> 中间被字节截断导致漏出整段 CSS/JS
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*$/gi, ' ');
  // 去掉 MediaWiki 的 [编辑] 链接噪音
  s = s.replace(/<span\b[^>]*\bclass=["'][^"']*\bmw-editsection\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, '');
  if (stripChrome) {
    s = s.replace(/<(nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  }
  return s;
}

/** 将 HTML 片段转为保留段落与表格结构的纯文本。 */
export function htmlToReadableText(fragment, { stripChrome = false } = {}) {
  let s = stripNoiseBlocks(fragment, { stripChrome });
  // 表格单元格用 " | " 分隔，保留信息框（如 "生日 | 11月29日"）可读性
  s = s.replace(/<\/t[dh]\s*>/gi, ' | ');
  // 块级标签与换行转为换行符
  s = s.replace(/<(?:br|hr)\s*\/?>/gi, '\n');
  s = s.replace(/<\/(?:tr|p|div|li|h[1-6]|section|article|blockquote|dt|dd|figcaption|caption|pre)\s*>/gi, '\n');
  s = s.replace(/<(?:h[1-6]|li|tr|p)\b[^>]*>/gi, '\n');
  // 去掉剩余 HTML 标签
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeHtmlEntities(s);

  const lines = [];
  for (const rawLine of s.split(/\r?\n/)) {
    let line = rawLine.replace(/[ \t\u00a0\f\v]+/g, ' ').trim();
    // 清理单元格收尾与连续空分隔符
    line = line.replace(/(?:\s*\|\s*){2,}/g, ' | ').replace(/^\|\s*/, '').replace(/\s*\|$/, '').trim();
    if (!line) {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('');
      continue;
    }
    lines.push(line);
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

/**
 * 从普通 HTML 网页提取可读标题、摘要与正文。
 * @returns {{ kind: 'html-page', title: string, description: string, text: string, truncated: boolean, extractedFrom: string }}
 */
export function extractReadableHtml(html, { maxChars = HTML_TEXT_MAX_CHARS } = {}) {
  const source = String(html || '');
  const title = extractTitle(source);
  const description = extractMetaDescription(source);

  let text = '';
  let extractedFrom = 'body';

  const mw = extractMediaWikiRegion(source);
  if (mw) {
    const mwText = htmlToReadableText(mw);
    if (mwText.length >= 80) {
      text = mwText;
      extractedFrom = 'mediawiki';
    }
  }

  if (!text) {
    const mainFrag = extractBalancedElement(source, 'main');
    if (mainFrag) {
      const mainText = htmlToReadableText(mainFrag, { stripChrome: true });
      if (mainText.length >= 120) {
        text = mainText;
        extractedFrom = 'main';
      }
    }
  }

  if (!text) {
    const articleFrag = extractBalancedElement(source, 'article');
    if (articleFrag) {
      const articleText = htmlToReadableText(articleFrag, { stripChrome: true });
      if (articleText.length >= 120) {
        text = articleText;
        extractedFrom = 'article';
      }
    }
  }

  if (!text) {
    const bodyMatch = source.match(/<body\b[^>]*>([\s\S]*?)(?:<\/body>|$)/i);
    const bodyFrag = bodyMatch ? bodyMatch[1] : source;
    const stripped = htmlToReadableText(bodyFrag, { stripChrome: true });
    if (stripped.length >= 80) {
      text = stripped;
      extractedFrom = 'body';
    } else {
      text = htmlToReadableText(bodyFrag, { stripChrome: false });
      extractedFrom = 'body-full';
    }
  }

  const sliced = sliceByCodePoints(text, maxChars);
  return {
    kind: 'html-page',
    title,
    description,
    text: sliced.text,
    truncated: sliced.truncated,
    extractedFrom,
  };
}
