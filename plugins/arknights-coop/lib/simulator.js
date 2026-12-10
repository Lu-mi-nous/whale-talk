import { isOperatorBannedByCovenants } from './stronghold-knowledge.js';

function addStack(map, bond, delta) {
  if (!bond) return;
  const cur = map[bond] ?? { min: 0, max: 0, prepEnd: 0, prepStart: 0, inBattleMin: 0, inBattleMax: 0, onRefresh: 0, sources: [] };
  const addMin = Number(delta.min ?? delta.amount ?? 0);
  const addMax = Number(delta.max ?? delta.amount ?? 0);
  cur.min += addMin;
  cur.max += addMax;
  if (delta.prepEnd) cur.prepEnd += delta.prepEnd;
  if (delta.prepStart) cur.prepStart += delta.prepStart;
  if (delta.inBattleMin) cur.inBattleMin += delta.inBattleMin;
  if (delta.inBattleMax) cur.inBattleMax += delta.inBattleMax;
  if (delta.onRefresh) cur.onRefresh += delta.onRefresh;
  if (delta.source && (addMax > 0 || addMin > 0)) cur.sources.push(delta.source);
  map[bond] = cur;
}

function evalFormulaText(formula, stacks) {
  if (!formula) return '';
  const val = formula.base + formula.perStack * stacks;
  const rounded = Math.round(val * 10) / 10;
  return `${formula.sign}${rounded}${formula.unit}`;
}

function resolveUnitProfile(unit, catalog) {
  const fromCatalog = catalog?.operators?.[unit.name] ?? null;
  if (fromCatalog) {
    return {
      ...fromCatalog,
      isGolden: Boolean(unit.isGolden),
      equipCount: Number(unit.equipCount) || 0,
      extraBonds: Array.isArray(unit.extraBonds) ? unit.extraBonds : [],
      tileId: unit.tileId ?? null,
      x: unit.x ?? null,
      y: unit.y ?? null,
      facing: unit.facing ?? null,
      benchSlot: unit.benchSlot ?? null
    };
  }
  return {
    name: unit.name,
    tier: Number(unit.tier) || 1,
    price: Number(unit.price ?? unit.cost) || 2,
    sellPrice: Math.max(1, Math.floor((Number(unit.price ?? unit.cost) || 2) / 2)),
    position: unit.role === 'front' ? 'MELEE' : 'RANGED',
    role: unit.role || 'damage',
    bonds: Array.isArray(unit.factions) ? unit.factions : (Array.isArray(unit.bonds) ? unit.bonds : []),
    garrisonsNormal: [],
    garrisonsGolden: [],
    isGolden: Boolean(unit.isGolden),
    equipCount: Number(unit.equipCount) || 0,
    extraBonds: Array.isArray(unit.extraBonds) ? unit.extraBonds : [],
    tileId: unit.tileId ?? null,
    x: unit.x ?? null,
    y: unit.y ?? null,
    facing: unit.facing ?? null,
    benchSlot: unit.benchSlot ?? null
  };
}

function findFrontUnit(unit, deployedProfiles) {
  if (!Number.isFinite(unit.x) || !Number.isFinite(unit.y) || !unit.facing) return null;
  const dirVec = { right: [1, 0], left: [-1, 0], up: [0, -1], down: [0, 1] }[unit.facing];
  if (!dirVec) return null;
  let best = null;
  let bestDist = Infinity;
  for (const other of deployedProfiles) {
    if (other === unit || !Number.isFinite(other.x) || !Number.isFinite(other.y)) continue;
    const dx = other.x - unit.x;
    const dy = other.y - unit.y;
    const along = dx * dirVec[0] + dy * dirVec[1];
    const perp = Math.abs(dx * dirVec[1] - dy * dirVec[0]);
    // 1920x1080 棋盘相邻一格中心间距约 120~175px
    if (along >= 70 && along <= 220 && perp <= 85 && along < bestDist) {
      bestDist = along;
      best = other;
    }
  }
  return best;
}

function isAdjacent8(a, b) {
  if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(b.x) || !Number.isFinite(b.y)) return false;
  return Math.abs(a.x - b.x) <= 210 && Math.abs(a.y - b.y) <= 210 && a !== b;
}

/**
 * 计算购入单个干员时立刻触发的 <获得时> 一次性叠层（不要求盟约已激活）。
 */
