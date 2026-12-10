import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { once } from 'node:events';
import { imageSizeOf } from '../src/plugin-api/media.js';
import { openNativeControl, startLayoutReader } from '../plugins/arknights-coop/lib/native-control.js';
import { runAgentMatch } from '../plugins/arknights-coop/lib/agent-loop.js';
import { runExpressPractice } from '../plugins/arknights-coop/lib/express-practice.js';
import { DEFAULT_REST_SECONDS, EXPRESS_ROUNDS, restBudgetMs } from '../plugins/arknights-coop/lib/practice-rules.js';
import { createCalibrationStore, inspectFrame, saveDiagnosticSample } from '../plugins/arknights-coop/lib/calibration.js';
import { expressCrops, expressProbesFor, readExpressPage, readTerrainHint } from '../plugins/arknights-coop/lib/express-ui.js';
import { createGameMemoryStore } from '../plugins/arknights-coop/lib/game-memory.js';
import { createLlmAdvisor } from '../plugins/arknights-coop/lib/llm-advisor.js';
import { runLocalPracticeSession } from '../plugins/arknights-coop/lib/local-practice-session.js';
import { readNativeWindow } from '../plugins/arknights-coop/lib/native.js';
import { createPrtsCovenantCache } from '../plugins/arknights-coop/lib/prts-lookup.js';
import { fallbackOperator, matchOperatorName } from '../plugins/arknights-coop/lib/operators.js';
import { createMatchTracker } from '../plugins/arknights-coop/lib/strategy.js';
import { createPrimitives } from '../plugins/arknights-coop/lib/primitives.js';
import { createLiveSimStore, createExpressLivePublisher } from '../plugins/arknights-coop/lib/live-sim-store.js';
import { formatSimulatorBrief, simulateTurnOptions } from '../plugins/arknights-coop/lib/simulator.js';
import { createStrongholdCatalog } from '../plugins/arknights-coop/lib/sp-catalog.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const calibrationFile = path.join(root, 'state', 'plugins', 'arknights-coop', 'calibration.json');
const memoryFile = path.join(root, 'state', 'plugins', 'arknights-coop', 'game-memory.json');
const covenantsFile = path.join(root, 'state', 'plugins', 'arknights-coop', 'prts-covenants.json');
const catalogFile = path.join(root, 'state', 'plugins', 'arknights-coop', 'sp-catalog.json');
const liveSimFile = path.join(root, 'state', 'plugins', 'arknights-coop', 'live-sim.json');
const trajectoryFile = path.join(root, 'state', 'plugins', 'arknights-coop', 'trajectories.jsonl');
const samplesDir = path.join(root, 'state', 'plugins', 'arknights-coop', 'samples');
const runLogFile = path.join(root, 'state', 'plugins', 'arknights-coop', 'last-run.jsonl');

function loadLlmDefaults() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    const ark = cfg.arknightsCoop ?? {};
    const cm = cfg.socialV2?.contextMemory ?? {};
    return {
      gatewayUrl: ark.gatewayUrl || cm.gatewayUrl || 'http://127.0.0.1:8790/v1',
      model: ark.model || cm.model || 'DeepSeek-Flash',
      apiKey: ark.apiKey || cm.apiKey || ''
    };
  } catch {
    return { gatewayUrl: 'http://127.0.0.1:8790/v1', model: 'DeepSeek-Flash', apiKey: '' };
  }
}

function resetRunLog(meta) {
  fs.mkdirSync(path.dirname(runLogFile), { recursive: true });
  fs.writeFileSync(runLogFile, JSON.stringify({ ts: new Date().toISOString(), event: 'start', ...meta }) + '\n', 'utf8');
}

