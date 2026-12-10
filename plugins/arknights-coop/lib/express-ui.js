import { fallbackOperator, matchOperatorName } from './operators.js';
import { extractFactionsFromText } from './stronghold-knowledge.js';
import { getDeploymentLayout } from './calibration.js';

const point = (x, y) => ({ x: Math.round(x), y: Math.round(y) });
const number = (id, x, y, width, height, mask = 'gold') => ({ id, x, y, width, height, mask });
// Top badges are centered as a group and shift half a slot when a badge appears.
const topBadgeCenters = Array.from({ length: 13 }, (_, i) => 600 + i * 60);

export const expressCrops = [
  number('mode', 214, 32, 108, 29, 'orange'),
  number('round', 734, 36, 31, 26, 'dark'),
  number('hp', 1190, 36, 76, 29, 'gray'),
  number('money', 1779, 778, 38, 30),
  number('cost1', 835, 781, 27, 28, 'price'),
  number('cost2', 1078, 781, 28, 28, 'price'),
  number('cost3', 1320, 781, 28, 28, 'price'),
  number('cost4', 1563, 781, 28, 28, 'price'),
  number('costLeft1', 592, 781, 28, 28, 'price'),
  number('costLeft2', 349, 781, 28, 28, 'price'),
  number('upgrade', 570, 784, 28, 30, 'price'),
  number('upgradeLeft1', 327, 784, 28, 30, 'price'),
  number('upgradeLeft2', 84, 784, 28, 30, 'price'),
  number('refresh', 1779, 636, 31, 25, 'price'),
  number('placesOpen', 1876, 572, 34, 28, 'white'),
  number('placesClosed', 1876, 685, 34, 28, 'white'),
  ...topBadgeCenters.map((x, i) => number('stack' + i, x - 17, 148, 34, 25, 'white')),
  number('cleared', 188, 449, 108, 120, 'score')
];

const BENCH_DARK_THRESHOLD = 18;
const BOARD_TILE_BORDER_IDS = new Set(['g_choke_2', 'g_open_right', 'g_wall_right']);

export function expressProbesFor(calibration) {
  const probes = (slots, prefix) => (slots ?? [])
    .filter(slot => slot.x >= 30 && slot.x <= 1890 && slot.y >= 40 && slot.y <= 1020)
    .map(slot => ({
      id: `${prefix}${slot.slot}`,
      x: slot.x - 24,
      y: slot.y - 35,
      width: 48,
      height: 82
    }));
  const seenTiles = new Set();
  const tileProbes = [];
  for (const tile of [...(calibration?.boardTiles ?? []), ...(calibration?.openShop?.boardTiles ?? [])]) {
    if (!tile?.id || tile.deployable === false || seenTiles.has(tile.id)) continue;
    if (tile.x < 44 || tile.x > 1876 || tile.y < 60 || tile.y > 1000) continue;
    seenTiles.add(tile.id);
    tileProbes.push({
      id: `tile_${tile.id}`,
      x: tile.x - 36,
      y: tile.y - 52,
      width: 72,
      height: 78
    });
  }
  return [
    number('ready_button', 1701, 146, 179, 49, 'pink'),
    ...probes(calibration?.benchSlots, 'bench_'),
    ...probes(calibration?.openShop?.benchSlots, 'open_bench_'),
    ...tileProbes
  ].slice(0, 36);
}

const shopColumns = [[188, 'costLeft2'], [431, 'costLeft1'], [676, 'cost1'], [919, 'cost2'], [1161, 'cost3'], [1403, 'cost4']];
const upgradePriceCrops = ['upgrade', 'upgradeLeft1', 'upgradeLeft2'];
const recruitConfirmLabel = /确认(?:购买|招募|领取|获得|选择)|领取奖励/;
const freeRecruitLabel = /(?:免费(?:招募|调度|获得|获取)|特殊(?:招募|调度)|晋升奖励|精锐奖励)/;
const digits = value => typeof value === 'string' && /^\d{1,2}$/.test(value) ? Number(value) : null;
const normal = value => String(value ?? '').normalize('NFKC').replace(/\s/g, '');

function restoreCoordinates(ocr, { width, height }) {
  if (!Array.isArray(ocr?.lines)) return [];
  if (!ocr.angle) return ocr.lines;
  const angle = ocr.angle * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return ocr.lines.map(line => ({
    ...line,
    words: (line.words ?? []).map(word => {
      const x = (word.x + word.width / 2) - width / 2;
      const y = (word.y + word.height / 2) - height / 2;
      return {
        ...word,
        x: width / 2 + x * cos - y * sin - word.width / 2,
        y: height / 2 + x * sin + y * cos - word.height / 2
      };
    })
  }));
}

