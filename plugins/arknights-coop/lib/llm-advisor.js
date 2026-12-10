import { appendTrajectory } from './game-memory.js';
import { canDeployOn, deploymentPriority, facePointFor, hasExpressMap, hasLowerOpening, pickDeployTarget, promotionNote, promotionRewardTier, scoreShopCard } from './strategy.js';
import { getDeploymentLayout } from './calibration.js';
import { canPrepare } from './practice-rules.js';
import { formatCovenantHud, formatOperatorTraits, formatSynergyProgress, STRONGHOLD_KNOWLEDGE_PROMPT } from './stronghold-knowledge.js';

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:8790/v1';
const DEFAULT_MODEL = 'DeepSeek-Flash';
const DEFAULT_TIMEOUT_MS = 18_000;
const MIN_REMAINING_FOR_LLM_MS = 7500;
const EXPRESS_MODEL_BUDGET_MS = 8500;

const SYSTEM_GUIDE = `你是《明日方舟》「卫戍协议」实时决策器。只能从【合法候选动作】选 1 个 actionId，快速果断输出，不要长篇推理。
${STRONGHOLD_KNOWLEDGE_PROMPT}
优先补当前最容易漏怪的一路。阵容稳定时，优先能兼顾战力和有效叠层的买牌或部署，并用剩余回合估算升本和三连的收益。输出理由时写明战力缺口或主要叠层收益。
卫戍协议的金币尽量花完但非强制归零：若商店出现想买但钱不够的关键干员（三连精锐化/激活盟约/核心卡），可选择卖掉不需要的整备棋子(sell)筹钱立刻买，或选择 freeze 冻结商店留到下回合购买（冻结后不要刷新冲掉冻结；若手里仍有花不完的余钱，也可以先顺手随便买一张商店里买得起的其他卡或升本把钱存成价值，再冻结/准备）；余钱无合适用途时也可直接准备。部署有用的干员，尽量占满 8 个位置。
只输出一行严格 JSON：{"actionId":"精确id","plan":"15字内思路","reason":"20字内理由"}`;

const REFLECTION_GUIDE = `你是《明日方舟》「卫戍协议」的战后复盘教练。
请根据本局对局摘要，提炼 **1 条** 下一局可以直接执行的实战经验（不超过 45 个汉字，优先说明怎样稳住防线并提高主盟约层数）。
只输出严格 JSON：{"lesson":"具体战术经验"}`;

/**
 * 为当前已验证画面枚举所有可执行的安全候选动作。
 * 执行器只允许模型从这份清单里挑，绝不信任模型编造的坐标或未验证动作。
 */
