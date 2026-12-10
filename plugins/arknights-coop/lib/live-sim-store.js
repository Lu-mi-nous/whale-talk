import { createJsonStore } from '../../../src/plugin-api/storage.js';
import { simulateTurnOptions } from './simulator.js';
import { resolveStageForMatch } from './sp-catalog.js';

function defaultLiveSim() {
  return {
    updatedAt: 0,
    active: false,
    source: '',
    mode: '',
    round: null,
    phase: 'idle',
    hp: null,
    credits: null,
    places: null,
    shopLevel: null,
    shopFrozen: false,
    boardSync: { trackedDeployed: 0, expectedDeployed: null, inSync: true },
    stage: null,
    bannedCovenants: [],
    decision: null,
    recentDecisions: [],
    board: {
      tiles: [],
      deployed: [],
      bench: []
    },
    covenants: {
      active: [],
      inactive: [],
      totalExpectedMin: 0,
      totalExpectedMax: 0,
      conversions: [],
      strategyNotes: []
    },
    shopPlans: [],
    benchPlans: [],
    elapsedMs: 0
  };
}

/**
 * 将本地计算器输出与模型最新决策压缩为只读前端看板快照。
 */
export function buildLiveSimSnapshot({
  active = true,
  source = 'agent',
  view = null,
  shopFrozen = false,
  matchState = null,
  calibration = null,
  catalog = null,
  stageId = null,
  sim = null,
  decision = null,
  previousDecisions = []
} = {}) {
  const resolvedStage = resolveStageForMatch({
    catalog,
    mode: view?.mode || (source === 'express' ? 'express' : ''),
    stageId: stageId ?? matchState?.stageId ?? null,
    terrainHints: view?.terrainDetail ? [view.terrainDetail] : []
  });
  const stage = resolvedStage ? {
    id: resolvedStage.id,
    name: resolvedStage.name,
    rows: resolvedStage.playerBoard.length,
    cols: resolvedStage.playerBoard[0]?.length ?? 9,
    equipSlots: resolvedStage.equipSlots ?? 5,
    grid: resolvedStage.playerBoard
  } : null;
  const tiles = [
    ...(calibration?.boardTiles ?? []),
    ...(calibration?.openShop?.boardTiles ?? []).filter(ot => !(calibration?.boardTiles ?? []).some(t => t.id === ot.id))
  ].map(t => ({
    id: t.id,
    lane: t.lane || 'front',
    x: t.x,
    y: t.y,
    facing: t.facing || 'right',
    deployable: t.deployable !== false,
    blocksGround: Boolean(t.blocksGround)
  }));
  const deployed = (matchState?.deployed ?? []).map(u => ({
    name: u.name,
    isGolden: Boolean(u.isGolden),
    role: u.role || '',
    position: u.position || '',
    tileId: u.tileId ?? null,
    x: u.x ?? null,
    y: u.y ?? null,
    facing: u.facing || 'right'
  }));
  const bench = (matchState?.bench ?? []).map((u, idx) => ({
    benchSlot: u.benchSlot ?? (idx + 1),
    name: u.name,
    isGolden: Boolean(u.isGolden)
  }));

  const expectedDeployed = Number.isInteger(view?.places) ? Math.max(0, 8 - view.places) : null;
  const boardSync = {
    trackedDeployed: deployed.length,
    expectedDeployed,
    inSync: expectedDeployed === null || deployed.length >= expectedDeployed
  };

  const bondMap = new Map();
  for (const b of Object.values(sim?.baseline?.bonds ?? {})) {
    bondMap.set(b.name, {
      name: b.name,
      isCore: Boolean(b.isCore),
      countsHand: Boolean(b.countsHand),
      banned: Boolean(b.banned),
      active: Boolean(b.active),
      fromHud: false,
      count: b.count,
      activeCount: b.activeCount,
      activeTier: b.activeTier,
      nextThreshold: b.nextThreshold,
      missing: b.missing,
      currentStacks: b.currentStacks,
      currentBonus: b.currentBonus || '',
      projectedBonus: b.projectedBonus || '',
      expectedMin: b.expectedGain?.min ?? 0,
      expectedMax: b.expectedGain?.max ?? 0,
      sources: (b.expectedGain?.sources ?? []).slice(0, 6)
    });
  }

  // 合并实机顶部 HUD 盟约栏（尤其在中途接管、未录全场上干员时，以实机激活与层数为准）
  for (const hud of (Array.isArray(view?.covenants) ? view.covenants : [])) {
    if (!hud?.name) continue;
    const stacksNum = Number.isFinite(Number(hud.stacks)) ? Number(hud.stacks) : null;
    const existing = bondMap.get(hud.name);
    if (existing) {
      if (stacksNum !== null) existing.currentStacks = stacksNum;
      if (!boardSync.inSync && hud.active === true && !existing.active) {
        existing.active = true;
        existing.activeTier = existing.activeTier || existing.activeCount || 2;
        existing.fromHud = true;
      }
    } else if (hud.active !== null || stacksNum !== null) {
      bondMap.set(hud.name, {
        name: hud.name,
        isCore: false,
        countsHand: false,
        banned: false,
        active: hud.active === true,
        fromHud: true,
        count: null,
        activeCount: null,
        activeTier: hud.active === true ? 1 : 0,
        nextThreshold: null,
        missing: 0,
        currentStacks: stacksNum ?? 0,
        currentBonus: '',
        projectedBonus: '',
        expectedMin: 0,
        expectedMax: 0,
        sources: []
      });
    }
  }

  const allBonds = [...bondMap.values()];
  const activeBonds = allBonds
    .filter(b => b.active)
    .sort((a, b) => (b.expectedMax - a.expectedMax) || (b.currentStacks - a.currentStacks) || ((b.count ?? 0) - (a.count ?? 0)));
  const inactiveBonds = allBonds
    .filter(b => !b.active)
    .sort((a, b) => ((a.missing || 9) - (b.missing || 9)) || ((b.count ?? 0) - (a.count ?? 0)));

  const nextRecent = Array.isArray(previousDecisions) ? [...previousDecisions] : [];
  if (decision) {
    const entry = {
      ts: Date.now(),
      round: view?.round ?? decision.round ?? null,
      step: decision.step ?? null,
      plan: decision.plan || '',
      thought: decision.thought || '',
      usedVision: Boolean(decision.usedVision),
      elapsedMs: decision.elapsedMs ?? null,
      actions: Array.isArray(decision.actions) ? decision.actions : [],
      results: Array.isArray(decision.results) ? decision.results : []
    };
    nextRecent.unshift(entry);
    if (nextRecent.length > 6) nextRecent.length = 6;
  }

  return {
    updatedAt: Date.now(),
    active,
    source,
    mode: view?.mode ?? '',
    round: view?.round ?? decision?.round ?? null,
    phase: view?.phase ?? (active ? 'rest' : 'idle'),
    hp: view?.hp ?? null,
    credits: view?.credits ?? null,
    places: view?.places ?? null,
    shopLevel: view?.shopLevel ?? matchState?.shopLevel ?? null,
    shopFrozen: Boolean(shopFrozen ?? view?.shopFrozen),
    boardSync,
    stage,
    bannedCovenants: Array.isArray(matchState?.bannedCovenants) ? matchState.bannedCovenants : [],
    decision: nextRecent[0] ?? null,
    recentDecisions: nextRecent,
    board: { tiles, deployed, bench },
    covenants: {
      active: activeBonds,
      inactive: inactiveBonds,
      totalExpectedMin: sim?.baseline?.totalExpectedMin ?? 0,
      totalExpectedMax: sim?.baseline?.totalExpectedMax ?? 0,
      conversions: sim?.baseline?.conversions ?? [],
      strategyNotes: sim?.baseline?.strategyNotes ?? []
    },
    shopPlans: (sim?.shopPlans ?? []).slice(0, 6).map(sp => ({
      slot: sp.slot,
      name: sp.name,
      kind: sp.kind,
      cost: sp.cost,
      affordable: Boolean(sp.affordable),
      position: sp.position || '',
      bonds: sp.bonds ?? [],
      triggersGolden: Boolean(sp.triggersGolden),
      existingCopies: sp.existingCopies ?? 0,
      newlyActivated: sp.newlyActivated ?? [],
      tierUpgraded: sp.tierUpgraded ?? [],
      stackDeltaMin: sp.stackDeltaMin ?? 0,
      stackDeltaMax: sp.stackDeltaMax ?? 0,
      onGain: sp.onGain ?? {},
      recommendedTile: sp.recommendedTile ?? null,
      acquireHint: sp.acquireHint ?? null,
      summary: sp.summary || ''
    })),
    benchPlans: (sim?.benchPlans ?? []).slice(0, 8),
    elapsedMs: sim?.elapsedMs ?? 0
  };
}

