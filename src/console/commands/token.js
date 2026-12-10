// R4.7-3：Token 领域命令（刷新 / 渲染 / 发群）。
//
// 路由只保留鉴权（console token / agent token / 工具开关）与参数解析；
// 「能不能发」（模式、暂停、熔断、静默）和「发出去要做什么」（渲染、发送、清理缓存、
// 写时间线）都在这里。这样新增一个发送前置条件时不用再改路由的依赖清单。
//
// 依赖全部注入，命令本身不 import 桥接实现：同一个模块可以在测试里用替身跑通。

import { parseTokenReportRequest } from '../../pipeline/content-request.js';
import { mergeTokenUsage, summarizeTokenSources } from '../../token-service.js';
import { recordFulfillmentAnswered } from './messaging.js';

const EMPTY_USAGE = Object.freeze({ days: {}, models: {}, turns: 0, calls: 0 });
const TITLE_MAX = 40;
const DEFAULT_TITLE = 'Token 用量';
const DEFAULT_RANGE_DAYS = 7;
const VALID_METRICS = new Set(['tokens', 'input', 'uncached', 'cacheRead', 'output', 'calls']);
const normalizeRangeDays = (v) => [7, 14, 30].includes(Number(v)) ? Number(v) : DEFAULT_RANGE_DAYS;

function resolveEffectiveView(view, metric) {
  const v = String(view ?? '').trim();
  const m = String(metric ?? '').trim();
  if (!v && VALID_METRICS.has(m) && m !== 'tokens') return 'trend';
  return v || 'overview';
}