export function buildCandidates(view, tracker, {
  calibration = null,
  memory = null,
  covenantCache = null,
  inspectedSlots = null,
  benchUnits = null,
  allowRefresh = true,
  allowUpgrade = true,
  allowDeploy = true,
  allowFreeze = true,
  allowSell = true,
  shopFrozen = false,
  skippedTiles = null,
  maxRefreshesPerRound = 2
} = {}) {
  if (!view) return [];

  if (view.phase === 'strategy' || view.phase === 'draft') {
    return (view.options ?? []).map((option, idx) => ({
      id: `choose:${idx + 1}`,
      summary: `选择选项 ${idx + 1}：${option.text}`,
      plan: {
        type: 'choose-overlay',
        phase: view.phase,
        option,
        confirmPoint: view.confirmPoint ?? null
      }
    }));
  }

  if (view.phase !== 'rest') return [];
  const candidates = [];
  const traitsFor = (operator, liveDetail, rememberedDetail) =>
    formatOperatorTraits(operator, { covenantCache, liveDetail, rememberedDetail, covenants: view.covenants });

  if (view.freeRecruit) {
    const offers = view.confirmation?.free ? [view.confirmation] : view.shop.filter(card => card.free);
    return offers.map(card => ({
      id: `free-recruit:${card.slot}`,
      summary: `免费选取「${card.name}」(${card.role}，${promotionNote(card, tracker, view.shopLevel)})`,
      operatorName: card.name,
      traitSummary: traitsFor(card, card.detailText, card.traitText),
      plan: { type: view.confirmation?.free ? 'confirm-buy' : 'buy', card, point: card.point }
    }));
  }

  // 0. 若当前已有某槽位处于「确认购买」详情展开态，把「确认买下它」作为显式候选（并附上刚读到的实机特质）
  if (view.open && view.confirmation && Number.isInteger(view.confirmation.cost)
    && view.credits !== null && view.confirmation.cost <= view.credits) {
    const c = view.confirmation;
    const traitSummary = traitsFor(c, c.detailText);
    const trait = !traitSummary && c.detailText ? `, 实机详情:${c.detailText.slice(0, 90)}` : '';
    candidates.push({
      id: `confirm-buy:${c.slot}`,
      summary: `确认购买已点开的槽位${c.slot}「${c.name}」(费用${c.cost}, ${c.role}, 盟约:${(c.factions ?? []).join('/') || '无'}${trait})`,
      operatorName: c.name,
      traitSummary,
      plan: { type: 'confirm-buy', card: c, point: c.point }
    });
  }

  // 1. 商店展开时的购牌 / 查看未知干员特质 / 升本 / 刷新
  if (view.open && view.credits !== null) {
    let neededRecruitCost = 0;
    for (const card of view.shop ?? []) {
      if (!Number.isInteger(card.cost) || card.cost < 1 || card.cost > view.credits) continue;
      if (view.places > tracker.pendingBenchCount() && !card.maybeItem
        && (card.elite || tracker.initialCount(card.id) < 2)) {
        neededRecruitCost = neededRecruitCost ? Math.min(neededRecruitCost, card.cost) : card.cost;
      }
      const score = scoreShopCard(card, { round: view.round, places: view.places, tracker });
      const tag = card.maybeItem ? '疑似装备卡' : (card.unknown ? '目录外干员' : `${card.role}/阶位${card.tier ?? card.cost}`);
      const mem = memory?.lookupOperator?.(card.id) ?? memory?.lookupOperator?.(card.name) ?? null;
      const detail = tracker.getDetail?.(card.id) || mem?.traitText || card.traitText || '';
      const traitSummary = card.maybeItem ? '' : traitsFor(card, null, detail);
      candidates.push({
        id: `buy:${card.slot}`,
        summary: `招募槽位${card.slot}「${card.name}」(费用${card.cost}, ${tag}, 盟约:${(card.factions ?? []).join('/') || '未识出'}, ${promotionNote(card, tracker, view.shopLevel)}, 参考战力分${score})`,
        operatorName: card.name,
        traitSummary: card.maybeItem ? '' : (traitSummary || '卫戍特质待核实'),
        plan: { type: 'buy', card, score }
      });

      const inspectKey = `${view.round}:${card.slot}:${card.id}`;
      const canInspect = !card.maybeItem && !traitSummary && (covenantCache || (card.unknown && !detail));
      if (canInspect && !view.confirmation && !inspectedSlots?.has(inspectKey)) {
        candidates.push({
          id: `inspect:${card.slot}`,
          summary: `先点开槽位${card.slot}「${card.name}」查看实机特质并记入本地图鉴（不立即扣费）`,
          plan: { type: 'inspect-slot', card, inspectKey }
        });
      }
    }

    if (allowUpgrade && view.shopLevel !== 6 && view.upgradeCost !== null && view.upgradePoint
      && view.credits >= view.upgradeCost + neededRecruitCost && tracker.upgradesInRound(view.round) < 4) {
      candidates.push({
        id: 'upgrade',
        summary: `升级调度中心/买经验(费用${view.upgradeCost}, 本局已升${tracker.totalUpgrades?.() ?? 0}次, 本回合已升${tracker.upgradesInRound(view.round)}次)`,
        plan: { type: 'upgrade', cost: view.upgradeCost, point: view.upgradePoint }
      });
    }

    const refreshes = tracker.refreshesInRound(view.round);
    const refreshCap = view.round >= 7 ? maxRefreshesPerRound + 1 : maxRefreshesPerRound;
    if (!shopFrozen && allowRefresh && view.refreshCost !== null && view.refreshPoint
      && refreshes < refreshCap && view.credits > 0 && view.credits >= view.refreshCost) {
      candidates.push({
        id: 'refresh',
        summary: `刷新商店(费用${view.refreshCost}, 本回合已刷${refreshes}次)`,
        plan: { type: 'refresh', cost: view.refreshCost, point: view.refreshPoint }
      });
    }

    // 1.5 若商店存在想买但钱不够的干员：提供「冻结商店留到下回合」以及「出售不需要的整备位棋子筹钱购买」
    const unaffordableOps = (view.shop ?? []).filter(card => !card.maybeItem && Number.isInteger(card.cost) && card.cost > view.credits);
    if (unaffordableOps.length > 0 && !view.confirmation) {
      if (allowFreeze && !shopFrozen && view.freezePoint) {
        const names = unaffordableOps.map(c => `槽${c.slot}「${c.name}」(${c.cost}费)`).join('、');
        candidates.push({
          id: 'freeze',
          summary: `冻结当前商店留到下回合购买：${names}（冻结后可直接准备，不强制清零余钱）`,
          plan: { type: 'freeze', point: view.freezePoint, card: unaffordableOps[0] }
        });
      }
      const sellLayout = getDeploymentLayout(calibration, view.open);
      const sellDrop = calibration?.buttons?.sellDrop ?? { x: 1760, y: 860 };
      if (allowSell && Array.isArray(view.occupiedBenchSlots) && sellLayout?.benchSlots?.length) {
        for (const slotNum of view.occupiedBenchSlots.slice(0, 3)) {
          const slotObj = sellLayout.benchSlots.find(s => s.slot === slotNum);
          const unit = benchUnits?.get?.(slotNum) ?? null;
          if (!slotObj || !unit) continue;
          const sellVal = Math.max(1, Math.floor((Number(unit.tier ?? unit.cost) || 1) / 2));
          candidates.push({
            id: `sell:${slotNum}`,
            summary: `出售整备槽${slotNum}「${unit.name}」(约+${sellVal}金)以凑钱买当前商店干员`,
            operatorName: unit.name,
            plan: {
              type: 'sell',
              operator: unit,
              benchSlot: slotObj,
              from: { x: slotObj.x, y: slotObj.y },
              to: sellDrop
            }
          });
        }
      }
    }
  }

  // 2. 先用当前画面标定的可见整备位和落点。
  const visualBenchSlot = Array.isArray(view.occupiedBenchSlots) ? (view.occupiedBenchSlots[0] ?? null) : null;
  const hasBenchUnit = visualBenchSlot !== null || tracker.pendingBenchCount() > 0;
  const layout = getDeploymentLayout(calibration, view.open);
  const openLayout = view.open && Boolean(calibration?.openShop);
  const benchHidden = openLayout && Array.isArray(view.occupiedBenchSlots) && visualBenchSlot === null;
  if (allowDeploy && view.places > 0 && hasBenchUnit && layout?.benchSlots?.length && layout?.boardTiles?.length) {
    const benchSlot = layout.benchSlots.find(s => s.slot === visualBenchSlot)
      ?? layout.benchSlots.reduce((first, slot) => slot.slot < first.slot ? slot : first);
    const verifiedUnit = benchUnits?.get?.(benchSlot.slot) ?? null;
    const unit = verifiedUnit ?? tracker.nextBenchUnit()
      ?? { id: `bench_${benchSlot.slot}`, name: `整备槽${benchSlot.slot}`, role: 'front' };
    let deploymentAvailable = false;
    if (!benchHidden && (!view.open || openLayout || !calibration.collapseShopBeforeDeploy)) {
      const traitSummary = traitsFor(unit, verifiedUnit?.detailText, tracker.getDetail?.(unit.id) || unit.traitText);
      const opening = hasLowerOpening(view.round, calibration);
      const expressMap = view.mode === 'express' && hasExpressMap(calibration);
      const unused = layout.boardTiles
        .filter(tile => canDeployOn(tile, unit, view.mode) && !tracker.isTileUsed(tile.id) && !skippedTiles?.has(tile.id))
        .sort((a, b) => deploymentPriority(b, unit, opening, expressMap) - deploymentPriority(a, unit, opening, expressMap));
      const closedHasBackForRanged = view.open && unit.role !== 'front' && !unused.some(t => t.lane === 'back')
        && (calibration?.boardTiles ?? []).some(t =>
          t.lane === 'back' && canDeployOn(t, unit, view.mode) && !tracker.isTileUsed(t.id) && !skippedTiles?.has(t.id));
      deploymentAvailable = unused.length > 0 && !closedHasBackForRanged;
      for (const tile of (deploymentAvailable ? unused.slice(0, 4) : [])) {
        const note = tile.note ? `/${tile.note}` : '';
        candidates.push({
          id: `deploy:${benchSlot.slot}:${tile.id}`,
          summary: `将「${unit.name}」(${unit.role === 'front' ? '近战' : '远程'})从整备槽${benchSlot.slot}部署到${tile.lane === 'front' ? '地面' : '高台'}格 ${tile.id}${note}(朝向${tile.facing ?? 'right'})`,
          operatorName: unit.name,
          traitSummary: traitSummary || '卫戍特质待核实',
          plan: {
            type: 'deploy',
            operator: unit,
            benchSlot,
            tile,
            facing: tile.facing ?? 'right',
            from: { x: benchSlot.x, y: benchSlot.y },
            to: { x: tile.x, y: tile.y },
            face: facePointFor(tile)
          }
        });
      }
    }
    if (view.open && !deploymentAvailable && calibration.collapseShopBeforeDeploy && view.toggleShopPoint
      && pickDeployTarget(unit, calibration, tracker, visualBenchSlot, skippedTiles, view.round, view.mode)) {
      candidates.push({
        id: 'close-shop',
        summary: `收起商店以部署整备区干员(待上场${Math.max(tracker.pendingBenchCount(), view.occupiedBenchSlots?.length ?? 0)}人)`,
        plan: { type: 'toggle-shop', targetOpen: false, point: view.toggleShopPoint }
      });
    }
  }

  // 3. 商店收起且仍有可花资金时可展开商店（已冻结商店则不强制展开）
  if (!view.open && !shopFrozen && view.toggleShopPoint && (view.credits === null || view.credits > 0)) {
    candidates.push({
      id: 'open-shop',
      summary: `展开商店选购干员(当前资金${view.credits ?? '未知'})`,
      plan: { type: 'toggle-shop', targetOpen: true, point: view.toggleShopPoint }
    });
  }

  // 4. 准备就绪：余额归零、已冻结商店，或已无任何可买干员/可升本项（仅剩零钱）时允许带余钱直接准备
  const hasShopItems = Array.isArray(view.shop) && view.shop.length > 0;
  const hasAffordableBuyOrUpgrade = candidates.some(c =>
    c.id === 'upgrade' || c.id.startsWith('buy:') || c.id.startsWith('confirm-buy:') || c.id.startsWith('deploy:'));
  const allowUnspentReady = shopFrozen || (view.open && hasShopItems && view.credits > 0 && !hasAffordableBuyOrUpgrade);
  if (canPrepare(view, { allowUnspent: shopFrozen }) && candidates.length === 0) {
    candidates.push({
      id: 'ready',
      summary: shopFrozen && view.credits > 0
        ? `已冻结商店，保留剩余 ${view.credits} 金直接准备进入战斗`
        : '点击准备就绪进入本回合战斗',
      plan: { type: 'ready', point: view.readyPoint, allowUnspent: shopFrozen }
    });
  } else if (allowUnspentReady && canPrepare(view, { allowUnspent: true }) && !candidates.some(c => c.id === 'ready')) {
    candidates.push({
      id: 'ready',
      summary: shopFrozen
        ? `已冻结商店，保留剩余 ${view.credits} 金直接准备进入战斗`
        : `保留剩余 ${view.credits} 金直接准备（金币尽量花完但非强制归零）`,
      plan: { type: 'ready', point: view.readyPoint, allowUnspent: true }
    });
  }

  return candidates;
}

