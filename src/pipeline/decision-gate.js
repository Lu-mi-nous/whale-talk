// 基于 Gemini Decisions API 的可选唤醒门限（decisionGate）。
//
// 在唤醒主模型（DSH）之前，先用极低延迟、零输出 token 的 Decisions API（gemini-decision-1）
// 对非直呼/模糊唤醒做一次二分类预判（should_reply），拦截明显不需要回复的闲聊噪音，
// 从而大幅节省主模型的上下文与调用成本。
//
// 原则：
// - 默认关闭（enabled: false），需显式启用并配置 apiKey（或环境变量 GEMINI_API_KEY）；
// - 默认仅门控非直呼/模糊唤醒（anyMessage / probability / replyCheck / proactiveCheck / keyword / poke），
//   直呼（private / atMention / pokeSelf / question / nameMention / speaker）与 bootstrap / timeout / manual 默认放行；
// - 一律 fail-open：缺少 key、网络超时、API 异常或响应格式无效时放行，绝不让机器人静默卡死。
import { openTunnel, isBlockedHost } from '../plugin-api/network.js';
import { formatAddressFacts, formatLocalDateTime, formatMessageTimeTag } from './message-format.js';
import { createDecisionGateHistory } from './decision-gate-history.js';

export const DEFAULT_DECISION_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const DEFAULT_DECISION_MODEL = 'gemini-decision-1';
export const DEFAULT_DECISION_THRESHOLD = 0.3;
export const DEFAULT_DECISION_TIMEOUT_MS = 5000;

const ALWAYS_EXEMPT_REASONS = new Set(['bootstrap', 'timeout']);
// 无新消息的低优先级主动探测：门限 API 故障或响应异常时走 fail-close（跳过不唤醒），
// 避免本地代理未开/上游抖动时把大量静默会话放行给主模型空烧 token；
// 有真实新消息的唤醒（anyMessage/replyCheck/probability/poke/startupBackfill 等）保持 fail-open。
const FAIL_CLOSE_REASONS = new Set(['proactiveCheck']);
const DIRECT_BYPASS_REASONS = new Set([
  'private',
  'atMention',
  'pokeSelf',
  'question',
  'nameMention',
  'speaker'
]);

function baseReason(reason) {
  return String(reason ?? '').split(':')[0];
}

function clamp(num, min, max, fallback) {
  const n = Number(num);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function stripLoneSurrogates(str) {
  return String(str ?? '').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

function truncateText(text, maxChars = 200) {
  const s = stripLoneSurrogates(text).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const chars = Array.from(s);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') + '…' : s;
}

function formatMessageLine(m, now = Date.now()) {
  if (!m) return '';
  const sender = m.isSelf ? '机器人(自己)' : String(m.senderName || m.sender || m.userId || '群友');
  const tags = [];
  if (!m.isSelf && /^[1-9]\d*$/.test(String(m.userId ?? ''))) tags.push(`QQ=${m.userId}`);
  const timeTag = formatMessageTimeTag(m.time ?? m.ts, now);
  if (timeTag) tags.push(timeTag);
  const address = formatAddressFacts(m);
  if (address) tags.push(address);
  if (m.addressedElsewhere && !m.poke) tags.push('在叫别人');
  const tagText = tags.length ? ` [${tags.join(',')}]` : '';
  const body = truncateText(m.text ?? m.plain ?? (m.poke ? '[戳一戳]' : ''), 220) || '[媒体/空消息]';
  return `- ${sender}${tagText}: ${body}`;
}

function normalizeDecisionGateOverrides(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [k, raw] of Object.entries(input)) {
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = {};
    if (typeof raw.enabled === 'boolean') entry.enabled = raw.enabled;
    if (raw.threshold !== undefined && raw.threshold !== null && Number.isFinite(Number(raw.threshold))) {
      entry.threshold = clamp(raw.threshold, 0.01, 0.99, DEFAULT_DECISION_THRESHOLD);
    }
    if (typeof raw.customInstructions === 'string') {
      entry.customInstructions = raw.customInstructions.trim();
    }
    if (Object.keys(entry).length > 0) out[k] = entry;
  }
  return out;
}

/** 读取并归一化 decisionGate 配置。 */
export function normalizeDecisionGateConfig(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    enabled: src.enabled === true,
    apiKey: String(src.apiKey ?? '').trim(),
    model: String(src.model || DEFAULT_DECISION_MODEL).trim(),
    endpoint: String(src.endpoint || DEFAULT_DECISION_ENDPOINT).trim(),
    proxy: String(src.proxy ?? '').trim(),
    threshold: clamp(src.threshold, 0.01, 0.99, DEFAULT_DECISION_THRESHOLD),
    timeoutMs: Math.round(clamp(src.timeoutMs, 300, 15000, DEFAULT_DECISION_TIMEOUT_MS)),
    gateDirect: src.gateDirect === true,
    recentLimit: Math.round(clamp(src.recentLimit, 0, 30, 8)),
    unreadLimit: Math.round(clamp(src.unreadLimit, 1, 30, 10)),
    customInstructions: String(src.customInstructions ?? '').trim(),
    overrides: normalizeDecisionGateOverrides(src.overrides)
  };
}

