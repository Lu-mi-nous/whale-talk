import { setTimeout as delay } from 'node:timers/promises';
import { purchaseConfirmed, refreshConfirmed, sameCard, shopToggleConfirmed, upgradeConfirmed } from './express-ui.js';
import { lookupPrtsOperator } from './prts-lookup.js';
import { canConfirmPreparation, canPrepare, creditBlockReason } from './practice-rules.js';
import { evaluateBoard, formatSimulatorBrief } from './simulator.js';
import { facePointFor } from './strategy.js';
import { getDeploymentLayout } from './calibration.js';
import {
  CORE_FACTIONS,
  SECONDARY_FACTIONS,
  extractFactionsFromText,
  listBannedOperatorsFromCache
} from './stronghold-knowledge.js';

const DEFAULT_BUTTONS = Object.freeze({
  upgrade: { x: 582, y: 982 },
  refresh: { x: 1805, y: 688 },
  freeze: { x: 1602, y: 689 },
  toggleShop: { x: 1766, y: 1005 },
  ready: { x: 1802, y: 172 },
  sellDrop: { x: 1760, y: 860 },
  bannedCovenants: { x: 500, y: 45 },
  // 右上空白背景（避开左侧详情面板 0..560、屏幕中央 960,460 出售/撤回误触区、右侧准备就绪按钮）
  safeDismiss: { x: 1580, y: 140 }
});

function clampPoint(x, y, width = 1920, height = 1080) {
  const nx = Math.round(Number(x));
  const ny = Math.round(Number(y));
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 4 || ny < 4 || nx >= width - 4 || ny >= height - 4) {
    throw new Error(`坐标越界或无效：(${x}, ${y})`);
  }
  return { x: nx, y: ny };
}

function resolveBenchPoint(args, calibration, shopOpen = false) {
  if (Number.isInteger(args?.benchSlot)) {
    const layout = getDeploymentLayout(calibration, shopOpen);
    const slots = layout?.benchSlots ?? [];
    const found = slots.find(s => s.slot === args.benchSlot);
    if (found && (!shopOpen || calibration?.openShop)) return { x: found.x, y: found.y };
    if (shopOpen) throw new Error('此整备位未标定展开坐标，请使用当前画面可见的出发坐标');
    // 兜底右向左 150px 步距（1920x1080 实机已验证）
    const slot = Math.max(1, Math.min(10, args.benchSlot));
    return { x: 1528 - (slot - 1) * 150, y: 885 };
  }
  return clampPoint(args?.fromX, args?.fromY);
}

function resolveBoardTarget(args, calibration) {
  if (typeof args?.tileId === 'string' && args.tileId.trim()) {
    const found = (calibration?.boardTiles ?? []).find(t => t.id === args.tileId.trim());
    if (found) {
      if (found.deployable === false) throw new Error('目标格已标定为不可部署');
      return {
        point: { x: found.x, y: found.y },
        facing: args.facing || found.facing || 'right',
        tileId: found.id
      };
    }
  }
  const point = clampPoint(args?.toX, args?.toY);
  const facing = ['up', 'down', 'left', 'right'].includes(args?.facing) ? args.facing : 'right';
  return { point, facing, tileId: null };
}

