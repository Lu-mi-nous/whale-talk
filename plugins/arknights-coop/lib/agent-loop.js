import { setTimeout as delay } from 'node:timers/promises';
import { getDeploymentLayout } from './calibration.js';
import { expressCrops, expressProbesFor, readExpressPage, readTerrainHint } from './express-ui.js';
import { appendTrajectory } from './game-memory.js';
import { createPrimitives, PRIMITIVE_TOOLS_DOC } from './primitives.js';
import { canConfirmPreparation, canPrepare, createRestDeadline, creditBlockReason, restBudgetMs } from './practice-rules.js';
import { lookupPrtsOperator } from './prts-lookup.js';
import { formatSimulatorBrief, simulateTurnOptions } from './simulator.js';
import { createMatchTracker, planSpendRemainingCredits, promotionNote, promotionRewardTier } from './strategy.js';
import { formatCovenantHud, formatOperatorTraits, STRONGHOLD_KNOWLEDGE_PROMPT } from './stronghold-knowledge.js';

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:8790/v1';
const DEFAULT_MODEL = 'Qwen3.8-Flash';
const TEXT_TIMEOUT_MS = 22_000;
const VISION_TIMEOUT_MS = 40_000;
const READY_MARGIN_MS = 3300;
const STOP_BATCH_TOOLS = new Set(['refresh', 'ready', 'inspect_operator', 'inspect_covenant', 'inspect_tile', 'check_banned_covenants', 'simulate', 'wait']);

const AGENT_SYSTEM_PROMPT = `你是《明日方舟》「卫戍协议」（极速/多人同盟）自主 Agent。你会收到结构化 HUD 读数、【本地计算器实时推演】（精确算出盟约激活状态、预计叠层增量、商店买+摆收益排序与推荐站位）以及按需附带的 1920x1080 坐标网格截图。

${STRONGHOLD_KNOWLEDGE_PROMPT}

${PRIMITIVE_TOOLS_DOC}

决策守则：
1. 极速批量：商店展开时可一次输出 1~3 个连续动作（如先 upgrade 再 buy 再 toggle_shop），大幅提速；但 refresh 后商店会变，勿在同批 refresh 后接 buy。
2. 优先信本地计算器：以【本地计算器实时推演】中的「已激活/未激活盟约」「本回合叠层预测」「商店买+摆收益排序」与「整备区推荐摆位」为核心决策依据！未激活盟约无法触发“使已激活盟约层数+N”特质。无法确认特质时可调 inspect_covenant / simulate 0ms 查询。
3. 精准摆阵：优先从当前可见的右侧整备位直接上场。整备位或落点被挡住时再收起商店。地面敌人绕过围墙，近战可以站在空围墙上。遇到不确定的特殊地块，使用 inspect_tile 长按读取右上角说明。
4. 防卡死与防误卖：不重复刚失败的操作；被左侧详情遮挡且不买时，必须点右上空白背景 click(1580,140) 关闭，**严禁点击屏幕中央 (960,460)**（整备干员详情打开时点中央会误触出售把干员卖掉！）；资金和费用以 HUD 为准。
5. 经济与冻结：金币尽量花完但非强制归零。若商店出现想买但钱不够的关键干员（三连精锐化/激活盟约/核心卡），优先评估「卖掉不需要的干员(sell)筹钱立刻买」，或者「调用 freeze 冻结商店留到下回合购买」（切勿在冻结后调用 refresh 冲掉冻结；若冻结时手里仍有花不完的余钱，也可以直接随便买下商店里买得起的其他卡存成下回合卖钱价值，或先升本，再直接调用 ready）；若余钱已无合适用途也可调用 ready({"allowUnspent":true}) 带余钱备战。有空位就尽量铺满 8 名有效干员。

不要冗长思考，只输出一行严格 JSON（禁止 markdown 代码块）：
{"actions":[{"tool":"工具名","args":{...}}],"plan":"12字内思路","thought":"20字内原因"}`;

export function parseAgentCommand(rawText) {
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
    const rawList = Array.isArray(parsed.actions)
      ? parsed.actions
      : (typeof parsed.tool === 'string' ? [{ tool: parsed.tool, args: parsed.args }] : []);
    const actions = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object' || typeof item.tool !== 'string' || !item.tool.trim()) continue;
      actions.push({
        tool: item.tool.trim(),
        args: item.args && typeof item.args === 'object' && !Array.isArray(item.args) ? item.args : {}
      });
      if (actions.length >= 3) break;
    }
    if (!actions.length) return null;
    return {
      tool: actions[0].tool,
      args: actions[0].args,
      actions,
      plan: typeof parsed.plan === 'string' ? parsed.plan.trim().slice(0, 60) : '',
      thought: typeof parsed.thought === 'string' ? parsed.thought.trim().slice(0, 100) : ''
    };
  } catch {
    return null;
  }
}