/** 按会话 key 合并单群/私聊覆盖项（enabled / threshold / customInstructions）。 */
export function resolveDecisionGateForKey(dg, key) {
  const base = normalizeDecisionGateConfig(dg);
  const ov = key && base.overrides && typeof base.overrides === 'object' ? base.overrides[String(key)] : null;
  if (!ov) return base;
  return {
    ...base,
    enabled: typeof ov.enabled === 'boolean' ? ov.enabled : base.enabled,
    threshold: Number.isFinite(Number(ov.threshold)) ? clamp(ov.threshold, 0.01, 0.99, base.threshold) : base.threshold,
    customInstructions: typeof ov.customInstructions === 'string' && ov.customInstructions.length > 0
      ? ov.customInstructions
      : base.customInstructions
  };
}

/** 判断本次唤醒是否需要经过 Decisions API 门控。 */
export function shouldEvaluateDecisionGate({ cfg, key = '', reason, manual = false } = {}) {
  if (manual) return { evaluate: false, why: 'manual' };
  const rawDg = cfg?.socialV2?.replyGate?.decisionGate;
  if (!rawDg || rawDg.enabled !== true) return { evaluate: false, why: 'decision-gate-disabled' };
  const ov = key && rawDg.overrides && typeof rawDg.overrides === 'object' ? rawDg.overrides[String(key)] : null;
  if (ov && ov.enabled === false) return { evaluate: false, why: 'decision-gate-disabled-for-key' };
  const base = baseReason(reason);
  if (ALWAYS_EXEMPT_REASONS.has(base)) return { evaluate: false, why: `exempt-${base}` };
  if (rawDg.gateDirect !== true && DIRECT_BYPASS_REASONS.has(base)) {
    return { evaluate: false, why: `direct-bypass-${base}` };
  }
  return { evaluate: true, why: 'eligible' };
}

/** 构造发给 Decisions API 的紧凑上下文文本。 */
export function buildDecisionInput({ key, reason, st, botNames = [], recentLimit = 8, unreadLimit = 10, now = Date.now() } = {}) {
  const isPrivate = String(key ?? '').startsWith('private:');
  const names = Array.isArray(botNames) && botNames.length ? botNames.filter(Boolean).join(' / ') : '机器人';
  const unread = Array.isArray(st?.unread) ? st.unread : [];
  const unreadSlice = unread.slice(-Math.max(1, unreadLimit));
  const unreadSeqSet = new Set(unreadSlice.map((m) => m?.seq).filter((s) => s != null));

  const recentAll = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
  const recentFiltered = recentAll
    .filter((m) => m && (m.seq == null || !unreadSeqSet.has(m.seq)))
    .slice(-Math.max(0, recentLimit));

  const wakeReasonLabel = baseReason(reason) === 'poke'
    ? 'poke (another member poked someone else, NOT the bot)'
    : (reason || 'unknown');
  const lines = [
    `ChatType: ${isPrivate ? 'private' : 'group'} (${key || 'unknown'})`,
    `BotNames: ${names}`,
    `WakeReason: ${wakeReasonLabel}`
  ];
  const currentTime = formatLocalDateTime(now);
  if (currentTime) lines.push(`CurrentTime: ${currentTime}`);

  if (recentFiltered.length) {
    lines.push('RecentHistory:');
    for (const m of recentFiltered) {
      const line = formatMessageLine(m, now);
      if (line) lines.push(line);
    }
  }

  if (unreadSlice.length) {
    lines.push('UnreadMessages:');
    for (const m of unreadSlice) {
      const line = formatMessageLine(m, now);
      if (line) lines.push(line);
    }
  } else {
    lines.push('UnreadMessages: (none)');
  }

  return lines.join('\n');
}

