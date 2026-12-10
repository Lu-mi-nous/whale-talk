// B 站取歌候选歌单卡片渲染器：HTML → 无头 Chrome/Edge PNG（带真实封面与按钮式操作提示）。
//
// 用于替代纯文字候选列表，全版本 QQ 兼容（包括旧版 QQ），渲染失败时由调用方自动回退纯文字。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const MUSIC_CARD_WIDTH = 860;
const MAX_CARD_HEIGHT = 2800;
const COVER_TIMEOUT_MS = 2500;
const MAX_COVER_BYTES = 512 * 1024;
const ALLOWED_COVER_HOST_RE = /^(?:[a-z0-9-]+\.)?(?:hdslb\.com|bilibili\.com)$/i;
const COVER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let cachedBrowser = undefined;

export function findBrowser() {
  if (cachedBrowser !== undefined) return cachedBrowser;
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  cachedBrowser = candidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || '';
  return cachedBrowser;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function durationText(seconds) {
  const sec = Number(seconds);
  if (!Number.isFinite(sec) || sec <= 0) return '--:--';
  const whole = Math.floor(sec);
  const mins = Math.floor(whole / 60);
  const rem = whole % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export function normalizeBiliCoverUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const withProto = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  let url;
  try { url = new URL(withProto); } catch { return ''; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password || url.port) return '';
  if (!ALLOWED_COVER_HOST_RE.test(url.hostname)) return '';
  url.protocol = 'https:';
  // B 站图床支持原生尺寸后缀，把 4K 原图压到轻量缩略图，大幅缩短下载与截图耗时。
  if (/\.hdslb\.com$/i.test(url.hostname) && /\.(?:jpe?g|png|webp)$/i.test(url.pathname) && !url.pathname.includes('@')) {
    url.pathname += '@240w_150h_1c.jpg';
  }
  return url.href;
}

function sniffCoverMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return '';
}

async function fetchCoverDataUrl(rawUrl, fetchImpl = globalThis.fetch, signal) {
  const url = normalizeBiliCoverUrl(rawUrl);
  if (!url) return '';
  const timeout = AbortSignal.timeout(COVER_TIMEOUT_MS);
  const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const res = await fetchImpl(url, {
      redirect: 'error',
      headers: { 'user-agent': COVER_UA, referer: 'https://www.bilibili.com/' },
      signal: reqSignal
    });
    if (!res.ok) { await res.body?.cancel(); return ''; }
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_COVER_BYTES) { await res.body?.cancel(); return ''; }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_COVER_BYTES) return '';
    const mime = sniffCoverMime(buf);
    if (!mime) return '';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return '';
  }
}

async function loadCoverDataUrls(entries, { fetchImpl = globalThis.fetch, signal } = {}) {
  const uniqueUrls = [...new Set((entries || []).map((e) => normalizeBiliCoverUrl(e?.cover)).filter(Boolean))];
  if (!uniqueUrls.length) return new Map();
  const pairs = await Promise.all(uniqueUrls.map(async (url) => [url, await fetchCoverDataUrl(url, fetchImpl, signal)]));
  return new Map(pairs.filter(([, dataUrl]) => Boolean(dataUrl)));
}

const FALLBACK_COVER_SVG = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="150" viewBox="0 0 240 150">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#e0edff"/>
        <stop offset="100%" stop-color="#fde7f3"/>
      </linearGradient>
    </defs>
    <rect width="240" height="150" fill="url(#g)"/>
    <circle cx="120" cy="75" r="34" fill="#ffffff" fill-opacity="0.78"/>
    <path d="M113 91a8 8 0 1 1-2-5.3V61l22-5v27a8 8 0 1 1-2-5.3V64.5l-18 4.1V91z" fill="#3b82f6"/>
  </svg>`
)}`;

function formatQueryLabel(selection) {
  const q = String(selection?.query ?? '').trim();
  if (!q) return selection?.specificVideo ? 'B 站视频分 P' : 'B 站歌曲检索';
  if (/^https?:\/\//i.test(q)) {
    const bv = /(BV[0-9A-Za-z]{10})/.exec(q);
    return bv ? bv[1] : 'B 站链接';
  }
  return q.length > 26 ? `${q.slice(0, 25)}…` : q;
}