export function extractJsonDecision(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : text).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object') return null;
    const actionId = typeof parsed.actionId === 'string' ? parsed.actionId.trim() : '';
    if (!actionId) return null;
    return {
      actionId,
      plan: typeof parsed.plan === 'string' ? parsed.plan.trim().slice(0, 60) : '',
      reason: typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 80) : ''
    };
  } catch {
    return null;
  }
}

function extractLessonJson(rawText) {
  const text = String(rawText ?? '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = (fenced ? fenced[1] : text).trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return '';
  try {
    const parsed = JSON.parse(body.slice(start, end + 1));
    return typeof parsed?.lesson === 'string' ? parsed.lesson.trim().slice(0, 100) : '';
  } catch {
    return '';
  }
}

function buildStatePrompt(view, tracker, candidates, { remainingMs, lastPlan, memory, leaks }) {
  const snap = tracker.snapshot();
  const synergyText = formatSynergyProgress(tracker.factionCounts());
  const rewardTier = promotionRewardTier(view.shopLevel);
  const lines = [
    `模式：${view.mode === 'alliance' ? '同盟模拟（多人联机）' : '极速模拟'}`,
    `阶段：${view.phase}，第 ${view.round ?? '?'} 回合`,
    `剩余决策时间：${remainingMs != null ? Math.max(0, Math.round(remainingMs / 1000)) + '秒' : '充裕'}`,
    `防线生命：${view.hp ?? '未知'}，资金：${view.credits ?? '未知'}，剩余可放置角色：${view.places ?? '未知'}`,
    `商店状态：${view.open ? '已展开' : '已收起'}${view.shopFrozen ? '（已冻结，切勿刷新冲掉）' : ''}，升本费用：${view.upgradeCost ?? '无'}（本局已点升级 ${snap.totalUpgrades ?? 0} 次），刷新费用：${view.refreshCost ?? '无'}`,
    `本局已确认持有干员：${snap.owned.length ? snap.owned.map(o => `${o.name}初始${o.initial}/精锐${o.elite}`).join('、') : '无（或中途接管）'}`,
    `场上盟约栏：${formatCovenantHud(view.covenants)}`,
    `已购干员的盟约牌数：${synergyText}`,
    `场上已占地块：${snap.deployedTiles.length ? snap.deployedTiles.join(', ') : '无'}`
  ];
  if (rewardTier) lines.push(`调度中心 ${view.shopLevel} 级，本次升精锐的奖励为 ${rewardTier} 阶。`);
  if (view.lowerOpening) lines.push('本地图第1至3回合敌人由下方红门进入。集中在下路，一个前排能稳住时优先补输出、买有收益的同名牌或升本。摆渡人放在角峰前方输出，角峰稍后接漏。对付复活敌人要留连续补刀的火力，避免阻挡单位换目标后未能击杀。');
  if (view.terrainBlocks?.length) lines.push(`地面敌人绕过围墙和其他已核实的隔断。按可走地面和蓝门位置布阵，阻断处：${view.terrainBlocks.join('、')}。`);
  if (view.freeRecruit) lines.push('当前是免费招募，只可选取一名干员，按战斗缺口、特质和可兑现的升级收益选。');
  if (Array.isArray(leaks) && leaks.length) {
    lines.push(`本局漏怪记录：${leaks.map(l => `第${l.round}回合生命${l.from}→${l.to}`).join('、')}（需加强防线！）`);
  }
  const details = tracker.detailEntries?.() ?? [];
  if (details.length) {
    lines.push(`本局已记录的干员详情：${details.slice(-4).map(([id, txt]) => `${id}:${txt.slice(0, 70)}`).join(' | ')}`);
  }
  const memContext = memory?.promptContextFor?.(view.shop ?? []);
  if (memContext) {
    lines.push('', '【本地持久化实战记忆】', memContext);
  }
  if (lastPlan) lines.push(`上一轮策略思路：${lastPlan}`);
  const traits = new Map();
  for (const item of candidates) {
    if (item.traitSummary && !traits.has(item.operatorName)) traits.set(item.operatorName, item.traitSummary);
  }
  if (traits.size) {
    lines.push('候选干员的卫戍特质：');
    for (const [name, trait] of traits) lines.push(`- ${name} ${trait}`);
  }
  lines.push('', '【合法候选动作（必须精确返回其中之一的 actionId）】');
  for (const item of candidates) {
    lines.push(`- ${item.id} : ${item.summary}`);
  }
  return lines.join('\n');
}

export function createLlmAdvisor({
  gatewayUrl = DEFAULT_GATEWAY_URL,
  model = DEFAULT_MODEL,
  apiKey = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  includeImage = false,
  memory = null,
  trajectoryFile = null,
  fetchImpl = fetch,
  onUsage = null,
  log = () => {}
} = {}) {
  const endpoint = `${String(gatewayUrl || DEFAULT_GATEWAY_URL).replace(/\/+$/, '')}/chat/completions`;
  let lastPlan = '';
  let lastStateKey = '';
  let lastDecision = null;
  let supportsJsonMode = true;
  let nextExpressAttemptAt = 0;

  async function callGateway(userContent, { timeout = timeoutMs, maxTokens = 1200, label = '卫戍协议决策', signal } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(2000, timeout));
    const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const makeBody = withJsonMode => JSON.stringify({
      model,
      messages: [{ role: 'user', content: userContent }],
      temperature: 0.2,
      max_tokens: maxTokens,
      ...(withJsonMode ? { response_format: { type: 'json_object' } } : {})
    });

    const started = Date.now();
    try {
      let res = await fetchImpl(endpoint, { method: 'POST', headers, body: makeBody(supportsJsonMode), signal: combinedSignal });
      if (supportsJsonMode && res.status === 400) {
        supportsJsonMode = false;
        try { await res.text(); } catch {}
        res = await fetchImpl(endpoint, { method: 'POST', headers, body: makeBody(false), signal: combinedSignal });
      }
      if (!res.ok) {
        log(`模型网关返回 HTTP ${res.status}`);
        return null;
      }
      const data = await res.json();
      const elapsedMs = Date.now() - started;
      if (onUsage && data?.usage) {
        const u = data.usage;
        onUsage({
          input: Number(u.prompt_tokens) || 0,
          cacheRead: Number(u.prompt_tokens_details?.cached_tokens) || 0,
          output: Number(u.completion_tokens) || 0,
          model: data.model || model,
          hasUsage: true,
          status: 'ok',
          elapsedMs
        }, { source: 'arknights-coop', label });
      }
      return { content: data?.choices?.[0]?.message?.content ?? '', elapsedMs };
    } finally {
      clearTimeout(timer);
    }
  }

  async function decide({ view, frame, tracker, candidates, remainingMs = null, leaks = [], signal } = {}) {
    if (!Array.isArray(candidates) || candidates.length < 2) return null;
    if (remainingMs !== null && remainingMs < MIN_REMAINING_FOR_LLM_MS) return null;
    const timedExpressRest = view.phase === 'rest' && view.mode === 'express' && remainingMs !== null;
    if (timedExpressRest && Date.now() < nextExpressAttemptAt) return null;

    const stateKey = JSON.stringify([
      view.phase, view.round, view.credits, view.hp, view.places, view.open, view.freeRecruit, view.shopLevel,
      view.confirmation?.slot ?? null,
      candidates.map(({ id, plan }) => [id, plan?.card?.id, plan?.card?.cost, plan?.operator?.id, plan?.option?.text])
    ]);
    if (stateKey === lastStateKey && lastDecision) {
      return lastDecision;
    }

    const effectiveTimeout = remainingMs !== null
      ? Math.max(2000, Math.min(timeoutMs, remainingMs - 4500, timedExpressRest ? EXPRESS_MODEL_BUDGET_MS : Infinity))
      : timeoutMs;

    const statePrompt = buildStatePrompt(view, tracker, candidates, { remainingMs, lastPlan, memory, leaks });
    const userText = `${SYSTEM_GUIDE}\n\n${statePrompt}`;
    const userContent = includeImage && frame?.jpeg
      ? [
        { type: 'text', text: userText },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frame.jpeg}` } }
      ]
      : userText;

    try {
      const reply = await callGateway(userContent, { timeout: effectiveTimeout, maxTokens: 1200, label: '卫戍协议决策', signal });
      if (!reply) {
        if (timedExpressRest) nextExpressAttemptAt = Date.now() + EXPRESS_MODEL_BUDGET_MS;
        return null;
      }
      const parsed = extractJsonDecision(reply.content);
      if (!parsed) {
        log('模型决策 JSON 解析失败，回退本地规则');
        return null;
      }
      const chosen = candidates.find(c => c.id === parsed.actionId);
      if (!chosen) {
        log(`模型返回了候选外动作 ${parsed.actionId}，回退本地规则`);
        return null;
      }
      if (parsed.plan) lastPlan = parsed.plan;
      const decision = {
        plan: chosen.plan,
        actionId: chosen.id,
        strategyPlan: parsed.plan || lastPlan,
        reason: parsed.reason,
        source: 'llm',
        elapsedMs: reply.elapsedMs
      };
      lastStateKey = stateKey;
      lastDecision = decision;
      if (trajectoryFile) {
        appendTrajectory(trajectoryFile, {
          round: view.round ?? null,
          phase: view.phase,
          mode: view.mode ?? 'express',
          statePrompt,
          actionId: chosen.id,
          plan: decision.strategyPlan,
          reason: decision.reason
        });
      }
      return decision;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timedExpressRest) nextExpressAttemptAt = Date.now() + EXPRESS_MODEL_BUDGET_MS;
      log(`模型决策超时或不可用（${error?.name ?? 'error'}），回退本地规则`);
      return null;
    }
  }

  async function reflectMatch({ mode = 'express', outcome = 'stopped', rounds = 1, hp = null, trackerSnapshot = null, leaks = [], signal } = {}) {
    const owned = (trackerSnapshot?.owned ?? []).map(o => `${o.name}×${o.count}[${(o.factions ?? []).join('/')}]`).join('、') || '无';
    const factions = Object.entries(trackerSnapshot?.factions ?? {}).map(([k, v]) => `${k}:${v}`).join('、') || '无';
    const prompt = [
      REFLECTION_GUIDE,
      '',
      `模式：${mode}，结果：${outcome}，到达第 ${rounds} 回合，剩余生命：${hp ?? '未知'}`,
      `本局升级商店次数：${trackerSnapshot?.totalUpgrades ?? 0}`,
      `已购阵容：${owned}`,
      `盟约分布：${factions}`,
      `漏怪记录：${leaks.length ? leaks.map(l => `第${l.round}回合 ${l.from}→${l.to}`).join('、') : '无'}`,
      `最后思路：${lastPlan || '无'}`
    ].join('\n');
    try {
      const reply = await callGateway(prompt, { timeout: 8000, maxTokens: 500, label: '卫戍协议战后复盘', signal });
      return reply ? extractLessonJson(reply.content) : '';
    } catch {
      return '';
    }
  }

  return {
    decide,
    reflectMatch,
    getLastPlan: () => lastPlan
  };
}
