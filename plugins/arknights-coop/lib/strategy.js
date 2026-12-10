import { getDeploymentLayout } from './calibration.js';
import { canPrepare } from './practice-rules.js';

const ACTION_RESERVE_MS = 3400;
const READY_RESERVE_MS = 900;
const heldCount = entry => (entry?.initial ?? 0) + (entry?.elite ?? 0);

export function createMatchTracker() {
  const owned = new Map();
  const benchQueue = [];
  const deployedTileIds = new Set();
  const placements = new Map();
  const refreshesByRound = new Map();
  const upgradesByRound = new Map();
  const detailNotes = new Map();
  const actions = [];

  function countRole(role) {
    let total = 0;
    for (const entry of owned.values()) {
      if (entry.operator.role === role) total += heldCount(entry);
    }
    return total;
  }

  function factionCounts() {
    const map = new Map();
    for (const entry of owned.values()) {
      for (const faction of entry.operator.factions ?? []) {
        map.set(faction, (map.get(faction) ?? 0) + 1);
      }
    }
    return map;
  }

  function recordBuy(card, round) {
    if (card.maybeItem) {
      actions.push({ round, type: 'equipment', id: card.id, name: card.name, cost: card.cost });
      return { promoted: false };
    }
    const entry = owned.get(card.id) ?? { operator: card, initial: 0, elite: 0 };
    entry.operator = { ...card, factions: [...new Set([...(entry.operator.factions ?? []), ...(card.factions ?? [])])] };
    const promoted = !card.elite && entry.initial === 2;
    if (promoted) {
      // 场上若有普通同名干员，保留首位并晋升为精锐，撤掉第二名普通同名干员；若都在整备区，则合成到整备区。
      let upgradedOnBoard = false;
      for (const [tid, placed] of [...placements.entries()]) {
        if (placed.id === card.id && !placed.elite) {
          if (!upgradedOnBoard) {
            placements.set(tid, { ...placed, elite: true, factions: entry.operator.factions ?? placed.factions ?? [] });
            upgradedOnBoard = true;
          } else {
            placements.delete(tid);
            deployedTileIds.delete(tid);
          }
        }
      }
      let benchMaterials = 0;
      for (let i = benchQueue.length - 1; i >= 0; i--) {
        if (benchQueue[i].id === card.id && !benchQueue[i].elite) {
          benchQueue.splice(i, 1);
          benchMaterials++;
        }
      }
      if (!upgradedOnBoard && benchMaterials >= 2) benchQueue.push({ ...entry.operator, elite: true });
      entry.initial = 0;
      entry.elite++;
    } else {
      if (card.elite) entry.elite++;
      else entry.initial++;
      benchQueue.push({ ...entry.operator, elite: Boolean(card.elite) });
    }
    owned.set(card.id, entry);
    actions.push({ round, type: card.free ? 'free-recruit' : 'buy', id: card.id, name: card.name, cost: card.cost, promoted });
    return { promoted };
  }

  function recordDetail(id, detailText) {
    if (!id || !detailText) return;
    detailNotes.set(id, String(detailText).slice(0, 180));
  }

  function recordDeploy({ operator, tileId, benchSlot, facing = 'right', round }) {
    deployedTileIds.add(tileId);
    const idx = benchQueue.findIndex(item => item.id === operator?.id || (operator?.name && item.name === operator.name));
    const removed = idx >= 0 ? benchQueue.splice(idx, 1)[0] : (benchQueue.length > 0 ? benchQueue.shift() : null);
    const unit = operator ?? removed ?? { id: 'unknown', name: '未知干员', role: 'front' };
    const existing = owned.get(unit.id);
    placements.set(tileId, {
      tileId,
      id: unit.id ?? removed?.id ?? 'unknown',
      name: unit.name ?? removed?.name ?? '未知干员',
      role: unit.role ?? removed?.role ?? existing?.operator?.role ?? 'front',
      position: unit.position ?? removed?.position ?? existing?.operator?.position ?? '',
      elite: Boolean(unit.elite ?? removed?.elite),
      factions: [...new Set([...(unit.factions ?? []), ...(removed?.factions ?? []), ...(existing?.operator?.factions ?? [])])],
      facing: facing || 'right'
    });
    actions.push({ round, type: 'deploy', id: unit.id ?? 'unknown', name: unit.name ?? '', tileId, benchSlot, facing });
  }

  function syncBoardTile({ tileId, operator = null, facing = 'right' } = {}) {
    if (!tileId) return;
    deployedTileIds.add(tileId);
    const existing = placements.get(tileId);
    if (!operator) {
      if (!existing) {
        placements.set(tileId, {
          tileId,
          id: `board_${tileId}`,
          name: '在场干员',
          role: 'front',
          position: '',
          elite: false,
          factions: [],
          facing: facing || 'right',
          unknownTileUnit: true
        });
      }
      return;
    }
    const id = operator.id || `op_${operator.name}`;
    const mergedFactions = [...new Set([...(operator.factions ?? []), ...(existing?.factions ?? [])])];
    placements.set(tileId, {
      tileId,
      id,
      name: operator.name,
      role: operator.role || existing?.role || 'front',
      position: operator.position || existing?.position || '',
      elite: Boolean(operator.elite ?? existing?.elite),
      factions: mergedFactions,
      facing: facing || existing?.facing || 'right',
      unknownTileUnit: false
    });
    if (!owned.has(id)) {
      owned.set(id, {
        operator: { ...operator, id, factions: mergedFactions },
        initial: operator.elite ? 0 : 1,
        elite: operator.elite ? 1 : 0
      });
    }
  }

  function removePlacement(tileId) {
    if (!tileId) return;
    placements.delete(tileId);
    deployedTileIds.delete(tileId);
  }

  function recordSell({ id = null, name = null, benchSlot = null, tileId = null, round = null } = {}) {
    let removed = null;
    if (tileId && placements.has(tileId)) {
      removed = placements.get(tileId);
      placements.delete(tileId);
      deployedTileIds.delete(tileId);
    } else {
      let idx = -1;
      if (id) idx = benchQueue.findIndex(u => u.id === id);
      if (idx < 0 && name) idx = benchQueue.findIndex(u => u.name === name);
      if (idx < 0 && Number.isInteger(benchSlot) && benchSlot >= 1 && benchSlot <= benchQueue.length) idx = benchSlot - 1;
      if (idx >= 0) removed = benchQueue.splice(idx, 1)[0];
    }
    const targetId = removed?.id ?? id;
    const entry = targetId ? owned.get(targetId) : [...owned.values()].find(e => name && e.operator.name === name);
    if (entry) {
      if (removed?.elite && entry.elite > 0) entry.elite--;
      else if (entry.initial > 0) entry.initial--;
      else if (entry.elite > 0) entry.elite--;
      if (heldCount(entry) <= 0) owned.delete(entry.operator.id);
    }
    actions.push({ round, type: 'sell', id: targetId ?? 'unknown', name: removed?.name ?? name ?? '', benchSlot, tileId });
    return removed;
  }

  function recordRefresh(round) {
    refreshesByRound.set(round, (refreshesByRound.get(round) ?? 0) + 1);
    actions.push({ round, type: 'refresh' });
  }

  function recordUpgrade(round, cost) {
    upgradesByRound.set(round, (upgradesByRound.get(round) ?? 0) + 1);
    actions.push({ round, type: 'upgrade', cost });
  }

  return {
    ownedCount: id => heldCount(owned.get(id)),
    initialCount: id => owned.get(id)?.initial ?? 0,
    eliteCount: id => owned.get(id)?.elite ?? 0,
    frontCount: () => countRole('front'),
    damageCount: () => countRole('damage'),
    supportCount: () => countRole('support'),
    totalOwned: () => [...owned.values()].reduce((sum, item) => sum + heldCount(item), 0),
    totalUpgrades: () => [...upgradesByRound.values()].reduce((sum, n) => sum + n, 0),
    factionCounts,
    getDetail: id => detailNotes.get(id) ?? '',
    detailEntries: () => [...detailNotes.entries()],
    nextBenchUnit: () => benchQueue[0] ?? null,
    benchUnitsList: () => benchQueue.map((u, idx) => ({ ...u, benchSlot: idx + 1 })),
    pendingBenchCount: () => benchQueue.length,
    isTileUsed: tileId => deployedTileIds.has(tileId),
    markTileOccupied: tileId => deployedTileIds.add(tileId),
    refreshesInRound: round => refreshesByRound.get(round) ?? 0,
    upgradesInRound: round => upgradesByRound.get(round) ?? 0,
    recordBuy,
    clearHeld() {
      owned.clear();
      benchQueue.length = 0;
      placements.clear();
      deployedTileIds.clear();
    },
    recordDetail,
    recordDeploy,
    syncBoardTile,
    removePlacement,
    recordSell,
    recordRefresh,
    recordUpgrade,
    snapshot() {
      return {
        owned: [...owned.values()].map(e => ({
          id: e.operator.id, name: e.operator.name, count: heldCount(e), initial: e.initial, elite: e.elite, factions: e.operator.factions ?? []
        })),
        placements: [...placements.values()].map(p => ({ ...p })),
        bench: benchQueue.map((u, idx) => ({
          benchSlot: idx + 1,
          id: u.id,
          name: u.name,
          role: u.role || '',
          position: u.position || '',
          elite: Boolean(u.elite),
          factions: u.factions ?? []
        })),
        pendingBench: benchQueue.length,
        deployedTiles: [...deployedTileIds],
        factions: Object.fromEntries(factionCounts()),
        totalUpgrades: [...upgradesByRound.values()].reduce((sum, n) => sum + n, 0),
        totalActions: actions.length
      };
    }
  };
}

