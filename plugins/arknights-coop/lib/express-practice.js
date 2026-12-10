import { setTimeout as delay } from 'node:timers/promises';
import {
  deployConfirmed,
  expressCrops,
  expressProbesFor,
  plannedOpeningBuy,
  purchaseConfirmed,
  readExpressPage,
  refreshConfirmed,
  sameCard,
  shopToggleConfirmed,
  upgradeConfirmed
} from './express-ui.js';
import { buildCandidates } from './llm-advisor.js';
import { canConfirmPreparation, canPrepare, createRestDeadline, creditBlockReason, expressBattleLimitMs, EXPRESS_ROUNDS, restBudgetMs } from './practice-rules.js';
import { lookupPrtsOperator } from './prts-lookup.js';
import { createMatchTracker, hasLowerOpening, planRestAction, planSpendRemainingCredits } from './strategy.js';
import { getDeploymentLayout } from './calibration.js';

const READY_MARGIN_MS = 1000;
const BUY_MARGIN_MS = 3600;
const READY_RESERVE_MS = 6200;
const MAX_ACTIONS_PER_ROUND = 16;
const MAX_CONSECUTIVE_FAILURES = 2;
const FINAL_BATTLE_EXTENSION_MS = 90_000;

function statusSummary({ round, phase, result, credits, places, llmPlan }) {
  if (result) return `卫戍协议已结算，本局${result === 'win' ? '胜利' : '失败'}。`;
  const labels = {
    strategy: '选择策略',
    draft: '机变选择',
    rest: '休整运营',
    'confirm-dialog': '确认弹窗',
    observing: '作战观察',
    defense: '联防作战'
  };
  const base = `卫戍协议第 ${round || 1} 回合 · ${labels[phase] ?? '观察中'}。`;
  const detail = phase === 'rest' && credits !== null && Number.isInteger(places)
    ? `剩余资金 ${credits}，可放置 ${places} 人。`
    : '';
  const planNote = llmPlan ? `当前思路：${llmPlan}。` : '';
  return `${base}${detail}${planNote}`;
}

