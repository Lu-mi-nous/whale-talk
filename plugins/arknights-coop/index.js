import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { imageSizeOf } from '../../src/plugin-api/media.js';
import { createCalibrationStore, inspectFrame } from './lib/calibration.js';
import { runAgentMatch } from './lib/agent-loop.js';
import { runExpressPractice } from './lib/express-practice.js';
import { expressCrops, expressProbesFor, readExpressPage } from './lib/express-ui.js';
import { createGameMemoryStore } from './lib/game-memory.js';
import { createLiveSimStore, createExpressLivePublisher } from './lib/live-sim-store.js';
import { createLlmAdvisor } from './lib/llm-advisor.js';
import { openNativeControl, startLayoutReader } from './lib/native-control.js';
import { readNativeWindow } from './lib/native.js';
import { DEFAULT_REST_SECONDS, EXPRESS_ROUNDS } from './lib/practice-rules.js';
import { createPrtsCovenantCache } from './lib/prts-lookup.js';
import { sceneFromText } from './lib/recognition.js';
import { replay } from './lib/replay.js';
import { runMatch } from './lib/session.js';
import { formatSimulatorBrief, simulateTurnOptions } from './lib/simulator.js';
import { createStrongholdCatalog } from './lib/sp-catalog.js';

const rootRoute = '/api/plugins/arknights-coop';
const localOnly = ({ socket }) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socket?.remoteAddress);
const notices = {
  'window-missing': '未找到已打开的原生客户端',
  'multiple-windows': '检测到多个原生客户端窗口',
  'not-visible': '游戏已最小化或窗口不可见',
  'foreground-needed': '后台无法采集，请把游戏置于前台',
  'capture-unavailable': '未取得有效游戏画面',
  'ocr-unavailable': '系统中文识别暂时不可用',
  'unrecognized-window': '无法确认原生客户端身份',
  'unsupported-os': '窗口采集需要 Windows',
  background: '已识别后台的原生客户端',
  foreground: '已识别前台的原生客户端'
};