/**
 * 跨进程共享的实时计算器推演快照（支持命令行 --agent / --sim 与控制台并行读取）。
 */
export function createLiveSimStore({ file, log = () => {} }) {
  const store = createJsonStore({
    file,
    version: 1,
    defaults: defaultLiveSim,
    reloadOnMtime: true,
    log
  });

  function read() {
    return store.read();
  }

  function publish(payload) {
    const prev = store.read();
    const snap = buildLiveSimSnapshot({
      ...payload,
      previousDecisions: prev?.recentDecisions ?? []
    });
    store.write(snap);
    return snap;
  }

  /**
   * 仅更新状态提示/异常通知，绝不清空已同步的棋盘站位、盟约与回合信息。
   */
  function publishNotice({ source = '', plan = '', thought = '', active = false, phase = null } = {}) {
    const prev = store.read() ?? defaultLiveSim();
    const entry = {
      ts: Date.now(),
      round: prev.round ?? null,
      step: null,
      plan,
      thought,
      usedVision: false,
      elapsedMs: null,
      actions: [],
      results: []
    };
    const recent = [entry, ...(Array.isArray(prev.recentDecisions) ? prev.recentDecisions : [])].slice(0, 6);
    const next = {
      ...prev,
      updatedAt: Date.now(),
      active,
      source: source || prev.source,
      phase: phase ?? prev.phase ?? (active ? 'rest' : 'idle'),
      decision: entry,
      recentDecisions: recent
    };
    store.write(next);
    return next;
  }

  function markInactive(note = '') {
    const prev = store.read();
    const next = {
      ...prev,
      updatedAt: Date.now(),
      active: false,
      phase: note ? 'finished' : (prev?.phase || 'idle')
    };
    store.write(next);
    return next;
  }

  return { file, read, publish, publishNotice, markInactive };
}