export function promotionRewardTier(shopLevel) {
  return Number.isInteger(shopLevel) && shopLevel >= 1 && shopLevel <= 6 ? Math.min(6, shopLevel + 1) : null;
}

export function promotionNote(card, tracker, shopLevel) {
  const copies = tracker.initialCount(card.id);
  const elite = tracker.eliteCount(card.id);
  const tier = promotionRewardTier(shopLevel);
  const promotion = !card.elite && copies === 2 ? `，此张预计合成精锐并解锁三选一免费招募${tier ? `（${tier}阶）` : ''}` : '';
  return `已有${copies}初始/${elite}精锐${promotion}`;
}

export function scoreShopCard(card, { round, places, tracker }) {
  const tier = card.tier ?? Math.max(1, Math.min(6, card.cost ?? 1));
  let score = (card.power ?? 55) + (tier - 1) * 5 - (card.cost ?? 1) * 2;
  const copies = card.elite ? 0 : tracker.initialCount(card.id);
  if (copies === 2) score += 54;
  else if (copies === 1) score += round < 8 ? 14 : 5;

  const factions = tracker.factionCounts();
  let synergy = 0;
  for (const faction of card.factions ?? []) {
    const count = factions.get(faction) ?? 0;
    if (count > 0) synergy += Math.min(12, count * 6);
  }
  score += Math.min(20, synergy);

  const frontCount = tracker.frontCount();
  const supportCount = tracker.supportCount();
  if (round <= 3 && frontCount < 2 && card.role === 'front') score += 30;
  else if (frontCount < 3 && card.role === 'front') score += 14;
  if (places === 8 && card.role === 'front') score += 24;
  if (supportCount >= 2 && card.role === 'support') score -= 18;
  return score;
}