export function buildMusicCardHtml(selection, { coverMap = new Map() } = {}) {
  const entries = Array.isArray(selection?.entries) ? selection.entries : [];
  const isFileMode = selection?.mode === 'file';
  const heading = isFileMode ? 'B 站下载 · 候选歌单' : 'B 站取歌 · 候选歌单';
  const queryLabel = formatQueryLabel(selection);
  const countText = selection?.specificVideo ? `共 ${entries.length} 个分 P` : `找到 ${entries.length} 首候选`;

  const rowsHtml = entries.map((item, idx) => {
    const num = idx + 1;
    const coverKey = normalizeBiliCoverUrl(item?.cover);
    const coverSrc = coverMap.get(coverKey) || FALLBACK_COVER_SVG;
    const title = escapeHtml(item?.title || item?.bvid || `候选 ${num}`);
    const owner = escapeHtml(item?.owner || '');
    const dur = escapeHtml(durationText(item?.durationSec));
    const bvid = escapeHtml(item?.bvid || '');
    const pageTag = selection?.specificVideo && Number(item?.page) > 0 ? `P${item.page}` : '';

    const metaParts = [
      owner ? `<span class="meta-chip owner">${owner}</span>` : '',
      pageTag ? `<span class="meta-chip page">${escapeHtml(pageTag)}</span>` : '',
      bvid ? `<span class="meta-chip bv">${bvid}</span>` : ''
    ].filter(Boolean).join('');

    const actionsHtml = isFileMode
      ? `<div class="row-actions"><span class="btn primary">回复 ${num} 下载</span></div>`
      : `<div class="row-actions">
          <span class="btn primary">回复 ${num}</span>
          <span class="btn ghost">${num} 下载</span>
        </div>`;

    return `<div class="track-row${num === 1 ? ' first' : ''}">
      <div class="num-badge${num === 1 ? ' top' : ''}">${num}</div>
      <div class="thumb-wrap">
        <img class="thumb" src="${coverSrc}" alt="" />
        <span class="dur-tag">${dur}</span>
      </div>
      <div class="track-info">
        <div class="track-title">${title}</div>
        <div class="track-meta">${metaParts || '<span class="meta-chip bv">Bilibili</span>'}</div>
      </div>
      ${actionsHtml}
    </div>`;
  }).join('\n');

  const moreNoteHtml = selection?.morePages
    ? `<div class="notice-bar">仅展示前 10 个分 P，可用带 <code>?p=</code> 的 B 站链接指定其他分 P</div>`
    : '';

  const footerButtons = isFileMode
    ? `<div class="footer-bar cols-2">
        <div class="cmd-btn accent"><strong>回复序号（如 1）</strong><span>下载 M4A 音频文件</span></div>
        <div class="cmd-btn"><strong>回复「取消」</strong><span>退出本次选歌</span></div>
      </div>`
    : `<div class="footer-bar cols-3">
        <div class="cmd-btn accent"><strong>回复序号（如 1）</strong><span>直接语音听歌</span></div>
        <div class="cmd-btn"><strong>回复「1 下载」</strong><span>获取 M4A 文件</span></div>
        <div class="cmd-btn"><strong>回复「取消」</strong><span>退出本次选歌</span></div>
      </div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${MUSIC_CARD_WIDTH}px;
    background: #eef2f9;
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", "Segoe UI", sans-serif;
    color: #182030;
    -webkit-font-smoothing: antialiased;
  }
  body { padding: 18px; }
  .card {
    background: #ffffff;
    border-radius: 22px;
    overflow: hidden;
    border: 1px solid #dde5f2;
    box-shadow: 0 10px 28px rgba(30, 58, 110, 0.08);
  }
  .header {
    padding: 20px 24px 18px;
    background: linear-gradient(120deg, #eff6ff 0%, #f5f3ff 54%, #fdf2f8 100%);
    border-bottom: 1px solid #e6ecf7;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
  }
  .header-left { display: flex; align-items: center; gap: 14px; min-width: 0; }
  .logo {
    width: 48px;
    height: 48px;
    border-radius: 14px;
    background: linear-gradient(135deg, #3b82f6 0%, #ec4899 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    box-shadow: 0 6px 14px rgba(59, 130, 246, 0.22);
  }
  .title-wrap { min-width: 0; }
  .title {
    font-size: 22px;
    font-weight: 700;
    letter-spacing: 0.2px;
    color: #131b2e;
    line-height: 1.25;
  }
  .subtitle {
    margin-top: 4px;
    font-size: 14px;
    color: #5b6880;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 460px;
  }
  .header-pills { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .pill {
    font-size: 13px;
    font-weight: 600;
    padding: 5px 12px;
    border-radius: 999px;
    background: #ffffff;
    color: #3b5580;
    border: 1px solid #d7e2f5;
  }
  .pill.ttl { color: #c0266d; border-color: #f6cde0; background: #fff7fb; }
  .list { padding: 12px 18px 10px; display: flex; flex-direction: column; gap: 10px; }
  .track-row {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 10px 14px;
    border-radius: 15px;
    background: #f8faff;
    border: 1px solid #e7edf8;
  }
  .track-row.first {
    background: linear-gradient(90deg, #f3f8ff 0%, #fafbff 100%);
    border-color: #cfe0ff;
  }
  .num-badge {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: #e8eef9;
    color: #364b70;
    font-size: 16px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .num-badge.top {
    background: linear-gradient(135deg, #3b82f6 0%, #6366f1 100%);
    color: #ffffff;
    box-shadow: 0 4px 10px rgba(59, 130, 246, 0.28);
  }
  .thumb-wrap {
    position: relative;
    width: 112px;
    height: 70px;
    border-radius: 10px;
    overflow: hidden;
    flex-shrink: 0;
    background: #e5ecf8;
    border: 1px solid rgba(15, 23, 42, 0.06);
  }
  .thumb {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .dur-tag {
    position: absolute;
    right: 5px;
    bottom: 5px;
    padding: 1px 6px;
    border-radius: 5px;
    background: rgba(15, 23, 42, 0.78);
    color: #ffffff;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.45;
  }
  .track-info { flex: 1; min-width: 0; }
  .track-title {
    font-size: 16px;
    font-weight: 600;
    color: #151d2e;
    line-height: 1.38;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .track-meta {
    margin-top: 6px;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .meta-chip {
    font-size: 12px;
    line-height: 1.35;
    padding: 2px 8px;
    border-radius: 6px;
    max-width: 240px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta-chip.owner { background: #edf2ff; color: #365294; font-weight: 500; }
  .meta-chip.page { background: #fdf2f8; color: #be185d; font-weight: 600; }
  .meta-chip.bv { background: #eef1f6; color: #64748b; font-family: Consolas, monospace; font-size: 11px; }
  .row-actions {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex-shrink: 0;
    width: 96px;
  }
  .btn {
    text-align: center;
    font-size: 12px;
    font-weight: 600;
    padding: 5px 8px;
    border-radius: 8px;
    line-height: 1.25;
  }
  .btn.primary {
    background: #eff6ff;
    color: #1d64d8;
    border: 1px solid #bfdbfe;
  }
  .btn.ghost {
    background: #ffffff;
    color: #52627d;
    border: 1px solid #d9e2f0;
  }
  .notice-bar {
    margin: 2px 18px 10px;
    padding: 9px 14px;
    border-radius: 10px;
    background: #fffbeb;
    border: 1px solid #fde68a;
    color: #92400e;
    font-size: 13px;
  }
  .notice-bar code {
    font-family: Consolas, monospace;
    background: rgba(146, 64, 14, 0.1);
    padding: 1px 5px;
    border-radius: 4px;
  }
  .footer-bar {
    padding: 12px 18px 18px;
    border-top: 1px solid #edf2fa;
    background: #fbfcfe;
    display: grid;
    gap: 10px;
  }
  .footer-bar.cols-3 { grid-template-columns: repeat(3, 1fr); }
  .footer-bar.cols-2 { grid-template-columns: repeat(2, 1fr); }
  .cmd-btn {
    padding: 10px 12px;
    border-radius: 12px;
    background: #ffffff;
    border: 1px solid #dce5f2;
    text-align: center;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .cmd-btn.accent {
    background: #f0f7ff;
    border-color: #b7d4ff;
  }
  .cmd-btn strong {
    font-size: 14px;
    color: #1b2840;
    font-weight: 700;
  }
  .cmd-btn.accent strong { color: #1659c7; }
  .cmd-btn span {
    font-size: 12px;
    color: #64748b;
  }
</style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="header-left">
        <div class="logo">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
            <path d="M9 18a2.5 2.5 0 1 1-2.5-2.5c.4 0 .78.09 1.12.26V6.75l11-2.25v9.75a2.5 2.5 0 1 1-1.38-2.24V6.8l-8.24 1.68V18z" fill="#ffffff"/>
          </svg>
        </div>
        <div class="title-wrap">
          <div class="title">${escapeHtml(heading)}</div>
          <div class="subtitle">搜索：${escapeHtml(queryLabel)}</div>
        </div>
      </div>
      <div class="header-pills">
        <span class="pill">${escapeHtml(countText)}</span>
        <span class="pill ttl">90 秒内有效</span>
      </div>
    </div>
    <div class="list">
      ${rowsHtml}
    </div>
    ${moreNoteHtml}
    ${footerButtons}
  </div>
  <script>
    document.documentElement.dataset.h = String(Math.ceil(document.body.getBoundingClientRect().height));
  </script>
</body>
</html>`;
}