function readCovenantBadges(lines, crops) {
  const topBadges = topBadgeCenters.flatMap((x, index) => {
    const labelWords = wordsInArea(lines, x - 55, 171, x + 55, 204)
      .sort((a, b) => a.x - b.x);
    const text = normal(labelWords.map(word => word.text).join(''));
    const names = extractFactionsFromText(text);
    if (names.length !== 1) return [];
    const name = names[0];
    const first = text.indexOf(name);
    const coordinates = labelWords.flatMap(word => [...normal(word.text)].map(() => word.x + word.width / 2));
    const center = (coordinates[first] + coordinates[first + name.length - 1]) / 2;
    if (Math.abs(center - x) > 24) return [];
    const matchingLine = lines.find(line => {
      const matches = extractFactionsFromText(line.words?.map(word => word.text).join(''));
      return matches.length === 1 && matches[0] === name
        && line.words.some(word => Math.abs(word.x + word.width / 2 - x) <= 58
          && word.y + word.height / 2 >= 166 && word.y + word.height / 2 <= 203);
    });
    const colorPct = Number.isFinite(matchingLine?.colorPct) ? matchingLine.colorPct : null;
    const values = new Set(wordsInArea(lines, x - 21, 146, x + 21, 173)
      .map(word => word.text).filter(text => /^\d{1,3}$/.test(text)));
    const localized = crops['stack' + index];
    const value = values.size === 1 ? [...values][0] : localized;
    const stacks = /^\d{1,3}$/.test(value ?? '') ? Number(value) : null;
    return [{ name, active: colorPct === null ? null : colorPct >= 24, colorPct, placement: 'top', point: point(x, 186), stacks }];
  });
  const badges = [...topBadges];
  const seen = new Set(badges.map(badge => badge.name));
  for (const line of lines) {
    const words = (line.words ?? []).filter(w => {
      const cx = w.x + w.width / 2;
      const cy = w.y + w.height / 2;
      const inLeft = cx >= 0 && cx <= 280 && cy >= 165 && cy <= 760;
      const inTop = cx >= 200 && cx <= 1680 && cy >= 70 && cy <= 195;
      return inLeft || inTop;
    });
    if (!words.length) continue;
    const text = normal(words.sort((a, b) => a.x - b.x).map(w => w.text).join(''));
    const names = extractFactionsFromText(text);
    if (names.length !== 1) continue;
    const minX = Math.min(...words.map(w => w.x));
    const minY = Math.min(...words.map(w => w.y));
    const maxX = Math.max(...words.map(w => w.x + w.width));
    const maxY = Math.max(...words.map(w => w.y + w.height));
    const colorPct = Number.isFinite(line.colorPct) ? line.colorPct : null;
    const isTop = (minY + maxY) / 2 <= 195;
    const activeThreshold = isTop ? 24 : 16;
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      badges.push({
        name,
        // 仅当图标本身高饱和彩色占比达到阈值才判为已激活，避免把沙漠/暖色背景误判为激活
        active: colorPct === null ? null : colorPct >= activeThreshold,
        colorPct,
        placement: isTop ? 'top' : 'left',
        point: point((minX + maxX) / 2, (minY + maxY) / 2),
        stacks: null
      });
    }
  }
  return badges;
}

function wordsInArea(lines, left, top, right, bottom) {
  return lines.flatMap(line => (line.words ?? []).filter(word => {
    const x = word.x + word.width / 2;
    const y = word.y + word.height / 2;
    return x >= left && x <= right && y >= top && y <= bottom;
  }));
}

function areaText(lines, left, top, right, bottom) {
  return lines.map(line => normal((line.words ?? []).filter(word => {
    const x = word.x + word.width / 2;
    const y = word.y + word.height / 2;
    return x >= left && x <= right && y >= top && y <= bottom;
  }).sort((a, b) => a.x - b.x).map(word => word.text).join(''))).join('');
}

function readPlacementHud(lines, crops, visualReady) {
  // 收起商店后该行下移。分别读取两个窄条，以免串进刷新和冻结按钮。
  for (const [top, bottom, key] of [[548, 620, 'placesOpen'], [658, 730, 'placesClosed']]) {
    const text = normal(wordsInArea(lines, 1640, top, 1915, bottom)
      .sort((a, b) => a.x - b.x).map(word => word.text).join(''));
    const match = text.match(/剩余可放置角色:?([0-8])(?!\d)/);
    const value = match?.[1] ?? (/剩余.{1,4}角色/.test(text) && /^[0-8]$/.test(crops[key] ?? '') ? crops[key] : null);
    if (value !== null) return { places: Number(value), shopOpen: key === 'placesOpen' };
  }
  if (visualReady && /^\d{1,2}$/.test(crops.money ?? '')) {
    const opened = /^[0-8]$/.test(crops.placesOpen ?? '');
    const closed = /^[0-8]$/.test(crops.placesClosed ?? '');
    if (opened !== closed) return { places: Number(opened ? crops.placesOpen : crops.placesClosed), shopOpen: opened };
  }
  return null;
}