const FACE_DRAG_PX = 220;

export function facePointFor(tile, distance = FACE_DRAG_PX) {
  const facing = tile?.facing ?? 'right';
  const dx = facing === 'right' ? distance : facing === 'left' ? -distance : 0;
  const dy = facing === 'down' ? distance : facing === 'up' ? -distance : 0;
  return {
    x: Math.max(20, Math.min(1900, Math.round(tile.x + dx))),
    y: Math.max(20, Math.min(1060, Math.round(tile.y + dy)))
  };
}

export function hasExpressMap(calibration) {
  return Boolean(calibration?.boardTiles?.some(tile => tile.id === 'g_choke_2' && tile.x === 705 && tile.y === 650));
}

export function hasLowerOpening(round, calibration) {
  return Number.isInteger(round) && round >= 1 && round <= 3 && hasExpressMap(calibration);
}

export function canDeployOn(tile, unit, mode) {
  if (tile.deployable === false) return false;
  if (tile.meleeOnly) return unit.role === 'front';
  if (unit.role === 'front') return tile.lane === 'front';
  return tile.lane === 'back' || (tile.lane === 'front' && ['express', 'alliance'].includes(mode));
}

const EXPOSED_RED_GATE_TILES = new Set(['g_right_bot', 'g_right_mid', 'g_right_top', 'g_open_right', 'g_wall_right']);