export function shouldUseVisionForTurn({ visionMode = 'smart', view, lastStepOk = true }) {
  if (visionMode === 'off') return false;
  if (visionMode === 'always') return true;
  // 智能视觉门控：商店展开、无详情遮挡、商店读数完整且上一步未失败时走纯文本高速决策（2~4秒）
  if (!lastStepOk) return true;
  if (!view || view.phase !== 'rest') return true;
  if (!view.open || view.detailOpen) return true;
  if (!Array.isArray(view.shop) || view.shop.length === 0) return true;
  return false;
}

function summarizeViewForAgent({ view, debugLines, calibration, memory, covenantCache, catalog, matchState, bannedCovenants, shopFrozen = false, history, lastPlan, leaks, tracker }) {
  const lines = [];
  const layout = getDeploymentLayout(calibration, view?.open);
  if (view) {
    lines.push(
      `【HUD 读数】模式=${view.mode ?? '未知'} 阶段=${view.phase} 回合=${view.round ?? '?'} 生命=${view.hp ?? '未知'} 资金=${view.credits ?? '未知'} 剩余可放置=${view.places ?? '未知'} 商店=${view.open ? '展开' : '收起'}${shopFrozen ? '(已冻结,勿刷新)' : ''} 详情面板=${view.detailOpen ? `打开(${view.detailOperator?.name || '未知'})` : '关'}`
    );
    if (Array.isArray(view.covenants) && view.covenants.length) {
      lines.push('【场上盟约栏】' + formatCovenantHud(view.covenants, name => covenantCache?.lookupCovenant?.(name)));
    }
    lines.push(
      bannedCovenants === null
        ? '【本局禁用盟约】尚未查询（第1回合建议调用 check_banned_covenants 查询）'
        : `【本局禁用盟约】${bannedCovenants.length ? `${bannedCovenants.join('、')}（注意：多盟约干员仅当其全部所属盟约都被禁时才被移出卡池，只禁其一时该干员仍在池内）` : '无/未识别'}`
    );
    if (view.open) {
      const rewardTier = promotionRewardTier(view.shopLevel);
      lines.push(view.freeRecruit
        ? '当前有免费招募，只选择一张奖励卡，领取后再运营。'
        : `调度等级=${view.shopLevel ?? '未知'} 升本费用=${view.upgradeCost ?? '无'} 刷新费用=${view.refreshCost ?? '无'}${rewardTier ? ` 三合一奖励=${rewardTier}阶` : ''}`);
      if (view.shop?.length) {
        lines.push('商店槽位：' + view.shop.map(c => {
          const traits = c.maybeItem ? '' : formatOperatorTraits(c, {
            covenantCache, rememberedDetail: c.traitText, covenants: view.covenants
          }) || '卫戍特质待核实';
          const held = c.maybeItem ? '' : `，${promotionNote(c, tracker, view.shopLevel)}`;
          return `槽${c.slot}:${c.name}(${c.cost}费,${c.maybeItem ? '疑似装备' : c.role},盟约:${(c.factions ?? []).join('/') || '无'}${held}${traits ? ',' + traits : ''})`;
        }).join(' | '));
      }
      if (view.confirmation) {
        lines.push(`待确认${view.freeRecruit ? '免费招募' : '购买'}：槽${view.confirmation.slot}「${view.confirmation.name}」(${view.confirmation.cost ?? '?'}费)`);
      }
    }
    if (Array.isArray(view.occupiedBenchSlots)) {
      const visible = (layout?.benchSlots ?? []).filter(slot => view.occupiedBenchSlots.includes(slot.slot));
      lines.push(`当前画面可见整备位：${visible.map(slot => `${slot.slot}(${slot.x},${slot.y})`).join('、') || '未检出'}`);
    }
    if (view.detailOpen && view.detailPanelText) {
      const picked = view.confirmation ?? view.detailOperator;
      const traits = formatOperatorTraits(picked, { covenantCache, liveDetail: view.detailPanelText, covenants: view.covenants });
      lines.push(`左侧详情：${traits || view.detailPanelText.slice(0, 180)}`);
    }
    const catData = catalog?.read?.() ?? null;
    if (view.phase === 'rest' && (catData || matchState?.deployed?.length || matchState?.bench?.length || view.shop?.length)) {
      const sim = simulateTurnOptions({
        state: {
          ...(matchState ?? {}),
          shopLevel: view.shopLevel ?? matchState?.shopLevel ?? 1,
          bannedCovenants: bannedCovenants ?? []
        },
        shop: view.open ? (view.shop ?? []) : [],
        credits: view.credits ?? 0,
        places: view.places ?? 0,
        calibration: layout ?? calibration,
        catalog: catData
      });
      const brief = formatSimulatorBrief(sim);
      if (brief) lines.push('', brief);
    }
  } else {
    lines.push('【HUD 读数】当前画面非标准极速休整页（可能是策略选择、联机房间、弹窗或结算页），请直接看截图和下方 OCR 行决定操作。');
  }

  if (debugLines?.length) {
    lines.push(`画面主要 OCR 文字：${debugLines.slice(0, 14).join(' / ')}`);
  }

  if ((!view?.open || calibration?.openShop) && layout?.boardTiles?.length) {
    const front = layout.boardTiles.filter(t => t.lane === 'front' && t.deployable !== false).slice(0, 5)
      .map(t => `${t.id}(${t.x},${t.y},朝${t.facing}${t.note ? ',' + t.note : ''})`).join(' ');
    const back = layout.boardTiles.filter(t => t.lane === 'back' && t.deployable !== false).slice(0, 5)
      .map(t => `${t.id}(${t.x},${t.y},朝${t.facing}${t.note ? ',' + t.note : ''})`).join(' ');
    lines.push(`参考地图标定（换图以截图坐标为准）：地面=[${front}]；高台=[${back}]`);
    const blocked = layout.boardTiles.filter(tile => tile.blocksGround);
    if (blocked.length) lines.push(`阻断地面敌人路线的格子：${blocked.map(tile => `${tile.id}(${tile.x},${tile.y})`).join('、')}`);
  }

  if (leaks.length) {
    lines.push(`本局漏怪记录：${leaks.map(l => `第${l.round}回合 ${l.from}→${l.to}`).join('、')}`);
  }
  const memText = memory?.promptContextFor?.(view?.shop ?? []);
  if (memText) {
    lines.push('', '【本地持久化记忆】', memText);
  }
  if (lastPlan) lines.push(`上一轮思路：${lastPlan}`);
  if (history.length) {
    lines.push('', '【最近操作与实机反馈（最新在后）】');
    for (const h of history.slice(-8)) {
      const inspected = h.tool === 'inspect_operator' && h.result.ok ? h.result.operator
        : h.tool === 'buy' && h.result.ok && h.result.operator ? { name: h.result.operator } : null;
      const traits = inspected ? formatOperatorTraits(inspected, {
        covenantCache, liveDetail: h.result.detailText, rememberedDetail: inspected.traitText, covenants: view?.covenants
      }) : '';
      const detail = traits ? `已辨认${inspected.name}，${traits}` : '';
      lines.push(`- ${h.tool}(${JSON.stringify(h.args)}) => ${h.result.ok ? '成功' : '失败'}: ${detail || h.result.note || h.result.error || JSON.stringify(h.result).slice(0, 90)}`);
    }
  }
  return lines.join('\n');
}