function buildQuestionInstructions(botNames = [], customInstructions = '') {
  const label = Array.isArray(botNames) && botNames.length ? botNames[0] : 'the bot';
  const base =
    `Should the QQ chat bot (${label}) wake up and reply to the unread messages right now? ` +
    'Resolve who is being addressed using the speaker, mentions, quotes, poke target tags (拍了别人/非机器人/拍了机器人) and preceding turns. ' +
    'Do not confuse other group members or other bots with similar names as the bot. ' +
    'Pay attention to CurrentTime and each message timestamp/age: answer NO if the unread messages are stale casual chatter, isolated stickers/images, or cooled-down topics from long ago (e.g. >15-20 minutes old) that no longer warrant a delayed reply. ' +
    'If WakeReason is poke (someone poked another member, NOT the bot), default to NO unless the bot itself was directly addressed. ' +
    'Answer NO if another member or bot has already replied to the same message or poke with the same point, so replying would merely repeat or paraphrase what was just said. ' +
    'Answer YES if someone is addressing the bot, asking a question or making a request where the bot can meaningfully contribute, ' +
    'or naturally continuing an active conversation with the bot. ' +
    'Answer NO if the messages are casual chatter among other members, noise/reactions, already concluded, ' +
    'or if replying would be intrusive or unnecessary.';
  return customInstructions ? `${base}\nAdditional guidance: ${customInstructions}` : base;
}

async function postJsonViaTunnel({ endpoint, proxy, headers, body, timeoutMs }) {
  const u = new URL(endpoint);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`不支持的协议: ${u.protocol}`);
  }
  if (isBlockedHost(u.hostname)) {
    throw new Error(`拒绝访问内网或本机地址: ${u.hostname}`);
  }
  const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  const socket = await openTunnel({ proxy, host: u.hostname, port, timeoutMs });
  const payload = JSON.stringify(body);
  const reqHeaders = [
    `POST ${u.pathname}${u.search} HTTP/1.1`,
    `Host: ${u.host}`,
    'Accept: application/json',
    'Accept-Encoding: identity',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(payload)}`,
    'Connection: close'
  ];
  for (const [k, v] of Object.entries(headers || {})) {
    reqHeaders.push(`${k}: ${v}`);
  }
  const rawReq = reqHeaders.join('\r\n') + '\r\n\r\n' + payload;

  return new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      reject(new Error(`Decisions API 请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    socket.on('data', (chunk) => chunks.push(chunk));
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    socket.once('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const raw = Buffer.concat(chunks);
      const sep = raw.indexOf('\r\n\r\n');
      if (sep < 0) return reject(new Error('Decisions API 响应缺少 HTTP 头'));
      const head = raw.subarray(0, sep).toString('latin1');
      let bodyBuf = raw.subarray(sep + 4);
      const status = Number((head.match(/^HTTP\/1\.\d (\d+)/) ?? [])[1] || 0);
      if (/transfer-encoding:\s*chunked/i.test(head)) {
        bodyBuf = decodeChunked(bodyBuf);
      }
      const text = bodyBuf.toString('utf8');
      resolve({
        ok: status >= 200 && status < 300,
        status,
        text: async () => text,
        json: async () => JSON.parse(text)
      });
    });
    socket.write(rawReq);
  });
}