export function deploymentPriority(tile, unit, lowerOpening, expressMap = false) {
  const isRanged = unit.role !== 'front';
  let normal = (tile.priority ?? 50) - (tile.blocksGround ? 25 : 0);
  if (isRanged) {
    // 远程/输出/辅助干员严格优先站高台，绝不主动站红门前排挨打；仅当高台全满时才降级到安全后排地面
    if (tile.lane === 'back') normal += 120;
    else {
      normal -= 80;
      if (EXPOSED_RED_GATE_TILES.has(tile.id)) normal -= 60;
    }
  }
  if (!lowerOpening) return normal;
  if (unit.name === '摆渡人' && tile.id === 'g_choke_1') return 350;
  if (unit.name === '摆渡人' && tile.id === 'g_mid_1') return 325;
  if (unit.name === '角峰' && tile.id === 'g_choke_2') return 350;
  if (isRanged) {
    if (['b_left_bot', 'b_left_mid', 'b_left_top', 'g_choke_2', 'g_choke_1'].includes(tile.id)) return normal + 100;
    return normal;
  }
  if (['g_choke_1', 'g_choke_2', 'g_right_bot'].includes(tile.id)) return normal + 100;
  return normal;
}

export function pickDeployTarget(unit, calibration, tracker, preferredBenchSlotNumber = null, skippedTiles = null, round = null, mode = calibration?.mode, shopOpen = false) {
  const layout = getDeploymentLayout(calibration, shopOpen);
  if (!layout?.benchSlots?.length || !layout?.boardTiles?.length) return null;
  const pool = layout.boardTiles.filter(tile =>
    canDeployOn(tile, unit, mode) && !tracker.isTileUsed(tile.id) && !skippedTiles?.has(tile.id));
  if (!pool.length) return null;
  // 远程干员在展开商店时如果展开视图没有高台，而收起商店后存在空闲高台，则先收起商店上高台，严禁把远程丢到红门前排
  if (shopOpen && unit.role !== 'front' && !pool.some(t => t.lane === 'back')) {
    const closedHasBack = (calibration?.boardTiles ?? []).some(t =>
      t.lane === 'back' && canDeployOn(t, unit, mode) && !tracker.isTileUsed(t.id) && !skippedTiles?.has(t.id));
    if (closedHasBack) return null;
  }
  const lowerOpening = hasLowerOpening(round, calibration);
  const expressMap = mode === 'express' && hasExpressMap(calibration);
  pool.sort((a, b) => deploymentPriority(b, unit, lowerOpening, expressMap) - deploymentPriority(a, unit, lowerOpening, expressMap) || a.id.localeCompare(b.id));
  const sortedBench = [...layout.benchSlots].sort((a, b) => a.slot - b.slot);
  const benchSlot = preferredBenchSlotNumber != null
    ? (sortedBench.find(s => s.slot === preferredBenchSlotNumber) ?? sortedBench[0])
    : sortedBench[0];
  return { benchSlot, tile: pool[0] };
}

export function findWantedUnaffordableCard(view, tracker) {
  if (!view?.open || view.freeRecruit || !Number.isInteger(view.credits)) return null;
  const candidates = (view.shop ?? [])
    .filter(card => !card.maybeItem && Number.isInteger(card.cost) && card.cost > view.credits)
    .map(card => {
      const copies = card.elite ? 0 : tracker.initialCount(card.id);
      const triggersGolden = copies === 2;
      const score = scoreShopCard(card, { round: view.round, places: view.places, tracker });
      return { card, score, triggersGolden, shortfall: card.cost - view.credits };
    })
    .filter(item => item.triggersGolden || item.score >= 74)
    .sort((a, b) => Number(b.triggersGolden) - Number(a.triggersGolden) || b.score - a.score || a.shortfall - b.shortfall);
  return candidates[0] ?? null;
}