function findPatternPoint(lines, pattern, left, top, right, bottom) {
  for (const line of lines) {
    const inBox = (line.words ?? []).filter(word => {
      const x = word.x + word.width / 2;
      const y = word.y + word.height / 2;
      return x >= left && x <= right && y >= top && y <= bottom;
    }).sort((a, b) => a.x - b.x);
    if (!inBox.length) continue;
    const joined = normal(inBox.map(w => w.text).join(''));
    if (!pattern.test(joined)) continue;
    const matchingWords = inBox.filter(w => pattern.test(normal(w.text)));
    const group = matchingWords.length ? matchingWords : inBox;
    const minX = Math.min(...group.map(w => w.x));
    const minY = Math.min(...group.map(w => w.y));
    const maxX = Math.max(...group.map(w => w.x + w.width));
    const maxY = Math.max(...group.map(w => w.y + w.height));
    return point((minX + maxX) / 2, (minY + maxY) / 2);
  }
  return null;
}

function detectMode(lines, crops, hasRestAnchors) {
  const modeCrop = normal(crops.mode);
  const isExpressCrop = modeCrop.includes('极速')
    || (/^[极速模拟]{3,5}$/.test(modeCrop) && [...'极速模'].every(char => modeCrop.includes(char)));
  const header = areaText(lines, 150, 18, 360, 96);
  if (isExpressCrop || header.includes('极速模拟')) return 'express';
  const isAllianceCrop = modeCrop.includes('同盟')
    || (/^[同盟模拟]{3,5}$/.test(modeCrop) && [...'同盟模'].every(char => modeCrop.includes(char)));
  if (isAllianceCrop || header.includes('同盟模拟')) return 'alliance';
  // 详情背景压暗会漏掉「速」或把它读成别字。只有休整控件同时吻合时才接受。
  if (hasRestAnchors && /^极[\p{Script=Han}]{1,4}$/u.test(modeCrop)) return 'express';
  return null;
}

function detectConfirmDialog(lines, crops) {
  const center = areaText(lines, 340, 320, 1580, 620);
  if (!/(?:确认准备吗|进入战斗吗|不使用指令|尚有未使用|仍有未部署|是否确认进入)/.test(center)) return null;
  const confirmPoint = findPatternPoint(lines, /确认/, 960, 580, 1900, 780) ?? point(1440, 675);
  const cancelPoint = findPatternPoint(lines, /取消/, 20, 580, 960, 780) ?? point(480, 675);
  const noPromptPoint = findPatternPoint(lines, /本局不再提示/, 720, 500, 1220, 610);
  return {
    phase: 'confirm-dialog',
    text: center,
    credits: digits(crops.money),
    unspentCredits: /(?:剩余|未使用|尚有|仍有).{0,12}(?:资金|金币|金钱)/.test(center),
    confirmPoint,
    cancelPoint,
    noPromptPoint
  };
}

function detectResult(lines, crops) {
  const full = areaText(lines, 0, 0, 1920, 1080);
  const hasStrongholdContext = /(?:卫戍|极速模拟|同盟模拟|联合模拟|本次模拟|模拟结算|模拟完成|防线)/.test(full);
  if (!hasStrongholdContext) return null;
  const title = areaText(lines, 180, 260, 800, 400);
  const roundsText = areaText(lines, 90, 402, 520, 585);
  const homePoint = findPatternPoint(lines, /返回主页/, 1450, 910, 1915, 1075);
  const scoreboard = Boolean(homePoint && /通过回合/.test(roundsText));
  const win = /(?:行动成功|模拟成功|模拟完成|取得胜利|卫戍成功)/.test(full);
  const loss = /(?:行动失败|模拟失败|防线失守|卫戍失败)/.test(full)
    || (scoreboard && /模拟中断/.test(title));
  if (win === loss) return null;
  const confirmPoint = homePoint ?? findPatternPoint(lines, /(?:确认|返回|继续|退出)/, 520, 720, 1860, 1040);
  const cleared = scoreboard ? roundsText.match(/通过回合(\d{1,2})/)?.[1] ?? crops.cleared : null;
  const peak = scoreboard ? areaText(lines, 1690, 783, 1870, 851) : '';
  return {
    phase: 'result',
    result: win ? 'win' : 'loss',
    ...(/^\d{1,2}$/.test(cleared ?? '') ? { roundsCleared: Number(cleared) } : {}),
    ...(/^\d{1,3}$/.test(peak) ? { peakStacks: Number(peak) } : {}),
    confirmPoint
  };
}