function appendRunLog(entry) {
  try {
    fs.appendFileSync(runLogFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
  } catch { /* ignore log write errors */ }
}

function parseArgs(argv) {
  const [modeArg, ...rest] = argv;
  if (modeArg === '--inspect-tile' && rest.length === 2 && rest.every(value => /^\d{1,4}$/.test(value))) {
    return { mode: 'inspect-tile', x: Number(rest[0]), y: Number(rest[1]) };
  }
  if (!['--buy-once', '--timed-round', '--play-express', '--agent', '--inspect', '--memory', '--sync-data', '--sim'].includes(modeArg)) return null;
  const llmDefaults = loadLlmDefaults();
  const opts = {
    mode: modeArg.slice(2),
    restSeconds: DEFAULT_REST_SECONDS,
    readyEarly: false,
    maxRounds: EXPRESS_ROUNDS,
    maxSteps: 240,
    profile: '',
    saveTag: null,
    repoDir: '',
    simBoard: '',
    simBench: '',
    simShop: '',
    simBanned: '',
    simStrategy: '',
    simCredits: 6,
    simPlaces: 4,
    useLlm: modeArg === '--play-express' || modeArg === '--agent',
    gatewayUrl: llmDefaults.gatewayUrl,
    model: modeArg === '--agent' ? 'Qwen3.8-Flash' : llmDefaults.model,
    apiKey: llmDefaults.apiKey,
    vision: modeArg === '--agent',
    visionMode: modeArg === '--agent' ? 'smart' : 'off'
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--rest-seconds') {
      const value = rest[++i];
      if (!/^\d{1,3}$/.test(value ?? '')) return null;
      opts.restSeconds = Number(value);
    } else if (arg === '--max-rounds') {
      const value = rest[++i];
      if (!/^\d{1,2}$/.test(value ?? '')) return null;
      opts.maxRounds = Number(value);
    } else if (arg === '--max-steps') {
      const value = rest[++i];
      if (!/^\d{1,4}$/.test(value ?? '')) return null;
      opts.maxSteps = Number(value);
    } else if (arg === '--profile') {
      const value = rest[++i];
      if (!value) return null;
      opts.profile = value;
    } else if (arg === '--resume-roster' && opts.mode === 'play-express') {
      opts.resumeRoster = rest[++i];
      if (!opts.resumeRoster) return null;
    } else if (arg === '--ready-early') {
      opts.readyEarly = true;
    } else if (arg === '--llm') {
      opts.useLlm = true;
    } else if (arg === '--no-llm') {
      opts.useLlm = false;
    } else if (arg === '--vision') {
      opts.vision = true;
      opts.visionMode = 'smart';
    } else if (arg === '--vision-always') {
      opts.vision = true;
      opts.visionMode = 'always';
    } else if (arg === '--no-vision') {
      opts.vision = false;
      opts.visionMode = 'off';
    } else if (arg === '--gateway-url') {
      const value = rest[++i];
      if (!value) return null;
      opts.gatewayUrl = value;
    } else if (arg === '--model') {
      const value = rest[++i];
      if (!value) return null;
      opts.model = value;
    } else if (arg === '--save') {
      opts.saveTag = rest[++i] || 'inspect';
    } else if (arg === '--repo-dir') {
      opts.repoDir = rest[++i] || '';
    } else if (arg === '--board') {
      opts.simBoard = rest[++i] || '';
    } else if (arg === '--bench') {
      opts.simBench = rest[++i] || '';
    } else if (arg === '--shop') {
      opts.simShop = rest[++i] || '';
    } else if (arg === '--banned') {
      opts.simBanned = rest[++i] || '';
    } else if (arg === '--strategy') {
      opts.simStrategy = rest[++i] || '';
    } else if (arg === '--credits') {
      opts.simCredits = Number(rest[++i]);
      if (!Number.isFinite(opts.simCredits)) return null;
    } else if (arg === '--places') {
      opts.simPlaces = Number(rest[++i]);
      if (!Number.isFinite(opts.simPlaces)) return null;
    } else {
      return null;
    }
  }
  return opts;
}

function loadRecovery(file, calibration, covenantCache) {
  if (!file) return null;
  const { round, places, roster, readyOnly = false } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Number.isInteger(round) || round < 2 || round > EXPRESS_ROUNDS || !Number.isInteger(places) || places < 0 || places > 8
    || typeof readyOnly !== 'boolean' || !Array.isArray(roster) || roster.length < 1 || roster.length > 18) throw new Error('恢复阵容数据无效');
  const tracker = createMatchTracker();
  for (const member of roster) {
    const { name, cost, tile, elite, role } = member;
    const trait = covenantCache.lookupOperatorTrait(name);
    const operator = matchOperatorName(name) ?? fallbackOperator(name, cost, '', trait?.covenants);
    if (!operator || !Number.isInteger(cost) || cost < 1 || cost > 6 || !['front', 'damage', 'support'].includes(role)
      || (tile && (![...(calibration?.boardTiles ?? []), ...(calibration?.openShop?.boardTiles ?? [])]
        .some(t => t.id === tile && t.deployable !== false) || tracker.isTileUsed(tile)))) {
      throw new Error('恢复阵容的干员或部署格未确认');
    }
    const card = { ...operator, cost, role, elite: elite === true, protocolTrait: trait };
    tracker.recordBuy(card, round - 1);
    if (tile) tracker.recordDeploy({ operator: card, tileId: tile, round: round - 1 });
  }
  return { tracker, round, places, readyOnly };
}