/**
 * 为极速自动对局（start-express / --play-express）实时同步决策、棋盘站位与盟约叠层到看板。
 */
export function createExpressLivePublisher({ liveSim, catalog, calibration }) {
  const allCalTiles = [
    ...(calibration?.boardTiles ?? []),
    ...(calibration?.openShop?.boardTiles ?? []).filter(ot => !(calibration?.boardTiles ?? []).some(t => t.id === ot.id))
  ];
  const snap = {
    round: 1,
    credits: null,
    places: null,
    hp: null,
    shopLevel: 1,
    shopFrozen: false,
    shop: [],
    plan: '',
    thought: '',
    tracker: null,
    covenants: []
  };
  return function publishExpressStatus(status, isRunning = true) {
    if (!liveSim?.publish) return;
    try {
      if (status?.round) snap.round = status.round;
      if (status?.credits != null) snap.credits = status.credits;
      if (status?.places != null) snap.places = status.places;
      if (status?.hp != null) snap.hp = status.hp;
      if (status?.shopLevel != null) snap.shopLevel = status.shopLevel;
      if (typeof status?.shopFrozen === 'boolean') snap.shopFrozen = status.shopFrozen;
      if (Array.isArray(status?.shop)) snap.shop = status.shop;
      if (status?.llmPlan) snap.plan = status.llmPlan;
      if (status?.reason) snap.thought = status.reason;
      if (status?.tracker) snap.tracker = status.tracker;
      if (Array.isArray(status?.covenants) && status.covenants.length) snap.covenants = status.covenants;

      const catData = catalog?.read?.() ?? null;
      const deployed = [];
      const bench = [];

      // 优先使用 tracker 精确记录的 tileId -> 干员映射，绝不按数组下标瞎配格位
      if (Array.isArray(snap.tracker?.placements) && (snap.tracker.placements.length > 0 || Array.isArray(snap.tracker.bench))) {
        for (const p of snap.tracker.placements) {
          const op = catData?.operators?.[p.name];
          const tileObj = p.tileId ? allCalTiles.find(t => t.id === p.tileId) : null;
          deployed.push({
            name: p.name,
            isGolden: Boolean(p.elite),
            role: p.role || op?.role || '',
            position: p.position || op?.position || '',
            tileId: p.tileId ?? null,
            x: tileObj?.x ?? null,
            y: tileObj?.y ?? null,
            facing: p.facing || tileObj?.facing || 'right'
          });
        }
        for (const b of (snap.tracker.bench ?? [])) {
          bench.push({
            benchSlot: b.benchSlot,
            name: b.name,
            isGolden: Boolean(b.elite)
          });
        }
      } else {
        // 兼容旧版恢复快照（无 placements 字段时仅保留名称，不编造错误 tileId）
        const owned = snap.tracker?.owned ?? [];
        const pendingBench = Number(snap.tracker?.pendingBench) || 0;
        const allUnits = [];
        for (const item of owned) {
          const cnt = Math.max(1, Number(item.count) || 1);
          for (let k = 0; k < cnt; k++) {
            allUnits.push({ name: item.name, isGolden: Number(item.elite) > 0 && k === 0 });
          }
        }
        const benchStart = Math.max(0, allUnits.length - pendingBench);
        for (let idx = 0; idx < allUnits.length; idx++) {
          const u = allUnits[idx];
          const op = catData?.operators?.[u.name];
          if (idx < benchStart) {
            deployed.push({
              name: u.name,
              isGolden: u.isGolden,
              role: op?.role || '',
              position: op?.position || '',
              tileId: null,
              x: null,
              y: null,
              facing: 'right'
            });
          } else {
            bench.push({ benchSlot: idx - benchStart + 1, name: u.name, isGolden: u.isGolden });
          }
        }
      }

      const stacks = {};
      for (const c of snap.covenants) {
        if (c?.name && Number.isFinite(Number(c.stacks))) stacks[c.name] = Number(c.stacks);
      }
      const mState = { deployed, bench, stacks, shopLevel: snap.shopLevel, bannedCovenants: [] };
      const sim = simulateTurnOptions({
        state: mState,
        shop: snap.shop,
        credits: snap.credits ?? 0,
        places: snap.places ?? 0,
        calibration,
        catalog: catData
      });
      const actions = [];
      if (status?.actionId) actions.push({ tool: status.actionId, args: {} });
      else if (status?.buying) actions.push({ tool: 'buy', args: { slot: status.buying } });
      else if (status?.action) actions.push({ tool: status.action, args: status.tile ? { tileId: status.tile } : {} });
      const decision = (status?.decisionSource || status?.action || status?.buying || status?.warning || !isRunning)
        ? {
          round: snap.round,
          plan: status?.warning ? `异常提示：${status.warning}` : (snap.plan || status?.summary || '极速自动对局'),
          thought: status?.reason || snap.thought || status?.summary || '',
          usedVision: false,
          elapsedMs: status?.elapsedMs ?? null,
          actions,
          results: actions.length ? [{ tool: actions[0].tool, ok: !status?.warning }] : []
        }
        : null;
      liveSim.publish({
        active: isRunning,
        source: 'express',
        shopFrozen: snap.shopFrozen,
        view: {
          mode: 'express',
          phase: status?.phase || (isRunning ? 'rest' : 'stopped'),
          round: snap.round,
          hp: snap.hp,
          credits: snap.credits,
          places: snap.places,
          shopLevel: snap.shopLevel,
          shopFrozen: snap.shopFrozen,
          covenants: snap.covenants
        },
        matchState: mState,
        calibration,
        catalog: catData,
        sim,
        decision
      });
    } catch { /* 看板同步失败不影响实机对局 */ }
  };
}