function detectOverlayChoice(lines) {
  const topBanner = areaText(lines, 420, 40, 1500, 260);
  const isStrategy = /(?:选择策略|核心策略|初始策略)/.test(topBanner);
  const isDraft = /(?:机变|三选一|精锐化|选择补给|选择装备|特勤|奖励选择)/.test(topBanner);
  if (!isStrategy && !isDraft) return null;
  const confirmPoint = findPatternPoint(lines, /(?:确认选择|确认|选择此项)/, 620, 740, 1340, 1040);
  const options = [];
  const zones = [
    [220, 260, 740, 820],
    [741, 260, 1180, 820],
    [1181, 260, 1700, 820]
  ];
  for (let i = 0; i < zones.length; i++) {
    const [l, t, r, b] = zones[i];
    const words = wordsInArea(lines, l, t, r, b);
    const text = areaText(lines, l, t, r, b);
    if (text.length >= 2 && words.length > 0) {
      const cx = (l + r) / 2;
      const cy = Math.min(720, Math.max(360, words.reduce((sum, w) => sum + w.y + w.height / 2, 0) / words.length));
      options.push({ index: i + 1, text, point: point(cx, cy) });
    }
  }
  return {
    phase: isStrategy ? 'strategy' : 'draft',
    options,
    confirmPoint
  };
}

function parseTimerSeconds(lines) {
  const text = areaText(lines, 820, 18, 1120, 96);
  const mmss = text.match(/(\d{1,2})[:：](\d{2})/);
  if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2]);
  const sec = text.match(/(?:剩余|倒计时)?(\d{1,3})[秒sS]/);
  if (sec) return Number(sec[1]);
  return null;
}

export function readTerrainHint(frame, ocr) {
  return areaText(restoreCoordinates(ocr, frame), 1450, 191, 1918, 332).slice(0, 550);
}

function readCombatProgress(lines) {
  const match = areaText(lines, 710, 25, 829, 65).match(/(\d{1,2})\/(\d{1,2})/);
  if (!match || Number(match[2]) < 1 || Number(match[1]) > Number(match[2])) return null;
  return { defeated: Number(match[1]), total: Number(match[2]) };
}