export const PRIMITIVE_TOOLS_DOC = `【可自主调用的基本操作工具（支持单次连续输出 1~3 个动作批量执行）】
1. buy          args: {"slot": 1~6}
   购买当前明确识别的商店槽位。免费三选一出现后用同一工具领取当前奖励槽位。
2. upgrade      args: {"times": 1~3}
   点击左下角「升级」按钮提升调度中心经验/等级（自动完成二次确认）。
3. refresh      args: {}
   点击右侧「刷新」按钮刷新商店（刷新后商店会变，勿在同一批后续继续 buy）。
4. freeze       args: {}
   点击「冻结」按钮锁定/解锁当前商店（看到想买但钱不够的干员时冻结留到下回合；冻结后直接 ready 即可，勿再 refresh 冲掉冻结）。
5. toggle_shop  args: {}
   点击右下角「展开 / 收起」按钮。展开时可以从仍然可见的右侧整备位直接部署。
6. deploy       args: {"benchSlot": 1~10 或 "fromX","fromY", "toX": 像素整数, "toY": 像素整数 或 "tileId": "地块id", "facing": "right"|"left"|"up"|"down"}
   从整备区或场上干员拖到目标格并设朝向。整备位随商店显示状态移动；按当前标定使用槽号或像素坐标。远程优先放高台，也可用地图允许的普通地面。围墙允许近战，地面敌人绕行。优先传当前布局的 tileId，或传 1920x1080 像素坐标。
7. sell         args: {"benchSlot": 1~10 或 "fromX","fromY", "toX"?: 整数, "toY"?: 整数}
   拖拽不需要的整备区或场上干员到出售区换取金币（可用于凑钱立刻购买商店中买不起的关键干员）。
8. click        args: {"x": 整数, "y": 整数}
   点击 1920x1080 画面坐标，用于关闭详情、策略选择等。每回合的准备操作使用 ready。
9. drag         args: {"fromX": 整数, "fromY": 整数, "toX": 整数, "toY": 整数}
   任意两点平滑拖拽（拖装备、场上换位、拖回整备区）。
10. ready       args: {"allowUnspent"?: boolean}
    点击「准备就绪」并处理确认弹窗。金币尽量花完但不强制归零：若已冻结商店、或剩余金币无合适购买/升本项，传 {"allowUnspent": true} 即可带余钱准备并自动确认弹窗。
11. inspect_operator args: {"name"?: "干员名", "slot"?: 1~6, "benchSlot"?: 1~10, "x"?: 整数, "y"?: 整数}
    传 name 优先查本赛季的卫戍特质（初始和精锐）。传 slot、benchSlot 或坐标可打开当前实机详情。
12. inspect_covenant args: {"name"?: "盟约名", "ingame"?: false, "x"?: 整数, "y"?: 整数}
    查询盟约效果与所需人数：传 name 默认 0ms 查 PRTS 盟约库；传 ingame:true 或盟约徽章坐标会在游戏内点击该盟约查看实时效果并自动关闭。
13. check_banned_covenants args: {}
    点击屏幕上方偏左 (500, 45) 查看本局禁用的盟约弹窗，读取禁用列表后自动关闭（建议第 1 回合查一次即可，避免追被 ban 的体系）。
14. save_memory args: {"kind": "lesson"|"map"|"operator", "name"?: "名称", "text": "要点内容"}
    将地图要点、干员特质或战术教训永久写入本地记忆库。
15. wait        args: {"seconds": 1~12}
    等待数秒（如等待战斗推进、动画或队友准备）。
16. inspect_tile args: {"x": 整数, "y": 整数}
    休整中长按画面上明确可见的地块，从右上角读取地块说明。地面敌人绕过围墙，应沿实际可通行路线布阵。
17. simulate    args: {"add"?: ["干员名"], "remove"?: ["干员名"]}
    0ms 本地推演：在当前盘面基础上增减指定干员，立刻算出盟约激活状态、数值加成与本回合预计叠层（不点屏幕）。`;

/**
 * 执行器基本操作集合：所有物理动作执行前都通过 captureFresh 获取最新帧，严格走 GameInput 护栏。
 */