export function estimateOnGainStacks(opProfile, { isGolden = false, shopLevel = 1 } = {}) {
  const result = {};
  if (!opProfile) return result;
  const garrisons = (isGolden && opProfile.garrisonsGolden?.length) ? opProfile.garrisonsGolden : (opProfile.garrisonsNormal ?? []);
  for (const g of garrisons) {
    if (g.eventType !== 'SERVER_GAIN') continue;
    const bonds = g.targetBonds ?? [];
    if (g.effectType === 'SERVER_ADD_BOND' || g.effectType === 'SERVER_ADD_MULTIPLE_BOND') {
      const n = Number(g.bb?.count ?? g.bb?.layer ?? 1) || 1;
      for (const b of bonds) result[b] = (result[b] ?? 0) + n;
    } else if (g.effectType === 'SERVER_ADD_BOND_METHOD' && g.addMethod === 'shoplv') {
      const n = Math.max(1, shopLevel) * (Number(g.bb?.multi) || 1);
      for (const b of bonds) result[b] = (result[b] ?? 0) + n;
    } else if (g.effectType === 'SERVER_ADD_BOND_UPGRADE_LAYER') {
      const n = Number(g.bb?.count) || 1;
      for (const b of bonds) result[b] = (result[b] ?? 0) + n;
    }
  }
  return result;
}

/**
 * 毫秒级精确计算当前棋盘 + 整备区的盟约激活状态、数值加成与本回合预计叠层。
 */
