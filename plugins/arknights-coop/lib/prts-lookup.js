import { createJsonStore } from '../../../src/plugin-api/storage.js';
import { normalizeName } from './operators.js';
import { extractFactionsFromText } from './stronghold-knowledge.js';

const PRTS_API = 'https://prts.wiki/api.php';
const CURRENT_PROTOCOL_PAGE = '卫戍协议·规程/PRTS盟约记录';
const COVENANT_PAGES = ['卫戍协议：盟约/PRTS盟约记录', '卫戍协议：盟约 下半/PRTS盟约记录', CURRENT_PROTOCOL_PAGE];
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;

function stripWikiMarkup(raw) {
  return String(raw ?? '')
    .replace(/\{\{修正lite\|([^|}]*)[^}]*\}\}/gi, '$1')
    .replace(/\{\{color\|[^|}]+\|([^}]+)\}\}/gi, '$1')
    .replace(/\{\{术语\|[^|}]+\|([^}]+)\}\}/gi, '$1')
    .replace(/\{\{[^}]+\}\}/g, '')
    .replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, '$1')
    .replace(/<br\s*\/?>/gi, '；')
    .replace(/<hr\s*\/?>/gi, '；')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parsePrtsCovenantWikitext(wikitext) {
  const covenants = {};
  const operatorCovenants = {};
  if (!wikitext) return { covenants, operatorCovenants };
  const pattern = /\{\{卫戍协议\/盟约\s*\|盟约=([^|\n]+)\s*\|人数=([^|\n]+)\s*\|效果=([\s\S]*?)\s*\|干员=([\s\S]*?)\}\}(?=<!--|\n|$)/g;
  for (const match of wikitext.matchAll(pattern)) {
    const name = stripWikiMarkup(match[1]);
    const required = Number(match[2].trim()) || 2;
    const effect = stripWikiMarkup(match[3]).slice(0, 260);
    const operators = [...match[4].matchAll(/\{\{干员头像\|([^|}\n]+)/g)].map(m => m[1].trim()).filter(Boolean);
    if (!name) continue;
    covenants[name] = { name, required, effect, operators };
    for (const op of operators) {
      if (!operatorCovenants[op]) operatorCovenants[op] = [];
      if (!operatorCovenants[op].includes(name)) operatorCovenants[op].push(name);
    }
  }
  return { covenants, operatorCovenants };
}

const operatorKey = name => normalizeName(String(name ?? '').replace(/[（(]卫戍协议[）)]\s*$/u, '')).toLowerCase();

function readRowParameters(source, start) {
  const parts = [];
  const delimiters = /\{\{|\}\}|\[\[|\]\]|\|/g;
  delimiters.lastIndex = start;
  let from = start;
  let templates = 1;
  let links = 0;
  for (let token = delimiters.exec(source); token; token = delimiters.exec(source)) {
    if (token[0] === '{{') templates++;
    if (token[0] === '}}') templates--;
    if (token[0] === '[[') links++;
    if (token[0] === ']]') links--;
    if (templates === 0 || (token[0] === '|' && templates === 1 && links === 0)) {
      parts.push(source.slice(from, token.index));
      from = delimiters.lastIndex;
    }
    if (templates === 0) {
      const parameters = new Map();
      for (const part of parts) {
        const equal = part.indexOf('=');
        if (equal > 0) parameters.set(part.slice(0, equal).trim(), part.slice(equal + 1).trim());
      }
      return parameters;
    }
  }
  return new Map();
}

export function parsePrtsProtocolTraits(wikitext) {
  const source = String(wikitext ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const traits = new Map();
  const prototypes = new Map();
  const formatTrait = text => stripWikiMarkup(String(text ?? '').replace(/<([\p{Script=Han}][^<>\n]{0,80})>/gu, '【$1】'));
  for (const row of source.matchAll(/\{\{\s*卫戍协议\/参战干员(?=\s*\|)/g)) {
    const params = readRowParameters(source, row.index + row[0].length);
    const name = stripWikiMarkup(params.get('干员'));
    const base = formatTrait(params.get('特质1'));
    if (!name || !base) continue;
    const entry = {
      name,
      type: stripWikiMarkup(params.get('特质类型')),
      base,
      elite: formatTrait(params.get('特质2')),
      covenants: ['盟约1', '盟约2', '盟约3'].map(key => stripWikiMarkup(params.get(key))).filter(Boolean)
    };
    traits.set(operatorKey(name), entry);
    const prototype = operatorKey(stripWikiMarkup(params.get('原型')));
    // Several presets can share a prototype name. Keep aliases only when unambiguous.
    if (prototype) prototypes.set(prototype, prototypes.has(prototype) ? null : entry);
  }
  for (const [name, entry] of prototypes) {
    if (entry && !traits.has(name)) traits.set(name, entry);
  }
  return Object.fromEntries(traits);
}

export function createPrtsCovenantCache({ file, log = () => {} }) {
  const store = createJsonStore({
    file,
    version: 1,
    defaults: () => ({ updatedAt: 0, covenants: {}, operatorCovenants: {}, protocolTraits: {}, protocolTraitsUpdatedAt: 0 }),
    reloadOnMtime: true,
    log
  });

  function read() {
    const data = store.read();
    return { protocolTraits: {}, protocolTraitsUpdatedAt: 0, ...data };
  }

  async function fetchPage(title, { fetchImpl, signal }) {
    const url = new URL(PRTS_API);
    url.search = new URLSearchParams({
      action: 'query', titles: title, prop: 'revisions', rvprop: 'content',
      rvslots: 'main', redirects: '1', format: 'json', formatversion: '2'
    });
    const timeout = AbortSignal.timeout(5000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const res = await fetchImpl(url.toString(), { signal: combined, headers: { 'user-agent': 'qq-bridge-arknights-coop/0.1' } });
      if (!res.ok) return '';
      const data = await res.json();
      return data?.query?.pages?.[0]?.revisions?.[0]?.slots?.main?.content ?? '';
    } catch {
      return '';
    }
  }

  async function sync({ fetchImpl = fetch, force = false, signal } = {}) {
    const current = read();
    const now = Date.now();
    if (!force && now - current.updatedAt < CACHE_TTL_MS && Object.keys(current.covenants ?? {}).length >= 10
      && now - current.protocolTraitsUpdatedAt < CACHE_TTL_MS && Object.keys(current.protocolTraits ?? {}).length > 0) {
      return current;
    }
    const mergedCovenants = { ...(current?.covenants ?? {}) };
    const mergedOps = { ...(current?.operatorCovenants ?? {}) };
    let protocolTraits = current.protocolTraits;
    let protocolTraitsUpdatedAt = current.protocolTraitsUpdatedAt;
    let updatedAt = current.updatedAt;
    const pages = await Promise.all(COVENANT_PAGES.map(title => fetchPage(title, { fetchImpl, signal })));
    if (signal?.aborted) return current;
    for (const [i, text] of pages.entries()) {
      if (!text) continue;
      const isCurrent = COVENANT_PAGES[i] === CURRENT_PROTOCOL_PAGE;
      const parsed = parsePrtsCovenantWikitext(text);
      for (const [k, v] of Object.entries(parsed.covenants)) {
        if (isCurrent || !mergedCovenants[k] || v.operators.length >= (mergedCovenants[k].operators?.length ?? 0)) {
          mergedCovenants[k] = v;
        }
        updatedAt = now;
      }
      for (const [op, list] of Object.entries(parsed.operatorCovenants)) {
        mergedOps[op] = [...new Set([...(mergedOps[op] ?? []), ...list])];
      }
      if (isCurrent) {
        const traits = parsePrtsProtocolTraits(text);
        if (Object.keys(traits).length) {
          protocolTraits = traits;
          protocolTraitsUpdatedAt = now;
        }
      }
    }
    const next = { updatedAt, covenants: mergedCovenants, operatorCovenants: mergedOps, protocolTraits, protocolTraitsUpdatedAt };
    if (updatedAt !== current.updatedAt || protocolTraitsUpdatedAt !== current.protocolTraitsUpdatedAt) store.write(next);
    return next;
  }

  function lookupCovenant(name) {
    const data = store.read();
    return data?.covenants?.[name] ?? null;
  }

  function lookupOperatorCovenants(name) {
    const traits = lookupOperatorTrait(name);
    if (traits) return traits.covenants;
    const data = read();
    return data?.operatorCovenants?.[name] ?? [];
  }

  function lookupOperatorTrait(name) {
    const traits = read().protocolTraits ?? {};
    const key = operatorKey(name);
    return Object.hasOwn(traits, key) ? traits[key] : null;
  }

  return { file, read, sync, lookupCovenant, lookupOperatorCovenants, lookupOperatorTrait };
}

function readField(wikitext, key) {
  const re = new RegExp(`^\\|\\s*${key}\\s*=(.*)$`, 'm');
  const match = wikitext.match(re);
  return match ? stripWikiMarkup(match[1]) : '';
}

export function parsePrtsOperatorWikitext(name, wikitext) {
  if (!wikitext || !/\{\{CharinfoV2/i.test(wikitext)) return null;
  const profession = readField(wikitext, '职业');
  const branch = readField(wikitext, '分支');
  const position = readField(wikitext, '位置');
  const trait = readField(wikitext, '特性');
  const tags = readField(wikitext, '标签');
  const nation = readField(wikitext, '所属国家');
  const rarity = Number(readField(wikitext, '稀有度')) || null;
  if (!profession && !trait) return null;

  let role = 'damage';
  if (position.includes('近战') || /(?:重装|近卫|先锋)/.test(profession)) role = 'front';
  else if (/(?:医疗|辅助)/.test(profession)) role = 'support';

  const factions = extractFactionsFromText(`${nation} ${tags}`);
  const parts = [
    profession && branch ? `${profession}·${branch}` : profession,
    position,
    trait ? `特性:${trait}` : '',
    tags ? `标签:${tags}` : '',
    nation ? `阵营:${nation}` : ''
  ].filter(Boolean);

  return {
    name: readField(wikitext, '干员名') || name,
    profession,
    branch,
    position,
    rarity,
    role,
    factions,
    traitText: `[PRTS] ${parts.join('，')}`
  };
}

/**
 * 查询 prts.wiki MediaWiki API 获取目录外干员的职业/位置/特性，并供调用方持久化到本地图鉴。
 */
export async function lookupPrtsOperator(name, { fetchImpl = fetch, timeoutMs = 2800, signal } = {}) {
  const clean = String(name ?? '').trim();
  if (!clean || clean.length > 16 || !/[\u4e00-\u9fa5]/.test(clean)) return null;
  const url = `${PRTS_API}?action=query&titles=${encodeURIComponent(clean)}&prop=revisions&rvprop=content&rvslots=main&redirects=1&format=json&formatversion=2`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
  const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  try {
    const res = await fetchImpl(url, {
      signal: combined,
      headers: { 'user-agent': 'qq-bridge-arknights-coop/0.1' }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const page = data?.query?.pages?.[0];
    if (!page || page.missing) return null;
    const wikitext = page.revisions?.[0]?.slots?.main?.content ?? '';
    return parsePrtsOperatorWikitext(clean, wikitext);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