export function createPrimitives({
  control,
  observe,
  calibration = null,
  memory = null,
  covenantCache = null,
  catalog = null,
  getMatchState = null,
  isShopFrozen = null,
  tracker = null,
  prtsLookup = lookupPrtsOperator,
  signal,
  pause = ms => delay(ms, undefined, { signal })
}) {
  const buttons = { ...DEFAULT_BUTTONS, ...(calibration?.buttons ?? {}) };

  async function freshFrame() {
    signal?.throwIfAborted();
    return control.capture();
  }

  function ordinaryPoint(pt, frame) {
    const safe = clampPoint(pt.x, pt.y, frame.width, frame.height);
    const inReadyArea = [buttons.ready, DEFAULT_BUTTONS.ready].some(point =>
      Math.abs(point.x - safe.x) <= 120 && Math.abs(point.y - safe.y) <= 45);
    if (inReadyArea) throw new Error('准备就绪请使用 ready，它会核对本回合金币');
    return safe;
  }

  async function clickAt(pt, settleMs = 320) {
    const frame = await freshFrame();
    const safe = ordinaryPoint(pt, frame);
    await control.apply(frame, { from: safe, expiresAt: frame.capturedAt + 1450 });
    if (settleMs > 0) await pause(settleMs);
    return safe;
  }

  async function execute(tool, args = {}) {
    let input;
    if (['click', 'drag', 'deploy', 'sell', 'upgrade', 'refresh', 'freeze', 'toggle_shop', 'ready'].includes(tool)) {
      input = await observe({ grid: false });
      const { view } = input;
      if (view?.freeRecruit) return { ok: false, tool, error: '免费招募待领取，请使用 buy 选择奖励槽位' };
      if (view?.phase === 'confirm-dialog') return { ok: false, tool, error: '当前已有准备确认弹窗，交由执行器依据金币处理' };
    }
    switch (tool) {
      case 'click': {
        const pt = await clickAt(clampPoint(args.x, args.y), 350);
        return { ok: true, tool, clicked: pt };
      }

      case 'drag': {
        const frame = await freshFrame();
        const from = ordinaryPoint({ x: args.fromX, y: args.fromY }, frame);
        const to = ordinaryPoint({ x: args.toX, y: args.toY }, frame);
        await control.apply(frame, { from, to, expiresAt: frame.capturedAt + 1450 });
        await pause(400);
        return { ok: true, tool, from, to };
      }

      case 'deploy': {
        const before = await observe({ grid: false });
        const layout = before.view?.open ? calibration?.openShop : calibration;
        const from = resolveBenchPoint(args, calibration, before.view?.open);
        const target = resolveBoardTarget(args, layout);
        const face = facePointFor({ x: target.point.x, y: target.point.y, facing: target.facing });
        const frame = await freshFrame();
        await control.apply(frame, {
          from: ordinaryPoint(from, frame),
          to: ordinaryPoint(target.point, frame),
          face: ordinaryPoint(face, frame),
          expiresAt: frame.capturedAt + 2350
        });
        await pause(650);
        const after = await observe({ grid: false });
        const beforePlaces = before.view?.places ?? null;
        const afterPlaces = after.view?.places ?? null;
        const beforeCredits = before.view?.credits ?? null;
        const afterCredits = after.view?.credits ?? null;
        const deployed = beforePlaces !== null && afterPlaces !== null && afterPlaces < beforePlaces;
        const soldByMistake = beforeCredits != null && afterCredits != null && afterCredits > beforeCredits;
        if (soldByMistake) tracker?.clearHeld();
        return {
          ok: (deployed || beforePlaces === null) && !soldByMistake,
          tool,
          from,
          to: target.point,
          tileId: target.tileId,
          facing: target.facing,
          placesBefore: beforePlaces,
          placesAfter: afterPlaces,
          creditsBefore: beforeCredits,
          creditsAfter: afterCredits,
          note: soldByMistake
            ? `警告：资金增加(${beforeCredits}→${afterCredits})，拖拽可能误触了出售区而非部署！`
            : deployed
              ? `部署成功，剩余可放置 ${beforePlaces}→${afterPlaces}`
              : (after.view?.detailOpen
                ? `未能落下（打开了 ${after.view.detailOperator?.name || '干员/设施'} 详情，可能职分与地块不匹配或格子已被占用）`
                : '未检测到可放置人数减少，可能目标格不可放、已占位或整备槽为空')
        };
      }

      case 'buy': {
        const slot = Number(args.slot);
        if (!Number.isInteger(slot) || slot < 1 || slot > 6) {
          return { ok: false, tool, error: 'slot 必须是 1 到 6 的整数' };
        }
        const before = await observe({ grid: false });
        const beforeView = before.view;
        const pending = beforeView?.confirmation;
        const shopCard = (pending?.slot === slot ? pending : beforeView?.shop?.find(c => c.slot === slot)) ?? null;
        if (!beforeView?.open || !Number.isInteger(beforeView.credits) || !Number.isInteger(shopCard?.cost)
          || shopCard.cost > beforeView.credits || (beforeView.freeRecruit ? !shopCard.free : shopCard.cost < 1)) {
          return { ok: false, tool, slot, error: '当前槽位、费用或资金未确认' };
        }
        if (pending?.slot !== slot) await clickAt(shopCard.point, 450);
        let mid = pending?.slot === slot ? before : await observe({ grid: false });
        for (let i = 0; i < 2 && !mid.view; i++) {
          await pause(320);
          mid = await observe({ grid: false });
        }
        const detailText = mid.view?.confirmation?.detailText || mid.view?.detailPanelText || '';
        const selected = mid.view?.confirmation;
        const matches = sameCard(selected, shopCard);
        const card = matches && !selected.unidentifiedConfirm
          ? { ...shopCard, ...selected, cost: shopCard.cost, factions: [...new Set([...(shopCard.factions ?? []), ...(selected.factions ?? [])])] }
          : shopCard;
        let after = mid;
        if (!purchaseConfirmed(beforeView, card, mid.view)) {
          if (!matches || (shopCard.free && !selected.free)) {
            return { ok: false, tool, slot, error: '未确认这个槽位的招募详情' };
          }
          await clickAt(selected.point, 750);
          after = await observe({ grid: false });
          for (let i = 0; i < 4 && !purchaseConfirmed(beforeView, card, after.view); i++) {
            await pause(350);
            after = await observe({ grid: false });
          }
        }
        const bought = purchaseConfirmed(beforeView, card, after.view);
        if (bought) memory?.learnOperator?.(card, { bought: true, detailText });
        const promotion = bought ? tracker?.recordBuy(card, beforeView.round) : null;
        return {
          ok: bought,
          tool,
          slot,
          operator: card.name,
          free: Boolean(card.free),
          promoted: Boolean(promotion?.promoted),
          rewardVisible: Boolean(after.view?.freeRecruit),
          creditsBefore: beforeView.credits,
          creditsAfter: after.view?.credits ?? null,
          detailText,
          note: bought
            ? `已${card.free ? '免费获得' : '购入'}「${card.name}」，资金 ${beforeView.credits}→${after.view?.credits}`
            : '未验证商店和资金的预期变化'
        };
      }

      case 'upgrade': {
        const times = Math.max(1, Math.min(3, Number.isInteger(args.times) ? args.times : 1));
        const before = await observe({ grid: false });
        let current = before;
        let succeeded = 0;
        for (let i = 0; i < times; i++) {
          const view = current.view;
          if (view?.phase !== 'rest' || view.round !== before.view?.round || !view.open || view.detailOpen || view.freeRecruit
            || !view.upgradePoint || !Number.isInteger(view.upgradeCost) || !Number.isInteger(view.credits) || view.upgradeCost > view.credits) break;
          await clickAt(view.upgradePoint, 400);
          current = await observe({ grid: false });
          if (!upgradeConfirmed(view, current.view) && current.view?.phase === 'rest' && current.view.round === view.round
            && current.view.credits === view.credits && current.view.upgradeConfirmPoint) {
            await clickAt(current.view.upgradeConfirmPoint, 550);
          }
          for (let attempt = 0; attempt < 3 && !upgradeConfirmed(view, current.view); attempt++) {
            await pause(220);
            current = await observe({ grid: false });
          }
          if (!upgradeConfirmed(view, current.view)) break;
          succeeded++;
          tracker?.recordUpgrade(view.round, view.upgradeCost);
        }
        const lastCredits = current.view?.credits ?? null;
        return {
          ok: succeeded > 0,
          tool,
          requested: times,
          succeeded,
          creditsBefore: before.view?.credits ?? null,
          creditsAfter: lastCredits,
          screenText: succeeded > 0 ? undefined : current.debugLines?.slice(0, 8).join(' / '),
          note: succeeded > 0 ? `升本成功 ${succeeded} 次，剩余资金 ${lastCredits}` : '未确认调度中心升级结果'
        };
      }

      case 'refresh': {
        const before = input.view;
        if (before?.phase !== 'rest' || !before.open || before.detailOpen || before.confirmation
          || !Number.isInteger(before.credits) || !Number.isInteger(before.refreshCost) || before.credits < before.refreshCost) {
          return { ok: false, tool, error: '当前商店、刷新费用或金币未确认' };
        }
        await clickAt(before.refreshPoint ?? buttons.refresh, 550);
        const after = await observe({ grid: false });
        const ok = refreshConfirmed(before, after.view);
        return {
          ok,
          tool,
          creditsBefore: before.credits,
          creditsAfter: after.view?.credits ?? null,
          note: ok ? `刷新成功，剩余资金 ${after.view.credits}` : '刷新未扣费（可能资金不足或商店未展开）'
        };
      }

      case 'freeze': {
        const before = input.view;
        if (before?.phase !== 'rest' || !before.open || before.detailOpen || before.confirmation) {
          return { ok: false, tool, error: '当前商店未展开或被弹窗遮挡，无法冻结' };
        }
        await clickAt(before.freezePoint ?? buttons.freeze, 380);
        return { ok: true, tool, frozen: true, note: '已点击冻结按钮锁定商店（请直接 ready，切勿再 refresh 冲掉冻结）' };
      }

      case 'toggle_shop': {
        const before = await observe({ grid: false });
        if (before.view?.phase !== 'rest' || before.view.detailOpen || before.view.confirmation) {
          return { ok: false, tool, error: '当前商店切换控件被遮挡或不可确认' };
        }
        const pt = before.view?.toggleShopPoint ?? buttons.toggleShop;
        // 商店展开/收起滑出动画约需 650~850ms，等动画落稳再读商店卡池以解锁纯文本极速决策
        await clickAt(pt, 850);
        let after = await observe({ grid: false });
        const targetOpen = !before.view.open;
        if (!shopToggleConfirmed(before.view, targetOpen, after.view)) {
          await pause(450);
          after = await observe({ grid: false });
        }
        return {
          ok: shopToggleConfirmed(before.view, targetOpen, after.view),
          tool,
          openBefore: before.view?.open ?? null,
          openAfter: after.view?.open ?? null,
          shopCount: after.view?.shop?.length ?? 0
        };
      }

      case 'sell': {
        const before = await observe({ grid: false });
        const from = resolveBenchPoint(args, calibration, before.view?.open);
        const to = Number.isFinite(Number(args.toX)) && Number.isFinite(Number(args.toY))
          ? clampPoint(args.toX, args.toY)
          : buttons.sellDrop;
        const frame = await freshFrame();
        await control.apply(frame, {
          from: ordinaryPoint(from, frame),
          to: ordinaryPoint(to, frame),
          expiresAt: frame.capturedAt + 1450
        });
        await pause(500);
        const after = await observe({ grid: false });
        const beforeCredits = before.view?.credits ?? null;
        const afterCredits = after.view?.credits ?? null;
        const gained = (beforeCredits != null && afterCredits != null) ? afterCredits - beforeCredits : null;
        const sold = gained === null || gained > 0;
        if (sold) {
          if (Number.isInteger(args.benchSlot) || args.name || args.tileId) {
            tracker?.recordSell?.({ benchSlot: args.benchSlot ?? null, name: args.name ?? null, tileId: args.tileId ?? null, round: before.view?.round ?? null });
          } else {
            tracker?.clearHeld();
          }
        }
        return {
          ok: sold,
          tool,
          from,
          to,
          creditsBefore: beforeCredits,
          creditsAfter: afterCredits,
          gained,
          note: sold
            ? `已出售干员，资金 ${beforeCredits ?? '?'}→${afterCredits ?? '?'}`
            : '未检测到出售后金币增加，可能该整备槽为空或未拖至出售区'
        };
      }

      case 'ready': {
        const { frame, view } = input;
        const allowUnspent = Boolean(args?.allowUnspent === true || isShopFrozen?.());
        if (!canPrepare(view, { allowUnspent })) {
          return { ok: false, tool, error: creditBlockReason(view?.credits, { allowUnspent }) ?? '当前画面不能准备' };
        }
        await control.apply(frame, { from: view.readyPoint ?? buttons.ready, expiresAt: frame.capturedAt + 1450 });
        await pause(550);
        const after = await observe({ grid: false });
        if (after.view?.phase === 'confirm-dialog') {
          const confirmed = canConfirmPreparation(after.view, true, { allowUnspent });
          const point = confirmed ? after.view.confirmPoint : after.view.cancelPoint;
          await control.apply(after.frame, { from: point, expiresAt: after.frame.capturedAt + 1450 });
          await pause(500);
          if (!confirmed) return { ok: false, tool, error: '准备弹窗提示尚有金币，已取消准备' };
          return {
            ok: true,
            tool,
            allowUnspent,
            dismissedDialog: true,
            note: allowUnspent && view.credits > 0 ? `已保留余钱(${view.credits}金)并确认进入战斗` : '已点准备就绪并确认弹窗'
          };
        }
        return { ok: true, tool, allowUnspent, dismissedDialog: false, note: '已点准备就绪' };
      }

      case 'inspect_tile': {
        const pt = clampPoint(args.x, args.y);
        const before = await observe({ grid: false });
        if (before.view?.phase !== 'rest' || before.view.detailOpen || before.view.freeRecruit || !before.frame) {
          return { ok: false, tool, error: '需要可确认的无弹窗休整画面' };
        }
        if (pt.x < 325 || pt.x > 1680 || pt.y < 225 || pt.y > (before.view.open ? 575 : 760)) {
          return { ok: false, tool, error: '坐标不在可见棋盘范围内' };
        }
        const frame = await freshFrame();
        const held = await control.apply(frame, { from: pt, holdMs: 750 });
        if (!held?.jpeg) return { ok: false, tool, error: '没有取得长按期间的画面' };
        const { terrainHint } = await observe({ grid: false, captured: held });
        if (!terrainHint || terrainHint === before.terrainHint || (terrainHint.match(/\p{Script=Han}/gu)?.length ?? 0) < 4) {
          return { ok: false, tool, error: '右上角没有可确认的地块说明', observedText: terrainHint?.slice(0, 180) };
        }
        return { ok: true, tool, point: pt, text: terrainHint };
      }

      case 'inspect_operator': {
        if (typeof args.name === 'string' && args.name.trim()) {
          const name = args.name.trim();
          const catOp = catalog?.getOperator?.(name);
          if (catOp) {
            return {
              ok: true,
              tool,
              source: 'catalog',
              operator: {
                name: catOp.name,
                tier: catOp.tier,
                price: catOp.price,
                position: catOp.position,
                role: catOp.role,
                profession: catOp.subProfession || catOp.profession,
                factions: catOp.bonds,
                traitNormal: catOp.garrisonsNormal?.[0]?.desc || catOp.prtsTrait1 || '',
                traitGolden: catOp.garrisonsGolden?.[0]?.desc || catOp.prtsTrait2 || ''
              },
              note: `[本地库] ${catOp.name}(${catOp.tier}阶/${catOp.position === 'MELEE' ? '近战' : '远程'}/${catOp.bonds.join('/')}): ${catOp.garrisonsNormal?.[0]?.desc || catOp.prtsTrait1 || ''}`
            };
          }
          const mem = memory?.lookupOperator?.(name);
          const protocolTrait = covenantCache?.lookupOperatorTrait?.(name);
          if (protocolTrait) {
            return {
              ok: true, tool, source: 'prts-protocol',
              operator: { ...mem, name, factions: protocolTrait.covenants, protocolTrait }
            };
          }
          if (mem?.traitText) {
            return { ok: true, tool, source: 'memory', operator: mem };
          }
          const prts = prtsLookup ? await prtsLookup(name, { signal, timeoutMs: 3000 }) : null;
          if (prts) {
            memory?.learnOperator?.(
              { id: `prts_${name}`, name: prts.name, role: prts.role, tier: 2, factions: prts.factions },
              { bought: false, detailText: prts.traitText }
            );
            return { ok: true, tool, source: 'prts', operator: prts };
          }
          return { ok: false, tool, error: `本地记忆与 PRTS 未查到「${name}」` };
        }
        const before = await observe({ grid: false });
        if (before.view?.phase === 'confirm-dialog') return { ok: false, tool, error: '当前画面已有准备确认弹窗' };
        const pt = Number.isInteger(args.slot)
          ? before.view?.shop?.find(card => card.slot === args.slot)?.point
          : (Number.isInteger(args.benchSlot) ? resolveBenchPoint(args, calibration, before.view?.open) : clampPoint(args.x, args.y));
        if (!pt) return { ok: false, tool, error: '当前商店槽位未确认' };
        await clickAt(pt, 450);
        const inspected = await observe({ grid: false });
        const detailText = inspected.view?.confirmation?.detailText || inspected.view?.detailPanelText || '';
        const op = inspected.view?.confirmation || inspected.view?.detailOperator || null;
        if (op && detailText && memory) {
          memory.learnOperator(op, { bought: false, detailText });
        }
        // 自动点右上安全空白处 (1580, 140) 关闭详情面板，严禁点屏幕中央 (960, 460) 以防误触出售按钮
        let closed = false;
        if (inspected.view?.detailOpen && args.autoClose !== false) {
          await clickAt(buttons.safeDismiss, 280);
          const afterClose = await observe({ grid: false });
          closed = !afterClose.view?.detailOpen;
        }
        return {
          ok: Boolean(detailText || op),
          tool,
          source: 'ingame',
          operator: op ? { name: op.name, role: op.role, factions: op.factions } : null,
          detailText,
          closed,
          creditsBefore: before.view?.credits ?? null,
          note: closed
            ? '已读取左侧详情并自动安全关闭（可直接继续部署或购买）'
            : '左侧详情已打开（如需关闭请点右上空白背景 1580,140，严禁点屏幕中央 960,460 以防误卖）'
        };
      }

      case 'inspect_covenant': {
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        const wantIngame = args.ingame === true || (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y)));
        if (name && !wantIngame) {
          const catBond = catalog?.getBond?.(name);
          if (catBond) {
            return {
              ok: true,
              tool,
              source: 'catalog',
              name: catBond.name,
              required: catBond.activeCount,
              thresholds: catBond.thresholds,
              countsHand: catBond.countsHand,
              noStack: catBond.noStack,
              formula: catBond.formula?.raw || '',
              effect: catBond.prtsEffect || catBond.desc,
              note: `[本地库] ${catBond.name}(${catBond.thresholds.join('/')}人${catBond.countsHand ? ',整备区也计入' : ''}): ${(catBond.prtsEffect || catBond.desc).slice(0, 160)}`
            };
          }
          const cached = covenantCache?.lookupCovenant?.(name);
          if (cached) {
            return {
              ok: true,
              tool,
              source: 'prts',
              name: cached.name,
              required: cached.required,
              effect: cached.effect,
              operators: (cached.operators ?? []).slice(0, 14),
              note: `[PRTS] ${cached.name}(需${cached.required}人)：${cached.effect}`
            };
          }
          const builtin = CORE_FACTIONS[name] ?? SECONDARY_FACTIONS[name];
          if (builtin) {
            return {
              ok: true,
              tool,
              source: 'builtin',
              name,
              required: builtin.thresholds?.[0] ?? 2,
              thresholds: builtin.thresholds,
              effect: builtin.effect,
              note: `${name}(${(builtin.thresholds ?? []).join('/')}人)：${builtin.effect}`
            };
          }
        }
        // 游戏内点击盟约徽章读取实时效果后自动点右上安全空白关闭
        const before = await observe({ grid: false });
        if (before.view?.phase === 'confirm-dialog') return { ok: false, tool, error: '当前画面已有准备确认弹窗' };
        let targetPt = null;
        if (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))) {
          targetPt = clampPoint(args.x, args.y);
        } else {
          const badge = (before.view?.covenants ?? []).find(c => !name || c.name === name);
          if (badge?.point) targetPt = badge.point;
        }
        if (!targetPt) {
          return { ok: false, tool, error: name ? `PRTS 与当前屏幕均未找到盟约「${name}」` : '请传 name 或盟约徽章坐标 (x, y)' };
        }
        await clickAt(targetPt, 450);
        const after = await observe({ grid: false });
        const rawLines = (after.debugLines ?? []).slice(0, 14);
        const rawText = rawLines.join(' ');
        const activeHint = rawText.includes('已激活') ? true : (rawText.includes('未激活') ? false : null);
        await clickAt(buttons.safeDismiss, 250);
        return {
          ok: rawLines.length > 0,
          tool,
          source: 'ingame',
          name: name || extractFactionsFromText(rawText)[0] || '',
          active: activeHint,
          text: rawText.slice(0, 260),
          note: `游戏内盟约详情：${rawText.slice(0, 180)}`
        };
      }

      case 'check_banned_covenants': {
        await clickAt(buttons.bannedCovenants, 480);
        const after = await observe({ grid: false });
        const rawLines = (after.debugLines ?? []).slice(0, 18);
        const joined = rawLines.join(' ');
        const banned = extractFactionsFromText(joined);
        const bannedOperators = listBannedOperatorsFromCache(covenantCache, banned);
        // 点击右上安全空白处关闭禁用盟约弹窗
        await clickAt(buttons.safeDismiss, 260);
        return {
          ok: true,
          tool,
          banned,
          bannedOperators: bannedOperators.slice(0, 20),
          bannedOperatorsCount: bannedOperators.length,
          rawLines: rawLines.slice(0, 12),
          note: banned.length
            ? `本局禁用盟约：${banned.join('、')}（仅当干员全部所属盟约均被禁时才移出卡池${bannedOperators.length ? `，共移出约 ${bannedOperators.length} 名干员` : ''}）`
            : `已查看禁用盟约弹窗（OCR 文本：${rawLines.slice(0, 6).join(' / ') || '无'}）`
        };
      }

      case 'save_memory': {
        const text = String(args.text ?? '').trim();
        if (!text) return { ok: false, tool, error: '记忆内容不能为空' };
        if (!memory) return { ok: false, tool, error: '未挂载本地记忆存储' };
        if (args.kind === 'operator' && args.name) {
          memory.learnOperator({ id: `note_${args.name}`, name: String(args.name).trim(), role: 'damage', factions: [] }, { bought: false, detailText: text });
        } else {
          const prefix = args.kind === 'map' ? `[地图${args.name ? ':' + args.name : ''}] ` : '';
          memory.recordMatch({ outcome: 'note', lesson: `${prefix}${text}` });
        }
        return { ok: true, tool, saved: text.slice(0, 80) };
      }

      case 'simulate': {
        const catData = catalog?.read?.() ?? null;
        const base = typeof getMatchState === 'function' ? getMatchState() : { deployed: [], bench: [] };
        const removeSet = new Set(Array.isArray(args.remove) ? args.remove.map(s => String(s).trim()) : []);
        const nextDeployed = (base.deployed ?? []).filter(u => !removeSet.has(u.name));
        for (const name of (Array.isArray(args.add) ? args.add : [])) {
          const clean = String(name ?? '').trim();
          if (clean) nextDeployed.push({ name: clean });
        }
        const evaluated = evaluateBoard({ ...base, deployed: nextDeployed }, catData);
        const brief = formatSimulatorBrief({ baseline: evaluated, benchPlans: [], shopPlans: [], elapsedMs: 0 });
        return {
          ok: true,
          tool,
          activeBonds: evaluated.activeBonds,
          inactiveBonds: evaluated.inactiveBonds,
          totalExpectedMin: evaluated.totalExpectedMin,
          totalExpectedMax: evaluated.totalExpectedMax,
          note: brief.slice(0, 320)
        };
      }

      case 'wait': {
        const seconds = Math.max(1, Math.min(12, Number(args.seconds) || 3));
        await pause(seconds * 1000);
        return { ok: true, tool, waitedSeconds: seconds };
      }

      default:
        return { ok: false, tool, error: `未知工具：${tool}` };
    }
  }

  return { execute };
}