export function evaluateBoard(state = {}, catalog = null) {
  const deployed = (state.deployed ?? []).map(u => resolveUnitProfile(u, catalog));
  const bench = (state.bench ?? []).map(u => resolveUnitProfile(u, catalog));
  const stacks = state.stacks ?? {};
  const bannedSet = new Set(state.bannedCovenants ?? []);
  const roundCoinSpent = Number(state.roundCoinSpent) || 0;
  const roundRefreshes = Number(state.roundRefreshes) || 0;
  const roundGainedChars = Number(state.roundGainedChars) || 0;
  const bondDefs = catalog?.bonds ?? {};

  // 1. 统计各盟约的不重复干员数（远见/奇迹/投资人 countsHand=true，计入整备区）
  const boardUniqueByBond = new Map();
  const allUniqueByBond = new Map();
  const register = (map, bondName, unitName) => {
    if (!bondName) return;
    if (!map.has(bondName)) map.set(bondName, new Set());
    map.get(bondName).add(unitName);
  };
  for (const u of deployed) {
    for (const b of [...u.bonds, ...u.extraBonds]) {
      register(boardUniqueByBond, b, u.name);
      register(allUniqueByBond, b, u.name);
    }
  }
  for (const u of bench) {
    for (const b of [...u.bonds, ...u.extraBonds]) {
      register(allUniqueByBond, b, u.name);
    }
  }

  const allBondNames = new Set([...boardUniqueByBond.keys(), ...allUniqueByBond.keys()]);
  const bonds = {};
  const activeBonds = new Set();

  for (const name of allBondNames) {
    const def = bondDefs[name] ?? {
      name,
      isCore: false,
      activeCount: 2,
      thresholds: [2],
      countsHand: ['远见', '奇迹', '投资人'].includes(name),
      noStack: ['调和', '协防干员', '独行', '绝技'].includes(name),
      layerMilestones: [],
      formula: null,
      desc: ''
    };
    const countSet = def.countsHand ? allUniqueByBond.get(name) : boardUniqueByBond.get(name);
    const count = countSet?.size ?? 0;
    if (count === 0) continue;
    const thresholds = def.thresholds?.length ? def.thresholds : [def.activeCount || 2];
    const activeCount = def.activeCount || thresholds[0];
    const active = count >= activeCount;
    if (active) activeBonds.add(name);
    const activeTier = [...thresholds].reverse().find(t => count >= t) ?? 0;
    const nextThreshold = thresholds.find(t => t > count) ?? null;
    const currentStacks = Number(stacks[name]) || 0;
    bonds[name] = {
      name,
      isCore: Boolean(def.isCore),
      countsHand: Boolean(def.countsHand),
      noStack: Boolean(def.noStack),
      banned: bannedSet.has(name),
      count,
      members: [...(countSet ?? [])],
      activeCount,
      thresholds,
      active,
      activeTier,
      nextThreshold,
      missing: nextThreshold ? nextThreshold - count : 0,
      currentStacks,
      formula: def.formula ?? null,
      currentBonus: active ? evalFormulaText(def.formula, currentStacks) : '',
      projectedBonus: '',
      expectedGain: { min: 0, max: 0, prepEnd: 0, prepStart: 0, inBattleMin: 0, inBattleMax: 0, onRefresh: 0, sources: [] },
      milestones: def.layerMilestones ?? []
    };
  }

  // 2. 计算周围八格战斗叠层上限光环 (+30%)
  const stackCapAuraUnits = deployed.filter(u => {
    const gs = u.isGolden && u.garrisonsGolden?.length ? u.garrisonsGolden : u.garrisonsNormal;
    return gs.some(g => g.bb?.max_factor > 0);
  });

  // 3. 逐干员精确计算本回合预计叠层（严格遵守「仅对已激活盟约生效」）
  const expectedStacks = {};
  const conversions = [];
  const totalBoardSellPrice = deployed.reduce((sum, u) => sum + (u.isGolden ? (u.goldenSellPrice ?? u.sellPrice * 2) : u.sellPrice), 0);
  const equippedBoardChars = deployed.filter(u => u.equipCount > 0).length;

  const pickMostLayerActiveBond = () => {
    let best = null;
    let bestScore = -1;
    for (const bName of activeBonds) {
      if (bonds[bName]?.noStack) continue;
      const sc = (Number(stacks[bName]) || 0) * 10 + (bonds[bName]?.count ?? 0);
      if (sc > bestScore) {
        bestScore = sc;
        best = bName;
      }
    }
    return best;
  };

  const evalUnitGarrisons = (unit, isOnBoard) => {
    const gs = (unit.isGolden && unit.garrisonsGolden?.length) ? unit.garrisonsGolden : (unit.garrisonsNormal ?? []);
    const boostFactor = isOnBoard && stackCapAuraUnits.some(a => isAdjacent8(a, unit)) ? 1.3 : 1;

    for (const g of gs) {
      const needsBoard = g.conditionKey === 'character_target_inboard' || g.eventType === 'IN_BATTLE';
      if (needsBoard && !isOnBoard) continue;
      const targets = (g.targetBonds ?? []).filter(b => activeBonds.has(b) && !bonds[b]?.noStack);

      if (g.eventType === 'SERVER_PREP_FIN') {
        if (g.effectType === 'SERVER_ADD_BOND') {
          const n = Number(g.bb?.count ?? g.bb?.layer ?? 1) || 1;
          for (const b of targets) addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}+${n}` });
        } else if (g.effectType === 'SERVER_ADD_BOND_POSITION') {
          const n = Number(g.bb?.count ?? 2) || 2;
          const front = findFrontUnit(unit, deployed);
          const affected = new Set([...unit.bonds, ...(front?.bonds ?? [])]);
          for (const b of affected) {
            if (activeBonds.has(b) && !bonds[b]?.noStack) {
              addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}(位)+${n}` });
            }
          }
        } else if (g.effectType === 'SERVER_ADD_BOND_POSITION_COUNT_SELL_PRICE') {
          const front = findFrontUnit(unit, deployed);
          const pair = front ? [unit, front] : [unit];
          for (const targetUnit of pair) {
            const sp = targetUnit.isGolden ? (targetUnit.goldenSellPrice ?? targetUnit.sellPrice * 2) : targetUnit.sellPrice;
            for (const b of targetUnit.bonds) {
              if (activeBonds.has(b) && !bonds[b]?.noStack) {
                addStack(expectedStacks, b, { amount: sp, prepEnd: sp, source: `${unit.name}(价)+${sp}` });
              }
            }
          }
        } else if (g.effectType === 'SERVER_ADD_BOND_IN_HAND') {
          const n = Number(g.bb?.count ?? 1) || 1;
          for (const bu of bench) {
            for (const b of bu.bonds) {
              if (activeBonds.has(b) && !bonds[b]?.noStack) {
                addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}(备)+${n}` });
              }
            }
          }
        } else if (g.effectType === 'SERVER_ADD_BOND_ACTIVATED_MOST_LAYER') {
          const n = Number(g.bb?.count ?? 1) || 1;
          const topBond = pickMostLayerActiveBond();
          if (topBond) addStack(expectedStacks, topBond, { amount: n, prepEnd: n, source: `${unit.name}(最)+${n}` });
        } else if (g.effectType === 'SERVER_ADD_BOND_BOARD_SELL_PRICE') {
          const n = Math.min(Number(g.bb?.max) || 12, totalBoardSellPrice * (Number(g.bb?.multi) || 1));
          for (const b of targets) addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}(场价)+${n}` });
        } else if (g.effectType === 'SERVER_ADD_BOND_BOARD_EQUIP_CHAR') {
          const n = equippedBoardChars * (Number(g.bb?.count) || 2);
          if (n > 0) for (const b of targets) addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}(装)+${n}` });
        } else if (g.effectType === 'SERVER_ADD_BOND_ROUND_COIN_COST') {
          const step = Number(g.bb?.count) || 3;
          const per = Number(g.bb?.layer) || 2;
          const n = Math.min(Number(g.bb?.max) || 18, Math.floor(roundCoinSpent / step) * per);
          if (n > 0) for (const b of targets) addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}(费)+${n}` });
        } else if (g.effectType === 'SERVER_ADD_REFRESH_CNT_MULTIPLIER_BOND_LAYER') {
          const n = Math.min(Number(g.bb?.max_layer) || 8, roundRefreshes * (Number(g.bb?.multiplier) || 2));
          if (n > 0) for (const b of targets) addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}(刷)+${n}` });
        } else if (g.effectType === 'SERVER_ADD_BOND_METHOD' && g.addMethod === 'round_gain_char') {
          const n = Math.min(Number(g.bb?.max) || 16, roundGainedChars * (Number(g.bb?.multi) || 2));
          if (n > 0) for (const b of targets) addStack(expectedStacks, b, { amount: n, prepEnd: n, source: `${unit.name}(买)+${n}` });
        }
      } else if (g.eventType === 'SERVER_PREP_START') {
        if (g.effectType === 'SERVER_ADD_BOND') {
          const n = Number(g.bb?.count ?? 1) || 1;
          for (const b of targets) addStack(expectedStacks, b, { amount: n, prepStart: n, source: `${unit.name}(初)+${n}` });
        } else if (g.effectType === 'SERVER_ADD_BOND_POSITION') {
          const n = Number(g.bb?.count ?? 3) || 3;
          const front = findFrontUnit(unit, deployed);
          const affected = new Set([...unit.bonds, ...(front?.bonds ?? [])]);
          for (const b of affected) {
            if (activeBonds.has(b) && !bonds[b]?.noStack) {
              addStack(expectedStacks, b, { amount: n, prepStart: n, source: `${unit.name}(初位)+${n}` });
            }
          }
        }
      } else if (g.eventType === 'SERVER_BATTLE_FIN') {
        if (g.effectType === 'SERVER_ADD_ACTIVATED_BOND_BY_ALIVE_CHAR') {
          const maxN = deployed.length * (Number(g.bb?.count) || 1);
          const minN = Math.max(1, Math.ceil(maxN * 0.6));
          for (const b of targets) {
            addStack(expectedStacks, b, { min: minN, max: maxN, inBattleMin: minN, inBattleMax: maxN, source: `${unit.name}(存)+${minN}~${maxN}` });
          }
        } else if (g.effectType === 'SERVER_CONVERT_TEMP_BOND') {
          const n = Number(g.bb?.count) || 2;
          for (const b of (g.targetBonds ?? [])) conversions.push(`${unit.name}转化${b}临时层数+${n}`);
        } else if (g.effectType === 'SERVER_CONVERT_TEMP_BOND_BY_BOND_CHAR') {
          for (const b of (g.targetBonds ?? [])) {
            const cnt = boardUniqueByBond.get(b)?.size ?? 0;
            if (cnt > 0) conversions.push(`${unit.name}转化${b}临时层数+${cnt * (Number(g.bb?.count) || 1)}`);
          }
        }
      } else if (g.eventType === 'IN_BATTLE' && g.effectType === 'ADD_BOND') {
        const per = Number(g.bb?.bond_add_count) || 1;
        const rawCap = Number(g.bb?.max_add_count_per_battle) || per;
        const cap = Math.floor(rawCap * boostFactor);
        const minG = Math.min(per, cap);
        for (const b of targets) {
          addStack(expectedStacks, b, { min: minG, max: cap, inBattleMin: minG, inBattleMax: cap, source: `${unit.name}(战)+${minG}~${cap}` });
        }
      } else if (g.eventType === 'SERVER_REFRESH_SHOP' && g.effectType === 'SERVER_GAIN_BOND_LAYER_BY_REFRESH_CNT') {
        if (roundRefreshes >= (Number(g.bb?.refresh_cnt) || 1)) {
          const n = Number(g.bb?.layer) || 2;
          for (const b of targets) addStack(expectedStacks, b, { amount: n, onRefresh: n, source: `${unit.name}(刷)+${n}` });
        }
      }
    }
  };

  for (const u of deployed) evalUnitGarrisons(u, true);
  for (const u of bench) evalUnitGarrisons(u, false);

  // 4. 叠加策略（Band）带来的预计叠层（如华法琳：每个不同等阶 1 名随机干员所属盟约+2）
  const strategyNotes = [];
  if (state.strategy && catalog?.bands?.[state.strategy]) {
    const band = catalog.bands[state.strategy];
    for (const buff of band.buffs ?? []) {
      if (buff.key === 'prep_finish_char_bond_add_layer') {
        const tiers = new Set(deployed.map(u => u.tier));
        const bonus = tiers.size * (Number(buff.bb?.layer) || 2);
        if (bonus > 0) strategyNotes.push(`策略「${band.name}」预计随机叠加+${bonus}层(${tiers.size}种等阶)`);
      }
    }
  }

  // 5. 回填每个盟约的预计叠层和推演加成
  let totalExpectedMin = 0;
  let totalExpectedMax = 0;
  for (const [bName, gain] of Object.entries(expectedStacks)) {
    if (!bonds[bName]) continue;
    bonds[bName].expectedGain = gain;
    bonds[bName].projectedBonus = bonds[bName].active
      ? evalFormulaText(bonds[bName].formula, bonds[bName].currentStacks + gain.max)
      : '';
    totalExpectedMin += gain.min;
    totalExpectedMax += gain.max;
  }

  return {
    deployedCount: deployed.length,
    benchCount: bench.length,
    bonds,
    activeBonds: [...activeBonds],
    inactiveBonds: Object.values(bonds).filter(b => !b.active).map(b => b.name),
    totalExpectedMin,
    totalExpectedMax,
    conversions,
    strategyNotes
  };
}

/**
 * 为单个干员推荐合法且最优的棋盘站位（近战严格放地面，远程优先高台，兼顾身前一格/阿戈尔等位置特质）。
 */
export function suggestPlacementForOperator(opProfile, deployed = [], calibration = null) {
  const tiles = calibration?.boardTiles ?? [];
  if (!tiles.length || !opProfile) return null;
  const occupiedIds = new Set(deployed.map(u => u.tileId).filter(Boolean));
  const isOccupiedCoord = t => deployed.some(u => Number.isFinite(u.x) && Math.abs(u.x - t.x) < 48 && Math.abs(u.y - t.y) < 48);
  const freeTiles = tiles.filter(t => !occupiedIds.has(t.id) && !isOccupiedCoord(t));
  if (!freeTiles.length) return null;

  const isMelee = opProfile.position === 'MELEE' || opProfile.role === 'front';
  const primaryLane = isMelee ? 'front' : 'back';
  let candidates = freeTiles.filter(t => t.lane === primaryLane);
  // 卫戍协议规则：远程单位在高台全满时可降级站地面，近战严禁站高台
  if (!candidates.length && !isMelee) {
    candidates = freeTiles.filter(t => t.lane === 'front');
  }
  if (!candidates.length) return null;

  const gs = opProfile.garrisonsNormal ?? [];
  const wantsFrontAlly = gs.some(g => g.dir === 'front') || (opProfile.bonds ?? []).includes('阿戈尔');
  const wantsSameRow = gs.some(g => g.conditionKey === 'character_same_row');

  const scored = candidates.map(tile => {
    let score = Number(tile.priority) || 50;
    if (wantsFrontAlly) {
      const frontAlly = findFrontUnit({ x: tile.x, y: tile.y, facing: tile.facing }, deployed);
      if (frontAlly) score += 35;
    }
    if (wantsSameRow) {
      const sameRowCount = deployed.filter(u => Number.isFinite(u.y) && Math.abs(u.y - tile.y) <= 55).length;
      score += sameRowCount * 15;
    }
    return { tile, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0].tile;
  return {
    tileId: best.id,
    lane: best.lane,
    x: best.x,
    y: best.y,
    facing: best.facing || 'right',
    note: best.note || ''
  };
}

function addVirtualUnit(state, opProfile, { places = 0, calibration = null } = {}) {
  const deployed = (state.deployed ?? []).map(u => ({ ...u }));
  const bench = (state.bench ?? []).map(u => ({ ...u }));
  const sameInDeployed = deployed.filter(u => u.name === opProfile.name && !u.isGolden);
  const sameInBench = bench.filter(u => u.name === opProfile.name && !u.isGolden);
  const existingCopies = sameInDeployed.length + sameInBench.length;
  const triggersGolden = existingCopies >= 2;

  let recommendedTile = null;
  if (triggersGolden) {
    // 模拟三连精锐化：移除旧两张普通卡，在场上（优先原站位）合成为精锐化干员
    const keptTile = sameInDeployed[0] ?? null;
    const nextDeployed = deployed.filter(u => !(u.name === opProfile.name && !u.isGolden));
    const nextBench = bench.filter(u => !(u.name === opProfile.name && !u.isGolden));
    if (keptTile) {
      nextDeployed.push({ ...keptTile, isGolden: true });
    } else if (places > 0) {
      recommendedTile = suggestPlacementForOperator(opProfile, nextDeployed, calibration);
      nextDeployed.push({ name: opProfile.name, isGolden: true, ...(recommendedTile ?? {}) });
    } else {
      nextBench.push({ name: opProfile.name, isGolden: true });
    }
    return { nextState: { ...state, deployed: nextDeployed, bench: nextBench }, existingCopies, triggersGolden, recommendedTile };
  }

  if (places > 0) {
    recommendedTile = suggestPlacementForOperator(opProfile, deployed, calibration);
    deployed.push({ name: opProfile.name, isGolden: false, ...(recommendedTile ?? {}) });
  } else {
    bench.push({ name: opProfile.name, isGolden: false });
  }
  return { nextState: { ...state, deployed, bench }, existingCopies, triggersGolden, recommendedTile };
}

/**
 * 轻量本地推演器：一次性算出当前盘面、整备区摆法推荐、商店 4 张卡的「虚拟买+摆」盟约激活与叠层增量。
 */
export function simulateTurnOptions({
  state = {},
  shop = [],
  credits = 0,
  places = 0,
  calibration = null,
  catalog = null
}) {
  const t0 = Date.now();
  const baseline = evaluateBoard(state, catalog);
  const bannedCovenants = state.bannedCovenants ?? [];
  const shopLevel = Number(state.shopLevel) || 1;

  // 1. 推演整备区每个干员如果立刻部署上场的变化
  const benchPlans = (state.bench ?? []).map((unit, idx) => {
    const profile = resolveUnitProfile(unit, catalog);
    const tile = places > 0 ? suggestPlacementForOperator(profile, state.deployed ?? [], calibration) : null;
    if (!tile) {
      return {
        benchSlot: unit.benchSlot ?? (idx + 1),
        name: profile.name,
        role: profile.role,
        position: profile.position,
        recommendedTile: null,
        newlyActivated: [],
        stackDeltaMax: 0,
        reason: places <= 0 ? '场上可放置已满' : '无空闲合法地块'
      };
    }
    const nextState = {
      ...state,
      deployed: [...(state.deployed ?? []), { ...unit, ...tile }],
      bench: (state.bench ?? []).filter((_, i) => i !== idx)
    };
    const after = evaluateBoard(nextState, catalog);
    const newlyActivated = after.activeBonds.filter(b => !baseline.activeBonds.includes(b));
    const stackDeltaMax = after.totalExpectedMax - baseline.totalExpectedMax;
    return {
      benchSlot: unit.benchSlot ?? (idx + 1),
      name: profile.name,
      role: profile.role,
      position: profile.position,
      bonds: profile.bonds,
      recommendedTile: tile,
      newlyActivated,
      stackDeltaMax,
      afterExpectedMax: after.totalExpectedMax
    };
  });

  // 2. 推演商店每张卡「买(+摆)」的真实收益
  const shopPlans = shop.map(card => {
    const item = catalog?.items?.[card.name] ?? null;
    if (item) {
      const giveBond = item.giveBond;
      const bondActive = giveBond && baseline.activeBonds.includes(giveBond);
      return {
        slot: card.slot,
        name: card.name,
        kind: 'item',
        cost: card.cost,
        affordable: card.cost <= credits,
        desc: item.desc,
        giveBond,
        score: (bondActive ? 35 : 10) - card.cost * 2,
        summary: `装备(${card.cost}费)${giveBond ? `,联动【${giveBond}】` : ''}:${item.desc.slice(0, 36)}`
      };
    }

    const profile = resolveUnitProfile({ name: card.name, cost: card.cost, role: card.role, factions: card.factions }, catalog);
    const affordable = card.cost <= credits;
    const allBanned = isOperatorBannedByCovenants(profile.bonds, bannedCovenants);
    const onGain = estimateOnGainStacks(profile, { shopLevel });
    const onGainTotal = Object.values(onGain).reduce((s, n) => s + n, 0);

    const { nextState, existingCopies, triggersGolden, recommendedTile } = addVirtualUnit(state, profile, { places, calibration });
    const after = evaluateBoard(nextState, catalog);
    const newlyActivated = after.activeBonds.filter(b => !baseline.activeBonds.includes(b));
    const tierUpgraded = Object.values(after.bonds)
      .filter(b => b.activeTier > (baseline.bonds[b.name]?.activeTier ?? 0) && baseline.bonds[b.name]?.active)
      .map(b => `${b.name}(${b.activeTier})`);
    const stackDeltaMin = after.totalExpectedMin - baseline.totalExpectedMin;
    const stackDeltaMax = after.totalExpectedMax - baseline.totalExpectedMax;

    // 进度推进（虽未激活但朝核心/附加盟约靠拢）
    const progresses = profile.bonds
      .filter(b => !newlyActivated.includes(b) && !bannedCovenants.includes(b))
      .map(b => {
        const afterBond = after.bonds[b];
        if (!afterBond) return null;
        return afterBond.active ? `${b}(已开${afterBond.count}人)` : `${b}(${afterBond.count}/${afterBond.activeCount})`;
      })
      .filter(Boolean);

    const rawScore = (triggersGolden ? 85 : existingCopies === 1 ? 26 : 0)
      + newlyActivated.length * 48
      + tierUpgraded.length * 42
      + stackDeltaMax * 12 + onGainTotal * 8
      + profile.tier * 4
      + (places > 0 && profile.role === 'front' && (state.deployed ?? []).filter(u => resolveUnitProfile(u, catalog).role === 'front').length === 0 ? 32 : 0)
      - card.cost * 3;
    let score = rawScore;
    if (!affordable) score -= 50;
    if (allBanned) score -= 30;

    // 钱不够但想买的高价值干员：计算是否可「卖不需要的棋子筹钱购买」或「冻结商店留到下回合」
    let acquireHint = null;
    if (!affordable && !allBanned && (triggersGolden || newlyActivated.length > 0 || tierUpgraded.length > 0 || rawScore >= 42)) {
      const shortfall = Math.max(1, card.cost - credits);
      const sellPool = [];
      (state.bench ?? []).forEach((u, idx) => {
        if (!u?.name || u.name === profile.name) return;
        const up = resolveUnitProfile(u, catalog);
        const value = u.isGolden ? (up.goldenSellPrice ?? up.sellPrice * 2) : (up.sellPrice || 1);
        const sharedActive = (up.bonds ?? []).filter(b => baseline.activeBonds.includes(b)).length;
        sellPool.push({
          location: 'bench',
          benchSlot: u.benchSlot ?? (idx + 1),
          name: up.name,
          sellValue: value,
          priority: sharedActive * 20 + (u.isGolden ? 50 : 0) + up.tier * 3
        });
      });
      sellPool.sort((a, b) => a.priority - b.priority || b.sellValue - a.sellValue);
      const picked = [];
      let sum = 0;
      for (const item of sellPool) {
        if (picked.length >= 2 || sum >= shortfall) break;
        picked.push(item);
        sum += item.sellValue;
      }
      if (sum >= shortfall && picked.length > 0) {
        const desc = picked.map(p => `整备槽${p.benchSlot}「${p.name}」(+${p.sellValue}金)`).join('+');
        acquireHint = {
          mode: 'sell-to-buy',
          shortfall,
          sellCandidates: picked,
          text: `差${shortfall}金：可卖${desc}立刻买下，或冻结(freeze)留到下回合`
        };
      } else {
        acquireHint = {
          mode: 'freeze',
          shortfall,
          sellCandidates: [],
          text: `差${shortfall}金：建议冻结商店(freeze)留到下回合购买`
        };
      }
    }

    return {
      slot: card.slot,
      name: profile.name,
      kind: 'operator',
      cost: card.cost,
      tier: profile.tier,
      role: profile.role,
      position: profile.position,
      bonds: profile.bonds,
      affordable,
      allBanned,
      existingCopies,
      triggersGolden,
      newlyActivated,
      tierUpgraded,
      onGain,
      onGainTotal,
      stackDeltaMin,
      stackDeltaMax,
      progresses,
      recommendedTile,
      acquireHint,
      traitDesc: (profile.garrisonsNormal?.[0]?.desc || profile.prtsTrait1 || '').slice(0, 60),
      score
    };
  }).sort((a, b) => b.score - a.score);

  return {
    baseline,
    benchPlans,
    shopPlans,
    elapsedMs: Date.now() - t0
  };
}

/**
 * 生成紧凑的中文推演简报直接喂给大模型，消除心算幻觉并提速决策。
 */
export function formatSimulatorBrief(sim) {
  if (!sim) return '';
  const { baseline, benchPlans, shopPlans } = sim;
  const lines = [];
  lines.push(`【本地计算器实时推演（耗时${sim.elapsedMs}ms · 已按实际盘面精确校验）】`);

  const activeList = Object.values(baseline.bonds).filter(b => b.active);
  const inactiveList = Object.values(baseline.bonds).filter(b => !b.active);
  if (activeList.length) {
    lines.push('已激活盟约：' + activeList.map(b => {
      const gain = b.expectedGain.max > 0
        ? `,本回合预计+${b.expectedGain.min === b.expectedGain.max ? b.expectedGain.max : `${b.expectedGain.min}~${b.expectedGain.max}`}层`
        : '';
      const bonus = b.currentBonus ? `,加成${b.currentBonus}${b.projectedBonus && b.projectedBonus !== b.currentBonus ? `→${b.projectedBonus}` : ''}` : '';
      return `${b.name}(${b.count}人,已开${b.activeTier}档${b.nextThreshold ? `,差${b.missing}人开${b.nextThreshold}档` : ''}${gain}${bonus})`;
    }).join('；'));
  } else {
    lines.push('已激活盟约：无（注意：未激活盟约的“使已激活盟约层数+N”特质本回合不会触发！）');
  }
  if (inactiveList.length) {
    lines.push('未激活盟约：' + inactiveList.map(b => `${b.name}(${b.count}/${b.activeCount}人,差${b.missing}人)`).join('、'));
  }
  if (baseline.totalExpectedMax > 0 || baseline.conversions.length || baseline.strategyNotes.length) {
    const parts = [];
    if (baseline.totalExpectedMax > 0) {
      parts.push(`总预计叠层+${baseline.totalExpectedMin === baseline.totalExpectedMax ? baseline.totalExpectedMax : `${baseline.totalExpectedMin}~${baseline.totalExpectedMax}`}`);
    }
    if (baseline.conversions.length) parts.push(baseline.conversions.join('；'));
    if (baseline.strategyNotes.length) parts.push(baseline.strategyNotes.join('；'));
    lines.push(`本回合叠层预测：${parts.join(' | ')}`);
  }

  if (benchPlans.length) {
    lines.push('整备区推荐摆位：' + benchPlans.map(p => {
      if (!p.recommendedTile) return `槽${p.benchSlot}「${p.name}」(${p.reason})`;
      const fx = [
        p.newlyActivated.length ? `激活【${p.newlyActivated.join('/')}】` : '',
        p.stackDeltaMax > 0 ? `叠层+${p.stackDeltaMax}/回合` : ''
      ].filter(Boolean).join(',');
      return `槽${p.benchSlot}「${p.name}」(${p.position === 'MELEE' ? '近战→地面' : '远程→高台'})→${p.recommendedTile.tileId}(${p.recommendedTile.x},${p.recommendedTile.y},朝${p.recommendedTile.facing})${fx ? `[${fx}]` : ''}`;
    }).join(' | '));
  }

  if (shopPlans.length) {
    lines.push('商店买+摆收益排序（从高到低）：');
    for (const sp of shopPlans) {
      if (sp.kind === 'item') {
        lines.push(`- 槽${sp.slot}「${sp.name}」${sp.affordable ? '' : '[资金不足]'} ${sp.summary}`);
        continue;
      }
      const tags = [];
      if (!sp.affordable) tags.push('资金不足');
      if (sp.triggersGolden) tags.push('★三连精锐化!');
      else if (sp.existingCopies === 1) tags.push('凑2/3对子');
      if (sp.newlyActivated.length) tags.push(`激活【${sp.newlyActivated.join('/')}】`);
      if (sp.tierUpgraded.length) tags.push(`升档【${sp.tierUpgraded.join('/')}】`);
      if (sp.stackDeltaMax > 0) tags.push(`每回合叠层+${sp.stackDeltaMin === sp.stackDeltaMax ? sp.stackDeltaMax : `${sp.stackDeltaMin}~${sp.stackDeltaMax}`}`);
      if (sp.onGainTotal > 0) tags.push(`获得即叠+${Object.entries(sp.onGain).map(([k, v]) => `${k}${v}`).join('/')}`);
      if (!sp.newlyActivated.length && sp.progresses.length) tags.push(`进度:${sp.progresses.join('/')}`);
      if (sp.recommendedTile) tags.push(`推荐位:${sp.recommendedTile.tileId}(${sp.recommendedTile.x},${sp.recommendedTile.y},朝${sp.recommendedTile.facing})`);
      if (sp.acquireHint?.text) tags.push(`【${sp.acquireHint.text}】`);
      lines.push(`- 槽${sp.slot}「${sp.name}」(${sp.cost}费,${sp.position === 'MELEE' ? '近战' : '远程'},${sp.bonds.join('/') || '无盟约'}) => ${tags.join(' | ') || '普通补强'}`);
    }
  }
  return lines.join('\n');
}