export function createTokenCommands({
  live = {},
  cfg = {},
  ROOT = '',
  path = null,
  readJsonSafe = null,
  atomicWriteJson = null,
  socialV2 = {},
  ops = {},
  fs,
  loadTokenUsage,
  refreshTokenUsage,
  buildTokenReport,
  renderTokenReport,
  summarizeTokenReport,
  pruneTokenReportCache,
  onebotSendImageFile,
  appendActivity,
  log,
  modeAllowed,
  shouldBlockSilentReply,
  qoderCredits = null,
  normalizeQoderCreditsConfig = null
} = {}) {
  const logLine = (message) => { try { log?.(message); } catch { /* 日志失败不影响主流程 */ } };
  const cleanTitle = (raw) => String(raw ?? '').trim().slice(0, TITLE_MAX) || DEFAULT_TITLE;
  const readUsage = () => live.tokenUsage
    || (typeof loadTokenUsage === 'function' ? loadTokenUsage() : null)
    || EMPTY_USAGE;

  /** 后台重算：全量扫描 13~15 秒，调用方必须 fire-and-forget，不能同步等。 */
  async function refresh({ force = false } = {}) {
    if (typeof refreshTokenUsage !== 'function') throw new Error('Token 统计能力不可用');
    return refreshTokenUsage({ force });
  }

  function getConversationState(key) {
    if (!key) return null;
    if (typeof socialV2?.conversations?.get === 'function') return socialV2.conversations.get(key) || null;
    return socialV2?.conversations?.[key] || null;
  }

  /**
   * 兜底识别会话里群友刚点名的多口径参数（实测模型偶发只传 key+token 漏掉 view/metric/range）。
   * 模型显式传了非默认参数时一律以模型为准。
   */
  function inferSessionReportHint(key) {
    const st = getConversationState(key);
    if (!st) return null;
    const isGroup = key.startsWith('group:');
    const unread = Array.isArray(st.unread) ? st.unread : [];
    for (const m of [...unread].reverse().slice(0, 8)) {
      if (!m || m.isSelf || (isGroup && m.addressedElsewhere)) continue;
      const hit = parseTokenReportRequest(m.plain ?? m.text ?? '');
      if (hit && (hit.view || hit.metric || hit.range || hit.fresh)) return hit;
    }
    const now = Date.now();
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    for (const m of [...recent].reverse().slice(0, 6)) {
      if (!m || m.isSelf || (isGroup && m.addressedElsewhere)) continue;
      if (now - (Number(m.time) || 0) > 120000) continue;
      const hit = parseTokenReportRequest(m.plain ?? m.text ?? '');
      if (hit && (hit.view || hit.metric || hit.range || hit.fresh)) return hit;
    }
    return null;
  }

  /**
   * 渲染报表（不发群）。`refresh=true` 时先同步增量重算一次——
   * 群友明确问"今天用了多少"时值得等，拿 6 小时前的旧数回答可能差出一大截；
   * 但不做全量强制重算（force 由调用方显式传）。
   */
  async function renderReport({ title, force = false, refresh: doRefresh = false, view, metric, range = DEFAULT_RANGE_DAYS } = {}) {
    if (typeof buildTokenReport !== 'function' || typeof renderTokenReport !== 'function') {
      return { ok: false, error: 'Token 报表能力不可用' };
    }
    const effectiveMetric = String(metric ?? '').trim() || 'tokens';
    const effectiveView = resolveEffectiveView(view, effectiveMetric);
    if (doRefresh) await refresh({});
    const turnMetrics = typeof live.turnMetrics === 'function' ? live.turnMetrics() : null;
    const rawUsage = readUsage();
    const todayDay = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const mergedUsage = mergeTokenUsage(rawUsage);
    const todaySources = summarizeTokenSources(rawUsage, todayDay);
    const report = buildTokenReport({ ...mergedUsage, todaySources }, { recentDays: normalizeRangeDays(range), turnMetrics });
    if (report && typeof report === 'object') {
      report.activeView = effectiveView;
      report.activeMetric = effectiveMetric;
    }
    const r = await renderTokenReport(report, { title: cleanTitle(title), force, view: effectiveView, metric: effectiveMetric, log: logLine });
    if (!r?.ok) return { ok: false, error: r?.error || '报表渲染失败' };
    return { ok: true, report, file: r.file, bytes: r.bytes, cached: r.cached, view: effectiveView, metric: effectiveMetric };
  }

  /** 控制台预览：渲染成 PNG 字节，不发群。 */
  async function renderImage(options = {}) {
    const r = await renderReport(options);
    if (!r.ok) return r;
    if (!fs?.readFileSync) return { ok: false, error: '报表读取能力不可用' };
    try {
      return { ...r, buffer: fs.readFileSync(r.file) };
    } catch (error) {
      return { ok: false, error: `报表读取失败：${error?.message ?? error}` };
    }
  }

  /**
   * 发 Token 报表到会话。
   *
   * 四道发送闸在命令内：暂停 / 熔断 / 模式准入 / 静默。
   * agent token 与工具开关属于鉴权层，留在路由（与 send-image 等端点同规则）。
   */
  async function sendReport({ key, kind, id, title, refresh: doRefresh = false, view, metric, range } = {}) {
    if (socialV2.paused) return { ok: false, status: 403, error: 'AI 已暂停，当前不允许发送' };
    if (ops.isTokenFused?.(key)) {
      return { ok: false, status: 403, error: '会话已触发 Token 熔断，自动发送已停止；请先在控制台解除熔断' };
    }
    if (!Number.isFinite(id) || id <= 0
      || typeof modeAllowed !== 'function'
      || !modeAllowed(key, kind, id, cfg, live.currentMode)) {
      return { ok: false, status: 403, error: '当前模式不允许向该会话发送' };
    }
    if (typeof shouldBlockSilentReply === 'function' && shouldBlockSilentReply(key)) {
      return { ok: false, status: 403, error: '静默模式已开启，当前不允许发送' };
    }
    const hint = inferSessionReportHint(key);
    const rawView = String(view ?? '').trim();
    const rawMetric = String(metric ?? '').trim();
    const hasRange = range !== undefined && range !== null && String(range).trim() !== '';
    const mergedMetric = (rawMetric && rawMetric !== 'tokens') ? rawMetric : (hint?.metric || rawMetric || 'tokens');
    const mergedView = (rawView && rawView !== 'overview')
      ? rawView
      : (hint?.view || resolveEffectiveView(rawView, mergedMetric));
    const mergedRange = hasRange ? range : (hint?.range ?? DEFAULT_RANGE_DAYS);
    const mergedRefresh = Boolean(doRefresh || hint?.fresh);

    try {
      const r = await renderReport({ title, refresh: mergedRefresh, view: mergedView, metric: mergedMetric, range: mergedRange });
      if (!r.ok) return { ok: false, status: 500, error: r.error };
      if (typeof onebotSendImageFile !== 'function') {
        return { ok: false, status: 500, error: '图片发送能力不可用' };
      }
      await onebotSendImageFile(key, r.file, { label: 'Token 用量报表' });
      // 顺手清理旧报表缓存（每天都会产生新指纹文件，不清理会攒几千张）
      try { pruneTokenReportCache?.({ maxFiles: 20, maxAgeDays: 14 }); } catch { /* 清理失败不影响发送结果 */ }
      const st = getConversationState(key);
      if (Array.isArray(st?.recentMessages)) {
        st.recentMessages.push({
          messageId: null,
          sender: '我',
          text: `[图片] 发了 Token 用量报表（${r.view}/${r.metric}，${normalizeRangeDays(mergedRange)}天）`,
          plain: '[图片]',
          tail: '[图片]',
          quoteTargetIsSelf: false,
          isOwner: true,
          ownerLabel: '我',
          isSelf: true,
          media: [],
          hasMedia: false,
          forwardIds: [],
          hasForward: false,
          time: Date.now()
        });
      }
      if (st && recordFulfillmentAnswered(st)) {
        appendActivity?.(`${key} [whale] 已回复消息从未读移除`);
      }
      logLine(`[Token报表] 已发送到 ${key}（${r.view}/${r.metric}/${normalizeRangeDays(mergedRange)}d，${Math.round(r.bytes / 1024)}KB${r.cached ? '，缓存' : '，新渲染'}）`);
      appendActivity?.(`${key} [Token报表] 已发送 Token 用量图（${r.view}/${r.metric}）`);
      const report = r.report;
      return {
        ok: true,
        key,
        view: r.view,
        metric: r.metric,
        range: normalizeRangeDays(mergedRange),
        cached: r.cached,
        bytes: r.bytes,
        // 把关键数字一并回给模型：它在群友追问时要能回答，且**必须与图上同源**
        // （否则模型会凭印象再编一个数，和刚发出去的图对不上）。
        summary: typeof summarizeTokenReport === 'function' ? summarizeTokenReport(report) : null,
        today: { day: report.today.day, input: report.today.input, output: report.today.output, calls: report.today.calls },
        total: { input: report.all.input, output: report.all.output, calls: report.all.calls },
        stale: report.stale,
        ageText: report.ageText
      };
    } catch (error) {
      logLine(`Token 报表发送失败：${error?.message ?? error}`);
      return { ok: false, status: 500, error: `Token 报表发送失败：${error?.message ?? error}` };
    }
  }

  /** 同步刷新 Qoder 网关积分余额、定价与可选官方逐日消耗。 */
  async function refreshQoderCredits() {
    if (typeof qoderCredits?.refresh !== 'function') {
      return { ok: false, status: 503, error: 'Qoder 积分服务不可用' };
    }
    const snap = await qoderCredits.refresh({ force: true });
    return {
      ok: true,
      connected: Boolean(snap?.connected),
      fetchedAt: Number(snap?.fetchedAt) || 0,
      lastError: snap?.lastError || '',
      officialError: snap?.officialError || '',
      remain: snap?.summary?.remain ?? null
    };
  }

  /** 保存 Qoder 积分换算与可选面板密码（先写盘再改内存；绝不回传明文密码）。 */
  async function saveQoderCreditsConfig(body = {}) {
    if (!ROOT || !path?.join || typeof readJsonSafe !== 'function' || typeof atomicWriteJson !== 'function') {
      return { ok: false, status: 503, error: '配置写入能力不可用' };
    }
    const norm = typeof normalizeQoderCreditsConfig === 'function'
      ? normalizeQoderCreditsConfig
      : (v) => v;
    const cur = norm(cfg?.socialV2?.qoderCredits || {});
    const nextInput = { ...cur };
    if (typeof body.enabled === 'boolean') nextInput.enabled = body.enabled;
    if (typeof body.gatewayUrl === 'string') nextInput.gatewayUrl = body.gatewayUrl.trim();
    if (body.creditsPerUsd !== undefined) nextInput.creditsPerUsd = Number(body.creditsPerUsd);
    if (body.calibrationFactor !== undefined) nextInput.calibrationFactor = Number(body.calibrationFactor);
    if (body.pollIntervalMs !== undefined) nextInput.pollIntervalMs = Number(body.pollIntervalMs);
    if (body.clearPanelPassword === true) {
      nextInput.panelPassword = '';
    } else if (typeof body.panelPassword === 'string' && body.panelPassword.trim().length > 0) {
      nextInput.panelPassword = body.panelPassword.trim();
    }
    const next = norm(nextInput);

    // 校验 gatewayUrl 若非空必须是合法 http(s) 地址
    if (next.gatewayUrl) {
      try {
        const u = new URL(next.gatewayUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return { ok: false, status: 400, error: '网关地址必须以 http:// 或 https:// 开头' };
        }
      } catch {
        return { ok: false, status: 400, error: '网关地址格式无效' };
      }
    }

    const cfgPath = path.join(ROOT, 'config.json');
    let diskCfg;
    try {
      diskCfg = readJsonSafe(cfgPath, true);
    } catch (error) {
      return { ok: false, status: 500, error: `读取 config.json 失败：${error?.message ?? error}` };
    }
    if (!diskCfg || typeof diskCfg !== 'object') {
      return { ok: false, status: 500, error: 'config.json 内容异常，已拒绝覆盖' };
    }
    const updatedDisk = {
      ...diskCfg,
      socialV2: {
        ...(diskCfg.socialV2 || {}),
        qoderCredits: next
      }
    };
    try {
      atomicWriteJson(cfgPath, updatedDisk);
    } catch (error) {
      return { ok: false, status: 500, error: `写入 config.json 失败：${error?.message ?? error}` };
    }
    if (!cfg.socialV2 || typeof cfg.socialV2 !== 'object') cfg.socialV2 = {};
    cfg.socialV2.qoderCredits = next;
    try { qoderCredits?.clearAuth?.(); } catch {}
    let sync = null;
    if (typeof qoderCredits?.refresh === 'function') {
      try { sync = await qoderCredits.refresh({ force: true }); } catch {}
    }
    return {
      ok: true,
      config: {
        enabled: next.enabled,
        gatewayUrl: next.gatewayUrl,
        creditsPerUsd: next.creditsPerUsd,
        calibrationFactor: next.calibrationFactor,
        pollIntervalMs: next.pollIntervalMs,
        hasPanelPassword: next.panelPassword.length > 0
      },
      connected: Boolean(sync?.connected),
      lastError: sync?.lastError || '',
      officialError: sync?.officialError || ''
    };
  }

  return { refresh, renderReport, renderImage, sendReport, cleanTitle, refreshQoderCredits, saveQoderCreditsConfig };
}