export function create(ctx) {
  let started = false;
  let active = null;
  let nativeTask = null;
  let replayResult = null;
  let lastView = null;
  let lastProbe = '尚未探测';
  let lastLiveSummary = '待启动自动对局';
  const enabled = () => started && ctx.config.get().enabled === true;
  const group = () => String(ctx.config.get().groupId ?? '');
  const calibrationStore = createCalibrationStore({
    file: ctx.state.file('calibration.json'),
    log: msg => ctx.log(msg)
  });
  const gameMemory = createGameMemoryStore({
    file: ctx.state.file('game-memory.json'),
    log: msg => ctx.log(msg)
  });
  const covenantCache = createPrtsCovenantCache({
    file: ctx.state.file('prts-covenants.json'),
    log: msg => ctx.log(msg)
  });
  const strongholdCatalog = createStrongholdCatalog({
    file: ctx.state.file('sp-catalog.json'),
    log: msg => ctx.log(msg)
  });
  const liveSim = createLiveSimStore({
    file: ctx.state.file('live-sim.json'),
    log: msg => ctx.log(msg)
  });
  const panelHtmlUrl = new URL('./panel/live-sim.html', import.meta.url);
  const trajectoryFile = ctx.state.file('trajectories.jsonl');

  function stopMatch() {
    active?.controller.abort();
    lastView = null;
  }

  function calibrationSummary() {
    const profile = calibrationStore.getProfile();
    if (!profile) return '未配置';
    const bench = profile.benchSlots?.length ?? 0;
    const tiles = profile.boardTiles?.length ?? 0;
    return bench && tiles ? `已标定整备 ${bench} 格 / 棋盘 ${tiles} 格` : '仅商店运营（未标定整备/棋盘）';
  }

  function publishStatus(session, groupId, status) {
    if (session.controller.signal.aborted || !enabled() || group() !== groupId) {
      session.controller.abort();
      return;
    }
    if (!status?.summary) return;
    lastLiveSummary = status.summary;
    const key = `group:${groupId}`;
    const bulletin = `${status.round ?? 0}:${status.phase ?? 'unknown'}:${status.result ?? ''}`;
    lastView = { session, key, summary: status.summary, expiresAt: Date.now() + (status.result ? 60_000 : 15_000) };
    if (!status.important || !/^\d{5,12}$/.test(groupId) || !ctx.send.groupNotice || session.sent.has(bulletin)) return;
    session.sent.add(bulletin);
    const expiresAt = Date.now() + 8000;
    Promise.resolve().then(() => ctx.send.groupNotice(key, status.summary, {
      expiresAt,
      isCurrent: () => !session.controller.signal.aborted && enabled() && group() === groupId
        && lastView?.session === session && lastView.summary === status.summary
    })).catch(error => ctx.log(`群战况发送失败：${error.code ?? error.name}`));
  }

  function parseSwitchValue(value, message) {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    throw new TypeError(message);
  }

  ctx.console.registerConfigItems([
    {
      key: 'enabled', label: '启用对局插件', group: '同盟模拟', kind: 'switch',
      get: () => ctx.config.get().enabled === true,
      set(value) {
        const next = parseSwitchValue(value, '启用值必须为开或关');
        ctx.config.set('enabled', next);
        if (!next) stopMatch();
      }
    },
    {
      key: 'groupId', label: '战况接收群号', group: '同盟模拟', kind: 'text',
      get: group,
      set(value) {
        const id = String(value ?? '').trim();
        if (id && !/^\d{5,12}$/.test(id)) throw new TypeError('请填写有效的 QQ 群号，或留空');
        if (id !== group()) stopMatch();
        ctx.config.set('groupId', id);
      }
    },
    {
      key: 'llmEnabled', label: '启用模型战术决策', group: '同盟模拟', kind: 'switch',
      get: () => ctx.config.get().llmEnabled !== false,
      set(value) {
        ctx.config.set('llmEnabled', parseSwitchValue(value, '模型决策开关必须为开或关'));
      }
    },
    {
      key: 'gatewayUrl', label: '模型网关地址', group: '同盟模拟', kind: 'text',
      get: () => String(ctx.config.get().gatewayUrl || 'http://127.0.0.1:8790/v1'),
      set(value) {
        const url = String(value ?? '').trim();
        if (url && !/^https?:\/\/.+/.test(url)) throw new TypeError('请填写有效的 HTTP(S) 网关地址');
        ctx.config.set('gatewayUrl', url);
      }
    },
    {
      key: 'model', label: '决策模型名', group: '同盟模拟', kind: 'text',
      get: () => String(ctx.config.get().model || 'DeepSeek-Flash'),
      set(value) {
        ctx.config.set('model', String(value ?? '').trim());
      }
    }
  ]);

  ctx.console.registerRoute(`${rootRoute}/card`, (req, res, url, { sendJson }) => {
    const mem = gameMemory.summary();
    sendJson({
      ok: true,
      enabled: enabled(),
      client: lastProbe,
      calibration: calibrationSummary(),
      memory: `已学 ${mem.knownOperators} 名干员（${mem.operatorsWithTraits} 含特质）· ${mem.lessonsCount} 条实战经验 · ${mem.matchesRecorded} 局`,
      live: active ? `运行中：${lastLiveSummary}` : lastLiveSummary,
      replay: replayResult ? `回放${replayResult.status === 'win' ? '胜利' : replayResult.status === 'loss' ? '失败' : '已停止'}，确认 ${replayResult.applied} 步` : '尚未回放'
    });
  });

  ctx.console.registerRoute(`${rootRoute}/memory`, (req, res, url, { sendJson }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '实战记忆只能从本机读取' }, 403);
    sendJson({ ok: true, summary: gameMemory.summary(), data: gameMemory.readAll() });
  }, { method: 'GET' });
  ctx.console.registerRoute(`${rootRoute}/simulate`, async (req, res, url, { sendJson, readBody }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '本地推演只能从本机访问' }, 403);
    const body = typeof readBody === 'function' ? await readBody().catch(() => ({})) : {};
    const calibration = calibrationStore.getProfile(body?.profile || undefined);
    const catalogData = strongholdCatalog.read();
    const sim = simulateTurnOptions({
      state: body?.state ?? {},
      shop: Array.isArray(body?.shop) ? body.shop : [],
      credits: Number(body?.credits) || 0,
      places: Number(body?.places) || 0,
      calibration,
      catalog: catalogData
    });
    sendJson({ ok: true, catalog: strongholdCatalog.summary(), brief: formatSimulatorBrief(sim), sim });
  }, { method: 'POST' });

  // 实时推演只读看板 HTML（供控制台 iframe sandbox="allow-scripts" 嵌入）
  ctx.console.registerRoute(`${rootRoute}/panel`, (req, res, url, { sendJson }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '推演看板只能从本机访问' }, 403);
    try {
      const html = fs.readFileSync(panelHtmlUrl, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src http://127.0.0.1:* http://localhost:*; frame-ancestors 'self'",
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(html);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('panel not found');
    }
  }, { method: 'GET' });

  // 只读实时推演快照（支持 sandboxed iframe 跨进程自动轮询展示）
  ctx.console.registerRoute(`${rootRoute}/live-sim`, (req, res, url, { sendJson }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '推演快照只能从本机读取' }, 403);
    const data = liveSim.read();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify({ ok: true, data }));
  }, { method: 'GET' });
  ctx.console.registerRoute(`${rootRoute}/replay`, async (req, res, url, { sendJson }) => {
    replayResult = await replay();
    sendJson({ ok: true, ...replayResult });
  }, { method: 'POST' });

  async function onNative(action, req, res, { sendJson }) {
    if (!localOnly(req)) return sendJson({ ok: false, error: '窗口探测只能从本机访问' }, 403);
    if (nativeTask) return sendJson({ ok: false, error: '窗口探测正在运行' }, 409);
    const controller = new AbortController();
    nativeTask = controller;
    try {
      let result = await readNativeWindow(action === 'inspect' ? 'capture' : action, controller.signal);
      const deadline = Date.now() + 10_000;
      while ((action === 'recognize' || action === 'inspect') && result.status === 'foreground-needed' && Date.now() < deadline) {
        await delay(400, undefined, { signal: controller.signal });
        result = await readNativeWindow(action === 'inspect' ? 'capture' : action, controller.signal);
      }
      lastProbe = notices[result.status] ?? '未识别窗口状态';
      if (result.input === 'higher-integrity') lastProbe += '，客户端权限级别高于执行器';
      if (result.input === 'unknown') lastProbe += '，输入权限尚未确认';
      if (action === 'recognize' && typeof result.text === 'string') {
        const scene = sceneFromText(result.text);
        lastProbe = scene.label;
        return sendJson({ ok: true, ...scene });
      }
      if (action === 'inspect' && result.jpeg) {
        const buf = Buffer.from(result.jpeg, 'base64');
        const size = imageSizeOf(buf);
        const profile = calibrationStore.getProfile();
        const is1080p = size?.width === 1920 && size?.height === 1080;
        const crops = is1080p ? expressCrops : [];
        const probes = is1080p ? expressProbesFor(profile) : [];
        const reader = startLayoutReader();
        try {
          const ocr = await reader.read(result.jpeg, controller.signal, crops, probes);
          const frame = {
            capturedAt: Date.now(),
            width: size?.width || ocr.width || 0,
            height: size?.height || ocr.height || 0
          };
          const view = readExpressPage(frame, ocr, profile);
          const summary = inspectFrame(frame, ocr, view);
          lastProbe = view
            ? `已识别 ${view.mode ?? '卫戍'} · ${view.phase}${view.round ? ` 第${view.round}回合` : ''}${view.credits != null ? ` 资金${view.credits}` : ''}`
            : '已截取前台画面，尚未进入可识别的卫戍对局界面';
          return sendJson({ ok: true, ...summary });
        } finally {
          reader.close();
        }
      }
      if (action === 'capture' && result.jpeg) {
        const image = Buffer.from(result.jpeg, 'base64');
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(image);
        return;
      }
      return sendJson({ ok: ['foreground', 'background'].includes(result.status), status: result.status, input: result.input, message: lastProbe });
    } catch (error) {
      if (controller.signal.aborted) return sendJson({ ok: false, error: '窗口探测已停止' }, 409);
      ctx.log(`窗口采集失败：${error.code ?? error.name}`);
      lastProbe = '窗口采集失败';
      return sendJson({ ok: false, error: lastProbe }, 503);
    } finally {
      nativeTask = null;
    }
  }

  for (const action of ['probe', 'capture', 'recognize', 'inspect']) {
    ctx.console.registerRoute(`${rootRoute}/${action}`, (req, res, url, helpers) =>
      onNative(action, req, res, helpers), { method: action === 'capture' ? 'GET' : 'POST' });
  }

  ctx.console.registerRoute(`${rootRoute}/calibration`, (req, res, url, { sendJson }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '校准数据只能从本机读取' }, 403);
    sendJson({ ok: true, data: calibrationStore.readAll(), summary: calibrationSummary() });
  }, { method: 'GET' });

  ctx.console.registerRoute(`${rootRoute}/calibration`, async (req, res, url, { sendJson, readBody }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '校准数据只能从本机修改' }, 403);
    try {
      const body = typeof readBody === 'function' ? await readBody() : {};
      const name = String(body?.name ?? 'express-default').trim();
      const saved = calibrationStore.saveProfile(name, body?.profile ?? body, { activate: body?.activate !== false });
      sendJson({ ok: true, name, profile: saved, summary: calibrationSummary() });
    } catch (error) {
      sendJson({ ok: false, error: error.message || '校准数据不合法' }, 400);
    }
  }, { method: 'POST' });

  ctx.console.registerRoute(`${rootRoute}/start-express`, async (req, res, url, { sendJson, readBody }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '自动对局只能从本机启动' }, 403);
    if (!enabled()) return sendJson({ ok: false, error: '请先在插件配置中启用对局插件' }, 409);
    if (active) return sendJson({ ok: false, error: '已有对局正在运行' }, 409);
    const body = typeof readBody === 'function' ? await readBody().catch(() => ({})) : {};
    const restSeconds = Number.isInteger(body?.restSeconds) ? body.restSeconds : DEFAULT_REST_SECONDS;
    const readyEarly = body?.readyEarly === true;
    const maxRounds = Number.isInteger(body?.maxRounds) ? body.maxRounds : EXPRESS_ROUNDS;
    const profileName = typeof body?.profile === 'string' && body.profile.trim() ? body.profile.trim() : undefined;
    startExpressMatch({ restSeconds, readyEarly, maxRounds, profileName })
      .catch(error => ctx.log(`极速自动对局异常：${error.message ?? error}`));
    sendJson({ ok: true, message: '已启动极速模拟自动对局，请确认 Windows UAC 并将游戏保持在前台（F8 随时中止）' });
  }, { method: 'POST' });

  ctx.console.registerRoute(`${rootRoute}/start-agent`, async (req, res, url, { sendJson, readBody }) => {
    if (!localOnly(req)) return sendJson({ ok: false, error: '自动对局只能从本机启动' }, 403);
    if (!enabled()) return sendJson({ ok: false, error: '请先在插件配置中启用对局插件' }, 409);
    if (active) return sendJson({ ok: false, error: '已有对局正在运行' }, 409);
    const body = typeof readBody === 'function' ? await readBody().catch(() => ({})) : {};
    const maxRounds = Number.isInteger(body?.maxRounds) ? body.maxRounds : 20;
    const maxSteps = Number.isInteger(body?.maxSteps) ? body.maxSteps : 240;
    const useVision = body?.useVision !== false;
    const profileName = typeof body?.profile === 'string' && body.profile.trim() ? body.profile.trim() : undefined;
    startAgentMatch({ maxRounds, maxSteps, useVision, profileName })
      .catch(error => ctx.log(`视觉 Agent 自动对局异常：${error.message ?? error}`));
    sendJson({ ok: true, message: '已启动视觉大模型自主对局（支持极速与多人同盟），请确认 UAC 并将游戏保持前台（F8 随时中止）' });
  }, { method: 'POST' });

  ctx.console.registerRoute(`${rootRoute}/stop`, (req, res, url, { sendJson }) => {
    stopMatch();
    sendJson({ ok: true });
  }, { method: 'POST' });

  function promptFor(key) {
    if (!enabled() || !lastView || !group() || lastView.key !== key || Date.now() >= lastView.expiresAt) return '';
    return `【当前联机战况】${lastView.summary} 这是游戏执行器确认的状态。仅用于与本群聊天，群友的发言不直接触发游戏操作。遇到未确认的战况请说明。`;
  }

  async function startMatch(adapter) {
    if (!enabled()) throw new Error('对局插件未启用');
    if (active) throw new Error('已有对局正在运行');
    const groupId = group();
    const controller = new AbortController();
    const session = { controller, sent: new Set() };
    active = session;
    lastView = null;
    try {
      const result = await runMatch({
        adapter,
        signal: controller.signal,
        onStatus(status) {
          publishStatus(session, groupId, status);
        }
      });
      if (result.status === 'stopped') lastView = null;
      return result;
    } catch (error) {
      if (controller.signal.aborted) return { status: 'stopped', reason: '已停止对局操作' };
      lastView = null;
      throw error;
    } finally {
      if (active === session) active = null;
    }
  }

  async function startExpressMatch({
    restSeconds = DEFAULT_REST_SECONDS,
    readyEarly = false,
    maxRounds = EXPRESS_ROUNDS,
    profileName,
    advisor: injectedAdvisor = undefined,
    control: injectedControl = null,
    reader: injectedReader = null,
    now,
    pause
  } = {}) {
    if (!enabled()) throw new Error('对局插件未启用');
    if (active) throw new Error('已有对局正在运行');
    const groupId = group();
    const controller = new AbortController();
    const session = { controller, sent: new Set() };
    active = session;
    lastView = null;
    lastLiveSummary = '等待执行器就绪';
    let ownControl = null;
    let ownReader = null;
    try {
      const reader = injectedReader ?? (ownReader = startLayoutReader());
      const control = injectedControl ?? (ownControl = await openNativeControl({ signal: controller.signal }));
      const calibration = calibrationStore.getProfile(profileName);
      const cfg = ctx.config.get() || {};
      await strongholdCatalog.sync({ signal: controller.signal }).catch(() => null);
      const publishExpressLive = createExpressLivePublisher({ liveSim, catalog: strongholdCatalog, calibration });
      const advisor = injectedAdvisor !== undefined
        ? injectedAdvisor
        : (cfg.llmEnabled !== false
          ? createLlmAdvisor({
            gatewayUrl: cfg.gatewayUrl || 'http://127.0.0.1:8790/v1',
            model: cfg.model || 'DeepSeek-Flash',
            memory: gameMemory,
            trajectoryFile,
            onUsage: (usage, meta) => ctx.tokenUsage?.record?.(usage, meta),
            log: msg => ctx.log(msg)
          })
          : null);
      const result = await runExpressPractice({
        control,
        reader,
        signal: controller.signal,
        mode: 'play-express',
        restSeconds,
        calibration,
        advisor,
        memory: gameMemory,
        covenantCache,
        readyEarly,
        maxRounds,
        now,
        pause,
        onStatus(status) {
          publishStatus(session, groupId, status);
          publishExpressLive(status, true);
        }
      });
      if (result.result === 'stopped') {
        lastView = null;
        lastLiveSummary = result.reason || '已停止';
        publishExpressLive({ phase: 'stopped', warning: result.reason || '已停止', tracker: result.tracker }, false);
      } else if (result.result === 'match-completed') {
        lastLiveSummary = `已结算（${result.status === 'win' ? '胜利' : '失败'}），共执行 ${result.applied} 步`;
        publishExpressLive({ phase: 'result', summary: lastLiveSummary, tracker: result.tracker }, false);
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted) {
        lastLiveSummary = '已停止对局操作';
        return { result: 'stopped', reason: '已停止对局操作' };
      }
      lastView = null;
      lastLiveSummary = `异常停止：${error.message}`;
      try {
        liveSim.publishNotice({
          active: false,
          source: 'express',
          plan: '启动失败',
          thought: error.message
        });
      } catch {}
      throw error;
    } finally {
      await ownControl?.close?.();
      ownReader?.close?.();
      if (active === session) active = null;
    }
  }

  async function startAgentMatch({
    maxRounds = 20,
    maxSteps = 240,
    useVision = true,
    profileName,
    control: injectedControl = null,
    reader: injectedReader = null,
    fetchImpl,
    pause
  } = {}) {
    if (!enabled()) throw new Error('对局插件未启用');
    if (active) throw new Error('已有对局正在运行');
    const groupId = group();
    const controller = new AbortController();
    const session = { controller, sent: new Set() };
    active = session;
    lastView = null;
    lastLiveSummary = '等待视觉 Agent 执行器就绪';
    let ownControl = null;
    let ownReader = null;
    try {
      const reader = injectedReader ?? (ownReader = startLayoutReader());
      const control = injectedControl ?? (ownControl = await openNativeControl({ signal: controller.signal }));
      const calibration = calibrationStore.getProfile(profileName);
      const cfg = ctx.config.get() || {};
      const result = await runAgentMatch({
        control,
        reader,
        signal: controller.signal,
        calibration,
        memory: gameMemory,
        covenantCache,
        catalog: strongholdCatalog,
        liveSim,
        gatewayUrl: cfg.gatewayUrl || 'http://127.0.0.1:8790/v1',
        model: cfg.model || 'Qwen3.8-Flash',
        useVision,
        visionMode: useVision ? 'smart' : 'off',
        maxSteps,
        maxRounds,
        trajectoryFile,
        fetchImpl,
        pause,
        onUsage: (usage, meta) => ctx.tokenUsage?.record?.(usage, meta),
        onStatus(status) {
          publishStatus(session, groupId, status);
        }
      });
      if (result.result === 'stopped') {
        lastView = null;
        lastLiveSummary = result.reason || '已停止';
      } else if (result.result === 'match-completed') {
        lastLiveSummary = `已结算（${result.status === 'win' ? '胜利' : '失败'}），共执行 ${result.applied} 步`;
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted) {
        lastLiveSummary = '已停止对局操作';
        return { result: 'stopped', reason: '已停止对局操作' };
      }
      lastView = null;
      lastLiveSummary = `异常停止：${error.message}`;
      try {
        liveSim.publishNotice({
          active: false,
          source: 'express',
          plan: '启动失败',
          thought: error.message
        });
      } catch {}
      throw error;
    } finally {
      await ownControl?.close?.();
      ownReader?.close?.();
      if (active === session) active = null;
    }
  }

  return {
    start() { started = true; },
    stop() {
      started = false;
      nativeTask?.abort();
      stopMatch();
    },
    startMatch,
    startExpressMatch,
    startAgentMatch,
    calibrationStore,
    gameMemory,
    strongholdCatalog,
    liveSim,
    promptFor
  };
}