export function readExpressPage(frame, ocr, calibration = null, { promotionRewardRound = null, modeHint = null } = {}) {
  if (frame.width !== 1920 || frame.height !== 1080) return null;
  const { crops = {} } = ocr ?? {};
  const lines = restoreCoordinates(ocr, frame);

  const confirmDialog = detectConfirmDialog(lines, crops);
  if (confirmDialog) return confirmDialog;

  const resultView = detectResult(lines, crops);
  if (resultView) return resultView;

  const round = digits(crops.round);
  const combatProgress = readCombatProgress(lines);
  const readyText = areaText(lines, 1685, 134, 1900, 204);
  const visualReady = Number(ocr?.probes?.ready_button ?? 0) >= 50;
  const placement = readPlacementHud(lines, crops, visualReady);
  const places = placement?.places ?? null;
  const restReady = /(?:准(?:备)?就绪|准备就|备就绪)/.test(readyText)
    || (visualReady && places !== null && digits(crops.money) !== null);
  const pendingPurchase = recruitConfirmLabel.test(areaText(lines, 185, 934, 1650, 1075));
  const restAnchors = Boolean(round && (pendingPurchase || (restReady && places !== null)));
  const mode = detectMode(lines, crops, restAnchors)
    ?? (((restAnchors && digits(crops.money) !== null) || combatProgress) && ['express', 'alliance'].includes(modeHint) ? modeHint : null);
  if (!mode) return null;

  const overlay = detectOverlayChoice(lines);
  if (overlay && overlay.phase === 'strategy') {
    return { mode, round, ...overlay };
  }

  const maxRound = mode === 'express' ? 9 : 20;
  if (!round && overlay) return { mode, round, ...overlay };
  if (!round || round > maxRound) return combatProgress ? { phase: 'observing', mode, round: null, combatProgress } : null;

  const fullText = areaText(lines, 0, 0, 1920, 1080);
  // 点开干员详情/购买确认面板时，左侧会出现「攻(击)/防(御)/抗/费用」属性栏，背景变暗导致其余按钮 OCR 漏字
  const detailPanelText = areaText(lines, 0, 100, 620, 820);
  const terrainDetail = areaText(lines, 15, 220, 330, 370).match(/阻隔工事|射击台|源石流发生装置/)?.[0] ?? null;
  const detailOpen = Boolean(terrainDetail) || (/攻(?:击)?[\dO〇]+/i.test(detailPanelText) && /防(?:御)?[\dO〇]+/i.test(detailPanelText))
    || (/攻(?:击)?\d+/.test(fullText) && /防(?:御)?\d+/.test(fullText) && /(?:抗\d+|费用\d+|阻挡)/.test(fullText));
  const detailTitle = detailOpen ? areaText(lines, 15, 220, 320, 360) : '';
  const detailFactions = detailOpen ? extractFactionsFromText(detailPanelText) : [];
  const detailOperator = detailOpen && !terrainDetail
    ? (matchOperatorName(detailTitle)
      ?? matchOperatorName(detailPanelText)
      ?? fallbackOperator(detailTitle, 2, detailPanelText, detailFactions))
    : null;
  const collapseText = areaText(lines, 1680, 930, 1915, 1075);
  const hasCollapseLabel = /收起/.test(collapseText);
  const hasExpandLabel = /展开/.test(collapseText);
  const freezeAreaText = areaText(lines, 1520, 650, 1690, 730);
  const hasFreezeLabel = /冻结|解冻/.test(freezeAreaText);
  const shopFrozenHint = /已冻结|解冻|取消冻结/.test(freezeAreaText) ? true : null;
  const hasRefreshLabel = /刷新/.test(areaText(lines, 1720, 652, 1906, 728));
  const hasMoneyCrop = digits(crops.money) !== null;
  const freeRefreshBadge = /\bFREE/i.test(areaText(lines, 1720, 620, 1890, 670));
  const refreshCost = freeRefreshBadge ? 0 : digits(crops.refresh);
  const hasRefreshPrice = refreshCost !== null;
  const maxedUpgrade = findPatternPoint(lines, /已满级/, 25, 940, 193, 1040);
  const upgradeLabel = maxedUpgrade ?? findPatternPoint(lines, /(?:确认)?升级/, 45, 940, 660, 1040);
  const priceColumns = upgradePriceCrops.map((key, index) => digits(crops[key]) === null ? null : index)
    .filter(index => index !== null);
  // 调度中心跨级时会移到左边，整屏 OCR 偶尔只读到新位置的费用。
  const upgradeColumn = upgradeLabel ? (upgradeLabel.x < 205 ? 2 : upgradeLabel.x < 460 ? 1 : 0)
    : (priceColumns.length === 1 ? priceColumns[0] : null);
  const extraSlots = upgradeColumn ?? 0;
  const regularStart = 2 - extraSlots;
  const upgradeX = 582 - 243 * extraSlots;
  const upgradeCost = upgradeColumn === null || maxedUpgrade ? null : digits(crops[upgradePriceCrops[upgradeColumn]]);
  const hasUpgradeCrop = upgradeCost !== null;
  const zeroOffers = shopColumns.flatMap(([x, field], index) => {
    const name = areaText(lines, x + 5, 980, x + 225, 1055);
    return digits(crops[field]) === 0 && name && !/升级|调度中心|^LEVEL$/i.test(name) ? [index] : [];
  });
  const positiveCosts = shopColumns.slice(regularStart).filter(([, field]) => (digits(crops[field]) ?? 0) > 0).length;
  const explicitFree = freeRecruitLabel.test(areaText(lines, 200, 635, 1640, 1055));
  const namedOperators = round === promotionRewardRound ? shopColumns.flatMap(([x], index) => {
    const shelf = areaText(lines, x + 5, 980, x + 225, 1055);
    const factions = extractFactionsFromText(areaText(lines, x + 5, 935, x + 225, 992));
    return matchOperatorName(shelf) || (factions.length && fallbackOperator(shelf, 0, '', factions)) ? [index] : [];
  }) : [];
  const inferredReward = round === promotionRewardRound && restReady && hasMoneyCrop && positiveCosts === 0
    && (namedOperators.length === 3 || (pendingPurchase && namedOperators.length === 2));
  const freeRecruit = explicitFree || inferredReward || (restReady && hasMoneyCrop && zeroOffers.length >= 2 && positiveCosts === 0);
  if (overlay && !freeRecruit) return { mode, round, ...overlay };
  const freeStart = Math.min(regularStart, zeroOffers[0] ?? regularStart, inferredReward ? namedOperators[0] : regularStart);
  const columns = shopColumns.slice(freeRecruit ? freeStart : regularStart);
  const upgradeConfirmOpen = /确认升级|调度中心/.test(fullText);
  // 战斗期间商店/资金/刷新/升级数字栏均不显示；只要资金+刷新/升级数字同时可读即必定仍在休整期（含点开升本/干员压暗态）
  const shopHudPresent = hasMoneyCrop && (hasRefreshPrice || hasUpgradeCrop || upgradeConfirmOpen);
  const rest = freeRecruit || restReady || hasRefreshLabel || hasFreezeLabel || hasExpandLabel || hasCollapseLabel || pendingPurchase || (detailOpen && hasMoneyCrop) || shopHudPresent;
  if (!rest || (places === null && !detailOpen && !shopHudPresent && !freeRecruit)) {
    const fullTop = areaText(lines, 650, 16, 1300, 120);
    const battlePhase = /联防/.test(fullTop) ? 'defense' : 'observing';
    return { phase: battlePhase, mode, round, ...(combatProgress ? { combatProgress } : {}) };
  }

  // 开关文字或放置计数栏的位置可以区分商店状态，避免棋盘上的图案误读成价格。
  const labeledShopOpen = hasCollapseLabel !== hasExpandLabel ? hasCollapseLabel : null;
  const open = freeRecruit || pendingPurchase || (labeledShopOpen ?? placement?.shopOpen
    ?? ((hasFreezeLabel && hasRefreshLabel) || ((detailOpen || shopHudPresent) && (hasRefreshPrice || hasUpgradeCrop || hasRefreshLabel))));

  const credits = digits(crops.money);
  const levelText = areaText(lines, upgradeX - 42, 860, upgradeX + 43, 955);
  const romanLevel = levelText.match(/^(?:LEVEL)?(VI|IV|V|I{1,3})$/i)?.[1]?.toUpperCase();
  const shopLevel = maxedUpgrade ? 6 : romanLevel ? ['I', 'II', 'III', 'IV', 'V', 'VI'].indexOf(romanLevel) + 1 : null;
  const hpMatch = areaText(lines, 1175, 28, 1270, 76).match(/(\d{1,3})/);
  const hp = /^\d{1,3}$/.test(crops.hp ?? '') ? Number(crops.hp) : (hpMatch ? Number(hpMatch[1]) : null);
  const buttons = calibration?.buttons ?? {};

  const refreshPoint = open
    ? (buttons.refresh ?? findPatternPoint(lines, /刷新/, 1720, 620, 1910, 740))
    : null;
  const freezePoint = open && !freeRecruit
    ? (buttons.freeze ?? findPatternPoint(lines, /冻结|解冻/, 1520, 640, 1700, 740) ?? point(1602, 689))
    : null;
  // 实机升本卡片底部有「升级」灰色按钮（x≈520..645, y≈965..1005），中心 (582, 982)
  const upgradePoint = open && !freeRecruit && upgradeCost !== null
    ? (extraSlots ? point(upgradeX, 982) : buttons.upgrade ?? point(upgradeX, 982))
    : null;
  const upgradeConfirmPoint = findPatternPoint(lines, /确认升级/, upgradeX - 100, 920, upgradeX + 100, 1075);
  const toggleShopPoint = buttons.toggleShop
    ?? findPatternPoint(lines, open ? /收起/ : /(?:展开|商店|补给|招募)/, 1660, 900, 1915, 1060);
  const readyPoint = buttons.ready ?? point(1802, 172);

  let confirmation = null;
  const unmatchedSlots = [];
  const shop = columns.flatMap(([x, field], i) => {
    if (!open) return [];
    const confirmStrip = areaText(lines, x, 900, x + 235, 1075);
    const shelf = areaText(lines, x + 5, 980, x + 225, 1055);
    const factionStrip = areaText(lines, x + 5, 935, x + 225, 992);
    const liveFactions = extractFactionsFromText(factionStrip);
    const rawCost = digits(crops[field]);
    const validCost = freeRecruit
      ? (rawCost === 0 || (inferredReward && rawCost === null && namedOperators.includes(freeStart + i)) ? 0 : null)
      : (rawCost !== null && rawCost >= 1 && rawCost <= 6 ? rawCost : null);
    // 先检查「确认购买」：卡片被选中抬升或高亮时，固定 y=781 的费用裁剪框可能偏出，绝不能因此丢掉确认弹窗
    if (recruitConfirmLabel.test(confirmStrip)) {
      const detailTitle = areaText(lines, 15, 250, 260, 350);
      const detailPanel = areaText(lines, 10, 120, 520, 780);
      const detailFactions = extractFactionsFromText(detailPanel);
      const confirmBtn = findPatternPoint(lines, recruitConfirmLabel, x, 900, x + 235, 1075) ?? point(x + 120, 1002);
      const matched = matchOperatorName(detailTitle)
        ?? matchOperatorName(detailPanel)
        ?? (validCost !== null ? fallbackOperator(detailTitle, validCost, detailPanel, detailFactions) : null);
      if (matched) {
        const mergedFactions = [...new Set([...(matched.factions ?? []), ...detailFactions])];
        confirmation = {
          ...matched,
          factions: mergedFactions,
          detailText: detailPanel.slice(0, 280),
          cost: validCost,
          ...(freeRecruit && (rawCost === null || rawCost === 0) ? { cost: 0, free: true } : {}),
          slot: i + 1,
          point: confirmBtn
        };
      } else if (detailTitle || detailPanel || validCost === null) {
        confirmation = {
          id: `slot_${i + 1}_c${validCost ?? 'x'}`,
          name: detailTitle || `槽位${i + 1}`,
          tier: validCost ?? 1,
          role: 'damage',
          factions: detailFactions,
          power: 50 + (validCost ?? 1) * 6,
          unknown: true,
          unidentifiedConfirm: true,
          detailText: detailPanel.slice(0, 280),
          cost: validCost,
          ...(freeRecruit && (rawCost === null || rawCost === 0) ? { cost: 0, free: true } : {}),
          slot: i + 1,
          point: confirmBtn
        };
      }
      return [];
    }
    if (validCost === null) return [];
    const cost = validCost;
    const known = matchOperatorName(shelf);
    if (known) {
      const mergedFactions = [...new Set([...(known.factions ?? []), ...liveFactions])];
      return [{ ...known, factions: mergedFactions, cost, ...(freeRecruit ? { free: true } : {}), slot: i + 1, point: point(x + 120, 913) }];
    }
    const fallback = fallbackOperator(shelf, cost, factionStrip, liveFactions);
    if (fallback) {
      return [{
        ...fallback,
        // 无盟约标签且 1~2 费可能是装备卡（如「雪祀之木」），显式标注供模型区分，不再整格丢弃
        maybeItem: !freeRecruit && liveFactions.length === 0 && cost <= 2,
        ...(freeRecruit ? { free: true } : {}),
        cost,
        slot: i + 1,
        point: point(x + 120, 913)
      }];
    }
    if (shelf) unmatchedSlots.push({ slot: i + 1, text: shelf, faction: factionStrip, cost });
    return [];
  });

  const remainingSeconds = parseTimerSeconds(lines);
  const restBanner = /休息一下/.test(areaText(lines, 870, 24, 1060, 82));
  // 实机中 Windows OCR 常漏读暗底「休息一下」横幅；「准备就绪 + 剩余可放置角色」已唯一确认休整期
  const canReady = (restReady || restBanner) && !freeRecruit && !pendingPurchase && !detailOpen && places !== null && places < 8;

  const probes = ocr?.probes ?? null;
  let occupiedBenchSlots = null;
  // 只读取当前布局未被详情或奖励遮挡的整备位。
  const deploymentLayout = getDeploymentLayout(calibration, open);
  if ((!open || calibration?.openShop) && !detailOpen && !freeRecruit && probes && deploymentLayout?.benchSlots?.length) {
    const prefix = open ? 'open_bench_' : 'bench_';
    occupiedBenchSlots = [...deploymentLayout.benchSlots]
      .sort((a, b) => a.slot - b.slot)
      .filter(slot => Number(probes[`${prefix}${slot.slot}`] ?? 0) >= BENCH_DARK_THRESHOLD)
      .map(slot => slot.slot);
  }

  let occupiedBoardTiles = null;
  let boardTileScores = null;
  // 商店展开时游戏镜头整体上移，收起态标定坐标会错位到箱子/阴影上；仅在商店收起、无弹窗时读取棋盘占位探针
  if (!open && !detailOpen && !freeRecruit && probes && calibration?.boardTiles?.length) {
    boardTileScores = {};
    occupiedBoardTiles = calibration.boardTiles
      .filter(tile => {
        if (!tile?.id || tile.deployable === false) return false;
        const val = probes[`tile_${tile.id}`];
        if (!Number.isFinite(Number(val))) return false;
        boardTileScores[tile.id] = Number(val);
        const threshold = BOARD_TILE_BORDER_IDS.has(tile.id) ? 24 : 18;
        return Number(val) >= threshold;
      })
      .map(tile => tile.id);
  }

  const covenants = !detailOpen ? readCovenantBadges(lines, crops) : [];

  return {
    phase: 'rest',
    mode,
    round,
    hp,
    credits,
    open,
    detailOpen,
    terrainDetail,
    detailOperator,
    detailPanelText: detailOpen ? detailPanelText.slice(0, 280) : '',
    places,
    covenants,
    shop,
    freeRecruit,
    shopLevel,
    upgradeColumn,
    unmatchedSlots,
    confirmation,
    upgradeCost,
    refreshCost,
    upgradePoint,
    upgradeConfirmPoint,
    refreshPoint,
    freezePoint,
    shopFrozenHint,
    toggleShopPoint,
    occupiedBenchSlots,
    occupiedBoardTiles,
    boardTileScores,
    remainingSeconds,
    restBanner,
    canReady,
    readyPoint
  };
}