async function runAttempt(opts, signal, sessionControl = null) {
  const calibrationStore = createCalibrationStore({ file: calibrationFile });
  const calibration = calibrationStore.getProfile(opts.profile || undefined);
  const gameMemory = createGameMemoryStore({ file: memoryFile });
  const covenantCache = createPrtsCovenantCache({ file: covenantsFile });
  const strongholdCatalog = createStrongholdCatalog({ file: catalogFile, repoDir: opts.repoDir });
  const liveSim = createLiveSimStore({ file: liveSimFile });
  const recovery = loadRecovery(opts.resumeRoster, calibration, covenantCache);
  let control = sessionControl ? {
    capture() {
      signal.throwIfAborted();
      return sessionControl.capture();
    },
    apply(...args) {
      signal.throwIfAborted();
      return sessionControl.apply(...args);
    }
  } : null;

  if (opts.mode === 'memory') {
    console.log(JSON.stringify({ file: memoryFile, summary: gameMemory.summary(), data: gameMemory.readAll() }, null, 2));
    return;
  }
  if (opts.mode === 'sync-data') {
    await strongholdCatalog.sync({ force: true, includePrts: true, signal });
    console.log(JSON.stringify({ file: catalogFile, summary: strongholdCatalog.summary() }, null, 2));
    return;
  }
  if (opts.mode === 'sim') {
    await strongholdCatalog.sync({ force: false, includePrts: false, signal });
    const splitNames = s => String(s ?? '').split(/[,，、\s]+/).map(x => x.trim()).filter(Boolean);
    const catData = strongholdCatalog.read();
    const deployed = splitNames(opts.simBoard).map(name => ({ name }));
    const bench = splitNames(opts.simBench).map((name, i) => ({ name, benchSlot: i + 1 }));
    const shop = splitNames(opts.simShop).map((name, i) => {
      const op = strongholdCatalog.getOperator(name);
      const it = strongholdCatalog.getItem(name);
      return {
        slot: i + 1,
        name,
        cost: op?.price ?? it?.price ?? 2,
        role: op?.role ?? 'damage',
        factions: op?.bonds ?? []
      };
    });
    const state = { deployed, bench, bannedCovenants: splitNames(opts.simBanned), strategy: opts.simStrategy };
    const sim = simulateTurnOptions({
      state,
      shop,
      credits: opts.simCredits,
      places: opts.simPlaces,
      calibration,
      catalog: catData
    });
    liveSim.publish({
      active: false,
      source: 'cli-sim',
      view: { mode: 'express', phase: 'rest', round: 1, credits: opts.simCredits, places: opts.simPlaces },
      matchState: state,
      calibration,
      sim,
      decision: {
        round: 1,
        step: 1,
        plan: sim.shopPlans[0] ? `优先考虑槽${sim.shopPlans[0].slot}「${sim.shopPlans[0].name}」` : '离线本地推演完成',
        thought: sim.baseline.activeBonds.length ? `已激活：${sim.baseline.activeBonds.join('、')}` : '当前暂无已激活盟约',
        usedVision: false,
        elapsedMs: sim.elapsedMs,
        actions: sim.benchPlans[0]?.recommendedTile
          ? [{ tool: 'deploy', args: { benchSlot: sim.benchPlans[0].benchSlot, tileId: sim.benchPlans[0].recommendedTile.tileId, facing: sim.benchPlans[0].recommendedTile.facing } }]
          : (sim.shopPlans[0] ? [{ tool: 'buy', args: { slot: sim.shopPlans[0].slot } }] : [])
      }
    });
    console.log(formatSimulatorBrief(sim));
    console.log('\n' + JSON.stringify({ catalog: strongholdCatalog.summary(), elapsedMs: sim.elapsedMs, activeBonds: sim.baseline.activeBonds, inactiveBonds: sim.baseline.inactiveBonds, totalExpected: [sim.baseline.totalExpectedMin, sim.baseline.totalExpectedMax] }, null, 2));
    return;
  }
  const reader = startLayoutReader();
  const captureForInspect = () => control ? control.capture() : readNativeWindow('capture', signal);

  try {
    if (opts.mode === 'inspect-tile') {
      if (!control) control = await openNativeControl({ signal });
      let heldSample;
      const observe = async ({ captured = null } = {}) => {
        const frame = captured ?? await control.capture();
        const ocr = await reader.read(frame.jpeg, signal, expressCrops);
        if (captured) heldSample = { frame, ocr };
        return { frame, view: readExpressPage(frame, ocr, calibration), terrainHint: readTerrainHint(frame, ocr) };
      };
      const tools = createPrimitives({ control, observe, calibration, signal });
      const result = await tools.execute('inspect_tile', { x: opts.x, y: opts.y });
      if (heldSample) result.sample = saveDiagnosticSample({ baseDir: samplesDir, tag: 'held-terrain', ...heldSample, summary: result });
      appendRunLog({ event: 'terrain-check', ...result });
      console.log(JSON.stringify(result));
    } else if (opts.mode === 'inspect') {
      let captured = await captureForInspect();
      if (!captured.jpeg && ['foreground-needed', 'background', 'not-visible'].includes(captured.status)) {
        console.error('请在 15 秒内将《明日方舟》窗口切到前台，检测到前台后将自动抓取并识别...');
        const deadline = Date.now() + 15_000;
        while (!captured.jpeg && Date.now() < deadline) {
          await delay(400, undefined, { signal });
          captured = await captureForInspect();
        }
        if (captured.jpeg) {
          await delay(500, undefined, { signal });
          const settled = await captureForInspect();
          if (settled.jpeg) captured = settled;
        }
      }
      if (!captured.jpeg) {
        throw new Error(`未取得有效游戏画面（status=${captured.status}），请将原生客户端置于前台`);
      }
      const size = captured.width && captured.height ? captured : imageSizeOf(Buffer.from(captured.jpeg, 'base64'));
      const is1080p = size?.width === 1920 && size?.height === 1080;
      const crops = is1080p ? expressCrops : [];
      const probes = is1080p ? expressProbesFor(calibration) : [];
      const ocr = await reader.read(captured.jpeg, signal, crops, probes);
      const frame = {
        capturedAt: Date.now(),
        width: size?.width || ocr.width || 0,
        height: size?.height || ocr.height || 0,
        jpeg: captured.jpeg
      };
      const view = readExpressPage(frame, ocr, calibration);
      const summary = inspectFrame(frame, ocr, view);
      if (opts.saveTag) {
        const dir = saveDiagnosticSample({ baseDir: samplesDir, tag: opts.saveTag, frame, ocr, summary });
        summary.savedTo = dir;
      }
      console.log(JSON.stringify(summary, null, 2));
    } else if (opts.mode === 'agent') {
      restBudgetMs(opts.restSeconds);
      if (!control) {
        console.log('正在等待独立执行器的 Windows UAC 确认。确认后保留游戏在前台，按 F8 可立即中止。');
        control = await openNativeControl({ signal });
      }
      resetRunLog({
        mode: 'agent',
        maxRounds: opts.maxRounds,
        maxSteps: opts.maxSteps,
        profile: opts.profile || 'default',
        memory: gameMemory.summary(),
        llm: { gatewayUrl: opts.gatewayUrl, model: opts.model, visionMode: opts.visionMode }
      });
      console.log(`大模型自主 Agent 接管对局，使用 ${opts.model}，视觉模式 ${opts.visionMode}。`);
      const result = await runAgentMatch({
        control,
        reader,
        signal,
        calibration,
        memory: gameMemory,
        covenantCache,
        catalog: strongholdCatalog,
        liveSim,
        gatewayUrl: opts.gatewayUrl,
        model: opts.model,
        apiKey: opts.apiKey,
        useVision: opts.vision,
        visionMode: opts.visionMode,
        maxSteps: opts.maxSteps,
        maxRounds: opts.maxRounds,
        restSeconds: opts.restSeconds,
        trajectoryFile,
        onStatus: status => {
          appendRunLog({ event: 'status', ...status });
          console.log(JSON.stringify(status));
        }
      });
      appendRunLog({ event: 'result', ...result });
      console.log(JSON.stringify(result));
    } else {
      restBudgetMs(opts.restSeconds);
      if (!control) {
        console.log('正在等待独立执行器的 Windows UAC 确认。确认后保留游戏在前台，按 F8 可立即中止。');
        control = await openNativeControl({ signal });
      }
      const advisor = opts.useLlm
        ? createLlmAdvisor({
          gatewayUrl: opts.gatewayUrl,
          model: opts.model,
          apiKey: opts.apiKey,
          includeImage: opts.vision,
          memory: gameMemory,
          trajectoryFile,
          log: msg => appendRunLog({ event: 'llm-log', message: msg })
        })
        : null;
      resetRunLog({
        mode: opts.mode,
        restSeconds: opts.restSeconds,
        readyEarly: opts.readyEarly,
        maxRounds: opts.maxRounds,
        profile: opts.profile || 'default',
        memory: gameMemory.summary(),
        llm: opts.useLlm ? { gatewayUrl: opts.gatewayUrl, model: opts.model, vision: opts.vision } : false
      });
      console.log('正在读取前台游戏。');
      await strongholdCatalog.sync({ signal }).catch(() => null);
      const publishExpressLive = createExpressLivePublisher({ liveSim, catalog: strongholdCatalog, calibration });
      const result = await runExpressPractice({
        control,
        reader,
        signal,
        mode: opts.mode,
        restSeconds: opts.restSeconds,
        calibration,
        advisor,
        memory: gameMemory,
        covenantCache,
        readyEarly: opts.readyEarly,
        maxRounds: opts.maxRounds,
        recovery,
        onStatus: status => {
          appendRunLog({ event: 'status', ...status });
          publishExpressLive(status, true);
          console.log(JSON.stringify(status));
        }
      });
      publishExpressLive({ phase: result.result === 'match-completed' ? 'result' : 'stopped', warning: result.reason, tracker: result.tracker }, false);
      appendRunLog({ event: 'result', ...result });
      console.log(JSON.stringify(result));
    }
  } finally {
    if (!sessionControl) await control?.close();
    reader.close();
  }
}