function decodeChunked(buf) {
  const out = [];
  let offset = 0;
  while (offset < buf.length) {
    const lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const size = parseInt(buf.subarray(offset, lineEnd).toString('ascii').split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = lineEnd + 2;
    out.push(buf.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(out);
}

/** 调用 Gemini Decisions API。 */
export async function callDecisionsApi({
  apiKey,
  model = DEFAULT_DECISION_MODEL,
  endpoint = DEFAULT_DECISION_ENDPOINT,
  proxy = '',
  timeoutMs = DEFAULT_DECISION_TIMEOUT_MS,
  input,
  instructions,
  questions = { should_reply: { type: 'noul', instructions } },
  fetchImpl = globalThis.fetch
} = {}) {
  const payload = { model, input, questions };
  const headers = {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey
  };

  if (proxy) {
    const res = await postJsonViaTunnel({ endpoint, proxy, headers, body: payload, timeoutMs });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    return res.json();
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch 不可用');
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`Decisions API 请求超时 (${timeoutMs}ms)`)), timeoutMs);
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: ac.signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 创建带统计快照的 decisionGate 评估器。 */
export function createDecisionGate({
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = Date.now,
  sampleFile,
  legacySampleLogFile,
  onUsage = null,
  log = () => {}
} = {}) {
  const history = createDecisionGateHistory({ file: sampleFile, legacyLogFile: legacySampleLogFile, now, log });
  const stats = {
    checked: 0,
    allowed: 0,
    blocked: 0,
    errors: 0,
    failOpen: 0,
    failClose: 0,
    skipped: 0,
    totalInputTokens: 0,
    byReason: {},
    byKey: {},
    lastDecision: null
  };
  let warnedMissingKey = false;

  const bumpBreakdown = (key, reason, outcome, noul = null, threshold = null, ts = 0) => {
    const r = baseReason(reason) || 'unknown';
    const k = String(key || 'unknown');
    if (!stats.byReason[r]) stats.byReason[r] = { allow: 0, block: 0, failOpen: 0, failClose: 0 };
    if (!stats.byKey[k]) stats.byKey[k] = { allow: 0, block: 0, failOpen: 0, failClose: 0, lastNoul: null, lastAt: 0 };
    if (outcome in stats.byReason[r]) stats.byReason[r][outcome]++;
    if (outcome in stats.byKey[k]) stats.byKey[k][outcome]++;
    if (Number.isFinite(noul)) stats.byKey[k].lastNoul = noul;
    if (ts) stats.byKey[k].lastAt = ts;
    history.record({
      at: ts || now(),
      key: k,
      reason: r,
      noul,
      threshold: Number.isFinite(threshold) ? threshold : null,
      allow: outcome === 'allow' || outcome === 'failOpen'
    });
  };

  async function evaluate({ cfg, key, reason, st, botNames = [], manual = false } = {}) {
    const gateCheck = shouldEvaluateDecisionGate({ cfg, key, reason, manual });
    if (!gateCheck.evaluate) {
      stats.skipped++;
      return { allow: true, checked: false, why: gateCheck.why };
    }

    const dg = resolveDecisionGateForKey(cfg?.socialV2?.replyGate?.decisionGate, key);
    const apiKey = dg.apiKey || String(env?.GEMINI_API_KEY ?? '').trim();
    if (!apiKey) {
      stats.skipped++;
      if (!warnedMissingKey) {
        warnedMissingKey = true;
        log('[decisionGate] 已启用但未配置 apiKey（或 GEMINI_API_KEY 环境变量），将默认放行（fail-open）');
      }
      return { allow: true, checked: false, why: 'missing-api-key' };
    }

    const evalNow = now();
    const input = buildDecisionInput({
      key,
      reason,
      st,
      botNames,
      recentLimit: dg.recentLimit,
      unreadLimit: dg.unreadLimit,
      now: evalNow
    });
    const instructions = buildQuestionInstructions(botNames, dg.customInstructions);

    const startedAt = now();
    const failClose = FAIL_CLOSE_REASONS.has(baseReason(reason));
    stats.checked++;
    try {
      const data = await callDecisionsApi({
        apiKey,
        model: dg.model,
        endpoint: dg.endpoint,
        proxy: dg.proxy,
        timeoutMs: dg.timeoutMs,
        input,
        instructions,
        fetchImpl
      });
      const latencyMs = Math.max(0, now() - startedAt);
      const ans = data?.answers?.should_reply;
      const prob = Number(ans?.noul);
      const confidence = Number(ans?.confidence);
      const inputTokens = Number(data?.usage?.total_input_tokens ?? data?.usage?.total_tokens ?? 0);
      const hasUsage = Number.isFinite(inputTokens) && inputTokens > 0;
      if (hasUsage) {
        stats.totalInputTokens += inputTokens;
      }
      const reportUsage = (status) => {
        try {
          onUsage?.({
            input: hasUsage ? inputTokens : 0,
            cacheRead: 0,
            output: 0,
            model: String(data?.model || dg.model || DEFAULT_DECISION_MODEL).trim(),
            hasUsage,
            status,
            elapsedMs: latencyMs
          }, { key, reason, label: '唤醒预判（Decisions）', category: 'background' });
        } catch {}
      };

      if (!Number.isFinite(prob)) {
        stats.errors++;
        if (failClose) {
          stats.blocked++;
          stats.failClose++;
        } else {
          stats.allowed++;
          stats.failOpen++;
        }
        const tsNow = now();
        bumpBreakdown(key, reason, failClose ? 'failClose' : 'failOpen', null, dg.threshold, tsNow);
        reportUsage('ok');
        reportUsage('invalid-output');
        const res = {
          allow: !failClose,
          checked: true,
          why: failClose ? 'invalid-response-blocked' : 'invalid-response',
          latencyMs
        };
        if (failClose) {
          log(`[decisionGate] 响应格式无效，已 fail-close 拦截 ${key}（${reason}）`);
        }
        stats.lastDecision = { at: tsNow, key, reason, ...res };
        return res;
      }

      reportUsage('ok');
      const allow = prob >= dg.threshold;
      if (allow) stats.allowed++;
      else stats.blocked++;
      const tsNow = now();
      bumpBreakdown(key, reason, allow ? 'allow' : 'block', prob, dg.threshold, tsNow);

      const res = {
        allow,
        checked: true,
        why: allow ? 'decision-allow' : 'decision-block',
        prob,
        confidence: Number.isFinite(confidence) ? confidence : null,
        threshold: dg.threshold,
        inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
        latencyMs
      };
      stats.lastDecision = { at: tsNow, key, reason, ...res };
      return res;
    } catch (error) {
      const latencyMs = Math.max(0, now() - startedAt);
      stats.errors++;
      if (failClose) {
        stats.blocked++;
        stats.failClose++;
      } else {
        stats.allowed++;
        stats.failOpen++;
      }
      const tsNow = now();
      bumpBreakdown(key, reason, failClose ? 'failClose' : 'failOpen', null, dg.threshold, tsNow);
      try {
        onUsage?.({
          input: 0,
          cacheRead: 0,
          output: 0,
          model: String(dg.model || DEFAULT_DECISION_MODEL).trim(),
          hasUsage: false,
          status: 'gateway-error',
          elapsedMs: latencyMs
        }, { key, reason, label: '唤醒预判（Decisions）', category: 'background' });
      } catch {}
      const msg = error?.message ?? String(error);
      log(`[decisionGate] 调用失败，已 ${failClose ? 'fail-close 拦截' : 'fail-open 放行'} ${key}（${reason}）：${msg}`);
      const res = {
        allow: !failClose,
        checked: true,
        why: failClose ? 'api-error-blocked' : 'api-error',
        error: msg,
        latencyMs
      };
      stats.lastDecision = { at: tsNow, key, reason, ...res };
      return res;
    }
  }

  function snapshot() {
    const byReason = {};
    for (const [k, v] of Object.entries(stats.byReason)) byReason[k] = { ...v };
    const byKey = {};
    for (const [k, v] of Object.entries(stats.byKey)) byKey[k] = { ...v };
    return {
      checked: stats.checked,
      allowed: stats.allowed,
      blocked: stats.blocked,
      errors: stats.errors,
      failOpen: stats.failOpen,
      failClose: stats.failClose,
      skipped: stats.skipped,
      totalInputTokens: stats.totalInputTokens,
      byReason,
      byKey,
      recentSamples: history.recent(),
      lastDecision: stats.lastDecision ? { ...stats.lastDecision } : null
    };
  }

  return { evaluate, snapshot };
}