export function plannedOpeningBuy(view) {
  if (view?.phase !== 'rest' || !view.open || view.credits === null || view.places !== 8 || view.round !== 1) return null;
  return [...view.shop, ...(view.confirmation ? [view.confirmation] : [])]
    .filter(card => card.role === 'front' && card.cost <= view.credits)
    .sort((a, b) => b.power - a.power || a.cost - b.cost || a.slot - b.slot)[0] ?? null;
}

export function sameCard(a, b) {
  if (!a || !b || a.slot !== b.slot) return false;
  if (a.cost !== null && b.cost !== null && a.cost !== b.cost) return false;
  if (a.id === b.id) return true;
  // 若确认弹窗未识别出详情名，只要同槽（且费用不冲突）也视为匹配该待购卡
  if (a.unidentifiedConfirm || b.unidentifiedConfirm) return true;
  // 商店槽位或详情框偶发将星级/图标误读成前后缀（如「四风丸」vs「风丸」、「奥斯塔回》v」vs「奥斯塔」），
  // 在同槽且同费的前提下，只要纯中文干员名存在包含关系即视为同一张卡（不同干员名如慕斯/卡达仍拒绝）
  const cnA = normal(a.name).replace(/[^\u4e00-\u9fa5]/g, '');
  const cnB = normal(b.name).replace(/[^\u4e00-\u9fa5]/g, '');
  return cnA.length >= 2 && cnB.length >= 2 && (cnA.includes(cnB) || cnB.includes(cnA));
}