async function runSessionTrial(argv, signal, control) {
  signal.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), { workerData: { argv } });
  let activeRequest = Promise.resolve();
  let errorMessage = null;
  const abort = () => worker.postMessage({ abort: true });
  worker.on('message', ({ operation, frame, action, error }) => {
    if (error) {
      errorMessage = error;
      return;
    }
    activeRequest = activeRequest.then(async () => {
      try {
        signal.throwIfAborted();
        const value = operation === 'capture' ? await control.capture() : await control.apply(frame, action);
        worker.postMessage({ value });
      } catch (err) {
        worker.postMessage({ failure: err.message, code: err.code });
      }
    });
  });
  signal.addEventListener('abort', abort, { once: true });
  try {
    const [code] = await once(worker, 'exit');
    signal.throwIfAborted();
    if (errorMessage || code !== 0) throw new Error(errorMessage || '试跑进程意外退出');
  } finally {
    signal.removeEventListener('abort', abort);
    await activeRequest;
  }
}

async function dispatchSessionTrial() {
  const abort = new AbortController();
  let pending = null;
  parentPort.on('message', ({ value, failure, code, abort: cancelled }) => {
    if (cancelled) {
      abort.abort();
      return;
    }
    const reply = pending;
    pending = null;
    if (failure) reply?.reject(Object.assign(new Error(failure), { code }));
    else reply?.resolve(value);
  });
  const request = message => {
    abort.signal.throwIfAborted();
    if (pending) throw new Error('试跑已有游戏操作在进行');
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      parentPort.postMessage(message);
    });
  };
  try {
    const opts = parseArgs(workerData.argv);
    if (!opts) throw new Error('可用命令为 inspect、inspect-tile、timed-round、play-express、buy-once、agent、memory、stop、quit。');
    await runAttempt(opts, abort.signal, {
      capture: () => request({ operation: 'capture' }),
      apply: (frame, action) => request({
        operation: 'apply',
        frame: { frameId: frame.frameId, capturedAt: frame.capturedAt, width: frame.width, height: frame.height },
        action
      })
    });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  } finally {
    parentPort.close();
  }
}

const ctrl = new AbortController();
process.once('SIGINT', () => ctrl.abort());
const cliArgs = process.argv.slice(2);
try {
  if (!isMainThread) {
    await dispatchSessionTrial();
  } else if (cliArgs.length === 1 && cliArgs[0] === '--session') {
    console.log('正在等待一次 Windows UAC 确认。会话中的后续试跑使用同一个执行器。');
    const control = await openNativeControl({ signal: ctrl.signal, keepOpen: true });
    try {
      await runLocalPracticeSession({
        input: process.stdin,
        signal: control.signal,
        announce: console.log,
        reportError: console.error,
        async execute([command, ...args], signal) {
          await runSessionTrial(['--' + command, ...args], signal, control);
        }
      });
    } finally {
      await control.close();
    }
  } else {
    const opts = parseArgs(cliArgs);
    if (!opts) throw new Error('用法 node scripts/arknights-practice.mjs --session 或 --agent / --inspect / --memory / --play-express / --buy-once / --timed-round。');
    await runAttempt(opts, ctrl.signal);
  }
} catch (error) {
  const message = ctrl.signal.aborted ? '实机试跑已停止' : error.message;
  appendRunLog({ event: 'error', message });
  console.error(message);
  process.exitCode = 1;
}