export function findSellableBenchTarget(view, tracker, benchUnits, targetCard, shortfall, calibration) {
  if (!calibration || shortfall <= 0) return null;
  const layout = getDeploymentLayout(calibration, view.open);
  const visibleSlots = Array.isArray(view.occupiedBenchSlots) ? view.occupiedBenchSlots : [];
  const sellDrop = calibration?.buttons?.sellDrop ?? { x: 1760, y: 860 };
  const factions = tracker.factionCounts();
  const candidates = [];
  for (const slotNum of visibleSlots) {
    const slotObj = layout?.benchSlots?.find(s => s.slot === slotNum);
    if (!slotObj) continue;
    const unit = benchUnits?.get?.(slotNum) ?? null;
    if (!unit || unit.id === targetCard.id || unit.name === targetCard.name || unit.elite) continue;
    // 绝不卖掉正在凑三连的对子（已有 2 张同名）或本回合唯一前排
    if (tracker.initialCount(unit.id) >= 2) continue;
    if (unit.role === 'front' && tracker.frontCount() <= 1) continue;
    const tier = Number(unit.tier ?? unit.cost) || 1;
    const sellValue = Math.max(1, Math.floor(tier / 2));
    if (sellValue < shortfall) continue;
    const maxBondCount = Math.max(0, ...(unit.factions ?? []).map(f => factions.get(f) ?? 0));
    candidates.push({
      benchSlot: slotObj,
      operator: unit,
      sellValue,
      priority: maxBondCount * 10 + tier,
      from: { x: slotObj.x, y: slotObj.y },
      to: sellDrop
    });
  }
  candidates.sort((a, b) => a.priority - b.priority || b.sellValue - a.sellValue);
  return candidates[0] ?? null;
}

export function planSpendRemainingCredits(view, { allowRefresh = true, allowUpgrade = true, remainingMs = Infinity, shopFrozen = false } = {}) {
  if (view?.phase !== 'rest' || view.freeRecruit || !Number.isInteger(view.credits) || view.credits <= 0 || remainingMs <= 1800) return null;
  const affordable = cost => Number.isInteger(cost) && cost > 0 && cost <= view.credits;
  const buyTime = remainingMs > 4000;
  if (view.confirmation) {
    const card = view.confirmation;
    return buyTime && affordable(card.cost) ? { type: 'confirm-buy', card, point: card.point } : null;
  }
  if (view.detailOpen) return null;
  if (!view.open) {
    if (shopFrozen) return null;
    return view.toggleShopPoint && remainingMs > 3000
      ? { type: 'toggle-shop', targetOpen: true, point: view.toggleShopPoint } : null;
  }

  const upgrade = allowUpgrade && view.shopLevel !== 6 && view.upgradePoint && affordable(view.upgradeCost)
    ? { type: 'upgrade', cost: view.upgradeCost, point: view.upgradePoint } : null;
  // 商店已冻结时绝对不要刷新冲掉冻结干员，但可以顺手买下商店里买得起的其他卡或升本（把会作废的本回合金币存成价值）
  const refresh = !shopFrozen && allowRefresh && view.refreshPoint && affordable(view.refreshCost)
    ? { type: 'refresh', cost: view.refreshCost, point: view.refreshPoint } : null;
  const bestBuy = buyTime ? (view.shop ?? []).filter(card => affordable(card.cost))
    .sort((a, b) => b.cost - a.cost || Number(!!a.maybeItem) - Number(!!b.maybeItem) || a.slot - b.slot)[0] : null;
  if (bestBuy?.cost === view.credits) return { type: 'buy', card: bestBuy };
  if (upgrade?.cost === view.credits) return upgrade;
  if (refresh?.cost === view.credits) return refresh;
  // Re-read the actual price and balance after each purchase, upgrade or refresh.
  if (refresh) return refresh;
  if (bestBuy) return { type: 'buy', card: bestBuy };
  if (upgrade) return upgrade;
  if (!shopFrozen && allowRefresh && view.refreshPoint && view.refreshCost === 0 && remainingMs > 4000) {
    return { type: 'refresh', cost: 0, point: view.refreshPoint };
  }
  return null;
}

/**
 * 结合当前实机休整画面、已记录阵容和剩余时间，产出唯一可确认的下一步操作。
 */