export async function runExpressPractice({
  control,
  reader,
  signal,
  mode,
  restSeconds,
  calibration = null,
  advisor = null,
  memory = null,
  covenantCache = null,
  prtsLookup = lookupPrtsOperator,
  readyEarly = false,
  maxRounds = EXPRESS_ROUNDS,
  allowRefresh = true,
  allowUpgrade = true,
  allowDeploy = true,
  recovery = null,
  onStatus = () => {},
  now = Date.now,
  pause = ms => delay(ms, undefined, { signal })
}) {
  const budgetMs = restBudgetMs(restSeconds);
  const getDeadline = createRestDeadline(budgetMs);
  let promotionRewardRound = null;
  let keepRewardUntil = 0;
  let observedMode = recovery ? 'express' : null;

  if (advisor && covenantCache?.sync) await covenantCache.sync({ signal }).catch(() => null);

  function enrichOperator(card) {
    const mem = memory?.lookupOperator?.(card.id) ?? memory?.lookupOperator?.(card.name);
    const protocolTrait = covenantCache?.lookupOperatorTrait?.(card.name) ?? card.protocolTrait;
    if (!mem && !protocolTrait) return card;
    return {
      ...card,
      role: card.unknown && mem?.role ? mem.role : card.role,
      factions: [...new Set([...(card.factions ?? []), ...(mem?.factions ?? []), ...(protocolTrait?.covenants ?? [])])],
      traitText: mem?.traitText || card.traitText || '',
      protocolTrait,
      unknown: Boolean(card.unknown && !mem?.traitText && !mem?.factions?.length),
      maybeItem: Boolean(card.maybeItem && !mem?.factions?.length && !mem?.traitText && !protocolTrait)
    };
  }

  function enrichWithMemory(view) {
    if (!view || !Array.isArray(view.shop)) return view;
    return {
      ...view,
      lowerOpening: view.mode === 'express' && hasLowerOpening(view.round, calibration),
      terrainBlocks: getDeploymentLayout(calibration, view.open)?.boardTiles
        ?.filter(tile => tile.blocksGround).map(tile => tile.note || tile.id),
      shop: view.shop.map(enrichOperator),
      confirmation: view.confirmation ? enrichOperator(view.confirmation) : null
    };
  }

  async function observe() {
    signal?.throwIfAborted();
    const until = now() + 10_000;
    let frame;
    while (!frame) {
      try {
        frame = await control.capture();
      } catch (error) {
        if (!['capture-temporary', 'window-changed', 'foreground'].includes(error.code) || now() >= until) throw error;
        await pause(260);
      }
    }
    const is1080p = frame.width === 1920 && frame.height === 1080;
    const ocr = await reader.read(frame.jpeg, signal, is1080p ? expressCrops : [], is1080p ? expressProbesFor(calibration) : []);
    const view = enrichWithMemory(readExpressPage(frame, ocr, calibration, { promotionRewardRound, modeHint: observedMode }));
    if (view?.mode) observedMode = view.mode;
    let deadline = null;
    if (view?.phase === 'rest') {
      if (view.mode === 'alliance' && Number.isInteger(view.remainingSeconds)) {
        deadline = frame.capturedAt + view.remainingSeconds * 1000;
      } else {
        deadline = getDeadline({ ...view, matchId: 'local-express', capturedAt: frame.capturedAt });
      }
    }
    const debugLines = Array.isArray(ocr?.lines) ? ocr.lines.slice(0, 18).map(l => l.text) : [];
    return { frame, view, deadline, debugLines, crops: ocr?.crops ?? {} };
  }

  async function find(predicate, until, errorText) {
    while (now() < until) {
      const observation = await observe();
      if (predicate(observation.view) && now() < until) return observation;
      await pause(180);
    }
    throw new Error(errorText);
  }

  async function closePreparationDialog(observation, round, prepared = false, allowUnspent = false) {
    const dialog = observation.view;
    const confirmed = canConfirmPreparation(dialog, prepared, { allowUnspent });
    onStatus({ round, phase: 'confirm-dialog', action: confirmed ? 'confirm-dialog' : 'cancel-ready', text: dialog.text });
    await control.apply(observation.frame, {
      from: confirmed ? dialog.confirmPoint : dialog.cancelPoint,
      expiresAt: observation.frame.capturedAt + 1450
    });
    const next = await find(
      view => confirmed ? view?.phase !== 'confirm-dialog' : Boolean(view && view.phase !== 'confirm-dialog'),
      now() + 2500,
      '未确认关闭准备提示弹窗'
    );
    return { observation: next, confirmed };
  }

  async function waitNextRoundOrResult(fromRound, limitMs, allowUnspent = false) {
    let until = now() + limitMs;
    let extended = false;
    let battleSeenAt = -Infinity;
    while (now() < until) {
      const observation = await observe();
      if (observation.view?.combatProgress) battleSeenAt = now();
      if (observation.view?.phase === 'confirm-dialog') {
        const closed = await closePreparationDialog(observation, fromRound, true, allowUnspent);
        if (!closed.confirmed) return closed.observation;
        continue;
      }
      if (observation.view && (
        observation.view.phase === 'result'
        || observation.view.phase === 'draft'
        || (observation.view.phase === 'rest' && observation.view.round === fromRound + 1)
      )) {
        return observation;
      }
      await pause(260);
      if (now() >= until && !extended && fromRound === EXPRESS_ROUNDS && now() - battleSeenAt <= 5000) {
        extended = true;
        until = now() + FINAL_BATTLE_EXTENSION_MS;
        onStatus({ round: fromRound, phase: 'observing', action: 'battle-extension' });
      }
    }
    throw Object.assign(new Error('作战观察超时，未确认下一回合休整或结算页'), { code: 'battle-observation-timeout' });
  }

  async function opening() {
    const until = now() + 20_000;
    let previous;
    while (now() < until) {
      try {
        const current = await observe();
        if (mode === 'buy-once') {
          const card = plannedOpeningBuy(current.view);
          if (sameCard(card, plannedOpeningBuy(previous?.view)) && current.view.credits === previous.view.credits) {
            return { ...current, card };
          }
        } else if (mode === 'timed-round') {
          if (current.view?.canReady && previous?.view?.canReady && current.view.round === previous.view.round
            && current.view.round < EXPRESS_ROUNDS && current.view.places === previous.view.places && current.deadline !== null) {
            return current;
          }
        } else if (current.view && previous?.view && current.view.phase === previous.view.phase
          && current.view.round === previous.view.round) {
          return current;
        }
        previous = current;
      } catch (error) {
        if (error.code !== 'foreground' && !/离开前台/.test(String(error.message ?? ''))) throw error;
        previous = null;
      }
      await pause(480);
    }
    throw new Error(mode === 'buy-once' ? '未识别到可确认的第一轮前排购买机会'
      : mode === 'timed-round' ? '未识别到有干员上场的极速模拟休整页'
        : '未识别到可接管的卫戍协议游戏画面');
  }

  async function executeBuy(initial, card, tracker = null) {
    const { deadline } = initial;
    const expiresAt = (deadline ?? (now() + 10_000)) - READY_MARGIN_MS;
    if (deadline !== null && deadline - now() < BUY_MARGIN_MS) throw new Error('本回合招募时间不足');
    const { round, credits } = initial.view;
    if (card.cost === 0 && (!card.free || !initial.view.freeRecruit || credits === null)) throw new Error('未确认免费招募状态');
    let fresh = initial;
    const confirmMatches = (confirm, expected) => {
      if (!confirm || confirm.slot !== expected.slot) return false;
      if (expected.free && !confirm.free) return false;
      if (confirm.cost !== null && confirm.cost !== expected.cost) return false;
      if (sameCard(confirm, expected)) return true;
      // 商店槽位 OCR 偶发错字或目录外干员，点开左侧大字详情后以同槽为准并修正干员身份
      return Boolean(expected.unknown || confirm.unidentifiedConfirm);
    };
    onStatus({ round, phase: 'rest', credits, buying: card.name, cost: card.cost, free: Boolean(card.free) });
    if (!confirmMatches(fresh.view.confirmation, card)) {
      await control.apply(fresh.frame, { from: card.point, expiresAt });
      // 兼容三种实机行为：1) OCR 读到「确认购买」；2) 左侧弹出干员属性详情面板（背景变暗漏读按钮字）；3) 单击直接购入
      fresh = await find(
        view => view?.round === round && (
          (view.credits === credits && (confirmMatches(view.confirmation, card)
            || (!card.free && view.detailOpen && view.detailOperator?.id === card.id)))
          || purchaseConfirmed(initial.view, card, view)
        ),
        Math.min(expiresAt, now() + 2800),
        '未确认预期干员的购买页面'
      );
      if (purchaseConfirmed(initial.view, card, fresh.view)) {
        return { observation: fresh, boughtCard: card };
      }
    }
    const conf = fresh.view.confirmation;
    const confirmPoint = conf?.point ?? { x: card.point.x, y: 1002 };
    const detailText = conf?.detailText || fresh.view.detailPanelText || '';
    const confirmedCard = (!conf || conf.unidentifiedConfirm)
      ? { ...card, detailText, factions: [...new Set([...(card.factions ?? []), ...(conf?.factions ?? [])])] }
      : { ...card, ...conf, cost: card.cost, detailText, factions: [...new Set([...(card.factions ?? []), ...(conf?.factions ?? [])])] };
    if (tracker && confirmedCard.detailText) {
      tracker.recordDetail(confirmedCard.id, confirmedCard.detailText);
    }
    await control.apply(fresh.frame, { from: confirmPoint, expiresAt: Math.min(expiresAt, fresh.frame.capturedAt + 1450) });
    // 实机购牌落地动画约 2.5~3.2s，留足 4200ms 避免误报未确认导致丢记录
    const after = await find(view => purchaseConfirmed(initial.view, confirmedCard, view), now() + 4200, '未确认实机招募结果');
    return { observation: after, boughtCard: confirmedCard };
  }

  async function finishRound(initial) {
    const { round, places } = initial.view;
    const { deadline } = initial;
    onStatus({ round, phase: 'rest', result: 'rest-countdown', seconds: Math.ceil((deadline - now()) / 1000) });
    const sameRest = view => canPrepare(view) && view.round === round && view.places === places;
    let current = initial;
    while (now() < deadline - READY_MARGIN_MS) {
      await pause(Math.min(500, deadline - READY_MARGIN_MS - now()));
      current = await observe();
      if (current.view && current.view.round !== round) throw new Error('检测到回合变化，已取消本轮准备');
    }
    if (now() >= deadline || !sameRest(current.view)) {
      throw new Error(`到达休整时限，${creditBlockReason(current.view?.credits) ?? '画面不足以确认准备操作'}`);
    }
    await control.apply(current.frame, { from: current.view.readyPoint, expiresAt: deadline });
    onStatus({ round, phase: 'rest', result: 'ready-sent', restElapsedMs: now() - (deadline - budgetMs) });
    // The game advances combat itself. Never repeat Ready if the next round cannot be confirmed.
    const next = await waitNextRoundOrResult(round, expressBattleLimitMs(round));
    if (next.view?.phase === 'rest' && next.view.round === round) {
      throw new Error(creditBlockReason(next.view.credits) ?? '准备确认已取消');
    }
    return { result: 'round-completed', round, nextRound: round + 1 };
  }

  async function playFullMatch(initial) {
    const tracker = recovery?.tracker ?? createMatchTracker();
    const inspectedSlots = new Set();
    const prtsAttempted = new Set();
    const benchUnits = new Map();
    const leaks = [];

    async function identifyBenchSlot(slotNum) {
      const slotObj = getDeploymentLayout(calibration, current.view?.open)?.benchSlots?.find(s => s.slot === slotNum);
      if (!slotObj) return null;
      try {
        await control.apply(current.frame, {
          from: { x: slotObj.x, y: slotObj.y },
          expiresAt: current.frame.capturedAt + 1450
        });
        const inspected = await find(
          next => next?.phase === 'rest' && next.detailOpen,
          now() + 1800,
          '未打开整备槽干员详情'
        );
        let op = inspected.view.detailOperator;
        if (op) {
          const mem = memory?.lookupOperator?.(op.id) ?? memory?.lookupOperator?.(op.name);
          if (mem) {
            op = { ...op, role: mem.role || op.role, factions: [...new Set([...(op.factions ?? []), ...(mem.factions ?? [])])], traitText: mem.traitText || '' };
          } else if (op.unknown && prtsLookup && !prtsAttempted.has(op.name)) {
            prtsAttempted.add(op.name);
            const info = await prtsLookup(op.name, { signal, timeoutMs: 2500 }).catch(() => null);
            if (info) {
              op = { ...op, role: info.role, factions: [...new Set([...(op.factions ?? []), ...(info.factions ?? [])])], traitText: info.traitText, unknown: false };
              memory?.learnOperator?.(op, { bought: false, detailText: info.traitText });
            }
          }
          op = { ...enrichOperator(op), detailText: inspected.view.detailPanelText };
          benchUnits.set(slotNum, op);
          onStatus({ round: current.view?.round ?? lastRound, phase: 'rest', action: 'identify-bench', slot: slotNum, operator: op.name, role: op.role });
        }
        // 关闭左侧详情面板，点右上空白背景 (1580, 140) 避免误触屏幕中央出售按钮
        await control.apply(inspected.frame, {
          from: { x: 1580, y: 140 },
          expiresAt: inspected.frame.capturedAt + 1450
        }).catch(() => {});
        await pause(260);
        current = await observe();
        return op;
      } catch {
        // 点空或详情未弹出时安全恢复当前画面
        current = await observe();
        return null;
      }
    }

    async function enrichUnknownShopViaPrts(view) {
      if (!prtsLookup || !view?.open || !Array.isArray(view.shop)) return view;
      const targets = view.shop.filter(card =>
        card.unknown && !card.traitText && !prtsAttempted.has(card.name));
      if (!targets.length) return view;
      for (const card of targets) prtsAttempted.add(card.name);
      const results = await Promise.all(targets.map(async card => {
        const info = await prtsLookup(card.name, { signal, timeoutMs: 2500 }).catch(() => null);
        return { card, info };
      }));
      let changed = false;
      for (const { card, info } of results) {
        if (!info) continue;
        changed = true;
        const enriched = {
          ...card,
          role: info.role,
          factions: [...new Set([...(card.factions ?? []), ...(info.factions ?? [])])],
          traitText: info.traitText,
          unknown: false,
          maybeItem: false
        };
        memory?.learnOperator?.(enriched, { bought: false, detailText: info.traitText });
        tracker.recordDetail(card.id, info.traitText);
        onStatus({
          round: view.round ?? lastRound,
          phase: 'rest',
          action: 'prts-learned',
          operator: info.name,
          role: info.role,
          traitText: info.traitText
        });
      }
      return changed ? enrichWithMemory(view) : view;
    }
    let current = initial;
    let lastRound = initial.view?.round ?? 1;
    let lastHp = initial.view?.hp ?? null;
    let lastMode = initial.view?.mode ?? 'express';
    let lastPhaseKey = '';
    let roundActions = 0;
    let activeRound = lastRound;
    let consecutiveFailures = 0;
    const skippedTiles = new Set();
    const terrainTiles = new Set();
    let deployFailures = 0;
    let skipDeployThisRound = false;
    let shopFrozen = false;
    let allowUnspentReady = false;
    let totalApplied = 0;

    async function finalizeMemory(outcome) {
      if (!memory || (totalApplied === 0 && !['win', 'loss'].includes(outcome))) return '';
      const snap = tracker.snapshot();
      let lesson = '';
      if (advisor?.reflectMatch && !signal?.aborted) {
        lesson = await advisor.reflectMatch({
          mode: lastMode,
          outcome,
          rounds: lastRound,
          hp: lastHp,
          trackerSnapshot: snap,
          leaks,
          signal
        });
      }
      memory.recordMatch({
        mode: lastMode,
        outcome,
        rounds: lastRound,
        hp: lastHp,
        trackerSnapshot: snap,
        plan: advisor?.getLastPlan?.() || '',
        lesson,
        leaks
      });
      if (lesson) {
        onStatus({ round: lastRound, phase: 'review', lesson, memory: memory.summary() });
      }
      return lesson;
    }

    function emitPhase(view, important = false) {
      if (!view) return;
      const round = view.round ?? lastRound;
      const llmPlan = advisor?.getLastPlan?.() || '';
      const key = `${round}:${view.phase}:${view.result ?? ''}:${view.credits ?? ''}:${view.places ?? ''}:${shopFrozen ? 1 : 0}:${llmPlan}`;
      if (key === lastPhaseKey && !important) return;
      lastPhaseKey = key;
      onStatus({
        round,
        phase: view.phase,
        result: view.result ?? null,
        roundsCleared: view.roundsCleared,
        peakStacks: view.peakStacks,
        hp: view.hp ?? null,
        credits: view.credits ?? null,
        places: view.places ?? null,
        shopLevel: view.shopLevel ?? null,
        shopFrozen,
        shop: view.open ? (view.shop ?? []) : [],
        covenants: view.covenants?.map(({ name, active, stacks }) => ({ name, active, stacks })),
        llmPlan: llmPlan || null,
        important: important || Boolean(view.result) || view.phase === 'defense',
        summary: statusSummary({
          round,
          phase: view.phase,
          result: view.result,
          credits: view.credits ?? null,
          places: view.places ?? null,
          llmPlan
        }),
        tracker: tracker.snapshot()
      });
    }

    function shouldReady(view, deadline) {
      return view?.phase === 'rest' && !view.freeRecruit
        && ((recovery?.readyOnly && view.round === recovery.round) || (deadline !== null && deadline - now() <= READY_RESERVE_MS));
    }

    function closeoutPlan() {
      const { view, deadline } = current;
      if (view?.phase !== 'rest' || view.freeRecruit) return null;
      const nearDeadline = shouldReady(view, deadline);
      if (!nearDeadline && roundActions < MAX_ACTIONS_PER_ROUND) return null;
      const remainingMs = deadline === null ? Infinity : deadline - now();
      const spend = planSpendRemainingCredits(view, { allowRefresh, allowUpgrade, remainingMs, shopFrozen });
      const allowUnspent = shopFrozen || allowUnspentReady;
      const plan = spend ?? (canPrepare(view, { allowUnspent }) && (nearDeadline || readyEarly)
        ? { type: 'ready', point: view.readyPoint, allowUnspent }
        : null);
      return { plan, source: 'rule' };
    }

    const inspectedBoardTiles = new Set();

    async function syncRealBoardFromView() {
      const view = current.view;
      // 仅在商店收起、无弹窗时同步实机棋盘（展开商店会移动镜头导致坐标偏移）
      if (!view || view.phase !== 'rest' || view.open || view.detailOpen || view.freeRecruit) return;
      const closedTiles = (calibration?.boardTiles ?? []).filter(t => t?.id && t.deployable !== false);
      const scores = view.boardTileScores ?? {};
      const expectedDeployed = Number.isInteger(view.places) ? Math.max(0, 8 - view.places) : null;

      // 1. 清理已经空置的过时占位记录（例如人数比追踪少、或某格探针已明显变空）
      let changed = false;
      for (const p of tracker.snapshot().placements) {
        const sc = scores[p.tileId];
        if (p.unknownTileUnit && (sc == null || sc < 12)) {
          tracker.removePlacement(p.tileId);
          changed = true;
        } else if (expectedDeployed !== null && tracker.snapshot().placements.length > expectedDeployed && Number.isFinite(sc) && sc < 8) {
          tracker.removePlacement(p.tileId);
          changed = true;
        }
      }
      if (changed) emitPhase(view, true);

      // 2. 仅当实机在场人数 > 已具名追踪人数，或存在「整备槽X」占位名时，才点开对应格子读出真实干员名；
      //    绝不把未点击核实的阴影格子当「在场干员」塞进沙盒！
      const remainingMs = current.deadline === null ? 60_000 : current.deadline - now();
      if (remainingMs < 13_000) return;

      const currentPlacements = tracker.snapshot().placements;
      const unnamedPlaced = currentPlacements.filter(p => !p.name || /^(?:整备槽|在场干员)/.test(p.name));
      const missingCount = expectedDeployed !== null ? Math.max(0, expectedDeployed - currentPlacements.length) : 0;
      if (!unnamedPlaced.length && missingCount === 0) return;

      const probeTargets = [];
      for (const p of unnamedPlaced) {
        if (!inspectedBoardTiles.has(p.tileId)) probeTargets.push(p.tileId);
      }
      if (missingCount > 0) {
        const occupiedFirst = (Array.isArray(view.occupiedBoardTiles) ? view.occupiedBoardTiles : [])
          .filter(id => !tracker.isTileUsed(id) && !inspectedBoardTiles.has(id));
        const extraByScore = closedTiles
          .filter(t => !tracker.isTileUsed(t.id) && !inspectedBoardTiles.has(t.id) && !occupiedFirst.includes(t.id) && (scores[t.id] ?? 0) >= 8)
          .sort((a, b) => (scores[b.id] ?? 0) - (scores[a.id] ?? 0))
          .map(t => t.id);
        probeTargets.push(...occupiedFirst, ...extraByScore);
      }

      let foundNew = 0;
      for (const tileId of probeTargets.slice(0, 4)) {
        if (foundNew >= Math.max(missingCount, unnamedPlaced.length)) break;
        inspectedBoardTiles.add(tileId);
        const tileObj = closedTiles.find(t => t.id === tileId);
        if (!tileObj) continue;
        try {
          await control.apply(current.frame, {
            from: { x: tileObj.x, y: tileObj.y },
            expiresAt: current.frame.capturedAt + 1450
          });
          const inspected = await find(
            next => next?.phase === 'rest' && next.detailOpen,
            now() + 1200,
            '未打开场上干员详情'
          );
          if (inspected.view?.detailOperator && !inspected.view.terrainDetail) {
            const op = enrichOperator(inspected.view.detailOperator);
            tracker.syncBoardTile({ tileId, operator: op, facing: tileObj.facing || 'right' });
            foundNew++;
          } else if (unnamedPlaced.some(p => p.tileId === tileId)) {
            tracker.removePlacement(tileId);
          }
          await control.apply(inspected.frame, {
            from: { x: 1580, y: 140 },
            expiresAt: inspected.frame.capturedAt + 1450
          }).catch(() => {});
          await pause(220);
          current = await observe();
          emitPhase(current.view, true);
        } catch {
          // 点开没弹详情说明此格实际为空，绝不写入幽灵占位
          current = await observe();
        }
      }
    }

    async function chooseNextPlan() {
      await syncRealBoardFromView();
      const closeout = closeoutPlan();
      if (closeout) return closeout;
      const visible = current.view;
      if (allowUpgrade && visible?.phase === 'rest' && visible.open && !visible.freeRecruit && !visible.detailOpen
        && !visible.confirmation && visible.upgradeCost === 0 && visible.upgradePoint && tracker.upgradesInRound(visible.round) === 0) {
        return { plan: { type: 'upgrade', cost: 0, point: visible.upgradePoint }, source: 'rule' };
      }
      if (current.view?.phase === 'rest' && current.view.round === promotionRewardRound
        && !current.view.freeRecruit && now() < keepRewardUntil) return { plan: null, source: 'reward-ocr' };
      const canDeploy = allowDeploy && !skipDeployThisRound;
      if (current.view?.phase === 'rest' && current.view.open) {
        const enrichedView = await enrichUnknownShopViaPrts(current.view);
        if (enrichedView !== current.view) {
          current = { ...current, view: enrichedView };
        }
      }
      // 商店收起、整备区有实机占位干员且尚未核实该槽位真实干员身份时，先点一下核对近战/高台职分再部署
      if (canDeploy && current.view?.phase === 'rest' && (!current.view.open || calibration?.openShop) && !current.view.detailOpen
        && current.view.places > 0 && Array.isArray(current.view.occupiedBenchSlots) && current.view.occupiedBenchSlots.length > 0) {
        const topSlot = current.view.occupiedBenchSlots[0];
        if (!benchUnits.has(topSlot)) {
          await identifyBenchSlot(topSlot);
          if (!current.view) return { plan: null, source: 'identify-bench' };
        }
      }
      const readyAfterInspection = closeoutPlan();
      if (readyAfterInspection) return readyAfterInspection;
      const { view, frame, deadline } = current;
      const remainingMs = deadline === null ? null : deadline - now();
      const ruleOptions = {
        now: now(),
        deadline,
        calibration,
        benchUnits,
        allowRefresh,
        allowUpgrade,
        allowDeploy: canDeploy,
        shopFrozen,
        skippedTiles,
        readyEarly
      };

      // 若有模型且弹窗刚由 inspect-slot 点开，交给模型决定确认买还是改选；无模型时按规则直接确认
      if (!advisor && view.phase === 'rest' && view.confirmation && view.credits !== null && view.confirmation.cost <= view.credits) {
        return { plan: planRestAction(view, tracker, ruleOptions), source: 'rule' };
      }

      if (advisor && (view.phase === 'rest' || view.phase === 'strategy' || view.phase === 'draft')) {
        const viewForAdvisor = { ...view, shopFrozen };
        const candidates = buildCandidates(viewForAdvisor, tracker, {
          calibration, memory, covenantCache, inspectedSlots, benchUnits, allowRefresh, allowUpgrade, allowDeploy: canDeploy, shopFrozen, skippedTiles
        });
        if (view.phase === 'rest' && candidates.length === 1 && candidates[0].plan.type !== 'ready') {
          return { plan: candidates[0].plan, source: 'rule' };
        }
        if (candidates.length >= 2) {
          const llmResult = await advisor.decide({
            view: viewForAdvisor, frame, tracker, candidates, remainingMs, leaks, signal
          });
          // 无论模型成功返回还是超时回退本地规则，思考耗时后都必须重采新鲜画面，防止旧帧触发 stale-frame
          current = await observe();
          for (let retry = 0; retry < 2 && (!current.view || current.view.phase === 'observing'); retry++) {
            await pause(160);
            current = await observe();
          }
          if (!current.view) return { plan: null, source: 'llm-stale' };
          const readyPlan = closeoutPlan();
          if (readyPlan) return readyPlan;
          if (llmResult) {
            onStatus({
              round: current.view.round ?? lastRound,
              phase: current.view.phase,
              decisionSource: 'llm',
              actionId: llmResult.actionId,
              llmPlan: llmResult.strategyPlan,
              reason: llmResult.reason,
              elapsedMs: llmResult.elapsedMs,
              shopFrozen,
              tracker: tracker.snapshot()
            });
            const freshCandidates = buildCandidates({ ...current.view, shopFrozen }, tracker, {
              calibration, memory, covenantCache, inspectedSlots, benchUnits, allowRefresh, allowUpgrade, allowDeploy: canDeploy, shopFrozen, skippedTiles
            });
            const selected = candidates.find(c => c.id === llmResult.actionId);
            const rebound = freshCandidates.find(c => c.id === llmResult.actionId);
            if (rebound && selected && current.view.phase === view.phase && current.view.round === view.round
              && (!selected.plan.card || (sameCard(selected.plan.card, rebound.plan.card)
                && Boolean(selected.plan.card.free) === Boolean(rebound.plan.card.free)))) {
              return { plan: rebound.plan, source: 'llm', reason: llmResult.reason };
            }
          }
        }
      }

      return {
        plan: planRestAction(current.view, tracker, { ...ruleOptions, now: now(), deadline: current.deadline }),
        source: 'rule'
      };
    }

    let restDeadline = null;
    let observingSince = null;
    while (!signal?.aborted) {
      let { view } = current;
      if (view?.phase === 'rest' && current.deadline !== null) restDeadline = current.deadline;
      if (['confirm-dialog', 'strategy', 'draft', 'result'].includes(view?.phase)) restDeadline = null;
      if (restDeadline !== null && now() >= restDeadline) {
        return {
          result: 'stopped',
          reason: `休整时限已到，${creditBlockReason(view?.credits) ?? '未确认进入作战，已停止本轮操作'}`,
          rounds: lastRound,
          applied: totalApplied,
          tracker: tracker.snapshot()
        };
      }
      if (!view || view.phase === 'observing' || view.phase === 'defense') {
        observingSince ??= now();
        const limit = expressBattleLimitMs(Math.min(view?.round ?? lastRound, EXPRESS_ROUNDS)) ?? 120_000;
        if (now() - observingSince >= limit) {
          return {
            result: 'stopped', reason: '作战观察超时，未确认休整或结算页',
            rounds: lastRound, applied: totalApplied, tracker: tracker.snapshot()
          };
        }
        await pause(350);
        current = await observe();
        continue;
      }
      observingSince = null;
      if (view.round) lastRound = view.round;
      if (view.mode) lastMode = view.mode;
      if (Number.isInteger(view.hp)) {
        if (lastHp !== null && view.hp < lastHp) {
          leaks.push({ round: lastRound, from: lastHp, to: view.hp });
        }
        lastHp = view.hp;
      }
      emitPhase(view);

      if (view.phase === 'confirm-dialog') {
        try {
          current = (await closePreparationDialog(current, lastRound, allowUnspentReady, shopFrozen || allowUnspentReady)).observation;
          totalApplied++;
          consecutiveFailures = 0;
        } catch (error) {
          if (signal?.aborted) throw error;
          consecutiveFailures++;
          onStatus({ round: lastRound, phase: 'confirm-dialog', warning: error.message, consecutiveFailures });
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
            return {
              result: 'stopped',
              reason: `连续 ${consecutiveFailures} 次弹窗确认失败（${error.message}），已停手`,
              rounds: lastRound,
              applied: totalApplied,
              tracker: tracker.snapshot()
            };
          }
          await pause(300);
          current = await observe();
        }
        continue;
      }

      if (view.phase === 'result') {
        const lesson = await finalizeMemory(view.result);
        return {
          result: 'match-completed',
          status: view.result,
          rounds: lastRound,
          roundsCleared: view.roundsCleared,
          peakStacks: view.peakStacks,
          applied: totalApplied,
          lesson,
          tracker: tracker.snapshot()
        };
      }

      if (view.phase === 'rest' && view.round > maxRounds) {
        const lesson = await finalizeMemory('max-rounds-reached');
        return {
          result: 'max-rounds-reached',
          rounds: view.round,
          applied: totalApplied,
          lesson,
          tracker: tracker.snapshot()
        };
      }

      if (view.phase === 'rest' && view.round !== activeRound) {
        activeRound = view.round;
        roundActions = 0;
        consecutiveFailures = 0;
        skippedTiles.clear();
        for (const tile of terrainTiles) skippedTiles.add(tile);
        deployFailures = 0;
        skipDeployThisRound = false;
        shopFrozen = false;
        allowUnspentReady = false;
        if (view.mode === 'express') {
          await pause(480);
          current = await observe();
          continue;
        }
      }
      if (view.phase === 'rest' && view.shopFrozenHint === true) shopFrozen = true;

      // 若残留无主干员详情面板（例如上一次中断留下的详情页），先点右上安全空白处关闭再继续决策
      const closeForReady = view.credits === 0 && (shouldReady(view, restDeadline) || (readyEarly && roundActions >= MAX_ACTIONS_PER_ROUND));
      const unaffordablePreview = !view.freeRecruit && view.credits > 0 && view.confirmation?.cost > view.credits;
      if (view.phase === 'rest' && view.detailOpen && (!view.confirmation || closeForReady || unaffordablePreview)) {
        onStatus({ round: view.round, phase: 'rest', action: 'close-detail', terrain: view.terrainDetail ?? undefined });
        await control.apply(current.frame, {
          from: { x: 1580, y: 140 }, expiresAt: Math.min(current.frame.capturedAt + 1450, restDeadline ?? Infinity)
        }).catch(() => {});
        await pause(280);
        current = await observe();
        continue;
      }

      const { plan } = await chooseNextPlan();
      view = current.view;
      const { frame, deadline } = current;

      if (!plan || !view) {
        await pause(260);
        current = await observe();
        continue;
      }

      const expiresAt = Math.min(frame.capturedAt + 1450, deadline ?? (frame.capturedAt + 1450));
      try {
        if (plan.type === 'choose-overlay') {
          await control.apply(frame, { from: plan.option.point, expiresAt });
          if (plan.confirmPoint) {
            const afterPick = await observe();
            if (afterPick.view?.confirmPoint) {
              await control.apply(afterPick.frame, { from: afterPick.view.confirmPoint, expiresAt: afterPick.frame.capturedAt + 1450 });
            }
          }
          current = await find(next => next && next.phase !== plan.phase, now() + 3000, '未确认策略/机变选择完成');
          totalApplied++;
          consecutiveFailures = 0;
          onStatus({ round: lastRound, phase: plan.phase, action: 'choose', option: plan.option.text });
        } else if (plan.type === 'inspect-slot') {
          inspectedSlots.add(plan.inspectKey);
          await control.apply(frame, { from: plan.card.point, expiresAt });
          const inspected = await find(
            next => next?.phase === 'rest' && (next.confirmation?.slot === plan.card.slot || next.detailOpen),
            now() + 2400,
            '未打开干员详情弹窗'
          );
          const conf = inspected.view.confirmation ?? {
            slot: plan.card.slot,
            cost: plan.card.cost,
            point: { x: plan.card.point.x, y: 1002 },
            detailText: inspected.view.detailPanelText || ''
          };
          const learned = memory?.learnOperator?.(
            { ...plan.card, ...conf, factions: [...new Set([...(plan.card.factions ?? []), ...(conf?.factions ?? [])])] },
            { bought: false, detailText: conf?.detailText || '' }
          );
          if (conf?.detailText) tracker.recordDetail(learned?.id ?? plan.card.id, conf.detailText);
          current = inspected;
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({
            round: view.round,
            phase: 'rest',
            action: 'inspect-slot',
            operator: learned?.name ?? plan.card.name,
            factions: learned?.factions ?? conf?.factions ?? [],
            traitText: (conf?.detailText || '').slice(0, 80)
          });
        } else if (plan.type === 'buy' || plan.type === 'confirm-buy') {
          const { observation, boughtCard } = await executeBuy(current, plan.card, tracker);
          current = observation;
          benchUnits.clear();
          const { promoted } = tracker.recordBuy(boughtCard, view.round);
          if (promoted) {
            promotionRewardRound = view.round;
            keepRewardUntil = now() + 5500;
            if (!current.view?.freeRecruit) current = await observe();
          } else if (boughtCard.free) {
            promotionRewardRound = null;
          }
          if (promoted || boughtCard.free) {
            onStatus({
              round: view.round, phase: 'rest', action: promoted ? 'promote' : 'free-recruit',
              operator: boughtCard.name, rewardVisible: Boolean(current.view?.freeRecruit),
              shopLevel: view.shopLevel, credits: current.view?.credits
            });
          }
          memory?.learnOperator?.(boughtCard, { bought: true, detailText: boughtCard.detailText || '' });
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({
            round: view.round, phase: 'rest', action: 'buy',
            operator: boughtCard.name, credits: current.view?.credits, places: current.view?.places,
            shop: current.view?.open ? (current.view.shop ?? []) : [],
            tracker: tracker.snapshot()
          });
        } else if (plan.type === 'toggle-shop') {
          await control.apply(frame, { from: plan.point, expiresAt });
          current = await find(next => shopToggleConfirmed(view, plan.targetOpen, next), now() + 2400, '未确认商店展开/收起状态');
          benchUnits.clear();
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({ round: view.round, phase: 'rest', action: plan.targetOpen ? 'open-shop' : 'close-shop' });
        } else if (plan.type === 'deploy') {
          const deploy = fresh => control.apply(fresh, {
            from: plan.from, to: plan.to, face: plan.face,
            expiresAt: Math.min(fresh.capturedAt + 2350, deadline ?? Infinity)
          });
          try {
            await deploy(frame);
          } catch (error) {
            if (!['window-changed', 'stale-frame'].includes(error.code) || (deadline !== null && deadline - now() < 2600)) throw error;
            const retry = await observe();
            const next = retry.view;
            if (next?.phase !== 'rest' || next.round !== view.round || next.open !== view.open || next.detailOpen || next.freeRecruit
              || next.credits !== view.credits || next.places !== view.places
              || !next.occupiedBenchSlots?.includes(plan.benchSlot.slot)) throw error;
            // The native check declined before clicking. Refresh the image just before the one retry on this animated slot.
            await deploy(await control.capture());
          }
          current = await find(
            next => deployConfirmed(view, next) || (next?.phase === 'rest' && next.round === view.round && next.terrainDetail),
            now() + 2600, '未确认干员上场部署'
          );
          if (current.view.terrainDetail) {
            terrainTiles.add(plan.tile.id);
            skippedTiles.add(plan.tile.id);
            throw new Error(`落点打开了${current.view.terrainDetail}详情`);
          }
          const confirmedPlaces = current.view.places;
          let identityConfirmed = false;
          let deployedOperator = plan.operator;
          const needsIdentityCheck = !deployedOperator?.name || /^整备槽/.test(deployedOperator.name) || benchUnits.has(plan.benchSlot.slot);
          if (needsIdentityCheck && (deadline === null || deadline - now() > READY_RESERVE_MS + 2500)) {
            const afterPlacement = current;
            try {
              await control.apply(current.frame, { from: plan.to, expiresAt: current.frame.capturedAt + 1450 });
              current = await find(
                next => next?.phase === 'rest' && next.round === view.round && next.detailOpen,
                now() + 1600, '未读到部署后干员详情'
              );
              if (current.view.detailOperator && !current.view.terrainDetail) {
                deployedOperator = enrichOperator(current.view.detailOperator);
                identityConfirmed = Boolean(deployedOperator.id === plan.operator?.id || /^整备槽/.test(plan.operator?.name ?? ''));
              }
              await control.apply(current.frame, { from: { x: 1580, y: 140 }, expiresAt: current.frame.capturedAt + 1450 }).catch(() => {});
              await pause(200);
              current = await observe();
            } catch (error) {
              if (signal?.aborted) throw error;
              current = await observe().catch(() => afterPlacement);
            }
          }
          benchUnits.clear();
          tracker.recordDeploy({
            operator: deployedOperator,
            tileId: plan.tile.id,
            benchSlot: plan.benchSlot.slot,
            facing: plan.facing,
            round: view.round
          });
          deployFailures = 0;
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({
            round: view.round, phase: 'rest', action: 'deploy',
            operator: identityConfirmed ? deployedOperator?.name : undefined,
            expectedOperator: deployedOperator?.name,
            identityConfirmed, tile: plan.tile.id, facing: plan.facing, places: confirmedPlaces,
            tracker: tracker.snapshot()
          });
        } else if (plan.type === 'freeze') {
          await control.apply(frame, { from: plan.point, expiresAt });
          await pause(380);
          shopFrozen = true;
          allowUnspentReady = true;
          current = await observe();
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({
            round: view.round, phase: 'rest', action: 'freeze',
            operator: plan.card?.name, shopFrozen: true, credits: current.view?.credits ?? view.credits,
            tracker: tracker.snapshot()
          });
        } else if (plan.type === 'sell') {
          await control.apply(frame, { from: plan.from, to: plan.to, expiresAt });
          await pause(480);
          const afterSell = await observe();
          const gained = (view.credits != null && afterSell.view?.credits != null)
            ? afterSell.view.credits - view.credits : 0;
          if (gained <= 0) throw new Error('未确认出售干员后的金币增加');
          benchUnits.clear();
          tracker.recordSell({
            id: plan.operator?.id ?? null,
            name: plan.operator?.name ?? null,
            benchSlot: plan.benchSlot?.slot ?? null,
            round: view.round
          });
          current = afterSell;
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({
            round: view.round, phase: 'rest', action: 'sell',
            operator: plan.operator?.name, gained, credits: current.view?.credits,
            tracker: tracker.snapshot()
          });
        } else if (plan.type === 'upgrade') {
          await control.apply(frame, { from: plan.point, expiresAt });
          await pause(380);
          let mid = await observe();
          if (!upgradeConfirmed(view, mid.view)) {
            if (mid.view?.phase === 'rest' && mid.view.round === view.round && mid.view.credits === view.credits && mid.view.upgradeConfirmPoint) {
              await control.apply(mid.frame, {
                from: mid.view.upgradeConfirmPoint,
                expiresAt: Math.min(mid.frame.capturedAt + 1450, deadline ?? Infinity)
              });
            }
            mid = await find(next => upgradeConfirmed(view, next), now() + 2600, '未确认调度中心升级结果');
          }
          current = mid;
          tracker.recordUpgrade(view.round, plan.cost);
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({ round: view.round, phase: 'rest', action: 'upgrade', cost: plan.cost, credits: current.view.credits, tracker: tracker.snapshot() });
        } else if (plan.type === 'refresh') {
          await control.apply(frame, { from: plan.point, expiresAt });
          current = await find(next => refreshConfirmed(view, next), now() + 2400, '未确认商店刷新结果');
          shopFrozen = false;
          tracker.recordRefresh(view.round);
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({ round: view.round, phase: 'rest', action: 'refresh', cost: plan.cost, credits: current.view.credits, shopFrozen: false, tracker: tracker.snapshot() });
        } else if (plan.type === 'ready') {
          const allowUnspent = Boolean(plan.allowUnspent || shopFrozen || allowUnspentReady);
          if (!canPrepare(view, { allowUnspent })) {
            current = await observe();
            continue;
          }
          allowUnspentReady = allowUnspent;
          await control.apply(frame, { from: plan.point, expiresAt: deadline ?? expiresAt });
          totalApplied++;
          roundActions++;
          consecutiveFailures = 0;
          onStatus({ round: view.round, phase: 'rest', action: 'ready', credits: view.credits, places: view.places, shopFrozen, tracker: tracker.snapshot() });
          const limit = expressBattleLimitMs(Math.min(view.round, EXPRESS_ROUNDS)) ?? 120_000;
          current = await waitNextRoundOrResult(view.round, limit, allowUnspent);
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error.code === 'battle-observation-timeout') {
          return { result: 'stopped', reason: error.message, rounds: lastRound, applied: totalApplied, tracker: tracker.snapshot() };
        }
        consecutiveFailures++;
        const diag = await observe().catch(() => current);
        onStatus({
          round: lastRound,
          phase: view.phase,
          warning: error.message,
          tile: plan.type === 'deploy' ? plan.tile.id : undefined,
          consecutiveFailures,
          debugLines: diag?.debugLines,
          debugCrops: diag?.crops
        });
        if (plan.type === 'deploy' && diag.frame.frameId > frame.frameId && diag.view?.phase === 'rest'
          && diag.view.round === view.round && Number.isInteger(view.places) && Number.isInteger(diag.view.places)
          && diag.view.places < view.places) {
          // 实机部署动画略慢导致超时，但诊断帧已确认剩余可放置人数减少：补录站位，不丢追踪
          benchUnits.clear();
          tracker.recordDeploy({
            operator: plan.operator,
            tileId: plan.tile.id,
            benchSlot: plan.benchSlot.slot,
            facing: plan.facing,
            round: view.round
          });
          deployFailures = 0;
          consecutiveFailures = 0;
          totalApplied++;
          roundActions++;
          onStatus({
            round: view.round, phase: 'rest', action: 'deploy',
            expectedOperator: plan.operator?.name, identityConfirmed: false,
            tile: plan.tile.id, facing: plan.facing, places: diag.view.places,
            tracker: tracker.snapshot()
          });
          current = diag;
          continue;
        }
        if (plan.type === 'deploy' && diag.frame.frameId > frame.frameId && diag.view?.phase === 'rest'
          && diag.view.round === view.round && diag.view.places === view.places && diag.view.credits === view.credits) {
          skippedTiles.add(plan.tile.id);
          deployFailures++;
          if (diag.view.canReady && deployFailures >= 2) {
            skipDeployThisRound = true;
            consecutiveFailures = 0;
            onStatus({ round: view.round, phase: 'rest', action: 'keep-lineup', reason: '备用地块也未通过部署校验' });
            current = diag;
            continue;
          }
        }
        const limit = plan.type === 'deploy' ? MAX_CONSECUTIVE_FAILURES + 2 : MAX_CONSECUTIVE_FAILURES;
        if (consecutiveFailures >= limit) {
          const lesson = await finalizeMemory('stopped');
          return {
            result: 'stopped',
            reason: `连续 ${consecutiveFailures} 次操作未确认（${error.message}），已停手`,
            rounds: lastRound,
            applied: totalApplied,
            lesson,
            tracker: tracker.snapshot()
          };
        }
        await pause(300);
        current = await observe();
      }
    }
    return { result: 'stopped', reason: '已收到停止信号', rounds: lastRound, applied: totalApplied, tracker: tracker.snapshot() };
  }

  // The focus may briefly change as Windows closes the UAC prompt.
  await pause(1400);
  const initial = await opening();
  if (recovery) {
    if (initial.view.mode !== 'express' || initial.view.phase !== 'rest'
      || initial.view.round !== recovery.round || initial.view.places !== recovery.places) {
      throw new Error('当前极速模拟回合或放置人数与恢复记录不一致');
    }
    if (recovery.readyOnly && initial.view.credits !== 0) {
      return { result: 'stopped', reason: creditBlockReason(initial.view.credits), rounds: recovery.round, applied: 0, tracker: recovery.tracker.snapshot() };
    }
    onStatus({ round: recovery.round, phase: 'rest', action: 'resume', tracker: recovery.tracker.snapshot() });
  }
  if (mode === 'buy-once') {
    const { observation: after, boughtCard } = await executeBuy(initial, initial.card);
    return { result: 'purchase-confirmed', round: initial.view.round, operator: boughtCard.name, credits: after.view.credits };
  }
  if (mode === 'timed-round') {
    return finishRound(initial);
  }
  return playFullMatch(initial);
}