export function purchaseConfirmed(before, card, after) {
  if (after?.phase !== 'rest' || before.round !== after.round || !after.open || after.credits === null
    || before.credits === null || !Number.isInteger(card.cost) || sameCard(after.confirmation, card)) return false;
  const stillListed = after.shop.some(item => item.slot === card.slot && item.id === card.id);
  if (card.cost === 0) {
    if (!card.free || !before.freeRecruit || before.credits !== after.credits || after.detailOpen || after.freeRecruit) return false;
    // Require the return to a recognized regular shop, not an obscured selection frame.
    return after.shop.some(item => item.cost > 0) || Number.isInteger(after.refreshCost);
  }
  return before.credits - card.cost === after.credits && (!stillListed || after.freeRecruit);
}

export function refreshConfirmed(before, after) {
  if (after?.phase !== 'rest' || before.round !== after.round || !after.open || after.detailOpen || after.freeRecruit) return false;
  if (before.credits === null || after.credits === null || before.refreshCost === null) return false;
  if (after.credits !== before.credits - before.refreshCost) return false;
  const sig = list => list.map(c => `${c.slot}:${c.id}:${c.cost}`).join('|');
  return before.refreshCost > 0 || after.refreshCost > 0 || sig(before.shop) !== sig(after.shop);
}

export function upgradeConfirmed(before, after) {
  // 卫戍协议点击「升级」会累加调度中心经验，未跨级前单次点击费用可能不变，因此以精准扣费为准
  if (after?.phase !== 'rest' || before.round !== after.round || !after.open) return false;
  if (before.credits === null || after.credits === null || before.upgradeCost === null) return false;
  if (after.credits !== before.credits - before.upgradeCost) return false;
  if (before.upgradeCost > 0) return true;
  return (Number.isInteger(before.shopLevel) && after.shopLevel > before.shopLevel)
    || (Number.isInteger(before.upgradeColumn) && Number.isInteger(after.upgradeColumn) && after.upgradeColumn > before.upgradeColumn)
    || (Number.isInteger(after.upgradeCost) && after.upgradeCost > 0);
}

export function deployConfirmed(before, after) {
  return after?.phase === 'rest' && before.round === after.round
    && Number.isInteger(before.places) && Number.isInteger(after.places)
    && after.places === before.places - 1;
}

export function shopToggleConfirmed(before, targetOpen, after) {
  return after?.phase === 'rest' && before.round === after.round && after.open === targetOpen;
}