export function planRestAction(view, tracker, {
  now = Date.now(),
  deadline = null,
  calibration = null,
  benchUnits = null,
  allowRefresh = true,
  allowUpgrade = true,
  allowDeploy = true,
  allowFreeze = true,
  allowSell = true,
  shopFrozen = false,
  skippedTiles = null,
  readyEarly = false,
  maxRefreshesPerRound = 2
} = {}) {
  if (!view) return null;

  if (view.phase === 'strategy' || view.phase === 'draft') {
    const choice = view.options?.[0] ?? null;
    if (!choice) return null;
    return {
      type: 'choose-overlay',
      phase: view.phase,
      option: choice,
      confirmPoint: view.confirmPoint ?? null
    };
  }

  if (view.phase !== 'rest') return null;

  const remainingMs = deadline === null ? 60_000 : deadline - now;
  if (remainingMs <= READY_RESERVE_MS) return null;

  if (view.freeRecruit) {
    if (remainingMs <= ACTION_RESERVE_MS) return null;
    if (view.confirmation?.free) return { type: 'confirm-buy', card: view.confirmation, point: view.confirmation.point };
    const score = card => scoreShopCard(card, { round: view.round, places: view.places, tracker });
    const card = view.shop.filter(item => item.free).sort((a, b) => score(b) - score(a) || a.slot - b.slot)[0];
    return card ? { type: 'buy', card } : null;
  }

  const canOperate = remainingMs > ACTION_RESERVE_MS;
  if (!canOperate) {
    return canPrepare(view, { allowUnspent: shopFrozen })
      ? { type: 'ready', point: view.readyPoint, allowUnspent: shopFrozen }
      : planSpendRemainingCredits(view, { allowRefresh, allowUpgrade, remainingMs, shopFrozen });
  }

  // 1. 已有待确认购买弹窗时，优先收口当前购买（若资金足够）
  if (view.confirmation && Number.isInteger(view.confirmation.cost) && view.credits !== null && view.confirmation.cost <= view.credits) {
    return { type: 'confirm-buy', card: view.confirmation, point: view.confirmation.point };
  }

  // 2. 若已标定整备区与棋盘且还有待部署单位与空位，优先上场
  //    优先使用实机点开整备槽核实过的真实干员身份（benchUnits），杜绝把高台和前排搞反
  const visualBenchSlot = Array.isArray(view.occupiedBenchSlots) ? (view.occupiedBenchSlots[0] ?? null) : null;
  const openLayout = view.open && Boolean(calibration?.openShop);
  const benchHidden = openLayout && Array.isArray(view.occupiedBenchSlots) && visualBenchSlot === null;
  const hasBenchUnit = visualBenchSlot !== null || tracker.pendingBenchCount() > 0;
  if (allowDeploy && view.places > 0 && hasBenchUnit && calibration) {
    const unit = (visualBenchSlot != null ? benchUnits?.get?.(visualBenchSlot) : null)
      ?? tracker.nextBenchUnit()
      ?? { id: `bench_${visualBenchSlot}`, name: `整备槽${visualBenchSlot}`, role: 'front' };
    const target = benchHidden ? null : pickDeployTarget(unit, calibration, tracker, visualBenchSlot, skippedTiles, view.round, view.mode, view.open);
    if (target) {
      if (view.open && !openLayout && calibration.collapseShopBeforeDeploy && view.toggleShopPoint) {
        return { type: 'toggle-shop', targetOpen: false, point: view.toggleShopPoint };
      }
      if (!view.open || openLayout || !calibration.collapseShopBeforeDeploy) {
        return {
          type: 'deploy',
          operator: unit,
          benchSlot: target.benchSlot,
          tile: target.tile,
          facing: target.tile.facing ?? 'right',
          from: { x: target.benchSlot.x, y: target.benchSlot.y },
          to: { x: target.tile.x, y: target.tile.y },
          face: facePointFor(target.tile)
        };
      }
    } else if (openLayout && calibration.collapseShopBeforeDeploy && view.toggleShopPoint
      && pickDeployTarget(unit, calibration, tracker, visualBenchSlot, skippedTiles, view.round, view.mode)) {
      return { type: 'toggle-shop', targetOpen: false, point: view.toggleShopPoint };
    }
  }

  // 3. 商店收起且仍有可花资金时先展开商店（若本回合已冻结商店，则不再展开浪费时间）
  if (!view.open) {
    if (!shopFrozen && view.toggleShopPoint && (view.credits === null || view.credits > 0)) {
      return { type: 'toggle-shop', targetOpen: true, point: view.toggleShopPoint };
    }
    return readyEarly && canPrepare(view, { allowUnspent: shopFrozen })
      ? { type: 'ready', point: view.readyPoint, allowUnspent: shopFrozen } : null;
  }

  if (view.credits === null) return null;

  const frontHealthy = tracker.frontCount() >= (view.round <= 2 ? 1 : 2);
  const affordable = view.shop
    .filter(card => Number.isInteger(card.cost) && card.cost > 0 && card.cost <= view.credits && !card.maybeItem)
    .map(card => ({ card, score: scoreShopCard(card, { round: view.round, places: view.places, tracker }) }))
    .sort((a, b) => b.score - a.score || a.card.cost - b.card.cost || a.card.slot - b.card.slot);
  const finishingCopy = affordable.find(({ card }) => !card.elite && tracker.initialCount(card.id) === 2)?.card;
  const needReinforcements = view.places > tracker.pendingBenchCount() && affordable.length > 0;

  // 4. 升级调度中心（升本）：第 2 回合起前排稳固且资金充裕时允许连续点经验升本
  const canUpgrade = allowUpgrade && view.shopLevel !== 6 && Number.isInteger(view.upgradeCost) && view.upgradePoint
    && view.credits >= view.upgradeCost && tracker.upgradesInRound(view.round) < 3;
  if (canUpgrade && view.upgradeCost === 0) {
    return { type: 'upgrade', cost: 0, point: view.upgradePoint };
  }
  if (canUpgrade && view.round >= 2 && frontHealthy && (!needReinforcements || finishingCopy)
    && (!finishingCopy || (view.credits >= view.upgradeCost + finishingCopy.cost && remainingMs > 12_000))) {
    return { type: 'upgrade', cost: view.upgradeCost, point: view.upgradePoint };
  }

  // 5. 从当前商店挑选最高分可买干员（规则兜底跳过疑似装备卡，除非模型显式选择）
  const top = affordable[0];
  if (top) {
    const mustBuyOpening = view.round === 1 && view.places === 8 && top.card.role === 'front';
    const minScore = view.places > 0 ? 50 : 68;
    if (mustBuyOpening || top.score >= minScore) {
      return { type: 'buy', card: top.card, score: top.score };
    }
  }

  // 5.5 若商店里有想买但当前买不起的高价值干员：优先卖掉不需要的整备棋子凑钱，否则冻结商店留到下回合
  const wanted = findWantedUnaffordableCard(view, tracker);
  if (wanted) {
    if (allowSell) {
      const sellTarget = findSellableBenchTarget(view, tracker, benchUnits, wanted.card, wanted.shortfall, calibration);
      if (sellTarget) {
        return {
          type: 'sell',
          operator: sellTarget.operator,
          benchSlot: sellTarget.benchSlot,
          from: sellTarget.from,
          to: sellTarget.to,
          forCard: wanted.card
        };
      }
    }
    if (allowFreeze && !shopFrozen && view.freezePoint) {
      return { type: 'freeze', point: view.freezePoint, card: wanted.card };
    }
  }

  // 6. 商店已冻结时不再刷新：若手里还有花不完的余钱，优先升本或随便买一张商店里买得起的卡存成经济价值，否则带余钱直接准备
  if (canUpgrade) return { type: 'upgrade', cost: view.upgradeCost, point: view.upgradePoint };
  if (shopFrozen) {
    if (affordable.length > 0 && tracker.pendingBenchCount() < 9) {
      const bankCard = [...affordable].sort((a, b) => b.card.cost - a.card.cost || b.score - a.score)[0];
      if (bankCard) return { type: 'buy', card: bankCard.card, score: bankCard.score };
    }
    return readyEarly && canPrepare(view, { allowUnspent: true })
      ? { type: 'ready', point: view.readyPoint, allowUnspent: true }
      : null;
  }

  const refreshes = tracker.refreshesInRound(view.round);
  const refreshCap = view.round >= 7 ? maxRefreshesPerRound + 1 : maxRefreshesPerRound;
  if (allowRefresh && Number.isInteger(view.refreshCost) && view.refreshPoint && refreshes < refreshCap
    && view.credits > 0 && view.credits >= view.refreshCost) {
    return { type: 'refresh', cost: view.refreshCost, point: view.refreshPoint };
  }

  // 7. 常规刷新或升级次数用完后，尽量消费余钱；确认可准备时进入战斗。
  const spend = planSpendRemainingCredits(view, { allowRefresh, allowUpgrade, remainingMs, shopFrozen });
  if (spend) return spend;
  if (readyEarly && canPrepare(view, { allowUnspent: shopFrozen })) {
    return { type: 'ready', point: view.readyPoint, allowUnspent: shopFrozen };
  }
  return null;
}