export async function runAgentMatch({
  control,
  reader,
  signal,
  calibration = null,
  memory = null,
  covenantCache = null,
  catalog = null,
  liveSim = null,
  prtsLookup = lookupPrtsOperator,
  gatewayUrl = DEFAULT_GATEWAY_URL,
  model = DEFAULT_MODEL,
  apiKey = '',
  useVision = true,
  visionMode = null,
  restSeconds,
  maxSteps = 240,
  maxRounds = 9,
  trajectoryFile = null,
  fetchImpl = fetch,
  onUsage = null,
  onStatus = () => {},
  now = Date.now,
  pause = ms => delay(ms, undefined, { signal })
}) {
  const effectiveVisionMode = ['smart', 'always', 'off'].includes(visionMode)
    ? visionMode
    : (useVision === false ? 'off' : 'smart');
  const endpoint = `${String(gatewayUrl || DEFAULT_GATEWAY_URL).replace(/\/+$/, '')}/chat/completions`;
  const getRestDeadline = createRestDeadline(restBudgetMs(restSeconds));
  let rest = null;
  let readyAttemptRound = null;
  let shopFrozen = false;
  let allowUnspentReady = false;
  let supportsJsonMode = true;
  const prtsAttempted = new Set();
  const history = [];
  const tracker = createMatchTracker();
  const leaks = [];
  let bannedCovenants = null;
  let lastPlan = '';
  let lastRound = 1;
  let lastHp = null;
  let lastMode = 'express';
  let observedMode = null;
  let loggedRestRound = null;
  let applied = 0;
  let consecutiveErrors = 0;
  let observingStreak = 0;
  let lastStepOk = true;
  let predictNeedGrid = effectiveVisionMode === 'always';

  // 本地棋盘与整备区实时镜像，供毫秒级计算器精确推演盟约激活与叠层
  const matchState = {
    deployed: [],
    bench: [],
    stacks: {},
    bannedCovenants: [],
    strategy: '',
    shopLevel: 1,
    roundCoinSpent: 0,
    roundRefreshes: 0,
    roundGainedChars: 0
  };

  function recordPurchasedOperator(name) {
    if (!name || catalog?.getItem?.(name)) return;
    matchState.roundGainedChars++;
    const sameBoard = matchState.deployed.filter(u => u.name === name && !u.isGolden);
    const sameBench = matchState.bench.filter(u => u.name === name && !u.isGolden);
    if (sameBoard.length + sameBench.length >= 2) {
      const kept = sameBoard[0] ?? null;
      matchState.deployed = matchState.deployed.filter(u => !(u.name === name && !u.isGolden));
      matchState.bench = matchState.bench.filter(u => !(u.name === name && !u.isGolden));
      if (kept) matchState.deployed.push({ ...kept, isGolden: true });
      else matchState.bench.push({ name, isGolden: true, benchSlot: matchState.bench.length + 1 });
      return;
    }
    const usedSlots = new Set(matchState.bench.map(u => u.benchSlot));
    let nextSlot = 1;
    while (usedSlots.has(nextSlot) && nextSlot <= 10) nextSlot++;
    matchState.bench.push({ name, isGolden: false, benchSlot: nextSlot });
  }

  // 开局静默同步本地 Stronghold-Protocol 数据与 PRTS 盟约表（命中缓存时 <2ms）
  if (catalog?.sync) {
    await catalog.sync({ signal }).catch(() => null);
  }
  if (covenantCache?.sync) {
    await covenantCache.sync({ signal }).catch(() => null);
  }

  async function enrichShop(view) {
    if (!view || !Array.isArray(view.shop)) return view;
    const enriched = view.shop.map(card => {
      const catOp = catalog?.getOperator?.(card.name);
      const catItem = catalog?.getItem?.(card.name);
      if (catItem) {
        return {
          ...card,
          maybeItem: true,
          unknown: false,
          factions: catItem.giveBond ? [catItem.giveBond] : [],
          traitText: catItem.desc
        };
      }
      const mem = memory?.lookupOperator?.(card.id) ?? memory?.lookupOperator?.(card.name);
      const prtsCovs = covenantCache?.lookupOperatorCovenants?.(card.name) ?? [];
      const protocolTrait = covenantCache?.lookupOperatorTrait?.(card.name);
      if (!catOp && !mem && !prtsCovs.length && !protocolTrait) return card;
      const mergedFactions = [...new Set([...(card.factions ?? []), ...(catOp?.bonds ?? []), ...(mem?.factions ?? []), ...prtsCovs])];
      const catTrait = catOp?.garrisonsNormal?.[0]?.desc || catOp?.prtsTrait1 || '';
      return {
        ...card,
        tier: catOp?.tier ?? card.tier,
        position: catOp?.position ?? card.position,
        role: catOp?.role ?? (card.unknown && mem?.role ? mem.role : card.role),
        factions: mergedFactions,
        traitText: catTrait || mem?.traitText || card.traitText || '',
        protocolTrait,
        unknown: Boolean(card.unknown && !catOp && !mem?.traitText && !mergedFactions.length),
        maybeItem: Boolean(card.maybeItem && !catOp && !mergedFactions.length && !mem?.traitText && !protocolTrait)
      };
    });
    const outView = { ...view, shop: enriched };
    if (prtsLookup && outView.open) {
      const unknowns = outView.shop.filter(c => c.unknown && !c.traitText && !prtsAttempted.has(c.name));
      if (unknowns.length) {
        for (const c of unknowns) prtsAttempted.add(c.name);
        await Promise.all(unknowns.map(async card => {
          const info = await prtsLookup(card.name, { signal, timeoutMs: 2500 }).catch(() => null);
          if (!info) return;
          const prtsCovs = covenantCache?.lookupOperatorCovenants?.(info.name) ?? [];
          card.role = info.role;
          card.factions = [...new Set([...(card.factions ?? []), ...(info.factions ?? []), ...prtsCovs])];
          card.traitText = info.traitText;
          card.unknown = false;
          card.maybeItem = false;
          memory?.learnOperator?.(card, { bought: false, detailText: info.traitText });
          onStatus({ round: outView.round ?? lastRound, phase: 'rest', action: 'prts-learned', operator: info.name, role: info.role, traitText: info.traitText });
        }));
      }
    }
    return outView;
  }

  async function observe({ grid = false, captured = null } = {}) {
    signal?.throwIfAborted();
    const frame = captured ?? await control.capture();
    const is1080p = frame.width === 1920 && frame.height === 1080;
    const ocr = await reader.read(
      frame.jpeg,
      signal,
      is1080p ? expressCrops : [],
      is1080p ? expressProbesFor(calibration) : [],
      { grid: Boolean(grid) }
    );
    const parsed = readExpressPage(frame, ocr, calibration, { modeHint: observedMode });
    if (parsed?.mode) observedMode = parsed.mode;
    if (parsed?.phase === 'rest') {
      const deadline = parsed.mode === 'express'
        ? getRestDeadline({ ...parsed, matchId: 'agent-express', capturedAt: frame.capturedAt })
        : (Number.isInteger(parsed.remainingSeconds) ? frame.capturedAt + parsed.remainingSeconds * 1000 : null);
      if (deadline !== null) rest = { round: parsed.round, deadline };
      else if (rest?.round !== parsed.round) rest = null;
    } else if (parsed && (['strategy', 'draft', 'result'].includes(parsed.phase) || parsed.combatProgress
      || (['observing', 'defense'].includes(parsed.phase) && parsed.round === readyAttemptRound))) {
      rest = null;
    }
    const view = rest && rest.deadline - now() <= READY_MARGIN_MS + 2500 ? parsed : await enrichShop(parsed);
    const debugLines = Array.isArray(ocr?.lines) ? ocr.lines.slice(0, 18).map(l => l.text) : [];
    return {
      frame,
      view,
      hasGrid: Boolean(grid && ocr?.gridJpeg),
      gridJpeg: ocr?.gridJpeg || frame.jpeg,
      debugLines,
      terrainHint: readTerrainHint(frame, ocr),
      crops: ocr?.crops ?? {}
    };
  }

  const primitives = createPrimitives({
    control: {
      capture: () => control.capture(),
      apply(frame, action) {
        if (!rest) return control.apply(frame, action);
        const inputDeadline = action.expiresAt ?? frame.capturedAt + (action.holdMs ? 2100 : 1450);
        const expiresAt = Math.min(inputDeadline, rest.deadline);
        if (now() + 200 >= expiresAt) throw new Error('本回合操作时间已用完');
        return control.apply(frame, { ...action, expiresAt });
      }
    },
    observe,
    calibration,
    memory,
    covenantCache,
    catalog,
    getMatchState: () => ({ ...matchState, bannedCovenants: bannedCovenants ?? [] }),
    isShopFrozen: () => shopFrozen,
    tracker,
    prtsLookup,
    signal,
    pause
  });

  async function askModel({ stateText, gridJpeg, includeImage, budgetLeft }) {
    const ctrl = new AbortController();
    const timeout = Math.min(budgetLeft, includeImage ? VISION_TIMEOUT_MS : TEXT_TIMEOUT_MS);
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const fullText = `${AGENT_SYSTEM_PROMPT}\n\n${stateText}`;
    const userContent = includeImage && gridJpeg
      ? [
        { type: 'text', text: fullText },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${gridJpeg}` } }
      ]
      : fullText;

    const makeBody = withJsonMode => JSON.stringify({
      model,
      messages: [{ role: 'user', content: userContent }],
      temperature: 0.2,
      max_tokens: 700,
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
      if (!res.ok) throw new Error(`模型网关 HTTP ${res.status}`);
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
        }, { source: 'arknights-coop', label: includeImage ? '卫戍协议视觉Agent' : '卫戍协议快速Agent' });
      }
      const content = data?.choices?.[0]?.message?.content ?? '';
      const parsed = parseAgentCommand(content);
      if (!parsed) throw new Error(`模型输出非有效工具 JSON: ${content.slice(0, 80)}`);
      return { ...parsed, elapsedMs };
    } finally {
      clearTimeout(timer);
    }
  }

  // 等待 UAC 关闭后焦点稳定
  await pause(1400);

  let step = 0;
  while (!signal?.aborted && step < maxSteps) {
    let obs;
    try {
      obs = await observe({ grid: predictNeedGrid && effectiveVisionMode !== 'off' });
    } catch (error) {
      if (signal?.aborted) break;
      if (/离开前台/.test(String(error.message ?? ''))) {
        consecutiveErrors++;
        onStatus({ round: lastRound, phase: 'paused', warning: '游戏离开前台，等待切回...', consecutiveErrors });
        if (consecutiveErrors >= 10) {
          return { result: 'stopped', reason: '游戏长时间不在前台，已停手', rounds: lastRound, applied };
        }
        await pause(1000);
        continue;
      }
      throw error;
    }

    let { view, gridJpeg, debugLines } = obs;
    if (view?.round && view.round !== lastRound) {
      lastRound = view.round;
      shopFrozen = false;
      allowUnspentReady = false;
      matchState.roundCoinSpent = 0;
      matchState.roundRefreshes = 0;
      matchState.roundGainedChars = 0;
    } else if (view?.round) {
      lastRound = view.round;
    }
    if (view?.shopFrozenHint === true) shopFrozen = true;
    if (Array.isArray(view?.covenants)) {
      for (const c of view.covenants) {
        if (c?.name && Number.isFinite(Number(c.stacks))) matchState.stacks[c.name] = Number(c.stacks);
      }
    }
    if (view?.mode) lastMode = view.mode;
    if (Number.isInteger(view?.hp)) {
      if (lastHp !== null && view.hp < lastHp) {
        leaks.push({ round: lastRound, from: lastHp, to: view.hp });
      }
      lastHp = view.hp;
    }
    if (view?.phase === 'rest' && view.round !== loggedRestRound && view.covenants?.some(badge => badge.stacks !== null)) {
      loggedRestRound = view.round;
      onStatus({
        round: view.round, phase: 'rest', action: 'covenant-hud', hp: view.hp, places: view.places,
        covenants: view.covenants.map(({ name, active, stacks }) => ({ name, active, stacks }))
      });
    }

    // 1. 结算页：收尾并写复盘记录
    if (view?.phase === 'result') {
      const summary = `卫戍协议已结算，本局${view.result === 'win' ? '胜利' : '失败'}。`;
      const scoreboard = { roundsCleared: view.roundsCleared, peakStacks: view.peakStacks };
      onStatus({ round: lastRound, phase: 'result', result: view.result, ...scoreboard, important: true, summary });
      memory?.recordMatch?.({ mode: lastMode, outcome: view.result, rounds: lastRound, hp: lastHp, plan: lastPlan, leaks });
      return { result: 'match-completed', status: view.result, rounds: lastRound, ...scoreboard, applied };
    }

    if (view?.phase === 'rest' && view.round > maxRounds) {
      memory?.recordMatch?.({ mode: lastMode, outcome: 'max-rounds-reached', rounds: view.round, hp: lastHp, plan: lastPlan, leaks });
      return { result: 'max-rounds-reached', rounds: view.round, applied };
    }

    if (view?.phase === 'confirm-dialog') {
      const allowUnspent = shopFrozen || allowUnspentReady;
      const confirmed = canConfirmPreparation(view, readyAttemptRound === lastRound, { allowUnspent });
      await control.apply(obs.frame, {
        from: confirmed ? view.confirmPoint : view.cancelPoint, expiresAt: obs.frame.capturedAt + 1450
      });
      readyAttemptRound = confirmed ? lastRound : null;
      applied++;
      onStatus({ round: lastRound, phase: 'confirm-dialog', action: confirmed ? 'confirm-dialog' : 'cancel-ready', text: view.text });
      await pause(450);
      continue;
    }

    const remainingMs = rest ? rest.deadline - now() : Infinity;
    const lastAction = history.at(-1);
    if (remainingMs <= READY_MARGIN_MS + 6000 || (lastAction?.tool === 'ready' && !lastAction.result.ok)) {
      const spend = planSpendRemainingCredits(view, { remainingMs, shopFrozen });
      if (spend) {
        const tool = spend.type === 'toggle-shop' ? 'toggle_shop' : (spend.type === 'confirm-buy' ? 'buy' : spend.type);
        const args = spend.card ? { slot: spend.card.slot } : {};
        let result;
        try {
          result = await primitives.execute(tool, args);
        } catch (error) {
          if (signal?.aborted) break;
          result = { ok: false, tool, error: error.message };
        }
        step++;
        if (result.ok) applied++;
        lastStepOk = result.ok;
        onStatus({ round: view.round, phase: 'rest', action: 'spend-credits', tool, credits: view.credits, toolResult: result });
        await pause(250);
        continue;
      }
    }

    if (rest && remainingMs <= READY_MARGIN_MS) {
      const allowUnspent = shopFrozen || allowUnspentReady;
      if (now() + 250 >= rest.deadline) {
        return { result: 'stopped', reason: `休整时限已到，${creditBlockReason(view?.credits, { allowUnspent }) ?? '未确认进入作战'}`, rounds: lastRound, applied };
      }
      if (canPrepare(view, { allowUnspent }) && view.round === rest.round && readyAttemptRound !== rest.round) {
        await control.apply(obs.frame, { from: view.readyPoint, expiresAt: rest.deadline });
        readyAttemptRound = rest.round;
        applied++;
        onStatus({ round: rest.round, phase: 'rest', action: 'ready', reason: shopFrozen ? '已冻结商店准备' : '休整时限', credits: view.credits });
      }
      await pause(300);
      continue;
    }

    // 2. 战斗中（无弹窗无休整控件）：直接轻量等待；若连续观察超过 20 秒仍不确定则交给视觉模型核查防假死
    if (view?.phase === 'observing' || view?.phase === 'defense') {
      observingStreak++;
      if (observingStreak <= 10) {
        const summary = `卫戍协议第 ${lastRound} 回合 · ${view.phase === 'defense' ? '联防作战' : '作战中'}。${lastPlan ? `当前思路：${lastPlan}。` : ''}`;
        onStatus({ round: lastRound, phase: view.phase, important: view.phase === 'defense', summary });
        await pause(2000);
        continue;
      }
      observingStreak = 0;
    } else {
      observingStreak = 0;
    }

    // 4. 智能视觉门控：仅在需要看地图/弹窗/纠错时附带坐标网格图
    const includeImage = shouldUseVisionForTurn({ visionMode: effectiveVisionMode, view, lastStepOk });
    if (includeImage && !obs.hasGrid) {
      try {
        obs = await observe({ grid: true });
        ({ view, gridJpeg, debugLines } = obs);
      } catch (error) {
        if (signal?.aborted) break;
      }
    }

    // 5. 交给自主大模型决策调用 1~3 个原子操作
    const budgetLeft = rest ? rest.deadline - READY_MARGIN_MS - now() : Infinity;
    if (budgetLeft <= 0) continue;
    step++;
    const stateText = summarizeViewForAgent({
      view, debugLines, calibration, memory, covenantCache, catalog, matchState, bannedCovenants, shopFrozen, history, lastPlan, leaks, tracker
    });
    let cmd;
    try {
      cmd = await askModel({ stateText, gridJpeg, includeImage, budgetLeft });
      consecutiveErrors = 0;
    } catch (error) {
      if (signal?.aborted) break;
      if (rest && now() >= rest.deadline - READY_MARGIN_MS) continue;
      consecutiveErrors++;
      onStatus({ round: lastRound, phase: view?.phase ?? 'unknown', warning: error.message, consecutiveErrors });
      if (consecutiveErrors >= 6) {
        return { result: 'stopped', reason: `连续 ${consecutiveErrors} 次模型调用失败（${error.message}）`, rounds: lastRound, applied };
      }
      await pause(800);
      continue;
    }

    if (cmd.plan) lastPlan = cmd.plan;
    const summary = `卫戍协议第 ${lastRound} 回合 · ${view?.phase === 'rest' ? '休整运营' : '自主操作'}。${lastPlan ? `当前思路：${lastPlan}。` : ''}`;
    const publishLive = (results = []) => {
      if (!liveSim?.publish) return;
      try {
        const sim = simulateTurnOptions({
          state: { ...matchState, shopLevel: view?.shopLevel ?? matchState.shopLevel, bannedCovenants: bannedCovenants ?? [] },
          shop: view?.open ? (view.shop ?? []) : [],
          credits: view?.credits ?? 0,
          places: view?.places ?? 0,
          calibration: getDeploymentLayout(calibration, view?.open) ?? calibration,
          catalog: catalog?.read?.() ?? null
        });
        liveSim.publish({
          active: true,
          source: 'agent',
          view,
          shopFrozen,
          matchState: { ...matchState, bannedCovenants: bannedCovenants ?? [] },
          calibration: getDeploymentLayout(calibration, view?.open) ?? calibration,
          catalog: catalog?.read?.() ?? null,
          sim,
          decision: {
            round: lastRound,
            step,
            plan: cmd.plan,
            thought: cmd.thought,
            usedVision: includeImage,
            elapsedMs: cmd.elapsedMs,
            actions: cmd.actions,
            results
          }
        });
      } catch { /* 看板写入失败不影响实机对局 */ }
    };
    publishLive([]);
    onStatus({
      round: lastRound,
      phase: view?.phase ?? 'unknown',
      step,
      usedVision: includeImage,
      batchSize: cmd.actions.length,
      tool: cmd.tool,
      args: cmd.args,
      actions: cmd.actions,
      llmPlan: cmd.plan,
      thought: cmd.thought,
      elapsedMs: cmd.elapsedMs,
      summary
    });

    let lastExecutedTool = cmd.tool;
    const batchResults = [];
    for (const act of cmd.actions) {
      if (signal?.aborted || (rest && now() >= rest.deadline - READY_MARGIN_MS)) break;
      lastExecutedTool = act.tool;
      let execResult;
      try {
        const args = act.tool === 'wait' && rest
          ? { ...act.args, seconds: Math.min(act.args?.seconds ?? 1, Math.floor((rest.deadline - READY_MARGIN_MS - now()) / 1000)) }
          : act.args;
        if (act.tool === 'wait' && args?.seconds < 1) break;
        execResult = await primitives.execute(act.tool, args);
        if (act.tool !== 'wait') applied++;
        if (act.tool === 'ready' && execResult?.ok) {
          readyAttemptRound = lastRound;
          if (execResult.allowUnspent) allowUnspentReady = true;
        }
      } catch (error) {
        if (signal?.aborted) break;
        execResult = { ok: false, tool: act.tool, error: error.message };
      }
      lastStepOk = Boolean(execResult?.ok);
      if (act.tool === 'freeze' && execResult?.ok) {
        shopFrozen = !shopFrozen;
        if (shopFrozen) allowUnspentReady = true;
      } else if (act.tool === 'check_banned_covenants' && execResult?.ok) {
        bannedCovenants = Array.isArray(execResult.banned) ? execResult.banned : [];
        matchState.bannedCovenants = bannedCovenants;
      } else if (act.tool === 'buy' && execResult?.ok) {
        const spent = (execResult.creditsBefore != null && execResult.creditsAfter != null)
          ? Math.max(0, execResult.creditsBefore - execResult.creditsAfter)
          : 0;
        matchState.roundCoinSpent += spent;
        if (execResult.operator) recordPurchasedOperator(execResult.operator);
      } else if (act.tool === 'upgrade' && execResult?.ok) {
        const spent = (execResult.creditsBefore != null && execResult.creditsAfter != null)
          ? Math.max(0, execResult.creditsBefore - execResult.creditsAfter)
          : 0;
        matchState.roundCoinSpent += spent;
        matchState.shopLevel = Math.min(6, matchState.shopLevel + (Number(execResult.succeeded) || 1));
      } else if (act.tool === 'refresh' && execResult?.ok) {
        shopFrozen = false;
        matchState.roundRefreshes++;
        const spent = (execResult.creditsBefore != null && execResult.creditsAfter != null)
          ? Math.max(0, execResult.creditsBefore - execResult.creditsAfter)
          : 0;
        matchState.roundCoinSpent += spent;
      } else if (act.tool === 'deploy' && execResult?.ok) {
        const slot = Number.isInteger(act.args?.benchSlot) ? act.args.benchSlot : null;
        const idx = slot !== null
          ? matchState.bench.findIndex(u => u.benchSlot === slot)
          : 0;
        const unit = idx >= 0 ? matchState.bench.splice(idx, 1)[0] : null;
        if (unit) {
          matchState.deployed.push({
            ...unit,
            tileId: execResult.tileId ?? null,
            x: execResult.to?.x ?? null,
            y: execResult.to?.y ?? null,
            facing: execResult.facing ?? 'right'
          });
        }
      } else if (act.tool === 'sell' && execResult?.ok) {
        const slot = Number.isInteger(act.args?.benchSlot) ? act.args.benchSlot : null;
        if (slot !== null) {
          const idx = matchState.bench.findIndex(u => u.benchSlot === slot);
          if (idx >= 0) matchState.bench.splice(idx, 1);
        }
      } else if (act.tool === 'inspect_operator' && execResult?.ok && execResult.source === 'ingame' && Number.isInteger(act.args?.benchSlot) && execResult.operator?.name) {
        const slot = act.args.benchSlot;
        const existing = matchState.bench.find(u => u.benchSlot === slot);
        if (existing) existing.name = execResult.operator.name;
        else matchState.bench.push({ name: execResult.operator.name, isGolden: false, benchSlot: slot });
      }

      batchResults.push({ tool: act.tool, ok: Boolean(execResult?.ok) });
      history.push({ step, tool: act.tool, args: act.args, result: execResult });
      if (history.length > 16) history.shift();

      onStatus({
        round: lastRound,
        phase: view?.phase ?? 'unknown',
        step,
        tool: act.tool,
        toolResult: execResult
      });

      if (trajectoryFile) {
        appendTrajectory(trajectoryFile, {
          mode: lastMode,
          round: lastRound,
          phase: view?.phase ?? 'unknown',
          stateText,
          tool: act.tool,
          args: act.args,
          plan: cmd.plan,
          thought: cmd.thought,
          ok: Boolean(execResult?.ok)
        });
      }

      if (!execResult?.ok || execResult.rewardVisible || execResult.free || execResult.promoted || STOP_BATCH_TOOLS.has(act.tool)) break;
    }

    publishLive(batchResults);

    predictNeedGrid = effectiveVisionMode === 'always'
      || (effectiveVisionMode === 'smart' && (!lastStepOk || ['toggle_shop', 'deploy', 'click', 'drag'].includes(lastExecutedTool)));
  }

  liveSim?.markInactive?.('stopped');
  return {
    result: signal?.aborted ? 'stopped' : 'max-steps-reached',
    reason: signal?.aborted ? '已收到停止信号' : `已达最大步数上限(${maxSteps})`,
    rounds: lastRound,
    applied
  };
}