function runBrowser(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(bin, args, { windowsHide: true }); } catch (e) { resolve({ ok: false, error: e?.message ?? String(e) }); return; }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ ok: false, error: `超时(${timeoutMs}ms)` });
    }, timeoutMs);
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e?.message ?? String(e) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true, stdout: out } : { ok: false, error: (err || out || `退出码 ${code}`).slice(0, 240) });
    });
  });
}

function isValidCardPng(buf, expectedHeight) {
  if (!Buffer.isBuffer(buf) || buf.length < 1024) return false;
  if (!buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return false;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width === MUSIC_CARD_WIDTH && height === expectedHeight && height > 120 && height <= MAX_CARD_HEIGHT;
}

/**
 * 把取歌候选列表渲染成 PNG Buffer。失败返回 null，由调用方自动降级纯文字。
 * @param {object} selection
 * @param {{ fetchImpl?: Function, signal?: AbortSignal, log?: Function }} opts
 * @returns {Promise<Buffer | null>}
 */
export async function renderMusicCard(selection, { fetchImpl = globalThis.fetch, signal, log = () => {} } = {}) {
  if (!selection?.entries?.length) return null;
  const browser = findBrowser();
  if (!browser) {
    log('[取歌卡片] 未找到 Chrome/Edge，回退文字选单');
    return null;
  }
  const coverMap = await loadCoverDataUrls(selection.entries, { fetchImpl, signal });
  if (signal?.aborted) return null;
  const html = buildMusicCardHtml(selection, { coverMap });
  const renderDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-music-card-'));
  const htmlFile = path.join(renderDir, 'card.html');
  const pngFile = path.join(renderDir, 'card.png');
  const profileDir = path.join(renderDir, 'profile');
  try {
    fs.writeFileSync(htmlFile, html, 'utf8');
    const url = pathToFileURL(htmlFile).href;
    const common = [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
    ];
    const measured = await runBrowser(browser, [
      ...common,
      `--window-size=${MUSIC_CARD_WIDTH},1200`,
      '--dump-dom',
      '--virtual-time-budget=1500',
      url
    ], 15000);
    if (!measured.ok || signal?.aborted) {
      log(`[取歌卡片] 测高失败，回退文字选单：${measured.error || 'aborted'}`);
      return null;
    }
    const m = /data-h="(\d+)"/.exec(measured.stdout || '');
    const height = m ? Number(m[1]) : 0;
    if (height <= 120 || height > MAX_CARD_HEIGHT) {
      log(`[取歌卡片] 卡片高度异常(${height})，回退文字选单`);
      return null;
    }
    const shot = await runBrowser(browser, [
      ...common,
      `--window-size=${MUSIC_CARD_WIDTH},${height}`,
      `--screenshot=${pngFile}`,
      '--virtual-time-budget=1500',
      url
    ], 20000);
    if (!shot.ok || signal?.aborted || !fs.existsSync(pngFile)) {
      log(`[取歌卡片] 截图失败，回退文字选单：${shot.error || '未产出文件'}`);
      return null;
    }
    const buf = fs.readFileSync(pngFile);
    if (!isValidCardPng(buf, height)) {
      log('[取歌卡片] PNG 尺寸校验不通过，回退文字选单');
      return null;
    }
    return buf;
  } catch (error) {
    log(`[取歌卡片] 渲染异常，回退文字选单：${error?.message ?? error}`);
    return null;
  } finally {
    try { fs.rmSync(renderDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
}
